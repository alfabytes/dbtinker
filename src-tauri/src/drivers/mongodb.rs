use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures_util::TryStreamExt;
use mongodb::bson::{doc, Bson, Document};
use mongodb::options::{ClientOptions, Credential, ServerAddress, Tls, TlsOptions};
use mongodb::Client;
use tokio::sync::Mutex;

use super::network::{endpoint, non_empty};
use super::{DatabaseDriver, ExportProgressFn, SqlSession};
use crate::error::AppError;
use crate::ssh::SshTunnel;
use crate::types::{
    CellValue, CommitSummary, ConnectionProfile, CreateDatabaseRequest, CreateTableRequest, Engine,
    ExportSummary, FkPeekRequest, MongoCollectionSummary, MongoCommandResult, MongoFindRequest,
    MongoFindResult, MongoIndexInfo, ObjectDefinition, ObjectKind, RowRecord, SchemaTree, SslMode,
    StagedOp, TableCellFetchRequest, TableDdlOp, TableExportRequest, TablePage, TablePageRequest,
    TableStructure,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(15);
const DEFAULT_FIND_LIMIT: i64 = 50;
const MAX_FIND_LIMIT: i64 = 200;

fn connection_error(err: impl std::fmt::Display) -> AppError {
    AppError::Connection(format!("MongoDB: {err}"))
}

fn command_error(err: mongodb::error::Error) -> AppError {
    use mongodb::error::ErrorKind;
    match err.kind.as_ref() {
        ErrorKind::Io(_)
        | ErrorKind::ServerSelection { .. }
        | ErrorKind::DnsResolve { .. }
        | ErrorKind::ConnectionPoolCleared { .. } => connection_error(err),
        _ => AppError::Sql {
            message: err.to_string(),
            line: None,
            column: None,
        },
    }
}

fn unsupported_sql() -> AppError {
    AppError::Validation("This SQL operation is not supported for MongoDB connections".into())
}

pub(crate) fn parse_bson_document(raw: Option<&str>, label: &str) -> Result<Document, AppError> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(Document::new());
    };
    let bson: Bson = serde_json::from_str(trimmed)
        .map_err(|err| AppError::Validation(format!("Invalid {label} JSON: {err}")))?;
    match bson {
        Bson::Document(doc) => Ok(doc),
        _ => Err(AppError::Validation(format!(
            "{label} must be a JSON object (e.g. {{ \"field\": \"value\" }})"
        ))),
    }
}

pub(crate) fn parse_bson_value(raw: &str, label: &str) -> Result<Bson, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::Validation(format!("{label} must not be empty")));
    }
    serde_json::from_str::<Bson>(trimmed)
        .map_err(|err| AppError::Validation(format!("Invalid {label} JSON: {err}")))
}

pub(crate) fn format_bson_doc_pretty(doc: &Document) -> String {
    let ext = Bson::Document(doc.clone()).into_relaxed_extjson();
    serde_json::to_string_pretty(&ext).unwrap_or_else(|_| ext.to_string())
}

pub(crate) fn is_readonly_mongo_command(cmd: &Document) -> bool {
    let Some((first_key, _)) = cmd.iter().next() else {
        return false;
    };
    let lower = first_key.to_ascii_lowercase();
    match lower.as_str() {
        "ping" | "hello" | "ismaster" | "buildinfo" | "hostinfo" | "serverstatus"
        | "listdatabases" | "listcollections" | "listindexes" | "find" | "count" | "distinct"
        | "collstats" | "dbstats" | "explain" | "whatsmyuri" | "connectionstatus"
        | "usersinfo" | "rolesinfo" | "top" | "features" | "getparameter" | "getcmdlineopts"
        | "datasize" | "validate" | "currentop" => true,
        "aggregate" => {
            if let Ok(pipeline) = cmd.get_array("pipeline") {
                !pipeline.iter().any(|stage| {
                    stage.as_document().is_some_and(|stage_doc| {
                        stage_doc.contains_key("$out") || stage_doc.contains_key("$merge")
                    })
                })
            } else {
                true
            }
        }
        _ => false,
    }
}

pub struct MongoDriver {
    client: Client,
    current_db: RwLock<String>,
    read_only: bool,
    tunnel: Mutex<Option<SshTunnel>>,
}

