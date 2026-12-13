import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ConnectionProfile } from "../../lib/ipc";
import { formatRelativeTime } from "../StartScreen/relative-time";
import { StartScreen } from "../StartScreen/StartScreen";

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn().mockResolvedValue("/tmp/demo.sqlite"),
}));

afterEach(cleanup);

const nowSec = Math.floor(Date.UTC(2026, 11, 5, 14, 0, 0) / 1000);

const sampleProfiles: ConnectionProfile[] = [
  {
    id: "sqlite-demo",
    name: "Demo Database",
    engine: "sqlite",
    filePath: "/tmp/demo.db",
    sslMode: "disable",
    readOnly: false,
    saveSecret: false,
    lastConnectedAt: nowSec - 60 * 60 * 24 * 120, // ~4 months ago
  },
  {
    id: "pg-local",
    name: "pg local",
    engine: "postgres",
    host: "localhost",
    port: 5432,
    database: "capsule",
    username: "postgres",
    sslMode: "prefer",
    readOnly: false,
    saveSecret: true,
    envTag: { label: "Dev", color: "#34a873" },
    lastConnectedAt: nowSec - 60 * 5, // 5 minutes ago
  },
  {
    id: "mysql-staging",
    name: "Staging MySQL",
    engine: "mysql",
    host: "db.staging.internal",
    port: 3306,
    database: "app",
    username: "readonly",
    sslMode: "require",
    readOnly: true,
    saveSecret: true,
  },
];

it("formats relative timestamps across seconds, minutes, hours, days, and months", () => {
  const nowMs = nowSec * 1000;
  expect(formatRelativeTime(nowSec - 15, nowMs)).toBe("just now");
  expect(formatRelativeTime(nowSec - 60 * 5, nowMs)).toBe("5 minutes ago");
  expect(formatRelativeTime(nowSec - 60 * 60, nowMs)).toBe("1 hour ago");
  expect(formatRelativeTime(nowSec - 60 * 60 * 24 * 3, nowMs)).toBe(
    "3 days ago",
  );
  expect(formatRelativeTime(nowSec - 60 * 60 * 24 * 120, nowMs)).toBe(
    "4 months ago",
  );
  expect(formatRelativeTime(nowSec - 60 * 60 * 24 * 362, nowMs)).toBe(
    "11 months ago",
  );
  expect(formatRelativeTime(nowSec - 60 * 60 * 24 * 365, nowMs)).toBe(
    "1 year ago",
  );
});

it("renders Beekeeper-style StartScreen with Saved, Recent (sorted by lastConnectedAt), Filter, and Welcome actions", () => {
  const onConnectProfile = vi.fn();
  const onStartNew = vi.fn();
  const onStartImportUrl = vi.fn();
  const onToggleTheme = vi.fn();

  render(
    <StartScreen
      profiles={sampleProfiles}
      busy={false}
      theme="dark"
      notice=""
      nowMs={nowSec * 1000}
      onStartNew={onStartNew}
      onStartImportUrl={onStartImportUrl}
      onEditProfile={vi.fn()}
      onConnectProfile={onConnectProfile}
      onDeleteProfile={vi.fn()}
      onToggleTheme={onToggleTheme}
      onDismissNotice={vi.fn()}
    />,
  );

  // Welcome state with clean dbtinker copy and no upsell/upgrade banners
  expect(screen.getByText("Welcome to dbtinker")).toBeTruthy();
  expect(screen.queryByText(/upgrade/i)).toBeNull();

  // Saved section shows all 3 profiles
  const savedSection = screen.getByRole("region", { name: "Saved connections" });
  expect(within(savedSection).getByText("3")).toBeTruthy();
  expect(within(savedSection).getByText("Demo Database")).toBeTruthy();
  expect(within(savedSection).getByText("pg local")).toBeTruthy();
  expect(within(savedSection).getByText("Staging MySQL")).toBeTruthy();

  // Recent section shows only profiles with lastConnectedAt, sorted newest first
  const recentSection = screen.getByRole("region", {
    name: "Recent connections",
  });
  expect(within(recentSection).getByText("2")).toBeTruthy();
  const recentButtons = within(recentSection).getAllByRole("button");
  expect(recentButtons[0]?.textContent).toContain("pg local");
  expect(recentButtons[0]?.textContent).toContain("5 minutes ago");
  expect(recentButtons[1]?.textContent).toContain("Demo Database");
  expect(recentButtons[1]?.textContent).toContain("4 months ago");

  // Filter narrows both Saved and Recent lists
  fireEvent.change(screen.getByPlaceholderText("Filter"), {
    target: { value: "capsule" },
  });
  expect(within(savedSection).getByText("pg local")).toBeTruthy();
  expect(within(savedSection).queryByText("Demo Database")).toBeNull();
  expect(within(savedSection).queryByText("Staging MySQL")).toBeNull();
  expect(within(recentSection).getAllByRole("button")).toHaveLength(1);

  // Clicking a saved profile initiates connect
  fireEvent.click(
    within(savedSection).getByRole("button", { name: /Connect pg local/i }),
  );
  expect(onConnectProfile).toHaveBeenCalledWith("pg-local");

  // Welcome actions & theme toggle wire through
  fireEvent.click(screen.getByRole("button", { name: "Import from URL" }));
  expect(onStartImportUrl).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Toggle theme" }));
  expect(onToggleTheme).toHaveBeenCalledOnce();
});

