import { useEffect, useState } from "react";
import {
  ipc,
  type CellValue,
  type ColumnInfo,
  type ForeignKeyInfo,
  type RowKey,
  type RowRecord,
  type TableTab,
} from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";
import { useStagedEditsStore } from "../../state/staged-edits";
import { Modal } from "../ConnectionModal/Modal";
import { CellRenderer } from "./CellRenderer";
import { cellText, errorText, needsFullValue } from "./cells";

export function FkQuickPeekPopover({
  tab,
  foreignKey,
  columns,
  row,
  pk,
  onClose,
}: {
  tab: TableTab;
  foreignKey: ForeignKeyInfo;
  columns: ColumnInfo[];
  row: CellValue[];
  pk: RowKey;
  onClose: () => void;
}) {
  const [record, setRecord] = useState<RowRecord | null>();
  const [values, setValues] = useState<CellValue[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    async function load() {
      if (!tab.connectionId) throw new Error("Connection unavailable.");
      if (foreignKey.columns.length !== foreignKey.referencedColumns.length)
        throw new Error("Foreign key mapping is incomplete.");
      const resolved = await Promise.all(
        foreignKey.columns.map(async (column) => {
          const value = row[columns.findIndex((info) => info.name === column)];
          if (!value || value.kind === "null")
            throw new Error("Foreign key value unavailable.");
          if (!needsFullValue(value)) return value;
          if (!pk.length)
            throw new Error("Full foreign key value requires a row key.");
          return ipc.fetchTableCellValue(tab.connectionId!, {
            schema: tab.schema,
            table: tab.table,
            column,
            pk,
          });
        }),
      );
      const result = await ipc.peekForeignKey(tab.connectionId, {
        referencedSchema: foreignKey.referencedSchema,
        referencedTable: foreignKey.referencedTable,
        referencedColumns: foreignKey.referencedColumns,
        values: resolved,
      });
      if (active) {
        setValues(resolved);
        setRecord(result);
      }
    }
    void load().catch((reason) => {
      if (active) setError(errorText(reason));
    });
    return () => {
      active = false;
    };
  }, [tab.connectionId, tab.schema, tab.table, foreignKey, columns, row, pk]);
  function open() {
    if (!values) return;
    const targetId = `fk:${JSON.stringify([tab.profileId, foreignKey.referencedSchema, foreignKey.referencedTable, values])}`;
    const filters = values.map((value, index) => ({
      column: foreignKey.referencedColumns[index],
      op: "eq" as const,
      value: cellText(value),
    }));
    const existing = useWorkspaceStore.getState().tabs[targetId];
    const reusable =
      !existing ||
      (existing.type === "table" &&
        existing.connectionId === tab.connectionId &&
        JSON.stringify(existing.filters) === JSON.stringify(filters));
    const id =
      !reusable || useStagedEditsStore.getState().pendingCount(targetId)
        ? crypto.randomUUID()
        : targetId;
    useWorkspaceStore.getState().openTab({
      id,
      title: foreignKey.referencedTable,
      type: "table",
      profileId: tab.profileId,
      connectionId: tab.connectionId,
      schema: foreignKey.referencedSchema,
      table: foreignKey.referencedTable,
      objectKind: "table",
      filters,
    });
    onClose();
  }
  return (
    <Modal title={foreignKey.referencedTable} onCancel={onClose}>
      <p>
        <code>
          {foreignKey.columns.join(", ")} →{" "}
          {foreignKey.referencedColumns.join(", ")}
        </code>
      </p>
      {error ? (
        <p role="alert">{error}</p>
      ) : record === undefined ? (
        <p role="status">Loading row…</p>
      ) : record === null ? (
        <p>No matching row.</p>
      ) : (
        <dl className="fk-record">
          {record.columns.map((column, index) => (
            <div key={column}>
              <dt>{column}</dt>
              <dd>
                <CellRenderer value={record.values[index]} />
              </dd>
            </div>
          ))}
        </dl>
      )}
      <div className="modal-actions">
        <button
          disabled={!values || values.some((value) => value.kind === "binary")}
          onClick={open}
        >
          Open table filtered
        </button>
        <button onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}
