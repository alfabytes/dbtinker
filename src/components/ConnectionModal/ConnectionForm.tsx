import { useEffect, useId, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { open } from "@tauri-apps/plugin-dialog";
import { parseConnectionUri } from "../../lib/uri-parser";
import type {
  ConnectionProfile,
  Engine,
  ResolvedSecrets,
  SslMode,
  SshConfig,
} from "../../lib/ipc";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export type ConnectionIntent = "test" | "save" | "connect";
export type ConnectionFormMode = "form" | "uri";

export interface ConnectionFormProps {
  profile?: ConnectionProfile;
  initialSecrets?: ResolvedSecrets;
  isNew?: boolean;
  keychainAvailable: boolean | null;
  busy?: boolean;
  message?: string;
  initialMode?: ConnectionFormMode;
  onSubmit: (
    profile: ConnectionProfile,
    secrets: ResolvedSecrets,
    intent: ConnectionIntent,
  ) => void;
  onCancel: () => void;
  onBack?: () => void;
}

const SSL_MODES: SslMode[] = [
  "disable",
  "prefer",
  "require",
  "verify-ca",
  "verify-full",
];

function normalizeOptional(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function buildInitialProfile(initial?: ConnectionProfile): ConnectionProfile {
  return (
    initial ?? {
      id: crypto.randomUUID(),
      name: "",
      engine: "postgres",
      host: "localhost",
      port: 5432,
      database: undefined,
      username: undefined,
      sslMode: "prefer",
      readOnly: false,
      saveSecret: true,
    }
  );
}

export function ConnectionForm({
  profile: initial,
  initialSecrets,
  keychainAvailable,
  busy = false,
  message,
  initialMode = "form",
  onSubmit,
  onCancel,
  onBack,
}: ConnectionFormProps) {
  const idPrefix = useId();
  const fieldId = (name: string) => `${idPrefix}-${name}`;

  const [profile, setProfile] = useState<ConnectionProfile>(() =>
    buildInitialProfile(initial),
  );
  const [secrets, setSecrets] = useState<ResolvedSecrets>(
    () => initialSecrets ?? {},
  );
  const [uri, setUri] = useState("");
  const [pickerError, setPickerError] = useState("");
  const [activeIntent, setActiveIntent] = useState<ConnectionIntent | null>(
    null,
  );
  const uriInputRef = useRef<HTMLInputElement>(null);
  const uriInvalid =
    uri.trim().length > 0 && !parseConnectionUri(uri.trim());

  useEffect(() => {
    if (!busy) setActiveIntent(null);
  }, [busy]);

  useEffect(() => {
    if (initialMode === "uri") {
      uriInputRef.current?.focus();
    }
  }, [initialMode]);

  const patch = (values: Partial<ConnectionProfile>) =>
    setProfile((current) => ({ ...current, ...values }));

  const setSecretField = (key: keyof ResolvedSecrets, value: string) =>
    setSecrets((current) => {
      const next = { ...current };
      if (value) next[key] = value;
      else delete next[key];
      return next;
    });

  const ssh = (values: Partial<SshConfig>) =>
    patch({
      ssh: {
        host: "",
        port: 22,
        username: "",
        authMethod: "private_key",
        ...profile.ssh,
        ...values,
      },
    });

  async function pick(key: "filePath" | "caCertPath" | "privateKeyPath") {
    try {
      const path = await open({ multiple: false, directory: false });
      if (typeof path === "string") {
        if (key === "privateKeyPath") ssh({ privateKeyPath: path });
        else patch({ [key]: path });
      }
    } catch {
      setPickerError("Could not open the file picker. Enter a path below.");
    }
  }

  function submit(intent: ConnectionIntent) {
    setActiveIntent(intent);
    const isFileEngine =
      profile.engine === "sqlite" || profile.engine === "duckdb";
    const cleanSsh = profile.ssh
      ? {
          ...profile.ssh,
          host: profile.ssh.host.trim(),
          username: profile.ssh.username.trim(),
          privateKeyPath: normalizeOptional(profile.ssh.privateKeyPath),
        }
      : null;
    const cleanSecrets: ResolvedSecrets = {};
    if (!isFileEngine) {
      if (secrets.dbPassword) cleanSecrets.dbPassword = secrets.dbPassword;
      if (cleanSsh?.authMethod === "password" && secrets.sshPassword)
        cleanSecrets.sshPassword = secrets.sshPassword;
      if (cleanSsh?.authMethod === "private_key" && secrets.sshPassphrase)
        cleanSecrets.sshPassphrase = secrets.sshPassphrase;
    }
    const defaultName =
      profile.engine === "sqlite"
        ? "SQLite"
        : profile.engine === "duckdb"
          ? "DuckDB"
          : normalizeOptional(profile.database) ||
            normalizeOptional(profile.host) ||
            "Connection";
    const cleanProfile: ConnectionProfile = {
      ...profile,
      name: profile.name.trim() || defaultName,
      folder: normalizeOptional(profile.folder) ?? null,
      host: isFileEngine ? undefined : normalizeOptional(profile.host),
      port: isFileEngine ? undefined : profile.port,
      database: isFileEngine ? undefined : normalizeOptional(profile.database),
      username: isFileEngine ? undefined : normalizeOptional(profile.username),
      filePath: isFileEngine
        ? normalizeOptional(profile.filePath)
        : undefined,
      caCertPath: isFileEngine
        ? undefined
        : normalizeOptional(profile.caCertPath),
      ssh: isFileEngine ? null : cleanSsh,
      saveSecret: isFileEngine
        ? false
        : keychainAvailable === true && profile.saveSecret,
    };
    onSubmit(cleanProfile, cleanSecrets, intent);
  }

  return (
    <form
      className="connection-form flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        submit("connect");
      }}
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        <fieldset disabled={busy} className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={fieldId("name")}>Name</Label>
              <Input
                id={fieldId("name")}
                value={profile.name}
                onChange={(event) => patch({ name: event.target.value })}
                placeholder="Local development"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor={fieldId("engine")}>Engine</Label>
              <Select
                value={profile.engine}
                disabled={busy}
                onValueChange={(next) => {
                  const engine = next as Engine;
                  const nextIsFile = engine === "sqlite" || engine === "duckdb";
                  const prevIsFile =
                    profile.engine === "sqlite" || profile.engine === "duckdb";
                  setUri("");
                  setSecrets({});
                  patch({
                    engine,
                    host: nextIsFile
                      ? profile.host
                      : profile.host || "localhost",
                    port: nextIsFile
                      ? undefined
                      : engine === "postgres"
                        ? 5432
                        : engine === "redis"
                          ? 6379
                          : engine === "mongo"
                            ? 27017
                            : 3306,
                    filePath:
                      engine === "duckdb"
                        ? profile.filePath || ":memory:"
                        : profile.filePath,
                    sslMode:
                      nextIsFile || engine === "redis" || engine === "mongo"
                        ? "disable"
                        : prevIsFile ||
                            profile.engine === "redis" ||
                            profile.engine === "mongo"
                          ? "prefer"
                          : profile.sslMode,
                    ssh: null,
                  });
                }}
              >
                <SelectTrigger id={fieldId("engine")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="postgres">PostgreSQL</SelectItem>
                  <SelectItem value="mysql">MySQL / MariaDB</SelectItem>
                  <SelectItem value="sqlite">SQLite</SelectItem>
                  <SelectItem value="duckdb">DuckDB</SelectItem>
                  <SelectItem value="redis">Redis</SelectItem>
                  <SelectItem value="mongo">MongoDB</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {profile.engine === "sqlite" || profile.engine === "duckdb" ? (
              <div className="col-span-2 flex flex-col gap-1.5">
                <Label htmlFor={fieldId("file")}>Database file</Label>
                <div className="flex items-center gap-1.5">
                  <Input
                    id={fieldId("file")}
                    value={profile.filePath ?? ""}
                    placeholder={
                      profile.engine === "duckdb"
                        ? ":memory: or /path/to/analytics.duckdb"
                        : "/path/to/database.sqlite"
                    }
                    onChange={(event) => patch({ filePath: event.target.value })}
                    required={profile.engine === "sqlite"}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => void pick("filePath")}
                  >
                    Choose file
                  </Button>
                </div>
                {profile.engine === "duckdb" && (
                  <p className="text-[11px] text-muted-foreground">
                    Leave blank or use <code>:memory:</code> for an in-memory
                    session (can query local CSV/Parquet files directly).
                  </p>
                )}
              </div>
            ) : (
              <>
                <div className="col-span-2 flex flex-col gap-1.5">
                  <Label htmlFor={fieldId("uri")}>Connection URI</Label>
                  <Input
                    id={fieldId("uri")}
                    ref={uriInputRef}
                    type="text"
                    value={uri}
                    placeholder={
                      profile.engine === "redis"
                        ? "redis://:password@host:6379/0"
                        : profile.engine === "mongo"
                          ? "mongodb://user:password@host:27017/database"
                          : "postgres://user:password@host:5432/database"
                    }
                    autoComplete="off"
                    aria-invalid={uriInvalid || undefined}
                    onChange={(event) => {
                      const next = event.target.value;
                      setUri(next);
                      const parsed = parseConnectionUri(next.trim());
                      if (parsed) {
                        const { password, ...rest } = parsed;
                        patch(rest);
                        if (password) {
                          setSecrets((current) => ({
                            ...current,
                            dbPassword: password,
                          }));
                        }
                      }
                    }}
                  />
                  {uriInvalid && (
                    <p className="text-[11px] text-destructive">
                      Enter a valid postgres://, mysql://, redis://, or
                      mongodb:// URI.
                    </p>
                  )}
                </div>

                <div
                  className="col-span-2 flex items-center gap-3 py-0.5 text-[11px] text-muted-foreground select-none"
                  role="separator"
                >
                  <span className="h-px flex-1 bg-border" />
                  <span>or</span>
                  <span className="h-px flex-1 bg-border" />
                </div>

                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={fieldId("host")}>Host</Label>
                  <Input
                    id={fieldId("host")}
                    required
                    value={profile.host ?? ""}
                    onChange={(event) => patch({ host: event.target.value })}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={fieldId("port")}>Port</Label>
                  <Input
                    id={fieldId("port")}
                    required
                    type="number"
                    min="1"
                    max="65535"
                    value={
                      profile.port ??
                      (profile.engine === "mysql"
                        ? 3306
                        : profile.engine === "redis"
                          ? 6379
                          : profile.engine === "mongo"
                            ? 27017
                            : 5432)
                    }
                    onChange={(event) =>
                      patch({ port: Number(event.target.value) })
                    }
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={fieldId("username")}>Username</Label>
                  <Input
                    id={fieldId("username")}
                    value={profile.username ?? ""}
                    placeholder={
                      profile.engine === "redis" ? "Optional (ACL)" : undefined
                    }
                    onChange={(event) =>
                      patch({ username: event.target.value })
                    }
                    autoComplete="off"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor={fieldId("database")}>
                    {profile.engine === "redis" ? "Database Index" : "Database"}
                  </Label>
                  <Input
                    id={fieldId("database")}
                    value={profile.database ?? ""}
                    placeholder={profile.engine === "redis" ? "0" : undefined}
                    onChange={(event) =>
                      patch({ database: event.target.value })
                    }
                  />
                </div>
                <div className="col-span-2 flex flex-col gap-1.5">
                  <Label htmlFor={fieldId("password")}>Password</Label>
                  <Input
                    id={fieldId("password")}
                    type="password"
                    autoComplete="off"
                    value={secrets.dbPassword ?? ""}
                    onChange={(event) =>
                      setSecretField("dbPassword", event.target.value)
                    }
                  />
                </div>
              </>
            )}
          </div>

          {profile.engine !== "sqlite" && profile.engine !== "duckdb" && (
            <>
              <details open className="border-t border-border pt-3">
                <summary className="mb-2.5 cursor-pointer text-[11px] font-semibold tracking-wide text-muted-foreground uppercase select-none">
                  SSL
                </summary>
                <div className="grid grid-cols-2 gap-3">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={fieldId("ssl-mode")}>SSL mode</Label>
                    <Select
                      value={profile.sslMode}
                      disabled={busy}
                      onValueChange={(next) =>
                        patch({ sslMode: next as SslMode })
                      }
                    >
                      <SelectTrigger id={fieldId("ssl-mode")}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {SSL_MODES.map((mode) => (
                          <SelectItem key={mode} value={mode}>
                            {mode}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={fieldId("ca-cert")}>CA certificate</Label>
                    <div className="flex items-center gap-1.5">
                      <Input
                        id={fieldId("ca-cert")}
                        value={profile.caCertPath ?? ""}
                        onChange={(event) =>
                          patch({ caCertPath: event.target.value })
                        }
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="icon"
                        className="h-8 w-8 shrink-0"
                        disabled={busy}
                        aria-label="Choose CA certificate"
                        onClick={() => void pick("caCertPath")}
                      >
                        …
                      </Button>
                    </div>
                  </div>
                </div>
              </details>

              <details open={!!profile.ssh} className="border-t border-border pt-3">
                <summary className="mb-2.5 cursor-pointer text-[11px] font-semibold tracking-wide text-muted-foreground uppercase select-none">
                  SSH tunnel
                </summary>
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={fieldId("use-ssh")}
                    checked={!!profile.ssh}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      checked === true ? ssh({}) : patch({ ssh: null })
                    }
                  />
                  <Label htmlFor={fieldId("use-ssh")} className="font-normal">
                    Use SSH tunnel
                  </Label>
                </div>
                {profile.ssh && (
                  <div className="mt-3 grid grid-cols-2 gap-3">
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={fieldId("ssh-host")}>SSH host</Label>
                      <Input
                        id={fieldId("ssh-host")}
                        required
                        value={profile.ssh.host}
                        onChange={(event) => ssh({ host: event.target.value })}
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={fieldId("ssh-port")}>SSH port</Label>
                      <Input
                        id={fieldId("ssh-port")}
                        type="number"
                        min="1"
                        max="65535"
                        required
                        value={profile.ssh.port}
                        onChange={(event) =>
                          ssh({ port: Number(event.target.value) })
                        }
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={fieldId("ssh-user")}>SSH username</Label>
                      <Input
                        id={fieldId("ssh-user")}
                        required
                        value={profile.ssh.username}
                        onChange={(event) =>
                          ssh({ username: event.target.value })
                        }
                      />
                    </div>
                    <div className="flex flex-col gap-1.5">
                      <Label htmlFor={fieldId("ssh-auth")}>Authentication</Label>
                      <Select
                        value={profile.ssh.authMethod}
                        disabled={busy}
                        onValueChange={(next) =>
                          ssh({ authMethod: next as SshConfig["authMethod"] })
                        }
                      >
                        <SelectTrigger id={fieldId("ssh-auth")}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="private_key">Private key</SelectItem>
                          <SelectItem value="password">Password</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    {profile.ssh.authMethod === "private_key" ? (
                      <>
                        <div className="col-span-2 flex flex-col gap-1.5">
                          <Label htmlFor={fieldId("ssh-key")}>Private key</Label>
                          <div className="flex items-center gap-1.5">
                            <Input
                              id={fieldId("ssh-key")}
                              required
                              value={profile.ssh.privateKeyPath ?? ""}
                              onChange={(event) =>
                                ssh({ privateKeyPath: event.target.value })
                              }
                            />
                            <Button
                              type="button"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void pick("privateKeyPath")}
                            >
                              Choose file
                            </Button>
                          </div>
                        </div>
                        <div className="col-span-2 flex flex-col gap-1.5">
                          <Label htmlFor={fieldId("ssh-passphrase")}>
                            Key passphrase
                          </Label>
                          <Input
                            id={fieldId("ssh-passphrase")}
                            type="password"
                            autoComplete="off"
                            value={secrets.sshPassphrase ?? ""}
                            onChange={(event) =>
                              setSecretField(
                                "sshPassphrase",
                                event.target.value,
                              )
                            }
                          />
                        </div>
                      </>
                    ) : (
                      <div className="col-span-2 flex flex-col gap-1.5">
                        <Label htmlFor={fieldId("ssh-password")}>
                          SSH password
                        </Label>
                        <Input
                          id={fieldId("ssh-password")}
                          type="password"
                          autoComplete="off"
                          value={secrets.sshPassword ?? ""}
                          onChange={(event) =>
                            setSecretField("sshPassword", event.target.value)
                          }
                        />
                      </div>
                    )}
                  </div>
                )}
              </details>
            </>
          )}

          <div className="grid grid-cols-2 gap-3 border-t border-border pt-3">
            <div className="col-span-2 flex flex-col gap-1.5">
              <Label htmlFor={fieldId("folder")}>Folder (optional)</Label>
              <Input
                id={fieldId("folder")}
                value={profile.folder ?? ""}
                placeholder="e.g. Local, Analytics, Production"
                onChange={(event) => patch({ folder: event.target.value })}
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={fieldId("env-label")}>Environment</Label>
              <Input
                id={fieldId("env-label")}
                value={profile.envTag?.label ?? ""}
                placeholder="Development"
                onChange={(event) =>
                  patch({
                    envTag: {
                      label: event.target.value,
                      color: profile.envTag?.color ?? "#489b78",
                    },
                  })
                }
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={fieldId("env-color")}>Environment color</Label>
              <input
                id={fieldId("env-color")}
                type="color"
                className="h-8 w-12 cursor-pointer rounded-md border border-input bg-transparent p-0.5"
                value={
                  /^#[0-9a-f]{6}$/i.test(profile.envTag?.color ?? "")
                    ? profile.envTag!.color
                    : "#489b78"
                }
                onChange={(event) =>
                  patch({
                    envTag: {
                      label: profile.envTag?.label || "Environment",
                      color: event.target.value,
                    },
                  })
                }
              />
            </div>
          </div>

          <div className="space-y-2.5 pt-1">
            <div className="flex items-center gap-2">
              <Checkbox
                id={fieldId("read-only")}
                checked={profile.readOnly}
                disabled={busy}
                onCheckedChange={(checked) =>
                  patch({ readOnly: checked === true })
                }
              />
              <Label htmlFor={fieldId("read-only")} className="font-normal">
                Read-only connection
              </Label>
            </div>

            {profile.engine !== "sqlite" &&
              profile.engine !== "duckdb" &&
              (keychainAvailable === true ? (
                <div className="flex items-center gap-2">
                  <Checkbox
                    id={fieldId("save-secret")}
                    checked={profile.saveSecret}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      patch({ saveSecret: checked === true })
                    }
                  />
                  <Label
                    htmlFor={fieldId("save-secret")}
                    className="font-normal"
                  >
                    Save password in OS keychain
                  </Label>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Credentials stay in memory only. The OS keychain is unavailable.
                </p>
              ))}
          </div>

          {(message || pickerError) && (
            <p
              role="status"
              className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
            >
              {message || pickerError}
            </p>
          )}
        </fieldset>
      </div>

      <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
        {onBack && (
          <Button
            type="button"
            variant="ghost"
            className="mr-auto"
            disabled={busy}
            onClick={onBack}
          >
            Back
          </Button>
        )}
        <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => submit("test")}
        >
          {busy && activeIntent === "test" && (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          )}
          Test Connection
        </Button>
        <Button
          type="button"
          variant="outline"
          disabled={busy}
          onClick={() => submit("save")}
        >
          {busy && activeIntent === "save" && (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          )}
          Save
        </Button>
        <Button type="submit" disabled={busy}>
          {busy && activeIntent !== "test" && activeIntent !== "save" && (
            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
          )}
          {busy
            ? activeIntent === "connect"
              ? "Connecting…"
              : "Working…"
            : "Connect"}
        </Button>
      </div>
    </form>
  );
}
