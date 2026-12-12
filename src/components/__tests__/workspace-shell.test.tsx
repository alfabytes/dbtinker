import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionModal } from "../ConnectionModal/ConnectionModal";
import { SshHostKeyModal } from "../ConnectionModal/SshHostKeyModal";
import { SchemaSidebar } from "../SchemaSidebar/SchemaSidebar";
import { SplitWorkspace } from "../SplitWorkspace/SplitWorkspace";
import { CommandPalette } from "../CommandPalette/CommandPalette";
import { useConnectionsStore } from "../../state/connections";
import { useWorkspaceStore } from "../../state/workspace";
import type { ConnectionProfile, SchemaTree } from "../../lib/ipc";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn().mockResolvedValue("/tmp/local.sqlite"),
}));
const profile: ConnectionProfile = {
  id: "local",
  name: "Local",
  engine: "postgres",
  host: "localhost",
  port: 5432,
  sslMode: "prefer",
  readOnly: false,
  saveSecret: false,
  envTag: { label: "Dev", color: "#34a873" },
};
const connection = {
  connectionId: "live",
  profileId: "local",
  name: "Local",
  engine: "postgres" as const,
  readOnly: false,
};
const schema: SchemaTree = {
  engine: "postgres",
  schemas: [
    {
      name: "public",
      tables: [{ name: "users", kind: "table", columns: [], primaryKey: [] }],
      views: [
        { name: "active_users", kind: "view", columns: [], primaryKey: [] },
      ],
      functions: ["calculate_total"],
    },
  ],
};

beforeEach(() => {
  useWorkspaceStore
    .getState()
    .restoreWorkspace({ tabs: [], sidebarOpen: true });
  useConnectionsStore.setState({
    profiles: [profile],
    openConnections: { live: connection },
    activeConnectionId: "live",
    schemaCache: { live: schema },
    databasesCache: { live: ["postgres", "dbtinker_demo"] },
  });
});
afterEach(cleanup);

