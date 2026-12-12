use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{
    params_from_iter, Connection, ErrorCode, InterruptHandle, OpenFlags, TransactionBehavior,
};
use uuid::Uuid;

use crate::drivers::{
    clamp_sql_row_limit, truncate_cell_for_page, DatabaseDriver, ExportProgressFn,
    ResultBufferStore, SqlSession,
};
use crate::error::AppError;
use crate::export::{build_export_query, write_rows_to_path};
use crate::sql::dml::{build_pk_predicate_bound, build_staged_statements};
use crate::sql::{
    build_table_count, build_table_select, quote_ident, quote_qualified, validate_ident,
    validate_optional_schema,
};
use crate::types::{
    CellValue, CheckConstraintInfo, ColumnInfo, CommitSummary, CreateDatabaseRequest,
    CreateTableRequest, Engine, ExecutionBatchResult, ExportFormat, ExportSummary, FkPeekRequest,
    ForeignKeyInfo, IndexInfo, ObjectDefinition, ObjectKind, RowRecord, SchemaNode, SchemaTree,
    StagedOp, StatementResult, TableCellFetchRequest, TableDdlOp, TableExportRequest, TablePage,
    TablePageRequest, TableStructure, TableSummary,
};

const BUSY_TIMEOUT: Duration = Duration::from_millis(2_500);

enum WorkerCommand {
    Run(Box<dyn FnOnce(&mut Connection) + Send>),
    Shutdown {
        rollback_if_in_tx: bool,
        reply: tokio::sync::oneshot::Sender<Result<(), AppError>>,
    },
}

struct SqliteWorker {
    sender: Mutex<Option<mpsc::Sender<WorkerCommand>>>,
    join_handle: Mutex<Option<std::thread::JoinHandle<()>>>,
    interrupt: InterruptHandle,
}

impl SqliteWorker {
    fn spawn(path: PathBuf, read_only: bool, thread_name: &str) -> Result<Self, AppError> {
        let (cmd_tx, cmd_rx) = mpsc::channel::<WorkerCommand>();
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<InterruptHandle, AppError>>(1);

        let handle = std::thread::Builder::new()
            .name(thread_name.to_string())
            .spawn(move || {
                let mut conn = match open_sqlite_connection(&path, read_only) {
                    Ok(c) => c,
                    Err(err) => {
                        let _ = init_tx.send(Err(err));
                        return;
                    }
                };
                let interrupt = conn.get_interrupt_handle();
                if init_tx.send(Ok(interrupt)).is_err() {
                    return;
                }

                while let Ok(cmd) = cmd_rx.recv() {
                    match cmd {
                        WorkerCommand::Run(job) => job(&mut conn),
                        WorkerCommand::Shutdown {
                            rollback_if_in_tx,
                            reply,
                        } => {
                            if rollback_if_in_tx && !conn.is_autocommit() {
                                let _ = conn.execute_batch("ROLLBACK");
                            }
                            let close_res = conn
                                .close()
                                .map_err(|(_, e)| AppError::Connection(e.to_string()));
                            let _ = reply.send(close_res);
                            return;
                        }
                    }
                }

                if !conn.is_autocommit() {
                    let _ = conn.execute_batch("ROLLBACK");
                }
                let _ = conn.close();
            })
            .map_err(|e| AppError::Connection(format!("failed to spawn SQLite worker: {e}")))?;

        let interrupt = init_rx
            .recv()
            .map_err(|_| AppError::Connection("SQLite worker failed during startup".into()))??;

        Ok(Self {
            sender: Mutex::new(Some(cmd_tx)),
            join_handle: Mutex::new(Some(handle)),
            interrupt,
        })
    }

    fn interrupt(&self) {
        self.interrupt.interrupt();
    }

    fn submit<T, F>(
        &self,
        f: F,
    ) -> Result<tokio::sync::oneshot::Receiver<Result<T, AppError>>, AppError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, AppError> + Send + 'static,
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let sender = self
            .sender
            .lock()
            .map_err(|_| AppError::Connection("SQLite worker lock poisoned".into()))?;
        sender
            .as_ref()
            .ok_or_else(|| AppError::Connection("SQLite connection is closed".into()))?
            .send(WorkerCommand::Run(Box::new(move |conn| {
                let _ = tx.send(f(conn));
            })))
            .map_err(|_| AppError::Connection("SQLite worker thread terminated".into()))?;
        Ok(rx)
    }

    async fn call<T, F>(&self, f: F) -> Result<T, AppError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, AppError> + Send + 'static,
    {
        self.submit(f)?
            .await
            .map_err(|_| AppError::Connection("SQLite worker dropped response".into()))?
    }

    async fn shutdown(&self, rollback_if_in_tx: bool) -> Result<(), AppError> {
        let sender = {
            let mut guard = self
                .sender
                .lock()
                .map_err(|_| AppError::Connection("SQLite worker lock poisoned".into()))?;
            guard.take()
        };

        let mut close_res = Ok(());
        if let Some(tx) = sender {
            self.interrupt.interrupt();
            let (done_tx, done_rx) = tokio::sync::oneshot::channel();
            if tx
                .send(WorkerCommand::Shutdown {
                    rollback_if_in_tx,
                    reply: done_tx,
                })
                .is_ok()
            {
                drop(tx);
                if let Ok(res) = done_rx.await {
                    close_res = res;
                }
            }
        }

        let handle = {
            let mut guard = self
                .join_handle
                .lock()
                .map_err(|_| AppError::Connection("SQLite join lock poisoned".into()))?;
            guard.take()
        };
        if let Some(h) = handle {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = h.join();
            })
            .await;
        }

        close_res
    }

    async fn shutdown_bounded(self: &Arc<Self>) -> Result<(), AppError> {
        let worker = self.clone();
        let shutdown = tokio::spawn(async move { worker.shutdown(true).await });
        tokio::time::timeout(super::network::CLOSE_TIMEOUT, shutdown)
            .await
            .map_err(|_| AppError::Connection("SQLite worker close timed out".into()))?
            .map_err(|err| AppError::Connection(format!("SQLite worker close failed: {err}")))?
    }
}

impl Drop for SqliteWorker {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.sender.lock() {
            if guard.take().is_some() {
                self.interrupt.interrupt();
            }
        }
        if let Ok(mut guard) = self.join_handle.lock() {
            if let Some(h) = guard.take() {
                if h.thread().id() != std::thread::current().id() {
                    let _ = h.join();
                }
            }
        }
    }
}

fn open_sqlite_connection(path: &Path, read_only: bool) -> Result<Connection, AppError> {
    let flags = if read_only {
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_URI
    } else {
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_URI
    };

    let mut conn = Connection::open_with_flags(path, flags)
        .map_err(|e| AppError::Connection(e.to_string()))?;
    conn.busy_timeout(BUSY_TIMEOUT)
        .map_err(|e| AppError::Connection(e.to_string()))?;

    if read_only {
        conn.pragma_update(None, "query_only", true)
            .map_err(map_sqlite_err)?;
        conn.authorizer(Some(|context: AuthContext<'_>| match context.action {
            AuthAction::Attach { .. } => Authorization::Deny,
            AuthAction::Pragma {
                pragma_name,
                pragma_value: Some(_),
            } if pragma_name.eq_ignore_ascii_case("query_only") => Authorization::Deny,
            _ => Authorization::Allow,
        }))
        .map_err(map_sqlite_err)?;
    } else {
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|e| AppError::Connection(e.to_string()))?;
    }

    Ok(conn)
}

/// Remove the handler before returning a reusable connection to the actor.
struct ProgressGuard<'a>(&'a mut Connection);

impl Drop for ProgressGuard<'_> {
    fn drop(&mut self) {
        let _ = self.0.progress_handler(0, None::<fn() -> bool>);
    }
}

fn with_cancellation<T>(
    conn: &mut Connection,
    flag: Arc<AtomicBool>,
    run: impl FnOnce(&Connection) -> Result<T, AppError>,
) -> Result<T, AppError> {
    if flag.load(Ordering::Acquire) {
        return Err(AppError::QueryCancelled);
    }
    conn.progress_handler(1_000, Some(move || flag.load(Ordering::Acquire)))
        .map_err(map_sqlite_err)?;
    let guard = ProgressGuard(conn);
    run(guard.0)
}

