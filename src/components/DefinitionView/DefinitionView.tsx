import { useEffect, useState } from "react";
import { ipc, type DefinitionTab, type ObjectDefinition } from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";
import { errorText } from "../DataGrid/cells";
export function DefinitionView({ tab }: { tab: DefinitionTab }) {
  const [definition, setDefinition] = useState<ObjectDefinition>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setDefinition(undefined);
    setError("");
    if (tab.connectionId)
      void ipc
        .getObjectDefinition(tab.connectionId, tab.kind, tab.schema, tab.name)
        .then((value) => {
          if (active) setDefinition(value);
        })
        .catch((reason) => {
          if (active) setError(errorText(reason));
        });
    return () => {
      active = false;
    };
  }, [tab.connectionId, tab.kind, tab.schema, tab.name]);
  return (
    <section className="definition-view" aria-label={`${tab.name} definition`}>
      <div className="grid-toolbar">
        <code>{definition?.signature ?? tab.name}</code>
        <span className="bar-spacer" />
        <button
          disabled={!definition}
          onClick={() => {
            if (definition)
              void navigator.clipboard
                .writeText(definition.definitionSql)
                .catch((reason) => setError(errorText(reason)));
          }}
        >
          Copy SQL
        </button>
        <button
          disabled={!definition}
          onClick={() => {
            if (definition)
              useWorkspaceStore
                .getState()
                .openTab({
                  id: crypto.randomUUID(),
                  type: "sql",
                  title: tab.name,
                  profileId: tab.profileId,
                  connectionId: tab.connectionId,
                  disconnected: tab.disconnected,
                  sql: definition.definitionSql,
                });
          }}
        >
          Open in SQL Editor
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {definition ? (
        <pre className="definition-sql">{definition.definitionSql}</pre>
      ) : (
        !error && <p role="status">Loading definition…</p>
      )}
    </section>
  );
}
