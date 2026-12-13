use std::time::{Instant, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use tauri::{AppHandle, Emitter, State};

use crate::commands::emit_query_log;
use crate::error::AppError;
use crate::types::{
    QueryLogSource, RedisCommandBatchResult, RedisKeyDetail, RedisPubSubMessage, RedisScanResult,
    RedisServerInfo, RedisSetKeyRequest,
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

#[tauri::command]
pub(crate) async fn redis_publish(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    channel: String,
    message: String,
) -> Result<i64, AppError> {
    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let started = Instant::now();
    let result = redis.publish(&channel, &message).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!("PUBLISH {channel}");
    match &result {
        Ok(count) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Redis,
            log_cmd,
            elapsed_ms,
            Some((*count).max(0) as u64),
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
pub(crate) async fn redis_pubsub_start(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    sub_id: String,
    channels: Vec<String>,
    is_pattern: bool,
) -> Result<(), AppError> {
    let clean_channels: Vec<String> = channels
        .into_iter()
        .map(|c| c.trim().to_string())
        .filter(|c| !c.is_empty())
        .collect();
    if clean_channels.is_empty() {
        return Err(AppError::Validation(
            "Enter at least one channel or pattern to subscribe to".into(),
        ));
    }

    let driver = redis_driver(&state, &connection_id)?;
    let redis = driver.as_redis().expect("verified redis driver");
    let mut pubsub = redis.open_pubsub().await?;

    for ch in &clean_channels {
        if is_pattern {
            pubsub
                .psubscribe(ch)
                .await
                .map_err(|e| AppError::Connection(format!("PSUBSCRIBE {ch}: {e}")))?;
        } else {
            pubsub
                .subscribe(ch)
                .await
                .map_err(|e| AppError::Connection(format!("SUBSCRIBE {ch}: {e}")))?;
        }
    }

    if let Ok(mut guard) = state.pubsub_tasks.lock() {
        if let Some(prev) = guard.remove(&sub_id) {
            prev.abort();
        }
    }

    let task_sub_id = sub_id.clone();
    let app_handle = app.clone();
    let handle = tokio::spawn(async move {
        let mut stream = pubsub.into_on_message();
        while let Some(msg) = stream.next().await {
            let channel = msg.get_channel_name().to_string();
            let pattern = msg.get_pattern::<String>().ok();
            let payload = msg.get_payload::<String>().unwrap_or_else(|_| {
                let bytes: Vec<u8> = msg.get_payload().unwrap_or_default();
                String::from_utf8_lossy(&bytes).into_owned()
            });
            let timestamp_ms = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let _ = app_handle.emit(
                "redis-pubsub-message",
                RedisPubSubMessage {
                    sub_id: task_sub_id.clone(),
                    channel,
                    pattern,
                    payload,
                    timestamp_ms,
                },
            );
        }
    });

    if let Ok(mut guard) = state.pubsub_tasks.lock() {
        guard.insert(sub_id, handle.abort_handle());
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn redis_pubsub_stop(
    state: State<'_, AppState>,
    sub_id: String,
) -> Result<(), AppError> {
    if let Ok(mut guard) = state.pubsub_tasks.lock() {
        if let Some(handle) = guard.remove(&sub_id) {
            handle.abort();
        }
    }
    Ok(())
}
