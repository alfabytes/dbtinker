import { format as formatSql } from "sql-formatter";
import type { Engine } from "./ipc";

export function formatSqlText(sql: string, engine?: Engine): string {
  const language =
    engine === "mysql"
      ? "mysql"
      : engine === "sqlite"
        ? "sqlite"
        : "postgresql";
  return formatSql(sql, {
    language,
    keywordCase: "upper",
    tabWidth: 2,
  });
}

export function buildExplainStatement(rawSql: string, engine?: Engine): string {
  const trimmed = rawSql.trim().replace(/;+\s*$/, "").trim();
  if (!trimmed) {
    throw new Error("Enter a SQL statement to explain.");
  }
  if (/^explain\b/i.test(trimmed)) {
    return trimmed;
  }
  if (engine === "sqlite") {
    return `EXPLAIN QUERY PLAN ${trimmed}`;
  }
  if (engine === "mysql" || engine === "duckdb") {
    return `EXPLAIN ${trimmed}`;
  }
  return `EXPLAIN (FORMAT TEXT) ${trimmed}`;
}

/**
 * Extracts the SQL statement surrounding `cursorOffset` when no selection is active.
 */
export function extractStatementAtCursor(
  sql: string,
  cursorOffset: number,
): string {
  if (!sql.trim()) return "";
  const clamped = Math.max(0, Math.min(sql.length, cursorOffset));
  let start = 0;
  let end = sql.length;
  let inSingle = false;
  let inDouble = false;

  const breaks: number[] = [];
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && sql[i + 1] === "'") {
        i += 1;
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === ";" && !inSingle && !inDouble) {
      breaks.push(i);
    }
  }

  for (const pos of breaks) {
    if (pos < clamped) {
      start = pos + 1;
    } else {
      end = pos;
      break;
    }
  }

  const candidate = sql.slice(start, end).trim();
  if (candidate) return candidate;

  // Cursor might be right after a trailing semicolon — fall back to previous non-empty statement
  const before = sql.slice(0, clamped).split(";").map((s) => s.trim()).filter(Boolean);
  return before[before.length - 1] ?? sql.trim();
}

interface ParamMatch {
  name: string;
  start: number;
  end: number;
}

function scanSqlParameters(sql: string): ParamMatch[] {
  const matches: ParamMatch[] = [];
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") i += 1;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }

    // {{param_name}}
    if (ch === "{" && next === "{") {
      const close = sql.indexOf("}}", i + 2);
      if (close > i + 2) {
        const inner = sql.slice(i + 2, close).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(inner)) {
          matches.push({ name: inner, start: i, end: close + 2 });
          i = close + 1;
          continue;
        }
      }
    }

    // :param_name (avoid Postgres ::cast and timestamps like 12:30)
    if (ch === ":" && next && /[A-Za-z_]/.test(next)) {
      const prev = i > 0 ? sql[i - 1] : "";
      if (prev !== ":" && !/[A-Za-z0-9_]/.test(prev)) {
        let end = i + 2;
        while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end])) {
          end += 1;
        }
        matches.push({ name: sql.slice(i + 1, end), start: i, end });
        i = end - 1;
      }
    }
  }

  return matches;
}

export function extractSqlParameters(sql: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const m of scanSqlParameters(sql)) {
    if (!seen.has(m.name)) {
      seen.add(m.name);
      names.push(m.name);
    }
  }
  return names;
}

export interface SqlParamBinding {
  value: string;
  raw?: boolean;
}

function formatParamValue(binding: SqlParamBinding): string {
  const val = binding.value;
  if (binding.raw) return val;
  const trimmed = val.trim();
  if (/^null$/i.test(trimmed)) return "NULL";
  if (/^(true|false)$/i.test(trimmed)) return trimmed.toUpperCase();
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  return `'${val.replaceAll("'", "''")}'`;
}

export function interpolateSqlParameters(
  sql: string,
  bindings: Record<string, SqlParamBinding>,
): string {
  const matches = scanSqlParameters(sql);
  if (matches.length === 0) return sql;
  let out = "";
  let last = 0;
  for (const m of matches) {
    out += sql.slice(last, m.start);
    const binding = bindings[m.name] ?? { value: "" };
    out += formatParamValue(binding);
    last = m.end;
  }
  out += sql.slice(last);
  return out;
}
