use std::time::Instant;

use chrono::Utc;
use tauri::{AppHandle, State};
use uuid::Uuid;

use crate::commands::emit_query_log;
use crate::drivers::DEFAULT_SQL_ROW_LIMIT;
use crate::error::AppError;
use crate::sql::split::{split_statements, statement_at_offset};
use crate::types::{
    CellValue, Engine, ExecutionBatchResult, QueryHistoryEntry, QueryLogSource, SavedQuery,
};
use crate::AppState;

fn script_statements(engine: Engine, sql: &str) -> Vec<String> {
    split_statements(engine, sql)
        .into_iter()
        .map(|span| span.sql)
        .collect()
}

pub(super) fn cursor_statements(
    engine: Engine,
    sql: &str,
    cursor_offset: usize,
    selection: Option<&str>,
) -> Vec<String> {
    if let Some(selection) = selection.filter(|selected| !selected.trim().is_empty()) {
        return script_statements(engine, selection);
    }

    // CodeMirror counts UTF-16 code units, while the splitter uses UTF-8 byte offsets.
    let mut units = 0;
    let byte_offset = sql
        .char_indices()
        .find_map(|(byte_offset, ch)| {
            units += ch.len_utf16();
            (units > cursor_offset).then_some(byte_offset)
        })
        .unwrap_or(sql.len());
    statement_at_offset(engine, sql, byte_offset)
        .map(|span| span.sql)
        .into_iter()
        .collect()
}

async fn execute(
    app: &AppHandle,
    state: &AppState,
    connection_id: &str,
    session_id: &str,
    exec_id: &str,
    statements: Vec<String>,
    row_limit: Option<usize>,
) -> Result<ExecutionBatchResult, AppError> {
    if statements.is_empty() {
        let in_transaction = state
            .registry
            .get_session(session_id)
            .is_ok_and(|session| session.in_transaction());
        return Ok(ExecutionBatchResult {
            results: Vec::new(),
            in_transaction,
            total_elapsed_ms: 0,
            stopped_on_error: false,
        });
    }
    let _activity = state.begin_sql_work(session_id)?;
    let session = state
        .registry
        .get_or_open_session(connection_id, session_id)
        .await?;
    let fallback_sql = statements.join(";\n");
    let started = Instant::now();
    let result = session
        .execute_statements(
            exec_id,
            statements,
            row_limit.unwrap_or(DEFAULT_SQL_ROW_LIMIT),
        )
        .await;
    match &result {
        Ok(batch) => {
            for stmt in &batch.results {
                let row_count = if stmt.error.is_some() {
                    None
                } else {
                    stmt.rows_affected.or(Some(stmt.rows.len() as u64))
                };
                emit_query_log(
                    app,
                    connection_id,
                    QueryLogSource::Sql,
                    stmt.statement.clone(),
                    stmt.elapsed_ms,
                    row_count,
                    stmt.error.as_ref().map(ToString::to_string),
                );
            }
        }
        Err(err) => {
            emit_query_log(
                app,
                connection_id,
                QueryLogSource::Sql,
                fallback_sql,
                started.elapsed().as_millis() as u64,
                None,
                Some(err.to_string()),
            );
        }
    }
    result
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_sql_cursor(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    session_id: String,
    exec_id: String,
    sql: String,
    cursor_offset: usize,
    selection: Option<String>,
    row_limit: Option<usize>,
) -> Result<ExecutionBatchResult, AppError> {
    let engine = state.registry.get_driver(&connection_id)?.engine();
    let statements = cursor_statements(engine, &sql, cursor_offset, selection.as_deref());
    execute(
        &app,
        &state,
        &connection_id,
        &session_id,
        &exec_id,
        statements,
        row_limit,
    )
    .await
}

#[tauri::command]
pub(crate) async fn execute_sql_script(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    session_id: String,
    exec_id: String,
    sql: String,
    row_limit: Option<usize>,
) -> Result<ExecutionBatchResult, AppError> {
    let engine = state.registry.get_driver(&connection_id)?.engine();
    let statements = script_statements(engine, &sql);
    execute(
        &app,
        &state,
        &connection_id,
        &session_id,
        &exec_id,
        statements,
        row_limit,
    )
    .await
}

#[tauri::command]
pub(crate) async fn cancel_sql_execution(
    state: State<'_, AppState>,
    session_id: String,
    exec_id: String,
) -> Result<(), AppError> {
    state
        .registry
        .get_session(&session_id)?
        .cancel_execution(&exec_id)
        .await
}

#[tauri::command]
pub(crate) async fn fetch_buffered_cell(
    state: State<'_, AppState>,
    session_id: String,
    result_id: String,
    row_idx: usize,
    col_idx: usize,
) -> Result<CellValue, AppError> {
    state
        .registry
        .get_session(&session_id)?
        .fetch_buffered_cell(&result_id, row_idx, col_idx)
        .await
}

#[tauri::command]
pub(crate) async fn reset_sql_session(
    state: State<'_, AppState>,
    connection_id: String,
    session_id: String,
) -> Result<(), AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .reset_session(&connection_id, &session_id)
        .await?;
    Ok(())
}

