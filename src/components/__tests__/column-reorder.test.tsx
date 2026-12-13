import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  reorderColumnList,
  resolveOrderedColumns,
} from "../DataGrid/useColumnLayout";
import { ColumnPickerMenu } from "../DataGrid/ColumnPickerMenu";
import { DataGridTab } from "../DataGrid/DataGridTab";
import { ResultPane } from "../SqlEditor/ResultPane";
import { ipc, type ExecutionBatchResult, type TablePage } from "../../lib/ipc";
import { useConnectionsStore } from "../../state/connections";

describe("Drag-and-drop column reordering", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1200);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("reorders column lists cleanly with before and after placements", () => {
    expect(reorderColumnList(["id", "name", "email"], "email", "id", "before")).toEqual([
      "email",
      "id",
      "name",
    ]);
    expect(reorderColumnList(["id", "name", "email"], "id", "name", "after")).toEqual([
      "name",
      "id",
      "email",
    ]);
    expect(reorderColumnList(["id", "name"], "id", "id", "before")).toEqual([
      "id",
      "name",
    ]);
  });

  it("resolves saved column order while appending newly added DB columns", () => {
    const resolved = resolveOrderedColumns(
      [{ name: "id" }, { name: "name" }, { name: "email" }, { name: "created_at" }],
      ["email", "id"],
    );
    expect(resolved.map((e) => `${e.column.name}:${e.rawIndex}`)).toEqual([
      "email:2",
      "id:0",
      "name:1",
      "created_at:3",
    ]);
  });

  it("supports drag-and-drop and arrow buttons inside ColumnPickerMenu", () => {
    const onMoveColumn = vi.fn();
    const onMoveByDelta = vi.fn();
    render(
      <ColumnPickerMenu
        columns={[
          { name: "id", dataType: "int", nullable: false, isPrimaryKey: true, isForeignKey: false },
          { name: "email", dataType: "text", nullable: true, isPrimaryKey: false, isForeignKey: false },
        ]}
        hiddenColumns={new Set()}
        pinnedColumns={new Set()}
        onToggleHidden={() => {}}
        onTogglePinned={() => {}}
        onMoveColumn={onMoveColumn}
        onMoveByDelta={onMoveByDelta}
        onReset={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Columns/i }));
    fireEvent.click(screen.getByRole("button", { name: "Move email left" }));
    expect(onMoveByDelta).toHaveBeenCalledWith("email", -1);

    const idRow = screen.getByText("id").closest("[draggable='true']")!;
    const emailRow = screen.getByText("email").closest("[draggable='true']")!;
    fireEvent.dragStart(emailRow);
    fireEvent.dragOver(idRow, { clientY: 0 });
    fireEvent.drop(idRow);
    expect(onMoveColumn).toHaveBeenCalledWith("email", "id", "before");
  });

  it("reorders DataGridTab column headers via drag-and-drop and persists across remounts", async () => {
    useConnectionsStore.setState({
      openConnections: {
        c1: {
          connectionId: "c1",
          profileId: "p-reorder",
          name: "Local",
          engine: "postgres",
          readOnly: false,
        },
      },
    });
    const page: TablePage = {
      columns: [
        { name: "id", dataType: "int", nullable: false, isPrimaryKey: true, isForeignKey: false },
        { name: "name", dataType: "text", nullable: false, isPrimaryKey: false, isForeignKey: false },
        { name: "email", dataType: "text", nullable: true, isPrimaryKey: false, isForeignKey: false },
      ],
      primaryKey: ["id"],
      foreignKeys: [],
      rows: [
        [
          { kind: "int", value: "1" },
          { kind: "text", value: { value: "Ada", truncated: false, byteLen: 3 } },
          { kind: "text", value: { value: "ada@example.com", truncated: false, byteLen: 15 } },
        ],
      ],
      rowKeys: [[["id", { kind: "int", value: "1" }]]],
      page: 1,
      pageSize: 100,
      totalRows: 1,
      totalRowsEstimated: false,
      editable: true,
    };
    const fetchSpy = vi.spyOn(ipc, "fetchTablePage").mockResolvedValue(page);

    const { unmount } = render(
      <DataGridTab
        tab={{
          id: "t-reorder",
          type: "table",
          title: "users",
          profileId: "p-reorder",
          connectionId: "c1",
          schema: "public",
          table: "users",
        }}
      />,
    );

    const emailHeaderBtn = await screen.findByRole("button", { name: "Sort email" });
    const idHeaderBtn = screen.getByRole("button", { name: "Sort id" });
    const emailHeader = emailHeaderBtn.closest("[role='columnheader']")!;
    const idHeader = idHeaderBtn.closest("[role='columnheader']")!;

    fireEvent.dragStart(emailHeader);
    fireEvent.dragOver(idHeader, { clientX: 0 });
    fireEvent.drop(idHeader);

    await waitFor(() => {
      const headers = screen
        .getAllByRole("columnheader")
        .slice(1)
        .map((h) => h.textContent?.trim());
      expect(headers).toEqual(["email", "id", "name"]);
    });

    // Remount to verify localStorage persistence
    unmount();
    render(
      <DataGridTab
        tab={{
          id: "t-reorder-2",
          type: "table",
          title: "users",
          profileId: "p-reorder",
          connectionId: "c1",
          schema: "public",
          table: "users",
        }}
      />,
    );

    await waitFor(() => {
      const headers = screen
        .getAllByRole("columnheader")
        .slice(1)
        .map((h) => h.textContent?.trim());
      expect(headers).toEqual(["email", "id", "name"]);
    });

    fetchSpy.mockRestore();
  });

  it("reorders SQL ResultPane columns via drag-and-drop", () => {
    const batch: ExecutionBatchResult = {
      totalElapsedMs: 5,
      inTransaction: false,
      stoppedOnError: false,
      results: [
        {
          statement: "SELECT a, b, c",
          columns: ["a", "b", "c"],
          rows: [
            [
              { kind: "int", value: "1" },
              { kind: "int", value: "2" },
              { kind: "int", value: "3" },
            ],
          ],
          rowsAffected: null,
          truncated: false,
          rowLimit: 1000,
          elapsedMs: 5,
          error: null,
          resultId: "r-order",
        },
      ],
    };

    render(<ResultPane sessionId="s1" batch={batch} running={false} />);
    const headersBefore = screen
      .getAllByRole("columnheader")
      .map((h) => h.textContent?.trim());
    expect(headersBefore).toEqual(["a", "b", "c"]);

    const colC = screen.getAllByRole("columnheader")[2]!;
    const colA = screen.getAllByRole("columnheader")[0]!;
    fireEvent.dragStart(colC);
    fireEvent.dragOver(colA, { clientX: 0 });
    fireEvent.drop(colA);

    const headersAfter = screen
      .getAllByRole("columnheader")
      .map((h) => h.textContent?.trim());
    expect(headersAfter).toEqual(["c", "a", "b"]);
  });
});
