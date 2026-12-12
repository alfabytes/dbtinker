import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ipc, type ActiveConnection } from "../../lib/ipc";
import { CreateDatabaseModal } from "../DdlModals/CreateDatabaseModal";
import { DropDatabaseModal } from "../DdlModals/DropDatabaseModal";
import { CreateTableModal } from "../DdlModals/CreateTableModal";
import { TableActionModal } from "../DdlModals/TableActionModal";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
}));

const pgConn: ActiveConnection = {
  connectionId: "live",
  profileId: "local",
  name: "Local",
  engine: "postgres",
  readOnly: false,
  database: "postgres",
};

beforeEach(() => {
  vi.restoreAllMocks();
});
afterEach(cleanup);

it("previews SQL and creates a database in CreateDatabaseModal", async () => {
  vi.spyOn(ipc, "previewCreateDatabase").mockResolvedValue([
    'CREATE DATABASE "analytics" ENCODING \'UTF8\'',
  ]);
  const createSpy = vi.spyOn(ipc, "createDatabase").mockResolvedValue();
  const onCreated = vi.fn();

  render(
    <CreateDatabaseModal
      connection={pgConn}
      onCreated={onCreated}
      onCancel={vi.fn()}
    />,
  );

  fireEvent.change(screen.getByLabelText("Database name"), {
    target: { value: "analytics" },
  });
  fireEvent.change(screen.getByLabelText("Encoding (optional)"), {
    target: { value: "UTF8" },
  });
  expect(
    await screen.findByText('CREATE DATABASE "analytics" ENCODING \'UTF8\';'),
  ).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Create Database" }));
  await waitFor(() =>
    expect(createSpy).toHaveBeenCalledWith("live", {
      name: "analytics",
      encoding: "UTF8",
      charset: null,
      collation: null,
    }),
  );
  expect(onCreated).toHaveBeenCalledWith("analytics", true);
});

it("excludes the active database and requires exact typed confirmation in DropDatabaseModal", async () => {
  vi.spyOn(ipc, "previewDropDatabase").mockResolvedValue([
    'DROP DATABASE "staging"',
  ]);
  const dropSpy = vi.spyOn(ipc, "dropDatabase").mockResolvedValue();
  const onDropped = vi.fn();

  render(
    <DropDatabaseModal
      connection={pgConn}
      databases={["postgres", "staging"]}
      onDropped={onDropped}
      onCancel={vi.fn()}
    />,
  );

  expect(await screen.findByText('DROP DATABASE "staging";')).toBeTruthy();
  const dropBtn = screen.getByRole("button", {
    name: "Drop Database",
  }) as HTMLButtonElement;
  expect(dropBtn.disabled).toBe(true);

  fireEvent.change(screen.getByPlaceholderText("staging"), {
    target: { value: "staging" },
  });
  expect(dropBtn.disabled).toBe(false);

  fireEvent.click(dropBtn);
  await waitFor(() => expect(dropSpy).toHaveBeenCalledWith("live", "staging"));
  expect(onDropped).toHaveBeenCalledWith("staging");
});

