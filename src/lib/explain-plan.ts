import type { CellValue, Engine, StatementResult } from "./ipc";
import { cellText } from "../components/DataGrid/cells";

export interface ExplainNode {
  id: string;
  label: string;
  relation?: string;
  detail?: string;
  startupCost?: number;
  totalCost?: number;
  actualTimeMs?: number;
  rows?: number;
  warning?: string;
  children: ExplainNode[];
}

export interface ParsedExplainPlan {
  dialect: string;
  roots: ExplainNode[];
  maxCost: number;
  totalTimeMs?: number;
  warnings: string[];
}

function detectWarning(label: string, detail?: string): string | undefined {
  const hay = `${label} ${detail ?? ""}`.toLowerCase();
  if (
    hay.includes("seq scan") ||
    hay.includes("full table scan") ||
    /\bscan\s+\w+/.test(hay) && !hay.includes("index") && !hay.includes("covering")
  ) {
    return "Full table scan";
  }
  if (hay.includes("type=all") || hay.includes("access=all")) {
    return "Full table scan (ALL)";
  }
  if (hay.includes("using temporary") || hay.includes("using filesort")) {
    return "Temp table / filesort";
  }
  if (hay.includes("nested loop")) {
    return "Nested loop join";
  }
  return undefined;
}

function collectStats(
  nodes: ExplainNode[],
  warnings: string[],
  state: { maxCost: number },
) {
  for (const node of nodes) {
    if (typeof node.totalCost === "number" && node.totalCost > state.maxCost) {
      state.maxCost = node.totalCost;
    }
    if (node.warning) {
      warnings.push(
        node.relation ? `${node.warning} on ${node.relation}` : node.warning,
      );
    }
    collectStats(node.children, warnings, state);
  }
}

function parsePgJsonNode(raw: Record<string, unknown>, idPrefix: string): ExplainNode {
  const nodeType = String(raw["Node Type"] ?? "Plan");
  const relation =
    typeof raw["Relation Name"] === "string" ? raw["Relation Name"] : undefined;
  const indexName =
    typeof raw["Index Name"] === "string" ? raw["Index Name"] : undefined;
  const filter =
    typeof raw["Filter"] === "string" ? `Filter: ${raw["Filter"]}` : undefined;
  const detail = [indexName ? `Index: ${indexName}` : undefined, filter]
    .filter(Boolean)
    .join(" · ");
  const totalCost =
    typeof raw["Total Cost"] === "number" ? raw["Total Cost"] : undefined;
  const startupCost =
    typeof raw["Startup Cost"] === "number" ? raw["Startup Cost"] : undefined;
  const actualTimeMs =
    typeof raw["Actual Total Time"] === "number"
      ? raw["Actual Total Time"]
      : undefined;
  const rows =
    typeof raw["Actual Rows"] === "number"
      ? raw["Actual Rows"]
      : typeof raw["Plan Rows"] === "number"
        ? raw["Plan Rows"]
        : undefined;
  const childPlans = Array.isArray(raw["Plans"]) ? raw["Plans"] : [];
  return {
    id: idPrefix,
    label: nodeType,
    relation,
    detail: detail || undefined,
    startupCost,
    totalCost,
    actualTimeMs,
    rows,
    warning: detectWarning(nodeType, detail),
    children: childPlans
      .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
      .map((child, i) => parsePgJsonNode(child, `${idPrefix}.${i}`)),
  };
}

