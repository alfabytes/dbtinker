use std::collections::HashSet;

use crate::error::AppError;
use crate::sql::split::split_statements;
use crate::sql::{
    quote_ident, quote_qualified, quote_string_literal, validate_ident, validate_optional_schema,
};
use crate::types::{
    ColumnDef, CreateDatabaseRequest, CreateTableRequest, Engine, TableActionPreview, TableDdlOp,
};

fn trim_non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

fn validate_ascii_token<'a>(label: &str, raw: &'a str) -> Result<&'a str, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(AppError::Validation(format!(
            "{label} must contain only letters, digits, underscores, or hyphens"
        )));
    }
    Ok(trimmed)
}

/// Validates a SQL type or default expression fragment so it cannot smuggle extra statements,
/// trailing semicolons, unterminated quotes/comments, or line comments.
fn validate_expr_fragment<'a>(
    engine: Engine,
    label: &str,
    raw: &'a str,
) -> Result<&'a str, AppError> {
    if raw.contains('\0') {
        return Err(AppError::Validation(format!(
            "{label} must not contain NUL bytes"
        )));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::Validation(format!("{label} must not be empty")));
    }
    if engine == Engine::Mysql
        && (trimmed.contains("/*!") || trimmed.contains("/*M!") || trimmed.contains("/*m!"))
    {
        return Err(AppError::Validation(format!(
            "{label} must not contain MySQL executable comments"
        )));
    }
    let single = split_statements(engine, trimmed);
    if single.len() != 1 || single[0].sql != trimmed {
        return Err(AppError::Validation(format!(
            "{label} must be a single expression without statement separators"
        )));
    }
    let sentinel = format!("{trimmed}; SELECT 1");
    let pair = split_statements(engine, &sentinel);
    if pair.len() != 2 || pair[0].sql != trimmed || pair[1].sql != "SELECT 1" {
        return Err(AppError::Validation(format!(
            "{label} contains an unterminated literal, comment, or invalid syntax"
        )));
    }
    Ok(trimmed)
}

fn normalize_fk_action(label: &str, raw: Option<&str>) -> Result<Option<&'static str>, AppError> {
    let Some(value) = trim_non_empty(raw) else {
        return Ok(None);
    };
    let normalized = value
        .split_ascii_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase();
    match normalized.as_str() {
        "NO ACTION" => Ok(Some("NO ACTION")),
        "RESTRICT" => Ok(Some("RESTRICT")),
        "CASCADE" => Ok(Some("CASCADE")),
        "SET NULL" => Ok(Some("SET NULL")),
        "SET DEFAULT" => Ok(Some("SET DEFAULT")),
        _ => Err(AppError::Validation(format!(
            "unsupported {label} action '{value}'"
        ))),
    }
}

fn validate_comment(comment: &str) -> Result<&str, AppError> {
    if comment.contains('\0') {
        return Err(AppError::Validation(
            "column comment must not contain NUL bytes".into(),
        ));
    }
    Ok(comment)
}

/// Validates MySQL column `EXTRA` DDL clauses (e.g., `AUTO_INCREMENT`,
/// `ON UPDATE CURRENT_TIMESTAMP`, `ON UPDATE CURRENT_TIMESTAMP(6)`).
fn normalize_mysql_extra(raw: Option<&str>) -> Result<Option<String>, AppError> {
    let Some(value) = trim_non_empty(raw) else {
        return Ok(None);
    };
    let upper = value
        .split_ascii_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase();
    let mut parts = Vec::new();
    let mut rest = upper.as_str();
    while !rest.is_empty() {
        if let Some(tail) = rest.strip_prefix("AUTO_INCREMENT") {
            parts.push("AUTO_INCREMENT".to_string());
            rest = tail.trim_start();
        } else if let Some(tail) = rest.strip_prefix("ON UPDATE CURRENT_TIMESTAMP") {
            if let Some(after_paren) = tail.strip_prefix('(') {
                let Some((digits, after_close)) = after_paren.split_once(')') else {
                    return Err(AppError::Validation(format!(
                        "unsupported MySQL column extra '{value}'"
                    )));
                };
                if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                    return Err(AppError::Validation(format!(
                        "unsupported MySQL column extra '{value}'"
                    )));
                }
                parts.push(format!("ON UPDATE CURRENT_TIMESTAMP({digits})"));
                rest = after_close.trim_start();
            } else {
                parts.push("ON UPDATE CURRENT_TIMESTAMP".to_string());
                rest = tail.trim_start();
            }
        } else {
            return Err(AppError::Validation(format!(
                "unsupported MySQL column extra '{value}'"
            )));
        }
    }
    Ok((!parts.is_empty()).then(|| parts.join(" ")))
}

