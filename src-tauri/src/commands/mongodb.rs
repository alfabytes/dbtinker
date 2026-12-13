use std::time::Instant;

use tauri::{AppHandle, State};

use crate::commands::emit_query_log;
use crate::error::AppError;
use crate::types::{
    MongoCollectionSummary, MongoCommandResult, MongoFindRequest, MongoFindResult, MongoIndexInfo,
    QueryLogSource,
};
use crate::AppState;

fn mongo_driver(
    state: &AppState,
    connection_id: &str,
) -> Result<std::sync::Arc<dyn crate::drivers::DatabaseDriver>, AppError> {
    let driver = state.registry.get_driver(connection_id)?;
    if driver.as_mongo().is_none() {
        return Err(AppError::Validation(
            "Connection is not a MongoDB connection".into(),
        ));
    }
    Ok(driver)
}

#[tauri::command]
pub(crate) async fn mongo_list_collections(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<Vec<MongoCollectionSummary>, AppError> {
    let driver = mongo_driver(&state, &connection_id)?;
    let mongo = driver.as_mongo().expect("verified mongo driver");
    let started = Instant::now();
    let result = mongo.list_collections().await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match &result {
        Ok(cols) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Mongo,
            "listCollections",
            elapsed_ms,
            Some(cols.len() as u64),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Mongo,
            "listCollections",
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}

#[tauri::command]
pub(crate) async fn mongo_find_documents(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    request: MongoFindRequest,
) -> Result<MongoFindResult, AppError> {
    let driver = mongo_driver(&state, &connection_id)?;
    let mongo = driver.as_mongo().expect("verified mongo driver");
    let filter_disp = request
        .filter_json
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("{}");
    let log_cmd = format!(
        "db.{}.find({})",
        request.collection, filter_disp
    );
    let started = Instant::now();
    let result = mongo.find_documents(&request).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    match &result {
        Ok(res) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Mongo,
            log_cmd,
            res.elapsed_ms,
            Some(res.documents.len() as u64),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Mongo,
            log_cmd,
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}

#[tauri::command]
pub(crate) async fn mongo_insert_document(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    collection: String,
    document_json: String,
) -> Result<String, AppError> {
    let driver = mongo_driver(&state, &connection_id)?;
    let mongo = driver.as_mongo().expect("verified mongo driver");
    let started = Instant::now();
    let result = mongo.insert_document(&collection, &document_json).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!("db.{collection}.insertOne(...)");
    match &result {
        Ok(_) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Edit,
            log_cmd,
            elapsed_ms,
            Some(1),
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
pub(crate) async fn mongo_replace_document(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    collection: String,
    id_json: String,
    document_json: String,
) -> Result<u64, AppError> {
    let driver = mongo_driver(&state, &connection_id)?;
    let mongo = driver.as_mongo().expect("verified mongo driver");
    let started = Instant::now();
    let result = mongo
        .replace_document(&collection, &id_json, &document_json)
        .await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!("db.{collection}.replaceOne({{ _id: {id_json} }}, ...)");
    match &result {
        Ok(modified) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Edit,
            log_cmd,
            elapsed_ms,
            Some(*modified),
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
pub(crate) async fn mongo_delete_documents(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    collection: String,
    ids_json: Vec<String>,
) -> Result<u64, AppError> {
    let driver = mongo_driver(&state, &connection_id)?;
    let mongo = driver.as_mongo().expect("verified mongo driver");
    let started = Instant::now();
    let result = mongo.delete_documents(&collection, &ids_json).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!("db.{collection}.deleteMany({} ids)", ids_json.len());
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
pub(crate) async fn mongo_list_indexes(
    state: State<'_, AppState>,
    connection_id: String,
    collection: String,
) -> Result<Vec<MongoIndexInfo>, AppError> {
    let driver = mongo_driver(&state, &connection_id)?;
    let mongo = driver.as_mongo().expect("verified mongo driver");
    mongo.list_indexes(&collection).await
}

#[tauri::command]
pub(crate) async fn mongo_create_collection(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    name: String,
) -> Result<(), AppError> {
    let driver = mongo_driver(&state, &connection_id)?;
    let mongo = driver.as_mongo().expect("verified mongo driver");
    let started = Instant::now();
    let result = mongo.create_collection(&name).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!("db.createCollection(\"{name}\")");
    match &result {
        Ok(_) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Ddl,
            log_cmd,
            elapsed_ms,
            Some(1),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Ddl,
            log_cmd,
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}

#[tauri::command]
pub(crate) async fn mongo_drop_collection(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    name: String,
) -> Result<(), AppError> {
    let driver = mongo_driver(&state, &connection_id)?;
    let mongo = driver.as_mongo().expect("verified mongo driver");
    let started = Instant::now();
    let result = mongo.drop_collection(&name).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let log_cmd = format!("db.{name}.drop()");
    match &result {
        Ok(_) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Ddl,
            log_cmd,
            elapsed_ms,
            Some(1),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Ddl,
            log_cmd,
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}

#[tauri::command]
pub(crate) async fn mongo_run_command(
    app: AppHandle,
    state: State<'_, AppState>,
    connection_id: String,
    command_json: String,
) -> Result<MongoCommandResult, AppError> {
    let driver = mongo_driver(&state, &connection_id)?;
    let mongo = driver.as_mongo().expect("verified mongo driver");
    let started = Instant::now();
    let result = mongo.run_command(&command_json).await;
    let elapsed_ms = started.elapsed().as_millis() as u64;
    let summary = command_json.lines().next().unwrap_or("{}").trim().to_string();
    match &result {
        Ok(res) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Mongo,
            format!("runCommand({summary})"),
            res.elapsed_ms,
            Some(1),
            None,
        ),
        Err(err) => emit_query_log(
            &app,
            &connection_id,
            QueryLogSource::Mongo,
            format!("runCommand({summary})"),
            elapsed_ms,
            None,
            Some(err.to_string()),
        ),
    }
    result
}
