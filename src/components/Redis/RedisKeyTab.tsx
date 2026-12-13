import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Braces,
  Check,
  Clock,
  Copy,
  FileCode2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  ipc,
  type RedisHashEntry,
  type RedisKeyDetail,
  type RedisKeyTab as RedisKeyTabModel,
  type RedisZSetEntry,
} from "../../lib/ipc";
import { REFRESH_SPIN_CLASS, useMinSpin } from "../../lib/useMinSpin";
import { useConnectionsStore } from "../../state/connections";
import { useWorkspaceStore } from "../../state/workspace";
import { useRedisRefreshStore } from "../../state/redis-events";
import { toast } from "../../state/toast";
import { formatBytes, formatTtl, redisTypeBadge } from "./redis-tree";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

function errorText(err: unknown): string {
  if (typeof err === "object" && err && "data" in err) {
    const data = (err as { data: unknown }).data;
    if (typeof data === "string") return data;
    if (typeof data === "object" && data && "message" in data) {
      return String((data as { message: unknown }).message);
    }
  }
  return String(err);
}

function tryFormatJson(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return null;
  }
}

export function RedisKeyTab({ tab }: { tab: RedisKeyTabModel }) {
  const connection = useConnectionsStore((state) =>
    tab.connectionId ? state.openConnections[tab.connectionId] : undefined,
  );
  const readOnly = Boolean(connection?.readOnly);

  const [detail, setDetail] = useState<RedisKeyDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  // String state
  const [stringDraft, setStringDraft] = useState("");
  const [stringMode, setStringMode] = useState<"decoded" | "raw" | "json">("raw");

  // Header inline edits
  const [editingTtl, setEditingTtl] = useState(false);
  const [ttlDraft, setTtlDraft] = useState("");
  const [editingKeyName, setEditingKeyName] = useState(false);
  const [keyNameDraft, setKeyNameDraft] = useState(tab.key);

  // Collection add/edit states
  const [collectionFilter, setCollectionFilter] = useState("");
  const [addField, setAddField] = useState("");
  const [addValue, setAddValue] = useState("");
  const [addScore, setAddScore] = useState("0");
  const [editingRowKey, setEditingRowKey] = useState<string | null>(null);
  const [editRowField, setEditRowField] = useState("");
  const [editRowValue, setEditRowValue] = useState("");
  const [editRowScore, setEditRowScore] = useState("");

  const { spinning } = useMinSpin(loading);

  const loadKey = useCallback(
    async (cursor = 0, append = false) => {
      if (!tab.connectionId) return;
      setLoading(true);
      setError("");
      try {
        const next = await ipc.redisGetKey(tab.connectionId, tab.key, cursor, 200);
        if (append && detail && detail.value.kind === next.value.kind) {
          if (detail.value.kind === "hash" && next.value.kind === "hash") {
            const seen = new Set(detail.value.entries.map((e) => e.field));
            const merged = [...detail.value.entries];
            for (const entry of next.value.entries) {
              if (!seen.has(entry.field)) {
                seen.add(entry.field);
                merged.push(entry);
              }
            }
            next.value = { ...next.value, entries: merged };
          } else if (detail.value.kind === "list" && next.value.kind === "list") {
            next.value = {
              ...next.value,
              start: 0,
              items: [...detail.value.items, ...next.value.items],
            };
          } else if (detail.value.kind === "set" && next.value.kind === "set") {
            const merged = Array.from(
              new Set([...detail.value.members, ...next.value.members]),
            );
            next.value = { ...next.value, members: merged };
          } else if (detail.value.kind === "zset" && next.value.kind === "zset") {
            const map = new Map<string, RedisZSetEntry>();
            for (const e of detail.value.entries) map.set(e.member, e);
            for (const e of next.value.entries) map.set(e.member, e);
            const merged = Array.from(map.values()).sort(
              (a, b) => a.score - b.score || a.member.localeCompare(b.member),
            );
            next.value = { ...next.value, entries: merged };
          }
        }
        setDetail(next);
        if (next.value.kind === "string" && !append) {
          if (next.value.isBinary && next.value.decodedValue) {
            setStringMode("decoded");
            setStringDraft(next.value.decodedValue);
          } else {
            const pretty = !next.value.isBinary
              ? tryFormatJson(next.value.value)
              : null;
            if (pretty !== null) {
              setStringMode("json");
              setStringDraft(pretty);
            } else {
              setStringMode("raw");
              setStringDraft(next.value.value);
            }
          }
        }
      } catch (err) {
        setError(errorText(err));
      } finally {
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tab.connectionId, tab.key],
  );

  useEffect(() => {
    setKeyNameDraft(tab.key);
    setEditingKeyName(false);
    setEditingTtl(false);
    setEditingRowKey(null);
    void loadKey(0, false);
  }, [loadKey, tab.key]);

  const stringDirty = useMemo(() => {
    if (
      !detail ||
      detail.value.kind !== "string" ||
      detail.value.isBinary ||
      stringMode === "decoded"
    ) {
      return false;
    }
    const baseline =
      stringMode === "json"
        ? (tryFormatJson(detail.value.value) ?? detail.value.value)
        : detail.value.value;
    return stringDraft !== baseline;
  }, [detail, stringDraft, stringMode]);

  async function saveString() {
    if (!tab.connectionId || readOnly || !detail || detail.value.kind !== "string") {
      return;
    }
    setSaving(true);
    try {
      await ipc.redisSetKey(tab.connectionId, {
        op: "set_string",
        key: tab.key,
        value: stringDraft,
        ttlSeconds: null,
      });
      toast.success("Value saved");
      useRedisRefreshStore.getState().bump(tab.connectionId);
      await loadKey(0, false);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  async function saveTtl(persist: boolean) {
    if (!tab.connectionId || readOnly) return;
    let ttlSeconds: number | null = null;
    if (!persist) {
      const parsed = Number(ttlDraft.trim());
      if (!Number.isInteger(parsed) || parsed <= 0) {
        toast.error("TTL must be a positive integer (seconds).");
        return;
      }
      ttlSeconds = parsed;
    }
    setSaving(true);
    try {
      await ipc.redisSetTtl(tab.connectionId, tab.key, ttlSeconds);
      toast.success(
        ttlSeconds ? `TTL set to ${formatTtl(ttlSeconds)}` : "Key persisted (no expiry)",
      );
      setEditingTtl(false);
      useRedisRefreshStore.getState().bump(tab.connectionId);
      await loadKey(0, false);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  async function saveRename() {
    if (!tab.connectionId || readOnly) return;
    const nextKey = keyNameDraft.trim();
    if (!nextKey || nextKey === tab.key) {
      setEditingKeyName(false);
      return;
    }
    setSaving(true);
    try {
      await ipc.redisRenameKey(tab.connectionId, tab.key, nextKey);
      useWorkspaceStore
        .getState()
        .updateTab(tab.id, { key: nextKey, title: nextKey });
      toast.success(`Renamed key to "${nextKey}"`);
      setEditingKeyName(false);
      useRedisRefreshStore.getState().bump(tab.connectionId);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  async function deleteKey() {
    if (!tab.connectionId || readOnly) return;
    if (!window.confirm(`Delete Redis key "${tab.key}"?`)) return;
    setSaving(true);
    try {
      await ipc.redisDeleteKeys(tab.connectionId, [tab.key]);
      toast.success(`Deleted "${tab.key}"`);
      useRedisRefreshStore.getState().bump(tab.connectionId);
      const workspace = useWorkspaceStore.getState();
      const paneId = workspace.activePaneId;
      workspace.closeTab(paneId, tab.id);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  async function runMutation(
    request: Parameters<typeof ipc.redisSetKey>[1],
    successMsg: string,
  ) {
    if (!tab.connectionId || readOnly) return;
    setSaving(true);
    try {
      await ipc.redisSetKey(tab.connectionId, request);
      toast.success(successMsg);
      setEditingRowKey(null);
      setAddField("");
      setAddValue("");
      useRedisRefreshStore.getState().bump(tab.connectionId);
      await loadKey(0, false);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  const badge = redisTypeBadge(detail?.keyType ?? "string");
  const memoryLabel = formatBytes(detail?.memoryBytes);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Header bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--surface)] px-3 py-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={cn(
              "inline-flex shrink-0 items-center justify-center rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide",
              badge.className,
            )}
          >
            {badge.label}
          </span>

          {editingKeyName ? (
            <form
              className="flex min-w-0 flex-1 items-center gap-1.5"
              onSubmit={(e) => {
                e.preventDefault();
                void saveRename();
              }}
            >
              <Input
                autoFocus
                className="h-7 max-w-md font-mono text-xs"
                value={keyNameDraft}
                onChange={(e) => setKeyNameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    setEditingKeyName(false);
                    setKeyNameDraft(tab.key);
                  }
                }}
              />
              <Button
                type="submit"
                size="sm"
                className="h-7 px-2"
                disabled={saving}
              >
                <Check size={12} />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 px-2"
                onClick={() => {
                  setEditingKeyName(false);
                  setKeyNameDraft(tab.key);
                }}
              >
                <X size={12} />
              </Button>
            </form>
          ) : (
            <div className="flex min-w-0 items-center gap-1">
              <span
                className="truncate font-mono text-xs font-semibold text-foreground"
                title={tab.key}
              >
                {tab.key}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-6 shrink-0 text-muted-foreground"
                aria-label="Copy key name"
                title="Copy key name"
                onClick={() => {
                  void navigator.clipboard?.writeText(tab.key);
                  toast.success("Key name copied");
                }}
              >
                <Copy size={12} />
              </Button>
              {!readOnly && (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-6 shrink-0 text-muted-foreground"
                  aria-label="Rename key"
                  title="Rename key"
                  onClick={() => {
                    setKeyNameDraft(tab.key);
                    setEditingKeyName(true);
                  }}
                >
                  <Pencil size={12} />
                </Button>
              )}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {detail && (
            <>
              {editingTtl ? (
                <form
                  className="flex items-center gap-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveTtl(false);
                  }}
                >
                  <Input
                    autoFocus
                    type="number"
                    min="1"
                    placeholder="Seconds"
                    className="h-7 w-24 text-xs"
                    value={ttlDraft}
                    onChange={(e) => setTtlDraft(e.target.value)}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={saving}
                  >
                    Set
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="h-7 px-2 text-xs"
                    disabled={saving}
                    onClick={() => void saveTtl(true)}
                  >
                    Persist
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-7"
                    onClick={() => setEditingTtl(false)}
                  >
                    <X size={12} />
                  </Button>
                </form>
              ) : (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="h-7 gap-1.5 px-2 text-[11px] tabular-nums"
                  disabled={readOnly}
                  title={readOnly ? "TTL (read-only)" : "Click to edit TTL"}
                  onClick={() => {
                    setTtlDraft(
                      detail.ttlSeconds > 0 ? String(detail.ttlSeconds) : "",
                    );
                    setEditingTtl(true);
                  }}
                >
                  <Clock size={12} />
                  <span>TTL: {formatTtl(detail.ttlSeconds)}</span>
                </Button>
              )}

              {memoryLabel && (
                <span className="rounded bg-secondary px-2 py-1 text-[11px] tabular-nums text-muted-foreground">
                  {memoryLabel}
                </span>
              )}
            </>
          )}

          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-7"
            aria-label="Refresh key"
            title="Refresh key"
            disabled={loading}
            onClick={() => void loadKey(0, false)}
          >
            <RefreshCw
              size={13}
              className={spinning ? REFRESH_SPIN_CLASS : undefined}
            />
          </Button>

          {!readOnly && (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              disabled={saving}
              onClick={() => void deleteKey()}
            >
              <Trash2 size={12} />
              Delete
            </Button>
          )}
        </div>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {error ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            {error}
          </div>
        ) : !detail ? (
          <p className="text-xs text-muted-foreground">Loading key…</p>
        ) : detail.value.kind === "string" ? (
          <div className="flex h-full min-h-[240px] flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {detail.value.decodedValue && (
                  <Button
                    type="button"
                    size="sm"
                    variant={stringMode === "decoded" ? "default" : "secondary"}
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => {
                      if (
                        detail.value.kind === "string" &&
                        detail.value.decodedValue
                      ) {
                        setStringMode("decoded");
                        setStringDraft(detail.value.decodedValue);
                      }
                    }}
                  >
                    <Sparkles size={12} />
                    Decoded ({detail.value.decodedFormat ?? "Auto"})
                  </Button>
                )}
                <Button
                  type="button"
                  size="sm"
                  variant={stringMode === "raw" ? "default" : "secondary"}
                  className="h-7 gap-1 px-2.5 text-xs"
                  onClick={() => {
                    setStringMode("raw");
                    if (detail.value.kind === "string") {
                      setStringDraft(detail.value.value);
                    }
                  }}
                >
                  {detail.value.isBinary && <FileCode2 size={12} />}
                  {detail.value.isBinary ? "Hex" : "Raw"}
                </Button>
                {!detail.value.isBinary && (
                  <Button
                    type="button"
                    size="sm"
                    variant={stringMode === "json" ? "default" : "secondary"}
                    className="h-7 gap-1 px-2.5 text-xs"
                    onClick={() => {
                      const base =
                        stringMode === "decoded" &&
                        detail.value.kind === "string"
                          ? detail.value.value
                          : stringDraft;
                      const formatted = tryFormatJson(base);
                      if (formatted !== null) {
                        setStringDraft(formatted);
                        setStringMode("json");
                      } else {
                        toast.error("Value is not valid JSON");
                      }
                    }}
                  >
                    <Braces size={12} />
                    Pretty JSON
                  </Button>
                )}
                <span className="ml-2 text-[11px] tabular-nums text-muted-foreground">
                  {formatBytes(detail.value.byteLen)}
                  {detail.value.truncated ? " (truncated)" : ""}
                  {detail.value.isBinary
                    ? stringMode === "decoded"
                      ? ` · decoded from ${detail.value.decodedFormat ?? "binary"}`
                      : " · binary hex preview"
                    : stringMode === "decoded"
                      ? ` · decoded from ${detail.value.decodedFormat ?? "encoded string"}`
                      : ""}
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 gap-1 px-2 text-xs"
                  onClick={() => {
                    void navigator.clipboard?.writeText(stringDraft);
                    toast.success("Value copied");
                  }}
                >
                  <Copy size={12} />
                  Copy
                </Button>
                {!readOnly &&
                  !detail.value.isBinary &&
                  !detail.value.truncated &&
                  stringMode !== "decoded" && (
                    <Button
                      type="button"
                      size="sm"
                      className="h-7 gap-1.5 px-3 text-xs"
                      disabled={!stringDirty || saving}
                      onClick={() => void saveString()}
                    >
                      <Save size={12} />
                      {saving ? "Saving…" : "Save"}
                    </Button>
                  )}
              </div>
            </div>

            <Textarea
              aria-label="Redis string value"
              readOnly={
                readOnly ||
                detail.value.isBinary ||
                detail.value.truncated ||
                stringMode === "decoded"
              }
              value={stringDraft}
              onChange={(e) => setStringDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                  e.preventDefault();
                  if (stringDirty && !readOnly) void saveString();
                }
              }}
              className="min-h-[260px] flex-1 resize-none font-mono text-xs leading-relaxed"
            />
          </div>
        ) : detail.value.kind === "hash" ? (
          <HashEditor
            entries={detail.value.entries}
            totalLen={detail.value.totalLen}
            cursor={detail.value.cursor}
            readOnly={readOnly}
            saving={saving}
            filter={collectionFilter}
            onFilterChange={setCollectionFilter}
            addField={addField}
            addValue={addValue}
            onAddFieldChange={setAddField}
            onAddValueChange={setAddValue}
            editingRowKey={editingRowKey}
            editRowField={editRowField}
            editRowValue={editRowValue}
            onStartEdit={(entry) => {
              setEditingRowKey(entry.field);
              setEditRowField(entry.field);
              setEditRowValue(entry.value);
            }}
            onCancelEdit={() => setEditingRowKey(null)}
            onEditFieldChange={setEditRowField}
            onEditValueChange={setEditRowValue}
            onAdd={() =>
              void runMutation(
                {
                  op: "hash_set",
                  key: tab.key,
                  field: addField.trim(),
                  value: addValue,
                },
                `Saved field "${addField.trim()}"`,
              )
            }
            onSaveEdit={(oldField) =>
              void runMutation(
                {
                  op: "hash_set",
                  key: tab.key,
                  field: editRowField.trim(),
                  value: editRowValue,
                  oldField,
                },
                `Updated field "${editRowField.trim()}"`,
              )
            }
            onDelete={(field) =>
              void runMutation(
                { op: "hash_delete", key: tab.key, field },
                `Removed field "${field}"`,
              )
            }
            onLoadMore={() => {
              if (detail.value.kind === "hash") {
                void loadKey(detail.value.cursor, true);
              }
            }}
          />
        ) : detail.value.kind === "list" ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground tabular-nums">
                Showing {detail.value.items.length} of {detail.value.totalLen}{" "}
                elements
              </span>
              {!readOnly && (
                <div className="flex items-center gap-1.5">
                  <Input
                    placeholder="New list item"
                    className="h-7 w-56 font-mono text-xs"
                    value={addValue}
                    onChange={(e) => setAddValue(e.target.value)}
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-7 gap-1 px-2 text-xs"
                    disabled={saving || !addValue}
                    onClick={() =>
                      void runMutation(
                        {
                          op: "list_push",
                          key: tab.key,
                          value: addValue,
                          head: true,
                        },
                        "Pushed to list head",
                      )
                    }
                  >
                    <Plus size={12} />
                    Push Head
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="h-7 gap-1 px-2 text-xs"
                    disabled={saving || !addValue}
                    onClick={() =>
                      void runMutation(
                        {
                          op: "list_push",
                          key: tab.key,
                          value: addValue,
                          head: false,
                        },
                        "Pushed to list tail",
                      )
                    }
                  >
                    <Plus size={12} />
                    Push Tail
                  </Button>
                </div>
              )}
            </div>

            <div className="overflow-hidden rounded-md border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-[var(--grid-header-bg)] text-[11px] text-muted-foreground">
                    <th className="w-16 px-2.5 py-1.5 font-medium">#</th>
                    <th className="px-2.5 py-1.5 font-medium">Value</th>
                    {!readOnly && <th className="w-24 px-2.5 py-1.5" />}
                  </tr>
                </thead>
                <tbody>
                  {detail.value.items.map((item, idx) => {
                    const rowIndex = detail.value.kind === "list" ? detail.value.start + idx : idx;
                    const rowId = String(rowIndex);
                    const editing = editingRowKey === rowId;
                    return (
                      <tr
                        key={rowId}
                        className={cn(
                          "border-b border-border/60 last:border-b-0",
                          idx % 2 === 1 && "bg-[var(--row-alt)]",
                        )}
                      >
                        <td className="px-2.5 py-1.5 font-mono text-muted-foreground tabular-nums">
                          {rowIndex}
                        </td>
                        <td className="px-2.5 py-1.5 font-mono">
                          {editing ? (
                            <Input
                              autoFocus
                              className="h-7 font-mono text-xs"
                              value={editRowValue}
                              onChange={(e) => setEditRowValue(e.target.value)}
                            />
                          ) : (
                            <span className="break-all">{item}</span>
                          )}
                        </td>
                        {!readOnly && (
                          <td className="px-2 py-1 text-right">
                            {editing ? (
                              <div className="inline-flex gap-1">
                                <Button
                                  type="button"
                                  size="icon"
                                  className="size-6"
                                  onClick={() =>
                                    void runMutation(
                                      {
                                        op: "list_set",
                                        key: tab.key,
                                        index: rowIndex,
                                        value: editRowValue,
                                      },
                                      `Updated index ${rowIndex}`,
                                    )
                                  }
                                >
                                  <Check size={12} />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="size-6"
                                  onClick={() => setEditingRowKey(null)}
                                >
                                  <X size={12} />
                                </Button>
                              </div>
                            ) : (
                              <div className="inline-flex gap-1">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="size-6"
                                  aria-label={`Edit index ${rowIndex}`}
                                  onClick={() => {
                                    setEditingRowKey(rowId);
                                    setEditRowValue(item);
                                  }}
                                >
                                  <Pencil size={12} />
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  className="size-6 text-destructive"
                                  aria-label={`Remove index ${rowIndex}`}
                                  onClick={() =>
                                    void runMutation(
                                      {
                                        op: "list_remove",
                                        key: tab.key,
                                        index: rowIndex,
                                      },
                                      `Removed index ${rowIndex}`,
                                    )
                                  }
                                >
                                  <Trash2 size={12} />
                                </Button>
                              </div>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {detail.value.items.length < detail.value.totalLen && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  if (detail.value.kind === "list") {
                    void loadKey(detail.value.items.length, true);
                  }
                }}
              >
                Load more elements
              </Button>
            )}
          </div>
        ) : detail.value.kind === "set" ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Input
                  placeholder="Filter members…"
                  className="h-7 w-48 text-xs"
                  value={collectionFilter}
                  onChange={(e) => setCollectionFilter(e.target.value)}
                />
                <span className="text-xs text-muted-foreground tabular-nums">
                  {detail.value.members.length} / {detail.value.totalLen}
                </span>
              </div>
              {!readOnly && (
                <form
                  className="flex items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!addValue) return;
                    void runMutation(
                      { op: "set_add", key: tab.key, member: addValue },
                      "Added set member",
                    );
                  }}
                >
                  <Input
                    placeholder="New member"
                    className="h-7 w-56 font-mono text-xs"
                    value={addValue}
                    onChange={(e) => setAddValue(e.target.value)}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    className="h-7 gap-1 px-2.5 text-xs"
                    disabled={saving || !addValue}
                  >
                    <Plus size={12} />
                    Add Member
                  </Button>
                </form>
              )}
            </div>

            <div className="overflow-hidden rounded-md border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-[var(--grid-header-bg)] text-[11px] text-muted-foreground">
                    <th className="px-2.5 py-1.5 font-medium">Member</th>
                    {!readOnly && <th className="w-16 px-2.5 py-1.5" />}
                  </tr>
                </thead>
                <tbody>
                  {detail.value.members
                    .filter(
                      (m) =>
                        !collectionFilter.trim() ||
                        m
                          .toLowerCase()
                          .includes(collectionFilter.trim().toLowerCase()),
                    )
                    .map((member, idx) => (
                      <tr
                        key={member}
                        className={cn(
                          "border-b border-border/60 last:border-b-0",
                          idx % 2 === 1 && "bg-[var(--row-alt)]",
                        )}
                      >
                        <td className="px-2.5 py-1.5 font-mono break-all">
                          {member}
                        </td>
                        {!readOnly && (
                          <td className="px-2 py-1 text-right">
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              className="size-6 text-destructive"
                              aria-label={`Remove ${member}`}
                              onClick={() =>
                                void runMutation(
                                  {
                                    op: "set_remove",
                                    key: tab.key,
                                    member,
                                  },
                                  "Removed set member",
                                )
                              }
                            >
                              <Trash2 size={12} />
                            </Button>
                          </td>
                        )}
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>

            {detail.value.cursor !== 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  if (detail.value.kind === "set") {
                    void loadKey(detail.value.cursor, true);
                  }
                }}
              >
                Load more members
              </Button>
            )}
          </div>
        ) : detail.value.kind === "zset" ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Input
                  placeholder="Filter members…"
                  className="h-7 w-44 text-xs"
                  value={collectionFilter}
                  onChange={(e) => setCollectionFilter(e.target.value)}
                />
                <span className="text-xs text-muted-foreground tabular-nums">
                  {detail.value.entries.length} / {detail.value.totalLen}
                </span>
              </div>
              {!readOnly && (
                <form
                  className="flex items-center gap-1.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const score = Number(addScore);
                    if (!addValue || !Number.isFinite(score)) return;
                    void runMutation(
                      {
                        op: "zset_add",
                        key: tab.key,
                        member: addValue,
                        score,
                      },
                      "Added sorted set member",
                    );
                  }}
                >
                  <Input
                    placeholder="Member"
                    className="h-7 w-44 font-mono text-xs"
                    value={addValue}
                    onChange={(e) => setAddValue(e.target.value)}
                  />
                  <Input
                    type="number"
                    step="any"
                    placeholder="Score"
                    className="h-7 w-24 font-mono text-xs"
                    value={addScore}
                    onChange={(e) => setAddScore(e.target.value)}
                  />
                  <Button
                    type="submit"
                    size="sm"
                    className="h-7 gap-1 px-2.5 text-xs"
                    disabled={saving || !addValue}
                  >
                    <Plus size={12} />
                    Add
                  </Button>
                </form>
              )}
            </div>

            <div className="overflow-hidden rounded-md border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-[var(--grid-header-bg)] text-[11px] text-muted-foreground">
                    <th className="w-28 px-2.5 py-1.5 font-medium">Score</th>
                    <th className="px-2.5 py-1.5 font-medium">Member</th>
                    {!readOnly && <th className="w-24 px-2.5 py-1.5" />}
                  </tr>
                </thead>
                <tbody>
                  {detail.value.entries
                    .filter(
                      (e) =>
                        !collectionFilter.trim() ||
                        e.member
                          .toLowerCase()
                          .includes(collectionFilter.trim().toLowerCase()),
                    )
                    .map((entry, idx) => {
                      const editing = editingRowKey === entry.member;
                      return (
                        <tr
                          key={entry.member}
                          className={cn(
                            "border-b border-border/60 last:border-b-0",
                            idx % 2 === 1 && "bg-[var(--row-alt)]",
                          )}
                        >
                          <td className="px-2.5 py-1.5 font-mono tabular-nums">
                            {editing ? (
                              <Input
                                type="number"
                                step="any"
                                className="h-7 w-24 font-mono text-xs"
                                value={editRowScore}
                                onChange={(e) => setEditRowScore(e.target.value)}
                              />
                            ) : (
                              entry.score
                            )}
                          </td>
                          <td className="px-2.5 py-1.5 font-mono break-all">
                            {editing ? (
                              <Input
                                className="h-7 font-mono text-xs"
                                value={editRowValue}
                                onChange={(e) => setEditRowValue(e.target.value)}
                              />
                            ) : (
                              entry.member
                            )}
                          </td>
                          {!readOnly && (
                            <td className="px-2 py-1 text-right">
                              {editing ? (
                                <div className="inline-flex gap-1">
                                  <Button
                                    type="button"
                                    size="icon"
                                    className="size-6"
                                    onClick={() => {
                                      const score = Number(editRowScore);
                                      if (!Number.isFinite(score)) return;
                                      void runMutation(
                                        {
                                          op: "zset_add",
                                          key: tab.key,
                                          member: editRowValue,
                                          score,
                                          oldMember: entry.member,
                                        },
                                        "Updated sorted set member",
                                      );
                                    }}
                                  >
                                    <Check size={12} />
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    className="size-6"
                                    onClick={() => setEditingRowKey(null)}
                                  >
                                    <X size={12} />
                                  </Button>
                                </div>
                              ) : (
                                <div className="inline-flex gap-1">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    className="size-6"
                                    onClick={() => {
                                      setEditingRowKey(entry.member);
                                      setEditRowValue(entry.member);
                                      setEditRowScore(String(entry.score));
                                    }}
                                  >
                                    <Pencil size={12} />
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    className="size-6 text-destructive"
                                    onClick={() =>
                                      void runMutation(
                                        {
                                          op: "zset_remove",
                                          key: tab.key,
                                          member: entry.member,
                                        },
                                        "Removed sorted set member",
                                      )
                                    }
                                  >
                                    <Trash2 size={12} />
                                  </Button>
                                </div>
                              )}
                            </td>
                          )}
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>

            {detail.value.cursor !== 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  if (detail.value.kind === "zset") {
                    void loadKey(detail.value.cursor, true);
                  }
                }}
              >
                Load more members
              </Button>
            )}
          </div>
        ) : detail.value.kind === "stream" ? (
          <div className="space-y-2.5">
            <span className="text-xs text-muted-foreground tabular-nums">
              Latest {detail.value.entries.length} of {detail.value.totalLen}{" "}
              stream entries (read-only)
            </span>
            <div className="overflow-hidden rounded-md border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-border bg-[var(--grid-header-bg)] text-[11px] text-muted-foreground">
                    <th className="w-44 px-2.5 py-1.5 font-medium">Entry ID</th>
                    <th className="px-2.5 py-1.5 font-medium">Fields</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.value.entries.map((entry, idx) => (
                    <tr
                      key={entry.id}
                      className={cn(
                        "border-b border-border/60 last:border-b-0",
                        idx % 2 === 1 && "bg-[var(--row-alt)]",
                      )}
                    >
                      <td className="px-2.5 py-1.5 font-mono text-muted-foreground">
                        {entry.id}
                      </td>
                      <td className="px-2.5 py-1.5 font-mono">
                        {JSON.stringify(
                          Object.fromEntries(
                            entry.fields.map((f) => [f.field, f.value]),
                          ),
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            Unsupported Redis type: <code>{detail.value.rawType}</code>. Use the
            Redis Console to inspect this key.
          </p>
        )}
      </div>
    </div>
  );
}

function HashEditor({
  entries,
  totalLen,
  cursor,
  readOnly,
  saving,
  filter,
  onFilterChange,
  addField,
  addValue,
  onAddFieldChange,
  onAddValueChange,
  editingRowKey,
  editRowField,
  editRowValue,
  onStartEdit,
  onCancelEdit,
  onEditFieldChange,
  onEditValueChange,
  onAdd,
  onSaveEdit,
  onDelete,
  onLoadMore,
}: {
  entries: RedisHashEntry[];
  totalLen: number;
  cursor: number;
  readOnly: boolean;
  saving: boolean;
  filter: string;
  onFilterChange: (v: string) => void;
  addField: string;
  addValue: string;
  onAddFieldChange: (v: string) => void;
  onAddValueChange: (v: string) => void;
  editingRowKey: string | null;
  editRowField: string;
  editRowValue: string;
  onStartEdit: (entry: RedisHashEntry) => void;
  onCancelEdit: () => void;
  onEditFieldChange: (v: string) => void;
  onEditValueChange: (v: string) => void;
  onAdd: () => void;
  onSaveEdit: (oldField: string) => void;
  onDelete: (field: string) => void;
  onLoadMore: () => void;
}) {
  const visible = entries.filter(
    (entry) =>
      !filter.trim() ||
      entry.field.toLowerCase().includes(filter.trim().toLowerCase()) ||
      entry.value.toLowerCase().includes(filter.trim().toLowerCase()),
  );

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Input
            placeholder="Filter fields…"
            className="h-7 w-44 text-xs"
            value={filter}
            onChange={(e) => onFilterChange(e.target.value)}
          />
          <span className="text-xs text-muted-foreground tabular-nums">
            {entries.length} / {totalLen} fields
          </span>
        </div>

        {!readOnly && (
          <form
            className="flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (!addField.trim()) return;
              onAdd();
            }}
          >
            <Input
              placeholder="Field"
              className="h-7 w-36 font-mono text-xs"
              value={addField}
              onChange={(e) => onAddFieldChange(e.target.value)}
            />
            <Input
              placeholder="Value"
              className="h-7 w-48 font-mono text-xs"
              value={addValue}
              onChange={(e) => onAddValueChange(e.target.value)}
            />
            <Button
              type="submit"
              size="sm"
              className="h-7 gap-1 px-2.5 text-xs"
              disabled={saving || !addField.trim()}
            >
              <Plus size={12} />
              Add Field
            </Button>
          </form>
        )}
      </div>

      <div className="overflow-hidden rounded-md border border-border">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="border-b border-border bg-[var(--grid-header-bg)] text-[11px] text-muted-foreground">
              <th className="w-1/3 px-2.5 py-1.5 font-medium">Field</th>
              <th className="px-2.5 py-1.5 font-medium">Value</th>
              {!readOnly && <th className="w-24 px-2.5 py-1.5" />}
            </tr>
          </thead>
          <tbody>
            {visible.map((entry, idx) => {
              const editing = editingRowKey === entry.field;
              return (
                <tr
                  key={entry.field}
                  className={cn(
                    "border-b border-border/60 last:border-b-0",
                    idx % 2 === 1 && "bg-[var(--row-alt)]",
                  )}
                >
                  <td className="px-2.5 py-1.5 font-mono font-medium">
                    {editing ? (
                      <Input
                        autoFocus
                        className="h-7 font-mono text-xs"
                        value={editRowField}
                        onChange={(e) => onEditFieldChange(e.target.value)}
                      />
                    ) : (
                      entry.field
                    )}
                  </td>
                  <td className="px-2.5 py-1.5 font-mono break-all">
                    {editing ? (
                      <Input
                        className="h-7 font-mono text-xs"
                        value={editRowValue}
                        onChange={(e) => onEditValueChange(e.target.value)}
                      />
                    ) : (
                      entry.value
                    )}
                  </td>
                  {!readOnly && (
                    <td className="px-2 py-1 text-right">
                      {editing ? (
                        <div className="inline-flex gap-1">
                          <Button
                            type="button"
                            size="icon"
                            className="size-6"
                            onClick={() => onSaveEdit(entry.field)}
                          >
                            <Check size={12} />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-6"
                            onClick={onCancelEdit}
                          >
                            <X size={12} />
                          </Button>
                        </div>
                      ) : (
                        <div className="inline-flex gap-1">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-6"
                            aria-label={`Edit ${entry.field}`}
                            onClick={() => onStartEdit(entry)}
                          >
                            <Pencil size={12} />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-6 text-destructive"
                            aria-label={`Delete ${entry.field}`}
                            onClick={() => onDelete(entry.field)}
                          >
                            <Trash2 size={12} />
                          </Button>
                        </div>
                      )}
                    </td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {cursor !== 0 && (
        <Button type="button" variant="outline" size="sm" onClick={onLoadMore}>
          Load more fields
        </Button>
      )}
    </div>
  );
}
