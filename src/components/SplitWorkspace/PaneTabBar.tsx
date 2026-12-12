import { Code2, Columns2, Rows2, X } from "lucide-react";
import type {
  ActiveConnection,
  ConnectionProfile,
  LeafPane,
  WorkspaceTab,
} from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";
import { useStagedEditsStore } from "../../state/staged-edits";
export function PaneTabBar({
  pane,
  tabs,
  profiles,
  openConnections = {},
  canClosePane = false,
  onCloseTab,
  onClosePane,
  onNewQuery,
  onActivateConnection,
}: {
  pane: LeafPane;
  tabs: Record<string, WorkspaceTab>;
  profiles: ConnectionProfile[];
  openConnections?: Record<string, ActiveConnection>;
  canClosePane?: boolean;
  onCloseTab: (paneId: string, tabId: string) => void;
  onClosePane?: (paneId: string) => void;
  onNewQuery: (paneId: string) => void;
  onActivateConnection?: (connectionId: string) => void;
}) {
  const workspace = useWorkspaceStore();
  const staged = useStagedEditsStore();
  const distinctProfiles = new Set(
    Object.values(tabs)
      .map((entry) => entry.profileId)
      .filter(Boolean),
  );
  const showOrigin =
    Object.keys(openConnections).length > 1 || distinctProfiles.size > 1;
  function drop(event: React.DragEvent, index: number) {
    event.preventDefault();
    try {
      const value = JSON.parse(
        event.dataTransfer.getData("application/x-dbtinker-tab"),
      ) as { paneId: string; tabId: string };
      workspace.moveTab(value.paneId, pane.id, value.tabId, index);
    } catch {
      /* Ignore external drags. */
    }
  }
  return (
    <div
      className="pane-toolbar"
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => drop(event, pane.tabIds.length)}
    >
      <div className="pane-tabs" role="tablist" aria-label="Workspace tabs">
        {pane.tabIds.map((id, index) => {
          const tab = tabs[id];
          if (!tab) return null;
          const liveConnection =
            !tab.disconnected && tab.connectionId
              ? openConnections[tab.connectionId]
              : undefined;
          const profile = profiles.find((entry) => entry.id === tab.profileId);
          const env = liveConnection?.envTag ?? profile?.envTag;
          const originName = liveConnection?.name ?? profile?.name;
          const objectLabel =
            (tab.type === "table" || tab.type === "definition") && tab.schema
              ? `${tab.schema}.${tab.title}`
              : tab.title;
          const tooltip = originName
            ? `${originName}${liveConnection?.database ? ` / ${liveConnection.database}` : ""} · ${objectLabel}`
            : objectLabel;
          const dirty = staged.pendingCount(id) > 0;
          return (
            <div
              key={id}
              className={`pane-tab ${pane.activeTabId === id ? "active" : ""}`}
              draggable
              onDragStart={(event) =>
                event.dataTransfer.setData(
                  "application/x-dbtinker-tab",
                  JSON.stringify({ paneId: pane.id, tabId: id }),
                )
              }
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.stopPropagation();
                drop(event, index);
              }}
            >
              <button
                role="tab"
                aria-selected={pane.activeTabId === id}
                aria-controls={`content-${pane.id}`}
                id={`tab-${id}`}
                title={tooltip}
                onClick={() => {
                  workspace.setActiveTab(pane.id, id);
                  if (liveConnection) {
                    onActivateConnection?.(liveConnection.connectionId);
                  }
                }}
              >
                <span
                  className="env-dot"
                  aria-label={`${env?.label ?? "Connection"} environment`}
                  style={{ backgroundColor: env?.color ?? "var(--muted)" }}
                />
                <span>{tab.title}</span>
                {showOrigin && originName && (
                  <span className="pane-tab-origin">{originName}</span>
                )}
                {dirty && <span aria-label="Pending edits">•</span>}
              </button>
              <button
                className="tab-close"
                aria-label={`Close ${tab.title}`}
                onClick={() => onCloseTab(pane.id, id)}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
      </div>
      <div className="pane-actions">
        <button
          className="icon-button"
          onClick={() => onNewQuery(pane.id)}
          aria-label="New query tab"
        >
          <Code2 size={15} />
        </button>
        <button
          className="icon-button"
          aria-label="Split right"
          onClick={() => workspace.splitPane(pane.id, "horizontal")}
        >
          <Columns2 size={14} />
        </button>
        <button
          className="icon-button"
          aria-label="Split down"
          onClick={() => workspace.splitPane(pane.id, "vertical")}
        >
          <Rows2 size={14} />
        </button>
        {canClosePane && onClosePane && (
          <button
            className="icon-button"
            aria-label="Close pane"
            title="Close pane"
            onClick={() => onClosePane(pane.id)}
          >
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );
}
