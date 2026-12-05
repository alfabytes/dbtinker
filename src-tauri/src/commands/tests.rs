use super::connections::{
    normalize_profile, prompt_for_db_password, resolve_secrets, update_keychain,
};
use super::query::cursor_statements;
use crate::error::AppError;
use crate::keychain::{MemorySecretStore, SecretStore, UnavailableSecretStore};
use crate::types::{ConnectionProfile, Engine, ResolvedSecrets, SecretKind};

#[test]
fn sql_cursor_uses_utf16_code_units_before_selecting_a_statement() {
    let sql = "SELECT 'é🦀';\nSELECT 2;";
    let cursor = "SELECT 'é🦀';\nSE".encode_utf16().count();
    assert_eq!(
        cursor_statements(Engine::Postgres, sql, cursor, None),
        vec!["SELECT 2"]
    );
}

#[test]
fn sql_cursor_respects_selected_mysql_scripts_with_custom_delimiters() {
    let selected = "DELIMITER //\nCREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END//\nDELIMITER ;\nSELECT 3;";
    assert_eq!(
        cursor_statements(Engine::Mysql, "SELECT 99;", 0, Some(selected)),
        vec![
            "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END",
            "SELECT 3"
        ]
    );
}

fn profile() -> ConnectionProfile {
    serde_json::from_value(serde_json::json!({
        "id": " local ",
        "name": "Local",
        "engine": "postgres",
    }))
    .unwrap()
}

#[test]
fn a_runtime_empty_password_overrides_keychain_and_unavailability_falls_back_to_none() {
    let profile = profile();
    let keychain = MemorySecretStore::new();
    keychain
        .set(&profile.id, SecretKind::DbPassword, "stored")
        .unwrap();
    let runtime = ResolvedSecrets {
        db_password: Some(String::new()),
        ..Default::default()
    };
    assert_eq!(
        resolve_secrets(&keychain, &profile, runtime)
            .unwrap()
            .db_password
            .as_deref(),
        Some("")
    );
    assert_eq!(
        resolve_secrets(
            &UnavailableSecretStore,
            &profile,
            ResolvedSecrets::default()
        )
        .unwrap()
        .db_password,
        None
    );
}

#[test]
fn db_password_prompt_is_only_for_authentication_failures_without_a_supplied_password() {
    let profile = profile();
    let auth_error =
        AppError::Connection("PostgreSQL: invalid configuration: password missing".into());
    assert_eq!(
        prompt_for_db_password(&profile, &ResolvedSecrets::default(), auth_error.clone()),
        AppError::SecretRequired {
            profile_id: profile.id.clone(),
            missing: vec![SecretKind::DbPassword]
        }
    );
    let runtime = ResolvedSecrets {
        db_password: Some(String::new()),
        ..Default::default()
    };
    assert_eq!(
        prompt_for_db_password(&profile, &runtime, auth_error.clone()),
        auth_error
    );
    let unavailable = AppError::Connection("PostgreSQL: connection refused".into());
    assert_eq!(
        prompt_for_db_password(&profile, &ResolvedSecrets::default(), unavailable.clone()),
        unavailable
    );
}

#[tokio::test]
async fn quitting_requires_acknowledgement_of_backend_transactions_and_running_sql() {
    use crate::drivers::sqlite::SqliteDriver;
    use crate::storage::AppStorage;
    use crate::types::WorkspaceSnapshot;
    use crate::AppState;
    use std::sync::Arc;

    let root = tempfile::tempdir().unwrap();
    let state = AppState::new(
        AppStorage::new(root.path().join("config"), root.path().join("data")),
        Box::new(MemorySecretStore::new()),
    );
    let db = root.path().join("app.sqlite");
    let driver = Arc::new(SqliteDriver::connect(&db, false).unwrap());
    state.registry.register_driver("sqlite".into(), driver);
    let session = state
        .registry
        .get_or_open_session("sqlite", "tx")
        .await
        .unwrap();
    let result = session
        .execute_statements("begin", vec!["BEGIN".into()], 1000)
        .await
        .unwrap();
    assert!(result.in_transaction);
    let running = state.begin_sql_work("running").unwrap();
    let snapshot = WorkspaceSnapshot {
        theme: Some("dark".into()),
        ..WorkspaceSnapshot::default()
    };

    assert!(super::workspace::prepare_exit(&state, &["tx".into()], Some(&snapshot)).is_err());
    assert_eq!(
        state.storage.load_workspace().unwrap(),
        WorkspaceSnapshot::default()
    );
    drop(running);
    assert!(super::workspace::prepare_exit(&state, &[], None).is_err());
    assert!(super::workspace::prepare_exit(&state, &["tx".into()], Some(&snapshot)).unwrap());
    assert_eq!(state.storage.load_workspace().unwrap(), snapshot);
    assert!(state.begin_sql_work("late-query").is_err());
    state.registry.disconnect_all().await.unwrap();
    assert!(state.registry.open_transaction_sessions().is_empty());
}

#[test]
fn normalize_profile_trims_and_clears_blank_optional_fields() {
    let mut profile: ConnectionProfile = serde_json::from_value(serde_json::json!({
        "id": "pg-1",
        "name": "  Local PG  ",
        "engine": "postgres",
        "host": "localhost",
        "database": "   ",
        "username": "",
        "caCertPath": " \t ",
        "ssh": {
            "host": " bastion.internal ",
            "port": 22,
            "username": " ops ",
            "authMethod": "private_key",
            "privateKeyPath": "   "
        }
    }))
    .unwrap();

    normalize_profile(&mut profile);

    assert_eq!(profile.name, "Local PG");
    assert_eq!(profile.database, None);
    assert_eq!(profile.username, None);
    assert_eq!(profile.ca_cert_path, None);
    let ssh = profile.ssh.expect("ssh config retained");
    assert_eq!(ssh.host, "bastion.internal");
    assert_eq!(ssh.username, "ops");
    assert_eq!(ssh.private_key_path, None);
}

#[test]
fn empty_secrets_do_not_overwrite_keychain_and_blank_keychain_entry_resolves_to_none() {
    let profile = profile();
    let keychain = MemorySecretStore::new();
    keychain
        .set(&profile.id, SecretKind::DbPassword, "existing-secret")
        .unwrap();

    // Passing Some("") on save must not clobber the stored keychain password.
    update_keychain(
        &keychain,
        &profile,
        ResolvedSecrets {
            db_password: Some(String::new()),
            ..Default::default()
        },
    )
    .unwrap();
    assert_eq!(
        keychain.get(&profile.id, SecretKind::DbPassword).unwrap(),
        Some("existing-secret".into())
    );

    // If a stale empty string exists in keychain, secret resolution treats it as missing.
    keychain
        .set(&profile.id, SecretKind::DbPassword, "")
        .unwrap();
    assert_eq!(
        resolve_secrets(&keychain, &profile, ResolvedSecrets::default())
            .unwrap()
            .db_password,
        None
    );
}
