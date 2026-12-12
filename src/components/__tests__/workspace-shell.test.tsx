import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConnectionBar } from "../ConnectionBar/ConnectionBar";
import {
  ConnectionRail,
  connectionInitials,
} from "../ConnectionRail/ConnectionRail";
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
      tables: [
        {
          name: "users",
          kind: "table",
          columns: ["id", "email"],
          primaryKey: ["id"],
        },
      ],
      views: [
        {
          name: "active_users",
          kind: "view",
          columns: ["id", "email"],
          primaryKey: [],
        },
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

it("renders Beekeeper-style flat ENTITIES list, highlights active table/view/function/query, expands inline columns, and resets state on DB switch", () => {
  const multiSchema: SchemaTree = {
    engine: "postgres",
    schemas: [
      ...schema.schemas,
      {
        name: "analytics",
        tables: [{ name: "users", kind: "table", columns: [], primaryKey: [] }],
        views: [],
        functions: [],
      },
    ],
  };
  const saved = [{ id: "q", title: "Revenue", sql: "SELECT 1;", updatedAt: "" }];
  const { rerender } = render(
    <SchemaSidebar
      connection={{ ...connection, database: "postgres" }}
      schema={multiSchema}
      savedQueries={saved}
    />,
  );

  // ENTITIES header with count badge and flat folder layout (no Tables/Views/Functions sub-folders)
  expect(screen.getByText("Entities")).toBeTruthy();
  expect(screen.getByText("4")).toBeTruthy();
  expect(screen.queryByText("Tables")).toBeNull();
  expect(screen.queryByText("Views")).toBeNull();
  expect(screen.queryByText("Functions")).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Toggle columns for calculate_total" }),
  ).toBeNull();

  // Expand inline columns for public.users (has PK) and analytics.users (empty columns fallback)
  const toggleButtons = screen.getAllByRole("button", {
    name: "Toggle columns for users",
  });
  fireEvent.click(toggleButtons[0]!);
  expect(screen.getByRole("list", { name: "users columns" })).toBeTruthy();
  expect(screen.getByText("email")).toBeTruthy();
  expect(screen.getByText("PK")).toBeTruthy();
  expect(Object.keys(useWorkspaceStore.getState().tabs)).toHaveLength(0);

  fireEvent.click(toggleButtons[1]!);
  expect(screen.getByText("No columns")).toBeTruthy();

  // Collapse inline columns
  fireEvent.click(toggleButtons[0]!);
  expect(screen.queryByText("email")).toBeNull();

  // Clicking public.users opens tab and highlights ONLY public.users (not analytics.users)
  const userButtons = screen.getAllByRole("button", { name: "users" });
  const viewBtn = screen.getByRole("button", { name: "active_users" });
  const fnBtn = screen.getByRole("button", { name: "calculate_total" });
  const queryBtn = screen.getByRole("button", { name: "Revenue" });
  fireEvent.click(userButtons[0]!);
  expect(userButtons[0]!.getAttribute("aria-current")).toBe("true");
  expect(userButtons[1]!.getAttribute("aria-current")).toBeNull();
  expect(viewBtn.getAttribute("aria-current")).toBeNull();
  expect(fnBtn.getAttribute("aria-current")).toBeNull();

  // Clicking view, function, and saved query moves active highlight accurately
  fireEvent.click(viewBtn);
  expect(userButtons[0]!.getAttribute("aria-current")).toBeNull();
  expect(viewBtn.getAttribute("aria-current")).toBe("true");

  fireEvent.click(fnBtn);
  expect(viewBtn.getAttribute("aria-current")).toBeNull();
  expect(fnBtn.getAttribute("aria-current")).toBe("true");

  expect(screen.getByText("Saved queries")).toBeTruthy();
  fireEvent.click(queryBtn);
  expect(fnBtn.getAttribute("aria-current")).toBeNull();
  expect(queryBtn.getAttribute("aria-current")).toBe("true");

  // Non-matching connectionId tab does not highlight anything
  act(() => {
    useWorkspaceStore.getState().openTab({
      id: "other-conn-users",
      type: "table",
      title: "users",
      table: "users",
      objectKind: "table",
      schema: "public",
      profileId: "other",
      connectionId: "other-live",
      disconnected: false,
    });
  });
  expect(userButtons[0]!.getAttribute("aria-current")).toBeNull();

  // Opening a separate FK-filtered tab for public.users still highlights public.users
  act(() => {
    useWorkspaceStore.getState().openTab({
      id: "fk-filtered-users",
      type: "table",
      title: "users",
      table: "users",
      objectKind: "table",
      schema: "public",
      profileId: "local",
      connectionId: "live",
      disconnected: false,
    });
  });
  expect(userButtons[0]!.getAttribute("aria-current")).toBe("true");
  expect(userButtons[1]!.getAttribute("aria-current")).toBeNull();

  // Filtering reveals collapsed schema without corrupting collapse state when clicked during filter
  const publicToggle = screen.getByRole("button", { name: "public" });
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter schema" }), {
    target: { value: "calculate" },
  });
  expect(screen.getByRole("button", { name: "calculate_total" })).toBeTruthy();
  fireEvent.click(publicToggle);
  fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
  expect(screen.getByRole("button", { name: "active_users" })).toBeTruthy();

  // Filtering to a saved-query-only term hides empty ENTITIES header
  fireEvent.change(screen.getByRole("searchbox", { name: "Filter schema" }), {
    target: { value: "rev" },
  });
  expect(screen.queryByText("Entities")).toBeNull();
  expect(screen.getByRole("button", { name: "Revenue" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));

  // Collapse schema & expand table, then switch database and verify local tree state resets
  fireEvent.click(screen.getByRole("button", { name: "public" }));
  expect(screen.queryByRole("button", { name: "active_users" })).toBeNull();
  rerender(
    <SchemaSidebar
      connection={{ ...connection, database: "dbtinker_demo" }}
      schema={multiSchema}
      savedQueries={saved}
    />,
  );
  expect(screen.getByRole("button", { name: "active_users" })).toBeTruthy();
  expect(screen.queryByText("No columns")).toBeNull();
});

