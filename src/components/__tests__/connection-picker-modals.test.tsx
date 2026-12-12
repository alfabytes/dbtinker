import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionTypeModal } from "../ConnectionModal/ConnectionTypeModal";
import { ImportUrlModal } from "../ConnectionModal/ImportUrlModal";
import { ConnectionModal } from "../ConnectionModal/ConnectionModal";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn().mockResolvedValue("/tmp/demo.sqlite"),
}));

afterEach(cleanup);

it("filters connection types, navigates with arrow keys, disables Next on empty search, and submits via Next or double-click", () => {
  const onSelect = vi.fn();
  const onCancel = vi.fn();
  render(<ConnectionTypeModal onSelect={onSelect} onCancel={onCancel} />);

  const search = screen.getByPlaceholderText("Search connection types");
  expect(document.activeElement).toBe(search);

  // Shows only supported dbtinker engines
  expect(screen.getByRole("option", { name: /PostgreSQL/i })).toBeTruthy();
  expect(screen.getByRole("option", { name: /MySQL/i })).toBeTruthy();
  expect(screen.getByRole("option", { name: /MariaDB/i })).toBeTruthy();
  expect(screen.getByRole("option", { name: /SQLite/i })).toBeTruthy();
  expect(screen.getByRole("option", { name: /Redis/i })).toBeTruthy();
  expect(screen.queryByRole("option", { name: /SQL Server/i })).toBeNull();

  // ArrowDown moves selection from PostgreSQL -> MySQL -> MariaDB, Enter confirms
  fireEvent.keyDown(search, { key: "ArrowDown" });
  fireEvent.keyDown(search, { key: "ArrowDown" });
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onSelect).toHaveBeenCalledWith(
    expect.objectContaining({ id: "mariadb", engine: "mysql", defaultPort: 3306 }),
  );

  // Empty search disables Next and ignores Enter
  onSelect.mockClear();
  fireEvent.change(search, { target: { value: "oracle" } });
  const nextBtn = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
  expect(nextBtn.disabled).toBe(true);
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onSelect).not.toHaveBeenCalled();

  // Searching redis selects Redis with default port 6379
  fireEvent.change(search, { target: { value: "redis" } });
  fireEvent.doubleClick(screen.getByRole("option", { name: /Redis/i }));
  expect(onSelect).toHaveBeenCalledWith(
    expect.objectContaining({ id: "redis", engine: "redis", defaultPort: 6379 }),
  );

  // Searching sqlite and double-clicking selects SQLite
  fireEvent.change(search, { target: { value: "sql" } });
  fireEvent.doubleClick(screen.getByRole("option", { name: /SQLite/i }));
  expect(onSelect).toHaveBeenCalledWith(
    expect.objectContaining({ id: "sqlite", engine: "sqlite" }),
  );

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onCancel).toHaveBeenCalledOnce();
});

it("validates URLs in ImportUrlModal and hands parsed fields plus password to onImport", () => {
  const onImport = vi.fn();
  const onCancel = vi.fn();
  render(<ImportUrlModal onImport={onImport} onCancel={onCancel} />);

  const input = screen.getByLabelText("Connection URL");
  expect(document.activeElement).toBe(input);

  // Invalid URL shows an alert and does not call onImport
  fireEvent.change(input, { target: { value: "not-a-valid-url" } });
  fireEvent.click(screen.getByRole("button", { name: "Import" }));
  expect(screen.getByRole("alert").textContent).toMatch(/postgres:\/\/|mysql:\/\//i);
  expect(onImport).not.toHaveBeenCalled();

  // Valid PostgreSQL URL parses host, port, db, user, sslMode, and password
  fireEvent.change(input, {
    target: {
      value: "postgres://alice:s3cr3t@db.internal:5433/analytics?sslmode=require",
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "Import" }));
  expect(onImport).toHaveBeenCalledWith({
    profile: expect.objectContaining({
      engine: "postgres",
      host: "db.internal",
      port: 5433,
      database: "analytics",
      username: "alice",
      sslMode: "require",
    }),
    password: "s3cr3t",
  });
});

it("renders an unsaved draft inside ConnectionModal with New connection heading, no Delete button, and initialSecrets preserved on submit", () => {
  const onSubmit = vi.fn();
  render(
    <ConnectionModal
      profile={{
        id: "draft-1",
        name: "analytics",
        engine: "postgres",
        host: "db.internal",
        port: 5433,
        database: "analytics",
        username: "alice",
        sslMode: "require",
        readOnly: false,
        saveSecret: false,
      }}
      initialSecrets={{ dbPassword: "s3cr3t" }}
      isNew={true}
      keychainAvailable={false}
      onSubmit={onSubmit}
      onCancel={vi.fn()}
    />,
  );

  expect(
    screen.getByRole("dialog", { name: "New connection" }),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Delete/i })).toBeNull();
  expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe(
    "s3cr3t",
  );

  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect(onSubmit).toHaveBeenCalledWith(
    expect.objectContaining({
      id: "draft-1",
      host: "db.internal",
      database: "analytics",
      saveSecret: false,
    }),
    { dbPassword: "s3cr3t" },
    "connect",
  );
});