fn map_sqlite_err(err: rusqlite::Error) -> AppError {
    match &err {
        rusqlite::Error::SqliteFailure(ffi_err, _)
            if ffi_err.code == ErrorCode::OperationInterrupted =>
        {
            AppError::QueryCancelled
        }
        _ => AppError::Sql {
            message: err.to_string(),
            line: None,
            column: None,
        },
    }
}

fn decode_hex_bytes(hex: &str) -> Result<Vec<u8>, AppError> {
    if !hex.len().is_multiple_of(2) {
        return Err(AppError::Validation(
            "binary hex string must have an even length".into(),
        ));
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let pair = std::str::from_utf8(&bytes[i..i + 2])
            .map_err(|_| AppError::Validation("invalid UTF-8 in binary hex".into()))?;
        let byte = u8::from_str_radix(pair, 16)
            .map_err(|_| AppError::Validation(format!("invalid hex byte '{pair}'")))?;
        out.push(byte);
        i += 2;
    }
    Ok(out)
}

fn encode_hex_full(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn cell_to_sql_value(cell: &CellValue) -> Result<Value, AppError> {
    match cell {
        CellValue::Null => Ok(Value::Null),
        CellValue::Bool(b) => Ok(Value::Integer(if *b { 1 } else { 0 })),
        CellValue::Int(s) => match s.parse::<i64>() {
            Ok(i) => Ok(Value::Integer(i)),
            Err(_) => Ok(Value::Text(s.clone())),
        },
        CellValue::Float(f) => Ok(Value::Real(*f)),
        CellValue::Decimal(s) | CellValue::Temporal(s) => Ok(Value::Text(s.clone())),
        CellValue::Text { value, .. } | CellValue::Json { value, .. } => {
            Ok(Value::Text(value.clone()))
        }
        CellValue::Binary { preview_hex, .. } => Ok(Value::Blob(decode_hex_bytes(preview_hex)?)),
    }
}

fn cells_to_sql_values(cells: &[CellValue]) -> Result<Vec<Value>, AppError> {
    cells.iter().map(cell_to_sql_value).collect()
}

fn is_json_decl_type(decl: Option<&str>) -> bool {
    decl.is_some_and(|d| {
        let up = d.trim().to_ascii_uppercase();
        up == "JSON" || up == "JSONB"
    })
}

fn value_ref_to_cell(val: ValueRef<'_>, is_json_col: bool, truncate: bool) -> CellValue {
    match val {
        ValueRef::Null => CellValue::Null,
        ValueRef::Integer(i) => CellValue::Int(i.to_string()),
        ValueRef::Real(f) => CellValue::Float(f),
        ValueRef::Text(bytes) => match std::str::from_utf8(bytes) {
            Ok(s) => {
                if is_json_col {
                    if truncate {
                        CellValue::json_from_str(s)
                    } else {
                        CellValue::Json {
                            value: s.to_string(),
                            truncated: false,
                            byte_len: s.len(),
                        }
                    }
                } else if truncate {
                    CellValue::text_from_str(s)
                } else {
                    CellValue::Text {
                        value: s.to_string(),
                        truncated: false,
                        byte_len: s.len(),
                    }
                }
            }
            Err(_) => {
                if truncate {
                    CellValue::binary_from_bytes(bytes)
                } else {
                    CellValue::Binary {
                        byte_len: bytes.len(),
                        preview_hex: encode_hex_full(bytes),
                    }
                }
            }
        },
        ValueRef::Blob(bytes) => {
            if truncate {
                CellValue::binary_from_bytes(bytes)
            } else {
                CellValue::Binary {
                    byte_len: bytes.len(),
                    preview_hex: encode_hex_full(bytes),
                }
            }
        }
    }
}

fn effective_sqlite_schema(schema: Option<&str>) -> &str {
    match schema.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s,
        None => "main",
    }
}

fn normalized_optional_schema(schema: Option<&str>) -> Option<String> {
    schema
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "main")
        .map(str::to_string)
}

#[derive(Debug)]
struct RawColumnMeta {
    cid: i64,
    name: String,
    data_type: String,
    notnull: bool,
    default_expr: Option<String>,
    pk_order: i64,
    hidden: i64,
}

fn query_table_columns(
    conn: &Connection,
    schema_name: &str,
    table_name: &str,
) -> Result<(Vec<RawColumnMeta>, Vec<String>), AppError> {
    let pragma_sql = format!(
        "PRAGMA {}.table_xinfo({})",
        quote_ident(Engine::Sqlite, schema_name),
        quote_ident(Engine::Sqlite, table_name)
    );
    let mut stmt = conn.prepare(&pragma_sql).map_err(map_sqlite_err)?;
    let mut rows = stmt.query([]).map_err(map_sqlite_err)?;

    let mut cols = Vec::new();
    while let Some(row) = rows.next().map_err(map_sqlite_err)? {
        let cid: i64 = row.get(0).map_err(map_sqlite_err)?;
        let name: String = row.get(1).map_err(map_sqlite_err)?;
        let data_type: String = row.get(2).map_err(map_sqlite_err)?;
        let notnull_int: i64 = row.get(3).map_err(map_sqlite_err)?;
        let default_expr: Option<String> = row.get(4).map_err(map_sqlite_err)?;
        let pk_order: i64 = row.get(5).map_err(map_sqlite_err)?;
        cols.push(RawColumnMeta {
            cid,
            name,
            data_type,
            notnull: notnull_int != 0 && pk_order == 0,
            default_expr,
            pk_order,
            hidden: row.get(6).map_err(map_sqlite_err)?,
        });
    }

    let mut pk_cols: Vec<(i64, i64, String)> = cols
        .iter()
        .filter(|c| c.pk_order > 0)
        .map(|c| (c.pk_order, c.cid, c.name.clone()))
        .collect();
    pk_cols.sort_by_key(|(pk, cid, _)| (*pk, *cid));
    let pk_names = pk_cols.into_iter().map(|(_, _, n)| n).collect();

    Ok((cols, pk_names))
}

/// Probe only unshadowed, unquoted SQLite rowid aliases (quoted missing names may be literals).
fn rowid_alias(
    conn: &Connection,
    schema: &str,
    table: &str,
    kind: ObjectKind,
    columns: &[RawColumnMeta],
) -> Option<&'static str> {
    if kind != ObjectKind::Table || columns.iter().any(|col| col.pk_order > 0) {
        return None;
    }
    let qualified = quote_qualified(Engine::Sqlite, Some(schema), table);
    ["_rowid_", "rowid", "oid"].into_iter().find(|alias| {
        !columns.iter().any(|c| c.name.eq_ignore_ascii_case(alias))
            && conn
                .prepare(&format!("SELECT {alias} FROM {qualified} LIMIT 0"))
                .is_ok()
    })
}

fn validate_row_key(
    key: &[(String, CellValue)],
    declared: &[String],
    rowid: Option<&str>,
) -> Result<(), AppError> {
    let uses_rowid = matches!(key, [(name, CellValue::Int(i))] if Some(name.as_str()) == rowid && i.parse::<i64>().is_ok());
    let uses_declared = !declared.is_empty()
        && key.len() == declared.len()
        && declared
            .iter()
            .all(|name| key.iter().any(|(col, _)| col == name));
    let complete = key.iter().all(|(_, value)| match value {
        CellValue::Null => false,
        CellValue::Text {
            value,
            truncated,
            byte_len,
        }
        | CellValue::Json {
            value,
            truncated,
            byte_len,
        } => !truncated && value.len() == *byte_len,
        CellValue::Binary {
            byte_len,
            preview_hex,
        } => byte_len.checked_mul(2) == Some(preview_hex.len()),
        _ => true,
    });
    if complete && (uses_declared || (declared.is_empty() && uses_rowid)) {
        Ok(())
    } else {
        Err(AppError::Validation(
            "a complete, non-null primary key or a rowid on a table without a declared key is required".into(),
        ))
    }
}

fn table_identity(
    conn: &Connection,
    schema: &str,
    table: &str,
) -> Result<(Vec<String>, Option<&'static str>), AppError> {
    let (kind, _) = lookup_master_entry(conn, schema, table)?
        .ok_or_else(|| AppError::Validation(format!("table '{table}' not found")))?;
    let (columns, pk) = query_table_columns(conn, schema, table)?;
    Ok((pk, rowid_alias(conn, schema, table, kind, &columns)))
}

