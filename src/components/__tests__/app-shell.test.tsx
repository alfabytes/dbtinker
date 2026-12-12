import {
  act,
  within,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  ipc,
  type AppCloseRequest,
  type ConnectionProfile,
  type SchemaTree,
} from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";
import { useConnectionsStore } from "../../state/connections";
import { useStagedEditsStore } from "../../state/staged-edits";
import { useQueryLogStore } from "../../state/query-log";
import { toast } from "../../state/toast";
import App from "../../App";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn().mockResolvedValue("/tmp/local.sqlite"),
}));
let onAppClose: (request: AppCloseRequest) => void;
let onCloseTab: () => void;
const profile: ConnectionProfile = {
  id: "local",
  name: "Local",
  engine: "postgres",
  host: "localhost",
  sslMode: "prefer",
  readOnly: false,
  saveSecret: false,
};
beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(openDialog).mockResolvedValue("/tmp/local.sqlite");
  useConnectionsStore.setState({
    profiles: [],
    savedQueries: [],
    openConnections: {},
    schemaCache: {},
    databasesCache: {},
    activeConnectionId: null,
    keychainAvailable: false,
  });
  useWorkspaceStore
    .getState()
    .restoreWorkspace({ tabs: [], sidebarOpen: true });
  useStagedEditsStore.setState({ tabs: {}, commits: {}, closingTabs: {} });
  useQueryLogStore.setState({ entries: [], open: false });
  toast.clear();
  vi.spyOn(ipc, "listProfiles").mockResolvedValue([profile]);
  vi.spyOn(ipc, "keychainStatus").mockResolvedValue({ available: false });
  vi.spyOn(ipc, "listSavedQueries").mockResolvedValue([]);
  vi.spyOn(ipc, "loadWorkspace").mockResolvedValue({
    tabs: [
      {
        id: "sql",
        type: "sql",
        title: "Scratchpad",
        profileId: "local",
        sql: "SELECT 1;",
      },
    ],
    sidebarOpen: true,
  });
  vi.spyOn(ipc, "saveWorkspace").mockResolvedValue();
  vi.spyOn(ipc, "onAppCloseRequested").mockImplementation(async (callback) => {
    onAppClose = callback;
    return () => {};
  });
  vi.spyOn(ipc, "onCloseTabRequested").mockImplementation(async (callback) => {
    onCloseTab = callback;
    return () => {};
  });
  vi.spyOn(ipc, "onQueryLog").mockResolvedValue(() => {});
  vi.spyOn(ipc, "getSqlActivity").mockResolvedValue({
    openTransactionSessionIds: [],
    runningSqlSessionIds: [],
  });
  vi.spyOn(ipc, "connectProfile").mockResolvedValue({
    connectionId: "live",
    profileId: "local",
    name: "Local",
    engine: "postgres",
    readOnly: false,
    database: "postgres",
  });
  vi.spyOn(ipc, "listDatabases").mockResolvedValue([
    "dbtinker_demo",
    "postgres",
  ]);
  vi.spyOn(ipc, "switchDatabase").mockImplementation(async (id, database) => ({
    connectionId: id,
    profileId: "local",
    name: "Local",
    engine: "postgres",
    readOnly: false,
    database,
  }));
  vi.spyOn(ipc, "introspectSchema").mockResolvedValue({
    engine: "postgres",
    schemas: [],
  });
  vi.spyOn(ipc, "closeSqlSession").mockResolvedValue();
  vi.spyOn(ipc, "confirmAppClose").mockResolvedValue();
});
afterEach(cleanup);

async function connectLocalFromStartScreen() {
  const saved = await screen.findByRole("region", {
    name: "Saved connections",
  });
  fireEvent.click(within(saved).getByRole("button", { name: "Connect Local" }));
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs.sql.connectionId).toBe("live"),
  );
}

async function openNewConnectionForm(typePattern = /PostgreSQL/i) {
  await screen.findByText("Welcome to dbtinker");
  const main = screen.getByRole("main", { name: "Start screen" });
  fireEvent.click(within(main).getByRole("button", { name: "New Connection" }));
  const picker = await screen.findByRole("dialog", {
    name: "Select Connection Type",
  });
  fireEvent.click(within(picker).getByRole("option", { name: typePattern }));
  fireEvent.click(within(picker).getByRole("button", { name: "Next" }));
  return screen.findByRole("dialog", { name: "New connection" });
}

it("shows the Start Screen without auto-connecting, then restores and binds saved tabs on connect", async () => {
  render(<App />);
  await screen.findByText("Welcome to dbtinker");
  expect(ipc.connectProfile).not.toHaveBeenCalled();
  await connectLocalFromStartScreen();
  expect(useWorkspaceStore.getState().tabs.sql).toMatchObject({
    connectionId: "live",
    disconnected: false,
  });
});

it("reconnects with the edited profile when Connect is chosen for an open database", async () => {
  vi.spyOn(ipc, "saveProfile").mockImplementation(async (value) => value);
  vi.spyOn(ipc, "disconnectProfile").mockResolvedValue();
  render(<App />);
  await connectLocalFromStartScreen();
  vi.mocked(ipc.connectProfile).mockResolvedValueOnce({
    connectionId: "updated",
    profileId: profile.id,
    name: profile.name,
    engine: profile.engine,
    readOnly: true,
  });
  fireEvent.click(screen.getByLabelText("Connection actions"));
  fireEvent.click(screen.getByRole("button", { name: "Edit connection" }));
  const dialog = await screen.findByRole("dialog", { name: "Edit connection" });
  fireEvent.change(within(dialog).getByLabelText("Database"), {
    target: { value: "other_db" },
  });
  fireEvent.click(within(dialog).getByLabelText("Read-only connection"));
  fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs.sql.connectionId).toBe("updated"),
  );
  expect(ipc.disconnectProfile).toHaveBeenCalledWith("live");
  expect(ipc.saveProfile).toHaveBeenCalledWith(
    expect.objectContaining({ database: "other_db", readOnly: true }),
    undefined,
  );
});

it("isolates restored tabs per profile so connecting Local does not show Other's tabs until Other connects", async () => {
  const secondProfile: ConnectionProfile = {
    id: "other",
    name: "Other",
    engine: "postgres",
    host: "db2.local",
    sslMode: "prefer",
    readOnly: false,
    saveSecret: false,
  };
  vi.mocked(ipc.listProfiles).mockResolvedValue([profile, secondProfile]);
  vi.mocked(ipc.loadWorkspace).mockResolvedValue({
    tabs: [
      {
        id: "sql-other",
        type: "sql",
        title: "Other query",
        profileId: "other",
        sql: "SELECT 5",
      },
    ],
    sidebarOpen: true,
  });
  vi.mocked(ipc.connectProfile)
    .mockResolvedValueOnce({
      connectionId: "live-local",
      profileId: "local",
      name: "Local",
      engine: "postgres",
      readOnly: false,
    })
    .mockResolvedValueOnce({
      connectionId: "live-other",
      profileId: "other",
      name: "Other",
      engine: "postgres",
      readOnly: false,
    });

  render(<App />);
  const saved = await screen.findByRole("region", {
    name: "Saved connections",
  });
  fireEvent.click(within(saved).getByRole("button", { name: "Connect Local" }));

  // Local workspace shows empty state (does NOT show Other's restored tab)
  expect(await screen.findByText("Open a table or start a query")).toBeTruthy();
  expect(screen.queryByRole("tab", { name: /Other query/ })).toBeNull();

  // Connecting Other binds and reveals Other's restored tab inside Other's workspace
  fireEvent.click(
    screen.getByRole("button", { name: "Open another connection" }),
  );
  const dialog = await screen.findByRole("dialog", { name: "Connections" });
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Connect Other" }),
  );
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs["sql-other"]).toMatchObject({
      profileId: "other",
      connectionId: "live-other",
      disconnected: false,
      sql: "SELECT 5",
    }),
  );
  expect(await screen.findByRole("tab", { name: /Other query/ })).toBeTruthy();
});

