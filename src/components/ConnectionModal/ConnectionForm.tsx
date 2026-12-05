import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { parseConnectionUri } from "../../lib/uri-parser";
import type {
  ConnectionProfile,
  Engine,
  ResolvedSecrets,
  SslMode,
  SshConfig,
} from "../../lib/ipc";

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
  variant?: "modal" | "inline";
  onSubmit: (
    profile: ConnectionProfile,
    secrets: ResolvedSecrets,
    intent: ConnectionIntent,
  ) => void;
  onCancel: () => void;
  onDelete?: (profileId: string) => void;
}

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
  isNew,
  keychainAvailable,
  busy = false,
  message,
  initialMode = "form",
  variant = "modal",
  onSubmit,
  onCancel,
  onDelete,
}: ConnectionFormProps) {
  const creating = isNew ?? !initial;
  const [profile, setProfile] = useState<ConnectionProfile>(() =>
    buildInitialProfile(initial),
  );
  const [secrets, setSecrets] = useState<ResolvedSecrets>(
    () => initialSecrets ?? {},
  );
  const [uri, setUri] = useState("");
  const [pickerError, setPickerError] = useState("");
  const uriInputRef = useRef<HTMLInputElement>(null);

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
    const database = normalizeOptional(profile.database);
    const username = normalizeOptional(profile.username);
    const caCertPath = normalizeOptional(profile.caCertPath);
    const host = normalizeOptional(profile.host);
    const filePath = normalizeOptional(profile.filePath);
    const normalizedSsh = profile.ssh
      ? {
          ...profile.ssh,
          host: profile.ssh.host.trim(),
          username: profile.ssh.username.trim(),
          privateKeyPath: normalizeOptional(profile.ssh.privateKeyPath),
        }
      : profile.ssh;
    const cleanedSecrets: ResolvedSecrets = {};
    if (secrets.dbPassword) cleanedSecrets.dbPassword = secrets.dbPassword;
    if (secrets.sshPassword) cleanedSecrets.sshPassword = secrets.sshPassword;
    if (secrets.sshPassphrase)
      cleanedSecrets.sshPassphrase = secrets.sshPassphrase;
    onSubmit(
      {
        ...profile,
        host,
        database,
        username,
        filePath,
        caCertPath,
        ssh: normalizedSsh,
        name:
          profile.name.trim() ||
          database ||
          (profile.engine === "sqlite" ? "SQLite" : host) ||
          "Connection",
        saveSecret:
          keychainAvailable === true &&
          profile.engine !== "sqlite" &&
          profile.saveSecret,
      },
      cleanedSecrets,
      intent,
    );
  }

  return (
    <form
      className={
        variant === "inline" ? "connection-form inline" : "connection-form"
      }
      onSubmit={(event) => {
        event.preventDefault();
        submit("connect");
      }}
    >
      {variant === "inline" && (
        <header className="inline-form-header">
          <div>
            <h2>
              {!creating
                ? "Edit connection"
                : initialMode === "uri"
                  ? "Import from URL"
                  : "New connection"}
            </h2>
            <p className="muted">
              {initialMode === "uri"
                ? "Paste a PostgreSQL or MySQL connection URL to prefill fields."
                : "Configure connection details, SSL, and optional SSH tunnel."}
            </p>
          </div>
          {!creating && initial && onDelete && (
            <button
              type="button"
              disabled={busy}
              aria-label={`Delete ${initial.name}`}
              onClick={() => onDelete(initial.id)}
            >
              Delete
            </button>
          )}
        </header>
      )}
      <fieldset disabled={busy}>
        <div className="form-grid">
          <label
            className={`wide ${initialMode === "uri" ? "uri-highlight" : ""}`}
          >
            Connection URI
            <input
              ref={uriInputRef}
              type="text"
              value={uri}
              placeholder="postgres://user@host/database"
              autoComplete="off"
              onChange={(event) => {
                setUri(event.target.value);
                const parsed = parseConnectionUri(event.target.value);
                if (parsed) {
                  const { password, ...rest } = parsed;
                  patch(rest);
                  setSecrets((current) => ({
                    ...current,
                    ...(password ? { dbPassword: password } : {}),
                  }));
                  setUri("");
                }
              }}
            />
          </label>
          <label>
            Name
            <input
              value={profile.name}
              onChange={(event) => patch({ name: event.target.value })}
              placeholder="Local development"
            />
          </label>
          <label>
            Engine
            <select
              value={profile.engine}
              onChange={(event) => {
                const engine = event.target.value as Engine;
                patch({
                  engine,
                  host:
                    engine === "sqlite"
                      ? profile.host
                      : profile.host || "localhost",
                  port:
                    engine === "sqlite"
                      ? undefined
                      : engine === "postgres"
                        ? 5432
                        : 3306,
                  sslMode:
                    engine === "sqlite"
                      ? "disable"
                      : profile.engine === "sqlite"
                        ? "prefer"
                        : profile.sslMode,
                  ssh: null,
                });
                setSecrets({});
              }}
            >
              <option value="postgres">PostgreSQL</option>
              <option value="mysql">MySQL / MariaDB</option>
              <option value="sqlite">SQLite</option>
            </select>
          </label>
          {profile.engine === "sqlite" ? (
            <label className="wide">
              Database file
              <div className="input-with-button">
                <input
                  value={profile.filePath ?? ""}
                  onChange={(event) => patch({ filePath: event.target.value })}
                  required
                />
                <button type="button" onClick={() => void pick("filePath")}>
                  Choose file
                </button>
              </div>
            </label>
          ) : (
            <>
              <label>
                Host
                <input
                  required
                  value={profile.host ?? ""}
                  onChange={(event) => patch({ host: event.target.value })}
                />
              </label>
              <label>
                Port
                <input
                  required
                  type="number"
                  min="1"
                  max="65535"
                  value={
                    profile.port ?? (profile.engine === "mysql" ? 3306 : 5432)
                  }
                  onChange={(event) =>
                    patch({ port: Number(event.target.value) })
                  }
                />
              </label>
              <label>
                Username
                <input
                  value={profile.username ?? ""}
                  onChange={(event) => patch({ username: event.target.value })}
                  autoComplete="off"
                />
              </label>
              <label>
                Database
                <input
                  value={profile.database ?? ""}
                  onChange={(event) => patch({ database: event.target.value })}
                />
              </label>
              <label className="wide">
                Password
                <input
                  type="password"
                  autoComplete="off"
                  value={secrets.dbPassword ?? ""}
                  onChange={(event) =>
                    setSecretField("dbPassword", event.target.value)
                  }
                />
              </label>
            </>
          )}
        </div>
        {profile.engine !== "sqlite" && (
          <>
            <details open>
              <summary>SSL</summary>
              <div className="form-grid">
                <label>
                  SSL mode
                  <select
                    value={profile.sslMode}
                    onChange={(event) =>
                      patch({ sslMode: event.target.value as SslMode })
                    }
                  >
                    {[
                      "disable",
                      "prefer",
                      "require",
                      "verify-ca",
                      "verify-full",
                    ].map((mode) => (
                      <option key={mode}>{mode}</option>
                    ))}
                  </select>
                </label>
                <label>
                  CA certificate
                  <div className="input-with-button">
                    <input
                      value={profile.caCertPath ?? ""}
                      onChange={(event) =>
                        patch({ caCertPath: event.target.value })
                      }
                    />
                    <button
                      type="button"
                      aria-label="Choose CA certificate"
                      onClick={() => void pick("caCertPath")}
                    >
                      …
                    </button>
                  </div>
                </label>
              </div>
            </details>
            <details open={!!profile.ssh}>
              <summary>SSH tunnel</summary>
              <label className="checkbox">
                <input
                  type="checkbox"
                  checked={!!profile.ssh}
                  onChange={(event) =>
                    event.target.checked ? ssh({}) : patch({ ssh: null })
                  }
                />
                Use SSH tunnel
              </label>
              {profile.ssh && (
                <div className="form-grid">
                  <label>
                    SSH host
                    <input
                      required
                      value={profile.ssh.host}
                      onChange={(event) => ssh({ host: event.target.value })}
                    />
                  </label>
                  <label>
                    SSH port
                    <input
                      type="number"
                      min="1"
                      max="65535"
                      required
                      value={profile.ssh.port}
                      onChange={(event) =>
                        ssh({ port: Number(event.target.value) })
                      }
                    />
                  </label>
                  <label>
                    SSH username
                    <input
                      required
                      value={profile.ssh.username}
                      onChange={(event) =>
                        ssh({ username: event.target.value })
                      }
                    />
                  </label>
                  <label>
                    Authentication
                    <select
                      value={profile.ssh.authMethod}
                      onChange={(event) =>
                        ssh({
                          authMethod: event.target
                            .value as SshConfig["authMethod"],
                        })
                      }
                    >
                      <option value="private_key">Private key</option>
                      <option value="password">Password</option>
                    </select>
                  </label>
                  {profile.ssh.authMethod === "private_key" ? (
                    <>
                      <label className="wide">
                        Private key
                        <div className="input-with-button">
                          <input
                            required
                            value={profile.ssh.privateKeyPath ?? ""}
                            onChange={(event) =>
                              ssh({ privateKeyPath: event.target.value })
                            }
                          />
                          <button
                            type="button"
                            onClick={() => void pick("privateKeyPath")}
                          >
                            Choose file
                          </button>
                        </div>
                      </label>
                      <label className="wide">
                        Key passphrase
                        <input
                          type="password"
                          autoComplete="off"
                          value={secrets.sshPassphrase ?? ""}
                          onChange={(event) =>
                            setSecretField("sshPassphrase", event.target.value)
                          }
                        />
                      </label>
                    </>
                  ) : (
                    <label className="wide">
                      SSH password
                      <input
                        type="password"
                        autoComplete="off"
                        value={secrets.sshPassword ?? ""}
                        onChange={(event) =>
                          setSecretField("sshPassword", event.target.value)
                        }
                      />
                    </label>
                  )}
                </div>
              )}
            </details>
          </>
        )}
        <div className="form-grid environment-fields">
          <label>
            Environment
            <input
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
          </label>
          <label>
            Environment color
            <input
              type="color"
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
          </label>
        </div>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={profile.readOnly}
            onChange={(event) => patch({ readOnly: event.target.checked })}
          />
          Read-only connection
        </label>
        {profile.engine !== "sqlite" &&
          (keychainAvailable === true ? (
            <label className="checkbox">
              <input
                type="checkbox"
                checked={profile.saveSecret}
                onChange={(event) =>
                  patch({ saveSecret: event.target.checked })
                }
              />
              Save password in OS keychain
            </label>
          ) : (
            <p className="muted">
              Credentials stay in memory only. The OS keychain is unavailable.
            </p>
          ))}
      </fieldset>
      {(message || pickerError) && (
        <p role="status">{message || pickerError}</p>
      )}
      <div className="modal-actions">
        <button type="button" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="button" disabled={busy} onClick={() => submit("test")}>
          Test Connection
        </button>
        <button type="button" disabled={busy} onClick={() => submit("save")}>
          Save
        </button>
        <button className="primary" disabled={busy}>
          {busy ? "Working…" : "Connect"}
        </button>
      </div>
    </form>
  );
}
