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
import {
  CompletionContext,
  completionStatus,
  startCompletion,
} from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  MySQL,
  PostgreSQL,
  SQLite,
  schemaCompletionSource,
  sql as sqlLang,
} from "@codemirror/lang-sql";
import { save } from "@tauri-apps/plugin-dialog";
import App from "../../App";
import { openSavedQuery } from "../SchemaSidebar/SchemaSidebar";
import { SplitWorkspace } from "../SplitWorkspace/SplitWorkspace";
import {
  buildCodeMirrorSchema,
  dialectForEngine,
} from "../SqlEditor/schema-completion";
import { SqlEditorTab } from "../SqlEditor/SqlEditorTab";
import {
  ipc,
  type CellValue,
  type ConnectionProfile,
  type ExecutionBatchResult,
  type SchemaTree,
  type SqlTab,
} from "../../lib/ipc";
import { useConnectionsStore } from "../../state/connections";
import { useStagedEditsStore } from "../../state/staged-edits";
import { useWorkspaceStore } from "../../state/workspace";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn().mockResolvedValue("/tmp/local.sqlite"),
  save: vi.fn().mockResolvedValue("/tmp/result.csv"),
}));

const text = (value: string, truncated = false): CellValue => ({
  kind: "text",
  value: { value, truncated, byteLen: value.length },
});

const profile: ConnectionProfile = {
  id: "local",
  name: "Local",
  engine: "postgres",
  host: "localhost",
  port: 5432,
  database: "app_db",
  sslMode: "prefer",
  readOnly: false,
  saveSecret: false,
};

const multiSchemaTree: SchemaTree = {
  engine: "postgres",
  schemas: [
    {
      name: "public",
      tables: [
        {
          schema: "public",
          name: "users",
          kind: "table",
          columns: ["id", "email", "org_id"],
          primaryKey: ["id"],
        },
      ],
      views: [
        {
          schema: "public",
          name: "active_users",
          kind: "view",
          columns: ["id", "email"],
          primaryKey: [],
        },
      ],
      functions: ["calc_total"],
    },
    {
      name: "analytics",
      tables: [
        {
          schema: "analytics",
          name: "events",
          kind: "table",
          columns: ["event_id", "user_id", "occurred_at"],
          primaryKey: ["event_id"],
        },
      ],
      views: [
        {
          schema: "analytics",
          name: "daily_events",
          kind: "view",
          columns: ["day", "event_count"],
          primaryKey: [],
        },
      ],
      functions: [],
    },
  ],
};

const baseSqlTab: SqlTab = {
  id: "sql-tab-1",
  title: "Untitled query",
  type: "sql",
  profileId: "local",
  connectionId: "live",
  disconnected: false,
  sql: "SELECT 1;\nSELECT 2;",
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(save).mockResolvedValue("/tmp/result.csv");
  useStagedEditsStore.setState({ tabs: {}, commits: {}, closingTabs: {} });
  useWorkspaceStore
    .getState()
    .restoreWorkspace({ tabs: [], sidebarOpen: true });
  useConnectionsStore.setState({
    profiles: [profile],
    savedQueries: [],
    openConnections: {
      live: {
        connectionId: "live",
        profileId: "local",
        name: "Local",
        engine: "postgres",
        readOnly: false,
        database: "app_db",
      },
    },
    schemaCache: { live: multiSchemaTree },
    activeConnectionId: "live",
    keychainAvailable: false,
  });
});

afterEach(cleanup);

it("maps multi-schema tables, views, and columns accurately for CodeMirror SQL autocomplete", async () => {
  const namespace = buildCodeMirrorSchema(multiSchemaTree);
  expect(namespace).toEqual({
    public: {
      users: ["id", "email", "org_id"],
      active_users: ["id", "email"],
    },
    analytics: {
      events: ["event_id", "user_id", "occurred_at"],
      daily_events: ["day", "event_count"],
    },
  });

  expect(dialectForEngine("postgres")).toBe(PostgreSQL);
  expect(dialectForEngine("mysql")).toBe(MySQL);
  expect(dialectForEngine("sqlite")).toBe(SQLite);

  const source = schemaCompletionSource({
    dialect: PostgreSQL,
    schema: namespace,
    defaultSchema: "public",
  });

  const qualifiedDoc = "SELECT analytics.events.";
  const qualifiedState = EditorState.create({
    doc: qualifiedDoc,
    extensions: [sqlLang({ dialect: PostgreSQL })],
  });
  const qualifiedResult = await source(
    new CompletionContext(qualifiedState, qualifiedDoc.length, true),
  );
  expect(qualifiedResult?.options.map((item) => item.label)).toEqual(
    expect.arrayContaining(["event_id", "user_id", "occurred_at"]),
  );

  const aliasDoc = "SELECT u. FROM active_users u";
  const aliasPos = "SELECT u.".length;
  const aliasState = EditorState.create({
    doc: aliasDoc,
    extensions: [sqlLang({ dialect: PostgreSQL })],
  });
  const aliasResult = await source(
    new CompletionContext(aliasState, aliasPos, true),
  );
  expect(aliasResult?.options.map((item) => item.label)).toEqual(
    expect.arrayContaining(["id", "email"]),
  );
});

