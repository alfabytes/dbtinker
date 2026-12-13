use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::Serialize;
use uuid::Uuid;

use crate::error::AppError;
use crate::types::{
    ConnectionProfile, QueryHistoryEntry, SavedQuery, StoredAiConfig, WorkspaceSnapshot,
};

const CONNECTIONS_FILE: &str = "connections.json";
const SAVED_QUERIES_FILE: &str = "saved_queries.json";
const QUERY_HISTORY_FILE: &str = "query_history.json";
const WORKSPACE_FILE: &str = "workspace.json";
const AI_CONFIG_FILE: &str = "ai_config.json";
const MAX_QUERY_HISTORY_ENTRIES: usize = 500;

/// Local JSON persistence for non-secret profiles, saved queries, and workspace layout.
#[derive(Debug, Clone)]
pub struct AppStorage {
    config_dir: PathBuf,
    data_dir: PathBuf,
}

const LEGACY_APP_ID: &str = "dev.dbtinker.app";

fn migrate_legacy_file(legacy_dir: &Path, target_dir: &Path, file_name: &str) {
    let target = target_dir.join(file_name);
    if target.exists() {
        return;
    }
    let legacy = legacy_dir.join(file_name);
    if legacy.is_file() {
        let _ = fs::copy(legacy, target);
    }
}

impl AppStorage {
    pub fn new(config_dir: PathBuf, data_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&config_dir);
        let _ = fs::create_dir_all(&data_dir);
        if let Some(parent) = config_dir.parent() {
            let legacy_config = parent.join(LEGACY_APP_ID);
            if legacy_config != config_dir && legacy_config.is_dir() {
                migrate_legacy_file(&legacy_config, &config_dir, CONNECTIONS_FILE);
            }
        }
        if let Some(parent) = data_dir.parent() {
            let legacy_data = parent.join(LEGACY_APP_ID);
            if legacy_data != data_dir && legacy_data.is_dir() {
                migrate_legacy_file(&legacy_data, &data_dir, SAVED_QUERIES_FILE);
                migrate_legacy_file(&legacy_data, &data_dir, WORKSPACE_FILE);
            }
        }
        Self {
            config_dir,
            data_dir,
        }
    }

    pub fn config_dir(&self) -> &Path {
        &self.config_dir
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn connections_path(&self) -> PathBuf {
        self.config_dir.join(CONNECTIONS_FILE)
    }

    fn saved_queries_path(&self) -> PathBuf {
        self.data_dir.join(SAVED_QUERIES_FILE)
    }

    fn query_history_path(&self) -> PathBuf {
        self.data_dir.join(QUERY_HISTORY_FILE)
    }

    fn ai_config_path(&self) -> PathBuf {
        self.config_dir.join(AI_CONFIG_FILE)
    }

    pub fn load_ai_config(&self) -> Result<StoredAiConfig, AppError> {
        let path = self.ai_config_path();
        if !path.exists() {
            return Ok(StoredAiConfig::default());
        }
        let raw = fs::read_to_string(&path)?;
        Ok(serde_json::from_str(&raw).unwrap_or_default())
    }

    pub fn save_ai_config(&self, config: &StoredAiConfig) -> Result<(), AppError> {
        atomic_write_json(&self.ai_config_path(), config)
    }

    fn workspace_path(&self) -> PathBuf {
        self.data_dir.join(WORKSPACE_FILE)
    }

    pub fn load_profiles(&self) -> Result<Vec<ConnectionProfile>, AppError> {
        read_json_or_default(&self.connections_path())
    }

    pub fn save_profiles(&self, profiles: &[ConnectionProfile]) -> Result<(), AppError> {
        atomic_write_json(&self.connections_path(), profiles)
    }

    pub fn load_saved_queries(&self) -> Result<Vec<SavedQuery>, AppError> {
        read_json_or_default(&self.saved_queries_path())
    }

    pub fn save_saved_queries(&self, queries: &[SavedQuery]) -> Result<(), AppError> {
        atomic_write_json(&self.saved_queries_path(), queries)
    }

    pub fn load_query_history(&self) -> Result<Vec<QueryHistoryEntry>, AppError> {
        let path = self.query_history_path();
        if !path.exists() {
            return Ok(Vec::new());
        }
        let raw = fs::read_to_string(&path).map_err(|err| {
            AppError::Storage(format!("failed to read {}: {err}", path.display()))
        })?;
        Ok(serde_json::from_str::<Vec<QueryHistoryEntry>>(&raw).unwrap_or_default())
    }

    pub fn save_query_history(&self, entries: &[QueryHistoryEntry]) -> Result<(), AppError> {
        let mut pinned = Vec::new();
        let mut unpinned = Vec::new();
        for entry in entries {
            if entry.pinned {
                pinned.push(entry.clone());
            } else {
                unpinned.push(entry.clone());
            }
        }
        let max_unpinned = MAX_QUERY_HISTORY_ENTRIES.saturating_sub(pinned.len());
        unpinned.truncate(max_unpinned);
        let mut combined = Vec::with_capacity(pinned.len() + unpinned.len());
        combined.extend(pinned);
        combined.extend(unpinned);
        combined.sort_by_key(|a| std::cmp::Reverse(a.timestamp_ms));
        atomic_write_json(&self.query_history_path(), &combined)
    }

    /// Loads `workspace.json`. If the file is missing or contains invalid JSON,
    /// logs a warning and falls back to an empty `WorkspaceSnapshot` without
    /// modifying `connections.json`.
    pub fn load_workspace(&self) -> Result<WorkspaceSnapshot, AppError> {
        let path = self.workspace_path();
        if !path.exists() {
            return Ok(WorkspaceSnapshot::default());
        }
        let raw = fs::read(&path).map_err(|err| {
            AppError::Storage(format!("failed to read {}: {err}", path.display()))
        })?;
        match serde_json::from_slice::<WorkspaceSnapshot>(&raw) {
            Ok(snapshot) => Ok(snapshot),
            Err(err) => {
                eprintln!(
                    "[dbtinker::storage] warning: failed to parse {} ({err}); falling back to empty workspace",
                    path.display()
                );
                Ok(WorkspaceSnapshot::default())
            }
        }
    }

    pub fn save_workspace(&self, snapshot: &WorkspaceSnapshot) -> Result<(), AppError> {
        atomic_write_json(&self.workspace_path(), snapshot)
    }
}