impl MongoDriver {
    pub async fn connect(
        profile: &ConnectionProfile,
        db_password: Option<&str>,
        tunnel: Option<SshTunnel>,
    ) -> Result<Self, AppError> {
        let (raw_host, raw_port) = endpoint(profile)?;
        let default_db = non_empty(profile.database.as_deref())
            .unwrap_or("admin")
            .to_string();

        let mut options = if tunnel.is_none()
            && (raw_host.starts_with("mongodb://") || raw_host.starts_with("mongodb+srv://"))
        {
            tokio::time::timeout(CONNECT_TIMEOUT, ClientOptions::parse(raw_host))
                .await
                .map_err(|_| {
                    AppError::Connection(format!(
                        "MongoDB: URI resolution timed out after {}s",
                        CONNECT_TIMEOUT.as_secs()
                    ))
                })?
                .map_err(connection_error)?
        } else {
            let host = if tunnel.is_some() {
                "127.0.0.1".to_string()
            } else {
                raw_host.to_string()
            };
            let port = tunnel
                .as_ref()
                .map(SshTunnel::local_port)
                .unwrap_or(raw_port);
            let mut opts = ClientOptions::builder()
                .hosts(vec![ServerAddress::Tcp {
                    host,
                    port: Some(port),
                }])
                .direct_connection(true)
                .build();
            if let Some(username) = non_empty(profile.username.as_deref()) {
                opts.credential = Some(
                    Credential::builder()
                        .username(username.to_string())
                        .password(db_password.map(str::to_owned))
                        .build(),
                );
            }
            opts
        };

        // Apply TLS settings if explicitly configured on the profile
        match profile.ssl_mode {
            SslMode::Disable => {
                if !raw_host.starts_with("mongodb+srv://") {
                    options.tls = Some(Tls::Disabled);
                }
            }
            SslMode::Prefer | SslMode::Require => {
                let ca_file = non_empty(profile.ca_cert_path.as_deref()).map(PathBuf::from);
                let mut tls = TlsOptions::builder()
                    .allow_invalid_certificates(ca_file.is_none())
                    .build();
                tls.ca_file_path = ca_file;
                options.tls = Some(Tls::Enabled(tls));
            }
            SslMode::VerifyCa | SslMode::VerifyFull => {
                let ca_file = non_empty(profile.ca_cert_path.as_deref()).map(PathBuf::from);
                let mut tls = TlsOptions::builder()
                    .allow_invalid_certificates(false)
                    .build();
                tls.ca_file_path = ca_file;
                options.tls = Some(Tls::Enabled(tls));
            }
        }

        options.connect_timeout = Some(CONNECT_TIMEOUT);
        options.server_selection_timeout = Some(CONNECT_TIMEOUT);
        options.app_name = Some("dbtinker".to_string());
        if options.default_database.is_none() {
            options.default_database = Some(default_db.clone());
        }

        let resolved_db = options
            .default_database
            .clone()
            .filter(|s| !s.is_empty())
            .unwrap_or(default_db);

        let client = Client::with_options(options).map_err(connection_error)?;

        // Verify connectivity with bounded ping
        tokio::time::timeout(
            CONNECT_TIMEOUT,
            client.database(&resolved_db).run_command(doc! { "ping": 1 }),
        )
        .await
        .map_err(|_| {
            AppError::Connection(format!(
                "MongoDB: connection timed out after {}s",
                CONNECT_TIMEOUT.as_secs()
            ))
        })?
        .map_err(connection_error)?;

        Ok(Self {
            client,
            current_db: RwLock::new(resolved_db),
            read_only: profile.read_only,
            tunnel: Mutex::new(tunnel),
        })
    }

    fn active_db_name(&self) -> String {
        self.current_db
            .read()
            .map(|guard| guard.clone())
            .unwrap_or_else(|_| "admin".to_string())
    }