it("executes cursor statement or selection on Cmd+Enter, full script on Cmd+Shift+Enter, and cancels on Esc", async () => {
  const emptyBatch: ExecutionBatchResult = {
    results: [
      {
        resultId: "r1",
        statement: "SELECT 2",
        columns: ["two"],
        rows: [[{ kind: "int", value: "2" }]],
        rowsAffected: null,
        truncated: false,
        rowLimit: 1000,
        elapsedMs: 4,
        error: null,
      },
    ],
    inTransaction: false,
    totalElapsedMs: 4,
    stoppedOnError: false,
  };

  const executeCursor = vi
    .spyOn(ipc, "executeSqlCursor")
    .mockResolvedValue(emptyBatch);
  let resolveScript!: (result: ExecutionBatchResult) => void;
  const executeScript = vi.spyOn(ipc, "executeSqlScript").mockImplementation(
    () =>
      new Promise((resolve) => {
        resolveScript = resolve;
      }),
  );
  const cancelExecution = vi
    .spyOn(ipc, "cancelSqlExecution")
    .mockResolvedValue();

  useWorkspaceStore.getState().openTab(baseSqlTab);
  render(<SqlEditorTab tab={baseSqlTab} />);

  const textbox = screen.getByRole("textbox", { name: "SQL query" });
  const view = EditorView.findFromDOM(textbox)!;
  expect(view).toBeTruthy();

  // Move cursor into second statement ("SELECT 2;") with no selection
  const cursorOffset = "SELECT 1;\nSEL".length;
  act(() => {
    view.dispatch({ selection: { anchor: cursorOffset } });
  });

  fireEvent.keyDown(textbox, { key: "Enter", metaKey: true });
  await waitFor(() =>
    expect(executeCursor).toHaveBeenCalledWith(
      "live",
      "sql-tab-1",
      expect.any(String),
      "SELECT 1;\nSELECT 2;",
      cursorOffset,
      undefined,
      1000,
    ),
  );
  await screen.findByRole("tab", { name: "Result 1" });

  // Select explicit range ("SELECT 1;") and press Cmd+Enter
  act(() => {
    view.dispatch({ selection: { anchor: 0, head: "SELECT 1;".length } });
  });
  fireEvent.keyDown(textbox, { key: "Enter", metaKey: true });
  await waitFor(() =>
    expect(executeCursor).toHaveBeenLastCalledWith(
      "live",
      "sql-tab-1",
      expect.any(String),
      "SELECT 1;\nSELECT 2;",
      "SELECT 1;".length,
      "SELECT 1;",
      1000,
    ),
  );

  // Run full script via Cmd+Shift+Enter, verify Cancel button appears and Esc cancels active execId
  fireEvent.keyDown(textbox, { key: "Enter", metaKey: true, shiftKey: true });
  await waitFor(() =>
    expect(executeScript).toHaveBeenCalledWith(
      "live",
      "sql-tab-1",
      expect.any(String),
      "SELECT 1;\nSELECT 2;",
      1000,
    ),
  );
  const inFlightExecId = executeScript.mock.calls[0][2];
  expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy();

  fireEvent.keyDown(textbox, { key: "Escape" });
  await waitFor(() =>
    expect(cancelExecution).toHaveBeenCalledWith("sql-tab-1", inFlightExecId),
  );

  await act(async () => {
    resolveScript(emptyBatch);
  });
});

