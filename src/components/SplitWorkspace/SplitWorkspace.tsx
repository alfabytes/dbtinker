import { lazy, Suspense, useRef, type ReactNode } from "react";
import { Database } from "lucide-react";
import type {
  DefinitionTab,
  ErDiagramTab as ErDiagramTabModel,
  MonitorTab as MonitorTabModel,
  MongoCollectionTab as MongoCollectionTabModel,
  MongoConsoleTab as MongoConsoleTabModel,
  RedisConsoleTab as RedisConsoleTabModel,
  RedisInfoTab as RedisInfoTabModel,
  RedisKeyTab as RedisKeyTabModel,
  RedisPubSubTab as RedisPubSubTabModel,
  SchemaDiffTab as SchemaDiffTabModel,
  SplitNode,
  SqlTab,
  TableTab,
  WorkspaceTab,
} from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";
import { useConnectionsStore } from "../../state/connections";
import { PaneTabBar } from "./PaneTabBar";
import { DataGridTab } from "../DataGrid/DataGridTab";
import { DefinitionView } from "../DefinitionView/DefinitionView";
import { SqlEditorTab } from "../SqlEditor/SqlEditorTab";
import { RedisKeyTab } from "../Redis/RedisKeyTab";
import { RedisConsoleTab } from "../Redis/RedisConsoleTab";

const RedisInfoTab = lazy(() =>
  import("../Redis/RedisInfoTab").then((m) => ({ default: m.RedisInfoTab })),
);
const RedisPubSubTab = lazy(() =>
  import("../Redis/RedisPubSubTab").then((m) => ({ default: m.RedisPubSubTab })),
);
const MonitorTab = lazy(() =>
  import("../Monitor/MonitorTab").then((m) => ({ default: m.MonitorTab })),
);
const ErDiagramTab = lazy(() =>
  import("../ErDiagram/ErDiagramTab").then((m) => ({ default: m.ErDiagramTab })),
);
const SchemaDiffTab = lazy(() =>
  import("../SchemaDiff/SchemaDiffTab").then((m) => ({ default: m.SchemaDiffTab })),
);
const MongoCollectionTab = lazy(() =>
  import("../Mongo/MongoCollectionTab").then((m) => ({
    default: m.MongoCollectionTab,
  })),
);
const MongoConsoleTab = lazy(() =>
  import("../Mongo/MongoConsoleTab").then((m) => ({
    default: m.MongoConsoleTab,
  })),
);