fn same_existing_file(first: &Path, second: &Path) -> Result<bool, AppError> {
    match same_file::is_same_file(first, second) {
        Ok(same) => Ok(same),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.into()),
    }
}

fn validate_export_destination(conn: &Connection, dest: &Path) -> Result<(), AppError> {
    let dest_parent = dest
        .parent()
        .filter(|dir| !dir.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    let mut stmt = conn
        .prepare("PRAGMA database_list")
        .map_err(map_sqlite_err)?;
    let files = stmt
        .query_map([], |row| row.get::<_, String>(2))
        .map_err(map_sqlite_err)?;
    for file in files {
        let file = file.map_err(map_sqlite_err)?;
        if file.is_empty() {
            continue;
        }
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let protected = PathBuf::from(format!("{file}{suffix}"));
            // Also reserve sidecar names between transactions when SQLite may remove the file.
            let same_name = dest.file_name() == protected.file_name()
                && same_existing_file(dest_parent, protected.parent().unwrap_or(Path::new(".")))?;
            if same_name || same_existing_file(&protected, dest)? {
                return Err(AppError::Validation(
                    "export destination is an open SQLite database or its sidecar".into(),
                ));
            }
        }
    }
    Ok(())
}

fn query_foreign_keys(
    conn: &Connection,
    schema_name: &str,
    table_name: &str,
) -> Result<Vec<ForeignKeyInfo>, AppError> {
    let pragma_sql = format!(
        "PRAGMA {}.foreign_key_list({})",
        quote_ident(Engine::Sqlite, schema_name),
        quote_ident(Engine::Sqlite, table_name)
    );
    let mut stmt = conn.prepare(&pragma_sql).map_err(map_sqlite_err)?;
    let mut rows = stmt.query([]).map_err(map_sqlite_err)?;

    #[allow(clippy::type_complexity)]
    let mut grouped: BTreeMap<
        i64,
        (
            String,
            Option<String>,
            Option<String>,
            Vec<(i64, String, Option<String>)>,
        ),
    > = BTreeMap::new();

    while let Some(row) = rows.next().map_err(map_sqlite_err)? {
        let id: i64 = row.get(0).map_err(map_sqlite_err)?;
        let seq: i64 = row.get(1).map_err(map_sqlite_err)?;
        let ref_table: String = row.get(2).map_err(map_sqlite_err)?;
        let from_col: String = row.get(3).map_err(map_sqlite_err)?;
        let to_col: Option<String> = row.get(4).map_err(map_sqlite_err)?;
        let on_update: Option<String> = row.get(5).map_err(map_sqlite_err)?;
        let on_delete: Option<String> = row.get(6).map_err(map_sqlite_err)?;

        let entry = grouped
            .entry(id)
            .or_insert_with(|| (ref_table, on_delete, on_update, Vec::new()));
        entry.3.push((seq, from_col, to_col));
    }

    let ref_schema = if schema_name == "main" {
        None
    } else {
        Some(schema_name.to_string())
    };

    let mut out = Vec::with_capacity(grouped.len());
    for (id, (ref_table, on_delete, on_update, mut pairs)) in grouped {
        pairs.sort_by_key(|(seq, _, _)| *seq);
        let from_cols: Vec<String> = pairs.iter().map(|(_, f, _)| f.clone()).collect();

        let ref_cols: Vec<String> = if pairs.iter().all(|(_, _, t)| t.is_some()) {
            pairs.into_iter().filter_map(|(_, _, t)| t).collect()
        } else {
            let (_, ref_pk) = query_table_columns(conn, schema_name, &ref_table)?;
            ref_pk
        };

        out.push(ForeignKeyInfo {
            name: format!("fk_{table_name}_{id}"),
            columns: from_cols,
            referenced_schema: ref_schema.clone(),
            referenced_table: ref_table,
            referenced_columns: ref_cols,
            on_delete,
            on_update,
        });
    }

    Ok(out)
}

fn query_indexes(
    conn: &Connection,
    schema_name: &str,
    table_name: &str,
) -> Result<Vec<IndexInfo>, AppError> {
    let list_sql = format!(
        "PRAGMA {}.index_list({})",
        quote_ident(Engine::Sqlite, schema_name),
        quote_ident(Engine::Sqlite, table_name)
    );
    let mut stmt = conn.prepare(&list_sql).map_err(map_sqlite_err)?;
    let mut rows = stmt.query([]).map_err(map_sqlite_err)?;

    let mut raw_indexes: Vec<(String, bool, bool)> = Vec::new();
    while let Some(row) = rows.next().map_err(map_sqlite_err)? {
        let idx_name: String = row.get(1).map_err(map_sqlite_err)?;
        let unique: i64 = row.get(2).map_err(map_sqlite_err)?;
        let origin: String = row.get(3).map_err(map_sqlite_err)?;
        raw_indexes.push((idx_name, unique != 0, origin == "pk"));
    }

    let mut out = Vec::with_capacity(raw_indexes.len());
    for (idx_name, unique, primary) in raw_indexes {
        let info_sql = format!(
            "PRAGMA {}.index_info({})",
            quote_ident(Engine::Sqlite, schema_name),
            quote_ident(Engine::Sqlite, &idx_name)
        );
        let mut info_stmt = conn.prepare(&info_sql).map_err(map_sqlite_err)?;
        let mut info_rows = info_stmt.query([]).map_err(map_sqlite_err)?;
        let mut cols: Vec<(i64, String)> = Vec::new();
        while let Some(r) = info_rows.next().map_err(map_sqlite_err)? {
            let seqno: i64 = r.get(0).map_err(map_sqlite_err)?;
            let col_name: Option<String> = r.get(2).map_err(map_sqlite_err)?;
            cols.push((seqno, col_name.unwrap_or_else(|| "<expr>".into())));
        }
        cols.sort_by_key(|(seqno, _)| *seqno);
        out.push(IndexInfo {
            name: idx_name,
            columns: cols.into_iter().map(|(_, n)| n).collect(),
            unique,
            primary,
            index_type: Some("BTREE".into()),
        });
    }

    Ok(out)
}

