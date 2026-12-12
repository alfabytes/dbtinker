use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dbtinker_lib::drivers::sqlite::SqliteDriver;
use dbtinker_lib::drivers::{ConnectionRegistry, DatabaseDriver};
use dbtinker_lib::error::AppError;
use dbtinker_lib::types::{
    ActiveConnection, CellValue, ColumnDef, CreateTableRequest, Engine, ExportFormat, ExportScope,
    FilterCondition, FilterOperator, FkPeekRequest, ObjectKind, SortSpec, StagedOp,
    TableCellFetchRequest, TableDdlOp, TableExportRequest, TablePageRequest, TEXT_TRUNCATE_BYTES,
};

async fn exec_sql_ok(driver: &SqliteDriver, sql_stmts: &[&str]) {
    let session = driver.open_sql_session("seed".into()).await.unwrap();
    let batch = session
        .execute_statements(
            "seed-exec",
            sql_stmts.iter().map(|s| (*s).to_string()).collect(),
            1_000,
        )
        .await
        .unwrap();
    assert!(
        !batch.stopped_on_error,
        "seed SQL failed: {:?}",
        batch.results
    );
    session.close().await.unwrap();
}

#[tokio::test]
async fn introspects_tables_views_structure_fks_and_rowid_fallback() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("introspect.sqlite");

    let driver = SqliteDriver::connect(&db_path, false).unwrap();
    assert_eq!(driver.engine(), Engine::Sqlite);
    assert!(!driver.is_read_only());

    let large_detail = "d".repeat(TEXT_TRUNCATE_BYTES + 128);
    exec_sql_ok(
        &driver,
        &[
            "CREATE TABLE accounts (
                tenant_id BIGINT NOT NULL,
                account_id INTEGER NOT NULL,
                slug TEXT NOT NULL UNIQUE,
                balance REAL DEFAULT 0.0 CHECK (balance >= 0),
                PRIMARY KEY (tenant_id, account_id)
            )",
            "CREATE INDEX idx_accounts_slug ON accounts(slug)",
            "CREATE TABLE invoices (
                id INTEGER PRIMARY KEY,
                tenant_id BIGINT NOT NULL,
                account_id INTEGER NOT NULL,
                total TEXT,
                FOREIGN KEY (tenant_id, account_id)
                    REFERENCES accounts(tenant_id, account_id)
                    ON DELETE CASCADE ON UPDATE NO ACTION
            )",
            "CREATE TABLE audit_logs (
                event TEXT NOT NULL,
                detail TEXT
            )",
            "CREATE TABLE kv_config (
                cfg_key TEXT PRIMARY KEY,
                cfg_val TEXT NOT NULL
            ) WITHOUT ROWID",
            "CREATE VIEW active_accounts AS
                SELECT tenant_id, account_id, slug FROM accounts WHERE balance >= 0",
            "INSERT INTO accounts (tenant_id, account_id, slug, balance) VALUES (9007199254740993, 1, 'acme', 120.5)",
            &format!(
                "INSERT INTO audit_logs (event, detail) VALUES ('boot', '{}'), ('ready', 'ok')",
                large_detail
            ),
            "INSERT INTO kv_config (cfg_key, cfg_val) VALUES ('theme', 'dark')",
        ],
    )
    .await;

    // 1. Schema tree introspection
    let tree = driver.introspect_schema().await.unwrap();
    assert_eq!(tree.engine, Engine::Sqlite);
    let main_schema = tree.schemas.iter().find(|s| s.name == "main").unwrap();
    assert!(main_schema.functions.is_empty());

    let table_names: Vec<&str> = main_schema.tables.iter().map(|t| t.name.as_str()).collect();
    assert!(table_names.contains(&"accounts"));
    assert!(table_names.contains(&"invoices"));
    assert!(table_names.contains(&"audit_logs"));
    assert!(table_names.contains(&"kv_config"));

    let accounts_summary = main_schema
        .tables
        .iter()
        .find(|t| t.name == "accounts")
        .unwrap();
    assert_eq!(
        accounts_summary.primary_key,
        vec!["tenant_id".to_string(), "account_id".to_string()]
    );

    let view_names: Vec<&str> = main_schema.views.iter().map(|v| v.name.as_str()).collect();
    assert_eq!(view_names, vec!["active_accounts"]);

    // 2. Table structure: composite PK, indexes, check constraint, DDL
    let accounts_struct = driver.get_table_structure(None, "accounts").await.unwrap();
    assert_eq!(accounts_struct.kind, ObjectKind::Table);
    assert!(accounts_struct.ddl.contains("CREATE TABLE accounts"));
    assert!(
        accounts_struct
            .columns
            .iter()
            .find(|c| c.name == "tenant_id")
            .unwrap()
            .is_primary_key
    );
    assert!(
        accounts_struct
            .columns
            .iter()
            .find(|c| c.name == "account_id")
            .unwrap()
            .is_primary_key
    );
    assert_eq!(
        accounts_struct
            .columns
            .iter()
            .find(|c| c.name == "balance")
            .unwrap()
            .default_expr
            .as_deref(),
        Some("0.0")
    );
    assert!(accounts_struct
        .indexes
        .iter()
        .any(|idx| idx.name == "idx_accounts_slug" && idx.columns == vec!["slug"]));
    assert!(accounts_struct
        .check_constraints
        .iter()
        .any(|chk| chk.expression.contains("balance >= 0")));

    // 3. Table structure: composite FK & is_foreign_key flags
    let invoices_struct = driver.get_table_structure(None, "invoices").await.unwrap();
    assert_eq!(invoices_struct.foreign_keys.len(), 1);
    let fk = &invoices_struct.foreign_keys[0];
    assert_eq!(fk.referenced_table, "accounts");
    assert_eq!(fk.columns, vec!["tenant_id", "account_id"]);
    assert_eq!(fk.referenced_columns, vec!["tenant_id", "account_id"]);
    assert_eq!(fk.on_delete.as_deref(), Some("CASCADE"));
    assert_eq!(fk.on_update.as_deref(), Some("NO ACTION"));
    assert!(
        invoices_struct
            .columns
            .iter()
            .find(|c| c.name == "tenant_id")
            .unwrap()
            .is_foreign_key
    );

    // 4. No-PK regular table falls back to `_rowid_` and supports cell fetch + staged update
    let audit_page = driver
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "audit_logs".into(),
            filters: vec![],
            raw_where: None,
            sorts: vec![],
            page: 1,
            page_size: 50,
        })
        .await
        .unwrap();
    assert!(audit_page.editable);
    assert_eq!(audit_page.primary_key, vec!["_rowid_".to_string()]);
    assert_eq!(audit_page.columns[0].name, "_rowid_");
    assert!(audit_page.columns[0].is_primary_key);
    let row0_rowid = audit_page.rows[0][0].clone();

    let full_cell = driver
        .fetch_table_cell_value(&TableCellFetchRequest {
            schema: None,
            table: "audit_logs".into(),
            column: "detail".into(),
            pk: vec![("_rowid_".into(), row0_rowid.clone())],
        })
        .await
        .unwrap();
    assert_eq!(
        full_cell,
        CellValue::Text {
            value: large_detail,
            truncated: false,
            byte_len: TEXT_TRUNCATE_BYTES + 128,
        }
    );

    let rowid_commit = driver
        .commit_staged_changes(
            None,
            "audit_logs",
            &[StagedOp::Update {
                pk: vec![("_rowid_".into(), row0_rowid)],
                changes: vec![("event".into(), CellValue::text_from_str("booted"))],
            }],
        )
        .await
        .unwrap();
    assert_eq!(rowid_commit.updated, 1);

    // 5. WITHOUT ROWID table uses its explicit PK without `_rowid_`
    let kv_page = driver
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "kv_config".into(),
            filters: vec![],
            raw_where: None,
            sorts: vec![],
            page: 1,
            page_size: 50,
        })
        .await
        .unwrap();
    assert!(kv_page.editable);
    assert_eq!(kv_page.primary_key, vec!["cfg_key".to_string()]);
    assert!(!kv_page.columns.iter().any(|c| c.name == "_rowid_"));

    let kv_commit = driver
        .commit_staged_changes(
            None,
            "kv_config",
            &[StagedOp::Update {
                pk: vec![("cfg_key".into(), CellValue::text_from_str("theme"))],
                changes: vec![("cfg_val".into(), CellValue::text_from_str("light"))],
            }],
        )
        .await
        .unwrap();
    assert_eq!(kv_commit.updated, 1);

    // 6. View is marked read-only and exposes its SQL definition from sqlite_master
    let view_page = driver
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "active_accounts".into(),
            filters: vec![],
            raw_where: None,
            sorts: vec![],
            page: 1,
            page_size: 50,
        })
        .await
        .unwrap();
    assert!(!view_page.editable);
    assert!(view_page.primary_key.is_empty());
    assert!(view_page.read_only_reason.is_some());

    let view_def = driver
        .get_object_definition(ObjectKind::View, None, "active_accounts")
        .await
        .unwrap();
    assert_eq!(view_def.kind, ObjectKind::View);
    assert!(view_def
        .definition_sql
        .contains("CREATE VIEW active_accounts"));

    driver.disconnect().await.unwrap();
}