it("exposes Create database, Create table, and table row actions only when not read-only", () => {
  const onCreateDatabase = vi.fn();
  const onCreateTable = vi.fn();
  const onTableAction = vi.fn();

  const { rerender } = render(
    <SchemaSidebar
      connection={{ ...connection, database: "postgres", readOnly: false }}
      schema={schema}
      databases={["postgres"]}
      savedQueries={[]}
      onCreateDatabase={onCreateDatabase}
      onCreateTable={onCreateTable}
      onTableAction={onTableAction}
    />,
  );

  fireEvent.click(screen.getByRole("button", { name: "Create database" }));
  expect(onCreateDatabase).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Create table" }));
  expect(onCreateTable).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByRole("button", { name: "Table actions for users" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Rename Table…" }));
  expect(onTableAction).toHaveBeenCalledWith("rename", "public", "users");

  // Read-only disables Create buttons and hides table action menu trigger
  rerender(
    <SchemaSidebar
      connection={{ ...connection, database: "postgres", readOnly: true }}
      schema={schema}
      databases={["postgres"]}
      savedQueries={[]}
      onCreateDatabase={onCreateDatabase}
      onCreateTable={onCreateTable}
      onTableAction={onTableAction}
    />,
  );
  expect(
    (screen.getByRole("button", { name: "Create database" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    (screen.getByRole("button", { name: "Create table" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    screen.queryByRole("button", { name: "Table actions for users" }),
  ).toBeNull();
});

it("opens right-click context menu on sidebar table rows with Export submenu and full table actions", () => {
  const onTableAction = vi.fn();
  const onShowCreateStatement = vi.fn();
  const onExportTable = vi.fn();

  const { rerender } = render(
    <SchemaSidebar
      connection={{ ...connection, database: "postgres", readOnly: false }}
      schema={schema}
      databases={["postgres"]}
      savedQueries={[]}
      onTableAction={onTableAction}
      onShowCreateStatement={onShowCreateStatement}
      onExportTable={onExportTable}
    />,
  );

  const usersBtn = screen.getByRole("button", { name: "users" });

  // Right-click opens full menu -> Open in New Tab creates a distinct tab
  fireEvent.contextMenu(usersBtn, { clientX: 80, clientY: 120 });
  expect(screen.getByRole("menu", { name: "Actions for users" })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "Open Table" }));
  expect(Object.keys(useWorkspaceStore.getState().tabs)).toHaveLength(1);

  fireEvent.contextMenu(usersBtn, { clientX: 80, clientY: 120 });
  fireEvent.click(screen.getByRole("menuitem", { name: "Open in New Tab" }));
  expect(Object.keys(useWorkspaceStore.getState().tabs)).toHaveLength(2);

  // Edit Table… opens Structure view
  fireEvent.contextMenu(usersBtn, { clientX: 80, clientY: 120 });
  fireEvent.click(screen.getByRole("menuitem", { name: "Edit Table…" }));
  const baseId = JSON.stringify([connection.profileId, "table", "public", "users"]);
  expect(useWorkspaceStore.getState().tabs[baseId]).toEqual(
    expect.objectContaining({ initialView: "structure" }),
  );

  // Show CREATE Statement
  fireEvent.contextMenu(usersBtn, { clientX: 80, clientY: 120 });
  fireEvent.click(
    screen.getByRole("menuitem", { name: "Show CREATE Statement" }),
  );
  expect(onShowCreateStatement).toHaveBeenCalledWith("table", "public", "users");

  // Export submenu -> CSV / SQL
  fireEvent.contextMenu(usersBtn, { clientX: 80, clientY: 120 });
  fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "Export" }));
  expect(screen.getByRole("menuitem", { name: "CSV" })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: "JSON" })).toBeTruthy();
  fireEvent.click(screen.getByRole("menuitem", { name: "SQL" }));
  expect(onExportTable).toHaveBeenCalledWith("public", "users", "sql_insert");

  // Truncate & Drop
  fireEvent.contextMenu(usersBtn, { clientX: 80, clientY: 120 });
  fireEvent.click(screen.getByRole("menuitem", { name: "Truncate Table" }));
  expect(onTableAction).toHaveBeenCalledWith("truncate", "public", "users");

  fireEvent.contextMenu(usersBtn, { clientX: 80, clientY: 120 });
  fireEvent.click(screen.getByRole("menuitem", { name: "Drop Table" }));
  expect(onTableAction).toHaveBeenCalledWith("drop", "public", "users");

  // Read-only connection: right-click still shows safe actions and hides destructive ones
  rerender(
    <SchemaSidebar
      connection={{ ...connection, database: "postgres", readOnly: true }}
      schema={schema}
      databases={["postgres"]}
      savedQueries={[]}
      onTableAction={onTableAction}
      onShowCreateStatement={onShowCreateStatement}
      onExportTable={onExportTable}
    />,
  );
  fireEvent.contextMenu(screen.getByRole("button", { name: "users" }));
  expect(screen.getByRole("menuitem", { name: "View Structure" })).toBeTruthy();
  expect(
    screen.getByRole("menuitem", { name: "Show CREATE Statement" }),
  ).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "Drop Table" })).toBeNull();
  expect(screen.queryByRole("menuitem", { name: "Truncate Table" })).toBeNull();
});

