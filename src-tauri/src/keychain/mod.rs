use std::collections::HashMap;
use std::sync::RwLock;

use crate::error::AppError;
use crate::types::SecretKind;

/// Service identifier used when storing credentials in the OS keychain.
pub const KEYCHAIN_SERVICE: &str = "dbtinker";

/// Formats the canonical keychain account key for a profile secret.
pub fn secret_key(profile_id: &str, kind: SecretKind) -> String {
    format!("{KEYCHAIN_SERVICE}:{profile_id}:{kind}")
}

/// Abstraction over OS credential storage so tests and unavailable environments
/// can swap implementations without ever falling back to plaintext disk files.
pub trait SecretStore: Send + Sync {
    fn get(&self, profile_id: &str, kind: SecretKind) -> Result<Option<String>, AppError>;
    fn set(&self, profile_id: &str, kind: SecretKind, secret: &str) -> Result<(), AppError>;
    fn delete(&self, profile_id: &str, kind: SecretKind) -> Result<(), AppError>;
    fn is_available(&self) -> bool;
}

/// OS keychain implementation backed by `keyring`.
#[derive(Debug, Default, Clone)]
pub struct KeyringSecretStore;

impl KeyringSecretStore {
    pub fn new() -> Self {
        Self
    }

    fn map_keyring_err(err: keyring::Error) -> AppError {
        match err {
            keyring::Error::NoStorageAccess(inner) => {
                AppError::KeychainUnavailable(inner.to_string())
            }
            keyring::Error::PlatformFailure(inner) => {
                AppError::KeychainUnavailable(inner.to_string())
            }
            other => AppError::Storage(other.to_string()),
        }
    }
}

impl SecretStore for KeyringSecretStore {
    fn get(&self, profile_id: &str, kind: SecretKind) -> Result<Option<String>, AppError> {
        let key = secret_key(profile_id, kind);
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &key).map_err(Self::map_keyring_err)?;
        match entry.get_password() {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) => Err(Self::map_keyring_err(err)),
        }
    }

    fn set(&self, profile_id: &str, kind: SecretKind, secret: &str) -> Result<(), AppError> {
        let key = secret_key(profile_id, kind);
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &key).map_err(Self::map_keyring_err)?;
        entry.set_password(secret).map_err(Self::map_keyring_err)
    }

    fn delete(&self, profile_id: &str, kind: SecretKind) -> Result<(), AppError> {
        let key = secret_key(profile_id, kind);
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &key).map_err(Self::map_keyring_err)?;
        match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(err) => Err(Self::map_keyring_err(err)),
        }
    }

    fn is_available(&self) -> bool {
        let entry = match keyring::Entry::new(
            KEYCHAIN_SERVICE,
            "dbtinker:__availability_probe__",
        ) {
            Ok(entry) => entry,
            Err(_) => return false,
        };
        matches!(entry.get_password(), Ok(_) | Err(keyring::Error::NoEntry))
    }
}

/// In-memory `SecretStore` for unit and integration tests.
#[derive(Debug, Default)]
pub struct MemorySecretStore {
    entries: RwLock<HashMap<String, String>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SecretStore for MemorySecretStore {
    fn get(&self, profile_id: &str, kind: SecretKind) -> Result<Option<String>, AppError> {
        let key = secret_key(profile_id, kind);
        let guard = self
            .entries
            .read()
            .map_err(|_| AppError::Storage("secret store lock poisoned".into()))?;
        Ok(guard.get(&key).cloned())
    }

    fn set(&self, profile_id: &str, kind: SecretKind, secret: &str) -> Result<(), AppError> {
        let key = secret_key(profile_id, kind);
        let mut guard = self
            .entries
            .write()
            .map_err(|_| AppError::Storage("secret store lock poisoned".into()))?;
        guard.insert(key, secret.to_string());
        Ok(())
    }

    fn delete(&self, profile_id: &str, kind: SecretKind) -> Result<(), AppError> {
        let key = secret_key(profile_id, kind);
        let mut guard = self
            .entries
            .write()
            .map_err(|_| AppError::Storage("secret store lock poisoned".into()))?;
        guard.remove(&key);
        Ok(())
    }

    fn is_available(&self) -> bool {
        true
    }
}

/// `SecretStore` stub simulating an unavailable OS keychain daemon (e.g., minimal Linux WMs).
/// Never writes any plaintext fallback to disk.
#[derive(Debug, Default, Clone, Copy)]
pub struct UnavailableSecretStore;

impl SecretStore for UnavailableSecretStore {
    fn get(&self, _profile_id: &str, _kind: SecretKind) -> Result<Option<String>, AppError> {
        Err(AppError::KeychainUnavailable(
            "OS keychain service is unavailable".into(),
        ))
    }

    fn set(&self, _profile_id: &str, _kind: SecretKind, _secret: &str) -> Result<(), AppError> {
        Err(AppError::KeychainUnavailable(
            "OS keychain service is unavailable".into(),
        ))
    }

    fn delete(&self, _profile_id: &str, _kind: SecretKind) -> Result<(), AppError> {
        Err(AppError::KeychainUnavailable(
            "OS keychain service is unavailable".into(),
        ))
    }

    fn is_available(&self) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    use crate::types::SecretKind;

    #[test]
    fn secret_store_reports_unavailable_without_writing_disk_fallback() {
        let store = UnavailableSecretStore;
        assert!(!store.is_available());
        assert!(matches!(
            store.get("p1", SecretKind::DbPassword),
            Err(AppError::KeychainUnavailable(_))
        ));
        assert!(matches!(
            store.set("p1", SecretKind::DbPassword, "topsecret"),
            Err(AppError::KeychainUnavailable(_))
        ));
        assert!(matches!(
            store.delete("p1", SecretKind::DbPassword),
            Err(AppError::KeychainUnavailable(_))
        ));
    }

    #[test]
    fn memory_secret_store_roundtrips_and_formats_keys() {
        assert_eq!(
            secret_key("prof-1", SecretKind::DbPassword),
            "dbtinker:prof-1:db_password"
        );
        assert_eq!(
            secret_key("prof-1", SecretKind::SshPassword),
            "dbtinker:prof-1:ssh_password"
        );
        assert_eq!(
            secret_key("prof-1", SecretKind::SshPassphrase),
            "dbtinker:prof-1:ssh_passphrase"
        );

        let store = MemorySecretStore::new();
        assert!(store.is_available());
        assert_eq!(store.get("p1", SecretKind::DbPassword).unwrap(), None);

        store.set("p1", SecretKind::DbPassword, "s3cr3t").unwrap();
        assert_eq!(
            store.get("p1", SecretKind::DbPassword).unwrap(),
            Some("s3cr3t".to_string())
        );

        store.delete("p1", SecretKind::DbPassword).unwrap();
        assert_eq!(store.get("p1", SecretKind::DbPassword).unwrap(), None);
        // Deleting again is idempotent
        store.delete("p1", SecretKind::DbPassword).unwrap();
    }
}