#[tauri::command]
pub(crate) async fn close_sql_session(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), AppError> {
    state.registry.close_session(&session_id).await
}

#[tauri::command]
pub(crate) async fn list_saved_queries(
    state: State<'_, AppState>,
) -> Result<Vec<SavedQuery>, AppError> {
    let _lock = state.storage_lock()?;
    state.storage.load_saved_queries()
}

#[tauri::command]
pub(crate) async fn save_query(
    state: State<'_, AppState>,
    mut query: SavedQuery,
) -> Result<SavedQuery, AppError> {
    if query.title.trim().is_empty() {
        return Err(AppError::Validation("Saved query title is required".into()));
    }
    if query.id.trim().is_empty() {
        query.id = Uuid::new_v4().to_string();
    }
    query.updated_at = Utc::now().to_rfc3339();

    let _lock = state.storage_lock()?;
    let mut queries = state.storage.load_saved_queries()?;
    if let Some(existing) = queries.iter_mut().find(|saved| saved.id == query.id) {
        *existing = query.clone();
    } else {
        queries.push(query.clone());
    }
    state.storage.save_saved_queries(&queries)?;
    Ok(query)
}

#[tauri::command]
pub(crate) async fn delete_saved_query(
    state: State<'_, AppState>,
    id: String,
) -> Result<(), AppError> {
    let _lock = state.storage_lock()?;
    let mut queries = state.storage.load_saved_queries()?;
    queries.retain(|query| query.id != id);
    state.storage.save_saved_queries(&queries)
}

#[tauri::command]
pub(crate) async fn list_query_history(
    state: State<'_, AppState>,
) -> Result<Vec<QueryHistoryEntry>, AppError> {
    let _lock = state.storage_lock()?;
    state.storage.load_query_history()
}

#[tauri::command]
pub(crate) async fn toggle_pin_query_history(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<QueryHistoryEntry>, AppError> {
    let _lock = state.storage_lock()?;
    let mut entries = state.storage.load_query_history()?;
    if let Some(entry) = entries.iter_mut().find(|item| item.id == id) {
        entry.pinned = !entry.pinned;
    }
    state.storage.save_query_history(&entries)?;
    state.storage.load_query_history()
}

#[tauri::command]
pub(crate) async fn delete_query_history_entry(
    state: State<'_, AppState>,
    id: String,
) -> Result<Vec<QueryHistoryEntry>, AppError> {
    let _lock = state.storage_lock()?;
    let mut entries = state.storage.load_query_history()?;
    entries.retain(|item| item.id != id);
    state.storage.save_query_history(&entries)?;
    state.storage.load_query_history()
}

#[tauri::command]
pub(crate) async fn clear_query_history(
    state: State<'_, AppState>,
    keep_pinned: Option<bool>,
) -> Result<Vec<QueryHistoryEntry>, AppError> {
    let _lock = state.storage_lock()?;
    let keep = keep_pinned.unwrap_or(true);
    let mut entries = state.storage.load_query_history()?;
    if keep {
        entries.retain(|item| item.pinned);
    } else {
        entries.clear();
    }
    state.storage.save_query_history(&entries)?;
    state.storage.load_query_history()
}