it("shows IN TRANSACTION with Commit/Rollback/Reset Session and guards tab close when a transaction is open", async () => {
  vi.spyOn(ipc, "listProfiles").mockResolvedValue([profile]);
  vi.spyOn(ipc, "keychainStatus").mockResolvedValue({ available: false });
  vi.spyOn(ipc, "listSavedQueries").mockResolvedValue([]);
  vi.spyOn(ipc, "loadWorkspace").mockResolvedValue({
    tabs: [
      {
        id: "tx-tab",
        type: "sql",
        title: "Transaction query",
        profileId: "local",
        sql: "BEGIN;",
      },
    ],
    sidebarOpen: true,
  });
  vi.spyOn(ipc, "saveWorkspace").mockResolvedValue();
  vi.spyOn(ipc, "onAppCloseRequested").mockResolvedValue(() => {});
  vi.spyOn(ipc, "onCloseTabRequested").mockResolvedValue(() => {});
  vi.spyOn(ipc, "connectProfile").mockResolvedValue({
    connectionId: "live",
    profileId: "local",
    name: "Local",
    engine: "postgres",
    readOnly: false,
  });
  vi.spyOn(ipc, "introspectSchema").mockResolvedValue(multiSchemaTree);
  vi.spyOn(ipc, "getSqlActivity").mockResolvedValue({
    openTransactionSessionIds: [],
    runningSqlSessionIds: [],
  });
  const closeSession = vi.spyOn(ipc, "closeSqlSession").mockResolvedValue();
  const resetSession = vi.spyOn(ipc, "resetSqlSession").mockResolvedValue();
  const executeCursor = vi.spyOn(ipc, "executeSqlCursor").mockResolvedValue({
    results: [
      {
        resultId: null,
        statement: "BEGIN",
        columns: [],
        rows: [],
        rowsAffected: 0,
        truncated: false,
        rowLimit: 1000,
        elapsedMs: 1,
        error: null,
      },
    ],
    inTransaction: true,
    totalElapsedMs: 1,
    stoppedOnError: false,
  });
  const executeScript = vi.spyOn(ipc, "executeSqlScript").mockResolvedValue({
    results: [
      {
        resultId: null,
        statement: "ROLLBACK",
        columns: [],
        rows: [],
        rowsAffected: 0,
        truncated: false,
        rowLimit: 1000,
        elapsedMs: 1,
        error: null,
      },
    ],
    inTransaction: false,
    totalElapsedMs: 1,
    stoppedOnError: false,
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);

  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "Reconnect" }));
  const textbox = await screen.findByRole("textbox", { name: "SQL query" });

  // Run BEGIN; -> IN TRANSACTION badge + Commit / Rollback controls appear
  fireEvent.keyDown(textbox, { key: "Enter", metaKey: true });
  expect(executeCursor).toHaveBeenCalled();
  expect(await screen.findByText("IN TRANSACTION")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Commit" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Rollback" })).toBeTruthy();

  // Clicking Rollback runs ROLLBACK and clears IN TRANSACTION; re-open transaction to test Reset & close guard
  fireEvent.click(screen.getByRole("button", { name: "Rollback" }));
  await waitFor(() =>
    expect(executeScript).toHaveBeenCalledWith(
      "live",
      "tx-tab",
      expect.any(String),
      "ROLLBACK",
      1000,
    ),
  );
  await waitFor(() => expect(screen.queryByText("IN TRANSACTION")).toBeNull());

  // Re-enter transaction and verify Reset Session
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(await screen.findByText("IN TRANSACTION")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Reset Session" }));
  await waitFor(() =>
    expect(resetSession).toHaveBeenCalledWith("live", "tx-tab"),
  );
  await waitFor(() => expect(screen.queryByText("IN TRANSACTION")).toBeNull());

  // Re-enter transaction and attempt tab close: declined confirm keeps tab open, accepted confirm closes session
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(await screen.findByText("IN TRANSACTION")).toBeTruthy();

  fireEvent.click(
    screen.getByRole("button", { name: "Close Transaction query" }),
  );
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
  expect(useWorkspaceStore.getState().tabs["tx-tab"]).toBeTruthy();
  expect(closeSession).not.toHaveBeenCalled();

  confirm.mockReturnValue(true);
  fireEvent.click(
    screen.getByRole("button", { name: "Close Transaction query" }),
  );
  await waitFor(() =>
    expect(closeSession).toHaveBeenCalledWith("tx-tab"),
  );
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs["tx-tab"]).toBeUndefined(),
  );
});