it("animates the sidebar refresh button for at least one rotation across Postgres and SQLite", () => {
  vi.useFakeTimers();
  try {
    const { rerender } = render(
      <SchemaSidebar
        connection={{ ...connection, database: "postgres" }}
        schema={schema}
        databases={["postgres"]}
        refreshing={false}
        savedQueries={[]}
      />,
    );

    const pgRefreshBtn = screen.getByRole("button", {
      name: "Refresh schema",
    }) as HTMLButtonElement;
    const pgIcon = pgRefreshBtn.querySelector("svg")!;
    expect(pgRefreshBtn.disabled).toBe(false);
    expect(pgIcon.getAttribute("class") ?? "").not.toContain("animate-refresh-spin");

    // Fast refresh: turns true then immediately false; icon keeps spinning for min duration
    rerender(
      <SchemaSidebar
        connection={{ ...connection, database: "postgres" }}
        schema={schema}
        databases={["postgres"]}
        refreshing={true}
        savedQueries={[]}
      />,
    );
    expect(pgRefreshBtn.disabled).toBe(true);
    expect(pgIcon.getAttribute("class") ?? "").toContain("animate-refresh-spin");

    rerender(
      <SchemaSidebar
        connection={{ ...connection, database: "postgres" }}
        schema={schema}
        databases={["postgres"]}
        refreshing={false}
        savedQueries={[]}
      />,
    );
    expect(pgRefreshBtn.disabled).toBe(false);
    expect(pgIcon.getAttribute("class") ?? "").toContain("animate-refresh-spin");

    act(() => {
      vi.advanceTimersByTime(599);
    });
    expect(pgIcon.getAttribute("class") ?? "").toContain("animate-refresh-spin");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(pgIcon.getAttribute("class") ?? "").not.toContain("animate-refresh-spin");

    // Slow refresh: stays spinning past 600ms until refreshing turns false
    rerender(
      <SchemaSidebar
        connection={{ ...connection, engine: "sqlite", database: undefined }}
        schema={schema}
        refreshing={true}
        savedQueries={[]}
      />,
    );
    const sqliteBtn = screen.getByRole("button", {
      name: "Refresh schema",
    }) as HTMLButtonElement;
    const sqliteIcon = sqliteBtn.querySelector("svg")!;
    expect(sqliteBtn.disabled).toBe(true);
    expect(sqliteIcon.getAttribute("class") ?? "").toContain("animate-refresh-spin");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(sqliteIcon.getAttribute("class") ?? "").toContain("animate-refresh-spin");

    rerender(
      <SchemaSidebar
        connection={{ ...connection, engine: "sqlite", database: undefined }}
        schema={schema}
        refreshing={false}
        savedQueries={[]}
      />,
    );
    expect(sqliteBtn.disabled).toBe(false);
    expect(sqliteIcon.getAttribute("class") ?? "").not.toContain("animate-refresh-spin");
  } finally {
    vi.useRealTimers();
  }
});