    fn ensure_writable(&self) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        Ok(())
    }

    async fn run_timed<T, F>(&self, fut: F) -> Result<T, AppError>
    where
        F: std::future::Future<Output = Result<T, AppError>>,
    {
        tokio::time::timeout(COMMAND_TIMEOUT, fut)
            .await
            .map_err(|_| {
                AppError::Connection(format!(
                    "MongoDB: request timed out after {}s",
                    COMMAND_TIMEOUT.as_secs()
                ))
            })?
    }

    pub async fn list_collections(&self) -> Result<Vec<MongoCollectionSummary>, AppError> {
        let db = self.client.database(&self.active_db_name());
        self.run_timed(async move {
            let mut cursor = db.list_collections().await.map_err(command_error)?;
            let mut items = Vec::new();
            while let Some(spec) = cursor.try_next().await.map_err(command_error)? {
                let col_type = format!("{:?}", spec.collection_type).to_lowercase();
                let count = if col_type == "collection" {
                    db.collection::<Document>(&spec.name)
                        .estimated_document_count()
                        .await
                        .ok()
                } else {
                    None
                };
                items.push(MongoCollectionSummary {
                    name: spec.name,
                    collection_type: col_type,
                    document_count: count,
                });
            }
            items.sort_by_key(|a| a.name.to_lowercase());
            Ok(items)
        })
        .await
    }

    pub async fn find_documents(&self, req: &MongoFindRequest) -> Result<MongoFindResult, AppError> {
        let col_name = req.collection.trim();
        if col_name.is_empty() {
            return Err(AppError::Validation(
                "Collection name must not be empty".into(),
            ));
        }
        let filter = parse_bson_document(req.filter_json.as_deref(), "filter")?;
        let sort = parse_bson_document(req.sort_json.as_deref(), "sort")?;
        let projection = parse_bson_document(req.projection_json.as_deref(), "projection")?;
        let limit = if req.limit <= 0 {
            DEFAULT_FIND_LIMIT
        } else {
            req.limit.clamp(1, MAX_FIND_LIMIT)
        };
        let skip = req.skip;

        let db = self.client.database(&self.active_db_name());
        let collection = db.collection::<Document>(col_name);
        let started = Instant::now();

        self.run_timed(async move {
            let total_count = if filter.is_empty() {
                collection
                    .estimated_document_count()
                    .await
                    .unwrap_or(0)
            } else {
                collection
                    .count_documents(filter.clone())
                    .await
                    .map_err(command_error)?
            };

            let mut action = collection.find(filter).skip(skip).limit(limit);
            if !sort.is_empty() {
                action = action.sort(sort);
            }
            if !projection.is_empty() {
                action = action.projection(projection);
            }

            let mut cursor = action.await.map_err(command_error)?;
            let mut documents = Vec::new();
            while let Some(doc) = cursor.try_next().await.map_err(command_error)? {
                documents.push(format_bson_doc_pretty(&doc));
            }
            Ok(MongoFindResult {
                documents,
                total_count,
                elapsed_ms: started.elapsed().as_millis() as u64,
            })
        })
        .await
    }

    pub async fn insert_document(
        &self,
        collection_name: &str,
        doc_json: &str,
    ) -> Result<String, AppError> {
        self.ensure_writable()?;
        let col_name = collection_name.trim();
        if col_name.is_empty() {
            return Err(AppError::Validation(
                "Collection name must not be empty".into(),
            ));
        }
        let document = parse_bson_document(Some(doc_json), "document")?;
        let db = self.client.database(&self.active_db_name());
        let collection = db.collection::<Document>(col_name);
        self.run_timed(async move {
            let res = collection
                .insert_one(document)
                .await
                .map_err(command_error)?;
            let ext = res.inserted_id.into_relaxed_extjson();
            Ok(ext.to_string())
        })
        .await
    }

    pub async fn replace_document(
        &self,
        collection_name: &str,
        id_json: &str,
        doc_json: &str,
    ) -> Result<u64, AppError> {
        self.ensure_writable()?;
        let col_name = collection_name.trim();
        if col_name.is_empty() {
            return Err(AppError::Validation(
                "Collection name must not be empty".into(),
            ));
        }
        let id_val = parse_bson_value(id_json, "document _id")?;
        let mut replacement = parse_bson_document(Some(doc_json), "document")?;
        replacement.insert("_id", id_val.clone());

        let db = self.client.database(&self.active_db_name());
        let collection = db.collection::<Document>(col_name);
        self.run_timed(async move {
            let res = collection
                .replace_one(doc! { "_id": id_val }, replacement)
                .await
                .map_err(command_error)?;
            Ok(res.modified_count)
        })
        .await
    }

    pub async fn delete_documents(
        &self,
        collection_name: &str,
        ids_json: &[String],
    ) -> Result<u64, AppError> {
        self.ensure_writable()?;
        let col_name = collection_name.trim();
        if col_name.is_empty() {
            return Err(AppError::Validation(
                "Collection name must not be empty".into(),
            ));
        }
        if ids_json.is_empty() {
            return Ok(0);
        }
        let mut ids = Vec::with_capacity(ids_json.len());
        for raw in ids_json {
            ids.push(parse_bson_value(raw, "document _id")?);
        }

        let db = self.client.database(&self.active_db_name());
        let collection = db.collection::<Document>(col_name);
        self.run_timed(async move {
            let res = collection
                .delete_many(doc! { "_id": { "$in": ids } })
                .await
                .map_err(command_error)?;
            Ok(res.deleted_count)
        })
        .await
    }

    pub async fn list_indexes(&self, collection_name: &str) -> Result<Vec<MongoIndexInfo>, AppError> {
        let col_name = collection_name.trim();
        if col_name.is_empty() {
            return Err(AppError::Validation(
                "Collection name must not be empty".into(),
            ));
        }
        let db = self.client.database(&self.active_db_name());
        let collection = db.collection::<Document>(col_name);
        self.run_timed(async move {
            let mut cursor = collection.list_indexes().await.map_err(command_error)?;
            let mut indexes = Vec::new();
            while let Some(idx) = cursor.try_next().await.map_err(command_error)? {
                let opts = idx.options.unwrap_or_default();
                let name = opts
                    .name
                    .unwrap_or_else(|| idx.keys.to_string());
                let keys_json = Bson::Document(idx.keys).into_relaxed_extjson().to_string();
                indexes.push(MongoIndexInfo {
                    name,
                    keys_json,
                    unique: opts.unique.unwrap_or(false),
                    sparse: opts.sparse.unwrap_or(false),
                });
            }
            Ok(indexes)
        })
        .await
    }

    pub async fn create_collection(&self, name: &str) -> Result<(), AppError> {
        self.ensure_writable()?;
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(AppError::Validation(
                "Collection name must not be empty".into(),
            ));
        }
        let db = self.client.database(&self.active_db_name());
        let owned = trimmed.to_string();
        self.run_timed(async move {
            db.create_collection(owned).await.map_err(command_error)?;
            Ok(())
        })
        .await
    }

    pub async fn drop_collection(&self, name: &str) -> Result<(), AppError> {
        self.ensure_writable()?;
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(AppError::Validation(
                "Collection name must not be empty".into(),
            ));
        }
        let db = self.client.database(&self.active_db_name());
        let collection = db.collection::<Document>(trimmed);
        self.run_timed(async move {
            collection.drop().await.map_err(command_error)?;
            Ok(())
        })
        .await
    }

    pub async fn run_command(&self, command_json: &str) -> Result<MongoCommandResult, AppError> {
        let cmd = parse_bson_document(Some(command_json), "command")?;
        if cmd.is_empty() {
            return Err(AppError::Validation(
                "Command document must not be empty (e.g. { \"ping\": 1 })".into(),
            ));
        }
        if self.read_only && !is_readonly_mongo_command(&cmd) {
            return Err(AppError::ReadOnlyBlocked);
        }
        let db = self.client.database(&self.active_db_name());
        let started = Instant::now();
        self.run_timed(async move {
            let reply = db.run_command(cmd).await.map_err(command_error)?;
            Ok(MongoCommandResult {
                output_json: format_bson_doc_pretty(&reply),
                elapsed_ms: started.elapsed().as_millis() as u64,
            })
        })
        .await
    }
}