it("renders multi-result sub-tabs, 1,000-row truncation banner, buffered cell inspection, and buffered result export without re-executing SQL", async () => {
  const batchFirstRun: ExecutionBatchResult = {
    results: [
      {
        resultId: "res-1",
        statement: "SELECT id, payload FROM events",
        columns: ["id", "payload"],
        rows: [
          [
            { kind: "int", value: "9007199254740993" },
            text("truncated preview…", true),
          ],
        ],
        rowsAffected: null,
        truncated: true,
        rowLimit: 1000,
        elapsedMs: 12,
        error: null,
      },
      {
        resultId: "res-2",
        statement: "SELECT count(*) AS total FROM users",
        columns: ["total"],
        rows: [[{ kind: "int", value: "42" }]],
        rowsAffected: null,
        truncated: false,
        rowLimit: 1000,
        elapsedMs: 3,
        error: null,
      },
    ],
    inTransaction: false,
    totalElapsedMs: 15,
    stoppedOnError: false,
  };

  const executeScript = vi
    .spyOn(ipc, "executeSqlScript")
    .mockResolvedValue(batchFirstRun);
  const executeCursor = vi.spyOn(ipc, "executeSqlCursor");
  const fetchBufferedCell = vi
    .spyOn(ipc, "fetchBufferedCell")
    .mockResolvedValue(text("full untruncated 20KB payload"));
  const exportSqlResult = vi.spyOn(ipc, "exportSqlResult").mockResolvedValue({
    rowsExported: 1,
    bytesWritten: 64,
    destPath: "/tmp/result.csv",
    elapsedMs: 2,
  });

  useWorkspaceStore.getState().openTab(baseSqlTab);
  render(<SqlEditorTab tab={baseSqlTab} />);

  fireEvent.click(screen.getByRole("button", { name: "Run Script" }));
  await waitFor(() => expect(executeScript).toHaveBeenCalledTimes(1));

  // Sub-tabs: Result 1, Result 2, Messages
  expect(await screen.findByRole("tab", { name: "Result 1" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Result 2" })).toBeTruthy();
  expect(screen.getByRole("tab", { name: "Messages" })).toBeTruthy();

  // Result 1 lossless BIGINT + 1,000-row truncation banner
  expect(screen.getByText("9007199254740993")).toBeTruthy();
  expect(screen.getByText(/1,000/)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Fetch up to 10,000" }),
  ).toBeTruthy();

  // Inspect truncated cell via fetchBufferedCell — never re-executes SQL
  fireEvent.click(
    screen.getByRole("button", { name: "Inspect truncated value" }),
  );
  expect(
    await screen.findByText("full untruncated 20KB payload"),
  ).toBeTruthy();
  expect(fetchBufferedCell).toHaveBeenCalledWith("sql-tab-1", "res-1", 0, 1);
  expect(executeScript).toHaveBeenCalledTimes(1);
  expect(executeCursor).not.toHaveBeenCalled();
  fireEvent.click(
    within(screen.getByRole("dialog", { name: "Cell value" })).getByRole(
      "button",
      { name: "Close" },
    ),
  );

  // Export buffered result via exportSqlResult — never re-executes SQL
  fireEvent.click(screen.getByRole("button", { name: "Export" }));
  const exportDialog = await screen.findByRole("dialog", {
    name: "Export result",
  });
  fireEvent.click(
    within(exportDialog).getByRole("button", {
      name: "Choose destination & export",
    }),
  );
  await waitFor(() =>
    expect(exportSqlResult).toHaveBeenCalledWith(
      "sql-tab-1",
      "res-1",
      "csv",
      "query_result",
      "/tmp/result.csv",
    ),
  );
  expect(await screen.findByText("Saved to /tmp/result.csv")).toBeTruthy();
  expect(executeScript).toHaveBeenCalledTimes(1);
  fireEvent.click(
    within(exportDialog).getByRole("button", { name: "Close" }),
  );

  // Switch to Result 2 and Messages sub-tabs
  fireEvent.click(screen.getByRole("tab", { name: "Result 2" }));
  expect(await screen.findByText("42")).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: "Messages" }));
  expect(
    await screen.findByText(/SELECT id, payload FROM events/),
  ).toBeTruthy();
  expect(
    screen.getByText(/SELECT count\(\*\) AS total FROM users/),
  ).toBeTruthy();

  // Switch back to Result 1 and click "Fetch up to 10,000" -> re-runs script with rowLimit 10_000
  fireEvent.click(screen.getByRole("tab", { name: "Result 1" }));
  executeScript.mockResolvedValueOnce({
    ...batchFirstRun,
    results: [
      { ...batchFirstRun.results[0], truncated: false, rowLimit: 10_000 },
      batchFirstRun.results[1],
    ],
  });
  fireEvent.click(
    screen.getByRole("button", { name: "Fetch up to 10,000" }),
  );
  await waitFor(() =>
    expect(executeScript).toHaveBeenLastCalledWith(
      "live",
      "sql-tab-1",
      expect.any(String),
      "SELECT 1;\nSELECT 2;",
      10_000,
    ),
  );
});

it("highlights SQL error lines, debounces scratchpad persistence, saves queries, and mounts via SplitWorkspace", async () => {
  vi.spyOn(ipc, "saveWorkspace").mockResolvedValue();
  const saveQuery = vi.spyOn(ipc, "saveQuery").mockImplementation(async (q) => ({
    ...q,
    id: q.id || "saved-1",
    updatedAt: "2026-12-05T00:00:00Z",
  }));
  vi.spyOn(ipc, "executeSqlCursor").mockResolvedValue({
    results: [
      {
        resultId: null,
        statement: "SELECT 1;\nSELEC broken;",
        columns: [],
        rows: [],
        rowsAffected: null,
        truncated: false,
        rowLimit: 1000,
        elapsedMs: 2,
        error: {
          kind: "sql",
          data: { message: 'syntax error at or near "SELEC"', line: 2, column: 1 },
        },
      },
    ],
    inTransaction: false,
    totalElapsedMs: 2,
    stoppedOnError: true,
  });

  useWorkspaceStore.getState().openTab(baseSqlTab);
  const props = {
    onReconnect: vi.fn(),
    onCloseTab: vi.fn(),
    onNewQuery: vi.fn(),
  };
  const { container, rerender } = render(<SplitWorkspace {...props} />);

  const textbox = await screen.findByRole("textbox", { name: "SQL query" });
  const view = EditorView.findFromDOM(textbox)!;

  // Edit SQL -> debounced scratchpad update writes into useWorkspaceStore
  act(() => {
    view.dispatch({
      changes: {
        from: 0,
        to: view.state.doc.length,
        insert: "SELECT 1;\nSELEC broken;",
      },
    });
  });
  await waitFor(() =>
    expect(
      (useWorkspaceStore.getState().tabs[baseSqlTab.id] as SqlTab).sql,
    ).toBe("SELECT 1;\nSELEC broken;"),
  );

  // Execute failing SQL -> highlights line 2 with .cm-error-line and displays message
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(
    await screen.findByText(/syntax error at or near "SELEC"/),
  ).toBeTruthy();
  const errorLine = container.querySelector(".cm-error-line");
  expect(errorLine?.getAttribute("data-error-line")).toBe("2");

  // Save query modal -> persists via ipc.saveQuery and updates tab title
  fireEvent.click(screen.getByRole("button", { name: "Save Query" }));
  const modal = await screen.findByRole("dialog", { name: "Save query" });
  fireEvent.change(within(modal).getByLabelText("Title"), {
    target: { value: "Broken check" },
  });
  fireEvent.click(within(modal).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(saveQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Broken check",
        sql: "SELECT 1;\nSELEC broken;",
        connectionId: "local",
      }),
    ),
  );
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs[baseSqlTab.id].title).toBe(
      "Broken check",
    ),
  );

  // Preserves custom WorkspaceSlots.sql override when supplied
  rerender(
    <SplitWorkspace {...props} slots={{ sql: () => <p>Custom SQL slot</p> }} />,
  );
  expect(screen.getByText("Custom SQL slot")).toBeTruthy();
});

