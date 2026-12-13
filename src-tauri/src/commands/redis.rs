use std::time::Instant;

use tauri::{AppHandle, State};

use crate::commands::emit_query_log;
use crate::error::AppError;
use crate::types::{
    QueryLogSource, RedisCommandBatchResult, RedisKeyDetail, RedisScanResult, RedisServerInfo,
    RedisSetKeyRequest,
};
use crate::AppState;

fn redis_driver(
    state: &AppState,
    connection_id: &str,
) -> Result<std::sync::Arc<dyn crate::drivers::DatabaseDriver>, AppError> {
    let driver = state.registry.get_driver(connection_id)?;
    if driver.as_redis().is_none() {
        return Err(AppError::Validation(
            "Connection is not a Redis connection".into(),
        ));
    }
    Ok(driver)
}

#[tauri::command]
pub(crate) async fn redis_scan_keys(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    pattern: Option<String>,
    cursor: Option<u64>,
    count: Option<u32>,
) -> Result<RedisScanResult, AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let cursor = cursor.unwrap_or(0);
    let pat_display = pattern
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("*");
    let started = Instant::now();
    let result = redis.scan_keys(pattern.as_deref(), cursor, count).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!(
        "SCAN {cursor} MATCH {pat_display} COUNT {}",
        count.unwrap_or(200)
    );
    match &result {
        Ok(res) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Redis,
            log_cmd,
            elapsed_ms,
            Some(res.keys.len() as u64),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Redis,
            log_cmd,
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}

#[tauri::command]
pub(crate) async fn redis_get_key(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
    cursor: Option<u64>,
    count: Option<u32>,
) -> Result<RedisKeyDetail, AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let started = Instant::now();
    let result = redis.get_key(&key, cursor, count).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!("GET/INSPECT {key}");
    match &result {
        Ok(_) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Redis,
            log_cmd,
            elapsed_ms,
            Some(1),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Redis,
            log_cmd,
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}

#[tauri::command]
pub(crate) async fn redis_set_key(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    request: RedisSetKeyRequest,
) -> Result<(), AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let started = Instant::now();
    let result = redis.set_key(&request).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(summary) => {
            emit_query_log(
                &app,
                &connection_id,
                QueryLogSource::Edit,
                summary,
                elapsed_ms,
                Some(1),
                None,
            );
            Ok(())
        }
        Err(err) => {
            emit_query_log(
                &app,
                &connection_id,
                QueryLogSource::Edit,
                "REDIS SET",
                elapsed_ms,
                None,
                Some(err.to_string()),
            );
            Err(err)
        }
    }
}

#[tauri::command]
pub(crate) async fn redis_set_ttl(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    key: String,
    ttl_seconds: Option<i64>,
) -> Result<(), AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let started = Instant::now();
    let result = redis.set_ttl(&key, ttl_seconds).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(summary) => {
            emit_query_log(
                &app,
                &connection_id,
                QueryLogSource::Edit,
                summary,
                elapsed_ms,
                Some(1),
                None,
            );
            Ok(())
        }
        Err(err) => {
            emit_query_log(
                &app,
                &connection_id,
                QueryLogSource::Edit,
                format!("EXPIRE/PERSIST {key}"),
                elapsed_ms,
                None,
                Some(err.to_string()),
            );
            Err(err)
        }
    }
}

#[tauri::command]
pub(crate) async fn redis_rename_key(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    old_key: String,
    new_key: String,
) -> Result<(), AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let started = Instant::now();
    let result = redis.rename_key(&old_key, &new_key).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match result {
        Ok(summary) => {
            emit_query_log(
                &app,
                &connection_id,
                QueryLogSource::Edit,
                summary,
                elapsed_ms,
                Some(1),
                None,
            );
            Ok(())
        }
        Err(err) => {
            emit_query_log(
                &app,
                &connection_id,
                QueryLogSource::Edit,
                format!("RENAMENX {old_key} {new_key}"),
                elapsed_ms,
                None,
                Some(err.to_string()),
            );
            Err(err)
        }
    }
}

#[tauri::command]
pub(crate) async fn redis_delete_keys(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    keys: Vec<String>,
) -> Result<u64, AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let started = Instant::now();
    let result = redis.delete_keys(&keys).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!("UNLINK {}", keys.join(" "));
    match &result {
        Ok(deleted) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Edit,
            log_cmd,
            elapsed_ms,
            Some(*deleted),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Edit,
            log_cmd,
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}

#[tauri::command]
pub(crate) async fn redis_execute_command(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    command: String,
) -> Result<RedisCommandBatchResult, AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let batch = redis.execute_commands(&command).await?;
    for line in &batch.results {
        emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Redis,
            &line.command,
            line.elapsed_ms,
            if line.is_error { None } else { Some(1) },
            if line.is_error {
                Some(line.output.clone())
            } else {
                None
            },
        );
    }
    Ok(batch)
}

#[tauri::command]
pub(crate) async fn redis_delete_prefix(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    prefix: String,
) -> Result<u64, AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let started = Instant::now();
    let result = redis.delete_prefix(&prefix).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!("SCAN+UNLINK {prefix}*");
    match &result {
        Ok(deleted) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Edit,
            log_cmd,
            elapsed_ms,
            Some(*deleted),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Edit,
            log_cmd,
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}

#[tauri::command]
pub(crate) async fn redis_get_info(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<RedisServerInfo, AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let started = Instant::now();
    let result = redis.get_server_info().await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match &result {
        Ok(_) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Redis,
            "INFO",
            elapsed_ms,
            Some(1),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Redis,
            "INFO",
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}
