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
use tauri::{AppHandle, Emitter};
use uuid::Uuid;

use crate::types::{QueryLogEntry, QueryLogSource};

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
    let timestamp_ms = Utc::now().timestamp_millis().max(0) as u64;
    let entry = QueryLogEntry {
        id: Uuid::new_v4().to_string(),
        timestamp_ms,
        connection_id: connection_id.to_string(),
        source,
        sql,
        elapsed_ms,
        row_count,
        error,
    };
    let _ = app.emit("query-log", entry);
}

#[cfg(test)]
mod tests;
