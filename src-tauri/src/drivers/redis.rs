use std::fs;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use redis::aio::MultiplexedConnection;
use redis::{
    Client, ConnectionAddr, ConnectionInfo, ProtocolVersion, RedisConnectionInfo, RedisError,
    TlsCertificates, Value,
};
use tokio::sync::Mutex;
use uuid::Uuid;

use super::network::{endpoint, non_empty};
use super::{DatabaseDriver, ExportProgressFn, SqlSession};
use crate::error::AppError;
use crate::ssh::SshTunnel;
use crate::types::{
    CellValue, CommitSummary, ConnectionProfile, CreateDatabaseRequest, CreateTableRequest, Engine,
    ExportSummary, FkPeekRequest, ObjectDefinition, ObjectKind, RedisCommandBatchResult,
    RedisCommandLineResult, RedisHashEntry, RedisKeyDetail, RedisKeySummary, RedisKeyValue,
    RedisScanResult, RedisSetKeyRequest, RedisStreamEntry, RedisZSetEntry, RowRecord, SchemaTree,
    SslMode, StagedOp, TableCellFetchRequest, TableDdlOp, TableExportRequest, TablePage,
    TablePageRequest, TableStructure,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_STRING_BYTES: usize = 256 * 1024;
const MAX_BINARY_PREVIEW_BYTES: usize = 512;
const DEFAULT_SCAN_COUNT: u32 = 200;
const MAX_SCAN_COUNT: u32 = 1_000;
const DEFAULT_COLLECTION_COUNT: u32 = 200;
const MAX_COLLECTION_COUNT: u32 = 1_000;
const DEFAULT_DATABASE_COUNT: usize = 16;
const MAX_DATABASE_COUNT: usize = 64;

fn connection_error(err: impl std::fmt::Display) -> AppError {
    AppError::Connection(format!("Redis: {err}"))
}

fn is_connection_failure(err: &RedisError) -> bool {
    err.is_timeout()
        || err.is_io_error()
        || err.is_connection_dropped()
        || err.is_connection_refusal()
}

fn command_error(err: RedisError) -> AppError {
    if is_connection_failure(&err) {
        connection_error(err)
    } else {
        AppError::Sql {
            message: err.to_string(),
            line: None,
            column: None,
        }
    }
}

pub(crate) fn parse_db_index(raw: Option<&str>) -> Result<i64, AppError> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(0);
    };
    let digits = trimmed
        .strip_prefix("db")
        .or_else(|| trimmed.strip_prefix("DB"))
        .unwrap_or(trimmed);
    let idx = digits.parse::<i64>().map_err(|_| {
        AppError::Validation(format!(
            "Redis database must be a numeric index (e.g. 0 or db0), got '{trimmed}'"
        ))
    })?;
    if !(0..=255).contains(&idx) {
        return Err(AppError::Validation(
            "Redis database index must be between 0 and 255".into(),
        ));
    }
    Ok(idx)
}

pub(crate) fn parse_info_server_version(info: &str) -> Option<String> {
    let mut valkey: Option<&str> = None;
    let mut redis_ver: Option<&str> = None;
    for line in info.lines() {
        let line = line.trim();
        if let Some(rest) = line.strip_prefix("valkey_version:") {
            let v = rest.trim();
            if !v.is_empty() {
                valkey = Some(v);
            }
        } else if let Some(rest) = line.strip_prefix("redis_version:") {
            let v = rest.trim();
            if !v.is_empty() {
                redis_ver = Some(v);
            }
        }
    }
    if let Some(v) = valkey {
        return Some(format!("Valkey {v}"));
    }
    redis_ver.map(|v| format!("Redis {v}"))
}

pub(crate) fn parse_redis_command_line(line: &str) -> Result<Vec<String>, AppError> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = line.chars().peekable();

    while let Some(ch) = chars.next() {
        match quote {
            Some(q) => {
                if ch == '\\' && q == '"' {
                    match chars.next() {
                        Some('n') => current.push('\n'),
                        Some('r') => current.push('\r'),
                        Some('t') => current.push('\t'),
                        Some('\\') => current.push('\\'),
                        Some('"') => current.push('"'),
                        Some(other) => {
                            current.push('\\');
                            current.push(other);
                        }
                        None => {
                            return Err(AppError::Validation(
                                "Unterminated escape sequence in Redis command".into(),
                            ));
                        }
                    }
                } else if ch == q {
                    quote = None;
                } else {
                    current.push(ch);
                }
            }
            None => {
                if ch.is_whitespace() {
                    if in_token {
                        args.push(std::mem::take(&mut current));
                        in_token = false;
                    }
                } else if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    in_token = true;
                } else if ch == '#' && !in_token && args.is_empty() {
                    break;
                } else {
                    current.push(ch);
                    in_token = true;
                }
            }
        }
    }

    if quote.is_some() {
        return Err(AppError::Validation(
            "Unterminated quote in Redis command".into(),
        ));
    }
    if in_token {
        args.push(current);
    }
    Ok(args)
}

pub(crate) fn is_blocking_redis_command(args: &[String]) -> bool {
    let Some(cmd) = args.first() else {
        return false;
    };
    let upper = cmd.to_ascii_uppercase();
    if matches!(
        upper.as_str(),
        "SUBSCRIBE"
            | "PSUBSCRIBE"
            | "SSUBSCRIBE"
            | "MONITOR"
            | "BLPOP"
            | "BRPOP"
            | "BLMOVE"
            | "BRPOPLPUSH"
            | "BLMPOP"
            | "BZPOPMIN"
            | "BZPOPMAX"
            | "BZMPOP"
            | "WAIT"
            | "WAITAOF"
    ) {
        return true;
    }
    if matches!(upper.as_str(), "XREAD" | "XREADGROUP")
        && args.iter().any(|arg| arg.eq_ignore_ascii_case("BLOCK"))
    {
        return true;
    }
    false
}

