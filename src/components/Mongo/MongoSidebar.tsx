import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Database,
  FileJson2,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  ipc,
  type ActiveConnection,
  type MongoCollectionSummary,
} from "../../lib/ipc";
import { REFRESH_SPIN_CLASS, useMinSpin } from "../../lib/useMinSpin";
import { useWorkspaceStore } from "../../state/workspace";
import { useMongoRefreshStore } from "../../state/mongo-events";
import { toast } from "../../state/toast";
import {
  formatMongoError,
  openMongoCollectionTab,
  openMongoConsoleTab,
} from "./mongo-helpers";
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

export function MongoSidebar({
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
  const [collections, setCollections] = useState<MongoCollectionSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState("");
  const [newColOpen, setNewColOpen] = useState(false);
  const [newColName, setNewColName] = useState("");
  const [creating, setCreating] = useState(false);
  const [contextMenu, setContextMenu] = useState<{
    collection: string;
    x: number;
    y: number;
  } | null>(null);

  const menuRef = useRef<HTMLDivElement>(null);
  const { spinning } = useMinSpin(loading);
  const revision = useMongoRefreshStore(
    (state) => state.revisions[connection.connectionId] ?? 0,
  );
  const activeTab = useWorkspaceStore((state) => {
    const id = state.activeTabId;
    return id ? state.tabs[id] : undefined;
  });

  const activeCollection =
    activeTab?.type === "mongo_collection" &&
    activeTab.connectionId === connection.connectionId
      ? activeTab.collection
      : undefined;

  const loadCollections = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const list = await ipc.mongoListCollections(connection.connectionId);
      setCollections(list);
    } catch (err) {
      setError(formatMongoError(err));
    } finally {
      setLoading(false);
    }
  }, [connection.connectionId]);

  useEffect(() => {
    void loadCollections();
  }, [loadCollections, connection.database, revision]);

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

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return collections;
    return collections.filter((c) => c.name.toLowerCase().includes(q));
  }, [collections, filter]);

  const databaseOptions = useMemo(() => {
    const list =
      databases && databases.length > 0
        ? databases
        : [connection.database ?? "admin"];
    if (connection.database && !list.includes(connection.database)) {
      return [connection.database, ...list];
    }
    return list;
  }, [databases, connection.database]);

  async function handleCreateCollection(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = newColName.trim();
    if (!trimmed || connection.readOnly) return;
    setCreating(true);
    try {
      await ipc.mongoCreateCollection(connection.connectionId, trimmed);
      toast.success(`Created collection "${trimmed}"`);
      setNewColName("");
      setNewColOpen(false);
      useMongoRefreshStore.getState().bump(connection.connectionId);
      openMongoCollectionTab(connection, trimmed);
    } catch (err) {
      toast.error(formatMongoError(err));
    } finally {
      setCreating(false);
    }
  }

  async function handleDropCollection(name: string) {
    setContextMenu(null);
    if (connection.readOnly) return;
    if (
      !window.confirm(
        `Drop MongoDB collection "${name}"? All documents and indexes in it will be permanently deleted.`,
      )
    ) {
      return;
    }
    try {
      await ipc.mongoDropCollection(connection.connectionId, name);
      toast.success(`Dropped collection "${name}"`);
      setCollections((prev) => prev.filter((c) => c.name !== name));
      useMongoRefreshStore.getState().bump(connection.connectionId);
    } catch (err) {
      toast.error(formatMongoError(err));
    }
  }

  return (
    <aside className="schema-sidebar" aria-label="MongoDB collection explorer">
      <div className="sidebar-top-controls flex flex-col gap-2 border-b border-border p-2.5">
        <div className="flex items-center gap-1.5">
          <Select
            value={connection.database ?? databaseOptions[0] ?? "admin"}
            disabled={switchingDatabase}
            onValueChange={(next) => onSwitchDatabase(next)}
          >
            <SelectTrigger
              aria-label="MongoDB database"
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
            aria-label="Refresh collections"
            title="Refresh collections"
            disabled={loading}
            onClick={() => void loadCollections()}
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
            aria-label="New collection"
            title={
              connection.readOnly
                ? "Read-only connection"
                : "Create new collection"
            }
            disabled={connection.readOnly}
            onClick={() => setNewColOpen(true)}
          >
            <Plus size={14} />
          </Button>
        </div>

        <div className="relative flex items-center">
          <Input
            type="text"
            aria-label="Filter collections"
            placeholder="Filter collections…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="h-8 pr-6 text-xs"
          />
          {filter && (
            <button
              type="button"
              aria-label="Clear collection filter"
              onClick={() => setFilter("")}
              className="absolute right-1.5 inline-flex size-4 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      <div className="flex items-center justify-between px-3 py-2 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
        <span className="flex items-center gap-1.5">
          <span>COLLECTIONS</span>
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none tabular-nums text-foreground/80">
            {filtered.length}
          </span>
        </span>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded border-0 bg-transparent px-1.5 py-0.5 text-[10px] font-medium tracking-normal text-muted-foreground normal-case hover:bg-accent hover:text-foreground"
          title="Open MongoDB Console"
          onClick={() => openMongoConsoleTab(connection)}
        >
          <Terminal size={11} />
          <span>Console</span>
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {error ? (
          <p className="px-2 py-3 text-xs text-destructive">{error}</p>
        ) : loading && collections.length === 0 ? (
          <p className="px-2 py-3 text-xs text-muted-foreground">
            Loading collections…
          </p>
        ) : filtered.length === 0 ? (
          <p className="px-2 py-4 text-center text-xs text-muted-foreground">
            {collections.length === 0
              ? "No collections in this database."
              : "No matching collections."}
          </p>
        ) : (
          <div className="space-y-0.5">
            {filtered.map((col) => {
              const isSelected = activeCollection === col.name;
              return (
                <button
                  key={col.name}
                  type="button"
                  title={`${col.name} (${col.collectionType})`}
                  className={cn(
                    "flex w-full items-center gap-1.5 rounded border-0 bg-transparent px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent",
                    isSelected && "bg-primary/12 text-foreground font-medium",
                  )}
                  onClick={() => openMongoCollectionTab(connection, col.name)}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setContextMenu({
                      collection: col.name,
                      x: event.clientX,
                      y: event.clientY,
                    });
                  }}
                >
                  <FileJson2
                    size={13}
                    className="shrink-0 text-emerald-500/80"
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
                    {col.name}
                  </span>
                  {col.documentCount != null && (
                    <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-muted-foreground">
                      {col.documentCount.toLocaleString()}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {contextMenu && (
        <div
          ref={menuRef}
          role="menu"
          className="fixed z-50 min-w-[175px] rounded-md border border-border bg-popover p-1 shadow-lg"
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent"
            onClick={() => {
              void navigator.clipboard?.writeText(contextMenu.collection);
              toast.success("Collection name copied");
              setContextMenu(null);
            }}
          >
            <Copy size={12} />
            Copy collection name
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-popover-foreground hover:bg-accent"
            onClick={() => {
              openMongoConsoleTab(
                connection,
                JSON.stringify(
                  { collStats: contextMenu.collection },
                  null,
                  2,
                ),
              );
              setContextMenu(null);
            }}
          >
            <Terminal size={12} />
            Inspect stats in Console
          </button>
          {!connection.readOnly && (
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 rounded border-0 bg-transparent px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-destructive/10"
              onClick={() => void handleDropCollection(contextMenu.collection)}
            >
              <Trash2 size={12} />
              Drop collection…
            </button>
          )}
        </div>
      )}

      {newColOpen && (
        <Modal
          title="New MongoDB Collection"
          onCancel={() => setNewColOpen(false)}
          className="w-[min(420px,92vw)]"
          flushBody
        >
          <form
            onSubmit={(e) => void handleCreateCollection(e)}
            className="flex flex-col"
          >
            <div className="space-y-2.5 px-5 py-4">
              <Label htmlFor="mongo-new-collection">Collection Name</Label>
              <Input
                id="mongo-new-collection"
                autoFocus
                required
                placeholder="users"
                className="font-mono text-xs"
                value={newColName}
                onChange={(e) => setNewColName(e.target.value)}
              />
            </div>
            <div className="modal-actions flex items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
              <Button
                type="button"
                variant="outline"
                disabled={creating}
                onClick={() => setNewColOpen(false)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={creating || !newColName.trim()}>
                {creating ? "Creating…" : "Create"}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </aside>
  );
}
