pub mod duckdb;
pub mod mongodb;
pub mod mysql;
mod network;
pub mod postgres;
pub mod redis;
pub mod sqlite;

use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use async_trait::async_trait;

use crate::error::AppError;
use crate::export::write_rows_to_path;
pub use crate::export::ExportProgressFn;
use crate::types::{
    ActiveConnection, CellValue, CommitSummary, CreateDatabaseRequest, CreateTableRequest, Engine,
    ExecutionBatchResult, ExportFormat, ExportSummary, FkPeekRequest, ObjectDefinition, ObjectKind,
    RowRecord, SchemaTree, StagedOp, TableCellFetchRequest, TableDdlOp, TableExportRequest,
    TablePage, TablePageRequest, TableStructure,
};

/// Opens and tests the configured database and its optional single-hop tunnel.
pub async fn connect_profile(
    profile: &crate::types::ConnectionProfile,
    secrets: &crate::types::ResolvedSecrets,
    known_hosts_path: &Path,
    trust_policy: crate::types::HostKeyPolicy,
) -> Result<Arc<dyn DatabaseDriver>, AppError> {
    connect_profile_with_fingerprint(profile, secrets, known_hosts_path, trust_policy, None).await
}

/// Opens a profile and binds an interactive SSH trust retry to the approved host key.
pub async fn connect_profile_with_fingerprint(
    profile: &crate::types::ConnectionProfile,
    secrets: &crate::types::ResolvedSecrets,
    known_hosts_path: &Path,
    trust_policy: crate::types::HostKeyPolicy,
    expected_fingerprint: Option<&str>,
) -> Result<Arc<dyn DatabaseDriver>, AppError> {
    use crate::ssh::SshTunnel;
    use crate::types::{SecretKind, SshAuthMethod};

    if profile.engine == Engine::Sqlite {
        let path = profile
            .file_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .ok_or_else(|| AppError::Validation("SQLite file path is required".into()))?;
        return Ok(Arc::new(sqlite::SqliteDriver::connect(
            Path::new(path),
            profile.read_only,
        )?));
    }

    if profile.engine == Engine::Duckdb {
        let path = profile
            .file_path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
            .unwrap_or(":memory:");
        return Ok(Arc::new(duckdb::DuckdbDriver::connect(
            path,
            profile.read_only,
        )?));
    }

    let (host, port) = network::endpoint(profile)?;
    let tunnel = if let Some(config) = &profile.ssh {
        crate::ssh::validate_trust_approval(trust_policy, expected_fingerprint)?;
        let secret =
            match config.auth_method {
                SshAuthMethod::Password => {
                    Some(secrets.ssh_password.as_deref().ok_or_else(|| {
                        AppError::SecretRequired {
                            profile_id: profile.id.clone(),
                            missing: vec![SecretKind::SshPassword],
                        }
                    })?)
                }
                SshAuthMethod::PrivateKey => secrets.ssh_passphrase.as_deref(),
            };
        Some(
            SshTunnel::start_with_fingerprint(
                config,
                secret,
                host,
                port,
                known_hosts_path,
                trust_policy,
                expected_fingerprint,
            )
            .await?,
        )
    } else {
        None
    };
    let pwd = secrets.db_password.as_deref();
    match profile.engine {
        Engine::Postgres => Ok(Arc::new(
            postgres::PostgresDriver::connect(profile, pwd, tunnel).await?,
        )),
        Engine::Mysql => Ok(Arc::new(
            mysql::MysqlDriver::connect(profile, pwd, tunnel).await?,
        )),
        Engine::Redis => Ok(Arc::new(
            redis::RedisDriver::connect(profile, pwd, tunnel).await?,
        )),
        Engine::Mongo => Ok(Arc::new(
            mongodb::MongoDriver::connect(profile, pwd, tunnel).await?,
        )),
        Engine::Sqlite | Engine::Duckdb => unreachable!(),
    }
}

/// Default ad-hoc SQL result row cap when `0` is passed.
pub const DEFAULT_SQL_ROW_LIMIT: usize = 1_000;

/// Maximum rows retained per ad-hoc SQL statement result buffer.
pub const MAX_SQL_ROW_LIMIT: usize = 10_000;

/// Retained row budget per execution batch, across all statements.
pub const MAX_SQL_BATCH_ROW_BYTES: usize = 32 * 1024 * 1024;

pub(super) struct ResultRowBudget(usize);