#[tokio::test]
async fn paginates_filters_sorts_and_peeks_foreign_key() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("paginate.sqlite");
    let driver = SqliteDriver::connect(&db_path, false).unwrap();

    let huge_note = "n".repeat(TEXT_TRUNCATE_BYTES + 250);
    exec_sql_ok(
        &driver,
        &[
            "CREATE TABLE customers (
                id BIGINT PRIMARY KEY,
                email TEXT NOT NULL
            )",
            r#"CREATE TABLE "order" (
                "id" BIGINT PRIMARY KEY,
                "customer_id" BIGINT NOT NULL REFERENCES customers(id),
                "order" TEXT NOT NULL,
                "notes" TEXT
            )"#,
            "INSERT INTO customers (id, email) VALUES
                (9007199254740993, 'big@acme.io'),
                (42, 'small@acme.io')",
            &format!(
                r#"INSERT INTO "order" ("id", "customer_id", "order", "notes") VALUES
                (9007199254740993, 9007199254740993, 'priority', '{}'),
                (1002, 42, 'a'' OR ''1''=''1', 'literal-injection'),
                (1001, 42, 'standard', NULL)"#,
                huge_note
            ),
        ],
    )
    .await;

    // Page 1 sorted by id DESC with page_size 2
    let p1 = driver
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "order".into(),
            filters: vec![],
            raw_where: None,
            sorts: vec![SortSpec {
                column: "id".into(),
                desc: true,
            }],
            page: 1,
            page_size: 2,
        })
        .await
        .unwrap();
    assert_eq!(p1.total_rows, Some(3));
    assert_eq!(p1.rows.len(), 2);
    assert_eq!(p1.rows[0][0], CellValue::Int("9007199254740993".into()));
    assert_eq!(p1.rows[1][0], CellValue::Int("1002".into()));

    // Verify >10 KB text is truncated in page payload, and full on fetch_table_cell_value
    match p1.rows[0][3].clone() {
        CellValue::Text {
            value,
            truncated,
            byte_len,
        } => {
            assert!(truncated);
            assert_eq!(byte_len, TEXT_TRUNCATE_BYTES + 250);
            assert!(value.len() <= TEXT_TRUNCATE_BYTES);
        }
        other => panic!("expected truncated Text, got {other:?}"),
    }

    let untruncated = driver
        .fetch_table_cell_value(&TableCellFetchRequest {
            schema: None,
            table: "order".into(),
            column: "notes".into(),
            pk: vec![("id".into(), CellValue::Int("9007199254740993".into()))],
        })
        .await
        .unwrap();
    assert_eq!(
        untruncated,
        CellValue::Text {
            value: huge_note,
            truncated: false,
            byte_len: TEXT_TRUNCATE_BYTES + 250,
        }
    );

    // Page 2 returns the 3rd row
    let p2 = driver
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "order".into(),
            filters: vec![],
            raw_where: None,
            sorts: vec![SortSpec {
                column: "id".into(),
                desc: true,
            }],
            page: 2,
            page_size: 2,
        })
        .await
        .unwrap();
    assert_eq!(p2.rows.len(), 1);
    assert_eq!(p2.rows[0][0], CellValue::Int("1001".into()));

    // Injection attempt filter binds safely as a parameter and matches only row 1002
    let filtered = driver
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "order".into(),
            filters: vec![FilterCondition {
                column: "order".into(),
                op: FilterOperator::Eq,
                value: Some("a' OR '1'='1".into()),
            }],
            raw_where: None,
            sorts: vec![],
            page: 1,
            page_size: 50,
        })
        .await
        .unwrap();
    assert_eq!(filtered.total_rows, Some(1));
    assert_eq!(filtered.rows.len(), 1);
    assert_eq!(filtered.rows[0][0], CellValue::Int("1002".into()));

    // Foreign key quick peek with >2^53 BIGINT
    let peeked = driver
        .peek_foreign_key(&FkPeekRequest {
            referenced_schema: None,
            referenced_table: "customers".into(),
            referenced_columns: vec!["id".into()],
            values: vec![CellValue::Int("9007199254740993".into())],
        })
        .await
        .unwrap()
        .expect("expected referenced customer row");
    assert_eq!(peeked.columns, vec!["id", "email"]);
    assert_eq!(
        peeked.values,
        vec![
            CellValue::Int("9007199254740993".into()),
            CellValue::text_from_str("big@acme.io"),
        ]
    );

    let missing_peek = driver
        .peek_foreign_key(&FkPeekRequest {
            referenced_schema: None,
            referenced_table: "customers".into(),
            referenced_columns: vec!["id".into()],
            values: vec![CellValue::Int("999999".into())],
        })
        .await
        .unwrap();
    assert!(missing_peek.is_none());

    driver.disconnect().await.unwrap();
}

