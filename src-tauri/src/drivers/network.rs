use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::Instant;

use tokio::sync::{mpsc, Mutex};

use super::{truncate_cell_for_page, ExportProgressFn, ResultBufferStore};
use crate::error::AppError;
use crate::export::write_rows_to_path;
use crate::sql::dml::{build_pk_predicate_bound, validate_pk};
use crate::sql::{
    quote_ident, quote_qualified, validate_ident, validate_optional_schema, ParameterizedQuery,
};
use crate::types::*;

pub(super) fn endpoint(profile: &ConnectionProfile) -> Result<(&str, u16), AppError> {
    let host = profile.host.as_deref().unwrap_or("localhost");
    let port = profile.port.unwrap_or(match profile.engine {
        Engine::Postgres => 5432,
        Engine::Mysql => 3306,
        Engine::Sqlite => return Err(AppError::Validation("expected a network engine".into())),
    });
    if host.is_empty()
        || host.starts_with('/')
        || host.chars().any(char::is_whitespace)
        || port == 0
    {
        return Err(AppError::Validation("invalid database host or port".into()));
    }
    Ok((host, port))
}

pub(super) fn sql_error(message: impl Into<String>) -> AppError {
    AppError::Sql {
        message: message.into(),
        line: None,
        column: None,
    }
}

pub(super) fn binary_cell(bytes: &[u8]) -> CellValue {
    CellValue::Binary {
        byte_len: bytes.len(),
        preview_hex: hex::encode(bytes),
    }
}

pub(super) fn text_cell(value: String) -> CellValue {
    CellValue::Text {
        byte_len: value.len(),
        value,
        truncated: false,
    }
}

pub(super) fn json_cell(value: String) -> CellValue {
    CellValue::Json {
        byte_len: value.len(),
        value,
        truncated: false,
    }
}

pub(super) fn new_schema(name: String) -> SchemaNode {
    SchemaNode {
        name,
        tables: vec![],
        views: vec![],
        functions: vec![],
    }
}

pub(super) fn primary_key(indexes: &[IndexInfo]) -> Vec<String> {
    indexes
        .iter()
        .find(|index| index.primary)
        .map(|index| index.columns.clone())
        .unwrap_or_default()
}

pub(super) fn validate_row_key(key: &[(String, CellValue)], pk: &[String]) -> Result<(), AppError> {
    validate_pk(key)?;
    let provided = key
        .iter()
        .map(|(column, _)| column.as_str())
        .collect::<HashSet<_>>();
    if pk.is_empty()
        || key.len() != pk.len()
        || pk.iter().any(|column| !provided.contains(column.as_str()))
    {
        return Err(AppError::Validation(
            "row key must match all primary key columns".into(),
        ));
    }
    Ok(())
}

pub(super) fn keyed_select(
    engine: Engine,
    schema: Option<&str>,
    table: &str,
    selection: &str,
    key: &[(String, CellValue)],
) -> Result<ParameterizedQuery, AppError> {
    validate_optional_schema(schema)?;
    validate_ident("table", table)?;
    validate_pk(key)?;
    let mut params = Vec::new();
    let predicate = build_pk_predicate_bound(engine, key, &mut params);
    let table = quote_qualified(engine, schema, table);
    let sql = format!("SELECT {selection} FROM {table} WHERE {predicate} LIMIT 1");
    Ok(ParameterizedQuery { sql, params })
}

pub(super) fn fk_key(req: &FkPeekRequest) -> Result<Vec<(String, CellValue)>, AppError> {
    if req.referenced_columns.len() != req.values.len() {
        return Err(AppError::Validation(
            "foreign key columns and values must have the same length".into(),
        ));
    }
    Ok(req
        .referenced_columns
        .iter()
        .cloned()
        .zip(req.values.iter().cloned())
        .collect())
}

pub(super) fn large_table_estimate(
    req: &TablePageRequest,
    kind: ObjectKind,
    estimate: Option<u64>,
    rows: usize,
) -> Option<u64> {
    const ROW_ESTIMATE_THRESHOLD: u64 = 100_000;
    if kind != ObjectKind::Table
        || !req.filters.is_empty()
        || req
            .raw_where
            .as_deref()
            .is_some_and(|raw| !raw.trim().is_empty())
    {
        return None;
    }
    let estimate = estimate.filter(|estimate| *estimate >= ROW_ESTIMATE_THRESHOLD)?;
    let page_size = req
        .page_size
        .clamp(crate::sql::MIN_PAGE_SIZE, crate::sql::MAX_PAGE_SIZE);
    let floor = req
        .page
        .saturating_sub(1)
        .saturating_mul(page_size)
        .saturating_add(rows as u64);
    Some(estimate.max(floor))
}

