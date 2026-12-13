//! Run these tests against disposable databases; they create and drop `dt_*` objects.
//! `cargo test --manifest-path src-tauri/Cargo.toml --test docker_drivers_integration -- --ignored`
//!
//! Expose PostgreSQL 16, MySQL 8.4, and MariaDB 11.4 on loopback. Export
//! `DBTINKER_TEST_PG_PORT`, `DBTINKER_TEST_MYSQL_PORT`, `DBTINKER_TEST_MARIADB_PORT`,
//! `DBTINKER_TEST_DB_NAME`, `DBTINKER_TEST_DB_USER` and `DBTINKER_TEST_DB_PASSWORD`.
//! Give the user DDL and routine permissions in the disposable database.
//! On MySQL/MariaDB with binary logging enabled, configure the fixture to permit
//! deterministic functions by this user.
//!
//! TLS tests require `DBTINKER_TEST_TLS_CA` (a PEM bundle). Configure both PostgreSQL
//! and MySQL with certificates covering `localhost` and their SSH target DNS names,
//! with no IP SAN for `127.0.0.1`.
//!
//! For SSH tests expose an OpenSSH server on `DBTINKER_TEST_SSH_PORT` with password and
//! encrypted private-key auth enabled. Export `DBTINKER_TEST_SSH_USER`,
//! `DBTINKER_TEST_SSH_PASSWORD`, `DBTINKER_TEST_SSH_PRIVATE_KEY` (path),
//! `DBTINKER_TEST_SSH_PASSPHRASE`, and `DBTINKER_TEST_SSH_KNOWN_HOSTS` (verified
//! `[127.0.0.1]:port` entry).
//! Set `DBTINKER_TEST_SSH_PG_TARGET` and `DBTINKER_TEST_SSH_MYSQL_TARGET` to their DNS
//! names as seen by the bastion, reachable on ports 5432 and 3306 respectively.
//! Add a test name before `-- --ignored` to run only the matching fixtures.
use dbtinker_lib::{
    drivers::{connect_profile, connect_profile_with_fingerprint, SqlSession},
    error::AppError,
    types::*,
};
use std::sync::{atomic::AtomicBool, Arc};
fn env(name: &str) -> String {
    std::env::var(format!("DBTINKER_TEST_{name}")).unwrap()
}
fn profile(engine: Engine, port: &str) -> ConnectionProfile {
    ConnectionProfile {
        id: "fixture".into(),
        name: "fixture".into(),
        engine,
        host: Some("localhost".into()),
        port: Some(env(port).parse().unwrap()),
        database: Some(env("DB_NAME")),
        username: Some(env("DB_USER")),
        file_path: None,
        ssl_mode: SslMode::Prefer,
        ca_cert_path: None,
        ssh: None,
        env_tag: None,
        folder: None,
        read_only: false,
        save_secret: false,
        last_connected_at: None,
    }
}
fn secrets() -> ResolvedSecrets {
    ResolvedSecrets {
        db_password: Some(env("DB_PASSWORD")),
        ..Default::default()
    }
}
async fn run(session: &Arc<dyn SqlSession>, sql: &str) -> StatementResult {
    let r = session
        .execute_statements("run", vec![sql.into()], 100)
        .await
        .unwrap()
        .results
        .remove(0);
    assert!(r.error.is_none(), "{sql} {:?}", r.error);
    r
}

