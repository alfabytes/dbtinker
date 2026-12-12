import { useState } from "react";
import {
  FileCode2,
  FunctionSquare,
  RefreshCw,
  Table2,
  PanelsTopLeft,
} from "lucide-react";
import type {
  ActiveConnection,
  ObjectKind,
  SavedQuery,
  SchemaTree,
} from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function openSchemaObject(
  connection: ActiveConnection,
  kind: ObjectKind,
  schema: string,
  name: string,
) {
  const id = JSON.stringify([connection.profileId, kind, schema, name]);
  const base = {
    id,
    title: name,
    profileId: connection.profileId,
    connectionId: connection.connectionId,
    schema,
    disconnected: false,
  };
  useWorkspaceStore
    .getState()
    .openTab(
      kind === "function"
        ? { ...base, type: "definition", kind, name }
        : { ...base, type: "table", table: name, objectKind: kind },
    );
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
export interface SchemaSidebarProps {
  connection?: ActiveConnection;
  schema?: SchemaTree;
  savedQueries: SavedQuery[];
  onRefresh?: () => void;
  onNewConnection?: () => void;
}
export function SchemaSidebar({
  connection,
  schema,
  savedQueries,
  onRefresh,
  onNewConnection,
}: SchemaSidebarProps) {
  const [filter, setFilter] = useState("");
  const matches = (name: string) =>
    name.toLowerCase().includes(filter.toLowerCase());
  const queries = savedQueries.filter(
    (query) =>
      (!query.connectionId ||
        query.connectionId === connection?.profileId ||
        query.connectionId === connection?.connectionId) &&
      matches(query.title),
  );
  let objectCount = 0;
  return (
    <aside className="schema-sidebar" aria-label="Schema browser">
      <div className="sidebar-search">
        <Input
          type="search"
          className="h-7 min-h-7 text-xs"
          aria-label="Filter schema"
          placeholder="Filter objects…"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
      </div>
      <div className="schema-tree">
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
        {schema?.schemas.map((node) => {
          const groups = [
            {
              label: "Tables",
              kind: "table" as const,
              icon: Table2,
              names: node.tables.map((table) => table.name),
            },
            {
              label: "Views",
              kind: "view" as const,
              icon: PanelsTopLeft,
              names: node.views.map((view) => view.name),
            },
            {
              label: "Functions",
              kind: "function" as const,
              icon: FunctionSquare,
              names: node.functions,
            },
          ].map((group) => ({
            ...group,
            names: group.names.filter(
              (name) => matches(name) || matches(node.name),
            ),
          }));
          objectCount += groups.reduce(
            (count, group) => count + group.names.length,
            0,
          );
          if (!groups.some((group) => group.names.length)) return null;
          return (
            <details open key={node.name} className="schema-group">
              <summary>{node.name}</summary>
              {groups
                .filter((group) => group.names.length)
                .map(({ label, kind, icon: Icon, names }) => (
                  <details open key={kind} className="object-group">
                    <summary>
                      {label}
                      <span>{names.length}</span>
                    </summary>
                    {names.map((name) => (
                      <button
                        key={name}
                        onClick={() =>
                          connection &&
                          openSchemaObject(connection, kind, node.name, name)
                        }
                      >
                        <Icon size={14} aria-hidden="true" />
                        <span>{name}</span>
                      </button>
                    ))}
                  </details>
                ))}
            </details>
          );
        })}
        {connection && !schema && (
          <p className="sidebar-empty">
            Schema not loaded. Refresh to try again.
          </p>
        )}
        {!!queries.length && (
          <details open className="schema-group">
            <summary>Saved queries</summary>
            {queries.map((query) => (
              <button
                key={query.id}
                onClick={() => openSavedQuery(query, connection)}
              >
                <FileCode2 size={14} aria-hidden="true" />
                <span>{query.title}</span>
              </button>
            ))}
          </details>
        )}
        {filter && !objectCount && !queries.length && (
          <p className="sidebar-empty">No matching objects.</p>
        )}
      </div>
      <div className="sidebar-footer">
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={!connection}
          onClick={onRefresh}
        >
          <RefreshCw size={13} aria-hidden="true" />
          Refresh
        </Button>
        <span>{connection?.database ?? connection?.engine ?? ""}</span>
      </div>
    </aside>
  );
}
