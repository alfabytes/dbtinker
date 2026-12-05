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
import { CompletionContext } from "@codemirror/autocomplete";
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

it("clears stale results when switching connections in place and formats readOnlyBlocked errors cleanly", async () => {
  useConnectionsStore.setState({
    profiles: [profile],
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
      inTransaction: false,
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

  const { rerender } = render(<SqlEditorTab tab={baseSqlTab} />);
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(await screen.findByText("from_live")).toBeTruthy();
  expect(executeCursor).toHaveBeenCalledTimes(1);

  // Switch connectionId in place to read-only MySQL replica -> stale buffered grid must clear
  rerender(<SqlEditorTab tab={{ ...baseSqlTab, connectionId: "replica" }} />);
  await waitFor(() => expect(screen.queryByText("from_live")).toBeNull());
  expect(screen.getByText("Read-only")).toBeTruthy();
  expect(screen.getByText("mysql")).toBeTruthy();

  // Execute blocked write -> shows human-readable read-only message instead of raw enum tag
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  expect(await screen.findByText(/Connection is read-only/i)).toBeTruthy();
});