/// Extracts `CHECK (...)` constraints (and optional `CONSTRAINT <name>`) from a SQLite `CREATE TABLE` DDL string.
fn extract_check_constraints(ddl: &str) -> Vec<CheckConstraintInfo> {
    #[derive(Debug, Clone)]
    enum Token {
        Word(String),
        OpenParen(usize),
        CloseParen(usize),
        Other,
    }

    let bytes = ddl.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut tokens: Vec<Token> = Vec::new();

    while i < len {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b'-' && bytes.get(i + 1) == Some(&b'-') {
            i += 2;
            while i < len && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i + 1 < len && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(len);
            continue;
        }
        if b == b'\'' {
            i += 1;
            while i < len {
                if bytes[i] == b'\'' {
                    if bytes.get(i + 1) == Some(&b'\'') {
                        i += 2;
                    } else {
                        i += 1;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            tokens.push(Token::Other);
            continue;
        }
        if b == b'"' || b == b'`' {
            let quote = b;
            let start = i + 1;
            i += 1;
            while i < len {
                if bytes[i] == quote {
                    if bytes.get(i + 1) == Some(&quote) {
                        i += 2;
                    } else {
                        let word = ddl[start..i].replace(
                            &format!("{0}{0}", quote as char),
                            &(quote as char).to_string(),
                        );
                        tokens.push(Token::Word(word));
                        i += 1;
                        break;
                    }
                } else {
                    i += 1;
                }
            }
            continue;
        }
        if b == b'[' {
            let start = i + 1;
            i += 1;
            while i < len && bytes[i] != b']' {
                i += 1;
            }
            if i < len {
                tokens.push(Token::Word(ddl[start..i].to_string()));
                i += 1;
            }
            continue;
        }
        if b == b'(' {
            tokens.push(Token::OpenParen(i));
            i += 1;
            continue;
        }
        if b == b')' {
            tokens.push(Token::CloseParen(i));
            i += 1;
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < len && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            tokens.push(Token::Word(ddl[start..i].to_string()));
            continue;
        }

        let ch_len = ddl[i..].chars().next().map_or(1, char::len_utf8);
        tokens.push(Token::Other);
        i += ch_len;
    }

    let mut checks = Vec::new();
    let mut t_idx = 0usize;
    while t_idx < tokens.len() {
        let is_check = matches!(&tokens[t_idx], Token::Word(w) if w.eq_ignore_ascii_case("CHECK"));
        if is_check {
            if let Some(Token::OpenParen(open_byte)) = tokens.get(t_idx + 1).cloned() {
                let constraint_name = if t_idx >= 2 {
                    match (&tokens[t_idx - 2], &tokens[t_idx - 1]) {
                        (Token::Word(kw), Token::Word(name))
                            if kw.eq_ignore_ascii_case("CONSTRAINT") =>
                        {
                            Some(name.clone())
                        }
                        _ => None,
                    }
                } else {
                    None
                };

                let mut depth = 1usize;
                let mut scan = t_idx + 2;
                let mut close_byte = None;
                while scan < tokens.len() {
                    match tokens[scan] {
                        Token::OpenParen(_) => depth += 1,
                        Token::CloseParen(pos) => {
                            depth -= 1;
                            if depth == 0 {
                                close_byte = Some(pos);
                                break;
                            }
                        }
                        _ => {}
                    }
                    scan += 1;
                }

                if let Some(end_byte) = close_byte {
                    let expr = ddl[open_byte + 1..end_byte].trim().to_string();
                    let name =
                        constraint_name.unwrap_or_else(|| format!("check_{}", checks.len() + 1));
                    checks.push(CheckConstraintInfo {
                        name,
                        expression: expr,
                    });
                    t_idx = scan + 1;
                    continue;
                }
            }
        }
        t_idx += 1;
    }

    checks
}

fn lookup_master_entry(
    conn: &Connection,
    schema_name: &str,
    object_name: &str,
) -> Result<Option<(ObjectKind, String)>, AppError> {
    let sql = format!(
        "SELECT type, COALESCE(sql, '') FROM {}.sqlite_master WHERE name = ? AND type IN ('table', 'view')",
        quote_ident(Engine::Sqlite, schema_name)
    );
    let mut stmt = conn.prepare(&sql).map_err(map_sqlite_err)?;
    let mut rows = stmt.query([object_name]).map_err(map_sqlite_err)?;
    if let Some(row) = rows.next().map_err(map_sqlite_err)? {
        let obj_type: String = row.get(0).map_err(map_sqlite_err)?;
        let ddl: String = row.get(1).map_err(map_sqlite_err)?;
        let kind = if obj_type.eq_ignore_ascii_case("view") {
            ObjectKind::View
        } else {
            ObjectKind::Table
        };
        Ok(Some((kind, ddl)))
    } else {
        Ok(None)
    }
}

fn build_column_infos(raw_cols: &[RawColumnMeta], fks: &[ForeignKeyInfo]) -> Vec<ColumnInfo> {
    let fk_col_set: HashSet<&str> = fks
        .iter()
        .flat_map(|fk| fk.columns.iter().map(String::as_str))
        .collect();

    raw_cols
        .iter()
        .filter(|c| c.hidden != 1)
        .map(|c| ColumnInfo {
            name: c.name.clone(),
            data_type: c.data_type.clone(),
            nullable: !c.notnull && c.pk_order == 0,
            default_expr: c.default_expr.clone(),
            is_primary_key: c.pk_order > 0,
            is_foreign_key: fk_col_set.contains(c.name.as_str()),
            is_generated: matches!(c.hidden, 2 | 3),
            comment: None,
            extra: None,
        })
        .collect()
}

pub struct SqliteDriver {
    path: PathBuf,
    read_only: bool,
    worker: Arc<SqliteWorker>,
    sessions: Mutex<Option<Vec<Weak<SqliteSession>>>>,
}

impl SqliteDriver {
    pub fn connect(path: &Path, read_only: bool) -> Result<Self, AppError> {
        let path_buf = path.to_path_buf();
        let worker = Arc::new(SqliteWorker::spawn(
            path_buf.clone(),
            read_only,
            "dbtinker-sqlite-shared",
        )?);
        Ok(Self {
            path: path_buf,
            read_only,
            worker,
            sessions: Mutex::new(Some(Vec::new())),
        })
    }
}

#[async_trait]
impl DatabaseDriver for SqliteDriver {
    fn engine(&self) -> Engine {
        Engine::Sqlite
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn current_database(&self) -> Result<Option<String>, AppError> {
        Ok(None)
    }

    async fn server_version(&self) -> Result<Option<String>, AppError> {
        self.worker
            .call(|conn| {
                let version: String = conn
                    .query_row("SELECT sqlite_version()", [], |row| row.get(0))
                    .map_err(map_sqlite_err)?;
                let trimmed = version.trim().to_owned();
                Ok((!trimmed.is_empty()).then_some(trimmed))
            })
            .await
    }

    async fn list_databases(&self) -> Result<Vec<String>, AppError> {
        Ok(Vec::new())
    }

    async fn switch_database(&self, _database: &str) -> Result<Option<String>, AppError> {
        Err(AppError::Validation(
            "SQLite connections are bound to a single file".into(),
        ))
    }

    async fn introspect_schema(&self) -> Result<SchemaTree, AppError> {
        self.worker
            .call(|conn| {
                let mut db_stmt = conn
                    .prepare("PRAGMA database_list")
                    .map_err(map_sqlite_err)?;
                let mut db_rows = db_stmt.query([]).map_err(map_sqlite_err)?;
                let mut db_names: Vec<String> = Vec::new();
                while let Some(r) = db_rows.next().map_err(map_sqlite_err)? {
                    let name: String = r.get(1).map_err(map_sqlite_err)?;
                    if name != "temp" {
                        db_names.push(name);
                    }
                }
                drop(db_rows);
                drop(db_stmt);

                if db_names.is_empty() {
                    db_names.push("main".into());
                }

                let mut schemas = Vec::with_capacity(db_names.len());
                for db_name in db_names {
                    let master_sql = format!(
                        "SELECT type, name FROM {}.sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
                        quote_ident(Engine::Sqlite, &db_name)
                    );
                    let mut m_stmt = conn.prepare(&master_sql).map_err(map_sqlite_err)?;
                    let mut m_rows = m_stmt.query([]).map_err(map_sqlite_err)?;
                    let mut entries: Vec<(String, String)> = Vec::new();
                    while let Some(r) = m_rows.next().map_err(map_sqlite_err)? {
                        let t: String = r.get(0).map_err(map_sqlite_err)?;
                        let n: String = r.get(1).map_err(map_sqlite_err)?;
                        entries.push((t, n));
                    }
                    drop(m_rows);
                    drop(m_stmt);

                    let summary_schema = if db_name == "main" {
                        None
                    } else {
                        Some(db_name.clone())
                    };

                    let mut tables = Vec::new();
                    let mut views = Vec::new();
                    for (obj_type, obj_name) in entries {
                        let (raw_cols, pk_names) = query_table_columns(conn, &db_name, &obj_name)?;
                        let col_names: Vec<String> =
                            raw_cols.into_iter().filter(|c| c.hidden != 1).map(|c| c.name).collect();
                        if obj_type.eq_ignore_ascii_case("view") {
                            views.push(TableSummary {
                                schema: summary_schema.clone(),
                                name: obj_name,
                                kind: ObjectKind::View,
                                columns: col_names,
                                primary_key: Vec::new(),
                                estimated_rows: None,
                            });
                        } else {
                            tables.push(TableSummary {
                                schema: summary_schema.clone(),
                                name: obj_name,
                                kind: ObjectKind::Table,
                                columns: col_names,
                                primary_key: pk_names,
                                estimated_rows: None,
                            });
                        }
                    }

                    schemas.push(SchemaNode {
                        name: db_name,
                        tables,
                        views,
                        functions: Vec::new(),
                    });
                }

                Ok(SchemaTree {
                    engine: Engine::Sqlite,
                    schemas,
                })
            })
            .await
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> Result<TableStructure, AppError> {
        validate_optional_schema(schema)?;
        validate_ident("table name", table)?;
        let schema_owned = schema.map(str::to_string);
        let table_owned = table.to_string();

        self.worker
            .call(move |conn| {
                let eff_schema = effective_sqlite_schema(schema_owned.as_deref());
                let (kind, ddl) =
                    lookup_master_entry(conn, eff_schema, &table_owned)?.ok_or_else(|| {
                        AppError::Validation(format!(
                            "table or view '{table_owned}' not found in schema '{eff_schema}'"
                        ))
                    })?;

                let (raw_cols, _) = query_table_columns(conn, eff_schema, &table_owned)?;
                let (indexes, foreign_keys, check_constraints) = if kind == ObjectKind::Table {
                    let idxs = query_indexes(conn, eff_schema, &table_owned)?;
                    let fks = query_foreign_keys(conn, eff_schema, &table_owned)?;
                    let chks = extract_check_constraints(&ddl);
                    (idxs, fks, chks)
                } else {
                    (Vec::new(), Vec::new(), Vec::new())
                };

                let columns = build_column_infos(&raw_cols, &foreign_keys);

                Ok(TableStructure {
                    schema: normalized_optional_schema(schema_owned.as_deref()),
                    name: table_owned,
                    kind,
                    columns,
                    indexes,
                    foreign_keys,
                    check_constraints,
                    ddl,
                })
            })
            .await
    }

    async fn get_object_definition(
        &self,
        kind: ObjectKind,
        schema: Option<&str>,
        name: &str,
    ) -> Result<ObjectDefinition, AppError> {
        validate_optional_schema(schema)?;
        validate_ident("object name", name)?;
        if kind == ObjectKind::Function {
            return Err(AppError::Validation(
                "SQLite does not store standalone SQL function definitions".into(),
            ));
        }

        let schema_owned = schema.map(str::to_string);
        let name_owned = name.to_string();

        self.worker
            .call(move |conn| {
                let eff_schema = effective_sqlite_schema(schema_owned.as_deref());
                let type_str = match kind {
                    ObjectKind::View => "view",
                    ObjectKind::Table => "table",
                    ObjectKind::Function => unreachable!(),
                };
                let sql = format!(
                    "SELECT COALESCE(sql, '') FROM {}.sqlite_master WHERE type = ? AND name = ?",
                    quote_ident(Engine::Sqlite, eff_schema)
                );
                let mut stmt = conn.prepare(&sql).map_err(map_sqlite_err)?;
                let mut rows = stmt
                    .query([type_str, name_owned.as_str()])
                    .map_err(map_sqlite_err)?;
                let Some(row) = rows.next().map_err(map_sqlite_err)? else {
                    return Err(AppError::Validation(format!(
                        "{type_str} '{name_owned}' not found in schema '{eff_schema}'"
                    )));
                };
                let def_sql: String = row.get(0).map_err(map_sqlite_err)?;

                Ok(ObjectDefinition {
                    kind,
                    schema: normalized_optional_schema(schema_owned.as_deref()),
                    name: name_owned,
                    signature: None,
                    definition_sql: def_sql,
                })
            })
            .await
    }

    async fn fetch_table_page(&self, req: &TablePageRequest) -> Result<TablePage, AppError> {
        let mut select_query = build_table_select(Engine::Sqlite, req)?;
        let count_query = build_table_count(Engine::Sqlite, req)?;
        let req_clone = req.clone();
        let conn_read_only = self.read_only;

        self.worker
            .call(move |conn| {
                let eff_schema = effective_sqlite_schema(req_clone.schema.as_deref());
                let (kind, _) = lookup_master_entry(conn, eff_schema, &req_clone.table)?
                    .ok_or_else(|| {
                        AppError::Validation(format!(
                            "table or view '{}' not found",
                            req_clone.table
                        ))
                    })?;

                let (raw_cols, explicit_pk) =
                    query_table_columns(conn, eff_schema, &req_clone.table)?;
                let foreign_keys = if kind == ObjectKind::Table {
                    query_foreign_keys(conn, eff_schema, &req_clone.table)?
                } else {
                    Vec::new()
                };
                let mut columns = build_column_infos(&raw_cols, &foreign_keys);

                let alias = rowid_alias(conn, eff_schema, &req_clone.table, kind, &raw_cols);
                let primary_key = if explicit_pk.is_empty() {
                    alias.into_iter().map(str::to_string).collect()
                } else {
                    explicit_pk.clone()
                };
                let read_only_reason = if kind == ObjectKind::View {
                    Some("Read-only (view)".into())
                } else if conn_read_only {
                    Some("Read-only connection".into())
                } else if primary_key.is_empty() {
                    Some("Read-only (no primary key)".into())
                } else {
                    None
                };
                let editable = read_only_reason.is_none();
                // A rowid is the grid identity only when the table has no declared key.
                let mut projection: Vec<String> = columns.iter()
                    .map(|col| quote_ident(Engine::Sqlite, &col.name))
                    .collect();
                if let Some(name) = alias {
                    projection.insert(0, name.into());
                    columns.insert(0, ColumnInfo {
                        name: name.into(),
                        data_type: "INTEGER".into(),
                        nullable: false,
                        default_expr: None,
                        is_primary_key: true,
                        is_foreign_key: false,
                        is_generated: false,
                        comment: None,
                        extra: None,
                    });
                }
                select_query.sql = select_query.sql.replacen(
                    "SELECT * FROM ",
                    &format!("SELECT {} FROM ", projection.join(", ")),
                    1,
                );
                let pk_indices: Vec<_> = explicit_pk.iter()
                    .map(|name| columns.iter().position(|c| c.name == *name)
                        .ok_or_else(|| AppError::Validation(format!("missing key column {name}"))))
                    .collect::<Result<_, _>>()?;

                // Count total matching rows
                let count_params = cells_to_sql_values(&count_query.params)?;
                let total_rows: u64 = {
                    let mut cnt_stmt = conn.prepare(&count_query.sql).map_err(map_sqlite_err)?;
                    let cnt: i64 = cnt_stmt
                        .query_row(params_from_iter(count_params.iter()), |r| r.get(0))
                        .map_err(map_sqlite_err)?;
                    cnt.max(0) as u64
                };

                // Fetch page rows (with Text/Json > 10 KB truncated)
                let select_params = cells_to_sql_values(&select_query.params)?;
                let mut stmt = conn.prepare(&select_query.sql).map_err(map_sqlite_err)?;
                let col_count = columns.len();
                let json_flags: Vec<bool> = stmt
                    .columns()
                    .map(|c| is_json_decl_type(c.decl_type()))
                    .collect();

                let mut rows_cursor = stmt
                    .query(params_from_iter(select_params.iter()))
                    .map_err(map_sqlite_err)?;
                let mut rows = Vec::new();
                let mut row_keys = Vec::new();
                while let Some(row) = rows_cursor.next().map_err(map_sqlite_err)? {
                    let mut cells = Vec::with_capacity(col_count);
                    for idx in 0..col_count {
                        let vref = row.get_ref(idx).map_err(map_sqlite_err)?;
                        let is_json = json_flags.get(idx).copied().unwrap_or(false);
                        cells.push(value_ref_to_cell(vref, is_json, true));
                    }
                    let mut key = Vec::with_capacity(pk_indices.len());
                    for (name, &idx) in explicit_pk.iter().zip(&pk_indices) {
                        let value = row.get_ref(idx).map_err(map_sqlite_err)?;
                        if matches!(value, ValueRef::Null) || matches!(value, ValueRef::Text(bytes) if std::str::from_utf8(bytes).is_err()) {
                            key.clear();
                            break;
                        }
                        key.push((name.clone(), value_ref_to_cell(value, json_flags[idx], false)));
                    }
                    if let Some(name) = alias {
                        if let ValueRef::Integer(id) = row.get_ref(0).map_err(map_sqlite_err)? {
                            key.push((name.into(), CellValue::Int(id.to_string())));
                        }
                    }
                    row_keys.push(key);
                    rows.push(cells);
                }

                let clamped_page_size = req_clone.page_size.clamp(1, 1_000);
                Ok(TablePage {
                    row_keys,
                    columns,
                    rows,
                    primary_key,
                    foreign_keys,
                    page: req_clone.page.max(1),
                    page_size: clamped_page_size,
                    total_rows: Some(total_rows),
                    total_rows_estimated: false,
                    editable,
                    read_only_reason,
                })
            })
            .await
    }

    async fn fetch_table_cell_value(
        &self,
        req: &TableCellFetchRequest,
    ) -> Result<CellValue, AppError> {
        validate_optional_schema(req.schema.as_deref())?;
        validate_ident("table name", &req.table)?;
        validate_ident("column name", &req.column)?;
        if req.pk.is_empty() {
            return Err(AppError::Validation(
                "primary key must not be empty when fetching cell value".into(),
            ));
        }

        for (col, _) in &req.pk {
            validate_ident("primary key column", col)?;
        }
        let mut bound = Vec::with_capacity(req.pk.len());
        let predicate = build_pk_predicate_bound(Engine::Sqlite, &req.pk, &mut bound);
        let sql_params = cells_to_sql_values(&bound)?;
        let sql = format!(
            "SELECT {} FROM {} WHERE {predicate} LIMIT 1",
            quote_ident(Engine::Sqlite, &req.column),
            quote_qualified(Engine::Sqlite, req.schema.as_deref(), &req.table),
        );
        let req = req.clone();

        self.worker
            .call(move |conn| {
                let (pk, alias) = table_identity(
                    conn,
                    effective_sqlite_schema(req.schema.as_deref()),
                    &req.table,
                )?;
                validate_row_key(&req.pk, &pk, alias)?;
                let mut stmt = conn.prepare(&sql).map_err(map_sqlite_err)?;
                let is_json = stmt
                    .columns()
                    .next()
                    .is_some_and(|c| is_json_decl_type(c.decl_type()));
                let mut rows = stmt
                    .query(params_from_iter(sql_params.iter()))
                    .map_err(map_sqlite_err)?;
                let Some(row) = rows.next().map_err(map_sqlite_err)? else {
                    return Err(AppError::Validation(
                        "target row not found for primary key".into(),
                    ));
                };
                let vref = row.get_ref(0).map_err(map_sqlite_err)?;
                Ok(value_ref_to_cell(vref, is_json, false))
            })
            .await
    }

    async fn peek_foreign_key(&self, req: &FkPeekRequest) -> Result<Option<RowRecord>, AppError> {
        validate_optional_schema(req.referenced_schema.as_deref())?;
        validate_ident("referenced table", &req.referenced_table)?;
        if req.referenced_columns.is_empty() {
            return Err(AppError::Validation(
                "referenced_columns must not be empty".into(),
            ));
        }
        if req.referenced_columns.len() != req.values.len() {
            return Err(AppError::Validation(
                "referenced_columns and values length mismatch".into(),
            ));
        }

        let mut where_parts = Vec::with_capacity(req.referenced_columns.len());
        let mut bound_cells = Vec::with_capacity(req.values.len());
        for (col, val) in req.referenced_columns.iter().zip(req.values.iter()) {
            validate_ident("referenced column", col)?;
            let quoted = quote_ident(Engine::Sqlite, col);
            match val {
                CellValue::Null => where_parts.push(format!("{quoted} IS NULL")),
                _ => {
                    bound_cells.push(val.clone());
                    where_parts.push(format!("{quoted} = ?"));
                }
            }
        }

        let sql = format!(
            "SELECT * FROM {} WHERE {} LIMIT 1",
            quote_qualified(
                Engine::Sqlite,
                req.referenced_schema.as_deref(),
                &req.referenced_table
            ),
            where_parts.join(" AND ")
        );
        let sql_params = cells_to_sql_values(&bound_cells)?;

        self.worker
            .call(move |conn| {
                let mut stmt = conn.prepare(&sql).map_err(map_sqlite_err)?;
                let col_names: Vec<String> = stmt.columns().map(|c| c.name().to_string()).collect();
                let json_flags: Vec<bool> = stmt
                    .columns()
                    .map(|c| is_json_decl_type(c.decl_type()))
                    .collect();

                let mut rows = stmt
                    .query(params_from_iter(sql_params.iter()))
                    .map_err(map_sqlite_err)?;
                let Some(row) = rows.next().map_err(map_sqlite_err)? else {
                    return Ok(None);
                };

                let mut values = Vec::with_capacity(col_names.len());
                for idx in 0..col_names.len() {
                    let vref = row.get_ref(idx).map_err(map_sqlite_err)?;
                    let is_json = json_flags.get(idx).copied().unwrap_or(false);
                    values.push(value_ref_to_cell(vref, is_json, true));
                }

                Ok(Some(RowRecord {
                    columns: col_names,
                    values,
                }))
            })
            .await
    }

    async fn commit_staged_changes(
        &self,
        schema: Option<&str>,
        table: &str,
        ops: &[StagedOp],
    ) -> Result<CommitSummary, AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }

        let bound_stmts = build_staged_statements(Engine::Sqlite, schema, table, ops)?;
        if bound_stmts.is_empty() {
            return Ok(CommitSummary {
                deleted: 0,
                updated: 0,
                inserted: 0,
                elapsed_ms: 0,
            });
        }

        let num_deletes = ops
            .iter()
            .filter(|op| matches!(op, StagedOp::Delete { .. }))
            .count();
        let num_updates = ops
            .iter()
            .filter(|op| matches!(op, StagedOp::Update { .. }))
            .count();

        let mut prepared_params = Vec::with_capacity(bound_stmts.len());
        for stmt in &bound_stmts {
            prepared_params.push(cells_to_sql_values(&stmt.params)?);
        }

        let keys: Vec<_> = ops
            .iter()
            .filter_map(|op| match op {
                StagedOp::Delete { pk } | StagedOp::Update { pk, .. } => Some(pk.clone()),
                StagedOp::Insert { .. } => None,
            })
            .collect();
        let schema = effective_sqlite_schema(schema).to_owned();
        let table = table.to_owned();
        self.worker
            .call(move |conn| {
                let started = Instant::now();
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(map_sqlite_err)?;

                if !keys.is_empty() {
                    let (pk, alias) = table_identity(&tx, &schema, &table)?;
                    for key in &keys {
                        validate_row_key(key, &pk, alias)?;
                    }
                }
                let mut deleted = 0u64;
                let mut updated = 0u64;
                let mut inserted = 0u64;

                for (idx, (stmt, params)) in
                    bound_stmts.iter().zip(prepared_params.iter()).enumerate()
                {
                    let affected = tx
                        .execute(&stmt.sql, params_from_iter(params.iter()))
                        .map_err(map_sqlite_err)? as u64;

                    if stmt.expect_one_row && affected != 1 {
                        return Err(AppError::ConcurrentModification {
                            expected: 1,
                            actual: affected,
                        });
                    }

                    if idx < num_deletes {
                        deleted += affected;
                    } else if idx < num_deletes + num_updates {
                        updated += affected;
                    } else {
                        inserted += affected;
                    }
                }

                tx.commit().map_err(map_sqlite_err)?;
                Ok(CommitSummary {
                    deleted,
                    updated,
                    inserted,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            })
            .await
    }

    async fn stream_table_export(
        &self,
        req: &TableExportRequest,
        cancel: Arc<AtomicBool>,
        on_progress: ExportProgressFn,
    ) -> Result<ExportSummary, AppError> {
        let mut query = build_export_query(Engine::Sqlite, req)?;
        let sql_params = cells_to_sql_values(&query.params)?;
        let req_clone = req.clone();

        let progress_cancel = cancel.clone();
        let run_export = move |conn: &mut Connection| {
            with_cancellation(conn, progress_cancel, |conn| {
                validate_export_destination(conn, Path::new(&req_clone.dest_path))?;
                if req_clone.format == ExportFormat::SqlInsert {
                    let (columns, _) = query_table_columns(
                        conn,
                        effective_sqlite_schema(req_clone.schema.as_deref()),
                        &req_clone.table,
                    )?;
                    let projection: Vec<_> = columns
                        .iter()
                        .filter(|col| col.hidden == 0)
                        .map(|col| quote_ident(Engine::Sqlite, &col.name))
                        .collect();
                    query.sql = query.sql.replacen(
                        "SELECT * FROM ",
                        &format!("SELECT {} FROM ", projection.join(", ")),
                        1,
                    );
                }
                let mut stmt = conn.prepare(&query.sql).map_err(map_sqlite_err)?;
                let columns: Vec<String> = stmt.columns().map(|c| c.name().to_string()).collect();
                let json_flags: Vec<bool> = stmt
                    .columns()
                    .map(|c| is_json_decl_type(c.decl_type()))
                    .collect();
                let col_count = columns.len();

                let mut rows_cursor = stmt
                    .query(params_from_iter(sql_params.iter()))
                    .map_err(map_sqlite_err)?;

                let row_iter = std::iter::from_fn(|| match rows_cursor.next() {
                    Ok(Some(row)) => {
                        let mut cells = Vec::with_capacity(col_count);
                        for idx in 0..col_count {
                            match row.get_ref(idx) {
                                Ok(vref) => {
                                    let is_json = json_flags.get(idx).copied().unwrap_or(false);
                                    cells.push(value_ref_to_cell(vref, is_json, false));
                                }
                                Err(err) => return Some(Err(map_sqlite_err(err))),
                            }
                        }
                        Some(Ok(cells))
                    }
                    Ok(None) => None,
                    Err(err) => Some(Err(map_sqlite_err(err))),
                });

                write_rows_to_path(
                    req_clone.format,
                    Engine::Sqlite,
                    req_clone.schema.as_deref(),
                    &req_clone.table,
                    &columns,
                    row_iter,
                    Path::new(&req_clone.dest_path),
                    &cancel,
                    on_progress,
                )
            })
        };

        // For file-backed databases, stream on a dedicated short-lived read-only connection
        // so large exports never stall interactive browsing on the shared worker.
        if self.path != Path::new(":memory:") && self.path.exists() {
            let path = self.path.clone();
            tokio::task::spawn_blocking(move || {
                let mut export_conn = open_sqlite_connection(&path, true)?;
                run_export(&mut export_conn)
            })
            .await
            .map_err(|e| AppError::Io(format!("export worker join error: {e}")))?
        } else {
            self.worker.call(run_export).await
        }
    }

    async fn open_sql_session(&self, session_id: String) -> Result<Arc<dyn SqlSession>, AppError> {
        if self
            .sessions
            .lock()
            .map_err(|_| AppError::Connection("sessions lock poisoned".into()))?
            .is_none()
        {
            return Err(AppError::Connection("SQLite driver disconnected".into()));
        }
        let path = self.path.clone();
        let read_only = self.read_only;
        let session = Arc::new(
            tokio::task::spawn_blocking(move || SqliteSession::open(&path, read_only, &session_id))
                .await
                .map_err(|e| {
                    AppError::Connection(format!("SQLite session startup failed: {e}"))
                })??,
        );
        let mut guard = self
            .sessions
            .lock()
            .map_err(|_| AppError::Connection("sessions lock poisoned".into()))?;
        let sessions = guard
            .as_mut()
            .ok_or_else(|| AppError::Connection("SQLite driver disconnected".into()))?;
        sessions.retain(|w| w.strong_count() > 0);
        sessions.push(Arc::downgrade(&session));
        Ok(session)
    }

    async fn create_database(&self, req: &CreateDatabaseRequest) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let _ = crate::sql::ddl::render_create_database(Engine::Sqlite, req)?;
        Ok(())
    }

    async fn drop_database(&self, name: &str) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let _ = crate::sql::ddl::render_drop_database(Engine::Sqlite, name)?;
        Ok(())
    }

    async fn create_table(&self, req: &CreateTableRequest) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let statements = crate::sql::ddl::render_create_table(Engine::Sqlite, req)?;
        self.worker
            .call(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(map_sqlite_err)?;
                for sql in &statements {
                    tx.execute_batch(sql).map_err(map_sqlite_err)?;
                }
                tx.commit().map_err(map_sqlite_err)?;
                Ok(())
            })
            .await
    }

    async fn rename_table(
        &self,
        schema: Option<&str>,
        old_name: &str,
        new_name: &str,
    ) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let statements =
            crate::sql::ddl::render_rename_table(Engine::Sqlite, schema, old_name, new_name)?;
        self.worker
            .call(move |conn| {
                for sql in &statements {
                    conn.execute_batch(sql).map_err(map_sqlite_err)?;
                }
                Ok(())
            })
            .await
    }

    async fn truncate_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let statements = crate::sql::ddl::render_truncate_table(Engine::Sqlite, schema, table)?;
        self.worker
            .call(move |conn| {
                for sql in &statements {
                    conn.execute_batch(sql).map_err(map_sqlite_err)?;
                }
                Ok(())
            })
            .await
    }

    async fn drop_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let statements = crate::sql::ddl::render_drop_table(Engine::Sqlite, schema, table)?;
        self.worker
            .call(move |conn| {
                for sql in &statements {
                    conn.execute_batch(sql).map_err(map_sqlite_err)?;
                }
                Ok(())
            })
            .await
    }

    async fn apply_table_ddl(
        &self,
        schema: Option<&str>,
        table: &str,
        ops: &[TableDdlOp],
    ) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        if ops.is_empty() {
            return Ok(());
        }
        let statements = crate::sql::ddl::render_table_ddl(Engine::Sqlite, schema, table, ops)?;
        if statements.is_empty() {
            return Ok(());
        }
        self.worker
            .call(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(map_sqlite_err)?;
                for sql in &statements {
                    tx.execute_batch(sql).map_err(map_sqlite_err)?;
                }
                tx.commit().map_err(map_sqlite_err)?;
                Ok(())
            })
            .await
    }

    async fn disconnect(&self) -> Result<(), AppError> {
        let open_sessions: Vec<Arc<SqliteSession>> = {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| AppError::Connection("sessions lock poisoned".into()))?;
            guard
                .take()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|w| w.upgrade())
                .collect()
        };

        let _ = futures_util::future::join_all(open_sessions.iter().map(|session| session.close()))
            .await;
        self.worker.shutdown_bounded().await
    }
}

