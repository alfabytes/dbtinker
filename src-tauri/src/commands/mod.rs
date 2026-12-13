pub(crate) mod ai;
pub(crate) mod connections;
pub(crate) mod ddl;
pub(crate) mod export;
pub(crate) mod mongodb;
pub(crate) mod query;
pub(crate) mod redis;
pub(crate) mod schema;
pub(crate) mod table;
pub(crate) mod workspace;

use chrono::Utc;
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::types::{QueryHistoryEntry, QueryLogEntry, QueryLogSource};
use crate::AppState;

pub(crate) fn emit_query_log(
    app: &AppHandle,
    connection_id: &str,
    source: QueryLogSource,
    sql: impl Into<String>,
    elapsed_ms: u64,
    row_count: Option<u64>,
    error: Option<String>,
) {
    let sql = sql.into();
    if sql.trim().is_empty() {
        return;
    }
    let id = Uuid::new_v4().to_string();
    let timestamp_ms = Utc::now().timestamp_millis().max(0) as u64;
    let entry = QueryLogEntry {
        id: id.clone(),
        timestamp_ms,
        connection_id: connection_id.to_string(),
        source,
        sql: sql.clone(),
        elapsed_ms,
        row_count,
        error: error.clone(),
    };
    let _ = app.emit("query-log", entry);

    // Persist user-initiated SQL, DDL, Redis, and MongoDB queries across app restarts
    if matches!(
        source,
        QueryLogSource::Sql | QueryLogSource::Ddl | QueryLogSource::Redis | QueryLogSource::Mongo
    ) {
        if let Some(state) = app.try_state::<AppState>() {
            let meta = state.registry.get_meta(connection_id).ok();
            let history_entry = QueryHistoryEntry {
                id,
                timestamp_ms,
                profile_id: meta.as_ref().map(|m| m.profile_id.clone()),
                connection_name: meta.as_ref().map(|m| m.name.clone()),
                engine: meta.as_ref().map(|m| m.engine),
                database: meta.as_ref().and_then(|m| m.database.clone()),
                source,
                sql,
                elapsed_ms,
                row_count,
                error,
                pinned: false,
            };
            if let Ok(_lock) = state.storage_lock() {
                if let Ok(mut list) = state.storage.load_query_history() {
                    list.insert(0, history_entry);
                    let _ = state.storage.save_query_history(&list);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests;
