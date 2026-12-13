mod cell;

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use mysql_async::consts::StatusFlags;
use mysql_async::prelude::{Protocol, Queryable};
use mysql_async::{
    Conn, DriverError, Error, Opts, OptsBuilder, Pool, QueryResult, Row, SslOpts, TxOpts,
};
use tokio::sync::Mutex;

use super::network::*;
use super::ResultRowBudget;
use super::{
    clamp_sql_row_limit, truncate_cell_for_page, DatabaseDriver, ExportProgressFn,
    ResultBufferStore, SqlSession,
};
use crate::error::AppError;
use crate::export::build_export_query;
use crate::sql::dml::build_staged_statements;
use crate::sql::{
    build_table_count, build_table_select, is_safe_numeric_literal, quote_ident, quote_qualified,
    quote_string_literal, validate_ident, validate_optional_schema,
};
use crate::ssh::SshTunnel;
use crate::types::*;
use cell::{bind, row_cells};

const ENGINE: Engine = Engine::Mysql;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const BROWSE_TIMEOUT: Duration = Duration::from_secs(15);

struct MysqlPoolState {
    builder: OptsBuilder,
    opts: Opts,
    pool: Pool,
}

pub struct MysqlDriver {
    state: std::sync::RwLock<MysqlPoolState>,
    sessions: Sessions<MysqlSession>,
    read_only: bool,
    tunnel: Mutex<Option<SshTunnel>>,
}

const MYSQL_ER_UNSUPPORTED_PS: u16 = 1295;

fn build_opts_builder(
    profile: &ConnectionProfile,
    db_password: Option<&str>,
    tunnel_port: Option<u16>,
) -> Result<OptsBuilder, AppError> {
    let (host, port) = endpoint(profile)?;
    let mut builder = OptsBuilder::default()
        .ip_or_hostname(host)
        .tcp_port(tunnel_port.unwrap_or(port))
        .prefer_socket(false)
        .client_found_rows(true)
        .tcp_keepalive(Some(Duration::from_secs(15)))
        .db_name(non_empty(profile.database.as_deref()).map(str::to_owned))
        .user(non_empty(profile.username.as_deref()).map(str::to_owned))
        .pass(db_password);
    if tunnel_port.is_some() {
        builder = builder.resolved_ips(Some(vec![std::net::Ipv4Addr::LOCALHOST.into()]));
    }
    if profile.read_only {
        builder = builder.setup(vec!["SET SESSION TRANSACTION READ ONLY"]);
    }
    if profile.ssl_mode != SslMode::Disable {
        let verify = matches!(profile.ssl_mode, SslMode::VerifyCa | SslMode::VerifyFull);
        let mut ssl = SslOpts::default()
            .with_danger_accept_invalid_certs(!verify)
            .with_danger_skip_domain_validation(profile.ssl_mode != SslMode::VerifyFull);
        if let Some(path) = non_empty(profile.ca_cert_path.as_deref()) {
            ssl = ssl.with_root_certs(vec![std::path::PathBuf::from(path).into()]);
            if verify {
                ssl = ssl.with_disable_built_in_roots(true);
            }
        }
        builder = builder.ssl_opts(ssl);
    }
    Ok(builder)
}

impl MysqlDriver {
    pub async fn connect(
        profile: &ConnectionProfile,
        db_password: Option<&str>,
        tunnel: Option<SshTunnel>,
    ) -> Result<Self, AppError> {
        let mut builder = build_opts_builder(
            profile,
            db_password,
            tunnel.as_ref().map(SshTunnel::local_port),
        )?;
        let mut opts: Opts = builder.clone().into();
        let mut pool = Pool::new(opts.clone());
        match timed_browse(&pool).await {
            Err(Error::Driver(DriverError::NoClientSslFlagFromServer))
                if profile.ssl_mode == SslMode::Prefer =>
            {
                // Prefer may downgrade only when the greeting advertises no TLS.
                pool.disconnect().await.map_err(connection_error)?;
                builder = builder.ssl_opts(None);
                opts = builder.clone().into();
                pool = Pool::new(opts.clone());
                timed_browse(&pool).await.map_err(connection_error)?;
            }
            outcome => {
                outcome.map_err(connection_error)?;
            }
        }
        Ok(Self {
            state: std::sync::RwLock::new(MysqlPoolState {
                builder,
                opts,
                pool,
            }),
            sessions: Sessions::default(),
            read_only: profile.read_only,
            tunnel: Mutex::new(tunnel),
        })
    }

    fn pool_snapshot(&self) -> Result<Pool, AppError> {
        self.state
            .read()
            .map(|guard| guard.pool.clone())
            .map_err(|_| AppError::Connection("MySQL state lock poisoned".into()))
    }

    fn opts_snapshot(&self) -> Result<Opts, AppError> {
        self.state
            .read()
            .map(|guard| guard.opts.clone())
            .map_err(|_| AppError::Connection("MySQL state lock poisoned".into()))
    }

    fn builder_snapshot(&self) -> Result<OptsBuilder, AppError> {
        self.state
            .read()
            .map(|guard| guard.builder.clone())
            .map_err(|_| AppError::Connection("MySQL state lock poisoned".into()))
    }

    async fn browsing(&self) -> Result<Conn, AppError> {
        self.sessions.check_open()?;
        let pool = self.pool_snapshot()?;
        timed_browse(&pool).await.map_err(connection_error)
    }
}

async fn timed_browse(pool: &Pool) -> Result<Conn, Error> {
    tokio::time::timeout(CONNECT_TIMEOUT, pool.get_conn())
        .await
        .map_err(|err| Error::Other(Box::new(err)))?
}

async fn run_browse_timed<T, F>(fut: F) -> Result<T, AppError>
where
    F: std::future::Future<Output = Result<T, AppError>>,
{
    tokio::time::timeout(BROWSE_TIMEOUT, fut)
        .await
        .map_err(|_| {
            AppError::Connection(format!(
                "MySQL: request timed out after {}s (connection lost)",
                BROWSE_TIMEOUT.as_secs()
            ))
        })?
}

