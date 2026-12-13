use std::fs::File;
use std::io::BufReader;
use std::sync::Arc;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::verify_server_cert_signed_by_trust_anchor;
use rustls::crypto::{verify_tls12_signature, verify_tls13_signature, WebPkiSupportedAlgorithms};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::server::ParsedCertificate;
use rustls::{DigitallySignedStruct, RootCertStore, SignatureScheme};
use tokio_postgres_rustls::MakeRustlsConnect;

use crate::error::AppError;
use crate::types::{ConnectionProfile, SslMode};

#[derive(Debug)]
struct Verifier {
    roots: Option<RootCertStore>,
    algorithms: WebPkiSupportedAlgorithms,
}

impl ServerCertVerifier for Verifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        _: &ServerName<'_>,
        _: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if let Some(roots) = &self.roots {
            verify_server_cert_signed_by_trust_anchor(
                &ParsedCertificate::try_from(end_entity)?,
                roots,
                intermediates,
                now,
                self.algorithms.all,
            )?;
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signed: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(message, cert, signed, &self.algorithms)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        signed: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(message, cert, signed, &self.algorithms)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

pub(super) fn connector(profile: &ConnectionProfile) -> Result<MakeRustlsConnect, AppError> {
    use rustls::pki_types::pem::PemObject;

    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
    let builder = rustls::ClientConfig::builder();
    let algorithms = builder.crypto_provider().signature_verification_algorithms;
    let ca_cert_path = profile
        .ca_cert_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty());
    let mut roots = None;
    if matches!(profile.ssl_mode, SslMode::VerifyCa | SslMode::VerifyFull)
        || (matches!(profile.ssl_mode, SslMode::Prefer | SslMode::Require)
            && ca_cert_path.is_some())
    {
        let mut store = RootCertStore::empty();
        if let Some(path) = ca_cert_path {
            let file = File::open(path)
                .map_err(|err| AppError::Connection(format!("PostgreSQL TLS CA file: {err}")))?;
            for cert in CertificateDer::pem_reader_iter(BufReader::new(file)) {
                let cert = cert.map_err(|err| {
                    AppError::Connection(format!("PostgreSQL TLS CA file: {err}"))
                })?;
                store.add(cert).map_err(|err| {
                    AppError::Connection(format!("PostgreSQL TLS CA file: {err}"))
                })?;
            }
        } else {
            store.add_parsable_certificates(rustls_native_certs::load_native_certs().certs);
        }
        if store.is_empty() {
            return Err(AppError::Connection(
                "PostgreSQL TLS CA store is empty".into(),
            ));
        }
        roots = Some(store);
    }
    let config = if profile.ssl_mode == SslMode::VerifyFull {
        builder
            .with_root_certificates(roots.expect("verify-full requires roots"))
            .with_no_client_auth()
    } else {
        builder
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(Verifier { roots, algorithms }))
            .with_no_client_auth()
    };
    Ok(MakeRustlsConnect::new(config))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::Engine;

    #[test]
    fn connector_ignores_empty_or_whitespace_ca_cert_path() {
        for ca_cert_path in [Some(String::new()), Some("   ".into())] {
            for ssl_mode in [SslMode::Prefer, SslMode::Require] {
                let profile = ConnectionProfile {
                    id: "pg".into(),
                    name: "PG".into(),
                    engine: Engine::Postgres,
                    host: Some("localhost".into()),
                    port: Some(5432),
                    database: None,
                    username: None,
                    file_path: None,
                    ssl_mode,
                    ca_cert_path: ca_cert_path.clone(),
                    ssh: None,
                    env_tag: None,
                    folder: None,
                    read_only: false,
                    save_secret: false,
                    last_connected_at: None,
                };
                assert!(
                    connector(&profile).is_ok(),
                    "expected connector to ignore blank ca_cert_path for {ssl_mode:?}"
                );
            }
        }
    }
}
