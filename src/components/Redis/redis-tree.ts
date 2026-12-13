import type { ActiveConnection, RedisKeySummary } from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";

export interface RedisTreeFolder {
  kind: "folder";
  id: string;
  name: string;
  prefix: string;
  keyCount: number;
  children: RedisTreeNode[];
}

export interface RedisTreeLeaf {
  kind: "key";
  id: string;
  name: string;
  entry: RedisKeySummary;
}

export type RedisTreeNode = RedisTreeFolder | RedisTreeLeaf;

export const REDIS_TYPE_BADGE: Record<
  string,
  { label: string; className: string }
> = {
  string: {
    label: "STR",
    className: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  },
  hash: {
    label: "HASH",
    className: "bg-sky-500/15 text-sky-600 dark:text-sky-400",
  },
  list: {
    label: "LIST",
    className: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  },
  set: {
    label: "SET",
    className: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
  },
  zset: {
    label: "ZSET",
    className: "bg-fuchsia-500/15 text-fuchsia-600 dark:text-fuchsia-400",
  },
  stream: {
    label: "STRM",
    className: "bg-rose-500/15 text-rose-600 dark:text-rose-400",
  },
};

export function redisTypeBadge(keyType: string): {
  label: string;
  className: string;
} {
  const normalized = keyType.toLowerCase();
  return (
    REDIS_TYPE_BADGE[normalized] ?? {
      label: normalized.slice(0, 4).toUpperCase() || "KEY",
      className: "bg-muted text-muted-foreground",
    }
  );
}

export function formatTtl(ttlSeconds: number): string {
  if (ttlSeconds === -1) return "No expiry";
  if (ttlSeconds <= -2) return "Expired";
  if (ttlSeconds < 60) return `${ttlSeconds}s`;
  const mins = Math.floor(ttlSeconds / 60);
  const secs = ttlSeconds % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatRedisError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  if (typeof err === "object" && err !== null) {
    const record = err as Record<string, unknown>;
    if (record.kind === "readOnlyBlocked") {
      return "Blocked by read-only connection.";
    }
    if (typeof record.data === "string") return record.data;
    if (
      typeof record.data === "object" &&
      record.data !== null &&
      "message" in record.data
    ) {
      return String((record.data as { message: unknown }).message);
    }
    if ("message" in record && typeof record.message === "string") {
      return record.message;
    }
  }
  return String(err);
}

export function formatBytes(bytes?: number | null): string | null {
  if (bytes == null || !Number.isFinite(bytes)) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0s";
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

interface MutableFolder {
  id: string;
  name: string;
  prefix: string;
  folders: Map<string, MutableFolder>;
  leaves: RedisTreeLeaf[];
}

function finalizeFolder(folder: MutableFolder): RedisTreeNode[] {
  const compare = (a: string, b: string) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  const folderNodes: RedisTreeFolder[] = Array.from(folder.folders.values())
    .sort((a, b) => compare(a.name, b.name))
    .map((child) => {
      const children = finalizeFolder(child);
      const keyCount = children.reduce(
        (sum, node) => sum + (node.kind === "folder" ? node.keyCount : 1),
        0,
      );
      return {
        kind: "folder",
        id: child.id,
        name: child.name,
        prefix: child.prefix,
        keyCount,
        children,
      };
    });

  const leafNodes = [...folder.leaves].sort((a, b) => compare(a.name, b.name));
  return [...folderNodes, ...leafNodes];
}

export function buildRedisKeyTree(
  keys: RedisKeySummary[],
  delimiter = ":",
): RedisTreeNode[] {
  const root: MutableFolder = {
    id: "",
    name: "",
    prefix: "",
    folders: new Map(),
    leaves: [],
  };

  for (const entry of keys) {
    const parts = delimiter ? entry.key.split(delimiter) : [entry.key];
    if (parts.length <= 1) {
      root.leaves.push({
        kind: "key",
        id: `key:${entry.key}`,
        name: entry.key,
        entry,
      });
      continue;
    }

    let current = root;
    const rawPrefixParts: string[] = [];
    for (let i = 0; i < parts.length - 1; i += 1) {
      const rawSeg = parts[i] ?? "";
      const displaySeg = rawSeg || "(empty)";
      rawPrefixParts.push(rawSeg);
      const prefix = rawPrefixParts.join(delimiter);
      const folderId = `folder:${prefix}`;
      let next = current.folders.get(rawSeg);
      if (!next) {
        next = {
          id: folderId,
          name: displaySeg,
          prefix,
          folders: new Map(),
          leaves: [],
        };
        current.folders.set(rawSeg, next);
      }
      current = next;
    }

    const leafName = parts[parts.length - 1] || entry.key;
    current.leaves.push({
      kind: "key",
      id: `key:${entry.key}`,
      name: leafName,
      entry,
    });
  }

  return finalizeFolder(root);
}

export function openRedisKeyTab(connection: ActiveConnection, key: string) {
  const id = JSON.stringify([
    connection.profileId,
    "redis_key",
    connection.database ?? "db0",
    key,
  ]);
  useWorkspaceStore.getState().openTab({
    id,
    type: "redis_key",
    title: key,
    profileId: connection.profileId,
    connectionId: connection.connectionId,
    disconnected: false,
    key,
    database: connection.database ?? "db0",
  });
}

export function openRedisConsoleTab(
  connection: ActiveConnection,
  commandText = "",
  paneId?: string,
) {
  useWorkspaceStore.getState().openTab(
    {
      id: crypto.randomUUID(),
      type: "redis_console",
      title: "Redis Console",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
      commandText,
    },
    paneId,
  );
}

export function openRedisInfoTab(
  connection: ActiveConnection,
  paneId?: string,
) {
  const id = JSON.stringify([connection.profileId, "redis_info"]);
  useWorkspaceStore.getState().openTab(
    {
      id,
      type: "redis_info",
      title: "Server Info",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
    },
    paneId,
  );
}

export function openRedisPubSubTab(
  connection: ActiveConnection,
  paneId?: string,
) {
  const id = JSON.stringify([connection.profileId, "redis_pubsub"]);
  useWorkspaceStore.getState().openTab(
    {
      id,
      type: "redis_pubsub",
      title: "Pub/Sub",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
    },
    paneId,
  );
}
