import { LockKeyhole, PanelLeft, Search, SunMoon } from "lucide-react";
import type { ActiveConnection } from "../../lib/ipc";
import { Button } from "@/components/ui/button";

export function ConnectionBar({
  active,
  sidebarOpen,
  onConnect,
  onEdit,
  onDropDatabase,
  onDisconnect,
  onSearch,
  onToggleTheme,
  onToggleSidebar,
}: {
  active?: ActiveConnection;
  sidebarOpen: boolean;
  onConnect: () => void;
  onEdit: () => void;
  onDropDatabase?: () => void;
  onDisconnect: () => void;
  onSearch: () => void;
  onToggleTheme: () => void;
  onToggleSidebar: () => void;
}) {
  const dbLabel =
    active && active.engine !== "sqlite" && active.database
      ? active.database
      : undefined;

  return (
    <header
      className="connection-bar"
      style={{ borderBottomColor: active?.envTag?.color ?? "var(--border)" }}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="icon-button"
        aria-label="Toggle sidebar"
        aria-expanded={sidebarOpen}
        onClick={onToggleSidebar}
      >
        <PanelLeft size={16} />
      </Button>
      {active && (
        <div
          className="connection-active-badge"
          title={dbLabel ? `${active.name} / ${dbLabel}` : active.name}
        >
          <span
            className="env-dot"
            style={{
              backgroundColor: active.envTag?.color ?? "var(--muted)",
            }}
          />
          <span className="connection-pill-name">{active.name}</span>
          {dbLabel && <span className="connection-pill-db">/ {dbLabel}</span>}
          {active.readOnly && (
            <LockKeyhole size={12} aria-label="Read-only" />
          )}
        </div>
      )}
      {active && (
        <details className="connection-menu">
          <summary aria-label="Connection actions">•••</summary>
          <div>
            <button onClick={onConnect}>Manage connections…</button>
            <button onClick={onEdit}>Edit connection</button>
            {onDropDatabase &&
              !active.readOnly &&
              (active.engine === "postgres" || active.engine === "mysql") && (
                <button onClick={onDropDatabase}>Drop database…</button>
              )}
            <button onClick={onDisconnect}>Disconnect</button>
          </div>
        </details>
      )}
      <div className="bar-spacer" />
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="search-button"
        onClick={onSearch}
      >
        <Search size={14} />
        <span>Search</span>
        <kbd>⌘ / Ctrl K</kbd>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="icon-button"
        onClick={onToggleTheme}
        aria-label="Toggle theme"
      >
        <SunMoon size={16} />
      </Button>
    </header>
  );
}
