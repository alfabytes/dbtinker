import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Binary,
  Braces,
  Calendar,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Hash,
  KeyRound,
  Link2,
  PanelRight,
  Pin,
  RotateCcw,
  ToggleLeft,
  Trash2,
  Type,
  Upload,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ipc,
  type CellValue,
  type ColumnInfo,
  type CommitSummary,
  type ForeignKeyInfo,
  type RowKey,
  type SortSpec,
  type TablePage,
  type TablePageRequest,
  type TableTab,
} from "../../lib/ipc";
import { useConnectionsStore } from "../../state/connections";
import { stagedRowId, useStagedEditsStore } from "../../state/staged-edits";
import { toast } from "../../state/toast";
import { useWorkspaceStore } from "../../state/workspace";
import { useMinSpin } from "../../lib/useMinSpin";
import { Modal } from "../ConnectionModal/Modal";
import { CellRenderer } from "./CellRenderer";
import {
  CellInspectorPopover,
  type CellInspectorPopoverProps,
} from "./CellInspectorPopover";
import { CellEditor } from "./CellEditor";
import { CellEditorModal } from "./CellEditorModal";
import { FilterBar } from "./FilterBar";
import { StructureView } from "./StructureView";
import { StagedChangesBar } from "./StagedChangesBar";
import { FkQuickPeekPopover } from "./FkQuickPeekPopover";
import { CopyAsMenu } from "./CopyAsMenu";
import { ColumnPickerMenu } from "./ColumnPickerMenu";
import { ImportDataModal } from "./ImportDataModal";
import { RowInspectorDrawer } from "./RowInspectorDrawer";
import { confirmProductionWrite } from "../../lib/safety-guard";
import { computeColumnStats, formatStatNumber } from "../../lib/grid-stats";
import { DEFAULT_COLUMN_WIDTH, useColumnWidths } from "./useColumnWidths";
import { useColumnLayout, type DropPlacement } from "./useColumnLayout";
import {
  cellText,
  errorText,
  isTruncated,
  needsFullValue,
  shouldUseTextModal,
} from "./cells";
import "./data-grid.css";

type Editing = {
  row: number;
  column: number;
  value: CellValue;
  original: CellValue;
  pk: RowKey;
  insertId?: string;
  mode: "inline" | "modal";
  draft?: string;
};
type Peek = { foreignKey: ForeignKeyInfo; row: CellValue[]; pk: RowKey };
const emptyKey: RowKey = [];
const emptyColumns: ColumnInfo[] = [];
const rowHeight = 34;
const columnWidth = DEFAULT_COLUMN_WIDTH;
export function reasonLabel(reason?: string | null) {
  if (!reason) return "Read-only";
  if (/^read-only\b/i.test(reason)) return reason;
  if (reason === "no_primary_key") return "Read-only (no primary key)";
  if (reason === "view") return "Read-only (view)";
  return `Read-only (${reason.replaceAll("_", " ")})`;
}

function ColumnTypeIcon({ dataType }: { dataType: string }) {
  const normalized = dataType.toLowerCase();
  const props = {
    size: 11,
    "aria-hidden": true as const,
    className: "shrink-0 text-muted-foreground",
  };
  if (
    /\b(tinyint|smallint|mediumint|bigint|integer|int[248]?|serial|bigserial|decimal|numeric|money|float[48]?|real|double)\b/.test(
      normalized,
    )
  ) {
    return <Hash {...props} />;
  }
  if (/\b(bool|boolean)\b/.test(normalized)) {
    return <ToggleLeft {...props} />;
  }
  if (
    /\b(date|time|timestamp|timestamptz|datetime|year|interval)\b/.test(
      normalized,
    )
  ) {
    return <Calendar {...props} />;
  }
  if (/\b(json|jsonb)\b/.test(normalized)) {
    return <Braces {...props} />;
  }
  if (/\b(bytea|blob|binary|varbinary|bit)\b/.test(normalized)) {
    return <Binary {...props} />;
  }
  return <Type {...props} />;
}
const inFlightTablePages = new Map<string, Promise<TablePage>>();

function fetchTablePageDeduped(
  key: string,
  connectionId: string,
  request: TablePageRequest,
): Promise<TablePage> {
  const existing = inFlightTablePages.get(key);
  if (existing) return existing;
  const promise = ipc.fetchTablePage(connectionId, request).finally(() => {
    if (inFlightTablePages.get(key) === promise) {
      inFlightTablePages.delete(key);
    }
  });
  inFlightTablePages.set(key, promise);
  return promise;
}

function formatCommitSummary(summary?: CommitSummary): string {
  if (!summary) return "Changes committed";
  const parts: string[] = [];
  if (summary.inserted > 0) parts.push(`${summary.inserted} inserted`);
  if (summary.updated > 0) parts.push(`${summary.updated} updated`);
  if (summary.deleted > 0) parts.push(`${summary.deleted} deleted`);
  const detail = parts.length ? `Committed ${parts.join(", ")}` : "Changes committed";
  return typeof summary.elapsedMs === "number"
    ? `${detail} (${summary.elapsedMs}ms)`
    : detail;
}