it("retains a supplied database password across missing SSH secrets and fingerprint approval without writing it to a profile", async () => {
  vi.spyOn(ipc, "saveProfile").mockImplementation(async (value) => value);
  vi.mocked(ipc.connectProfile)
    .mockRejectedValueOnce({
      kind: "secretRequired",
      data: { profileId: "local", missing: ["ssh_password"] },
    })
    .mockRejectedValueOnce({
      kind: "unknownSshHostKey",
      data: {
        host: "ssh.example",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprintSha256: "SHA256:verified",
      },
    });
  render(<App />);
  const dialog = await openNewConnectionForm(/PostgreSQL/i);
  fireEvent.change(within(dialog).getByLabelText("Password"), {
    target: { value: "db-secret" },
  });
  fireEvent.click(within(dialog).getByText("SSH tunnel"));
  fireEvent.click(within(dialog).getByLabelText("Use SSH tunnel"));
  fireEvent.change(within(dialog).getByLabelText("SSH host"), {
    target: { value: "ssh.example" },
  });
  fireEvent.change(within(dialog).getByLabelText("SSH username"), {
    target: { value: "alice" },
  });
  fireEvent.click(within(dialog).getByLabelText("Authentication"));
  fireEvent.click(screen.getByRole("option", { name: "Password" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
  const credentials = await screen.findByRole("dialog", {
    name: "Credentials required",
  });
  expect(dialog.closest("[hidden]")).not.toBeNull();
  fireEvent.change(within(credentials).getByLabelText("SSH password"), {
    target: { value: "ssh-secret" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  await screen.findByText("SHA256:verified");
  fireEvent.click(screen.getByRole("button", { name: "Trust once" }));
  await waitFor(() =>
    expect(ipc.connectProfile).toHaveBeenLastCalledWith(
      expect.any(String),
      { dbPassword: "db-secret", sshPassword: "ssh-secret" },
      "trust_once",
      "SHA256:verified",
    ),
  );
  expect(ipc.saveProfile).toHaveBeenCalledWith(
    expect.objectContaining({ saveSecret: false }),
    undefined,
  );
});

it("guards native tab close with backend running SQL and staged edits, then closes the SQL session and flushes", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(false);
  vi.mocked(ipc.getSqlActivity).mockResolvedValue({
    openTransactionSessionIds: [],
    runningSqlSessionIds: ["sql"],
  });
  render(<App />);
  await connectLocalFromStartScreen();
  act(() => {
    useStagedEditsStore.getState().stageInsertRow("sql", []);
  });
  act(() => onCloseTab());
  await waitFor(() => expect(window.confirm).toHaveBeenCalled());
  expect(useWorkspaceStore.getState().tabs.sql).toBeTruthy();
  expect(ipc.closeSqlSession).not.toHaveBeenCalled();
  vi.mocked(window.confirm).mockReturnValue(true);
  act(() => onCloseTab());
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs.sql).toBeUndefined(),
  );
  expect(ipc.closeSqlSession).toHaveBeenCalledWith("sql");
  await waitFor(() =>
    expect(ipc.saveWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ tabs: [] }),
    ),
  );
});

it("cancels app exit when work exists and, on consent, flushes the final snapshot before authorizing backend shutdown", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<App />);
  await screen.findByText("Welcome to dbtinker");
  act(() =>
    onAppClose({
      openTransactionSessionIds: ["sql"],
      runningSqlSessionIds: ["backend-only"],
    }),
  );
  await waitFor(() => expect(window.confirm).toHaveBeenCalled());
  expect(ipc.confirmAppClose).not.toHaveBeenCalled();
  vi.mocked(window.confirm).mockReturnValue(true);
  act(() =>
    onAppClose({
      openTransactionSessionIds: ["sql"],
      runningSqlSessionIds: ["backend-only"],
    }),
  );
  await waitFor(() =>
    expect(ipc.confirmAppClose).toHaveBeenCalledWith(
      ["sql", "backend-only"],
      expect.objectContaining({
        tabs: [
          expect.objectContaining({ sql: "SELECT 1;", disconnected: true }),
        ],
      }),
    ),
  );
  expect(ipc.closeSqlSession).toHaveBeenCalledWith("sql");
  expect(
    vi.mocked(ipc.saveWorkspace).mock.invocationCallOrder.at(-1)!,
  ).toBeLessThan(vi.mocked(ipc.confirmAppClose).mock.invocationCallOrder[0]);
});

it("connects SQLite through the native file picker without asking for a password", async () => {
  vi.spyOn(ipc, "saveProfile").mockImplementation(async (value) => value);
  vi.mocked(ipc.connectProfile).mockResolvedValue({
    connectionId: "sqlite",
    profileId: "new",
    name: "SQLite",
    engine: "sqlite",
    readOnly: false,
  });
  render(<App />);
  const dialog = await openNewConnectionForm(/SQLite/i);
  expect(within(dialog).queryByLabelText("Password")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Choose file" }));
  await waitFor(() =>
    expect(
      (within(dialog).getByLabelText("Database file") as HTMLInputElement)
        .value,
    ).toBe("/tmp/local.sqlite"),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
  await waitFor(() =>
    expect(ipc.saveProfile).toHaveBeenCalledWith(
      expect.objectContaining({
        engine: "sqlite",
        filePath: "/tmp/local.sqlite",
        saveSecret: false,
      }),
      undefined,
    ),
  );
  await waitFor(() =>
    expect(screen.queryByRole("main", { name: "Start screen" })).toBeNull(),
  );
  expect(ipc.connectProfile).toHaveBeenCalledWith(
    expect.any(String),
    {},
    undefined,
    undefined,
  );
});

it("confirms staged edits on quit even without any backend SQL sessions", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(false);
  render(<App />);
  await screen.findByText("Welcome to dbtinker");
  act(() => {
    useStagedEditsStore.getState().stageInsertRow("sql", []);
  });
  act(() =>
    onAppClose({ openTransactionSessionIds: [], runningSqlSessionIds: [] }),
  );
  await waitFor(() => expect(window.confirm).toHaveBeenCalledOnce());
  expect(ipc.confirmAppClose).not.toHaveBeenCalled();
});

it("keeps Ctrl+B and Ctrl+W available through DOM shortcuts", async () => {
  render(<App />);
  await connectLocalFromStartScreen();
  fireEvent.keyDown(document, { key: "b", ctrlKey: true });
  expect(
    screen.queryByRole("complementary", { name: "Schema browser" }),
  ).toBeNull();
  fireEvent.keyDown(document, { key: "w", ctrlKey: true });
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs.sql).toBeUndefined(),
  );
  expect(ipc.getSqlActivity).toHaveBeenCalledOnce();
});

it("guards disconnect using backend SQL activity and returns to Start Screen with updated Recent list", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(false);
  vi.spyOn(ipc, "disconnectProfile").mockRejectedValue({
    kind: "connection",
    data: "Transport already closed",
  });
  vi.mocked(ipc.getSqlActivity).mockResolvedValue({
    openTransactionSessionIds: [],
    runningSqlSessionIds: ["sql"],
  });
  render(<App />);
  await connectLocalFromStartScreen();
  fireEvent.click(screen.getByLabelText("Connection actions"));
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() => expect(window.confirm).toHaveBeenCalledOnce());
  expect(ipc.disconnectProfile).not.toHaveBeenCalled();
  vi.mocked(window.confirm).mockReturnValue(true);
  fireEvent.click(screen.getByLabelText("Connection actions"));
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs.sql).toBeUndefined(),
  );
  expect(useConnectionsStore.getState().openConnections.live).toBeUndefined();
  expect(await screen.findByText("Welcome to dbtinker")).toBeTruthy();
  const recent = screen.getByRole("region", { name: "Recent connections" });
  expect(within(recent).getByText("Local")).toBeTruthy();
});

