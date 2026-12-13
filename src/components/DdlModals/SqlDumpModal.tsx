import { useMemo, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { Download } from "lucide-react";
import {
  ipc,
  type ActiveConnection,
  type SchemaTree,
} from "../../lib/ipc";
import { formatRowsAsSqlInsert } from "../../lib/copy-rows";
import { toast } from "../../state/toast";
import { Modal } from "../ConnectionModal/Modal";
import { errorText } from "../DataGrid/cells";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export function SqlDumpModal({
  connection,
  schemaTree,
  onClose,
}: {
  connection: ActiveConnection;
  schemaTree?: SchemaTree;
  onClose: () => void;
}) {
  const schemas = useMemo(
    () => (schemaTree?.schemas ?? []).map((s) => s.name),
    [schemaTree],
  );
  const [selectedSchema, setSelectedSchema] = useState(schemas[0] ?? "");
  const activeSchemaNode = useMemo(
    () =>
      schemaTree?.schemas.find((s) => s.name === selectedSchema) ??
      schemaTree?.schemas[0],
    [schemaTree, selectedSchema],
  );
  const allTables = useMemo(
    () => (activeSchemaNode?.tables ?? []).map((t) => t.name),
    [activeSchemaNode],
  );
  const [selectedTables, setSelectedTables] = useState<string[]>(allTables);
  const [includeSchema, setIncludeSchema] = useState(true);
  const [includeData, setIncludeData] = useState(true);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  function handleSchemaChange(next: string) {
    setSelectedSchema(next);
    const node = schemaTree?.schemas.find((s) => s.name === next);
    setSelectedTables((node?.tables ?? []).map((t) => t.name));
  }

  async function runDump() {
    if (!activeSchemaNode || selectedTables.length === 0) return;
    setError("");
    setStatus("");
    try {
      const destPath = await save({
        title: "Export SQL Dump",
        defaultPath: `${connection.database ?? activeSchemaNode.name}_dump.sql`,
        filters: [{ name: "SQL Script", extensions: ["sql"] }],
      });
      if (!destPath) return;

      setBusy(true);
      const chunks: string[] = [
        `-- dbtinker SQL Dump`,
        `-- Connection: ${connection.name} (${connection.engine})`,
        `-- Schema: ${activeSchemaNode.name}`,
        `-- Generated: ${new Date().toISOString()}`,
        "",
      ];

      for (let i = 0; i < selectedTables.length; i += 1) {
        const table = selectedTables[i]!;
        setStatus(
          `Dumping ${table} (${i + 1}/${selectedTables.length})…`,
        );
        chunks.push(`-- Table: ${table}`);
        if (includeSchema) {
          const struct = await ipc.getTableStructure(
            connection.connectionId,
            activeSchemaNode.name,
            table,
          );
          if (struct.ddl?.trim()) {
            const ddl = struct.ddl.trim();
            chunks.push(ddl.endsWith(";") ? ddl : `${ddl};`);
          }
        }
        if (includeData) {
          let pageNum = 1;
          const pageSize = 500;
          while (true) {
            const page = await ipc.fetchTablePage(connection.connectionId, {
              schema: activeSchemaNode.name,
              table,
              filters: [],
              sorts: [],
              page: pageNum,
              pageSize,
            });
            if (page.rows.length > 0) {
              chunks.push(
                formatRowsAsSqlInsert(
                  page.columns.map((c) => c.name),
                  page.rows,
                  {
                    tableName: table,
                    schema:
                      connection.engine === "sqlite"
                        ? null
                        : activeSchemaNode.name,
                    engine: connection.engine,
                  },
                ),
              );
            }
            if (page.rows.length < pageSize) break;
            pageNum += 1;
          }
        }
        chunks.push("");
      }

      await ipc.writeTextFile(destPath, chunks.join("\n"));
      toast.success(`Exported SQL dump (${selectedTables.length} tables)`);
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Export SQL Dump"
      onCancel={() => {
        if (!busy) onClose();
      }}
      className="w-[min(520px,92vw)]"
      flushBody
    >
      <div className="flex max-h-[70vh] flex-col gap-3.5 overflow-y-auto px-5 py-4">
        {schemas.length > 1 && (
          <div className="flex items-center gap-2">
            <Label htmlFor="dump-schema-select" className="text-xs">
              Schema
            </Label>
            <Select
              value={activeSchemaNode?.name ?? ""}
              disabled={busy}
              onValueChange={handleSchemaChange}
            >
              <SelectTrigger id="dump-schema-select" className="h-8 w-44 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {schemas.map((s) => (
                  <SelectItem key={s} value={s}>
                    {s}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        <div className="flex items-center gap-4 text-xs">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <Checkbox
              checked={includeSchema}
              disabled={busy}
              onCheckedChange={(v) => setIncludeSchema(Boolean(v))}
            />
            Schema (CREATE TABLE)
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <Checkbox
              checked={includeData}
              disabled={busy}
              onCheckedChange={(v) => setIncludeData(Boolean(v))}
            />
            Data (INSERT INTO)
          </label>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-foreground">
              Tables ({selectedTables.length}/{allTables.length})
            </span>
            <button
              type="button"
              disabled={busy}
              className="border-0 bg-transparent p-0 text-[11px] text-primary hover:underline"
              onClick={() =>
                setSelectedTables(
                  selectedTables.length === allTables.length ? [] : allTables,
                )
              }
            >
              {selectedTables.length === allTables.length
                ? "Deselect all"
                : "Select all"}
            </button>
          </div>
          <div className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-border p-2">
            {allTables.length === 0 ? (
              <p className="m-0 py-2 text-center text-xs text-muted-foreground">
                No tables in this schema.
              </p>
            ) : (
              allTables.map((table) => (
                <label
                  key={table}
                  className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs hover:bg-accent"
                >
                  <Checkbox
                    checked={selectedTables.includes(table)}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      setSelectedTables((prev) =>
                        checked
                          ? Array.from(new Set([...prev, table]))
                          : prev.filter((item) => item !== table),
                      )
                    }
                  />
                  <span className="font-mono">{table}</span>
                </label>
              ))
            )}
          </div>
        </div>

        {status && (
          <p role="status" className="m-0 text-xs text-muted-foreground">
            {status}
          </p>
        )}
        {error && (
          <p role="alert" className="m-0 text-xs text-destructive">
            {error}
          </p>
        )}
      </div>

      <div className="modal-actions flex items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          type="button"
          disabled={
            busy ||
            selectedTables.length === 0 ||
            (!includeSchema && !includeData)
          }
          onClick={() => void runDump()}
        >
          <Download size={13} />
          {busy ? "Exporting…" : "Save SQL Dump…"}
        </Button>
      </div>
    </Modal>
  );
}
