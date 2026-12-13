import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { ThemePreference } from './themes';

export type Engine = 'postgres' | 'mysql' | 'sqlite' | 'duckdb' | 'redis' | 'mongo';
export type SslMode = 'disable' | 'prefer' | 'require' | 'verify-ca' | 'verify-full';
export type HostKeyPolicy = 'strict' | 'trust_once' | 'trust_and_save';
export type SecretKind = 'db_password' | 'ssh_password' | 'ssh_passphrase';
export type SshAuthMethod = 'private_key' | 'password';

export interface SshConfig {
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  privateKeyPath?: string | null;
}

export interface EnvTag { label: string; color: string }

export interface ConnectionProfile {
  id: string;
  name: string;
  engine: Engine;
  host?: string | null;
  port?: number | null;
  database?: string | null;
  username?: string | null;
  filePath?: string | null;
  sslMode: SslMode;
  caCertPath?: string | null;
  ssh?: SshConfig | null;
  envTag?: EnvTag | null;
  folder?: string | null;
  readOnly: boolean;
  saveSecret: boolean;
  lastConnectedAt?: number | null;
}

export interface ResolvedSecrets {
  dbPassword?: string | null;
  sshPassword?: string | null;
  sshPassphrase?: string | null;
}

export interface ActiveConnection {
  connectionId: string;
  profileId: string;
  name: string;
  engine: Engine;
  readOnly: boolean;
  envTag?: EnvTag | null;
  database?: string | null;
  serverVersion?: string | null;
}

export type AppError =
  | { kind: 'validation' | 'storage' | 'keychainUnavailable' | 'connection' | 'io'; data: string }
  | { kind: 'secretRequired'; data: { profileId: string; missing: SecretKind[] } }
  | { kind: 'unknownSshHostKey'; data: { host: string; port: number; keyType: string; fingerprintSha256: string } }
  | { kind: 'readOnlyBlocked' | 'queryCancelled' }
  | { kind: 'concurrentModification'; data: { expected: number; actual: number } }
  | { kind: 'sql'; data: { message: string; line: number | null; column: number | null } };

interface TextCell { value: string; truncated: boolean; byteLen: number }

export type CellValue =
  | { kind: 'null' }
  | { kind: 'bool'; value: boolean }
  | { kind: 'float'; value: number }
  | { kind: 'int'; value: string }
  | { kind: 'decimal'; value: string }
  | { kind: 'temporal'; value: string }
  | { kind: 'text'; value: TextCell }
  | { kind: 'json'; value: TextCell }
  | { kind: 'binary'; value: { byteLen: number; previewHex: string } };

export type ColumnValue = [string, CellValue];
export type RowKey = ColumnValue[];
export type ObjectKind = 'table' | 'view' | 'function';

export interface SchemaTree { engine: Engine; schemas: SchemaNode[] }
export interface SchemaNode { name: string; tables: TableSummary[]; views: TableSummary[]; functions: string[] }

export interface TableSummary {
  schema?: string | null;
  name: string;
  kind: ObjectKind;
  columns: string[];
  primaryKey: string[];
  estimatedRows?: number | null;
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultExpr?: string | null;
  isPrimaryKey: boolean;
  isForeignKey: boolean;
  isGenerated?: boolean;
  comment?: string | null;
  extra?: string | null;
}

export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  primary: boolean;
  indexType?: string | null;
}

export interface ForeignKeyInfo {
  name: string;
  columns: string[];
  referencedSchema?: string | null;
  referencedTable: string;
  referencedColumns: string[];
  onDelete?: string | null;
  onUpdate?: string | null;
}

export interface CheckConstraintInfo { name: string; expression: string }

export interface TableStructure {
  schema?: string | null;
  name: string;
  kind: ObjectKind;
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  foreignKeys: ForeignKeyInfo[];
  checkConstraints: CheckConstraintInfo[];
  ddl: string;
}

export interface ObjectDefinition {
  kind: ObjectKind;
  schema?: string | null;
  name: string;
  signature?: string | null;
  definitionSql: string;
}