async fn open_conn(opts: Opts) -> Result<Conn, AppError> {
    tokio::time::timeout(CONNECT_TIMEOUT, Conn::new(opts))
        .await
        .map_err(|_| AppError::Connection("MySQL handshake timed out".into()))?
        .map_err(connection_error)
}

fn connection_error(err: Error) -> AppError {
    AppError::Connection(format!("MySQL: {err}"))
}

fn map_error(err: Error) -> AppError {
    match err {
        Error::Server(err) if err.code == 1317 || err.state == "70100" => AppError::QueryCancelled,
        Error::Server(err) if err.code == 1792 || err.state == "25006" => AppError::ReadOnlyBlocked,
        Error::Server(err) => sql_error(err.to_string()),
        err => connection_error(err),
    }
}

async fn effective_schema(conn: &mut Conn, schema: Option<&str>) -> Result<String, AppError> {
    if let Some(schema) = schema.filter(|schema| !schema.is_empty()) {
        return Ok(schema.to_owned());
    }
    conn.query_first::<Option<String>, _>("SELECT DATABASE()")
        .await
        .map_err(map_error)?
        .flatten()
        .ok_or_else(|| AppError::Validation("select a MySQL database".into()))
}

fn is_view(kind: &str) -> bool {
    kind.eq_ignore_ascii_case("VIEW") || kind.eq_ignore_ascii_case("SYSTEM VIEW")
}

async fn read_pk(
    conn: &mut impl Queryable,
    schema: &str,
    name: &str,
) -> Result<Vec<String>, AppError> {
    conn.exec("
        SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND CONSTRAINT_NAME='PRIMARY' ORDER BY ORDINAL_POSITION",
        (schema, name)).await.map_err(map_error)
}

async fn show_create(
    conn: &mut Conn,
    kind: ObjectKind,
    schema: &str,
    name: &str,
) -> Result<String, AppError> {
    let keyword = match kind {
        ObjectKind::Table => "TABLE",
        ObjectKind::View => "VIEW",
        ObjectKind::Function => "FUNCTION",
    };
    let qualified = quote_qualified(ENGINE, Some(schema), name);
    let sql = format!("SHOW CREATE {keyword} {qualified}");
    let row: Row = if kind == ObjectKind::Function {
        match conn.query_first(sql).await {
            Err(Error::Server(err)) if err.code == 1305 => conn
                .query_first(format!("SHOW CREATE PROCEDURE {qualified}"))
                .await
                .map_err(map_error)?,
            outcome => outcome.map_err(map_error)?,
        }
    } else {
        conn.query_first(sql).await.map_err(map_error)?
    }
    .ok_or_else(|| AppError::Validation(format!("MySQL object '{schema}.{name}' was not found")))?;
    // SHOW CREATE FUNCTION/PROCEDURE includes sql_mode before the definition.
    let index = if kind == ObjectKind::Function { 2 } else { 1 };
    row.get_opt::<Option<String>, _>(index)
        .transpose()
        .map_err(|err| sql_error(err.to_string()))?
        .flatten()
        .ok_or_else(|| {
            AppError::Validation(format!("definition for '{schema}.{name}' is unavailable"))
        })
}

fn is_mysql_numeric_or_bit_type(data_type: &str) -> bool {
    let base = data_type
        .trim()
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        base.as_str(),
        "tinyint"
            | "smallint"
            | "mediumint"
            | "int"
            | "integer"
            | "bigint"
            | "decimal"
            | "dec"
            | "numeric"
            | "fixed"
            | "float"
            | "double"
            | "real"
            | "bit"
            | "bool"
            | "boolean"
            | "year"
    )
}

fn format_mysql_default_expr(
    data_type: &str,
    default_expr: Option<String>,
    extra: &str,
) -> Option<String> {
    let raw = default_expr?;
    let extra_upper = extra.to_ascii_uppercase();
    if extra_upper.contains("DEFAULT_GENERATED") {
        return Some(raw);
    }
    let upper = raw.trim().to_ascii_uppercase();
    if upper == "CURRENT_TIMESTAMP" || upper.starts_with("CURRENT_TIMESTAMP(") {
        return Some(raw);
    }
    if is_mysql_numeric_or_bit_type(data_type) {
        let trimmed = raw.trim();
        if is_safe_numeric_literal(trimmed)
            || (trimmed.starts_with("b'") && trimmed.ends_with('\''))
        {
            return Some(trimmed.to_owned());
        }
    }
    Some(quote_string_literal(ENGINE, &raw))
}

fn extract_mysql_column_extra(extra: &str) -> Option<String> {
    let upper = extra
        .split_ascii_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase();
    let mut kept = Vec::new();
    if upper.contains("AUTO_INCREMENT") {
        kept.push("AUTO_INCREMENT".to_string());
    }
    if let Some(pos) = upper.find("ON UPDATE CURRENT_TIMESTAMP") {
        let tail = &upper[pos + "ON UPDATE CURRENT_TIMESTAMP".len()..];
        if let Some(after_open) = tail.strip_prefix('(') {
            if let Some((digits, _)) = after_open.split_once(')') {
                if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
                    kept.push(format!("ON UPDATE CURRENT_TIMESTAMP({digits})"));
                }
            }
        } else {
            kept.push("ON UPDATE CURRENT_TIMESTAMP".to_string());
        }
    }
    (!kept.is_empty()).then(|| kept.join(" "))
}

type ColumnMeta = (String, String, String, Option<String>, String, String);
type IndexMeta = (String, u64, Option<String>, String);
type ForeignMeta = (String, String, String, String, String, String, String);