it("tests a connection with explicit fingerprint approval and never saves the tested profile", async () => {
  const save = vi.spyOn(ipc, "saveProfile");
  vi.spyOn(ipc, "testConnection")
    .mockRejectedValueOnce({
      kind: "unknownSshHostKey",
      data: {
        host: "ssh.example",
        port: 22,
        keyType: "ssh-ed25519",
        fingerprintSha256: "SHA256:test-only",
      },
    })
    .mockResolvedValue();
  render(<App />);
  await openNewConnectionForm(/PostgreSQL/i);
  fireEvent.click(screen.getByText("SSH tunnel"));
  fireEvent.click(screen.getByLabelText("Use SSH tunnel"));
  fireEvent.change(screen.getByLabelText("SSH host"), {
    target: { value: "ssh.example" },
  });
  fireEvent.change(screen.getByLabelText("SSH username"), {
    target: { value: "alice" },
  });
  fireEvent.change(screen.getByLabelText("Private key"), {
    target: { value: "/tmp/id_ed25519" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Test Connection" }));
  await screen.findByText("SHA256:test-only");
  fireEvent.click(screen.getByRole("button", { name: "Trust and save" }));
  await screen.findByText("Connection successful.");
  expect(ipc.testConnection).toHaveBeenLastCalledWith(
    expect.objectContaining({
      ssh: expect.objectContaining({ host: "ssh.example" }),
    }),
    {},
    "trust_and_save",
    "SHA256:test-only",
  );
  expect(save).not.toHaveBeenCalled();
  expect(ipc.connectProfile).not.toHaveBeenCalled();
});

it("falls back to memory-only connection if the keychain disappears during save", async () => {
  vi.mocked(ipc.keychainStatus).mockResolvedValue({ available: true });
  vi.spyOn(ipc, "saveProfile")
    .mockRejectedValueOnce({ kind: "keychainUnavailable", data: "Unavailable" })
    .mockImplementation(async (value) => value);
  render(<App />);
  const dialog = await openNewConnectionForm(/PostgreSQL/i);
  fireEvent.change(within(dialog).getByLabelText("Password"), {
    target: { value: "runtime-only" },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));
  await waitFor(() =>
    expect(screen.queryByRole("main", { name: "Start screen" })).toBeNull(),
  );
  expect(ipc.saveProfile).toHaveBeenLastCalledWith(
    expect.objectContaining({ saveSecret: false }),
    undefined,
  );
  expect(ipc.connectProfile).toHaveBeenLastCalledWith(
    expect.any(String),
    { dbPassword: "runtime-only" },
    undefined,
    undefined,
  );
  expect(useConnectionsStore.getState().keychainAvailable).toBe(false);
});

it.each(["close", "closePane", "disconnect", "quit"])(
  "retains an in-flight table commit on %s intent",
  async (intent) => {
    const disconnect = vi.spyOn(ipc, "disconnectProfile").mockResolvedValue();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<App slots={{ table: () => <p>Table fixture</p> }} />);
    await connectLocalFromStartScreen();
    let resolve!: () => void;
    let pending!: Promise<boolean>;
    act(() => {
      const targetPaneId =
        intent === "closePane"
          ? useWorkspaceStore
              .getState()
              .splitPane(useWorkspaceStore.getState().activePaneId, "horizontal")!
          : undefined;
      useWorkspaceStore.getState().openTab(
        {
          id: "grid",
          title: "users",
          type: "table",
          table: "users",
          profileId: "local",
          connectionId: "live",
        },
        targetPaneId,
      );
      useStagedEditsStore.getState().stageInsertRow("grid");
      pending = useStagedEditsStore.getState().commitTab(
        "grid",
        () =>
          new Promise<void>((yes) => {
            resolve = yes;
          }),
      );
    });
    if (intent === "close") act(() => onCloseTab());
    else if (intent === "closePane") {
      const closeButtons = screen.getAllByRole("button", {
        name: "Close pane",
      });
      fireEvent.click(closeButtons[1]!);
    } else if (intent === "quit")
      act(() =>
        onAppClose({ openTransactionSessionIds: [], runningSqlSessionIds: [] }),
      );
    else {
      fireEvent.click(screen.getByLabelText("Connection actions"));
      fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    }
    expect(
      await screen.findByText(/table commit is in progress/i),
    ).toBeTruthy();
    expect(confirm).not.toHaveBeenCalled();
    expect(useWorkspaceStore.getState().tabs.grid.connectionId).toBe("live");
    if (intent === "closePane")
      expect(useWorkspaceStore.getState().layout.type).toBe("split");
    expect(useStagedEditsStore.getState().pendingCount("grid")).toBe(1);
    expect(disconnect).not.toHaveBeenCalled();
    expect(ipc.confirmAppClose).not.toHaveBeenCalled();
    await act(async () => {
      resolve();
      await pending;
    });
  },
);

it("preserves edited fields on StartScreen when editing the sole active connection fails to reconnect", async () => {
  vi.spyOn(ipc, "saveProfile").mockImplementation(async (value) => value);
  vi.spyOn(ipc, "disconnectProfile").mockResolvedValue();
  render(<App />);
  await connectLocalFromStartScreen();

  vi.mocked(ipc.connectProfile).mockRejectedValueOnce({
    kind: "connection",
    data: 'database "typo_db" does not exist',
  });

  fireEvent.click(screen.getByLabelText("Connection actions"));
  fireEvent.click(screen.getByRole("button", { name: "Edit connection" }));
  const dialog = await screen.findByRole("dialog", { name: "Edit connection" });
  fireEvent.change(within(dialog).getByLabelText("Database"), {
    target: { value: "typo_db" },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Connect" }));

  // Disconnecting transitions to StartScreen underneath while Edit connection modal stays open holding "typo_db"
  await screen.findByRole("main", { name: "Start screen" });
  const editDialog = await screen.findByRole("dialog", {
    name: "Edit connection",
  });
  expect(
    await within(editDialog).findByText('database "typo_db" does not exist'),
  ).toBeTruthy();
  expect(
    (within(editDialog).getByLabelText("Database") as HTMLInputElement).value,
  ).toBe("typo_db");
  expect(screen.getAllByRole("status")).toHaveLength(1);
});

it("normalizes blank optional fields and cleared secrets when submitting ConnectionForm", async () => {
  vi.spyOn(ipc, "testConnection").mockResolvedValue();
  render(<App />);
  const dialog = await openNewConnectionForm(/PostgreSQL/i);

  // Leave database/username blank (or whitespace), enter then clear CA cert and password
  fireEvent.change(within(dialog).getByLabelText("Database"), {
    target: { value: "   " },
  });
  fireEvent.change(within(dialog).getByLabelText("Username"), {
    target: { value: "  " },
  });
  fireEvent.change(within(dialog).getByLabelText("CA certificate"), {
    target: { value: "/tmp/ca.pem" },
  });
  fireEvent.change(within(dialog).getByLabelText("CA certificate"), {
    target: { value: "" },
  });
  fireEvent.change(within(dialog).getByLabelText("Password"), {
    target: { value: "temp-pass" },
  });
  fireEvent.change(within(dialog).getByLabelText("Password"), {
    target: { value: "" },
  });
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Test Connection" }),
  );

  await screen.findByText("Connection successful.");
  const [submittedProfile, submittedSecrets] = vi.mocked(ipc.testConnection)
    .mock.calls[0]!;
  expect(submittedProfile.database).toBeUndefined();
  expect(submittedProfile.username).toBeUndefined();
  expect(submittedProfile.caCertPath).toBeUndefined();
  expect(submittedSecrets).toEqual({});
  expect("dbPassword" in (submittedSecrets ?? {})).toBe(false);
});

it("proceeds with tab close, disconnect, and app quit even when closeSqlSession rejects", async () => {
  vi.spyOn(ipc, "closeSqlSession").mockRejectedValue({
    kind: "connection",
    data: "SSH tunnel dropped",
  });
  vi.spyOn(ipc, "disconnectProfile").mockResolvedValue();
  render(<App />);
  await connectLocalFromStartScreen();

  // Tab close still closes the tab despite closeSqlSession failure
  act(() => onCloseTab());
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs.sql).toBeUndefined(),
  );

  // Re-open a SQL tab, then verify disconnect still completes despite closeSqlSession failure
  act(() => {
    useWorkspaceStore.getState().openTab({
      id: "sql2",
      type: "sql",
      title: "Query 2",
      profileId: "local",
      connectionId: "live",
      disconnected: false,
      sql: "SELECT 2;",
    });
  });
  fireEvent.click(screen.getByLabelText("Connection actions"));
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs.sql2).toBeUndefined(),
  );
  expect(ipc.disconnectProfile).toHaveBeenCalledWith("live");

  // App quit still calls confirmAppClose despite closeSqlSession failure
  act(() =>
    onAppClose({ openTransactionSessionIds: [], runningSqlSessionIds: [] }),
  );
  await waitFor(() => expect(ipc.confirmAppClose).toHaveBeenCalledOnce());
});

