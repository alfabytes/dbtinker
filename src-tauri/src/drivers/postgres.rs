mod cell;
mod tls;

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures_util::TryStreamExt;
use tokio::sync::Mutex;
use tokio_postgres::error::{ErrorPosition, SqlState};
use tokio_postgres::types::ToSql;
use tokio_postgres::{CancelToken, Client, Config, GenericClient, Row};
use tokio_postgres_rustls::MakeRustlsConnect;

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
    build_table_count, build_table_select, quote_ident, quote_qualified, validate_ident,
};
use crate::ssh::SshTunnel;
use crate::types::*;
use cell::{row_cell, row_cells, Param};

const ENGINE: Engine = Engine::Postgres;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const BROWSE_TIMEOUT: Duration = Duration::from_secs(15);

struct Settings {
    config: std::sync::RwLock<Config>,
    tls: MakeRustlsConnect,
    read_only: bool,
}

impl Settings {
    fn config_snapshot(&self) -> Result<Config, AppError> {
        self.config
            .read()
            .map(|guard| guard.clone())
            .map_err(|_| AppError::Connection("PostgreSQL config lock poisoned".into()))
    }

    async fn open(&self) -> Result<Client, AppError> {
        self.open_with_transport().await.map(|(client, _)| client)
    }

    async fn open_with_transport(&self) -> Result<(Client, tokio::task::AbortHandle), AppError> {
        let config = self.config_snapshot()?;
        self.open_with_config(&config).await
    }

    async fn open_with_config(
        &self,
        config: &Config,
    ) -> Result<(Client, tokio::task::AbortHandle), AppError> {
        let (client, connection) =
            tokio::time::timeout(CONNECT_TIMEOUT, config.connect(self.tls.clone()))
                .await
                .map_err(|_| AppError::Connection("PostgreSQL handshake timed out".into()))?
                .map_err(connection_error)?;
        let transport = tokio::spawn(async move {
            let _ = connection.await;
        })
        .abort_handle();
        if self.read_only {
            client
                .batch_execute("SET default_transaction_read_only = on")
                .await
                .map_err(connection_error)?;
        }
        Ok((client, transport))
    }
}

pub struct PostgresDriver {
    settings: Settings,
    browse: Mutex<Option<Client>>,
    browsing_transport: std::sync::Mutex<tokio::task::AbortHandle>,
    disconnected: AtomicBool,
    sessions: Sessions<PostgresSession>,
    tunnel: Mutex<Option<SshTunnel>>,
}

fn build_config(
    profile: &ConnectionProfile,
    db_password: Option<&str>,
    tunnel_port: Option<u16>,
) -> Result<Config, AppError> {
    let (host, port) = endpoint(profile)?;
    let mut config = Config::new();
    config.host(host).port(tunnel_port.unwrap_or(port));
    if tunnel_port.is_some() {
        config.hostaddr(std::net::Ipv4Addr::LOCALHOST.into());
    }
    if let Some(user) = non_empty(profile.username.as_deref()) {
        config.user(user);
    }
    if let Some(database) = non_empty(profile.database.as_deref()) {
        config.dbname(database);
    }
    if let Some(password) = db_password {
        config.password(password);
    }
    config
        .connect_timeout(CONNECT_TIMEOUT)
        .keepalives(true)
        .keepalives_idle(Duration::from_secs(15))
        .ssl_mode(match profile.ssl_mode {
            SslMode::Disable => tokio_postgres::config::SslMode::Disable,
            SslMode::Prefer => tokio_postgres::config::SslMode::Prefer,
            _ => tokio_postgres::config::SslMode::Require,
        });
    #[cfg(not(target_os = "windows"))]
    {
        config
            .keepalives_interval(Duration::from_secs(5))
            .keepalives_retries(3);
    }
    Ok(config)
}

impl PostgresDriver {
    pub async fn connect(
        profile: &ConnectionProfile,
        db_password: Option<&str>,
        tunnel: Option<SshTunnel>,
    ) -> Result<Self, AppError> {
        let config = build_config(profile, db_password, tunnel.as_ref().map(SshTunnel::local_port))?;
        let settings = Settings {
            config: std::sync::RwLock::new(config),
            tls: tls::connector(profile)?,
            read_only: profile.read_only,
        };
        let (client, browsing_transport) = settings.open_with_transport().await?;
        Ok(Self {
            settings,
            browse: Mutex::new(Some(client)),
            browsing_transport: std::sync::Mutex::new(browsing_transport),
            disconnected: AtomicBool::new(false),
            sessions: Sessions::default(),
            tunnel: Mutex::new(tunnel),
        })
    }

    async fn invalidate_browsing(&self) {
        if let Ok(transport) = self.browsing_transport.lock() {
            transport.abort();
        }
        let mut guard = self.browse.lock().await;
        guard.take();
    }

    async fn browsing(&self) -> Result<tokio::sync::MappedMutexGuard<'_, Client>, AppError> {
        if self.disconnected.load(Ordering::SeqCst) {
            return Err(AppError::Connection("PostgreSQL connection is closed".into()));
        }
        let mut guard = self.browse.lock().await;
        if guard.as_ref().is_some_and(Client::is_closed) {
            guard.take();
        }
        if guard.is_none() {
            let (client, transport) = self.settings.open_with_transport().await?;
            if let Ok(mut slot) = self.browsing_transport.lock() {
                slot.abort();
                *slot = transport;
            }
            *guard = Some(client);
        }
        tokio::sync::MutexGuard::try_map(guard, Option::as_mut)
            .map_err(|_| AppError::Connection("PostgreSQL connection is closed".into()))
    }

    async fn run_browse_timed<T, F>(&self, fut: F) -> Result<T, AppError>
    where
        F: std::future::Future<Output = Result<T, AppError>>,
    {
        match tokio::time::timeout(BROWSE_TIMEOUT, fut).await {
            Ok(Ok(val)) => Ok(val),
            Ok(Err(err)) => {
                if matches!(err, AppError::Connection(_)) {
                    self.invalidate_browsing().await;
                }
                Err(err)
            }
            Err(_) => {
                self.invalidate_browsing().await;
                Err(AppError::Connection(format!(
                    "PostgreSQL: request timed out after {}s (connection lost)",
                    BROWSE_TIMEOUT.as_secs()
                )))
            }
        }
    }
}