function parsePgTextLines(lines: string[]): ParsedExplainPlan | null {
  const stack: Array<{ indent: number; node: ExplainNode }> = [];
  const roots: ExplainNode[] = [];
  let totalTimeMs: number | undefined;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx] ?? "";
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const execMatch = trimmed.match(/Execution Time:\s*([\d.]+)\s*ms/i);
    if (execMatch) {
      totalTimeMs = Number(execMatch[1]);
      continue;
    }
    if (/^Planning Time:/i.test(trimmed)) continue;

    const leadingSpaces = rawLine.length - rawLine.trimStart().length;
    const isPlanNode =
      idx === 0 ||
      trimmed.startsWith("->") ||
      /\(cost=[\d.]+\.\.[\d.]+/.test(trimmed);

    if (!isPlanNode && stack.length > 0) {
      const parent = stack[stack.length - 1]!.node;
      parent.detail = parent.detail ? `${parent.detail} · ${trimmed}` : trimmed;
      if (!parent.warning) {
        parent.warning = detectWarning(parent.label, parent.detail);
      }
      continue;
    }

    const cleaned = trimmed.replace(/^->\s*/, "");
    const costMatch = cleaned.match(
      /\(cost=([\d.]+)\.\.([\d.]+)\s+rows=(\d+)(?:\s+width=\d+)?\)/,
    );
    const actualMatch = cleaned.match(
      /\(actual time=[\d.]+\.\.([\d.]+)\s+rows=(\d+)/,
    );
    const header = cleaned.replace(/\s*\(cost=.*$/, "").trim();
    const onMatch = header.match(/^(.+?)\s+on\s+([^\s]+)(?:\s+.*)?$/i);
    const label = onMatch ? onMatch[1]!.trim() : header;
    const relation = onMatch ? onMatch[2]!.trim() : undefined;

    const node: ExplainNode = {
      id: `pg-${idx}`,
      label,
      relation,
      startupCost: costMatch ? Number(costMatch[1]) : undefined,
      totalCost: costMatch ? Number(costMatch[2]) : undefined,
      rows: actualMatch
        ? Number(actualMatch[2])
        : costMatch
          ? Number(costMatch[3])
          : undefined,
      actualTimeMs: actualMatch ? Number(actualMatch[1]) : undefined,
      warning: detectWarning(label, cleaned),
      children: [],
    };

    while (stack.length > 0 && stack[stack.length - 1]!.indent >= leadingSpaces) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1]!.node.children.push(node);
    }
    stack.push({ indent: leadingSpaces, node });
  }

  if (roots.length === 0) return null;
  const warnings: string[] = [];
  const state = { maxCost: 0 };
  collectStats(roots, warnings, state);
  return {
    dialect: "PostgreSQL",
    roots,
    maxCost: state.maxCost,
    totalTimeMs,
    warnings,
  };
}

function parseSqliteExplain(result: StatementResult): ParsedExplainPlan | null {
  const cols = result.columns.map((c) => c.toLowerCase());
  const idIdx = cols.indexOf("id");
  const parentIdx = cols.indexOf("parent");
  const detailIdx = cols.indexOf("detail");
  if (detailIdx < 0) return null;

  const map = new Map<string, ExplainNode>();
  const roots: ExplainNode[] = [];
  for (let i = 0; i < result.rows.length; i += 1) {
    const row = result.rows[i] ?? [];
    const id = idIdx >= 0 ? cellText(row[idIdx] ?? { kind: "null" }) : String(i);
    const parent =
      parentIdx >= 0 ? cellText(row[parentIdx] ?? { kind: "null" }) : "0";
    const detail = cellText(row[detailIdx] ?? { kind: "null" });
    const node: ExplainNode = {
      id: `sqlite-${id}-${i}`,
      label: detail,
      warning: detectWarning(detail),
      children: [],
    };
    map.set(id, node);
    const parentNode = map.get(parent);
    if (parentNode && parent !== id) {
      parentNode.children.push(node);
    } else {
      roots.push(node);
    }
  }
  if (roots.length === 0) return null;
  const warnings: string[] = [];
  const state = { maxCost: 0 };
  collectStats(roots, warnings, state);
  return { dialect: "SQLite", roots, maxCost: state.maxCost, warnings };
}

