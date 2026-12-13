import type { CellValue } from "./ipc";

export interface ColumnQuickStats {
  count: number;
  nonNull: number;
  nullCount: number;
  numericCount: number;
  sum: number | null;
  avg: number | null;
  min: number | null;
  max: number | null;
}

export function cellToNumber(cell: CellValue | undefined): number | null {
  if (!cell) return null;
  switch (cell.kind) {
    case "float":
      return Number.isFinite(cell.value) ? cell.value : null;
    case "int":
    case "decimal": {
      const n = Number(cell.value);
      return Number.isFinite(n) ? n : null;
    }
    case "text": {
      const trimmed = cell.value.value.trim();
      if (!trimmed) return null;
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : null;
    }
    default:
      return null;
  }
}

export function computeColumnStats(values: Array<CellValue | undefined>): ColumnQuickStats {
  let nonNull = 0;
  let nullCount = 0;
  let numericCount = 0;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;

  for (const cell of values) {
    if (!cell || cell.kind === "null") {
      nullCount += 1;
      continue;
    }
    nonNull += 1;
    const n = cellToNumber(cell);
    if (n !== null) {
      numericCount += 1;
      sum += n;
      if (n < min) min = n;
      if (n > max) max = n;
    }
  }

  return {
    count: values.length,
    nonNull,
    nullCount,
    numericCount,
    sum: numericCount > 0 ? sum : null,
    avg: numericCount > 0 ? sum / numericCount : null,
    min: numericCount > 0 ? min : null,
    max: numericCount > 0 ? max : null,
  };
}

export function formatStatNumber(n: number): string {
  if (Number.isInteger(n)) return n.toLocaleString();
  return Number(n.toFixed(2)).toLocaleString();
}
