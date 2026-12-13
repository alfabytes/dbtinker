import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer, type Rect } from "@tanstack/react-virtual";
import { save } from "@tauri-apps/plugin-dialog";
import { BarChart3, GitBranch, Sparkles, Table2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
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
  type AppError,
  type CellValue,
  type Engine,
  type ExecutionBatchResult,
  type ExportFormat,
  type StatementResult,
} from "../../lib/ipc";
import { Modal } from "../ConnectionModal/Modal";
import { CopyAsMenu } from "../DataGrid/CopyAsMenu";
import {
  CellInspectorPopover,
  type CellInspectorPopoverProps,
} from "../DataGrid/CellInspectorPopover";
import { CellRenderer } from "../DataGrid/CellRenderer";
import { cellText, errorText } from "../DataGrid/cells";
import { useColumnWidths } from "../DataGrid/useColumnWidths";
import type { DropPlacement } from "../DataGrid/useColumnLayout";
import { parseExplainResult } from "../../lib/explain-plan";
import { ExplainPlanView } from "./ExplainPlanView";
import { detectNumericColumns, ResultChart } from "./ResultChart";
import "../DataGrid/data-grid.css";

function formatSqlError(error: AppError | string): string {
  if (typeof error === "string") return error;
  if (error.kind === "readOnlyBlocked") return "Connection is read-only.";
  if (error.kind === "queryCancelled") return "Query cancelled.";
  return errorText(error);
}

const ROW_HEIGHT = 32;
const COLUMN_WIDTH = 180;
const FALLBACK_RECT: Rect = { width: 1200, height: 360 };

function observeViewportRect<T extends Element>(
  instance: { scrollElement: T | null; targetWindow: (Window & typeof globalThis) | null },
  cb: (rect: Rect) => void,
) {
  const element = instance.scrollElement as HTMLElement | null;
  const win = instance.targetWindow;
  if (!element || !win) return;
  const report = () => {
    const width = element.clientWidth;
    const height = element.clientHeight;
    cb(
      width === 0 && height === 0
        ? FALLBACK_RECT
        : { width: Math.round(width), height: Math.round(height) },
    );
  };
  report();
  if (!win.ResizeObserver) return () => {};
  const observer = new win.ResizeObserver(report);
  observer.observe(element);
  return () => observer.disconnect();
}

