import { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Database,
  FileCode2,
  Filter,
  Folder,
  GitCompareArrows,
  Grid3x3,
  KeyRound,
  MoreHorizontal,
  Network,
  Plus,
  RefreshCw,
  Sigma,
  X,
} from "lucide-react";
import type {
  ActiveConnection,
  ExportFormat,
  ObjectKind,
  SavedQuery,
  SchemaTree,
  TableSummary,
  WorkspaceTab,
} from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";
import { REFRESH_SPIN_CLASS, useMinSpin } from "../../lib/useMinSpin";
import {
  TableContextMenu,
  type TableContextMenuTarget,
} from "./TableContextMenu";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function openSchemaObject(
  connection: ActiveConnection,
  kind: ObjectKind,
  schema: string,
  name: string,
  options?: { newTab?: boolean; initialView?: "data" | "structure" },
) {
  const baseId = JSON.stringify([connection.profileId, kind, schema, name]);
  const id = options?.newTab ? `${baseId}#${crypto.randomUUID()}` : baseId;
  const base = {
    id,
    title: name,
    profileId: connection.profileId,
    connectionId: connection.connectionId,
    schema,
    disconnected: false,
  };
  const store = useWorkspaceStore.getState();
  store.openTab(
    kind === "function"
      ? { ...base, type: "definition", kind, name }
      : {
          ...base,
          type: "table",
          table: name,
          objectKind: kind,
          ...(options?.initialView
            ? { initialView: options.initialView, viewNonce: Date.now() }
            : {}),
        },
  );
  if (kind !== "function" && options?.initialView && !options.newTab) {
    store.updateTab(id, {
      initialView: options.initialView,
      viewNonce: Date.now(),
    });
  }
}
export function openSavedQuery(
  query: SavedQuery,
  connection?: ActiveConnection,
) {
  useWorkspaceStore
    .getState()
    .openTab({
      id: `query:${query.id}:${connection?.profileId ?? query.connectionId ?? ""}`,
      type: "sql",
      title: query.title,
      profileId: connection?.profileId ?? query.connectionId ?? "",
      connectionId: connection?.connectionId,
      disconnected: !connection,
      sql: query.sql,
    });
}

function isEntityActive(
  activeTab: WorkspaceTab | undefined,
  connection: ActiveConnection | undefined,
  schemaName: string,
  kind: ObjectKind,
  name: string,
): boolean {
  if (
    !activeTab ||
    !connection ||
    activeTab.connectionId !== connection.connectionId
  ) {
    return false;
  }
  if (activeTab.type === "table") {
    const tabKind = activeTab.objectKind ?? "table";
    return (
      tabKind === kind &&
      activeTab.table === name &&
      (!activeTab.schema || activeTab.schema === schemaName)
    );
  }
  if (activeTab.type === "definition") {
    return (
      activeTab.kind === kind &&
      activeTab.name === name &&
      (!activeTab.schema || activeTab.schema === schemaName)
    );
  }
  return false;
}

type EntityItem =
  | { kind: "table" | "view"; summary: TableSummary }
  | { kind: "function"; name: string };