it("renders a Back button in ConnectionModal only when onBack is provided and disables it while busy", () => {
  const onBack = vi.fn();
  const { rerender } = render(
    <ConnectionModal
      isNew={true}
      keychainAvailable={true}
      onSubmit={vi.fn()}
      onCancel={vi.fn()}
      onBack={onBack}
    />,
  );

  const backButton = screen.getByRole("button", {
    name: "Back",
  }) as HTMLButtonElement;
  expect(backButton.disabled).toBe(false);
  fireEvent.click(backButton);
  expect(onBack).toHaveBeenCalledOnce();

  rerender(
    <ConnectionModal
      isNew={true}
      busy={true}
      keychainAvailable={true}
      onSubmit={vi.fn()}
      onCancel={vi.fn()}
      onBack={onBack}
    />,
  );
  expect(
    (screen.getByRole("button", { name: "Back" }) as HTMLButtonElement).disabled,
  ).toBe(true);

  rerender(
    <ConnectionModal
      isNew={false}
      keychainAvailable={true}
      onSubmit={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
});

it("supports ArrowUp/ArrowDown and Enter after clicking an option button in ConnectionTypeModal", () => {
  const onSelect = vi.fn();
  render(<ConnectionTypeModal onSelect={onSelect} onCancel={vi.fn()} />);

  const mysqlOption = screen.getByRole("option", { name: /MySQL/i });
  fireEvent.click(mysqlOption);
  mysqlOption.focus();

  // ArrowDown from MySQL -> MariaDB, then Enter confirms
  fireEvent.keyDown(mysqlOption, { key: "ArrowDown" });
  fireEvent.keyDown(mysqlOption, { key: "Enter" });
  expect(onSelect).toHaveBeenCalledWith(
    expect.objectContaining({ id: "mariadb", engine: "mysql", defaultPort: 3306 }),
  );
});

it("restores default host and sslMode prefer when switching Engine away from a SQLite draft", () => {
  const onSubmit = vi.fn();
  render(
    <ConnectionModal
      profile={{
        id: "sqlite-draft",
        name: "",
        engine: "sqlite",
        host: undefined,
        port: undefined,
        sslMode: "disable",
        readOnly: false,
        saveSecret: true,
      }}
      isNew={true}
      keychainAvailable={true}
      onSubmit={onSubmit}
      onCancel={vi.fn()}
    />,
  );

  fireEvent.click(screen.getByLabelText("Engine"));
  fireEvent.click(screen.getByRole("option", { name: "PostgreSQL" }));
  expect((screen.getByLabelText("Host") as HTMLInputElement).value).toBe(
    "localhost",
  );
  expect(screen.getByLabelText("SSL mode").textContent).toContain("prefer");
});

it("clears entered secrets when switching Engine and uses engine-appropriate default names", () => {
  const onSubmit = vi.fn();
  render(
    <ConnectionModal
      profile={{
        id: "pg-draft",
        name: "",
        engine: "postgres",
        host: "db.internal",
        port: 5432,
        database: "analytics",
        sslMode: "prefer",
        readOnly: false,
        saveSecret: false,
      }}
      initialSecrets={{ dbPassword: "pg-secret" }}
      isNew={true}
      keychainAvailable={false}
      onSubmit={onSubmit}
      onCancel={vi.fn()}
    />,
  );

  // Switch PostgreSQL -> MySQL: password secret must be cleared
  fireEvent.click(screen.getByLabelText("Engine"));
  fireEvent.click(screen.getByRole("option", { name: "MySQL / MariaDB" }));
  expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe("");

  // Switch MySQL -> SQLite with blank name: default name must be "SQLite", not stale Postgres database
  fireEvent.click(screen.getByLabelText("Engine"));
  fireEvent.click(screen.getByRole("option", { name: "SQLite" }));
  fireEvent.change(screen.getByLabelText("Database file"), {
    target: { value: "/tmp/demo.sqlite" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect(onSubmit).toHaveBeenCalledWith(
    expect.objectContaining({
      engine: "sqlite",
      name: "SQLite",
      filePath: "/tmp/demo.sqlite",
    }),
    {},
    "connect",
  );
});

it("retains Connection URI on paste, keeps manual edits independent, shows invalid-URI hint, and hides URI for SQLite", () => {
  const onSubmit = vi.fn();
  render(
    <ConnectionModal
      isNew={true}
      keychainAvailable={false}
      onSubmit={onSubmit}
      onCancel={vi.fn()}
    />,
  );

  const uriInput = screen.getByLabelText("Connection URI") as HTMLInputElement;
  const pasted =
    "postgres://postgres:pg-pw@localhost:5432/dbtinker_demo?sslmode=disable";
  fireEvent.change(uriInput, { target: { value: pasted } });

  // URI stays visible in the input while fields populate below the divider
  expect(uriInput.value).toBe(pasted);
  expect(screen.getByRole("separator").textContent).toContain("or");
  expect((screen.getByLabelText("Database") as HTMLInputElement).value).toBe(
    "dbtinker_demo",
  );

  // Manual field edit wins on submit and does not get overwritten
  fireEvent.change(screen.getByLabelText("Port"), {
    target: { value: "5439" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect(onSubmit).toHaveBeenLastCalledWith(
    expect.objectContaining({
      engine: "postgres",
      host: "localhost",
      port: 5439,
      database: "dbtinker_demo",
      sslMode: "disable",
    }),
    { dbPassword: "pg-pw" },
    "connect",
  );

  // Passwordless URI edit preserves manually typed password
  fireEvent.change(uriInput, {
    target: { value: "postgres://postgres@localhost:5432/other_db" },
  });
  expect((screen.getByLabelText("Database") as HTMLInputElement).value).toBe(
    "other_db",
  );
  expect((screen.getByLabelText("Password") as HTMLInputElement).value).toBe(
    "pg-pw",
  );

  // Invalid URI displays a non-blocking hint that clears when emptied
  fireEvent.change(uriInput, { target: { value: "not-a-uri" } });
  expect(screen.getByText(/postgres:\/\/|mysql:\/\//i)).toBeTruthy();
  fireEvent.change(uriInput, { target: { value: "" } });
  expect(screen.queryByText(/Enter a valid postgres:\/\//i)).toBeNull();

  // Switching to SQLite hides Connection URI and divider; switching back starts with empty URI
  fireEvent.change(uriInput, { target: { value: pasted } });
  fireEvent.click(screen.getByLabelText("Engine"));
  fireEvent.click(screen.getByRole("option", { name: "SQLite" }));
  expect(screen.queryByLabelText("Connection URI")).toBeNull();
  expect(screen.queryByRole("separator")).toBeNull();

  fireEvent.click(screen.getByLabelText("Engine"));
  fireEvent.click(screen.getByRole("option", { name: "PostgreSQL" }));
  expect(
    (screen.getByLabelText("Connection URI") as HTMLInputElement).value,
  ).toBe("");
});