async fn read_structure(
    conn: &mut Conn,
    schema: &str,
    name: &str,
) -> Result<TableStructure, AppError> {
    let kind: String = conn
        .exec_first(
            "
        SELECT TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?",
            (schema, name),
        )
        .await
        .map_err(map_error)?
        .ok_or_else(|| {
            AppError::Validation(format!("MySQL object '{schema}.{name}' was not found"))
        })?;
    let kind = if is_view(&kind) {
        ObjectKind::View
    } else {
        ObjectKind::Table
    };
    let ddl = show_create(conn, kind, schema, name).await?;

    let mut indexes: BTreeMap<String, IndexInfo> = BTreeMap::new();
    // MariaDB lacks the MySQL EXPRESSION metadata column for functional indexes.
    let index_rows: Vec<IndexMeta> = conn.exec("
        SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, INDEX_TYPE
        FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY INDEX_NAME, SEQ_IN_INDEX",
        (schema, name)).await.map_err(map_error)?;
    for (index, non_unique, column, method) in index_rows {
        let info = indexes.entry(index.clone()).or_insert_with(|| IndexInfo {
            primary: index == "PRIMARY",
            name: index,
            columns: vec![],
            unique: non_unique == 0,
            index_type: Some(method),
        });
        info.columns
            .push(column.unwrap_or_else(|| "(expression)".into()));
    }
    let indexes: Vec<_> = indexes.into_values().collect();
    let pk = primary_key(&indexes);
    let mut foreign_keys = BTreeMap::new();
    let foreign_rows: Vec<ForeignMeta> = conn
        .exec(
            "
        SELECT k.CONSTRAINT_NAME,k.COLUMN_NAME,k.REFERENCED_TABLE_SCHEMA,k.REFERENCED_TABLE_NAME,
               k.REFERENCED_COLUMN_NAME,r.DELETE_RULE,r.UPDATE_RULE
        FROM information_schema.KEY_COLUMN_USAGE k
        JOIN information_schema.REFERENTIAL_CONSTRAINTS r
          ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.TABLE_NAME=k.TABLE_NAME
             AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME
        WHERE k.TABLE_SCHEMA=? AND k.TABLE_NAME=? AND k.REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY k.CONSTRAINT_NAME,k.ORDINAL_POSITION",
            (schema, name),
        )
        .await
        .map_err(map_error)?;
    for (constraint, column, target_schema, target_table, target_column, on_delete, on_update) in
        foreign_rows
    {
        let item = foreign_keys
            .entry(constraint.clone())
            .or_insert_with(|| ForeignKeyInfo {
                name: constraint,
                columns: vec![],
                referenced_schema: Some(target_schema),
                referenced_table: target_table,
                referenced_columns: vec![],
                on_delete: Some(on_delete),
                on_update: Some(on_update),
            });
        item.columns.push(column);
        item.referenced_columns.push(target_column);
    }
    let foreign_keys: Vec<_> = foreign_keys.into_values().collect();
    let column_rows: Vec<ColumnMeta> = conn.exec("
        SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_DEFAULT,COLUMN_COMMENT,EXTRA
        FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION",
        (schema, name)).await.map_err(map_error)?;
    let columns = column_rows
        .into_iter()
        .map(
            |(name, data_type, nullable, default_expr, comment, extra)| {
                let formatted_default =
                    format_mysql_default_expr(&data_type, default_expr, &extra);
                let normalized_extra = extract_mysql_column_extra(&extra);
                ColumnInfo {
                    is_generated: extra.contains("VIRTUAL GENERATED")
                        || extra.contains("STORED GENERATED")
                        || extra.contains("PERSISTENT GENERATED"),
                    is_primary_key: pk.contains(&name),
                    is_foreign_key: foreign_keys.iter().any(|fk| fk.columns.contains(&name)),
                    name,
                    data_type,
                    nullable: nullable == "YES",
                    default_expr: formatted_default,
                    comment: (!comment.is_empty()).then_some(comment),
                    extra: normalized_extra,
                }
            },
        )
        .collect();
    let checks = conn.exec::<(String, String), _, _>("
        SELECT t.CONSTRAINT_NAME,c.CHECK_CLAUSE FROM information_schema.TABLE_CONSTRAINTS t
        JOIN information_schema.CHECK_CONSTRAINTS c
             ON c.CONSTRAINT_SCHEMA=t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME=t.CONSTRAINT_NAME
        WHERE t.TABLE_SCHEMA=? AND t.TABLE_NAME=? AND t.CONSTRAINT_TYPE='CHECK' ORDER BY t.CONSTRAINT_NAME",
        (schema, name)).await.map_err(map_error)?;
    let check_constraints = checks
        .into_iter()
        .map(|(name, expression)| CheckConstraintInfo { name, expression })
        .collect();
    Ok(TableStructure {
        schema: Some(schema.into()),
        name: name.into(),
        kind,
        columns,
        indexes,
        foreign_keys,
        check_constraints,
        ddl,
    })
}

#[async_trait]
impl DatabaseDriver for MysqlDriver {
    fn engine(&self) -> Engine {
        ENGINE
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    async fn current_database(&self) -> Result<Option<String>, AppError> {
        run_browse_timed(async {
            let mut conn = self.browsing().await?;
            Ok(conn
                .query_first::<Option<String>, _>("SELECT DATABASE()")
                .await
                .map_err(map_error)?
                .flatten()
                .filter(|value| !value.is_empty()))
        })
        .await
    }

    async fn server_version(&self) -> Result<Option<String>, AppError> {
        run_browse_timed(async {
            let mut conn = self.browsing().await?;
            Ok(conn
                .query_first::<Option<String>, _>("SELECT VERSION()")
                .await
                .map_err(map_error)?
                .flatten()
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty()))
        })
        .await
    }

    async fn list_databases(&self) -> Result<Vec<String>, AppError> {
        run_browse_timed(async {
            let mut conn = self.browsing().await?;
            let names: Vec<String> = conn
                .query(
                    "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA \
                     WHERE SCHEMA_NAME NOT IN ('mysql','information_schema','performance_schema','sys') \
                     ORDER BY SCHEMA_NAME",
                )
                .await
                .map_err(map_error)?;
            Ok(names)
        })
        .await
    }