// Keep result order aligned with the catalog, including MySQL invisible columns.
pub(super) fn project_table_columns(engine: Engine, columns: &[ColumnInfo], sql: &mut String) {
    if !columns.is_empty() {
        let projection = columns
            .iter()
            .map(|column| quote_ident(engine, &column.name))
            .collect::<Vec<_>>();
        *sql = sql.replacen(
            "SELECT * FROM ",
            &format!("SELECT {} FROM ", projection.join(", ")),
            1,
        );
    }
}

pub(super) fn table_page(
    req: &TablePageRequest,
    structure: TableStructure,
    rows: Vec<Vec<CellValue>>,
    total_rows: u64,
    total_rows_estimated: bool,
    read_only: bool,
) -> TablePage {
    let primary_key = primary_key(&structure.indexes);
    let positions: Vec<_> = primary_key
        .iter()
        .filter_map(|key| {
            structure
                .columns
                .iter()
                .position(|column| &column.name == key)
        })
        .collect();
    let row_keys = if !primary_key.is_empty() && positions.len() == primary_key.len() {
        rows.iter()
            .map(|row| {
                primary_key
                    .iter()
                    .cloned()
                    .zip(positions.iter().map(|&pos| row[pos].clone()))
                    .collect()
            })
            .collect()
    } else {
        Vec::new()
    };
    let read_only_reason = if read_only {
        Some("connection is read-only".into())
    } else if structure.kind != ObjectKind::Table {
        Some("views are read-only".into())
    } else if primary_key.is_empty() {
        Some("table has no primary key".into())
    } else {
        None
    };
    TablePage {
        row_keys,
        rows: rows
            .iter()
            .map(|row| row.iter().map(truncate_cell_for_page).collect())
            .collect(),
        columns: structure.columns,
        primary_key,
        foreign_keys: structure.foreign_keys,
        page: req.page.max(1),
        page_size: req
            .page_size
            .clamp(crate::sql::MIN_PAGE_SIZE, crate::sql::MAX_PAGE_SIZE),
        total_rows: Some(total_rows),
        total_rows_estimated,
        editable: read_only_reason.is_none(),
        read_only_reason,
    }
}

pub(super) fn validate_staged_keys(ops: &[StagedOp], pk: &[String]) -> Result<(), AppError> {
    for op in ops {
        if let StagedOp::Delete { pk: key } | StagedOp::Update { pk: key, .. } = op {
            validate_row_key(key, pk)?;
        }
    }
    Ok(())
}

pub(super) fn record_affected(
    counts: &mut CommitSummary,
    i: usize,
    delete_count: usize,
    update_count: usize,
    affected: u64,
) -> Result<(), AppError> {
    if i < delete_count + update_count && affected != 1 {
        return Err(AppError::ConcurrentModification {
            expected: 1,
            actual: affected,
        });
    }
    if i < delete_count {
        counts.deleted += affected;
    } else if i < delete_count + update_count {
        counts.updated += affected;
    } else {
        counts.inserted += affected;
    }
    Ok(())
}

pub(super) fn staged_key_counts(ops: &[StagedOp]) -> (usize, usize) {
    ops.iter().fold((0, 0), |(deletes, updates), op| match op {
        StagedOp::Delete { .. } => (deletes + 1, updates),
        StagedOp::Update { .. } => (deletes, updates + 1),
        StagedOp::Insert { .. } => (deletes, updates),
    })
}

pub(super) fn empty_commit() -> CommitSummary {
    CommitSummary {
        deleted: 0,
        updated: 0,
        inserted: 0,
        elapsed_ms: 0,
    }
}

pub(super) struct StatementData {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<CellValue>>,
    pub affected: Option<u64>,
    pub truncated: bool,
}

