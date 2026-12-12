import { LockKeyhole, PanelLeft, Search, SunMoon } from "lucide-react";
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
