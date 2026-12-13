import { useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  KeyRound,
  Link2,
  Pencil,
  Search,
  X,
} from "lucide-react";
import type { CellValue, ColumnInfo } from "../../lib/ipc";
import { cellText } from "./cells";
import { toast } from "../../state/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

function formatInspectorValue(cell: CellValue): {
  text: string;
  isJson: boolean;
  isNull: boolean;
} {
  if (cell.kind === "null") {
    return { text: "NULL", isJson: false, isNull: true };
  }
  if (cell.kind === "json") {
    try {
      return {
        text: JSON.stringify(JSON.parse(cell.value.value), null, 2),
        isJson: true,
        isNull: false,
      };
    } catch {
      return { text: cell.value.value, isJson: false, isNull: false };
    }
  }
  if (cell.kind === "text") {
    const trimmed = cell.value.value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return {
          text: JSON.stringify(JSON.parse(trimmed), null, 2),
          isJson: true,
          isNull: false,
        };
      } catch {
        // Plain text
      }
    }
    return { text: cell.value.value, isJson: false, isNull: false };
  }
  return { text: cellText(cell), isJson: false, isNull: false };
}

export function RowInspectorDrawer({
  rowIndex,
  totalRows,
  columns,
  values,
  editable,
  onPrevRow,
  onNextRow,
  onEditField,
  onClose,
}: {
  rowIndex: number;
  totalRows: number;
  columns: ColumnInfo[];
  values: CellValue[];
  editable: boolean;
  onPrevRow: () => void;
  onNextRow: () => void;
  onEditField?: (colIndex: number) => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState("");

  const visibleFields = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return columns
      .map((column, colIndex) => ({
        column,
        colIndex,
        value: values[colIndex] ?? ({ kind: "null" } as CellValue),
      }))
      .filter(({ column, value }) => {
        if (!q) return true;
        return (
          column.name.toLowerCase().includes(q) ||
          column.dataType.toLowerCase().includes(q) ||
          cellText(value).toLowerCase().includes(q)
        );
      });
  }, [columns, values, filter]);

  return (
    <aside
      aria-label="Row inspector"
      className="flex h-full w-[340px] shrink-0 flex-col border-l border-border bg-[var(--surface)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">
            Row {rowIndex + 1}
          </span>
          <span className="text-[11px] tabular-nums text-muted-foreground">
            of {totalRows}
          </span>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6"
            aria-label="Previous row"
            disabled={rowIndex <= 0}
            onClick={onPrevRow}
          >
            <ChevronLeft size={13} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6"
            aria-label="Next row"
            disabled={rowIndex + 1 >= totalRows}
            onClick={onNextRow}
          >
            <ChevronRight size={13} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6"
            aria-label="Close row inspector"
            onClick={onClose}
          >
            <X size={13} />
          </Button>
        </div>
      </div>

      <div className="border-b border-border p-2">
        <div className="relative flex items-center">
          <Search
            size={12}
            className="pointer-events-none absolute left-2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label="Filter row fields"
            placeholder="Filter fields or values…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="h-7 pl-6 text-xs"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
        {visibleFields.map(({ column, colIndex, value }) => {
          const formatted = formatInspectorValue(value);
          const canEdit =
            editable &&
            !column.isGenerated &&
            value.kind !== "binary" &&
            Boolean(onEditField);
          return (
            <div
              key={column.name}
              className="rounded-md border border-border bg-card p-2"
            >
              <div className="mb-1 flex items-center justify-between gap-1.5">
                <div className="flex min-w-0 items-center gap-1">
                  {column.isPrimaryKey && (
                    <KeyRound size={11} className="shrink-0 text-amber-400" />
                  )}
                  {column.isForeignKey && (
                    <Link2 size={11} className="shrink-0 text-primary" />
                  )}
                  <span
                    className="truncate font-mono text-[11px] font-semibold text-foreground"
                    title={column.name}
                  >
                    {column.name}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[9px] text-muted-foreground">
                    {column.dataType}
                  </span>
                  <button
                    type="button"
                    title="Copy value"
                    aria-label={`Copy ${column.name}`}
                    className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                    onClick={() => {
                      void navigator.clipboard?.writeText(formatted.text);
                      toast.success(`Copied ${column.name}`);
                    }}
                  >
                    <Copy size={11} />
                  </button>
                  {canEdit && (
                    <button
                      type="button"
                      title={`Edit ${column.name}`}
                      aria-label={`Edit ${column.name}`}
                      className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent text-muted-foreground hover:bg-accent hover:text-foreground"
                      onClick={() => onEditField?.(colIndex)}
                    >
                      <Pencil size={11} />
                    </button>
                  )}
                </div>
              </div>
              {formatted.isNull ? (
                <span className="font-mono text-xs italic text-muted-foreground">
                  NULL
                </span>
              ) : formatted.isJson ? (
                <pre className="m-0 max-h-40 overflow-auto rounded bg-muted/40 p-1.5 font-mono text-[11px] leading-relaxed text-foreground">
                  {formatted.text}
                </pre>
              ) : (
                <div className="break-words font-mono text-xs text-foreground">
                  {formatted.text || (
                    <span className="italic text-muted-foreground">(empty)</span>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
}