#[tokio::test]
async fn commits_staged_edits_atomically_and_rolls_back_on_concurrent_delete() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("staged.sqlite");
    let driver = SqliteDriver::connect(&db_path, false).unwrap();

    exec_sql_ok(
        &driver,
        &[
            "CREATE TABLE orgs (id BIGINT PRIMARY KEY)",
            "CREATE TABLE items (
                tenant_id BIGINT NOT NULL REFERENCES orgs(id),
                slug TEXT NOT NULL,
                label TEXT NOT NULL UNIQUE,
                PRIMARY KEY (tenant_id, slug)
            )",
            "INSERT INTO orgs (id) VALUES (9007199254740993)",
            "INSERT INTO items (tenant_id, slug, label) VALUES
                (9007199254740993, 'alpha', 'Alpha v1'),
                (9007199254740993, 'beta', 'Beta v1')",
        ],
    )
    .await;

    // 1. Atomic Delete + Update + Insert (re-using deleted PK 'alpha' via Delete->Update->Insert ordering)
    let summary = driver
        .commit_staged_changes(
            None,
            "items",
            &[
                StagedOp::Insert {
                    values: vec![
                        (
                            "tenant_id".into(),
                            CellValue::Int("9007199254740993".into()),
                        ),
                        ("slug".into(), CellValue::text_from_str("alpha")),
                        ("label".into(), CellValue::text_from_str("Alpha Recreated")),
                    ],
                },
                StagedOp::Update {
                    pk: vec![
                        (
                            "tenant_id".into(),
                            CellValue::Int("9007199254740993".into()),
                        ),
                        ("slug".into(), CellValue::text_from_str("beta")),
                    ],
                    changes: vec![("label".into(), CellValue::text_from_str("Beta v2"))],
                },
                StagedOp::Delete {
                    pk: vec![
                        (
                            "tenant_id".into(),
                            CellValue::Int("9007199254740993".into()),
                        ),
                        ("slug".into(), CellValue::text_from_str("alpha")),
                    ],
                },
            ],
        )
        .await
        .unwrap();
    assert_eq!(summary.deleted, 1);
    assert_eq!(summary.updated, 1);
    assert_eq!(summary.inserted, 1);

    // 2. Constraint violation rolls back earlier Update in the same batch (FK / UNIQUE enforced)
    let fk_err = driver
        .commit_staged_changes(
            None,
            "items",
            &[
                StagedOp::Update {
                    pk: vec![
                        (
                            "tenant_id".into(),
                            CellValue::Int("9007199254740993".into()),
                        ),
                        ("slug".into(), CellValue::text_from_str("beta")),
                    ],
                    changes: vec![("label".into(), CellValue::text_from_str("Should Rollback"))],
                },
                StagedOp::Insert {
                    values: vec![
                        ("tenant_id".into(), CellValue::Int("12345".into())), // nonexistent FK orgs.id
                        ("slug".into(), CellValue::text_from_str("gamma")),
                        ("label".into(), CellValue::text_from_str("Gamma")),
                    ],
                },
            ],
        )
        .await
        .unwrap_err();
    assert!(matches!(fk_err, AppError::Sql { .. }));

    // 3. Concurrent delete (missing target row) returns ConcurrentModification and rolls back earlier ops
    let conc_err = driver
        .commit_staged_changes(
            None,
            "items",
            &[
                StagedOp::Update {
                    pk: vec![
                        (
                            "tenant_id".into(),
                            CellValue::Int("9007199254740993".into()),
                        ),
                        ("slug".into(), CellValue::text_from_str("beta")),
                    ],
                    changes: vec![(
                        "label".into(),
                        CellValue::text_from_str("Should Also Rollback"),
                    )],
                },
                StagedOp::Delete {
                    pk: vec![
                        (
                            "tenant_id".into(),
                            CellValue::Int("9007199254740993".into()),
                        ),
                        ("slug".into(), CellValue::text_from_str("vanished-row")),
                    ],
                },
            ],
        )
        .await
        .unwrap_err();
    assert_eq!(
        conc_err,
        AppError::ConcurrentModification {
            expected: 1,
            actual: 0,
        }
    );

    // Verify 'beta' still has 'Beta v2' and 'alpha' has 'Alpha Recreated'
    let page = driver
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "items".into(),
            filters: vec![],
            raw_where: None,
            sorts: vec![SortSpec {
                column: "slug".into(),
                desc: false,
            }],
            page: 1,
            page_size: 50,
        })
        .await
        .unwrap();
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.rows[0][2], CellValue::text_from_str("Alpha Recreated"));
    assert_eq!(page.rows[1][2], CellValue::text_from_str("Beta v2"));

    driver.disconnect().await.unwrap();
}

#[tokio::test]
async fn blocks_all_mutations_when_read_only() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("readonly.sqlite");

    {
        let rw = SqliteDriver::connect(&db_path, false).unwrap();
        exec_sql_ok(
            &rw,
            &[
                "CREATE TABLE secrets (id INTEGER PRIMARY KEY, val TEXT NOT NULL)",
                "INSERT INTO secrets (id, val) VALUES (1, 'immutable')",
            ],
        )
        .await;
        rw.disconnect().await.unwrap();
    }

    let ro = SqliteDriver::connect(&db_path, true).unwrap();
    assert!(ro.is_read_only());

    let page = ro
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "secrets".into(),
            filters: vec![],
            raw_where: None,
            sorts: vec![],
            page: 1,
            page_size: 50,
        })
        .await
        .unwrap();
    assert!(!page.editable);
    assert!(page.read_only_reason.is_some());

    // 1. Staged commit blocked with AppError::ReadOnlyBlocked
    let err = ro
        .commit_staged_changes(
            None,
            "secrets",
            &[StagedOp::Insert {
                values: vec![
                    ("id".into(), CellValue::Int("2".into())),
                    ("val".into(), CellValue::text_from_str("blocked")),
                ],
            }],
        )
        .await
        .unwrap_err();
    assert_eq!(err, AppError::ReadOnlyBlocked);

    // 2. Ad-hoc SQL session SELECT works, INSERT fails via SQLITE_OPEN_READ_ONLY
    let session = ro.open_sql_session("ro-tab".into()).await.unwrap();
    let sel = session
        .execute_statements("e-sel", vec!["SELECT id, val FROM secrets".into()], 100)
        .await
        .unwrap();
    assert!(!sel.stopped_on_error);
    assert_eq!(sel.results[0].rows.len(), 1);

    let ins = session
        .execute_statements(
            "e-ins",
            vec!["INSERT INTO secrets (id, val) VALUES (2, 'nope')".into()],
            100,
        )
        .await
        .unwrap();
    assert!(ins.stopped_on_error);
    assert!(ins.results[0].error.is_some());

    let copy = tmp.path().join("copy.sqlite");
    let vacuum = session
        .execute_statements(
            "e-copy",
            vec![format!("VACUUM INTO '{}'", copy.display())],
            100,
        )
        .await
        .unwrap();
    assert!(vacuum.stopped_on_error);
    assert!(!copy.exists());

    session.close().await.unwrap();
    ro.disconnect().await.unwrap();
}

