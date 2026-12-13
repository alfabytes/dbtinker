pub mod ddl;
pub mod dml;
pub mod split;

use crate::error::AppError;
use crate::types::{CellValue, Engine, FilterCondition, FilterOperator, TablePageRequest};

pub(crate) const MIN_PAGE_SIZE: u64 = 1;
pub(crate) const MAX_PAGE_SIZE: u64 = 1_000;

/// SQL statement paired with ordered bound parameters matching its dialect placeholders.
#[derive(Debug, Clone, PartialEq)]
pub struct ParameterizedQuery {
    pub sql: String,
    pub params: Vec<CellValue>,
}

/// Quotes a single SQL identifier (`"` doubled on Postgres/SQLite, `` ` `` doubled on MySQL).
pub fn quote_ident(engine: Engine, ident: &str) -> String {
    match engine {
        Engine::Postgres | Engine::Sqlite | Engine::Redis | Engine::Mongo | Engine::Duckdb => {
            format!("\"{}\"", ident.replace('"', "\"\""))
        }
        Engine::Mysql => format!("`{}`", ident.replace('`', "``")),
    }
}

/// Quotes an optionally schema-qualified object name (`"schema"."name"` or `` `schema`.`name` ``).
pub fn quote_qualified(engine: Engine, schema: Option<&str>, name: &str) -> String {
    match schema.filter(|s| !s.is_empty()) {
        Some(s) => format!("{}.{}", quote_ident(engine, s), quote_ident(engine, name)),
        None => quote_ident(engine, name),
    }
}

pub(crate) fn placeholder(engine: Engine, one_based_index: usize) -> String {
    match engine {
        Engine::Postgres => format!("${one_based_index}"),
        Engine::Mysql | Engine::Sqlite | Engine::Redis | Engine::Mongo | Engine::Duckdb => "?".to_string(),
    }
}

pub(crate) fn validate_ident(label: &str, ident: &str) -> Result<(), AppError> {
    if ident.is_empty() {
        return Err(AppError::Validation(format!("{label} must not be empty")));
    }
    if ident.contains('\0') {
        return Err(AppError::Validation(format!(
            "{label} must not contain NUL bytes"
        )));
    }
    Ok(())
}

pub(crate) fn validate_optional_schema(schema: Option<&str>) -> Result<(), AppError> {
    if let Some(s) = schema {
        if s.contains('\0') {
            return Err(AppError::Validation(
                "schema name must not contain NUL bytes".into(),
            ));
        }
    }
    Ok(())
}

pub(crate) fn is_safe_numeric_literal(s: &str) -> bool {
    let rest = s
        .strip_prefix('-')
        .or_else(|| s.strip_prefix('+'))
        .unwrap_or(s);
    if rest.is_empty() {
        return false;
    }

    let (mantissa, exponent) = match rest.find(['e', 'E']) {
        Some(idx) => (&rest[..idx], Some(&rest[idx + 1..])),
        None => (rest, None),
    };

    let valid_mantissa = match mantissa.split_once('.') {
        Some((int_part, frac_part)) => {
            (!int_part.is_empty() || !frac_part.is_empty())
                && int_part.bytes().all(|b| b.is_ascii_digit())
                && frac_part.bytes().all(|b| b.is_ascii_digit())
        }
        None => !mantissa.is_empty() && mantissa.bytes().all(|b| b.is_ascii_digit()),
    };
    if !valid_mantissa {
        return false;
    }

    if let Some(exp) = exponent {
        let exp_digits = exp
            .strip_prefix('-')
            .or_else(|| exp.strip_prefix('+'))
            .unwrap_or(exp);
        if exp_digits.is_empty() || !exp_digits.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }

    true
}

