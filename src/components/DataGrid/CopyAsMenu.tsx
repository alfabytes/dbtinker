import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { CellValue, Engine } from "../../lib/ipc";
import { formatRows, type CopyRowsFormat } from "../../lib/copy-rows";
import { toast } from "../../state/toast";

const FORMAT_OPTIONS: { format: CopyRowsFormat; label: string }[] = [
  { format: "csv", label: "CSV" },
  { format: "json", label: "JSON" },
  { format: "sql_insert", label: "SQL INSERT" },
  { format: "markdown", label: "Markdown Table" },
  { format: "tsv", label: "TSV (Spreadsheet)" },
];

const MENU_MIN_WIDTH = 170;
const VIEWPORT_MARGIN = 8;

export function CopyAsMenu({
  columns,
  rows,
  rowCountLabel,
  tableName,
  schema,
  engine,
  align = "start",
  disabled = false,
}: {
  columns: string[];
  rows: CellValue[][];
  rowCountLabel?: string;
  tableName?: string;
  schema?: string | null;
  engine?: Engine;
  align?: "start" | "end";
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(
    null,
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const updatePosition = useCallback(() => {
    const trigger = rootRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menuWidth = menuRef.current?.offsetWidth || MENU_MIN_WIDTH;
    const rawLeft = align === "end" ? rect.right - menuWidth : rect.left;
    const maxLeft = Math.max(
      VIEWPORT_MARGIN,
      window.innerWidth - menuWidth - VIEWPORT_MARGIN,
    );
    const left = Math.min(maxLeft, Math.max(VIEWPORT_MARGIN, rawLeft));
    setCoords({
      top: rect.bottom + 4,
      left,
    });
  }, [align]);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        rootRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    const onReposition = () => updatePosition();
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onReposition);
    window.addEventListener("scroll", onReposition, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onReposition);
      window.removeEventListener("scroll", onReposition, true);
    };
  }, [open, updatePosition]);

  async function handleCopy(format: CopyRowsFormat, label: string) {
    setOpen(false);
    if (rows.length === 0 || columns.length === 0) return;
    try {
      const output = formatRows(format, columns, rows, {
        tableName,
        schema,
        engine,
      });
      await navigator.clipboard?.writeText(output);
      toast.success(
        `Copied ${rows.length} ${rows.length === 1 ? "row" : "rows"} as ${label}`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div ref={rootRef} className="relative inline-flex">
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled || rows.length === 0 || columns.length === 0}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Copy size={12} aria-hidden="true" />
        <span>{rowCountLabel ? `Copy As (${rowCountLabel})` : "Copy As"}</span>
        <ChevronDown size={11} aria-hidden="true" />
      </Button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={
              coords
                ? { top: coords.top, left: coords.left, minWidth: MENU_MIN_WIDTH }
                : { top: -9999, left: -9999, minWidth: MENU_MIN_WIDTH }
            }
            className="fixed z-[100] rounded-md border border-border bg-popover p-1 shadow-lg"
          >
            {FORMAT_OPTIONS.map((opt) => (
              <button
                key={opt.format}
                type="button"
                role="menuitem"
                className="flex w-full items-center justify-between rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent"
                onClick={() => void handleCopy(opt.format, opt.label)}
              >
                <span>{opt.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