it("always renders the Welcome view while highlighting editingProfileId and wiring Edit/Delete sidebar actions", () => {
  const onEditProfile = vi.fn();
  const onDeleteProfile = vi.fn();

  render(
    <StartScreen
      profiles={sampleProfiles}
      busy={false}
      theme="light"
      notice=""
      editingProfileId="pg-local"
      onStartNew={vi.fn()}
      onStartImportUrl={vi.fn()}
      onEditProfile={onEditProfile}
      onConnectProfile={vi.fn()}
      onDeleteProfile={onDeleteProfile}
      onToggleTheme={vi.fn()}
      onDismissNotice={vi.fn()}
    />,
  );

  // Welcome view stays visible on the right; no inline ConnectionForm is mounted
  expect(screen.getByText("Welcome to dbtinker")).toBeTruthy();
  expect(screen.queryByLabelText("Host")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();

  // Sidebar highlights the profile currently being edited in the modal and wires Edit/Delete
  const savedSection = screen.getByRole("region", { name: "Saved connections" });
  const pgItem = within(savedSection)
    .getByRole("button", { name: "Connect pg local" })
    .closest("li");
  expect(pgItem?.classList.contains("selected")).toBe(true);

  fireEvent.click(
    within(savedSection).getByRole("button", { name: "Edit pg local" }),
  );
  expect(onEditProfile).toHaveBeenCalledWith(sampleProfiles[1]);

  fireEvent.click(
    within(savedSection).getByRole("button", { name: "Delete pg local" }),
  );
  expect(onDeleteProfile).toHaveBeenCalledWith("pg-local");
});

it("renders connecting indicator on the active sidebar row and center connecting view with Cancel", () => {
  const onCancelConnect = vi.fn();
  render(
    <StartScreen
      profiles={sampleProfiles}
      connectingProfileId="mysql-staging"
      busy={true}
      theme="dark"
      notice=""
      onStartNew={vi.fn()}
      onStartImportUrl={vi.fn()}
      onEditProfile={vi.fn()}
      onConnectProfile={vi.fn()}
      onCancelConnect={onCancelConnect}
      onDeleteProfile={vi.fn()}
      onToggleTheme={vi.fn()}
      onDismissNotice={vi.fn()}
    />,
  );

  expect(screen.getByText("Connecting to Staging MySQL…")).toBeTruthy();
  const savedSection = screen.getByRole("region", { name: "Saved connections" });
  const stagingItem = within(savedSection)
    .getByRole("button", { name: "Connect Staging MySQL" })
    .closest("li");
  expect(stagingItem?.classList.contains("connecting")).toBe(true);
  expect(within(stagingItem!).getByText("Connecting…")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(onCancelConnect).toHaveBeenCalledOnce();
});