impl Default for ResultRowBudget {
    fn default() -> Self {
        Self(MAX_SQL_BATCH_ROW_BYTES)
    }
}

impl ResultRowBudget {
    fn retain(&mut self, row: &[CellValue]) -> bool {
        let mut bytes = std::mem::size_of::<Vec<CellValue>>() * 2;
        for cell in row {
            let (full, preview) = match cell {
                CellValue::Text { value, .. } | CellValue::Json { value, .. } => (
                    value.capacity(),
                    value.len().min(crate::types::TEXT_TRUNCATE_BYTES),
                ),
                CellValue::Binary { preview_hex, .. } => (
                    preview_hex.capacity(),
                    preview_hex.len().min(MAX_BINARY_PREVIEW_HEX_CHARS),
                ),
                CellValue::Int(value) | CellValue::Decimal(value) | CellValue::Temporal(value) => {
                    (value.capacity(), value.len())
                }
                _ => (0, 0),
            };
            bytes = bytes
                .saturating_add(std::mem::size_of::<CellValue>() * 2)
                .saturating_add(full)
                .saturating_add(preview);
        }
        if let Some(remaining) = self.0.checked_sub(bytes) {
            self.0 = remaining;
            true
        } else {
            false
        }
    }
}

const MAX_BINARY_PREVIEW_HEX_CHARS: usize = 64;

/// Clamps a requested SQL row limit into `1..=MAX_SQL_ROW_LIMIT` (defaulting `0` to `1_000`).
pub fn clamp_sql_row_limit(row_limit: usize) -> usize {
    if row_limit == 0 {
        DEFAULT_SQL_ROW_LIMIT
    } else {
        row_limit.min(MAX_SQL_ROW_LIMIT)
    }
}

/// Converts a full untruncated `CellValue` into its bounded page/statement-result representation
/// (`Text`/`Json` capped at `TEXT_TRUNCATE_BYTES`, `Binary` hex preview capped at 32 bytes).
pub fn truncate_cell_for_page(cell: &CellValue) -> CellValue {
    match cell {
        CellValue::Text { value, .. } => CellValue::text_from_str(value),
        CellValue::Json { value, .. } => CellValue::json_from_str(value),
        CellValue::Binary {
            byte_len,
            preview_hex,
        } => {
            if preview_hex.len() > MAX_BINARY_PREVIEW_HEX_CHARS {
                CellValue::Binary {
                    byte_len: *byte_len,
                    preview_hex: preview_hex[..MAX_BINARY_PREVIEW_HEX_CHARS].to_string(),
                }
            } else {
                cell.clone()
            }
        }
        _ => cell.clone(),
    }
}

#[async_trait]
pub trait DatabaseDriver: Send + Sync {
    fn engine(&self) -> Engine;
    fn is_read_only(&self) -> bool;
    fn as_redis(&self) -> Option<&crate::drivers::redis::RedisDriver> {
        None
    }
    fn as_mongo(&self) -> Option<&crate::drivers::mongodb::MongoDriver> {
        None
    }
    async fn current_database(&self) -> Result<Option<String>, AppError>;
    async fn server_version(&self) -> Result<Option<String>, AppError> {
        Ok(None)
    }
    async fn list_databases(&self) -> Result<Vec<String>, AppError>;
    async fn switch_database(&self, database: &str) -> Result<Option<String>, AppError>;
    async fn introspect_schema(&self) -> Result<SchemaTree, AppError>;
    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> Result<TableStructure, AppError>;
    async fn get_object_definition(
        &self,
        kind: ObjectKind,
        schema: Option<&str>,
        name: &str,
    ) -> Result<ObjectDefinition, AppError>;
    async fn fetch_table_page(&self, req: &TablePageRequest) -> Result<TablePage, AppError>;
    async fn fetch_table_cell_value(
        &self,
        req: &TableCellFetchRequest,
    ) -> Result<CellValue, AppError>;
    async fn peek_foreign_key(&self, req: &FkPeekRequest) -> Result<Option<RowRecord>, AppError>;
    async fn preview_staged_changes(
        &self,
        schema: Option<&str>,
        table: &str,
        ops: &[StagedOp],
    ) -> Result<Vec<String>, AppError> {
        crate::sql::dml::render_staged_preview(self.engine(), schema, table, ops)
    }
    async fn commit_staged_changes(
        &self,
        schema: Option<&str>,
        table: &str,
        ops: &[StagedOp],
    ) -> Result<CommitSummary, AppError>;
    async fn create_database(&self, req: &CreateDatabaseRequest) -> Result<(), AppError>;
    async fn drop_database(&self, name: &str) -> Result<(), AppError>;
    async fn create_table(&self, req: &CreateTableRequest) -> Result<(), AppError>;
    async fn rename_table(
        &self,
        schema: Option<&str>,
        old_name: &str,
        new_name: &str,
    ) -> Result<(), AppError>;
    async fn truncate_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError>;
    async fn drop_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError>;
    async fn apply_table_ddl(
        &self,
        schema: Option<&str>,
        table: &str,
        ops: &[TableDdlOp],
    ) -> Result<(), AppError>;
    async fn stream_table_export(
        &self,
        req: &TableExportRequest,
        cancel: Arc<AtomicBool>,
        on_progress: ExportProgressFn,
    ) -> Result<ExportSummary, AppError>;
    async fn open_sql_session(&self, session_id: String) -> Result<Arc<dyn SqlSession>, AppError>;
    async fn disconnect(&self) -> Result<(), AppError>;
}

