use std::time::Instant;

use tauri::{AppHandle, State};

use crate::commands::emit_query_log;
use crate::error::AppError;
use crate::sql::render_table_select_for_log;
use crate::types::{
    CellValue, CommitSummary, FkPeekRequest, QueryLogSource, RowRecord, StagedOp,
    TableCellFetchRequest, TablePage, TablePageRequest,
};
use crate::AppState;

#[tauri::command]
pub(crate) async fn fetch_table_page(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    req: TablePageRequest,
) -> Result<TablePage, AppError> {
    let driver = state.registry.get_driver(&connection_id)?;
    let sql = render_table_select_for_log(driver.engine(), &req);
    let started = Instant::now();
    let result = driver.fetch_table_page(&req).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match &result {
        Ok(page) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Grid,
            sql,
            elapsed_ms,
            Some(page.rows.len() as u64),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Grid,
            sql,
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}

#[tauri::command]
pub(crate) async fn fetch_table_cell_value(
    state: State<'_, AppState>,
    connection_id: String,
    req: TableCellFetchRequest,
) -> Result<CellValue, AppError> {
    state
        .registry
        .get_driver(&connection_id)?
        .fetch_table_cell_value(&req)
        .await
}

#[tauri::command]
pub(crate) async fn peek_foreign_key(
    state: State<'_, AppState>,
    connection_id: String,
    req: FkPeekRequest,
) -> Result<Option<RowRecord>, AppError> {
    state
        .registry
        .get_driver(&connection_id)?
        .peek_foreign_key(&req)
        .await
}

#[tauri::command]
pub(crate) async fn preview_staged_changes(
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
    ops: Vec<StagedOp>,
) -> Result<Vec<String>, AppError> {
    state
        .registry
        .get_driver(&connection_id)?
        .preview_staged_changes(schema.as_deref(), &table, &ops)
        .await
}

#[tauri::command]
pub(crate) async fn commit_staged_changes(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
    ops: Vec<StagedOp>,
) -> Result<CommitSummary, AppError> {
    state.lifecycle()?.ensure_open()?;
    let driver = state.registry.get_driver(&connection_id)?;
    if driver.is_read_only() {
        return Err(AppError::ReadOnlyBlocked);
    }
    let preview_sql = driver
        .preview_staged_changes(schema.as_deref(), &table, &ops)
        .await
        .ok()
        .filter(|stmts| !stmts.is_empty())
        .map(|stmts| stmts.join("\n"))
        .unwrap_or_else(|| format!("-- commit {} staged op(s) on {table}", ops.len()));
    let started = Instant::now();
    let result = driver
        .commit_staged_changes(schema.as_deref(), &table, &ops)
        .await;
    let fallback_ms = started.elapsed().as_millis() as u64;
    match &result {
        Ok(summary) => {
            let affected = summary
                .inserted
                .saturating_add(summary.updated)
                .saturating_add(summary.deleted);
            emit_query_log(
                &app,
                &connection_id,
                QueryLogSource::Edit,
                preview_sql,
                summary.elapsed_ms,
                Some(affected),
                None,
            );
        }
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Edit,
            preview_sql,
            fallback_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}