fn connection_error(error: tokio_postgres::Error) -> AppError {
    let mut message = format!("PostgreSQL: {error}");
    let mut cause = std::error::Error::source(&error);
    while let Some(error) = cause {
        message.push_str(&format!(": {error}"));
        cause = error.source();
    }
    AppError::Connection(message)
}

fn map_error(error: tokio_postgres::Error) -> AppError {
    match error.code() {
        Some(&SqlState::QUERY_CANCELED) => AppError::QueryCancelled,
        Some(&SqlState::READ_ONLY_SQL_TRANSACTION) => AppError::ReadOnlyBlocked,
        _ if error.is_closed() => connection_error(error),
        _ => sql_error(
            error
                .as_db_error()
                .map(|err| err.message().to_owned())
                .unwrap_or_else(|| error.to_string()),
        ),
    }
}

fn statement_error(error: tokio_postgres::Error, statement: &str) -> AppError {
    let position = match error.as_db_error().and_then(|err| err.position()) {
        Some(ErrorPosition::Original(position)) => Some(*position),
        _ => None,
    };
    match (map_error(error), position) {
        (AppError::Sql { message, .. }, Some(position)) => {
            let (mut line, mut column) = (1, 1);
            for ch in statement.chars().take(position.saturating_sub(1) as usize) {
                if ch == '\n' {
                    line += 1;
                    column = 1;
                } else {
                    column += 1;
                }
            }
            AppError::Sql {
                message,
                line: Some(line),
                column: Some(column),
            }
        }
        (error, _) => error,
    }
}

fn bind(params: &[CellValue]) -> Vec<Param<'_>> {
    params.iter().map(Param).collect()
}

async fn effective_schema(client: &Client, schema: Option<&str>) -> Result<String, AppError> {
    if let Some(schema) = schema.filter(|schema| !schema.is_empty()) {
        return Ok(schema.to_owned());
    }
    client
        .query_one("SELECT current_schema()::text", &[])
        .await
        .map_err(map_error)?
        .try_get::<_, Option<String>>(0)
        .map_err(map_error)?
        .ok_or_else(|| AppError::Validation("PostgreSQL search_path has no current schema".into()))
}

fn kind_of(relkind: &str) -> ObjectKind {
    if matches!(relkind, "v" | "m") {
        ObjectKind::View
    } else {
        ObjectKind::Table
    }
}

async fn read_indexes(
    client: &impl GenericClient,
    oid: u32,
) -> Result<(Vec<IndexInfo>, Vec<String>), AppError> {
    const SQL: &str = "
        SELECT c.relname, i.indisunique, i.indisprimary, am.amname,
               ARRAY(SELECT coalesce(a.attname, pg_get_indexdef(i.indexrelid, k.n::int, true))
                     FROM unnest(i.indkey) WITH ORDINALITY k(attnum, n)
                     LEFT JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum
                     WHERE k.n <= i.indnkeyatts ORDER BY k.n),
               CASE WHEN con.oid IS NULL THEN pg_get_indexdef(i.indexrelid) END
        FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
        JOIN pg_am am ON am.oid=c.relam
        LEFT JOIN pg_constraint con ON con.conindid=i.indexrelid
             AND con.conrelid=i.indrelid AND con.contype IN ('p','u','x')
        WHERE i.indrelid=$1 ORDER BY i.indisprimary DESC, c.relname";
    let mut indexes = Vec::new();
    let mut ddl = Vec::new();
    for row in client.query(SQL, &[&oid]).await.map_err(map_error)? {
        indexes.push(IndexInfo {
            name: row.get(0),
            unique: row.get(1),
            primary: row.get(2),
            index_type: Some(row.get(3)),
            columns: row.get(4),
        });
        if let Some(sql) = row.get(5) {
            ddl.push(sql);
        }
    }
    Ok((indexes, ddl))
}