export type FilterOperator = 'eq' | 'binary_eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'ilike' | 'is_null' | 'is_not_null' | 'in';
export interface FilterCondition { column: string; op: FilterOperator; value?: string | null }
export interface SortSpec { column: string; desc: boolean }

export interface TablePageRequest {
  schema?: string | null;
  table: string;
  filters?: FilterCondition[];
  rawWhere?: string | null;
  sorts?: SortSpec[];
  page: number;
  pageSize: number;
}

export interface TablePage {
  rowKeys: RowKey[];
  columns: ColumnInfo[];
  rows: CellValue[][];
  primaryKey: string[];
  foreignKeys: ForeignKeyInfo[];
  page: number;
  pageSize: number;
  totalRows?: number | null;
  totalRowsEstimated: boolean;
  editable: boolean;
  readOnlyReason?: string | null;
}

export interface TableCellFetchRequest { schema?: string | null; table: string; column: string; pk: RowKey }
export interface FkPeekRequest {
  referencedSchema?: string | null;
  referencedTable: string;
  referencedColumns: string[];
  values: CellValue[];
}

export interface RowRecord { columns: string[]; values: CellValue[] }

export type StagedOp =
  | { op: 'delete'; pk: RowKey }
  | { op: 'update'; pk: RowKey; changes: ColumnValue[] }
  | { op: 'insert'; values: ColumnValue[] };

export interface CommitSummary { deleted: number; updated: number; inserted: number; elapsedMs: number }

export interface ColumnDef {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultExpr?: string | null;
  isPrimaryKey: boolean;
  comment?: string | null;
  extra?: string | null;
}

export interface CreateDatabaseRequest {
  name: string;
  encoding?: string | null;
  charset?: string | null;
  collation?: string | null;
}

export interface CreateTableRequest {
  schema?: string | null;
  name: string;
  columns: ColumnDef[];
}

export type TableDdlOp =
  | { op: 'add_column'; column: ColumnDef }
  | { op: 'alter_column'; oldName: string; original: ColumnDef; column: ColumnDef }
  | { op: 'drop_column'; name: string }
  | { op: 'add_index'; name: string; columns: string[]; unique: boolean }
  | { op: 'drop_index'; name: string }
  | {
      op: 'add_foreign_key';
      name: string;
      columns: string[];
      referencedSchema?: string | null;
      referencedTable: string;
      referencedColumns: string[];
      onDelete?: string | null;
      onUpdate?: string | null;
    }
  | { op: 'drop_foreign_key'; name: string };

export type TableActionPreview =
  | { action: 'rename'; schema?: string | null; oldName: string; newName: string }
  | { action: 'truncate'; schema?: string | null; table: string }
  | { action: 'drop'; schema?: string | null; table: string };

export interface StatementResult {
  resultId?: string | null;
  statement: string;
  columns: string[];
  rows: CellValue[][];
  rowsAffected?: number | null;
  truncated: boolean;
  rowLimit: number;
  elapsedMs: number;
  error?: AppError | null;
}

export interface ExecutionBatchResult {
  results: StatementResult[];
  inTransaction: boolean;
  totalElapsedMs: number;
  stoppedOnError: boolean;
}

export type ExportFormat = 'csv' | 'json' | 'sql_insert';
export type ExportScope = 'current_page' | 'filtered' | 'full_table';
export interface TableExportRequest extends TablePageRequest { format: ExportFormat; scope: ExportScope; destPath: string }
export interface ExportSummary { rowsExported: number; bytesWritten: number; destPath: string; elapsedMs: number }
export interface ExportProgress { exportId: string; rowsExported: number }

export type QueryLogSource = 'grid' | 'sql' | 'edit' | 'ddl' | 'redis' | 'mongo';

export interface RedisKeySummary {
  key: string;
  keyType: string;
  ttlSeconds: number;
}

export interface RedisScanResult {
  cursor: number;
  keys: RedisKeySummary[];
  totalDbSize?: number | null;
}

