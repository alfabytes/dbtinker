import { useEffect, useRef, useState } from "react";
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

export function CopyAsMenu({
  columns,
  rows,
  rowCountLabel,
  tableName,
  schema,
  engine,
  disabled = false,
}: {
  columns: string[];
  rows: CellValue[][];
  rowCountLabel?: string;
  tableName?: string;
  schema?: string | null;
  engine?: Engine;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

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
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-50 mt-1 min-w-[165px] rounded-md border border-border bg-popover p-1 shadow-lg"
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
        </div>
      )}
    </div>
  );
}
