import { StrictMode } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DataGridTab, reasonLabel } from "../DataGrid/DataGridTab";
import { ExportModal } from "../DataGrid/ExportModal";
import { clearSessionColumnWidths } from "../DataGrid/useColumnWidths";
import { DefinitionView } from "../DefinitionView/DefinitionView";
import { SplitWorkspace } from "../SplitWorkspace/SplitWorkspace";
import {
  ipc,
  type CellValue,
  type ColumnInfo,
  type TablePage,
  type TableTab,
} from "../../lib/ipc";
import { useStagedEditsStore } from "../../state/staged-edits";
import { useConnectionsStore } from "../../state/connections";
import { useWorkspaceStore } from "../../state/workspace";
import { toast } from "../../state/toast";
import { Toaster } from "../ui/toaster";
import { save } from "@tauri-apps/plugin-dialog";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: vi.fn().mockResolvedValue("/tmp/users.csv"),
}));
const text = (value: string, truncated = false): CellValue => ({
  kind: "text",
  value: { value, truncated, byteLen: value.length },
});
const column = (name: string, dataType = "text", extra = {}): ColumnInfo => ({
  name,
  dataType,
  nullable: true,
  isPrimaryKey: false,
  isForeignKey: false,
  ...extra,
});
const tab: TableTab = {
  id: "users",
  title: "users",
  type: "table",
  table: "users",
  schema: "public",
  profileId: "local",
  connectionId: "live",
};
let page: TablePage;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(save).mockResolvedValue("/tmp/users.csv");
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1400);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  useStagedEditsStore.setState({ tabs: {}, commits: {}, closingTabs: {} });
  clearSessionColumnWidths();
  toast.clear();
  useWorkspaceStore
    .getState()
    .restoreWorkspace({ tabs: [], sidebarOpen: true });
  useWorkspaceStore.getState().openTab(tab);
  useConnectionsStore.setState({
    openConnections: {
      live: {
        connectionId: "live",
        profileId: "local",
        name: "Local",
        engine: "postgres",
        readOnly: false,
      },
    },
  });
  page = {
    columns: [
      column("id", "bigint", { isPrimaryKey: true }),
      column("name"),
      column("empty"),
      column("missing"),
      column("active", "boolean"),
      column("data", "bytea"),
    ],
    rows: [
      [
        { kind: "int", value: "9007199254740993" },
        text("Alice"),
        text(""),
        { kind: "null" },
        { kind: "bool", value: true },
        { kind: "binary", value: { byteLen: 12, previewHex: "abcd" } },
      ],
    ],
    rowKeys: [[["id", { kind: "int", value: "9007199254740993" }]]],
    primaryKey: ["id"],
    foreignKeys: [],
    page: 1,
    pageSize: 100,
    totalRows: 200,
    totalRowsEstimated: false,
    editable: true,
  };
  vi.spyOn(ipc, "fetchTablePage").mockImplementation(async () => page);
  vi.spyOn(ipc, "fetchTableCellValue").mockResolvedValue(text("full value"));
  vi.spyOn(ipc, "previewStagedChanges").mockResolvedValue([
    "UPDATE users SET name = 'Bob';",
  ]);
  vi.spyOn(ipc, "commitStagedChanges").mockResolvedValue({
    deleted: 0,
    updated: 1,
    inserted: 0,
    elapsedMs: 1,
  });
  vi.spyOn(ipc, "getTableStructure").mockImplementation(async () => ({
    name: "users",
    kind: "table",
    columns: page.columns,
    indexes: [
      { name: "users_pk", columns: ["id"], unique: true, primary: true },
    ],
    foreignKeys: [
      {
        name: "team_fk",
        columns: ["team"],
        referencedTable: "teams",
        referencedColumns: ["id"],
        onDelete: "CASCADE",
      },
    ],
    checkConstraints: [{ name: "positive", expression: "id > 0" }],
    ddl: "CREATE TABLE users (id bigint);",
  }));
  vi.spyOn(ipc, "onExportProgress").mockResolvedValue(vi.fn());
});
afterEach(cleanup);
async function editName() {
  fireEvent.doubleClick(
    await screen.findByRole("gridcell", { name: "name: Alice" }),
  );
  fireEvent.change(screen.getByLabelText("Edit name"), {
    target: { value: "Bob" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
}
it("distinguishes lossless cell kinds and fetches truncated content with the exact row key", async () => {
  page.rows[0][1] = text("short…", true);
  page.rowKeys[0] = [["id", text("untruncated primary key")]];
  render(<DataGridTab tab={tab} />);
  expect(await screen.findByText("9007199254740993")).toBeTruthy();
  for (const value of ["NULL", '""', "true", "<binary 12 bytes>"])
    expect(screen.getByText(value)).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Inspect truncated value" }),
  );
  expect(await screen.findByText("full value")).toBeTruthy();
  expect(ipc.fetchTableCellValue).toHaveBeenCalledWith("live", {
    schema: "public",
    table: "users",
    column: "name",
    pk: [["id", text("untruncated primary key")]],
  });
});
it("stages, previews and retains edits on commit failure, then commits with Cmd+S", async () => {
  vi.mocked(ipc.commitStagedChanges).mockRejectedValueOnce({
    kind: "sql",
    data: { message: "constraint failed" },
  });
  render(
    <>
      <DataGridTab tab={tab} />
      <Toaster />
    </>,
  );
  await editName();
  expect(screen.getByText("1 pending change")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Preview SQL" }));
  expect(
    await screen.findByText("UPDATE users SET name = 'Bob';"),
  ).toBeTruthy();
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /Commit/ }));
  expect(await screen.findByText("constraint failed")).toBeTruthy();
  expect(useStagedEditsStore.getState().pendingCount(tab.id)).toBe(1);
  fireEvent.keyDown(screen.getByRole("region", { name: "users data" }), {
    key: "s",
    metaKey: true,
  });
  await waitFor(() =>
    expect(useStagedEditsStore.getState().pendingCount(tab.id)).toBe(0),
  );
  expect(await screen.findByText(/Committed 1 updated/i)).toBeTruthy();
  expect(ipc.commitStagedChanges).toHaveBeenLastCalledWith(
    "live",
    "public",
    "users",
    [
      {
        op: "update",
        pk: [["id", { kind: "int", value: "9007199254740993" }]],
        changes: [["name", text("Bob")]],
      },
    ],
  );
});
it("guards page, sort and filter transitions with Commit, Discard and Cancel", async () => {
  render(<DataGridTab tab={tab} />);
  await editName();
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  const guard = screen.getByRole("dialog", { name: "Pending changes" });
  expect(within(guard).getByRole("button", { name: "Commit" })).toBeTruthy();
  fireEvent.click(within(guard).getByRole("button", { name: "Cancel" }));
  expect(ipc.fetchTablePage).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Sort name" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Discard" }),
  );
  await waitFor(() =>
    expect(useStagedEditsStore.getState().pendingCount(tab.id)).toBe(0),
  );
});
it.each(["no_primary_key", "read_only_connection", "missing_row_key"])(
  "blocks unsafe inline editing for %s",
  async (reason) => {
    if (reason === "missing_row_key") page.rowKeys = [[]];
    else if (reason === "no_primary_key")
      Object.assign(page, { editable: false, readOnlyReason: reason });
    else
      useConnectionsStore.setState({
        openConnections: {
          live: {
            ...useConnectionsStore.getState().openConnections.live,
            readOnly: true,
          },
        },
      });
    render(<DataGridTab tab={tab} />);
    fireEvent.doubleClick(
      await screen.findByRole("gridcell", { name: "name: Alice" }),
    );
    expect(screen.queryByLabelText("Edit name")).toBeNull();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select row 1" }));
    expect(
      (
        screen.getByRole("button", {
          name: "Delete selected rows",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    if (reason !== "missing_row_key")
      expect(screen.getByText(/Read-only/)).toBeTruthy();
  },
);
it("resolves full composite FK values and opens the referenced table with all filters", async () => {
  page.columns = [
    column("id"),
    column("team", "text", { isForeignKey: true }),
    column("tenant"),
  ];
  page.rows = [
    [
      text("pk preview", true),
      text("team preview", true),
      { kind: "int", value: "9007199254740993" },
    ],
  ];
  page.rowKeys = [[["id", text("full pk")]]];
  page.foreignKeys = [
    {
      name: "team_fk",
      columns: ["tenant", "team"],
      referencedSchema: "org",
      referencedTable: "teams",
      referencedColumns: ["tenant_id", "name"],
    },
  ];
  vi.mocked(ipc.fetchTableCellValue).mockResolvedValue(text("full team"));
  vi.spyOn(ipc, "peekForeignKey").mockResolvedValue({
    columns: ["name"],
    values: [text("Team A")],
  });
  render(<DataGridTab tab={tab} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Peek team_fk from team" }),
  );
  expect(await screen.findByText("Team A")).toBeTruthy();
  expect(ipc.peekForeignKey).toHaveBeenCalledWith("live", {
    referencedSchema: "org",
    referencedTable: "teams",
    referencedColumns: ["tenant_id", "name"],
    values: [{ kind: "int", value: "9007199254740993" }, text("full team")],
  });
  fireEvent.click(screen.getByRole("button", { name: "Open table filtered" }));
  expect(Object.values(useWorkspaceStore.getState().tabs)).toContainEqual(
    expect.objectContaining({
      table: "teams",
      connectionId: "live",
      filters: [
        { column: "tenant_id", op: "eq", value: "9007199254740993" },
        { column: "name", op: "eq", value: "full team" },
      ],
    }),
  );
});
it("renders tabbed read-only structure metadata with column search, refresh, empty states, and copyable DDL", async () => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
  render(<DataGridTab tab={tab} />);
  fireEvent.click(screen.getByRole("tab", { name: "Structure" }));

  // Default Columns sub-tab with search filter & badges
  expect(await screen.findByRole("rowheader", { name: "id" })).toBeTruthy();
  expect(screen.getByText("PK")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "+ Insert Data" })).toBeNull();

  const colFilter = screen.getByRole("searchbox", { name: "Filter columns" });
  fireEvent.change(colFilter, { target: { value: "name" } });
  expect(screen.queryByRole("rowheader", { name: "id" })).toBeNull();
  expect(screen.getByRole("rowheader", { name: "name" })).toBeTruthy();
  fireEvent.change(colFilter, { target: { value: "nonexistent" } });
  expect(screen.getByText(/No columns matching/i)).toBeTruthy();
  fireEvent.change(colFilter, { target: { value: "" } });

  // Switch through Indexes, Relations, Constraints, DDL sub-tabs
  fireEvent.click(screen.getByRole("tab", { name: /Indexes/i }));
  expect(screen.getByText("users_pk")).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: /Relations/i }));
  expect(screen.getByText("team_fk")).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: /Constraints/i }));
  expect(screen.getByText("positive")).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: /DDL/i }));
  expect(screen.getByText("CREATE TABLE users (id bigint);")).toBeTruthy();

  // Copy SQL & Refresh (including empty states on refreshed metadata)
  fireEvent.click(screen.getByRole("button", { name: "Copy SQL" }));
  expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
    "CREATE TABLE users (id bigint);",
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy(),
  );
  vi.mocked(ipc.getTableStructure).mockResolvedValueOnce({
    schema: "public",
    name: "users",
    kind: "table",
    columns: page.columns,
    indexes: [],
    foreignKeys: [],
    checkConstraints: [],
    ddl: "CREATE TABLE users (id bigint);",
  });
  const callsBefore = vi.mocked(ipc.getTableStructure).mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Refresh structure" }));
  await waitFor(() =>
    expect(ipc.getTableStructure).toHaveBeenCalledTimes(callsBefore + 1),
  );
  fireEvent.click(screen.getByRole("tab", { name: /Indexes/i }));
  expect(screen.getByText("No indexes on this table.")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: /Relations/i }));
  expect(screen.getByText("No foreign key relations.")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: /Constraints/i }));
  expect(screen.getByText("No check constraints.")).toBeTruthy();
});
it("exports through native Save, reports progress and cancels the running export", async () => {
  let progress: Parameters<typeof ipc.onExportProgress>[0] = () => {};
  vi.mocked(ipc.onExportProgress).mockImplementation(async (fn) => {
    progress = fn;
    return vi.fn();
  });
  vi.spyOn(ipc, "exportTable").mockImplementation(async (_id, exportId) => {
    progress({ exportId, rowsExported: 150 });
    return new Promise(() => {});
  });
  vi.spyOn(ipc, "cancelExport").mockResolvedValue(undefined);
  render(
    <ExportModal
      connectionId="live"
      request={{ schema: "public", table: "users", page: 1, pageSize: 100 }}
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Choose destination & export" }),
  );
  expect(await screen.findByText("150 rows exported")).toBeTruthy();
  expect(save).toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel export" }));
  await waitFor(() =>
    expect(ipc.cancelExport).toHaveBeenCalledWith(expect.any(String)),
  );
});
it("opens a definition in a SQL tab on the same connection", async () => {
  vi.spyOn(ipc, "getObjectDefinition").mockResolvedValue({
    name: "total",
    kind: "function",
    signature: "total(integer)",
    definitionSql: "CREATE FUNCTION total() RETURNS int;",
  });
  render(
    <DefinitionView
      tab={{ ...tab, type: "definition", name: "total", kind: "function" }}
    />,
  );
  expect(await screen.findByText("total(integer)")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Open in SQL Editor" }));
  expect(Object.values(useWorkspaceStore.getState().tabs)).toContainEqual(
    expect.objectContaining({
      type: "sql",
      profileId: "local",
      connectionId: "live",
      sql: "CREATE FUNCTION total() RETURNS int;",
    }),
  );
});

it("saves the active inline draft before Cmd+S commits", async () => {
  render(<DataGridTab tab={tab} />);
  fireEvent.keyDown(
    await screen.findByRole("gridcell", { name: "name: Alice" }),
    { key: "Enter" },
  );
  fireEvent.change(screen.getByLabelText("Edit name"), {
    target: { value: "Draft" },
  });
  fireEvent.keyDown(screen.getByLabelText("Edit name"), {
    key: "s",
    metaKey: true,
  });
  await waitFor(() =>
    expect(ipc.commitStagedChanges).toHaveBeenCalledWith(
      "live",
      "public",
      "users",
      [
        {
          op: "update",
          pk: [["id", { kind: "int", value: "9007199254740993" }]],
          changes: [["name", text("Draft")]],
        },
      ],
    ),
  );
});
it("retains changes and the navigation guard after a failed guarded commit", async () => {
  vi.mocked(ipc.commitStagedChanges).mockRejectedValueOnce({
    kind: "concurrentModification",
    data: { expected: 1, actual: 0 },
  });
  render(<DataGridTab tab={tab} />);
  await editName();
  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Commit" }),
  );
  await screen.findByText("concurrentModification");
  expect(useStagedEditsStore.getState().pendingCount(tab.id)).toBe(1);
  expect(ipc.fetchTablePage).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("dialog", { name: "Pending changes" })).toBeTruthy();
});
it("uses exact row snapshots for deletes even after editing the visible key", async () => {
  page.rows[0][0] = text("key preview", true);
  page.rowKeys[0] = [["id", text("full original key")]];
  render(<DataGridTab tab={tab} />);
  fireEvent.click(await screen.findByRole("checkbox", { name: "Select row 1" }));
  fireEvent.click(screen.getByRole("button", { name: "Delete selected rows" }));
  expect(useStagedEditsStore.getState().toStagedOps(tab.id)).toEqual([
    { op: "delete", pk: [["id", text("full original key")]] },
  ]);
});
it.each([
  [
    "postgres",
    "boolean",
    { kind: "bool", value: true },
    "false",
    { kind: "bool", value: false },
  ],
  [
    "mysql",
    "tinyint(1)",
    { kind: "int", value: "1" },
    "0",
    { kind: "int", value: "0" },
  ],
  [
    "sqlite",
    "BOOLEAN",
    { kind: "int", value: "1" },
    "0",
    { kind: "int", value: "0" },
  ],
  [
    "postgres",
    "numeric",
    { kind: "decimal", value: "1.00" },
    "9007199254740993.001",
    { kind: "decimal", value: "9007199254740993.001" },
  ],
  [
    "postgres",
    "bigint",
    { kind: "null" },
    "9007199254740993",
    { kind: "int", value: "9007199254740993" },
  ],
] as const)(
  "preserves typed edits for %s %s",
  async (_engine, type, value, input, expected) => {
    page.columns[1].dataType = type;
    page.rows[0][1] = value;
    render(<DataGridTab tab={tab} />);
    fireEvent.doubleClick(
      await screen.findByRole("gridcell", {
        name: `name: ${value.kind === "null" ? "NULL" : value.value}`,
      }),
    );
    fireEvent.change(screen.getByLabelText("Edit name"), {
      target: { value: input },
    });
    fireEvent.keyDown(screen.getByLabelText("Edit name"), { key: "Enter" });
    expect(useStagedEditsStore.getState().toStagedOps(tab.id)).toEqual([
      {
        op: "update",
        pk: [["id", { kind: "int", value: "9007199254740993" }]],
        changes: [["name", expected]],
      },
    ]);
  },
);
it("blocks generated columns and distinguishes omitted insert values from NULL", async () => {
  page.columns[0].isGenerated = true;
  render(<DataGridTab tab={tab} />);
  fireEvent.doubleClick(
    await screen.findByRole("gridcell", { name: "id: 9007199254740993" }),
  );
  expect(screen.queryByLabelText("Edit id")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "+ Insert Data" }));
  expect(screen.getAllByText("DEFAULT").length).toBe(6);
  fireEvent.doubleClick(
    screen.getAllByRole("gridcell", { name: "name: NULL" })[0],
  );
  fireEvent.click(screen.getByRole("button", { name: "Set NULL" }));
  expect(useStagedEditsStore.getState().toStagedOps(tab.id)).toEqual([
    { op: "insert", values: [["name", { kind: "null" }]] },
  ]);
});
it("virtualizes rows and columns instead of mounting the full table", async () => {
  page.columns = Array.from({ length: 100 }, (_, index) =>
    column(`column_${index}`),
  );
  page.rows = Array.from({ length: 1000 }, () =>
    Array.from({ length: 100 }, () => text("value")),
  );
  page.rowKeys = page.rows.map((_, index) => [
    ["id", { kind: "int", value: String(index) }],
  ]);
  render(<DataGridTab tab={tab} />);
  await screen.findByRole("button", { name: "Sort column_0" });
  expect(screen.getAllByRole("row").length).toBeLessThan(40);
  expect(screen.getAllByRole("columnheader").length).toBeLessThan(15);
  expect(screen.queryByRole("button", { name: "Sort column_99" })).toBeNull();
});
it("mounts the actual table view by default while preserving slot overrides", async () => {
  const props = {
    onReconnect: vi.fn(),
    onCloseTab: vi.fn(),
    onNewQuery: vi.fn(),
  };
  const { rerender } = render(<SplitWorkspace {...props} />);
  expect(await screen.findByRole("grid", { name: "users" })).toBeTruthy();
  rerender(
    <SplitWorkspace {...props} slots={{ table: () => <p>Custom table</p> }} />,
  );
  expect(screen.getByText("Custom table")).toBeTruthy();
});
it("commits only the active table when the global Save shortcut is used", async () => {
  render(<DataGridTab tab={tab} />);
  await editName();
  const other = { ...tab, id: "other", table: "other" };
  useWorkspaceStore.getState().openTab(other);
  fireEvent.keyDown(document, { key: "s", metaKey: true });
  expect(ipc.commitStagedChanges).not.toHaveBeenCalled();
  useWorkspaceStore
    .getState()
    .setActiveTab(useWorkspaceStore.getState().activePaneId, tab.id);
  fireEvent.keyDown(document, { key: "s", metaKey: true });
  await waitFor(() =>
    expect(useStagedEditsStore.getState().pendingCount(tab.id)).toBe(0),
  );
});
it("applies structured filters, page size and additive sorting on the server without Raw WHERE", async () => {
  render(<DataGridTab tab={tab} />);
  await screen.findByRole("gridcell", { name: "name: Alice" });
  expect(screen.getByLabelText("Filter column 1").textContent).toContain("id");
  fireEvent.click(screen.getByLabelText("Filter column 1"));
  fireEvent.click(screen.getByRole("option", { name: "name" }));
  fireEvent.change(screen.getByLabelText("Filter value 1"), {
    target: { value: "Alice" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
  await waitFor(() =>
    expect(ipc.fetchTablePage).toHaveBeenLastCalledWith(
      "live",
      expect.objectContaining({
        filters: [{ column: "name", op: "eq", value: "Alice" }],
        page: 1,
      }),
    ),
  );
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Sort id" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Sort id" }));
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Sort name" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Sort name" }), {
    shiftKey: true,
  });
  await waitFor(() =>
    expect(ipc.fetchTablePage).toHaveBeenLastCalledWith(
      "live",
      expect.objectContaining({
        sorts: [
          { column: "id", desc: false },
          { column: "name", desc: false },
        ],
      }),
    ),
  );
  await waitFor(() =>
    expect(
      (screen.getByLabelText("Rows per page") as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Sort id" }), {
    shiftKey: true,
  });
  await waitFor(() =>
    expect(ipc.fetchTablePage).toHaveBeenLastCalledWith(
      "live",
      expect.objectContaining({
        sorts: [
          { column: "id", desc: true },
          { column: "name", desc: false },
        ],
      }),
    ),
  );
  await waitFor(() =>
    expect(
      (screen.getByLabelText("Rows per page") as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  fireEvent.click(screen.getByLabelText("Rows per page"));
  fireEvent.click(screen.getByRole("option", { name: "500" }));
  await waitFor(() =>
    expect(ipc.fetchTablePage).toHaveBeenLastCalledWith(
      "live",
      expect.objectContaining({ pageSize: 500 }),
    ),
  );
  await waitFor(() =>
    expect(
      (
        screen
          .getByRole("button", { name: "Apply filters" })
          .closest("fieldset") as HTMLFieldSetElement
      ).disabled,
    ).toBe(false),
  );
  expect(screen.queryByLabelText("Raw WHERE")).toBeNull();
  expect(screen.queryByLabelText("WHERE clause")).toBeNull();
});
it.each(["dirty", "different filters"])(
  "keeps an existing FK target with %s intact and opens a separate filtered tab",
  async (condition) => {
    page.columns[1].isForeignKey = true;
    page.foreignKeys = [
      {
        name: "person_fk",
        columns: ["name"],
        referencedTable: "people",
        referencedColumns: ["name"],
      },
    ];
    vi.spyOn(ipc, "peekForeignKey").mockResolvedValue({
      columns: ["name"],
      values: [text("Alice")],
    });
    render(<DataGridTab tab={tab} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Peek person_fk from name" }),
    );
    await screen.findByRole("button", { name: "Open table filtered" });
    await screen.findByText("people", { selector: "h2" });
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Open table filtered",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open table filtered" }),
    );
    const target = Object.values(useWorkspaceStore.getState().tabs).find(
      (item) => item.type === "table" && item.table === "people",
    )!;
    if (condition === "dirty")
      useStagedEditsStore.getState().stageInsertRow(target.id);
    else useWorkspaceStore.getState().updateTab(target.id, { filters: [] });
    fireEvent.click(
      screen.getByRole("button", { name: "Peek person_fk from name" }),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "Open table filtered",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open table filtered" }),
    );
    expect(
      Object.values(useWorkspaceStore.getState().tabs).filter(
        (item) => item.type === "table" && item.table === "people",
      ),
    ).toHaveLength(2);
    if (condition === "dirty")
      expect(useStagedEditsStore.getState().pendingCount(target.id)).toBe(1);
    else
      expect(
        (useWorkspaceStore.getState().tabs[target.id] as TableTab).filters,
      ).toEqual([]);
  },
);
it("fetches the complete binary FK value and opens the target with a byte filter", async () => {
  page.columns[1].isForeignKey = true;
  page.foreignKeys = [
    {
      name: "binary_fk",
      columns: ["name"],
      referencedTable: "blobs",
      referencedColumns: ["id"],
    },
  ];
  page.rows[0][1] = {
    kind: "binary",
    value: { byteLen: 65, previewHex: "00".repeat(32) },
  };
  const full: CellValue = {
    kind: "binary",
    value: { byteLen: 65, previewHex: "00".repeat(65) },
  };
  vi.mocked(ipc.fetchTableCellValue).mockResolvedValue(full);
  vi.spyOn(ipc, "peekForeignKey").mockResolvedValue({
    columns: ["label"],
    values: [text("Binary target")],
  });
  render(<DataGridTab tab={tab} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Peek binary_fk from name" }),
  );
  expect(await screen.findByText("Binary target")).toBeTruthy();
  expect(ipc.peekForeignKey).toHaveBeenCalledWith(
    "live",
    expect.objectContaining({ values: [full] }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Open table filtered" }));
  expect(Object.values(useWorkspaceStore.getState().tabs)).toContainEqual(
    expect.objectContaining({
      table: "blobs",
      filters: [{ column: "id", op: "binary_eq", value: "00".repeat(65) }],
    }),
  );
});
it("peeks the staged FK value shown in the cell", async () => {
  page.columns[1].isForeignKey = true;
  page.foreignKeys = [
    {
      name: "name_fk",
      columns: ["name"],
      referencedTable: "people",
      referencedColumns: ["name"],
    },
  ];
  vi.spyOn(ipc, "peekForeignKey").mockResolvedValue({
    columns: ["name"],
    values: [text("Bob")],
  });
  render(<DataGridTab tab={tab} />);
  await editName();
  fireEvent.click(
    screen.getByRole("button", { name: "Peek name_fk from name" }),
  );
  await waitFor(() =>
    expect(ipc.peekForeignKey).toHaveBeenCalledWith(
      "live",
      expect.objectContaining({ values: [text("Bob")] }),
    ),
  );
});
it.each(["success", "failure"])(
  "locks commits across remount and refreshes the remounted grid after %s",
  async (outcome) => {
    let resolve!: (value: {
      deleted: number;
      updated: number;
      inserted: number;
      elapsedMs: number;
    }) => void;
    let reject!: (error: unknown) => void;
    vi.mocked(ipc.commitStagedChanges).mockImplementationOnce(
      () =>
        new Promise((yes, no) => {
          resolve = yes;
          reject = no;
        }),
    );
    const first = render(<DataGridTab tab={tab} />);
    await editName();
    fireEvent.click(screen.getByRole("button", { name: "Commit ⌘S" }));
    first.unmount();
    render(
      <>
        <DataGridTab tab={tab} />
        <Toaster />
      </>,
    );
    await screen.findByRole("gridcell", { name: "name: Bob" });
    fireEvent.doubleClick(screen.getByRole("gridcell", { name: "name: Bob" }));
    expect(screen.queryByLabelText("Edit name")).toBeNull();
    expect(
      (
        screen.getByRole("button", {
          name: "+ Insert Data",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.keyDown(document, { key: "s", metaKey: true });
    expect(ipc.commitStagedChanges).toHaveBeenCalledTimes(1);
    const calls = vi.mocked(ipc.fetchTablePage).mock.calls.length;
    if (outcome === "success") {
      page.rows[0][1] = text("Bob");
      await act(async () =>
        resolve({ deleted: 0, updated: 1, inserted: 0, elapsedMs: 1 }),
      );
      await waitFor(() =>
        expect(ipc.fetchTablePage).toHaveBeenCalledTimes(calls + 1),
      );
      expect(useStagedEditsStore.getState().pendingCount(tab.id)).toBe(0);
    } else {
      await act(async () =>
        reject({ kind: "sql", data: { message: "deferred failure" } }),
      );
      expect(await screen.findByText("deferred failure")).toBeTruthy();
      expect(useStagedEditsStore.getState().pendingCount(tab.id)).toBe(1);
    }
  },
);
it("ignores a late full-cell response after editing another cell", async () => {
  page.rows[0][1] = text("preview", true);
  let resolve!: (value: CellValue) => void;
  vi.mocked(ipc.fetchTableCellValue).mockImplementationOnce(
    () =>
      new Promise((yes) => {
        resolve = yes;
      }),
  );
  render(<DataGridTab tab={tab} />);
  fireEvent.doubleClick(
    await screen.findByRole("gridcell", { name: "name: preview" }),
  );
  fireEvent.doubleClick(screen.getByRole("gridcell", { name: "empty:" }));
  fireEvent.change(screen.getByLabelText("Edit empty"), {
    target: { value: "new draft" },
  });
  await act(async () => resolve(text("late full name")));
  expect((screen.getByLabelText("Edit empty") as HTMLInputElement).value).toBe(
    "new draft",
  );
  expect(screen.queryByLabelText("Edit name")).toBeNull();
});
it.each(["Escape", "delete", "navigate", "Set NULL"])(
  "invalidates a pending full-cell edit on %s",
  async (action) => {
    page.rows[0][1] = text("preview", true);
    let resolve!: (value: CellValue) => void;
    vi.mocked(ipc.fetchTableCellValue).mockImplementationOnce(
      () =>
        new Promise((yes) => {
          resolve = yes;
        }),
    );
    render(<DataGridTab tab={tab} />);
    const cell = await screen.findByRole("gridcell", { name: "name: preview" });
    fireEvent.doubleClick(cell);
    if (action === "Escape") fireEvent.keyDown(cell, { key: "Escape" });
    else if (action === "delete") {
      fireEvent.click(screen.getByRole("checkbox", { name: "Select row 1" }));
      fireEvent.click(
        screen.getByRole("button", { name: "Delete selected rows" }),
      );
    } else if (action === "navigate")
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    else fireEvent.keyDown(cell, { key: "Delete", altKey: true });
    await act(async () => resolve(text("late full name")));
    expect(screen.queryByLabelText("Edit name")).toBeNull();
  },
);
it("restores accepted structured filters after the table remounts and omits Raw WHERE", async () => {
  const first = render(<DataGridTab tab={tab} />);
  await screen.findByRole("gridcell", { name: "name: Alice" });
  expect(screen.queryByLabelText("Raw WHERE")).toBeNull();
  fireEvent.change(screen.getByLabelText("Filter value 1"), {
    target: { value: "100" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Apply filters" }));
  await waitFor(() =>
    expect(ipc.fetchTablePage).toHaveBeenLastCalledWith(
      "live",
      expect.objectContaining({
        filters: [{ column: "id", op: "eq", value: "100" }],
        rawWhere: null,
      }),
    ),
  );
  first.unmount();
  const snapshot = useWorkspaceStore.getState().snapshotWorkspace();
  useWorkspaceStore.getState().restoreWorkspace(snapshot);
  useWorkspaceStore
    .getState()
    .updateTab(tab.id, { connectionId: "live", disconnected: false });
  const calls = vi.mocked(ipc.fetchTablePage).mock.calls.length;
  render(
    <DataGridTab tab={useWorkspaceStore.getState().tabs[tab.id] as TableTab} />,
  );
  await waitFor(() =>
    expect(ipc.fetchTablePage).toHaveBeenCalledTimes(calls + 1),
  );
  expect(ipc.fetchTablePage).toHaveBeenLastCalledWith(
    "live",
    expect.objectContaining({
      filters: [{ column: "id", op: "eq", value: "100" }],
      rawWhere: null,
    }),
  );
});

it("ignores legacy persisted rawWhere when loading a restored table tab", async () => {
  const legacyTab: TableTab = { ...tab, rawWhere: "id > 999" };
  render(<DataGridTab tab={legacyTab} />);
  await screen.findByRole("gridcell", { name: "name: Alice" });
  expect(ipc.fetchTablePage).toHaveBeenLastCalledWith(
    "live",
    expect.objectContaining({ rawWhere: null }),
  );
  expect(screen.queryByLabelText("Raw WHERE")).toBeNull();
});

it("stages column, index, and relation DDL edits in StructureView with SQL preview, apply, and read-only/SQLite guards", async () => {
  vi.spyOn(ipc, "previewTableDdl").mockResolvedValue([
    'ALTER TABLE "public"."users" ADD COLUMN "role" text',
    'CREATE UNIQUE INDEX "idx_users_name" ON "public"."users" ("name")',
  ]);
  const applySpy = vi.spyOn(ipc, "applyTableDdl").mockResolvedValue();
  const refreshSchemaSpy = vi
    .spyOn(ipc, "introspectSchema")
    .mockResolvedValue({ engine: "postgres", schemas: [] });

  render(<DataGridTab tab={tab} />);
  fireEvent.click(screen.getByRole("tab", { name: "Structure" }));
  await screen.findByRole("rowheader", { name: "id" });

  // Stage an added column, an inline rename on `name`, and a dropped/undone column
  fireEvent.click(screen.getByRole("button", { name: "Column" }));
  fireEvent.change(screen.getByLabelText("New column 1 name"), {
    target: { value: "role" },
  });
  fireEvent.change(screen.getByLabelText("Column name name"), {
    target: { value: "full_name" },
  });

  // Switch to Indexes tab and stage a unique index
  fireEvent.click(screen.getByRole("tab", { name: /Indexes/i }));
  fireEvent.click(screen.getByRole("button", { name: "Index" }));
  fireEvent.change(screen.getByLabelText("New index 1 name"), {
    target: { value: "idx_users_name" },
  });
  fireEvent.change(screen.getByLabelText("New index 1 columns"), {
    target: { value: "full_name" },
  });
  fireEvent.click(screen.getByLabelText("New index 1 unique"));

  // Switch to Relations tab and stage dropping existing FK
  fireEvent.click(screen.getByRole("tab", { name: /Relations/i }));
  fireEvent.click(screen.getByRole("button", { name: "Drop relation team_fk" }));

  // Staged bar displays pending count and opens SQL preview modal
  expect(screen.getByText("4 pending schema changes")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Preview SQL" }));
  const previewModal = await screen.findByRole("dialog", {
    name: "Staged schema SQL",
  });
  expect(
    within(previewModal).getByText(/ALTER TABLE "public"\."users" ADD COLUMN "role" text;/),
  ).toBeTruthy();

  // Apply calls ipc.applyTableDdl with ordered ops, clears staged bar, and refreshes schema
  fireEvent.click(
    within(previewModal).getByRole("button", { name: "Apply Changes" }),
  );
  await waitFor(() =>
    expect(applySpy).toHaveBeenCalledWith(
      "live",
      "public",
      "users",
      expect.arrayContaining([
        { op: "drop_foreign_key", name: "team_fk" },
        expect.objectContaining({ op: "alter_column", oldName: "name" }),
        expect.objectContaining({
          op: "add_column",
          column: expect.objectContaining({ name: "role" }),
        }),
        {
          op: "add_index",
          name: "idx_users_name",
          columns: ["full_name"],
          unique: true,
        },
      ]),
    ),
  );
  await waitFor(() =>
    expect(screen.queryByRole("region", { name: "Staged schema changes" })).toBeNull(),
  );
  expect(refreshSchemaSpy).toHaveBeenCalledWith("live");
});

it("keeps StructureView read-only for read-only connections and views, and disables unsupported SQLite edits", async () => {
  useConnectionsStore.setState({
    openConnections: {
      live: {
        connectionId: "live",
        profileId: "local",
        name: "Local",
        engine: "sqlite",
        readOnly: false,
      },
    },
  });
  const first = render(<DataGridTab tab={tab} />);
  fireEvent.click(screen.getByRole("tab", { name: "Structure" }));
  await screen.findByRole("rowheader", { name: "id" });

  // SQLite: existing column type disabled, name rename enabled, Relations add button omitted
  expect(
    (screen.getByLabelText("Column name name") as HTMLInputElement).disabled,
  ).toBe(false);
  expect(
    (screen.getByLabelText("Column name type") as HTMLInputElement).disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("tab", { name: /Relations/i }));
  expect(screen.queryByRole("button", { name: "Relation" })).toBeNull();
  expect(screen.getByText(/SQLite does not support adding or dropping foreign keys/i)).toBeTruthy();
  first.unmount();

  // Read-only connection disables all editing controls
  useConnectionsStore.setState({
    openConnections: {
      live: {
        connectionId: "live",
        profileId: "local",
        name: "Local",
        engine: "postgres",
        readOnly: true,
      },
    },
  });
  const second = render(<DataGridTab tab={tab} />);
  fireEvent.click(screen.getByRole("tab", { name: "Structure" }));
  await screen.findByRole("rowheader", { name: "id" });
  expect(screen.queryByRole("button", { name: "Column" })).toBeNull();
  expect(screen.queryByLabelText("Column name name")).toBeNull();
  second.unmount();

  // Views stay read-only even on writable connections
  useConnectionsStore.setState({
    openConnections: {
      live: {
        connectionId: "live",
        profileId: "local",
        name: "Local",
        engine: "postgres",
        readOnly: false,
      },
    },
  });
  render(<DataGridTab tab={{ ...tab, objectKind: "view" }} />);
  fireEvent.click(screen.getByRole("tab", { name: "Structure" }));
  await screen.findByRole("rowheader", { name: "id" });
  expect(screen.getByText("Read-only view")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Column" })).toBeNull();
});

it("keeps staged bar visible for incomplete column edits, supports Discard, and shows apply errors inside Preview SQL modal", async () => {
  vi.spyOn(ipc, "previewTableDdl").mockResolvedValue([
    'ALTER TABLE "public"."users" RENAME COLUMN "name" TO "full_name"',
  ]);
  vi.spyOn(ipc, "applyTableDdl").mockRejectedValueOnce(
    new Error("column already exists"),
  );

  render(<DataGridTab tab={tab} />);
  fireEvent.click(screen.getByRole("tab", { name: "Structure" }));
  await screen.findByRole("rowheader", { name: "id" });

  // Clearing an existing column name shows staged bar with incomplete warning
  fireEvent.change(screen.getByLabelText("Column name name"), {
    target: { value: "" },
  });
  expect(
    screen.getByText("Complete required fields before applying."),
  ).toBeTruthy();

  // Discard resets the incomplete edit
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(
    screen.queryByRole("region", { name: "Staged schema changes" }),
  ).toBeNull();
  expect((screen.getByLabelText("Column name name") as HTMLInputElement).value).toBe(
    "name",
  );

  // Failed Apply from Preview SQL modal renders error visibly inside the modal
  fireEvent.change(screen.getByLabelText("Column name name"), {
    target: { value: "full_name" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Preview SQL" }));
  const modal = await screen.findByRole("dialog", {
    name: "Staged schema SQL",
  });
  fireEvent.click(within(modal).getByRole("button", { name: "Apply Changes" }));
  expect(await within(modal).findByText("column already exists")).toBeTruthy();
});

it("does not double-wrap Read-only prefixes on SQLite read-only grid badges", async () => {
  expect(reasonLabel("Read-only (no primary key)")).toBe(
    "Read-only (no primary key)",
  );
  expect(reasonLabel("Read-only (view)")).toBe("Read-only (view)");
  expect(reasonLabel("Read-only connection")).toBe("Read-only connection");
  expect(reasonLabel("no_primary_key")).toBe("Read-only (no primary key)");
  expect(reasonLabel("view")).toBe("Read-only (view)");
  expect(reasonLabel("table has no primary key")).toBe(
    "Read-only (table has no primary key)",
  );
  expect(reasonLabel(undefined)).toBe("Read-only");

  page.editable = false;
  page.readOnlyReason = "Read-only (no primary key)";
  render(<DataGridTab tab={tab} />);
  expect(await screen.findByText("Read-only (no primary key)")).toBeTruthy();
  expect(screen.queryByText(/Read-only \(Read-only/)).toBeNull();
});

it("spins the StructureView refresh icon for at least one full turn on manual refresh", async () => {
  render(<DataGridTab tab={tab} />);
  fireEvent.click(await screen.findByRole("tab", { name: "Structure" }));
  const refreshBtn = await screen.findByRole("button", {
    name: "Refresh structure",
  });
  const icon = refreshBtn.querySelector("svg")!;

  // Initial load settles without leftover spin
  expect(icon.getAttribute("class") ?? "").not.toContain("animate-refresh-spin");

  vi.useFakeTimers();
  try {
    fireEvent.click(refreshBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(icon.getAttribute("class") ?? "").toContain("animate-refresh-spin");

    act(() => {
      vi.advanceTimersByTime(599);
    });
    expect(icon.getAttribute("class") ?? "").toContain("animate-refresh-spin");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(icon.getAttribute("class") ?? "").not.toContain("animate-refresh-spin");
  } finally {
    vi.useRealTimers();
  }
});

it("edits short varchar and numeric cells flush inline with blur-save, validation, and expand-to-modal", async () => {
  page.columns[1].dataType = "varchar(64)";
  render(<DataGridTab tab={tab} />);

  // 1. Single-click selects the cell with outline border without entering edit mode
  const nameCell = await screen.findByRole("gridcell", { name: "name: Alice" });
  expect(nameCell.className).not.toContain("selected");
  fireEvent.click(nameCell);
  expect(nameCell.className).toContain("selected");
  expect(nameCell.getAttribute("aria-selected")).toBe("true");
  expect(screen.queryByLabelText("Edit name")).toBeNull();

  // Double-click enters flush inline edit mode (no Save/Cancel bar, no modal)
  fireEvent.doubleClick(nameCell);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

  // Unchanged blur closes without staging a no-op edit
  const nameInput = screen.getByLabelText("Edit name") as HTMLInputElement;
  fireEvent.blur(nameInput);
  expect(screen.queryByLabelText("Edit name")).toBeNull();
  expect(useStagedEditsStore.getState().pendingCount(tab.id)).toBe(0);

  // Changed blur stages the edit cleanly
  fireEvent.doubleClick(screen.getByRole("gridcell", { name: "name: Alice" }));
  const nameInput2 = screen.getByLabelText("Edit name") as HTMLInputElement;
  fireEvent.change(nameInput2, { target: { value: "Alicia" } });
  fireEvent.blur(nameInput2);
  expect(screen.queryByLabelText("Edit name")).toBeNull();
  expect(useStagedEditsStore.getState().toStagedOps(tab.id)).toEqual([
    {
      op: "update",
      pk: [["id", { kind: "int", value: "9007199254740993" }]],
      changes: [["name", text("Alicia")]],
    },
  ]);

  // Expand inline draft to modal editor while preserving typed text
  fireEvent.doubleClick(screen.getByRole("gridcell", { name: "name: Alicia" }));
  fireEvent.change(screen.getByLabelText("Edit name"), {
    target: { value: "Expanded draft" },
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Open name in modal editor" }),
  );
  const dialog = await screen.findByRole("dialog", {
    name: "Edit value · name",
  });
  expect(
    (within(dialog).getByLabelText("Edit name") as HTMLTextAreaElement).value,
  ).toBe("Expanded draft");
  fireEvent.change(within(dialog).getByLabelText("Edit name"), {
    target: { value: "Line 1\nLine 2" },
  });
  fireEvent.keyDown(within(dialog).getByLabelText("Edit name"), {
    key: "Enter",
    metaKey: true,
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(useStagedEditsStore.getState().toStagedOps(tab.id)).toEqual([
    {
      op: "update",
      pk: [["id", { kind: "int", value: "9007199254740993" }]],
      changes: [["name", text("Line 1\nLine 2")]],
    },
  ]);

  // Invalid numeric blur keeps editor open and shows inline error alert
  fireEvent.doubleClick(
    screen.getByRole("gridcell", { name: "id: 9007199254740993" }),
  );
  const idInput = screen.getByLabelText("Edit id") as HTMLInputElement;
  fireEvent.change(idInput, { target: { value: "not-a-number" } });
  fireEvent.blur(idInput);
  expect(screen.getByRole("alert").textContent).toContain("whole number");
  expect(screen.getByLabelText("Edit id")).toBeTruthy();
  fireEvent.keyDown(idInput, { key: "Escape" });
  expect(screen.queryByLabelText("Edit id")).toBeNull();
});

it("opens modal automatically for TEXT, JSON, and long varchar values and formats JSON", async () => {
  page.columns[1].dataType = "jsonb";
  page.rows[0][1] = {
    kind: "json",
    value: { value: '{"a":1}', truncated: false, byteLen: 7 },
  };
  page.columns[2].dataType = "varchar(500)";
  page.rows[0][2] = text("x".repeat(120));
  render(<DataGridTab tab={tab} />);

  // JSON cell opens modal directly and supports Format JSON + Save
  fireEvent.doubleClick(
    await screen.findByRole("gridcell", { name: 'name: {"a":1}' }),
  );
  const jsonModal = await screen.findByRole("dialog", {
    name: "Edit value · name",
  });
  fireEvent.click(within(jsonModal).getByRole("button", { name: "Format JSON" }));
  expect(
    (within(jsonModal).getByLabelText("Edit name") as HTMLTextAreaElement).value,
  ).toBe('{\n  "a": 1\n}');
  fireEvent.click(within(jsonModal).getByRole("button", { name: "Save" }));
  expect(screen.queryByRole("dialog")).toBeNull();

  // Long (>100 char) varchar opens modal automatically too
  fireEvent.doubleClick(
    screen.getByRole("gridcell", { name: `empty: ${"x".repeat(120)}` }),
  );
  expect(
    await screen.findByRole("dialog", { name: "Edit value · empty" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  // Backspace on focused nullable cell sets NULL directly
  const emptyCell = screen.getByRole("gridcell", {
    name: `empty: ${"x".repeat(120)}`,
  });
  fireEvent.keyDown(emptyCell, { key: "Backspace" });
  expect(
    useStagedEditsStore
      .getState()
      .toStagedOps(tab.id)
      .some(
        (op) =>
          op.op === "update" &&
          op.changes.some(
            ([col, val]) => col === "empty" && val.kind === "null",
          ),
      ),
  ).toBe(true);
});

it("supports row selection checkboxes, select-all indeterminate state, Shift+Click range select, and bulk delete/restore", async () => {
  page.rows = [
    [
      { kind: "int", value: "101" },
      text("Alice"),
      text(""),
      { kind: "null" },
      { kind: "bool", value: true },
      { kind: "binary", value: { byteLen: 4, previewHex: "abcd" } },
    ],
    [
      { kind: "int", value: "102" },
      text("Bob"),
      text(""),
      { kind: "null" },
      { kind: "bool", value: false },
      { kind: "binary", value: { byteLen: 4, previewHex: "abcd" } },
    ],
    [
      { kind: "int", value: "103" },
      text("Cara"),
      text(""),
      { kind: "null" },
      { kind: "bool", value: true },
      { kind: "binary", value: { byteLen: 4, previewHex: "abcd" } },
    ],
  ];
  page.rowKeys = [
    [["id", { kind: "int", value: "101" }]],
    [["id", { kind: "int", value: "102" }]],
    [["id", { kind: "int", value: "103" }]],
  ];

  render(<DataGridTab tab={tab} />);
  const selectAll = await screen.findByRole("checkbox", {
    name: "Select all rows",
  });
  const row1 = screen.getByRole("checkbox", { name: "Select row 1" });
  const row2 = screen.getByRole("checkbox", { name: "Select row 2" });
  const row3 = screen.getByRole("checkbox", { name: "Select row 3" });

  // Column headers show PK/type icons and exact SQL type in tooltip
  const idHeaderBtn = screen.getByRole("button", { name: "Sort id" });
  expect(idHeaderBtn.getAttribute("title")).toContain("bigint");
  expect(idHeaderBtn.getAttribute("title")).toContain("PK");
  expect(idHeaderBtn.querySelectorAll("svg").length).toBe(2);

  // Single row check -> indeterminate header + Delete (1) button
  fireEvent.click(row1);
  expect(row1.getAttribute("data-state")).toBe("checked");
  expect(selectAll.getAttribute("data-state")).toBe("indeterminate");
  expect(
    screen.getByRole("button", { name: "Delete selected rows" }).textContent,
  ).toContain("Delete (1)");

  // Shift+Click row 3 selects rows 1..3 -> header checked + Delete (3)
  fireEvent.click(row3, { shiftKey: true });
  expect(row2.getAttribute("data-state")).toBe("checked");
  expect(row3.getAttribute("data-state")).toBe("checked");
  expect(selectAll.getAttribute("data-state")).toBe("checked");
  expect(
    screen.getByRole("button", { name: "Delete selected rows" }).textContent,
  ).toContain("Delete (3)");

  // Bulk delete stages all 3 deletes and clears selection
  fireEvent.click(screen.getByRole("button", { name: "Delete selected rows" }));
  expect(useStagedEditsStore.getState().toStagedOps(tab.id)).toHaveLength(3);
  expect(
    screen.queryByRole("button", { name: "Delete selected rows" }),
  ).toBeNull();

  // Select all deleted rows -> toolbar offers Restore (3) and un-stages all deletes
  fireEvent.click(selectAll);
  const restoreBtn = screen.getByRole("button", {
    name: "Restore selected rows",
  });
  expect(restoreBtn.textContent).toContain("Restore (3)");
  fireEvent.click(restoreBtn);
  expect(useStagedEditsStore.getState().toStagedOps(tab.id)).toHaveLength(0);
});

it("defaults inline filter to primary key, hides Export button, and renders Data/Structure with centered First/Prev/Next/Last pagination", async () => {
  // Primary key is not the first column -> default filter should still pick PK
  page.columns = [
    column("label"),
    column("pk_code", "bigint", true),
    column("notes"),
  ];
  page.primaryKey = ["pk_code"];
  page.rows = [[text("alpha"), { kind: "int", value: "7" }, text("ok")]];
  page.rowKeys = [[["pk_code", { kind: "int", value: "7" }]]];
  page.totalRows = 250;
  page.totalRowsEstimated = false;

  render(<DataGridTab tab={tab} />);
  await screen.findByRole("gridcell", { name: "label: alpha" });

  // Export button is hidden from table view; + Insert Data is inside the filter bar
  expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
  const filterForm = screen.getByRole("form", { name: "Table filters" });
  expect(
    within(filterForm).getByRole("button", { name: "+ Insert Data" }),
  ).toBeTruthy();

  // Default filter pre-selects the primary key column, and Add Filter appends another condition
  expect(
    within(filterForm).getByLabelText("Filter column 1").textContent,
  ).toContain("pk_code");
  fireEvent.click(within(filterForm).getByRole("button", { name: "Add filter" }));
  expect(
    within(filterForm).getByLabelText("Filter column 2").textContent,
  ).toContain("pk_code");
  fireEvent.click(
    within(filterForm).getByRole("button", { name: "Remove filter 2" }),
  );
  expect(within(filterForm).queryByLabelText("Filter column 2")).toBeNull();

  // Submitting empty value applies no filters (clears cleanly)
  fireEvent.click(
    within(filterForm).getByRole("button", { name: "Apply filters" }),
  );
  await waitFor(() =>
    expect(ipc.fetchTablePage).toHaveBeenLastCalledWith(
      "live",
      expect.objectContaining({ filters: [], page: 1 }),
    ),
  );

  // Pagination displays Page 1 of 3 with First/Previous/Next/Last buttons
  expect(screen.getByText("Page 1 of 3")).toBeTruthy();
  expect(
    (screen.getByRole("button", { name: "First page" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    (screen.getByRole("button", { name: "Previous page" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Last page" }));
  await waitFor(() =>
    expect(ipc.fetchTablePage).toHaveBeenLastCalledWith(
      "live",
      expect.objectContaining({ page: 3 }),
    ),
  );

  // Data and Structure tabs live in the bottom bar and remain accessible from Structure view
  vi.spyOn(ipc, "getTableStructure").mockResolvedValue({
    name: "users",
    kind: "table",
    columns: page.columns,
    indexes: [],
    foreignKeys: [],
    checkConstraints: [],
    ddl: "CREATE TABLE users (pk_code bigint PRIMARY KEY);",
  });
  fireEvent.click(screen.getByRole("tab", { name: "Structure" }));
  expect(await screen.findByRole("rowheader", { name: "pk_code" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Data" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Structure" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "First page" })).toBeNull();
});

it("refreshes the active table page with spin animation and guards pending edits", async () => {
  render(<DataGridTab tab={tab} />);
  await screen.findByRole("gridcell", { name: "name: Alice" });
  const callsBefore = vi.mocked(ipc.fetchTablePage).mock.calls.length;

  const refreshBtn = screen.getByRole("button", { name: "Refresh table" });
  fireEvent.click(refreshBtn);
  expect(
    refreshBtn.querySelector("svg")?.getAttribute("class") ?? "",
  ).toContain("animate-refresh-spin");
  await waitFor(() =>
    expect(vi.mocked(ipc.fetchTablePage).mock.calls.length).toBe(
      callsBefore + 1,
    ),
  );

  // Guard pending edits when refreshing
  await editName();
  fireEvent.click(screen.getByRole("button", { name: "Refresh table" }));
  const dialog = screen.getByRole("dialog", { name: "Pending changes" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(vi.mocked(ipc.fetchTablePage).mock.calls.length).toBe(callsBefore + 1);
});

it("deduplicates concurrent identical table page fetches under React StrictMode", async () => {
  render(
    <StrictMode>
      <DataGridTab tab={tab} />
    </StrictMode>,
  );
  await screen.findByRole("gridcell", { name: "name: Alice" });
  expect(ipc.fetchTablePage).toHaveBeenCalledTimes(1);
});

it("resizes columns via drag and double-click auto-fit without triggering sort and remembers widths per table", async () => {
  const first = render(<DataGridTab tab={tab} />);
  await screen.findByRole("gridcell", { name: "name: Alice" });

  const nameHeader = screen
    .getByRole("button", { name: "Sort name" })
    .closest('[role="columnheader"]') as HTMLElement;
  expect(nameHeader.style.width).toBe("190px");

  const resizer = screen.getByRole("separator", { name: "Resize name" });
  fireEvent.mouseDown(resizer, { clientX: 200 });
  fireEvent.mouseMove(window, { clientX: 310 });
  fireEvent.mouseUp(window);

  // Resizing widens the column without triggering a sort refetch
  expect(nameHeader.style.width).toBe("300px");
  expect(ipc.fetchTablePage).toHaveBeenCalledTimes(1);

  // Double-click auto-fits to header + visible values
  fireEvent.doubleClick(resizer);
  const autoFittedWidth = parseInt(nameHeader.style.width, 10);
  expect(autoFittedWidth).toBeGreaterThanOrEqual(72);
  expect(autoFittedWidth).toBeLessThan(300);

  // Resized width persists across tab unmount/remount in session memory
  first.unmount();
  render(<DataGridTab tab={tab} />);
  await screen.findByRole("gridcell", { name: "name: Alice" });
  const remountedHeader = screen
    .getByRole("button", { name: "Sort name" })
    .closest('[role="columnheader"]') as HTMLElement;
  expect(parseInt(remountedHeader.style.width, 10)).toBe(autoFittedWidth);
});