#[async_trait]
impl DatabaseDriver for MongoDriver {
    fn engine(&self) -> Engine {
        Engine::Mongo
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    fn as_mongo(&self) -> Option<&MongoDriver> {
        Some(self)
    }

    async fn current_database(&self) -> Result<Option<String>, AppError> {
        Ok(Some(self.active_db_name()))
    }

    async fn server_version(&self) -> Result<Option<String>, AppError> {
        let db = self.client.database(&self.active_db_name());
        self.run_timed(async move {
            match db.run_command(doc! { "buildInfo": 1 }).await {
                Ok(doc) => Ok(doc
                    .get_str("version")
                    .ok()
                    .map(|v| format!("MongoDB {v}"))),
                Err(_) => Ok(None),
            }
        })
        .await
    }

    async fn list_databases(&self) -> Result<Vec<String>, AppError> {
        let client = self.client.clone();
        let fallback_db = self.active_db_name();
        self.run_timed(async move {
            match client.list_database_names().await {
                Ok(mut names) => {
                    names.sort_by_key(|n| n.to_lowercase());
                    if !names.contains(&fallback_db) {
                        names.insert(0, fallback_db);
                    }
                    Ok(names)
                }
                // Restricted users (e.g. Atlas single-DB user) may lack listDatabases privilege
                Err(_) => Ok(vec![fallback_db]),
            }
        })
        .await
    }

    async fn switch_database(&self, database: &str) -> Result<Option<String>, AppError> {
        let trimmed = database.trim();
        if trimmed.is_empty() {
            return Err(AppError::Validation("Database name must not be empty".into()));
        }
        let next = trimmed.to_string();
        let db = self.client.database(&next);
        self.run_timed(async move {
            db.run_command(doc! { "ping": 1 })
                .await
                .map_err(command_error)?;
            Ok(())
        })
        .await?;
        if let Ok(mut guard) = self.current_db.write() {
            *guard = next.clone();
        }
        Ok(Some(next))
    }

    async fn introspect_schema(&self) -> Result<SchemaTree, AppError> {
        Ok(SchemaTree {
            engine: Engine::Mongo,
            schemas: Vec::new(),
        })
    }

    async fn get_table_structure(
        &self,
        _schema: Option<&str>,
        _table: &str,
    ) -> Result<TableStructure, AppError> {
        Err(unsupported_sql())
    }

    async fn get_object_definition(
        &self,
        _kind: ObjectKind,
        _schema: Option<&str>,
        _name: &str,
    ) -> Result<ObjectDefinition, AppError> {
        Err(unsupported_sql())
    }

    async fn fetch_table_page(&self, _req: &TablePageRequest) -> Result<TablePage, AppError> {
        Err(unsupported_sql())
    }

    async fn fetch_table_cell_value(
        &self,
        _req: &TableCellFetchRequest,
    ) -> Result<CellValue, AppError> {
        Err(unsupported_sql())
    }

    async fn peek_foreign_key(&self, _req: &FkPeekRequest) -> Result<Option<RowRecord>, AppError> {
        Err(unsupported_sql())
    }

    async fn commit_staged_changes(
        &self,
        _schema: Option<&str>,
        _table: &str,
        _ops: &[StagedOp],
    ) -> Result<CommitSummary, AppError> {
        Err(unsupported_sql())
    }

    async fn create_database(&self, _req: &CreateDatabaseRequest) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn drop_database(&self, name: &str) -> Result<(), AppError> {
        self.ensure_writable()?;
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return Err(AppError::Validation("Database name must not be empty".into()));
        }
        let db = self.client.database(trimmed);
        self.run_timed(async move {
            db.drop().await.map_err(command_error)?;
            Ok(())
        })
        .await
    }