pub(crate) fn quote_string_literal(engine: Engine, s: &str) -> String {
    match engine {
        Engine::Sqlite if s.contains('\0') => {
            let parts: Vec<String> = s
                .split('\0')
                .map(|part| format!("'{}'", part.replace('\'', "''")))
                .collect();
            format!("({})", parts.join(" || char(0) || "))
        }
        Engine::Postgres | Engine::Sqlite | Engine::Redis | Engine::Mongo | Engine::Duckdb => format!("'{}'", s.replace('\'', "''")),
        Engine::Mysql => {
            let mut out = String::with_capacity(s.len() + 2);
            out.push('\'');
            for ch in s.chars() {
                match ch {
                    '\'' => out.push_str("''"),
                    '\\' => out.push_str("\\\\"),
                    '\0' => out.push_str("\\0"),
                    other => out.push(other),
                }
            }
            out.push('\'');
            out
        }
    }
}

/// Formats a `CellValue` as a dialect-safe SQL literal for `Preview SQL` and `SQL INSERT` export.
pub fn format_sql_literal(engine: Engine, val: &CellValue) -> String {
    match val {
        CellValue::Null => "NULL".to_string(),
        CellValue::Bool(b) => match engine {
            Engine::Postgres | Engine::Mysql | Engine::Redis | Engine::Mongo | Engine::Duckdb => {
                if *b {
                    "TRUE".to_string()
                } else {
                    "FALSE".to_string()
                }
            }
            Engine::Sqlite => {
                if *b {
                    "1".to_string()
                } else {
                    "0".to_string()
                }
            }
        },
        CellValue::Int(s) | CellValue::Decimal(s) => {
            if is_safe_numeric_literal(s) {
                s.clone()
            } else {
                quote_string_literal(engine, s)
            }
        }
        CellValue::Float(f) => {
            if f.is_finite() {
                f.to_string()
            } else {
                match engine {
                    Engine::Postgres => quote_string_literal(engine, &f.to_string()),
                    Engine::Mysql | Engine::Sqlite | Engine::Redis | Engine::Mongo | Engine::Duckdb => "NULL".to_string(),
                }
            }
        }
        CellValue::Text { value, .. }
        | CellValue::Json { value, .. }
        | CellValue::Temporal(value) => quote_string_literal(engine, value),
        CellValue::Binary { preview_hex, .. } => {
            if preview_hex.len().is_multiple_of(2)
                && preview_hex.bytes().all(|b| b.is_ascii_hexdigit())
            {
                match engine {
                    Engine::Postgres => format!("'\\x{preview_hex}'"),
                    Engine::Mysql | Engine::Sqlite | Engine::Redis | Engine::Mongo | Engine::Duckdb => format!("X'{preview_hex}'"),
                }
            } else {
                quote_string_literal(engine, preview_hex)
            }
        }
    }
}

fn clean_raw_where(raw: &str) -> Result<Option<String>, AppError> {
    if raw.contains('\0') {
        return Err(AppError::Validation(
            "raw WHERE clause must not contain NUL bytes".into(),
        ));
    }
    let mut cleaned = raw.trim();
    while let Some(without_semi) = cleaned.strip_suffix(';') {
        cleaned = without_semi.trim_end();
    }
    if cleaned.is_empty() {
        return Ok(None);
    }
    if cleaned.eq_ignore_ascii_case("where") {
        return Err(AppError::Validation(
            "raw WHERE clause is incomplete".into(),
        ));
    }
    if cleaned.len() > 5
        && cleaned.as_bytes()[..5].eq_ignore_ascii_case(b"where")
        && (cleaned.as_bytes()[5].is_ascii_whitespace() || cleaned.as_bytes()[5] == b'(')
    {
        cleaned = cleaned[5..].trim_start();
    }
    if cleaned.is_empty() {
        return Ok(None);
    }
    Ok(Some(cleaned.to_string()))
}

