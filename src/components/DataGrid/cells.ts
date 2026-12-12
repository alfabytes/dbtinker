import type { CellValue, ColumnInfo } from "../../lib/ipc";

export const INLINE_TEXT_MAX_CHARS = 100;

export function isLongTextColumn(column: ColumnInfo): boolean {
  return /\b(text|tinytext|mediumtext|longtext|clob|nclob|ntext|json|jsonb|xml)\b/i.test(
    column.dataType,
  );
}

export function shouldUseTextModal(
  column: ColumnInfo,
  value: CellValue,
): boolean {
  if (value.kind === "json") return true;
  if (isLongTextColumn(column)) return true;
  if (
    value.kind === "text" &&
    (value.value.truncated ||
      value.value.value.includes("\n") ||
      value.value.value.length > INLINE_TEXT_MAX_CHARS)
  ) {
    return true;
  }
  return false;
}

export function isNumericCell(column: ColumnInfo, value: CellValue): boolean {
  if (
    value.kind === "int" ||
    value.kind === "float" ||
    value.kind === "decimal"
  ) {
    return true;
  }
  if (value.kind === "null") {
    return /\b(tinyint|smallint|mediumint|bigint|integer|int[248]?|serial|bigserial|decimal|numeric|money|float[48]?|real|double)\b/i.test(
      column.dataType,
    );
  }
  return false;
}

export function cellText(cell: CellValue): string {
  switch (cell.kind) {
    case "null":
      return "NULL";
    case "text":
    case "json":
      return cell.value.value;
    case "binary":
      return `<binary ${cell.value.byteLen} bytes>`;
    default:
      return String(cell.value);
  }
}
export function isTruncated(cell: CellValue): boolean {
  return (cell.kind === "text" || cell.kind === "json") && cell.value.truncated;
}
export function needsFullValue(cell: CellValue): boolean {
  return (
    isTruncated(cell) ||
    (cell.kind === "binary" &&
      cell.value.previewHex.length !== cell.value.byteLen * 2)
  );
}
export function errorText(error: unknown): string {
  if (error && typeof error === "object" && "kind" in error) {
    const value = error as {
      kind: string;
      data?: string | { message?: string };
    };
    return typeof value.data === "string"
      ? value.data
      : (value.data?.message ?? value.kind);
  }
  return error instanceof Error ? error.message : String(error);
}
// Keep an existing tag: a SQLite BOOLEAN may arrive as Int, a MySQL bit as Binary.
// Metadata is only needed for NULL/default insert cells, which carry no value tag.
export function parseCellInput(
  input: string,
  original: CellValue,
  column: ColumnInfo,
): CellValue {
  let kind = original.kind;
  if (kind === "null") {
    const type = column.dataType.toLowerCase();
    if (/\b(bool|boolean)\b/.test(type)) kind = "bool";
    else if (
      /\b(tinyint|smallint|mediumint|bigint|integer|int[248]?|serial|bigserial)\b/.test(
        type,
      )
    )
      kind = "int";
    else if (/\b(decimal|numeric|money)\b/.test(type)) kind = "decimal";
    else if (/\b(float[48]?|real|double)\b/.test(type)) kind = "float";
    else if (/\b(json|jsonb)\b/.test(type)) kind = "json";
    else if (/\b(date|time|timestamp|datetime|timestamptz)\b/.test(type))
      kind = "temporal";
    else kind = "text";
  }
  switch (kind) {
    case "bool":
      if (input !== "true" && input !== "false")
        throw new Error("Use true or false.");
      return { kind, value: input === "true" };
    case "int":
      if (!/^[+-]?\d+$/.test(input)) throw new Error("Enter a whole number.");
      return { kind, value: input };
    case "decimal":
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(input))
        throw new Error("Enter a decimal number.");
      return { kind, value: input };
    case "float": {
      const value = Number(input);
      if (!input.trim() || !Number.isFinite(value))
        throw new Error("Enter a finite number.");
      return { kind, value };
    }
    case "json":
      JSON.parse(input);
      return {
        kind,
        value: {
          value: input,
          truncated: false,
          byteLen: new TextEncoder().encode(input).length,
        },
      };
    case "text":
      return {
        kind,
        value: {
          value: input,
          truncated: false,
          byteLen: new TextEncoder().encode(input).length,
        },
      };
    case "temporal":
      return { kind, value: input };
    case "binary":
      throw new Error("Binary editing is unavailable.");
  }
}
