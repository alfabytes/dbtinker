import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Filter,
  Folder,
  FolderOpen,
  FolderTree,
  List,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  ipc,
  type ActiveConnection,
  type RedisKeySummary,
} from "../../lib/ipc";
import { REFRESH_SPIN_CLASS, useMinSpin } from "../../lib/useMinSpin";
import { useWorkspaceStore } from "../../state/workspace";
import { useRedisRefreshStore } from "../../state/redis-events";
import { toast } from "../../state/toast";
import {
  buildRedisKeyTree,
  formatRedisError,
  formatTtl,
  openRedisConsoleTab,
  openRedisInfoTab,
  openRedisKeyTab,
  openRedisPubSubTab,
  redisTypeBadge,
  type RedisTreeNode,
} from "./redis-tree";
import { RedisNewKeyModal } from "./RedisNewKeyModal";
import { Modal } from "../ConnectionModal/Modal";
import { cn } from "@/lib/utils";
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

export function RedisSidebar({
  connection,
  databases,
  switchingDatabase = false,
  onSwitchDatabase,
}: {
  connection: ActiveConnection;
  databases?: string[];
  switchingDatabase?: boolean;
  onSwitchDatabase: (database: string) => void;
}) {
  const [keys, setKeys] = useState<RedisKeySummary[]>([]);
  const [cursor, setCursor] = useState(0);
  const [totalDbSize, setTotalDbSize] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [filterInput, setFilterInput] = useState("");
  const [activePattern, setActivePattern] = useState("*");
  const [viewMode, setViewMode] = useState<"tree" | "flat">("tree");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [newKeyOpen, setNewKeyOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [contextMenu, setContextMenu] = useState<
    | { kind: "key"; key: string; x: number; y: number }
    | { kind: "folder"; prefix: string; keyCount: number; x: number; y: number }
    | null
  >(null);

  const menuRef = useRef<HTMLDivElement>(null);
  const { spinning } = useMinSpin(loading);
  const revision = useRedisRefreshStore(
    (state) => state.revisions[connection.connectionId] ?? 0,
  );
  const activeTab = useWorkspaceStore((state) => {
    const id = state.activeTabId;
    return id ? state.tabs[id] : undefined;
  });

  const activeKeyName =
    activeTab?.type === "redis_key" &&
    activeTab.connectionId === connection.connectionId
      ? activeTab.key
      : undefined;

  const scan = useCallback(
    async (pattern: string, nextCursor: number, append: boolean) => {
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError("");
      try {
        const res = await ipc.redisScanKeys(
          connection.connectionId,
          pattern,
          nextCursor,
          200,
        );
        setCursor(res.cursor);
        setTotalDbSize(res.totalDbSize ?? null);
        setKeys((prev) => {
          if (!append) return res.keys;
          const seen = new Set(prev.map((k) => k.key));
          const merged = [...prev];
          for (const item of res.keys) {
            if (!seen.has(item.key)) {
              seen.add(item.key);
              merged.push(item);
            }
          }
          return merged;
        });
      } catch (err) {
        setError(formatRedisError(err));
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [connection.connectionId],
  );

  useEffect(() => {
    void scan(activePattern, 0, false);
  }, [scan, activePattern, connection.database, revision]);

  useEffect(() => {
    if (!contextMenu) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setContextMenu(null);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setContextMenu(null);
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [contextMenu]);

  const filteredKeys = useMemo(() => {
    const q = filterInput.trim().toLowerCase();
    const matched =
      !q || q.includes("*") || q.includes("?")
        ? keys
        : keys.filter((entry) => entry.key.toLowerCase().includes(q));
    return [...matched].sort((a, b) =>
      a.key.localeCompare(b.key, undefined, {
        numeric: true,
        sensitivity: "base",
      }),
    );
  }, [keys, filterInput]);

  const treeNodes = useMemo(
    () => buildRedisKeyTree(filteredKeys, ":"),
    [filteredKeys],
  );

  const databaseOptions = useMemo(() => {
    const list =
      databases && databases.length > 0
        ? databases
        : Array.from({ length: 16 }, (_, i) => `db${i}`);
    if (connection.database && !list.includes(connection.database)) {
      return [connection.database, ...list];
    }
    return list;
  }, [databases, connection.database]);

  function applyServerPattern() {
    const trimmed = filterInput.trim();
    const next = !trimmed
      ? "*"
      : trimmed.includes("*") || trimmed.includes("?")
        ? trimmed
        : `*${trimmed}*`;
    setActivePattern(next);
    void scan(next, 0, false);
  }

  async function handleDeleteKey(key: string) {
    setContextMenu(null);
    if (connection.readOnly) return;
    if (!window.confirm(`Delete Redis key "${key}"?`)) return;
    try {
      await ipc.redisDeleteKeys(connection.connectionId, [key]);
      toast.success(`Deleted "${key}"`);
      setKeys((prev) => prev.filter((item) => item.key !== key));
      useRedisRefreshStore.getState().bump(connection.connectionId);
    } catch (err) {
      toast.error(formatRedisError(err));
    }
  }

  async function handleDeleteFolder(prefix: string) {
    setContextMenu(null);
    if (connection.readOnly) return;
    const pattern = `${prefix}:*`;
    if (
      !window.confirm(
        `Delete all Redis keys matching "${pattern}"? This scans the server and unlinks matching keys in this database.`,
      )
    ) {
      return;
    }
    try {
      const deleted = await ipc.redisDeletePrefix(
        connection.connectionId,
        `${prefix}:`,
      );
      toast.success(
        `Deleted ${deleted} ${deleted === 1 ? "key" : "keys"} matching "${pattern}"`,
      );
      setKeys((prev) =>
        prev.filter((item) => !item.key.startsWith(`${prefix}:`)),
      );
      useRedisRefreshStore.getState().bump(connection.connectionId);
    } catch (err) {
      toast.error(formatRedisError(err));
    }
  }

  async function handleConfirmRename(event: React.FormEvent) {
    event.preventDefault();
    if (!renameTarget) return;
    const nextKey = renameValue.trim();
    if (!nextKey || nextKey === renameTarget) {
      setRenameTarget(null);
      return;
    }
    setRenaming(true);
    try {
      await ipc.redisRenameKey(connection.connectionId, renameTarget, nextKey);
      toast.success(`Renamed to "${nextKey}"`);
      setRenameTarget(null);
      useRedisRefreshStore.getState().bump(connection.connectionId);
      openRedisKeyTab(connection, nextKey);
    } catch (err) {
      toast.error(formatRedisError(err));
    } finally {
      setRenaming(false);
    }
  }

  function renderTreeNodes(nodes: RedisTreeNode[], depth: number) {
    return nodes.map((node) => {
      if (node.kind === "folder") {
        const isClosed = Boolean(collapsed[node.id]);
        return (
          <div key={node.id}>
            <button
              type="button"
              className="flex w-full items-center gap-1.5 rounded border-0 bg-transparent px-1.5 py-1 text-left text-xs text-foreground/90 hover:bg-accent"
              style={{ paddingLeft: `${8 + depth * 12}px` }}
              onClick={() =>
                setCollapsed((prev) => ({
                  ...prev,
                  [node.id]: !prev[node.id],
                }))
              }
              onContextMenu={(event) => {
                event.preventDefault();
                setContextMenu({
                  kind: "folder",
                  prefix: node.prefix,
                  keyCount: node.keyCount,
                  x: event.clientX,
                  y: event.clientY,
                });
              }}
            >
              {isClosed ? (
                <ChevronRight size={12} className="shrink-0 text-muted-foreground" />
              ) : (
                <ChevronDown size={12} className="shrink-0 text-muted-foreground" />
              )}
              {isClosed ? (
                <Folder size={13} className="shrink-0 text-muted-foreground" />
              ) : (
                <FolderOpen size={13} className="shrink-0 text-muted-foreground" />
              )}
              <span className="min-w-0 flex-1 truncate font-medium">
                {node.name}
              </span>
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-muted-foreground">
                {node.keyCount}
              </span>
            </button>
            {!isClosed && renderTreeNodes(node.children, depth + 1)}
          </div>
        );
      }

      const badge = redisTypeBadge(node.entry.keyType);
      const isSelected = activeKeyName === node.entry.key;
      return (
        <button
          key={node.id}
          type="button"
          title={`${node.entry.key} (${node.entry.keyType} · ${formatTtl(node.entry.ttlSeconds)})`}
          className={cn(
            "flex w-full items-center gap-1.5 rounded border-0 bg-transparent px-1.5 py-1 text-left text-xs transition-colors hover:bg-accent",
            isSelected && "bg-primary/12 text-foreground font-medium",
          )}
          style={{ paddingLeft: `${20 + depth * 12}px` }}
          onClick={() => openRedisKeyTab(connection, node.entry.key)}
          onContextMenu={(event) => {
            event.preventDefault();
            setContextMenu({
              kind: "key",
              key: node.entry.key,
              x: event.clientX,
              y: event.clientY,
            });
          }}
        >
          <span
            className={cn(
              "inline-flex w-9 shrink-0 items-center justify-center rounded px-1 py-0.5 font-mono text-[9px] font-semibold leading-none tracking-wide",
              badge.className,
            )}
          >
            {badge.label}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
            {node.name}
          </span>
        </button>
      );
    });
  }

  return (
    <aside className="schema-sidebar" aria-label="Redis keyspace explorer">
      <div className="sidebar-top-controls flex flex-col gap-2 border-b border-border p-2.5">
        <div className="flex items-center gap-1.5">
          <Select
            value={connection.database ?? "db0"}
            disabled={switchingDatabase}
            onValueChange={(next) => onSwitchDatabase(next)}
          >
            <SelectTrigger
              aria-label="Redis database"
              className="h-8 flex-1 text-xs"
            >
              <div className="flex items-center gap-1.5 truncate">
                <Database size={13} className="shrink-0 text-muted-foreground" />
                <SelectValue />
              </div>
            </SelectTrigger>
            <SelectContent>
              {databaseOptions.map((db) => (
                <SelectItem key={db} value={db}>
                  {db}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 shrink-0"
            aria-label="Refresh keys"
            title="Refresh keys"
            disabled={loading}
            onClick={() => void scan(activePattern, 0, false)}
          >
            <RefreshCw
              size={13}
              className={spinning ? REFRESH_SPIN_CLASS : undefined}
            />
          </Button>

          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 shrink-0"
            aria-label="New Redis key"
            title={
              connection.readOnly
                ? "Read-only connection"
                : "Create new Redis key"
            }
            disabled={connection.readOnly}
            onClick={() => setNewKeyOpen(true)}
          >
            <Plus size={14} />
          </Button>
        </div>

        <div className="flex items-center gap-1.5">
          <div className="relative flex flex-1 items-center">
            <Input
              type="text"
              aria-label="Filter keys or glob pattern"
              placeholder="Filter or pattern (user:*)"
              value={filterInput}
              onChange={(e) => setFilterInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  applyServerPattern();
                }
              }}
              className="h-8 pr-6 text-xs"
            />
            {filterInput && (
              <button
                type="button"
                aria-label="Clear key filter"
                onClick={() => {
                  setFilterInput("");
                  if (activePattern !== "*") {
                    setActivePattern("*");
                  }
                }}
                className="absolute right-1.5 inline-flex size-4 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
              >
                <X size={12} />
              </button>
            )}
          </div>

          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-8 shrink-0"
            aria-label={
              viewMode === "tree"
                ? "Switch to flat key list"
                : "Switch to namespace tree"
            }
            title={
              viewMode === "tree"
                ? "Tree view (grouped by ':') — click for flat list"
                : "Flat view — click for ':' namespace tree"
            }
            onClick={() =>
              setViewMode((mode) => (mode === "tree" ? "flat" : "tree"))
            }
          >
            {viewMode === "tree" ? (
              <FolderTree size={13} />
            ) : (
              <List size={13} />
            )}
          </Button>
        </div>
      </div>

      <div className="flex items-center justify-between px-3 py-2 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
        <span className="flex items-center gap-1.5">
          <span>KEYS</span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-foreground/80">
            {totalDbSize != null && activePattern === "*"
              ? `${keys.length}/${totalDbSize}`
              : filteredKeys.length}
          </span>
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 text-[10px] font-medium tracking-normal text-muted-foreground normal-case hover:bg-accent hover:text-foreground"
            title="Open Redis Server Info"
            onClick={() => openRedisInfoTab(connection)}
          >
            <Activity size={11} />
            <span>Info</span>
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 text-[10px] font-medium tracking-normal text-muted-foreground normal-case hover:bg-accent hover:text-foreground"
            title="Open Redis Pub/Sub"
            onClick={() => openRedisPubSubTab(connection)}
          >
            <Radio size={11} />
            <span>Pub/Sub</span>
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 text-[10px] font-medium tracking-normal text-muted-foreground normal-case hover:bg-accent hover:text-foreground"
            title="Open Redis Console"
            onClick={() => openRedisConsoleTab(connection)}
          >
            <Terminal size={11} />
            <span>Console</span>
          </button>
        </div>
      </div>

      {activePattern !== "*" && (
        <div className="mx-2.5 mb-1.5 flex items-center justify-between rounded bg-primary/10 px-2 py-1 text-[11px] text-primary">
          <span className="truncate font-mono">MATCH {activePattern}</span>
          <button
            type="button"
            className="ml-1 border-0 bg-transparent p-0 text-primary hover:opacity-80"
            onClick={() => {
              setFilterInput("");
              setActivePattern("*");
            }}
          >
            Reset
          </button>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {error ? (
          <p className="px-2 py-3 text-xs text-destructive">{error}</p>
        ) : loading && keys.length === 0 ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">
            Scanning keys…
          </p>
        ) : filteredKeys.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs text-muted-foreground">
            <p className="m-0">
              {keys.length === 0
                ? "No keys found in this database."
                : "No loaded keys match filter. Press Enter to scan server."}
            </p>
            {filterInput.trim() && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={applyServerPattern}
              >
                Scan server for “{filterInput.trim()}”
              </Button>
            )}
          </div>
        ) : viewMode === "tree" ? (
          <div className="space-y-0.5">{renderTreeNodes(treeNodes, 0)}</div>
        ) : (
          <div className="space-y-0.5">
            {filteredKeys.map((entry) => {
              const badge = redisTypeBadge(entry.keyType);
              const isSelected = activeKeyName === entry.key;
              return (
                <button
                  key={entry.key}
                  type="button"
                  title={`${entry.key} (${entry.keyType} · ${formatTtl(entry.ttlSeconds)})`}
                  className={cn(
                    "flex w-full items-center gap-1.5 rounded border-0 bg-transparent px-2 py-1 text-left text-xs transition-colors hover:bg-accent",
                    isSelected && "bg-primary/12 text-foreground font-medium",
                  )}
                  onClick={() => openRedisKeyTab(connection, entry.key)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setContextMenu({
                      kind: "key",
                      key: entry.key,
                      x: event.clientX,
                      y: event.clientY,
                    });
                  }}
                >
                  <span
                    className={cn(
                      "inline-flex w-9 shrink-0 items-center justify-center rounded px-1 py-0.5 font-mono text-[9px] font-semibold leading-none tracking-wide",
                      badge.className,
                    )}
                  >
                    {badge.label}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                    {entry.key}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {cursor !== 0 && (
          <div className="px-2 pt-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full"
              disabled={loadingMore}
              onClick={() => void scan(activePattern, cursor, true)}
            >
              {loadingMore ? "Loading…" : "Load more keys"}
            </Button>
          </div>
        )}
      </div>

      {contextMenu && (
        <div
          ref={menuRef}
          role="menu"
          className="fixed z-50 min-w-[180px] rounded-md border border-border bg-popover p-1 shadow-lg"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          {contextMenu.kind === "key" ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent"
                onClick={() => {
                  void navigator.clipboard?.writeText(contextMenu.key);
                  toast.success("Key name copied");
                  setContextMenu(null);
                }}
              >
                <Copy size={12} />
                Copy key name
              </button>
              {!connection.readOnly && (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center gap-2 rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent"
                    onClick={() => {
                      setRenameTarget(contextMenu.key);
                      setRenameValue(contextMenu.key);
                      setContextMenu(null);
                    }}
                  >
                    <Pencil size={12} />
                    Rename key…
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="flex w-full items-center gap-2 rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-destructive/10"
                    onClick={() => void handleDeleteKey(contextMenu.key)}
                  >
                    <Trash2 size={12} />
                    Delete key
                  </button>
                </>
              )}
            </>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent"
                onClick={() => {
                  const pat = `${contextMenu.prefix}:*`;
                  setFilterInput(pat);
                  setActivePattern(pat);
                  void scan(pat, 0, false);
                  setContextMenu(null);
                }}
              >
                <Filter size={12} />
                Filter by prefix
              </button>
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent"
                onClick={() => {
                  void navigator.clipboard?.writeText(`${contextMenu.prefix}:*`);
                  toast.success("Prefix pattern copied");
                  setContextMenu(null);
                }}
              >
                <Copy size={12} />
                Copy prefix pattern
              </button>
              {!connection.readOnly && (
                <button
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-2 rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-destructive/10"
                  onClick={() => void handleDeleteFolder(contextMenu.prefix)}
                >
                  <Trash2 size={12} />
                  Delete folder keys…
                </button>
              )}
            </>
          )}
        </div>
      )}

      {newKeyOpen && (
        <RedisNewKeyModal
          connectionId={connection.connectionId}
          onCancel={() => setNewKeyOpen(false)}
          onCreated={(createdKey) => {
            setNewKeyOpen(false);
            useRedisRefreshStore.getState().bump(connection.connectionId);
            openRedisKeyTab(connection, createdKey);
          }}
        />
      )}

      {renameTarget && (
        <Modal
          title="Rename Redis Key"
          onCancel={() => setRenameTarget(null)}
          className="w-[min(420px,92vw)]"
          flushBody
        >
          <form
            onSubmit={(e) => void handleConfirmRename(e)}
            className="flex flex-col"
          >
            <div className="space-y-2.5 px-5 py-4">
              <Label htmlFor="redis-rename-input">New Key Name</Label>
              <Input
                id="redis-rename-input"
                autoFocus
                required
                className="font-mono text-xs"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
              />
            </div>
            <div className="modal-actions flex items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
              <Button
                type="button"
                variant="outline"
                disabled={renaming}
                onClick={() => setRenameTarget(null)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={renaming || !renameValue.trim()}>
                {renaming ? "Renaming…" : "Rename"}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </aside>
  );
}