fn format_column_clause(engine: Engine, col: &ColumnDef) -> Result<String, AppError> {
    let name = col.name.trim();
    validate_ident("column name", name)?;
    let data_type = validate_expr_fragment(engine, "column data type", &col.data_type)?;
    let mut sql = format!("{} {}", quote_ident(engine, name), data_type);
    if !col.nullable {
        sql.push_str(" NOT NULL");
    }
    if let Some(default_expr) = trim_non_empty(col.default_expr.as_deref()) {
        let valid = validate_expr_fragment(engine, "column default", default_expr)?;
        sql.push_str(" DEFAULT ");
        sql.push_str(valid);
    }
    if engine == Engine::Mysql {
        if let Some(extra) = normalize_mysql_extra(col.extra.as_deref())? {
            sql.push(' ');
            sql.push_str(&extra);
        }
        if let Some(comment) = trim_non_empty(col.comment.as_deref()) {
            let comment = validate_comment(comment)?;
            sql.push_str(" COMMENT ");
            sql.push_str(&quote_string_literal(engine, comment));
        }
    } else if let Some(comment) = trim_non_empty(col.comment.as_deref()) {
        validate_comment(comment)?;
    }
    Ok(sql)
}

pub fn render_create_database(
    engine: Engine,
    req: &CreateDatabaseRequest,
) -> Result<Vec<String>, AppError> {
    let name = req.name.trim();
    validate_ident("database name", name)?;
    match engine {
        Engine::Sqlite | Engine::Duckdb => Err(AppError::Validation(
            "Embedded file databases cannot use CREATE DATABASE; create a new connection instead".into(),
        )),
        Engine::Redis | Engine::Mongo => Err(AppError::Validation(
            "Redis uses numeric database indexes (db0-db15) rather than CREATE DATABASE".into(),
        )),
        Engine::Postgres => {
            let mut sql = format!("CREATE DATABASE {}", quote_ident(engine, name));
            if let Some(enc) = trim_non_empty(req.encoding.as_deref()) {
                let enc = validate_ascii_token("encoding", enc)?;
                sql.push_str(&format!(
                    " ENCODING {}",
                    quote_string_literal(engine, enc)
                ));
            }
            Ok(vec![sql])
        }
        Engine::Mysql => {
            let mut sql = format!("CREATE DATABASE {}", quote_ident(engine, name));
            if let Some(charset) = trim_non_empty(req.charset.as_deref()) {
                let charset = validate_ascii_token("character set", charset)?;
                sql.push_str(&format!(" CHARACTER SET {charset}"));
            }
            if let Some(collation) = trim_non_empty(req.collation.as_deref()) {
                let collation = validate_ascii_token("collation", collation)?;
                sql.push_str(&format!(" COLLATE {collation}"));
            }
            Ok(vec![sql])
        }
    }
}

pub fn render_drop_database(engine: Engine, name: &str) -> Result<Vec<String>, AppError> {
    let name = name.trim();
    validate_ident("database name", name)?;
    match engine {
        Engine::Sqlite | Engine::Duckdb => Err(AppError::Validation(
            "Embedded file databases cannot be dropped via SQL".into(),
        )),
        Engine::Redis | Engine::Mongo => Err(AppError::Validation(
            "Redis databases cannot be dropped via SQL".into(),
        )),
        Engine::Postgres | Engine::Mysql => {
            Ok(vec![format!("DROP DATABASE {}", quote_ident(engine, name))])
        }
    }
}

