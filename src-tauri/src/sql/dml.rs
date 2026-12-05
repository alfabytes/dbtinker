use crate::error::AppError;
use crate::sql::{
    format_sql_literal, placeholder, quote_ident, quote_qualified, validate_ident,
    validate_optional_schema,
};
use crate::types::{CellValue, Engine, StagedOp};

/// Parameterized DML statement produced from a `StagedOp` for transactional execution.
#[derive(Debug, Clone, PartialEq)]
pub struct StagedBoundStatement {
    pub sql: String,
    pub params: Vec<CellValue>,
    pub expect_one_row: bool,
}

fn op_priority(op: &StagedOp) -> u8 {
    match op {
        StagedOp::Delete { .. } => 0,
        StagedOp::Update { .. } => 1,
        StagedOp::Insert { .. } => 2,
    }
}

/// Orders staged operations `Delete` → `Update` → `Insert` while preserving relative order
/// within each category (Rust slice `sort_by_key` is stable).
fn ordered_ops(ops: &[StagedOp]) -> Vec<&StagedOp> {
    let mut refs: Vec<&StagedOp> = ops.iter().collect();
    refs.sort_by_key(|op| op_priority(op));
    refs
}

fn validate_pk(pk: &[(String, CellValue)]) -> Result<(), AppError> {
    if pk.is_empty() {
        return Err(AppError::Validation(
            "primary key must not be empty for UPDATE or DELETE".into(),
        ));
    }
    for (col, _) in pk {
        validate_ident("primary key column", col)?;
    }
    Ok(())
}

