use std::time::Instant;

use tauri::{AppHandle, State};

use crate::commands::emit_query_log;
use crate::error::AppError;
use crate::sql::ddl;
use crate::types::{
    CreateDatabaseRequest, CreateTableRequest, QueryLogSource, TableActionPreview, TableDdlOp,
};
use crate::AppState;

fn emit_ddl_outcome(
    app: &AppHandle,
    connection_id: &str,
    rendered: Result<Vec<String>, AppError>,
    fallback: &str,
    elapsed_ms: u64,
    result: &Result<(), AppError>,
) {
    let sql = rendered
        .ok()
        .filter(|stmts| !stmts.is_empty())
        .map(|stmts| stmts.join("\n"))
        .unwrap_or_else(|| fallback.to_string());
    emit_query_log(
        app,
        connection_id,
        QueryLogSource::Ddl,
        sql,
        elapsed_ms,
        None,
        result.as_ref().err().map(ToString::to_string),
    );
}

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
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    req: CreateDatabaseRequest,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    let driver = state.registry.get_driver(&connection_id)?;
    let rendered = ddl::render_create_database(driver.engine(), &req);
    let started = Instant::now();
    let result = driver.create_database(&req).await;
    emit_ddl_outcome(
        &app,
        &connection_id,
        rendered,
        &format!("CREATE DATABASE {}", req.name),
        started.elapsed().as_millis() as u64,
        &result,
    );
    result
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
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    name: String,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    let driver = state.registry.get_driver(&connection_id)?;
    let rendered = ddl::render_drop_database(driver.engine(), &name);
    let started = Instant::now();
    let result = driver.drop_database(&name).await;
    emit_ddl_outcome(
        &app,
        &connection_id,
        rendered,
        &format!("DROP DATABASE {name}"),
        started.elapsed().as_millis() as u64,
        &result,
    );
    result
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
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    req: CreateTableRequest,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    let driver = state.registry.get_driver(&connection_id)?;
    let rendered = ddl::render_create_table(driver.engine(), &req);
    let started = Instant::now();
    let result = driver.create_table(&req).await;
    emit_ddl_outcome(
        &app,
        &connection_id,
        rendered,
        &format!("CREATE TABLE {}", req.name),
        started.elapsed().as_millis() as u64,
        &result,
    );
    result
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
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    old_name: String,
    new_name: String,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    let driver = state.registry.get_driver(&connection_id)?;
    let rendered = ddl::render_table_action(
        driver.engine(),
        &TableActionPreview::Rename {
            schema: schema.clone(),
            old_name: old_name.clone(),
            new_name: new_name.clone(),
        },
    );
    let started = Instant::now();
    let result = driver
        .rename_table(schema.as_deref(), &old_name, &new_name)
        .await;
    emit_ddl_outcome(
        &app,
        &connection_id,
        rendered,
        &format!("ALTER TABLE {old_name} RENAME TO {new_name}"),
        started.elapsed().as_millis() as u64,
        &result,
    );
    result
}

#[tauri::command]
pub(crate) async fn truncate_table(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    let driver = state.registry.get_driver(&connection_id)?;
    let rendered = ddl::render_table_action(
        driver.engine(),
        &TableActionPreview::Truncate {
            schema: schema.clone(),
            table: table.clone(),
        },
    );
    let started = Instant::now();
    let result = driver.truncate_table(schema.as_deref(), &table).await;
    emit_ddl_outcome(
        &app,
        &connection_id,
        rendered,
        &format!("TRUNCATE TABLE {table}"),
        started.elapsed().as_millis() as u64,
        &result,
    );
    result
}

#[tauri::command]
pub(crate) async fn drop_table(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    let driver = state.registry.get_driver(&connection_id)?;
    let rendered = ddl::render_table_action(
        driver.engine(),
        &TableActionPreview::Drop {
            schema: schema.clone(),
            table: table.clone(),
        },
    );
    let started = Instant::now();
    let result = driver.drop_table(schema.as_deref(), &table).await;
    emit_ddl_outcome(
        &app,
        &connection_id,
        rendered,
        &format!("DROP TABLE {table}"),
        started.elapsed().as_millis() as u64,
        &result,
    );
    result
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
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
    ops: Vec<TableDdlOp>,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    let driver = state.registry.get_driver(&connection_id)?;
    let rendered = ddl::render_table_ddl(driver.engine(), schema.as_deref(), &table, &ops);
    let started = Instant::now();
    let result = driver
        .apply_table_ddl(schema.as_deref(), &table, &ops)
        .await;
    emit_ddl_outcome(
        &app,
        &connection_id,
        rendered,
        &format!("ALTER TABLE {table}"),
        started.elapsed().as_millis() as u64,
        &result,
    );
    result
}
