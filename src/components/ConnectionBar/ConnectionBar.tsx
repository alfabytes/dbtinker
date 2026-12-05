import { LockKeyhole, PanelLeft, Plus, Search, SunMoon } from "lucide-react";
import type { ActiveConnection } from "../../lib/ipc";
export function ConnectionBar({
  connections,
  activeId,
  sidebarOpen,
  onActivate,
  onConnect,
  onEdit,
  onDisconnect,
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
  onDisconnect: () => void;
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
      <button
        className="icon-button"
        aria-label="Toggle sidebar"
        aria-expanded={sidebarOpen}
        onClick={onToggleSidebar}
      >
        <PanelLeft size={16} />
      </button>
      <div className="connection-list" aria-label="Open connections">
        {connections.map((connection) => (
          <button
            key={connection.connectionId}
            className={`connection-pill ${activeId === connection.connectionId ? "active" : ""}`}
            aria-pressed={activeId === connection.connectionId}
            onClick={() => onActivate(connection.connectionId)}
          >
            <span
              className="env-dot"
              style={{
                backgroundColor: connection.envTag?.color ?? "var(--muted)",
              }}
            />
            {connection.name}
            {connection.readOnly && (
              <LockKeyhole size={12} aria-label="Read-only" />
            )}
          </button>
        ))}
      </div>
      <button className="connect-button" onClick={onConnect}>
        <Plus size={14} />
        Connect
      </button>
      {active && (
        <details className="connection-menu">
          <summary aria-label="Connection actions">•••</summary>
          <div>
            <button onClick={onEdit}>Edit connection</button>
            <button onClick={onDisconnect}>Disconnect</button>
          </div>
        </details>
      )}
      <div className="bar-spacer" />
      <button className="search-button" onClick={onSearch}>
        <Search size={14} />
        <span>Search</span>
        <kbd>⌘ / Ctrl K</kbd>
      </button>
      <button
        className="icon-button"
        onClick={onToggleTheme}
        aria-label="Toggle theme"
      >
        <SunMoon size={16} />
      </button>
    </header>
  );
}
