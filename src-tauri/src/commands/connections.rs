use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

use crate::drivers::{self, DatabaseDriver};
use crate::error::AppError;
use crate::keychain::SecretStore;
use crate::storage::AppStorage;
use crate::types::{
    ActiveConnection, ConnectionProfile, Engine, HostKeyPolicy, ResolvedSecrets, SecretKind,
    SshAuthMethod,
};
use crate::AppState;

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

pub(crate) fn preserve_last_connected_at(
    incoming: &mut ConnectionProfile,
    existing: Option<&ConnectionProfile>,
) {
    if incoming.last_connected_at.is_none() {
        if let Some(prev) = existing {
            incoming.last_connected_at = prev.last_connected_at;
        }
    }
}

pub(crate) fn record_last_connected(
    storage: &AppStorage,
    profile_id: &str,
    epoch_secs: u64,
) -> Result<(), AppError> {
    let mut profiles = storage.load_profiles()?;
    if let Some(entry) = profiles.iter_mut().find(|entry| entry.id == profile_id) {
        entry.last_connected_at = Some(epoch_secs);
        storage.save_profiles(&profiles)?;
    }
    Ok(())
}

const SECRET_KINDS: [SecretKind; 3] = [
    SecretKind::DbPassword,
    SecretKind::SshPassword,
    SecretKind::SshPassphrase,
];

fn uses_secret(profile: &ConnectionProfile, kind: SecretKind) -> bool {
    if matches!(profile.engine, Engine::Sqlite | Engine::Duckdb) {
        return false;
    }
    match kind {
        SecretKind::DbPassword => true,
        SecretKind::SshPassword => profile
            .ssh
            .as_ref()
            .is_some_and(|ssh| ssh.auth_method == SshAuthMethod::Password),
        SecretKind::SshPassphrase => profile
            .ssh
            .as_ref()
            .is_some_and(|ssh| ssh.auth_method == SshAuthMethod::PrivateKey),
    }
}

fn secret_mut(secrets: &mut ResolvedSecrets, kind: SecretKind) -> &mut Option<String> {
    match kind {
        SecretKind::DbPassword => &mut secrets.db_password,
        SecretKind::SshPassword => &mut secrets.ssh_password,
        SecretKind::SshPassphrase => &mut secrets.ssh_passphrase,
    }
}

fn with_keychain_fallback<T>(outcome: Result<T, AppError>, fallback: T) -> Result<T, AppError> {
    match outcome {
        Err(AppError::KeychainUnavailable(_)) => Ok(fallback),
        other => other,
    }
}

fn normalize_optional_field(field: &mut Option<String>) {
    *field = field
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
}

pub(super) fn normalize_profile(profile: &mut ConnectionProfile) {
    profile.name = profile.name.trim().to_owned();
    normalize_optional_field(&mut profile.database);
    normalize_optional_field(&mut profile.username);
    normalize_optional_field(&mut profile.file_path);
    normalize_optional_field(&mut profile.ca_cert_path);
    normalize_optional_field(&mut profile.folder);
    if let Some(ssh) = profile.ssh.as_mut() {
        ssh.host = ssh.host.trim().to_owned();
        ssh.username = ssh.username.trim().to_owned();
        normalize_optional_field(&mut ssh.private_key_path);
    }
}

pub(super) fn resolve_secrets(
    keychain: &dyn SecretStore,
    profile: &ConnectionProfile,
    mut secrets: ResolvedSecrets,
) -> Result<ResolvedSecrets, AppError> {
    for kind in SECRET_KINDS {
        let target = secret_mut(&mut secrets, kind);
        if !uses_secret(profile, kind) {
            *target = None;
        } else if profile.save_secret && target.is_none() {
            *target = with_keychain_fallback(keychain.get(&profile.id, kind), None)?
                .filter(|secret| !secret.is_empty());
        }
    }
    Ok(secrets)
}

pub(super) fn update_keychain(
    keychain: &dyn SecretStore,
    profile: &ConnectionProfile,
    mut secrets: ResolvedSecrets,
) -> Result<(), AppError> {
    for kind in SECRET_KINDS {
        let result = if profile.save_secret && uses_secret(profile, kind) {
            if let Some(secret) = secret_mut(&mut secrets, kind)
                .as_deref()
                .filter(|secret| !secret.is_empty())
            {
                keychain.set(&profile.id, kind, secret)
            } else {
                continue;
            }
        } else {
            keychain.delete(&profile.id, kind)
        };
        with_keychain_fallback(result, ())?;
    }
    Ok(())
}

