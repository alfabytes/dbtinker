import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ExecutionBatchResult, StatementResult } from "../../lib/ipc";
import { computeColumnStats, formatStatNumber } from "../../lib/grid-stats";
import { parseExplainResult } from "../../lib/explain-plan";
import { ResultPane } from "../SqlEditor/ResultPane";
import { ColumnPickerMenu } from "../DataGrid/ColumnPickerMenu";

function makeResult(overrides: Partial<StatementResult>): StatementResult {
  return {
    statement: "SELECT 1",
    columns: [],
    rows: [],
    rowsAffected: null,
    truncated: false,
    rowLimit: 1000,
    elapsedMs: 12,
    error: null,
    resultId: "res-1",
    ...overrides,
  };
}

describe("Track 1 — Visual Analytics, EXPLAIN Plan Viewer & Grid Controls", () => {
  it("computes numeric & null column statistics accurately", () => {
    const stats = computeColumnStats([
      { kind: "int", value: "10" },
      { kind: "float", value: 25.5 },
      { kind: "null" },
      { kind: "decimal", value: "14.5" },
    ]);
    expect(stats.count).toBe(4);
    expect(stats.nonNull).toBe(3);
    expect(stats.nullCount).toBe(1);
    expect(stats.numericCount).toBe(3);
    expect(stats.sum).toBe(50);
    expect(stats.min).toBe(10);
    expect(stats.max).toBe(25.5);
    expect(formatStatNumber(stats.avg!)).toBe("16.67");
  });

  it("parses PostgreSQL text & JSON plans, SQLite query plans, and MySQL EXPLAIN tables", () => {
    const pgText = parseExplainResult(
      makeResult({
        columns: ["QUERY PLAN"],
        rows: [
          [{ kind: "text", value: { value: "Hash Join  (cost=1.05..35.50 rows=50 width=64)", truncated: false, byteLen: 48 } }],
          [{ kind: "text", value: { value: "  ->  Seq Scan on orders  (cost=0.00..22.00 rows=1200 width=32)", truncated: false, byteLen: 63 } }],
          [{ kind: "text", value: { value: "        Filter: (total > 100)", truncated: false, byteLen: 29 } }],
          [{ kind: "text", value: { value: "Execution Time: 4.25 ms", truncated: false, byteLen: 23 } }],
        ],
      }),
      "postgres",
    );
    expect(pgText).not.toBeNull();
    expect(pgText!.roots).toHaveLength(1);
    expect(pgText!.roots[0]!.children).toHaveLength(1);
    expect(pgText!.roots[0]!.children[0]!.relation).toBe("orders");
    expect(pgText!.warnings.length).toBeGreaterThan(0);
    expect(pgText!.totalTimeMs).toBe(4.25);

    const sqlitePlan = parseExplainResult(
      makeResult({
        columns: ["id", "parent", "notused", "detail"],
        rows: [
          [
            { kind: "int", value: "2" },
            { kind: "int", value: "0" },
            { kind: "int", value: "0" },
            { kind: "text", value: { value: "SCAN users", truncated: false, byteLen: 10 } },
          ],
        ],
      }),
      "sqlite",
    );
    expect(sqlitePlan?.dialect).toBe("SQLite");
    expect(sqlitePlan?.warnings).toContain("Full table scan");

    const mysqlPlan = parseExplainResult(
      makeResult({
        columns: ["id", "select_type", "table", "type", "key", "rows", "Extra"],
        rows: [
          [
            { kind: "int", value: "1" },
            { kind: "text", value: { value: "SIMPLE", truncated: false, byteLen: 6 } },
            { kind: "text", value: { value: "events", truncated: false, byteLen: 6 } },
            { kind: "text", value: { value: "ALL", truncated: false, byteLen: 3 } },
            { kind: "null" },
            { kind: "int", value: "5000" },
            { kind: "text", value: { value: "Using filesort", truncated: false, byteLen: 14 } },
          ],
        ],
      }),
      "mysql",
    );
    expect(mysqlPlan?.dialect).toBe("MySQL");
    expect(mysqlPlan?.warnings.length).toBeGreaterThan(0);
  });

  it("toggles between Table and Chart (Bar/Line/Area/Pie) in ResultPane", () => {
    const batch: ExecutionBatchResult = {
      totalElapsedMs: 15,
      inTransaction: false,
      stoppedOnError: false,
      results: [
        makeResult({
          columns: ["month", "revenue"],
          rows: [
            [
              { kind: "text", value: { value: "Jan", truncated: false, byteLen: 3 } },
              { kind: "int", value: "120" },
            ],
            [
              { kind: "text", value: { value: "Feb", truncated: false, byteLen: 3 } },
              { kind: "int", value: "240" },
            ],
          ],
        }),
      ],
    };

    render(
      <ResultPane
        sessionId="s1"
        engine="duckdb"
        batch={batch}
        running={false}
      />,
    );

    const chartToggle = screen.getByRole("button", { name: "Chart" });
    fireEvent.click(chartToggle);
    expect(screen.getByLabelText("Query result chart")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Pie" }));
    fireEvent.click(screen.getByRole("button", { name: "Line" }));
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    expect(screen.getByRole("button", { name: "SVG" })).toBeTruthy();
  });

  it("renders visual execution plan by default for EXPLAIN results and toggles to Raw", () => {
    const batch: ExecutionBatchResult = {
      totalElapsedMs: 5,
      inTransaction: false,
      stoppedOnError: false,
      results: [
        makeResult({
          columns: ["QUERY PLAN"],
          rows: [
            [
              {
                kind: "text",
                value: {
                  value: "Seq Scan on items  (cost=0.00..15.00 rows=400 width=16)",
                  truncated: false,
                  byteLen: 56,
                },
              },
            ],
          ],
        }),
      ],
    };

    render(
      <ResultPane
        sessionId="s1"
        engine="postgres"
        isExplain
        batch={batch}
        running={false}
      />,
    );

    expect(screen.getByLabelText("Visual execution plan")).toBeTruthy();
    expect(screen.getByText("Full table scan")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.queryByLabelText("Visual execution plan")).toBeNull();
  });

  it("toggles hidden and pinned columns in ColumnPickerMenu", () => {
    const onToggleHidden = vi.fn();
    const onTogglePinned = vi.fn();
    const onReset = vi.fn();

    render(
      <ColumnPickerMenu
        columns={[
          { name: "id", dataType: "integer", nullable: false, isPrimaryKey: true, isForeignKey: false },
          { name: "email", dataType: "text", nullable: true, isPrimaryKey: false, isForeignKey: false },
        ]}
        hiddenColumns={new Set()}
        pinnedColumns={new Set()}
        onToggleHidden={onToggleHidden}
        onTogglePinned={onTogglePinned}
        onReset={onReset}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Columns/i }));
    fireEvent.click(screen.getByRole("button", { name: "Hide email" }));
    expect(onToggleHidden).toHaveBeenCalledWith("email");

    fireEvent.click(screen.getByRole("button", { name: "Pin id" }));
    expect(onTogglePinned).toHaveBeenCalledWith("id");
  });
});