it("renders ConnectionRail with Home at top, monogram tiles, '+' add button, and minimal ConnectionBar header", () => {
  expect(connectionInitials("Local")).toBe("L");
  expect(connectionInitials("Local MySQL")).toBe("LM");
  expect(connectionInitials("prod_db_main")).toBe("PD");
  expect(connectionInitials("   ")).toBe("?");

  const onShowHome = vi.fn();
  const onSelectConnection = vi.fn();
  const onAddConnection = vi.fn();
  const onDisconnectConnection = vi.fn();

  const pgFullVersion =
    "PostgreSQL 16.4 (Debian 16.4-1.pgdg120+2) on aarch64-unknown-linux-gnu";
  const pgConn = {
    connectionId: "pg-1",
    profileId: "p1",
    name: "Local",
    engine: "postgres" as const,
    database: "app_db",
    serverVersion: pgFullVersion,
    readOnly: false,
    envTag: { label: "Dev", color: "#34a873" },
  };
  const sqConn = {
    connectionId: "sq-1",
    profileId: "p2",
    name: "Cache SQLite",
    engine: "sqlite" as const,
    database: "/tmp/cache.db",
    serverVersion: "3.46.1",
    readOnly: true,
  };

  render(
    <div>
      <ConnectionRail
        connections={[pgConn, sqConn]}
        activeId="pg-1"
        showingHome={false}
        onShowHome={onShowHome}
        onSelectConnection={onSelectConnection}
        onAddConnection={onAddConnection}
        onDisconnectConnection={onDisconnectConnection}
      />
      <ConnectionBar
        active={pgConn}
        sidebarOpen={true}
        onConnect={vi.fn()}
        onEdit={vi.fn()}
        onDisconnect={vi.fn()}
        onSearch={vi.fn()}
        onToggleTheme={vi.fn()}
        onToggleSidebar={vi.fn()}
      />
    </div>,
  );

  expect(screen.getByText("L")).toBeTruthy();
  expect(screen.getByText("CS")).toBeTruthy();
  expect(screen.getByText("/ app_db")).toBeTruthy();
  const enginePill = screen.getByText("PostgreSQL 16.4");
  expect(enginePill.getAttribute("title")).toBe(pgFullVersion);
  expect(
    screen
      .getByRole("button", { name: "Cache SQLite" })
      .getAttribute("title"),
  ).toBe("Cache SQLite · SQLite 3.46.1 (read-only)");
  expect(screen.queryByText("/ /tmp/cache.db")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Home" }));
  expect(onShowHome).toHaveBeenCalledOnce();

  fireEvent.click(screen.getByRole("button", { name: "Cache SQLite" }));
  expect(onSelectConnection).toHaveBeenCalledWith("sq-1");

  fireEvent.click(
    screen.getByRole("button", { name: "Disconnect Cache SQLite" }),
  );
  expect(onDisconnectConnection).toHaveBeenCalledWith("sq-1");

  fireEvent.click(
    screen.getByRole("button", { name: "Open another connection" }),
  );
  expect(onAddConnection).toHaveBeenCalledOnce();
});

it("shows tab connection origin badges only when multiple connections exist and syncs active connection on tab click", () => {
  const secondProfile: ConnectionProfile = {
    ...profile,
    id: "mysql",
    name: "Local MySQL",
    engine: "mysql",
    envTag: { label: "Staging", color: "#f59e0b" },
  };
  const onActivateConnection = vi.fn();
  useConnectionsStore.setState({
    profiles: [profile, secondProfile],
    openConnections: {
      live: { ...connection, database: "pg_demo" },
    },
    activeConnectionId: "live",
  });
  useWorkspaceStore.getState().openTab({
    id: "t-pg",
    type: "table",
    title: "users",
    schema: "public",
    table: "users",
    objectKind: "table",
    profileId: "local",
    connectionId: "live",
    disconnected: false,
  });

  render(
    <SplitWorkspace
      slots={{ table: (tab) => <div>{tab.title}</div> }}
      onReconnect={vi.fn()}
      onCloseTab={vi.fn()}
      onNewQuery={vi.fn()}
      onActivateConnection={onActivateConnection}
    />,
  );

  // Single connection: no origin badge clutter
  expect(document.querySelector(".pane-tab-origin")).toBeNull();

  // Add second open connection & second tab
  act(() => {
    useConnectionsStore.setState({
      openConnections: {
        live: { ...connection, database: "pg_demo" },
        mysqlLive: {
          connectionId: "mysqlLive",
          profileId: "mysql",
          name: "Local MySQL",
          engine: "mysql",
          database: "shop_db",
          readOnly: false,
        },
      },
      activeConnectionId: "mysqlLive",
    });
    useWorkspaceStore.getState().openTab({
      id: "t-mysql",
      type: "table",
      title: "users",
      schema: "shop_db",
      table: "users",
      objectKind: "table",
      profileId: "mysql",
      connectionId: "mysqlLive",
      disconnected: false,
    });
  });

  const origins = Array.from(document.querySelectorAll(".pane-tab-origin")).map(
    (el) => el.textContent,
  );
  expect(origins).toEqual(["Local", "Local MySQL"]);

  const pgTab = screen.getByRole("tab", { name: /users Local$/ });
  expect(pgTab.getAttribute("title")).toBe("Local / pg_demo · public.users");
  fireEvent.click(pgTab);
  expect(onActivateConnection).toHaveBeenCalledWith("live");
});
