import { useMemo, useState } from "react";
import {
  Link2,
  Moon,
  Pencil,
  Plus,
  Search,
  Sun,
  Trash2,
} from "lucide-react";
import type {
  ConnectionProfile,
  Engine,
  ResolvedSecrets,
} from "../../lib/ipc";
import { resolveTheme, type ThemePreference } from "../../lib/themes";
import {
  ConnectionForm,
  type ConnectionFormMode,
  type ConnectionIntent,
} from "../ConnectionModal/ConnectionForm";
import { formatRelativeTime } from "./relative-time";
import "./start-screen.css";

export interface StartScreenEditing {
  profile?: ConnectionProfile;
  initialSecrets?: ResolvedSecrets;
  initialMode?: ConnectionFormMode;
  isNew?: boolean;
}

export interface StartScreenProps {
  profiles: ConnectionProfile[];
  keychainAvailable: boolean | null;
  busy: boolean;
  theme: ThemePreference;
  notice: string;
  modalMessage: string;
  editing?: StartScreenEditing;
  nowMs?: number;
  onStartNew: () => void;
  onStartImportUrl: () => void;
  onEditProfile: (profile: ConnectionProfile) => void;
  onCancelEdit: () => void;
  onConnectProfile: (profileId: string) => void;
  onDeleteProfile: (profileId: string) => void;
  onSubmitForm: (
    profile: ConnectionProfile,
    secrets: ResolvedSecrets,
    intent: ConnectionIntent,
  ) => void;
  onToggleTheme: () => void;
  onDismissNotice: () => void;
}

const MAX_RECENT = 6;

function engineBadge(engine: Engine): string {
  if (engine === "postgres") return "postgresql";
  if (engine === "mysql") return "mysql";
  return "sqlite";
}

function profileSubtitle(profile: ConnectionProfile): string {
  if (profile.engine === "sqlite") {
    const path = profile.filePath ?? "";
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? (path || "SQLite file");
  }
  const host = profile.host ?? "localhost";
  const port = profile.port ?? (profile.engine === "mysql" ? 3306 : 5432);
  return profile.database
    ? `${host}:${port}/${profile.database}`
    : `${host}:${port}`;
}