    async fn switch_database(&self, database: &str) -> Result<Option<String>, AppError> {
        let database = database.trim();
        if database.is_empty() {
            return Err(AppError::Validation("Database name is required".into()));
        }
        self.sessions.check_open()?;
        let next_builder = self.builder_snapshot()?.db_name(Some(database.to_owned()));
        let next_opts: Opts = next_builder.clone().into();
        let next_pool = Pool::new(next_opts.clone());
        let resolved = match timed_browse(&next_pool).await {
            Ok(mut conn) => {
                let active = conn
                    .query_first::<Option<String>, _>("SELECT DATABASE()")
                    .await
                    .map_err(map_error);
                drop(conn);
                match active {
                    Ok(name) => name
                        .flatten()
                        .filter(|value| !value.is_empty())
                        .or_else(|| Some(database.to_owned())),
                    Err(err) => {
                        let _ = tokio::time::timeout(CLOSE_TIMEOUT, next_pool.disconnect()).await;
                        return Err(err);
                    }
                }
            }
            Err(err) => {
                let _ = tokio::time::timeout(CLOSE_TIMEOUT, next_pool.disconnect()).await;
                return Err(connection_error(err));
            }
        };

        let swap = {
            let mut state = self
                .state
                .write()
                .map_err(|_| AppError::Connection("MySQL state lock poisoned".into()))?;
            match self.sessions.drain() {
                Ok(old_sessions) => {
                    let prev = std::mem::replace(
                        &mut *state,
                        MysqlPoolState {
                            builder: next_builder,
                            opts: next_opts,
                            pool: next_pool,
                        },
                    );
                    Ok((prev.pool, old_sessions))
                }
                Err(err) => Err((next_pool, err)),
            }
        };
        let (old_pool, old_sessions) = match swap {
            Ok(swapped) => swapped,
            Err((unused_pool, err)) => {
                let _ = tokio::time::timeout(CLOSE_TIMEOUT, unused_pool.disconnect()).await;
                return Err(err);
            }
        };

        let _ = futures_util::future::join_all(old_sessions.iter().map(|session| session.close()))
            .await;
        let _ = tokio::time::timeout(CLOSE_TIMEOUT, old_pool.disconnect()).await;
        Ok(resolved)
    }

    async fn introspect_schema(&self) -> Result<SchemaTree, AppError> {
        run_browse_timed(async {
        let mut conn = self.browsing().await?;
        let Some(active_db) = conn
            .query_first::<Option<String>, _>("SELECT DATABASE()")
            .await
            .map_err(map_error)?
            .flatten()
            .filter(|value| !value.is_empty())
        else {
            return Ok(SchemaTree {
                engine: ENGINE,
                schemas: Vec::new(),
            });
        };
        let canonical_db = conn
            .exec_first::<String, _, _>(
                "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME=?",
                (&active_db,),
            )
            .await
            .map_err(map_error)?
            .unwrap_or(active_db);
        let mut schemas = BTreeMap::new();
        schemas.insert(canonical_db.clone(), new_schema(canonical_db.clone()));
        let mut columns: HashMap<(String, String), Vec<String>> = HashMap::new();
        for (schema, table, column) in conn
            .exec::<(String, String, String), _, _>(
                "SELECT TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS \
                 WHERE TABLE_SCHEMA=? ORDER BY TABLE_SCHEMA,TABLE_NAME,ORDINAL_POSITION",
                (&canonical_db,),
            )
            .await
            .map_err(map_error)?
        {
            columns.entry((schema, table)).or_default().push(column);
        }
        let mut keys: HashMap<(String, String), Vec<String>> = HashMap::new();
        for (schema, table, column) in conn
            .exec::<(String, String, String), _, _>(
                "SELECT TABLE_SCHEMA,TABLE_NAME,COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE \
                 WHERE TABLE_SCHEMA=? AND CONSTRAINT_NAME='PRIMARY' \
                 ORDER BY TABLE_SCHEMA,TABLE_NAME,ORDINAL_POSITION",
                (&canonical_db,),
            )
            .await
            .map_err(map_error)?
        {
            keys.entry((schema, table)).or_default().push(column);
        }
        for (schema, name, kind, estimated_rows) in conn
            .exec::<(String, String, String, Option<u64>), _, _>(
                "SELECT TABLE_SCHEMA,TABLE_NAME,TABLE_TYPE,TABLE_ROWS FROM information_schema.TABLES \
                 WHERE TABLE_SCHEMA=? AND TABLE_TYPE IN ('BASE TABLE','VIEW','SYSTEM VIEW') \
                 ORDER BY TABLE_SCHEMA,TABLE_NAME",
                (&canonical_db,),
            )
            .await
            .map_err(map_error)?
        {
            let node = schemas
                .entry(schema.clone())
                .or_insert_with(|| new_schema(schema.clone()));
            let kind = if is_view(&kind) {
                ObjectKind::View
            } else {
                ObjectKind::Table
            };
            let key = (schema.clone(), name.clone());
            let summary = TableSummary {
                schema: Some(schema),
                name,
                kind,
                columns: columns.remove(&key).unwrap_or_default(),
                primary_key: keys.remove(&key).unwrap_or_default(),
                estimated_rows,
            };
            if kind == ObjectKind::View {
                node.views.push(summary);
            } else {
                node.tables.push(summary);
            }
        }
        for (schema, name) in conn
            .exec::<(String, String), _, _>(
                "SELECT ROUTINE_SCHEMA,ROUTINE_NAME FROM information_schema.ROUTINES \
                 WHERE ROUTINE_SCHEMA=? ORDER BY ROUTINE_SCHEMA,ROUTINE_NAME",
                (&canonical_db,),
            )
            .await
            .map_err(map_error)?
        {
            schemas
                .entry(schema.clone())
                .or_insert_with(|| new_schema(schema))
                .functions
                .push(name);
        }
        Ok(SchemaTree {
            engine: ENGINE,
            schemas: schemas.into_values().collect(),
        })
        })
        .await
    }

