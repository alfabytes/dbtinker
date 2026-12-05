use tauri::State;

use crate::error::AppError;
use crate::types::{
    CellValue, CommitSummary, FkPeekRequest, RowRecord, StagedOp, TableCellFetchRequest, TablePage,
    TablePageRequest,
};
use crate::AppState;

#[tauri::command]
pub(crate) async fn fetch_table_page(
    state: State<'_, AppState>,
    connection_id: String,
    req: TablePageRequest,
) -> Result<TablePage, AppError> {
    state
        .registry
        .get_driver(&connection_id)?
        .fetch_table_page(&req)
        .await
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
    driver
        .commit_staged_changes(schema.as_deref(), &table, &ops)
        .await
}
