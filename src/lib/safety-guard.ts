import type { ActiveConnection } from "./ipc";

const PROD_LABEL_RE = /\b(prod|production|prd|live)\b/i;

export function isProductionConnection(
  conn?: Pick<ActiveConnection, "name" | "envTag"> | null,
): boolean {
  const label = conn?.envTag?.label?.trim();
  if (label && PROD_LABEL_RE.test(label)) return true;
  return false;
}

/**
 * Strips single/double-quoted literals and SQL comments before checking
 * whether the SQL contains write or DDL keywords.
 */
export function isDestructiveSql(sql: string): boolean {
  let cleaned = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        cleaned += " ";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
        cleaned += " ";
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && next === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
        cleaned += " ";
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"' && next === '"') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
        cleaned += " ";
      }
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
    cleaned += ch;
  }

  return /\b(DELETE|UPDATE|INSERT|REPLACE|MERGE|DROP|TRUNCATE|ALTER|CREATE|GRANT|REVOKE)\b/i.test(
    cleaned,
  );
}

export function confirmProductionWrite(
  conn: Pick<ActiveConnection, "name" | "envTag"> | undefined | null,
  actionDescription: string,
): boolean {
  if (!isProductionConnection(conn)) return true;
  const label = conn?.envTag?.label || "PROD";
  const name = conn?.name || "production database";
  return window.confirm(
    `[${label}] Safety Guard — "${name}"\n\nYou are about to ${actionDescription} on a production connection.\n\nAre you sure you want to proceed?`,
  );
}
