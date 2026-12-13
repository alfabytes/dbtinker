import { useEffect, useRef, useState } from "react";
import {
  Keyboard,
  LockKeyhole,
  MoreHorizontal,
  PanelLeft,
  Search,
  Settings,
  ShieldAlert,
  SunMoon,
} from "lucide-react";
import type { ActiveConnection } from "../../lib/ipc";
import { formatDbEngineInfo } from "../../lib/db-version";
import { isProductionConnection } from "../../lib/safety-guard";
import { Button } from "@/components/ui/button";

export function ConnectionBar({
  active,
  sidebarOpen,
  onConnect,
  onEdit,
  onOpenMonitor,
  onSqlDump,
  onDropDatabase,
  onDisconnect,
  onSearch,
  onOpenSettings,
  onOpenShortcuts,
  onToggleTheme,
  onToggleSidebar,
}: {
  active?: ActiveConnection;
  sidebarOpen: boolean;
  onConnect: () => void;
  onEdit: () => void;
  onOpenMonitor?: () => void;
  onSqlDump?: () => void;
  onDropDatabase?: () => void;
  onDisconnect: () => void;
  onSearch: () => void;
  onOpenSettings?: () => void;
  onOpenShortcuts?: () => void;
  onToggleTheme: () => void;
  onToggleSidebar: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const dbLabel =
    active &&
    active.engine !== "sqlite" &&
    active.engine !== "duckdb" &&
    active.database
      ? active.database
      : undefined;
  const dbInfo = active
    ? formatDbEngineInfo(active.engine, active.serverVersion)
    : undefined;
  const isProd = isProductionConnection(active);

  useEffect(() => {
    setMenuOpen(false);
  }, [active?.connectionId]);

  useEffect(() => {
    if (!menuOpen) return;
    function onPointerDown(event: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setMenuOpen(false);
      }
    }
    function onBlur() {
      setMenuOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", onBlur);
    };
  }, [menuOpen]);

  function runAction(action: () => void) {
    setMenuOpen(false);
    action();
  }

  return (
    <header
      className="connection-bar"
      style={{
        borderBottomColor: isProd
          ? "#ef4444"
          : (active?.envTag?.color ?? "var(--border)"),
      }}
    >
      <div className="connection-bar-left">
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
            {isProd && (
              <span
                className="ml-1 inline-flex items-center gap-1 rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-destructive uppercase"
                title="Production safety guard active: destructive writes require confirmation"
              >
                <ShieldAlert size={11} aria-hidden="true" />
                {active.envTag?.label || "PROD"}
              </span>
            )}
            {active.readOnly && (
              <LockKeyhole size={12} aria-label="Read-only" />
            )}
          </div>
        )}
        {active && (
          <div className="connection-menu" ref={menuRef}>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="icon-button"
              aria-label="Connection actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
            >
              <MoreHorizontal size={15} />
            </Button>
            {menuOpen && (
              <div className="connection-menu-panel" role="menu">
                <button type="button" onClick={() => runAction(onConnect)}>
                  Manage connections…
                </button>
                <button type="button" onClick={() => runAction(onEdit)}>
                  Edit connection
                </button>
                {onOpenMonitor && (
                  <button
                    type="button"
                    onClick={() => runAction(onOpenMonitor)}
                  >
                    Server Monitor…
                  </button>
                )}
                {onSqlDump &&
                  (active.engine === "postgres" ||
                    active.engine === "mysql" ||
                    active.engine === "sqlite" ||
                    active.engine === "duckdb") && (
                    <button type="button" onClick={() => runAction(onSqlDump)}>
                      Export SQL dump…
                    </button>
                  )}
                {onDropDatabase &&
                  !active.readOnly &&
                  (active.engine === "postgres" ||
                    active.engine === "mysql") && (
                    <button
                      type="button"
                      onClick={() => runAction(onDropDatabase)}
                    >
                      Drop database…
                    </button>
                  )}
                <button
                  type="button"
                  className="connection-menu-danger"
                  onClick={() => runAction(onDisconnect)}
                >
                  Disconnect
                </button>
              </div>
            )}
          </div>
        )}
      </div>
      <div className="connection-bar-center">
        {dbInfo && (
          <span className="connection-engine-pill" title={dbInfo.tooltip}>
            {dbInfo.label}
          </span>
        )}
      </div>
      <div className="connection-bar-right">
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
        {onOpenShortcuts && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="icon-button"
            onClick={onOpenShortcuts}
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts (⌘/)"
          >
            <Keyboard size={15} />
          </Button>
        )}
        {onOpenSettings && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="icon-button"
            onClick={onOpenSettings}
            aria-label="Settings"
            title="Settings (⌘,)"
          >
            <Settings size={15} />
          </Button>
        )}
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
      </div>
    </header>
  );
}
