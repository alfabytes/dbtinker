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
  if (engine === "mysql") {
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
