use std::fmt;

use serde::{Deserialize, Serialize};

use crate::error::AppError;

/// Maximum UTF-8 byte length included inline for `CellValue::Text` and `CellValue::Json`
/// in page/result payloads before flagging `truncated: true`.
pub const TEXT_TRUNCATE_BYTES: usize = 10_240;

/// Maximum number of raw bytes formatted into `CellValue::Binary::preview_hex`.
const BINARY_PREVIEW_BYTES: usize = 32;

fn default_true() -> bool {
    true
}

fn default_ssh_port() -> u16 {
    22
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Postgres,
    Mysql,
    Sqlite,
    Redis,
    Mongo,
    Duckdb,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SslMode {
    #[serde(alias = "disabled")]
    Disable,
    #[default]
    #[serde(alias = "preferred")]
    Prefer,
    #[serde(alias = "required")]
    Require,
    VerifyCa,
    #[serde(alias = "verify-identity")]
    VerifyFull,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SshAuthMethod {
    PrivateKey,
    Password,
}

/// Single-hop SSH tunnel configuration stored on a connection profile.
/// Secrets (SSH password / private key passphrase) are never stored here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    pub username: String,
    pub auth_method: SshAuthMethod,
    #[serde(default)]
    pub private_key_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvTag {
    pub label: String,
    pub color: String,
}

/// Non-secret connection metadata persisted to `connections.json`.
/// Passwords and passphrases MUST NEVER be added to this struct.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionProfile {
    pub id: String,
    pub name: String,
    pub engine: Engine,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub file_path: Option<String>,
    #[serde(default)]
    pub ssl_mode: SslMode,
    #[serde(default)]
    pub ca_cert_path: Option<String>,
    #[serde(default)]
    pub ssh: Option<SshConfig>,
    #[serde(default)]
    pub env_tag: Option<EnvTag>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default = "default_true")]
    pub save_secret: bool,
    #[serde(default)]
    pub last_connected_at: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretKind {
    DbPassword,
    SshPassword,
    SshPassphrase,
}

impl fmt::Display for SecretKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DbPassword => f.write_str("db_password"),
            Self::SshPassword => f.write_str("ssh_password"),
            Self::SshPassphrase => f.write_str("ssh_passphrase"),
        }
    }
}

/// Ephemeral in-memory secrets supplied at connect/test/save time.
#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSecrets {
    #[serde(default)]
    pub db_password: Option<String>,
    #[serde(default)]
    pub ssh_password: Option<String>,
    #[serde(default)]
    pub ssh_passphrase: Option<String>,
}

impl fmt::Debug for ResolvedSecrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedSecrets")
            .field(
                "db_password",
                &self.db_password.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "ssh_password",
                &self.ssh_password.as_ref().map(|_| "[REDACTED]"),
            )
            .field(
                "ssh_passphrase",
                &self.ssh_passphrase.as_ref().map(|_| "[REDACTED]"),
            )
            .finish()
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostKeyPolicy {
    #[default]
    Strict,
    TrustOnce,
    TrustAndSave,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActiveConnection {
    pub connection_id: String,
    pub profile_id: String,
    pub name: String,
    pub engine: Engine,
    pub read_only: bool,
    #[serde(default)]
    pub env_tag: Option<EnvTag>,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub server_version: Option<String>,
}

/// Lossless cell representation crossing the Tauri IPC boundary.
/// 64-bit integers and arbitrary-precision decimals are encoded as exact decimal strings
/// so JavaScript `number` precision limits (`2^53 - 1`) never corrupt values.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    content = "value",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum CellValue {
    Null,
    Bool(bool),
    Int(String),
    Float(f64),
    Decimal(String),
    Text {
        value: String,
        truncated: bool,
        byte_len: usize,
    },
    Json {
        value: String,
        truncated: bool,
        byte_len: usize,
    },
    Temporal(String),
    Binary {
        byte_len: usize,
        preview_hex: String,
    },
}