pub fn render_create_table(
    engine: Engine,
    req: &CreateTableRequest,
) -> Result<Vec<String>, AppError> {
    validate_optional_schema(req.schema.as_deref())?;
    let table_name = req.name.trim();
    validate_ident("table name", table_name)?;
    if req.columns.is_empty() {
        return Err(AppError::Validation(
            "a table must have at least one column".into(),
        ));
    }

    let mut seen = HashSet::new();
    let mut defs = Vec::with_capacity(req.columns.len() + 1);
    let mut pks = Vec::new();
    let mut pg_comments = Vec::new();

    for col in &req.columns {
        let col_name = col.name.trim();
        validate_ident("column name", col_name)?;
        if !seen.insert(col_name.to_ascii_lowercase()) {
            return Err(AppError::Validation(format!(
                "duplicate column name '{col_name}'"
            )));
        }
        defs.push(format!("  {}", format_column_clause(engine, col)?));
        if col.is_primary_key {
            pks.push(quote_ident(engine, col_name));
        }
        if engine == Engine::Postgres {
            if let Some(comment) = trim_non_empty(col.comment.as_deref()) {
                pg_comments.push((col_name.to_owned(), comment.to_owned()));
            }
        }
    }

    if !pks.is_empty() {
        defs.push(format!("  PRIMARY KEY ({})", pks.join(", ")));
    }

    let qualified = quote_qualified(engine, req.schema.as_deref(), table_name);
    let mut statements = vec![format!("CREATE TABLE {qualified} (\n{}\n)", defs.join(",\n"))];
    for (col_name, comment) in pg_comments {
        statements.push(format!(
            "COMMENT ON COLUMN {}.{} IS {}",
            qualified,
            quote_ident(engine, &col_name),
            quote_string_literal(engine, &comment)
        ));
    }
    Ok(statements)
}

pub fn render_rename_table(
    engine: Engine,
    schema: Option<&str>,
    old_name: &str,
    new_name: &str,
) -> Result<Vec<String>, AppError> {
    validate_optional_schema(schema)?;
    let old_name = old_name.trim();
    let new_name = new_name.trim();
    validate_ident("table name", old_name)?;
    validate_ident("new table name", new_name)?;
    if old_name == new_name {
        return Err(AppError::Validation(
            "new table name must differ from current table name".into(),
        ));
    }
    let old_qualified = quote_qualified(engine, schema, old_name);
    let sql = match engine {
        Engine::Postgres | Engine::Sqlite | Engine::Duckdb => format!(
            "ALTER TABLE {} RENAME TO {}",
            old_qualified,
            quote_ident(engine, new_name)
        ),
        Engine::Mysql => format!(
            "RENAME TABLE {} TO {}",
            old_qualified,
            quote_qualified(engine, schema, new_name)
        ),
        Engine::Redis | Engine::Mongo => {
            return Err(AppError::Validation(
                "SQL table DDL is not supported for Redis connections".into(),
            ))
        }
    };
    Ok(vec![sql])
}

pub fn render_truncate_table(
    engine: Engine,
    schema: Option<&str>,
    table: &str,
) -> Result<Vec<String>, AppError> {
    validate_optional_schema(schema)?;
    let table = table.trim();
    validate_ident("table name", table)?;
    let qualified = quote_qualified(engine, schema, table);
    let sql = match engine {
        Engine::Postgres | Engine::Mysql | Engine::Duckdb => format!("TRUNCATE TABLE {qualified}"),
        Engine::Sqlite => format!("DELETE FROM {qualified}"),
        Engine::Redis | Engine::Mongo => {
            return Err(AppError::Validation(
                "SQL table DDL is not supported for Redis connections".into(),
            ))
        }
    };
    Ok(vec![sql])
}

pub fn render_drop_table(
    engine: Engine,
    schema: Option<&str>,
    table: &str,
) -> Result<Vec<String>, AppError> {
    validate_optional_schema(schema)?;
    let table = table.trim();
    validate_ident("table name", table)?;
    Ok(vec![format!(
        "DROP TABLE {}",
        quote_qualified(engine, schema, table)
    )])
}

pub fn render_table_action(
    engine: Engine,
    action: &TableActionPreview,
) -> Result<Vec<String>, AppError> {
    match action {
        TableActionPreview::Rename {
            schema,
            old_name,
            new_name,
        } => render_rename_table(engine, schema.as_deref(), old_name, new_name),
        TableActionPreview::Truncate { schema, table } => {
            render_truncate_table(engine, schema.as_deref(), table)
        }
        TableActionPreview::Drop { schema, table } => {
            render_drop_table(engine, schema.as_deref(), table)
        }
    }
}

