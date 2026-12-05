use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::prelude::{Engine as _, BASE64_STANDARD};
use hmac::{Hmac, Mac};
use russh::client;
use russh::keys::{key::PrivateKeyWithHashAlg, HashAlg, PublicKeyBase64};
use sha1::Sha1;
use tokio::net::TcpListener;
use tokio::task::{JoinHandle, JoinSet};

use crate::error::AppError;
use crate::types::{HostKeyPolicy, SshAuthMethod, SshConfig};

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);

fn match_pattern(host: &str, pattern: &str) -> bool {
    if let Some(hash) = pattern.strip_prefix("|1|") {
        return hash.split_once('|').is_some_and(|(salt, expected)| {
            let (Ok(salt), Ok(expected)) = (
                BASE64_STANDARD.decode(salt),
                BASE64_STANDARD.decode(expected),
            ) else {
                return false;
            };
            let Ok(mut mac) = Hmac::<Sha1>::new_from_slice(&salt) else {
                return false;
            };
            mac.update(host.as_bytes());
            mac.verify_slice(&expected).is_ok()
        });
    }
    let (mut pattern, mut host) = (pattern.as_bytes(), host.as_bytes());
    let mut backtrack = None;
    while let Some((first, tail)) = host.split_first() {
        match pattern.split_first() {
            Some((b'*', rest)) => {
                backtrack = Some((rest, host));
                pattern = rest;
            }
            Some((ch, rest)) if *ch == b'?' || ch.eq_ignore_ascii_case(first) => {
                pattern = rest;
                host = tail;
            }
            _ => {
                let Some((rest, prev)) = backtrack else {
                    return false;
                };
                pattern = rest;
                host = &prev[1..];
                backtrack = Some((rest, host));
            }
        }
    }
    pattern.iter().all(|&ch| ch == b'*')
}

fn matches_host(host: &str, patterns: &str) -> bool {
    let mut matched = false;
    for pattern in patterns.split(',') {
        if let Some(exclusion) = pattern.strip_prefix('!') {
            if match_pattern(host, exclusion) {
                return false;
            }
        } else if match_pattern(host, pattern) {
            matched = true;
        }
    }
    matched
}

fn pinned_key(
    contents: &str,
    host: &str,
    key_type: &str,
    key_base64: &str,
) -> Result<bool, AppError> {
    let mut known = false;
    let mut matches = false;
    for line in contents.lines().map(str::trim_start) {
        if line.starts_with('#') || line.is_empty() {
            continue;
        }
        let mut fields = line.split_whitespace();
        let Some(first) = fields.next() else { continue };
        let (marker, names) = if first.starts_with('@') {
            (Some(first), fields.next().unwrap_or_default())
        } else {
            (None, first)
        };
        if !matches_host(host, names) {
            continue;
        }
        let same_key = fields.next() == Some(key_type) && fields.next() == Some(key_base64);
        match marker {
            Some("@revoked") if same_key => {
                return Err(AppError::Connection(format!(
                    "SSH host key for {host} is revoked"
                )));
            }
            Some("@revoked") => {}
            _ => {
                known = true;
                matches |= marker.is_none() && same_key;
            }
        }
    }
    if known && !matches {
        return Err(AppError::Connection(format!(
            "SSH host key changed or does not match a pinned key for {host}"
        )));
    }
    Ok(matches)
}

