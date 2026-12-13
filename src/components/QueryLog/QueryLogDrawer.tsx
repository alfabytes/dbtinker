import { useMemo, useRef, useState } from "react";
import {
  Check,
  Code2,
  Copy,
  PanelBottomClose,
  PanelBottomOpen,
  ScrollText,
  Search,
  Trash2,
  X,
} from "lucide-react";
import type { QueryLogEntry, QueryLogSource } from "../../lib/ipc";
import { useQueryLogStore } from "../../state/query-log";
import { toast } from "../../state/toast";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";

function formatTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function collapseSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

const SOURCE_STYLE: Record<
  QueryLogSource,
  { label: string; className: string }
> = {
  grid: {
    label: "GRID",
    className:
      "bg-primary/15 text-primary dark:bg-primary/25 dark:text-[#d084ff]",
  },
  sql: {
    label: "SQL",
    className: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  },
  edit: {
    label: "EDIT",
    className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  },
  ddl: {
    label: "DDL",
    className: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  },
  redis: {
    label: "REDIS",
    className: "bg-rose-500/15 text-rose-600 dark:text-rose-400",
  },
  mongo: {
    label: "MONGO",
    className: "bg-green-500/15 text-green-600 dark:text-green-400",
  },
};

export function QueryLogDrawer({
  activeConnectionId,
  onOpenInSql,
}: {
  activeConnectionId?: string;
  onOpenInSql?: (sql: string, connectionId: string) => void;
}) {
  const allEntries = useQueryLogStore((state) => state.entries);
  const open = useQueryLogStore((state) => state.open);
  const height = useQueryLogStore((state) => state.height);
  const setOpen = useQueryLogStore((state) => state.setOpen);
  const toggle = useQueryLogStore((state) => state.toggle);
  const clear = useQueryLogStore((state) => state.clear);
  const setHeight = useQueryLogStore((state) => state.setHeight);

  const [search, setSearch] = useState("");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimer = useRef<number | null>(null);

  const entries = useMemo(
    () =>
      activeConnectionId
        ? allEntries.filter((entry) => entry.connectionId === activeConnectionId)
        : allEntries,
    [allEntries, activeConnectionId],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter(
      (entry) =>
        entry.sql.toLowerCase().includes(q) ||
        entry.source.toLowerCase().includes(q) ||
        (entry.error ?? "").toLowerCase().includes(q),
    );
  }, [entries, search]);

  const latestHasError = Boolean(entries[0]?.error);

  function startResize(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = height;
    const onMove = (moveEvent: MouseEvent) => {
      setHeight(startHeight + (startY - moveEvent.clientY));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  async function copySql(entry: QueryLogEntry) {
    try {
      await navigator.clipboard?.writeText(entry.sql);
      setCopiedId(entry.id);
      toast.success("SQL copied to clipboard");
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
      }
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null;
        setCopiedId(null);
      }, 1400);
    } catch {
      /* Clipboard unavailable. */
    }
  }

  return (
    <div className="query-log-shell shrink-0 border-t border-border bg-background">
      {open && (
        <section
          aria-label="Query log"
          className="relative flex flex-col border-b border-border bg-[var(--surface)]"
          style={{ height }}
        >
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize query log"
            onMouseDown={startResize}
            className="absolute inset-x-0 -top-1 h-2 cursor-row-resize"
          />
          <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
            <div className="flex h-full items-center gap-2">
              <span className="inline-flex h-full items-center gap-1.5 border-b-2 border-primary px-1 text-xs font-medium text-foreground">
                <ScrollText size={13} aria-hidden="true" />
                Log
                {entries.length > 0 && (
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-muted-foreground">
                    {entries.length}
                  </span>
                )}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <div className="relative flex items-center">
                <Search
                  size={12}
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2 text-muted-foreground"
                />
                <Input
                  type="search"
                  aria-label="Search query log"
                  placeholder="Search history..."
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  className="h-6 min-h-6 w-48 pl-6 pr-6 text-[11px]"
                />
                {search && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearch("")}
                    className="absolute right-1 inline-flex size-4 min-h-4 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
              </div>
              <button
                type="button"
                aria-label="Clear log"
                title="Clear query log"
                disabled={entries.length === 0}
                onClick={() => {
                  clear(activeConnectionId);
                  setExpandedId(null);
                }}
                className="inline-flex size-6 min-h-6 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                <Trash2 size={13} aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Close query log"
                title="Close log (⌘J)"
                onClick={() => setOpen(false)}
                className="inline-flex size-6 min-h-6 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto font-mono text-[11px]">
            {filtered.length === 0 ? (
              <div className="flex h-full items-center justify-center px-4 text-xs font-sans text-muted-foreground">
                {entries.length === 0
                  ? "No queries logged yet."
                  : "No log entries match your filter."}
              </div>
            ) : (
              <ul className="m-0 list-none divide-y divide-border/60 p-0">
                {filtered.map((entry) => {
                  const badge = SOURCE_STYLE[entry.source];
                  const expanded = expandedId === entry.id;
                  const isError = Boolean(entry.error);
                  return (
                    <li
                      key={entry.id}
                      className={cn(
                        "group transition-colors hover:bg-[var(--hover)]/70",
                        isError && "bg-destructive/5",
                      )}
                    >
                      <div
                        role="button"
                        tabIndex={0}
                        aria-expanded={expanded}
                        onClick={() =>
                          setExpandedId((prev) =>
                            prev === entry.id ? null : entry.id,
                          )
                        }
                        onKeyDown={(event) => {
                          if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            setExpandedId((prev) =>
                              prev === entry.id ? null : entry.id,
                            );
                          }
                        }}
                        className="flex cursor-pointer items-center gap-2.5 px-3 py-1.5"
                      >
                        <span className="shrink-0 tabular-nums text-muted-foreground">
                          {formatTime(entry.timestampMs)}
                        </span>
                        <span
                          className={cn(
                            "w-11 shrink-0 rounded px-1.5 py-0.5 text-center font-sans text-[10px] font-semibold tracking-wide",
                            isError
                              ? "bg-destructive/15 text-destructive"
                              : badge.className,
                          )}
                        >
                          {badge.label}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-foreground/90">
                          {collapseSql(entry.sql)}
                        </span>
                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            aria-label="Copy SQL"
                            title="Copy SQL"
                            onClick={(event) => {
                              event.stopPropagation();
                              void copySql(entry);
                            }}
                            className="inline-flex size-5 min-h-5 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                          >
                            {copiedId === entry.id ? (
                              <Check
                                size={12}
                                className="text-emerald-500"
                                aria-hidden="true"
                              />
                            ) : (
                              <Copy size={12} aria-hidden="true" />
                            )}
                          </button>
                          {onOpenInSql && (
                            <button
                              type="button"
                              aria-label="Open in SQL Editor"
                              title="Open in SQL Editor"
                              onClick={(event) => {
                                event.stopPropagation();
                                onOpenInSql(entry.sql, entry.connectionId);
                              }}
                              className="inline-flex size-5 min-h-5 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                            >
                              <Code2 size={12} aria-hidden="true" />
                            </button>
                          )}
                          <span className="w-12 text-right tabular-nums text-muted-foreground">
                            {entry.elapsedMs}ms
                          </span>
                          <span
                            className={cn(
                              "w-16 text-right tabular-nums",
                              isError
                                ? "text-destructive"
                                : "text-muted-foreground",
                            )}
                          >
                            {isError
                              ? "error"
                              : entry.rowCount != null
                                ? `${entry.rowCount} ${entry.rowCount === 1 ? "row" : "rows"}`
                                : "ok"}
                          </span>
                        </div>
                      </div>
                      {expanded && (
                        <div className="border-t border-border/50 bg-background/60 px-3 py-2">
                          <pre className="m-0 max-h-40 overflow-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-foreground">
                            {entry.sql}
                          </pre>
                          {entry.error && (
                            <p className="mt-1.5 mb-0 font-sans text-[11px] text-destructive">
                              {entry.error}
                            </p>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>
      )}
      <div className="flex h-6 items-center justify-between bg-[var(--surface)] px-2.5 text-[11px] text-muted-foreground">
        <button
          type="button"
          aria-label="Toggle query log"
          aria-expanded={open}
          title="Toggle query log (⌘J)"
          onClick={toggle}
          className={cn(
            "inline-flex h-5 min-h-5 items-center gap-1.5 rounded border-0 bg-transparent px-1.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground",
            open && "text-foreground",
          )}
        >
          <ScrollText size={12} aria-hidden="true" />
          <span>Log</span>
          {entries.length > 0 && (
            <span className="tabular-nums opacity-75">({entries.length})</span>
          )}
          {latestHasError && !open && (
            <span
              className="size-1.5 rounded-full bg-destructive"
              aria-label="Latest query failed"
            />
          )}
        </button>
        <button
          type="button"
          aria-label={open ? "Collapse query log" : "Expand query log"}
          title={open ? "Collapse log (⌘J)" : "Expand log (⌘J)"}
          onClick={toggle}
          className="inline-flex size-5 min-h-5 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {open ? (
            <PanelBottomClose size={13} aria-hidden="true" />
          ) : (
            <PanelBottomOpen size={13} aria-hidden="true" />
          )}
        </button>
      </div>
    </div>
  );
}
