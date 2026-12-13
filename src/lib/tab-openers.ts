import type { ActiveConnection } from "./ipc";
import { useWorkspaceStore } from "../state/workspace";

export function openMonitorTab(connection: ActiveConnection, paneId?: string) {
  useWorkspaceStore.getState().openTab(
    {
      id: `monitor:${connection.profileId}`,
      type: "monitor",
      title: "Server Monitor",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
    },
    paneId,
  );
}

export function openErDiagramTab(
  connection: ActiveConnection,
  schema?: string | null,
  paneId?: string,
) {
  const scope = schema?.trim() || null;
  const id = JSON.stringify([connection.profileId, "er_diagram", scope]);
  useWorkspaceStore.getState().openTab(
    {
      id,
      type: "er_diagram",
      title: scope ? `ER · ${scope}` : "ER Diagram",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
      schema: scope,
    },
    paneId,
  );
}

export function openSchemaDiffTab(
  connection: ActiveConnection,
  paneId?: string,
) {
  useWorkspaceStore.getState().openTab(
    {
      id: `schema-diff:${connection.profileId}`,
      type: "schema_diff",
      title: "Schema Diff",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
    },
    paneId,
  );
}