async fn contract(engine: Engine, port: &str) {
    let mut p = profile(engine, port);
    let dir = tempfile::tempdir().unwrap();
    let hosts = dir.path().join("hosts");
    let db = connect_profile(&p, &secrets(), &hosts, HostKeyPolicy::Strict)
        .await
        .unwrap();
    let s = db.open_sql_session("editor".into()).await.unwrap();
    let pg = engine == Engine::Postgres;
    let schema = if pg { "public".into() } else { env("DB_NAME") };
    for sql in [
        "DROP VIEW IF EXISTS dt_view",
        "DROP TABLE IF EXISTS dt_decimal_pk",
        "DROP TABLE IF EXISTS dt_binary_pk",
        "DROP TABLE IF EXISTS dt_rows",
        "DROP TABLE IF EXISTS dt_parent",
        "DROP FUNCTION IF EXISTS dt_func",
        "CREATE TABLE dt_parent (id INT PRIMARY KEY)",
        "INSERT INTO dt_parent VALUES (1)",
    ] {
        run(&s, sql).await;
    }
    let (numeric, json, blob, bytes) = if pg {
        ("NUMERIC", "JSONB", "BYTEA", "decode('00ff','hex')")
    } else {
        ("DECIMAL(65,10)", "JSON", "BLOB", "X'00ff'")
    };
    run(&s,&format!("CREATE TABLE dt_rows (id BIGINT PRIMARY KEY, pid INT REFERENCES dt_parent(id), amount {numeric}, doc {json}, payload {blob}, CONSTRAINT dt_fk FOREIGN KEY(pid) REFERENCES dt_parent(id), CONSTRAINT dt_nonnegative CHECK (amount >= 0))")).await;
    run(&s, "CREATE INDEX dt_amt ON dt_rows(amount)").await;
    let decimal = "1234567890123456789012345678901234567890.1234567890";
    run(
        &s,
        &format!("INSERT INTO dt_rows VALUES (9007199254740993,1,{decimal},'{{\"a\":1}}',{bytes})"),
    )
    .await;
    run(&s, "CREATE VIEW dt_view AS SELECT * FROM dt_rows").await;
    run(
        &s,
        if pg {
            "CREATE FUNCTION dt_func() RETURNS int LANGUAGE sql AS 'SELECT 1'"
        } else {
            "CREATE FUNCTION dt_func() RETURNS INT DETERMINISTIC RETURN 1"
        },
    )
    .await;
    let tree = db.introspect_schema().await.unwrap();
    let n = tree.schemas.iter().find(|n| n.name == schema).unwrap();
    assert!(
        n.tables.iter().any(|t| t.name == "dt_rows")
            && n.views.iter().any(|t| t.name == "dt_view")
            && n.functions.iter().any(|f| f.contains("dt_func"))
    );
    let st = db
        .get_table_structure(Some(&schema), "dt_rows")
        .await
        .unwrap();
    assert!(
        st.columns[0].is_primary_key
            && !st.foreign_keys.is_empty()
            && st.indexes.iter().any(|i| i.name == "dt_amt")
            && st.ddl.to_uppercase().contains("CREATE TABLE")
            && st
                .check_constraints
                .iter()
                .any(|check| check.name == "dt_nonnegative")
    );
    for (kind, name) in [
        (ObjectKind::View, "dt_view"),
        (ObjectKind::Function, "dt_func"),
    ] {
        assert!(db
            .get_object_definition(kind, Some(&schema), name)
            .await
            .unwrap()
            .definition_sql
            .contains(name));
    }
    let req = TablePageRequest {
        schema: Some(schema.clone()),
        table: "dt_rows".into(),
        filters: vec![],
        raw_where: None,
        sorts: vec![],
        page: 1,
        page_size: 10,
    };
    let page = db.fetch_table_page(&req).await.unwrap();
    let row = &page.rows[0];
    assert_eq!(row[0], CellValue::Int("9007199254740993".into()));
    assert_eq!(row[2], CellValue::Decimal(decimal.into()));
    assert!(
        matches!(&row[3],CellValue::Json{value,..} | CellValue::Text{value,..} if value.contains("\"a\""))
    );
    assert_eq!(row[4], CellValue::binary_from_bytes(&[0, 255]));
    let pk = page.row_keys[0].clone();
    assert_eq!(pk, vec![("id".into(), row[0].clone())]);
    assert_eq!(
        db.fetch_table_cell_value(&TableCellFetchRequest {
            schema: req.schema.clone(),
            table: req.table.clone(),
            column: "amount".into(),
            pk: pk.clone()
        })
        .await
        .unwrap(),
        row[2]
    );
    let edit = StagedOp::Update {
        pk: pk.clone(),
        changes: vec![("pid".into(), CellValue::Int("1".into()))],
    };
    assert_eq!(
        db.commit_staged_changes(Some(&schema), "dt_rows", &[edit])
            .await
            .unwrap()
            .updated,
        1
    );
    run(&s, "INSERT INTO dt_rows (id, pid) VALUES (42, 1)").await;
    let other = db
        .open_sql_session("concurrent-delete".into())
        .await
        .unwrap();
    run(&other, "DELETE FROM dt_rows WHERE id = 42").await;
    other.close().await.unwrap();
    let missing = StagedOp::Delete {
        pk: vec![("id".into(), CellValue::Int("42".into()))],
    };
    assert!(matches!(
        db.commit_staged_changes(
            Some(&schema),
            "dt_rows",
            &[StagedOp::Delete { pk }, missing]
        )
        .await,
        Err(AppError::ConcurrentModification { .. })
    ));
    run(
        &s,
        "CREATE TABLE dt_decimal_pk (id DECIMAL(60,10) PRIMARY KEY, caption VARCHAR(32))",
    )
    .await;
    let neighbor = "1234567890123456789012345678901234567890.1234567891";
    run(
        &s,
        &format!("INSERT INTO dt_decimal_pk VALUES ({decimal}, 'first'), ({neighbor}, 'second')"),
    )
    .await;
    let dec_key = vec![("id".into(), CellValue::Decimal(neighbor.into()))];
    assert_eq!(
        db.fetch_table_cell_value(&TableCellFetchRequest {
            schema: Some(schema.clone()),
            table: "dt_decimal_pk".into(),
            column: "caption".into(),
            pk: dec_key.clone(),
        })
        .await
        .unwrap(),
        CellValue::text_from_str("second")
    );
    assert_eq!(
        db.commit_staged_changes(
            Some(&schema),
            "dt_decimal_pk",
            &[StagedOp::Update {
                pk: dec_key,
                changes: vec![("caption".into(), CellValue::text_from_str("changed"))],
            }]
        )
        .await
        .unwrap()
        .updated,
        1
    );
    let (binary_type, binary_literal) = if pg {
        ("BYTEA", "decode(repeat('ab', 128), 'hex')")
    } else {
        ("VARBINARY(128)", "UNHEX(REPEAT('ab', 128))")
    };
    run(
        &s,
        &format!("CREATE TABLE dt_binary_pk (id {binary_type} PRIMARY KEY, label VARCHAR(32))"),
    )
    .await;
    run(
        &s,
        &format!("INSERT INTO dt_binary_pk VALUES ({binary_literal}, 'wide-key')"),
    )
    .await;
    let binary_page = db
        .fetch_table_page(&TablePageRequest {
            table: "dt_binary_pk".into(),
            ..req.clone()
        })
        .await
        .unwrap();
    assert!(matches!(&binary_page.rows[0][0],
        CellValue::Binary { byte_len: 128, preview_hex } if preview_hex.len() == 64));
    assert!(matches!(&binary_page.row_keys[0][0].1,
        CellValue::Binary { byte_len: 128, preview_hex } if preview_hex == &"ab".repeat(128)));
    let value = db
        .fetch_table_cell_value(&TableCellFetchRequest {
            schema: Some(schema.clone()),
            table: "dt_binary_pk".into(),
            column: "label".into(),
            pk: binary_page.row_keys[0].clone(),
        })
        .await
        .unwrap();
    assert_eq!(value, CellValue::text_from_str("wide-key"));
    let sql = "SELECT REPEAT('x', 20000) AS body UNION ALL SELECT 'two' UNION ALL SELECT 'three'";
    let capped = s
        .execute_statements("capped", vec![sql.into()], 1)
        .await
        .unwrap()
        .results
        .remove(0);
    assert!(capped.truncated);
    assert_eq!(capped.rows.len(), 1);
    let id = capped.result_id.unwrap();
    assert!(matches!(
        &capped.rows[0][0],
        CellValue::Text {
            truncated: true,
            ..
        }
    ));
    assert!(matches!(
        s.fetch_buffered_cell(&id, 0, 0).await.unwrap(),
        CellValue::Text {
            truncated: false,
            byte_len: 20000,
            ..
        }
    ));
    run(&s, "BEGIN").await;
    assert!(s.in_transaction());
    run(&s, "SAVEPOINT before_delete").await;
    run(&s, "DELETE FROM dt_rows").await;
    run(
        &s,
        if pg {
            "ROLLBACK /* the transaction is still open */ TO before_delete"
        } else {
            "ROLLBACK TO before_delete"
        },
    )
    .await;
    assert!(s.in_transaction());
    let failed = s
        .execute_statements("failure", vec!["SELECT * FROM dt_nonexistent".into()], 1)
        .await
        .unwrap();
    assert!(failed.stopped_on_error);
    assert!(s.in_transaction());
    run(&s, "ROLLBACK").await;
    assert!(!s.in_transaction());
    for format in [
        ExportFormat::Csv,
        ExportFormat::Json,
        ExportFormat::SqlInsert,
    ] {
        let dest = dir.path().join("rows");
        let ex = TableExportRequest {
            schema: req.schema.clone(),
            table: req.table.clone(),
            format,
            scope: ExportScope::FullTable,
            filters: vec![],
            raw_where: None,
            sorts: vec![],
            page: 1,
            page_size: 1,
            dest_path: dest.to_string_lossy().into_owned(),
        };
        assert_eq!(
            db.stream_table_export(&ex, Arc::new(AtomicBool::new(false)), Box::new(|_| {}))
                .await
                .unwrap()
                .rows_exported,
            1
        );
        assert!(std::fs::read_to_string(dest).unwrap().contains(decimal));
    }
    let dest = dir.path().join("cancelled-export");
    std::fs::write(&dest, "previous export").unwrap();
    let req = TableExportRequest {
        schema: Some(schema.clone()),
        table: "dt_parent".into(),
        format: ExportFormat::Csv,
        scope: ExportScope::Filtered,
        filters: vec![],
        raw_where: Some(if pg {
            "pg_sleep(15) IS NULL".into()
        } else {
            "SLEEP(15) = 0".into()
        }),
        sorts: vec![],
        page: 1,
        page_size: 10,
        dest_path: dest.to_string_lossy().into_owned(),
    };
    let cancel = Arc::new(AtomicBool::new(false));
    let cancel_flag = cancel.clone();
    let stop = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        cancel_flag.store(true, std::sync::atomic::Ordering::Release);
    });
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(4),
        db.stream_table_export(&req, cancel, Box::new(|_| {})),
    )
    .await
    .unwrap();
    assert_eq!(outcome, Err(AppError::QueryCancelled));
    stop.await.unwrap();
    assert_eq!(std::fs::read_to_string(dest).unwrap(), "previous export");

    let slow = s.clone();
    let job = tokio::spawn(async move {
        slow.execute_statements(
            "slow",
            vec![if pg {
                "SELECT pg_sleep(15)".into()
            } else {
                "SELECT id FROM dt_rows WHERE SLEEP(15) = 0".into()
            }],
            1,
        )
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    s.cancel_execution("previous").await.unwrap();
    assert!(!job.is_finished());
    s.cancel_execution("slow").await.unwrap();
    let batch = tokio::time::timeout(std::time::Duration::from_secs(4), job)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(batch.results[0].error, Some(AppError::QueryCancelled));
    run(&s, "SELECT 1").await;
    run(&s, "BEGIN").await;
    db.disconnect().await.unwrap();
    assert!(!s.in_transaction());
    assert!(matches!(
        s.execute_statements("after-disconnect", vec!["SELECT 1".into()], 1)
            .await,
        Err(AppError::Connection(_))
    ));
    p.read_only = true;
    let ro = connect_profile(&p, &secrets(), &hosts, HostKeyPolicy::Strict)
        .await
        .unwrap();
    let s = ro.open_sql_session("ro".into()).await.unwrap();
    for sql in [
        "START TRANSACTION READ WRITE",
        "SET TRANSACTION READ WRITE",
        "RESET ALL",
        "SET ROLE NONE",
        "CREATE TEMPORARY TABLE dt_should_not_exist (id INT)",
        "SELECT 1; SELECT 2",
    ] {
        let result = s
            .execute_statements("ro-guard", vec![sql.into()], 1)
            .await
            .unwrap();
        assert_eq!(
            result.results[0].error,
            Some(AppError::ReadOnlyBlocked),
            "{sql}"
        );
    }
    run(&s, "START TRANSACTION READ ONLY").await;
    run(&s, "/* a read */ SELECT 1").await;
    run(&s, "ROLLBACK").await;
    let r = s
        .execute_statements("ro", vec!["INSERT INTO dt_parent VALUES (2)".into()], 1)
        .await
        .unwrap();
    assert!(r.stopped_on_error);
    assert_eq!(r.results[0].error, Some(AppError::ReadOnlyBlocked));
    s.close().await.unwrap();
    ro.disconnect().await.unwrap();
}
#[tokio::test]
#[ignore = "requires disposable PostgreSQL"]
async fn postgres_full_driver_contract() {
    contract(Engine::Postgres, "PG_PORT").await
}
#[tokio::test]
#[ignore = "requires disposable MySQL"]
async fn mysql_full_driver_contract() {
    contract(Engine::Mysql, "MYSQL_PORT").await
}
#[tokio::test]
#[ignore = "requires disposable MariaDB"]
async fn mariadb_full_driver_contract() {
    contract(Engine::Mysql, "MARIADB_PORT").await
}

async fn verify_direct_tls(engine: Engine, port: &str) {
    let mut profile = profile(engine, port);
    profile.ca_cert_path = Some(env("TLS_CA"));
    let dir = tempfile::tempdir().unwrap();
    let hosts = dir.path().join("known_hosts");
    profile.ssl_mode = SslMode::VerifyFull;
    let db = connect_profile(&profile, &secrets(), &hosts, HostKeyPolicy::Strict)
        .await
        .unwrap();
    let session = db.open_sql_session("verified-tls".into()).await.unwrap();
    let sql = if engine == Engine::Postgres {
        "SELECT ssl AS encrypted, version FROM pg_stat_ssl WHERE pid=pg_backend_pid()"
    } else {
        "SHOW SESSION STATUS LIKE 'Ssl_cipher'"
    };
    let result = run(&session, sql).await;
    if engine == Engine::Postgres {
        assert_eq!(result.rows[0][0], CellValue::Bool(true));
    }
    assert!(matches!(&result.rows[0][1], CellValue::Text { value, .. } if !value.is_empty()));
    session.close().await.unwrap();
    db.disconnect().await.unwrap();

    profile.host = Some("127.0.0.1".into());
    assert!(matches!(
        connect_profile(&profile, &secrets(), &hosts, HostKeyPolicy::Strict).await,
        Err(AppError::Connection(_))
    ));
    profile.ssl_mode = SslMode::VerifyCa;
    let db = connect_profile(&profile, &secrets(), &hosts, HostKeyPolicy::Strict)
        .await
        .unwrap();
    db.disconnect().await.unwrap();
    profile.ca_cert_path = Some(
        dir.path()
            .join("missing-ca.pem")
            .to_string_lossy()
            .into_owned(),
    );
    assert!(matches!(
        connect_profile(&profile, &secrets(), &hosts, HostKeyPolicy::Strict).await,
        Err(AppError::Connection(_))
    ));
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL TLS fixture"]
async fn postgres_verified_tls() {
    verify_direct_tls(Engine::Postgres, "PG_PORT").await;
}

#[tokio::test]
#[ignore = "requires a disposable MySQL TLS fixture"]
async fn mysql_verified_tls() {
    verify_direct_tls(Engine::Mysql, "MYSQL_PORT").await;
}

fn ssh_profile(
    engine: Engine,
    target: &str,
    port: u16,
    auth_method: SshAuthMethod,
) -> ConnectionProfile {
    let mut profile = profile(engine, "SSH_PORT");
    profile.port = Some(port);
    profile.host = Some(env(target));
    profile.ssl_mode = SslMode::VerifyFull;
    profile.ca_cert_path = Some(env("TLS_CA"));
    profile.ssh = Some(SshConfig {
        host: "127.0.0.1".into(),
        port: env("SSH_PORT").parse().unwrap(),
        username: env("SSH_USER"),
        auth_method,
        private_key_path: match auth_method {
            SshAuthMethod::PrivateKey => Some(env("SSH_PRIVATE_KEY")),
            SshAuthMethod::Password => None,
        },
    });
    profile
}

#[tokio::test]
#[ignore = "requires a disposable OpenSSH bastion and PostgreSQL TLS fixture"]
async fn postgres_verified_tls_over_ssh_with_private_key() {
    let profile = ssh_profile(
        Engine::Postgres,
        "SSH_PG_TARGET",
        5432,
        SshAuthMethod::PrivateKey,
    );
    let mut secrets = secrets();
    secrets.ssh_passphrase = Some(env("SSH_PASSPHRASE"));
    let hosts = env("SSH_KNOWN_HOSTS");
    let db = connect_profile(&profile, &secrets, hosts.as_ref(), HostKeyPolicy::Strict)
        .await
        .unwrap();
    let session = db.open_sql_session("pg-over-ssh".into()).await.unwrap();
    let result = run(
        &session,
        "SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()",
    )
    .await;
    assert_eq!(result.rows[0][0], CellValue::Bool(true));
    session.close().await.unwrap();
    db.disconnect().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a disposable OpenSSH bastion and MySQL TLS fixture"]
async fn mysql_verified_tls_over_ssh_with_password_and_pinned_consent() {
    let profile = ssh_profile(
        Engine::Mysql,
        "SSH_MYSQL_TARGET",
        3306,
        SshAuthMethod::Password,
    );
    let mut secrets = secrets();
    secrets.ssh_password = Some(env("SSH_PASSWORD"));
    let dir = tempfile::tempdir().unwrap();
    let hosts = dir.path().join("known_hosts");
    for mode in [HostKeyPolicy::TrustOnce, HostKeyPolicy::TrustAndSave] {
        assert!(matches!(
            connect_profile(&profile, &secrets, &hosts, mode).await,
            Err(AppError::Validation(_))
        ));
    }
    assert!(!hosts.exists());
    let fingerprint = match connect_profile(&profile, &secrets, &hosts, HostKeyPolicy::Strict).await
    {
        Err(AppError::UnknownSshHostKey {
            fingerprint_sha256, ..
        }) => fingerprint_sha256,
        Err(error) => panic!("expected an unknown SSH key, got {error}"),
        Ok(_) => panic!("an unknown SSH key was accepted"),
    };
    assert!(fingerprint.starts_with("SHA256:"));
    let rejected = connect_profile_with_fingerprint(
        &profile,
        &secrets,
        &hosts,
        HostKeyPolicy::TrustAndSave,
        Some("SHA256:wrong"),
    )
    .await;
    assert!(
        matches!(rejected, Err(AppError::Connection(error)) if error.contains("changed since fingerprint approval"))
    );
    assert!(!hosts.exists());
    let db = connect_profile_with_fingerprint(
        &profile,
        &secrets,
        &hosts,
        HostKeyPolicy::TrustAndSave,
        Some(&fingerprint),
    )
    .await
    .unwrap();
    let session = db.open_sql_session("my-over-ssh".into()).await.unwrap();
    let result = run(&session, "SHOW SESSION STATUS LIKE 'Ssl_cipher'").await;
    assert!(matches!(&result.rows[0][1], CellValue::Text { value, .. } if !value.is_empty()));
    session.close().await.unwrap();
    db.disconnect().await.unwrap();
    let db = connect_profile(&profile, &secrets, &hosts, HostKeyPolicy::Strict)
        .await
        .unwrap();
    db.disconnect().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL fixture"]
async fn postgres_inherited_rows_do_not_offer_parent_identity() {
    let p = profile(Engine::Postgres, "PG_PORT");
    let dir = tempfile::tempdir().unwrap();
    let db = connect_profile(
        &p,
        &secrets(),
        &dir.path().join("hosts"),
        HostKeyPolicy::Strict,
    )
    .await
    .unwrap();
    let s = db.open_sql_session("inheritance".into()).await.unwrap();
    for sql in [
        "DROP TABLE IF EXISTS dt_inherit_child",
        "DROP TABLE IF EXISTS dt_inherit_parent",
        "CREATE TABLE dt_inherit_parent (id int PRIMARY KEY, label text)",
        "CREATE TABLE dt_inherit_child () INHERITS (dt_inherit_parent)",
        "INSERT INTO dt_inherit_child VALUES (10, 'child')",
        "DROP TABLE IF EXISTS dt_partition_root CASCADE",
        "CREATE TABLE dt_partition_root (id int PRIMARY KEY, label text) PARTITION BY RANGE(id)",
        "CREATE TABLE dt_partition_child PARTITION OF dt_partition_root FOR VALUES FROM (0) TO (50)",
        "INSERT INTO dt_partition_root VALUES (10, 'partition')",
    ] { run(&s, sql).await; }
    let mut req = TablePageRequest {
        schema: Some("public".into()),
        table: "dt_inherit_parent".into(),
        filters: vec![],
        raw_where: None,
        sorts: vec![],
        page: 1,
        page_size: 10,
    };
    let page = db.fetch_table_page(&req).await.unwrap();
    assert_eq!(page.rows.len(), 1);
    assert!(page.row_keys.is_empty() && !page.editable);
    let key = vec![("id".into(), CellValue::Int("10".into()))];
    let mut fetch = TableCellFetchRequest {
        schema: req.schema.clone(),
        table: req.table.clone(),
        column: "label".into(),
        pk: key.clone(),
    };
    assert!(matches!(
        db.fetch_table_cell_value(&fetch).await,
        Err(AppError::Validation(_))
    ));
    assert!(matches!(
        db.commit_staged_changes(
            req.schema.as_deref(),
            &req.table,
            &[StagedOp::Delete { pk: key }]
        )
        .await,
        Err(AppError::Validation(_))
    ));
    assert!(matches!(
        db.preview_staged_changes(
            req.schema.as_deref(),
            &req.table,
            &[StagedOp::Delete {
                pk: fetch.pk.clone()
            }]
        )
        .await,
        Err(AppError::Validation(_))
    ));
    req.table = "dt_partition_root".into();
    let page = db.fetch_table_page(&req).await.unwrap();
    assert!(page.editable && page.row_keys.len() == 1);
    fetch.table = req.table;
    assert_eq!(
        db.fetch_table_cell_value(&fetch).await.unwrap(),
        CellValue::text_from_str("partition")
    );
    db.disconnect().await.unwrap();
}

async fn editor_close_and_budget(engine: Engine, port: &str) {
    let p = profile(engine, port);
    let dir = tempfile::tempdir().unwrap();
    let db = connect_profile(
        &p,
        &secrets(),
        &dir.path().join("hosts"),
        HostKeyPolicy::Strict,
    )
    .await
    .unwrap();
    let s = db
        .open_sql_session("budget-and-close".into())
        .await
        .unwrap();
    let sql = "SELECT REPEAT('x', 1000000) AS payload";
    let output = s
        .execute_statements("budget", vec![sql.into(); 45], 1)
        .await
        .unwrap();
    assert!(output
        .results
        .iter()
        .any(|entry| entry.truncated && entry.rows.is_empty()));
    let first = output.results[0].result_id.as_deref().unwrap();
    assert!(matches!(
        s.fetch_buffered_cell(first, 0, 0).await.unwrap(),
        CellValue::Text {
            byte_len: 1_000_000,
            truncated: false,
            ..
        }
    ));
    let slow = if engine == Engine::Postgres {
        "SELECT pg_sleep(20)"
    } else {
        "SELECT SLEEP(20)"
    };
    let running = s.clone();
    let job = tokio::spawn(async move {
        running
            .execute_statements("slow", vec![slow.into()], 1)
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    tokio::time::timeout(std::time::Duration::from_secs(4), s.close())
        .await
        .unwrap()
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(1), job)
        .await
        .unwrap()
        .unwrap()
        .ok();
    assert!(matches!(
        s.execute_statements("closed", vec!["SELECT 1".into()], 1)
            .await,
        Err(AppError::Connection(_))
    ));
    db.disconnect().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL fixture"]
async fn postgres_editor_close_and_budget() {
    editor_close_and_budget(Engine::Postgres, "PG_PORT").await;
}

#[tokio::test]
#[ignore = "requires a disposable MySQL fixture"]
async fn mysql_editor_close_and_budget() {
    editor_close_and_budget(Engine::Mysql, "MYSQL_PORT").await;
}

#[tokio::test]
#[ignore = "requires a disposable MySQL fixture"]
async fn mysql_late_cancel_preserves_success_and_stops_remaining_statements() {
    let p = profile(Engine::Mysql, "MYSQL_PORT");
    let dir = tempfile::tempdir().unwrap();
    let db = connect_profile(
        &p,
        &secrets(),
        &dir.path().join("hosts"),
        HostKeyPolicy::Strict,
    )
    .await
    .unwrap();
    let s = db.open_sql_session("late-cancel".into()).await.unwrap();
    let running = s.clone();
    let job = tokio::spawn(async move {
        running
            .execute_statements(
                "sleep",
                vec!["SELECT SLEEP(10)".into(), "SELECT 123".into()],
                10,
            )
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    s.cancel_execution("sleep").await.unwrap();
    let batch = tokio::time::timeout(std::time::Duration::from_secs(4), job)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(batch.results.len(), 1);
    assert!(batch.results[0].error.is_none());
    assert_eq!(batch.results[0].rows[0][0], CellValue::Int("1".into()));
    db.disconnect().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a disposable MySQL fixture"]
async fn mysql_refuses_to_cancel_a_thread_without_its_marker() {
    let p = profile(Engine::Mysql, "MYSQL_PORT");
    let dir = tempfile::tempdir().unwrap();
    let db = connect_profile(
        &p,
        &secrets(),
        &dir.path().join("hosts"),
        HostKeyPolicy::Strict,
    )
    .await
    .unwrap();
    let s = db.open_sql_session("lost-marker".into()).await.unwrap();
    run(&s, "SELECT RELEASE_ALL_LOCKS()").await;
    let running = s.clone();
    let job = tokio::spawn(async move {
        running
            .execute_statements(
                "sleep",
                vec!["SELECT SLEEP(1)".into(), "SELECT 123".into()],
                10,
            )
            .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(matches!(
        s.cancel_execution("sleep").await,
        Err(AppError::Connection(_))
    ));
    let batch = tokio::time::timeout(std::time::Duration::from_secs(4), job)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(batch.results.len(), 1);
    assert_eq!(batch.results[0].rows[0][0], CellValue::Int("0".into()));
    db.disconnect().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL fixture"]
async fn postgres_lists_and_switches_databases_when_database_is_optional() {
    let target_db = env("DB_NAME");
    let mut p = profile(Engine::Postgres, "PG_PORT");
    p.database = None;
    let dir = tempfile::tempdir().unwrap();
    let db = connect_profile(
        &p,
        &secrets(),
        &dir.path().join("hosts"),
        HostKeyPolicy::Strict,
    )
    .await
    .unwrap();

    let initial = db.current_database().await.unwrap();
    assert!(initial.is_some(), "expected resolved default PG database");
    let dbs = db.list_databases().await.unwrap();
    assert!(dbs.contains(&target_db), "expected {target_db} in {dbs:?}");

    // Failed switch must leave the active connection usable.
    assert!(db
        .switch_database("dbtinker_missing_database_xyz")
        .await
        .is_err());
    assert_eq!(db.current_database().await.unwrap(), initial);

    // Switch to target database and verify SQL session & introspection follow.
    let switched = db.switch_database(&target_db).await.unwrap();
    assert_eq!(switched.as_deref(), Some(target_db.as_str()));
    assert_eq!(
        db.current_database().await.unwrap().as_deref(),
        Some(target_db.as_str())
    );
    let session = db.open_sql_session("after-switch".into()).await.unwrap();
    let res = run(&session, "SELECT current_database()::text").await;
    assert!(matches!(
        &res.rows[0][0],
        CellValue::Text { value, .. } if value == &target_db
    ));
    let _tree = db.introspect_schema().await.unwrap();
    db.disconnect().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a disposable MySQL fixture"]
async fn mysql_lists_and_switches_databases_when_database_is_optional() {
    let target_db = env("DB_NAME");
    let mut p = profile(Engine::Mysql, "MYSQL_PORT");
    p.database = None;
    let dir = tempfile::tempdir().unwrap();
    let db = connect_profile(
        &p,
        &secrets(),
        &dir.path().join("hosts"),
        HostKeyPolicy::Strict,
    )
    .await
    .unwrap();

    assert_eq!(db.current_database().await.unwrap(), None);
    let empty_tree = db.introspect_schema().await.unwrap();
    assert!(
        empty_tree.schemas.is_empty(),
        "expected empty schema tree before selecting a MySQL database"
    );
    let dbs = db.list_databases().await.unwrap();
    assert!(dbs.contains(&target_db), "expected {target_db} in {dbs:?}");

    // Failed switch must leave the active connection usable.
    assert!(db
        .switch_database("dbtinker_missing_database_xyz")
        .await
        .is_err());
    assert_eq!(db.current_database().await.unwrap(), None);

    // Switch to target database and verify schema is scoped to it.
    let switched = db.switch_database(&target_db).await.unwrap();
    assert_eq!(switched.as_deref(), Some(target_db.as_str()));
    assert_eq!(
        db.current_database().await.unwrap().as_deref(),
        Some(target_db.as_str())
    );
    let scoped = db.introspect_schema().await.unwrap();
    assert_eq!(scoped.schemas.len(), 1);
    assert_eq!(scoped.schemas[0].name, target_db);
    let session = db.open_sql_session("after-switch".into()).await.unwrap();
    let res = run(&session, "SELECT DATABASE()").await;
    assert!(matches!(
        &res.rows[0][0],
        CellValue::Text { value, .. } if value == &target_db
    ));
    db.disconnect().await.unwrap();
}

async fn run_network_ddl_contract(engine: Engine, port_env: &str, schema_name: &str) {
    let mut p = profile(engine, port_env);
    let dir = tempfile::tempdir().unwrap();
    let db = connect_profile(
        &p,
        &secrets(),
        &dir.path().join("hosts"),
        HostKeyPolicy::Strict,
    )
    .await
    .unwrap();

    let temp_db = format!(
        "dt_ddl_{}",
        uuid::Uuid::new_v4().simple().to_string().chars().take(8).collect::<String>()
    );
    db.create_database(&CreateDatabaseRequest {
        name: temp_db.clone(),
        encoding: None,
        charset: None,
        collation: None,
    })
    .await
    .unwrap();
    assert!(db.list_databases().await.unwrap().contains(&temp_db));

    // Dropping the currently active database must be rejected
    let active_db = db.current_database().await.unwrap().unwrap();
    assert!(matches!(
        db.drop_database(&active_db).await,
        Err(AppError::Validation(_))
    ));

    // Switch into temp_db to run table/structure DDL cleanly without touching demo data
    db.switch_database(&temp_db).await.unwrap();
    let active_schema = if engine == Engine::Mysql {
        Some(temp_db.as_str())
    } else {
        Some(schema_name)
    };

    db.create_table(&CreateTableRequest {
        schema: active_schema.map(str::to_owned),
        name: "parents".into(),
        columns: vec![ColumnDef {
            name: "id".into(),
            data_type: "bigint".into(),
            nullable: false,
            default_expr: None,
            is_primary_key: true,
            comment: None,
            extra: None,
        }],
    })
    .await
    .unwrap();

    db.create_table(&CreateTableRequest {
        schema: active_schema.map(str::to_owned),
        name: "items".into(),
        columns: vec![
            ColumnDef {
                name: "id".into(),
                data_type: "bigint".into(),
                nullable: false,
                default_expr: None,
                is_primary_key: true,
                comment: None,
                extra: if engine == Engine::Mysql {
                    Some("AUTO_INCREMENT".into())
                } else {
                    None
                },
            },
            ColumnDef {
                name: "parent_id".into(),
                data_type: "bigint".into(),
                nullable: true,
                default_expr: None,
                is_primary_key: false,
                comment: None,
                extra: None,
            },
            ColumnDef {
                name: "label".into(),
                data_type: "varchar(64)".into(),
                nullable: false,
                default_expr: Some("'free'".into()),
                is_primary_key: false,
                comment: None,
                extra: None,
            },
        ],
    })
    .await
    .unwrap();

    // Round-trip introspected ColumnInfo into AlterColumn (verifies MySQL quoted string defaults & AUTO_INCREMENT preservation)
    let before_alter = db.get_table_structure(active_schema, "items").await.unwrap();
    let orig_id_info = before_alter.columns.iter().find(|c| c.name == "id").unwrap();
    let orig_label_info = before_alter.columns.iter().find(|c| c.name == "label").unwrap();
    let orig_id_def = ColumnDef {
        name: orig_id_info.name.clone(),
        data_type: orig_id_info.data_type.clone(),
        nullable: orig_id_info.nullable,
        default_expr: orig_id_info.default_expr.clone(),
        is_primary_key: orig_id_info.is_primary_key,
        comment: orig_id_info.comment.clone(),
        extra: orig_id_info.extra.clone(),
    };
    let mut updated_id_def = orig_id_def.clone();
    updated_id_def.comment = Some("primary id".into());

    let orig_label_def = ColumnDef {
        name: orig_label_info.name.clone(),
        data_type: orig_label_info.data_type.clone(),
        nullable: orig_label_info.nullable,
        default_expr: orig_label_info.default_expr.clone(),
        is_primary_key: orig_label_info.is_primary_key,
        comment: orig_label_info.comment.clone(),
        extra: orig_label_info.extra.clone(),
    };
    let mut updated_label_def = orig_label_def.clone();
    updated_label_def.name = "title".into();
    updated_label_def.data_type = "varchar(120)".into();
    updated_label_def.comment = Some("item title".into());

    db.apply_table_ddl(
        active_schema,
        "items",
        &[
            TableDdlOp::AddColumn {
                column: ColumnDef {
                    name: "notes".into(),
                    data_type: "text".into(),
                    nullable: true,
                    default_expr: None,
                    is_primary_key: false,
                    comment: None,
                    extra: None,
                },
            },
            TableDdlOp::AlterColumn {
                old_name: "id".into(),
                original: orig_id_def,
                column: updated_id_def,
            },
            TableDdlOp::AlterColumn {
                old_name: "label".into(),
                original: orig_label_def,
                column: updated_label_def,
            },
            TableDdlOp::AddIndex {
                name: "idx_items_title".into(),
                columns: vec!["title".into()],
                unique: true,
            },
            TableDdlOp::AddForeignKey {
                name: "fk_items_parent".into(),
                columns: vec!["parent_id".into()],
                referenced_schema: active_schema.map(str::to_owned),
                referenced_table: "parents".into(),
                referenced_columns: vec!["id".into()],
                on_delete: Some("SET NULL".into()),
                on_update: Some("NO ACTION".into()),
            },
        ],
    )
    .await
    .unwrap();

    let st = db.get_table_structure(active_schema, "items").await.unwrap();
    let id_after = st.columns.iter().find(|c| c.name == "id").unwrap();
    if engine == Engine::Mysql {
        assert_eq!(id_after.extra.as_deref(), Some("AUTO_INCREMENT"));
    }
    assert!(st.columns.iter().any(|c| c.name == "title" && !c.nullable));
    assert!(st.columns.iter().any(|c| c.name == "notes"));
    assert!(st.indexes.iter().any(|i| i.name == "idx_items_title" && i.unique));
    assert!(st.foreign_keys.iter().any(|fk| fk.name == "fk_items_parent"));

    db.apply_table_ddl(
        active_schema,
        "items",
        &[
            TableDdlOp::DropForeignKey {
                name: "fk_items_parent".into(),
            },
            TableDdlOp::DropIndex {
                name: "idx_items_title".into(),
            },
            TableDdlOp::DropColumn {
                name: "notes".into(),
            },
        ],
    )
    .await
    .unwrap();

    db.truncate_table(active_schema, "items").await.unwrap();
    db.rename_table(active_schema, "items", "entries").await.unwrap();
    db.drop_table(active_schema, "entries").await.unwrap();
    db.drop_table(active_schema, "parents").await.unwrap();

    // Read-only connection blocks DDL
    p.read_only = true;
    let ro = connect_profile(
        &p,
        &secrets(),
        &dir.path().join("hosts"),
        HostKeyPolicy::Strict,
    )
    .await
    .unwrap();
    assert!(matches!(
        ro.drop_database(&temp_db).await,
        Err(AppError::ReadOnlyBlocked)
    ));
    ro.disconnect().await.unwrap();

    // Switch back and drop temp_db cleanly
    db.switch_database(&active_db).await.unwrap();
    db.drop_database(&temp_db).await.unwrap();
    assert!(!db.list_databases().await.unwrap().contains(&temp_db));
    db.disconnect().await.unwrap();
}

#[tokio::test]
#[ignore = "requires a disposable PostgreSQL fixture"]
async fn postgres_ddl_contract() {
    run_network_ddl_contract(Engine::Postgres, "PG_PORT", "public").await;
}

#[tokio::test]
#[ignore = "requires a disposable MySQL fixture"]
async fn mysql_ddl_contract() {
    run_network_ddl_contract(Engine::Mysql, "MYSQL_PORT", "").await;
}