pub(crate) fn is_readonly_redis_command(args: &[String]) -> bool {
    let Some(cmd) = args.first() else {
        return true;
    };
    let upper = cmd.to_ascii_uppercase();
    match upper.as_str() {
        "PING" | "ECHO" | "INFO" | "DBSIZE" | "TIME" | "TYPE" | "TTL" | "PTTL"
        | "EXPIRETIME" | "PEXPIRETIME" | "EXISTS" | "GET" | "MGET" | "STRLEN" | "GETRANGE"
        | "SUBSTR" | "GETBIT" | "BITCOUNT" | "BITPOS" | "HGET" | "HMGET" | "HGETALL"
        | "HKEYS" | "HVALS" | "HLEN" | "HEXISTS" | "HSTRLEN" | "HSCAN" | "HRANDFIELD"
        | "LRANGE" | "LINDEX" | "LLEN" | "LPOS" | "SMEMBERS" | "SISMEMBER" | "SMISMEMBER"
        | "SCARD" | "SSCAN" | "SDIFF" | "SINTER" | "SINTERCARD" | "SUNION" | "SRANDMEMBER"
        | "ZRANGE" | "ZREVRANGE" | "ZRANGEBYSCORE" | "ZREVRANGEBYSCORE" | "ZRANGEBYLEX"
        | "ZREVRANGEBYLEX" | "ZSCORE" | "ZMSCORE" | "ZRANK" | "ZREVRANK" | "ZCARD"
        | "ZCOUNT" | "ZLEXCOUNT" | "ZSCAN" | "ZRANDMEMBER" | "XLEN" | "XRANGE"
        | "XREVRANGE" | "XINFO" | "XPENDING" | "SCAN" | "RANDOMKEY" | "PFCOUNT" | "GEOPOS"
        | "GEODIST" | "GEOHASH" | "GEOSEARCH" | "JSON.GET" | "JSON.MGET" | "JSON.TYPE"
        | "JSON.STRLEN" | "JSON.ARRLEN" | "JSON.OBJLEN" | "JSON.OBJKEYS" | "HELLO" => true,
        "MEMORY" => args.get(1).is_some_and(|sub| {
            matches!(
                sub.to_ascii_uppercase().as_str(),
                "USAGE" | "STATS" | "DOCTOR" | "MALLOC-STATS"
            )
        }),
        "OBJECT" => args.get(1).is_some_and(|sub| {
            matches!(
                sub.to_ascii_uppercase().as_str(),
                "ENCODING" | "FREQ" | "IDLETIME" | "REFCOUNT" | "HELP"
            )
        }),
        "CONFIG" => args
            .get(1)
            .is_some_and(|sub| sub.eq_ignore_ascii_case("GET")),
        "CLIENT" => args.get(1).is_some_and(|sub| {
            matches!(
                sub.to_ascii_uppercase().as_str(),
                "LIST" | "ID" | "INFO" | "GETNAME" | "GETREDIR"
            )
        }),
        "CLUSTER" => args.get(1).is_some_and(|sub| {
            matches!(
                sub.to_ascii_uppercase().as_str(),
                "INFO" | "NODES" | "SLOTS" | "SHARDS" | "MYID" | "KEYSLOT"
            )
        }),
        "COMMAND" => args.get(1).is_none_or(|sub| {
            matches!(
                sub.to_ascii_uppercase().as_str(),
                "COUNT" | "DOCS" | "INFO" | "LIST" | "GETKEYS"
            )
        }),
        "ACL" => args.get(1).is_some_and(|sub| {
            matches!(
                sub.to_ascii_uppercase().as_str(),
                "WHOAMI" | "LIST" | "USERS" | "CAT" | "GETUSER"
            )
        }),
        _ => false,
    }
}

fn bytes_to_display(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            let mut out = String::with_capacity(bytes.len() * 2);
            for &b in bytes {
                if b.is_ascii_graphic() || b == b' ' {
                    out.push(b as char);
                } else {
                    out.push_str(&format!("\\x{b:02x}"));
                }
            }
            out
        }
    }
}

pub(crate) fn format_redis_value(value: &Value) -> String {
    format_redis_value_indent(value, 0)
}