it("closes the prior session, cancels in-flight SQL, and clears inTransaction when switching connectionId in place", async () => {
  useConnectionsStore.setState({
    profiles: [profile],
    savedQueries: [],
    openConnections: {
      live: {
        connectionId: "live",
        profileId: "local",
        name: "Local",
        engine: "postgres",
        readOnly: false,
      },
      replica: {
        connectionId: "replica",
        profileId: "local",
        name: "Replica",
        engine: "mysql",
        readOnly: true,
      },
    },
    schemaCache: { live: multiSchemaTree },
    activeConnectionId: "live",
    keychainAvailable: false,
  });

  const closeSqlSession = vi.spyOn(ipc, "closeSqlSession").mockResolvedValue();
  const cancelSqlExecution = vi
    .spyOn(ipc, "cancelSqlExecution")
    .mockResolvedValue();
  const executeScript = vi
    .spyOn(ipc, "executeSqlScript")
    .mockImplementation(() => new Promise(() => {}));
  const executeCursor = vi
    .spyOn(ipc, "executeSqlCursor")
    .mockResolvedValueOnce({
      results: [
        {
          resultId: "old-buffer",
          statement: "SELECT 'from_live'",
          columns: ["origin"],
          rows: [[text("from_live")]],
          rowsAffected: null,
          truncated: false,
          rowLimit: 1000,
          elapsedMs: 2,
          error: null,
        },
      ],
      inTransaction: true,
      totalElapsedMs: 2,
      stoppedOnError: false,
    })
    .mockResolvedValueOnce({
      results: [
        {
          resultId: null,
          statement: "DELETE FROM users",
          columns: [],
          rows: [],
          rowsAffected: null,
          truncated: false,
          rowLimit: 1000,
          elapsedMs: 1,
          error: { kind: "readOnlyBlocked" },
        },
      ],
      inTransaction: false,
      totalElapsedMs: 1,
      stoppedOnError: true,
    });

  useWorkspaceStore.getState().openTab(baseSqlTab);
  render(<SqlEditorTab tab={baseSqlTab} />);

  // Enter transaction and render buffered result on "live"
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(await screen.findByText("from_live")).toBeTruthy();
  expect(screen.getByText("IN TRANSACTION")).toBeTruthy();
  expect(
    (useWorkspaceStore.getState().tabs[baseSqlTab.id] as SqlTab).inTransaction,
  ).toBe(true);

  // Start an in-flight script on "live", then switch connectionId in place via workspace store
  fireEvent.click(screen.getByRole("button", { name: "Run Script" }));
  await waitFor(() => expect(executeScript).toHaveBeenCalledTimes(1));
  const inFlightExecId = executeScript.mock.calls[0][2];

  act(() => {
    useWorkspaceStore
      .getState()
      .updateTab(baseSqlTab.id, { connectionId: "replica" });
  });

  await waitFor(() => expect(screen.queryByText("from_live")).toBeNull());
  expect(cancelSqlExecution).toHaveBeenCalledWith("sql-tab-1", inFlightExecId);
  expect(closeSqlSession).toHaveBeenCalledWith("sql-tab-1");
  expect(screen.queryByText("IN TRANSACTION")).toBeNull();
  expect(
    (useWorkspaceStore.getState().tabs[baseSqlTab.id] as SqlTab).inTransaction,
  ).toBe(false);
  expect(screen.getByText("Read-only")).toBeTruthy();
  expect(screen.getByText("mysql")).toBeTruthy();

  // Execute blocked write -> shows human-readable read-only message instead of raw enum tag
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(executeCursor).toHaveBeenCalledTimes(2);
  expect(await screen.findByText(/Connection is read-only/i)).toBeTruthy();
});