pub(super) fn prompt_for_db_password(
    profile: &ConnectionProfile,
    secrets: &ResolvedSecrets,
    error: AppError,
) -> AppError {
    // The drivers flatten external handshake errors. Limit fallback to their
    // missing-password failure and MySQL's access-denied response without a password.
    if secrets.db_password.is_none()
        && matches!(&error, AppError::Connection(message) if match profile.engine {
            Engine::Postgres => message.starts_with("PostgreSQL: ") && message.ends_with(": password missing"),
            Engine::Mysql => message.starts_with("MySQL: Server error: `ERROR 1045 (28000): ") && message.contains("(using password: NO)"),
            Engine::Redis => message.starts_with("Redis: ") && (message.contains("NOAUTH") || message.contains("Authentication required")),
            Engine::Mongo => message.starts_with("MongoDB: ") && (message.contains("Authentication failed") || message.contains("requires authentication")),
            Engine::Sqlite | Engine::Duckdb => false,
        })
    {
        AppError::SecretRequired {
            profile_id: profile.id.clone(),
            missing: vec![SecretKind::DbPassword],
        }
    } else {
        error
    }
}

async fn check_ssh_passphrase(
    profile: &ConnectionProfile,
    secrets: &ResolvedSecrets,
) -> Result<(), AppError> {
    if secrets.ssh_passphrase.is_some() || !uses_secret(profile, SecretKind::SshPassphrase) {
        return Ok(());
    }
    let Some(path) = profile
        .ssh
        .as_ref()
        .and_then(|ssh| ssh.private_key_path.as_deref())
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
    else {
        return Ok(());
    };
    let encrypted = tokio::task::spawn_blocking(move || {
        matches!(
            russh::keys::load_secret_key(path, None),
            Err(russh::keys::Error::KeyIsEncrypted)
        )
    })
    .await
    .map_err(|error| AppError::Connection(format!("Could not inspect SSH key: {error}")))?;
    if encrypted {
        return Err(AppError::SecretRequired {
            profile_id: profile.id.clone(),
            missing: vec![SecretKind::SshPassphrase],
        });
    }
    Ok(())
}

async fn open_profile(
    app: &AppHandle,
    state: &AppState,
    profile: &ConnectionProfile,
    secrets: Option<ResolvedSecrets>,
    trust_policy: Option<HostKeyPolicy>,
    expected_fingerprint: Option<String>,
) -> Result<Arc<dyn DatabaseDriver>, AppError> {
    state.lifecycle()?.ensure_open()?;
    let mut normalized = profile.clone();
    normalize_profile(&mut normalized);
    let secrets = resolve_secrets(
        state.secrets.as_ref(),
        &normalized,
        secrets.unwrap_or_default(),
    )?;
    let known_hosts = if normalized.engine != Engine::Sqlite && normalized.ssh.is_some() {
        app.path()
            .home_dir()
            .map_err(|error| AppError::Connection(error.to_string()))?
            .join(".ssh")
            .join("known_hosts")
    } else {
        PathBuf::new()
    };
    check_ssh_passphrase(&normalized, &secrets).await?;
    drivers::connect_profile_with_fingerprint(
        &normalized,
        &secrets,
        &known_hosts,
        trust_policy.unwrap_or_default(),
        expected_fingerprint.as_deref(),
    )
    .await
    .map_err(|error| prompt_for_db_password(&normalized, &secrets, error))
}

