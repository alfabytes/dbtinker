import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  Folder,
  Link2,
  Loader2,
  Moon,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sun,
  Trash2,
  Upload,
} from "lucide-react";
import type { ConnectionProfile, Engine } from "../../lib/ipc";
import { resolveTheme, type ThemePreference } from "../../lib/themes";
import {
  APP_VERSION,
  checkForUpdates,
  type UpdateCheckResult,
} from "../../lib/update-checker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatRelativeTime } from "./relative-time";
import "./start-screen.css";

export interface StartScreenProps {
  profiles: ConnectionProfile[];
  connectedProfileIds?: ReadonlySet<string>;
  connectingProfileId?: string | null;
  busy: boolean;
  theme: ThemePreference;
  notice: string;
  editingProfileId?: string;
  nowMs?: number;
  onStartNew: () => void;
  onStartImportUrl: () => void;
  onEditProfile: (profile: ConnectionProfile) => void;
  onConnectProfile: (profileId: string) => void;
  onCancelConnect?: () => void;
  onDeleteProfile: (profileId: string) => void;
  onImportProfiles?: () => void;
  onExportProfiles?: () => void;
  onOpenSettings?: () => void;
  onToggleTheme: () => void;
  onDismissNotice: () => void;
}

const MAX_RECENT = 6;

function engineBadge(engine: Engine): string {
  if (engine === "postgres") return "postgresql";
  if (engine === "mysql") return "mysql";
  if (engine === "duckdb") return "duckdb";
  if (engine === "redis") return "redis";
  if (engine === "mongo") return "mongodb";
  return "sqlite";
}

function profileSubtitle(profile: ConnectionProfile): string {
  if (profile.engine === "sqlite" || profile.engine === "duckdb") {
    const path = profile.filePath?.trim() ?? "";
    if (!path || path === ":memory:") {
      return profile.engine === "duckdb" ? ":memory:" : "SQLite file";
    }
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? path;
  }
  const host = profile.host ?? "localhost";
  if (host.startsWith("mongodb://") || host.startsWith("mongodb+srv://")) {
    return profile.database ? `${host.split("@").pop() ?? host}` : host;
  }
  const port =
    profile.port ??
    (profile.engine === "mysql"
      ? 3306
      : profile.engine === "redis"
        ? 6379
        : profile.engine === "mongo"
          ? 27017
          : 5432);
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
    profile.folder,
    profile.envTag?.label,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return hay.includes(query);
}