it("preserves rendered results, active running queries, and unmounted inTransaction updates across tab switches", async () => {
  let resolveSecondRun!: (batch: ExecutionBatchResult) => void;
  let resolveThirdRun!: (batch: ExecutionBatchResult) => void;

  const executeCursor = vi
    .spyOn(ipc, "executeSqlCursor")
    .mockResolvedValueOnce({
      results: [
        {
          resultId: "r-keep",
          statement: "SELECT 'persisted_across_tabs'",
          columns: ["greeting"],
          rows: [[text("persisted_across_tabs")]],
          rowsAffected: null,
          truncated: false,
          rowLimit: 1000,
          elapsedMs: 3,
          error: null,
        },
      ],
      inTransaction: false,
      totalElapsedMs: 3,
      stoppedOnError: false,
    })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecondRun = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveThirdRun = resolve;
        }),
    );
  const cancelExecution = vi
    .spyOn(ipc, "cancelSqlExecution")
    .mockResolvedValue();

  useWorkspaceStore.getState().openTab(baseSqlTab);
  useWorkspaceStore.getState().openTab({
    id: "other-table",
    title: "users",
    type: "table",
    table: "users",
    profileId: "local",
    connectionId: "live",
    disconnected: false,
  });
  const paneId = useWorkspaceStore.getState().activePaneId;
  useWorkspaceStore.getState().setActiveTab(paneId, baseSqlTab.id);

  render(
    <SplitWorkspace
      slots={{ table: () => <p>Users table placeholder</p> }}
      onReconnect={vi.fn()}
      onCloseTab={vi.fn()}
      onNewQuery={vi.fn()}
    />,
  );

  // 1. Run query, switch to table tab (unmounts SqlEditorTab), switch back -> result still rendered without re-running
  fireEvent.click(await screen.findByRole("button", { name: "Run" }));
  expect(await screen.findByText("persisted_across_tabs")).toBeTruthy();
  expect(executeCursor).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("tab", { name: /users/ }));
  expect(await screen.findByText("Users table placeholder")).toBeTruthy();
  expect(screen.queryByText("persisted_across_tabs")).toBeNull();

  fireEvent.click(screen.getByRole("tab", { name: /Untitled query/ }));
  expect(await screen.findByText("persisted_across_tabs")).toBeTruthy();
  expect(executeCursor).toHaveBeenCalledTimes(1);

  // 2. Start slow query, switch away and back while still running -> Cancel button still cancels active execId
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  await waitFor(() => expect(executeCursor).toHaveBeenCalledTimes(2));
  const secondExecId = executeCursor.mock.calls[1][2];

  fireEvent.click(screen.getByRole("tab", { name: /users/ }));
  expect(await screen.findByText("Users table placeholder")).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: /Untitled query/ }));
  const cancelBtn = await screen.findByRole("button", { name: "Cancel" });
  fireEvent.click(cancelBtn);
  expect(cancelExecution).toHaveBeenCalledWith("sql-tab-1", secondExecId);

  await act(async () => {
    resolveSecondRun({
      results: [],
      inTransaction: false,
      totalElapsedMs: 10,
      stoppedOnError: false,
    });
  });

  // 3. Start BEGIN; query, switch away so SqlEditorTab is unmounted when promise resolves -> store still records inTransaction: true
  fireEvent.click(await screen.findByRole("button", { name: "Run" }));
  await waitFor(() => expect(executeCursor).toHaveBeenCalledTimes(3));

  fireEvent.click(screen.getByRole("tab", { name: /users/ }));
  expect(await screen.findByText("Users table placeholder")).toBeTruthy();

  await act(async () => {
    resolveThirdRun({
      results: [
        {
          resultId: null,
          statement: "BEGIN",
          columns: [],
          rows: [],
          rowsAffected: 0,
          truncated: false,
          rowLimit: 1000,
          elapsedMs: 1,
          error: null,
        },
      ],
      inTransaction: true,
      totalElapsedMs: 1,
      stoppedOnError: false,
    });
  });

  expect(
    (useWorkspaceStore.getState().tabs[baseSqlTab.id] as SqlTab).inTransaction,
  ).toBe(true);

  fireEvent.click(screen.getByRole("tab", { name: /Untitled query/ }));
  expect(await screen.findByText("IN TRANSACTION")).toBeTruthy();
});