#[tauri::command]
pub(crate) async fn list_profiles(
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionProfile>, AppError> {
    let _lock = state.storage_lock()?;
    state.storage.load_profiles()
}

#[tauri::command]
pub(crate) async fn save_profile(
    state: State<'_, AppState>,
    mut profile: ConnectionProfile,
    secrets: Option<ResolvedSecrets>,
) -> Result<ConnectionProfile, AppError> {
    normalize_profile(&mut profile);
    if profile.name.is_empty() {
        return Err(AppError::Validation("Connection name is required".into()));
    }
    if profile.id.trim().is_empty() {
        profile.id = Uuid::new_v4().to_string();
    }
    let _lock = state.storage_lock()?;
    let mut profiles = state.storage.load_profiles()?;
    update_keychain(
        state.secrets.as_ref(),
        &profile,
        secrets.unwrap_or_default(),
    )?;
    if let Some(existing) = profiles.iter_mut().find(|entry| entry.id == profile.id) {
        preserve_last_connected_at(&mut profile, Some(existing));
        *existing = profile.clone();
    } else {
        profiles.push(profile.clone());
    }
    state.storage.save_profiles(&profiles)?;
    Ok(profile)
}

#[tauri::command]
pub(crate) async fn delete_profile(
    state: State<'_, AppState>,
    profile_id: String,
) -> Result<(), AppError> {
    let _lock = state.storage_lock()?;
    let mut profiles = state.storage.load_profiles()?;
    for kind in SECRET_KINDS {
        with_keychain_fallback(state.secrets.delete(&profile_id, kind), ())?;
    }
    profiles.retain(|profile| profile.id != profile_id);
    state.storage.save_profiles(&profiles)
}

#[derive(serde::Serialize)]
pub(crate) struct KeychainStatus {
    available: bool,
}

#[tauri::command]
pub(crate) async fn keychain_status(
    state: State<'_, AppState>,
) -> Result<KeychainStatus, AppError> {
    Ok(KeychainStatus {
        available: state.secrets.is_available(),
    })
}

#[tauri::command]
pub(crate) async fn test_connection(
    app: AppHandle,
    state: State<'_, AppState>,
    profile: ConnectionProfile,
    secrets: Option<ResolvedSecrets>,
    trust_policy: Option<HostKeyPolicy>,
    expected_fingerprint: Option<String>,
) -> Result<(), AppError> {
    open_profile(
        &app,
        &state,
        &profile,
        secrets,
        trust_policy,
        expected_fingerprint,
    )
    .await?
    .disconnect()
    .await
}

#[tauri::command]
pub(crate) async fn connect_profile(
    app: AppHandle,
    state: State<'_, AppState>,
    profile_id: String,
    runtime_secrets: Option<ResolvedSecrets>,
    trust_policy: Option<HostKeyPolicy>,
    expected_fingerprint: Option<String>,
) -> Result<ActiveConnection, AppError> {
    let profile = {
        let _lock = state.storage_lock()?;
        state
            .storage
            .load_profiles()?
            .into_iter()
            .find(|profile| profile.id == profile_id)
    }
    .ok_or_else(|| AppError::Validation("Connection profile no longer exists".into()))?;
    let driver = open_profile(
        &app,
        &state,
        &profile,
        runtime_secrets,
        trust_policy,
        expected_fingerprint,
    )
    .await?;
    let profile_database = profile
        .database
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let database = driver
        .current_database()
        .await
        .ok()
        .flatten()
        .or(profile_database);
    let server_version = driver.server_version().await.ok().flatten();
    let connection = ActiveConnection {
        connection_id: Uuid::new_v4().to_string(),
        profile_id: profile.id.clone(),
        name: profile.name.clone(),
        engine: profile.engine,
        read_only: profile.read_only,
        env_tag: profile.env_tag.clone(),
        database,
        server_version,
    };
    let register = (|| {
        let _lock = state.storage_lock()?;
        if !state.storage.load_profiles()?.contains(&profile) {
            return Err(AppError::Validation(
                "Connection profile changed. Connect again to use the updated profile.".into(),
            ));
        }
        let lifecycle = state.lifecycle()?;
        lifecycle.ensure_open()?;
        state
            .registry
            .register_connection(connection.clone(), driver.clone());
        let _ = record_last_connected(&state.storage, &profile.id, now_epoch_secs());
        Ok(())
    })();
    if let Err(error) = register {
        let _ = driver.disconnect().await;
        return Err(error);
    }
    Ok(connection)
}

#[tauri::command]
pub(crate) async fn disconnect_profile(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<(), AppError> {
    state.registry.disconnect(&connection_id).await
}

#[tauri::command]
pub(crate) async fn list_databases(
    state: State<'_, AppState>,
    connection_id: String,
) -> Result<Vec<String>, AppError> {
    state
        .registry
        .get_driver(&connection_id)?
        .list_databases()
        .await
}

#[tauri::command]
pub(crate) async fn switch_database(
    state: State<'_, AppState>,
    connection_id: String,
    database: String,
) -> Result<ActiveConnection, AppError> {
    state.lifecycle()?.ensure_open()?;
    state
        .registry
        .switch_database(&connection_id, &database)
        .await
}
