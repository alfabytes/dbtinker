import type { CSSProperties } from "react";
import { Home, LockKeyhole, Plus, X } from "lucide-react";
import type { ActiveConnection } from "../../lib/ipc";
import { formatDbEngineInfo } from "../../lib/db-version";

export function connectionInitials(name: string): string {
  const parts = name
    .trim()
    .split(/[\s_-]+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 1).toUpperCase();
  return `${parts[0]!.slice(0, 1)}${parts[1]!.slice(0, 1)}`.toUpperCase();
}

function connectionTileColor(connection: ActiveConnection): string {
  if (connection.envTag?.color) return connection.envTag.color;
  if (connection.engine === "mysql") return "#d97706";
  if (connection.engine === "sqlite") return "#6366f1";
  if (connection.engine === "duckdb") return "#eab308";
  if (connection.engine === "redis") return "#dc2626";
  if (connection.engine === "mongo") return "#16a34a";
  return "var(--primary)";
}

export interface ConnectionRailProps {
  connections: ActiveConnection[];
  activeId: string | null;
  showingHome: boolean;
  onShowHome: () => void;
  onSelectConnection: (id: string) => void;
  onAddConnection: () => void;
  onDisconnectConnection?: (id: string) => void;
}

export function ConnectionRail({
  connections,
  activeId,
  showingHome,
  onShowHome,
  onSelectConnection,
  onAddConnection,
  onDisconnectConnection,
}: ConnectionRailProps) {
  return (
    <nav className="connection-rail" aria-label="Open connections">
      <button
        type="button"
        className={`rail-icon-btn ${showingHome ? "active" : ""}`}
        aria-label="Home"
        aria-pressed={showingHome}
        title="Home (saved connections)"
        onClick={onShowHome}
      >
        <Home size={16} aria-hidden="true" />
      </button>

      <div className="rail-divider" role="separator" />

      <div className="rail-tiles">
        {connections.map((connection) => {
          const isActive =
            !showingHome && activeId === connection.connectionId;
          const dbLabel =
            connection.engine !== "sqlite" &&
            connection.engine !== "duckdb" &&
            connection.database
              ? connection.database
              : undefined;
          const dbInfo = formatDbEngineInfo(
            connection.engine,
            connection.serverVersion,
          );
          const tooltip = `${connection.name}${dbLabel ? ` / ${dbLabel}` : ""} · ${dbInfo.label}${connection.readOnly ? " (read-only)" : ""}`;
          const tileStyle = {
            "--tile-color": connectionTileColor(connection),
          } as CSSProperties;

          return (
            <div key={connection.connectionId} className="rail-tile-wrap">
              <button
                type="button"
                className={`rail-tile ${isActive ? "active" : ""}`}
                style={tileStyle}
                aria-label={
                  dbLabel
                    ? `${connection.name} (${dbLabel})`
                    : connection.name
                }
                aria-pressed={isActive}
                title={tooltip}
                onClick={() => onSelectConnection(connection.connectionId)}
              >
                <span className="rail-tile-initials">
                  {connectionInitials(connection.name)}
                </span>
                {connection.readOnly && (
                  <span className="rail-tile-lock" aria-label="Read-only">
                    <LockKeyhole size={9} aria-hidden="true" />
                  </span>
                )}
              </button>
              {onDisconnectConnection && (
                <button
                  type="button"
                  className="rail-tile-close"
                  aria-label={`Disconnect ${connection.name}`}
                  title={`Disconnect ${connection.name}`}
                  onClick={() =>
                    onDisconnectConnection(connection.connectionId)
                  }
                >
                  <X size={10} aria-hidden="true" />
                </button>
              )}
            </div>
          );
        })}

        <button
          type="button"
          className="rail-icon-btn rail-add-btn"
          aria-label="Open another connection"
          title="Open another connection"
          onClick={onAddConnection}
        >
          <Plus size={16} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