#[derive(Default)]
struct ExecTracker {
    closed: bool,
    active_exec_id: Option<String>,
    pending: HashMap<String, Arc<AtomicBool>>,
    buffer: Arc<ResultBufferStore>,
}

struct ActiveExecGuard<'a> {
    tracker: &'a Mutex<ExecTracker>,
    exec_id: String,
}

impl Drop for ActiveExecGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.tracker.lock() {
            guard.active_exec_id = None;
            guard.pending.remove(&self.exec_id);
        }
    }
}

pub struct SqliteSession {
    worker: Arc<SqliteWorker>,
    in_tx: Arc<AtomicBool>,
    exec_tracker: Arc<Mutex<ExecTracker>>,
}

impl SqliteSession {
    fn open(path: &Path, read_only: bool, session_id: &str) -> Result<Self, AppError> {
        let thread_name = format!("dbtinker-sqlite-session-{session_id}");
        let worker = Arc::new(SqliteWorker::spawn(
            path.to_path_buf(),
            read_only,
            &thread_name,
        )?);
        Ok(Self {
            worker,
            in_tx: Arc::new(AtomicBool::new(false)),
            exec_tracker: Arc::new(Mutex::new(ExecTracker::default())),
        })
    }
}

#[async_trait]
impl SqlSession for SqliteSession {
    async fn execute_statements(
        &self,
        exec_id: &str,
        statements: Vec<String>,
        row_limit: usize,
    ) -> Result<ExecutionBatchResult, AppError> {
        let effective_limit = clamp_sql_row_limit(row_limit);
        let exec_id_owned = exec_id.to_string();
        let tracker = self.exec_tracker.clone();
        let in_tx_flag = self.in_tx.clone();
        let response = {
            let mut state = self
                .exec_tracker
                .lock()
                .map_err(|_| AppError::Connection("execution tracker lock poisoned".into()))?;
            if state.closed {
                return Err(AppError::Connection("SQL session closed".into()));
            }
            if state.pending.contains_key(exec_id) {
                return Err(AppError::Validation(format!(
                    "execution '{exec_id}' is already pending"
                )));
            }
            let cancelled = Arc::new(AtomicBool::new(false));
            let buffer = Arc::new(ResultBufferStore::new());
            let actor_cancelled = cancelled.clone();
            let actor_buffer = buffer.clone();
            let response = self.worker.submit(move |conn| {
                let _exec_guard = ActiveExecGuard {
                    tracker: &tracker,
                    exec_id: exec_id_owned.clone(),
                };
                tracker
                    .lock()
                    .map_err(|_| AppError::Connection("execution tracker lock poisoned".into()))?
                    .active_exec_id = Some(exec_id_owned);
                let result = with_cancellation(conn, actor_cancelled.clone(), |conn| {
                    execute_batch(conn, statements, effective_limit, &actor_buffer, &|| {
                        actor_cancelled.load(Ordering::Acquire)
                    })
                });
                if tracker.lock().is_ok_and(|state| !state.closed) {
                    in_tx_flag.store(!conn.is_autocommit(), Ordering::Release);
                }
                result
            })?;
            state.pending.insert(exec_id.to_owned(), cancelled);
            // Finishing actors retain their own buffers, so they cannot publish into the next run.
            state.buffer = buffer;
            response
        };
        response
            .await
            .map_err(|_| AppError::Connection("SQLite worker dropped response".into()))?
    }

