use tauri::State;

use crate::error::AppError;
use crate::sql::ddl;
use crate::types::{CreateDatabaseRequest, CreateTableRequest, TableActionPreview, TableDdlOp};
use crate::AppState;

#[tauri::command]
pub(crate) async fn preview_create_database(
    state: State<'_, AppState>,
    connection_id: String,
    req: CreateDatabaseRequest,
) -> Result<Vec<String>, AppError> {
    let engine = state.registry.get_driver(&connection_id)?.engine();
    ddl::render_create_database(engine, &req)
}

#[tauri::command]
pub(crate) async fn create_database(
    state: State<'_, AppState>,
    connection_id: String,
    req: CreateDatabaseRequest,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .get_driver(&connection_id)?
        .create_database(&req)
        .await
}

#[tauri::command]
pub(crate) async fn preview_drop_database(
    state: State<'_, AppState>,
    connection_id: String,
    name: String,
) -> Result<Vec<String>, AppError> {
    let engine = state.registry.get_driver(&connection_id)?.engine();
    ddl::render_drop_database(engine, &name)
}

#[tauri::command]
pub(crate) async fn drop_database(
    state: State<'_, AppState>,
    connection_id: String,
    name: String,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .get_driver(&connection_id)?
        .drop_database(&name)
        .await
}

#[tauri::command]
pub(crate) async fn preview_create_table(
    state: State<'_, AppState>,
    connection_id: String,
    req: CreateTableRequest,
) -> Result<Vec<String>, AppError> {
    let engine = state.registry.get_driver(&connection_id)?.engine();
    ddl::render_create_table(engine, &req)
}

#[tauri::command]
pub(crate) async fn create_table(
    state: State<'_, AppState>,
    connection_id: String,
    req: CreateTableRequest,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .get_driver(&connection_id)?
        .create_table(&req)
        .await
}

#[tauri::command]
pub(crate) async fn preview_table_action(
    state: State<'_, AppState>,
    connection_id: String,
    action: TableActionPreview,
) -> Result<Vec<String>, AppError> {
    let engine = state.registry.get_driver(&connection_id)?.engine();
    ddl::render_table_action(engine, &action)
}

#[tauri::command]
pub(crate) async fn rename_table(
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    old_name: String,
    new_name: String,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .get_driver(&connection_id)?
        .rename_table(schema.as_deref(), &old_name, &new_name)
        .await
}

#[tauri::command]
pub(crate) async fn truncate_table(
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .get_driver(&connection_id)?
        .truncate_table(schema.as_deref(), &table)
        .await
}

#[tauri::command]
pub(crate) async fn drop_table(
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .get_driver(&connection_id)?
        .drop_table(schema.as_deref(), &table)
        .await
}

#[tauri::command]
pub(crate) async fn preview_table_ddl(
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
    ops: Vec<TableDdlOp>,
) -> Result<Vec<String>, AppError> {
    let engine = state.registry.get_driver(&connection_id)?.engine();
    ddl::render_table_ddl(engine, schema.as_deref(), &table, &ops)
}

#[tauri::command]
pub(crate) async fn apply_table_ddl(
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
    ops: Vec<TableDdlOp>,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .get_driver(&connection_id)?
        .apply_table_ddl(schema.as_deref(), &table, &ops)
        .await
}