export interface SchemaSidebarProps {
  connection?: ActiveConnection;
  schema?: SchemaTree;
  databases?: string[];
  switchingDatabase?: boolean;
  refreshing?: boolean;
  savedQueries: SavedQuery[];
  onRefresh?: () => void;
  onSwitchDatabase?: (database: string) => void;
  onCreateDatabase?: () => void;
  onCreateTable?: () => void;
  onOpenErDiagram?: (schema?: string) => void;
  onOpenSchemaDiff?: () => void;
  onTableAction?: (
    action: "rename" | "truncate" | "drop",
    schema: string,
    table: string,
  ) => void;
  onShowCreateStatement?: (
    kind: "table" | "view",
    schema: string,
    name: string,
  ) => void;
  onExportTable?: (schema: string, name: string, format: ExportFormat) => void;
  onNewConnection?: () => void;
}
export function SchemaSidebar({
  connection,
  schema,
  databases,
  switchingDatabase = false,
  refreshing = false,
  savedQueries,
  onRefresh,
  onSwitchDatabase,
  onCreateDatabase,
  onCreateTable,
  onOpenErDiagram,
  onOpenSchemaDiff,
  onTableAction,
  onShowCreateStatement,
  onExportTable,
  onNewConnection,
}: SchemaSidebarProps) {
  const [filter, setFilter] = useState("");
  const [collapsedSchemas, setCollapsedSchemas] = useState<
    Record<string, boolean>
  >({});
  const [expandedEntities, setExpandedEntities] = useState<
    Record<string, boolean>
  >({});
  const [contextMenu, setContextMenu] =
    useState<TableContextMenuTarget | null>(null);
  const activeTab = useWorkspaceStore((state) =>
    state.activeTabId ? state.tabs[state.activeTabId] : undefined,
  );
  const { spinning: refreshSpinning } = useMinSpin(
    switchingDatabase || refreshing,
  );

  useEffect(() => {
    setCollapsedSchemas({});
    setExpandedEntities({});
    setContextMenu(null);
  }, [connection?.connectionId, connection?.database]);

  const normalizedFilter = filter.trim().toLowerCase();
  const matches = (name: string) =>
    !normalizedFilter || name.toLowerCase().includes(normalizedFilter);
  const queries = savedQueries.filter(
    (query) =>
      (!query.connectionId ||
        query.connectionId === connection?.profileId ||
        query.connectionId === connection?.connectionId) &&
      matches(query.title),
  );
  const supportsDatabaseSwitch =
    connection?.engine === "postgres" || connection?.engine === "mysql";
  const databaseOptions = Array.from(
    new Set([
      ...(databases ?? []),
      ...(connection?.database ? [connection.database] : []),
    ]),
  ).filter(Boolean);

  let totalUnfilteredObjects = 0;
  const visibleSchemas: Array<{ name: string; items: EntityItem[] }> = [];
  for (const node of schema?.schemas ?? []) {
    totalUnfilteredObjects +=
      node.tables.length + node.views.length + node.functions.length;
    const schemaMatches = matches(node.name);
    const items: EntityItem[] = [
      ...node.tables
        .filter((table) => schemaMatches || matches(table.name))
        .map((summary): EntityItem => ({ kind: "table", summary })),
      ...node.views
        .filter((view) => schemaMatches || matches(view.name))
        .map((summary): EntityItem => ({ kind: "view", summary })),
      ...node.functions
        .filter((fnName) => schemaMatches || matches(fnName))
        .map((name): EntityItem => ({ kind: "function", name })),
    ];
    if (items.length > 0) {
      visibleSchemas.push({ name: node.name, items });
    }
  }
  const objectCount = visibleSchemas.reduce(
    (count, group) => count + group.items.length,
    0,
  );

  const footerLabel = !connection
    ? ""
    : connection.engine === "sqlite" || connection.engine === "duckdb"
      ? connection.engine
      : connection.database
        ? `${connection.engine} · ${connection.database}`
        : `${connection.engine} · no database`;

  return (
    <aside className="schema-sidebar" aria-label="Schema browser">
      <div className="sidebar-search flex flex-col gap-2 border-b border-border/70">
        {supportsDatabaseSwitch && (
          <div className="flex items-center gap-1.5">
            <Select
              value={connection.database ?? ""}
              disabled={switchingDatabase || databaseOptions.length === 0}
              onValueChange={(value) => {
                if (value && value !== connection.database) {
                  onSwitchDatabase?.(value);
                }
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label="Database"
                className="min-w-0 flex-1"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <Database
                    size={12}
                    aria-hidden="true"
                    className="shrink-0 text-muted-foreground"
                  />
                  <span className="truncate">
                    <SelectValue placeholder="Select database…" />
                  </span>
                </div>
              </SelectTrigger>
              <SelectContent>
                {databaseOptions.map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              type="button"
              variant="outline"
              size="icon"
              disabled={!connection || switchingDatabase || refreshing}
              aria-label="Refresh schema"
              title="Refresh databases and schema"
              onClick={onRefresh}
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={refreshSpinning ? REFRESH_SPIN_CLASS : undefined}
              />
            </Button>
            {onCreateDatabase && (
              <Button
                type="button"
                variant="outline"
                size="icon"
                disabled={!connection || connection.readOnly || switchingDatabase}
                aria-label="Create database"
                title={
                  connection?.readOnly
                    ? "Read-only connection"
                    : "Create database"
                }
                onClick={onCreateDatabase}
              >
                <Plus size={13} aria-hidden="true" />
              </Button>
            )}
          </div>
        )}
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Input
              type="search"
              className="h-7 min-h-7 appearance-none pr-7 text-xs [&::-webkit-search-cancel-button]:hidden"
              aria-label="Filter schema"
              placeholder="Filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
            {filter ? (
              <button
                type="button"
                aria-label="Clear filter"
                onClick={() => setFilter("")}
                className="absolute top-1/2 right-1.5 flex size-4 min-h-0 -translate-y-1/2 cursor-pointer items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:text-foreground"
              >
                <X size={12} aria-hidden="true" />
              </button>
            ) : (
              <Filter
                size={12}
                aria-hidden="true"
                className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 text-muted-foreground"
              />
            )}
          </div>
          {!supportsDatabaseSwitch && (
            <Button
              type="button"
              variant="outline"
              size="icon"
              disabled={!connection || refreshing}
              aria-label="Refresh schema"
              title="Refresh schema"
              onClick={onRefresh}
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={refreshSpinning ? REFRESH_SPIN_CLASS : undefined}
              />
            </Button>
          )}
        </div>
      </div>
      <div className="schema-tree space-y-3">
        {!connection && (
          <div className="sidebar-empty">
            <p>Choose a connection to browse.</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onNewConnection}
            >
              Connect
            </Button>
          </div>
        )}
        {connection &&
          schema &&
          (objectCount > 0 ||
            (!normalizedFilter &&
              (connection.engine !== "mysql" || Boolean(connection.database)))) && (
          <section aria-label="Entities" className="space-y-1">
            <div className="flex items-center justify-between gap-2 px-1.5 pt-1 pb-0.5">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-semibold tracking-wider text-foreground uppercase">
                  Entities
                </span>
                <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] leading-none font-medium tabular-nums text-muted-foreground">
                  {objectCount}
                </span>
              </div>
              <div className="flex items-center gap-0.5">
                {onOpenErDiagram && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-5 min-h-5"
                    disabled={
                      switchingDatabase ||
                      (connection.engine === "mysql" && !connection.database)
                    }
                    aria-label="Open ER Diagram"
                    title="Open Schema ER Diagram"
                    onClick={() => onOpenErDiagram(visibleSchemas[0]?.name)}
                  >
                    <Network size={12} aria-hidden="true" />
                  </Button>
                )}
                {onOpenSchemaDiff && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-5 min-h-5"
                    disabled={switchingDatabase}
                    aria-label="Open Schema Diff"
                    title="Compare schemas (Schema Diff)"
                    onClick={onOpenSchemaDiff}
                  >
                    <GitCompareArrows size={12} aria-hidden="true" />
                  </Button>
                )}
                {onCreateTable && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-5 min-h-5"
                    disabled={
                      connection.readOnly ||
                      switchingDatabase ||
                      (connection.engine === "mysql" && !connection.database)
                    }
                    aria-label="Create table"
                    title={
                      connection.readOnly
                        ? "Read-only connection"
                        : "Create table"
                    }
                    onClick={onCreateTable}
                  >
                    <Plus size={12} aria-hidden="true" />
                  </Button>
                )}
              </div>
            </div>
            {visibleSchemas.map((group) => {
              const isCollapsed =
                !normalizedFilter && !!collapsedSchemas[group.name];
              return (
                <div key={group.name} className="space-y-0.5">
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    onClick={() => {
                      if (normalizedFilter) return;
                      setCollapsedSchemas((prev) => ({
                        ...prev,
                        [group.name]: !isCollapsed,
                      }));
                    }}
                    className="flex h-7 min-h-0 w-full cursor-pointer items-center justify-start gap-1.5 rounded-md border-0 bg-transparent px-1.5 py-0 text-left text-xs font-medium text-foreground/90 transition-colors hover:bg-zinc-200/50 dark:hover:bg-accent/50"
                  >
                    {isCollapsed ? (
                      <ChevronRight
                        size={13}
                        aria-hidden="true"
                        className="shrink-0 text-muted-foreground"
                      />
                    ) : (
                      <ChevronDown
                        size={13}
                        aria-hidden="true"
                        className="shrink-0 text-muted-foreground"
                      />
                    )}
                    <Folder
                      size={14}
                      aria-hidden="true"
                      className="shrink-0 fill-muted-foreground/50 text-muted-foreground/80"
                    />
                    <span className="truncate">{group.name}</span>
                  </button>
                  {!isCollapsed && (
                    <div className="space-y-0.5 pl-3">
                      {group.items.map((item) => {
                        const name =
                          item.kind === "function"
                            ? item.name
                            : item.summary.name;
                        const entityKey = `${group.name}\0${item.kind}\0${name}`;
                        const active = isEntityActive(
                          activeTab,
                          connection,
                          group.name,
                          item.kind,
                          name,
                        );
                        const expandable = item.kind !== "function";
                        const expanded =
                          expandable && !!expandedEntities[entityKey];
                        const hasTableMenu =
                          item.kind === "table" &&
                          !connection.readOnly &&
                          Boolean(onTableAction);
                        const menuOpen =
                          contextMenu?.kind === item.kind &&
                          contextMenu?.schema === group.name &&
                          contextMenu?.name === name;

                        return (
                          <div key={entityKey} className="relative">
                            <div
                              onContextMenu={(event) => {
                                event.preventDefault();
                                event.stopPropagation();
                                setContextMenu({
                                  kind: item.kind,
                                  schema: group.name,
                                  name,
                                  x: event.clientX,
                                  y: event.clientY,
                                });
                              }}
                              className={cn(
                                "group/row flex items-center rounded-md transition-colors",
                                active
                                  ? "bg-primary font-medium text-primary-foreground"
                                  : menuOpen
                                    ? "bg-zinc-200/80 font-medium text-foreground dark:bg-accent"
                                    : "text-foreground/85 hover:bg-zinc-200/50 dark:hover:bg-accent/50",
                              )}
                            >
                              {expandable && (
                                <button
                                  type="button"
                                  aria-label={`Toggle columns for ${name}`}
                                  aria-expanded={expanded}
                                  onClick={() =>
                                    setExpandedEntities((prev) => ({
                                      ...prev,
                                      [entityKey]: !expanded,
                                    }))
                                  }
                                  className={cn(
                                    "flex h-7 min-h-0 w-5 shrink-0 cursor-pointer items-center justify-center rounded-none rounded-l-md border-0 bg-transparent p-0",
                                    active
                                      ? "text-primary-foreground/80 hover:text-primary-foreground"
                                      : "text-muted-foreground hover:text-foreground",
                                  )}
                                >
                                  {expanded ? (
                                    <ChevronDown size={12} aria-hidden="true" />
                                  ) : (
                                    <ChevronRight
                                      size={12}
                                      aria-hidden="true"
                                    />
                                  )}
                                </button>
                              )}
                              <button
                                type="button"
                                aria-current={active ? "true" : undefined}
                                onClick={() =>
                                  openSchemaObject(
                                    connection,
                                    item.kind,
                                    group.name,
                                    name,
                                  )
                                }
                                className={cn(
                                  "flex h-7 min-h-0 min-w-0 flex-1 cursor-pointer items-center justify-start gap-2 border-0 bg-transparent py-0 pr-2 text-left text-xs text-inherit",
                                  expandable
                                    ? "rounded-none rounded-r-md pl-0.5"
                                    : "rounded-md pl-5",
                                )}
                              >
                                {item.kind === "table" && (
                                  <Grid3x3
                                    size={14}
                                    aria-hidden="true"
                                    className={cn(
                                      "shrink-0",
                                      active
                                        ? "text-primary-foreground"
                                        : "text-amber-500 dark:text-amber-400",
                                    )}
                                  />
                                )}
                                {item.kind === "view" && (
                                  <Grid3x3
                                    size={14}
                                    aria-hidden="true"
                                    className={cn(
                                      "shrink-0",
                                      active
                                        ? "text-primary-foreground"
                                        : "text-sky-500 dark:text-sky-400",
                                    )}
                                  />
                                )}
                                {item.kind === "function" && (
                                  <Sigma
                                    size={14}
                                    aria-hidden="true"
                                    className={cn(
                                      "shrink-0",
                                      active
                                        ? "text-primary-foreground"
                                        : "text-emerald-500 dark:text-emerald-400",
                                    )}
                                  />
                                )}
                                <span className="truncate">{name}</span>
                              </button>
                              {hasTableMenu && (
                                <button
                                  type="button"
                                  aria-label={`Table actions for ${name}`}
                                  aria-haspopup="menu"
                                  aria-expanded={menuOpen}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    if (menuOpen) {
                                      setContextMenu(null);
                                      return;
                                    }
                                    const rect =
                                      event.currentTarget.getBoundingClientRect();
                                    setContextMenu({
                                      kind: item.kind,
                                      schema: group.name,
                                      name,
                                      x: rect.right,
                                      y: rect.bottom + 2,
                                    });
                                  }}
                                  className={cn(
                                    "mr-1 flex size-5 min-h-0 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent p-0 transition-opacity",
                                    active
                                      ? "text-primary-foreground/80 hover:text-primary-foreground"
                                      : "text-muted-foreground hover:text-foreground",
                                    menuOpen
                                      ? "opacity-100"
                                      : "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100",
                                  )}
                                >
                                  <MoreHorizontal size={13} aria-hidden="true" />
                                </button>
                              )}
                            </div>
                            {item.kind !== "function" && expanded && (
                              <ul
                                aria-label={`${name} columns`}
                                className="ml-5 space-y-0.5 border-l border-border/60 py-1 pl-2.5"
                              >
                                {item.summary.columns.length === 0 ? (
                                  <li className="py-0.5 text-[11px] text-muted-foreground/70">
                                    No columns
                                  </li>
                                ) : (
                                  item.summary.columns.map((column) => {
                                    const isPk =
                                      item.summary.primaryKey.includes(column);
                                    return (
                                      <li
                                        key={column}
                                        className="flex items-center justify-between gap-1.5 py-0.5 pr-1.5 font-mono text-[11px] text-muted-foreground"
                                      >
                                        <span className="truncate">
                                          {column}
                                        </span>
                                        {isPk && (
                                          <span
                                            title="Primary key"
                                            className="inline-flex shrink-0 items-center gap-0.5 text-[9px] font-sans font-medium text-amber-500 dark:text-amber-400"
                                          >
                                            <KeyRound
                                              size={10}
                                              aria-hidden="true"
                                            />
                                            PK
                                          </span>
                                        )}
                                      </li>
                                    );
                                  })
                                )}
                              </ul>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        )}
        {connection && !schema && (
          <p className="sidebar-empty">
            {switchingDatabase
              ? "Loading schema…"
              : "Schema not loaded. Refresh to try again."}
          </p>
        )}
        {connection &&
          schema &&
          !normalizedFilter &&
          totalUnfilteredObjects === 0 && (
            <p className="sidebar-empty">
              {connection.engine === "mysql" && !connection.database
                ? "Select a database above to browse objects."
                : "No tables, views, or functions in this database."}
            </p>
          )}
        {!!queries.length && (
          <section aria-label="Saved queries" className="space-y-1">
            <div className="flex items-center gap-2 px-1.5 pt-1 pb-0.5">
              <span className="text-[11px] font-semibold tracking-wider text-foreground uppercase">
                Saved queries
              </span>
              <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] leading-none font-medium tabular-nums text-muted-foreground">
                {queries.length}
              </span>
            </div>
            <div className="space-y-0.5">
              {queries.map((query) => {
                const queryTabId = `query:${query.id}:${connection?.profileId ?? query.connectionId ?? ""}`;
                const queryActive =
                  activeTab?.type === "sql" && activeTab.id === queryTabId;
                return (
                  <button
                    key={query.id}
                    type="button"
                    aria-current={queryActive ? "true" : undefined}
                    onClick={() => openSavedQuery(query, connection)}
                    className={cn(
                      "flex h-7 min-h-0 w-full cursor-pointer items-center justify-start gap-2 rounded-md border-0 px-2 py-0 text-left text-xs transition-colors",
                      queryActive
                        ? "bg-primary font-medium text-primary-foreground"
                        : "bg-transparent text-foreground/85 hover:bg-zinc-200/50 dark:hover:bg-accent/50",
                    )}
                  >
                    <FileCode2
                      size={14}
                      aria-hidden="true"
                      className={cn(
                        "shrink-0",
                        queryActive
                          ? "text-primary-foreground"
                          : "text-muted-foreground",
                      )}
                    />
                    <span className="truncate">{query.title}</span>
                  </button>
                );
              })}
            </div>
          </section>
        )}
        {normalizedFilter && !objectCount && !queries.length && (
          <p className="sidebar-empty">No matching objects.</p>
        )}
      </div>
      <div className="sidebar-footer">
        <span className="truncate">{footerLabel}</span>
      </div>
      {contextMenu && connection && (
        <TableContextMenu
          target={contextMenu}
          readOnly={connection.readOnly}
          onClose={() => setContextMenu(null)}
          onOpen={() =>
            openSchemaObject(
              connection,
              contextMenu.kind,
              contextMenu.schema,
              contextMenu.name,
              { initialView: "data" },
            )
          }
          onOpenNewTab={
            contextMenu.kind !== "function"
              ? () =>
                  openSchemaObject(
                    connection,
                    contextMenu.kind,
                    contextMenu.schema,
                    contextMenu.name,
                    { newTab: true, initialView: "data" },
                  )
              : undefined
          }
          onEditTable={
            contextMenu.kind !== "function"
              ? () =>
                  openSchemaObject(
                    connection,
                    contextMenu.kind,
                    contextMenu.schema,
                    contextMenu.name,
                    { initialView: "structure" },
                  )
              : undefined
          }
          onRenameTable={
            contextMenu.kind === "table" && onTableAction
              ? () =>
                  onTableAction("rename", contextMenu.schema, contextMenu.name)
              : undefined
          }
          onShowCreate={
            contextMenu.kind !== "function" && onShowCreateStatement
              ? () =>
                  onShowCreateStatement(
                    contextMenu.kind as "table" | "view",
                    contextMenu.schema,
                    contextMenu.name,
                  )
              : undefined
          }
          onExport={
            contextMenu.kind !== "function" && onExportTable
              ? (format) =>
                  onExportTable(contextMenu.schema, contextMenu.name, format)
              : undefined
          }
          onTruncateTable={
            contextMenu.kind === "table" && onTableAction
              ? () =>
                  onTableAction(
                    "truncate",
                    contextMenu.schema,
                    contextMenu.name,
                  )
              : undefined
          }
          onDropTable={
            contextMenu.kind === "table" && onTableAction
              ? () =>
                  onTableAction("drop", contextMenu.schema, contextMenu.name)
              : undefined
          }
        />
      )}
    </aside>
  );
}