it("scopes Escape cancellation to the focused split pane and lets Escape dismiss autocomplete first", async () => {
  const executeCursor = vi
    .spyOn(ipc, "executeSqlCursor")
    .mockImplementation(() => new Promise(() => {}));
  const cancelExecution = vi
    .spyOn(ipc, "cancelSqlExecution")
    .mockResolvedValue();

  const leftTab: SqlTab = {
    ...baseSqlTab,
    id: "sql-left",
    title: "Left query",
    sql: "SELECT ",
  };
  const rightTab: SqlTab = {
    ...baseSqlTab,
    id: "sql-right",
    title: "Right query",
    sql: "SELECT users",
  };

  useWorkspaceStore.getState().openTab(leftTab, "main");
  const rightPaneId = useWorkspaceStore
    .getState()
    .splitPane("main", "horizontal")!;
  useWorkspaceStore.getState().openTab(rightTab, rightPaneId);

  render(
    <SplitWorkspace
      onReconnect={vi.fn()}
      onCloseTab={vi.fn()}
      onNewQuery={vi.fn()}
    />,
  );

  const leftRegion = screen.getByRole("region", {
    name: "Left query SQL editor",
  });
  const rightRegion = screen.getByRole("region", {
    name: "Right query SQL editor",
  });

  fireEvent.click(within(leftRegion).getByRole("button", { name: "Run" }));
  fireEvent.click(within(rightRegion).getByRole("button", { name: "Run" }));
  await waitFor(() => expect(executeCursor).toHaveBeenCalledTimes(2));

  const rightExecId = executeCursor.mock.calls.find(
    (call) => call[1] === "sql-right",
  )![2];

  // Make left pane active in workspace store while user interacts with right editor
  act(() => {
    useWorkspaceStore.getState().setActivePane("main");
  });

  const rightTextbox = within(rightRegion).getByRole("textbox", {
    name: "SQL query",
  });
  const rightView = EditorView.findFromDOM(rightTextbox)!;
  act(() => {
    rightView.dispatch({ selection: { anchor: rightView.state.doc.length } });
    startCompletion(rightView);
  });
  await waitFor(() =>
    expect(completionStatus(rightView.state)).toBe("active"),
  );

  // First Escape closes autocomplete without cancelling either running query
  fireEvent.keyDown(rightTextbox, { key: "Escape" });
  await waitFor(() => expect(completionStatus(rightView.state)).toBeNull());
  expect(cancelExecution).not.toHaveBeenCalled();

  // Second Escape inside right editor cancels ONLY sql-right, leaving activePane ("sql-left") untouched
  fireEvent.keyDown(rightTextbox, { key: "Escape" });
  await waitFor(() =>
    expect(cancelExecution).toHaveBeenCalledWith("sql-right", rightExecId),
  );
  expect(cancelExecution).toHaveBeenCalledTimes(1);
});

it("preserves global saved query scope on re-save and reuses savedQueryId after scratchpad remount", async () => {
  vi.spyOn(ipc, "listSavedQueries").mockResolvedValue([
    {
      id: "global-1",
      title: "Global KPIs",
      sql: "SELECT 1;",
      connectionId: null,
      updatedAt: "2026-12-05T00:00:00Z",
    },
  ]);
  const saveQuery = vi
    .spyOn(ipc, "saveQuery")
    .mockImplementation(async (query) => ({
      ...query,
      id: query.id || "scratch-saved-42",
      updatedAt: "2026-12-05T01:00:00Z",
    }));

  const liveConn = useConnectionsStore.getState().openConnections.live;
  openSavedQuery(
    {
      id: "global-1",
      title: "Global KPIs",
      sql: "SELECT 1;",
      connectionId: null,
      updatedAt: "2026-12-05T00:00:00Z",
    },
    liveConn,
  );
  useWorkspaceStore.getState().openTab({
    ...baseSqlTab,
    id: "scratch-tab",
    title: "Untitled query",
    sql: "SELECT 42;",
  });
  useWorkspaceStore.getState().openTab({
    id: "dummy-table",
    title: "users",
    type: "table",
    table: "users",
    profileId: "local",
    connectionId: "live",
    disconnected: false,
  });

  const paneId = useWorkspaceStore.getState().activePaneId;
  const globalTabId = Object.keys(useWorkspaceStore.getState().tabs).find((k) =>
    k.startsWith("query:global-1:"),
  )!;
  useWorkspaceStore.getState().setActiveTab(paneId, globalTabId);

  render(
    <SplitWorkspace
      slots={{ table: () => <p>Table view</p> }}
      onReconnect={vi.fn()}
      onCloseTab={vi.fn()}
      onNewQuery={vi.fn()}
    />,
  );

  // 1. Re-saving global query while connected to "local" keeps Scope = "all" (connectionId: null)
  fireEvent.click(await screen.findByRole("button", { name: "Save Query" }));
  const globalModal = await screen.findByRole("dialog", { name: "Save query" });
  await waitFor(() =>
    expect(within(globalModal).getByLabelText("Scope").textContent).toContain(
      "All connections",
    ),
  );
  fireEvent.click(within(globalModal).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(saveQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "global-1",
        title: "Global KPIs",
        connectionId: null,
      }),
    ),
  );

  // 2. Save new scratchpad query -> switch tabs (unmount) -> switch back -> re-save reuses "scratch-saved-42"
  fireEvent.click(screen.getByRole("tab", { name: /Untitled query/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Save Query" }));
  const scratchModal1 = await screen.findByRole("dialog", {
    name: "Save query",
  });
  fireEvent.change(within(scratchModal1).getByLabelText("Title"), {
    target: { value: "Scratch metrics" },
  });
  fireEvent.click(within(scratchModal1).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(saveQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "",
        title: "Scratch metrics",
        connectionId: "local",
      }),
    ),
  );

  // Unmount scratch-tab by activating table tab, then remount scratch-tab
  fireEvent.click(screen.getByRole("tab", { name: /users/ }));
  expect(await screen.findByText("Table view")).toBeTruthy();

  fireEvent.click(screen.getByRole("tab", { name: /Scratch metrics/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Save Query" }));
  const scratchModal2 = await screen.findByRole("dialog", {
    name: "Save query",
  });
  fireEvent.click(within(scratchModal2).getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(saveQuery).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "scratch-saved-42",
        title: "Scratch metrics",
        connectionId: "local",
      }),
    ),
  );
});