function parseMysqlExplain(result: StatementResult): ParsedExplainPlan | null {
  const cols = result.columns.map((c) => c.toLowerCase());
  const tableIdx = cols.indexOf("table");
  const typeIdx = cols.indexOf("type");
  const keyIdx = cols.indexOf("key");
  const rowsIdx = cols.indexOf("rows");
  const extraIdx = cols.indexOf("extra");
  if (tableIdx < 0 || typeIdx < 0) return null;

  const roots: ExplainNode[] = result.rows.map((row, idx) => {
    const get = (i: number) =>
      i >= 0 ? cellText(row[i] ?? { kind: "null" }) : "";
    const table = get(tableIdx);
    const accessType = get(typeIdx);
    const key = get(keyIdx);
    const rowsNum = Number(get(rowsIdx));
    const extra = get(extraIdx);
    const detail = [
      `type=${accessType}`,
      key && key !== "NULL" ? `key=${key}` : undefined,
      extra && extra !== "NULL" ? extra : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      id: `mysql-${idx}`,
      label: `${accessType.toUpperCase()} scan`,
      relation: table && table !== "NULL" ? table : undefined,
      detail,
      rows: Number.isFinite(rowsNum) ? rowsNum : undefined,
      totalCost: Number.isFinite(rowsNum) ? rowsNum : undefined,
      warning: detectWarning(accessType, detail),
      children: [],
    };
  });

  const warnings: string[] = [];
  const state = { maxCost: 0 };
  collectStats(roots, warnings, state);
  return { dialect: "MySQL", roots, maxCost: state.maxCost, warnings };
}

function extractSingleTextPayload(rows: CellValue[][]): string[] {
  return rows
    .map((r) => (r[0] ? cellText(r[0]) : ""))
    .filter((s) => s.length > 0);
}

export function parseExplainResult(
  result: StatementResult,
  engine?: Engine,
): ParsedExplainPlan | null {
  if (!result.rows.length || !result.columns.length) return null;

  // 1. Check JSON plan (PostgreSQL EXPLAIN (FORMAT JSON) or MySQL EXPLAIN FORMAT=JSON)
  if (result.columns.length === 1) {
    const joined = extractSingleTextPayload(result.rows).join("\n").trim();
    if (joined.startsWith("[") || joined.startsWith("{")) {
      try {
        const parsed = JSON.parse(joined);
        if (Array.isArray(parsed) && parsed[0]?.Plan) {
          const root = parsePgJsonNode(parsed[0].Plan, "0");
          const warnings: string[] = [];
          const state = { maxCost: 0 };
          collectStats([root], warnings, state);
          return {
            dialect: "PostgreSQL",
            roots: [root],
            maxCost: state.maxCost,
            totalTimeMs:
              typeof parsed[0]["Execution Time"] === "number"
                ? parsed[0]["Execution Time"]
                : undefined,
            warnings,
          };
        }
      } catch {
        // Fall through to text parsers
      }
    }
  }

  // 2. SQLite EXPLAIN QUERY PLAN
  if (
    engine === "sqlite" ||
    result.columns.some((c) => c.toLowerCase() === "detail")
  ) {
    const sqlitePlan = parseSqliteExplain(result);
    if (sqlitePlan) return sqlitePlan;
  }

  // 3. MySQL tabular EXPLAIN
  if (
    engine === "mysql" ||
    (result.columns.some((c) => c.toLowerCase() === "select_type") &&
      result.columns.some((c) => c.toLowerCase() === "table"))
  ) {
    const mysqlPlan = parseMysqlExplain(result);
    if (mysqlPlan) return mysqlPlan;
  }

  // 4. PostgreSQL text plan or DuckDB EXPLAIN text
  const firstCol = (result.columns[0] ?? "").toLowerCase();
  if (
    firstCol === "query plan" ||
    firstCol === "explain_value" ||
    firstCol === "explain_key" ||
    engine === "postgres" ||
    engine === "duckdb"
  ) {
    const colIdx = result.columns.length >= 2 && firstCol === "explain_key" ? 1 : 0;
    const lines = result.rows
      .flatMap((row) => cellText(row[colIdx] ?? { kind: "null" }).split("\n"));
    const pgPlan = parsePgTextLines(lines);
    if (pgPlan) {
      if (engine === "duckdb") pgPlan.dialect = "DuckDB";
      return pgPlan;
    }
  }

  return null;
}