fn read_json_or_default<T: DeserializeOwned + Default>(path: &Path) -> Result<T, AppError> {
    if !path.exists() {
        return Ok(T::default());
    }
    let raw = fs::read_to_string(path)
        .map_err(|err| AppError::Storage(format!("failed to read {}: {err}", path.display())))?;
    serde_json::from_str(&raw)
        .map_err(|err| AppError::Storage(format!("failed to parse {}: {err}", path.display())))
}

fn atomic_write_json<T: Serialize + ?Sized>(path: &Path, value: &T) -> Result<(), AppError> {
    let parent = path.parent().ok_or_else(|| {
        AppError::Storage(format!(
            "cannot determine parent directory for {}",
            path.display()
        ))
    })?;
    fs::create_dir_all(parent).map_err(|err| {
        AppError::Storage(format!(
            "failed to create directory {}: {err}",
            parent.display()
        ))
    })?;

    let payload = serde_json::to_vec_pretty(value)
        .map_err(|err| AppError::Storage(format!("failed to serialize JSON: {err}")))?;

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("data.json");
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", Uuid::new_v4()));

    let write_res = (|| -> std::io::Result<()> {
        let mut file = fs::File::create(&tmp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::Storage(format!(
            "failed to write temporary file {}: {err}",
            tmp_path.display()
        )));
    }

    if let Err(err) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::Storage(format!(
            "failed to commit {}: {err}",
            path.display()
        )));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ConnectionProfile, Engine, SavedQuery, SslMode, WorkspaceSnapshot};

    fn sample_sqlite_profile(id: &str) -> ConnectionProfile {
        ConnectionProfile {
            id: id.into(),
            name: format!("SQLite {id}"),
            engine: Engine::Sqlite,
            host: None,
            port: None,
            database: None,
            username: None,
            file_path: Some("/tmp/test.db".into()),
            ssl_mode: SslMode::Disable,
            ca_cert_path: None,
            ssh: None,
            env_tag: None,
            folder: None,
            read_only: false,
            save_secret: true,
            last_connected_at: None,
        }
    }

    #[test]
    fn storage_recovers_from_corrupt_workspace_without_affecting_profiles() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = AppStorage::new(tmp.path().join("cfg"), tmp.path().join("data"));
        storage
            .save_profiles(&[sample_sqlite_profile("p1")])
            .unwrap();
        for corrupt in [
            b"{not-valid-json".as_slice(),
            b"{\"theme\": \"\xff\"}".as_slice(),
        ] {
            std::fs::write(storage.workspace_path(), corrupt).unwrap();

            assert_eq!(
                storage.load_workspace().unwrap(),
                WorkspaceSnapshot::default()
            );
            assert_eq!(
                storage.load_profiles().unwrap(),
                vec![sample_sqlite_profile("p1")]
            );
        }
    }

    #[test]
    fn storage_roundtrips_profiles_saved_queries_and_workspace_atomically() {
        let tmp = tempfile::tempdir().unwrap();
        let storage = AppStorage::new(tmp.path().join("cfg"), tmp.path().join("data"));

        assert!(storage.load_profiles().unwrap().is_empty());
        assert!(storage.load_saved_queries().unwrap().is_empty());
        assert!(storage.load_workspace().unwrap().tabs.is_empty());

        let profile = sample_sqlite_profile("p1");
        storage
            .save_profiles(std::slice::from_ref(&profile))
            .unwrap();
        assert_eq!(storage.load_profiles().unwrap(), vec![profile]);

        let query = SavedQuery {
            id: "q1".into(),
            title: "Active users".into(),
            sql: "SELECT * FROM users WHERE active = 1;".into(),
            connection_id: Some("p1".into()),
            updated_at: "2026-12-05T00:00:00Z".into(),
        };
        storage
            .save_saved_queries(std::slice::from_ref(&query))
            .unwrap();
        assert_eq!(storage.load_saved_queries().unwrap(), vec![query]);

        let ws = WorkspaceSnapshot {
            layout: Some(serde_json::json!({"type": "leaf", "id": "pane-1"})),
            tabs: vec![serde_json::json!({"id": "tab-1", "kind": "query", "sql": "SELECT 1"})],
            active_pane_id: Some("pane-1".into()),
            active_tab_id: Some("tab-1".into()),
            sidebar_open: true,
            theme: Some("dark".into()),
        };
        storage.save_workspace(&ws).unwrap();
        assert_eq!(storage.load_workspace().unwrap(), ws);

        // No stray .tmp files remain after atomic rename
        for dir in [tmp.path().join("cfg"), tmp.path().join("data")] {
            for entry in std::fs::read_dir(dir).unwrap() {
                let name = entry.unwrap().file_name().to_string_lossy().to_string();
                assert!(!name.ends_with(".tmp"), "stray temp file found: {name}");
            }
        }
    }

    #[test]
    fn migrates_profiles_from_legacy_app_identifier_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let legacy = tmp.path().join(LEGACY_APP_ID);
        let legacy_storage = AppStorage::new(legacy.clone(), legacy.clone());
        let profile = sample_sqlite_profile("legacy-1");
        legacy_storage
            .save_profiles(std::slice::from_ref(&profile))
            .unwrap();

        let next_dir = tmp.path().join("dev.dbtinker.client");
        let migrated = AppStorage::new(next_dir.clone(), next_dir);
        assert_eq!(migrated.load_profiles().unwrap(), vec![profile]);
    }
}