async fn read_structure(
    client: &Client,
    schema: &str,
    name: &str,
) -> Result<TableStructure, AppError> {
    let rel = client
        .query_opt(
            "
        SELECT c.oid, c.relkind::text, c.relpersistence::text, pg_get_partkeydef(c.oid)
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind IN ('r','p','v','m','f')",
            &[&schema, &name],
        )
        .await
        .map_err(map_error)?
        .ok_or_else(|| {
            AppError::Validation(format!("PostgreSQL object '{schema}.{name}' was not found"))
        })?;
    let oid: u32 = rel.get(0);
    let relkind: &str = rel.get(1);
    let kind = kind_of(relkind);
    let (indexes, index_ddl) = read_indexes(client, oid).await?;
    let pk = primary_key(&indexes);
    let mut foreign_keys = Vec::new();
    let mut checks = Vec::new();
    let mut constraints = Vec::new();
    for row in client.query("
        SELECT con.conname, con.contype::text, pg_get_constraintdef(con.oid, true),
             ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(attnum,n)
                   JOIN pg_attribute a ON a.attrelid=con.conrelid AND a.attnum=k.attnum ORDER BY k.n),
             n.nspname, target.relname,
             ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(attnum,n)
                   JOIN pg_attribute a ON a.attrelid=con.confrelid AND a.attnum=k.attnum ORDER BY k.n),
             con.confdeltype::text, con.confupdtype::text, pg_get_expr(con.conbin, con.conrelid)
        FROM pg_constraint con LEFT JOIN pg_class target ON con.confrelid=target.oid
        LEFT JOIN pg_namespace n ON n.oid=target.relnamespace
        WHERE con.conrelid=$1 AND con.contype IN ('p','u','f','c','x')
        ORDER BY con.conname",
        &[&oid]).await.map_err(map_error)? {
        let name: String = row.get(0);
        let definition: String = row.get(2);
        constraints.push(format!("CONSTRAINT {} {definition}", quote_ident(ENGINE, &name)));
        match row.get::<_, &str>(1) {
            "f" => foreign_keys.push(ForeignKeyInfo {
                name, columns: row.get(3), referenced_schema: row.get(4), referenced_table: row.get(5),
                referenced_columns: row.get(6), on_delete: fk_action(row.get(7)), on_update: fk_action(row.get(8)),
            }),
            "c" => checks.push(CheckConstraintInfo { name, expression: row.get(9) }),
            _ => {}
        }
    }
    let mut columns = Vec::new();
    let mut definitions = Vec::new();
    for row in client.query("
        SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
             pg_get_expr(d.adbin, d.adrelid), col_description(a.attrelid, a.attnum),
             a.attidentity::text, a.attgenerated::text,
             CASE WHEN a.attcollation<>t.typcollation THEN quote_ident(n.nspname)||'.'||quote_ident(coll.collname) END
        FROM pg_attribute a JOIN pg_type t ON t.oid=a.atttypid
        LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        LEFT JOIN pg_collation coll ON coll.oid=a.attcollation
        LEFT JOIN pg_namespace n ON n.oid=coll.collnamespace
        WHERE a.attrelid=$1 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum",
        &[&oid]).await.map_err(map_error)? {
        let name: String = row.get(0);
        let data_type: String = row.get(1);
        let nullable: bool = row.get(2);
        let default_expr: Option<String> = row.get(3);
        let mut definition = format!("{} {data_type}", quote_ident(ENGINE, &name));
        if let Some(collation) = row.get::<_, Option<&str>>(7) {
            definition.push_str(&format!(" COLLATE {collation}"));
        }
        if !nullable { definition.push_str(" NOT NULL"); }
        let identity: &str = row.get(5);
        let generated: &str = row.get(6);
        if !identity.is_empty() {
            let when = if identity == "a" { "ALWAYS" } else { "BY DEFAULT" };
            definition.push_str(&format!(" GENERATED {when} AS IDENTITY"));
        } else if let Some(expr) = &default_expr {
            match generated {
                "s" => definition.push_str(&format!(" GENERATED ALWAYS AS ({expr}) STORED")),
                "v" => definition.push_str(&format!(" GENERATED ALWAYS AS ({expr}) VIRTUAL")),
                _ => definition.push_str(&format!(" DEFAULT {expr}")),
            }
        }
        definitions.push(definition);
        columns.push(ColumnInfo {
            is_generated: !generated.is_empty() || identity == "a",
            is_primary_key: pk.contains(&name),
            is_foreign_key: foreign_keys.iter().any(|fk| fk.columns.contains(&name)),
            name, data_type, nullable, default_expr, comment: row.get(4), extra: None,
        });
    }
    definitions.extend(constraints);
    let qualified = quote_qualified(ENGINE, Some(schema), name);
    let ddl = if kind == ObjectKind::View {
        let view: String = client
            .query_one("SELECT pg_get_viewdef($1::oid, true)", &[&oid])
            .await
            .map_err(map_error)?
            .get(0);
        let keyword = if relkind == "m" {
            "MATERIALIZED VIEW"
        } else {
            "VIEW"
        };
        format!("CREATE {keyword} {qualified} AS\n{view}")
    } else {
        let table = match rel.get::<_, &str>(2) {
            "u" => "UNLOGGED TABLE",
            "t" => "TEMPORARY TABLE",
            _ => "TABLE",
        };
        let partition = rel
            .get::<_, Option<&str>>(3)
            .map(|expr| format!(" PARTITION BY {expr}"))
            .unwrap_or_default();
        let mut sql = format!(
            "CREATE {table} {qualified} (\n    {}\n){partition};",
            definitions.join(",\n    ")
        );
        for index in index_ddl {
            sql.push_str(&format!("\n{index};"));
        }
        sql
    };
    Ok(TableStructure {
        schema: Some(schema.into()),
        name: name.into(),
        kind,
        columns,
        indexes,
        foreign_keys,
        check_constraints: checks,
        ddl,
    })
}

fn fk_action(code: &str) -> Option<String> {
    Some(
        match code {
            "a" => "NO ACTION",
            "r" => "RESTRICT",
            "c" => "CASCADE",
            "n" => "SET NULL",
            "d" => "SET DEFAULT",
            _ => return None,
        }
        .into(),
    )
}

const INHERITED_ROWS_REASON: &str =
    "PostgreSQL inheritance parents do not have a unique row key across child tables";