it("prefills a postgres URI without offering unavailable keychain storage", () => {
  render(
    <ConnectionModal
      keychainAvailable={false}
      onSubmit={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  const sampleUri =
    "postgres://alice:secret@db.example:5440/warehouse?sslmode=require";
  const uriInput = screen.getByLabelText("Connection URI") as HTMLInputElement;
  fireEvent.change(uriInput, {
    target: { value: sampleUri },
  });
  expect(uriInput.value).toBe(sampleUri);
  expect(screen.getByRole("separator")).toBeTruthy();
  expect((screen.getByLabelText("Host") as HTMLInputElement).value).toBe(
    "db.example",
  );
  expect((screen.getByLabelText("Port") as HTMLInputElement).value).toBe(
    "5440",
  );
  expect((screen.getByLabelText("Username") as HTMLInputElement).value).toBe(
    "alice",
  );
  expect((screen.getByLabelText("Database") as HTMLInputElement).value).toBe(
    "warehouse",
  );
  expect(screen.getByLabelText("SSL mode").textContent).toContain("require");
  expect(screen.queryByLabelText("Save password in OS keychain")).toBeNull();
  expect(screen.getByText(/memory only/i)).toBeTruthy();
});

it("shows the exact SSH fingerprint and requires an explicit trust choice", () => {
  const once = vi.fn(),
    save = vi.fn(),
    cancel = vi.fn();
  render(
    <SshHostKeyModal
      host="ssh.example"
      port={22}
      keyType="ssh-ed25519"
      fingerprintSha256="SHA256:abc123"
      onTrustOnce={once}
      onTrustAndSave={save}
      onCancel={cancel}
    />,
  );
  expect(screen.getByText("SHA256:abc123")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Trust once" }));
  fireEvent.click(screen.getByRole("button", { name: "Trust and save" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(once).toHaveBeenCalledOnce();
  expect(save).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledOnce();
});

it("filters all schema objects and saved queries, opening typed tabs", () => {
  render(
    <SchemaSidebar
      connection={connection}
      schema={schema}
      savedQueries={[
        { id: "q", title: "Revenue", sql: "SELECT 1;", updatedAt: "" },
      ]}
    />,
  );
  const filter = screen.getByRole("searchbox", { name: "Filter schema" });
  fireEvent.change(filter, { target: { value: "users" } });
  expect(screen.queryByRole("button", { name: "calculate_total" })).toBeNull();
  expect(screen.getByRole("button", { name: "active_users" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "users" }));
  expect(Object.values(useWorkspaceStore.getState().tabs)).toContainEqual(
    expect.objectContaining({
      type: "table",
      table: "users",
      connectionId: "live",
    }),
  );
  fireEvent.change(filter, { target: { value: "calculate" } });
  fireEvent.click(screen.getByRole("button", { name: "calculate_total" }));
  expect(Object.values(useWorkspaceStore.getState().tabs)).toContainEqual(
    expect.objectContaining({
      type: "definition",
      kind: "function",
      name: "calculate_total",
    }),
  );
  fireEvent.change(filter, { target: { value: "rev" } });
  expect(screen.getByRole("button", { name: "Revenue" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "users" })).toBeNull();
});

it("restores disconnected panes with explicit reconnect and profile environment dots", () => {
  useWorkspaceStore
    .getState()
    .restoreWorkspace({
      tabs: [
        {
          id: "t",
          type: "table",
          title: "users",
          table: "users",
          profileId: "local",
        },
      ],
      sidebarOpen: true,
    });
  const reconnect = vi.fn();
  render(
    <SplitWorkspace
      onReconnect={reconnect}
      onCloseTab={vi.fn()}
      onNewQuery={vi.fn()}
    />,
  );
  expect(screen.getByText("Disconnected")).toBeTruthy();
  expect(
    screen.getByLabelText("Dev environment").getAttribute("style"),
  ).toContain("rgb(52, 168, 115)");
  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  expect(reconnect).toHaveBeenCalledWith("local", "t");
});

it("opens with Cmd+K, fuzzy-filters objects and actions, and executes with Enter", () => {
  const execute = vi.fn();
  render(
    <CommandPalette
      items={[
        "public.users",
        "Revenue",
        "Split Right",
        "New Query Tab",
        "Toggle Theme",
      ].map((label) => ({ id: label, label, onSelect: () => execute(label) }))}
    />,
  );
  fireEvent.keyDown(document, { key: "k", metaKey: true });
  const search = screen.getByRole("combobox", { name: "Search commands" });
  fireEvent.change(search, { target: { value: "splrt" } });
  expect(screen.getByRole("option", { name: "Split Right" })).toBeTruthy();
  expect(screen.queryByRole("option", { name: "Revenue" })).toBeNull();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(execute).toHaveBeenCalledWith("Split Right");
  expect(screen.queryByRole("combobox")).toBeNull();
});

it("shows a Close pane button only when split and invokes onClosePane", () => {
  useWorkspaceStore.getState().restoreWorkspace({ tabs: [], sidebarOpen: true });
  const onClosePane = vi.fn();
  const { rerender } = render(
    <SplitWorkspace
      onReconnect={vi.fn()}
      onCloseTab={vi.fn()}
      onClosePane={onClosePane}
      onNewQuery={vi.fn()}
    />,
  );
  expect(screen.queryByRole("button", { name: "Close pane" })).toBeNull();

  let secondId = "";
  act(() => {
    secondId = useWorkspaceStore
      .getState()
      .splitPane(useWorkspaceStore.getState().activePaneId, "horizontal")!;
  });
  rerender(
    <SplitWorkspace
      onReconnect={vi.fn()}
      onCloseTab={vi.fn()}
      onClosePane={onClosePane}
      onNewQuery={vi.fn()}
    />,
  );
  const closeButtons = screen.getAllByRole("button", { name: "Close pane" });
  expect(closeButtons).toHaveLength(2);
  fireEvent.click(closeButtons[1]!);
  expect(onClosePane).toHaveBeenCalledWith(secondId);
});

it("renders database selector for Postgres/MySQL, omits it for SQLite, and shows helpful empty states", () => {
  const onSwitch = vi.fn();
  const { rerender } = render(
    <SchemaSidebar
      connection={{ ...connection, engine: "postgres", database: "postgres" }}
      schema={{ engine: "postgres", schemas: [] }}
      databases={["postgres", "dbtinker_demo"]}
      savedQueries={[]}
      onSwitchDatabase={onSwitch}
    />,
  );
  expect(screen.getByLabelText("Database").textContent).toContain("postgres");
  expect(
    screen.getByText("No tables, views, or functions in this database."),
  ).toBeTruthy();

  fireEvent.click(screen.getByLabelText("Database"));
  fireEvent.click(screen.getByRole("option", { name: "dbtinker_demo" }));
  expect(onSwitch).toHaveBeenCalledWith("dbtinker_demo");

  rerender(
    <SchemaSidebar
      connection={{ ...connection, engine: "mysql", database: null }}
      schema={{ engine: "mysql", schemas: [] }}
      databases={["dbtinker_demo"]}
      savedQueries={[
        { id: "q1", title: "Saved report", sql: "SELECT 1;", updatedAt: "" },
      ]}
      onSwitchDatabase={onSwitch}
    />,
  );
  expect(screen.getByLabelText("Database").textContent).toContain(
    "Select database…",
  );
  expect(
    screen.getByText("Select a database above to browse objects."),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Saved report" })).toBeTruthy();

  rerender(
    <SchemaSidebar
      connection={{ ...connection, engine: "sqlite", database: null }}
      schema={{ engine: "sqlite", schemas: [] }}
      savedQueries={[]}
      onSwitchDatabase={onSwitch}
    />,
  );
  expect(screen.queryByLabelText("Database")).toBeNull();
});
