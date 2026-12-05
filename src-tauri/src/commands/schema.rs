use tauri::State;

use crate::error::AppError;
use crate::types::{ObjectDefinition, ObjectKind, SchemaTree, TableStructure};
use crate::AppState;

#[tauri::command]
pub(crate) async fn introspect_schema(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<SchemaTree, AppError> {
    state
        .registry
        .get_driver(&connection_id)?
        .introspect_schema()
        .await
}

#[tauri::command]
pub(crate) async fn get_table_structure(
    state: State<'_, AppState>,
    connection_id: String,
    schema: Option<String>,
    table: String,
) -> Result<TableStructure, AppError> {
    state
        .registry
        .get_driver(&connection_id)?
        .get_table_structure(schema.as_deref(), &table)
        .await
}

#[tauri::command]
pub(crate) async fn get_object_definition(
    state: State<'_, AppState>,
    connection_id: String,
    kind: ObjectKind,
    schema: Option<String>,
    name: String,
) -> Result<ObjectDefinition, AppError> {
    state
        .registry
        .get_driver(&connection_id)?
        .get_object_definition(kind, schema.as_deref(), &name)
        .await
}
