use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Instant;

use async_trait::async_trait;
use duckdb::types::{Value as DuckValue, ValueRef};
use duckdb::{params_from_iter, AccessMode, Config, Connection};
use uuid::Uuid;

use crate::drivers::{
    clamp_sql_row_limit, truncate_cell_for_page, DatabaseDriver, ExportProgressFn,
    ResultBufferStore, SqlSession,
};
use crate::error::AppError;
use crate::export::{build_export_query, write_rows_to_path};
use crate::sql::ddl::{
    render_create_table, render_drop_table, render_rename_table, render_table_ddl,
    render_truncate_table,
};
use crate::sql::dml::{build_pk_predicate_bound, build_staged_statements};
use crate::sql::{
    build_table_count, build_table_select, quote_ident, quote_qualified, validate_ident,
    validate_optional_schema,
};
use crate::types::{
    CellValue, ColumnInfo, CommitSummary, CreateDatabaseRequest, CreateTableRequest, Engine,
    ExecutionBatchResult, ExportFormat, ExportSummary, FkPeekRequest, IndexInfo, ObjectDefinition,
    ObjectKind, RowRecord, SchemaNode, SchemaTree, StagedOp, StatementResult,
    TableCellFetchRequest, TableDdlOp, TableExportRequest, TablePage, TablePageRequest,
    TableStructure, TableSummary,
};

enum WorkerMsg {
    Run(Box<dyn FnOnce(&mut Connection) + Send>),
    Shutdown(tokio::sync::oneshot::Sender<()>),
}

struct DuckWorker {
    tx: Mutex<Option<mpsc::Sender<WorkerMsg>>>,
    handle: Mutex<Option<std::thread::JoinHandle<()>>>,
}

impl DuckWorker {
    fn spawn(path: String, read_only: bool, name: &str) -> Result<Self, AppError> {
        let (tx, rx) = mpsc::channel::<WorkerMsg>();
        let (init_tx, init_rx) = mpsc::sync_channel::<Result<(), AppError>>(1);
        let handle = std::thread::Builder::new()
            .name(name.to_string())
            .spawn(move || {
                let opened = open_duckdb(&path, read_only);
                let mut conn = match opened {
                    Ok(c) => {
                        let _ = init_tx.send(Ok(()));
                        c
                    }
                    Err(err) => {
                        let _ = init_tx.send(Err(err));
                        return;
                    }
                };
                while let Ok(msg) = rx.recv() {
                    match msg {
                        WorkerMsg::Run(job) => job(&mut conn),
                        WorkerMsg::Shutdown(reply) => {
                            drop(conn);
                            let _ = reply.send(());
                            return;
                        }
                    }
                }
            })
            .map_err(|err| AppError::Connection(format!("DuckDB worker spawn failed: {err}")))?;

        init_rx
            .recv()
            .map_err(|_| AppError::Connection("DuckDB worker exited during startup".into()))??;

        Ok(Self {
            tx: Mutex::new(Some(tx)),
            handle: Mutex::new(Some(handle)),
        })
    }

    async fn run<T, F>(&self, f: F) -> Result<T, AppError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Connection) -> Result<T, AppError> + Send + 'static,
    {
        let sender = {
            let guard = self
                .tx
                .lock()
                .map_err(|_| AppError::Connection("DuckDB lock poisoned".into()))?;
            guard
                .as_ref()
                .cloned()
                .ok_or_else(|| AppError::Connection("DuckDB connection is closed".into()))?
        };
        let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
        sender
            .send(WorkerMsg::Run(Box::new(move |conn| {
                let _ = reply_tx.send(f(conn));
            })))
            .map_err(|_| AppError::Connection("DuckDB worker is closed".into()))?;
        reply_rx
            .await
            .map_err(|_| AppError::Connection("DuckDB worker disconnected".into()))?
    }

    async fn close(&self) {
        let sender = self.tx.lock().ok().and_then(|mut g| g.take());
        if let Some(tx) = sender {
            let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
            if tx.send(WorkerMsg::Shutdown(reply_tx)).is_ok() {
                let _ = reply_rx.await;
            }
        }
        if let Some(handle) = self.handle.lock().ok().and_then(|mut g| g.take()) {
            let _ = tokio::task::spawn_blocking(move || {
                let _ = handle.join();
            })
            .await;
        }
    }
}

