import { ipc, type ActiveConnection, type CellValue } from "./ipc";
import { cellText } from "../components/DataGrid/cells";

export interface ActiveProcessRow {
  pid: string;
  user: string;
  database: string;
  state: string;
  durationSec: number | null;
  query: string;
  canKill: boolean;
}

export interface TableStorageRow {
  schema: string;
  name: string;
  totalBytes: number;
  dataBytes: number;
  indexBytes: number;
  estimatedRows: number | null;
}

export interface StorageStatsSummary {
  totalBytes: number;
  cacheHitRatio: number | null;
  note?: string;
  tables: TableStorageRow[];
}

export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function cellNum(cell?: CellValue): number {
  if (!cell || cell.kind === "null") return 0;
  if (cell.kind === "float") return Number.isFinite(cell.value) ? cell.value : 0;
  if (cell.kind === "int" || cell.kind === "decimal") {
    const n = Number(cell.value);
    return Number.isFinite(n) ? n : 0;
  }
  const n = Number(cellText(cell));
  return Number.isFinite(n) ? n : 0;
}

function cellStr(cell?: CellValue): string {
  if (!cell || cell.kind === "null") return "";
  return cellText(cell);
}

export function parsePostgresProcessRows(rows: CellValue[][]): ActiveProcessRow[] {
  return rows.map((row) => ({
    pid: cellStr(row[0]),
    user: cellStr(row[1]),
    database: cellStr(row[2]),
    state: cellStr(row[3]) || "active",
    durationSec: row[4] && row[4].kind !== "null" ? cellNum(row[4]) : null,
    query: cellStr(row[5]),
    canKill: Boolean(cellStr(row[0])),
  }));
}

export function parseMysqlProcessRows(
  columns: string[],
  rows: CellValue[][],
): ActiveProcessRow[] {
  const idx = (name: string) =>
    columns.findIndex((c) => c.toLowerCase() === name.toLowerCase());
  const idI = idx("Id");
  const userI = idx("User");
  const dbI = idx("db");
  const cmdI = idx("Command");
  const timeI = idx("Time");
  const stateI = idx("State");
  const infoI = idx("Info");
  return rows.map((row) => ({
    pid: idI >= 0 ? cellStr(row[idI]) : "",
    user: userI >= 0 ? cellStr(row[userI]) : "",
    database: dbI >= 0 ? cellStr(row[dbI]) : "",
    state:
      (stateI >= 0 ? cellStr(row[stateI]) : "") ||
      (cmdI >= 0 ? cellStr(row[cmdI]) : ""),
    durationSec: timeI >= 0 ? cellNum(row[timeI]) : null,
    query: infoI >= 0 ? cellStr(row[infoI]) : "",
    canKill: idI >= 0 && Boolean(cellStr(row[idI])),
  }));
}

