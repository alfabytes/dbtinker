use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::types::SecretKind;

/// Structured, serializable error type returned across the Tauri IPC boundary.
#[derive(Debug, Clone, PartialEq, Eq, Error, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    content = "data",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AppError {
    #[error("validation error: {0}")]
    Validation(String),

    #[error("storage error: {0}")]
    Storage(String),

    #[error("OS keychain is unavailable: {0}")]
    KeychainUnavailable(String),

    #[error("secret required for profile {profile_id}")]
    SecretRequired {
        profile_id: String,
        missing: Vec<SecretKind>,
    },

    #[error("unknown SSH host key for {host}:{port} ({key_type} {fingerprint_sha256})")]
    UnknownSshHostKey {
        host: String,
        port: u16,
        key_type: String,
        fingerprint_sha256: String,
    },

    #[error("operation blocked: connection is read-only")]
    ReadOnlyBlocked,

    #[error("concurrent modification detected: expected {expected} row(s), affected {actual}")]
    ConcurrentModification { expected: u64, actual: u64 },

    #[error("query cancelled")]
    QueryCancelled,

    #[error("connection error: {0}")]
    Connection(String),

    #[error("SQL error: {message}")]
    Sql {
        message: String,
        line: Option<u32>,
        column: Option<u32>,
    },

    #[error("I/O error: {0}")]
    Io(String),
}

impl From<std::io::Error> for AppError {
    fn from(err: std::io::Error) -> Self {
        Self::Io(err.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_error_serializes_with_kind_tag_and_data() {
        let err = AppError::SecretRequired {
            profile_id: "p1".into(),
            missing: vec![SecretKind::DbPassword, SecretKind::SshPassphrase],
        };
        let value = serde_json::to_value(&err).unwrap();
        assert_eq!(value["kind"], "secretRequired");
        assert_eq!(value["data"]["profileId"], "p1");
        assert_eq!(value["data"]["missing"][0], "db_password");
        assert_eq!(value["data"]["missing"][1], "ssh_passphrase");

        let host_err = AppError::UnknownSshHostKey {
            host: "bastion.example.com".into(),
            port: 22,
            key_type: "ssh-ed25519".into(),
            fingerprint_sha256: "SHA256:abc123".into(),
        };
        let host_val = serde_json::to_value(&host_err).unwrap();
        assert_eq!(host_val["kind"], "unknownSshHostKey");
        assert_eq!(host_val["data"]["fingerprintSha256"], "SHA256:abc123");

        let sql_err = AppError::Sql {
            message: "syntax error".into(),
            line: Some(3),
            column: Some(12),
        };
        let sql_val = serde_json::to_value(&sql_err).unwrap();
        assert_eq!(sql_val["kind"], "sql");
        assert_eq!(sql_val["data"]["message"], "syntax error");
        assert_eq!(sql_val["data"]["line"], 3);
        assert_eq!(sql_val["data"]["column"], 12);

        let ro_val = serde_json::to_value(AppError::ReadOnlyBlocked).unwrap();
        assert_eq!(ro_val["kind"], "readOnlyBlocked");
    }
}