fn build_where_clause(
    engine: Engine,
    filters: &[FilterCondition],
    raw_where: Option<&str>,
) -> Result<(Option<String>, Vec<CellValue>), AppError> {
    let mut clauses = Vec::new();
    let mut params = Vec::new();

    for cond in filters {
        validate_ident("filter column", &cond.column)?;
        let col = quote_ident(engine, &cond.column);

        match cond.op {
            FilterOperator::IsNull => clauses.push(format!("{col} IS NULL")),
            FilterOperator::IsNotNull => clauses.push(format!("{col} IS NOT NULL")),
            FilterOperator::BinaryEq => {
                let hex = cond
                    .value
                    .as_ref()
                    .filter(|hex| {
                        hex.len().is_multiple_of(2)
                            && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
                    })
                    .ok_or_else(|| {
                        AppError::Validation(
                            "binary filter requires complete hexadecimal bytes".into(),
                        )
                    })?;
                params.push(CellValue::Binary {
                    byte_len: hex.len() / 2,
                    preview_hex: hex.clone(),
                });
                let ph = placeholder(engine, params.len());
                clauses.push(format!("{col} = {ph}"));
            }
            FilterOperator::In => {
                let raw = cond
                    .value
                    .as_deref()
                    .ok_or_else(|| AppError::Validation("IN filter requires a value".into()))?;
                let items: Vec<&str> = raw
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .collect();
                if items.is_empty() {
                    return Err(AppError::Validation(
                        "IN filter requires at least one non-empty value".into(),
                    ));
                }
                let mut phs = Vec::with_capacity(items.len());
                for item in items {
                    params.push(CellValue::Text {
                        value: item.to_string(),
                        truncated: false,
                        byte_len: item.len(),
                    });
                    phs.push(placeholder(engine, params.len()));
                }
                clauses.push(format!("{col} IN ({})", phs.join(", ")));
            }
            FilterOperator::Eq
            | FilterOperator::Neq
            | FilterOperator::Gt
            | FilterOperator::Gte
            | FilterOperator::Lt
            | FilterOperator::Lte
            | FilterOperator::Like
            | FilterOperator::ILike => {
                let val = cond.value.as_ref().ok_or_else(|| {
                    AppError::Validation(format!("filter operator {:?} requires a value", cond.op))
                })?;
                let op_sql = match cond.op {
                    FilterOperator::Eq => "=",
                    FilterOperator::Neq => "!=",
                    FilterOperator::Gt => ">",
                    FilterOperator::Gte => ">=",
                    FilterOperator::Lt => "<",
                    FilterOperator::Lte => "<=",
                    FilterOperator::Like => "LIKE",
                    FilterOperator::ILike => match engine {
                        Engine::Postgres => "ILIKE",
                        Engine::Mysql | Engine::Sqlite | Engine::Redis | Engine::Mongo => "LIKE",
                        Engine::Duckdb => "ILIKE",
                    },
                    FilterOperator::IsNull
                    | FilterOperator::IsNotNull
                    | FilterOperator::In
                    | FilterOperator::BinaryEq => unreachable!(),
                };
                params.push(CellValue::Text {
                    value: val.clone(),
                    truncated: false,
                    byte_len: val.len(),
                });
                let ph = placeholder(engine, params.len());
                clauses.push(format!("{col} {op_sql} {ph}"));
            }
        }
    }

    if let Some(raw) = raw_where {
        if let Some(expr) = clean_raw_where(raw)? {
            let has_line_comment =
                expr.contains("--") || (engine == Engine::Mysql && expr.contains('#'));
            if has_line_comment {
                clauses.push(format!("({expr}\n)"));
            } else if !clauses.is_empty() {
                clauses.push(format!("({expr})"));
            } else {
                clauses.push(expr);
            }
        }
    }

    if clauses.is_empty() {
        Ok((None, params))
    } else {
        Ok((Some(clauses.join(" AND ")), params))
    }
}

