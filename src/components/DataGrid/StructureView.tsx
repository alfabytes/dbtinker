import { useEffect, useState } from "react";
import { ipc, type TableStructure, type TableTab } from "../../lib/ipc";
import { errorText } from "./cells";
export function StructureView({ tab }: { tab: TableTab }) {
  const [structure, setStructure] = useState<TableStructure>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setStructure(undefined);
    setError("");
    if (tab.connectionId)
      void ipc
        .getTableStructure(tab.connectionId, tab.schema, tab.table)
        .then((value) => {
          if (active) setStructure(value);
        })
        .catch((reason) => {
          if (active) setError(errorText(reason));
        });
    return () => {
      active = false;
    };
  }, [tab.connectionId, tab.schema, tab.table]);
  return (
    <div className="structure-view">
      {error && <p role="alert">{error}</p>}
      {!structure ? (
        !error && <p role="status">Loading structure…</p>
      ) : (
        <>
          <h3>Columns</h3>
          <table>
            <thead>
              <tr>
                {["Name", "Type", "Nullable", "Default", "Keys", "Comment"].map(
                  (name) => (
                    <th key={name}>{name}</th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {structure.columns.map((column) => (
                <tr key={column.name}>
                  <th scope="row">{column.name}</th>
                  <td>{column.dataType}</td>
                  <td>{column.nullable ? "Yes" : "No"}</td>
                  <td>
                    <code>{column.defaultExpr ?? "—"}</code>
                  </td>
                  <td>
                    {[
                      column.isPrimaryKey && "PK",
                      column.isForeignKey && "FK",
                      column.isGenerated && "Generated",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </td>
                  <td>{column.comment}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Indexes</h3>
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Columns</th>
                <th>Properties</th>
                <th>Type</th>
              </tr>
            </thead>
            <tbody>
              {structure.indexes.map((index) => (
                <tr key={index.name}>
                  <th scope="row">{index.name}</th>
                  <td>{index.columns.join(", ")}</td>
                  <td>
                    {[index.primary && "Primary", index.unique && "Unique"]
                      .filter(Boolean)
                      .join(" · ")}
                  </td>
                  <td>{index.indexType}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Foreign keys</h3>
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Reference</th>
                <th>On delete</th>
                <th>On update</th>
              </tr>
            </thead>
            <tbody>
              {structure.foreignKeys.map((fk) => (
                <tr key={fk.name}>
                  <th scope="row">{fk.name}</th>
                  <td>
                    {fk.columns.join(", ")} →{" "}
                    {fk.referencedSchema ? `${fk.referencedSchema}.` : ""}
                    {fk.referencedTable} ({fk.referencedColumns.join(", ")})
                  </td>
                  <td>{fk.onDelete}</td>
                  <td>{fk.onUpdate}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Check constraints</h3>
          {structure.checkConstraints.map((check) => (
            <p key={check.name}>
              <strong>{check.name}</strong> <code>{check.expression}</code>
            </p>
          ))}
          <div className="grid-toolbar">
            <h3>DDL</h3>
            <button
              onClick={() => {
                void navigator.clipboard
                  .writeText(structure.ddl)
                  .catch((reason) => setError(errorText(reason)));
              }}
            >
              Copy SQL
            </button>
          </div>
          <pre className="ddl-preview">{structure.ddl}</pre>
        </>
      )}
    </div>
  );
}
