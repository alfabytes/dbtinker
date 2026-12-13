import type { ConnectionProfile, Engine, SslMode, SshAuthMethod } from "./ipc";

export interface ProfileExportBundle {
  version: 1;
  exportedAt: string;
  profiles: ConnectionProfile[];
}

const VALID_ENGINES = new Set<Engine>([
  "postgres",
  "mysql",
  "sqlite",
  "duckdb",
  "redis",
  "mongo",
]);

const VALID_SSL_MODES = new Set<SslMode>([
  "disable",
  "prefer",
  "require",
  "verify-ca",
  "verify-full",
]);

const VALID_SSH_AUTH = new Set<SshAuthMethod>(["private_key", "password"]);

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Strips any unexpected fields and ensures zero passwords/secrets are ever serialized.
 */
function sanitizeProfile(raw: ConnectionProfile, assignNewId: boolean): ConnectionProfile {
  const ssh =
    raw.ssh && typeof raw.ssh === "object"
      ? {
          host: cleanString(raw.ssh.host) ?? "",
          port:
            typeof raw.ssh.port === "number" && Number.isFinite(raw.ssh.port)
              ? Math.max(1, Math.min(65535, Math.trunc(raw.ssh.port)))
              : 22,
          username: cleanString(raw.ssh.username) ?? "",
          authMethod: VALID_SSH_AUTH.has(raw.ssh.authMethod)
            ? raw.ssh.authMethod
            : "private_key",
          privateKeyPath: cleanString(raw.ssh.privateKeyPath) ?? null,
        }
      : null;

  const envTag =
    raw.envTag && typeof raw.envTag === "object" && cleanString(raw.envTag.label)
      ? {
          label: cleanString(raw.envTag.label)!,
          color: cleanString(raw.envTag.color) ?? "#489b78",
        }
      : null;

  return {
    id: assignNewId ? crypto.randomUUID() : cleanString(raw.id) ?? crypto.randomUUID(),
    name: cleanString(raw.name) ?? "Imported connection",
    engine: raw.engine,
    host: cleanString(raw.host) ?? null,
    port:
      typeof raw.port === "number" && Number.isFinite(raw.port)
        ? Math.max(1, Math.min(65535, Math.trunc(raw.port)))
        : null,
    database: cleanString(raw.database) ?? null,
    username: cleanString(raw.username) ?? null,
    filePath: cleanString(raw.filePath) ?? null,
    sslMode: VALID_SSL_MODES.has(raw.sslMode) ? raw.sslMode : "prefer",
    caCertPath: cleanString(raw.caCertPath) ?? null,
    ssh,
    envTag,
    folder: cleanString(raw.folder) ?? null,
    readOnly: Boolean(raw.readOnly),
    saveSecret: Boolean(raw.saveSecret),
    lastConnectedAt: null,
  };
}

export function serializeProfilesForExport(profiles: ConnectionProfile[]): string {
  const bundle: ProfileExportBundle = {
    version: 1,
    exportedAt: new Date().toISOString(),
    profiles: profiles.map((p) => sanitizeProfile(p, false)),
  };
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

export function parseImportedProfiles(jsonText: string): ConnectionProfile[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("Invalid JSON file. Choose a dbtinker profile export.");
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { profiles?: unknown }).profiles)
      ? (parsed as { profiles: unknown[] }).profiles
      : null;

  if (!list) {
    throw new Error("Unrecognized profile export format. Expected a JSON array or { profiles: [...] }.");
  }

  const results: ConnectionProfile[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Partial<ConnectionProfile>;
    if (!candidate.engine || !VALID_ENGINES.has(candidate.engine)) continue;
    results.push(sanitizeProfile(candidate as ConnectionProfile, true));
  }

  if (results.length === 0) {
    throw new Error("No valid connection profiles found in the selected file.");
  }

  return results;
}
