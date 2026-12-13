import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  confirmProductionWrite,
  isDestructiveSql,
  isProductionConnection,
} from "../../lib/safety-guard";
import {
  extractSqlParameters,
  interpolateSqlParameters,
} from "../../lib/sql-tools";
import { RowInspectorDrawer } from "../DataGrid/RowInspectorDrawer";
import { SqlParamsModal } from "../SqlEditor/SqlParamsModal";
import { ConnectionBar } from "../ConnectionBar/ConnectionBar";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Phase A: Safety Guard & SQL Parameters", () => {
  it("detects production connections and destructive SQL outside strings/comments", () => {
    expect(
      isProductionConnection({
        name: "Main",
        envTag: { label: "PROD", color: "#ef4444" },
      }),
    ).toBe(true);
    expect(
      isProductionConnection({
        name: "Local",
        envTag: { label: "Staging", color: "#f59e0b" },
      }),
    ).toBe(false);

    expect(isDestructiveSql("SELECT * FROM users")).toBe(false);
    expect(
      isDestructiveSql("SELECT 'DELETE FROM users' AS note -- DROP TABLE x"),
    ).toBe(false);
    expect(isDestructiveSql("DELETE FROM users WHERE id = 1")).toBe(true);
    expect(isDestructiveSql("UPDATE users SET active = false")).toBe(true);
    expect(isDestructiveSql("DROP TABLE logs")).toBe(true);

    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    expect(
      confirmProductionWrite(
        { name: "Prod DB", envTag: { label: "Production", color: "#ef4444" } },
        "delete rows",
      ),
    ).toBe(false);
    expect(confirmSpy).toHaveBeenCalled();

    confirmSpy.mockClear();
    expect(
      confirmProductionWrite(
        { name: "Local DB", envTag: { label: "Dev", color: "#22c55e" } },
        "delete rows",
      ),
    ).toBe(true);
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("extracts and interpolates :param and {{var}} while skipping ::casts and literals", () => {
    const sql =
      "SELECT id::text, ':ignored' FROM users WHERE org_id = :org_id AND status = {{status}} -- :commented";
    expect(extractSqlParameters(sql)).toEqual(["org_id", "status"]);

    const resolved = interpolateSqlParameters(sql, {
      org_id: { value: "42" },
      status: { value: "active" },
    });
    expect(resolved).toBe(
      "SELECT id::text, ':ignored' FROM users WHERE org_id = 42 AND status = 'active' -- :commented",
    );

    const rawResolved = interpolateSqlParameters(
      "SELECT * FROM t WHERE id IN (:ids)",
      { ids: { value: "1, 2, 3", raw: true } },
    );
    expect(rawResolved).toBe("SELECT * FROM t WHERE id IN (1, 2, 3)");
  });
});

describe("Phase A UI: RowInspectorDrawer, SqlParamsModal, and ConnectionBar PROD badge", () => {
  it("renders row fields vertically, filters them, and triggers field edit", () => {
    const onEditField = vi.fn();
    render(
      <RowInspectorDrawer
        rowIndex={0}
        totalRows={5}
        columns={[
          {
            name: "id",
            dataType: "bigint",
            nullable: false,
            isPrimaryKey: true,
            isForeignKey: false,
            isGenerated: false,
          },
          {
            name: "profile",
            dataType: "jsonb",
            nullable: true,
            isPrimaryKey: false,
            isForeignKey: false,
            isGenerated: false,
          },
        ]}
        values={[
          { kind: "int", value: "99" },
          {
            kind: "json",
            value: { value: '{"role":"admin"}', truncated: false, byteLen: 16 },
          },
        ]}
        editable
        onPrevRow={vi.fn()}
        onNextRow={vi.fn()}
        onEditField={onEditField}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByText("Row 1")).toBeTruthy();
    expect(screen.getByText(/"role": "admin"/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Edit profile" }));
    expect(onEditField).toHaveBeenCalledWith(1);
  });

  it("collects parameter bindings via SqlParamsModal", () => {
    const onRun = vi.fn();
    render(
      <SqlParamsModal
        paramNames={["org_id", "email"]}
        initialValues={{ org_id: { value: "7", raw: false } }}
        onRun={onRun}
        onCancel={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText(":email"), {
      target: { value: "ada@example.com" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: /Run with Parameters/i }),
    );
    expect(onRun).toHaveBeenCalledWith({
      org_id: { value: "7", raw: false },
      email: { value: "ada@example.com", raw: false },
    });
  });

  it("displays PROD badge in ConnectionBar for production connections", () => {
    render(
      <ConnectionBar
        active={{
          connectionId: "c1",
          profileId: "p1",
          name: "Primary Cluster",
          engine: "postgres",
          readOnly: false,
          database: "app",
          envTag: { label: "PROD", color: "#ef4444" },
        }}
        sidebarOpen
        onConnect={vi.fn()}
        onEdit={vi.fn()}
        onDisconnect={vi.fn()}
        onSearch={vi.fn()}
        onToggleTheme={vi.fn()}
        onToggleSidebar={vi.fn()}
      />,
    );

    expect(screen.getByText("PROD")).toBeTruthy();
  });
});