pub fn render_table_ddl(
    engine: Engine,
    schema: Option<&str>,
    table: &str,
    ops: &[TableDdlOp],
) -> Result<Vec<String>, AppError> {
    validate_optional_schema(schema)?;
    let table = table.trim();
    validate_ident("table name", table)?;
    let qualified = quote_qualified(engine, schema, table);
    let mut statements = Vec::new();

    for op in ops {
        match op {
            TableDdlOp::AddColumn { column } => {
                let clause = format_column_clause(engine, column)?;
                statements.push(format!("ALTER TABLE {qualified} ADD COLUMN {clause}"));
                if engine == Engine::Postgres {
                    if let Some(comment) = trim_non_empty(column.comment.as_deref()) {
                        statements.push(format!(
                            "COMMENT ON COLUMN {}.{} IS {}",
                            qualified,
                            quote_ident(engine, column.name.trim()),
                            quote_string_literal(engine, comment)
                        ));
                    }
                }
            }
            TableDdlOp::AlterColumn {
                old_name,
                original,
                column,
            } => {
                let old_name = old_name.trim();
                let new_name = column.name.trim();
                validate_ident("column name", old_name)?;
                validate_ident("new column name", new_name)?;
                let new_type =
                    validate_expr_fragment(engine, "column data type", &column.data_type)?;
                let orig_type = original.data_type.trim();
                let orig_default = trim_non_empty(original.default_expr.as_deref());
                let new_default = trim_non_empty(column.default_expr.as_deref());
                let orig_comment = trim_non_empty(original.comment.as_deref());
                let new_comment = trim_non_empty(column.comment.as_deref());

                match engine {
                    Engine::Postgres | Engine::Duckdb => {
                        let mut target_name = old_name;
                        if old_name != new_name {
                            statements.push(format!(
                                "ALTER TABLE {qualified} RENAME COLUMN {} TO {}",
                                quote_ident(engine, old_name),
                                quote_ident(engine, new_name)
                            ));
                            target_name = new_name;
                        }
                        let col_ident = quote_ident(engine, target_name);
                        if !orig_type.eq_ignore_ascii_case(new_type) {
                            statements.push(format!(
                                "ALTER TABLE {qualified} ALTER COLUMN {col_ident} TYPE {new_type}"
                            ));
                        }
                        if original.nullable != column.nullable {
                            let null_clause = if column.nullable {
                                "DROP NOT NULL"
                            } else {
                                "SET NOT NULL"
                            };
                            statements.push(format!(
                                "ALTER TABLE {qualified} ALTER COLUMN {col_ident} {null_clause}"
                            ));
                        }
                        if orig_default != new_default {
                            if let Some(expr) = new_default {
                                let valid =
                                    validate_expr_fragment(engine, "column default", expr)?;
                                statements.push(format!(
                                    "ALTER TABLE {qualified} ALTER COLUMN {col_ident} SET DEFAULT {valid}"
                                ));
                            } else {
                                statements.push(format!(
                                    "ALTER TABLE {qualified} ALTER COLUMN {col_ident} DROP DEFAULT"
                                ));
                            }
                        }
                        if orig_comment != new_comment {
                            let val = match new_comment {
                                Some(comment) => {
                                    quote_string_literal(engine, validate_comment(comment)?)
                                }
                                None => "NULL".to_string(),
                            };
                            statements.push(format!(
                                "COMMENT ON COLUMN {qualified}.{col_ident} IS {val}"
                            ));
                        }
                    }
                    Engine::Mysql => {
                        let effective_extra = normalize_mysql_extra(
                            column.extra.as_deref().or(original.extra.as_deref()),
                        )?;
                        let orig_extra = normalize_mysql_extra(original.extra.as_deref())?;
                        if old_name == new_name
                            && orig_type.eq_ignore_ascii_case(new_type)
                            && original.nullable == column.nullable
                            && orig_default == new_default
                            && orig_comment == new_comment
                            && orig_extra == effective_extra
                        {
                            continue;
                        }
                        let mut def = format!(
                            "{} {}",
                            new_type,
                            if column.nullable { "NULL" } else { "NOT NULL" }
                        );
                        if let Some(expr) = new_default {
                            let valid = validate_expr_fragment(engine, "column default", expr)?;
                            def.push_str(" DEFAULT ");
                            def.push_str(valid);
                        }
                        if let Some(extra) = effective_extra {
                            def.push(' ');
                            def.push_str(&extra);
                        }
                        if let Some(comment) = new_comment {
                            let comment = validate_comment(comment)?;
                            def.push_str(" COMMENT ");
                            def.push_str(&quote_string_literal(engine, comment));
                        }
                        if old_name != new_name {
                            statements.push(format!(
                                "ALTER TABLE {qualified} CHANGE COLUMN {} {} {def}",
                                quote_ident(engine, old_name),
                                quote_ident(engine, new_name)
                            ));
                        } else {
                            statements.push(format!(
                                "ALTER TABLE {qualified} MODIFY COLUMN {} {def}",
                                quote_ident(engine, old_name)
                            ));
                        }
                    }
                    Engine::Sqlite => {
                        if !orig_type.eq_ignore_ascii_case(new_type)
                            || original.nullable != column.nullable
                            || orig_default != new_default
                            || orig_comment != new_comment
                        {
                            return Err(AppError::Validation(
                                "SQLite only supports renaming existing columns in place; type, nullability, and default changes require recreating the table".into(),
                            ));
                        }
                        if old_name != new_name {
                            statements.push(format!(
                                "ALTER TABLE {qualified} RENAME COLUMN {} TO {}",
                                quote_ident(engine, old_name),
                                quote_ident(engine, new_name)
                            ));
                        }
                    }
                    Engine::Redis | Engine::Mongo => {
                        return Err(AppError::Validation(
                            "SQL table DDL is not supported for Redis connections".into(),
                        ))
                    }
                }
            }
            TableDdlOp::DropColumn { name } => {
                let name = name.trim();
                validate_ident("column name", name)?;
                statements.push(format!(
                    "ALTER TABLE {qualified} DROP COLUMN {}",
                    quote_ident(engine, name)
                ));
            }
            TableDdlOp::AddIndex {
                name,
                columns,
                unique,
            } => {
                let name = name.trim();
                validate_ident("index name", name)?;
                if columns.is_empty() {
                    return Err(AppError::Validation(
                        "index must include at least one column".into(),
                    ));
                }
                let mut quoted_cols = Vec::with_capacity(columns.len());
                for col in columns {
                    let col = col.trim();
                    validate_ident("index column", col)?;
                    quoted_cols.push(quote_ident(engine, col));
                }
                let unique_kw = if *unique { "UNIQUE " } else { "" };
                let sql = match engine {
                    Engine::Sqlite => {
                        let idx = quote_qualified(
                            engine,
                            schema.filter(|s| !s.is_empty() && *s != "main"),
                            name,
                        );
                        format!(
                            "CREATE {unique_kw}INDEX {idx} ON {} ({})",
                            quote_ident(engine, table),
                            quoted_cols.join(", ")
                        )
                    }
                    Engine::Postgres | Engine::Mysql | Engine::Duckdb => format!(
                        "CREATE {unique_kw}INDEX {} ON {qualified} ({})",
                        quote_ident(engine, name),
                        quoted_cols.join(", ")
                    ),
                    Engine::Redis | Engine::Mongo => {
                        return Err(AppError::Validation(
                            "SQL table DDL is not supported for Redis connections".into(),
                        ))
                    }
                };
                statements.push(sql);
            }
            TableDdlOp::DropIndex { name } => {
                let name = name.trim();
                validate_ident("index name", name)?;
                let sql = match engine {
                    Engine::Postgres | Engine::Duckdb => {
                        format!("DROP INDEX {}", quote_qualified(engine, schema, name))
                    }
                    Engine::Sqlite => format!(
                        "DROP INDEX {}",
                        quote_qualified(
                            engine,
                            schema.filter(|s| !s.is_empty() && *s != "main"),
                            name
                        )
                    ),
                    Engine::Mysql => format!(
                        "DROP INDEX {} ON {qualified}",
                        quote_ident(engine, name)
                    ),
                    Engine::Redis | Engine::Mongo => {
                        return Err(AppError::Validation(
                            "SQL table DDL is not supported for Redis connections".into(),
                        ))
                    }
                };
                statements.push(sql);
            }
            TableDdlOp::AddForeignKey {
                name,
                columns,
                referenced_schema,
                referenced_table,
                referenced_columns,
                on_delete,
                on_update,
            } => {
                if engine == Engine::Sqlite {
                    return Err(AppError::Validation(
                        "SQLite does not support adding foreign keys after table creation".into(),
                    ));
                }
                let name = name.trim();
                let ref_table = referenced_table.trim();
                validate_ident("constraint name", name)?;
                validate_optional_schema(referenced_schema.as_deref())?;
                validate_ident("referenced table", ref_table)?;
                if columns.is_empty() || columns.len() != referenced_columns.len() {
                    return Err(AppError::Validation(
                        "foreign key columns and referenced columns must be non-empty and match in count".into(),
                    ));
                }
                let mut local_cols = Vec::with_capacity(columns.len());
                for col in columns {
                    let col = col.trim();
                    validate_ident("foreign key column", col)?;
                    local_cols.push(quote_ident(engine, col));
                }
                let mut ref_cols = Vec::with_capacity(referenced_columns.len());
                for col in referenced_columns {
                    let col = col.trim();
                    validate_ident("referenced column", col)?;
                    ref_cols.push(quote_ident(engine, col));
                }
                let ref_qualified =
                    quote_qualified(engine, referenced_schema.as_deref(), ref_table);
                let mut sql = format!(
                    "ALTER TABLE {qualified} ADD CONSTRAINT {} FOREIGN KEY ({}) REFERENCES {ref_qualified} ({})",
                    quote_ident(engine, name),
                    local_cols.join(", "),
                    ref_cols.join(", ")
                );
                if let Some(action) = normalize_fk_action("ON DELETE", on_delete.as_deref())? {
                    sql.push_str(&format!(" ON DELETE {action}"));
                }
                if let Some(action) = normalize_fk_action("ON UPDATE", on_update.as_deref())? {
                    sql.push_str(&format!(" ON UPDATE {action}"));
                }
                statements.push(sql);
            }
            TableDdlOp::DropForeignKey { name } => {
                let name = name.trim();
                validate_ident("constraint name", name)?;
                match engine {
                    Engine::Postgres | Engine::Duckdb => statements.push(format!(
                        "ALTER TABLE {qualified} DROP CONSTRAINT {}",
                        quote_ident(engine, name)
                    )),
                    Engine::Mysql => statements.push(format!(
                        "ALTER TABLE {qualified} DROP FOREIGN KEY {}",
                        quote_ident(engine, name)
                    )),
                    Engine::Sqlite => {
                        return Err(AppError::Validation(
                            "SQLite does not support dropping foreign keys after table creation"
                                .into(),
                        ))
                    }
                    Engine::Redis | Engine::Mongo => {
                        return Err(AppError::Validation(
                            "SQL table DDL is not supported for Redis connections".into(),
                        ))
                    }
                }
            }
        }
    }

    Ok(statements)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn col(name: &str, data_type: &str, nullable: bool) -> ColumnDef {
        ColumnDef {
            name: name.into(),
            data_type: data_type.into(),
            nullable,
            default_expr: None,
            is_primary_key: false,
            comment: None,
            extra: None,
        }
    }

    #[test]
    fn renders_create_and_drop_database_per_dialect() {
        let req = CreateDatabaseRequest {
            name: "app_db".into(),
            encoding: Some("UTF8".into()),
            charset: Some("utf8mb4".into()),
            collation: Some("utf8mb4_unicode_ci".into()),
        };
        assert_eq!(
            render_create_database(Engine::Postgres, &req).unwrap(),
            vec![r#"CREATE DATABASE "app_db" ENCODING 'UTF8'"#]
        );
        assert_eq!(
            render_create_database(Engine::Mysql, &req).unwrap(),
            vec!["CREATE DATABASE `app_db` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"]
        );
        assert!(matches!(
            render_create_database(Engine::Sqlite, &req),
            Err(AppError::Validation(_))
        ));

        assert_eq!(
            render_drop_database(Engine::Postgres, "app_db").unwrap(),
            vec![r#"DROP DATABASE "app_db""#]
        );
        assert_eq!(
            render_drop_database(Engine::Mysql, "app_db").unwrap(),
            vec!["DROP DATABASE `app_db`"]
        );
        assert!(matches!(
            render_drop_database(Engine::Sqlite, "app_db"),
            Err(AppError::Validation(_))
        ));
    }

    #[test]
    fn renders_create_rename_truncate_drop_table_per_dialect() {
        let mut id = col("id", "bigint", false);
        id.is_primary_key = true;
        let mut email = col("email", "text", false);
        email.default_expr = Some("''".into());
        email.comment = Some("user's email".into());

        let req = CreateTableRequest {
            schema: Some("public".into()),
            name: "users".into(),
            columns: vec![id, email],
        };
        let pg = render_create_table(Engine::Postgres, &req).unwrap();
        assert_eq!(pg.len(), 2);
        assert!(pg[0].contains(r#"CREATE TABLE "public"."users""#));
        assert!(pg[0].contains(r#""id" bigint NOT NULL"#));
        assert!(pg[0].contains(r#"PRIMARY KEY ("id")"#));
        assert_eq!(
            pg[1],
            r#"COMMENT ON COLUMN "public"."users"."email" IS 'user''s email'"#
        );

        let my = render_create_table(Engine::Mysql, &req).unwrap();
        assert_eq!(my.len(), 1);
        assert!(my[0].contains("COMMENT 'user''s email'"));

        assert_eq!(
            render_rename_table(Engine::Postgres, Some("public"), "users", "accounts").unwrap(),
            vec![r#"ALTER TABLE "public"."users" RENAME TO "accounts""#]
        );
        assert_eq!(
            render_rename_table(Engine::Mysql, Some("app"), "users", "accounts").unwrap(),
            vec!["RENAME TABLE `app`.`users` TO `app`.`accounts`"]
        );
        assert_eq!(
            render_truncate_table(Engine::Postgres, Some("public"), "users").unwrap(),
            vec![r#"TRUNCATE TABLE "public"."users""#]
        );
        assert_eq!(
            render_truncate_table(Engine::Sqlite, None, "users").unwrap(),
            vec![r#"DELETE FROM "users""#]
        );
        assert_eq!(
            render_drop_table(Engine::Mysql, Some("app"), "users").unwrap(),
            vec!["DROP TABLE `app`.`users`"]
        );
    }

    #[test]
    fn renders_table_ddl_ops_and_enforces_sqlite_and_injection_guards() {
        let orig = col("status", "text", true);
        let mut next = col("state", "varchar(32)", false);
        next.default_expr = Some("'open'".into());
        next.comment = Some("order state".into());

        let ops = vec![
            TableDdlOp::AddColumn {
                column: col("notes", "text", true),
            },
            TableDdlOp::AlterColumn {
                old_name: "status".into(),
                original: orig.clone(),
                column: next.clone(),
            },
            TableDdlOp::DropColumn {
                name: "legacy".into(),
            },
            TableDdlOp::AddIndex {
                name: "idx_state".into(),
                columns: vec!["state".into()],
                unique: true,
            },
            TableDdlOp::DropIndex {
                name: "idx_old".into(),
            },
            TableDdlOp::AddForeignKey {
                name: "fk_user".into(),
                columns: vec!["user_id".into()],
                referenced_schema: Some("public".into()),
                referenced_table: "users".into(),
                referenced_columns: vec!["id".into()],
                on_delete: Some("cascade".into()),
                on_update: Some("no action".into()),
            },
            TableDdlOp::DropForeignKey {
                name: "fk_old".into(),
            },
        ];

        let pg = render_table_ddl(Engine::Postgres, Some("public"), "orders", &ops).unwrap();
        assert_eq!(
            pg,
            vec![
                r#"ALTER TABLE "public"."orders" ADD COLUMN "notes" text"#,
                r#"ALTER TABLE "public"."orders" RENAME COLUMN "status" TO "state""#,
                r#"ALTER TABLE "public"."orders" ALTER COLUMN "state" TYPE varchar(32)"#,
                r#"ALTER TABLE "public"."orders" ALTER COLUMN "state" SET NOT NULL"#,
                r#"ALTER TABLE "public"."orders" ALTER COLUMN "state" SET DEFAULT 'open'"#,
                r#"COMMENT ON COLUMN "public"."orders"."state" IS 'order state'"#,
                r#"ALTER TABLE "public"."orders" DROP COLUMN "legacy""#,
                r#"CREATE UNIQUE INDEX "idx_state" ON "public"."orders" ("state")"#,
                r#"DROP INDEX "public"."idx_old""#,
                r#"ALTER TABLE "public"."orders" ADD CONSTRAINT "fk_user" FOREIGN KEY ("user_id") REFERENCES "public"."users" ("id") ON DELETE CASCADE ON UPDATE NO ACTION"#,
                r#"ALTER TABLE "public"."orders" DROP CONSTRAINT "fk_old""#,
            ]
        );

        let my = render_table_ddl(Engine::Mysql, Some("app"), "orders", &ops).unwrap();
        assert!(my.contains(&"ALTER TABLE `app`.`orders` CHANGE COLUMN `status` `state` varchar(32) NOT NULL DEFAULT 'open' COMMENT 'order state'".to_string()));
        assert!(my.contains(&"DROP INDEX `idx_old` ON `app`.`orders`".to_string()));
        assert!(my.contains(&"ALTER TABLE `app`.`orders` DROP FOREIGN KEY `fk_old`".to_string()));

        // SQLite allows rename column + add/drop column + add/drop index, rejects type change & FKs
        let sqlite_ok = render_table_ddl(
            Engine::Sqlite,
            Some("main"),
            "orders",
            &[
                TableDdlOp::AlterColumn {
                    old_name: "status".into(),
                    original: orig.clone(),
                    column: col("state", "text", true),
                },
                TableDdlOp::AddIndex {
                    name: "idx_state".into(),
                    columns: vec!["state".into()],
                    unique: false,
                },
                TableDdlOp::DropIndex {
                    name: "idx_old".into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(
            sqlite_ok,
            vec![
                r#"ALTER TABLE "main"."orders" RENAME COLUMN "status" TO "state""#,
                r#"CREATE INDEX "idx_state" ON "orders" ("state")"#,
                r#"DROP INDEX "idx_old""#,
            ]
        );
        assert!(matches!(
            render_table_ddl(
                Engine::Sqlite,
                None,
                "orders",
                &[TableDdlOp::AlterColumn {
                    old_name: "status".into(),
                    original: orig,
                    column: next,
                }]
            ),
            Err(AppError::Validation(_))
        ));
        assert!(matches!(
            render_table_ddl(
                Engine::Sqlite,
                None,
                "orders",
                &[TableDdlOp::DropForeignKey {
                    name: "fk_old".into()
                }]
            ),
            Err(AppError::Validation(_))
        ));

        // Semicolon / comment smuggling in type or default expression is rejected
        for bad in [
            "text; DROP TABLE users",
            "text;",
            "text -- comment",
            "'unterminated",
        ] {
            let mut bad_col = col("x", bad, true);
            assert!(
                render_table_ddl(
                    Engine::Postgres,
                    None,
                    "orders",
                    &[TableDdlOp::AddColumn {
                        column: bad_col.clone()
                    }]
                )
                .is_err(),
                "expected rejection for data_type: {bad}"
            );
            bad_col.data_type = "text".into();
            bad_col.default_expr = Some(bad.into());
            assert!(
                render_table_ddl(
                    Engine::Postgres,
                    None,
                    "orders",
                    &[TableDdlOp::AddColumn { column: bad_col }]
                )
                .is_err(),
                "expected rejection for default_expr: {bad}"
            );
        }

        // Invalid FK action is rejected
        assert!(render_table_ddl(
            Engine::Postgres,
            None,
            "orders",
            &[TableDdlOp::AddForeignKey {
                name: "fk_bad".into(),
                columns: vec!["u".into()],
                referenced_schema: None,
                referenced_table: "users".into(),
                referenced_columns: vec!["id".into()],
                on_delete: Some("CASCADE; DROP TABLE users".into()),
                on_update: None,
            }]
        )
        .is_err());
    }
}
