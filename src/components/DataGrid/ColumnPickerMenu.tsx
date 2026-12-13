import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown,
  ArrowUp,
  Columns3,
  Eye,
  EyeOff,
  GripVertical,
  Pin,
  PinOff,
  RotateCcw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ColumnInfo } from "../../lib/ipc";
import type { DropPlacement } from "./useColumnLayout";

export interface ColumnPickerMenuProps {
  columns: ColumnInfo[];
  hiddenColumns: ReadonlySet<string>;
  pinnedColumns: ReadonlySet<string>;
  hasCustomOrder?: boolean;
  disabled?: boolean;
  onToggleHidden: (name: string) => void;
  onTogglePinned: (name: string) => void;
  onMoveColumn?: (
    fromName: string,
    toName: string,
    placement: DropPlacement,
  ) => void;
  onMoveByDelta?: (name: string, delta: -1 | 1) => void;
  onReset: () => void;
}

export function ColumnPickerMenu({
  columns,
  hiddenColumns,
  pinnedColumns,
  hasCustomOrder = false,
  disabled,
  onToggleHidden,
  onTogglePinned,
  onMoveColumn,
  onMoveByDelta,
  onReset,
}: ColumnPickerMenuProps) {
  const [open, setOpen] = useState(false);
  const [draggingName, setDraggingName] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    name: string;
    placement: DropPlacement;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const hasCustom =
    hiddenColumns.size > 0 || pinnedColumns.size > 0 || hasCustomOrder;

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    const menuWidth = 272;
    const left = Math.max(
      8,
      Math.min(rect.left, window.innerWidth - menuWidth - 8),
    );
    setPos({ top: rect.bottom + 4, left });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onDown(event: MouseEvent) {
      const target = event.target as Node;
      if (
        menuRef.current?.contains(target) ||
        triggerRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant={hasCustom ? "secondary" : "outline"}
        size="sm"
        disabled={disabled || columns.length === 0}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Show, hide, pin, or drag to reorder columns"
        onClick={() => setOpen((prev) => !prev)}
      >
        <Columns3 size={12} aria-hidden="true" />
        Columns
        {hasCustom && (
          <span className="ml-0.5 text-[10px] opacity-80">
            ({columns.length - hiddenColumns.size}/{columns.length})
          </span>
        )}
      </Button>
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label="Column visibility, pinning, and order"
            className="fixed z-50 flex max-h-80 w-[272px] flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-lg"
            style={{ top: pos.top, left: pos.left }}
          >
            <div className="flex items-center justify-between border-b border-border px-2.5 py-1.5 text-[11px] font-medium text-muted-foreground">
              <span>
                Columns ({columns.length - hiddenColumns.size}/{columns.length})
              </span>
              {hasCustom && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline"
                  onClick={onReset}
                >
                  <RotateCcw size={10} aria-hidden="true" />
                  Reset
                </button>
              )}
            </div>
            <div className="overflow-y-auto p-1">
              {columns.map((col, idx) => {
                const hidden = hiddenColumns.has(col.name);
                const pinned = pinnedColumns.has(col.name);
                const visibleCount = columns.length - hiddenColumns.size;
                const isDragging = draggingName === col.name;
                const isDropBefore =
                  dropTarget?.name === col.name &&
                  dropTarget.placement === "before" &&
                  draggingName !== col.name;
                const isDropAfter =
                  dropTarget?.name === col.name &&
                  dropTarget.placement === "after" &&
                  draggingName !== col.name;

                return (
                  <div
                    key={col.name}
                    draggable={Boolean(onMoveColumn)}
                    onDragStart={(event) => {
                      if (!onMoveColumn) return;
                      setDraggingName(col.name);
                      event.dataTransfer?.setData("text/plain", col.name);
                      if (event.dataTransfer) {
                        event.dataTransfer.effectAllowed = "move";
                      }
                    }}
                    onDragOver={(event) => {
                      if (!onMoveColumn) return;
                      event.preventDefault();
                      const rect = event.currentTarget.getBoundingClientRect();
                      const placement: DropPlacement =
                        !Number.isFinite(event.clientY) ||
                        event.clientY <= rect.top + rect.height / 2
                          ? "before"
                          : "after";
                      setDropTarget({ name: col.name, placement });
                    }}
                    onDrop={(event) => {
                      if (!onMoveColumn) return;
                      event.preventDefault();
                      const from =
                        draggingName ||
                        event.dataTransfer?.getData("text/plain") ||
                        "";
                      const placement = dropTarget?.placement ?? "before";
                      setDraggingName(null);
                      setDropTarget(null);
                      if (from && from !== col.name) {
                        onMoveColumn(from, col.name, placement);
                      }
                    }}
                    onDragEnd={() => {
                      setDraggingName(null);
                      setDropTarget(null);
                    }}
                    className={`flex items-center gap-1 rounded px-1.5 py-1 text-xs hover:bg-muted/60 ${
                      isDragging ? "opacity-45" : ""
                    } ${isDropBefore ? "border-t-2 border-t-primary" : ""} ${
                      isDropAfter ? "border-b-2 border-b-primary" : ""
                    }`}
                  >
                    {onMoveColumn && (
                      <span
                        className="cursor-grab text-muted-foreground/60 hover:text-foreground"
                        title="Drag to reorder"
                        aria-hidden="true"
                      >
                        <GripVertical size={11} />
                      </span>
                    )}
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      disabled={!hidden && visibleCount <= 1}
                      aria-label={
                        hidden ? `Show ${col.name}` : `Hide ${col.name}`
                      }
                      onClick={() => onToggleHidden(col.name)}
                    >
                      {hidden ? (
                        <EyeOff
                          size={12}
                          className="shrink-0 text-muted-foreground/60"
                          aria-hidden="true"
                        />
                      ) : (
                        <Eye
                          size={12}
                          className="shrink-0 text-primary"
                          aria-hidden="true"
                        />
                      )}
                      <span
                        className={`truncate ${hidden ? "text-muted-foreground line-through" : "text-foreground"}`}
                      >
                        {col.name}
                      </span>
                    </button>
                    {onMoveByDelta && (
                      <>
                        <button
                          type="button"
                          className="rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-30"
                          disabled={idx === 0}
                          aria-label={`Move ${col.name} left`}
                          title="Move column left"
                          onClick={() => onMoveByDelta(col.name, -1)}
                        >
                          <ArrowUp size={10} />
                        </button>
                        <button
                          type="button"
                          className="rounded p-0.5 text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-30"
                          disabled={idx === columns.length - 1}
                          aria-label={`Move ${col.name} right`}
                          title="Move column right"
                          onClick={() => onMoveByDelta(col.name, 1)}
                        >
                          <ArrowDown size={10} />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={`rounded p-1 hover:bg-background ${
                        pinned ? "text-primary" : "text-muted-foreground"
                      }`}
                      disabled={hidden}
                      aria-label={
                        pinned ? `Unpin ${col.name}` : `Pin ${col.name}`
                      }
                      title={pinned ? "Unpin column" : "Pin column to left"}
                      onClick={() => onTogglePinned(col.name)}
                    >
                      {pinned ? <PinOff size={11} /> : <Pin size={11} />}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