export interface WorkspaceSlots {
  table?: (tab: TableTab) => ReactNode;
  definition?: (tab: DefinitionTab) => ReactNode;
  sql?: (tab: SqlTab) => ReactNode;
  redisKey?: (tab: RedisKeyTabModel) => ReactNode;
  redisConsole?: (tab: RedisConsoleTabModel) => ReactNode;
  redisInfo?: (tab: RedisInfoTabModel) => ReactNode;
  redisPubSub?: (tab: RedisPubSubTabModel) => ReactNode;
  monitor?: (tab: MonitorTabModel) => ReactNode;
  erDiagram?: (tab: ErDiagramTabModel) => ReactNode;
  schemaDiff?: (tab: SchemaDiffTabModel) => ReactNode;
  mongoCollection?: (tab: MongoCollectionTabModel) => ReactNode;
  mongoConsole?: (tab: MongoConsoleTabModel) => ReactNode;
}
export interface SplitWorkspaceProps {
  slots?: WorkspaceSlots;
  activeProfileId?: string;
  onReconnect: (profileId: string, tabId: string) => void;
  onCloseTab: (paneId: string, tabId: string) => void;
  onClosePane?: (paneId: string) => void;
  onNewQuery: (paneId: string) => void;
  onActivateConnection?: (connectionId: string) => void;
  onSwitchDatabase?: (connectionId: string, database: string) => void;
}
export function SplitWorkspace(props: SplitWorkspaceProps) {
  const layout = useWorkspaceStore((state) => state.layout);
  return (
    <main className="split-workspace" aria-label="Workspace">
      <WorkspaceNode
        node={layout}
        rootIsSplit={layout.type === "split"}
        {...props}
      />
    </main>
  );
}
function WorkspaceNode({
  node,
  rootIsSplit,
  ...props
}: SplitWorkspaceProps & { node: SplitNode; rootIsSplit: boolean }) {
  const workspace = useWorkspaceStore();
  const { profiles, openConnections } = useConnectionsStore();
  const container = useRef<HTMLDivElement>(null);
  if (node.type === "split") {
    const horizontal = node.direction === "horizontal";
    function resize(event: React.PointerEvent<HTMLDivElement>) {
      event.currentTarget.setPointerCapture?.(event.pointerId);
      const root = container.current!;
      const move = (e: PointerEvent) => {
        const box = root.getBoundingClientRect();
        workspace.resizeSplit(
          node.id,
          horizontal
            ? (e.clientX - box.left) / box.width
            : (e.clientY - box.top) / box.height,
        );
      };
      const stop = () => {
        root.removeEventListener("pointermove", move);
        root.removeEventListener("pointerup", stop);
        root.removeEventListener("pointercancel", stop);
      };
      root.addEventListener("pointermove", move);
      root.addEventListener("pointerup", stop);
      root.addEventListener("pointercancel", stop);
    }
    return (
      <div
        ref={container}
        className={`workspace-branch ${horizontal ? "horizontal" : "vertical"}`}
      >
        <div className="split-child" style={{ flex: node.ratio }}>
          <WorkspaceNode
            node={node.first}
            rootIsSplit={rootIsSplit}
            {...props}
          />
        </div>
        <div
          className="split-divider"
          role="separator"
          aria-label={horizontal ? "Resize columns" : "Resize rows"}
          aria-orientation={horizontal ? "vertical" : "horizontal"}
          aria-valuemin={15}
          aria-valuemax={85}
          aria-valuenow={Math.round(node.ratio * 100)}
          tabIndex={0}
          onPointerDown={resize}
          onKeyDown={(event) => {
            if (
              ["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].includes(
                event.key,
              )
            ) {
              event.preventDefault();
              workspace.resizeSplit(
                node.id,
                node.ratio +
                  (["ArrowLeft", "ArrowUp"].includes(event.key) ? -0.05 : 0.05),
              );
            }
          }}
        />
        <div className="split-child" style={{ flex: 1 - node.ratio }}>
          <WorkspaceNode
            node={node.second}
            rootIsSplit={rootIsSplit}
            {...props}
          />
        </div>
      </div>
    );
  }
  const visibleTabIds = props.activeProfileId
    ? node.tabIds.filter((id) => {
        const entry = workspace.tabs[id];
        return (
          entry && (!entry.profileId || entry.profileId === props.activeProfileId)
        );
      })
    : node.tabIds;
  const effectiveActiveTabId = props.activeProfileId
    ? node.activeTabId && visibleTabIds.includes(node.activeTabId)
      ? node.activeTabId
      : workspace.activeTabByProfile[props.activeProfileId] &&
          visibleTabIds.includes(
            workspace.activeTabByProfile[props.activeProfileId]!,
          )
        ? workspace.activeTabByProfile[props.activeProfileId]!
        : (visibleTabIds[0] ?? null)
    : node.activeTabId;
  const tab = effectiveActiveTabId
    ? workspace.tabs[effectiveActiveTabId]
    : undefined;
  const connected =
    tab &&
    !tab.disconnected &&
    tab.connectionId &&
    openConnections[tab.connectionId];
  function content(tab: WorkspaceTab) {
    if (!connected)
      return (
        <div className="pane-placeholder">
          <Database size={25} strokeWidth={1.3} />
          <strong>Disconnected</strong>
          <p>
            {profiles.find((profile) => profile.id === tab.profileId)?.name ??
              "Connection unavailable"}
          </p>
          <button
            className="primary"
            onClick={() => props.onReconnect(tab.profileId, tab.id)}
          >
            Reconnect
          </button>
        </div>
      );
    const rendered =
      tab.type === "table" ? (
        props.slots?.table ? (
          props.slots.table(tab)
        ) : (
          <DataGridTab key={tab.id} tab={tab} />
        )
      ) : tab.type === "sql" ? (
        props.slots?.sql ? (
          props.slots.sql(tab)
        ) : (
          <SqlEditorTab key={tab.id} tab={tab} />
        )
      ) : tab.type === "redis_key" ? (
        props.slots?.redisKey ? (
          props.slots.redisKey(tab)
        ) : (
          <RedisKeyTab key={tab.id} tab={tab} />
        )
      ) : tab.type === "redis_console" ? (
        props.slots?.redisConsole ? (
          props.slots.redisConsole(tab)
        ) : (
          <RedisConsoleTab key={tab.id} tab={tab} />
        )
      ) : tab.type === "redis_info" ? (
        props.slots?.redisInfo ? (
          props.slots.redisInfo(tab)
        ) : (
          <RedisInfoTab
            key={tab.id}
            tab={tab}
            onSwitchDatabase={props.onSwitchDatabase}
          />
        )
      ) : tab.type === "redis_pubsub" ? (
        props.slots?.redisPubSub ? (
          props.slots.redisPubSub(tab)
        ) : (
          <RedisPubSubTab key={tab.id} tab={tab} />
        )
      ) : tab.type === "monitor" ? (
        props.slots?.monitor ? (
          props.slots.monitor(tab)
        ) : (
          <MonitorTab key={tab.id} tab={tab} />
        )
      ) : tab.type === "er_diagram" ? (
        props.slots?.erDiagram ? (
          props.slots.erDiagram(tab)
        ) : (
          <ErDiagramTab key={tab.id} tab={tab} />
        )
      ) : tab.type === "schema_diff" ? (
        props.slots?.schemaDiff ? (
          props.slots.schemaDiff(tab)
        ) : (
          <SchemaDiffTab key={tab.id} tab={tab} />
        )
      ) : tab.type === "mongo_collection" ? (
        props.slots?.mongoCollection ? (
          props.slots.mongoCollection(tab)
        ) : (
          <MongoCollectionTab key={tab.id} tab={tab} />
        )
      ) : tab.type === "mongo_console" ? (
        props.slots?.mongoConsole ? (
          props.slots.mongoConsole(tab)
        ) : (
          <MongoConsoleTab key={tab.id} tab={tab} />
        )
      ) : props.slots?.definition ? (
        props.slots.definition(tab)
      ) : (
        <DefinitionView key={tab.id} tab={tab} />
      );
    return (
      rendered ? (
        <Suspense
          fallback={
            <div className="pane-placeholder">
              <p className="text-xs text-muted-foreground">Loading view…</p>
            </div>
          }
        >
          {rendered}
        </Suspense>
      ) : (
        <div className="pane-placeholder">
          <Database size={25} strokeWidth={1.3} />
          <strong>{tab.title}</strong>
          <p>
            {tab.type === "table"
              ? "Table selected. Data and structure views will appear here."
              : tab.type === "definition"
                ? "Definition selected. SQL source will appear here."
                : "Query workspace ready. The SQL editor will appear here."}
          </p>
          {tab.type === "sql" && tab.sql && (
            <pre className="scratchpad-preview">{tab.sql}</pre>
          )}
        </div>
      )
    );
  }
  return (
    <section
      className={`workspace-pane ${workspace.activePaneId === node.id ? "focused" : ""}`}
      aria-label="Workspace pane"
      onFocusCapture={() => {
        if (workspace.activePaneId !== node.id) {
          workspace.setActivePane(node.id);
          if (connected && tab?.connectionId) {
            props.onActivateConnection?.(tab.connectionId);
          }
        }
      }}
      onPointerDown={() => {
        if (workspace.activePaneId !== node.id) {
          workspace.setActivePane(node.id);
          if (connected && tab?.connectionId) {
            props.onActivateConnection?.(tab.connectionId);
          }
        }
      }}
    >
      <PaneTabBar
        pane={node}
        tabs={workspace.tabs}
        profiles={profiles}
        openConnections={openConnections}
        activeProfileId={props.activeProfileId}
        activeTabId={effectiveActiveTabId}
        canClosePane={rootIsSplit}
        onCloseTab={props.onCloseTab}
        onClosePane={props.onClosePane}
        onNewQuery={props.onNewQuery}
        onActivateConnection={props.onActivateConnection}
      />
      <div
        id={`content-${node.id}`}
        role={tab ? "tabpanel" : undefined}
        aria-labelledby={tab ? `tab-${tab.id}` : undefined}
        className="pane-content"
      >
        {tab ? (
          content(tab)
        ) : (
          (() => {
            const activeConn = props.activeProfileId
              ? Object.values(openConnections).find(
                  (c) => c.profileId === props.activeProfileId,
                )
              : undefined;
            const isRedis = activeConn?.engine === "redis";
            const isMongo = activeConn?.engine === "mongo";
            return (
              <div className="pane-placeholder">
                <Database size={28} strokeWidth={1.2} />
                <strong>
                  {isRedis
                    ? "Select a key or open Redis Console"
                    : isMongo
                      ? "Select a collection or open MongoDB Console"
                      : "Open a table or start a query"}
                </strong>
                <p>Use the sidebar or search to begin.</p>
                <button onClick={() => props.onNewQuery(node.id)}>
                  {isRedis
                    ? "New Redis Console"
                    : isMongo
                      ? "New MongoDB Console"
                      : "New Query Tab"}
                </button>
                <kbd>⌘ / Ctrl K to search</kbd>
              </div>
            );
          })()
        )}
      </div>
    </section>
  );
}