pub(super) fn statement_result(
    buffer: &ResultBufferStore,
    statement: String,
    row_limit: usize,
    started: Instant,
    result: Result<StatementData, AppError>,
) -> StatementResult {
    let mut response = StatementResult {
        statement,
        row_limit,
        elapsed_ms: started.elapsed().as_millis() as u64,
        result_id: None,
        columns: vec![],
        rows: vec![],
        rows_affected: None,
        truncated: false,
        error: None,
    };
    match result {
        Ok(StatementData {
            columns,
            rows,
            affected,
            truncated,
        }) => {
            if !columns.is_empty() {
                let id = uuid::Uuid::new_v4().to_string();
                response.rows = rows
                    .iter()
                    .map(|row| row.iter().map(truncate_cell_for_page).collect())
                    .collect();
                buffer.store_result(id.clone(), columns.clone(), rows);
                response.result_id = Some(id);
            }
            response.columns = columns;
            response.rows_affected = affected;
            response.truncated = truncated;
        }
        Err(error) => response.error = Some(error),
    }
    response
}

pub(super) fn batch_result(
    results: Vec<StatementResult>,
    started: Instant,
    in_transaction: bool,
) -> ExecutionBatchResult {
    let stopped_on_error = results.last().is_some_and(|result| result.error.is_some());
    ExecutionBatchResult {
        results,
        stopped_on_error,
        in_transaction,
        total_elapsed_ms: started.elapsed().as_millis() as u64,
    }
}

pub(super) struct Sessions<T>(std::sync::Mutex<Option<Vec<Weak<T>>>>);

impl<T> Default for Sessions<T> {
    fn default() -> Self {
        Self(std::sync::Mutex::new(Some(Vec::new())))
    }
}

impl<T> Sessions<T> {
    fn closed() -> AppError {
        AppError::Connection("database connection is closed".into())
    }

    pub(super) fn check_open(&self) -> Result<(), AppError> {
        let sessions = self.0.lock().map_err(|_| Self::closed())?;
        sessions.as_ref().map(|_| ()).ok_or_else(Self::closed)
    }

    pub(super) fn register(&self, session: &Arc<T>) -> Result<(), AppError> {
        let mut sessions = self.0.lock().map_err(|_| Self::closed())?;
        let sessions = sessions.as_mut().ok_or_else(Self::closed)?;
        sessions.retain(|entry| entry.strong_count() > 0);
        sessions.push(Arc::downgrade(session));
        Ok(())
    }

    pub(super) fn take(&self) -> Result<Vec<Arc<T>>, AppError> {
        let mut sessions = self.0.lock().map_err(|_| Self::closed())?;
        Ok(sessions
            .take()
            .unwrap_or_default()
            .iter()
            .filter_map(Weak::upgrade)
            .collect())
    }
}

pub(super) const CLOSE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);

pub(super) struct ActiveExecution {
    pub id: String,
    pub cancel_requested: bool,
    pub signalled: bool,
}

pub(super) async fn begin_execution(active: &Mutex<Option<ActiveExecution>>, id: &str) {
    *active.lock().await = Some(ActiveExecution {
        id: id.into(),
        cancel_requested: false,
        signalled: false,
    });
}

pub(super) async fn stop_requested(active: &Mutex<Option<ActiveExecution>>) -> bool {
    active
        .lock()
        .await
        .as_ref()
        .is_some_and(|active| active.cancel_requested)
}

pub(super) async fn end_execution(active: &Mutex<Option<ActiveExecution>>) {
    active.lock().await.take();
}