function matchesFilter(profile: ConnectionProfile, query: string): boolean {
  if (!query) return true;
  const hay = [
    profile.name,
    profile.engine,
    engineBadge(profile.engine),
    profile.host,
    profile.database,
    profile.username,
    profile.filePath,
    profile.envTag?.label,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return hay.includes(query);
}

export function StartScreen({
  profiles,
  keychainAvailable,
  busy,
  theme,
  notice,
  modalMessage,
  editing,
  nowMs,
  onStartNew,
  onStartImportUrl,
  onEditProfile,
  onCancelEdit,
  onConnectProfile,
  onDeleteProfile,
  onSubmitForm,
  onToggleTheme,
  onDismissNotice,
}: StartScreenProps) {
  const [filter, setFilter] = useState("");
  const normalizedFilter = filter.trim().toLowerCase();

  const savedProfiles = useMemo(
    () => profiles.filter((p) => matchesFilter(p, normalizedFilter)),
    [profiles, normalizedFilter],
  );

  const recentProfiles = useMemo(
    () =>
      profiles
        .filter(
          (p) =>
            typeof p.lastConnectedAt === "number" &&
            matchesFilter(p, normalizedFilter),
        )
        .sort((a, b) => (b.lastConnectedAt ?? 0) - (a.lastConnectedAt ?? 0))
        .slice(0, MAX_RECENT),
    [profiles, normalizedFilter],
  );

  const resolvedTheme = resolveTheme(theme);
  const formKey = editing
    ? `${editing.profile?.id ?? "new"}:${editing.initialMode ?? "form"}`
    : "welcome";

  return (
    <div className="start-screen" aria-busy={busy}>
      <aside className="start-sidebar" aria-label="Connections">
        <div className="start-sidebar-top">
          <button
            type="button"
            className="start-new-btn"
            disabled={busy}
            onClick={onStartNew}
          >
            <Plus size={14} />
            New Connection
          </button>
          <div className="start-filter-wrap">
            <Search size={13} className="start-filter-icon" />
            <input
              type="search"
              className="start-filter-input"
              placeholder="Filter"
              aria-label="Filter connections"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
        </div>

        <div className="start-lists">
          <section
            className="start-section"
            aria-label="Saved connections"
          >
            <div className="start-section-header">
              <span>SAVED</span>
              <span className="start-count-pill">{savedProfiles.length}</span>
            </div>
            {savedProfiles.length === 0 ? (
              <p className="start-empty-list">
                {profiles.length === 0
                  ? "No saved connections yet."
                  : "No matching connections."}
              </p>
            ) : (
              <ul className="start-list">
                {savedProfiles.map((profile) => {
                  const selected = editing?.profile?.id === profile.id;
                  return (
                    <li
                      key={profile.id}
                      className={`start-item start-item-saved ${selected ? "selected" : ""}`}
                    >
                      <button
                        type="button"
                        className="start-item-main"
                        disabled={busy}
                        aria-label={`Connect ${profile.name}`}
                        onClick={() => onConnectProfile(profile.id)}
                      >
                        <span
                          className="start-item-bar"
                          style={{
                            backgroundColor:
                              profile.envTag?.color ?? "var(--border)",
                          }}
                        />
                        <span className="start-item-copy">
                          <span className="start-item-name">{profile.name}</span>
                          <span className="start-item-sub">
                            {profileSubtitle(profile)}
                          </span>
                        </span>
                        <span className="start-engine-pill">
                          {engineBadge(profile.engine)}
                        </span>
                      </button>
                      <span className="start-item-actions">
                        <button
                          type="button"
                          className="icon-button"
                          disabled={busy}
                          aria-label={`Edit ${profile.name}`}
                          title={`Edit ${profile.name}`}
                          onClick={() => onEditProfile(profile)}
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          disabled={busy}
                          aria-label={`Delete ${profile.name}`}
                          title={`Delete ${profile.name}`}
                          onClick={() => onDeleteProfile(profile.id)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {recentProfiles.length > 0 && (
            <section
              className="start-section start-section-recent"
              aria-label="Recent connections"
            >
              <div className="start-section-header">
                <span>RECENT</span>
                <span className="start-count-pill">
                  {recentProfiles.length}
                </span>
              </div>
              <ul className="start-list">
                {recentProfiles.map((profile) => (
                  <li key={`recent:${profile.id}`} className="start-item">
                    <button
                      type="button"
                      className="start-item-main"
                      disabled={busy}
                      aria-label={`Connect recent ${profile.name}`}
                      onClick={() => onConnectProfile(profile.id)}
                    >
                      <span
                        className="start-item-bar"
                        style={{
                          backgroundColor:
                            profile.envTag?.color ?? "var(--border)",
                        }}
                      />
                      <span className="start-item-copy">
                        <span className="start-item-name">{profile.name}</span>
                        <span className="start-item-sub">
                          {formatRelativeTime(
                            profile.lastConnectedAt!,
                            nowMs,
                          )}
                        </span>
                      </span>
                      <span className="start-engine-pill">
                        {engineBadge(profile.engine)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        <footer className="start-sidebar-footer">
          <button
            type="button"
            className="icon-button"
            aria-label="Toggle theme"
            title="Toggle theme"
            onClick={onToggleTheme}
          >
            {resolvedTheme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </footer>
      </aside>

      <main className="start-main" aria-label="Start screen">
        {notice && !(editing && notice === modalMessage) && (
          <div role="status" className="app-notice start-notice">
            <span>{notice}</span>
            <button onClick={onDismissNotice} aria-label="Dismiss message">
              ×
            </button>
          </div>
        )}

        {editing ? (
          <div className="start-editor-scroll">
            <div className="start-editor-card">
              <ConnectionForm
                key={formKey}
                profile={editing.profile}
                initialSecrets={editing.initialSecrets}
                isNew={editing.isNew}
                keychainAvailable={keychainAvailable}
                busy={busy}
                message={modalMessage}
                initialMode={editing.initialMode}
                variant="inline"
                onSubmit={onSubmitForm}
                onCancel={onCancelEdit}
                onDelete={onDeleteProfile}
              />
            </div>
          </div>
        ) : (
          <div className="start-welcome">
            <h1>Welcome to dbtinker</h1>
            <p>Start by adding a new connection.</p>
            <p>Or connect from a URL.</p>
            <div className="start-welcome-actions">
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={onStartNew}
              >
                <Plus size={14} />
                New Connection
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={onStartImportUrl}
              >
                <Link2 size={14} />
                Import from URL
              </button>
            </div>
          </div>
        )}

        <footer className="start-main-footer">dbtinker 0.1.0</footer>
      </main>
    </div>
  );
}