fn open_duckdb(path: &str, read_only: bool) -> Result<Connection, AppError> {
    let trimmed = path.trim();
    let is_memory = trimmed.is_empty() || trimmed == ":memory:";
    let mut cfg = Config::default();
    if read_only && !is_memory {
        cfg = cfg
            .access_mode(AccessMode::ReadOnly)
            .map_err(|err| AppError::Connection(format!("DuckDB: {err}")))?;
    }
    let conn = if is_memory {
        Connection::open_in_memory_with_flags(cfg)
    } else {
        Connection::open_with_flags(trimmed, cfg)
    }
    .map_err(|err| AppError::Connection(format!("DuckDB: {err}")))?;
    Ok(conn)
}

fn duck_err(err: duckdb::Error) -> AppError {
    AppError::Sql {
        message: err.to_string(),
        line: None,
        column: None,
    }
}

fn value_ref_to_cell(val: ValueRef<'_>) -> CellValue {
    match val {
        ValueRef::Null => CellValue::Null,
        ValueRef::Boolean(b) => CellValue::Bool(b),
        ValueRef::TinyInt(n) => CellValue::Int(n.to_string()),
        ValueRef::SmallInt(n) => CellValue::Int(n.to_string()),
        ValueRef::Int(n) => CellValue::Int(n.to_string()),
        ValueRef::BigInt(n) => CellValue::Int(n.to_string()),
        ValueRef::HugeInt(n) => CellValue::Int(n.to_string()),
        ValueRef::UTinyInt(n) => CellValue::Int(n.to_string()),
        ValueRef::USmallInt(n) => CellValue::Int(n.to_string()),
        ValueRef::UInt(n) => CellValue::Int(n.to_string()),
        ValueRef::UBigInt(n) => CellValue::Int(n.to_string()),
        ValueRef::Float(f) => CellValue::Float(f64::from(f)),
        ValueRef::Double(f) => CellValue::Float(f),
        ValueRef::Decimal(d) => CellValue::Decimal(d.to_string()),
        ValueRef::Text(bytes) => {
            let s = String::from_utf8_lossy(bytes);
            CellValue::Text {
                byte_len: s.len(),
                value: s.into_owned(),
                truncated: false,
            }
        }
        ValueRef::Blob(bytes) => CellValue::binary_from_bytes(bytes),
        other => {
            let owned = other.to_owned();
            let s = format_duck_value(&owned);
            CellValue::Text {
                byte_len: s.len(),
                value: s,
                truncated: false,
            }
        }
    }
}

fn format_duck_value(v: &DuckValue) -> String {
    match v {
        DuckValue::Null => "NULL".into(),
        DuckValue::Boolean(b) => b.to_string(),
        DuckValue::TinyInt(n) => n.to_string(),
        DuckValue::SmallInt(n) => n.to_string(),
        DuckValue::Int(n) => n.to_string(),
        DuckValue::BigInt(n) => n.to_string(),
        DuckValue::HugeInt(n) => n.to_string(),
        DuckValue::UTinyInt(n) => n.to_string(),
        DuckValue::USmallInt(n) => n.to_string(),
        DuckValue::UInt(n) => n.to_string(),
        DuckValue::UBigInt(n) => n.to_string(),
        DuckValue::Float(f) => f.to_string(),
        DuckValue::Double(f) => f.to_string(),
        DuckValue::Decimal(d) => d.to_string(),
        DuckValue::Text(s) => s.clone(),
        DuckValue::Blob(b) => format!("0x{}", hex::encode(b)),
        other => format!("{other:?}"),
    }
}

fn cell_to_duck_param(cell: &CellValue) -> Result<DuckValue, AppError> {
    match cell {
        CellValue::Null => Ok(DuckValue::Null),
        CellValue::Bool(b) => Ok(DuckValue::Boolean(*b)),
        CellValue::Int(s) => s
            .trim()
            .parse::<i64>()
            .map(DuckValue::BigInt)
            .or_else(|_| s.trim().parse::<i128>().map(DuckValue::HugeInt))
            .map_err(|_| AppError::Validation(format!("invalid integer value '{s}'"))),
        CellValue::Float(f) => Ok(DuckValue::Double(*f)),
        CellValue::Decimal(s) | CellValue::Temporal(s) => Ok(DuckValue::Text(s.clone())),
        CellValue::Text { value, .. } | CellValue::Json { value, .. } => {
            Ok(DuckValue::Text(value.clone()))
        }
        CellValue::Binary { preview_hex, .. } => hex::decode(preview_hex)
            .map(DuckValue::Blob)
            .map_err(|err| AppError::Validation(format!("invalid hex binary: {err}"))),
    }
}

fn read_row_cells(row: &duckdb::Row<'_>, col_count: usize) -> Result<Vec<CellValue>, AppError> {
    let mut cells = Vec::with_capacity(col_count);
    for idx in 0..col_count {
        let val = row.get_ref(idx).map_err(duck_err)?;
        cells.push(value_ref_to_cell(val));
    }
    Ok(cells)
}