    async fn cancel_execution(&self, exec_id: &str) -> Result<(), AppError> {
        let state = self
            .exec_tracker
            .lock()
            .map_err(|_| AppError::Connection("execution tracker lock poisoned".into()))?;
        if let Some(flag) = state.pending.get(exec_id) {
            flag.store(true, Ordering::Release);
            if state.active_exec_id.as_deref() == Some(exec_id) {
                self.worker.interrupt();
            }
        }
        Ok(())
    }

    fn in_transaction(&self) -> bool {
        self.in_tx.load(Ordering::Acquire)
    }

    async fn fetch_buffered_cell(
        &self,
        result_id: &str,
        row_idx: usize,
        col_idx: usize,
    ) -> Result<CellValue, AppError> {
        self.exec_tracker
            .lock()
            .map_err(|_| AppError::Connection("execution tracker lock poisoned".into()))?
            .buffer
            .get_cell(result_id, row_idx, col_idx)
    }

    async fn export_buffered_result(
        &self,
        result_id: &str,
        format: ExportFormat,
        table_name: &str,
        dest_path: &Path,
    ) -> Result<ExportSummary, AppError> {
        let buffer = self
            .exec_tracker
            .lock()
            .map_err(|_| AppError::Connection("execution tracker lock poisoned".into()))?
            .buffer
            .clone();
        let result_id = result_id.to_string();
        let table_name = table_name.to_string();
        let dest_path = dest_path.to_path_buf();

        let check_path = dest_path.clone();
        self.worker
            .call(move |conn| validate_export_destination(conn, &check_path))
            .await?;
        tokio::task::spawn_blocking(move || {
            buffer.export_result(Engine::Sqlite, &result_id, format, &table_name, &dest_path)
        })
        .await
        .map_err(|e| AppError::Io(format!("buffered export worker error: {e}")))?
    }