export function DataGridTab({ tab }: { tab: TableTab }) {
  const pageSizeId = useId();
  const [view, setView] = useState<"data" | "structure">(
    tab.initialView ?? "data",
  );
  const [structureDirty, setStructureDirty] = useState(false);
  const [request, setRequest] = useState<TablePageRequest>({
    schema: tab.schema,
    table: tab.table,
    filters: tab.filters ?? [],
    rawWhere: null,
    sorts: [],
    page: 1,
    pageSize: 100,
  });
  const [page, setPage] = useState<TablePage>();
  const [loading, setLoading] = useState(true);
  const [refreshTick, setRefreshTick] = useState(0);
  const { spinning: minSpinning, trigger: triggerRefreshSpin } =
    useMinSpin(false);
  const [localError, setError] = useState("");
  const [previewBusy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [editing, setEditing] = useState<Editing>();
  const [selectedCell, setSelectedCell] = useState<{
    row: number;
    column: number;
  } | null>(null);
  const [selectedRowIds, setSelectedRowIds] = useState<string[]>([]);
  const lastSelectedRowRef = useRef<number | null>(null);
  const [inspector, setInspector] =
    useState<Omit<CellInspectorPopoverProps, "onClose">>();
  const [peek, setPeek] = useState<Peek>();
  const [preview, setPreview] = useState<string[]>();
  const [importOpen, setImportOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [draggingCol, setDraggingCol] = useState<string | null>(null);
  const [dropColTarget, setDropColTarget] = useState<{
    name: string;
    placement: DropPlacement;
  } | null>(null);
  const [transition, setTransition] = useState<() => void>();
  const viewport = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const loadVersion = useRef(0);
  const editRequest = useRef(0);
  const edits = useStagedEditsStore((state) => state.tabs[tab.id]);
  const commitState = useStagedEditsStore((state) => state.commits[tab.id]);
  const closing = useStagedEditsStore((state) => !!state.closingTabs["*"]);
  const busy = previewBusy || !!commitState?.pending || closing;
  const revision = commitState?.revision ?? 0;
  const error =
    localError || (commitState?.error ? errorText(commitState.error) : "");
  const locked = () =>
    !!useStagedEditsStore.getState().commits[tab.id]?.pending ||
    !!useStagedEditsStore.getState().closingTabs["*"];
  function cancelEdit() {
    editRequest.current++;
    setEditing(undefined);
  }
  const count = useStagedEditsStore((state) => state.pendingCount(tab.id));
  const connection = useConnectionsStore((state) =>
    tab.connectionId ? state.openConnections[tab.connectionId] : undefined,
  );
  const editable =
    !!page?.editable && !connection?.readOnly && tab.objectKind !== "view";
  const disabled = busy || loading;
  useEffect(() => {
    if (tab.initialView && tab.viewNonce !== undefined) {
      setView(tab.initialView);
    }
  }, [tab.initialView, tab.viewNonce]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      editRequest.current++;
    };
  }, []);
  useEffect(() => {
    const version = ++loadVersion.current;
    setLoading(true);
    setError("");
    cancelEdit();
    setSelectedCell(null);
    setSelectedRowIds([]);
    lastSelectedRowRef.current = null;
    if (!tab.connectionId) {
      setLoading(false);
      return;
    }
    const fetchKey = `${tab.id}:${tab.connectionId}:${revision}:${refreshTick}:${JSON.stringify(request)}`;
    void fetchTablePageDeduped(fetchKey, tab.connectionId, request)
      .then((result) => {
        if (version === loadVersion.current && mounted.current) {
          setPage(result);
          viewport.current?.scrollTo?.({ top: 0, left: 0 });
        }
      })
      .catch((reason) => {
        if (version === loadVersion.current && mounted.current) {
          setPage(undefined);
          const message = errorText(reason);
          setError(message);
          toast.error(message);
        }
      })
      .finally(() => {
        if (version === loadVersion.current && mounted.current)
          setLoading(false);
      });
    return () => {
      loadVersion.current++;
      editRequest.current++;
    };
  }, [tab.connectionId, request, revision, refreshTick]);
  const columns = page?.columns ?? emptyColumns;
  const layoutScopeKey = `${tab.profileId}:${tab.schema ?? ""}:${tab.table}`;
  const {
    orderedColumns,
    displayColumns,
    hiddenSet: hiddenColumns,
    pinnedSet: pinnedColumns,
    hasCustom: hasCustomLayout,
    moveColumn,
    moveColumnByDelta,
    toggleHidden: toggleColumnHidden,
    togglePinned: toggleColumnPinned,
    reset: resetColumnLayout,
  } = useColumnLayout(layoutScopeKey, columns);
  const {
    widths: columnWidths,
    resizingKey: resizingColumn,
    getWidth: getColumnWidth,
    startResize: startColumnResize,
    autoFit: autoFitColumn,
  } = useColumnWidths(`table:${tab.id}`, columnWidth);
  const totalRowCount = (page?.rows.length ?? 0) + (edits?.inserts.length ?? 0);
  const rowVirtualizer = useVirtualizer({
    count: totalRowCount,
    getScrollElement: () => viewport.current,
    estimateSize: () => rowHeight,
    overscan: 8,
  });
  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: displayColumns.length + 1,
    getScrollElement: () => viewport.current,
    estimateSize: (index) => {
      if (index === 0) return 42;
      const entry = displayColumns[index - 1];
      return entry ? getColumnWidth(entry.column.name) : columnWidth;
    },
    overscan: 2,
  });
  const columnVirtualizerRef = useRef(columnVirtualizer);
  columnVirtualizerRef.current = columnVirtualizer;
  useLayoutEffect(() => {
    columnVirtualizerRef.current.measure();
  }, [columnWidths, displayColumns]);
  const rowDescriptors = useMemo(() => {
    const existingCount = page?.rows.length ?? 0;
    const inserts = edits?.inserts ?? [];
    const list: Array<{
      index: number;
      id: string;
      pk: RowKey;
      insertId?: string;
      deleted: boolean;
      canDelete: boolean;
    }> = [];
    for (let index = 0; index < existingCount; index++) {
      const pk = page?.rowKeys[index] ?? emptyKey;
      const id = pk.length ? stagedRowId(pk) : `row-${index}`;
      list.push({
        index,
        id,
        pk,
        deleted: !!edits?.deletes[id],
        canDelete: editable && pk.length > 0,
      });
    }
    for (let offset = 0; offset < inserts.length; offset++) {
      const insert = inserts[offset]!;
      list.push({
        index: existingCount + offset,
        id: insert.id,
        pk: emptyKey,
        insertId: insert.id,
        deleted: !!edits?.deletes[insert.id],
        canDelete: editable,
      });
    }
    return list;
  }, [page, edits, editable]);
  const selectedRowSet = useMemo(
    () => new Set(selectedRowIds),
    [selectedRowIds],
  );
  const selectedRows = useMemo(
    () => rowDescriptors.filter((entry) => selectedRowSet.has(entry.id)),
    [rowDescriptors, selectedRowSet],
  );
  const allRowsSelected =
    rowDescriptors.length > 0 && selectedRows.length === rowDescriptors.length;
  const someRowsSelected = selectedRows.length > 0 && !allRowsSelected;
  const deletableSelectedRows = selectedRows.filter((entry) => entry.canDelete);
  const allSelectedDeleted =
    deletableSelectedRows.length > 0 &&
    deletableSelectedRows.every((entry) => entry.deleted);

  const activeColStats = useMemo(() => {
    if (!page || selectedCell == null) return null;
    const col = columns[selectedCell.column];
    if (!col) return null;
    const existingCount = page.rows.length;
    const targetEntries =
      selectedRows.length > 0 ? selectedRows : rowDescriptors;
    const values: Array<CellValue | undefined> = targetEntries.map((entry) => {
      if (entry.insertId) {
        const ins = edits?.inserts[entry.index - existingCount];
        return (
          ins?.values.find(([name]) => name === col.name)?.[1] ?? {
            kind: "null",
          }
        );
      }
      return (
        edits?.edits[entry.id]?.cells[col.name]?.value ??
        page.rows[entry.index]?.[selectedCell.column]
      );
    });
    return {
      columnName: col.name,
      scope: selectedRows.length > 0 ? "selected" : "page",
      stats: computeColumnStats(values),
    };
  }, [page, columns, selectedCell, selectedRows, rowDescriptors, edits]);

  const copyPayload = useMemo(() => {
    const colNames = displayColumns.map((entry) => entry.column.name);
    const existingCount = page?.rows.length ?? 0;
    const inserts = edits?.inserts ?? [];
    const targetEntries =
      selectedRows.length > 0 ? selectedRows : rowDescriptors;
    const rows = targetEntries.map((entry) => {
      if (entry.insertId) {
        const ins = inserts[entry.index - existingCount];
        return displayColumns.map(
          ({ column: col }) =>
            ins?.values.find(([name]) => name === col.name)?.[1] ??
            ({ kind: "null" } as CellValue),
        );
      }
      const baseRow = page?.rows[entry.index] ?? [];
      const rowEdits = edits?.edits[entry.id]?.cells;
      return displayColumns.map(
        ({ column: col, rawIndex }) =>
          rowEdits?.[col.name]?.value ??
          baseRow[rawIndex] ??
          ({ kind: "null" } as CellValue),
      );
    });
    return { colNames, rows };
  }, [displayColumns, page, edits, selectedRows, rowDescriptors]);

  function toggleRowSelection(rowIndex: number, shiftKey: boolean) {
    const target = rowDescriptors[rowIndex];
    if (!target) return;
    if (
      shiftKey &&
      lastSelectedRowRef.current !== null &&
      lastSelectedRowRef.current < rowDescriptors.length
    ) {
      const start = Math.min(lastSelectedRowRef.current, rowIndex);
      const end = Math.max(lastSelectedRowRef.current, rowIndex);
      const rangeIds = rowDescriptors
        .slice(start, end + 1)
        .map((entry) => entry.id);
      setSelectedRowIds((prev) => Array.from(new Set([...prev, ...rangeIds])));
    } else {
      setSelectedRowIds((prev) =>
        prev.includes(target.id)
          ? prev.filter((item) => item !== target.id)
          : [...prev, target.id],
      );
    }
    lastSelectedRowRef.current = rowIndex;
  }

  function toggleSelectAllRows() {
    if (allRowsSelected) {
      setSelectedRowIds([]);
      lastSelectedRowRef.current = null;
    } else {
      setSelectedRowIds(rowDescriptors.map((entry) => entry.id));
    }
  }

  function applySelectedRowsDeleteOrRestore() {
    if (disabled || deletableSelectedRows.length === 0) return;
    cancelEdit();
    const store = useStagedEditsStore.getState();
    for (const entry of deletableSelectedRows) {
      if (allSelectedDeleted || !entry.deleted) {
        store.toggleDeleteRow(tab.id, entry.insertId ?? entry.pk);
      }
    }
    setSelectedRowIds([]);
    lastSelectedRowRef.current = null;
  }
  async function commit(): Promise<boolean> {
    if (busyRef.current || locked() || !editable || !tab.connectionId)
      return false;
    const pendingOpsCount = useStagedEditsStore.getState().pendingCount(tab.id);
    if (
      pendingOpsCount > 0 &&
      !confirmProductionWrite(
        connection,
        `commit ${pendingOpsCount} staged edit${pendingOpsCount === 1 ? "" : "s"} to "${tab.table}"`,
      )
    ) {
      return false;
    }
    setError("");
    cancelEdit();
    let summary: CommitSummary | undefined;
    const ok = await useStagedEditsStore
      .getState()
      .commitTab(tab.id, async (ops) => {
        summary = await ipc.commitStagedChanges(
          tab.connectionId!,
          tab.schema,
          tab.table,
          ops,
        );
      });
    if (ok) {
      toast.success(formatCommitSummary(summary));
    } else {
      const commitErr = useStagedEditsStore.getState().commits[tab.id]?.error;
      if (commitErr) toast.error(errorText(commitErr));
    }
    return ok;
  }
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === "s" &&
        useWorkspaceStore.getState().activeTabId === tab.id &&
        !document.querySelector('[role="dialog"]')
      ) {
        event.preventDefault();
        void commit();
      }
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  });
  function guard(action: () => void) {
    if (busyRef.current || locked() || loading) return;
    if (useStagedEditsStore.getState().pendingCount(tab.id)) {
      setTransition(() => action);
      return;
    }
    action();
  }
  function refreshTable() {
    cancelEdit();
    guard(() => {
      cancelEdit();
      triggerRefreshSpin();
      setRefreshTick((tick) => tick + 1);
    });
  }
  function changeRequest(next: TablePageRequest) {
    cancelEdit();
    guard(() => {
      cancelEdit();
      setRequest(next);
      useWorkspaceStore
        .getState()
        .updateTab(tab.id, { filters: next.filters, rawWhere: null });
    });
  }
  async function previewSql() {
    if (!tab.connectionId || busyRef.current || locked()) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const sql = await ipc.previewStagedChanges(
        tab.connectionId,
        tab.schema,
        tab.table,
        useStagedEditsStore.getState().toStagedOps(tab.id),
      );
      if (mounted.current) setPreview(sql);
    } catch (reason) {
      const message = errorText(reason);
      if (mounted.current) setError(message);
      toast.error(message);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  function fullCell(column: string, pk: RowKey) {
    return () =>
      ipc.fetchTableCellValue(tab.connectionId!, {
        schema: tab.schema,
        table: tab.table,
        column,
        pk,
      });
  }
  async function startEdit(
    row: number,
    col: number,
    value: CellValue,
    pk: RowKey,
    insertId?: string,
  ) {
    const requestId = ++editRequest.current;
    const column = columns[col];
    if (
      disabled ||
      !editable ||
      locked() ||
      (!insertId && !pk.length) ||
      column.isGenerated ||
      value.kind === "binary" ||
      (pk.length && edits?.deletes[stagedRowId(pk)])
    )
      return;
    const version = loadVersion.current;
    try {
      const full = isTruncated(value)
        ? await fullCell(column.name, pk)()
        : value;
      if (
        mounted.current &&
        version === loadVersion.current &&
        requestId === editRequest.current &&
        !locked() &&
        !busyRef.current
      )
        setEditing({
          row,
          column: col,
          value: full,
          original: full,
          pk,
          insertId,
          mode: shouldUseTextModal(column, full) ? "modal" : "inline",
        });
    } catch (reason) {
      if (mounted.current && requestId === editRequest.current) {
        const message = errorText(reason);
        setError(message);
        toast.error(message);
      }
    }
  }
  function saveCell(value: CellValue, move?: "next" | "prev") {
    if (!editing || !editable || busyRef.current || locked()) return;
    const targetRow = editing.row;
    const targetCol = editing.column;
    const store = useStagedEditsStore.getState();
    if (editing.insertId)
      store.updateInsertedCell(
        tab.id,
        editing.insertId,
        columns[editing.column].name,
        value,
      );
    else
      store.stageCellEdit(
        tab.id,
        editing.pk,
        columns[editing.column].name,
        editing.original,
        value,
      );
    cancelEdit();
    if (move === "next") focusCell(targetRow, targetCol + 1);
    else if (move === "prev") focusCell(targetRow, targetCol - 1);
  }
  function sort(column: ColumnInfo, additive: boolean) {
    const previous = request.sorts?.find((sort) => sort.column === column.name);
    let next: SortSpec[] = [];
    if (additive) {
      next = (request.sorts ?? []).flatMap((sort) =>
        sort.column !== column.name
          ? [sort]
          : sort.desc
            ? []
            : [{ ...sort, desc: true }],
      );
      if (!previous) next.push({ column: column.name, desc: false });
    } else if (!previous?.desc)
      next = [{ column: column.name, desc: !!previous }];
    changeRequest({ ...request, page: 1, sorts: next });
  }
  function focusCell(row: number, col: number) {
    if (row < 0 || row >= totalRowCount || col < 0 || col >= columns.length)
      return;
    setSelectedCell({ row, column: col });
    rowVirtualizer.scrollToIndex(row);
    columnVirtualizer.scrollToIndex(col + 1);
    requestAnimationFrame(() =>
      viewport.current
        ?.querySelector<HTMLElement>(
          `[data-row="${row}"][data-column="${col}"]`,
        )
        ?.focus(),
    );
  }
  const totalPages =
    page?.totalRows != null
      ? Math.max(1, Math.ceil(page.totalRows / request.pageSize))
      : null;
  const isLastPage =
    disabled ||
    !page ||
    (page.totalRows != null && !page.totalRowsEstimated
      ? request.page >= (totalPages ?? 1)
      : page.rows.length < request.pageSize);
  return (
    <section
      className="data-grid-tab"
      role="region"
      aria-label={`${tab.table} data`}
    >
      {view === "structure" ? (
        <StructureView tab={tab} onDirtyChange={setStructureDirty} />
      ) : (
        <>
          <FilterBar
            key={`${tab.id}:${JSON.stringify(request.filters ?? [])}`}
            columns={columns}
            primaryKey={page?.primaryKey}
            filters={request.filters ?? []}
            disabled={disabled}
            onRefresh={refreshTable}
            refreshing={loading || minSpinning}
            onApply={(filters) =>
              changeRequest({ ...request, filters, rawWhere: null, page: 1 })
            }
            actions={
              <>
                <CopyAsMenu
                  columns={copyPayload.colNames}
                  rows={copyPayload.rows}
                  rowCountLabel={
                    selectedRows.length > 0
                      ? String(selectedRows.length)
                      : undefined
                  }
                  tableName={tab.table}
                  schema={tab.schema}
                  engine={connection?.engine}
                  disabled={disabled}
                />
                <ColumnPickerMenu
                  columns={orderedColumns}
                  hiddenColumns={hiddenColumns}
                  pinnedColumns={pinnedColumns}
                  hasCustomOrder={hasCustomLayout}
                  disabled={disabled}
                  onToggleHidden={toggleColumnHidden}
                  onTogglePinned={toggleColumnPinned}
                  onMoveColumn={moveColumn}
                  onMoveByDelta={moveColumnByDelta}
                  onReset={resetColumnLayout}
                />
                <Button
                  type="button"
                  variant={inspectorOpen ? "secondary" : "outline"}
                  size="sm"
                  disabled={disabled || totalRowCount === 0}
                  aria-pressed={inspectorOpen}
                  title="Inspect selected row vertically"
                  onClick={() => setInspectorOpen((open) => !open)}
                >
                  <PanelRight size={12} aria-hidden="true" />
                  Inspect Row
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled || !editable || !tab.connectionId}
                  title={
                    editable
                      ? "Import CSV or JSON rows"
                      : "Read-only table"
                  }
                  onClick={() => setImportOpen(true)}
                >
                  <Upload size={12} aria-hidden="true" />
                  Import
                </Button>
                <Button
                  type="button"
                  variant="default"
                  size="sm"
                  disabled={disabled || !editable}
                  onClick={() =>
                    useStagedEditsStore.getState().stageInsertRow(tab.id)
                  }
                >
                  + Insert Data
                </Button>
                {selectedRows.length > 0 && (
                  <Button
                    type="button"
                    variant={allSelectedDeleted ? "outline" : "destructive"}
                    size="sm"
                    disabled={disabled || deletableSelectedRows.length === 0}
                    aria-label={
                      allSelectedDeleted
                        ? "Restore selected rows"
                        : "Delete selected rows"
                    }
                    title={
                      deletableSelectedRows.length === 0
                        ? "Read-only or primary key required"
                        : allSelectedDeleted
                          ? "Restore selected rows"
                          : "Stage deletion for selected rows"
                    }
                    onClick={applySelectedRowsDeleteOrRestore}
                  >
                    {allSelectedDeleted ? (
                      <>
                        <RotateCcw size={13} aria-hidden="true" />
                        Restore ({selectedRows.length})
                      </>
                    ) : (
                      <>
                        <Trash2 size={13} aria-hidden="true" />
                        Delete ({selectedRows.length})
                      </>
                    )}
                  </Button>
                )}
              </>
            }
          />
          {loading && (
            <div className="grid-loading" role="status">
              Loading rows…
            </div>
          )}
          <div className="flex min-h-0 flex-1 overflow-hidden">
          <div
            className="grid-viewport min-w-0 flex-1"
            ref={viewport}
            role="grid"
            aria-label={tab.table}
            aria-busy={loading}
            aria-rowcount={totalRowCount + 1}
            aria-colcount={displayColumns.length + 1}
          >
            <div
              style={{
                height: rowVirtualizer.getTotalSize() + rowHeight,
                width: columnVirtualizer.getTotalSize(),
                position: "relative",
              }}
            >
              <div
                className="grid-header"
                role="row"
                aria-rowindex={1}
                style={{
                  height: rowHeight,
                  width: columnVirtualizer.getTotalSize(),
                }}
              >
                {columnVirtualizer.getVirtualItems().map((virtual) => {
                  const displayEntry = displayColumns[virtual.index - 1];
                  const column = displayEntry?.column;
                  const rawColIdx = displayEntry?.rawIndex ?? -1;
                  const isPinned = Boolean(displayEntry?.pinned);
                  const spec = request.sorts?.find(
                    (item) => item.column === column?.name,
                  );
                  const priority =
                    (request.sorts?.findIndex(
                      (item) => item.column === column?.name,
                    ) ?? -1) + 1;
                  const isDraggingHeader =
                    !!column && draggingCol === column.name;
                  const isDropBefore =
                    !!column &&
                    dropColTarget?.name === column.name &&
                    dropColTarget.placement === "before" &&
                    draggingCol !== column.name;
                  const isDropAfter =
                    !!column &&
                    dropColTarget?.name === column.name &&
                    dropColTarget.placement === "after" &&
                    draggingCol !== column.name;
                  return (
                    <div
                      key={virtual.key}
                      role="columnheader"
                      aria-colindex={virtual.index + 1}
                      aria-sort={
                        spec
                          ? spec.desc
                            ? "descending"
                            : "ascending"
                          : undefined
                      }
                      draggable={Boolean(column) && !disabled && !resizingColumn}
                      onDragStart={(event) => {
                        if (!column || resizingColumn) {
                          event.preventDefault();
                          return;
                        }
                        setDraggingCol(column.name);
                        event.dataTransfer?.setData("text/plain", column.name);
                        if (event.dataTransfer) {
                          event.dataTransfer.effectAllowed = "move";
                        }
                      }}
                      onDragOver={(event) => {
                        if (!column) return;
                        event.preventDefault();
                        const rect =
                          event.currentTarget.getBoundingClientRect();
                        const placement: DropPlacement =
                          !Number.isFinite(event.clientX) ||
                          event.clientX <= rect.left + rect.width / 2
                            ? "before"
                            : "after";
                        setDropColTarget({ name: column.name, placement });
                      }}
                      onDrop={(event) => {
                        if (!column) return;
                        event.preventDefault();
                        const from =
                          draggingCol ||
                          event.dataTransfer?.getData("text/plain") ||
                          "";
                        const placement = dropColTarget?.placement ?? "before";
                        setDraggingCol(null);
                        setDropColTarget(null);
                        if (from && from !== column.name) {
                          moveColumn(from, column.name, placement);
                        }
                      }}
                      onDragEnd={() => {
                        setDraggingCol(null);
                        setDropColTarget(null);
                      }}
                      className={`grid-header-cell${column ? " col-draggable" : ""}${isPinned ? " bg-primary/5" : ""}${isDraggingHeader ? " col-dragging" : ""}${isDropBefore ? " col-drop-before" : ""}${isDropAfter ? " col-drop-after" : ""}`}
                      style={{
                        position: "absolute",
                        left: virtual.start,
                        width: virtual.size,
                        height: rowHeight,
                      }}
                    >
                      {column ? (
                        (() => {
                          const isFk =
                            column.isForeignKey ||
                            !!page?.foreignKeys.some((fk) =>
                              fk.columns.includes(column.name),
                            );
                          const headerTooltip = `${column.name} · ${column.dataType}${column.nullable ? "" : " NOT NULL"}${column.isPrimaryKey ? " · PK" : ""}${isFk ? " · FK" : ""}${isPinned ? " · Pinned" : ""} — Drag to reorder; click to sort; Shift+Click adds a sort column`;
                          return (
                            <>
                              <button
                                disabled={disabled}
                                title={headerTooltip}
                                aria-label={`Sort ${column.name}`}
                                onClick={(event) => sort(column, event.shiftKey)}
                              >
                                {isPinned && (
                                  <Pin
                                    size={10}
                                    aria-hidden="true"
                                    className="shrink-0 text-primary"
                                  />
                                )}
                                {column.isPrimaryKey && (
                                  <KeyRound
                                    size={11}
                                    aria-hidden="true"
                                    className="shrink-0 text-amber-400"
                                  />
                                )}
                                {isFk && (
                                  <Link2
                                    size={11}
                                    aria-hidden="true"
                                    className="shrink-0 text-[#8c0dce] dark:text-[#c064f5]"
                                  />
                                )}
                                <ColumnTypeIcon dataType={column.dataType} />
                                <span className="truncate font-medium text-foreground">
                                  {column.name}
                                </span>
                                {spec && (
                                  <span className="ml-auto shrink-0 text-[10px] text-muted-foreground">
                                    {spec.desc ? "↓" : "↑"}
                                    {priority}
                                  </span>
                                )}
                              </button>
                              <div
                                role="separator"
                                aria-orientation="vertical"
                                aria-label={`Resize ${column.name}`}
                                draggable={false}
                                className={`grid-col-resizer${resizingColumn === column.name ? " active" : ""}`}
                                onMouseDown={(event) =>
                                  startColumnResize(
                                    column.name,
                                    event,
                                    virtual.size,
                                  )
                                }
                                onClick={(event) => event.stopPropagation()}
                                onDoubleClick={(event) => {
                                  event.stopPropagation();
                                  const samples = (page?.rows ?? [])
                                    .slice(0, 100)
                                    .map((r) => {
                                      const cell = r[rawColIdx];
                                      return cell ? cellText(cell) : "";
                                    });
                                  autoFitColumn(
                                    column.name,
                                    column.name,
                                    samples,
                                    isFk ? 58 : 28,
                                  );
                                }}
                              />
                            </>
                          );
                        })()
                      ) : (
                        <div className="row-select-cell">
                          <Checkbox
                            aria-label="Select all rows"
                            checked={
                              allRowsSelected
                                ? true
                                : someRowsSelected
                                  ? "indeterminate"
                                  : false
                            }
                            disabled={disabled || rowDescriptors.length === 0}
                            onCheckedChange={toggleSelectAllRows}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
              {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                const rowIndex = virtualRow.index;
                const inserted =
                  edits?.inserts[rowIndex - (page?.rows.length ?? 0)];
                const row = inserted
                  ? columns.map(
                      (column) =>
                        inserted.values.find(
                          ([name]) => name === column.name,
                        )?.[1] ?? ({ kind: "null" } as CellValue),
                    )
                  : page!.rows[rowIndex];
                const pk = inserted
                  ? emptyKey
                  : (page?.rowKeys[rowIndex] ?? emptyKey);
                const id =
                  inserted?.id ??
                  (pk.length ? stagedRowId(pk) : `row-${rowIndex}`);
                const deleted = !!edits?.deletes[id];
                const rowSelected = selectedRowSet.has(id);
                return (
                  <div
                    key={id}
                    role="row"
                    aria-rowindex={rowIndex + 2}
                    aria-selected={rowSelected || undefined}
                    className={`grid-row${rowIndex % 2 === 1 ? " row-alt" : ""}${inserted ? " inserted" : ""}${deleted ? " deleted" : ""}${rowSelected ? " row-selected" : ""}`}
                    style={{
                      position: "absolute",
                      top: virtualRow.start + rowHeight,
                      height: rowHeight,
                      width: columnVirtualizer.getTotalSize(),
                    }}
                  >
                    {columnVirtualizer
                      .getVirtualItems()
                      .map((virtualColumn) => {
                        const displayEntry = displayColumns[virtualColumn.index - 1];
                        const colIndex = displayEntry?.rawIndex ?? -1;
                        const column = displayEntry?.column;
                        const isPinned = Boolean(displayEntry?.pinned);
                        const style = {
                          position: "absolute" as const,
                          left: virtualColumn.start,
                          width: virtualColumn.size,
                          height: rowHeight,
                        };
                        if (!column)
                          return (
                            <div
                              role="gridcell"
                              aria-colindex={1}
                              key="actions"
                              className="grid-cell row-actions"
                              style={style}
                            >
                              <Checkbox
                                aria-label={`Select row ${rowIndex + 1}`}
                                checked={rowSelected}
                                disabled={disabled}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  toggleRowSelection(rowIndex, event.shiftKey);
                                }}
                              />
                            </div>
                          );
                        const changed = edits?.edits[id]?.cells[column.name];
                        const value = changed?.value ?? row[colIndex];
                        const active =
                          editing?.mode === "inline" &&
                          editing.row === rowIndex &&
                          editing.column === colIndex;
                        const selected =
                          selectedCell?.row === rowIndex &&
                          selectedCell?.column === colIndex;
                        const fks = inserted
                          ? []
                          : page!.foreignKeys.filter(
                              (fk) =>
                                fk.columns.includes(column.name) &&
                                fk.columns.length ===
                                  fk.referencedColumns.length &&
                                fk.columns.every((name) => {
                                  const cell =
                                    edits?.edits[id]?.cells[name]?.value ??
                                    row[
                                      columns.findIndex(
                                        (item) => item.name === name,
                                      )
                                    ];
                                  return (
                                    cell &&
                                    cell.kind !== "null" &&
                                    (!needsFullValue(cell) || pk.length > 0)
                                  );
                                }),
                            );
                        return (
                          <div
                            key={column.name}
                            role="gridcell"
                            tabIndex={0}
                            data-row={rowIndex}
                            data-column={colIndex}
                            aria-colindex={virtualColumn.index + 1}
                            aria-label={`${column.name}: ${cellText(value)}`}
                            aria-selected={selected || undefined}
                            aria-readonly={
                              !editable ||
                              (!inserted && !pk.length) ||
                              !!column.isGenerated ||
                              value.kind === "binary"
                            }
                            className={`grid-cell ${changed ? "modified" : ""} ${selected ? "selected" : ""} ${active ? "editing" : ""} ${isPinned ? "bg-primary/[0.03]" : ""}`}
                            style={style}
                            onClick={() =>
                              setSelectedCell({ row: rowIndex, column: colIndex })
                            }
                            onFocus={() =>
                              setSelectedCell({ row: rowIndex, column: colIndex })
                            }
                            onDoubleClick={() => {
                              setSelectedCell({ row: rowIndex, column: colIndex });
                              void startEdit(
                                rowIndex,
                                colIndex,
                                value,
                                pk,
                                inserted?.id,
                              );
                            }}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") {
                                cancelEdit();
                                return;
                              }
                              if (
                                active ||
                                (event.target as HTMLElement).closest(
                                  "button, input, textarea",
                                )
                              )
                                return;
                              if (event.key === "Enter") {
                                event.preventDefault();
                                void startEdit(
                                  rowIndex,
                                  colIndex,
                                  value,
                                  pk,
                                  inserted?.id,
                                );
                              }
                              if (
                                [
                                  "ArrowDown",
                                  "ArrowUp",
                                  "ArrowLeft",
                                  "ArrowRight",
                                ].includes(event.key)
                              ) {
                                event.preventDefault();
                                focusCell(
                                  rowIndex +
                                    (event.key === "ArrowDown"
                                      ? 1
                                      : event.key === "ArrowUp"
                                        ? -1
                                        : 0),
                                  colIndex +
                                    (event.key === "ArrowRight"
                                      ? 1
                                      : event.key === "ArrowLeft"
                                        ? -1
                                        : 0),
                                );
                              }
                              if (
                                (event.key === "Delete" ||
                                  event.key === "Backspace") &&
                                column.nullable &&
                                editable &&
                                (inserted || pk.length) &&
                                !deleted &&
                                !column.isGenerated &&
                                !disabled
                              ) {
                                event.preventDefault();
                                cancelEdit();
                                const store = useStagedEditsStore.getState();
                                if (inserted) {
                                  store.updateInsertedCell(
                                    tab.id,
                                    inserted.id,
                                    column.name,
                                    { kind: "null" },
                                  );
                                } else {
                                  store.stageCellEdit(
                                    tab.id,
                                    pk,
                                    column.name,
                                    value,
                                    { kind: "null" },
                                  );
                                }
                              }
                            }}
                          >
                            {active ? (
                              <CellEditor
                                value={editing.value}
                                column={column}
                                onSave={saveCell}
                                onCancel={cancelEdit}
                                onExpandToModal={(draft) =>
                                  setEditing((prev) =>
                                    prev
                                      ? { ...prev, mode: "modal", draft }
                                      : prev,
                                  )
                                }
                              />
                            ) : (
                              <>
                                {inserted &&
                                !inserted.values.some(
                                  ([name]) => name === column.name,
                                ) ? (
                                  <span className="cell-default">DEFAULT</span>
                                ) : (
                                  <CellRenderer
                                    value={value}
                                    onInspect={
                                      pk.length && tab.connectionId
                                        ? () =>
                                            setInspector({
                                              value,
                                              loadFull: fullCell(
                                                column.name,
                                                pk,
                                              ),
                                            })
                                        : undefined
                                    }
                                  />
                                )}
                                {fks.map((fk) => (
                                  <button
                                    type="button"
                                    className="fk-badge"
                                    key={fk.name}
                                    aria-label={`Peek ${fk.name} from ${column.name}`}
                                    title={`Peek ${fk.referencedTable} (${fk.name})`}
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      setPeek({
                                        foreignKey: fk,
                                        row: row.map(
                                          (cell, index) =>
                                            edits?.edits[id]?.cells[
                                              columns[index].name
                                            ]?.value ?? cell,
                                        ),
                                        pk,
                                      });
                                    }}
                                  >
                                    <Link2 size={11} aria-hidden="true" />
                                  </button>
                                ))}
                              </>
                            )}
                          </div>
                        );
                      })}
                  </div>
                );
              })}
            </div>
            {!loading && page && !totalRowCount && (
              <p className="grid-empty">No rows.</p>
            )}
          </div>
          {inspectorOpen &&
            totalRowCount > 0 &&
            (() => {
              const targetIdx = Math.min(
                totalRowCount - 1,
                Math.max(
                  0,
                  selectedCell?.row ??
                    selectedRows[0]?.index ??
                    0,
                ),
              );
              const existingCount = page?.rows.length ?? 0;
              const insertedRow = edits?.inserts[targetIdx - existingCount];
              const pk = insertedRow
                ? emptyKey
                : (page?.rowKeys[targetIdx] ?? emptyKey);
              const rowId =
                insertedRow?.id ??
                (pk.length ? stagedRowId(pk) : `row-${targetIdx}`);
              const rowValues: CellValue[] = insertedRow
                ? columns.map(
                    (col) =>
                      insertedRow.values.find(([name]) => name === col.name)?.[1] ??
                      ({ kind: "null" } as CellValue),
                  )
                : columns.map(
                    (col, colIdx) =>
                      edits?.edits[rowId]?.cells[col.name]?.value ??
                      page?.rows[targetIdx]?.[colIdx] ??
                      ({ kind: "null" } as CellValue),
                  );
              return (
                <RowInspectorDrawer
                  rowIndex={targetIdx}
                  totalRows={totalRowCount}
                  columns={columns}
                  values={rowValues}
                  editable={editable && (Boolean(insertedRow) || pk.length > 0)}
                  onPrevRow={() =>
                    setSelectedCell({
                      row: Math.max(0, targetIdx - 1),
                      column: selectedCell?.column ?? 0,
                    })
                  }
                  onNextRow={() =>
                    setSelectedCell({
                      row: Math.min(totalRowCount - 1, targetIdx + 1),
                      column: selectedCell?.column ?? 0,
                    })
                  }
                  onEditField={(colIndex) => {
                    const cellVal = rowValues[colIndex];
                    if (cellVal) {
                      setSelectedCell({ row: targetIdx, column: colIndex });
                      void startEdit(
                        targetIdx,
                        colIndex,
                        cellVal,
                        pk,
                        insertedRow?.id,
                      );
                    }
                  }}
                  onClose={() => setInspectorOpen(false)}
                />
              );
            })()}
          </div>
        </>
      )}
      <div className="grid-pagination">
        <div
          role="tablist"
          aria-label="Table view"
          className="flex items-center gap-1.5 justify-self-start"
        >
          <Button
            type="button"
            role="tab"
            size="sm"
            variant="secondary"
            aria-selected={view === "data"}
            className={
              view === "data"
                ? "border-primary/40 bg-primary/15 text-primary hover:bg-primary/20 dark:bg-primary/22 dark:text-[#d084ff] dark:hover:bg-primary/28"
                : undefined
            }
            onClick={() => {
              if (
                view === "structure" &&
                structureDirty &&
                !window.confirm(
                  "Discard unsaved schema changes and switch to Data?",
                )
              ) {
                return;
              }
              cancelEdit();
              setStructureDirty(false);
              setView("data");
            }}
          >
            Data
          </Button>
          <Button
            type="button"
            role="tab"
            size="sm"
            variant="secondary"
            aria-selected={view === "structure"}
            className={
              view === "structure"
                ? "border-primary/40 bg-primary/15 text-primary hover:bg-primary/20 dark:bg-primary/22 dark:text-[#d084ff] dark:hover:bg-primary/28"
                : undefined
            }
            onClick={() => {
              cancelEdit();
              setView("structure");
            }}
          >
            Structure
          </Button>
        </div>
        {view === "data" ? (
          <>
            <div className="flex items-center gap-1 justify-self-center">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="First page"
                title="First page"
                disabled={disabled || request.page <= 1}
                onClick={() => changeRequest({ ...request, page: 1 })}
              >
                <ChevronsLeft size={14} aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Previous page"
                title="Previous page"
                disabled={disabled || request.page <= 1}
                onClick={() =>
                  changeRequest({ ...request, page: request.page - 1 })
                }
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </Button>
              <span className="px-2 text-xs tabular-nums text-muted-foreground select-none">
                {totalPages != null
                  ? `Page ${request.page} of ${page?.totalRowsEstimated ? "≈ " : ""}${totalPages}`
                  : `Page ${request.page}`}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Next page"
                title="Next page"
                disabled={isLastPage}
                onClick={() =>
                  changeRequest({ ...request, page: request.page + 1 })
                }
              >
                <ChevronRight size={14} aria-hidden="true" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label="Last page"
                title="Last page"
                disabled={isLastPage || totalPages == null}
                onClick={() => {
                  if (totalPages != null) {
                    changeRequest({ ...request, page: totalPages });
                  }
                }}
              >
                <ChevronsRight size={14} aria-hidden="true" />
              </Button>
            </div>
            <div className="flex items-center gap-2.5 justify-self-end">
              {activeColStats && (
                <span
                  role="status"
                  aria-label="Column quick statistics"
                  className="hidden items-center gap-2 rounded border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-muted-foreground lg:inline-flex"
                  title={`Quick stats for ${activeColStats.columnName} (${activeColStats.scope})`}
                >
                  <strong className="font-medium text-foreground">
                    {activeColStats.columnName}
                  </strong>
                  <span>n={activeColStats.stats.count}</span>
                  {activeColStats.stats.nullCount > 0 && (
                    <span>null={activeColStats.stats.nullCount}</span>
                  )}
                  {activeColStats.stats.sum !== null && (
                    <>
                      <span>sum={formatStatNumber(activeColStats.stats.sum)}</span>
                      <span>avg={formatStatNumber(activeColStats.stats.avg!)}</span>
                      <span>
                        min={formatStatNumber(activeColStats.stats.min!)}/max=
                        {formatStatNumber(activeColStats.stats.max!)}
                      </span>
                    </>
                  )}
                </span>
              )}
              {page && !editable && (
                <span className="read-only-badge">
                  {connection?.readOnly
                    ? "Read-only (connection)"
                    : reasonLabel(
                        tab.objectKind === "view"
                          ? "view"
                          : page.readOnlyReason,
                      )}
                </span>
              )}
              <span className="muted">
                {page?.totalRows != null
                  ? `${page.totalRowsEstimated ? "≈ " : ""}${page.totalRows} rows`
                  : page
                    ? `${page.rows.length} rows on page`
                    : ""}
              </span>
              <div className="flex items-center gap-1.5">
                <Label
                  htmlFor={pageSizeId}
                  className="font-normal text-muted-foreground"
                >
                  Rows per page
                </Label>
                <Select
                  value={String(request.pageSize)}
                  disabled={disabled}
                  onValueChange={(value) =>
                    changeRequest({
                      ...request,
                      page: 1,
                      pageSize: Number(value),
                    })
                  }
                >
                  <SelectTrigger
                    id={pageSizeId}
                    size="sm"
                    className="w-[74px]"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[50, 100, 500, 1000].map((size) => (
                      <SelectItem key={size} value={String(size)}>
                        {size}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </>
        ) : (
          <>
            <span />
            <span />
          </>
        )}
      </div>
      <StagedChangesBar
        count={count}
        busy={busy}
        readOnly={!editable}
        onPreview={() => void previewSql()}
        onDiscard={() => {
          cancelEdit();
          useStagedEditsStore.getState().clearTab(tab.id);
        }}
        onCommit={() => void commit()}
      />
      {transition && (
        <Modal
          title="Pending changes"
          onCancel={() => {
            if (!busy) setTransition(undefined);
          }}
          flushBody
        >
          <div className="space-y-2 px-5 py-4">
            <p className="text-xs text-muted-foreground">
              Commit or discard pending changes before continuing.
            </p>
            {error && (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            )}
          </div>
          <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => setTransition(undefined)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={() => {
                useStagedEditsStore.getState().clearTab(tab.id);
                setTransition(undefined);
                transition();
              }}
            >
              Discard
            </Button>
            <Button
              type="button"
              disabled={busy || !editable}
              onClick={async () => {
                if (await commit()) {
                  if (!mounted.current) return;
                  setTransition(undefined);
                  transition();
                }
              }}
            >
              Commit
            </Button>
          </div>
        </Modal>
      )}
      {preview && (
        <Modal
          title="SQL Preview"
          onCancel={() => setPreview(undefined)}
          flushBody
        >
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <pre className="ddl-preview">{preview.join("\n\n")}</pre>
          </div>
          <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
            <Button
              type="button"
              variant="outline"
              onClick={() => setPreview(undefined)}
            >
              Close
            </Button>
          </div>
        </Modal>
      )}
      {editing?.mode === "modal" && columns[editing.column] && (
        <CellEditorModal
          value={editing.value}
          column={columns[editing.column]!}
          initialDraft={editing.draft}
          onSave={(val) => saveCell(val)}
          onSaveAndCommit={(val) => {
            saveCell(val);
            void commit();
          }}
          onCancel={cancelEdit}
        />
      )}
      {inspector && (
        <CellInspectorPopover
          {...inspector}
          onClose={() => setInspector(undefined)}
        />
      )}
      {peek && (
        <FkQuickPeekPopover
          tab={tab}
          columns={columns}
          {...peek}
          onClose={() => setPeek(undefined)}
        />
      )}
      {importOpen && tab.connectionId && (
        <ImportDataModal
          connectionId={tab.connectionId}
          schema={tab.schema}
          table={tab.table}
          columns={columns}
          onClose={() => setImportOpen(false)}
          onImported={() => {
            triggerRefreshSpin();
            setRefreshTick((tick) => tick + 1);
          }}
        />
      )}
    </section>
  );
}