#[async_trait]
pub trait SqlSession: Send + Sync {
    async fn execute_statements(
        &self,
        exec_id: &str,
        statements: Vec<String>,
        row_limit: usize,
    ) -> Result<ExecutionBatchResult, AppError>;
    async fn cancel_execution(&self, exec_id: &str) -> Result<(), AppError>;
    fn in_transaction(&self) -> bool;
    async fn fetch_buffered_cell(
        &self,
        result_id: &str,
        row_idx: usize,
        col_idx: usize,
    ) -> Result<CellValue, AppError>;
    async fn export_buffered_result(
        &self,
        result_id: &str,
        format: ExportFormat,
        table_name: &str,
        dest_path: &Path,
    ) -> Result<ExportSummary, AppError>;
    async fn close(&self) -> Result<(), AppError>;
}

#[derive(Debug, Clone)]
pub struct BufferedResultSet {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<CellValue>>,
}

/// Bounded per-session store of untruncated `CellValue` rows for the most recent
/// execution batch. Cleared immediately on re-run or session close.
#[derive(Debug, Default)]
pub struct ResultBufferStore {
    results: RwLock<HashMap<String, Arc<BufferedResultSet>>>,
}

impl ResultBufferStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn clear(&self) {
        if let Ok(mut guard) = self.results.write() {
            guard.clear();
        }
    }

    pub fn len(&self) -> usize {
        self.results.read().map(|g| g.len()).unwrap_or(0)
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn store_result(
        &self,
        result_id: String,
        columns: Vec<String>,
        mut rows: Vec<Vec<CellValue>>,
    ) {
        if rows.len() > MAX_SQL_ROW_LIMIT {
            rows.truncate(MAX_SQL_ROW_LIMIT);
        }
        if let Ok(mut guard) = self.results.write() {
            guard.insert(result_id, Arc::new(BufferedResultSet { columns, rows }));
        }
    }

    pub fn get_result(&self, result_id: &str) -> Result<Arc<BufferedResultSet>, AppError> {
        let guard = self
            .results
            .read()
            .map_err(|_| AppError::Validation("result buffer lock poisoned".into()))?;
        guard.get(result_id).cloned().ok_or_else(|| {
            AppError::Validation(format!(
                "result buffer '{result_id}' is no longer available (re-run query to refresh)"
            ))
        })
    }

    pub fn get_cell(
        &self,
        result_id: &str,
        row_idx: usize,
        col_idx: usize,
    ) -> Result<CellValue, AppError> {
        let entry = self.get_result(result_id)?;
        let row = entry.rows.get(row_idx).ok_or_else(|| {
            AppError::Validation(format!(
                "row index {row_idx} out of bounds (buffered {} row(s))",
                entry.rows.len()
            ))
        })?;
        let cell = row.get(col_idx).ok_or_else(|| {
            AppError::Validation(format!(
                "column index {col_idx} out of bounds (row has {} column(s))",
                row.len()
            ))
        })?;
        Ok(cell.clone())
    }

    pub fn export_result(
        &self,
        engine: Engine,
        result_id: &str,
        format: ExportFormat,
        table_name: &str,
        dest_path: &Path,
    ) -> Result<ExportSummary, AppError> {
        let entry = self.get_result(result_id)?;
        let cancel = AtomicBool::new(false);
        write_rows_to_path(
            format,
            engine,
            None,
            table_name,
            &entry.columns,
            entry.rows.iter().cloned().map(Ok),
            dest_path,
            &cancel,
            |_| {},
        )
    }
}