    async fn close(&self) -> Result<(), AppError> {
        {
            let mut state = self
                .exec_tracker
                .lock()
                .map_err(|_| AppError::Connection("execution tracker lock poisoned".into()))?;
            state.closed = true;
            state.buffer = Arc::default();
            for flag in state.pending.values() {
                flag.store(true, Ordering::Release);
            }
        }
        self.in_tx.store(false, Ordering::Release);
        self.worker.shutdown_bounded().await
    }
}

fn execute_batch(
    conn: &Connection,
    statements: Vec<String>,
    effective_limit: usize,
    buffer: &ResultBufferStore,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<ExecutionBatchResult, AppError> {
    let batch_started = Instant::now();
    let mut results = Vec::with_capacity(statements.len());
    let mut stopped_on_error = false;
    let mut budget = super::ResultRowBudget::default();

    for stmt_sql in statements {
        if is_cancelled() {
            if results.is_empty() {
                return Err(AppError::QueryCancelled);
            }
            break;
        }

        let stmt_started = Instant::now();
        let exec_one_res =
            execute_single_statement(conn, &stmt_sql, effective_limit, buffer, &mut budget);

        match exec_one_res {
            Ok(stmt_res) => results.push(stmt_res),
            Err(AppError::QueryCancelled) if results.is_empty() => {
                return Err(AppError::QueryCancelled);
            }
            Err(err) => {
                results.push(StatementResult {
                    result_id: None,
                    statement: stmt_sql,
                    columns: Vec::new(),
                    rows: Vec::new(),
                    rows_affected: None,
                    truncated: false,
                    row_limit: effective_limit,
                    elapsed_ms: stmt_started.elapsed().as_millis() as u64,
                    error: Some(err),
                });
                stopped_on_error = true;
                break;
            }
        }
    }

    let in_transaction = !conn.is_autocommit();

    Ok(ExecutionBatchResult {
        results,
        in_transaction,
        total_elapsed_ms: batch_started.elapsed().as_millis() as u64,
        stopped_on_error,
    })
}

fn execute_single_statement(
    conn: &Connection,
    stmt_sql: &str,
    effective_limit: usize,
    buffer: &ResultBufferStore,
    budget: &mut super::ResultRowBudget,
) -> Result<StatementResult, AppError> {
    let started = Instant::now();
    let mut stmt = conn.prepare(stmt_sql).map_err(map_sqlite_err)?;

    let is_readonly = stmt.readonly();
    let col_count = stmt.column_count();

    if col_count == 0 {
        let affected = stmt.raw_execute().map_err(map_sqlite_err)?;
        return Ok(StatementResult {
            result_id: None,
            statement: stmt_sql.to_string(),
            columns: Vec::new(),
            rows: Vec::new(),
            rows_affected: if is_readonly {
                None
            } else {
                Some(affected as u64)
            },
            truncated: false,
            row_limit: effective_limit,
            elapsed_ms: started.elapsed().as_millis() as u64,
            error: None,
        });
    }

    let columns: Vec<String> = stmt.columns().map(|c| c.name().to_string()).collect();
    let json_flags: Vec<bool> = stmt
        .columns()
        .map(|c| is_json_decl_type(c.decl_type()))
        .collect();

    let mut rows_cursor = stmt.raw_query();
    let mut full_rows = Vec::new();
    let mut display_rows = Vec::new();
    let mut truncated = false;

    loop {
        let next_row = rows_cursor.next().map_err(map_sqlite_err)?;

        let Some(row) = next_row else {
            break;
        };

        if !truncated && full_rows.len() < effective_limit {
            let mut full_cells = Vec::with_capacity(col_count);
            for idx in 0..col_count {
                let vref = row.get_ref(idx).map_err(map_sqlite_err)?;
                let is_json = json_flags.get(idx).copied().unwrap_or(false);
                let full_cell = value_ref_to_cell(vref, is_json, false);
                full_cells.push(full_cell);
            }
            if budget.retain(&full_cells) {
                display_rows.push(full_cells.iter().map(truncate_cell_for_page).collect());
                full_rows.push(full_cells);
                continue;
            }
        }
        truncated = true;
        if is_readonly {
            break;
        }
        // Complete DML RETURNING even after reaching the display budget.
    }
    drop(rows_cursor);

    let rows_affected = if is_readonly {
        None
    } else {
        Some(conn.changes())
    };

    let result_id = Uuid::new_v4().to_string();
    buffer.store_result(result_id.clone(), columns.clone(), full_rows);

    Ok(StatementResult {
        result_id: Some(result_id),
        statement: stmt_sql.to_string(),
        columns,
        rows: display_rows,
        rows_affected,
        truncated,
        row_limit: effective_limit,
        elapsed_ms: started.elapsed().as_millis() as u64,
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_open_sqlite_sidecars_and_their_file_aliases() {
        let tmp = tempfile::tempdir().unwrap();
        for (journal_mode, suffixes) in [
            ("WAL", &["-wal", "-shm"][..]),
            ("DELETE", &["-journal"][..]),
        ] {
            let path = tmp.path().join(format!("{journal_mode}.db"));
            let conn = Connection::open(&path).unwrap();
            conn.pragma_update(None, "journal_mode", journal_mode)
                .unwrap();
            conn.execute_batch("CREATE TABLE t(i); BEGIN IMMEDIATE; INSERT INTO t VALUES (1)")
                .unwrap();
            for suffix in suffixes {
                let sidecar = path.with_file_name(format!("{journal_mode}.db{suffix}"));
                let alias = tmp.path().join(format!("alias{suffix}"));
                std::fs::hard_link(&sidecar, &alias).unwrap();
                for destination in [&sidecar, &alias] {
                    assert!(
                        matches!(
                            validate_export_destination(&conn, destination),
                            Err(AppError::Validation(_))
                        ),
                        "allowed {}",
                        destination.display()
                    );
                }
            }
            conn.execute_batch("ROLLBACK").unwrap();
        }
    }

    #[tokio::test]
    async fn sqlite_database_listing_and_switching_reflect_single_file_semantics() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("single.db");
        let driver = SqliteDriver::connect(&path, false).unwrap();
        assert_eq!(driver.current_database().await.unwrap(), None);
        let version = driver.server_version().await.unwrap();
        assert!(
            version
                .as_deref()
                .is_some_and(|v| v.starts_with("3.")),
            "expected SQLite 3.x version, got {version:?}"
        );
        assert!(driver.list_databases().await.unwrap().is_empty());
        assert!(matches!(
            driver.switch_database("other").await,
            Err(AppError::Validation(_))
        ));
        driver.disconnect().await.unwrap();
    }
}