fn render_pk_predicate_preview(engine: Engine, pk: &[(String, CellValue)]) -> String {
    pk.iter()
        .map(|(col, val)| {
            let quoted_col = quote_ident(engine, col);
            match val {
                CellValue::Null => format!("{quoted_col} IS NULL"),
                _ => format!("{quoted_col} = {}", format_sql_literal(engine, val)),
            }
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn build_pk_predicate_bound(
    engine: Engine,
    pk: &[(String, CellValue)],
    params: &mut Vec<CellValue>,
) -> String {
    pk.iter()
        .map(|(col, val)| {
            let quoted_col = quote_ident(engine, col);
            match val {
                CellValue::Null => format!("{quoted_col} IS NULL"),
                _ => {
                    params.push(val.clone());
                    let ph = placeholder(engine, params.len());
                    format!("{quoted_col} = {ph}")
                }
            }
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

/// Renders human-readable, dialect-quoted SQL preview statements ordered `Delete` → `Update` → `Insert`.
pub fn render_staged_preview(
    engine: Engine,
    schema: Option<&str>,
    table: &str,
    ops: &[StagedOp],
) -> Result<Vec<String>, AppError> {
    validate_optional_schema(schema)?;
    validate_ident("table name", table)?;
    let qualified_table = quote_qualified(engine, schema, table);

    let mut out = Vec::with_capacity(ops.len());
    for op in ordered_ops(ops) {
        match op {
            StagedOp::Delete { pk } => {
                validate_pk(pk)?;
                let where_sql = render_pk_predicate_preview(engine, pk);
                out.push(format!("DELETE FROM {qualified_table} WHERE {where_sql};"));
            }
            StagedOp::Update { pk, changes } => {
                validate_pk(pk)?;
                if changes.is_empty() {
                    return Err(AppError::Validation(
                        "UPDATE requires at least one changed column".into(),
                    ));
                }
                let mut set_parts = Vec::with_capacity(changes.len());
                for (col, val) in changes {
                    validate_ident("column name", col)?;
                    set_parts.push(format!(
                        "{} = {}",
                        quote_ident(engine, col),
                        format_sql_literal(engine, val)
                    ));
                }
                let where_sql = render_pk_predicate_preview(engine, pk);
                out.push(format!(
                    "UPDATE {qualified_table} SET {} WHERE {where_sql};",
                    set_parts.join(", ")
                ));
            }
            StagedOp::Insert { values } => {
                if values.is_empty() {
                    let stmt = match engine {
                        Engine::Postgres | Engine::Sqlite => {
                            format!("INSERT INTO {qualified_table} DEFAULT VALUES;")
                        }
                        Engine::Mysql => format!("INSERT INTO {qualified_table} () VALUES ();"),
                    };
                    out.push(stmt);
                } else {
                    let mut cols = Vec::with_capacity(values.len());
                    let mut lits = Vec::with_capacity(values.len());
                    for (col, val) in values {
                        validate_ident("column name", col)?;
                        cols.push(quote_ident(engine, col));
                        lits.push(format_sql_literal(engine, val));
                    }
                    out.push(format!(
                        "INSERT INTO {qualified_table} ({}) VALUES ({});",
                        cols.join(", "),
                        lits.join(", ")
                    ));
                }
            }
        }
    }

    Ok(out)
}

/// Builds parameterized DML statements ordered `Delete` → `Update` → `Insert`, flagging
/// `expect_one_row = true` on `Delete`/`Update` and `false` on `Insert`.
pub fn build_staged_statements(
    engine: Engine,
    schema: Option<&str>,
    table: &str,
    ops: &[StagedOp],
) -> Result<Vec<StagedBoundStatement>, AppError> {
    validate_optional_schema(schema)?;
    validate_ident("table name", table)?;
    let qualified_table = quote_qualified(engine, schema, table);

    let mut out = Vec::with_capacity(ops.len());
    for op in ordered_ops(ops) {
        match op {
            StagedOp::Delete { pk } => {
                validate_pk(pk)?;
                let mut params = Vec::with_capacity(pk.len());
                let where_sql = build_pk_predicate_bound(engine, pk, &mut params);
                out.push(StagedBoundStatement {
                    sql: format!("DELETE FROM {qualified_table} WHERE {where_sql}"),
                    params,
                    expect_one_row: true,
                });
            }
            StagedOp::Update { pk, changes } => {
                validate_pk(pk)?;
                if changes.is_empty() {
                    return Err(AppError::Validation(
                        "UPDATE requires at least one changed column".into(),
                    ));
                }
                let mut params = Vec::with_capacity(changes.len() + pk.len());
                let mut set_parts = Vec::with_capacity(changes.len());
                for (col, val) in changes {
                    validate_ident("column name", col)?;
                    params.push(val.clone());
                    let ph = placeholder(engine, params.len());
                    set_parts.push(format!("{} = {ph}", quote_ident(engine, col)));
                }
                let where_sql = build_pk_predicate_bound(engine, pk, &mut params);
                out.push(StagedBoundStatement {
                    sql: format!(
                        "UPDATE {qualified_table} SET {} WHERE {where_sql}",
                        set_parts.join(", ")
                    ),
                    params,
                    expect_one_row: true,
                });
            }
            StagedOp::Insert { values } => {
                if values.is_empty() {
                    let sql = match engine {
                        Engine::Postgres | Engine::Sqlite => {
                            format!("INSERT INTO {qualified_table} DEFAULT VALUES")
                        }
                        Engine::Mysql => format!("INSERT INTO {qualified_table} () VALUES ()"),
                    };
                    out.push(StagedBoundStatement {
                        sql,
                        params: Vec::new(),
                        expect_one_row: false,
                    });
                } else {
                    let mut cols = Vec::with_capacity(values.len());
                    let mut phs = Vec::with_capacity(values.len());
                    let mut params = Vec::with_capacity(values.len());
                    for (col, val) in values {
                        validate_ident("column name", col)?;
                        cols.push(quote_ident(engine, col));
                        params.push(val.clone());
                        phs.push(placeholder(engine, params.len()));
                    }
                    out.push(StagedBoundStatement {
                        sql: format!(
                            "INSERT INTO {qualified_table} ({}) VALUES ({})",
                            cols.join(", "),
                            phs.join(", ")
                        ),
                        params,
                        expect_one_row: false,
                    });
                }
            }
        }
    }

    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    use crate::types::{CellValue, Engine, StagedOp};

    #[test]
    fn renders_composite_pk_and_bigint_staged_dml_with_null_safe_predicates() {
        let ops = vec![StagedOp::Update {
            pk: vec![
                (
                    "tenant_id".into(),
                    CellValue::Int("9007199254740993".into()),
                ),
                (
                    "slug".into(),
                    CellValue::Text {
                        value: "alpha".into(),
                        truncated: false,
                        byte_len: 5,
                    },
                ),
            ],
            changes: vec![("note".into(), CellValue::Null)],
        }];
        let preview =
            render_staged_preview(Engine::Postgres, Some("public"), "items", &ops).unwrap();
        assert_eq!(
            preview[0],
            r#"UPDATE "public"."items" SET "note" = NULL WHERE "tenant_id" = 9007199254740993 AND "slug" = 'alpha';"#
        );
        let bound =
            build_staged_statements(Engine::Postgres, Some("public"), "items", &ops).unwrap();
        assert!(bound[0].expect_one_row);
        assert_eq!(bound[0].params.len(), 3);
    }

    #[test]
    fn orders_staged_operations_delete_then_update_then_insert_in_preview_and_bound() {
        let ops = vec![
            StagedOp::Insert {
                values: vec![
                    ("id".into(), CellValue::Int("1".into())),
                    ("name".into(), CellValue::text_from_str("recreated")),
                ],
            },
            StagedOp::Update {
                pk: vec![("id".into(), CellValue::Int("2".into()))],
                changes: vec![("name".into(), CellValue::text_from_str("edited"))],
            },
            StagedOp::Delete {
                pk: vec![("id".into(), CellValue::Int("1".into()))],
            },
        ];

        let preview =
            render_staged_preview(Engine::Postgres, Some("public"), "users", &ops).unwrap();
        assert_eq!(
            preview,
            vec![
                r#"DELETE FROM "public"."users" WHERE "id" = 1;"#,
                r#"UPDATE "public"."users" SET "name" = 'edited' WHERE "id" = 2;"#,
                r#"INSERT INTO "public"."users" ("id", "name") VALUES (1, 'recreated');"#,
            ]
        );

        let bound =
            build_staged_statements(Engine::Postgres, Some("public"), "users", &ops).unwrap();
        assert_eq!(bound.len(), 3);
        assert_eq!(
            bound[0].sql,
            r#"DELETE FROM "public"."users" WHERE "id" = $1"#
        );
        assert!(bound[0].expect_one_row);
        assert_eq!(
            bound[1].sql,
            r#"UPDATE "public"."users" SET "name" = $1 WHERE "id" = $2"#
        );
        assert!(bound[1].expect_one_row);
        assert_eq!(
            bound[2].sql,
            r#"INSERT INTO "public"."users" ("id", "name") VALUES ($1, $2)"#
        );
        assert!(!bound[2].expect_one_row);
    }

    #[test]
    fn handles_null_pk_predicates_with_is_null_in_both_preview_and_bound_dml() {
        let ops = vec![StagedOp::Delete {
            pk: vec![
                ("org_id".into(), CellValue::Int("7".into())),
                ("deleted_at".into(), CellValue::Null),
            ],
        }];

        let preview = render_staged_preview(Engine::Postgres, None, "memberships", &ops).unwrap();
        assert_eq!(
            preview[0],
            r#"DELETE FROM "memberships" WHERE "org_id" = 7 AND "deleted_at" IS NULL;"#
        );

        let bound = build_staged_statements(Engine::Postgres, None, "memberships", &ops).unwrap();
        assert_eq!(
            bound[0].sql,
            r#"DELETE FROM "memberships" WHERE "org_id" = $1 AND "deleted_at" IS NULL"#
        );
        assert_eq!(bound[0].params, vec![CellValue::Int("7".into())]);
        assert!(bound[0].expect_one_row);
    }

    #[test]
    fn renders_and_binds_mysql_and_sqlite_placeholders_and_default_inserts() {
        let ops = vec![
            StagedOp::Update {
                pk: vec![("id".into(), CellValue::Int("5".into()))],
                changes: vec![("active".into(), CellValue::Bool(false))],
            },
            StagedOp::Insert { values: vec![] },
        ];

        let my_preview = render_staged_preview(Engine::Mysql, Some("app"), "flags", &ops).unwrap();
        assert_eq!(
            my_preview,
            vec![
                "UPDATE `app`.`flags` SET `active` = FALSE WHERE `id` = 5;",
                "INSERT INTO `app`.`flags` () VALUES ();",
            ]
        );
        let my_bound = build_staged_statements(Engine::Mysql, Some("app"), "flags", &ops).unwrap();
        assert_eq!(
            my_bound[0].sql,
            "UPDATE `app`.`flags` SET `active` = ? WHERE `id` = ?"
        );
        assert_eq!(my_bound[0].params.len(), 2);
        assert_eq!(my_bound[1].sql, "INSERT INTO `app`.`flags` () VALUES ()");
        assert!(!my_bound[1].expect_one_row);

        let sq_preview = render_staged_preview(Engine::Sqlite, None, "flags", &ops).unwrap();
        assert_eq!(sq_preview[1], r#"INSERT INTO "flags" DEFAULT VALUES;"#);
    }

    #[test]
    fn rejects_empty_pk_empty_changes_and_empty_identifiers() {
        assert!(matches!(
            render_staged_preview(
                Engine::Postgres,
                None,
                "users",
                &[StagedOp::Delete { pk: vec![] }]
            ),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            build_staged_statements(
                Engine::Postgres,
                None,
                "users",
                &[StagedOp::Update {
                    pk: vec![],
                    changes: vec![("name".into(), CellValue::Null)],
                }]
            ),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            build_staged_statements(
                Engine::Postgres,
                None,
                "users",
                &[StagedOp::Update {
                    pk: vec![("id".into(), CellValue::Int("1".into()))],
                    changes: vec![],
                }]
            ),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            render_staged_preview(
                Engine::Postgres,
                None,
                "",
                &[StagedOp::Delete {
                    pk: vec![("id".into(), CellValue::Int("1".into()))],
                }]
            ),
            Err(AppError::Validation(_))
        ));
    }
}
