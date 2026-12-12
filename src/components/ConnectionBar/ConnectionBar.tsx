import { LockKeyhole, PanelLeft, Plus, Search, SunMoon, X } from "lucide-react";
import type { ActiveConnection } from "../../lib/ipc";
import { Button } from "@/components/ui/button";
export function ConnectionBar({
  connections,
  activeId,
  sidebarOpen,
  onActivate,
  onConnect,
  onEdit,
  onDropDatabase,
  onDisconnect,
  onDisconnectConnection,
  onSearch,
  onToggleTheme,
  onToggleSidebar,
}: {
  connections: ActiveConnection[];
  activeId: string | null;
  sidebarOpen: boolean;
  onActivate: (id: string) => void;
  onConnect: () => void;
  onEdit: () => void;
  onDropDatabase?: () => void;
  onDisconnect: () => void;
  onDisconnectConnection?: (id: string) => void;
  onSearch: () => void;
  onToggleTheme: () => void;
  onToggleSidebar: () => void;
}) {
  const active = connections.find(
    (connection) => connection.connectionId === activeId,
  );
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
      <div className="connection-list" aria-label="Open connections">
        {connections.map((connection) => {
          const isActive = activeId === connection.connectionId;
          const dbLabel =
            connection.engine !== "sqlite" && connection.database
              ? connection.database
              : undefined;
          return (
            <div
              key={connection.connectionId}
              className={`connection-pill-group ${isActive ? "active" : ""}`}
            >
              <button
                type="button"
                className={`connection-pill ${isActive ? "active" : ""}`}
                aria-pressed={isActive}
                title={
                  dbLabel
                    ? `${connection.name} / ${dbLabel}`
                    : connection.name
                }
                onClick={() => onActivate(connection.connectionId)}
              >
                <span
                  className="env-dot"
                  style={{
                    backgroundColor: connection.envTag?.color ?? "var(--muted)",
                  }}
                />
                <span className="connection-pill-name">{connection.name}</span>
                {dbLabel && (
                  <span className="connection-pill-db">/ {dbLabel}</span>
                )}
                {connection.readOnly && (
                  <LockKeyhole size={12} aria-label="Read-only" />
                )}
              </button>
              {onDisconnectConnection && (
                <button
                  type="button"
                  className="connection-pill-close"
                  aria-label={`Disconnect ${connection.name}`}
                  title={`Disconnect ${connection.name}`}
                  onClick={() => onDisconnectConnection(connection.connectionId)}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="icon-button connection-add"
        aria-label="Open another connection"
        title="Open another connection"
        onClick={onConnect}
      >
        <Plus size={14} aria-hidden="true" />
      </Button>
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