/// Builds a parameterized `SELECT *` page query with dialect-quoted identifiers, bound filters,
/// multi-column `ORDER BY`, and clamped `LIMIT` (`1..=1000`) / `OFFSET`.
pub fn build_table_select(
    engine: Engine,
    req: &TablePageRequest,
) -> Result<ParameterizedQuery, AppError> {
    validate_optional_schema(req.schema.as_deref())?;
    validate_ident("table name", &req.table)?;
    for sort in &req.sorts {
        validate_ident("sort column", &sort.column)?;
    }

    let table_sql = quote_qualified(engine, req.schema.as_deref(), &req.table);
    let (where_clause, params) =
        build_where_clause(engine, &req.filters, req.raw_where.as_deref())?;

    let mut sql = format!("SELECT * FROM {table_sql}");
    if let Some(where_sql) = where_clause {
        sql.push_str(" WHERE ");
        sql.push_str(&where_sql);
    }

    if !req.sorts.is_empty() {
        let order_parts: Vec<String> = req
            .sorts
            .iter()
            .map(|s| {
                format!(
                    "{} {}",
                    quote_ident(engine, &s.column),
                    if s.desc { "DESC" } else { "ASC" }
                )
            })
            .collect();
        sql.push_str(" ORDER BY ");
        sql.push_str(&order_parts.join(", "));
    }

    let page_size = req.page_size.clamp(MIN_PAGE_SIZE, MAX_PAGE_SIZE);
    let offset = req.page.max(1).saturating_sub(1).saturating_mul(page_size);
    sql.push_str(&format!(" LIMIT {page_size} OFFSET {offset}"));

    Ok(ParameterizedQuery { sql, params })
}

