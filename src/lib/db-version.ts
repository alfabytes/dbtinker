import type { Engine } from "./ipc";

export interface DbEngineInfo {
  engineName: string;
  version: string | null;
  label: string;
  tooltip: string;
}

const DEFAULT_ENGINE_NAME: Record<Engine, string> = {
  postgres: "PostgreSQL",
  mysql: "MySQL",
  sqlite: "SQLite",
  duckdb: "DuckDB",
  redis: "Redis",
  mongo: "MongoDB",
};

function extractShortVersion(raw: string): string | null {
  const normalized = raw.replace(/^5\.5\.5-(?=\d+\.\d+.*mariadb)/i, "");
  const leading = normalized.match(
    /^(?:(?:PostgreSQL|Redis|Valkey|MongoDB|DuckDB)\s+)?v?(\d+(?:\.\d+){0,2}(?:(?:alpha|beta|rc)\d+)?)/i,
  );
  if (leading?.[1]) return leading[1];
  const fallback = normalized.match(/\bv?(\d+(?:\.\d+){1,2})\b/i);
  return fallback?.[1] ?? null;
}

export function formatDbEngineInfo(
  engine: Engine,
  serverVersion?: string | null,
): DbEngineInfo {
  const raw = serverVersion?.trim() ?? "";
  const isMariaDb = engine === "mysql" && /mariadb/i.test(raw);
  const isValkey = engine === "redis" && /valkey/i.test(raw);
  const engineName = isMariaDb
    ? "MariaDB"
    : isValkey
      ? "Valkey"
      : DEFAULT_ENGINE_NAME[engine];

  if (!raw) {
    return {
      engineName,
      version: null,
      label: engineName,
      tooltip: engineName,
    };
  }

  const version = extractShortVersion(raw);
  const label = version ? `${engineName} ${version}` : engineName;
  const tooltip = new RegExp(engineName, "i").test(raw)
    ? raw
    : `${engineName} ${raw}`;

  return {
    engineName,
    version,
    label,
    tooltip,
  };
}