#[tokio::test]
async fn stateful_sql_session_persists_transaction_stops_on_error_and_caps_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("session.sqlite");
    let driver = Arc::new(SqliteDriver::connect(&db_path, false).unwrap());

    exec_sql_ok(
        &driver,
        &["CREATE TABLE docs (id BIGINT PRIMARY KEY, body TEXT NOT NULL)"],
    )
    .await;

    let registry = ConnectionRegistry::new();
    registry.register_connection(
        ActiveConnection {
            connection_id: "c1".into(),
            profile_id: "p1".into(),
            name: "Local SQLite".into(),
            engine: Engine::Sqlite,
            read_only: false,
            env_tag: None,
            database: None,
            server_version: None,
        },
        driver.clone(),
    );

    let session = registry.get_or_open_session("c1", "s1").await.unwrap();
    assert!(!session.in_transaction());

    // 1. BEGIN -> INSERT -> SELECT -> ROLLBACK across separate execute_statements calls
    let b1 = session
        .execute_statements("tx-1", vec!["BEGIN".into()], 1_000)
        .await
        .unwrap();
    assert!(b1.in_transaction);
    assert!(session.in_transaction());
    assert_eq!(registry.open_transaction_sessions(), vec!["s1".to_string()]);

    let b2 = session
        .execute_statements(
            "tx-2",
            vec!["INSERT INTO docs (id, body) VALUES (1, 'uncommitted')".into()],
            1_000,
        )
        .await
        .unwrap();
    assert!(b2.in_transaction);

    // Pinned session sees uncommitted row; shared driver connection does not
    let b3 = session
        .execute_statements("tx-3", vec!["SELECT id, body FROM docs".into()], 1_000)
        .await
        .unwrap();
    assert_eq!(b3.results[0].rows.len(), 1);
    let outside = driver
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "docs".into(),
            filters: vec![],
            raw_where: None,
            sorts: vec![],
            page: 1,
            page_size: 50,
        })
        .await
        .unwrap();
    assert_eq!(outside.rows.len(), 0);

    let b4 = session
        .execute_statements("tx-4", vec!["ROLLBACK".into()], 1_000)
        .await
        .unwrap();
    assert!(!b4.in_transaction);
    assert!(!session.in_transaction());
    assert!(registry.open_transaction_sessions().is_empty());

    // 2. Multi-statement batch stops on first error without running trailing statement
    let multi = session
        .execute_statements(
            "multi-1",
            vec![
                "INSERT INTO docs (id, body) VALUES (10, 'kept')".into(),
                "SELECT * FROM table_that_does_not_exist".into(),
                "INSERT INTO docs (id, body) VALUES (20, 'skipped')".into(),
            ],
            1_000,
        )
        .await
        .unwrap();
    assert!(multi.stopped_on_error);
    assert_eq!(multi.results.len(), 2);
    assert!(multi.results[0].error.is_none());
    assert!(multi.results[1].error.is_some());

    // 3. 1,000-row cap sets truncated: true
    let capped = session
        .execute_statements(
            "cap-1",
            vec![
                "WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < 1250) SELECT x FROM seq"
                    .into(),
            ],
            1_000,
        )
        .await
        .unwrap();
    assert_eq!(capped.results[0].rows.len(), 1_000);
    assert!(capped.results[0].truncated);
    assert_eq!(capped.results[0].row_limit, 1_000);

    // 4. Buffered >10 KB cell inspection & CSV/JSON/SQL export without re-querying DB
    let full_body = "B".repeat(TEXT_TRUNCATE_BYTES + 600);
    driver
        .commit_staged_changes(
            None,
            "docs",
            &[StagedOp::Insert {
                values: vec![
                    ("id".into(), CellValue::Int("9007199254740993".into())),
                    (
                        "body".into(),
                        CellValue::Text {
                            value: full_body.clone(),
                            truncated: false,
                            byte_len: full_body.len(),
                        },
                    ),
                ],
            }],
        )
        .await
        .unwrap();

    let buf_batch = session
        .execute_statements(
            "buf-1",
            vec!["SELECT id, body FROM docs WHERE id = 9007199254740993".into()],
            1_000,
        )
        .await
        .unwrap();
    let res_id = buf_batch.results[0].result_id.clone().unwrap();
    match buf_batch.results[0].rows[0][1].clone() {
        CellValue::Text { truncated, .. } => assert!(truncated),
        other => panic!("expected truncated Text in StatementResult, got {other:?}"),
    }

    // Delete the row from the database before reading from the session buffer to prove no re-querying!
    driver
        .commit_staged_changes(
            None,
            "docs",
            &[StagedOp::Delete {
                pk: vec![("id".into(), CellValue::Int("9007199254740993".into()))],
            }],
        )
        .await
        .unwrap();

    let buffered_cell = session.fetch_buffered_cell(&res_id, 0, 1).await.unwrap();
    assert_eq!(
        buffered_cell,
        CellValue::Text {
            value: full_body.clone(),
            truncated: false,
            byte_len: full_body.len(),
        }
    );

    let csv_path = tmp.path().join("buf.csv");
    let json_path = tmp.path().join("buf.json");
    let sql_path = tmp.path().join("buf.sql");

    let csv_sum = session
        .export_buffered_result(&res_id, ExportFormat::Csv, "docs", &csv_path)
        .await
        .unwrap();
    assert_eq!(csv_sum.rows_exported, 1);
    assert!(std::fs::read_to_string(&csv_path)
        .unwrap()
        .contains(&full_body));

    let json_sum = session
        .export_buffered_result(&res_id, ExportFormat::Json, "docs", &json_path)
        .await
        .unwrap();
    assert_eq!(json_sum.rows_exported, 1);
    assert!(std::fs::read_to_string(&json_path)
        .unwrap()
        .contains(&full_body));

    let sql_sum = session
        .export_buffered_result(&res_id, ExportFormat::SqlInsert, "docs", &sql_path)
        .await
        .unwrap();
    assert_eq!(sql_sum.rows_exported, 1);
    let sql_out = std::fs::read_to_string(&sql_path).unwrap();
    assert!(sql_out.contains(r#"INSERT INTO "docs" ("id", "body") VALUES (9007199254740993,"#));
    assert!(sql_out.contains(&full_body));

    registry.disconnect_all().await.unwrap();
}

#[tokio::test]
async fn cancels_long_running_recursive_cte_and_streams_table_export() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("cancel_export.sqlite");
    let driver = Arc::new(SqliteDriver::connect(&db_path, false).unwrap());

    // 1. Cancel long-running recursive CTE via InterruptHandle
    let session = driver.open_sql_session("cancel-tab".into()).await.unwrap();
    let session_for_query = session.clone();
    let started = Instant::now();
    let query_task = tokio::spawn(async move {
        session_for_query
            .execute_statements(
                "slow-cte",
                vec!["WITH RECURSIVE slow(n) AS (
                        SELECT 1
                        UNION ALL
                        SELECT n + 1 FROM slow WHERE n < 500000000
                    ) SELECT sum(n) FROM slow"
                    .into()],
                1_000,
            )
            .await
    });

    tokio::time::sleep(Duration::from_millis(40)).await;
    session.cancel_execution("slow-cte").await.unwrap();

    let cancel_res = query_task.await.unwrap();
    assert_eq!(cancel_res, Err(AppError::QueryCancelled));
    assert!(started.elapsed() < Duration::from_secs(5));

    // Session remains usable after cancellation
    let recovery = session
        .execute_statements("recover", vec!["SELECT 42 AS answer".into()], 10)
        .await
        .unwrap();
    assert_eq!(recovery.results[0].rows[0][0], CellValue::Int("42".into()));
    session.close().await.unwrap();

    // 2. Seed 1,200 rows into `"order"` and stream CSV, JSON, and SQL INSERT exports
    let long_val = "L".repeat(TEXT_TRUNCATE_BYTES + 100);
    exec_sql_ok(
        &driver,
        &[
            r#"CREATE TABLE "order" (
                "id" BIGINT PRIMARY KEY,
                "name" TEXT NOT NULL,
                "payload" TEXT
            )"#,
            &format!(
                r#"WITH RECURSIVE seed(i) AS (
                    SELECT 1
                    UNION ALL
                    SELECT i + 1 FROM seed WHERE i < 1200
                )
                INSERT INTO "order" ("id", "name", "payload")
                SELECT
                    CASE WHEN i = 1 THEN 9007199254740993 ELSE i END,
                    'item-' || i || '''s',
                    CASE WHEN i = 1 THEN '{}' WHEN i % 2 = 0 THEN NULL ELSE 'short' END
                FROM seed"#,
                long_val
            ),
        ],
    )
    .await;

    let csv_dest = tmp.path().join("orders.csv");
    let progress_ticks: Arc<Mutex<Vec<u64>>> = Arc::new(Mutex::new(Vec::new()));
    let ticks_clone = progress_ticks.clone();
    let csv_summary = driver
        .stream_table_export(
            &TableExportRequest {
                schema: None,
                table: "order".into(),
                format: ExportFormat::Csv,
                scope: ExportScope::FullTable,
                filters: vec![],
                raw_where: None,
                sorts: vec![SortSpec {
                    column: "id".into(),
                    desc: false,
                }],
                page: 1,
                page_size: 100,
                dest_path: csv_dest.to_string_lossy().into_owned(),
            },
            Arc::new(AtomicBool::new(false)),
            Box::new(move |rows| {
                ticks_clone.lock().unwrap().push(rows);
            }),
        )
        .await
        .unwrap();
    assert_eq!(csv_summary.rows_exported, 1_200);
    assert!(csv_summary.bytes_written > 0);
    assert_eq!(*progress_ticks.lock().unwrap(), vec![500, 1_000, 1_200]);
    let mut csv_rdr = csv::Reader::from_path(&csv_dest).unwrap();
    assert_eq!(
        csv_rdr.headers().unwrap().iter().collect::<Vec<_>>(),
        vec!["id", "name", "payload"]
    );
    let csv_rows: Vec<csv::StringRecord> = csv_rdr.records().map(|r| r.unwrap()).collect();
    assert_eq!(csv_rows.len(), 1_200);
    assert_eq!(&csv_rows[1_199][0], "9007199254740993");
    assert_eq!(&csv_rows[1_199][2], long_val);

    let json_dest = tmp.path().join("orders.json");
    let json_summary = driver
        .stream_table_export(
            &TableExportRequest {
                schema: None,
                table: "order".into(),
                format: ExportFormat::Json,
                scope: ExportScope::Filtered,
                filters: vec![FilterCondition {
                    column: "id".into(),
                    op: FilterOperator::Gte,
                    value: Some("1199".into()),
                }],
                raw_where: None,
                sorts: vec![SortSpec {
                    column: "id".into(),
                    desc: false,
                }],
                page: 1,
                page_size: 100,
                dest_path: json_dest.to_string_lossy().into_owned(),
            },
            Arc::new(AtomicBool::new(false)),
            Box::new(|_| {}),
        )
        .await
        .unwrap();
    assert_eq!(json_summary.rows_exported, 3); // 1199, 1200, and 9007199254740993
    let parsed_json: Vec<serde_json::Value> =
        serde_json::from_str(&std::fs::read_to_string(&json_dest).unwrap()).unwrap();
    assert_eq!(parsed_json.len(), 3);
    assert_eq!(parsed_json[2]["id"].as_i64(), Some(9007199254740993));
    assert_eq!(parsed_json[2]["payload"].as_str(), Some(long_val.as_str()));

    let sql_dest = tmp.path().join("orders.sql");
    let sql_summary = driver
        .stream_table_export(
            &TableExportRequest {
                schema: None,
                table: "order".into(),
                format: ExportFormat::SqlInsert,
                scope: ExportScope::CurrentPage,
                filters: vec![],
                raw_where: None,
                sorts: vec![SortSpec {
                    column: "id".into(),
                    desc: true,
                }],
                page: 1,
                page_size: 2,
                dest_path: sql_dest.to_string_lossy().into_owned(),
            },
            Arc::new(AtomicBool::new(false)),
            Box::new(|_| {}),
        )
        .await
        .unwrap();
    assert_eq!(sql_summary.rows_exported, 2);
    let sql_dump = std::fs::read_to_string(&sql_dest).unwrap();
    assert!(sql_dump.contains(
        r#"INSERT INTO "order" ("id", "name", "payload") VALUES (9007199254740993, 'item-1''s',"#
    ));

    // Verify exported SQL INSERT statements execute cleanly into a fresh SQLite DB
    let verify_path = tmp.path().join("verify_import.sqlite");
    let verify_driver = SqliteDriver::connect(&verify_path, false).unwrap();
    exec_sql_ok(
        &verify_driver,
        &[r#"CREATE TABLE "order" ("id" BIGINT PRIMARY KEY, "name" TEXT NOT NULL, "payload" TEXT)"#],
    )
    .await;
    let stmts: Vec<String> = sql_dump
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(str::to_string)
        .collect();
    let verify_session = verify_driver.open_sql_session("v".into()).await.unwrap();
    let import_batch = verify_session
        .execute_statements("imp", stmts, 100)
        .await
        .unwrap();
    assert!(!import_batch.stopped_on_error);
    verify_session.close().await.unwrap();
    verify_driver.disconnect().await.unwrap();

    driver.disconnect().await.unwrap();
}

fn page_request(table: &str) -> TablePageRequest {
    TablePageRequest {
        schema: None,
        table: table.into(),
        filters: vec![],
        raw_where: None,
        sorts: vec![],
        page: 1,
        page_size: 50,
    }
}

fn export_request(table: &str, path: &std::path::Path, format: ExportFormat) -> TableExportRequest {
    TableExportRequest {
        schema: None,
        table: table.into(),
        format,
        scope: ExportScope::FullTable,
        filters: vec![],
        raw_where: None,
        sorts: vec![],
        page: 1,
        page_size: 50,
        dest_path: path.to_string_lossy().into_owned(),
    }
}

#[tokio::test]
async fn generated_columns_nullable_keys_and_exact_composite_keys() {
    let tmp = tempfile::tempdir().unwrap();
    let driver = SqliteDriver::connect(&tmp.path().join("keys.db"), false).unwrap();
    exec_sql_ok(&driver, &[
        "CREATE TABLE items (_rowid_ TEXT, computed AS (length(k)), k TEXT, b BLOB, value TEXT, PRIMARY KEY(k,b))",
        "INSERT INTO items(k,b,value) VALUES (NULL,X'12','first'),(NULL,X'12','second'),(printf('%011000d',1),zeroblob(65),'large')",
        "CREATE TABLE shadowed (_rowid_, rowid, oid, k TEXT PRIMARY KEY)",
        "INSERT INTO shadowed VALUES (1,2,3,NULL)",
    ]).await;
    let page = driver
        .fetch_table_page(&page_request("items"))
        .await
        .unwrap();
    assert_eq!(
        page.columns
            .iter()
            .map(|c| c.name.as_str())
            .collect::<Vec<_>>(),
        ["_rowid_", "computed", "k", "b", "value"]
    );
    assert_eq!(page.primary_key, ["k", "b"]);
    let serialized_columns = serde_json::to_value(&page.columns).unwrap();
    assert_eq!(serialized_columns[1]["isGenerated"], true);
    assert_eq!(serialized_columns[2]["isGenerated"], false);
    let structure = driver.get_table_structure(None, "items").await.unwrap();
    assert_eq!(
        serde_json::to_value(&structure.columns).unwrap()[1]["isGenerated"],
        true
    );
    assert_eq!(page.rows[2][1], CellValue::Int("11000".into()));
    assert!(page.row_keys[0].is_empty());
    assert!(page.row_keys[1].is_empty());
    let mut filtered_request = page_request("items");
    filtered_request.filters.push(FilterCondition {
        column: "b".into(),
        op: FilterOperator::BinaryEq,
        value: Some("00".repeat(65)),
    });
    let filtered = driver.fetch_table_page(&filtered_request).await.unwrap();
    assert_eq!(filtered.total_rows, Some(1));
    assert_eq!(filtered.rows[0][4], CellValue::text_from_str("large"));
    let fetch = |pk| TableCellFetchRequest {
        schema: None,
        table: "items".into(),
        column: "value".into(),
        pk,
    };
    assert_eq!(
        driver
            .fetch_table_cell_value(&fetch(page.row_keys[2].clone()))
            .await
            .unwrap(),
        CellValue::text_from_str("large")
    );
    for key in [
        vec![("rowid".into(), CellValue::Int("1".into()))],
        vec![
            ("k".into(), page.rows[2][2].clone()),
            ("b".into(), page.rows[2][3].clone()),
        ],
        page.row_keys[2][..1].to_vec(),
        vec![
            ("k".into(), CellValue::Null),
            ("b".into(), page.rows[0][3].clone()),
        ],
    ] {
        assert!(matches!(
            driver.fetch_table_cell_value(&fetch(key.clone())).await,
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            driver
                .commit_staged_changes(None, "items", &[StagedOp::Delete { pk: key }])
                .await,
            Err(AppError::Validation(_))
        ));
    }
    let shadow = driver
        .fetch_table_page(&page_request("shadowed"))
        .await
        .unwrap();
    assert!(shadow.row_keys[0].is_empty());
    let out = tmp.path().join("items.sql");
    driver
        .stream_table_export(
            &export_request("items", &out, ExportFormat::SqlInsert),
            Arc::new(AtomicBool::new(false)),
            Box::new(|_| {}),
        )
        .await
        .unwrap();
    let dump = std::fs::read_to_string(out).unwrap();
    assert!(!dump.contains("computed"));
    exec_sql_ok(
        &driver,
        &["DELETE FROM items", dump.lines().next().unwrap()],
    )
    .await;
}

#[tokio::test]
async fn exports_preserve_files_and_refuse_database_aliases() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("source.db");
    let driver = SqliteDriver::connect(&path, false).unwrap();
    exec_sql_ok(
        &driver,
        &["CREATE TABLE t (id INTEGER)", "INSERT INTO t VALUES (1)"],
    )
    .await;
    let alias = tmp.path().join("alias");
    std::fs::hard_link(&path, &alias).unwrap();
    let original = std::fs::read(&path).unwrap();
    let session = driver.open_sql_session("s".into()).await.unwrap();
    let batch = session
        .execute_statements("b", vec!["SELECT * FROM t".into()], 2)
        .await
        .unwrap();
    let id = batch.results[0].result_id.as_ref().unwrap();
    for dest in [&alias, &path] {
        assert!(driver
            .stream_table_export(
                &export_request("t", dest, ExportFormat::Csv),
                Arc::new(AtomicBool::new(false)),
                Box::new(|_| {})
            )
            .await
            .is_err());
        assert!(session
            .export_buffered_result(id, ExportFormat::Csv, "t", dest)
            .await
            .is_err());
        assert_eq!(std::fs::read(dest).unwrap(), original);
    }
    // Between transactions, SQLite may recreate any of these reserved names.
    for suffix in ["-wal", "-shm", "-journal"] {
        let reserved = tmp.path().join(format!("source.db{suffix}"));
        assert!(!reserved.exists());
        assert!(matches!(
            driver
                .stream_table_export(
                    &export_request("t", &reserved, ExportFormat::Csv),
                    Arc::new(AtomicBool::new(false)),
                    Box::new(|_| {}),
                )
                .await,
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            session
                .export_buffered_result(id, ExportFormat::Csv, "t", &reserved)
                .await,
            Err(AppError::Validation(_))
        ));
        assert!(!reserved.exists());
    }
    let dest = tmp.path().join("existing.csv");
    std::fs::write(&dest, "original").unwrap();
    let cancelled = Arc::new(AtomicBool::new(false));
    let flag = cancelled.clone();
    assert_eq!(
        driver
            .stream_table_export(
                &export_request("t", &dest, ExportFormat::Csv),
                cancelled,
                Box::new(move |_| flag.store(true, std::sync::atomic::Ordering::Release))
            )
            .await,
        Err(AppError::QueryCancelled)
    );
    assert_eq!(std::fs::read(&dest).unwrap(), b"original");
}

#[tokio::test]
async fn queued_cancel_is_isolated_and_finishing_run_cannot_restore_its_buffer() {
    let tmp = tempfile::tempdir().unwrap();
    let driver = SqliteDriver::connect(&tmp.path().join("queue.db"), false).unwrap();
    let session = driver.open_sql_session("editor".into()).await.unwrap();
    let running = session.execute_statements("running", vec![
        "WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<300000) SELECT max(n) FROM seq".into()
    ], 1);
    tokio::pin!(running);
    tokio::select! { biased; _ = &mut running => panic!("expected queued response"), _ = std::future::ready(()) => {} }
    let queued = session.execute_statements("queued", vec!["SELECT 2".into()], 1);
    tokio::pin!(queued);
    tokio::select! { biased; _ = &mut queued => panic!("expected queued response"), _ = std::future::ready(()) => {} }
    session.cancel_execution("queued").await.unwrap();
    let finished = running.await.unwrap();
    assert_eq!(
        finished.results[0].rows[0][0],
        CellValue::Int("300000".into())
    );
    assert_eq!(queued.await, Err(AppError::QueryCancelled));
    assert!(session
        .fetch_buffered_cell(finished.results[0].result_id.as_ref().unwrap(), 0, 0)
        .await
        .is_err());
    let last = session
        .execute_statements("last", vec!["SELECT 3".into()], 1)
        .await
        .unwrap();
    let last_id = last.results[0].result_id.as_ref().unwrap();
    assert!(session.fetch_buffered_cell(last_id, 0, 0).await.is_ok());
    session.close().await.unwrap();
    assert!(session.fetch_buffered_cell(last_id, 0, 0).await.is_err());
}

#[tokio::test]
async fn export_cancels_before_first_row_and_releases_shared_progress_handler() {
    let tmp = tempfile::tempdir().unwrap();
    let uri = format!("file:{}?mode=memory&cache=shared", uuid::Uuid::new_v4());
    let driver = Arc::new(SqliteDriver::connect(std::path::Path::new(&uri), false).unwrap());
    exec_sql_ok(&driver, &["CREATE VIEW slow AS WITH RECURSIVE q(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM q WHERE n<100000000) SELECT max(n) AS n FROM q"]).await;
    let dest = tmp.path().join("slow.csv");
    let flag = Arc::new(AtomicBool::new(false));
    let request = export_request("slow", &dest, ExportFormat::Csv);
    let export = tokio::spawn({
        let driver = driver.clone();
        let flag = flag.clone();
        async move {
            driver
                .stream_table_export(&request, flag, Box::new(|_| {}))
                .await
        }
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while tmp.path().read_dir().unwrap().next().is_none() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .unwrap();
    flag.store(true, std::sync::atomic::Ordering::Release);
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(3), export)
            .await
            .unwrap()
            .unwrap(),
        Err(AppError::QueryCancelled)
    );
    assert_eq!(tmp.path().read_dir().unwrap().count(), 0);
    // Exercise enough VM instructions to invoke any progress handler left installed.
    exec_sql_ok(&driver, &["CREATE TABLE t(i)", "WITH RECURSIVE q(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM q WHERE n<2000) INSERT INTO t SELECT n FROM q"]).await;
    assert_eq!(
        driver
            .fetch_table_page(&TablePageRequest {
                raw_where: Some("i > 0".into()),
                ..page_request("t")
            })
            .await
            .unwrap()
            .total_rows,
        Some(2000)
    );
}

#[test]
fn closing_or_disconnecting_during_open_cannot_publish_a_session() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .max_blocking_threads(1)
        .build()
        .unwrap();
    runtime.block_on(async {
        let tmp = tempfile::tempdir().unwrap();
        for disconnect in [false, true] {
            let registry = ConnectionRegistry::new();
            let driver =
                Arc::new(SqliteDriver::connect(&tmp.path().join("registry.db"), false).unwrap());
            registry.register_driver("conn".into(), driver.clone());
            // Reserve the only blocking thread until the registry has submitted the open.
            let (release, wait) = std::sync::mpsc::channel();
            let blocker = tokio::task::spawn_blocking(move || wait.recv().unwrap());
            let opening = registry.get_or_open_session("conn", "editor");
            tokio::pin!(opening);
            tokio::select! { biased; _ = &mut opening => panic!("expected asynchronous SQLite startup"), _ = std::future::ready(()) => {} }
            release.send(()).unwrap();
            blocker.await.unwrap();
            if disconnect {
                registry.disconnect("conn").await.unwrap();
            } else {
                registry.close_session("editor").await.unwrap();
            }
            assert!(opening.await.is_err());
            assert!(registry.get_session("editor").is_err());
            if disconnect {
                assert!(driver.open_sql_session("next".into()).await.is_err());
            } else {
                assert!(registry.get_or_open_session("conn", "editor").await.is_ok());
            }
        }
    });
}

#[tokio::test]
async fn sqlite_row_identity_uses_stored_case_for_fetch_commit_and_preview() {
    use dbtinker_lib::sql::dml::render_staged_preview;
    let tmp = tempfile::tempdir().unwrap();
    let driver = SqliteDriver::connect(&tmp.path().join("collation.db"), false).unwrap();
    exec_sql_ok(&driver, &[
        "CREATE TABLE labels (k TEXT COLLATE NOCASE, label TEXT, PRIMARY KEY(k COLLATE BINARY))",
        "INSERT INTO labels VALUES ('a','lower'),('A','upper')",
    ]).await;
    let page = driver
        .fetch_table_page(&page_request("labels"))
        .await
        .unwrap();
    for (row, key) in page.rows.iter().zip(&page.row_keys) {
        let fetched = driver
            .fetch_table_cell_value(&TableCellFetchRequest {
                schema: None,
                table: "labels".into(),
                column: "label".into(),
                pk: key.clone(),
            })
            .await
            .unwrap();
        assert_eq!(fetched, row[1]);
    }
    let upper = vec![("k".into(), CellValue::text_from_str("A"))];
    let update = StagedOp::Update {
        pk: upper.clone(),
        changes: vec![("label".into(), CellValue::text_from_str("edited"))],
    };
    assert_eq!(
        driver
            .commit_staged_changes(None, "labels", &[update])
            .await
            .unwrap()
            .updated,
        1
    );
    let preview = render_staged_preview(
        Engine::Sqlite,
        None,
        "labels",
        &[StagedOp::Delete { pk: upper }],
    )
    .unwrap();
    exec_sql_ok(&driver, &[&preview[0]]).await;
    let remaining = driver
        .fetch_table_page(&page_request("labels"))
        .await
        .unwrap();
    assert_eq!(
        remaining.rows,
        [vec![
            CellValue::text_from_str("a"),
            CellValue::text_from_str("lower")
        ]]
    );
}

#[tokio::test]
async fn retains_full_rows_up_to_a_shared_batch_byte_budget() {
    let tmp = tempfile::tempdir().unwrap();
    let driver = SqliteDriver::connect(&tmp.path().join("batch_budget.sqlite"), false).unwrap();
    let session = driver
        .open_sql_session("batch-budget".into())
        .await
        .unwrap();
    let batch = session
        .execute_statements(
            "budget",
            vec!["SELECT hex(zeroblob(500000)) AS payload".into(); 45],
            1,
        )
        .await
        .unwrap();
    assert!(batch
        .results
        .iter()
        .any(|result| result.truncated && result.rows.is_empty()));
    let first = batch.results[0].result_id.as_deref().unwrap();
    assert!(matches!(
        session.fetch_buffered_cell(first, 0, 0).await.unwrap(),
        CellValue::Text {
            byte_len: 1_000_000,
            truncated: false,
            ..
        }
    ));
    session.close().await.unwrap();
}

#[tokio::test]
async fn cancel_preserves_a_completed_write_and_skips_remaining_statements() {
    let tmp = tempfile::tempdir().unwrap();
    let driver = SqliteDriver::connect(&tmp.path().join("cancel_batch.sqlite"), false).unwrap();
    exec_sql_ok(&driver, &["CREATE TABLE outcome (id INTEGER PRIMARY KEY)"]).await;
    let session = driver
        .open_sql_session("cancel-batch".into())
        .await
        .unwrap();
    let running = session.clone();
    let task = tokio::spawn(async move {
        running.execute_statements("batch", vec![
            "INSERT INTO outcome VALUES (1)".into(),
            "WITH RECURSIVE c(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM c WHERE n<100000000) SELECT SUM(n) FROM c".into(),
            "INSERT INTO outcome VALUES (2)".into(),
        ], 10).await
    });
    tokio::time::sleep(Duration::from_millis(150)).await;
    session.cancel_execution("batch").await.unwrap();
    let batch = tokio::time::timeout(Duration::from_secs(4), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(batch.results.len(), 2);
    assert_eq!(batch.results[0].rows_affected, Some(1));
    assert_eq!(batch.results[1].error, Some(AppError::QueryCancelled));
    let check = session
        .execute_statements("check", vec!["SELECT id FROM outcome".into()], 10)
        .await
        .unwrap();
    assert_eq!(
        check.results[0].rows,
        vec![vec![CellValue::Int("1".into())]]
    );
    session.close().await.unwrap();
}

#[tokio::test]
async fn sqlite_ddl_creates_alters_truncates_renames_drops_and_enforces_read_only() {
    let tmp = tempfile::tempdir().unwrap();
    let db_path = tmp.path().join("ddl.sqlite");
    let driver = SqliteDriver::connect(&db_path, false).unwrap();

    // 1. Create table
    driver
        .create_table(&CreateTableRequest {
            schema: None,
            name: "widgets".into(),
            columns: vec![
                ColumnDef {
                    name: "id".into(),
                    data_type: "INTEGER".into(),
                    nullable: false,
                    default_expr: None,
                    is_primary_key: true,
                    comment: None,
                    extra: None,
                },
                ColumnDef {
                    name: "label".into(),
                    data_type: "TEXT".into(),
                    nullable: false,
                    default_expr: Some("''".into()),
                    is_primary_key: false,
                    comment: None,
                    extra: None,
                },
            ],
        })
        .await
        .unwrap();

    // 2. Apply DDL: add column, rename column, add index, drop column
    driver
        .apply_table_ddl(
            None,
            "widgets",
            &[
                TableDdlOp::AddColumn {
                    column: ColumnDef {
                        name: "extra".into(),
                        data_type: "TEXT".into(),
                        nullable: true,
                        default_expr: None,
                        is_primary_key: false,
                        comment: None,
                        extra: None,
                    },
                },
                TableDdlOp::AlterColumn {
                    old_name: "label".into(),
                    original: ColumnDef {
                        name: "label".into(),
                        data_type: "TEXT".into(),
                        nullable: false,
                        default_expr: Some("''".into()),
                        is_primary_key: false,
                        comment: None,
                        extra: None,
                    },
                    column: ColumnDef {
                        name: "title".into(),
                        data_type: "TEXT".into(),
                        nullable: false,
                        default_expr: Some("''".into()),
                        is_primary_key: false,
                        comment: None,
                        extra: None,
                    },
                },
                TableDdlOp::AddIndex {
                    name: "idx_widgets_title".into(),
                    columns: vec!["title".into()],
                    unique: true,
                },
            ],
        )
        .await
        .unwrap();

    let st = driver.get_table_structure(None, "widgets").await.unwrap();
    assert!(st.columns.iter().any(|c| c.name == "title"));
    assert!(st.columns.iter().any(|c| c.name == "extra"));
    assert!(st.indexes.iter().any(|i| i.name == "idx_widgets_title" && i.unique));

    // Drop column & drop index
    driver
        .apply_table_ddl(
            None,
            "widgets",
            &[
                TableDdlOp::DropIndex {
                    name: "idx_widgets_title".into(),
                },
                TableDdlOp::DropColumn {
                    name: "extra".into(),
                },
            ],
        )
        .await
        .unwrap();
    let st2 = driver.get_table_structure(None, "widgets").await.unwrap();
    assert!(!st2.columns.iter().any(|c| c.name == "extra"));
    assert!(!st2.indexes.iter().any(|i| i.name == "idx_widgets_title"));

    // Failed batch rolls back earlier DDL ops atomically
    assert!(driver
        .apply_table_ddl(
            None,
            "widgets",
            &[
                TableDdlOp::AddColumn {
                    column: ColumnDef {
                        name: "rolled_back".into(),
                        data_type: "TEXT".into(),
                        nullable: true,
                        default_expr: None,
                        is_primary_key: false,
                        comment: None,
                        extra: None,
                    },
                },
                TableDdlOp::DropColumn {
                    name: "does_not_exist".into(),
                },
            ],
        )
        .await
        .is_err());
    let st_after_rollback = driver.get_table_structure(None, "widgets").await.unwrap();
    assert!(!st_after_rollback
        .columns
        .iter()
        .any(|c| c.name == "rolled_back"));

    // Insert row, truncate, verify empty, rename, then drop
    exec_sql_ok(&driver, &["INSERT INTO widgets (id, title) VALUES (1, 'a')"]).await;
    driver.truncate_table(None, "widgets").await.unwrap();
    let page = driver
        .fetch_table_page(&TablePageRequest {
            schema: None,
            table: "widgets".into(),
            filters: vec![],
            raw_where: None,
            sorts: vec![],
            page: 1,
            page_size: 50,
        })
        .await
        .unwrap();
    assert!(page.rows.is_empty());

    driver.rename_table(None, "widgets", "gadgets").await.unwrap();
    assert!(driver.get_table_structure(None, "gadgets").await.is_ok());

    // Read-only connection blocks all DDL
    let ro = SqliteDriver::connect(&db_path, true).unwrap();
    assert!(matches!(
        ro.drop_table(None, "gadgets").await,
        Err(AppError::ReadOnlyBlocked)
    ));
    assert!(matches!(
        ro.truncate_table(None, "gadgets").await,
        Err(AppError::ReadOnlyBlocked)
    ));
    assert!(matches!(
        ro.apply_table_ddl(None, "gadgets", &[TableDdlOp::DropColumn { name: "title".into() }]).await,
        Err(AppError::ReadOnlyBlocked)
    ));
    ro.disconnect().await.unwrap();

    driver.drop_table(None, "gadgets").await.unwrap();
    let tree = driver.introspect_schema().await.unwrap();
    assert!(tree.schemas[0].tables.is_empty());
    driver.disconnect().await.unwrap();
}
