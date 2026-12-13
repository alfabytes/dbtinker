import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ConnectionProfile } from "../../lib/ipc";
import { formatDbEngineInfo } from "../../lib/db-version";
import {
  parseImportedProfiles,
  serializeProfilesForExport,
} from "../../lib/profiles-io";
import {
  APP_VERSION,
  RELEASES_API_URL,
  checkForUpdates,
  compareSemver,
} from "../../lib/update-checker";
import { buildExplainStatement } from "../../lib/sql-tools";
import { ConnectionTypeModal } from "../ConnectionModal/ConnectionTypeModal";
import { StartScreen } from "../StartScreen/StartScreen";

const sampleProfiles: ConnectionProfile[] = [
  {
    id: "p1",
    name: "Local Analytics",
    engine: "duckdb",
    filePath: ":memory:",
    sslMode: "disable",
    folder: "Analytics",
    readOnly: false,
    saveSecret: false,
  },
  {
    id: "p2",
    name: "Prod Postgres",
    engine: "postgres",
    host: "db.example.com",
    port: 5432,
    database: "app",
    username: "admin",
    sslMode: "require",
    folder: "Production",
    envTag: { label: "Production", color: "#ef4444" },
    readOnly: true,
    saveSecret: true,
  },
  {
    id: "p3",
    name: "Scratch SQLite",
    engine: "sqlite",
    filePath: "/tmp/scratch.db",
    sslMode: "disable",
    folder: null,
    readOnly: false,
    saveSecret: false,
  },
];

describe("Phase D — DuckDB, Profile Export/Import, Folders & Update Checker", () => {
  it("formats DuckDB engine version info and EXPLAIN statements", () => {
    expect(formatDbEngineInfo("duckdb", "DuckDB v1.2.1")).toEqual({
      engineName: "DuckDB",
      version: "1.2.1",
      label: "DuckDB 1.2.1",
      tooltip: "DuckDB v1.2.1",
    });
    expect(buildExplainStatement("SELECT 1;", "duckdb")).toBe("EXPLAIN SELECT 1");
  });

  it("offers DuckDB in ConnectionTypeModal", () => {
    const onSelect = vi.fn();
    render(<ConnectionTypeModal onSelect={onSelect} onCancel={() => {}} />);

    const duckBtn = screen.getByText("DuckDB").closest("button");
    expect(duckBtn).toBeTruthy();
    fireEvent.click(duckBtn!);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ id: "duckdb", engine: "duckdb" }),
    );
  });

  it("serializes and parses profiles cleanly without leaking passwords", () => {
    const dirtyProfile = {
      ...sampleProfiles[1]!,
      password: "super-secret-password",
      dbPassword: "also-secret",
    } as ConnectionProfile;

    const json = serializeProfilesForExport([sampleProfiles[0]!, dirtyProfile]);
    expect(json).not.toContain("super-secret-password");
    expect(json).not.toContain("also-secret");

    const imported = parseImportedProfiles(json);
    expect(imported).toHaveLength(2);
    expect(imported[0]!.engine).toBe("duckdb");
    expect(imported[0]!.folder).toBe("Analytics");
    expect(imported[0]!.id).not.toBe("p1");
    expect(imported[1]!.name).toBe("Prod Postgres");
    expect(imported[1]!.folder).toBe("Production");
  });

  it("rejects invalid JSON or empty profile bundles", () => {
    expect(() => parseImportedProfiles("{bad json")).toThrow(/Invalid JSON/i);
    expect(() => parseImportedProfiles(JSON.stringify({ profiles: [] }))).toThrow(
      /No valid connection profiles/i,
    );
  });

  it("compares semver versions and handles GitHub releases responses", async () => {
    expect(compareSemver("0.1.0", "0.2.0")).toBe(-1);
    expect(compareSemver("v1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("1.2.0", "1.1.9")).toBe(1);

    expect(RELEASES_API_URL).toBe(
      "https://api.github.com/repos/alfabytes/dbtinker/releases/latest",
    );

    const newerFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          tag_name: "v0.2.0",
          html_url: "https://github.com/alfabytes/dbtinker/releases/tag/v0.2.0",
        }),
        { status: 200 },
      ),
    );
    const newer = await checkForUpdates(newerFetch as unknown as typeof fetch);
    expect(newer.status).toBe("update-available");
    expect(newer.latestVersion).toBe("0.2.0");

    const notFoundFetch = vi
      .fn()
      .mockResolvedValue(new Response("", { status: 404 }));
    const upToDate = await checkForUpdates(
      notFoundFetch as unknown as typeof fetch,
    );
    expect(upToDate.status).toBe("up-to-date");
    expect(upToDate.currentVersion).toBe(APP_VERSION);
  });

  it("groups saved connections by collapsible folders in StartScreen", () => {
    render(
      <StartScreen
        profiles={sampleProfiles}
        busy={false}
        theme="dark"
        notice=""
        onStartNew={() => {}}
        onStartImportUrl={() => {}}
        onEditProfile={() => {}}
        onConnectProfile={() => {}}
        onDeleteProfile={() => {}}
        onImportProfiles={() => {}}
        onExportProfiles={() => {}}
        onToggleTheme={() => {}}
        onDismissNotice={() => {}}
      />,
    );

    expect(screen.getByText("Analytics")).toBeTruthy();
    expect(screen.getByText("Production")).toBeTruthy();
    expect(screen.getByText("Ungrouped")).toBeTruthy();
    expect(screen.getByText("duckdb")).toBeTruthy();
    expect(screen.getByText(":memory:")).toBeTruthy();

    // Collapse the Analytics folder
    const folderBtn = screen.getByText("Analytics").closest("button")!;
    fireEvent.click(folderBtn);
    expect(screen.queryByText("Local Analytics")).toBeNull();

    // Re-expand it
    fireEvent.click(folderBtn);
    expect(screen.getByText("Local Analytics")).toBeTruthy();
  });
});
