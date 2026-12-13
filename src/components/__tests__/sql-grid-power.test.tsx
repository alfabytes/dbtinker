import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { formatRows } from "../../lib/copy-rows";
import {
  coerceImportValue,
  parseCsvText,
  parseJsonImportText,
} from "../../lib/import-parser";
import {
  buildExplainStatement,
  extractStatementAtCursor,
  formatSqlText,
} from "../../lib/sql-tools";
import { ipc, type ActiveConnection, type CellValue, type ColumnInfo } from "../../lib/ipc";
import { useConnectionsStore } from "../../state/connections";
import { useWorkspaceStore } from "../../state/workspace";
import { ImportDataModal } from "../DataGrid/ImportDataModal";
import { ErDiagramTab } from "../ErDiagram/ErDiagramTab";
import { CopyAsMenu } from "../DataGrid/CopyAsMenu";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Phase 3 helpers: Copy As, Import Parser, and SQL Tools", () => {
  const sampleCols = ["id", "name", "active"];
  const sampleRows: CellValue[][] = [
    [
      { kind: "int", value: "1" },
      { kind: "text", value: { value: 'Alice, "A"', truncated: false, byteLen: 10 } },
      { kind: "bool", value: true },
    ],
    [
      { kind: "int", value: "2" },
      { kind: "null" },
      { kind: "bool", value: false },
    ],
  ];

  it("formats rows as CSV, JSON, SQL INSERT, Markdown, and TSV", () => {
    const csv = formatRows("csv", sampleCols, sampleRows);
    expect(csv).toBe('id,name,active\n1,"Alice, ""A""",true\n2,,false');

    const json = JSON.parse(formatRows("json", sampleCols, sampleRows));
    expect(json).toEqual([
      { id: 1, name: 'Alice, "A"', active: true },
      { id: 2, name: null, active: false },
    ]);

    const pgSql = formatRows("sql_insert", sampleCols, sampleRows, {
      tableName: "users",
      schema: "public",
      engine: "postgres",
    });
    expect(pgSql).toContain(
      `INSERT INTO "public"."users" ("id", "name", "active") VALUES (1, 'Alice, "A"', TRUE);`,
    );
    expect(pgSql).toContain(`VALUES (2, NULL, FALSE);`);

    const mysqlSql = formatRows("sql_insert", sampleCols, sampleRows, {
      tableName: "users",
      engine: "mysql",
    });
    expect(mysqlSql).toContain(
      "INSERT INTO `users` (`id`, `name`, `active`) VALUES",
    );

    const md = formatRows("markdown", sampleCols, sampleRows);
    expect(md).toContain("| id | name | active |");
    expect(md).toContain("| 2 | *NULL* | false |");
  });

  it("parses RFC-4180 CSV, JSON arrays, NDJSON, and coerces column types", () => {
    const csv = parseCsvText('name,age,active\n"Bob, Jr.",30,true\n"Cara",25,false\n');
    expect(csv.headers).toEqual(["name", "age", "active"]);
    expect(csv.rows).toEqual([
      ["Bob, Jr.", "30", "true"],
      ["Cara", "25", "false"],
    ]);

    const json = parseJsonImportText('[{"id":1,"name":"Alice"},{"id":2,"extra":"x"}]');
    expect(json.headers).toEqual(["id", "name", "extra"]);
    expect(json.rows[0]).toEqual([1, "Alice", null]);
    expect(json.rows[1]).toEqual([2, null, "x"]);

    const ndjson = parseJsonImportText('{"id":1}\n{"id":2}');
    expect(ndjson.rows).toEqual([[1], [2]]);

    const intCol: ColumnInfo = {
      name: "age",
      dataType: "integer",
      nullable: true,
      isPrimaryKey: false,
      isForeignKey: false,
      isGenerated: false,
    };
    const boolCol: ColumnInfo = {
      name: "active",
      dataType: "boolean",
      nullable: false,
      isPrimaryKey: false,
      isForeignKey: false,
      isGenerated: false,
    };
    expect(coerceImportValue("42", intCol)).toEqual({ kind: "int", value: "42" });
    expect(coerceImportValue("", intCol)).toEqual({ kind: "null" });
    expect(coerceImportValue("true", boolCol)).toEqual({ kind: "bool", value: true });
  });

  it("formats SQL per dialect and builds safe EXPLAIN statements", () => {
    const formatted = formatSqlText("select id, name from users where active = true", "postgres");
    expect(formatted).toContain("SELECT");
    expect(formatted).toContain("FROM");
    expect(formatted).toContain("WHERE");

    expect(buildExplainStatement("SELECT 1;", "postgres")).toBe(
      "EXPLAIN (FORMAT TEXT) SELECT 1",
    );
    expect(buildExplainStatement("SELECT 1;", "mysql")).toBe("EXPLAIN SELECT 1");
    expect(buildExplainStatement("SELECT 1;", "sqlite")).toBe(
      "EXPLAIN QUERY PLAN SELECT 1",
    );
    expect(buildExplainStatement("EXPLAIN SELECT 1", "postgres")).toBe(
      "EXPLAIN SELECT 1",
    );

    const multi = "SELECT 1; SELECT 2 FROM users;";
    expect(extractStatementAtCursor(multi, 2)).toBe("SELECT 1");
    expect(extractStatementAtCursor(multi, 16)).toBe("SELECT 2 FROM users");
  });
});