it("ignores a late handleResetSession resolution after a newer query runs", async () => {
  let resolveReset!: () => void;
  vi.spyOn(ipc, "resetSqlSession").mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        resolveReset = resolve;
      }),
  );
  vi.spyOn(ipc, "executeSqlScript").mockResolvedValue({
    results: [
      {
        statement: "BEGIN; SELECT 42 AS answer;",
        resultId: "r-new",
        columns: ["answer"],
        rows: [[{ kind: "int", value: "42" }]],
        truncated: false,
        rowLimit: 1000,
        elapsedMs: 4,
      },
    ],
    totalElapsedMs: 4,
    stoppedOnError: false,
    inTransaction: true,
  });

  const raceTab: SqlTab = {
    id: "sql-reset-race",
    title: "Race test",
    type: "sql",
    profileId: "local",
    connectionId: "live",
    disconnected: false,
    sql: "BEGIN; SELECT 42 AS answer;",
  };
  useWorkspaceStore.getState().openTab(raceTab);
  render(<SqlEditorTab tab={raceTab} />);

  // Start Reset Session (remains pending)
  fireEvent.click(screen.getByRole("button", { name: "Reset Session" }));
  expect(ipc.resetSqlSession).toHaveBeenCalledWith("live", "sql-reset-race");

  // Run a newer query before resetSqlSession resolves
  fireEvent.click(screen.getByRole("button", { name: /^Run Script/i }));
  expect(
    await screen.findByRole("gridcell", { name: "answer: 42" }),
  ).toBeTruthy();
  expect(screen.getByText(/In transaction/i)).toBeTruthy();

  // Late reset resolution must NOT wipe the newer query's results or transaction state
  await act(async () => {
    resolveReset();
    await Promise.resolve();
  });

  expect(screen.getByRole("gridcell", { name: "answer: 42" })).toBeTruthy();
  expect(screen.getByText(/In transaction/i)).toBeTruthy();
  expect(screen.queryByText("Session reset.")).toBeNull();
  expect(
    (useWorkspaceStore.getState().tabs[raceTab.id] as SqlTab).inTransaction,
  ).toBe(true);
});

it("skips redundant workspace updateTab writes when transaction state is unchanged on read-only queries", async () => {
  vi.spyOn(ipc, "executeSqlScript").mockResolvedValue({
    results: [
      {
        statement: "SELECT 1 AS n",
        resultId: "r-ro",
        columns: ["n"],
        rows: [[{ kind: "int", value: "1" }]],
        truncated: false,
        rowLimit: 1000,
        elapsedMs: 2,
      },
    ],
    totalElapsedMs: 2,
    stoppedOnError: false,
    inTransaction: false,
  });

  const roTab: SqlTab = {
    id: "sql-ro-sync",
    title: "RO query",
    type: "sql",
    profileId: "local",
    connectionId: "live",
    sessionId: "sql-ro-sync",
    inTransaction: false,
    disconnected: false,
    sql: "SELECT 1 AS n",
  };
  useWorkspaceStore.getState().openTab(roTab);
  const updateTabSpy = vi.spyOn(useWorkspaceStore.getState(), "updateTab");

  render(<SqlEditorTab tab={roTab} />);
  fireEvent.click(screen.getByRole("button", { name: /^Run Script/i }));
  expect(await screen.findByRole("gridcell", { name: "n: 1" })).toBeTruthy();
  expect(updateTabSpy).not.toHaveBeenCalled();
});

it("resets SqlEditorTab runtime batch and transaction state when the connection switches databases in place", async () => {
  vi.spyOn(ipc, "executeSqlScript").mockResolvedValue({
    results: [
      {
        resultId: "res-db-switch",
        statement: "BEGIN; SELECT 1 AS n;",
        columns: ["n"],
        rows: [[{ kind: "int", value: "1" }]],
        truncated: false,
        rowLimit: 1000,
        elapsedMs: 3,
      },
    ],
    totalElapsedMs: 3,
    stoppedOnError: false,
    inTransaction: true,
  });

  const switchTab: SqlTab = {
    id: "sql-db-switch",
    title: "Switch query",
    type: "sql",
    profileId: "local",
    connectionId: "live",
    sessionId: "sql-db-switch",
    inTransaction: false,
    disconnected: false,
    sql: "BEGIN; SELECT 1 AS n;",
  };
  useWorkspaceStore.getState().openTab(switchTab);
  render(<SqlEditorTab tab={switchTab} />);

  fireEvent.click(screen.getByRole("button", { name: /^Run Script/i }));
  expect(await screen.findByRole("gridcell", { name: "n: 1" })).toBeTruthy();
  expect(screen.getByText("IN TRANSACTION")).toBeTruthy();

  act(() => {
    const prev = useConnectionsStore.getState().openConnections.live;
    useConnectionsStore.setState({
      openConnections: {
        ...useConnectionsStore.getState().openConnections,
        live: { ...prev, database: "dbtinker_demo" },
      },
    });
  });

  await waitFor(() => {
    expect(screen.queryByRole("gridcell", { name: "n: 1" })).toBeNull();
    expect(screen.queryByText("IN TRANSACTION")).toBeNull();
  });
});