export interface RedisHashEntry {
  field: string;
  value: string;
}

export interface RedisZSetEntry {
  member: string;
  score: number;
}

export interface RedisStreamEntry {
  id: string;
  fields: RedisHashEntry[];
}

export type RedisKeyValue =
  | {
      kind: 'string';
      value: string;
      isBinary: boolean;
      byteLen: number;
      truncated: boolean;
      decodedValue?: string | null;
      decodedFormat?: string | null;
    }
  | { kind: 'hash'; entries: RedisHashEntry[]; cursor: number; totalLen: number }
  | { kind: 'list'; items: string[]; start: number; totalLen: number }
  | { kind: 'set'; members: string[]; cursor: number; totalLen: number }
  | { kind: 'zset'; entries: RedisZSetEntry[]; cursor: number; totalLen: number }
  | { kind: 'stream'; entries: RedisStreamEntry[]; totalLen: number }
  | { kind: 'other'; rawType: string };

export interface RedisKeyDetail {
  key: string;
  keyType: string;
  ttlSeconds: number;
  memoryBytes?: number | null;
  value: RedisKeyValue;
}

export type RedisSetKeyRequest =
  | { op: 'set_string'; key: string; value: string; ttlSeconds?: number | null }
  | { op: 'hash_set'; key: string; field: string; value: string; oldField?: string | null; ttlSeconds?: number | null }
  | { op: 'hash_delete'; key: string; field: string }
  | { op: 'list_push'; key: string; value: string; head?: boolean; ttlSeconds?: number | null }
  | { op: 'list_set'; key: string; index: number; value: string }
  | { op: 'list_remove'; key: string; index: number }
  | { op: 'set_add'; key: string; member: string; ttlSeconds?: number | null }
  | { op: 'set_remove'; key: string; member: string }
  | { op: 'zset_add'; key: string; member: string; score: number; oldMember?: string | null; ttlSeconds?: number | null }
  | { op: 'zset_remove'; key: string; member: string };

export interface RedisCommandLineResult {
  command: string;
  output: string;
  isError: boolean;
  elapsedMs: number;
}

export interface RedisCommandBatchResult {
  results: RedisCommandLineResult[];
  totalElapsedMs: number;
}

export interface RedisKeyspaceDbInfo {
  db: string;
  keys: number;
  expires: number;
  avgTtlMs: number;
}

export interface RedisServerInfo {
  version: string;
  mode: string;
  os: string;
  uptimeSeconds: number;
  connectedClients: number;
  usedMemoryHuman: string;
  usedMemoryPeakHuman: string;
  maxmemoryHuman: string;
  memFragmentationRatio?: number | null;
  instantaneousOpsPerSec: number;
  totalCommandsProcessed: number;
  keyspaceHits: number;
  keyspaceMisses: number;
  keyspace: RedisKeyspaceDbInfo[];
}

export interface MongoCollectionSummary {
  name: string;
  collectionType: string;
  documentCount?: number | null;
}

export interface MongoFindRequest {
  collection: string;
  filterJson?: string | null;
  sortJson?: string | null;
  projectionJson?: string | null;
  skip?: number;
  limit?: number;
}

export interface MongoFindResult {
  documents: string[];
  totalCount: number;
  elapsedMs: number;
}

export interface MongoIndexInfo {
  name: string;
  keysJson: string;
  unique: boolean;
  sparse: boolean;
}

export interface MongoCommandResult {
  outputJson: string;
  elapsedMs: number;
}

export type AiProvider = 'ollama' | 'openai' | 'anthropic' | 'gemini';

export interface AiConfigStatus {
  provider: AiProvider;
  model: string;
  baseUrl?: string | null;
  hasApiKey: boolean;
}

export interface AiQueryRequest {
  mode: 'generate' | 'fix' | 'optimize';
  engine: Engine;
  prompt: string;
  currentQuery?: string | null;
  errorMessage?: string | null;
  schemaContext?: string | null;
}