export function parseRedisClientList(raw: string): ActiveProcessRow[] {
  const rows: ActiveProcessRow[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const fields: Record<string, string> = {};
    for (const pair of trimmed.split(/\s+/)) {
      const eq = pair.indexOf("=");
      if (eq > 0) {
        fields[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
    }
    if (!fields.id && !fields.addr) continue;
    rows.push({
      pid: fields.id ?? fields.addr ?? "",
      user: fields.user ?? "default",
      database: fields.db ? `db${fields.db}` : "db0",
      state: fields.flags ?? "connected",
      durationSec: fields.age ? Number(fields.age) : null,
      query: fields.cmd ? `${fields.cmd} (${fields.addr ?? ""})` : fields.addr ?? "",
      canKill: Boolean(fields.id),
    });
  }
  return rows;
}

export function parseStorageRows(rows: CellValue[][]): TableStorageRow[] {
  return rows.map((row) => ({
    schema: cellStr(row[0]),
    name: cellStr(row[1]),
    totalBytes: cellNum(row[2]),
    dataBytes: cellNum(row[3]),
    indexBytes: cellNum(row[4]),
    estimatedRows: row[5] && row[5].kind !== "null" ? Math.round(cellNum(row[5])) : null,
  }));
}

async function runMonitorSql(connectionId: string, sql: string) {
  const sessionId = `monitor:${connectionId}`;
  const execId = `mon-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const batch = await ipc.executeSqlScript(connectionId, sessionId, execId, sql, 200);
  const first = batch.results[0];
  if (!first) return { columns: [] as string[], rows: [] as CellValue[][] };
  if (first.error) {
    throw new Error(
      "data" in first.error && typeof first.error.data === "object" && first.error.data && "message" in first.error.data
        ? String((first.error.data as { message: unknown }).message)
        : String(first.error.kind),
    );
  }
  return { columns: first.columns, rows: first.rows };
}

export async function fetchActiveProcesses(
  connection: ActiveConnection,
): Promise<ActiveProcessRow[]> {
  if (connection.engine === "postgres") {
    const res = await runMonitorSql(
      connection.connectionId,
      `SELECT pid::text, COALESCE(usename, ''), COALESCE(datname, ''), COALESCE(state, ''),
              EXTRACT(EPOCH FROM (now() - query_start))::double precision,
              COALESCE(query, '')
       FROM pg_stat_activity
       WHERE pid <> pg_backend_pid()
       ORDER BY query_start DESC NULLS LAST
       LIMIT 100`,
    );
    return parsePostgresProcessRows(res.rows);
  }
  if (connection.engine === "mysql") {
    const res = await runMonitorSql(connection.connectionId, "SHOW FULL PROCESSLIST");
    return parseMysqlProcessRows(res.columns, res.rows);
  }
  if (connection.engine === "redis") {
    const batch = await ipc.redisExecuteCommand(
      connection.connectionId,
      "CLIENT LIST",
    );
    const out = batch.results[0];
    if (!out || out.isError) {
      throw new Error(out?.output || "CLIENT LIST failed");
    }
    return parseRedisClientList(out.output);
  }
  if (connection.engine === "mongo") {
    const res = await ipc.mongoRunCommand(
      connection.connectionId,
      JSON.stringify({ currentOp: 1, active: true }),
    );
    const parsed = JSON.parse(res.outputJson) as {
      inprog?: Array<Record<string, unknown>>;
    };
    return (parsed.inprog ?? []).map((op) => ({
      pid: String(op.opid ?? ""),
      user: String(op.client ?? ""),
      database: String(op.ns ?? ""),
      state: String(op.op ?? "active"),
      durationSec: typeof op.secs_running === "number" ? op.secs_running : null,
      query: JSON.stringify(op.command ?? op.query ?? {}),
      canKill: op.opid != null,
    }));
  }
  return [];
}

export async function killActiveProcess(
  connection: ActiveConnection,
  pid: string,
): Promise<void> {
  const numericPid = Number.parseInt(pid, 10);
  if (!Number.isFinite(numericPid)) {
    throw new Error(`Invalid process id: ${pid}`);
  }
  if (connection.engine === "postgres") {
    await runMonitorSql(
      connection.connectionId,
      `SELECT pg_cancel_backend(${numericPid})`,
    );
    return;
  }
  if (connection.engine === "mysql") {
    await runMonitorSql(connection.connectionId, `KILL QUERY ${numericPid}`);
    return;
  }
  if (connection.engine === "redis") {
    await ipc.redisExecuteCommand(
      connection.connectionId,
      `CLIENT KILL ID ${numericPid}`,
    );
    return;
  }
  if (connection.engine === "mongo") {
    await ipc.mongoRunCommand(
      connection.connectionId,
      JSON.stringify({ killOp: 1, op: numericPid }),
    );
  }
}

export async function fetchStorageStats(
  connection: ActiveConnection,
): Promise<StorageStatsSummary> {
  if (connection.engine === "postgres") {
    const [tablesRes, cacheRes] = await Promise.all([
      runMonitorSql(
        connection.connectionId,
        `SELECT n.nspname, c.relname,
                pg_total_relation_size(c.oid)::bigint,
                pg_relation_size(c.oid)::bigint,
                pg_indexes_size(c.oid)::bigint,
                GREATEST(c.reltuples, 0)::bigint
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p', 'm')
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
         ORDER BY pg_total_relation_size(c.oid) DESC
         LIMIT 50`,
      ),
      runMonitorSql(
        connection.connectionId,
        `SELECT CASE WHEN (blks_hit + blks_read) > 0
                THEN ROUND((blks_hit::numeric / (blks_hit + blks_read)) * 100, 2)
                ELSE 100 END
         FROM pg_stat_database
         WHERE datname = current_database()`,
      ).catch(() => ({ columns: [], rows: [] })),
    ]);
    const tables = parseStorageRows(tablesRes.rows);
    const totalBytes = tables.reduce((acc, t) => acc + t.totalBytes, 0);
    const cacheHitRatio =
      cacheRes.rows[0]?.[0] != null ? cellNum(cacheRes.rows[0][0]) : null;
    return { totalBytes, cacheHitRatio, tables };
  }

  if (connection.engine === "mysql") {
    const res = await runMonitorSql(
      connection.connectionId,
      `SELECT table_schema, table_name,
              COALESCE(data_length, 0) + COALESCE(index_length, 0),
              COALESCE(data_length, 0),
              COALESCE(index_length, 0),
              COALESCE(table_rows, 0)
       FROM information_schema.tables
       WHERE table_schema = DATABASE()
       ORDER BY (COALESCE(data_length, 0) + COALESCE(index_length, 0)) DESC
       LIMIT 50`,
    );
    const tables = parseStorageRows(res.rows);
    const totalBytes = tables.reduce((acc, t) => acc + t.totalBytes, 0);
    return { totalBytes, cacheHitRatio: null, tables };
  }

  if (connection.engine === "duckdb") {
    const res = await runMonitorSql(
      connection.connectionId,
      `SELECT schema_name, table_name, 0, 0, 0, estimated_size
       FROM duckdb_tables()
       ORDER BY estimated_size DESC
       LIMIT 50`,
    );
    const tables = parseStorageRows(res.rows);
    return {
      totalBytes: 0,
      cacheHitRatio: null,
      note: "DuckDB reports estimated row counts per table.",
      tables,
    };
  }

  if (connection.engine === "sqlite") {
    const res = await runMonitorSql(
      connection.connectionId,
      `SELECT 'main', name, 0, 0, 0, NULL
       FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`,
    );
    const tables = parseStorageRows(res.rows);
    return {
      totalBytes: 0,
      cacheHitRatio: null,
      note: "SQLite stores all tables inside a single database file.",
      tables,
    };
  }

  if (connection.engine === "redis") {
    const info = await ipc.redisGetInfo(connection.connectionId);
    const totalOps = info.keyspaceHits + info.keyspaceMisses;
    const cacheHitRatio =
      totalOps > 0
        ? Number(((info.keyspaceHits / totalOps) * 100).toFixed(2))
        : null;
    const tables: TableStorageRow[] = info.keyspace.map((ks) => ({
      schema: "redis",
      name: ks.db,
      totalBytes: 0,
      dataBytes: 0,
      indexBytes: 0,
      estimatedRows: ks.keys,
    }));
    return {
      totalBytes: 0,
      cacheHitRatio,
      note: `Used memory: ${info.usedMemoryHuman} (peak: ${info.usedMemoryPeakHuman})`,
      tables,
    };
  }

  if (connection.engine === "mongo") {
    const res = await ipc.mongoRunCommand(
      connection.connectionId,
      JSON.stringify({ dbStats: 1 }),
    );
    const stats = JSON.parse(res.outputJson) as {
      storageSize?: number;
      dataSize?: number;
      indexSize?: number;
      objects?: number;
      collections?: number;
    };
    const totalBytes = Number(stats.storageSize ?? stats.dataSize ?? 0);
    return {
      totalBytes,
      cacheHitRatio: null,
      note: `${stats.collections ?? 0} collections · ${(stats.objects ?? 0).toLocaleString()} documents`,
      tables: [
        {
          schema: connection.database ?? "db",
          name: `${connection.database ?? "database"} (all collections)`,
          totalBytes:
            Number(stats.dataSize ?? 0) + Number(stats.indexSize ?? 0),
          dataBytes: Number(stats.dataSize ?? 0),
          indexBytes: Number(stats.indexSize ?? 0),
          estimatedRows: stats.objects ?? null,
        },
      ],
    };
  }

  return { totalBytes: 0, cacheHitRatio: null, tables: [] };
}