fn introspect_duckdb_schema(conn: &mut Connection) -> Result<SchemaTree, AppError> {
    let mut stmt = conn
        .prepare(
            "SELECT table_schema, table_name, table_type \
             FROM information_schema.tables \
             WHERE table_schema NOT IN ('information_schema', 'pg_catalog') \
             ORDER BY table_schema, table_name",
        )
        .map_err(duck_err)?;
    let mut table_rows = stmt.query([]).map_err(duck_err)?;

    let mut schemas: BTreeMap<String, SchemaNode> = BTreeMap::new();
    let mut col_map: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();

    {
        let mut cstmt = conn
            .prepare(
                "SELECT table_schema, table_name, column_name \
                 FROM information_schema.columns \
                 WHERE table_schema NOT IN ('information_schema', 'pg_catalog') \
                 ORDER BY table_schema, table_name, ordinal_position",
            )
            .map_err(duck_err)?;
        let mut crows = cstmt.query([]).map_err(duck_err)?;
        while let Some(row) = crows.next().map_err(duck_err)? {
            let s: String = row.get(0).map_err(duck_err)?;
            let t: String = row.get(1).map_err(duck_err)?;
            let c: String = row.get(2).map_err(duck_err)?;
            col_map.entry((s, t)).or_default().push(c);
        }
    }

    while let Some(row) = table_rows.next().map_err(duck_err)? {
        let schema: String = row.get(0).map_err(duck_err)?;
        let name: String = row.get(1).map_err(duck_err)?;
        let table_type: String = row.get(2).map_err(duck_err)?;
        let kind = if table_type.to_uppercase().contains("VIEW") {
            ObjectKind::View
        } else {
            ObjectKind::Table
        };
        let columns = col_map
            .remove(&(schema.clone(), name.clone()))
            .unwrap_or_default();
        let summary = TableSummary {
            schema: Some(schema.clone()),
            name,
            kind,
            columns,
            primary_key: Vec::new(),
            estimated_rows: None,
        };
        let node = schemas.entry(schema.clone()).or_insert_with(|| SchemaNode {
            name: schema,
            tables: Vec::new(),
            views: Vec::new(),
            functions: Vec::new(),
        });
        match kind {
            ObjectKind::View => node.views.push(summary),
            _ => node.tables.push(summary),
        }
    }

    if schemas.is_empty() {
        schemas.insert(
            "main".into(),
            SchemaNode {
                name: "main".into(),
                tables: Vec::new(),
                views: Vec::new(),
                functions: Vec::new(),
            },
        );
    }

    Ok(SchemaTree {
        engine: Engine::Duckdb,
        schemas: schemas.into_values().collect(),
    })
}

fn fetch_duckdb_table_structure(
    conn: &mut Connection,
    schema: Option<&str>,
    table: &str,
) -> Result<TableStructure, AppError> {
    let schema_name = schema
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("main");
    let mut columns = Vec::new();
    {
        let mut stmt = conn
            .prepare(
                "SELECT column_name, data_type, is_nullable, column_default \
                 FROM information_schema.columns \
                 WHERE table_schema = ? AND table_name = ? \
                 ORDER BY ordinal_position",
            )
            .map_err(duck_err)?;
        let mut rows = stmt.query([schema_name, table]).map_err(duck_err)?;
        while let Some(row) = rows.next().map_err(duck_err)? {
            let name: String = row.get(0).map_err(duck_err)?;
            let data_type: String = row.get(1).map_err(duck_err)?;
            let nullable_str: String = row.get(2).map_err(duck_err)?;
            let default_expr: Option<String> = row.get(3).ok();
            columns.push(ColumnInfo {
                name,
                data_type,
                nullable: nullable_str.eq_ignore_ascii_case("YES"),
                default_expr,
                is_primary_key: false,
                is_foreign_key: false,
                is_generated: false,
                comment: None,
                extra: None,
            });
        }
    }

    // Detect PRIMARY KEY columns via duckdb_constraints()
    let mut pk_cols: Vec<String> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT UNNEST(constraint_column_names) \
         FROM duckdb_constraints() \
         WHERE schema_name = ? AND table_name = ? AND constraint_type = 'PRIMARY KEY'",
    ) {
        if let Ok(mut rows) = stmt.query([schema_name, table]) {
            while let Ok(Some(row)) = rows.next() {
                if let Ok(col) = row.get::<_, String>(0) {
                    if !pk_cols.contains(&col) {
                        pk_cols.push(col);
                    }
                }
            }
        }
    }
    for col in &mut columns {
        if pk_cols.iter().any(|pk| pk == &col.name) {
            col.is_primary_key = true;
        }
    }

    let mut ddl: Option<String> = None;
    let mut is_view = false;
    if let Ok(mut stmt) = conn.prepare(
        "SELECT sql FROM duckdb_tables() WHERE schema_name = ? AND table_name = ?",
    ) {
        if let Ok(mut rows) = stmt.query([schema_name, table]) {
            if let Ok(Some(row)) = rows.next() {
                ddl = row.get(0).ok();
            }
        }
    }
    if ddl.is_none() {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT sql FROM duckdb_views() WHERE schema_name = ? AND view_name = ?",
        ) {
            if let Ok(mut rows) = stmt.query([schema_name, table]) {
                if let Ok(Some(row)) = rows.next() {
                    ddl = row.get(0).ok();
                    is_view = true;
                }
            }
        }
    }

    let mut indexes = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT index_name, is_unique, is_primary, expressions \
         FROM duckdb_indexes() WHERE schema_name = ? AND table_name = ?",
    ) {
        if let Ok(mut rows) = stmt.query([schema_name, table]) {
            while let Ok(Some(row)) = rows.next() {
                let name: String = row.get(0).unwrap_or_default();
                let unique: bool = row.get(1).unwrap_or(false);
                let primary: bool = row.get(2).unwrap_or(false);
                let exprs: String = row.get(3).unwrap_or_default();
                indexes.push(IndexInfo {
                    name,
                    columns: vec![exprs],
                    unique,
                    primary,
                    index_type: None,
                });
            }
        }
    }

    Ok(TableStructure {
        schema: Some(schema_name.to_string()),
        name: table.to_string(),
        kind: if is_view {
            ObjectKind::View
        } else {
            ObjectKind::Table
        },
        columns,
        indexes,
        foreign_keys: Vec::new(),
        check_constraints: Vec::new(),
        ddl: ddl.unwrap_or_default(),
    })
}