it("immediately shows a query saved in SqlEditorTab inside SchemaSidebar without refreshing", async () => {
  vi.spyOn(ipc, "saveQuery").mockImplementation(async (query) => ({
    ...query,
    id: "saved-99",
  }));
  render(<App />);
  await connectLocalFromStartScreen();

  const listCallsBefore = vi.mocked(ipc.listSavedQueries).mock.calls.length;
  fireEvent.click(await screen.findByRole("button", { name: "Save Query" }));
  const modal = await screen.findByRole("dialog", { name: "Save query" });
  fireEvent.change(within(modal).getByLabelText("Title"), {
    target: { value: "Daily signups" },
  });
  fireEvent.click(within(modal).getByRole("button", { name: "Save" }));

  const sidebar = await screen.findByRole("complementary", {
    name: "Schema browser",
  });
  expect(
    await within(sidebar).findByRole("button", { name: "Daily signups" }),
  ).toBeTruthy();
  expect(vi.mocked(ipc.listSavedQueries).mock.calls.length).toBe(
    listCallsBefore,
  );
});

it("closes an empty split pane on Cmd+W without closing the sole root pane", async () => {
  render(<App />);
  await connectLocalFromStartScreen();

  // Split view buttons are hidden from the tab bar, while New query tab remains visible
  expect(screen.queryByRole("button", { name: "Split right" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Split down" })).toBeNull();
  expect(screen.getByRole("button", { name: "New query tab" })).toBeTruthy();

  // Splitting via workspace state creates an empty focused pane
  act(() => {
    useWorkspaceStore
      .getState()
      .splitPane(useWorkspaceStore.getState().activePaneId, "horizontal");
  });
  expect(useWorkspaceStore.getState().layout.type).toBe("split");
  expect(useWorkspaceStore.getState().activeTabId).toBeNull();

  // Cmd+W closes the empty split pane
  fireEvent.keyDown(document, { key: "w", metaKey: true });
  await waitFor(() =>
    expect(useWorkspaceStore.getState().layout.type).toBe("pane"),
  );

  // Closing the last tab leaves an empty sole root pane; Cmd+W must be a safe no-op
  fireEvent.keyDown(document, { key: "w", metaKey: true });
  await waitFor(() =>
    expect(useWorkspaceStore.getState().tabs.sql).toBeUndefined(),
  );
  fireEvent.keyDown(document, { key: "w", metaKey: true });
  expect(useWorkspaceStore.getState().layout.type).toBe("pane");
});

it("guards closing a split pane with dirty staged edits or open SQL transaction and proceeds when closeSqlSession fails", async () => {
  vi.spyOn(ipc, "closeSqlSession").mockRejectedValue({
    kind: "connection",
    data: "SSH tunnel dropped",
  });
  render(<App />);
  await connectLocalFromStartScreen();

  let secondPaneId = "";
  act(() => {
    secondPaneId = useWorkspaceStore
      .getState()
      .splitPane(useWorkspaceStore.getState().activePaneId, "horizontal")!;
    useWorkspaceStore.getState().openTab(
      {
        id: "dirty-table",
        type: "table",
        title: "items",
        table: "items",
        profileId: "local",
        connectionId: "live",
        disconnected: false,
      },
      secondPaneId,
    );
    useWorkspaceStore.getState().openTab(
      {
        id: "tx-sql",
        type: "sql",
        title: "Tx Query",
        profileId: "local",
        connectionId: "live",
        disconnected: false,
        sql: "BEGIN;",
        inTransaction: true,
      },
      secondPaneId,
    );
    useStagedEditsStore.getState().stageInsertRow("dirty-table", []);
  });

  const confirm = vi
    .spyOn(window, "confirm")
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true);

  const closePaneButtons = screen.getAllByRole("button", { name: "Close pane" });
  fireEvent.click(closePaneButtons[1]!);

  // Guard prompts before discarding dirty edits + open transaction
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(useWorkspaceStore.getState().layout.type).toBe("split");
  expect(useWorkspaceStore.getState().tabs["dirty-table"]).toBeDefined();

  // Confirming closes the pane even when closeSqlSession rejects
  fireEvent.click(closePaneButtons[1]!);
  await waitFor(() =>
    expect(useWorkspaceStore.getState().layout.type).toBe("pane"),
  );
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(useWorkspaceStore.getState().tabs["dirty-table"]).toBeUndefined();
  expect(useWorkspaceStore.getState().tabs["tx-sql"]).toBeUndefined();
  expect(useStagedEditsStore.getState().pendingCount("dirty-table")).toBe(0);
});

it("opens Select Connection Type modal on New Connection, advances to New connection modal with Back and Escape support", async () => {
  render(<App />);
  await screen.findByText("Welcome to dbtinker");

  const main = screen.getByRole("main", { name: "Start screen" });
  fireEvent.click(within(main).getByRole("button", { name: "New Connection" }));

  // Step 1: Select Connection Type modal appears; Cancel restores Welcome cleanly
  const typeDialog = await screen.findByRole("dialog", {
    name: "Select Connection Type",
  });
  fireEvent.click(within(typeDialog).getByRole("button", { name: "Cancel" }));
  expect(
    screen.queryByRole("dialog", { name: "Select Connection Type" }),
  ).toBeNull();
  expect(screen.getByText("Welcome to dbtinker")).toBeTruthy();

  // Re-open, select MySQL, click Next -> Step 2 opens as New connection modal while Welcome stays visible underneath
  fireEvent.click(within(main).getByRole("button", { name: "New Connection" }));
  const picker = await screen.findByRole("dialog", {
    name: "Select Connection Type",
  });
  fireEvent.click(within(picker).getByRole("option", { name: /MySQL/i }));
  fireEvent.click(within(picker).getByRole("button", { name: "Next" }));

  expect(
    screen.queryByRole("dialog", { name: "Select Connection Type" }),
  ).toBeNull();
  expect(screen.getByText("Welcome to dbtinker")).toBeTruthy();
  const formDialog = await screen.findByRole("dialog", {
    name: "New connection",
  });
  expect(within(formDialog).getByLabelText("Engine").textContent).toContain(
    "MySQL / MariaDB",
  );
  expect(
    (within(formDialog).getByLabelText("Port") as HTMLInputElement).value,
  ).toBe("3306");
  expect(within(formDialog).queryByRole("button", { name: /Delete/i })).toBeNull();

  // Back returns to Select Connection Type
  fireEvent.click(within(formDialog).getByRole("button", { name: "Back" }));
  expect(
    screen.queryByRole("dialog", { name: "New connection" }),
  ).toBeNull();
  const pickerAgain = await screen.findByRole("dialog", {
    name: "Select Connection Type",
  });

  // Choosing SQLite -> Next -> Escape dismisses Step 2 cleanly
  fireEvent.click(within(pickerAgain).getByRole("option", { name: /SQLite/i }));
  fireEvent.click(within(pickerAgain).getByRole("button", { name: "Next" }));
  const sqliteDialog = await screen.findByRole("dialog", {
    name: "New connection",
  });
  fireEvent.keyDown(sqliteDialog, { key: "Escape" });
  expect(
    screen.queryByRole("dialog", { name: "New connection" }),
  ).toBeNull();
  expect(screen.getByText("Welcome to dbtinker")).toBeTruthy();
});

it("opens Import from URL modal, prefills New connection modal with Back to URL picker, and connects without showing Delete", async () => {
  vi.spyOn(ipc, "saveProfile").mockImplementation(async (value) => value);
  render(<App />);
  await screen.findByText("Welcome to dbtinker");

  const main = screen.getByRole("main", { name: "Start screen" });
  fireEvent.click(within(main).getByRole("button", { name: "Import from URL" }));

  const urlDialog = await screen.findByRole("dialog", {
    name: "Import from URL",
  });
  fireEvent.change(within(urlDialog).getByLabelText("Connection URL"), {
    target: {
      value: "postgres://alice:url-pw@db.example:5433/metrics?sslmode=require",
    },
  });
  fireEvent.click(within(urlDialog).getByRole("button", { name: "Import" }));

  expect(screen.queryByRole("dialog", { name: "Import from URL" })).toBeNull();
  const formDialog = await screen.findByRole("dialog", {
    name: "New connection",
  });
  expect(
    (within(formDialog).getByLabelText("Host") as HTMLInputElement).value,
  ).toBe("db.example");
  expect(
    (within(formDialog).getByLabelText("Database") as HTMLInputElement).value,
  ).toBe("metrics");
  expect(
    (within(formDialog).getByLabelText("Password") as HTMLInputElement).value,
  ).toBe("url-pw");
  expect(
    within(formDialog).queryByRole("button", { name: /Delete/i }),
  ).toBeNull();

  // Back returns to Import from URL modal
  fireEvent.click(within(formDialog).getByRole("button", { name: "Back" }));
  const urlDialogAgain = await screen.findByRole("dialog", {
    name: "Import from URL",
  });
  fireEvent.change(within(urlDialogAgain).getByLabelText("Connection URL"), {
    target: {
      value: "postgres://alice:url-pw@db.example:5433/metrics?sslmode=require",
    },
  });
  fireEvent.click(within(urlDialogAgain).getByRole("button", { name: "Import" }));
  const formDialogAgain = await screen.findByRole("dialog", {
    name: "New connection",
  });

  fireEvent.click(within(formDialogAgain).getByRole("button", { name: "Connect" }));
  await waitFor(() =>
    expect(ipc.connectProfile).toHaveBeenLastCalledWith(
      expect.any(String),
      { dbPassword: "url-pw" },
      undefined,
      undefined,
    ),
  );
  expect(ipc.saveProfile).toHaveBeenCalledWith(
    expect.objectContaining({
      host: "db.example",
      port: 5433,
      database: "metrics",
      saveSecret: false,
    }),
    undefined,
  );
});

it("omits Back when editing a saved profile, cancels in-flight attempts on Escape/draft switch, and hides ConnectionModal under CommandPalette and type picker", async () => {
  let resolvePendingTest!: () => void;
  vi.spyOn(ipc, "testConnection").mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        resolvePendingTest = resolve;
      }),
  );
  render(<App />);
  await screen.findByText("Welcome to dbtinker");

  // Editing an existing saved profile opens Edit connection modal with no Back button
  const saved = screen.getByRole("region", { name: "Saved connections" });
  fireEvent.click(within(saved).getByRole("button", { name: "Edit Local" }));
  const editDialog = await screen.findByRole("dialog", {
    name: "Edit connection",
  });
  expect(within(editDialog).queryByRole("button", { name: "Back" })).toBeNull();
  fireEvent.click(within(editDialog).getByRole("button", { name: "Cancel" }));

  // Starting an unresolved Test Connection disables Back; Escape cancels it so late resolution doesn't leak onto next draft
  const newDialog = await openNewConnectionForm(/PostgreSQL/i);
  fireEvent.click(
    within(newDialog).getByRole("button", { name: "Test Connection" }),
  );
  await waitFor(() =>
    expect(
      (
        within(newDialog).getByRole("button", {
          name: "Back",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true),
  );
  fireEvent.keyDown(newDialog, { key: "Escape" });
  await act(async () => {
    resolvePendingTest();
    await Promise.resolve();
  });

  const nextDialog = await openNewConnectionForm(/PostgreSQL/i);
  expect(within(nextDialog).queryByText("Connection successful.")).toBeNull();
  fireEvent.click(within(nextDialog).getByRole("button", { name: "Cancel" }));

  // In connected workspace, Cmd+K hides Edit connection immediately, and choosing a new connection type cancels any pending attempt
  await connectLocalFromStartScreen();
  fireEvent.click(screen.getByLabelText("Connection actions"));
  fireEvent.click(screen.getByRole("button", { name: "Edit connection" }));
  const connectedEdit = await screen.findByRole("dialog", {
    name: "Edit connection",
  });
  expect(connectedEdit.closest("[hidden]")).toBeNull();

  // Start an unresolved test attempt on Edit connection
  fireEvent.click(
    within(connectedEdit).getByRole("button", { name: "Test Connection" }),
  );
  await waitFor(() =>
    expect(
      (
        within(connectedEdit).getByRole("button", {
          name: "Test Connection",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true),
  );

  // Opening CommandPalette hides the portaled ConnectionModal dialog directly so CommandPalette isn't occluded
  fireEvent.keyDown(document, { key: "k", metaKey: true });
  const palette = await screen.findByRole("dialog", { name: "Search" });
  expect(connectedEdit.hasAttribute("hidden")).toBe(true);

  fireEvent.click(within(palette).getByRole("option", { name: /New Connection/i }));
  const picker = await screen.findByRole("dialog", {
    name: "Select Connection Type",
  });
  expect(connectedEdit.hasAttribute("hidden")).toBe(true);

  // Pressing Escape on Select Connection Type closes ONLY the picker and reveals Edit connection intact
  fireEvent.keyDown(picker, { key: "Escape" });
  expect(
    screen.queryByRole("dialog", { name: "Select Connection Type" }),
  ).toBeNull();
  expect(connectedEdit.hasAttribute("hidden")).toBe(false);

  // Re-open via Cmd+K -> New Connection and advance to a new draft to verify old in-flight attempt is cancelled
  fireEvent.keyDown(document, { key: "k", metaKey: true });
  const paletteAgain = await screen.findByRole("dialog", { name: "Search" });
  fireEvent.click(
    within(paletteAgain).getByRole("option", { name: /New Connection/i }),
  );
  const pickerAgain = await screen.findByRole("dialog", {
    name: "Select Connection Type",
  });
  fireEvent.click(within(pickerAgain).getByRole("button", { name: "Next" }));
  const switchedDraft = await screen.findByRole("dialog", {
    name: "New connection",
  });
  expect(
    (
      within(switchedDraft).getByRole("button", {
        name: "Back",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(false);
  await act(async () => {
    resolvePendingTest();
    await Promise.resolve();
  });
  expect(
    within(switchedDraft).queryByText("Connection successful."),
  ).toBeNull();
});

it("omits + Connect from the connected bar and opens Select Connection Type via Connection actions", async () => {
  render(<App />);
  await connectLocalFromStartScreen();

  const banner = screen.getByRole("banner");
  expect(within(banner).queryByRole("button", { name: "Connect" })).toBeNull();

  fireEvent.click(within(banner).getByLabelText("Connection actions"));
  expect(
    within(banner).getByRole("button", { name: "Manage connections…" }),
  ).toBeTruthy();

  // Clicking outside closes the popup
  fireEvent.mouseDown(document.body);
  expect(
    within(banner).queryByRole("button", { name: "Manage connections…" }),
  ).toBeNull();

  // Escape closes the popup
  fireEvent.click(within(banner).getByLabelText("Connection actions"));
  expect(
    within(banner).getByRole("button", { name: "Manage connections…" }),
  ).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(
    within(banner).queryByRole("button", { name: "Manage connections…" }),
  ).toBeNull();

  fireEvent.click(within(banner).getByLabelText("Connection actions"));
  fireEvent.click(
    within(banner).getByRole("button", { name: "Manage connections…" }),
  );
  // Selecting an action also closes the popup
  expect(
    within(banner).queryByRole("button", { name: "Manage connections…" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "New connection" }));

  const picker = await screen.findByRole("dialog", {
    name: "Select Connection Type",
  });
  fireEvent.click(within(picker).getByRole("option", { name: /SQLite/i }));
  fireEvent.click(within(picker).getByRole("button", { name: "Next" }));

  const modal = await screen.findByRole("dialog", { name: "New connection" });
  expect(within(modal).getByLabelText("Engine").textContent).toContain(
    "SQLite",
  );
});

it("switches databases from the sidebar, closes table tabs, preserves SQL tabs, and guards dirty/failed switches", async () => {
  vi.spyOn(ipc, "fetchTablePage").mockResolvedValue({
    rowKeys: [],
    columns: [],
    rows: [],
    primaryKey: [],
    foreignKeys: [],
    page: 1,
    pageSize: 100,
    totalRows: 0,
    totalRowsEstimated: false,
    editable: true,
  });
  vi.spyOn(ipc, "getObjectDefinition").mockResolvedValue({
    kind: "function",
    schema: "public",
    name: "old_fn()",
    definitionSql: "CREATE FUNCTION old_fn() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;",
  });
  vi.spyOn(ipc, "introspectSchema")
    .mockResolvedValueOnce({
      engine: "postgres",
      schemas: [
        {
          name: "public",
          tables: [
            { name: "old_tbl", kind: "table", columns: [], primaryKey: [] },
          ],
          views: [],
          functions: ["old_fn()"],
        },
      ],
    })
    .mockResolvedValue({
      engine: "postgres",
      schemas: [
        {
          name: "public",
          tables: [
            { name: "orders", kind: "table", columns: [], primaryKey: [] },
          ],
          views: [],
          functions: [],
        },
      ],
    });
  render(<App />);
  await connectLocalFromStartScreen();

  // Open both a table tab and a function definition tab alongside the restored SQL tab
  const oldTblBtn = await screen.findByRole("button", { name: "old_tbl" });
  fireEvent.click(oldTblBtn);
  await waitFor(() => expect(ipc.fetchTablePage).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "old_fn()" }));
  await waitFor(() => expect(ipc.getObjectDefinition).toHaveBeenCalled());
  const tableTab = Object.values(useWorkspaceStore.getState().tabs).find(
    (t) => t.type === "table",
  )!;
  const defTab = Object.values(useWorkspaceStore.getState().tabs).find(
    (t) => t.type === "definition",
  )!;
  act(() => {
    useWorkspaceStore.getState().updateTab("sql", {
      sessionId: "sess-1",
      inTransaction: true,
    });
    useStagedEditsStore.getState().stageInsertRow(tableTab.id);
  });

  const sidebar = screen.getByRole("complementary");

  // Commit-in-progress guard aborts switch without prompting
  act(() => {
    useStagedEditsStore.setState({
      commits: { [tableTab.id]: { pending: true, revision: 0 } },
    });
  });
  fireEvent.click(within(sidebar).getByRole("combobox", { name: "Database" }));
  fireEvent.click(screen.getByRole("option", { name: "dbtinker_demo" }));
  expect(await screen.findByText(/commit is in progress/i)).toBeTruthy();
  expect(ipc.switchDatabase).not.toHaveBeenCalled();
  act(() => {
    useStagedEditsStore.setState({ commits: {} });
  });

  // Dirty guard: cancelling confirm aborts switch
  const confirmSpy = vi.spyOn(window, "confirm").mockReturnValueOnce(false);
  fireEvent.click(within(sidebar).getByRole("combobox", { name: "Database" }));
  fireEvent.click(screen.getByRole("option", { name: "dbtinker_demo" }));
  await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(
      within(sidebar)
        .getByRole("combobox", { name: "Database" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  expect(ipc.switchDatabase).not.toHaveBeenCalled();
  expect(useWorkspaceStore.getState().tabs[tableTab.id]).toBeTruthy();
  expect(useWorkspaceStore.getState().tabs[defTab.id]).toBeTruthy();

  // Failed switch leaves tabs intact and reports notice
  confirmSpy.mockReturnValueOnce(true);
  vi.mocked(ipc.switchDatabase).mockRejectedValueOnce(
    new Error("database does not exist"),
  );
  fireEvent.click(within(sidebar).getByRole("combobox", { name: "Database" }));
  fireEvent.click(screen.getByRole("option", { name: "dbtinker_demo" }));
  expect(await screen.findByText("database does not exist")).toBeTruthy();
  expect(useWorkspaceStore.getState().tabs[tableTab.id]).toBeTruthy();
  expect(useWorkspaceStore.getState().tabs[defTab.id]).toBeTruthy();

  // Successful switch closes table & definition tabs, preserves SQL tab with reset session, and reloads schema
  confirmSpy.mockReturnValueOnce(true);
  fireEvent.click(within(sidebar).getByRole("combobox", { name: "Database" }));
  fireEvent.click(screen.getByRole("option", { name: "dbtinker_demo" }));
  expect(await screen.findByRole("button", { name: "orders" })).toBeTruthy();
  await waitFor(() =>
    expect(
      within(sidebar)
        .getByRole("combobox", { name: "Database" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  expect(useConnectionsStore.getState().openConnections.live.database).toBe(
    "dbtinker_demo",
  );
  expect(useWorkspaceStore.getState().tabs[tableTab.id]).toBeUndefined();
  expect(useWorkspaceStore.getState().tabs[defTab.id]).toBeUndefined();
  expect(useWorkspaceStore.getState().tabs.sql).toEqual(
    expect.objectContaining({
      type: "sql",
      connectionId: "live",
      sessionId: undefined,
      inTransaction: false,
    }),
  );
});

it("creates a database, creates a table, and drops a table closing its open tab from the connected workspace", async () => {
  vi.spyOn(ipc, "fetchTablePage").mockResolvedValue({
    rowKeys: [],
    columns: [],
    rows: [],
    primaryKey: [],
    foreignKeys: [],
    page: 1,
    pageSize: 100,
    totalRows: 0,
    totalRowsEstimated: false,
    editable: true,
  });
  vi.spyOn(ipc, "previewCreateDatabase").mockResolvedValue([
    'CREATE DATABASE "fresh_db"',
  ]);
  const createDbSpy = vi.spyOn(ipc, "createDatabase").mockResolvedValue();
  vi.spyOn(ipc, "previewCreateTable").mockResolvedValue([
    'CREATE TABLE "public"."tasks" ("id" bigint NOT NULL, PRIMARY KEY ("id"))',
  ]);
  const createTblSpy = vi.spyOn(ipc, "createTable").mockResolvedValue();
  vi.spyOn(ipc, "previewTableAction").mockResolvedValue([
    'DROP TABLE "public"."tasks"',
  ]);
  const dropTblSpy = vi.spyOn(ipc, "dropTable").mockResolvedValue();

  vi.spyOn(ipc, "introspectSchema")
    .mockResolvedValueOnce({ engine: "postgres", schemas: [] })
    .mockResolvedValueOnce({ engine: "postgres", schemas: [] })
    .mockResolvedValueOnce({
      engine: "postgres",
      schemas: [
        {
          name: "public",
          tables: [{ name: "tasks", kind: "table", columns: ["id"], primaryKey: ["id"] }],
          views: [],
          functions: [],
        },
      ],
    })
    .mockResolvedValue({ engine: "postgres", schemas: [] });

  render(<App />);
  await connectLocalFromStartScreen();

  // 1. Create database via sidebar '+' button and auto-switch into it
  const sidebar = screen.getByRole("complementary");
  fireEvent.click(within(sidebar).getByRole("button", { name: "Create database" }));
  const dbDialog = await screen.findByRole("dialog", { name: "Create database" });
  fireEvent.change(within(dbDialog).getByLabelText("Database name"), {
    target: { value: "fresh_db" },
  });
  await within(dbDialog).findByText('CREATE DATABASE "fresh_db";');
  fireEvent.click(
    within(dbDialog).getByRole("button", { name: "Create Database" }),
  );
  await waitFor(() =>
    expect(createDbSpy).toHaveBeenCalledWith("live", {
      name: "fresh_db",
      encoding: null,
      charset: null,
      collation: null,
    }),
  );
  await waitFor(() =>
    expect(useConnectionsStore.getState().openConnections.live.database).toBe(
      "fresh_db",
    ),
  );

  // 2. Create table via ENTITIES '+' button -> refreshes schema and opens the new table tab
  fireEvent.click(within(sidebar).getByRole("button", { name: "Create table" }));
  const tblDialog = await screen.findByRole("dialog", { name: "Create table" });
  fireEvent.change(within(tblDialog).getByLabelText("Table name"), {
    target: { value: "tasks" },
  });
  await within(tblDialog).findByText(/CREATE TABLE "public"\."tasks"/);
  fireEvent.click(
    within(tblDialog).getByRole("button", { name: "Create Table" }),
  );
  await waitFor(() => expect(createTblSpy).toHaveBeenCalled());
  const tasksBtn = await within(sidebar).findByRole("button", { name: "tasks" });
  expect(tasksBtn.getAttribute("aria-current")).toBe("true");

  // 3. Drop table via sidebar row menu -> closes the open tasks tab
  fireEvent.click(
    within(sidebar).getByRole("button", { name: "Table actions for tasks" }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "Drop Table" }));
  const dropDialog = await screen.findByRole("dialog", {
    name: "Drop table “tasks”",
  });
  fireEvent.change(within(dropDialog).getByPlaceholderText("tasks"), {
    target: { value: "tasks" },
  });
  fireEvent.click(within(dropDialog).getByRole("button", { name: "Drop Table" }));
  await waitFor(() =>
    expect(dropTblSpy).toHaveBeenCalledWith("live", "public", "tasks"),
  );
  await waitFor(() =>
    expect(
      Object.values(useWorkspaceStore.getState().tabs).some(
        (t) => t.type === "table" && t.table === "tasks",
      ),
    ).toBe(false),
  );
});

it("animates the sidebar refresh button while refreshing and ignores overlapping clicks", async () => {
  let resolveSchema!: (value: SchemaTree) => void;
  const introspectSpy = vi
    .spyOn(ipc, "introspectSchema")
    .mockResolvedValueOnce({ engine: "postgres", schemas: [] })
    .mockImplementationOnce(
      () =>
        new Promise<SchemaTree>((resolve) => {
          resolveSchema = resolve;
        }),
    );

  render(<App />);
  fireEvent.click(await screen.findByText("Local"));
  const sidebar = await screen.findByRole("complementary", {
    name: "Schema browser",
  });
  const refreshBtn = within(sidebar).getByRole("button", {
    name: "Refresh schema",
  }) as HTMLButtonElement;
  const icon = refreshBtn.querySelector("svg")!;

  expect(refreshBtn.disabled).toBe(false);
  expect(icon.getAttribute("class") ?? "").not.toContain("animate-refresh-spin");

  fireEvent.click(refreshBtn);
  fireEvent.click(refreshBtn);
  expect(refreshBtn.disabled).toBe(true);
  expect(icon.getAttribute("class") ?? "").toContain("animate-refresh-spin");
  expect(introspectSpy).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveSchema({ engine: "postgres", schemas: [] });
  });
  await waitFor(() => expect(refreshBtn.disabled).toBe(false));
  // Still spinning briefly after fast completion thanks to minimum 1-turn spin
  expect(icon.getAttribute("class") ?? "").toContain("animate-refresh-spin");
});

it("opens multiple databases in one window, syncs sidebar on tab focus, and disconnects individually via pill close", async () => {
  const mysqlProfile: ConnectionProfile = {
    id: "mysql",
    name: "Local MySQL",
    engine: "mysql",
    host: "127.0.0.1",
    port: 3306,
    database: "shop_db",
    username: "root",
    sslMode: "prefer",
    readOnly: false,
    saveSecret: false,
    envTag: { label: "Staging", color: "#f59e0b" },
  };
  vi.mocked(ipc.listProfiles).mockResolvedValue([profile, mysqlProfile]);
  vi.spyOn(ipc, "fetchTablePage").mockResolvedValue({
    rowKeys: [],
    columns: [],
    rows: [],
    primaryKey: [],
    foreignKeys: [],
    page: 1,
    pageSize: 100,
    totalRows: 0,
    totalRowsEstimated: false,
    editable: true,
  });
  vi.mocked(ipc.connectProfile)
    .mockResolvedValueOnce({
      connectionId: "live",
      profileId: "local",
      name: "Local",
      engine: "postgres",
      database: "pg_demo",
      readOnly: false,
      envTag: profile.envTag,
    })
    .mockResolvedValueOnce({
      connectionId: "mysql-live",
      profileId: "mysql",
      name: "Local MySQL",
      engine: "mysql",
      database: "shop_db",
      readOnly: false,
      envTag: mysqlProfile.envTag,
    });
  vi.spyOn(ipc, "introspectSchema").mockImplementation(async (connId) =>
    connId === "mysql-live"
      ? {
          engine: "mysql",
          schemas: [
            {
              name: "shop_db",
              tables: [
                {
                  name: "orders",
                  kind: "table",
                  columns: ["id"],
                  primaryKey: ["id"],
                },
              ],
              views: [],
              functions: [],
            },
          ],
        }
      : {
          engine: "postgres",
          schemas: [
            {
              name: "public",
              tables: [
                {
                  name: "users",
                  kind: "table",
                  columns: ["id"],
                  primaryKey: ["id"],
                },
              ],
              views: [],
              functions: [],
            },
          ],
        },
  );
  vi.spyOn(ipc, "listDatabases").mockImplementation(async (connId) =>
    connId === "mysql-live" ? ["shop_db"] : ["pg_demo"],
  );
  const disconnectSpy = vi.spyOn(ipc, "disconnectProfile").mockResolvedValue();

  render(<App />);
  await connectLocalFromStartScreen();
  const sidebar = await screen.findByRole("complementary", {
    name: "Schema browser",
  });
  fireEvent.click(await within(sidebar).findByRole("button", { name: "users" }));

  // Open Home from the top of the left ConnectionRail without disconnecting Local PG
  const rail = screen.getByRole("navigation", { name: "Open connections" });
  expect(within(rail).getByText("L")).toBeTruthy();
  fireEvent.click(within(rail).getByRole("button", { name: "Home" }));
  expect(await screen.findByText("Welcome to dbtinker")).toBeTruthy();
  expect(
    within(rail).getByRole("button", { name: "Home" }).getAttribute("aria-pressed"),
  ).toBe("true");
  expect(
    within(screen.getByRole("region", { name: "Saved connections" })).getByText(
      "Connected",
    ),
  ).toBeTruthy();

  // Clicking the open Local tile in the rail returns directly to the live workspace
  fireEvent.click(within(rail).getByRole("button", { name: "Local (pg_demo)" }));
  expect(screen.queryByText("Welcome to dbtinker")).toBeNull();
  const banner = screen.getByRole("banner");
  expect(within(banner).getByText("/ pg_demo")).toBeTruthy();

  // Open Connections modal via '+' button in the left rail
  fireEvent.click(
    within(rail).getByRole("button", { name: "Open another connection" }),
  );
  const modal = await screen.findByRole("dialog", { name: "Connections" });
  expect(within(modal).getByText("Active")).toBeTruthy();
  expect(
    within(modal).getByRole("button", { name: "Disconnect Local" }),
  ).toBeTruthy();
  expect(within(modal).getByRole("button", { name: "Edit Local" })).toBeTruthy();
  expect(
    within(modal).getByRole("button", { name: "Delete Local" }),
  ).toBeTruthy();

  // Connect second database alongside the first
  const connectMysqlBtn = within(modal).getByRole("button", {
    name: "Connect Local MySQL",
  });
  expect(connectMysqlBtn.textContent).toBe("Connect");
  fireEvent.click(connectMysqlBtn);
  await waitFor(() =>
    expect(useConnectionsStore.getState().activeConnectionId).toBe(
      "mysql-live",
    ),
  );
  expect(within(rail).getByText("LM")).toBeTruthy();
  expect(within(banner).getByText("/ shop_db")).toBeTruthy();

  // Open a table from Local MySQL; tabs are isolated per profile (no Local PG tab visible)
  const liveSidebar = await screen.findByRole("complementary", {
    name: "Schema browser",
  });
  fireEvent.click(
    await within(liveSidebar).findByRole("button", { name: "orders" }),
  );
  expect(screen.getByRole("tab", { name: /orders/ })).toBeTruthy();
  expect(screen.queryByRole("tab", { name: /users/ })).toBeNull();

  // Switching to Local PG tile in rail switches workspace tabs to Local PG only
  fireEvent.click(
    within(rail).getByRole("button", { name: "Local (pg_demo)" }),
  );
  await waitFor(() =>
    expect(useConnectionsStore.getState().activeConnectionId).toBe("live"),
  );
  expect(screen.getByRole("tab", { name: /users/ })).toBeTruthy();
  expect(screen.queryByRole("tab", { name: /orders/ })).toBeNull();
  expect(
    await within(liveSidebar).findByRole("button", { name: "users" }),
  ).toBeTruthy();

  // Switching back to Local MySQL restores its remembered active tab
  fireEvent.click(
    within(rail).getByRole("button", { name: "Local MySQL (shop_db)" }),
  );
  expect(useConnectionsStore.getState().activeConnectionId).toBe("mysql-live");
  expect(
    screen.getByRole("tab", { name: /orders/ }).getAttribute("aria-selected"),
  ).toBe("true");
  expect(screen.queryByRole("tab", { name: /users/ })).toBeNull();

  // Disconnect Local MySQL via rail '×' -> closes MySQL's tabs and returns to Local PG with its tabs intact
  fireEvent.click(
    within(rail).getByRole("button", { name: "Disconnect Local MySQL" }),
  );
  await waitFor(() =>
    expect(disconnectSpy).toHaveBeenCalledWith("mysql-live"),
  );
  expect(
    useConnectionsStore.getState().openConnections["mysql-live"],
  ).toBeUndefined();
  expect(
    Object.values(useWorkspaceStore.getState().tabs).some(
      (t) => t.profileId === "mysql-local",
    ),
  ).toBe(false);
  expect(
    useConnectionsStore.getState().openConnections.live,
  ).toBeDefined();
  expect(useConnectionsStore.getState().activeConnectionId).toBe("live");
  expect(screen.getByRole("tab", { name: /users/ })).toBeTruthy();
});

it("shows CREATE Statement modal and pre-selected Export modal from sidebar right-click menu", async () => {
  vi.spyOn(ipc, "getTableStructure").mockResolvedValue({
    schema: "public",
    name: "users",
    kind: "table",
    columns: [],
    indexes: [],
    foreignKeys: [],
    checkConstraints: [],
    ddl: 'CREATE TABLE "public"."users" ("id" bigint PRIMARY KEY);',
  });
  vi.spyOn(ipc, "introspectSchema").mockResolvedValue({
    engine: "postgres",
    schemas: [
      {
        name: "public",
        tables: [
          { name: "users", kind: "table", columns: ["id"], primaryKey: ["id"] },
        ],
        views: [],
        functions: [],
      },
    ],
  });

  render(<App />);
  await connectLocalFromStartScreen();
  const sidebar = await screen.findByRole("complementary", {
    name: "Schema browser",
  });
  const usersBtn = await within(sidebar).findByRole("button", { name: "users" });

  // Right-click -> Show CREATE Statement -> Open in SQL Tab
  fireEvent.contextMenu(usersBtn, { clientX: 60, clientY: 120 });
  fireEvent.click(
    screen.getByRole("menuitem", { name: "Show CREATE Statement" }),
  );
  const ddlModal = await screen.findByRole("dialog", {
    name: "CREATE Statement · public.users",
  });
  expect(
    await within(ddlModal).findByText(
      'CREATE TABLE "public"."users" ("id" bigint PRIMARY KEY);',
    ),
  ).toBeTruthy();
  fireEvent.click(within(ddlModal).getByRole("button", { name: "Close" }));
  expect(
    screen.queryByRole("dialog", { name: "CREATE Statement · public.users" }),
  ).toBeNull();

  // Right-click -> Export -> SQL opens ExportModal pre-selected to SQL INSERT + Full table
  fireEvent.contextMenu(usersBtn, { clientX: 60, clientY: 120 });
  fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "Export" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "SQL" }));
  const exportDialog = await screen.findByRole("dialog", {
    name: "Export table",
  });
  expect(within(exportDialog).getByLabelText("Format").textContent).toContain(
    "SQL INSERT",
  );
  expect(within(exportDialog).getByLabelText("Scope").textContent).toContain(
    "Full table",
  );
});