function ResultExportModal({
  sessionId,
  resultId,
  onClose,
}: {
  sessionId: string;
  resultId: string;
  onClose: () => void;
}) {
  const idPrefix = useId();
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [tableName, setTableName] = useState("query_result");
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<number | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const alive = useRef(true);
  const choosing = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function start() {
    if (choosing.current || busy) return;
    const targetTable = tableName.trim() || "query_result";
    choosing.current = true;
    setBusy(true);
    setError("");
    setStatus("");
    setRows(null);
    try {
      const extension = format === "sql_insert" ? "sql" : format;
      const destPath = await save({
        title: "Export result",
        defaultPath: `${targetTable}.${extension}`,
        filters: [
          {
            name: format === "sql_insert" ? "SQL" : format.toUpperCase(),
            extensions: [extension],
          },
        ],
      });
      if (!destPath || !alive.current) return;
      const summary = await ipc.exportSqlResult(
        sessionId,
        resultId,
        format,
        targetTable,
        destPath,
      );
      if (alive.current) {
        setRows(summary.rowsExported);
        setStatus(`Saved to ${summary.destPath}`);
      }
    } catch (reason) {
      if (alive.current) {
        setError(errorText(reason));
      }
    } finally {
      choosing.current = false;
      if (alive.current) {
        setBusy(false);
      }
    }
  }

  return (
    <Modal
      title="Export result"
      onCancel={() => {
        if (!busy) onClose();
      }}
      flushBody
    >
      <div className="space-y-3 px-5 py-4">
        <fieldset className="grid grid-cols-2 gap-3" disabled={busy}>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-format`}>Format</Label>
            <Select
              value={format}
              disabled={busy}
              onValueChange={(value) => setFormat(value as ExportFormat)}
            >
              <SelectTrigger id={`${idPrefix}-format`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="csv">CSV</SelectItem>
                <SelectItem value="json">JSON</SelectItem>
                <SelectItem value="sql_insert">SQL INSERT</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-table`}>Table name</Label>
            <Input
              id={`${idPrefix}-table`}
              value={tableName}
              onChange={(event) => setTableName(event.target.value)}
            />
          </div>
        </fieldset>
        {rows !== null && (
          <p role="status" className="text-xs text-muted-foreground">
            {rows} rows exported
          </p>
        )}
        {status && (
          <p role="status" className="text-xs text-foreground">
            {status}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
          Close
        </Button>
        <Button type="button" disabled={busy} onClick={() => void start()}>
          Choose destination &amp; export
        </Button>
      </div>
    </Modal>
  );
}

function ResultGrid({
  result,
  label,
  onInspectCell,
}: {
  result: StatementResult;
  label: string;
  onInspectCell: (value: CellValue, rowIdx: number, colIdx: number) => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const scopeKey = `sql:${result.resultId ?? label}`;
  const [columnOrder, setColumnOrder] = useState<number[]>(() =>
    result.columns.map((_, idx) => idx),
  );
  const [draggingRawCol, setDraggingRawCol] = useState<number | null>(null);
  const [dropColTarget, setDropColTarget] = useState<{
    rawCol: number;
    placement: DropPlacement;
  } | null>(null);

  useEffect(() => {
    setColumnOrder(result.columns.map((_, idx) => idx));
    setDraggingRawCol(null);
    setDropColTarget(null);
  }, [result.resultId, result.columns]);

  const effectiveOrder =
    columnOrder.length === result.columns.length
      ? columnOrder
      : result.columns.map((_, idx) => idx);

  function reorderResultCol(
    fromRaw: number,
    toRaw: number,
    placement: DropPlacement,
  ) {
    if (fromRaw === toRaw) return;
    setColumnOrder((prev) => {
      const base =
        prev.length === result.columns.length
          ? prev
          : result.columns.map((_, idx) => idx);
      const without = base.filter((i) => i !== fromRaw);
      const targetPos = without.indexOf(toRaw);
      if (targetPos < 0) return base;
      without.splice(placement === "after" ? targetPos + 1 : targetPos, 0, fromRaw);
      return without;
    });
  }

  const {
    widths: columnWidths,
    resizingKey: resizingColumn,
    getWidth: getColumnWidth,
    startResize: startColumnResize,
    autoFit: autoFitColumn,
  } = useColumnWidths(scopeKey, COLUMN_WIDTH);
  const rowVirtualizer = useVirtualizer({
    count: result.rows.length,
    getScrollElement: () => viewport.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 8,
    observeElementRect: observeViewportRect,
  });
  const columnVirtualizer = useVirtualizer({
    horizontal: true,
    count: effectiveOrder.length,
    getScrollElement: () => viewport.current,
    estimateSize: (index) => {
      const rawIdx = effectiveOrder[index] ?? index;
      return getColumnWidth(`${rawIdx}:${result.columns[rawIdx] ?? ""}`);
    },
    overscan: 4,
    observeElementRect: observeViewportRect,
  });
  const columnVirtualizerRef = useRef(columnVirtualizer);
  columnVirtualizerRef.current = columnVirtualizer;
  useLayoutEffect(() => {
    columnVirtualizerRef.current.measure();
  }, [columnWidths, result.columns, effectiveOrder]);

  return (
    <div
      className="grid-viewport sql-result-grid"
      ref={viewport}
      role="grid"
      aria-label={label}
      aria-rowcount={result.rows.length + 1}
      aria-colcount={effectiveOrder.length}
    >
      <div
        style={{
          height: rowVirtualizer.getTotalSize() + ROW_HEIGHT,
          width: columnVirtualizer.getTotalSize(),
          position: "relative",
        }}
      >
        <div
          className="grid-header"
          role="row"
          aria-rowindex={1}
          style={{
            height: ROW_HEIGHT,
            width: columnVirtualizer.getTotalSize(),
          }}
        >
          {columnVirtualizer.getVirtualItems().map((virtualColumn) => {
            const rawIdx = effectiveOrder[virtualColumn.index] ?? virtualColumn.index;
            const name = result.columns[rawIdx] ?? "";
            const colKey = `${rawIdx}:${name}`;
            const isDragging = draggingRawCol === rawIdx;
            const isDropBefore =
              dropColTarget?.rawCol === rawIdx &&
              dropColTarget.placement === "before" &&
              draggingRawCol !== rawIdx;
            const isDropAfter =
              dropColTarget?.rawCol === rawIdx &&
              dropColTarget.placement === "after" &&
              draggingRawCol !== rawIdx;
            return (
              <div
                key={rawIdx}
                role="columnheader"
                aria-colindex={virtualColumn.index + 1}
                draggable={!resizingColumn}
                title={`${name} — Drag to reorder`}
                onDragStart={(event) => {
                  if (resizingColumn) {
                    event.preventDefault();
                    return;
                  }
                  setDraggingRawCol(rawIdx);
                  event.dataTransfer?.setData("text/plain", String(rawIdx));
                  if (event.dataTransfer) {
                    event.dataTransfer.effectAllowed = "move";
                  }
                }}
                onDragOver={(event) => {
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  const placement: DropPlacement =
                    !Number.isFinite(event.clientX) ||
                    event.clientX <= rect.left + rect.width / 2
                      ? "before"
                      : "after";
                  setDropColTarget({ rawCol: rawIdx, placement });
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const rawStr = event.dataTransfer?.getData("text/plain");
                  const from =
                    draggingRawCol !== null
                      ? draggingRawCol
                      : rawStr
                        ? Number(rawStr)
                        : Number.NaN;
                  const placement = dropColTarget?.placement ?? "before";
                  setDraggingRawCol(null);
                  setDropColTarget(null);
                  if (Number.isFinite(from) && from !== rawIdx) {
                    reorderResultCol(from, rawIdx, placement);
                  }
                }}
                onDragEnd={() => {
                  setDraggingRawCol(null);
                  setDropColTarget(null);
                }}
                className={`grid-header-cell sql-result-header-cell col-draggable${isDragging ? " col-dragging" : ""}${isDropBefore ? " col-drop-before" : ""}${isDropAfter ? " col-drop-after" : ""}`}
                style={{
                  position: "absolute",
                  left: virtualColumn.start,
                  width: virtualColumn.size,
                  height: ROW_HEIGHT,
                }}
              >
                <span className="truncate">{name}</span>
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={`Resize ${name || `column ${rawIdx + 1}`}`}
                  draggable={false}
                  className={`grid-col-resizer${resizingColumn === colKey ? " active" : ""}`}
                  onMouseDown={(event) =>
                    startColumnResize(colKey, event, virtualColumn.size)
                  }
                  onDoubleClick={(event) => {
                    event.stopPropagation();
                    const samples = result.rows
                      .slice(0, 100)
                      .map((r) => {
                        const cell = r[rawIdx];
                        return cell ? cellText(cell) : "";
                      });
                    autoFitColumn(colKey, name, samples, 28);
                  }}
                />
              </div>
            );
          })}
        </div>
        {rowVirtualizer.getVirtualItems().map((virtualRow) => {
          const rowIndex = virtualRow.index;
          const row = result.rows[rowIndex] ?? [];
          return (
            <div
              key={rowIndex}
              role="row"
              aria-rowindex={rowIndex + 2}
              className={`grid-row${rowIndex % 2 === 1 ? " row-alt" : ""}`}
              style={{
                position: "absolute",
                top: virtualRow.start + ROW_HEIGHT,
                height: ROW_HEIGHT,
                width: columnVirtualizer.getTotalSize(),
              }}
            >
              {columnVirtualizer.getVirtualItems().map((virtualColumn) => {
                const colIndex = effectiveOrder[virtualColumn.index] ?? virtualColumn.index;
                const cell = row[colIndex] ?? ({ kind: "null" } as CellValue);
                const colName = result.columns[colIndex] ?? `col_${colIndex + 1}`;
                const canInspect = !!result.resultId;
                return (
                  <div
                    key={colIndex}
                    role="gridcell"
                    tabIndex={0}
                    aria-colindex={virtualColumn.index + 1}
                    aria-label={`${colName}: ${cellText(cell)}`}
                    className="grid-cell"
                    style={{
                      position: "absolute",
                      left: virtualColumn.start,
                      width: virtualColumn.size,
                      height: ROW_HEIGHT,
                    }}
                    onDoubleClick={() => {
                      if (canInspect) onInspectCell(cell, rowIndex, colIndex);
                    }}
                    onKeyDown={(event) => {
                      if (
                        event.key === "Enter" &&
                        canInspect &&
                        !(event.target as HTMLElement).closest("button")
                      ) {
                        event.preventDefault();
                        onInspectCell(cell, rowIndex, colIndex);
                      }
                    }}
                  >
                    <CellRenderer
                      value={cell}
                      onInspect={
                        canInspect
                          ? () => onInspectCell(cell, rowIndex, colIndex)
                          : undefined
                      }
                    />
                  </div>
                );
              })}
            </div>
          );
        })}
      </div>
      {result.rows.length === 0 && <p className="grid-empty">No rows.</p>}
    </div>
  );
}

export interface ResultPaneProps {
  sessionId: string;
  engine?: Engine;
  isExplain?: boolean;
  batch?: ExecutionBatchResult;
  topError?: AppError | string | null;
  statusNote?: string;
  running: boolean;
  onFetchMore?: () => void;
  onFixWithAi?: (errorMessage: string) => void;
  onOptimizeWithAi?: (planText: string) => void;
}

type ActiveSubTab =
  | { kind: "result"; index: number }
  | { kind: "messages" };

export function ResultPane({
  sessionId,
  engine,
  isExplain = false,
  batch,
  topError,
  statusNote,
  running,
  onFetchMore,
  onFixWithAi,
  onOptimizeWithAi,
}: ResultPaneProps) {
  const rowResults = (batch?.results ?? []).filter(
    (item) => !item.error && (item.columns.length > 0 || item.rows.length > 0),
  );
  const failedStatement = batch?.results.find((item) => item.error);
  const [subTab, setSubTab] = useState<ActiveSubTab>({
    kind: "result",
    index: 0,
  });
  const [inspector, setInspector] =
    useState<Omit<CellInspectorPopoverProps, "onClose">>();
  const [exportResultId, setExportResultId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"table" | "chart" | "plan">("table");

  const activeResult =
    subTab.kind === "result" ? rowResults[subTab.index] : undefined;

  const parsedPlan = useMemo(
    () =>
      isExplain && activeResult ? parseExplainResult(activeResult, engine) : null,
    [isExplain, activeResult, engine],
  );
  const canChart = useMemo(
    () =>
      Boolean(
        activeResult &&
          !isExplain &&
          activeResult.rows.length > 0 &&
          detectNumericColumns(activeResult).length > 0,
      ),
    [activeResult, isExplain],
  );

  useEffect(() => {
    setInspector(undefined);
    setExportResultId(null);
    if (!batch) {
      setSubTab({ kind: "messages" });
      return;
    }
    const nextRowResults = batch.results.filter(
      (item) => !item.error && (item.columns.length > 0 || item.rows.length > 0),
    );
    if (nextRowResults.length > 0) {
      setSubTab({ kind: "result", index: 0 });
    } else {
      setSubTab({ kind: "messages" });
    }
  }, [batch]);

  useEffect(() => {
    if (isExplain && parsedPlan) {
      setViewMode("plan");
    } else {
      setViewMode("table");
    }
  }, [batch, isExplain, parsedPlan]);

  if (!batch && !topError && !statusNote) {
    return (
      <div className="sql-result-pane sql-result-empty">
        <p className="muted">
          Press <kbd>⌘↵</kbd> to run statement at cursor or <kbd>⇧⌘↵</kbd> to
          run full script.
        </p>
      </div>
    );
  }

  const alertMessage = topError
    ? formatSqlError(topError)
    : subTab.kind !== "messages" && failedStatement?.error
      ? formatSqlError(failedStatement.error)
      : "";

  function openInspector(
    resultId: string | null | undefined,
    value: CellValue,
    rowIdx: number,
    colIdx: number,
  ) {
    if (!resultId) return;
    setInspector({
      value,
      loadFull: () => ipc.fetchBufferedCell(sessionId, resultId, rowIdx, colIdx),
    });
  }

  return (
    <div className="sql-result-pane">
      {alertMessage && (
        <div
          className="grid-error flex items-center justify-between gap-2"
          role="alert"
        >
          <span>{alertMessage}</span>
          {onFixWithAi && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-6 shrink-0 gap-1 px-2 text-[11px]"
              onClick={() => onFixWithAi(alertMessage)}
            >
              <Sparkles size={11} aria-hidden="true" />
              Fix with AI
            </Button>
          )}
        </div>
      )}
      {statusNote && !alertMessage && (
        <div className="sql-status-note" role="status">
          {statusNote}
        </div>
      )}
      {batch && (
        <>
          <div className="grid-toolbar sql-result-toolbar">
            <div role="tablist" aria-label="Query results">
              {rowResults.map((_, idx) => {
                const selected =
                  subTab.kind === "result" && subTab.index === idx;
                return (
                  <Button
                    key={idx}
                    type="button"
                    role="tab"
                    size="sm"
                    variant="secondary"
                    aria-selected={selected}
                    className={
                      selected
                        ? "border-primary/40 bg-primary/15 text-primary hover:bg-primary/20 dark:bg-primary/22 dark:text-[var(--accent)] dark:hover:bg-primary/28"
                        : undefined
                    }
                    onClick={() => setSubTab({ kind: "result", index: idx })}
                  >
                    {isExplain && rowResults.length === 1
                      ? "Execution Plan"
                      : `Result ${idx + 1}`}
                  </Button>
                );
              })}
              <Button
                type="button"
                role="tab"
                size="sm"
                variant="secondary"
                aria-selected={subTab.kind === "messages"}
                className={
                  subTab.kind === "messages"
                    ? "border-primary/40 bg-primary/15 text-primary hover:bg-primary/20 dark:bg-primary/22 dark:text-[var(--accent)] dark:hover:bg-primary/28"
                    : undefined
                }
                onClick={() => setSubTab({ kind: "messages" })}
              >
                Messages
              </Button>
            </div>
            <span className="bar-spacer" />
            {activeResult ? (
              <>
                {parsedPlan && (
                  <div className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
                    <Button
                      type="button"
                      variant={viewMode === "plan" ? "secondary" : "ghost"}
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      aria-pressed={viewMode === "plan"}
                      onClick={() => setViewMode("plan")}
                    >
                      <GitBranch size={11} aria-hidden="true" />
                      Plan
                    </Button>
                    <Button
                      type="button"
                      variant={viewMode === "table" ? "secondary" : "ghost"}
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      aria-pressed={viewMode === "table"}
                      onClick={() => setViewMode("table")}
                    >
                      <Table2 size={11} aria-hidden="true" />
                      Raw
                    </Button>
                  </div>
                )}
                {canChart && (
                  <div className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
                    <Button
                      type="button"
                      variant={viewMode === "table" ? "secondary" : "ghost"}
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      aria-pressed={viewMode === "table"}
                      onClick={() => setViewMode("table")}
                    >
                      <Table2 size={11} aria-hidden="true" />
                      Table
                    </Button>
                    <Button
                      type="button"
                      variant={viewMode === "chart" ? "secondary" : "ghost"}
                      size="sm"
                      className="h-6 px-2 text-[11px]"
                      aria-pressed={viewMode === "chart"}
                      onClick={() => setViewMode("chart")}
                    >
                      <BarChart3 size={11} aria-hidden="true" />
                      Chart
                    </Button>
                  </div>
                )}
                {parsedPlan && onOptimizeWithAi && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="h-7 gap-1 px-2 text-[11px]"
                    onClick={() =>
                      onOptimizeWithAi(
                        activeResult.rows
                          .map((r) => r.map(cellText).join(" | "))
                          .join("\n"),
                      )
                    }
                  >
                    <Sparkles size={11} aria-hidden="true" />
                    Optimize
                  </Button>
                )}
                <span className="muted">
                  {activeResult.rows.length.toLocaleString()} rows ·{" "}
                  {activeResult.elapsedMs}ms
                </span>
                <CopyAsMenu
                  columns={activeResult.columns}
                  rows={activeResult.rows}
                  tableName="query_result"
                  engine={engine}
                  align="end"
                  disabled={running}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={running || !activeResult.resultId}
                  onClick={() =>
                    activeResult.resultId &&
                    setExportResultId(activeResult.resultId)
                  }
                >
                  Export
                </Button>
              </>
            ) : (
              <span className="muted">
                {batch.results.length}{" "}
                {batch.results.length === 1 ? "statement" : "statements"} ·{" "}
                {batch.totalElapsedMs}ms
              </span>
            )}
          </div>

          {activeResult ? (
            <>
              {activeResult.truncated && (
                <div className="sql-truncation-banner" role="status">
                  <span>
                    Showing first {activeResult.rows.length.toLocaleString()}{" "}
                    rows (capped at {activeResult.rowLimit.toLocaleString()}{" "}
                    rows).
                  </span>
                  {onFetchMore && activeResult.rowLimit < 10_000 && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={running}
                      onClick={onFetchMore}
                    >
                      Fetch up to 10,000
                    </Button>
                  )}
                </div>
              )}
              {viewMode === "plan" && parsedPlan ? (
                <ExplainPlanView plan={parsedPlan} />
              ) : viewMode === "chart" && canChart ? (
                <ResultChart
                  key={`chart-${activeResult.resultId ?? (subTab.kind === "result" ? subTab.index : 0)}`}
                  result={activeResult}
                />
              ) : (
                <ResultGrid
                  key={
                    activeResult.resultId ??
                    `result-${subTab.kind === "result" ? subTab.index : 0}`
                  }
                  result={activeResult}
                  label={`Result ${(subTab.kind === "result" ? subTab.index : 0) + 1}`}
                  onInspectCell={(value, rowIdx, colIdx) =>
                    openInspector(activeResult.resultId, value, rowIdx, colIdx)
                  }
                />
              )}
            </>
          ) : (
            <div className="sql-messages-view">
              {batch.results.length === 0 ? (
                <p className="muted">No statements executed.</p>
              ) : (
                <ol className="sql-messages-list">
                  {batch.results.map((stmt, idx) => {
                    const summary = stmt.error
                      ? `Error: ${formatSqlError(stmt.error)}`
                      : stmt.columns.length > 0
                        ? `${stmt.rows.length.toLocaleString()} row${stmt.rows.length === 1 ? "" : "s"}${stmt.truncated ? ` (truncated at ${stmt.rowLimit.toLocaleString()})` : ""}`
                        : stmt.rowsAffected != null
                          ? `${stmt.rowsAffected.toLocaleString()} row${stmt.rowsAffected === 1 ? "" : "s"} affected`
                          : "OK";
                    return (
                      <li
                        key={idx}
                        role={stmt.error ? "alert" : undefined}
                        className={`sql-message-item ${stmt.error ? "has-error" : ""}`}
                      >
                        <div className="sql-message-meta">
                          <strong>{summary}</strong>
                          <span>{stmt.elapsedMs}ms</span>
                        </div>
                        <pre className="sql-message-sql">{stmt.statement}</pre>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          )}
        </>
      )}

      {inspector && (
        <CellInspectorPopover
          value={inspector.value}
          loadFull={inspector.loadFull}
          onClose={() => setInspector(undefined)}
        />
      )}
      {exportResultId && (
        <ResultExportModal
          sessionId={sessionId}
          resultId={exportResultId}
          onClose={() => setExportResultId(null)}
        />
      )}
    </div>
  );
}