export function StartScreen({
  profiles,
  connectedProfileIds,
  connectingProfileId,
  busy,
  theme,
  notice,
  editingProfileId,
  nowMs,
  onStartNew,
  onStartImportUrl,
  onEditProfile,
  onConnectProfile,
  onCancelConnect,
  onDeleteProfile,
  onImportProfiles,
  onExportProfiles,
  onOpenSettings,
  onToggleTheme,
  onDismissNotice,
}: StartScreenProps) {
  const [filter, setFilter] = useState("");
  const [collapsedFolders, setCollapsedFolders] = useState<Set<string>>(
    () => new Set(),
  );
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(
    null,
  );
  const normalizedFilter = filter.trim().toLowerCase();
  const connectingProfile = useMemo(
    () =>
      connectingProfileId
        ? profiles.find((p) => p.id === connectingProfileId)
        : undefined,
    [profiles, connectingProfileId],
  );

  const savedProfiles = useMemo(
    () => profiles.filter((p) => matchesFilter(p, normalizedFilter)),
    [profiles, normalizedFilter],
  );

  const hasFolders = useMemo(
    () => savedProfiles.some((p) => Boolean(p.folder?.trim())),
    [savedProfiles],
  );

  const folderGroups = useMemo(() => {
    if (!hasFolders) return null;
    const named = new Map<string, ConnectionProfile[]>();
    const ungrouped: ConnectionProfile[] = [];
    for (const profile of savedProfiles) {
      const folder = profile.folder?.trim();
      if (folder) {
        const list = named.get(folder) ?? [];
        list.push(profile);
        named.set(folder, list);
      } else {
        ungrouped.push(profile);
      }
    }
    const groups = Array.from(named.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, items]) => ({ key: `folder:${name}`, name, items }));
    if (ungrouped.length > 0) {
      groups.push({ key: "folder:__ungrouped__", name: "Ungrouped", items: ungrouped });
    }
    return groups;
  }, [hasFolders, savedProfiles]);

  function toggleFolder(key: string) {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  async function handleCheckUpdates() {
    if (checkingUpdates) return;
    setCheckingUpdates(true);
    try {
      const result = await checkForUpdates();
      setUpdateResult(result);
    } finally {
      setCheckingUpdates(false);
    }
  }

  function renderSavedItem(profile: ConnectionProfile) {
    const selected = editingProfileId === profile.id;
    const isConnecting = connectingProfileId === profile.id;
    return (
      <li
        key={profile.id}
        className={`start-item start-item-saved${selected ? " selected" : ""}${isConnecting ? " connecting" : ""}`}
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
              backgroundColor: isConnecting
                ? "var(--primary)"
                : (profile.envTag?.color ?? "var(--border)"),
            }}
          />
          <span className="start-item-copy">
            <span className="flex items-center gap-1.5">
              <span className="start-item-name">{profile.name}</span>
              {isConnecting ? (
                <span className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                  <Loader2
                    size={10}
                    className="animate-spin"
                    aria-hidden="true"
                  />
                  Connecting…
                </span>
              ) : (
                connectedProfileIds?.has(profile.id) && (
                  <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-500">
                    Connected
                  </span>
                )
              )}
            </span>
            <span className="start-item-sub">{profileSubtitle(profile)}</span>
          </span>
          <span className="start-engine-pill">
            {engineBadge(profile.engine)}
          </span>
        </button>
        <span className="start-item-actions">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 min-h-6"
            disabled={busy}
            aria-label={`Edit ${profile.name}`}
            title={`Edit ${profile.name}`}
            onClick={() => onEditProfile(profile)}
          >
            <Pencil size={12} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 min-h-6"
            disabled={busy}
            aria-label={`Delete ${profile.name}`}
            title={`Delete ${profile.name}`}
            onClick={() => onDeleteProfile(profile.id)}
          >
            <Trash2 size={12} />
          </Button>
        </span>
      </li>
    );
  }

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

  return (
    <div className="start-screen" aria-busy={busy}>
      <aside className="start-sidebar" aria-label="Connections">
        <div className="start-sidebar-top">
          <Button
            type="button"
            variant="outline"
            className="start-new-btn w-full justify-center"
            disabled={busy}
            onClick={onStartNew}
          >
            <Plus size={14} />
            New Connection
          </Button>
          <div className="start-filter-wrap">
            <Search size={13} className="start-filter-icon" />
            <Input
              type="search"
              className="start-filter-input h-8 pl-7 text-xs"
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
            ) : folderGroups ? (
              <div className="flex flex-col gap-1.5">
                {folderGroups.map((group) => {
                  const collapsed =
                    !normalizedFilter && collapsedFolders.has(group.key);
                  return (
                    <div key={group.key} className="flex flex-col gap-0.5">
                      <button
                        type="button"
                        className="flex items-center gap-1.5 rounded px-1.5 py-1 text-left text-[11px] font-medium text-muted-foreground hover:bg-muted/50 hover:text-foreground"
                        aria-expanded={!collapsed}
                        onClick={() => toggleFolder(group.key)}
                      >
                        {collapsed ? (
                          <ChevronRight size={12} aria-hidden="true" />
                        ) : (
                          <ChevronDown size={12} aria-hidden="true" />
                        )}
                        <Folder size={12} aria-hidden="true" />
                        <span className="truncate">{group.name}</span>
                        <span className="ml-auto text-[10px] opacity-70">
                          {group.items.length}
                        </span>
                      </button>
                      {!collapsed && (
                        <ul className="start-list pl-2">
                          {group.items.map(renderSavedItem)}
                        </ul>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <ul className="start-list">
                {savedProfiles.map(renderSavedItem)}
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
                {recentProfiles.map((profile) => {
                  const isConnecting = connectingProfileId === profile.id;
                  return (
                    <li
                      key={`recent:${profile.id}`}
                      className={`start-item${isConnecting ? " connecting" : ""}`}
                    >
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
                            backgroundColor: isConnecting
                              ? "var(--primary)"
                              : (profile.envTag?.color ?? "var(--border)"),
                          }}
                        />
                        <span className="start-item-copy">
                          <span className="flex items-center gap-1.5">
                            <span className="start-item-name">
                              {profile.name}
                            </span>
                            {isConnecting ? (
                              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                <Loader2
                                  size={10}
                                  className="animate-spin"
                                  aria-hidden="true"
                                />
                                Connecting…
                              </span>
                            ) : (
                              connectedProfileIds?.has(profile.id) && (
                                <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-500">
                                  Connected
                                </span>
                              )
                            )}
                          </span>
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
                  );
                })}
              </ul>
            </section>
          )}
        </div>

        <footer className="start-sidebar-footer flex items-center justify-between gap-1">
          <div className="flex items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="icon-button"
              aria-label="Toggle theme"
              title="Toggle theme"
              onClick={onToggleTheme}
            >
              {resolvedTheme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
            </Button>
            {onOpenSettings && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="icon-button"
                aria-label="Settings"
                title="Settings (⌘,)"
                onClick={onOpenSettings}
              >
                <Settings size={14} />
              </Button>
            )}
          </div>
          {(onImportProfiles || onExportProfiles) && (
            <div className="flex items-center gap-0.5">
              {onImportProfiles && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                  disabled={busy}
                  title="Import connection profiles from JSON (no secrets)"
                  onClick={onImportProfiles}
                >
                  <Upload size={12} aria-hidden="true" />
                  Import
                </Button>
              )}
              {onExportProfiles && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1 px-2 text-[11px] text-muted-foreground hover:text-foreground"
                  disabled={busy || profiles.length === 0}
                  title="Export connection profiles to JSON (passwords are never exported)"
                  onClick={onExportProfiles}
                >
                  <Download size={12} aria-hidden="true" />
                  Export
                </Button>
              )}
            </div>
          )}
        </footer>
      </aside>

      <main className="start-main" aria-label="Start screen">
        {notice && (
          <div role="status" className="app-notice start-notice">
            <span>{notice}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              onClick={onDismissNotice}
              aria-label="Dismiss message"
            >
              ×
            </Button>
          </div>
        )}

        {connectingProfile ? (
          <div className="start-welcome start-connecting" role="status" aria-live="polite">
            <div className="start-connecting-orb" aria-hidden="true">
              <span className="start-connecting-pulse" />
              <Loader2 size={22} className="animate-spin text-primary" />
            </div>
            <h1>Connecting to {connectingProfile.name}…</h1>
            <p className="font-mono text-xs">
              {profileSubtitle(connectingProfile)} ·{" "}
              {engineBadge(connectingProfile.engine)}
            </p>
            {onCancelConnect && (
              <div className="start-welcome-actions">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onCancelConnect}
                >
                  Cancel
                </Button>
              </div>
            )}
          </div>
        ) : (
          <div className="start-welcome">
            <h1>Welcome to dbtinker</h1>
            <p>Start by adding a new connection.</p>
            <p>Or connect from a URL.</p>
            <div className="start-welcome-actions">
              <Button
                type="button"
                disabled={busy}
                onClick={onStartNew}
              >
                <Plus size={14} />
                New Connection
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={busy}
                onClick={onStartImportUrl}
              >
                <Link2 size={14} />
                Import from URL
              </Button>
            </div>
          </div>
        )}

        <footer className="start-main-footer flex items-center justify-center gap-3">
          <span>dbtinker {APP_VERSION}</span>
          <span aria-hidden="true" className="opacity-40">
            ·
          </span>
          <button
            type="button"
            className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
            disabled={checkingUpdates}
            onClick={() => void handleCheckUpdates()}
          >
            <RefreshCw
              size={11}
              className={checkingUpdates ? "animate-spin" : ""}
              aria-hidden="true"
            />
            {checkingUpdates ? "Checking…" : "Check for updates"}
          </button>
          {updateResult && (
            <span
              role="status"
              className={`text-[11px] ${
                updateResult.status === "update-available"
                  ? "font-medium text-primary"
                  : "text-muted-foreground"
              }`}
            >
              {updateResult.message}
              {updateResult.status === "update-available" &&
                updateResult.releaseUrl && (
                  <>
                    {" "}
                    <a
                      href={updateResult.releaseUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="underline"
                    >
                      Download
                    </a>
                  </>
                )}
            </span>
          )}
        </footer>
      </main>
    </div>
  );
}