/// Renders a `TablePageRequest` as a readable SQL string for the query log,
/// substituting bound parameters outside quoted strings/identifiers.
pub fn render_table_select_for_log(engine: Engine, req: &TablePageRequest) -> String {
    let Ok(query) = build_table_select(engine, req) else {
        return format!(
            "SELECT * FROM {}",
            quote_qualified(engine, req.schema.as_deref(), &req.table)
        );
    };
    if query.params.is_empty() {
        return query.sql;
    }
    let bytes = query.sql.as_bytes();
    let mut out = String::with_capacity(query.sql.len() + 32);
    let mut i = 0;
    let mut q_idx = 0usize;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        if let Some(q) = quote {
            out.push(b as char);
            i += 1;
            if b == q {
                if i < bytes.len() && bytes[i] == q {
                    out.push(bytes[i] as char);
                    i += 1;
                } else {
                    quote = None;
                }
            } else if q == b'\'' && engine == Engine::Mysql && b == b'\\' && i < bytes.len() {
                out.push(bytes[i] as char);
                i += 1;
            }
            continue;
        }
        if matches!(b, b'\'' | b'"' | b'`') {
            quote = Some(b);
            out.push(b as char);
            i += 1;
            continue;
        }
        if engine == Engine::Postgres && b == b'$' {
            let start = i + 1;
            let mut end = start;
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            if end > start {
                if let Ok(one_based) = query.sql[start..end].parse::<usize>() {
                    if let Some(val) = one_based.checked_sub(1).and_then(|idx| query.params.get(idx)) {
                        out.push_str(&format_sql_literal(engine, val));
                        i = end;
                        continue;
                    }
                }
            }
        } else if engine != Engine::Postgres && b == b'?' {
            if let Some(val) = query.params.get(q_idx) {
                q_idx += 1;
                out.push_str(&format_sql_literal(engine, val));
                i += 1;
                continue;
            }
        }
        let ch = query.sql[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

/// Builds a parameterized `SELECT COUNT(*)` query matching the exact `WHERE` filters of `req`
/// (without `ORDER BY` or `LIMIT`/`OFFSET` so PostgreSQL aggregate semantics succeed).
pub fn build_table_count(
    engine: Engine,
    req: &TablePageRequest,
) -> Result<ParameterizedQuery, AppError> {
    validate_optional_schema(req.schema.as_deref())?;
    validate_ident("table name", &req.table)?;

    let table_sql = quote_qualified(engine, req.schema.as_deref(), &req.table);
    let (where_clause, params) =
        build_where_clause(engine, &req.filters, req.raw_where.as_deref())?;

    let mut sql = format!("SELECT COUNT(*) FROM {table_sql}");
    if let Some(where_sql) = where_clause {
        sql.push_str(" WHERE ");
        sql.push_str(&where_sql);
    }

    Ok(ParameterizedQuery { sql, params })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    use crate::types::{
        CellValue, Engine, FilterCondition, FilterOperator, SortSpec, TablePageRequest,
    };

    #[test]
    fn quotes_tricky_identifiers_and_parameterizes_filters_per_dialect() {
        assert_eq!(
            quote_ident(Engine::Postgres, r#"user"name"#),
            r#""user""name""#
        );
        assert_eq!(quote_ident(Engine::Mysql, "order`s"), "`order``s`");
        assert_eq!(quote_ident(Engine::Sqlite, "order"), r#""order""#);

        let q = build_table_select(
            Engine::Postgres,
            &TablePageRequest {
                schema: Some("public".into()),
                table: "order".into(),
                filters: vec![FilterCondition {
                    column: "email".into(),
                    op: FilterOperator::Eq,
                    value: Some("a' OR '1'='1".into()),
                }],
                raw_where: None,
                sorts: vec![SortSpec {
                    column: "id".into(),
                    desc: true,
                }],
                page: 1,
                page_size: 100,
            },
        )
        .unwrap();
        assert!(q.sql.contains(
            r#"FROM "public"."order" WHERE "email" = $1 ORDER BY "id" DESC LIMIT 100 OFFSET 0"#
        ));
        assert_eq!(
            q.params,
            vec![CellValue::Text {
                value: "a' OR '1'='1".into(),
                truncated: false,
                byte_len: 12,
            }]
        );
    }

    #[test]
    fn quotes_qualified_names_with_and_without_schema_across_dialects() {
        assert_eq!(
            quote_qualified(Engine::Postgres, Some("my.schema"), "user table"),
            r#""my.schema"."user table""#
        );
        assert_eq!(
            quote_qualified(Engine::Mysql, Some("app`db"), "select"),
            "`app``db`.`select`"
        );
        assert_eq!(quote_qualified(Engine::Sqlite, None, "items"), r#""items""#);
        assert_eq!(
            quote_qualified(Engine::Sqlite, Some(""), "items"),
            r#""items""#
        );
    }

    #[test]
    fn maps_filter_operators_and_splits_in_values_per_dialect() {
        let req = TablePageRequest {
            schema: None,
            table: "users".into(),
            filters: vec![
                FilterCondition {
                    column: "name".into(),
                    op: FilterOperator::ILike,
                    value: Some("%ali%".into()),
                },
                FilterCondition {
                    column: "role".into(),
                    op: FilterOperator::In,
                    value: Some("admin, editor, viewer".into()),
                },
                FilterCondition {
                    column: "deleted_at".into(),
                    op: FilterOperator::IsNull,
                    value: None,
                },
                FilterCondition {
                    column: "verified_at".into(),
                    op: FilterOperator::IsNotNull,
                    value: Some("ignored".into()),
                },
            ],
            raw_where: None,
            sorts: vec![],
            page: 1,
            page_size: 50,
        };

        let pg = build_table_select(Engine::Postgres, &req).unwrap();
        assert_eq!(
            pg.sql,
            r#"SELECT * FROM "users" WHERE "name" ILIKE $1 AND "role" IN ($2, $3, $4) AND "deleted_at" IS NULL AND "verified_at" IS NOT NULL LIMIT 50 OFFSET 0"#
        );
        assert_eq!(pg.params.len(), 4);

        let my = build_table_select(Engine::Mysql, &req).unwrap();
        assert_eq!(
            my.sql,
            "SELECT * FROM `users` WHERE `name` LIKE ? AND `role` IN (?, ?, ?) AND `deleted_at` IS NULL AND `verified_at` IS NOT NULL LIMIT 50 OFFSET 0"
        );
        assert_eq!(my.params.len(), 4);

        let sq = build_table_select(Engine::Sqlite, &req).unwrap();
        assert_eq!(
            sq.sql,
            r#"SELECT * FROM "users" WHERE "name" LIKE ? AND "role" IN (?, ?, ?) AND "deleted_at" IS NULL AND "verified_at" IS NOT NULL LIMIT 50 OFFSET 0"#
        );
        assert_eq!(sq.params.len(), 4);
    }

    #[test]
    fn clamps_page_size_and_builds_matching_count_query_without_order_by() {
        let low = build_table_select(
            Engine::Postgres,
            &TablePageRequest {
                schema: Some("public".into()),
                table: "events".into(),
                filters: vec![],
                raw_where: None,
                sorts: vec![],
                page: 0,
                page_size: 0,
            },
        )
        .unwrap();
        assert_eq!(
            low.sql,
            r#"SELECT * FROM "public"."events" LIMIT 1 OFFSET 0"#
        );

        let high_req = TablePageRequest {
            schema: Some("public".into()),
            table: "events".into(),
            filters: vec![FilterCondition {
                column: "score".into(),
                op: FilterOperator::Gte,
                value: Some("10".into()),
            }],
            raw_where: None,
            sorts: vec![
                SortSpec {
                    column: "score".into(),
                    desc: true,
                },
                SortSpec {
                    column: "id".into(),
                    desc: false,
                },
            ],
            page: 3,
            page_size: 5_000,
        };
        let high = build_table_select(Engine::Postgres, &high_req).unwrap();
        assert_eq!(
            high.sql,
            r#"SELECT * FROM "public"."events" WHERE "score" >= $1 ORDER BY "score" DESC, "id" ASC LIMIT 1000 OFFSET 2000"#
        );

        let count = build_table_count(Engine::Postgres, &high_req).unwrap();
        assert_eq!(
            count.sql,
            r#"SELECT COUNT(*) FROM "public"."events" WHERE "score" >= $1"#
        );
        assert_eq!(count.params, high.params);
    }

    #[test]
    fn combines_structured_filters_and_raw_where_and_validates_bad_inputs() {
        let combined = build_table_select(
            Engine::Postgres,
            &TablePageRequest {
                schema: None,
                table: "orders".into(),
                filters: vec![FilterCondition {
                    column: "tenant_id".into(),
                    op: FilterOperator::Eq,
                    value: Some("42".into()),
                }],
                raw_where: Some("WHERE status = 'open' OR priority > 3;".into()),
                sorts: vec![],
                page: 1,
                page_size: 100,
            },
        )
        .unwrap();
        assert_eq!(
            combined.sql,
            r#"SELECT * FROM "orders" WHERE "tenant_id" = $1 AND (status = 'open' OR priority > 3) LIMIT 100 OFFSET 0"#
        );

        assert!(matches!(
            build_table_select(
                Engine::Postgres,
                &TablePageRequest {
                    schema: None,
                    table: "".into(),
                    filters: vec![],
                    raw_where: None,
                    sorts: vec![],
                    page: 1,
                    page_size: 100,
                }
            ),
            Err(AppError::Validation(_))
        ));

        assert!(matches!(
            build_table_select(
                Engine::Postgres,
                &TablePageRequest {
                    schema: None,
                    table: "orders".into(),
                    filters: vec![FilterCondition {
                        column: "status".into(),
                        op: FilterOperator::Eq,
                        value: None,
                    }],
                    raw_where: None,
                    sorts: vec![],
                    page: 1,
                    page_size: 100,
                }
            ),
            Err(AppError::Validation(_))
        ));

        assert!(matches!(
            build_table_select(
                Engine::Postgres,
                &TablePageRequest {
                    schema: None,
                    table: "orders".into(),
                    filters: vec![FilterCondition {
                        column: "status".into(),
                        op: FilterOperator::In,
                        value: Some(" , , ".into()),
                    }],
                    raw_where: None,
                    sorts: vec![],
                    page: 1,
                    page_size: 100,
                }
            ),
            Err(AppError::Validation(_))
        ));
    }

    #[test]
    fn formats_sql_literals_safely_across_dialects_and_cell_types() {
        assert_eq!(
            format_sql_literal(Engine::Postgres, &CellValue::Null),
            "NULL"
        );
        assert_eq!(
            format_sql_literal(Engine::Postgres, &CellValue::Bool(true)),
            "TRUE"
        );
        assert_eq!(
            format_sql_literal(Engine::Mysql, &CellValue::Bool(false)),
            "FALSE"
        );
        assert_eq!(
            format_sql_literal(Engine::Sqlite, &CellValue::Bool(true)),
            "1"
        );
        assert_eq!(
            format_sql_literal(Engine::Sqlite, &CellValue::Bool(false)),
            "0"
        );

        assert_eq!(
            format_sql_literal(Engine::Postgres, &CellValue::Int("9007199254740993".into())),
            "9007199254740993"
        );
        assert_eq!(
            format_sql_literal(Engine::Postgres, &CellValue::Int("1; DROP TABLE x".into())),
            "'1; DROP TABLE x'"
        );
        assert_eq!(
            format_sql_literal(
                Engine::Postgres,
                &CellValue::Decimal("12345678901234567890.123456".into())
            ),
            "12345678901234567890.123456"
        );

        let tricky_text = CellValue::text_from_str(r"it's a \path");
        assert_eq!(
            format_sql_literal(Engine::Postgres, &tricky_text),
            r"'it''s a \path'"
        );
        assert_eq!(
            format_sql_literal(Engine::Sqlite, &tricky_text),
            r"'it''s a \path'"
        );
        assert_eq!(
            format_sql_literal(Engine::Mysql, &tricky_text),
            r"'it''s a \\path'"
        );

        let bin = CellValue::binary_from_bytes(&[0xde, 0xad, 0xbe, 0xef]);
        assert_eq!(format_sql_literal(Engine::Postgres, &bin), r"'\xdeadbeef'");
        assert_eq!(format_sql_literal(Engine::Mysql, &bin), "X'deadbeef'");
        assert_eq!(format_sql_literal(Engine::Sqlite, &bin), "X'deadbeef'");

        let odd_bin = CellValue::Binary {
            byte_len: 2,
            preview_hex: "abc".into(),
        };
        assert_eq!(format_sql_literal(Engine::Postgres, &odd_bin), "'abc'");
        assert_eq!(format_sql_literal(Engine::Mysql, &odd_bin), "'abc'");
        assert_eq!(format_sql_literal(Engine::Sqlite, &odd_bin), "'abc'");
    }

    #[test]
    fn raw_where_handles_multibyte_utf8_spanning_byte_index_five() {
        for expr in ["id='é'", "a='🦀'", r#""日本語" = 1"#] {
            let req = TablePageRequest {
                schema: None,
                table: "users".into(),
                filters: vec![],
                raw_where: Some(expr.into()),
                sorts: vec![],
                page: 1,
                page_size: 25,
            };
            let sel = build_table_select(Engine::Postgres, &req).unwrap();
            assert_eq!(
                sel.sql,
                format!(r#"SELECT * FROM "users" WHERE {expr} LIMIT 25 OFFSET 0"#)
            );
            let cnt = build_table_count(Engine::Postgres, &req).unwrap();
            assert_eq!(
                cnt.sql,
                format!(r#"SELECT COUNT(*) FROM "users" WHERE {expr}"#)
            );
        }

        let prefixed = build_table_select(
            Engine::Postgres,
            &TablePageRequest {
                schema: None,
                table: "users".into(),
                filters: vec![],
                raw_where: Some("WHERE id='é';".into()),
                sorts: vec![],
                page: 1,
                page_size: 25,
            },
        )
        .unwrap();
        assert_eq!(
            prefixed.sql,
            r#"SELECT * FROM "users" WHERE id='é' LIMIT 25 OFFSET 0"#
        );
    }

    #[test]
    fn render_table_select_for_log_inlines_bound_params() {
        let req = TablePageRequest {
            schema: Some("public".into()),
            table: "orders".into(),
            filters: vec![
                FilterCondition {
                    column: "id".into(),
                    op: FilterOperator::Eq,
                    value: Some("42".into()),
                },
                FilterCondition {
                    column: "status".into(),
                    op: FilterOperator::Eq,
                    value: Some("O'Reilly".into()),
                },
            ],
            raw_where: None,
            sorts: vec![],
            page: 2,
            page_size: 50,
        };
        assert_eq!(
            render_table_select_for_log(Engine::Postgres, &req),
            r#"SELECT * FROM "public"."orders" WHERE "id" = '42' AND "status" = 'O''Reilly' LIMIT 50 OFFSET 50"#
        );
        assert_eq!(
            render_table_select_for_log(Engine::Mysql, &req),
            "SELECT * FROM `public`.`orders` WHERE `id` = '42' AND `status` = 'O''Reilly' LIMIT 50 OFFSET 50"
        );
    }
}
