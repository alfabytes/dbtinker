import { useEffect, useId, useMemo, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Modal } from "../ConnectionModal/Modal";
import {
  ipc,
  type ActiveConnection,
  type ColumnDef,
  type CreateTableRequest,
  type Engine,
} from "../../lib/ipc";
import { errorText } from "../DataGrid/cells";

interface DraftColumn extends ColumnDef {
  id: string;
}

function defaultIdType(engine: Engine): string {
  switch (engine) {
    case "postgres":
      return "bigint";
    case "mysql":
      return "bigint";
    case "sqlite":
      return "INTEGER";
    case "duckdb":
      return "BIGINT";
    case "redis":
    case "mongo":
      return "bigint";
  }
}

function defaultTextType(engine: Engine): string {
  switch (engine) {
    case "postgres":
      return "text";
    case "mysql":
      return "varchar(255)";
    case "sqlite":
      return "TEXT";
    case "duckdb":
      return "VARCHAR";
    case "redis":
    case "mongo":
      return "text";
  }
}

export function CreateTableModal({
  connection,
  schemas,
  onCreated,
  onCancel,
}: {
  connection: ActiveConnection;
  schemas: string[];
  onCreated: (schema: string | undefined, tableName: string) => Promise<void> | void;
  onCancel: () => void;
}) {
  const idPrefix = useId();
  const defaultSchema =
    connection.engine === "postgres"
      ? schemas.includes("public")
        ? "public"
        : (schemas[0] ?? "public")
      : connection.engine === "mysql"
        ? (connection.database ?? schemas[0] ?? "")
        : schemas.includes("main")
          ? "main"
          : (schemas[0] ?? "main");
  const schemaOptions = useMemo(
    () => Array.from(new Set([...schemas, ...(defaultSchema ? [defaultSchema] : [])])).filter(Boolean),
    [schemas, defaultSchema],
  );

  const [tableName, setTableName] = useState("");
  const [schema, setSchema] = useState(defaultSchema);
  const [columns, setColumns] = useState<DraftColumn[]>(() => [
    {
      id: "col-1",
      name: "id",
      dataType: defaultIdType(connection.engine),
      nullable: false,
      defaultExpr: "",
      isPrimaryKey: true,
      comment: "",
    },
  ]);
  const [previewSql, setPreviewSql] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const trimmedName = tableName.trim();
  const payload = useMemo<CreateTableRequest>(
    () => ({
      schema: schema || null,
      name: trimmedName,
      columns: columns.map(({ id: _id, ...col }) => ({
        ...col,
        name: col.name.trim(),
        dataType: col.dataType.trim(),
        defaultExpr: col.defaultExpr?.trim() || null,
        comment: col.comment?.trim() || null,
      })),
    }),
    [schema, trimmedName, columns],
  );

  const hasValidColumns =
    columns.length > 0 &&
    columns.every((c) => c.name.trim().length > 0 && c.dataType.trim().length > 0);

  useEffect(() => {
    if (!trimmedName || !hasValidColumns) {
      setPreviewSql([]);
      setPreviewError("");
      return;
    }
    let active = true;
    void ipc
      .previewCreateTable(connection.connectionId, payload)
      .then((sql) => {
        if (active) {
          setPreviewSql(sql);
          setPreviewError("");
        }
      })
      .catch((reason) => {
        if (active) {
          setPreviewSql([]);
          setPreviewError(errorText(reason));
        }
      });
    return () => {
      active = false;
    };
  }, [connection.connectionId, payload, trimmedName, hasValidColumns]);

  function updateColumn(id: string, patch: Partial<DraftColumn>) {
    setColumns((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }

  function addColumn() {
    setColumns((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        name: "",
        dataType: defaultTextType(connection.engine),
        nullable: true,
        defaultExpr: "",
        isPrimaryKey: false,
        comment: "",
      },
    ]);
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!trimmedName || !hasValidColumns || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await ipc.createTable(connection.connectionId, payload);
      await onCreated(schema || undefined, trimmedName);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      title="Create table"
      onCancel={() => {
        if (!submitting) onCancel();
      }}
      className="max-w-3xl"
      flushBody
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {(error || previewError) && (
            <div
              role="alert"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error || previewError}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-table`}>Table name</Label>
              <Input
                id={`${idPrefix}-table`}
                autoFocus
                required
                disabled={submitting}
                placeholder="new_table"
                value={tableName}
                onChange={(event) => setTableName(event.target.value)}
              />
            </div>
            {schemaOptions.length > 0 && (
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-schema`}>Schema</Label>
                <Select
                  value={schema}
                  disabled={submitting || schemaOptions.length <= 1}
                  onValueChange={setSchema}
                >
                  <SelectTrigger id={`${idPrefix}-schema`} aria-label="Schema">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {schemaOptions.map((s) => (
                      <SelectItem key={s} value={s}>
                        {s}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-foreground">Columns</span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={submitting}
                onClick={addColumn}
              >
                <Plus size={12} aria-hidden="true" />
                Add column
              </Button>
            </div>
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/40 text-left text-[11px] text-muted-foreground">
                    <th className="px-2.5 py-2 font-medium">Name</th>
                    <th className="px-2.5 py-2 font-medium">Type</th>
                    <th className="px-2.5 py-2 font-medium">Default</th>
                    <th className="px-2 py-2 text-center font-medium">Nullable</th>
                    <th className="px-2 py-2 text-center font-medium">PK</th>
                    <th className="w-8 px-1.5 py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/70">
                  {columns.map((col, idx) => (
                    <tr key={col.id}>
                      <td className="px-2 py-1.5">
                        <Input
                          aria-label={`Column ${idx + 1} name`}
                          className="h-7 min-h-7 text-xs"
                          placeholder="column_name"
                          disabled={submitting}
                          value={col.name}
                          onChange={(e) => updateColumn(col.id, { name: e.target.value })}
                        />
                      </td>
                      <td className="px-2 py-1.5">
                        <Input
                          aria-label={`Column ${idx + 1} type`}
                          className="h-7 min-h-7 font-mono text-xs"
                          placeholder={defaultTextType(connection.engine)}
                          disabled={submitting}
                          value={col.dataType}
                          onChange={(e) => updateColumn(col.id, { dataType: e.target.value })}
                        />
                      </td>
                      <td className="px-2 py-1.5">
                        <Input
                          aria-label={`Column ${idx + 1} default`}
                          className="h-7 min-h-7 font-mono text-xs"
                          placeholder="NULL"
                          disabled={submitting}
                          value={col.defaultExpr ?? ""}
                          onChange={(e) => updateColumn(col.id, { defaultExpr: e.target.value })}
                        />
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <Checkbox
                          aria-label={`Column ${idx + 1} nullable`}
                          checked={col.nullable}
                          disabled={submitting || col.isPrimaryKey}
                          onCheckedChange={(checked) =>
                            updateColumn(col.id, { nullable: checked === true })
                          }
                        />
                      </td>
                      <td className="px-2 py-1.5 text-center">
                        <Checkbox
                          aria-label={`Column ${idx + 1} primary key`}
                          checked={col.isPrimaryKey}
                          disabled={submitting}
                          onCheckedChange={(checked) =>
                            updateColumn(col.id, {
                              isPrimaryKey: checked === true,
                              ...(checked === true ? { nullable: false } : {}),
                            })
                          }
                        />
                      </td>
                      <td className="px-1.5 py-1.5 text-center">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove column ${idx + 1}`}
                          disabled={submitting || columns.length <= 1}
                          onClick={() =>
                            setColumns((prev) => prev.filter((item) => item.id !== col.id))
                          }
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {previewSql.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-muted-foreground">SQL Preview</p>
              <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] text-foreground">
                {previewSql.map((stmt) => `${stmt};`).join("\n")}
              </pre>
            </div>
          )}
        </div>

        <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
          <Button type="button" variant="outline" disabled={submitting} onClick={onCancel}>
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={submitting || !trimmedName || !hasValidColumns || !!previewError}
          >
            {submitting ? "Creating…" : "Create Table"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