    async fn create_table(&self, _req: &CreateTableRequest) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn rename_table(
        &self,
        _schema: Option<&str>,
        _old_name: &str,
        _new_name: &str,
    ) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn truncate_table(&self, _schema: Option<&str>, _table: &str) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn drop_table(&self, _schema: Option<&str>, _table: &str) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn apply_table_ddl(
        &self,
        _schema: Option<&str>,
        _table: &str,
        _ops: &[TableDdlOp],
    ) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn stream_table_export(
        &self,
        _req: &TableExportRequest,
        _cancel: Arc<AtomicBool>,
        _on_progress: ExportProgressFn,
    ) -> Result<ExportSummary, AppError> {
        Err(unsupported_sql())
    }

    async fn open_sql_session(&self, _session_id: String) -> Result<Arc<dyn SqlSession>, AppError> {
        Err(unsupported_sql())
    }

    async fn disconnect(&self) -> Result<(), AppError> {
        if let Some(tunnel) = self.tunnel.lock().await.take() {
            tunnel.close().await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_extended_json_documents_and_object_ids() {
        let doc = parse_bson_document(
            Some(r#"{"_id": {"$oid": "507f1f77bcf86cd799439011"}, "status": "active", "age": {"$gte": 18}}"#),
            "filter",
        )
        .unwrap();
        assert!(matches!(doc.get("_id"), Some(Bson::ObjectId(_))));
        assert_eq!(doc.get_str("status").unwrap(), "active");

        let pretty = format_bson_doc_pretty(&doc);
        assert!(pretty.contains("507f1f77bcf86cd799439011"));

        let id = parse_bson_value(r#"{"$oid": "507f1f77bcf86cd799439011"}"#, "_id").unwrap();
        assert!(matches!(id, Bson::ObjectId(_)));

        assert!(parse_bson_document(Some("[1, 2, 3]"), "filter").is_err());
        assert!(parse_bson_document(None, "filter").unwrap().is_empty());
    }

    #[test]
    fn enforces_readonly_mongo_command_allowlist() {
        assert!(is_readonly_mongo_command(&doc! { "ping": 1 }));
        assert!(is_readonly_mongo_command(&doc! { "collStats": "users" }));
        assert!(is_readonly_mongo_command(&doc! {
            "aggregate": "orders",
            "pipeline": [{ "$match": { "ok": true } }],
            "cursor": {}
        }));
        assert!(!is_readonly_mongo_command(&doc! {
            "aggregate": "orders",
            "pipeline": [{ "$out": "orders_copy" }],
            "cursor": {}
        }));
        assert!(!is_readonly_mongo_command(&doc! { "drop": "users" }));
        assert!(!is_readonly_mongo_command(&doc! { "delete": "users" }));
    }
}