describe("Phase 3 UI components: CopyAsMenu, ImportDataModal, and ErDiagramTab", () => {
  it("copies formatted JSON via CopyAsMenu", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    render(
      <CopyAsMenu
        columns={["id", "name"]}
        rows={[
          [
            { kind: "int", value: "7" },
            { kind: "text", value: { value: "Ada", truncated: false, byteLen: 3 } },
          ],
        ]}
        tableName="users"
        engine="postgres"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Copy As/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: "JSON" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        JSON.stringify([{ id: 7, name: "Ada" }], null, 2),
      );
    });
  });

  it("imports pasted CSV rows into a table via commitStagedChanges", async () => {
    const commitSpy = vi.spyOn(ipc, "commitStagedChanges").mockResolvedValue({
      inserted: 2,
      updated: 0,
      deleted: 0,
      elapsedMs: 4,
    });
    const onImported = vi.fn();
    const onClose = vi.fn();
    const columns: ColumnInfo[] = [
      {
        name: "id",
        dataType: "integer",
        nullable: false,
        isPrimaryKey: true,
        isForeignKey: false,
        isGenerated: false,
      },
      {
        name: "name",
        dataType: "text",
        nullable: true,
        isPrimaryKey: false,
        isForeignKey: false,
        isGenerated: false,
      },
    ];

    render(
      <ImportDataModal
        connectionId="pg-1"
        schema="public"
        table="users"
        columns={columns}
        onClose={onClose}
        onImported={onImported}
      />,
    );

    const textarea = screen.getByLabelText(/Or paste CSV content directly/i);
    fireEvent.change(textarea, {
      target: { value: "id,name\n1,Alice\n2,Bob" },
    });

    const importBtn = await screen.findByRole("button", {
      name: /Import 2 Rows/i,
    });
    fireEvent.click(importBtn);

    await waitFor(() => {
      expect(commitSpy).toHaveBeenCalledWith("pg-1", "public", "users", [
        {
          op: "insert",
          values: [
            ["id", { kind: "int", value: "1" }],
            ["name", { kind: "text", value: { value: "Alice", truncated: false, byteLen: 5 } }],
          ],
        },
        {
          op: "insert",
          values: [
            ["id", { kind: "int", value: "2" }],
            ["name", { kind: "text", value: { value: "Bob", truncated: false, byteLen: 3 } }],
          ],
        },
      ]);
      expect(onImported).toHaveBeenCalled();
      expect(onClose).toHaveBeenCalled();
    });
  });

  it("renders tables and foreign key relations in ErDiagramTab and opens table on double-click", async () => {
    const pgConn: ActiveConnection = {
      connectionId: "pg-er-1",
      profileId: "prof-er-1",
      name: "Local PG",
      engine: "postgres",
      readOnly: false,
      database: "app",
    };
    useConnectionsStore.setState({
      openConnections: { [pgConn.connectionId]: pgConn },
      schemaCache: {
        [pgConn.connectionId]: {
          engine: "postgres",
          schemas: [
            {
              name: "public",
              tables: [
                {
                  schema: "public",
                  name: "users",
                  kind: "table",
                  columns: ["id"],
                  primaryKey: ["id"],
                  estimatedRows: 10,
                },
                {
                  schema: "public",
                  name: "orders",
                  kind: "table",
                  columns: ["id", "user_id"],
                  primaryKey: ["id"],
                  estimatedRows: 25,
                },
              ],
              views: [],
              functions: [],
            },
          ],
        },
      },
    });
    useWorkspaceStore.setState({
      tabs: {},
      layout: { type: "pane", id: "main", tabIds: [], activeTabId: null },
      activePaneId: "main",
      activeTabId: null,
    });

    vi.spyOn(ipc, "getTableStructure").mockImplementation(
      async (_connId, schema, table) =>
        table === "users"
          ? {
              schema: schema ?? "public",
              name: "users",
              kind: "table",
              columns: [
                {
                  name: "id",
                  dataType: "bigint",
                  nullable: false,
                  isPrimaryKey: true,
                  isForeignKey: false,
                  isGenerated: false,
                },
              ],
              primaryKey: ["id"],
              foreignKeys: [],
              indexes: [],
              checkConstraints: [],
              ddl: "CREATE TABLE users (id bigint PRIMARY KEY);",
            }
          : {
              schema: schema ?? "public",
              name: "orders",
              kind: "table",
              columns: [
                {
                  name: "id",
                  dataType: "bigint",
                  nullable: false,
                  isPrimaryKey: true,
                  isForeignKey: false,
                  isGenerated: false,
                },
                {
                  name: "user_id",
                  dataType: "bigint",
                  nullable: false,
                  isPrimaryKey: false,
                  isForeignKey: true,
                  isGenerated: false,
                },
              ],
              primaryKey: ["id"],
              foreignKeys: [
                {
                  name: "orders_user_id_fkey",
                  columns: ["user_id"],
                  referencedSchema: "public",
                  referencedTable: "users",
                  referencedColumns: ["id"],
                },
              ],
              indexes: [],
              checkConstraints: [],
              ddl: "CREATE TABLE orders (id bigint PRIMARY KEY, user_id bigint REFERENCES users(id));",
            },
    );

    render(
      <ErDiagramTab
        tab={{
          id: "er-1",
          type: "er_diagram",
          title: "ER Diagram",
          profileId: pgConn.profileId,
          connectionId: pgConn.connectionId,
          schema: "public",
        }}
      />,
    );

    await screen.findByText("orders");
    expect(screen.getByText("users")).toBeTruthy();
    expect(screen.getByText("2 tables · 1 relation")).toBeTruthy();

    fireEvent.doubleClick(screen.getByText("orders"));
    const tabs = Object.values(useWorkspaceStore.getState().tabs);
    expect(tabs.some((t) => t.type === "table" && t.table === "orders")).toBe(true);
  });
});