it("builds dynamic columns, previews CREATE TABLE SQL, and submits in CreateTableModal", async () => {
  vi.spyOn(ipc, "previewCreateTable").mockResolvedValue([
    'CREATE TABLE "public"."invoices" (\n  "id" bigint NOT NULL,\n  "total" numeric(12,2),\n  PRIMARY KEY ("id")\n)',
  ]);
  const createSpy = vi.spyOn(ipc, "createTable").mockResolvedValue();
  const onCreated = vi.fn();

  render(
    <CreateTableModal
      connection={pgConn}
      schemas={["public"]}
      onCreated={onCreated}
      onCancel={vi.fn()}
    />,
  );

  fireEvent.change(screen.getByLabelText("Table name"), {
    target: { value: "invoices" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add column" }));
  fireEvent.change(screen.getByLabelText("Column 2 name"), {
    target: { value: "total" },
  });
  fireEvent.change(screen.getByLabelText("Column 2 type"), {
    target: { value: "numeric(12,2)" },
  });

  expect(await screen.findByText(/CREATE TABLE "public"\."invoices"/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Create Table" }));

  await waitFor(() =>
    expect(createSpy).toHaveBeenCalledWith(
      "live",
      expect.objectContaining({
        schema: "public",
        name: "invoices",
        columns: [
          expect.objectContaining({ name: "id", isPrimaryKey: true, nullable: false }),
          expect.objectContaining({ name: "total", dataType: "numeric(12,2)" }),
        ],
      }),
    ),
  );
  expect(onCreated).toHaveBeenCalledWith("public", "invoices");
});

it("handles rename, truncate, and drop with typed confirmation and SQL preview in TableActionModal", async () => {
  vi.spyOn(ipc, "previewTableAction").mockImplementation(async (_id, act) => {
    if (act.action === "rename") {
      return [`ALTER TABLE "public"."${act.oldName}" RENAME TO "${act.newName}"`];
    }
    if (act.action === "truncate") return [`TRUNCATE TABLE "public"."${act.table}"`];
    return [`DROP TABLE "public"."${act.table}"`];
  });
  const renameSpy = vi.spyOn(ipc, "renameTable").mockResolvedValue();
  const dropSpy = vi.spyOn(ipc, "dropTable").mockResolvedValue();
  const onCompleted = vi.fn();

  const { rerender } = render(
    <TableActionModal
      connection={pgConn}
      action="rename"
      schema="public"
      table="orders"
      onCompleted={onCompleted}
      onCancel={vi.fn()}
    />,
  );
  fireEvent.change(screen.getByLabelText("New table name"), {
    target: { value: "customer_orders" },
  });
  expect(
    await screen.findByText('ALTER TABLE "public"."orders" RENAME TO "customer_orders";'),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Rename Table" }));
  await waitFor(() =>
    expect(renameSpy).toHaveBeenCalledWith("live", "public", "orders", "customer_orders"),
  );
  expect(onCompleted).toHaveBeenCalledWith("customer_orders");

  rerender(
    <TableActionModal
      connection={pgConn}
      action="drop"
      schema="public"
      table="orders"
      onCompleted={onCompleted}
      onCancel={vi.fn()}
    />,
  );
  const dropBtn = screen.getByRole("button", { name: "Drop Table" }) as HTMLButtonElement;
  expect(dropBtn.disabled).toBe(true);
  fireEvent.change(screen.getByPlaceholderText("orders"), {
    target: { value: "orders" },
  });
  expect(dropBtn.disabled).toBe(false);
  fireEvent.click(dropBtn);
  await waitFor(() => expect(dropSpy).toHaveBeenCalledWith("live", "public", "orders"));
});

it("handles truncate confirmation in TableActionModal and empty droppable list in DropDatabaseModal", async () => {
  vi.spyOn(ipc, "previewTableAction").mockResolvedValue([
    'TRUNCATE TABLE "public"."orders"',
  ]);
  const truncateSpy = vi.spyOn(ipc, "truncateTable").mockResolvedValue();
  const onCompleted = vi.fn();

  const first = render(
    <TableActionModal
      connection={pgConn}
      action="truncate"
      schema="public"
      table="orders"
      onCompleted={onCompleted}
      onCancel={vi.fn()}
    />,
  );
  expect(await screen.findByText('TRUNCATE TABLE "public"."orders";')).toBeTruthy();
  fireEvent.change(screen.getByPlaceholderText("orders"), {
    target: { value: "orders" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Truncate Table" }));
  await waitFor(() =>
    expect(truncateSpy).toHaveBeenCalledWith("live", "public", "orders"),
  );
  first.unmount();

  render(
    <DropDatabaseModal
      connection={pgConn}
      databases={["postgres"]}
      onDropped={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  expect(
    screen.getByText(/No other databases are available to drop/i),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Drop Database" })).toBeNull();
});
