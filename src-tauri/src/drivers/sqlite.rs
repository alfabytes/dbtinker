use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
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
use crate::sql::dml::build_staged_statements;
use crate::sql::{
    build_table_count, build_table_select, quote_ident, quote_qualified, validate_ident,
    validate_optional_schema,
};
use crate::types::{
    CellValue, CheckConstraintInfo, ColumnInfo, CommitSummary, Engine, ExecutionBatchResult,
    ExportFormat, ExportSummary, FkPeekRequest, ForeignKeyInfo, IndexInfo, ObjectDefinition,
    ObjectKind, RowRecord, SchemaNode, SchemaTree, StagedOp, StatementResult,
    TableCellFetchRequest, TableExportRequest, TablePage, TablePageRequest, TableStructure,
    TableSummary,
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

    async fn call<T, F>(&self, f: F) -> Result<T, AppError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, AppError> + Send + 'static,
    {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let sender = {
            let guard = self
                .sender
                .lock()
                .map_err(|_| AppError::Connection("SQLite worker lock poisoned".into()))?;
            guard
                .clone()
                .ok_or_else(|| AppError::Connection("SQLite connection is closed".into()))?
        };

        sender
            .send(WorkerCommand::Run(Box::new(move |conn| {
                let _ = tx.send(f(conn));
            })))
            .map_err(|_| AppError::Connection("SQLite worker thread terminated".into()))?;

        rx.await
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

    let conn = Connection::open_with_flags(path, flags)
        .map_err(|e| AppError::Connection(e.to_string()))?;
    conn.busy_timeout(BUSY_TIMEOUT)
        .map_err(|e| AppError::Connection(e.to_string()))?;

    if !read_only {
        conn.execute_batch("PRAGMA foreign_keys = ON;")
            .map_err(|e| AppError::Connection(e.to_string()))?;
    }

    Ok(conn)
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
}

fn query_table_columns(
    conn: &Connection,
    schema_name: &str,
    table_name: &str,
) -> Result<(Vec<RawColumnMeta>, Vec<String>), AppError> {
    let pragma_sql = format!(
        "PRAGMA {}.table_info({})",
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
        .map(|c| ColumnInfo {
            name: c.name.clone(),
            data_type: c.data_type.clone(),
            nullable: !c.notnull && c.pk_order == 0,
            default_expr: c.default_expr.clone(),
            is_primary_key: c.pk_order > 0,
            is_foreign_key: fk_col_set.contains(c.name.as_str()),
            comment: None,
        })
        .collect()
}

pub struct SqliteDriver {
    path: PathBuf,
    read_only: bool,
    worker: Arc<SqliteWorker>,
    sessions: Mutex<Vec<Weak<SqliteSession>>>,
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
            sessions: Mutex::new(Vec::new()),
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
                            raw_cols.into_iter().map(|c| c.name).collect();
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

                // Row editability & `_rowid_` fallback per Ruling #2:
                // (a) explicit PK columns when present (including WITHOUT ROWID tables, no `_rowid_`)
                // (b) else `_rowid_` fallback when `SELECT "_rowid_" FROM ... LIMIT 0` succeeds
                // (c) else read-only (views, or tables/virtual tables lacking both explicit PK & `_rowid_`)
                let (primary_key, editable, read_only_reason, use_rowid) =
                    if kind == ObjectKind::View {
                        (
                            Vec::new(),
                            false,
                            Some("Read-only (view)".to_string()),
                            false,
                        )
                    } else if !explicit_pk.is_empty() {
                        if conn_read_only {
                            (
                                explicit_pk,
                                false,
                                Some("Read-only connection".to_string()),
                                false,
                            )
                        } else {
                            (explicit_pk, true, None, false)
                        }
                    } else {
                        let has_shadow_col = columns
                            .iter()
                            .any(|c| c.name.eq_ignore_ascii_case("_rowid_"));
                        let probe_sql = format!(
                            "SELECT \"_rowid_\" FROM {} LIMIT 0",
                            quote_qualified(
                                Engine::Sqlite,
                                req_clone.schema.as_deref(),
                                &req_clone.table
                            )
                        );
                        let has_rowid = !has_shadow_col && conn.prepare(&probe_sql).is_ok();
                        if has_rowid {
                            if conn_read_only {
                                (
                                    vec!["_rowid_".to_string()],
                                    false,
                                    Some("Read-only connection".to_string()),
                                    true,
                                )
                            } else {
                                (vec!["_rowid_".to_string()], true, None, true)
                            }
                        } else {
                            (
                                Vec::new(),
                                false,
                                Some("Read-only (no primary key)".to_string()),
                                false,
                            )
                        }
                    };

                if use_rowid {
                    columns.insert(
                        0,
                        ColumnInfo {
                            name: "_rowid_".into(),
                            data_type: "INTEGER".into(),
                            nullable: false,
                            default_expr: None,
                            is_primary_key: true,
                            is_foreign_key: false,
                            comment: None,
                        },
                    );
                    if let Some(rest) = select_query.sql.strip_prefix("SELECT * FROM ") {
                        select_query.sql = format!("SELECT \"_rowid_\", * FROM {rest}");
                    }
                }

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
                let col_count = stmt.column_count();
                let json_flags: Vec<bool> = stmt
                    .columns()
                    .map(|c| is_json_decl_type(c.decl_type()))
                    .collect();

                let mut rows_cursor = stmt
                    .query(params_from_iter(select_params.iter()))
                    .map_err(map_sqlite_err)?;
                let mut rows = Vec::new();
                while let Some(row) = rows_cursor.next().map_err(map_sqlite_err)? {
                    let mut cells = Vec::with_capacity(col_count);
                    for idx in 0..col_count {
                        let vref = row.get_ref(idx).map_err(map_sqlite_err)?;
                        let is_json = json_flags.get(idx).copied().unwrap_or(false);
                        cells.push(value_ref_to_cell(vref, is_json, true));
                    }
                    rows.push(cells);
                }

                let clamped_page_size = req_clone.page_size.clamp(1, 1_000);
                Ok(TablePage {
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

        let mut where_parts = Vec::with_capacity(req.pk.len());
        let mut bound_cells = Vec::with_capacity(req.pk.len());
        for (pk_col, pk_val) in &req.pk {
            validate_ident("primary key column", pk_col)?;
            let quoted_pk = quote_ident(Engine::Sqlite, pk_col);
            match pk_val {
                CellValue::Null => where_parts.push(format!("{quoted_pk} IS NULL")),
                _ => {
                    bound_cells.push(pk_val.clone());
                    where_parts.push(format!("{quoted_pk} = ?"));
                }
            }
        }

        let sql = format!(
            "SELECT {} FROM {} WHERE {} LIMIT 1",
            quote_ident(Engine::Sqlite, &req.column),
            quote_qualified(Engine::Sqlite, req.schema.as_deref(), &req.table),
            where_parts.join(" AND ")
        );
        let sql_params = cells_to_sql_values(&bound_cells)?;

        self.worker
            .call(move |conn| {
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

        self.worker
            .call(move |conn| {
                let started = Instant::now();
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(map_sqlite_err)?;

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
        let query = build_export_query(Engine::Sqlite, req)?;
        let sql_params = cells_to_sql_values(&query.params)?;
        let req_clone = req.clone();

        let run_export = move |conn: &mut Connection| -> Result<ExportSummary, AppError> {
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
        let session = Arc::new(SqliteSession::open(
            &self.path,
            self.read_only,
            &session_id,
        )?);
        if let Ok(mut guard) = self.sessions.lock() {
            guard.retain(|w| w.strong_count() > 0);
            guard.push(Arc::downgrade(&session));
        }
        Ok(session)
    }

    async fn disconnect(&self) -> Result<(), AppError> {
        let open_sessions: Vec<Arc<SqliteSession>> = {
            let mut guard = self
                .sessions
                .lock()
                .map_err(|_| AppError::Connection("sessions lock poisoned".into()))?;
            guard.drain(..).filter_map(|w| w.upgrade()).collect()
        };

        for session in open_sessions {
            let _ = session.close().await;
        }

        self.worker.shutdown(true).await
    }
}

#[derive(Default)]
struct ExecTracker {
    active_exec_id: Option<String>,
    cancelled_exec_ids: HashSet<String>,
}

struct ActiveExecGuard<'a> {
    tracker: &'a Mutex<ExecTracker>,
    exec_id: String,
}

impl Drop for ActiveExecGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.tracker.lock() {
            if guard.active_exec_id.as_deref() == Some(self.exec_id.as_str()) {
                guard.active_exec_id = None;
            }
            guard.cancelled_exec_ids.remove(&self.exec_id);
        }
    }
}

pub struct SqliteSession {
    worker: Arc<SqliteWorker>,
    in_tx: Arc<AtomicBool>,
    buffer: Arc<ResultBufferStore>,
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
            buffer: Arc::new(ResultBufferStore::new()),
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
        self.buffer.clear();
        let effective_limit = clamp_sql_row_limit(row_limit);

        {
            let mut guard = self
                .exec_tracker
                .lock()
                .map_err(|_| AppError::Connection("execution tracker lock poisoned".into()))?;
            if guard.cancelled_exec_ids.remove(exec_id) {
                return Err(AppError::QueryCancelled);
            }
            guard.active_exec_id = Some(exec_id.to_string());
        }

        let exec_id_owned = exec_id.to_string();
        let tracker = self.exec_tracker.clone();
        let in_tx_flag = self.in_tx.clone();
        let buffer = self.buffer.clone();

        self.worker
            .call(move |conn| {
                let _exec_guard = ActiveExecGuard {
                    tracker: &tracker,
                    exec_id: exec_id_owned.clone(),
                };

                let batch_started = Instant::now();
                let mut results = Vec::with_capacity(statements.len());
                let mut stopped_on_error = false;

                let is_cancelled = || -> bool {
                    tracker
                        .lock()
                        .map(|g| g.cancelled_exec_ids.contains(&exec_id_owned))
                        .unwrap_or(false)
                };

                for stmt_sql in statements {
                    if is_cancelled() {
                        in_tx_flag.store(!conn.is_autocommit(), Ordering::Release);
                        return Err(AppError::QueryCancelled);
                    }

                    let stmt_started = Instant::now();
                    let exec_one_res = execute_single_statement(
                        conn,
                        &stmt_sql,
                        effective_limit,
                        &buffer,
                        &is_cancelled,
                    );

                    match exec_one_res {
                        Ok(stmt_res) => results.push(stmt_res),
                        Err(AppError::QueryCancelled) => {
                            in_tx_flag.store(!conn.is_autocommit(), Ordering::Release);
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
                in_tx_flag.store(in_transaction, Ordering::Release);

                Ok(ExecutionBatchResult {
                    results,
                    in_transaction,
                    total_elapsed_ms: batch_started.elapsed().as_millis() as u64,
                    stopped_on_error,
                })
            })
            .await
    }

    async fn cancel_execution(&self, exec_id: &str) -> Result<(), AppError> {
        let should_interrupt = {
            let mut guard = self
                .exec_tracker
                .lock()
                .map_err(|_| AppError::Connection("execution tracker lock poisoned".into()))?;
            guard.cancelled_exec_ids.insert(exec_id.to_string());
            guard.active_exec_id.as_deref() == Some(exec_id)
        };

        if should_interrupt {
            self.worker.interrupt();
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
        self.buffer.get_cell(result_id, row_idx, col_idx)
    }

    async fn export_buffered_result(
        &self,
        result_id: &str,
        format: ExportFormat,
        table_name: &str,
        dest_path: &Path,
    ) -> Result<ExportSummary, AppError> {
        let buffer = self.buffer.clone();
        let result_id = result_id.to_string();
        let table_name = table_name.to_string();
        let dest_path = dest_path.to_path_buf();

        tokio::task::spawn_blocking(move || {
            buffer.export_result(Engine::Sqlite, &result_id, format, &table_name, &dest_path)
        })
        .await
        .map_err(|e| AppError::Io(format!("buffered export worker error: {e}")))?
    }

    async fn close(&self) -> Result<(), AppError> {
        self.buffer.clear();
        let res = self.worker.shutdown(true).await;
        self.in_tx.store(false, Ordering::Release);
        res
    }
}

fn execute_single_statement(
    conn: &Connection,
    stmt_sql: &str,
    effective_limit: usize,
    buffer: &ResultBufferStore,
    is_cancelled: &dyn Fn() -> bool,
) -> Result<StatementResult, AppError> {
    let started = Instant::now();
    let mut stmt = conn.prepare(stmt_sql).map_err(|e| {
        if is_cancelled() {
            AppError::QueryCancelled
        } else {
            map_sqlite_err(e)
        }
    })?;

    let is_readonly = stmt.readonly();
    let col_count = stmt.column_count();

    if col_count == 0 {
        let affected = stmt.raw_execute().map_err(|e| {
            if is_cancelled() {
                AppError::QueryCancelled
            } else {
                map_sqlite_err(e)
            }
        })?;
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
        if is_cancelled() {
            return Err(AppError::QueryCancelled);
        }

        let next_row = rows_cursor.next().map_err(|e| {
            if is_cancelled() {
                AppError::QueryCancelled
            } else {
                map_sqlite_err(e)
            }
        })?;

        let Some(row) = next_row else {
            break;
        };

        if full_rows.len() < effective_limit {
            let mut full_cells = Vec::with_capacity(col_count);
            let mut page_cells = Vec::with_capacity(col_count);
            for idx in 0..col_count {
                let vref = row.get_ref(idx).map_err(map_sqlite_err)?;
                let is_json = json_flags.get(idx).copied().unwrap_or(false);
                let full_cell = value_ref_to_cell(vref, is_json, false);
                let page_cell = truncate_cell_for_page(&full_cell);
                full_cells.push(full_cell);
                page_cells.push(page_cell);
            }
            full_rows.push(full_cells);
            display_rows.push(page_cells);
        } else {
            truncated = true;
            if is_readonly {
                break;
            }
            // For DML RETURNING statements, finish stepping remaining rows so all writes complete.
        }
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
