import type { CellValue, ColumnInfo } from "./ipc";

export interface ParsedImportData {
  headers: string[];
  rows: unknown[][];
}

export function parseCsvText(rawText: string): ParsedImportData {
  const text = rawText.replace(/^\uFEFF/, "");
  const records: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      row.push(field);
      field = "";
      records.push(row);
      row = [];
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      records.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  // Drop trailing blank lines
  while (
    records.length > 0 &&
    records[records.length - 1].every((cell) => cell.trim() === "")
  ) {
    records.pop();
  }

  if (records.length === 0) {
    throw new Error("CSV file is empty.");
  }

  const headers = records[0].map((h, idx) => h.trim() || `column_${idx + 1}`);
  const rows = records.slice(1).map((r) => {
    const normalized = new Array<string>(headers.length);
    for (let i = 0; i < headers.length; i += 1) {
      normalized[i] = r[i] ?? "";
    }
    return normalized;
  });

  return { headers, rows };
}

export function parseJsonImportText(rawText: string): ParsedImportData {
  const trimmed = rawText.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    throw new Error("JSON file is empty.");
  }

  let items: unknown[];
  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new Error("JSON import expects an array of objects.");
    }
    items = parsed;
  } else {
    // Support NDJSON (one JSON object per line)
    items = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  if (items.length === 0) {
    throw new Error("JSON array contains no rows.");
  }

  const headerSet = new Set<string>();
  const objects: Record<string, unknown>[] = [];
  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each JSON row must be an object.");
    }
    const obj = item as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      headerSet.add(key);
    }
    objects.push(obj);
  }

  const headers = Array.from(headerSet);
  const rows = objects.map((obj) => headers.map((h) => obj[h] ?? null));
  return { headers, rows };
}

export function parseImportContent(
  text: string,
  format: "csv" | "json",
): ParsedImportData {
  return format === "json" ? parseJsonImportText(text) : parseCsvText(text);
}

export function coerceImportValue(
  raw: unknown,
  column: ColumnInfo,
): CellValue {
  if (raw === null || raw === undefined) {
    return { kind: "null" };
  }
  const type = column.dataType.toLowerCase();

  if (typeof raw === "boolean") {
    return { kind: "bool", value: raw };
  }
  if (typeof raw === "number") {
    if (
      Number.isInteger(raw) &&
      /\b(tinyint|smallint|mediumint|bigint|integer|int[248]?|serial|bigserial)\b/.test(
        type,
      )
    ) {
      return { kind: "int", value: String(raw) };
    }
    return { kind: "float", value: raw };
  }
  if (typeof raw === "object") {
    const serialized = JSON.stringify(raw);
    const byteLen = new TextEncoder().encode(serialized).length;
    return /\bjson/i.test(type)
      ? {
          kind: "json",
          value: {
            value: serialized,
            truncated: false,
            byteLen,
          },
        }
      : {
          kind: "text",
          value: {
            value: serialized,
            truncated: false,
            byteLen,
          },
        };
  }

  const str = String(raw);
  const trimmed = str.trim();
  if (trimmed === "" && column.nullable) {
    return { kind: "null" };
  }
  if (/\b(bool|boolean)\b/.test(type)) {
    if (/^(true|t|1|yes)$/i.test(trimmed)) return { kind: "bool", value: true };
    if (/^(false|f|0|no)$/i.test(trimmed)) return { kind: "bool", value: false };
  }
  if (
    /\b(tinyint|smallint|mediumint|bigint|integer|int[248]?|serial|bigserial)\b/.test(
      type,
    ) &&
    /^-?\d+$/.test(trimmed)
  ) {
    return { kind: "int", value: trimmed };
  }
  if (/\b(decimal|numeric|money)\b/.test(type) && /^-?\d+(\.\d+)?$/.test(trimmed)) {
    return { kind: "decimal", value: trimmed };
  }
  if (/\b(float[48]?|real|double)\b/.test(type) && trimmed !== "") {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) {
      return { kind: "float", value: parsed };
    }
  }
  if (/\b(date|time|timestamp|datetime|timestamptz)\b/.test(type)) {
    return { kind: "temporal", value: trimmed };
  }
  if (/\b(json|jsonb)\b/.test(type)) {
    return {
      kind: "json",
      value: {
        value: str,
        truncated: false,
        byteLen: new TextEncoder().encode(str).length,
      },
    };
  }
  return {
    kind: "text",
    value: {
      value: str,
      truncated: false,
      byteLen: new TextEncoder().encode(str).length,
    },
  };
}