fn truncate_utf8(s: &str, max_bytes: usize) -> (String, bool, usize) {
    let byte_len = s.len();
    if byte_len <= max_bytes {
        return (s.to_string(), false, byte_len);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (s[..end].to_string(), true, byte_len)
}

impl CellValue {
    pub fn text_from_str(s: &str) -> Self {
        let (value, truncated, byte_len) = truncate_utf8(s, TEXT_TRUNCATE_BYTES);
        Self::Text {
            value,
            truncated,
            byte_len,
        }
    }

    pub fn json_from_str(s: &str) -> Self {
        let (value, truncated, byte_len) = truncate_utf8(s, TEXT_TRUNCATE_BYTES);
        Self::Json {
            value,
            truncated,
            byte_len,
        }
    }

    pub fn binary_from_bytes(bytes: &[u8]) -> Self {
        let preview_len = bytes.len().min(BINARY_PREVIEW_BYTES);
        let mut preview_hex = String::with_capacity(preview_len * 2);
        for b in &bytes[..preview_len] {
            use std::fmt::Write;
            let _ = write!(&mut preview_hex, "{b:02x}");
        }
        Self::Binary {
            byte_len: bytes.len(),
            preview_hex,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ObjectKind {
    Table,
    View,
    Function,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaTree {
    pub engine: Engine,
    pub schemas: Vec<SchemaNode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaNode {
    pub name: String,
    pub tables: Vec<TableSummary>,
    pub views: Vec<TableSummary>,
    pub functions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableSummary {
    #[serde(default)]
    pub schema: Option<String>,
    pub name: String,
    pub kind: ObjectKind,
    #[serde(default)]
    pub columns: Vec<String>,
    #[serde(default)]
    pub primary_key: Vec<String>,
    #[serde(default)]
    pub estimated_rows: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    #[serde(default)]
    pub default_expr: Option<String>,
    #[serde(default)]
    pub is_primary_key: bool,
    #[serde(default)]
    pub is_foreign_key: bool,
    #[serde(default)]
    pub is_generated: bool,
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub extra: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
    #[serde(default)]
    pub index_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyInfo {
    pub name: String,
    pub columns: Vec<String>,
    #[serde(default)]
    pub referenced_schema: Option<String>,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
    #[serde(default)]
    pub on_delete: Option<String>,
    #[serde(default)]
    pub on_update: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckConstraintInfo {
    pub name: String,
    pub expression: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableStructure {
    #[serde(default)]
    pub schema: Option<String>,
    pub name: String,
    pub kind: ObjectKind,
    pub columns: Vec<ColumnInfo>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<ForeignKeyInfo>,
    pub check_constraints: Vec<CheckConstraintInfo>,
    pub ddl: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectDefinition {
    pub kind: ObjectKind,
    #[serde(default)]
    pub schema: Option<String>,
    pub name: String,
    #[serde(default)]
    pub signature: Option<String>,
    pub definition_sql: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FilterOperator {
    Eq,
    BinaryEq,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
    Like,
    #[serde(rename = "ilike")]
    ILike,
    IsNull,
    IsNotNull,
    In,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterCondition {
    pub column: String,
    pub op: FilterOperator,
    #[serde(default)]
    pub value: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortSpec {
    pub column: String,
    #[serde(default)]
    pub desc: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TablePageRequest {
    #[serde(default)]
    pub schema: Option<String>,
    pub table: String,
    #[serde(default)]
    pub filters: Vec<FilterCondition>,
    #[serde(default)]
    pub raw_where: Option<String>,
    #[serde(default)]
    pub sorts: Vec<SortSpec>,
    pub page: u64,
    pub page_size: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TablePage {
    /// Exact per-row identity for fetch and staged changes. Empty when unavailable.
    #[serde(default)]
    pub row_keys: Vec<Vec<(String, CellValue)>>,
    pub columns: Vec<ColumnInfo>,
    pub rows: Vec<Vec<CellValue>>,
    pub primary_key: Vec<String>,
    pub foreign_keys: Vec<ForeignKeyInfo>,
    pub page: u64,
    pub page_size: u64,
    #[serde(default)]
    pub total_rows: Option<u64>,
    #[serde(default)]
    pub total_rows_estimated: bool,
    pub editable: bool,
    #[serde(default)]
    pub read_only_reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableCellFetchRequest {
    #[serde(default)]
    pub schema: Option<String>,
    pub table: String,
    pub column: String,
    pub pk: Vec<(String, CellValue)>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FkPeekRequest {
    #[serde(default)]
    pub referenced_schema: Option<String>,
    pub referenced_table: String,
    pub referenced_columns: Vec<String>,
    pub values: Vec<CellValue>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RowRecord {
    pub columns: Vec<String>,
    pub values: Vec<CellValue>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum StagedOp {
    Delete {
        pk: Vec<(String, CellValue)>,
    },
    Update {
        pk: Vec<(String, CellValue)>,
        changes: Vec<(String, CellValue)>,
    },
    Insert {
        values: Vec<(String, CellValue)>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitSummary {
    pub deleted: u64,
    pub updated: u64,
    pub inserted: u64,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatementResult {
    #[serde(default)]
    pub result_id: Option<String>,
    pub statement: String,
    pub columns: Vec<String>,
    pub rows: Vec<Vec<CellValue>>,
    #[serde(default)]
    pub rows_affected: Option<u64>,
    pub truncated: bool,
    pub row_limit: usize,
    pub elapsed_ms: u64,
    #[serde(default)]
    pub error: Option<AppError>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionBatchResult {
    pub results: Vec<StatementResult>,
    pub in_transaction: bool,
    pub total_elapsed_ms: u64,
    pub stopped_on_error: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportFormat {
    Csv,
    Json,
    SqlInsert,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportScope {
    CurrentPage,
    Filtered,
    FullTable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableExportRequest {
    #[serde(default)]
    pub schema: Option<String>,
    pub table: String,
    pub format: ExportFormat,
    pub scope: ExportScope,
    #[serde(default)]
    pub filters: Vec<FilterCondition>,
    #[serde(default)]
    pub raw_where: Option<String>,
    #[serde(default)]
    pub sorts: Vec<SortSpec>,
    pub page: u64,
    pub page_size: u64,
    pub dest_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSummary {
    pub rows_exported: u64,
    pub bytes_written: u64,
    pub dest_path: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDef {
    pub name: String,
    pub data_type: String,
    #[serde(default = "default_true")]
    pub nullable: bool,
    #[serde(default)]
    pub default_expr: Option<String>,
    #[serde(default)]
    pub is_primary_key: bool,
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub extra: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateDatabaseRequest {
    pub name: String,
    #[serde(default)]
    pub encoding: Option<String>,
    #[serde(default)]
    pub charset: Option<String>,
    #[serde(default)]
    pub collation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTableRequest {
    #[serde(default)]
    pub schema: Option<String>,
    pub name: String,
    pub columns: Vec<ColumnDef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum TableDdlOp {
    #[serde(rename_all = "camelCase")]
    AddColumn { column: ColumnDef },
    #[serde(rename_all = "camelCase")]
    AlterColumn {
        old_name: String,
        original: ColumnDef,
        column: ColumnDef,
    },
    #[serde(rename_all = "camelCase")]
    DropColumn { name: String },
    #[serde(rename_all = "camelCase")]
    AddIndex {
        name: String,
        columns: Vec<String>,
        #[serde(default)]
        unique: bool,
    },
    #[serde(rename_all = "camelCase")]
    DropIndex { name: String },
    #[serde(rename_all = "camelCase")]
    AddForeignKey {
        name: String,
        columns: Vec<String>,
        #[serde(default)]
        referenced_schema: Option<String>,
        referenced_table: String,
        referenced_columns: Vec<String>,
        #[serde(default)]
        on_delete: Option<String>,
        #[serde(default)]
        on_update: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    DropForeignKey { name: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum TableActionPreview {
    #[serde(rename_all = "camelCase")]
    Rename {
        #[serde(default)]
        schema: Option<String>,
        old_name: String,
        new_name: String,
    },
    #[serde(rename_all = "camelCase")]
    Truncate {
        #[serde(default)]
        schema: Option<String>,
        table: String,
    },
    #[serde(rename_all = "camelCase")]
    Drop {
        #[serde(default)]
        schema: Option<String>,
        table: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedQuery {
    pub id: String,
    pub title: String,
    pub sql: String,
    #[serde(default)]
    pub connection_id: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    #[serde(default)]
    pub layout: Option<serde_json::Value>,
    #[serde(default)]
    pub tabs: Vec<serde_json::Value>,
    #[serde(default)]
    pub active_pane_id: Option<String>,
    #[serde(default)]
    pub active_tab_id: Option<String>,
    #[serde(default = "default_true")]
    pub sidebar_open: bool,
    #[serde(default)]
    pub theme: Option<String>,
}

impl Default for WorkspaceSnapshot {
    fn default() -> Self {
        Self {
            layout: None,
            tabs: Vec::new(),
            active_pane_id: None,
            active_tab_id: None,
            sidebar_open: true,
            theme: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueryLogSource {
    Grid,
    Sql,
    Edit,
    Ddl,
    Redis,
    Mongo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeySummary {
    pub key: String,
    pub key_type: String,
    pub ttl_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanResult {
    pub cursor: u64,
    pub keys: Vec<RedisKeySummary>,
    #[serde(default)]
    pub total_db_size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisHashEntry {
    pub field: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisZSetEntry {
    pub member: String,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisStreamEntry {
    pub id: String,
    pub fields: Vec<RedisHashEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum RedisKeyValue {
    String {
        value: String,
        is_binary: bool,
        byte_len: usize,
        truncated: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decoded_value: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        decoded_format: Option<String>,
    },
    Hash {
        entries: Vec<RedisHashEntry>,
        cursor: u64,
        total_len: u64,
    },
    List {
        items: Vec<String>,
        start: usize,
        total_len: u64,
    },
    Set {
        members: Vec<String>,
        cursor: u64,
        total_len: u64,
    },
    Zset {
        entries: Vec<RedisZSetEntry>,
        cursor: u64,
        total_len: u64,
    },
    Stream {
        entries: Vec<RedisStreamEntry>,
        total_len: u64,
    },
    Other {
        raw_type: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyDetail {
    pub key: String,
    pub key_type: String,
    pub ttl_seconds: i64,
    #[serde(default)]
    pub memory_bytes: Option<u64>,
    pub value: RedisKeyValue,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum RedisSetKeyRequest {
    #[serde(rename_all = "camelCase")]
    SetString {
        key: String,
        value: String,
        #[serde(default)]
        ttl_seconds: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    HashSet {
        key: String,
        field: String,
        value: String,
        #[serde(default)]
        old_field: Option<String>,
        #[serde(default)]
        ttl_seconds: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    HashDelete { key: String, field: String },
    #[serde(rename_all = "camelCase")]
    ListPush {
        key: String,
        value: String,
        #[serde(default)]
        head: bool,
        #[serde(default)]
        ttl_seconds: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    ListSet {
        key: String,
        index: i64,
        value: String,
    },
    #[serde(rename_all = "camelCase")]
    ListRemove { key: String, index: usize },
    #[serde(rename_all = "camelCase")]
    SetAdd {
        key: String,
        member: String,
        #[serde(default)]
        ttl_seconds: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    SetRemove { key: String, member: String },
    #[serde(rename_all = "camelCase")]
    ZsetAdd {
        key: String,
        member: String,
        score: f64,
        #[serde(default)]
        old_member: Option<String>,
        #[serde(default)]
        ttl_seconds: Option<i64>,
    },
    #[serde(rename_all = "camelCase")]
    ZsetRemove { key: String, member: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisCommandLineResult {
    pub command: String,
    pub output: String,
    pub is_error: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisCommandBatchResult {
    pub results: Vec<RedisCommandLineResult>,
    pub total_elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyspaceDbInfo {
    pub db: String,
    pub keys: u64,
    pub expires: u64,
    pub avg_ttl_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisServerInfo {
    pub version: String,
    pub mode: String,
    pub os: String,
    pub uptime_seconds: u64,
    pub connected_clients: u64,
    pub used_memory_human: String,
    pub used_memory_peak_human: String,
    pub maxmemory_human: String,
    pub mem_fragmentation_ratio: Option<f64>,
    pub instantaneous_ops_per_sec: u64,
    pub total_commands_processed: u64,
    pub keyspace_hits: u64,
    pub keyspace_misses: u64,
    pub keyspace: Vec<RedisKeyspaceDbInfo>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedisPubSubMessage {
    pub sub_id: String,
    pub channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pattern: Option<String>,
    pub payload: String,
    pub timestamp_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoCollectionSummary {
    pub name: String,
    pub collection_type: String,
    #[serde(default)]
    pub document_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoFindRequest {
    pub collection: String,
    #[serde(default)]
    pub filter_json: Option<String>,
    #[serde(default)]
    pub sort_json: Option<String>,
    #[serde(default)]
    pub projection_json: Option<String>,
    #[serde(default)]
    pub skip: u64,
    #[serde(default)]
    pub limit: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoFindResult {
    pub documents: Vec<String>,
    pub total_count: u64,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoIndexInfo {
    pub name: String,
    pub keys_json: String,
    pub unique: bool,
    pub sparse: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MongoCommandResult {
    pub output_json: String,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryLogEntry {
    pub id: String,
    pub timestamp_ms: u64,
    pub connection_id: String,
    pub source: QueryLogSource,
    pub sql: String,
    pub elapsed_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryHistoryEntry {
    pub id: String,
    pub timestamp_ms: u64,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub connection_name: Option<String>,
    #[serde(default)]
    pub engine: Option<Engine>,
    #[serde(default)]
    pub database: Option<String>,
    pub source: QueryLogSource,
    pub sql: String,
    pub elapsed_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub row_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub pinned: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum AiProvider {
    #[default]
    Ollama,
    Openai,
    Anthropic,
    Gemini,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredAiConfig {
    #[serde(default)]
    pub provider: AiProvider,
    pub model: String,
    #[serde(default)]
    pub base_url: Option<String>,
}

impl Default for StoredAiConfig {
    fn default() -> Self {
        Self {
            provider: AiProvider::Ollama,
            model: "qwen2.5-coder:7b".into(),
            base_url: Some("http://127.0.0.1:11434".into()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigStatus {
    pub provider: AiProvider,
    pub model: String,
    pub base_url: Option<String>,
    pub has_api_key: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiQueryRequest {
    pub mode: String,
    pub engine: Engine,
    pub prompt: String,
    #[serde(default)]
    pub current_query: Option<String>,
    #[serde(default)]
    pub error_message: Option<String>,
    #[serde(default)]
    pub schema_context: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiQueryResponse {
    pub query: String,
    pub explanation: String,
    pub provider: AiProvider,
    pub model: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cell_value_preserves_i64_precision_and_truncation_metadata() {
        let big = CellValue::Int("9007199254740993".into());
        let json = serde_json::to_string(&big).unwrap();
        let roundtrip: CellValue = serde_json::from_str(&json).unwrap();
        assert_eq!(roundtrip, big);

        let dec = CellValue::Decimal("12345678901234567890.123456".into());
        assert_eq!(
            serde_json::from_str::<CellValue>(&serde_json::to_string(&dec).unwrap()).unwrap(),
            dec
        );

        let truncated = CellValue::text_from_str(&"x".repeat(TEXT_TRUNCATE_BYTES + 50));
        match truncated {
            CellValue::Text {
                value,
                truncated,
                byte_len,
            } => {
                assert!(truncated);
                assert_eq!(byte_len, TEXT_TRUNCATE_BYTES + 50);
                assert!(value.len() <= TEXT_TRUNCATE_BYTES);
            }
            other => panic!("expected Text, got {other:?}"),
        }
    }

    #[test]
    fn cell_value_truncates_multibyte_utf8_on_char_boundaries() {
        // 4-byte emoji repeated so boundary straddles mid-character
        let mut s = "a".repeat(TEXT_TRUNCATE_BYTES - 2);
        s.push('🦀');
        s.push_str("tail");
        let expected_len = s.len();

        match CellValue::text_from_str(&s) {
            CellValue::Text {
                value,
                truncated,
                byte_len,
            } => {
                assert!(truncated);
                assert_eq!(byte_len, expected_len);
                assert_eq!(value.len(), TEXT_TRUNCATE_BYTES - 2);
            }
            other => panic!("expected Text, got {other:?}"),
        }

        match CellValue::json_from_str(&s) {
            CellValue::Json {
                value,
                truncated,
                byte_len,
            } => {
                assert!(truncated);
                assert_eq!(byte_len, expected_len);
                assert_eq!(value.len(), TEXT_TRUNCATE_BYTES - 2);
            }
            other => panic!("expected Json, got {other:?}"),
        }
    }

    #[test]
    fn cell_value_binary_preview_formats_hex_and_caps_preview() {
        let bytes: Vec<u8> = (0u8..64).collect();
        match CellValue::binary_from_bytes(&bytes) {
            CellValue::Binary {
                byte_len,
                preview_hex,
            } => {
                assert_eq!(byte_len, 64);
                assert_eq!(preview_hex.len(), BINARY_PREVIEW_BYTES * 2);
                assert!(preview_hex.starts_with("00010203"));
            }
            other => panic!("expected Binary, got {other:?}"),
        }
    }

    #[test]
    fn connection_profile_defaults_save_secret_true_and_never_serializes_secrets() {
        let json_in = r#"{
            "id": "p1",
            "name": "Local PG",
            "engine": "postgres",
            "host": "127.0.0.1",
            "port": 5432,
            "database": "app",
            "username": "postgres"
        }"#;
        let profile: ConnectionProfile = serde_json::from_str(json_in).unwrap();
        assert!(profile.save_secret);
        assert!(!profile.read_only);
        assert_eq!(profile.ssl_mode, SslMode::Prefer);

        let serialized = serde_json::to_string(&profile).unwrap();
        assert!(!serialized.contains("password"));
        assert!(!serialized.contains("passphrase"));
    }

    #[test]
    fn resolved_secrets_debug_redacts_values() {
        let secrets = ResolvedSecrets {
            db_password: Some("super-secret-db".into()),
            ssh_password: Some("super-secret-ssh".into()),
            ssh_passphrase: Some("super-secret-key".into()),
        };
        let debug_str = format!("{secrets:?}");
        assert!(!debug_str.contains("super-secret"));
        assert!(debug_str.contains("[REDACTED]"));
    }
}