pub fn verify_known_host(
    known_hosts_path: &Path,
    host: &str,
    port: u16,
    key_type: &str,
    key_base64: &str,
    fingerprint_sha256: &str,
    policy: HostKeyPolicy,
) -> Result<(), AppError> {
    if host.is_empty()
        || host
            .chars()
            .any(|ch| ch.is_whitespace() || ",!*?[]|@#\0".contains(ch))
        || [key_type, key_base64]
            .iter()
            .any(|s| s.is_empty() || s.chars().any(char::is_whitespace))
    {
        return Err(AppError::Validation("invalid known_hosts entry".into()));
    }
    let canonical = host.to_ascii_lowercase();
    let host_token = if port == 22 {
        canonical
    } else {
        format!("[{canonical}]:{port}")
    };
    let check = |contents: &str| pinned_key(contents, &host_token, key_type, key_base64);
    let contents = match fs::read_to_string(known_hosts_path) {
        Ok(contents) => contents,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(err.into()),
    };
    if check(&contents)? {
        return Ok(());
    }
    match policy {
        HostKeyPolicy::Strict => Err(AppError::UnknownSshHostKey {
            host: host.to_owned(),
            port,
            key_type: key_type.to_owned(),
            fingerprint_sha256: fingerprint_sha256.to_owned(),
        }),
        HostKeyPolicy::TrustOnce => Ok(()),
        HostKeyPolicy::TrustAndSave => {
            if let Some(parent) = known_hosts_path
                .parent()
                .filter(|path| !path.as_os_str().is_empty())
            {
                fs::create_dir_all(parent)?;
            }
            let mut opts = OpenOptions::new();
            opts.read(true).append(true).create(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            let mut file = opts.open(known_hosts_path)?;
            file.lock()?;
            let mut contents = String::new();
            file.read_to_string(&mut contents)?;
            if !check(&contents)? {
                let newline = if contents.is_empty() || contents.ends_with('\n') {
                    ""
                } else {
                    "\n"
                };
                writeln!(file, "{newline}{host_token} {key_type} {key_base64}")?;
                file.sync_data()?;
            }
            Ok(())
        }
    }
}

impl From<russh::Error> for AppError {
    fn from(error: russh::Error) -> Self {
        Self::Connection(format!("SSH: {error}"))
    }
}

struct HostVerifier {
    path: PathBuf,
    host: String,
    port: u16,
    policy: HostKeyPolicy,
    rejection: Arc<std::sync::Mutex<Option<AppError>>>,
    expected_fingerprint: Option<String>,
}

impl client::Handler for HostVerifier {
    type Error = AppError;

    async fn check_server_key(
        &mut self,
        key: &russh::keys::PublicKeyOrCertificate,
    ) -> Result<bool, AppError> {
        let result = if key.certificate().is_some() {
            Err(AppError::Connection(
                "SSH host certificates are unsupported; configure a raw server host key".into(),
            ))
        } else {
            let key = key.public_key();
            let fingerprint = key.fingerprint(HashAlg::Sha256).to_string();
            let path = self.path.clone();
            let host = self.host.clone();
            let port = self.port;
            let policy = self.policy;
            let expected = self.expected_fingerprint.clone();
            tokio::task::spawn_blocking(move || {
                if expected
                    .as_ref()
                    .is_some_and(|approved| approved != &fingerprint)
                {
                    return Err(AppError::Connection(format!(
                        "SSH host key for {host}:{port} changed since fingerprint approval"
                    )));
                }
                verify_known_host(
                    &path,
                    &host,
                    port,
                    key.algorithm().as_str(),
                    &key.public_key_base64(),
                    &fingerprint,
                    policy,
                )
            })
            .await
            .map_err(|err| AppError::Connection(format!("SSH host key check failed: {err}")))?
        };
        if let Err(err) = result {
            *self.rejection.lock().expect("SSH host verification lock") = Some(err);
            return Ok(false);
        }
        Ok(true)
    }
}

pub(crate) fn validate_trust_approval(
    policy: HostKeyPolicy,
    fingerprint: Option<&str>,
) -> Result<(), AppError> {
    if policy != HostKeyPolicy::Strict
        && !fingerprint.is_some_and(|fingerprint| {
            fingerprint
                .strip_prefix("SHA256:")
                .is_some_and(|hash| !hash.trim().is_empty())
        })
    {
        return Err(AppError::Validation(
            "SSH host trust requires the approved SHA-256 fingerprint".into(),
        ));
    }
    Ok(())
}

pub struct SshTunnel {
    local_port: u16,
    forwarder: Option<JoinHandle<()>>,
}

impl SshTunnel {
    pub async fn start(
        cfg: &SshConfig,
        secret: Option<&str>,
        target_host: &str,
        target_port: u16,
        known_hosts_path: &Path,
        trust_policy: HostKeyPolicy,
    ) -> Result<Self, AppError> {
        Self::start_with_fingerprint(
            cfg,
            secret,
            target_host,
            target_port,
            known_hosts_path,
            trust_policy,
            None,
        )
        .await
    }

    pub(crate) async fn start_with_fingerprint(
        cfg: &SshConfig,
        secret: Option<&str>,
        target_host: &str,
        target_port: u16,
        known_hosts_path: &Path,
        trust_policy: HostKeyPolicy,
        expected_fingerprint: Option<&str>,
    ) -> Result<Self, AppError> {
        validate_trust_approval(trust_policy, expected_fingerprint)?;
        let rejection = Arc::new(std::sync::Mutex::new(None));
        let verifier = HostVerifier {
            path: known_hosts_path.to_owned(),
            host: cfg.host.clone(),
            port: cfg.port,
            policy: trust_policy,
            rejection: rejection.clone(),
            expected_fingerprint: expected_fingerprint.map(str::to_owned),
        };
        let config = Arc::new(client::Config {
            keepalive_interval: Some(Duration::from_secs(30)),
            ..client::Config::default()
        });
        let session = tokio::time::timeout(HANDSHAKE_TIMEOUT, async {
            let mut session = client::connect(config, (cfg.host.as_str(), cfg.port), verifier)
                .await
                .map_err(|err| {
                    rejection
                        .lock()
                        .expect("SSH host verification lock")
                        .take()
                        .unwrap_or(err)
                })?;
            let authentication = match cfg.auth_method {
                SshAuthMethod::Password => {
                    let password = secret
                        .ok_or_else(|| AppError::Validation("SSH password is required".into()))?;
                    session
                        .authenticate_password(&cfg.username, password)
                        .await?
                }
                SshAuthMethod::PrivateKey => {
                    let path = cfg
                        .private_key_path
                        .clone()
                        .ok_or_else(|| AppError::Validation("SSH key file is required".into()))?;
                    let passphrase = secret.map(str::to_owned);
                    let key = tokio::task::spawn_blocking(move || {
                        russh::keys::load_secret_key(path, passphrase.as_deref())
                    })
                    .await
                    .map_err(|err| AppError::Connection(format!("SSH key loading failed: {err}")))?
                    .map_err(|err| {
                        AppError::Connection(format!("SSH key loading failed: {err}"))
                    })?;
                    let hash = session.best_supported_rsa_hash().await?.flatten();
                    session
                        .authenticate_publickey(
                            &cfg.username,
                            PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                        )
                        .await?
                }
            };
            if !authentication.success() {
                return Err(AppError::Connection("SSH authentication rejected".into()));
            }
            Ok(session)
        })
        .await
        .map_err(|_| AppError::Connection("SSH handshake timed out".into()))??;

        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await?;
        let local_port = listener.local_addr()?.port();
        let host = Arc::<str>::from(target_host);
        let forwarder = tokio::spawn(async move {
            let session = Arc::new(session);
            let mut channels = JoinSet::new();
            loop {
                tokio::select! {
                    result = listener.accept() => {
                        let Ok((mut socket, peer)) = result else { break };
                        let host = host.clone();
                        let session = session.clone();
                        channels.spawn(async move {
                            if let Ok(channel) = session.channel_open_direct_tcpip(
                                host.to_string(), u32::from(target_port), peer.ip().to_string(), u32::from(peer.port()),
                            ).await {
                                let mut stream = channel.into_stream();
                                let _ = tokio::io::copy_bidirectional(&mut socket, &mut stream).await;
                            }
                        });
                    }
                    _ = channels.join_next(), if !channels.is_empty() => {}
                }
            }
        });
        Ok(Self {
            local_port,
            forwarder: Some(forwarder),
        })
    }

    pub fn local_port(&self) -> u16 {
        self.local_port
    }

    pub async fn close(mut self) {
        if let Some(forwarder) = self.forwarder.take() {
            forwarder.abort();
            let _ = forwarder.await;
        }
    }
}

impl Drop for SshTunnel {
    fn drop(&mut self) {
        if let Some(forwarder) = &self.forwarder {
            forwarder.abort();
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    fn check(path: &Path, key: &str, policy: HostKeyPolicy) -> Result<(), AppError> {
        verify_known_host(
            path,
            "localhost",
            2222,
            "ssh-ed25519",
            key,
            "SHA256:test",
            policy,
        )
    }

    #[test]
    fn unknown_host_key_returns_structured_fingerprint_error() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(
            check(&dir.path().join("hosts"), "AAAB", HostKeyPolicy::Strict),
            Err(AppError::UnknownSshHostKey {
                host: "localhost".into(),
                port: 2222,
                key_type: "ssh-ed25519".into(),
                fingerprint_sha256: "SHA256:test".into()
            })
        );
    }

    #[test]
    fn trust_and_save_appends_known_hosts_and_accepts_future_connections() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("hosts");
        std::fs::write(&p, "# existing comment").unwrap();
        check(&p, "AAAB", HostKeyPolicy::TrustAndSave).unwrap();
        assert!(std::fs::read_to_string(&p)
            .unwrap()
            .contains("\n[localhost]:2222 ssh-ed25519 AAAB"));
        check(&p, "AAAB", HostKeyPolicy::Strict).unwrap();
    }

    #[test]
    fn changed_host_key_is_rejected_even_with_trust_once() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("hosts");
        check(&p, "AAAB", HostKeyPolicy::TrustAndSave).unwrap();
        for policy in [HostKeyPolicy::TrustOnce, HostKeyPolicy::TrustAndSave] {
            assert!(matches!(
                check(&p, "AAAC", policy),
                Err(AppError::Connection(_))
            ));
        }
    }
}
