import type { CellValue, Engine } from "./ipc";

export type CopyRowsFormat = "csv" | "json" | "sql_insert" | "markdown" | "tsv";

export interface CopyRowsOptions {
  tableName?: string;
  schema?: string | null;
  engine?: Engine;
}

function cellToPlainString(cell: CellValue | undefined): string {
  if (!cell || cell.kind === "null") return "";
  switch (cell.kind) {
    case "bool":
      return cell.value ? "true" : "false";
    case "int":
    case "decimal":
    case "temporal":
      return cell.value;
    case "float":
      return Number.isFinite(cell.value) ? String(cell.value) : "";
    case "text":
    case "json":
      return cell.value.value;
    case "binary":
      return `0x${cell.value.previewHex}`;
  }
}

function cellToJsonValue(cell: CellValue | undefined): unknown {
  if (!cell || cell.kind === "null") return null;
  switch (cell.kind) {
    case "bool":
      return cell.value;
    case "int": {
      const n = Number(cell.value);
      return Number.isSafeInteger(n) ? n : cell.value;
    }
    case "float":
      return cell.value;
    case "decimal":
    case "temporal":
      return cell.value;
    case "text":
      return cell.value.value;
    case "json":
      try {
        return JSON.parse(cell.value.value);
      } catch {
        return cell.value.value;
      }
    case "binary":
      return `0x${cell.value.previewHex}`;
  }
}

function quoteIdent(name: string, engine?: Engine): string {
  if (engine === "mysql") {
    return `\`${name.replaceAll("`", "``")}\``;
  }
  return `"${name.replaceAll('"', '""')}"`;
}

function formatSqlLiteral(cell: CellValue | undefined, engine?: Engine): string {
  if (!cell || cell.kind === "null") return "NULL";
  switch (cell.kind) {
    case "bool":
      return cell.value ? "TRUE" : "FALSE";
    case "int":
    case "decimal":
      return cell.value;
    case "float":
      return Number.isFinite(cell.value) ? String(cell.value) : "NULL";
    case "temporal": {
      const escaped = cell.value.replaceAll("'", "''");
      return `'${escaped}'`;
    }
    case "text":
    case "json": {
      const escaped = cell.value.value.replaceAll("'", "''");
      return `'${escaped}'`;
    }
    case "binary":
      if (engine === "postgres") {
        return `E'\\\\x${cell.value.previewHex}'`;
      }
      return `X'${cell.value.previewHex}'`;
  }
}

function escapeCsvCell(value: string): string {
  if (
    value.includes(",") ||
    value.includes('"') ||
    value.includes("\n") ||
    value.includes("\r")
  ) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

function escapeMarkdownCell(value: string): string {
  return value
    .replaceAll("|", "\\|")
    .replaceAll("\r\n", "<br>")
    .replaceAll("\n", "<br>");
}

export function formatRowsAsCsv(
  columns: string[],
  rows: CellValue[][],
): string {
  const lines = [columns.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(
      columns.map((_, idx) => escapeCsvCell(cellToPlainString(row[idx]))).join(","),
    );
  }
  return lines.join("\n");
}

export function formatRowsAsTsv(
  columns: string[],
  rows: CellValue[][],
  includeHeader = true,
): string {
  const sanitize = (s: string) =>
    s.replaceAll("\t", " ").replaceAll("\r\n", " ").replaceAll("\n", " ");
  const lines: string[] = [];
  if (includeHeader) {
    lines.push(columns.map(sanitize).join("\t"));
  }
  for (const row of rows) {
    lines.push(
      columns
        .map((_, idx) => sanitize(cellToPlainString(row[idx])))
        .join("\t"),
    );
  }
  return lines.join("\n");
}

export function formatRowsAsJson(
  columns: string[],
  rows: CellValue[][],
): string {
  const objects = rows.map((row) => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i += 1) {
      obj[columns[i] ?? `col_${i + 1}`] = cellToJsonValue(row[i]);
    }
    return obj;
  });
  return JSON.stringify(objects, null, 2);
}

export function formatRowsAsSqlInsert(
  columns: string[],
  rows: CellValue[][],
  options: CopyRowsOptions = {},
): string {
  const tableName = options.tableName?.trim() || "table_name";
  const qualified = options.schema?.trim()
    ? `${quoteIdent(options.schema.trim(), options.engine)}.${quoteIdent(tableName, options.engine)}`
    : quoteIdent(tableName, options.engine);
  const colList = columns
    .map((c) => quoteIdent(c, options.engine))
    .join(", ");
  return rows
    .map((row) => {
      const values = columns
        .map((_, idx) => formatSqlLiteral(row[idx], options.engine))
        .join(", ");
      return `INSERT INTO ${qualified} (${colList}) VALUES (${values});`;
    })
    .join("\n");
}

export function formatRowsAsMarkdown(
  columns: string[],
  rows: CellValue[][],
): string {
  const header = `| ${columns.map(escapeMarkdownCell).join(" | ")} |`;
  const sep = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(
    (row) =>
      `| ${columns
        .map((_, idx) => {
          const cell = row[idx];
          return cell?.kind === "null"
            ? "*NULL*"
            : escapeMarkdownCell(cellToPlainString(cell));
        })
        .join(" | ")} |`,
  );
  return [header, sep, ...body].join("\n");
}

export function formatRows(
  format: CopyRowsFormat,
  columns: string[],
  rows: CellValue[][],
  options: CopyRowsOptions = {},
): string {
  switch (format) {
    case "csv":
      return formatRowsAsCsv(columns, rows);
    case "tsv":
      return formatRowsAsTsv(columns, rows);
    case "json":
      return formatRowsAsJson(columns, rows);
    case "sql_insert":
      return formatRowsAsSqlInsert(columns, rows, options);
    case "markdown":
      return formatRowsAsMarkdown(columns, rows);
  }
}