export interface AiQueryResponse {
  query: string;
  explanation: string;
  provider: AiProvider;
  model: string;
}
export interface QueryLogEntry {
  id: string;
  timestampMs: number;
  connectionId: string;
  source: QueryLogSource;
  sql: string;
  elapsedMs: number;
  rowCount?: number | null;
  error?: string | null;
}

export interface QueryHistoryEntry {
  id: string;
  timestampMs: number;
  profileId?: string | null;
  connectionName?: string | null;
  engine?: Engine | null;
  database?: string | null;
  source: QueryLogSource;
  sql: string;
  elapsedMs: number;
  rowCount?: number | null;
  error?: string | null;
  pinned: boolean;
}

export interface SavedQuery {
  id: string;
  title: string;
  sql: string;
  connectionId?: string | null;
  updatedAt: string;
}

interface BaseTab {
  id: string;
  title: string;
  profileId: string;
  connectionId?: string;
  disconnected?: boolean;
}

export interface TableTab extends BaseTab {
  type: 'table';
  table: string;
  schema?: string | null;
  objectKind?: 'table' | 'view';
  initialView?: 'data' | 'structure';
  viewNonce?: number;
  filters?: FilterCondition[];
  rawWhere?: string | null;
}

export interface DefinitionTab extends BaseTab {
  type: 'definition';
  name: string;
  schema?: string | null;
  kind: ObjectKind;
}

export interface SqlTab extends BaseTab {
  type: 'sql';
  sql: string;
  sessionId?: string;
  inTransaction?: boolean;
}

export interface RedisKeyTab extends BaseTab {
  type: 'redis_key';
  key: string;
  database?: string | null;
}

export interface RedisConsoleTab extends BaseTab {
  type: 'redis_console';
  commandText: string;
}

export interface RedisPubSubMessage {
  subId: string;
  channel: string;
  pattern?: string | null;
  payload: string;
  timestampMs: number;
}

export interface RedisInfoTab extends BaseTab {
  type: 'redis_info';
}

export interface RedisPubSubTab extends BaseTab {
  type: 'redis_pubsub';
}

export interface MonitorTab extends BaseTab {
  type: 'monitor';
}

export interface ErDiagramTab extends BaseTab {
  type: 'er_diagram';
  schema?: string | null;
}

export interface SchemaDiffTab extends BaseTab {
  type: 'schema_diff';
}

export interface MongoCollectionTab extends BaseTab {
  type: 'mongo_collection';
  collection: string;
  database?: string | null;
}

export interface MongoConsoleTab extends BaseTab {
  type: 'mongo_console';
  commandJson: string;
}

export type WorkspaceTab =
  | TableTab
  | DefinitionTab
  | SqlTab
  | RedisKeyTab
  | RedisConsoleTab
  | RedisInfoTab
  | RedisPubSubTab
  | MonitorTab
  | ErDiagramTab
  | SchemaDiffTab
  | MongoCollectionTab
  | MongoConsoleTab;
export type SplitDirection = 'horizontal' | 'vertical';
export interface LeafPane { type: 'pane'; id: string; tabIds: string[]; activeTabId: string | null }
export interface SplitBranch {
  type: 'split';
  id: string;
  direction: SplitDirection;
  ratio: number;
  first: SplitNode;
  second: SplitNode;
}
export type SplitNode = LeafPane | SplitBranch;

export interface WorkspaceSnapshot {
  layout?: SplitNode | null;
  tabs: WorkspaceTab[];
  activePaneId?: string | null;
  activeTabId?: string | null;
  sidebarOpen: boolean;
  theme?: ThemePreference | null;
}

export interface AppCloseRequest {
  openTransactionSessionIds: string[];
  runningSqlSessionIds: string[];
}

