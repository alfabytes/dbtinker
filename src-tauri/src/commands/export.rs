use std::path::Path;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use crate::error::AppError;
use crate::types::{ExportFormat, ExportSummary, TableExportRequest};
use crate::AppState;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportProgress<'a> {
    export_id: &'a str,
    rows_exported: u64,
}

#[tauri::command]
pub(crate) async fn export_table(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    export_id: String,
    req: TableExportRequest,
) -> Result<ExportSummary, AppError> {
    let driver = state.registry.get_driver(&connection_id)?;
    let (cancel, _registration) = state.begin_export(&export_id)?;
    let progress_id = export_id.clone();
    driver
        .stream_table_export(
            &req,
            cancel,
            Box::new(move |rows_exported| {
                let _ = app.emit(
                    "export-progress",
                    ExportProgress {
                        export_id: &progress_id,
                        rows_exported,
                    },
                );
            }),
        )
        .await
}

#[tauri::command]
pub(crate) async fn export_sql_result(
    state: State<'_, AppState>,
    session_id: String,
    result_id: String,
    format: ExportFormat,
    table_name: String,
    dest_path: String,
) -> Result<ExportSummary, AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .get_session(&session_id)?
        .export_buffered_result(&result_id, format, &table_name, Path::new(&dest_path))
        .await
}

#[tauri::command]
pub(crate) async fn cancel_export(
    state: State<'_, AppState>,
    export_id: String,
) -> Result<(), AppError> {
    state.registry.cancel_export(&export_id);
    Ok(())
}

#[tauri::command]
pub(crate) async fn write_text_file(path: String, content: String) -> Result<(), AppError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppError::Validation("Destination path must not be empty".into()));
    }
    tokio::fs::write(trimmed, content.as_bytes())
        .await
        .map_err(|err| AppError::Storage(format!("Failed to write file: {err}")))
}