    async fn get_table_structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> Result<TableStructure, AppError> {
        run_browse_timed(async {
            let mut conn = self.browsing().await?;
            let schema = effective_schema(&mut conn, schema).await?;
            read_structure(&mut conn, &schema, table).await
        })
        .await
    }

    async fn get_object_definition(
        &self,
        kind: ObjectKind,
        schema: Option<&str>,
        name: &str,
    ) -> Result<ObjectDefinition, AppError> {
        run_browse_timed(async {
            validate_ident("object name", name)?;
            validate_optional_schema(schema)?;
            let mut conn = self.browsing().await?;
            let schema = effective_schema(&mut conn, schema).await?;
            let definition_sql = show_create(&mut conn, kind, &schema, name).await?;
            Ok(ObjectDefinition {
                kind,
                schema: Some(schema),
                name: name.into(),
                signature: None,
                definition_sql,
            })
        })
        .await
    }

    async fn fetch_table_page(&self, req: &TablePageRequest) -> Result<TablePage, AppError> {
        run_browse_timed(async {
            let mut conn = self.browsing().await?;
        let schema = effective_schema(&mut conn, req.schema.as_deref()).await?;
        let mut req = req.clone();
        req.schema = Some(schema.clone());
        let structure = read_structure(&mut conn, &schema, &req.table).await?;
        let mut query = build_table_select(ENGINE, &req)?;
        project_table_columns(ENGINE, &structure.columns, &mut query.sql);
        let rows = conn
            .exec::<Row, _, _>(query.sql, bind(&query.params)?)
            .await
            .map_err(map_error)?
            .into_iter()
            .map(row_cells)
            .collect::<Result<Vec<_>, _>>()?;
        let estimate = conn.exec_first::<Option<u64>, _, _>(
            "SELECT TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?",
            (&schema, &req.table)).await.map_err(map_error)?.flatten();
        let estimate = large_table_estimate(&req, structure.kind, estimate, rows.len());
        let count = if let Some(estimate) = estimate {
            estimate
        } else {
            let count = build_table_count(ENGINE, &req)?;
            conn.exec_first(count.sql, bind(&count.params)?)
                .await
                .map_err(map_error)?
                .unwrap_or(0)
        };
        Ok(table_page(
            &req,
            structure,
            rows,
            count,
            estimate.is_some(),
            self.read_only,
        ))
        })
        .await
    }

    async fn fetch_table_cell_value(
        &self,
        req: &TableCellFetchRequest,
    ) -> Result<CellValue, AppError> {
        run_browse_timed(async {
            let mut conn = self.browsing().await?;
        let schema = effective_schema(&mut conn, req.schema.as_deref()).await?;
        validate_ident("column", &req.column)?;
        validate_row_key(&req.pk, &read_pk(&mut conn, &schema, &req.table).await?)?;
        let query = keyed_select(
            ENGINE,
            Some(&schema),
            &req.table,
            &quote_ident(ENGINE, &req.column),
            &req.pk,
        )?;
        let row = conn
            .exec_first::<Row, _, _>(query.sql, bind(&query.params)?)
            .await
            .map_err(map_error)?
            .ok_or_else(|| AppError::Validation("target row not found for primary key".into()))?;
        Ok(row_cells(row)?.remove(0))
        })
        .await
    }

    async fn peek_foreign_key(&self, req: &FkPeekRequest) -> Result<Option<RowRecord>, AppError> {
        run_browse_timed(async {
            let mut conn = self.browsing().await?;
        let key = fk_key(req)?;
        let query = keyed_select(
            ENGINE,
            req.referenced_schema.as_deref(),
            &req.referenced_table,
            "*",
            &key,
        )?;
        let row = conn
            .exec_first::<Row, _, _>(query.sql, bind(&query.params)?)
            .await
            .map_err(map_error)?;
        row.map(|row| {
            let columns = row
                .columns_ref()
                .iter()
                .map(|column| column.name_str().into_owned())
                .collect();
            let values = row_cells(row)?.iter().map(truncate_cell_for_page).collect();
            Ok(RowRecord { columns, values })
        })
        .transpose()
        })
        .await
    }

