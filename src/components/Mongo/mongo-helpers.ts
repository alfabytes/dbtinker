import type { ActiveConnection } from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";

export function formatMongoError(err: unknown): string {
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

export function openMongoCollectionTab(
  connection: ActiveConnection,
  collection: string,
  paneId?: string,
) {
  const id = JSON.stringify([
    connection.profileId,
    "mongo_collection",
    connection.database ?? "admin",
    collection,
  ]);
  useWorkspaceStore.getState().openTab(
    {
      id,
      type: "mongo_collection",
      title: collection,
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
      collection,
      database: connection.database ?? "admin",
    },
    paneId,
  );
}

export function openMongoConsoleTab(
  connection: ActiveConnection,
  commandJson = '{\n  "ping": 1\n}',
  paneId?: string,
) {
  useWorkspaceStore.getState().openTab(
    {
      id: crypto.randomUUID(),
      type: "mongo_console",
      title: "MongoDB Console",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
      commandJson,
    },
    paneId,
  );
}

export interface ParsedMongoDoc {
  rawJson: string;
  parsed: Record<string, unknown>;
  idJson: string | null;
  idDisplay: string;
}

export function parseMongoDocumentJson(rawJson: string): ParsedMongoDoc {
  try {
    const obj = JSON.parse(rawJson);
    if (obj && typeof obj === "object" && !Array.isArray(obj)) {
      const record = obj as Record<string, unknown>;
      const hasId = Object.prototype.hasOwnProperty.call(record, "_id");
      const idVal = hasId ? record._id : undefined;
      return {
        rawJson,
        parsed: record,
        idJson: hasId ? JSON.stringify(idVal) : null,
        idDisplay: hasId ? formatBsonValuePreview(idVal) : "(no _id)",
      };
    }
  } catch {
    // Fallback
  }
  return {
    rawJson,
    parsed: {},
    idJson: null,
    idDisplay: "(invalid)",
  };
}

export function formatBsonValuePreview(value: unknown): string {
  if (value === undefined) return "";
  if (value === null) return "null";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.length} items]`;
  }
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.$oid === "string") return `ObjectId("${rec.$oid}")`;
    if (typeof rec.$date === "string") return rec.$date;
    if (
      rec.$date &&
      typeof rec.$date === "object" &&
      typeof (rec.$date as Record<string, unknown>).$numberLong === "string"
    ) {
      const ms = Number((rec.$date as Record<string, unknown>).$numberLong);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : String(ms);
    }
    if (typeof rec.$numberLong === "string") return rec.$numberLong;
    if (typeof rec.$numberDecimal === "string") return rec.$numberDecimal;
    const keys = Object.keys(rec);
    return `{ ${keys.slice(0, 3).join(", ")}${keys.length > 3 ? ", …" : ""} }`;
  }
  return String(value);
}

export function collectMongoColumns(docs: ParsedMongoDoc[]): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const doc of docs) {
    if (Object.prototype.hasOwnProperty.call(doc.parsed, "_id") && !seen.has("_id")) {
      seen.add("_id");
      ordered.push("_id");
    }
  }
  for (const doc of docs) {
    for (const key of Object.keys(doc.parsed)) {
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(key);
      }
    }
  }
  return ordered;
}