export const ipc = {
  listProfiles: () => invoke<ConnectionProfile[]>('list_profiles'),
  saveProfile: (profile: ConnectionProfile, secrets?: ResolvedSecrets) =>
    invoke<ConnectionProfile>('save_profile', { profile, secrets }),
  deleteProfile: (profileId: string) => invoke<void>('delete_profile', { profileId }),
  keychainStatus: () => invoke<{ available: boolean }>('keychain_status'),
  testConnection: (
    profile: ConnectionProfile, secrets?: ResolvedSecrets, trustPolicy?: HostKeyPolicy, expectedFingerprint?: string,
  ) => invoke<void>('test_connection', { profile, secrets, trustPolicy, expectedFingerprint }),
  connectProfile: (
    profileId: string, runtimeSecrets?: ResolvedSecrets, trustPolicy?: HostKeyPolicy, expectedFingerprint?: string,
  ) => invoke<ActiveConnection>('connect_profile', { profileId, runtimeSecrets, trustPolicy, expectedFingerprint }),
  disconnectProfile: (connectionId: string) => invoke<void>('disconnect_profile', { connectionId }),
  listDatabases: (connectionId: string) => invoke<string[]>('list_databases', { connectionId }),
  switchDatabase: (connectionId: string, database: string) =>
    invoke<ActiveConnection>('switch_database', { connectionId, database }),

  introspectSchema: (connectionId: string) => invoke<SchemaTree>('introspect_schema', { connectionId }),
  getTableStructure: (connectionId: string, schema: string | null | undefined, table: string) =>
    invoke<TableStructure>('get_table_structure', { connectionId, schema, table }),
  getObjectDefinition: (connectionId: string, kind: ObjectKind, schema: string | null | undefined, name: string) =>
    invoke<ObjectDefinition>('get_object_definition', { connectionId, kind, schema, name }),

  fetchTablePage: (connectionId: string, req: TablePageRequest) =>
    invoke<TablePage>('fetch_table_page', { connectionId, req }),
  fetchTableCellValue: (connectionId: string, req: TableCellFetchRequest) =>
    invoke<CellValue>('fetch_table_cell_value', { connectionId, req }),
  peekForeignKey: (connectionId: string, req: FkPeekRequest) =>
    invoke<RowRecord | null>('peek_foreign_key', { connectionId, req }),
  previewStagedChanges: (connectionId: string, schema: string | null | undefined, table: string, ops: StagedOp[]) =>
    invoke<string[]>('preview_staged_changes', { connectionId, schema, table, ops }),
  commitStagedChanges: (connectionId: string, schema: string | null | undefined, table: string, ops: StagedOp[]) =>
    invoke<CommitSummary>('commit_staged_changes', { connectionId, schema, table, ops }),
  readImportFile: (path: string) => invoke<string>('read_import_file', { path }),

  previewCreateDatabase: (connectionId: string, req: CreateDatabaseRequest) =>
    invoke<string[]>('preview_create_database', { connectionId, req }),
  createDatabase: (connectionId: string, req: CreateDatabaseRequest) =>
    invoke<void>('create_database', { connectionId, req }),
  previewDropDatabase: (connectionId: string, name: string) =>
    invoke<string[]>('preview_drop_database', { connectionId, name }),
  dropDatabase: (connectionId: string, name: string) =>
    invoke<void>('drop_database', { connectionId, name }),
  previewCreateTable: (connectionId: string, req: CreateTableRequest) =>
    invoke<string[]>('preview_create_table', { connectionId, req }),
  createTable: (connectionId: string, req: CreateTableRequest) =>
    invoke<void>('create_table', { connectionId, req }),
  previewTableAction: (connectionId: string, action: TableActionPreview) =>
    invoke<string[]>('preview_table_action', { connectionId, action }),
  renameTable: (connectionId: string, schema: string | null | undefined, oldName: string, newName: string) =>
    invoke<void>('rename_table', { connectionId, schema, oldName, newName }),
  truncateTable: (connectionId: string, schema: string | null | undefined, table: string) =>
    invoke<void>('truncate_table', { connectionId, schema, table }),
  dropTable: (connectionId: string, schema: string | null | undefined, table: string) =>
    invoke<void>('drop_table', { connectionId, schema, table }),
  previewTableDdl: (connectionId: string, schema: string | null | undefined, table: string, ops: TableDdlOp[]) =>
    invoke<string[]>('preview_table_ddl', { connectionId, schema, table, ops }),
  applyTableDdl: (connectionId: string, schema: string | null | undefined, table: string, ops: TableDdlOp[]) =>
    invoke<void>('apply_table_ddl', { connectionId, schema, table, ops }),

  executeSqlCursor: (connectionId: string, sessionId: string, execId: string, sql: string,
    cursorOffset: number, selection?: string, rowLimit = 1_000) =>
    invoke<ExecutionBatchResult>('execute_sql_cursor', { connectionId, sessionId, execId, sql, cursorOffset, selection, rowLimit }),
  executeSqlScript: (connectionId: string, sessionId: string, execId: string, sql: string, rowLimit = 1_000) =>
    invoke<ExecutionBatchResult>('execute_sql_script', { connectionId, sessionId, execId, sql, rowLimit }),
  cancelSqlExecution: (sessionId: string, execId: string) =>
    invoke<void>('cancel_sql_execution', { sessionId, execId }),
  fetchBufferedCell: (sessionId: string, resultId: string, rowIdx: number, colIdx: number) =>
    invoke<CellValue>('fetch_buffered_cell', { sessionId, resultId, rowIdx, colIdx }),
  resetSqlSession: (connectionId: string, sessionId: string) =>
    invoke<void>('reset_sql_session', { connectionId, sessionId }),
  closeSqlSession: (sessionId: string) => invoke<void>('close_sql_session', { sessionId }),
  listSavedQueries: () => invoke<SavedQuery[]>('list_saved_queries'),
  saveQuery: (query: SavedQuery) => invoke<SavedQuery>('save_query', { query }),
  deleteSavedQuery: (id: string) => invoke<void>('delete_saved_query', { id }),
  listQueryHistory: () => invoke<QueryHistoryEntry[]>('list_query_history'),
  togglePinQueryHistory: (id: string) => invoke<QueryHistoryEntry[]>('toggle_pin_query_history', { id }),
  deleteQueryHistoryEntry: (id: string) => invoke<QueryHistoryEntry[]>('delete_query_history_entry', { id }),
  clearQueryHistory: (keepPinned = true) => invoke<QueryHistoryEntry[]>('clear_query_history', { keepPinned }),

  exportTable: (connectionId: string, exportId: string, req: TableExportRequest) =>
    invoke<ExportSummary>('export_table', { connectionId, exportId, req }),
  exportSqlResult: (sessionId: string, resultId: string, format: ExportFormat, tableName: string, destPath: string) =>
    invoke<ExportSummary>('export_sql_result', { sessionId, resultId, format, tableName, destPath }),
  cancelExport: (exportId: string) => invoke<void>('cancel_export', { exportId }),
  writeTextFile: (path: string, content: string) => invoke<void>('write_text_file', { path, content }),
  onExportProgress: (onProgress: (progress: ExportProgress) => void) =>
    listen<ExportProgress>('export-progress', ({ payload }) => onProgress(payload)),
  onQueryLog: (onEntry: (entry: QueryLogEntry) => void) =>
    listen<QueryLogEntry>('query-log', ({ payload }) => onEntry(payload)),

  getSqlActivity: () => invoke<AppCloseRequest>('get_sql_activity'),
  loadWorkspace: () => invoke<WorkspaceSnapshot>('load_workspace'),
  saveWorkspace: (snapshot: WorkspaceSnapshot) => invoke<void>('save_workspace', { snapshot }),
  confirmAppClose: (confirmedSessionIds?: string[], snapshot?: WorkspaceSnapshot) =>
    invoke<void>('confirm_app_close', { confirmedSessionIds, snapshot }),
  onAppCloseRequested: (onClose: (request: AppCloseRequest) => void) =>
    listen<AppCloseRequest>('app-close-requested', ({ payload }) => onClose(payload)),
  onCloseTabRequested: (onClose: () => void) => listen('close-tab-requested', onClose),

  redisScanKeys: (connectionId: string, pattern?: string, cursor = 0, count = 200) =>
    invoke<RedisScanResult>('redis_scan_keys', { connectionId, pattern, cursor, count }),
  redisGetKey: (connectionId: string, key: string, cursor = 0, count = 200) =>
    invoke<RedisKeyDetail>('redis_get_key', { connectionId, key, cursor, count }),
  redisSetKey: (connectionId: string, request: RedisSetKeyRequest) =>
    invoke<void>('redis_set_key', { connectionId, request }),
  redisSetTtl: (connectionId: string, key: string, ttlSeconds: number | null) =>
    invoke<void>('redis_set_ttl', { connectionId, key, ttlSeconds }),
  redisRenameKey: (connectionId: string, oldKey: string, newKey: string) =>
    invoke<void>('redis_rename_key', { connectionId, oldKey, newKey }),
  redisDeleteKeys: (connectionId: string, keys: string[]) =>
    invoke<number>('redis_delete_keys', { connectionId, keys }),
  redisDeletePrefix: (connectionId: string, prefix: string) =>
    invoke<number>('redis_delete_prefix', { connectionId, prefix }),
  redisGetInfo: (connectionId: string) =>
    invoke<RedisServerInfo>('redis_get_info', { connectionId }),
  redisExecuteCommand: (connectionId: string, command: string) =>
    invoke<RedisCommandBatchResult>('redis_execute_command', { connectionId, command }),
  redisPublish: (connectionId: string, channel: string, message: string) =>
    invoke<number>('redis_publish', { connectionId, channel, message }),
  redisPubsubStart: (connectionId: string, subId: string, channels: string[], isPattern: boolean) =>
    invoke<void>('redis_pubsub_start', { connectionId, subId, channels, isPattern }),
  redisPubsubStop: (subId: string) =>
    invoke<void>('redis_pubsub_stop', { subId }),
  onRedisPubSubMessage: (onMessage: (msg: RedisPubSubMessage) => void) =>
    listen<RedisPubSubMessage>('redis-pubsub-message', ({ payload }) => onMessage(payload)),

  mongoListCollections: (connectionId: string) =>
    invoke<MongoCollectionSummary[]>('mongo_list_collections', { connectionId }),
  mongoFindDocuments: (connectionId: string, request: MongoFindRequest) =>
    invoke<MongoFindResult>('mongo_find_documents', { connectionId, request }),
  mongoInsertDocument: (connectionId: string, collection: string, documentJson: string) =>
    invoke<string>('mongo_insert_document', { connectionId, collection, documentJson }),
  mongoReplaceDocument: (connectionId: string, collection: string, idJson: string, documentJson: string) =>
    invoke<number>('mongo_replace_document', { connectionId, collection, idJson, documentJson }),
  mongoDeleteDocuments: (connectionId: string, collection: string, idsJson: string[]) =>
    invoke<number>('mongo_delete_documents', { connectionId, collection, idsJson }),
  mongoListIndexes: (connectionId: string, collection: string) =>
    invoke<MongoIndexInfo[]>('mongo_list_indexes', { connectionId, collection }),
  mongoCreateCollection: (connectionId: string, name: string) =>
    invoke<void>('mongo_create_collection', { connectionId, name }),
  mongoDropCollection: (connectionId: string, name: string) =>
    invoke<void>('mongo_drop_collection', { connectionId, name }),
  mongoRunCommand: (connectionId: string, commandJson: string) =>
    invoke<MongoCommandResult>('mongo_run_command', { connectionId, commandJson }),

  aiGetConfig: () => invoke<AiConfigStatus>('ai_get_config'),
  aiSaveConfig: (params: {
    provider: AiProvider;
    model: string;
    baseUrl?: string | null;
    apiKey?: string | null;
    clearApiKey?: boolean;
  }) => invoke<AiConfigStatus>('ai_save_config', params),
  aiGenerateQuery: (request: AiQueryRequest) =>
    invoke<AiQueryResponse>('ai_generate_query', { request }),
};