    async fn commit_staged_changes(
        &self,
        schema: Option<&str>,
        name: &str,
        ops: &[StagedOp],
    ) -> Result<CommitSummary, AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let started = Instant::now();
        let mut summary = empty_commit();
        if ops.is_empty() {
            return Ok(summary);
        }
        let mut conn = self.browsing().await?;
        let schema = effective_schema(&mut conn, schema).await?;
        let (delete_count, update_count) = staged_key_counts(ops);
        let statements = build_staged_statements(ENGINE, Some(&schema), name, ops)?;
        let table = quote_qualified(ENGINE, Some(&schema), name);
        let mut transaction = conn
            .start_transaction(TxOpts::default())
            .await
            .map_err(map_error)?;
        let outcome = async {
            // Acquire the table's metadata lock before checking its primary key.
            transaction
                .query_drop(format!("SELECT * FROM {table} LIMIT 0"))
                .await
                .map_err(map_error)?;
            let storage: Option<String> = transaction
                .exec_first(
                    "
                SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?",
                    (&schema, name),
                )
                .await
                .map_err(map_error)?
                .flatten();
            if !storage.is_some_and(|engine| engine.eq_ignore_ascii_case("InnoDB")) {
                return Err(AppError::Validation(
                    "staged changes require a transactional InnoDB table".into(),
                ));
            }
            let key = read_pk(&mut transaction, &schema, name).await?;
            if key.is_empty() {
                return Err(AppError::Validation(
                    "staged changes require a table primary key".into(),
                ));
            }
            validate_staged_keys(ops, &key)?;
            for (i, statement) in statements.iter().enumerate() {
                let result = transaction
                    .exec_iter(&statement.sql, bind(&statement.params)?)
                    .await
                    .map_err(map_error)?;
                let affected = result.affected_rows();
                result.drop_result().await.map_err(map_error)?;
                record_affected(&mut summary, i, delete_count, update_count, affected)?;
            }
            Ok::<_, AppError>(())
        }
        .await;
        if let Err(err) = outcome {
            transaction.rollback().await.map_err(map_error)?;
            return Err(err);
        }
        transaction.commit().await.map_err(map_error)?;
        summary.elapsed_ms = started.elapsed().as_millis() as u64;
        Ok(summary)
    }

    async fn stream_table_export(
        &self,
        req: &TableExportRequest,
        cancel: Arc<AtomicBool>,
        on_progress: ExportProgressFn,
    ) -> Result<ExportSummary, AppError> {
        self.sessions.check_open()?;
        let opts = self.opts_snapshot()?;
        let mut conn = open_conn(opts.clone()).await?;
        let mut req = req.clone();
        req.schema = Some(effective_schema(&mut conn, req.schema.as_deref()).await?);
        let query = build_export_query(ENGINE, &req)?;
        let target = CancelTarget::mark(&mut conn).await?;
        let params = bind(&query.params)?;
        let mut stream = tokio::select! {
            _ = wait_for_cancel(&cancel) => {
                target.kill(&opts, false).await?;
                return Err(AppError::QueryCancelled);
            }
            result = conn.exec_iter(query.sql, params) => result.map_err(map_error)?,
        };
        let columns = stream
            .columns_ref()
            .iter()
            .map(|column| column.name_str().into_owned())
            .collect();
        let (send, writer) = export_writer(req, ENGINE, columns, cancel.clone(), on_progress);
        loop {
            let row = tokio::select! {
                _ = wait_for_cancel(&cancel) => {
                    if let Err(error) = target.kill(&opts, false).await {
                        drop(send);
                        let _ = finish_export(writer).await;
                        return Err(error);
                    }
                    break;
                }
                result = stream.next() => result,
            };
            let next = match row {
                Ok(Some(row)) => row_cells(row),
                Ok(None) => {
                    let _ = send.send(None).await;
                    break;
                }
                Err(err) => Err(map_error(err)),
            };
            let is_err = next.is_err();
            if send.send(Some(next)).await.is_err() || is_err {
                break;
            }
        }
        drop(send);
        finish_export(writer).await
    }

    async fn open_sql_session(&self, _session_id: String) -> Result<Arc<dyn SqlSession>, AppError> {
        self.sessions.check_open()?;
        let opts = self.opts_snapshot()?;
        let mut conn = open_conn(opts.clone()).await?;
        let target = CancelTarget::mark(&mut conn).await?;
        let session = Arc::new(MysqlSession {
            conn: Mutex::new(Some(conn)),
            active: Mutex::default(),
            in_transaction: AtomicBool::default(),
            buffer: ResultBufferStore::new(),
            opts,
            target,
            read_only: self.read_only,
            closed: AtomicBool::new(false),
            terminate: tokio::sync::Notify::new(),
        });
        self.sessions.register(&session)?;
        Ok(session)
    }

    async fn create_database(&self, req: &CreateDatabaseRequest) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let statements = crate::sql::ddl::render_create_database(ENGINE, req)?;
        let mut conn = self.browsing().await?;
        for sql in &statements {
            conn.query_drop(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn drop_database(&self, name: &str) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let statements = crate::sql::ddl::render_drop_database(ENGINE, name)?;
        let target = name.trim();
        let mut conn = self.browsing().await?;
        let active: Option<String> = conn
            .query_first::<Option<String>, _>("SELECT DATABASE()")
            .await
            .map_err(map_error)?
            .flatten()
            .filter(|v| !v.is_empty());
        if active
            .as_deref()
            .is_some_and(|db| db.eq_ignore_ascii_case(target))
        {
            return Err(AppError::Validation(
                "Switch to another database before dropping the currently active database".into(),
            ));
        }
        for sql in &statements {
            conn.query_drop(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn create_table(&self, req: &CreateTableRequest) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let mut conn = self.browsing().await?;
        let schema = effective_schema(&mut conn, req.schema.as_deref()).await?;
        let mut resolved = req.clone();
        resolved.schema = Some(schema);
        let statements = crate::sql::ddl::render_create_table(ENGINE, &resolved)?;
        for sql in &statements {
            conn.query_drop(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn rename_table(
        &self,
        schema: Option<&str>,
        old_name: &str,
        new_name: &str,
    ) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let mut conn = self.browsing().await?;
        let schema = effective_schema(&mut conn, schema).await?;
        let statements =
            crate::sql::ddl::render_rename_table(ENGINE, Some(&schema), old_name, new_name)?;
        for sql in &statements {
            conn.query_drop(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn truncate_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let mut conn = self.browsing().await?;
        let schema = effective_schema(&mut conn, schema).await?;
        let statements = crate::sql::ddl::render_truncate_table(ENGINE, Some(&schema), table)?;
        for sql in &statements {
            conn.query_drop(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn drop_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        let mut conn = self.browsing().await?;
        let schema = effective_schema(&mut conn, schema).await?;
        let statements = crate::sql::ddl::render_drop_table(ENGINE, Some(&schema), table)?;
        for sql in &statements {
            conn.query_drop(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn apply_table_ddl(
        &self,
        schema: Option<&str>,
        table: &str,
        ops: &[TableDdlOp],
    ) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        if ops.is_empty() {
            return Ok(());
        }
        let mut conn = self.browsing().await?;
        let schema = effective_schema(&mut conn, schema).await?;
        let statements = crate::sql::ddl::render_table_ddl(ENGINE, Some(&schema), table, ops)?;
        for sql in &statements {
            conn.query_drop(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn disconnect(&self) -> Result<(), AppError> {
        let sessions = self.sessions.take()?;
        let _ =
            futures_util::future::join_all(sessions.iter().map(|session| session.close())).await;
        let pool = self.pool_snapshot()?;
        let result = tokio::time::timeout(CLOSE_TIMEOUT, pool.disconnect())
            .await
            .map_err(|_| AppError::Connection("MySQL pool disconnect timed out".into()))
            .and_then(|result| result.map_err(connection_error));
        if let Some(tunnel) = self.tunnel.lock().await.take() {
            tunnel.close().await;
        }
        result
    }
}

struct MysqlSession {
    conn: Mutex<Option<Conn>>,
    active: Mutex<Option<ActiveExecution>>,
    in_transaction: AtomicBool,
    buffer: ResultBufferStore,
    opts: Opts,
    target: CancelTarget,
    read_only: bool,
    closed: AtomicBool,
    terminate: tokio::sync::Notify,
}

struct CancelTarget {
    connection_id: u32,
    marker: String,
}

impl CancelTarget {
    async fn mark(conn: &mut Conn) -> Result<Self, AppError> {
        let marker = format!("dbtinker:{}", uuid::Uuid::new_v4());
        let acquired: Option<u8> = conn
            .exec_first("SELECT GET_LOCK(?, 0)", (&marker,))
            .await
            .map_err(map_error)?
            .flatten();
        if acquired != Some(1) {
            return Err(AppError::Connection(
                "could not establish MySQL cancellation identity".into(),
            ));
        }
        Ok(Self {
            connection_id: conn.id(),
            marker,
        })
    }

    async fn kill(&self, opts: &Opts, terminate: bool) -> Result<(), AppError> {
        tokio::time::timeout(CLOSE_TIMEOUT, async {
            let mut side = open_conn(opts.clone()).await?;
            // Named locks are backend-local and connection-owned. Checking a
            // random owner marker on the same side connection prevents KILL
            // against a reused ID or an ID on a different backend.
            let owner: Option<u32> = side
                .exec_first("SELECT IS_USED_LOCK(?)", (&self.marker,))
                .await
                .map_err(map_error)?
                .flatten();
            if owner != Some(self.connection_id) {
                return Err(AppError::Connection(
                    "could not verify the MySQL thread for cancellation".into(),
                ));
            }
            let kind = if terminate { "CONNECTION" } else { "QUERY" };
            side.query_drop(format!("KILL {kind} {}", self.connection_id))
                .await
                .map_err(map_error)?;
            Ok(())
        })
        .await
        .map_err(|_| AppError::Connection("MySQL cancellation timed out".into()))?
    }
}

fn can_fallback_from_unsupported_ps(sql: &str) -> bool {
    if crate::sql::split::split_statements(ENGINE, sql).len() != 1 {
        return false;
    }
    matches!(
        readonly_leading_keyword(ENGINE, sql).as_deref(),
        Some("SHOW" | "DESCRIBE" | "DESC" | "SAVEPOINT" | "RELEASE")
    )
}

fn is_unsupported_ps_error(error: &Error) -> bool {
    matches!(error, Error::Server(err) if err.code == MYSQL_ER_UNSUPPORTED_PS)
}

async fn execute_one(
    conn: &mut Conn,
    sql: &str,
    prepared: bool,
    limit: usize,
    budget: &mut ResultRowBudget,
) -> Result<StatementData, Error> {
    // Use one server-parsed statement for read-only SQL. MySQL does not prepare
    // START TRANSACTION, so that fixed read-only command uses text protocol.
    // Non-preparable read-only commands (SHOW, DESCRIBE, DESC, SAVEPOINT, RELEASE)
    // fail COM_STMT_PREPARE with ER_UNSUPPORTED_PS (1295) and fall back to text
    // protocol only when verified as a single allowlisted statement.
    if prepared && sql != "START TRANSACTION READ ONLY" {
        match conn.exec_iter(sql, ()).await {
            Ok(stream) => collect_result(stream, limit, budget).await,
            Err(err) if is_unsupported_ps_error(&err) && can_fallback_from_unsupported_ps(sql) => {
                collect_result(conn.query_iter(sql).await?, limit, budget).await
            }
            Err(err) => Err(err),
        }
    } else {
        collect_result(conn.query_iter(sql).await?, limit, budget).await
    }
}

async fn collect_result<P: Protocol>(
    mut stream: QueryResult<'_, '_, P>,
    limit: usize,
    budget: &mut ResultRowBudget,
) -> Result<StatementData, Error> {
    let columns: Vec<_> = stream
        .columns_ref()
        .iter()
        .map(|column| column.name_str().into_owned())
        .collect();
    let affected = columns.is_empty().then(|| stream.affected_rows());
    let mut rows = Vec::new();
    let mut truncated = false;
    let mut decode_error = None;
    while let Some(row) = stream.next().await? {
        if rows.len() == limit {
            truncated = true;
        } else if !truncated && decode_error.is_none() {
            match row_cells(row) {
                Ok(row) if budget.retain(&row) => rows.push(row),
                Ok(_) => truncated = true,
                Err(error) => decode_error = Some(error),
            }
        }
    }
    stream.drop_result().await?;
    if let Some(error) = decode_error {
        return Err(Error::Other(Box::new(error)));
    }
    Ok(StatementData {
        columns,
        rows,
        affected,
        truncated,
    })
}

#[async_trait]
impl SqlSession for MysqlSession {
    async fn execute_statements(
        &self,
        exec_id: &str,
        statements: Vec<String>,
        limit: usize,
    ) -> Result<ExecutionBatchResult, AppError> {
        let mut slot = self.conn.lock().await;
        let conn = slot
            .as_mut()
            .filter(|_| !self.closed.load(Ordering::Acquire))
            .ok_or_else(|| AppError::Connection("MySQL session is closed".into()))?;
        self.buffer.clear();
        let started = Instant::now();
        let limit = clamp_sql_row_limit(limit);
        let mut budget = ResultRowBudget::default();
        let mut results = Vec::with_capacity(statements.len());
        begin_execution(&self.active, exec_id).await;
        for sql in statements {
            if self.closed.load(Ordering::Acquire) || stop_requested(&self.active).await {
                break;
            }
            let statement_started = Instant::now();
            let command = if self.read_only {
                readonly_statement(ENGINE, &sql)
            } else {
                Ok(sql.as_str())
            };
            let result = match command {
                Ok(command) => tokio::select! {
                    _ = self.terminate.notified() => {
                        Err(Error::Other(Box::new(AppError::Connection("MySQL session closed while executing".into()))))
                    }
                    result = execute_one(conn, command, self.read_only, limit, &mut budget) => result,
                },
                Err(err) => Err(Error::Other(Box::new(err))),
            };
            if self.closed.load(Ordering::Acquire) {
                break;
            }
            if let Some(packet) = conn.last_ok_packet() {
                self.in_transaction.store(
                    packet
                        .status_flags()
                        .contains(StatusFlags::SERVER_STATUS_IN_TRANS),
                    Ordering::Release,
                );
            } else if matches!(&result, Err(Error::Server(err)) if err.code == 1213) {
                self.in_transaction.store(false, Ordering::Release);
            }
            let result = result.map_err(|err| match err {
                Error::Other(err) => match err.downcast::<AppError>() {
                    Ok(app_error) => *app_error,
                    Err(err) => connection_error(Error::Other(err)),
                },
                err => map_error(err),
            });
            let failed = result.is_err();
            results.push(statement_result(
                &self.buffer,
                sql,
                limit,
                statement_started,
                result,
            ));
            if failed {
                break;
            }
        }
        end_execution(&self.active).await;
        Ok(batch_result(results, started, self.in_transaction()))
    }

    async fn cancel_execution(&self, exec_id: &str) -> Result<(), AppError> {
        let mut guard = self.active.lock().await;
        if let Some(active) = guard
            .as_mut()
            .filter(|active| active.id == exec_id && !active.signalled)
        {
            active.cancel_requested = true;
            self.target.kill(&self.opts, false).await?;
            active.signalled = true;
        }
        Ok(())
    }

    fn in_transaction(&self) -> bool {
        self.in_transaction.load(Ordering::Acquire)
    }

    async fn fetch_buffered_cell(
        &self,
        id: &str,
        row: usize,
        column: usize,
    ) -> Result<CellValue, AppError> {
        self.buffer.get_cell(id, row, column)
    }

    async fn export_buffered_result(
        &self,
        id: &str,
        format: ExportFormat,
        table: &str,
        path: &Path,
    ) -> Result<ExportSummary, AppError> {
        self.buffer.export_result(ENGINE, id, format, table, path)
    }

    async fn close(&self) -> Result<(), AppError> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let running = self
            .active
            .try_lock()
            .map_or(true, |active| active.is_some());
        let termination = if running {
            self.target.kill(&self.opts, true).await
        } else {
            Ok(())
        };
        self.terminate.notify_one();
        if let Ok(mut slot) = tokio::time::timeout(CLOSE_TIMEOUT / 2, self.conn.lock()).await {
            if let Some(conn) = slot.take() {
                let _ = tokio::time::timeout(CLOSE_TIMEOUT / 2, conn.disconnect()).await;
            }
        }
        self.buffer.clear();
        self.in_transaction.store(false, Ordering::Release);
        termination
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use mysql_async::ServerError;

    #[test]
    fn build_opts_ignores_blank_database_username_and_ca_cert_path() {
        let profile = ConnectionProfile {
            id: "my".into(),
            name: "MySQL".into(),
            engine: Engine::Mysql,
            host: Some("127.0.0.1".into()),
            port: Some(3306),
            database: Some("   ".into()),
            username: Some(String::new()),
            file_path: None,
            ssl_mode: SslMode::Prefer,
            ca_cert_path: Some("   ".into()),
            ssh: None,
            env_tag: None,
            folder: None,
            read_only: false,
            save_secret: false,
            last_connected_at: None,
        };
        let opts: Opts = build_opts_builder(&profile, None, None).unwrap().into();
        assert_eq!(opts.db_name(), None);
        assert_eq!(opts.user(), None);
        assert!(opts
            .ssl_opts()
            .expect("ssl_opts for prefer")
            .root_certs()
            .is_empty());

        let populated = ConnectionProfile {
            database: Some(" app ".into()),
            username: Some(" root ".into()),
            ca_cert_path: Some(" /tmp/ca.pem ".into()),
            ..profile
        };
        let populated_opts: Opts = build_opts_builder(&populated, None, None).unwrap().into();
        assert_eq!(populated_opts.db_name(), Some("app"));
        assert_eq!(populated_opts.user(), Some("root"));
        assert_eq!(
            populated_opts
                .ssl_opts()
                .expect("ssl_opts for prefer")
                .root_certs()
                .len(),
            1
        );
    }

    #[test]
    fn unsupported_ps_fallback_only_allows_single_allowlisted_commands() {
        for allowed in [
            "SHOW TABLES",
            "SHOW DATABASES;",
            "/* comment */ SHOW FULL TABLES",
            "-- line comment\nDESCRIBE users",
            "# hash comment\nDESC users",
            "SAVEPOINT sp1",
            "RELEASE SAVEPOINT sp1",
        ] {
            assert!(
                can_fallback_from_unsupported_ps(allowed),
                "expected fallback allowed for: {allowed}"
            );
        }

        for denied in [
            "SHOW TABLES; DROP TABLE users",
            "SHOW /*!50000 FULL */ TABLES",
            "SELECT 1",
            "SET SESSION TRANSACTION READ WRITE",
            "INSERT INTO users VALUES (1)",
            "DELETE FROM users",
            "CREATE TABLE t (id INT)",
            "",
        ] {
            assert!(
                !can_fallback_from_unsupported_ps(denied),
                "expected fallback denied for: {denied}"
            );
        }
    }

    #[test]
    fn recognizes_mysql_er_unsupported_ps_code_1295() {
        let unsupported = Error::Server(ServerError {
            code: MYSQL_ER_UNSUPPORTED_PS,
            message: "This command is not supported in the prepared statement protocol yet".into(),
            state: "HY000".into(),
        });
        assert!(is_unsupported_ps_error(&unsupported));

        let other = Error::Server(ServerError {
            code: 1064,
            message: "syntax error".into(),
            state: "42000".into(),
        });
        assert!(!is_unsupported_ps_error(&other));
    }
}