async fn relation_kind(
    client: &impl GenericClient,
    schema: &str,
    table: &str,
) -> Result<(bool, bool), AppError> {
    let row = client.query_opt("
        SELECT c.relkind='p', c.relkind='r' AND EXISTS(SELECT 1 FROM pg_inherits WHERE inhparent=c.oid)
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relname=$2", &[&schema, &table]).await.map_err(map_error)?;
    Ok(row.map(|row| (row.get(0), row.get(1))).unwrap_or_default())
}

fn ensure_reliable_identity(inheritance_parent: bool) -> Result<(), AppError> {
    if inheritance_parent {
        Err(AppError::Validation(INHERITED_ROWS_REASON.into()))
    } else {
        Ok(())
    }
}

async fn relation_pk(
    client: &impl GenericClient,
    schema: &str,
    name: &str,
) -> Result<Vec<String>, AppError> {
    let row = client
        .query_opt(
            "
        SELECT ARRAY(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY k(attnum,n)
                     JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum
                     WHERE k.n <= i.indnkeyatts ORDER BY k.n)
        FROM pg_class c JOIN pg_namespace ns ON ns.oid=c.relnamespace
        LEFT JOIN pg_index i ON i.indrelid=c.oid AND i.indisprimary
        WHERE ns.nspname=$1 AND c.relname=$2 AND c.relkind IN ('r','p','f')",
            &[&schema, &name],
        )
        .await
        .map_err(map_error)?;
    Ok(row.map(|row| row.get(0)).unwrap_or_default())
}

async fn browse_rows(
    client: &Client,
    sql: &str,
    cells: &[CellValue],
) -> Result<Vec<Row>, AppError> {
    let params = bind(cells);
    let params: Vec<&(dyn ToSql + Sync)> = params.iter().map(|value| value as _).collect();
    client.query(sql, &params).await.map_err(map_error)
}

#[async_trait]
impl DatabaseDriver for PostgresDriver {
    fn engine(&self) -> Engine {
        ENGINE
    }

    fn is_read_only(&self) -> bool {
        self.settings.read_only
    }

    async fn current_database(&self) -> Result<Option<String>, AppError> {
        self.run_browse_timed(async {
            let client = self.browsing().await?;
            let name: Option<String> = client
                .query_one("SELECT current_database()::text", &[])
                .await
                .map_err(map_error)?
                .try_get(0)
                .map_err(map_error)?;
            Ok(name.filter(|value| !value.is_empty()))
        })
        .await
    }

    async fn server_version(&self) -> Result<Option<String>, AppError> {
        self.run_browse_timed(async {
            let client = self.browsing().await?;
            let version: Option<String> = client
                .query_one("SELECT version()::text", &[])
                .await
                .map_err(map_error)?
                .try_get(0)
                .map_err(map_error)?;
            Ok(version
                .map(|value| value.trim().to_owned())
                .filter(|value| !value.is_empty()))
        })
        .await
    }

    async fn list_databases(&self) -> Result<Vec<String>, AppError> {
        self.run_browse_timed(async {
            let client = self.browsing().await?;
            let rows = client
                .query(
                    "SELECT datname FROM pg_database \
                     WHERE datistemplate = false AND datallowconn = true \
                     ORDER BY datname",
                    &[],
                )
                .await
                .map_err(map_error)?;
            Ok(rows.into_iter().map(|row| row.get(0)).collect())
        })
        .await
    }

    async fn switch_database(&self, database: &str) -> Result<Option<String>, AppError> {
        let database = database.trim();
        if database.is_empty() {
            return Err(AppError::Validation("Database name is required".into()));
        }
        self.sessions.check_open()?;
        let mut next_config = self.settings.config_snapshot()?;
        next_config.dbname(database);
        let (new_client, new_transport) = self.settings.open_with_config(&next_config).await?;
        let resolved = match new_client
            .query_one("SELECT current_database()::text", &[])
            .await
            .map_err(map_error)
            .and_then(|row| row.try_get::<_, Option<String>>(0).map_err(map_error))
        {
            Ok(name) => name
                .filter(|value| !value.is_empty())
                .or_else(|| Some(database.to_owned())),
            Err(err) => {
                new_transport.abort();
                return Err(err);
            }
        };

        let (old_transport, old_sessions) = {
            let mut browse = self.browse.lock().await;
            let drained = if browse.is_none() {
                Err(AppError::Connection(
                    "PostgreSQL connection is closed".into(),
                ))
            } else {
                self.sessions.drain()
            };
            let old_sessions = match drained {
                Ok(sessions) => sessions,
                Err(err) => {
                    new_transport.abort();
                    return Err(err);
                }
            };
            {
                let mut config = self
                    .settings
                    .config
                    .write()
                    .map_err(|_| AppError::Connection("PostgreSQL config lock poisoned".into()))?;
                *config = next_config;
            }
            let prev = {
                let mut transport = self.browsing_transport.lock().map_err(|_| {
                    AppError::Connection("PostgreSQL transport lock poisoned".into())
                })?;
                std::mem::replace(&mut *transport, new_transport)
            };
            *browse = Some(new_client);
            (prev, old_sessions)
        };
        old_transport.abort();

        let _ = futures_util::future::join_all(old_sessions.iter().map(|session| session.close()))
            .await;
        Ok(resolved)
    }

    async fn introspect_schema(&self) -> Result<SchemaTree, AppError> {
        self.run_browse_timed(async {
        let client = self.browsing().await?;
        let mut schemas = BTreeMap::new();
        for row in client
            .query(
                "
            SELECT nspname FROM pg_namespace
            WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema'
            AND has_schema_privilege(oid, 'USAGE') ORDER BY nspname",
                &[],
            )
            .await
            .map_err(map_error)?
        {
            let name: String = row.get(0);
            schemas.insert(name.clone(), new_schema(name));
        }
        for row in client.query("
            SELECT n.nspname, c.relname, c.relkind::text, c.reltuples::float8,
                   ARRAY(SELECT a.attname FROM pg_attribute a
                         WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum),
                   ARRAY(SELECT a.attname FROM pg_index i, unnest(i.indkey) WITH ORDINALITY k(attnum,n)
                         JOIN pg_attribute a ON a.attnum=k.attnum
                         WHERE i.indrelid=c.oid AND a.attrelid=c.oid AND i.indisprimary
                               AND k.n <= i.indnkeyatts ORDER BY k.n)
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE c.relkind IN ('r','p','v','m','f') AND n.nspname NOT LIKE 'pg_%'
                  AND n.nspname <> 'information_schema' ORDER BY n.nspname,c.relname", &[]).await.map_err(map_error)? {
            let schema: String = row.get(0);
            let Some(node) = schemas.get_mut(&schema) else { continue };
            let kind = kind_of(row.get(2));
            let estimate: f64 = row.get(3);
            let table = TableSummary {
                schema: Some(schema), name: row.get(1), kind, columns: row.get(4), primary_key: row.get(5),
                estimated_rows: (estimate >= 0.0 && kind == ObjectKind::Table).then_some(estimate as u64),
            };
            if kind == ObjectKind::View { node.views.push(table); } else { node.tables.push(table); }
        }
        for row in client
            .query(
                "
            SELECT ns.nspname, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
            FROM pg_proc p JOIN pg_namespace ns ON ns.oid=p.pronamespace
            WHERE p.prokind IN ('f','p','w') AND ns.nspname NOT LIKE 'pg_%'
                  AND ns.nspname <> 'information_schema' ORDER BY 1,2",
                &[],
            )
            .await
            .map_err(map_error)?
        {
            if let Some(node) = schemas.get_mut(row.get::<_, &str>(0)) {
                node.functions.push(row.get(1));
            }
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
        self.run_browse_timed(async {
            let client = self.browsing().await?;
            let schema = effective_schema(&client, schema).await?;
            read_structure(&client, &schema, table).await
        })
        .await
    }

    async fn get_object_definition(
        &self,
        kind: ObjectKind,
        schema: Option<&str>,
        name: &str,
    ) -> Result<ObjectDefinition, AppError> {
        self.run_browse_timed(async {
            let client = self.browsing().await?;
        let schema = effective_schema(&client, schema).await?;
        let (object_name, signature, definition_sql) = if kind == ObjectKind::Function {
            let rows = client.query("
                SELECT p.proname, p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')',
                       pg_get_functiondef(p.oid)
                FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                WHERE n.nspname=$1 AND p.prokind IN ('f','p','w') AND
                    (p.proname=$2 OR p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'=$2)
                ORDER BY p.oid LIMIT 2", &[&schema, &name]).await.map_err(map_error)?;
            let [row] = rows.as_slice() else {
                return Err(AppError::Validation(format!(
                    "function '{name}' was not found or is overloaded; use its full signature"
                )));
            };
            (row.get(0), Some(row.get(1)), row.get(2))
        } else {
            let structure = read_structure(&client, &schema, name).await?;
            if structure.kind != kind {
                return Err(AppError::Validation(format!(
                    "unexpected object kind for '{name}'"
                )));
            }
            (structure.name, None, structure.ddl)
        };
        Ok(ObjectDefinition {
            kind,
            schema: Some(schema),
            name: object_name,
            signature,
            definition_sql,
        })
        })
        .await
    }

    async fn fetch_table_page(&self, req: &TablePageRequest) -> Result<TablePage, AppError> {
        self.run_browse_timed(async {
            let client = self.browsing().await?;
        let schema = effective_schema(&client, req.schema.as_deref()).await?;
        let mut req = req.clone();
        req.schema = Some(schema.clone());
        let structure = read_structure(&client, &schema, &req.table).await?;
        let mut query = build_table_select(ENGINE, &req)?;
        project_table_columns(ENGINE, &structure.columns, &mut query.sql);
        let rows = browse_rows(&client, &query.sql, &query.params).await?;
        let rows = rows.iter().map(row_cells).collect::<Result<Vec<_>, _>>()?;
        let estimate: Option<f64> = client
            .query_opt(
                "
            SELECT c.reltuples::float8 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname=$1 AND c.relname=$2",
                &[&schema, &req.table],
            )
            .await
            .map_err(map_error)?
            .map(|row| row.get(0));
        let (_, inheritance_parent) = relation_kind(&*client, &schema, &req.table).await?;
        let estimate = large_table_estimate(
            &req,
            structure.kind,
            estimate
                .filter(|_| !inheritance_parent)
                .filter(|value| *value >= 0.0)
                .map(|value| value as u64),
            rows.len(),
        );
        let count = if let Some(estimate) = estimate {
            estimate
        } else {
            let count = build_table_count(ENGINE, &req)?;
            let rows = browse_rows(&client, &count.sql, &count.params).await?;
            rows[0].get::<_, i64>(0) as u64
        };
        let mut page = table_page(
            &req,
            structure,
            rows,
            count,
            estimate.is_some(),
            self.is_read_only(),
        );
        if inheritance_parent {
            page.row_keys.clear();
            page.editable = false;
            page.read_only_reason = Some(INHERITED_ROWS_REASON.into());
        }
        Ok(page)
        })
        .await
    }

    async fn fetch_table_cell_value(
        &self,
        req: &TableCellFetchRequest,
    ) -> Result<CellValue, AppError> {
        self.run_browse_timed(async {
            let client = self.browsing().await?;
        let schema = effective_schema(&client, req.schema.as_deref()).await?;
        validate_ident("column", &req.column)?;
        validate_row_key(&req.pk, &relation_pk(&*client, &schema, &req.table).await?)?;
        let (partitioned, inheritance_parent) =
            relation_kind(&*client, &schema, &req.table).await?;
        ensure_reliable_identity(inheritance_parent)?;
        let column = quote_ident(ENGINE, &req.column);
        let mut query = keyed_select(ENGINE, Some(&schema), &req.table, &column, &req.pk)?;
        if !partitioned {
            query
                .sql
                .insert_str(format!("SELECT {column} FROM ").len(), "ONLY ");
        }
        let rows = browse_rows(&client, &query.sql, &query.params).await?;
        let row = rows
            .first()
            .ok_or_else(|| AppError::Validation("target row not found for primary key".into()))?;
        row_cell(row, 0)
        })
        .await
    }

    async fn peek_foreign_key(&self, req: &FkPeekRequest) -> Result<Option<RowRecord>, AppError> {
        self.run_browse_timed(async {
            let client = self.browsing().await?;
        let key = fk_key(req)?;
        let schema = effective_schema(&client, req.referenced_schema.as_deref()).await?;
        let (partitioned, _) = relation_kind(&*client, &schema, &req.referenced_table).await?;
        let mut query = keyed_select(ENGINE, Some(&schema), &req.referenced_table, "*", &key)?;
        if !partitioned {
            query.sql.insert_str("SELECT * FROM ".len(), "ONLY ");
        }
        let rows = browse_rows(&client, &query.sql, &query.params).await?;
        rows.first()
            .map(|row| {
                Ok(RowRecord {
                    columns: row
                        .columns()
                        .iter()
                        .map(|column| column.name().to_owned())
                        .collect(),
                    values: row_cells(row)?.iter().map(truncate_cell_for_page).collect(),
                })
            })
            .transpose()
        })
        .await
    }

    async fn preview_staged_changes(
        &self,
        schema: Option<&str>,
        table: &str,
        ops: &[StagedOp],
    ) -> Result<Vec<String>, AppError> {
        let client = self.browsing().await?;
        let schema = effective_schema(&client, schema).await?;
        let (_, inheritance_parent) = relation_kind(&*client, &schema, table).await?;
        ensure_reliable_identity(inheritance_parent)?;
        crate::sql::dml::render_staged_preview(ENGINE, Some(&schema), table, ops)
    }

    async fn commit_staged_changes(
        &self,
        schema: Option<&str>,
        name: &str,
        ops: &[StagedOp],
    ) -> Result<CommitSummary, AppError> {
        if self.is_read_only() {
            return Err(AppError::ReadOnlyBlocked);
        }
        let started = Instant::now();
        let mut summary = empty_commit();
        if ops.is_empty() {
            return Ok(summary);
        }
        let mut client = self.browsing().await?;
        let schema = effective_schema(&client, schema).await?;
        let table = quote_qualified(ENGINE, Some(&schema), name);
        let (delete_count, update_count) = staged_key_counts(ops);
        let statements = build_staged_statements(ENGINE, Some(&schema), name, ops)?;
        let transaction = client.transaction().await.map_err(map_error)?;
        // Acquire ACCESS SHARE so concurrent DDL cannot alter table identity
        // while only requiring SELECT privilege (unblocking SELECT+INSERT roles).
        transaction
            .batch_execute(&format!("LOCK TABLE ONLY {table} IN ACCESS SHARE MODE"))
            .await
            .map_err(map_error)?;
        let (_, inheritance_parent) = relation_kind(&transaction, &schema, name).await?;
        ensure_reliable_identity(inheritance_parent)?;
        let key = relation_pk(&transaction, &schema, name).await?;
        if key.is_empty() {
            return Err(AppError::Validation(
                "staged changes require a table primary key".into(),
            ));
        }
        validate_staged_keys(ops, &key)?;
        let outcome = async {
            for (i, statement) in statements.iter().enumerate() {
                let params = bind(&statement.params);
                let params: Vec<&(dyn ToSql + Sync)> =
                    params.iter().map(|value| value as _).collect();
                let affected = transaction
                    .execute(&statement.sql, &params)
                    .await
                    .map_err(map_error)?;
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
        drop(self.browsing().await?);
        let client = self.settings.open().await?;
        let mut req = req.clone();
        req.schema = Some(effective_schema(&client, req.schema.as_deref()).await?);
        let query = build_export_query(ENGINE, &req)?;
        let cancel_token = client.cancel_token();
        let cancel_query = || cancel_token.cancel_query(self.settings.tls.clone());
        let statement = tokio::select! {
            _ = wait_for_cancel(&cancel) => {
                let _ = cancel_query().await;
                return Err(AppError::QueryCancelled);
            }
            result = client.prepare(&query.sql) => result.map_err(map_error)?,
        };
        let params = bind(&query.params);
        let stream = tokio::select! {
            _ = wait_for_cancel(&cancel) => {
                let _ = cancel_query().await;
                return Err(AppError::QueryCancelled);
            }
            result = client.query_raw(&statement, params) => result.map_err(map_error)?,
        };
        let columns = statement
            .columns()
            .iter()
            .map(|column| column.name().to_owned())
            .collect();
        let (send, writer) = export_writer(req, ENGINE, columns, cancel.clone(), on_progress);
        tokio::pin!(stream);
        loop {
            let row = tokio::select! {
                _ = wait_for_cancel(&cancel) => {
                    let _ = cancel_query().await;
                    break;
                }
                result = stream.try_next() => result,
            };
            let next = match row {
                Ok(Some(row)) => row_cells(&row),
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
        let connected = self.browsing().await?;
        let (client, transport) = self.settings.open_with_transport().await?;
        let cancel = client.cancel_token();
        let session = Arc::new(PostgresSession {
            client: Mutex::new(Some(client)),
            active: Mutex::default(),
            in_transaction: AtomicBool::default(),
            buffer: ResultBufferStore::new(),
            cancel,
            transport,
            closed: AtomicBool::new(false),
            read_only: self.is_read_only(),
            tls: self.settings.tls.clone(),
        });
        self.sessions.register(&session)?;
        drop(connected);
        Ok(session)
    }

    async fn create_database(&self, req: &CreateDatabaseRequest) -> Result<(), AppError> {
        if self.is_read_only() {
            return Err(AppError::ReadOnlyBlocked);
        }
        let statements = crate::sql::ddl::render_create_database(ENGINE, req)?;
        let client = self.browsing().await?;
        for sql in &statements {
            client.batch_execute(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn drop_database(&self, name: &str) -> Result<(), AppError> {
        if self.is_read_only() {
            return Err(AppError::ReadOnlyBlocked);
        }
        let statements = crate::sql::ddl::render_drop_database(ENGINE, name)?;
        let target = name.trim();
        let client = self.browsing().await?;
        let active: Option<String> = client
            .query_one("SELECT current_database()::text", &[])
            .await
            .map_err(map_error)?
            .try_get(0)
            .map_err(map_error)?;
        if active.as_deref() == Some(target) {
            return Err(AppError::Validation(
                "Switch to another database before dropping the currently active database".into(),
            ));
        }
        for sql in &statements {
            client.batch_execute(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn create_table(&self, req: &CreateTableRequest) -> Result<(), AppError> {
        if self.is_read_only() {
            return Err(AppError::ReadOnlyBlocked);
        }
        let mut client = self.browsing().await?;
        let schema = effective_schema(&client, req.schema.as_deref()).await?;
        let mut resolved = req.clone();
        resolved.schema = Some(schema);
        let statements = crate::sql::ddl::render_create_table(ENGINE, &resolved)?;
        let tx = client.transaction().await.map_err(map_error)?;
        for sql in &statements {
            tx.batch_execute(sql).await.map_err(map_error)?;
        }
        tx.commit().await.map_err(map_error)?;
        Ok(())
    }

    async fn rename_table(
        &self,
        schema: Option<&str>,
        old_name: &str,
        new_name: &str,
    ) -> Result<(), AppError> {
        if self.is_read_only() {
            return Err(AppError::ReadOnlyBlocked);
        }
        let client = self.browsing().await?;
        let schema = effective_schema(&client, schema).await?;
        let statements =
            crate::sql::ddl::render_rename_table(ENGINE, Some(&schema), old_name, new_name)?;
        for sql in &statements {
            client.batch_execute(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn truncate_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError> {
        if self.is_read_only() {
            return Err(AppError::ReadOnlyBlocked);
        }
        let client = self.browsing().await?;
        let schema = effective_schema(&client, schema).await?;
        let statements = crate::sql::ddl::render_truncate_table(ENGINE, Some(&schema), table)?;
        for sql in &statements {
            client.batch_execute(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn drop_table(&self, schema: Option<&str>, table: &str) -> Result<(), AppError> {
        if self.is_read_only() {
            return Err(AppError::ReadOnlyBlocked);
        }
        let client = self.browsing().await?;
        let schema = effective_schema(&client, schema).await?;
        let statements = crate::sql::ddl::render_drop_table(ENGINE, Some(&schema), table)?;
        for sql in &statements {
            client.batch_execute(sql).await.map_err(map_error)?;
        }
        Ok(())
    }

    async fn apply_table_ddl(
        &self,
        schema: Option<&str>,
        table: &str,
        ops: &[TableDdlOp],
    ) -> Result<(), AppError> {
        if self.is_read_only() {
            return Err(AppError::ReadOnlyBlocked);
        }
        if ops.is_empty() {
            return Ok(());
        }
        let mut client = self.browsing().await?;
        let schema = effective_schema(&client, schema).await?;
        let statements = crate::sql::ddl::render_table_ddl(ENGINE, Some(&schema), table, ops)?;
        if statements.is_empty() {
            return Ok(());
        }
        let tx = client.transaction().await.map_err(map_error)?;
        for sql in &statements {
            tx.batch_execute(sql).await.map_err(map_error)?;
        }
        tx.commit().await.map_err(map_error)?;
        Ok(())
    }

    async fn disconnect(&self) -> Result<(), AppError> {
        self.disconnected.store(true, Ordering::SeqCst);
        let sessions = self.sessions.take()?;
        let _ =
            futures_util::future::join_all(sessions.iter().map(|session| session.close())).await;
        if let Ok(transport) = self.browsing_transport.lock() {
            transport.abort();
        }
        if let Ok(mut browse) = tokio::time::timeout(CLOSE_TIMEOUT, self.browse.lock()).await {
            browse.take();
        }
        if let Some(tunnel) = self.tunnel.lock().await.take() {
            tunnel.close().await;
        }
        Ok(())
    }
}

struct PostgresSession {
    client: Mutex<Option<Client>>,
    active: Mutex<Option<ActiveExecution>>,
    in_transaction: AtomicBool,
    buffer: ResultBufferStore,
    cancel: CancelToken,
    transport: tokio::task::AbortHandle,
    closed: AtomicBool,
    read_only: bool,
    tls: MakeRustlsConnect,
}

/// Recognizes successful transaction commands, including savepoints and transaction chaining.
fn update_transaction(state: &AtomicBool, mut sql: &str) {
    let mut words = Vec::new();
    while words.len() < 6 {
        sql = sql.trim_start();
        if let Some(rest) = sql.strip_prefix("--") {
            sql = rest.split_once('\n').map_or("", |(_, next)| next);
        } else if let Some(rest) = sql.strip_prefix("/*") {
            let mut depth = 1;
            let mut remaining = rest.as_bytes();
            while let [first, second, ..] = remaining {
                match (*first, *second) {
                    (b'/', b'*') => {
                        depth += 1;
                        remaining = &remaining[2..];
                    }
                    (b'*', b'/') => {
                        remaining = &remaining[2..];
                        depth -= 1;
                        if depth == 0 {
                            break;
                        }
                    }
                    _ => remaining = &remaining[1..],
                }
            }
            if depth != 0 {
                break;
            }
            sql = &rest[rest.len() - remaining.len()..];
        } else {
            let end = sql
                .find(|ch: char| !ch.is_ascii_alphabetic())
                .unwrap_or(sql.len());
            if end == 0 {
                break;
            }
            words.push(sql[..end].to_ascii_uppercase());
            sql = &sql[end..];
        }
    }
    let get = |idx: usize| words.get(idx).map(String::as_str).unwrap_or_default();
    match get(0) {
        "BEGIN" => state.store(true, Ordering::Release),
        "START" if get(1) == "TRANSACTION" => state.store(true, Ordering::Release),
        "COMMIT" | "END" | "ABORT" | "ROLLBACK" => {
            if get(1) == "PREPARED" || get(1) == "TO" || get(2) == "TO" {
                return;
            }
            let chain = words
                .windows(2)
                .any(|pair| pair[0] == "AND" && pair[1] == "CHAIN");
            state.store(chain, Ordering::Release);
        }
        "PREPARE" if get(1) == "TRANSACTION" => state.store(false, Ordering::Release),
        _ => {}
    }
}

async fn execute_one(
    client: &Client,
    sql: &str,
    limit: usize,
    budget: &mut ResultRowBudget,
    active: &Mutex<Option<ActiveExecution>>,
    restore_read_only: bool,
) -> Result<StatementData, AppError> {
    if restore_read_only {
        // Session functions can change defaults. Reassert the access mode before
        // each autocommit statement while leaving explicit READ ONLY blocks intact.
        client
            .batch_execute("SET default_transaction_read_only = on")
            .await
            .map_err(|err| statement_error(err, sql))?;
    }
    let statement = client
        .prepare(sql)
        .await
        .map_err(|err| statement_error(err, sql))?;
    let columns: Vec<_> = statement
        .columns()
        .iter()
        .map(|column| column.name().to_owned())
        .collect();
    let query = client.query_raw(&statement, std::iter::empty::<&str>());
    tokio::pin!(query);
    let submitted = {
        let execution = active.lock().await;
        if execution
            .as_ref()
            .is_some_and(|execution| execution.cancel_requested)
        {
            return Err(AppError::QueryCancelled);
        }
        // Poll once under the lock to queue the prepared query before a cancel
        // request can be acknowledged. Do not wait for the response under it.
        futures_util::poll!(query.as_mut())
    };
    let stream = match submitted {
        std::task::Poll::Ready(result) => result,
        std::task::Poll::Pending => query.await,
    }
    .map_err(|err| statement_error(err, sql))?;
    tokio::pin!(stream);
    let mut rows = Vec::new();
    let mut truncated = false;
    while let Some(row) = stream
        .try_next()
        .await
        .map_err(|err| statement_error(err, sql))?
    {
        if !truncated && rows.len() < limit {
            let cells = row_cells(&row)?;
            if budget.retain(&cells) {
                rows.push(cells);
                continue;
            }
        }
        truncated = true;
    }
    let affected = if columns.is_empty() {
        stream.rows_affected()
    } else {
        None
    };
    Ok(StatementData {
        columns,
        rows,
        affected,
        truncated,
    })
}

#[async_trait]
impl SqlSession for PostgresSession {
    async fn execute_statements(
        &self,
        exec_id: &str,
        statements: Vec<String>,
        limit: usize,
    ) -> Result<ExecutionBatchResult, AppError> {
        let guard = self.client.lock().await;
        let client = guard
            .as_ref()
            .filter(|_| !self.closed.load(Ordering::Acquire))
            .ok_or_else(|| AppError::Connection("PostgreSQL session is closed".into()))?;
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
                Ok(command) => {
                    let restore_read_only = self.read_only && !self.in_transaction();
                    let result = execute_one(
                        client,
                        command,
                        limit,
                        &mut budget,
                        &self.active,
                        restore_read_only,
                    )
                    .await;
                    if result.is_ok() && !self.closed.load(Ordering::Acquire) {
                        update_transaction(&self.in_transaction, command);
                    }
                    result
                }
                Err(err) => Err(err),
            };
            let failed = result.is_err();
            if !self.closed.load(Ordering::Acquire) {
                results.push(statement_result(
                    &self.buffer,
                    sql,
                    limit,
                    statement_started,
                    result,
                ));
            }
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
            tokio::time::timeout(CLOSE_TIMEOUT, self.cancel.cancel_query(self.tls.clone()))
                .await
                .map_err(|_| AppError::Connection("PostgreSQL cancellation timed out".into()))?
                .map_err(connection_error)?;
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
        self.closed.store(true, Ordering::Release);
        if let Ok(active) = self.active.try_lock() {
            if active.is_some() {
                let _ = tokio::time::timeout(
                    CLOSE_TIMEOUT / 2,
                    self.cancel.cancel_query(self.tls.clone()),
                )
                .await;
            }
        }
        self.transport.abort();
        if let Ok(mut client) = tokio::time::timeout(CLOSE_TIMEOUT, self.client.lock()).await {
            client.take();
        }
        self.buffer.clear();
        self.in_transaction.store(false, Ordering::Release);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_config_ignores_blank_username_and_database() {
        let profile = ConnectionProfile {
            id: "pg".into(),
            name: "PG".into(),
            engine: Engine::Postgres,
            host: Some("localhost".into()),
            port: Some(5432),
            database: Some("   ".into()),
            username: Some(String::new()),
            file_path: None,
            ssl_mode: SslMode::Prefer,
            ca_cert_path: Some("  ".into()),
            ssh: None,
            env_tag: None,
            folder: None,
            read_only: false,
            save_secret: false,
            last_connected_at: None,
        };
        let config = build_config(&profile, None, None).unwrap();
        assert_eq!(config.get_user(), None);
        assert_eq!(config.get_dbname(), None);

        let populated = ConnectionProfile {
            database: Some("  analytics ".into()),
            username: Some(" alice ".into()),
            ..profile
        };
        let populated_config = build_config(&populated, None, None).unwrap();
        assert_eq!(populated_config.get_user(), Some("alice"));
        assert_eq!(populated_config.get_dbname(), Some("analytics"));
    }
}