pub struct DuckdbDriver {
    path: String,
    read_only: bool,
    worker: Arc<DuckWorker>,
    buffers: Arc<ResultBufferStore>,
}

impl DuckdbDriver {
    pub fn connect(path: &str, read_only: bool) -> Result<Self, AppError> {
        let worker = Arc::new(DuckWorker::spawn(
            path.to_string(),
            read_only,
            "dbtinker-duckdb-browse",
        )?);
        Ok(Self {
            path: path.to_string(),
            read_only,
            worker,
            buffers: Arc::new(ResultBufferStore::default()),
        })
    }

    fn ensure_writable(&self) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        Ok(())
    }
}

#[async_trait]
impl DatabaseDriver for DuckdbDriver {
    fn engine(&self) -> Engine {
        Engine::Duckdb
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn current_database(&self) -> Result<Option<String>, AppError> {
        if self.path == ":memory:" {
            return Ok(Some("memory".into()));
        }
        let stem = Path::new(&self.path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("main");
        Ok(Some(stem.to_string()))
    }

    async fn server_version(&self) -> Result<Option<String>, AppError> {
        self.worker
            .run(|conn| {
                let version: String = conn
                    .query_row("SELECT version()", [], |row| row.get(0))
                    .map_err(duck_err)?;
                Ok(Some(format!("DuckDB {version}")))
            })
            .await
    }

    async fn list_databases(&self) -> Result<Vec<String>, AppError> {
        Ok(vec![self
            .current_database()
            .await?
            .unwrap_or_else(|| "memory".into())])
    }

    async fn switch_database(&self, _database: &str) -> Result<Option<String>, AppError> {
        self.current_database().await
    }

    async fn introspect_schema(&self) -> Result<SchemaTree, AppError> {
        self.worker.run(introspect_duckdb_schema).await
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> Result<TableStructure, AppError> {
        let schema_owned = schema.map(str::to_owned);
        let table_owned = table.to_string();
        self.worker
            .run(move |conn| {
                fetch_duckdb_table_structure(conn, schema_owned.as_deref(), &table_owned)
            })
            .await
    }

    async fn get_object_definition(
        &self,
        kind: ObjectKind,
        schema: Option<&str>,
        name: &str,
    ) -> Result<ObjectDefinition, AppError> {
        let structure = self.get_table_structure(schema, name).await?;
        Ok(ObjectDefinition {
            kind,
            schema: structure.schema,
            name: structure.name,
            signature: None,
            definition_sql: if structure.ddl.is_empty() {
                format!("-- DDL unavailable for {name}")
            } else {
                structure.ddl
            },
        })
    }

    async fn fetch_table_page(&self, req: &TablePageRequest) -> Result<TablePage, AppError> {
        let req_cloned = req.clone();
        let read_only = self.read_only;
        self.worker
            .run(move |conn| {
                let structure = fetch_duckdb_table_structure(
                    conn,
                    req_cloned.schema.as_deref(),
                    &req_cloned.table,
                )?;
                let select_q = build_table_select(Engine::Duckdb, &req_cloned)?;
                let count_q = build_table_count(Engine::Duckdb, &req_cloned)?;

                let count_params: Vec<DuckValue> = count_q
                    .params
                    .iter()
                    .map(cell_to_duck_param)
                    .collect::<Result<_, _>>()?;
                let total_rows: Option<u64> = conn
                    .query_row(
                        &count_q.sql,
                        params_from_iter(count_params.iter()),
                        |row| row.get::<_, i64>(0),
                    )
                    .ok()
                    .and_then(|v| u64::try_from(v).ok());

                let select_params: Vec<DuckValue> = select_q
                    .params
                    .iter()
                    .map(cell_to_duck_param)
                    .collect::<Result<_, _>>()?;
                let mut stmt = conn.prepare(&select_q.sql).map_err(duck_err)?;
                let mut raw_rows = stmt
                    .query(params_from_iter(select_params.iter()))
                    .map_err(duck_err)?;

                let primary_key: Vec<String> = structure
                    .columns
                    .iter()
                    .filter(|c| c.is_primary_key)
                    .map(|c| c.name.clone())
                    .collect();
                let pk_indices: Vec<(usize, String)> = primary_key
                    .iter()
                    .filter_map(|pk_name| {
                        structure
                            .columns
                            .iter()
                            .position(|c| &c.name == pk_name)
                            .map(|idx| (idx, pk_name.clone()))
                    })
                    .collect();

                let col_count = structure.columns.len();
                let mut rows = Vec::new();
                let mut row_keys = Vec::new();
                while let Some(row) = raw_rows.next().map_err(duck_err)? {
                    let full_cells = read_row_cells(row, col_count)?;
                    let row_key: Vec<(String, CellValue)> = pk_indices
                        .iter()
                        .filter_map(|(idx, name)| {
                            full_cells.get(*idx).map(|cell| (name.clone(), cell.clone()))
                        })
                        .collect();
                    let display_cells = full_cells
                        .iter()
                        .map(truncate_cell_for_page)
                        .collect();
                    rows.push(display_cells);
                    row_keys.push(row_key);
                }

                let editable =
                    !read_only && structure.kind != ObjectKind::View && !primary_key.is_empty();
                let read_only_reason = if editable {
                    None
                } else if read_only {
                    Some("read_only_connection".into())
                } else if structure.kind == ObjectKind::View {
                    Some("view".into())
                } else {
                    Some("no_primary_key".into())
                };
                Ok(TablePage {
                    columns: structure.columns,
                    primary_key,
                    foreign_keys: Vec::new(),
                    rows,
                    row_keys,
                    page: req_cloned.page,
                    page_size: req_cloned.page_size,
                    total_rows,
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
        let req_cloned = req.clone();
        self.worker
            .run(move |conn| {
                validate_optional_schema(req_cloned.schema.as_deref())?;
                validate_ident("table", &req_cloned.table)?;
                validate_ident("column", &req_cloned.column)?;
                let mut pk_params = Vec::new();
                let where_sql =
                    build_pk_predicate_bound(Engine::Duckdb, &req_cloned.pk, &mut pk_params);
                let sql = format!(
                    "SELECT {} FROM {} WHERE {where_sql} LIMIT 1",
                    quote_ident(Engine::Duckdb, &req_cloned.column),
                    quote_qualified(Engine::Duckdb, req_cloned.schema.as_deref(), &req_cloned.table)
                );
                let duck_params: Vec<DuckValue> = pk_params
                    .iter()
                    .map(cell_to_duck_param)
                    .collect::<Result<_, _>>()?;
                let mut stmt = conn.prepare(&sql).map_err(duck_err)?;
                let mut rows = stmt
                    .query(params_from_iter(duck_params.iter()))
                    .map_err(duck_err)?;
                let Some(row) = rows.next().map_err(duck_err)? else {
                    return Err(AppError::Validation("Row no longer exists".into()));
                };
                Ok(value_ref_to_cell(row.get_ref(0).map_err(duck_err)?))
            })
            .await
    }

    async fn peek_foreign_key(&self, _req: &FkPeekRequest) -> Result<Option<RowRecord>, AppError> {
        Ok(None)
    }

    async fn commit_staged_changes(
        &self,
        schema: Option<&str>,
        table: &str,
        ops: &[StagedOp],
    ) -> Result<CommitSummary, AppError> {
        self.ensure_writable()?;
        let bound = build_staged_statements(Engine::Duckdb, schema, table, ops)?;
        let ops_owned = ops.to_vec();
        let started = Instant::now();
        self.worker
            .run(move |conn| {
                conn.execute_batch("BEGIN TRANSACTION").map_err(duck_err)?;
                let mut inserted = 0u64;
                let mut updated = 0u64;
                let mut deleted = 0u64;
                for (idx, stmt) in bound.iter().enumerate() {
                    let params: Vec<DuckValue> = stmt
                        .params
                        .iter()
                        .map(cell_to_duck_param)
                        .collect::<Result<_, _>>()?;
                    match conn.execute(&stmt.sql, params_from_iter(params.iter())) {
                        Ok(affected) => match ops_owned.get(idx) {
                            Some(StagedOp::Insert { .. }) => inserted += affected as u64,
                            Some(StagedOp::Update { .. }) => updated += affected as u64,
                            Some(StagedOp::Delete { .. }) => deleted += affected as u64,
                            None => {}
                        },
                        Err(err) => {
                            let _ = conn.execute_batch("ROLLBACK");
                            return Err(duck_err(err));
                        }
                    }
                }
                conn.execute_batch("COMMIT").map_err(duck_err)?;
                Ok(CommitSummary {
                    inserted,
                    updated,
                    deleted,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                })
            })
            .await
    }

    async fn create_database(&self, _req: &CreateDatabaseRequest) -> Result<(), AppError> {
        Err(AppError::Validation(
            "DuckDB databases are local files; create a new DuckDB connection instead".into(),
        ))
    }

    async fn drop_database(&self, _name: &str) -> Result<(), AppError> {
        Err(AppError::Validation(
            "DuckDB databases cannot be dropped via SQL".into(),
        ))
    }

    async fn create_table(&self, req: &CreateTableRequest) -> Result<(), AppError> {
        self.ensure_writable()?;
        let stmts = render_create_table(Engine::Duckdb, req)?;
        self.worker
            .run(move |conn| {
                for sql in stmts {
                    conn.execute_batch(&sql).map_err(duck_err)?;
                }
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
        self.ensure_writable()?;
        let stmts = render_rename_table(Engine::Duckdb, schema, old_name, new_name)?;
        self.worker
            .run(move |conn| {
                for sql in stmts {
                    conn.execute_batch(&sql).map_err(duck_err)?;
                }
                Ok(())
            })
            .await
    }

    async fn truncate_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError> {
        self.ensure_writable()?;
        let stmts = render_truncate_table(Engine::Duckdb, schema, table)?;
        self.worker
            .run(move |conn| {
                for sql in stmts {
                    conn.execute_batch(&sql).map_err(duck_err)?;
                }
                Ok(())
            })
            .await
    }

    async fn drop_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError> {
        self.ensure_writable()?;
        let stmts = render_drop_table(Engine::Duckdb, schema, table)?;
        self.worker
            .run(move |conn| {
                for sql in stmts {
                    conn.execute_batch(&sql).map_err(duck_err)?;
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
        self.ensure_writable()?;
        let stmts = render_table_ddl(Engine::Duckdb, schema, table, ops)?;
        self.worker
            .run(move |conn| {
                for sql in stmts {
                    conn.execute_batch(&sql).map_err(duck_err)?;
                }
                Ok(())
            })
            .await
    }

    async fn stream_table_export(
        &self,
        req: &TableExportRequest,
        cancel: Arc<AtomicBool>,
        on_progress: ExportProgressFn,
    ) -> Result<ExportSummary, AppError> {
        let req_cloned = req.clone();
        self.worker
            .run(move |conn| {
                let structure = fetch_duckdb_table_structure(
                    conn,
                    req_cloned.schema.as_deref(),
                    &req_cloned.table,
                )?;
                let col_names: Vec<String> =
                    structure.columns.iter().map(|c| c.name.clone()).collect();
                let query = build_export_query(Engine::Duckdb, &req_cloned)?;
                let params: Vec<DuckValue> = query
                    .params
                    .iter()
                    .map(cell_to_duck_param)
                    .collect::<Result<_, _>>()?;
                let mut stmt = conn.prepare(&query.sql).map_err(duck_err)?;
                let mut raw_rows = stmt
                    .query(params_from_iter(params.iter()))
                    .map_err(duck_err)?;
                let col_count = col_names.len();
                let mut all_rows = Vec::new();
                while let Some(row) = raw_rows.next().map_err(duck_err)? {
                    if cancel.load(Ordering::Acquire) {
                        return Err(AppError::QueryCancelled);
                    }
                    all_rows.push(read_row_cells(row, col_count)?);
                }
                write_rows_to_path(
                    req_cloned.format,
                    Engine::Duckdb,
                    req_cloned.schema.as_deref(),
                    &req_cloned.table,
                    &col_names,
                    all_rows.into_iter().map(Ok),
                    Path::new(&req_cloned.dest_path),
                    cancel.as_ref(),
                    on_progress,
                )
            })
            .await
    }

    async fn open_sql_session(&self, session_id: String) -> Result<Arc<dyn SqlSession>, AppError> {
        Ok(Arc::new(DuckdbSqlSession {
            session_id,
            worker: self.worker.clone(),
            read_only: self.read_only,
            buffers: self.buffers.clone(),
        }))
    }

    async fn disconnect(&self) -> Result<(), AppError> {
        self.worker.close().await;
        Ok(())
    }
}

struct DuckdbSqlSession {
    session_id: String,
    worker: Arc<DuckWorker>,
    read_only: bool,
    buffers: Arc<ResultBufferStore>,
}

#[async_trait]
impl SqlSession for DuckdbSqlSession {
    async fn execute_statements(
        &self,
        _exec_id: &str,
        statements: Vec<String>,
        row_limit: usize,
    ) -> Result<ExecutionBatchResult, AppError> {
        let limit = clamp_sql_row_limit(row_limit);
        let stmts = statements;
        let read_only = self.read_only;
        let buffers = self.buffers.clone();
        buffers.clear();
        let batch_start = Instant::now();

        self.worker
            .run(move |conn| {
                let mut results = Vec::with_capacity(stmts.len());
                let mut stopped_on_error = false;
                for sql in stmts {
                    let trimmed = sql.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let stmt_start = Instant::now();
                    if read_only
                        && crate::drivers::network::readonly_statement(Engine::Duckdb, trimmed)
                            .is_err()
                    {
                        results.push(StatementResult {
                            statement: trimmed.to_string(),
                            columns: Vec::new(),
                            rows: Vec::new(),
                            rows_affected: None,
                            truncated: false,
                            row_limit: limit,
                            elapsed_ms: stmt_start.elapsed().as_millis() as u64,
                            error: Some(AppError::ReadOnlyBlocked),
                            result_id: None,
                        });
                        stopped_on_error = true;
                        break;
                    }

                    match conn.prepare(trimmed) {
                        Ok(mut stmt) => {
                            match stmt.query([]) {
                                Ok(mut raw_rows) => {
                                    // Access column names via stmt after execution
                                    let col_count =
                                        raw_rows.as_ref().map(|s| s.column_count()).unwrap_or(0);
                                    let columns: Vec<String> = (0..col_count)
                                        .map(|i| {
                                            raw_rows
                                                .as_ref()
                                                .and_then(|s| s.column_name(i).ok().cloned())
                                                .unwrap_or_else(|| format!("col_{}", i + 1))
                                        })
                                        .collect();

                                    let mut full_rows = Vec::new();
                                    let mut display_rows = Vec::new();
                                    let mut truncated = false;
                                    let mut query_err = None;

                                    loop {
                                        match raw_rows.next() {
                                            Ok(Some(row)) => {
                                                if display_rows.len() >= limit {
                                                    truncated = true;
                                                    break;
                                                }
                                                match read_row_cells(row, col_count) {
                                                    Ok(full) => {
                                                        let display = full
                                                            .iter()
                                                            .map(truncate_cell_for_page)
                                                            .collect();
                                                        full_rows.push(full);
                                                        display_rows.push(display);
                                                    }
                                                    Err(e) => {
                                                        query_err = Some(e);
                                                        break;
                                                    }
                                                }
                                            }
                                            Ok(None) => break,
                                            Err(err) => {
                                                query_err = Some(duck_err(err));
                                                break;
                                            }
                                        }
                                    }

                                    if let Some(err) = query_err {
                                        results.push(StatementResult {
                                            statement: trimmed.to_string(),
                                            columns: Vec::new(),
                                            rows: Vec::new(),
                                            rows_affected: None,
                                            truncated: false,
                                            row_limit: limit,
                                            elapsed_ms: stmt_start.elapsed().as_millis() as u64,
                                            error: Some(err),
                                            result_id: None,
                                        });
                                        stopped_on_error = true;
                                        break;
                                    }

                                    let result_id = if !columns.is_empty() {
                                        let id = Uuid::new_v4().to_string();
                                        buffers.store_result(
                                            id.clone(),
                                            columns.clone(),
                                            full_rows,
                                        );
                                        Some(id)
                                    } else {
                                        None
                                    };
                                    results.push(StatementResult {
                                        statement: trimmed.to_string(),
                                        columns,
                                        rows: display_rows,
                                        rows_affected: None,
                                        truncated,
                                        row_limit: limit,
                                        elapsed_ms: stmt_start.elapsed().as_millis() as u64,
                                        error: None,
                                        result_id,
                                    });
                                }
                                Err(err) => {
                                    results.push(StatementResult {
                                        statement: trimmed.to_string(),
                                        columns: Vec::new(),
                                        rows: Vec::new(),
                                        rows_affected: None,
                                        truncated: false,
                                        row_limit: limit,
                                        elapsed_ms: stmt_start.elapsed().as_millis() as u64,
                                        error: Some(duck_err(err)),
                                        result_id: None,
                                    });
                                    stopped_on_error = true;
                                    break;
                                }
                            }
                        }
                        Err(err) => {
                            results.push(StatementResult {
                                statement: trimmed.to_string(),
                                columns: Vec::new(),
                                rows: Vec::new(),
                                rows_affected: None,
                                truncated: false,
                                row_limit: limit,
                                elapsed_ms: stmt_start.elapsed().as_millis() as u64,
                                error: Some(duck_err(err)),
                                result_id: None,
                            });
                            stopped_on_error = true;
                            break;
                        }
                    }
                }

                Ok(ExecutionBatchResult {
                    results,
                    total_elapsed_ms: batch_start.elapsed().as_millis() as u64,
                    in_transaction: false,
                    stopped_on_error,
                })
            })
            .await
    }

    async fn cancel_execution(&self, _exec_id: &str) -> Result<(), AppError> {
        Ok(())
    }

    fn in_transaction(&self) -> bool {
        false
    }

    async fn fetch_buffered_cell(
        &self,
        result_id: &str,
        row_idx: usize,
        col_idx: usize,
    ) -> Result<CellValue, AppError> {
        self.buffers.get_cell(result_id, row_idx, col_idx)
    }

    async fn export_buffered_result(
        &self,
        result_id: &str,
        format: ExportFormat,
        table_name: &str,
        dest_path: &Path,
    ) -> Result<ExportSummary, AppError> {
        let buffered = self.buffers.get_result(result_id)?;
        let cancel = AtomicBool::new(false);
        write_rows_to_path(
            format,
            Engine::Duckdb,
            None,
            table_name,
            &buffered.columns,
            buffered.rows.iter().cloned().map(Ok),
            dest_path,
            &cancel,
            |_| {},
        )
    }

    async fn close(&self) -> Result<(), AppError> {
        let _ = &self.session_id;
        self.buffers.clear();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn duckdb_memory_driver_creates_tables_introspects_and_queries() {
        let driver = DuckdbDriver::connect(":memory:", false).unwrap();
        let ver = driver.server_version().await.unwrap().unwrap();
        assert!(ver.starts_with("DuckDB "));

        let session = driver.open_sql_session("duck-s1".into()).await.unwrap();
        let batch = session
            .execute_statements(
                "e1",
                vec![
                    "CREATE TABLE metrics (id INTEGER PRIMARY KEY, name VARCHAR, score DOUBLE)".into(),
                    "INSERT INTO metrics VALUES (1, 'alpha', 98.5), (2, 'beta', 87.0)".into(),
                    "SELECT id, name, score FROM metrics ORDER BY id".into(),
                ],
                100,
            )
            .await
            .unwrap();
        assert_eq!(batch.results.len(), 3);
        let select = &batch.results[2];
        assert!(select.error.is_none());
        assert_eq!(select.columns, vec!["id", "name", "score"]);
        assert_eq!(select.rows.len(), 2);

        let schema = driver.introspect_schema().await.unwrap();
        assert!(schema
            .schemas
            .iter()
            .any(|s| s.tables.iter().any(|t| t.name == "metrics")));

        let page = driver
            .fetch_table_page(&TablePageRequest {
                schema: Some("main".into()),
                table: "metrics".into(),
                filters: vec![],
                raw_where: None,
                sorts: vec![],
                page: 1,
                page_size: 10,
            })
            .await
            .unwrap();
        assert_eq!(page.total_rows, Some(2));
        assert_eq!(page.rows.len(), 2);
        assert_eq!(page.primary_key, vec!["id"]);
        assert!(page.editable);
        assert_eq!(page.row_keys.len(), 2);

        let summary = driver
            .commit_staged_changes(
                Some("main"),
                "metrics",
                &[StagedOp::Update {
                    pk: page.row_keys[0].clone(),
                    changes: vec![("name".into(), CellValue::text_from_str("alpha_updated"))],
                }],
            )
            .await
            .unwrap();
        assert_eq!(summary.updated, 1);

        driver.disconnect().await.unwrap();
    }
}