/// Read-only editor sessions accept reads and transaction controls. The server
/// still enforces transaction access mode; called server code has its own privileges.
pub(super) fn readonly_statement(engine: Engine, sql: &str) -> Result<&str, AppError> {
    let blocked = || AppError::ReadOnlyBlocked;
    if crate::sql::split::split_statements(engine, sql).len() != 1 {
        return Err(blocked());
    }
    if engine == Engine::Mysql
        && (sql.contains("/*!") || sql.contains("/*M!") || sql.contains("/*m!"))
    {
        return Err(blocked());
    }
    let mut command = sql;
    loop {
        command = command.trim_start();
        let line_comment = command
            .strip_prefix("--")
            .filter(|tail| {
                engine == Engine::Postgres
                    || tail.as_bytes().first().is_none_or(u8::is_ascii_whitespace)
            })
            .or_else(|| {
                if engine == Engine::Mysql {
                    command.strip_prefix('#')
                } else {
                    None
                }
            });
        if let Some(tail) = line_comment {
            command = tail.split_once('\n').map_or("", |(_, rest)| rest);
        } else if let Some(tail) = command.strip_prefix("/*") {
            let mut depth = 1;
            let mut bytes = tail.as_bytes();
            while let [first, second, ..] = bytes {
                match (*first, *second) {
                    (b'/', b'*') if engine == Engine::Postgres => {
                        depth += 1;
                        bytes = &bytes[2..];
                    }
                    (b'*', b'/') => {
                        bytes = &bytes[2..];
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => bytes = &bytes[1..],
                }
            }
            if depth != 0 {
                return Err(blocked());
            }
            command = &tail[tail.len() - bytes.len()..];
        } else {
            break;
        }
    }
    let words = command
        .split(|ch: char| !(ch.is_ascii_alphanumeric() || ch == '_'))
        .filter(|word| !word.is_empty());
    let mut first = words.clone();
    let leading = first
        .next()
        .map(str::to_ascii_uppercase)
        .ok_or_else(blocked)?;
    let has_word = |target: &str| words.clone().any(|word| word.eq_ignore_ascii_case(target));
    match leading.as_str() {
        "SELECT" | "VALUES" | "TABLE" if !has_word("INTO") && !has_word("SET_CONFIG") => Ok(sql),
        "WITH"
            if ![
                "INTO",
                "SET_CONFIG",
                "DELETE",
                "INSERT",
                "UPDATE",
                "MERGE",
                "REPLACE",
            ]
            .into_iter()
            .any(has_word) =>
        {
            Ok(sql)
        }
        "EXPLAIN" if !has_word("ANALYZE") && !has_word("ANALYSE") => Ok(sql),
        "SHOW" | "SAVEPOINT" | "RELEASE" => Ok(sql),
        "DESCRIBE" | "DESC" if engine == Engine::Mysql && !has_word("ANALYZE") => Ok(sql),
        "COMMIT" | "END" | "ABORT" | "ROLLBACK" if !has_word("PREPARED") => Ok(sql),
        "BEGIN" | "START" => {
            let command = command
                .trim()
                .trim_end_matches(';')
                .split_ascii_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_ascii_uppercase();
            match command.as_str() {
                "BEGIN"
                | "BEGIN WORK"
                | "BEGIN TRANSACTION"
                | "START TRANSACTION"
                | "BEGIN READ ONLY"
                | "BEGIN WORK READ ONLY"
                | "BEGIN TRANSACTION READ ONLY"
                | "START TRANSACTION READ ONLY" => Ok("START TRANSACTION READ ONLY"),
                _ => Err(blocked()),
            }
        }
        _ => Err(blocked()),
    }
}

type ExportRow = Option<Result<Vec<CellValue>, AppError>>;
type ExportWriter = tokio::task::JoinHandle<Result<ExportSummary, AppError>>;

pub(super) fn export_writer(
    req: TableExportRequest,
    engine: Engine,
    columns: Vec<String>,
    cancel: Arc<AtomicBool>,
    on_progress: ExportProgressFn,
) -> (mpsc::Sender<ExportRow>, ExportWriter) {
    let (send, mut recv) = mpsc::channel(32);
    let task = tokio::task::spawn_blocking(move || {
        let rows = std::iter::from_fn(|| match recv.blocking_recv() {
            Some(row) => row,
            None if cancel.load(Ordering::Acquire) => Some(Err(AppError::QueryCancelled)),
            None => Some(Err(AppError::Io(
                "database export stream closed before completion".into(),
            ))),
        });
        write_rows_to_path(
            req.format,
            engine,
            req.schema.as_deref(),
            &req.table,
            &columns,
            rows,
            Path::new(&req.dest_path),
            &cancel,
            on_progress,
        )
    });
    (send, task)
}

pub(super) async fn finish_export(writer: ExportWriter) -> Result<ExportSummary, AppError> {
    writer
        .await
        .map_err(|err| AppError::Io(format!("export writer failed: {err}")))?
}

pub(super) async fn wait_for_cancel(cancel: &AtomicBool) {
    while !cancel.load(Ordering::Acquire) {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}
