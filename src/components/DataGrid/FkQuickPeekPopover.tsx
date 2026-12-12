import { useEffect, useState } from "react";
import {
  ipc,
  type CellValue,
  type ColumnInfo,
  type FilterCondition,
  type ForeignKeyInfo,
  type RowKey,
  type RowRecord,
  type TableTab,
} from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";
import { useStagedEditsStore } from "../../state/staged-edits";
import { Button } from "@/components/ui/button";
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
    if (!values || values.some(needsFullValue)) return;
    const filters = values.map<FilterCondition>((value, index) => ({
      column: foreignKey.referencedColumns[index],
      op: value.kind === "binary" ? "binary_eq" : "eq",
      value: value.kind === "binary" ? value.value.previewHex : cellText(value),
    }));
    const serializedFilters = JSON.stringify(filters);
    const existing = Object.values(useWorkspaceStore.getState().tabs).find(
      (target) =>
        target.type === "table" &&
        target.connectionId === tab.connectionId &&
        target.table === foreignKey.referencedTable &&
        (target.schema ?? null) === (foreignKey.referencedSchema ?? null) &&
        JSON.stringify(target.filters) === serializedFilters &&
        !useStagedEditsStore.getState().pendingCount(target.id),
    );
    useWorkspaceStore.getState().openTab({
      id: existing?.id ?? crypto.randomUUID(),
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
    <Modal title={foreignKey.referencedTable} onCancel={onClose} flushBody>
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
        <p className="text-xs text-muted-foreground">
          <code>
            {foreignKey.columns.join(", ")} →{" "}
            {foreignKey.referencedColumns.join(", ")}
          </code>
        </p>
        {error ? (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        ) : record === undefined ? (
          <p role="status" className="text-xs text-muted-foreground">
            Loading row…
          </p>
        ) : record === null ? (
          <p className="text-xs text-muted-foreground">No matching row.</p>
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
      </div>
      <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
        <Button
          type="button"
          disabled={!values || values.some(needsFullValue)}
          onClick={open}
        >
          Open table filtered
        </Button>
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
    </Modal>
  );
}
