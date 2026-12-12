import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronRight } from "lucide-react";
import type { ExportFormat, ObjectKind } from "../../lib/ipc";

export interface TableContextMenuTarget {
  kind: ObjectKind;
  schema: string;
  name: string;
  x: number;
  y: number;
}

export interface TableContextMenuProps {
  target: TableContextMenuTarget;
  readOnly: boolean;
  onClose: () => void;
  onOpen: () => void;
  onOpenNewTab?: () => void;
  onEditTable?: () => void;
  onRenameTable?: () => void;
  onShowCreate?: () => void;
  onExport?: (format: ExportFormat) => void;
  onTruncateTable?: () => void;
  onDropTable?: () => void;
}

const VIEWPORT_MARGIN = 8;
const SUBMENU_WIDTH = 152;

export function TableContextMenu({
  target,
  readOnly,
  onClose,
  onOpen,
  onOpenNewTab,
  onEditTable,
  onRenameTable,
  onShowCreate,
  onExport,
  onTruncateTable,
  onDropTable,
}: TableContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: target.x, top: target.y });
  const [exportOpen, setExportOpen] = useState(false);
  const [flipSubmenuLeft, setFlipSubmenuLeft] = useState(false);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(target.x, vw - rect.width - VIEWPORT_MARGIN),
    );
    const top = Math.max(
      VIEWPORT_MARGIN,
      Math.min(target.y, vh - rect.height - VIEWPORT_MARGIN),
    );
    setPos({ left, top });
    setFlipSubmenuLeft(left + rect.width + SUBMENU_WIDTH + VIEWPORT_MARGIN > vw);
  }, [target.x, target.y, target.kind, readOnly]);

  useEffect(() => {
    function handlePointerDown(event: PointerEvent) {
      if (
        menuRef.current &&
        !menuRef.current.contains(event.target as Node)
      ) {
        onClose();
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    }
    function handleDismiss() {
      onClose();
    }
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("resize", handleDismiss);
    window.addEventListener("scroll", handleDismiss, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("resize", handleDismiss);
      window.removeEventListener("scroll", handleDismiss, true);
    };
  }, [onClose]);

  const isTable = target.kind === "table";
  const isView = target.kind === "view";
  const canMutateTable = isTable && !readOnly;

  function run(action?: () => void) {
    onClose();
    action?.();
  }

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      aria-label={`Actions for ${target.name}`}
      style={{ left: pos.left, top: pos.top }}
      onContextMenu={(event) => event.preventDefault()}
      className="fixed z-50 min-w-[204px] rounded-lg border border-border bg-popover py-1 text-popover-foreground shadow-xl select-none"
    >
      <button
        type="button"
        role="menuitem"
        onMouseEnter={() => setExportOpen(false)}
        onClick={() => run(onOpen)}
        className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-between rounded-none border-0 bg-transparent px-3 text-left text-xs text-foreground hover:bg-accent"
      >
        <span>
          {isTable
            ? "Open Table"
            : isView
              ? "Open View"
              : "Open Definition"}
        </span>
      </button>

      {(isTable || isView) && onOpenNewTab && (
        <button
          type="button"
          role="menuitem"
          onMouseEnter={() => setExportOpen(false)}
          onClick={() => run(onOpenNewTab)}
          className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-between rounded-none border-0 bg-transparent px-3 text-left text-xs text-foreground hover:bg-accent"
        >
          <span>Open in New Tab</span>
        </button>
      )}

      {(isTable || isView) && (
        <>
          <div role="separator" className="my-1 h-px bg-border" />
          {onEditTable && (
            <button
              type="button"
              role="menuitem"
              onMouseEnter={() => setExportOpen(false)}
              onClick={() => run(onEditTable)}
              className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-between rounded-none border-0 bg-transparent px-3 text-left text-xs text-foreground hover:bg-accent"
            >
              <span>{canMutateTable ? "Edit Table…" : "View Structure"}</span>
            </button>
          )}
          {canMutateTable && onRenameTable && (
            <button
              type="button"
              role="menuitem"
              onMouseEnter={() => setExportOpen(false)}
              onClick={() => run(onRenameTable)}
              className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-between rounded-none border-0 bg-transparent px-3 text-left text-xs text-foreground hover:bg-accent"
            >
              <span>Rename Table…</span>
            </button>
          )}
          {onShowCreate && (
            <button
              type="button"
              role="menuitem"
              onMouseEnter={() => setExportOpen(false)}
              onClick={() => run(onShowCreate)}
              className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-between rounded-none border-0 bg-transparent px-3 text-left text-xs text-foreground hover:bg-accent"
            >
              <span>Show CREATE Statement</span>
            </button>
          )}
        </>
      )}

      {(isTable || isView) && onExport && (
        <>
          <div role="separator" className="my-1 h-px bg-border" />
          <div
            className="relative"
            onMouseEnter={() => setExportOpen(true)}
            onMouseLeave={() => setExportOpen(false)}
          >
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={exportOpen}
              onClick={() => setExportOpen((open) => !open)}
              onKeyDown={(event) => {
                if (event.key === "ArrowRight") {
                  event.preventDefault();
                  setExportOpen(true);
                } else if (event.key === "ArrowLeft") {
                  event.preventDefault();
                  setExportOpen(false);
                }
              }}
              className={`flex h-8 min-h-0 w-full cursor-pointer items-center justify-between rounded-none border-0 px-3 text-left text-xs text-foreground hover:bg-accent ${exportOpen ? "bg-accent" : "bg-transparent"}`}
            >
              <span>Export</span>
              <ChevronRight
                size={13}
                aria-hidden="true"
                className="text-muted-foreground"
              />
            </button>
            {exportOpen && (
              <div
                role="menu"
                aria-label={`Export ${target.name}`}
                className={`absolute top-0 z-50 min-w-[144px] rounded-lg border border-border bg-popover py-1 text-popover-foreground shadow-xl ${
                  flipSubmenuLeft ? "right-full mr-1" : "left-full ml-1"
                }`}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => run(() => onExport("csv"))}
                  className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-start rounded-none border-0 bg-transparent px-3 text-left text-xs text-foreground hover:bg-accent"
                >
                  CSV
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => run(() => onExport("json"))}
                  className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-start rounded-none border-0 bg-transparent px-3 text-left text-xs text-foreground hover:bg-accent"
                >
                  JSON
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => run(() => onExport("sql_insert"))}
                  className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-start rounded-none border-0 bg-transparent px-3 text-left text-xs text-foreground hover:bg-accent"
                >
                  SQL
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {canMutateTable && (onTruncateTable || onDropTable) && (
        <>
          <div role="separator" className="my-1 h-px bg-border" />
          {onTruncateTable && (
            <button
              type="button"
              role="menuitem"
              onMouseEnter={() => setExportOpen(false)}
              onClick={() => run(onTruncateTable)}
              className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-between rounded-none border-0 bg-transparent px-3 text-left text-xs text-destructive hover:bg-destructive/10"
            >
              <span>Truncate Table</span>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          )}
          {onDropTable && (
            <button
              type="button"
              role="menuitem"
              onMouseEnter={() => setExportOpen(false)}
              onClick={() => run(onDropTable)}
              className="flex h-8 min-h-0 w-full cursor-pointer items-center justify-between rounded-none border-0 bg-transparent px-3 text-left text-xs text-destructive hover:bg-destructive/10"
            >
              <span>Drop Table</span>
              <ChevronRight size={13} aria-hidden="true" />
            </button>
          )}
        </>
      )}
    </div>,
    document.body,
  );
}