struct RegisteredConnection {
    meta: Option<ActiveConnection>,
    driver: Arc<dyn DatabaseDriver>,
}

struct RegisteredSession {
    connection_id: Option<String>,
    opening: Arc<tokio::sync::Mutex<()>>,
    session: Option<Arc<dyn SqlSession>>,
}

/// Thread-safe registry of active database drivers, pinned SQL editor sessions,
/// and cancellable streaming export tasks.
#[derive(Default)]
pub struct ConnectionRegistry {
    connections: RwLock<HashMap<String, RegisteredConnection>>,
    sessions: RwLock<HashMap<String, RegisteredSession>>,
    exports: RwLock<HashMap<String, Arc<AtomicBool>>>,
}

impl ConnectionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_connection(&self, meta: ActiveConnection, driver: Arc<dyn DatabaseDriver>) {
        if let Ok(mut guard) = self.connections.write() {
            guard.insert(
                meta.connection_id.clone(),
                RegisteredConnection {
                    meta: Some(meta),
                    driver,
                },
            );
        }
    }

    pub fn register_driver(&self, connection_id: String, driver: Arc<dyn DatabaseDriver>) {
        if let Ok(mut guard) = self.connections.write() {
            guard.insert(connection_id, RegisteredConnection { meta: None, driver });
        }
    }

    pub fn get_driver(&self, connection_id: &str) -> Result<Arc<dyn DatabaseDriver>, AppError> {
        let guard = self
            .connections
            .read()
            .map_err(|_| AppError::Connection("connection registry lock poisoned".into()))?;
        guard
            .get(connection_id)
            .map(|c| c.driver.clone())
            .ok_or_else(|| {
                AppError::Connection(format!("connection '{connection_id}' is not active"))
            })
    }

    pub fn get_meta(&self, connection_id: &str) -> Result<ActiveConnection, AppError> {
        let guard = self
            .connections
            .read()
            .map_err(|_| AppError::Connection("connection registry lock poisoned".into()))?;
        guard
            .get(connection_id)
            .and_then(|c| c.meta.clone())
            .ok_or_else(|| {
                AppError::Connection(format!("connection '{connection_id}' is not active"))
            })
    }

    pub fn list_active_connections(&self) -> Vec<ActiveConnection> {
        let Ok(guard) = self.connections.read() else {
            return Vec::new();
        };
        let mut out: Vec<ActiveConnection> =
            guard.values().filter_map(|c| c.meta.clone()).collect();
        out.sort_by(|a, b| a.connection_id.cmp(&b.connection_id));
        out
    }

    pub fn register_session(
        &self,
        connection_id: Option<String>,
        session_id: String,
        session: Arc<dyn SqlSession>,
    ) {
        if let Ok(mut guard) = self.sessions.write() {
            guard.insert(
                session_id,
                RegisteredSession {
                    connection_id,
                    opening: Arc::default(),
                    session: Some(session),
                },
            );
        }
    }

    pub async fn get_or_open_session(
        &self,
        connection_id: &str,
        session_id: &str,
    ) -> Result<Arc<dyn SqlSession>, AppError> {
        // Always acquire the connections lock before the sessions lock. The reservation's
        // identity lets close/disconnect invalidate an opener while it is awaiting the DB.
        let (driver, opening, stale) = {
            let connections = self
                .connections
                .read()
                .map_err(|_| AppError::Connection("connection registry lock poisoned".into()))?;
            let driver = connections
                .get(connection_id)
                .ok_or_else(|| {
                    AppError::Connection(format!("connection '{connection_id}' is not active"))
                })?
                .driver
                .clone();
            let mut sessions = self
                .sessions
                .write()
                .map_err(|_| AppError::Connection("session registry lock poisoned".into()))?;
            let mut stale = None;
            let slot = sessions
                .entry(session_id.to_owned())
                .or_insert_with(|| RegisteredSession {
                    connection_id: Some(connection_id.into()),
                    opening: Arc::default(),
                    session: None,
                });
            if slot.connection_id.as_deref() != Some(connection_id) {
                stale = slot.session.take();
                slot.connection_id = Some(connection_id.into());
                slot.opening = Arc::default();
            } else if let Some(session) = &slot.session {
                return Ok(session.clone());
            }
            (driver, slot.opening.clone(), stale)
        };
        if let Some(session) = stale {
            let _ = session.close().await;
        }
        // Only concurrent openers for this particular reservation wait on one another.
        let _opening = opening.lock().await;
        let superseded =
            || AppError::Connection(format!("SQL session '{session_id}' was closed or replaced"));
        {
            let sessions = self
                .sessions
                .read()
                .map_err(|_| AppError::Connection("session registry lock poisoned".into()))?;
            let slot = sessions
                .get(session_id)
                .filter(|slot| Arc::ptr_eq(&slot.opening, &opening))
                .ok_or_else(superseded)?;
            if let Some(session) = &slot.session {
                return Ok(session.clone());
            }
        }
        let opened = driver.open_sql_session(session_id.to_string()).await?;
        {
            let connections = self
                .connections
                .read()
                .map_err(|_| AppError::Connection("connection registry lock poisoned".into()))?;
            let mut sessions = self
                .sessions
                .write()
                .map_err(|_| AppError::Connection("session registry lock poisoned".into()))?;
            if connections
                .get(connection_id)
                .is_some_and(|c| Arc::ptr_eq(&c.driver, &driver))
            {
                if let Some(slot) = sessions
                    .get_mut(session_id)
                    .filter(|slot| Arc::ptr_eq(&slot.opening, &opening))
                {
                    slot.session = Some(opened.clone());
                    return Ok(opened);
                }
            }
        }
        opened.close().await?;
        Err(superseded())
    }

    pub fn get_session(&self, session_id: &str) -> Result<Arc<dyn SqlSession>, AppError> {
        let guard = self
            .sessions
            .read()
            .map_err(|_| AppError::Connection("session registry lock poisoned".into()))?;
        guard
            .get(session_id)
            .and_then(|s| s.session.clone())
            .ok_or_else(|| AppError::Connection(format!("SQL session '{session_id}' is not open")))
    }

    pub async fn reset_session(
        &self,
        connection_id: &str,
        session_id: &str,
    ) -> Result<Arc<dyn SqlSession>, AppError> {
        self.close_session(session_id).await?;
        self.get_or_open_session(connection_id, session_id).await
    }

    pub async fn close_session(&self, session_id: &str) -> Result<(), AppError> {
        let removed = {
            let mut guard = self
                .sessions
                .write()
                .map_err(|_| AppError::Connection("session registry lock poisoned".into()))?;
            guard.remove(session_id).and_then(|r| r.session)
        };
        if let Some(session) = removed {
            session.close().await?;
        }
        Ok(())
    }

    pub fn open_transaction_sessions(&self) -> Vec<String> {
        let Ok(guard) = self.sessions.read() else {
            return Vec::new();
        };
        let mut ids: Vec<String> = guard
            .iter()
            .filter(|(_, reg)| reg.session.as_ref().is_some_and(|s| s.in_transaction()))
            .map(|(id, _)| id.clone())
            .collect();
        ids.sort();
        ids
    }

    pub fn register_export(&self, export_id: String) -> Arc<AtomicBool> {
        let flag = Arc::new(AtomicBool::new(false));
        if let Ok(mut guard) = self.exports.write() {
            if let Some(prev) = guard.insert(export_id, flag.clone()) {
                prev.store(true, Ordering::Relaxed);
            }
        }
        flag
    }

    pub fn cancel_export(&self, export_id: &str) -> bool {
        let Ok(guard) = self.exports.read() else {
            return false;
        };
        if let Some(flag) = guard.get(export_id) {
            flag.store(true, Ordering::Relaxed);
            true
        } else {
            false
        }
    }

    pub fn unregister_export(&self, export_id: &str) {
        if let Ok(mut guard) = self.exports.write() {
            guard.remove(export_id);
        }
    }

    pub async fn switch_database(
        &self,
        connection_id: &str,
        database: &str,
    ) -> Result<ActiveConnection, AppError> {
        let database = database.trim();
        if database.is_empty() {
            return Err(AppError::Validation("Database name is required".into()));
        }
        let driver = self.get_driver(connection_id)?;
        let active_db = driver.switch_database(database).await?;
        let (updated, sessions_to_close) = {
            let mut connections = self
                .connections
                .write()
                .map_err(|_| AppError::Connection("connection registry lock poisoned".into()))?;
            let mut sessions = self
                .sessions
                .write()
                .map_err(|_| AppError::Connection("session registry lock poisoned".into()))?;
            let entry = connections
                .get_mut(connection_id)
                .filter(|c| Arc::ptr_eq(&c.driver, &driver))
                .ok_or_else(|| {
                    AppError::Connection(format!("connection '{connection_id}' is not active"))
                })?;
            let meta = entry.meta.as_mut().ok_or_else(|| {
                AppError::Connection(format!("connection '{connection_id}' metadata unavailable"))
            })?;
            meta.database = active_db;
            let updated = meta.clone();

            let mut removed = Vec::new();
            sessions.retain(|_, slot| {
                if slot.connection_id.as_deref() != Some(connection_id) {
                    return true;
                }
                removed.extend(slot.session.take());
                false
            });
            (updated, removed)
        };

        let _ =
            futures_util::future::join_all(sessions_to_close.iter().map(|session| session.close()))
                .await;
        Ok(updated)
    }

    pub async fn disconnect(&self, connection_id: &str) -> Result<(), AppError> {
        let (driver, sessions_to_close) = {
            let mut connections = self
                .connections
                .write()
                .map_err(|_| AppError::Connection("connection registry lock poisoned".into()))?;
            let mut sessions = self
                .sessions
                .write()
                .map_err(|_| AppError::Connection("session registry lock poisoned".into()))?;
            let mut removed = Vec::new();
            sessions.retain(|_, slot| {
                if slot.connection_id.as_deref() != Some(connection_id) {
                    return true;
                }
                removed.extend(slot.session.take());
                false
            });
            (connections.remove(connection_id).map(|c| c.driver), removed)
        };

        let _ =
            futures_util::future::join_all(sessions_to_close.iter().map(|session| session.close()))
                .await;

        if let Some(drv) = driver {
            drv.disconnect().await?;
        }
        Ok(())
    }

    pub async fn disconnect_all(&self) -> Result<(), AppError> {
        if let Ok(mut exp_guard) = self.exports.write() {
            for flag in exp_guard.values() {
                flag.store(true, Ordering::Relaxed);
            }
            exp_guard.clear();
        }

        let (drivers, sessions) = {
            let mut connections = self
                .connections
                .write()
                .map_err(|_| AppError::Connection("connection registry lock poisoned".into()))?;
            let mut sessions = self
                .sessions
                .write()
                .map_err(|_| AppError::Connection("session registry lock poisoned".into()))?;
            let drivers: Vec<_> = connections.drain().map(|(_, c)| c.driver).collect();
            let sessions: Vec<_> = sessions.drain().filter_map(|(_, s)| s.session).collect();
            (drivers, sessions)
        };

        let _ =
            futures_util::future::join_all(sessions.iter().map(|session| session.close())).await;

        let outcomes =
            futures_util::future::join_all(drivers.iter().map(|drv| drv.disconnect())).await;
        outcomes.into_iter().collect::<Result<(), _>>()
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::Ordering;

    use super::*;
    use crate::types::TEXT_TRUNCATE_BYTES;

    #[test]
    fn result_buffer_store_evicts_previous_batch_and_validates_bounds() {
        let store = ResultBufferStore::new();
        assert!(store.is_empty());

        store.store_result(
            "r1".into(),
            vec!["id".into(), "body".into()],
            vec![vec![
                CellValue::Int("1".into()),
                CellValue::Text {
                    value: "full-untruncated-value".into(),
                    truncated: false,
                    byte_len: 22,
                },
            ]],
        );
        assert_eq!(store.len(), 1);

        assert_eq!(
            store.get_cell("r1", 0, 1).unwrap(),
            CellValue::Text {
                value: "full-untruncated-value".into(),
                truncated: false,
                byte_len: 22,
            }
        );
        assert!(matches!(
            store.get_cell("r1", 5, 0),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            store.get_cell("r1", 0, 5),
            Err(AppError::Validation(_))
        ));

        let tmp = tempfile::tempdir().unwrap();
        let out_csv = tmp.path().join("buffered.csv");
        let summary = store
            .export_result(Engine::Sqlite, "r1", ExportFormat::Csv, "t", &out_csv)
            .unwrap();
        assert_eq!(summary.rows_exported, 1);
        assert!(std::fs::read_to_string(&out_csv)
            .unwrap()
            .contains("full-untruncated-value"));

        // Clearing on re-run drops prior batch immediately
        store.clear();
        assert!(store.is_empty());
        assert!(matches!(
            store.get_cell("r1", 0, 0),
            Err(AppError::Validation(_))
        ));
    }

    #[test]
    fn clamps_row_limits_and_truncates_page_cells_safely() {
        assert_eq!(clamp_sql_row_limit(0), DEFAULT_SQL_ROW_LIMIT);
        assert_eq!(clamp_sql_row_limit(250), 250);
        assert_eq!(clamp_sql_row_limit(99_999), MAX_SQL_ROW_LIMIT);

        let full_text = CellValue::Text {
            value: "x".repeat(TEXT_TRUNCATE_BYTES + 100),
            truncated: false,
            byte_len: TEXT_TRUNCATE_BYTES + 100,
        };
        match truncate_cell_for_page(&full_text) {
            CellValue::Text {
                value,
                truncated,
                byte_len,
            } => {
                assert!(truncated);
                assert_eq!(byte_len, TEXT_TRUNCATE_BYTES + 100);
                assert_eq!(value.len(), TEXT_TRUNCATE_BYTES);
            }
            other => panic!("expected Text, got {other:?}"),
        }

        let full_bin = CellValue::Binary {
            byte_len: 40,
            preview_hex: "aa".repeat(40),
        };
        match truncate_cell_for_page(&full_bin) {
            CellValue::Binary {
                byte_len,
                preview_hex,
            } => {
                assert_eq!(byte_len, 40);
                assert_eq!(preview_hex.len(), 64);
            }
            other => panic!("expected Binary, got {other:?}"),
        }
    }

    #[test]
    fn connection_registry_tracks_and_cancels_export_flags() {
        let reg = ConnectionRegistry::new();
        let flag = reg.register_export("exp-1".into());
        assert!(!flag.load(Ordering::Relaxed));
        assert!(reg.cancel_export("exp-1"));
        assert!(flag.load(Ordering::Relaxed));
        reg.unregister_export("exp-1");
        assert!(!reg.cancel_export("exp-1"));

        assert!(matches!(
            reg.get_driver("missing"),
            Err(AppError::Connection(_))
        ));
        assert!(matches!(
            reg.get_session("missing"),
            Err(AppError::Connection(_))
        ));
    }

    struct MockSession {
        closed: AtomicBool,
    }

    #[async_trait]
    impl SqlSession for MockSession {
        async fn execute_statements(
            &self,
            _exec_id: &str,
            _statements: Vec<String>,
            _row_limit: usize,
        ) -> Result<ExecutionBatchResult, AppError> {
            unreachable!()
        }
        async fn cancel_execution(&self, _exec_id: &str) -> Result<(), AppError> {
            Ok(())
        }
        fn in_transaction(&self) -> bool {
            false
        }
        async fn fetch_buffered_cell(
            &self,
            _result_id: &str,
            _row_idx: usize,
            _col_idx: usize,
        ) -> Result<CellValue, AppError> {
            unreachable!()
        }
        async fn export_buffered_result(
            &self,
            _result_id: &str,
            _format: ExportFormat,
            _table_name: &str,
            _dest_path: &Path,
        ) -> Result<ExportSummary, AppError> {
            unreachable!()
        }
        async fn close(&self) -> Result<(), AppError> {
            self.closed.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    struct MockSwitchDriver {
        fail: bool,
    }

    #[async_trait]
    impl DatabaseDriver for MockSwitchDriver {
        fn engine(&self) -> Engine {
            Engine::Postgres
        }
        fn is_read_only(&self) -> bool {
            false
        }
        async fn current_database(&self) -> Result<Option<String>, AppError> {
            Ok(Some("postgres".into()))
        }
        async fn list_databases(&self) -> Result<Vec<String>, AppError> {
            Ok(vec!["dbtinker_demo".into(), "postgres".into()])
        }
        async fn switch_database(&self, database: &str) -> Result<Option<String>, AppError> {
            if self.fail {
                Err(AppError::Connection("permission denied".into()))
            } else {
                Ok(Some(database.to_owned()))
            }
        }
        async fn introspect_schema(&self) -> Result<SchemaTree, AppError> {
            unreachable!()
        }
        async fn get_table_structure(
            &self,
            _schema: Option<&str>,
            _table: &str,
        ) -> Result<TableStructure, AppError> {
            unreachable!()
        }
        async fn get_object_definition(
            &self,
            _kind: ObjectKind,
            _schema: Option<&str>,
            _name: &str,
        ) -> Result<ObjectDefinition, AppError> {
            unreachable!()
        }
        async fn fetch_table_page(&self, _req: &TablePageRequest) -> Result<TablePage, AppError> {
            unreachable!()
        }
        async fn fetch_table_cell_value(
            &self,
            _req: &TableCellFetchRequest,
        ) -> Result<CellValue, AppError> {
            unreachable!()
        }
        async fn peek_foreign_key(
            &self,
            _req: &FkPeekRequest,
        ) -> Result<Option<RowRecord>, AppError> {
            unreachable!()
        }
        async fn commit_staged_changes(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _ops: &[StagedOp],
        ) -> Result<CommitSummary, AppError> {
            unreachable!()
        }
        async fn create_database(&self, _req: &CreateDatabaseRequest) -> Result<(), AppError> {
            unreachable!()
        }
        async fn drop_database(&self, _name: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn create_table(&self, _req: &CreateTableRequest) -> Result<(), AppError> {
            unreachable!()
        }
        async fn rename_table(
            &self,
            _schema: Option<&str>,
            _old_name: &str,
            _new_name: &str,
        ) -> Result<(), AppError> {
            unreachable!()
        }
        async fn truncate_table(
            &self,
            _schema: Option<&str>,
            _table: &str,
        ) -> Result<(), AppError> {
            unreachable!()
        }
        async fn drop_table(&self, _schema: Option<&str>, _table: &str) -> Result<(), AppError> {
            unreachable!()
        }
        async fn apply_table_ddl(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _ops: &[TableDdlOp],
        ) -> Result<(), AppError> {
            unreachable!()
        }
        async fn stream_table_export(
            &self,
            _req: &TableExportRequest,
            _cancel: Arc<AtomicBool>,
            _on_progress: ExportProgressFn,
        ) -> Result<ExportSummary, AppError> {
            unreachable!()
        }
        async fn open_sql_session(
            &self,
            _session_id: String,
        ) -> Result<Arc<dyn SqlSession>, AppError> {
            Ok(Arc::new(MockSession {
                closed: AtomicBool::new(false),
            }))
        }
        async fn disconnect(&self) -> Result<(), AppError> {
            Ok(())
        }
    }

    #[tokio::test]
    async fn registry_switch_database_updates_meta_and_closes_sessions_only_on_success() {
        let reg = ConnectionRegistry::new();
        let meta = ActiveConnection {
            connection_id: "c1".into(),
            profile_id: "p1".into(),
            name: "Local".into(),
            engine: Engine::Postgres,
            read_only: false,
            env_tag: None,
            database: Some("postgres".into()),
            server_version: Some("PostgreSQL 16.4".into()),
        };

        // Failed switch keeps metadata and existing sessions intact
        reg.register_connection(meta.clone(), Arc::new(MockSwitchDriver { fail: true }));
        let s_fail = Arc::new(MockSession {
            closed: AtomicBool::new(false),
        });
        reg.register_session(Some("c1".into()), "sql-1".into(), s_fail.clone());
        assert!(matches!(
            reg.switch_database("c1", "other_db").await,
            Err(AppError::Connection(_))
        ));
        assert!(!s_fail.closed.load(Ordering::SeqCst));
        assert!(reg.get_session("sql-1").is_ok());
        assert_eq!(
            reg.list_active_connections()[0].database.as_deref(),
            Some("postgres")
        );

        // Successful switch updates metadata and drains + closes sessions
        reg.register_connection(meta, Arc::new(MockSwitchDriver { fail: false }));
        let s_ok = Arc::new(MockSession {
            closed: AtomicBool::new(false),
        });
        reg.register_session(Some("c1".into()), "sql-2".into(), s_ok.clone());
        let updated = reg.switch_database("c1", " dbtinker_demo ").await.unwrap();
        assert_eq!(updated.database.as_deref(), Some("dbtinker_demo"));
        assert_eq!(updated.server_version.as_deref(), Some("PostgreSQL 16.4"));
        assert!(s_ok.closed.load(Ordering::SeqCst));
        assert!(reg.get_session("sql-2").is_err());
        assert_eq!(
            reg.list_active_connections()[0].database.as_deref(),
            Some("dbtinker_demo")
        );
    }
}
