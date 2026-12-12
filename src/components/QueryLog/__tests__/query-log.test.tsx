import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryLogDrawer } from "../QueryLogDrawer";
import { useQueryLogStore } from "@/state/query-log";
import { toast } from "@/state/toast";
import type { QueryLogEntry } from "@/lib/ipc";

function makeEntry(overrides: Partial<QueryLogEntry> = {}): QueryLogEntry {
  return {
    id: crypto.randomUUID(),
    timestampMs: new Date(2026, 11, 12, 21, 9, 35).getTime(),
    connectionId: "conn-1",
    source: "grid",
    sql: 'SELECT * FROM "public"."organizations" LIMIT 50 OFFSET 0',
    elapsedMs: 16,
    rowCount: 3,
    ...overrides,
  };
}

beforeEach(() => {
  useQueryLogStore.setState({ entries: [], open: false, height: 220 });
  toast.clear();
});

afterEach(() => {
  cleanup();
  useQueryLogStore.setState({ entries: [], open: false, height: 220 });
  toast.clear();
});

it("starts collapsed, toggles open, filters by search, expands SQL, copies, opens in SQL, and clears", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const onOpenInSql = vi.fn();

  useQueryLogStore.getState().push(
    makeEntry({
      id: "e1",
      source: "grid",
      sql: 'SELECT * FROM "public"."orders" LIMIT 50 OFFSET 0',
      elapsedMs: 14,
      rowCount: 10,
    }),
  );
  useQueryLogStore.getState().push(
    makeEntry({
      id: "e2",
      source: "ddl",
      sql: 'ALTER TABLE "public"."orders" ADD COLUMN note text;',
      elapsedMs: 22,
      rowCount: null,
      error: 'column "note" already exists',
    }),
  );

  render(<QueryLogDrawer onOpenInSql={onOpenInSql} />);

  // Collapsed by default with entry count + red error dot
  expect(screen.queryByRole("region", { name: "Query log" })).toBeNull();
  const toggleBtn = screen.getByRole("button", { name: "Toggle query log" });
  expect(toggleBtn.textContent).toContain("(2)");
  expect(screen.getByLabelText("Latest query failed")).toBeTruthy();

  // Open drawer
  fireEvent.click(toggleBtn);
  expect(screen.getByRole("region", { name: "Query log" })).toBeTruthy();
  expect(screen.getByText(/ALTER TABLE/)).toBeTruthy();
  expect(screen.getByText(/SELECT \* FROM/)).toBeTruthy();

  // Search filters rows live
  fireEvent.change(screen.getByRole("searchbox", { name: "Search query log" }), {
    target: { value: "SELECT" },
  });
  expect(screen.queryByText(/ALTER TABLE/)).toBeNull();
  expect(screen.getByText(/SELECT \* FROM/)).toBeTruthy();

  // Copy & Open in SQL
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Copy SQL" }));
  });
  expect(writeText).toHaveBeenCalledWith(
    'SELECT * FROM "public"."orders" LIMIT 50 OFFSET 0',
  );
  fireEvent.click(screen.getByRole("button", { name: "Open in SQL Editor" }));
  expect(onOpenInSql).toHaveBeenCalledWith(
    'SELECT * FROM "public"."orders" LIMIT 50 OFFSET 0',
    "conn-1",
  );

  // Clear search, expand error entry to view full error message
  fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
  fireEvent.click(screen.getByText(/ALTER TABLE/));
  expect(screen.getByText('column "note" already exists')).toBeTruthy();

  // Clear log
  fireEvent.click(screen.getByRole("button", { name: "Clear log" }));
  expect(screen.getByText("No queries logged yet.")).toBeTruthy();
});

it("scopes visible entries and Clear log to the active connection", () => {
  useQueryLogStore.getState().push(
    makeEntry({
      id: "pg-1",
      connectionId: "pg-conn",
      sql: 'SELECT * FROM "public"."users"',
    }),
  );
  useQueryLogStore.getState().push(
    makeEntry({
      id: "mysql-1",
      connectionId: "mysql-conn",
      sql: "SELECT * FROM `shop`.`orders`",
    }),
  );

  const { rerender } = render(<QueryLogDrawer activeConnectionId="pg-conn" />);
  fireEvent.click(screen.getByRole("button", { name: "Toggle query log" }));
  expect(screen.getByText(/users/)).toBeTruthy();
  expect(screen.queryByText(/orders/)).toBeNull();

  // Clearing pg-conn leaves mysql-conn's log intact
  fireEvent.click(screen.getByRole("button", { name: "Clear log" }));
  expect(screen.getByText("No queries logged yet.")).toBeTruthy();

  rerender(<QueryLogDrawer activeConnectionId="mysql-conn" />);
  expect(screen.getByText(/orders/)).toBeTruthy();
});