fn format_redis_value_indent(value: &Value, depth: usize) -> String {
    let pad = "  ".repeat(depth);
    match value {
        Value::Nil => "(nil)".into(),
        Value::Okay => "OK".into(),
        Value::Int(n) => format!("(integer) {n}"),
        Value::Double(d) => format!("(double) {d}"),
        Value::Boolean(b) => format!("(boolean) {b}"),
        Value::SimpleString(s) => s.clone(),
        Value::BulkString(bytes) => bytes_to_display(bytes),
        Value::VerbatimString { text, .. } => text.clone(),
        Value::BigNumber(n) => format!("(big number) {n:?}"),
        Value::ServerError(err) => format!("(error) {}", err.details().unwrap_or(err.code())),
        Value::Array(items) | Value::Set(items) => {
            if items.is_empty() {
                return "(empty array)".into();
            }
            items
                .iter()
                .enumerate()
                .map(|(i, item)| {
                    let rendered = format_redis_value_indent(item, depth + 1);
                    if rendered.contains('\n') {
                        format!("{pad}{}) \n{}", i + 1, rendered)
                    } else {
                        format!("{pad}{}) {}", i + 1, rendered)
                    }
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        Value::Map(entries) | Value::Attribute { data: _, attributes: entries } => {
            if entries.is_empty() {
                return "(empty map)".into();
            }
            entries
                .iter()
                .map(|(k, v)| {
                    format!(
                        "{pad}{} => {}",
                        format_redis_value_indent(k, depth + 1),
                        format_redis_value_indent(v, depth + 1)
                    )
                })
                .collect::<Vec<_>>()
                .join("\n")
        }
        Value::Push { kind, data } => {
            format!(
                "(push {kind:?}) {}",
                data.iter()
                    .map(|item| format_redis_value_indent(item, depth + 1))
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        }
    }
}

fn value_to_string(value: &Value) -> String {
    match value {
        Value::SimpleString(s) => s.clone(),
        Value::BulkString(bytes) => bytes_to_display(bytes),
        Value::Int(n) => n.to_string(),
        Value::Double(d) => d.to_string(),
        Value::Boolean(b) => b.to_string(),
        Value::Okay => "OK".into(),
        Value::Nil => String::new(),
        other => format_redis_value(other),
    }
}

fn value_to_i64(value: &Value, default: i64) -> i64 {
    match value {
        Value::Int(n) => *n,
        Value::BulkString(bytes) => std::str::from_utf8(bytes)
            .ok()
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(default),
        Value::SimpleString(s) => s.parse::<i64>().unwrap_or(default),
        _ => default,
    }
}

fn truncate_utf8_string(s: &str, max_bytes: usize) -> (String, bool) {
    if s.len() <= max_bytes {
        return (s.to_string(), false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (s[..end].to_string(), true)
}

#[derive(Clone)]
struct RedisConnectConfig {
    host: String,
    port: u16,
    username: Option<String>,
    password: Option<String>,
    ssl_mode: SslMode,
    ca_cert_pem: Option<Vec<u8>>,
}

impl RedisConnectConfig {
    fn build_client(&self, db: i64) -> Result<Client, AppError> {
        let addr = match self.ssl_mode {
            SslMode::Disable => ConnectionAddr::Tcp(self.host.clone(), self.port),
            SslMode::Prefer | SslMode::Require => ConnectionAddr::TcpTls {
                host: self.host.clone(),
                port: self.port,
                insecure: self.ca_cert_pem.is_none(),
                tls_params: None,
            },
            SslMode::VerifyCa | SslMode::VerifyFull => ConnectionAddr::TcpTls {
                host: self.host.clone(),
                port: self.port,
                insecure: false,
                tls_params: None,
            },
        };
        let info = ConnectionInfo {
            addr,
            redis: RedisConnectionInfo {
                db,
                username: self.username.clone(),
                password: self.password.clone(),
                protocol: ProtocolVersion::RESP2,
            },
        };
        if let Some(pem) = &self.ca_cert_pem {
            let certs = TlsCertificates {
                client_tls: None,
                root_cert: Some(pem.clone()),
            };
            Client::build_with_tls(info, certs).map_err(connection_error)
        } else {
            Client::open(info).map_err(connection_error)
        }
    }

    async fn open_connection(&self, db: i64) -> Result<MultiplexedConnection, AppError> {
        let client = self.build_client(db)?;
        let cfg = redis::AsyncConnectionConfig::new()
            .set_connection_timeout(CONNECT_TIMEOUT)
            .set_response_timeout(COMMAND_TIMEOUT);
        let mut conn = tokio::time::timeout(
            CONNECT_TIMEOUT,
            client.get_multiplexed_async_connection_with_config(&cfg),
        )
        .await
        .map_err(|_| {
            AppError::Connection(format!(
                "Redis: connection timed out after {}s",
                CONNECT_TIMEOUT.as_secs()
            ))
        })?
        .map_err(connection_error)?;
        let _: String = tokio::time::timeout(
            CONNECT_TIMEOUT,
            redis::cmd("PING").query_async(&mut conn),
        )
        .await
        .map_err(|_| {
            AppError::Connection(format!(
                "Redis: handshake PING timed out after {}s",
                CONNECT_TIMEOUT.as_secs()
            ))
        })?
        .map_err(connection_error)?;
        Ok(conn)
    }
}

pub struct RedisDriver {
    config: RedisConnectConfig,
    conn: Mutex<Option<MultiplexedConnection>>,
    current_db: AtomicI64,
    disconnected: AtomicBool,
    read_only: bool,
    tunnel: Mutex<Option<SshTunnel>>,
}

impl RedisDriver {
    pub async fn connect(
        profile: &ConnectionProfile,
        db_password: Option<&str>,
        tunnel: Option<SshTunnel>,
    ) -> Result<Self, AppError> {
        let (raw_host, raw_port) = endpoint(profile)?;
        let host = if tunnel.is_some() {
            "127.0.0.1".to_string()
        } else {
            raw_host.to_string()
        };
        let port = tunnel.as_ref().map(SshTunnel::local_port).unwrap_or(raw_port);
        let initial_db = parse_db_index(profile.database.as_deref())?;
        let ca_cert_pem = if let Some(path) = non_empty(profile.ca_cert_path.as_deref()) {
            Some(
                fs::read(path)
                    .map_err(|err| AppError::Connection(format!("Redis TLS CA file: {err}")))?,
            )
        } else {
            None
        };

        let config = RedisConnectConfig {
            host,
            port,
            username: non_empty(profile.username.as_deref()).map(str::to_owned),
            password: db_password.filter(|p| !p.is_empty()).map(str::to_owned),
            ssl_mode: profile.ssl_mode,
            ca_cert_pem,
        };
        let conn = config.open_connection(initial_db).await?;
        Ok(Self {
            config,
            conn: Mutex::new(Some(conn)),
            current_db: AtomicI64::new(initial_db),
            disconnected: AtomicBool::new(false),
            read_only: profile.read_only,
            tunnel: Mutex::new(tunnel),
        })
    }

    async fn invalidate_connection(&self) {
        let mut guard = self.conn.lock().await;
        *guard = None;
    }

    async fn connection(&self) -> Result<MultiplexedConnection, AppError> {
        if self.disconnected.load(Ordering::SeqCst) {
            return Err(AppError::Connection("Redis connection is closed".into()));
        }
        let mut guard = self.conn.lock().await;
        if let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        let db = self.current_db.load(Ordering::SeqCst);
        let fresh = self.config.open_connection(db).await?;
        *guard = Some(fresh.clone());
        Ok(fresh)
    }

    async fn run_timed<T, F>(&self, fut: F) -> Result<T, AppError>
    where
        F: std::future::Future<Output = Result<T, AppError>>,
    {
        match tokio::time::timeout(COMMAND_TIMEOUT, fut).await {
            Ok(Ok(val)) => Ok(val),
            Ok(Err(err)) => {
                if matches!(err, AppError::Connection(_)) {
                    self.invalidate_connection().await;
                }
                Err(err)
            }
            Err(_) => {
                self.invalidate_connection().await;
                Err(AppError::Connection(format!(
                    "Redis: request timed out after {}s (connection lost)",
                    COMMAND_TIMEOUT.as_secs()
                )))
            }
        }
    }

    fn ensure_writable(&self) -> Result<(), AppError> {
        if self.read_only {
            return Err(AppError::ReadOnlyBlocked);
        }
        Ok(())
    }

    pub async fn scan_keys(
        &self,
        pattern: Option<&str>,
        cursor: u64,
        count: Option<u32>,
    ) -> Result<RedisScanResult, AppError> {
        let mut conn = self.connection().await?;
        let match_pat = pattern
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("*");
        let batch_count = count
            .unwrap_or(DEFAULT_SCAN_COUNT)
            .clamp(10, MAX_SCAN_COUNT);

        self.run_timed(async move {
            let (next_cursor, raw_keys): (u64, Vec<String>) = redis::cmd("SCAN")
                .arg(cursor)
                .arg("MATCH")
                .arg(match_pat)
                .arg("COUNT")
                .arg(batch_count)
                .query_async(&mut conn)
                .await
                .map_err(command_error)?;

            let total_db_size: Option<u64> = redis::cmd("DBSIZE").query_async(&mut conn).await.ok();

            let keys = if raw_keys.is_empty() {
                Vec::new()
            } else {
                let mut pipe = redis::pipe();
                for key in &raw_keys {
                    pipe.cmd("TYPE").arg(key).cmd("TTL").arg(key);
                }
                let meta: Vec<Value> = pipe.query_async(&mut conn).await.map_err(command_error)?;
                raw_keys
                    .into_iter()
                    .enumerate()
                    .map(|(i, key)| {
                        let key_type = meta
                            .get(i * 2)
                            .map(value_to_string)
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| "unknown".into());
                        let ttl_seconds = meta
                            .get(i * 2 + 1)
                            .map(|v| value_to_i64(v, -1))
                            .unwrap_or(-1);
                        RedisKeySummary {
                            key,
                            key_type,
                            ttl_seconds,
                        }
                    })
                    .collect()
            };

            Ok(RedisScanResult {
                cursor: next_cursor,
                keys,
                total_db_size,
            })
        })
        .await
    }

    pub async fn get_key(
        &self,
        key: &str,
        cursor: Option<u64>,
        count: Option<u32>,
    ) -> Result<RedisKeyDetail, AppError> {
        if key.is_empty() {
            return Err(AppError::Validation("Redis key must not be empty".into()));
        }
        let mut conn = self.connection().await?;
        let key_owned = key.to_string();
        self.run_timed(async move {
            let key = key_owned.as_str();
            let key_type: String = redis::cmd("TYPE")
                .arg(key)
                .query_async(&mut conn)
                .await
                .map_err(command_error)?;
            if key_type == "none" {
                return Err(AppError::Validation(format!(
                    "Key '{key}' does not exist or has expired"
                )));
            }
            let ttl_seconds: i64 = redis::cmd("TTL")
                .arg(key)
                .query_async(&mut conn)
                .await
                .map_err(command_error)?;
            let memory_bytes: Option<u64> = redis::cmd("MEMORY")
                .arg("USAGE")
                .arg(key)
                .query_async(&mut conn)
                .await
                .ok();

            let page_count = count
                .unwrap_or(DEFAULT_COLLECTION_COUNT)
                .clamp(10, MAX_COLLECTION_COUNT);
            let start_cursor = cursor.unwrap_or(0);

            let value = match key_type.as_str() {
                "string" => {
                    let raw_bytes: Vec<u8> = redis::cmd("GET")
                        .arg(key)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let byte_len = raw_bytes.len();
                    match String::from_utf8(raw_bytes) {
                        Ok(text) => {
                            let (value, truncated) = truncate_utf8_string(&text, MAX_STRING_BYTES);
                            RedisKeyValue::String {
                                value,
                                is_binary: false,
                                byte_len,
                                truncated,
                            }
                        }
                        Err(err) => {
                            let bytes = err.into_bytes();
                            let truncated = bytes.len() > MAX_BINARY_PREVIEW_BYTES;
                            let preview = &bytes[..bytes.len().min(MAX_BINARY_PREVIEW_BYTES)];
                            RedisKeyValue::String {
                                value: hex::encode(preview),
                                is_binary: true,
                                byte_len,
                                truncated,
                            }
                        }
                    }
                }
                "hash" => {
                    let total_len: u64 = redis::cmd("HLEN")
                        .arg(key)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let (next_cursor, flat): (u64, Vec<Value>) = redis::cmd("HSCAN")
                        .arg(key)
                        .arg(start_cursor)
                        .arg("COUNT")
                        .arg(page_count)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let entries = flat
                        .chunks(2)
                        .filter_map(|pair| {
                            let field = value_to_string(pair.first()?);
                            let val = pair.get(1).map(value_to_string).unwrap_or_default();
                            Some(RedisHashEntry { field, value: val })
                        })
                        .collect();
                    RedisKeyValue::Hash {
                        entries,
                        cursor: next_cursor,
                        total_len,
                    }
                }
                "list" => {
                    let total_len: u64 = redis::cmd("LLEN")
                        .arg(key)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let start = start_cursor as usize;
                    let stop = start + (page_count as usize).saturating_sub(1);
                    let raw_items: Vec<Value> = redis::cmd("LRANGE")
                        .arg(key)
                        .arg(start as i64)
                        .arg(stop as i64)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let items = raw_items.iter().map(value_to_string).collect();
                    RedisKeyValue::List {
                        items,
                        start,
                        total_len,
                    }
                }
                "set" => {
                    let total_len: u64 = redis::cmd("SCARD")
                        .arg(key)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let (next_cursor, raw_members): (u64, Vec<Value>) = redis::cmd("SSCAN")
                        .arg(key)
                        .arg(start_cursor)
                        .arg("COUNT")
                        .arg(page_count)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let members = raw_members.iter().map(value_to_string).collect();
                    RedisKeyValue::Set {
                        members,
                        cursor: next_cursor,
                        total_len,
                    }
                }
                "zset" => {
                    let total_len: u64 = redis::cmd("ZCARD")
                        .arg(key)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let (next_cursor, flat): (u64, Vec<Value>) = redis::cmd("ZSCAN")
                        .arg(key)
                        .arg(start_cursor)
                        .arg("COUNT")
                        .arg(page_count)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let mut entries: Vec<RedisZSetEntry> = flat
                        .chunks(2)
                        .filter_map(|pair| {
                            let member = value_to_string(pair.first()?);
                            let score = pair
                                .get(1)
                                .map(value_to_string)
                                .and_then(|s| s.parse::<f64>().ok())
                                .unwrap_or(0.0);
                            Some(RedisZSetEntry { member, score })
                        })
                        .collect();
                    entries.sort_by(|a, b| {
                        a.score
                            .total_cmp(&b.score)
                            .then_with(|| a.member.cmp(&b.member))
                    });
                    RedisKeyValue::Zset {
                        entries,
                        cursor: next_cursor,
                        total_len,
                    }
                }
                "stream" => {
                    let total_len: u64 = redis::cmd("XLEN")
                        .arg(key)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let raw_entries: Vec<Value> = redis::cmd("XREVRANGE")
                        .arg(key)
                        .arg("+")
                        .arg("-")
                        .arg("COUNT")
                        .arg(page_count)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    let entries = raw_entries
                        .into_iter()
                        .filter_map(|entry| {
                            let Value::Array(mut parts) = entry else {
                                return None;
                            };
                            if parts.len() < 2 {
                                return None;
                            }
                            let fields_val = parts.pop()?;
                            let id = value_to_string(&parts.remove(0));
                            let fields = match fields_val {
                                Value::Array(kv) => kv
                                    .chunks(2)
                                    .filter_map(|pair| {
                                        Some(RedisHashEntry {
                                            field: value_to_string(pair.first()?),
                                            value: pair
                                                .get(1)
                                                .map(value_to_string)
                                                .unwrap_or_default(),
                                        })
                                    })
                                    .collect(),
                                _ => Vec::new(),
                            };
                            Some(RedisStreamEntry { id, fields })
                        })
                        .collect();
                    RedisKeyValue::Stream { entries, total_len }
                }
                other => RedisKeyValue::Other {
                    raw_type: other.to_string(),
                },
            };

            Ok(RedisKeyDetail {
                key: key_owned,
                key_type,
                ttl_seconds,
                memory_bytes,
                value,
            })
        })
        .await
    }

    pub async fn set_key(&self, req: &RedisSetKeyRequest) -> Result<String, AppError> {
        self.ensure_writable()?;
        let mut conn = self.connection().await?;
        self.run_timed(async move {
            match req {
            RedisSetKeyRequest::SetString {
                key,
                value,
                ttl_seconds,
            } => {
                if key.is_empty() {
                    return Err(AppError::Validation("Redis key must not be empty".into()));
                }
                let mut cmd = redis::cmd("SET");
                cmd.arg(key).arg(value);
                if let Some(ttl) = ttl_seconds.filter(|t| *t > 0) {
                    cmd.arg("EX").arg(ttl);
                } else {
                    // Preserve existing TTL when editing an existing string without specifying a new TTL
                    if ttl_seconds.is_none() {
                        cmd.arg("KEEPTTL");
                    }
                }
                let _: Value = cmd.query_async(&mut conn).await.map_err(command_error)?;
                Ok(format!("SET {key}"))
            }
            RedisSetKeyRequest::HashSet {
                key,
                field,
                value,
                old_field,
                ttl_seconds,
            } => {
                if key.is_empty() || field.is_empty() {
                    return Err(AppError::Validation(
                        "Redis key and hash field must not be empty".into(),
                    ));
                }
                let mut pipe = redis::pipe();
                if let Some(prev) = old_field.as_deref().filter(|prev| !prev.is_empty() && *prev != field) {
                    pipe.cmd("HDEL").arg(key).arg(prev);
                }
                pipe.cmd("HSET").arg(key).arg(field).arg(value);
                if let Some(ttl) = ttl_seconds.filter(|t| *t > 0) {
                    pipe.cmd("EXPIRE").arg(key).arg(ttl);
                }
                let _: Value = pipe.query_async(&mut conn).await.map_err(command_error)?;
                Ok(format!("HSET {key} {field}"))
            }
            RedisSetKeyRequest::HashDelete { key, field } => {
                if key.is_empty() || field.is_empty() {
                    return Err(AppError::Validation(
                        "Redis key and hash field must not be empty".into(),
                    ));
                }
                let _: i64 = redis::cmd("HDEL")
                    .arg(key)
                    .arg(field)
                    .query_async(&mut conn)
                    .await
                    .map_err(command_error)?;
                Ok(format!("HDEL {key} {field}"))
            }
            RedisSetKeyRequest::ListPush {
                key,
                value,
                head,
                ttl_seconds,
            } => {
                if key.is_empty() {
                    return Err(AppError::Validation("Redis key must not be empty".into()));
                }
                let op = if *head { "LPUSH" } else { "RPUSH" };
                let mut pipe = redis::pipe();
                pipe.cmd(op).arg(key).arg(value);
                if let Some(ttl) = ttl_seconds.filter(|t| *t > 0) {
                    pipe.cmd("EXPIRE").arg(key).arg(ttl);
                }
                let _: Value = pipe.query_async(&mut conn).await.map_err(command_error)?;
                Ok(format!("{op} {key}"))
            }
            RedisSetKeyRequest::ListSet { key, index, value } => {
                if key.is_empty() {
                    return Err(AppError::Validation("Redis key must not be empty".into()));
                }
                let _: Value = redis::cmd("LSET")
                    .arg(key)
                    .arg(index)
                    .arg(value)
                    .query_async(&mut conn)
                    .await
                    .map_err(command_error)?;
                Ok(format!("LSET {key} {index}"))
            }
            RedisSetKeyRequest::ListRemove { key, index } => {
                if key.is_empty() {
                    return Err(AppError::Validation("Redis key must not be empty".into()));
                }
                let sentinel = format!("__dbtinker_deleted_{}__", Uuid::new_v4());
                let mut pipe = redis::pipe();
                pipe.atomic()
                    .cmd("LSET")
                    .arg(key)
                    .arg(*index as i64)
                    .arg(&sentinel)
                    .cmd("LREM")
                    .arg(key)
                    .arg(1)
                    .arg(&sentinel);
                let _: Value = pipe.query_async(&mut conn).await.map_err(command_error)?;
                Ok(format!("LREM {key} [index {index}]"))
            }
            RedisSetKeyRequest::SetAdd {
                key,
                member,
                ttl_seconds,
            } => {
                if key.is_empty() {
                    return Err(AppError::Validation("Redis key must not be empty".into()));
                }
                let mut pipe = redis::pipe();
                pipe.cmd("SADD").arg(key).arg(member);
                if let Some(ttl) = ttl_seconds.filter(|t| *t > 0) {
                    pipe.cmd("EXPIRE").arg(key).arg(ttl);
                }
                let _: Value = pipe.query_async(&mut conn).await.map_err(command_error)?;
                Ok(format!("SADD {key}"))
            }
            RedisSetKeyRequest::SetRemove { key, member } => {
                if key.is_empty() {
                    return Err(AppError::Validation("Redis key must not be empty".into()));
                }
                let _: i64 = redis::cmd("SREM")
                    .arg(key)
                    .arg(member)
                    .query_async(&mut conn)
                    .await
                    .map_err(command_error)?;
                Ok(format!("SREM {key}"))
            }
            RedisSetKeyRequest::ZsetAdd {
                key,
                member,
                score,
                old_member,
                ttl_seconds,
            } => {
                if key.is_empty() {
                    return Err(AppError::Validation("Redis key must not be empty".into()));
                }
                if !score.is_finite() {
                    return Err(AppError::Validation("Sorted set score must be finite".into()));
                }
                let mut pipe = redis::pipe();
                if let Some(prev) = old_member.as_deref().filter(|prev| *prev != member) {
                    pipe.cmd("ZREM").arg(key).arg(prev);
                }
                pipe.cmd("ZADD").arg(key).arg(*score).arg(member);
                if let Some(ttl) = ttl_seconds.filter(|t| *t > 0) {
                    pipe.cmd("EXPIRE").arg(key).arg(ttl);
                }
                let _: Value = pipe.query_async(&mut conn).await.map_err(command_error)?;
                Ok(format!("ZADD {key} {score}"))
            }
            RedisSetKeyRequest::ZsetRemove { key, member } => {
                if key.is_empty() {
                    return Err(AppError::Validation("Redis key must not be empty".into()));
                }
                let _: i64 = redis::cmd("ZREM")
                    .arg(key)
                    .arg(member)
                    .query_async(&mut conn)
                    .await
                    .map_err(command_error)?;
                Ok(format!("ZREM {key}"))
            }
        }
        })
        .await
    }

    pub async fn set_ttl(&self, key: &str, ttl_seconds: Option<i64>) -> Result<String, AppError> {
        self.ensure_writable()?;
        if key.is_empty() {
            return Err(AppError::Validation("Redis key must not be empty".into()));
        }
        let mut conn = self.connection().await?;
        self.run_timed(async move {
            match ttl_seconds {
                Some(ttl) if ttl > 0 => {
                    let _: i64 = redis::cmd("EXPIRE")
                        .arg(key)
                        .arg(ttl)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    Ok(format!("EXPIRE {key} {ttl}"))
                }
                _ => {
                    let _: i64 = redis::cmd("PERSIST")
                        .arg(key)
                        .query_async(&mut conn)
                        .await
                        .map_err(command_error)?;
                    Ok(format!("PERSIST {key}"))
                }
            }
        })
        .await
    }

    pub async fn rename_key(&self, old_key: &str, new_key: &str) -> Result<String, AppError> {
        self.ensure_writable()?;
        if old_key.is_empty() || new_key.is_empty() {
            return Err(AppError::Validation(
                "Old and new Redis key names must not be empty".into(),
            ));
        }
        if old_key == new_key {
            return Err(AppError::Validation(
                "New key name must differ from current key name".into(),
            ));
        }
        let mut conn = self.connection().await?;
        self.run_timed(async move {
            let renamed: i64 = redis::cmd("RENAMENX")
                .arg(old_key)
                .arg(new_key)
                .query_async(&mut conn)
                .await
                .map_err(command_error)?;
            if renamed == 0 {
                return Err(AppError::Validation(format!(
                    "Key '{new_key}' already exists"
                )));
            }
            Ok(format!("RENAMENX {old_key} {new_key}"))
        })
        .await
    }

    pub async fn delete_keys(&self, keys: &[String]) -> Result<u64, AppError> {
        self.ensure_writable()?;
        let valid: Vec<&str> = keys
            .iter()
            .map(String::as_str)
            .filter(|k| !k.is_empty())
            .collect();
        if valid.is_empty() {
            return Ok(0);
        }
        let mut conn = self.connection().await?;
        self.run_timed(async move {
            let mut cmd = redis::cmd("UNLINK");
            for key in &valid {
                cmd.arg(*key);
            }
            match cmd.query_async::<u64>(&mut conn).await {
                Ok(deleted) => Ok(deleted),
                Err(err) if is_connection_failure(&err) => Err(command_error(err)),
                Err(_) => {
                    // Older Redis (<4.0) fallback to DEL
                    let mut del = redis::cmd("DEL");
                    for key in &valid {
                        del.arg(*key);
                    }
                    del.query_async(&mut conn).await.map_err(command_error)
                }
            }
        })
        .await
    }

    pub async fn execute_commands(&self, input: &str) -> Result<RedisCommandBatchResult, AppError> {
        let mut conn = self.connection().await?;
        let batch_start = Instant::now();
        let mut results = Vec::new();

        for raw_line in input.lines() {
            let trimmed = raw_line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let line_start = Instant::now();
            let args = match parse_redis_command_line(trimmed) {
                Ok(args) if !args.is_empty() => args,
                Ok(_) => continue,
                Err(err) => {
                    results.push(RedisCommandLineResult {
                        command: trimmed.to_string(),
                        output: err.to_string(),
                        is_error: true,
                        elapsed_ms: line_start.elapsed().as_millis() as u64,
                    });
                    continue;
                }
            };

            if is_blocking_redis_command(&args) {
                results.push(RedisCommandLineResult {
                    command: trimmed.to_string(),
                    output: "Blocking or pub/sub streaming commands (SUBSCRIBE, MONITOR, BLPOP, etc.) are not supported in the command console.".into(),
                    is_error: true,
                    elapsed_ms: line_start.elapsed().as_millis() as u64,
                });
                continue;
            }

            if self.read_only && !is_readonly_redis_command(&args) {
                results.push(RedisCommandLineResult {
                    command: trimmed.to_string(),
                    output: format!(
                        "Blocked by read-only connection: '{}' is not a read-only command.",
                        args[0]
                    ),
                    is_error: true,
                    elapsed_ms: line_start.elapsed().as_millis() as u64,
                });
                continue;
            }

            let mut cmd = redis::cmd(&args[0]);
            for arg in &args[1..] {
                cmd.arg(arg);
            }
            match tokio::time::timeout(COMMAND_TIMEOUT, cmd.query_async::<Value>(&mut conn)).await {
                Ok(Ok(val)) => {
                    if args[0].eq_ignore_ascii_case("SELECT") {
                        if let Some(next_db) = args.get(1).and_then(|s| parse_db_index(Some(s)).ok()) {
                            self.current_db.store(next_db, Ordering::SeqCst);
                        }
                    }
                    results.push(RedisCommandLineResult {
                        command: trimmed.to_string(),
                        output: format_redis_value(&val),
                        is_error: false,
                        elapsed_ms: line_start.elapsed().as_millis() as u64,
                    });
                }
                Ok(Err(err)) => {
                    let is_conn_err = is_connection_failure(&err);
                    if is_conn_err {
                        self.invalidate_connection().await;
                    }
                    results.push(RedisCommandLineResult {
                        command: trimmed.to_string(),
                        output: err.to_string(),
                        is_error: true,
                        elapsed_ms: line_start.elapsed().as_millis() as u64,
                    });
                    if is_conn_err {
                        break;
                    }
                }
                Err(_) => {
                    self.invalidate_connection().await;
                    results.push(RedisCommandLineResult {
                        command: trimmed.to_string(),
                        output: format!(
                            "Redis: command timed out after {}s (connection lost)",
                            COMMAND_TIMEOUT.as_secs()
                        ),
                        is_error: true,
                        elapsed_ms: line_start.elapsed().as_millis() as u64,
                    });
                    break;
                }
            }
        }

        Ok(RedisCommandBatchResult {
            results,
            total_elapsed_ms: batch_start.elapsed().as_millis() as u64,
        })
    }
}

fn unsupported_sql() -> AppError {
    AppError::Validation("This SQL operation is not supported for Redis connections".into())
}

#[async_trait]
impl DatabaseDriver for RedisDriver {
    fn engine(&self) -> Engine {
        Engine::Redis
    }

    fn is_read_only(&self) -> bool {
        self.read_only
    }

    fn as_redis(&self) -> Option<&RedisDriver> {
        Some(self)
    }

    async fn current_database(&self) -> Result<Option<String>, AppError> {
        let db = self.current_db.load(Ordering::SeqCst);
        Ok(Some(format!("db{db}")))
    }

    async fn server_version(&self) -> Result<Option<String>, AppError> {
        let mut conn = self.connection().await?;
        self.run_timed(async move {
            let info: String = redis::cmd("INFO")
                .arg("server")
                .query_async(&mut conn)
                .await
                .map_err(command_error)?;
            Ok(parse_info_server_version(&info))
        })
        .await
    }

    async fn list_databases(&self) -> Result<Vec<String>, AppError> {
        let mut conn = self.connection().await?;
        self.run_timed(async move {
            let count = match redis::cmd("CONFIG")
                .arg("GET")
                .arg("databases")
                .query_async::<Vec<String>>(&mut conn)
                .await
            {
                Ok(pair) => pair
                    .get(1)
                    .and_then(|s| s.parse::<usize>().ok())
                    .unwrap_or(DEFAULT_DATABASE_COUNT)
                    .clamp(1, MAX_DATABASE_COUNT),
                Err(err) if is_connection_failure(&err) => return Err(command_error(err)),
                Err(_) => DEFAULT_DATABASE_COUNT,
            };
            Ok((0..count).map(|i| format!("db{i}")).collect())
        })
        .await
    }

    async fn switch_database(&self, database: &str) -> Result<Option<String>, AppError> {
        let next_db = parse_db_index(Some(database))?;
        let next_conn = self.config.open_connection(next_db).await?;
        {
            let mut guard = self.conn.lock().await;
            *guard = Some(next_conn);
        }
        self.current_db.store(next_db, Ordering::SeqCst);
        Ok(Some(format!("db{next_db}")))
    }

    async fn introspect_schema(&self) -> Result<SchemaTree, AppError> {
        Ok(SchemaTree {
            engine: Engine::Redis,
            schemas: Vec::new(),
        })
    }

    async fn get_table_structure(
        &self,
        _schema: Option<&str>,
        _table: &str,
    ) -> Result<TableStructure, AppError> {
        Err(unsupported_sql())
    }

    async fn get_object_definition(
        &self,
        _kind: ObjectKind,
        _schema: Option<&str>,
        _name: &str,
    ) -> Result<ObjectDefinition, AppError> {
        Err(unsupported_sql())
    }

    async fn fetch_table_page(&self, _req: &TablePageRequest) -> Result<TablePage, AppError> {
        Err(unsupported_sql())
    }

    async fn fetch_table_cell_value(
        &self,
        _req: &TableCellFetchRequest,
    ) -> Result<CellValue, AppError> {
        Err(unsupported_sql())
    }

    async fn peek_foreign_key(&self, _req: &FkPeekRequest) -> Result<Option<RowRecord>, AppError> {
        Err(unsupported_sql())
    }

    async fn commit_staged_changes(
        &self,
        _schema: Option<&str>,
        _table: &str,
        _ops: &[StagedOp],
    ) -> Result<CommitSummary, AppError> {
        Err(unsupported_sql())
    }

    async fn create_database(&self, _req: &CreateDatabaseRequest) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn drop_database(&self, _name: &str) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn create_table(&self, _req: &CreateTableRequest) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn rename_table(
        &self,
        _schema: Option<&str>,
        _old_name: &str,
        _new_name: &str,
    ) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn truncate_table(&self, _schema: Option<&str>, _table: &str) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn drop_table(&self, _schema: Option<&str>, _table: &str) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn apply_table_ddl(
        &self,
        _schema: Option<&str>,
        _table: &str,
        _ops: &[TableDdlOp],
    ) -> Result<(), AppError> {
        Err(unsupported_sql())
    }

    async fn stream_table_export(
        &self,
        _req: &TableExportRequest,
        _cancel: Arc<AtomicBool>,
        _on_progress: ExportProgressFn,
    ) -> Result<ExportSummary, AppError> {
        Err(unsupported_sql())
    }

    async fn open_sql_session(&self, _session_id: String) -> Result<Arc<dyn SqlSession>, AppError> {
        Err(unsupported_sql())
    }

    async fn disconnect(&self) -> Result<(), AppError> {
        self.disconnected.store(true, Ordering::SeqCst);
        {
            let mut guard = self.conn.lock().await;
            *guard = None;
        }
        if let Some(tunnel) = self.tunnel.lock().await.take() {
            tunnel.close().await;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_redis_db_indexes_and_rejects_invalid_values() {
        assert_eq!(parse_db_index(None).unwrap(), 0);
        assert_eq!(parse_db_index(Some("")).unwrap(), 0);
        assert_eq!(parse_db_index(Some("0")).unwrap(), 0);
        assert_eq!(parse_db_index(Some("db3")).unwrap(), 3);
        assert_eq!(parse_db_index(Some(" DB15 ")).unwrap(), 15);
        assert!(parse_db_index(Some("main")).is_err());
        assert!(parse_db_index(Some("-1")).is_err());
        assert!(parse_db_index(Some("300")).is_err());
    }

    #[test]
    fn parses_info_server_for_redis_and_valkey() {
        let redis_info = "# Server\r\nredis_version:7.4.1\r\nredis_mode:standalone\r\n";
        assert_eq!(
            parse_info_server_version(redis_info).as_deref(),
            Some("Redis 7.4.1")
        );

        let valkey_info =
            "# Server\r\nredis_version:7.2.4\r\nvalkey_version:8.0.1\r\nserver_name:valkey\r\n";
        assert_eq!(
            parse_info_server_version(valkey_info).as_deref(),
            Some("Valkey 8.0.1")
        );
    }

    #[test]
    fn parses_quoted_redis_commands_and_escapes() {
        assert_eq!(
            parse_redis_command_line(r#"SET "user:1" "hello \"world\"\nline2""#).unwrap(),
            vec!["SET", "user:1", "hello \"world\"\nline2"]
        );
        assert_eq!(
            parse_redis_command_line("HSET 'my key' field 'val 1'").unwrap(),
            vec!["HSET", "my key", "field", "val 1"]
        );
        assert!(parse_redis_command_line("# comment line").unwrap().is_empty());
        assert!(parse_redis_command_line(r#"SET "unterminated"#).is_err());
    }

    #[test]
    fn enforces_readonly_and_blocking_command_guards() {
        assert!(is_readonly_redis_command(&["GET".into(), "foo".into()]));
        assert!(is_readonly_redis_command(&[
            "config".into(),
            "get".into(),
            "databases".into()
        ]));
        assert!(!is_readonly_redis_command(&[
            "CONFIG".into(),
            "SET".into(),
            "maxmemory".into(),
            "0".into()
        ]));
        assert!(!is_readonly_redis_command(&[
            "SET".into(),
            "a".into(),
            "b".into()
        ]));
        assert!(!is_readonly_redis_command(&["FLUSHALL".into()]));

        assert!(is_blocking_redis_command(&[
            "SUBSCRIBE".into(),
            "events".into()
        ]));
        assert!(is_blocking_redis_command(&[
            "XREAD".into(),
            "BLOCK".into(),
            "0".into(),
            "STREAMS".into(),
            "s".into(),
            "$".into()
        ]));
        assert!(!is_blocking_redis_command(&[
            "XREAD".into(),
            "STREAMS".into(),
            "s".into(),
            "0".into()
        ]));
    }

    #[test]
    fn formats_resp_values_cleanly() {
        assert_eq!(format_redis_value(&Value::Nil), "(nil)");
        assert_eq!(format_redis_value(&Value::Okay), "OK");
        assert_eq!(format_redis_value(&Value::Int(42)), "(integer) 42");
        assert_eq!(
            format_redis_value(&Value::Array(vec![
                Value::BulkString(b"alpha".to_vec()),
                Value::BulkString(b"beta".to_vec()),
            ])),
            "1) alpha\n2) beta"
        );
    }
}
