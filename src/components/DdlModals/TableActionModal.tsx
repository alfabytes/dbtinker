import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "../ConnectionModal/Modal";
import { ipc, type ActiveConnection, type TableActionPreview } from "../../lib/ipc";
import { errorText } from "../DataGrid/cells";

export type TableActionKind = "rename" | "truncate" | "drop";

export function TableActionModal({
  connection,
  action,
  schema,
  table,
  onCompleted,
  onCancel,
}: {
  connection: ActiveConnection;
  action: TableActionKind;
  schema?: string | null;
  table: string;
  onCompleted: (newName?: string) => Promise<void> | void;
  onCancel: () => void;
}) {
  const idPrefix = useId();
  const [newName, setNewName] = useState(table);
  const [confirmText, setConfirmText] = useState("");
  const [previewSql, setPreviewSql] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const trimmedNewName = newName.trim();
  const ready =
    action === "rename"
      ? trimmedNewName.length > 0 && trimmedNewName !== table
      : confirmText.trim() === table;

  useEffect(() => {
    if (action === "rename" && (!trimmedNewName || trimmedNewName === table)) {
      setPreviewSql([]);
      setPreviewError("");
      return;
    }
    let active = true;
    const req: TableActionPreview =
      action === "rename"
        ? { action: "rename", schema, oldName: table, newName: trimmedNewName }
        : action === "truncate"
          ? { action: "truncate", schema, table }
          : { action: "drop", schema, table };
    void ipc
      .previewTableAction(connection.connectionId, req)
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
  }, [connection.connectionId, action, schema, table, trimmedNewName]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!ready || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      if (action === "rename") {
        await ipc.renameTable(connection.connectionId, schema, table, trimmedNewName);
        await onCompleted(trimmedNewName);
      } else if (action === "truncate") {
        await ipc.truncateTable(connection.connectionId, schema, table);
        await onCompleted();
      } else {
        await ipc.dropTable(connection.connectionId, schema, table);
        await onCompleted();
      }
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSubmitting(false);
    }
  }

  const title =
    action === "rename"
      ? `Rename table “${table}”`
      : action === "truncate"
        ? `Truncate table “${table}”`
        : `Drop table “${table}”`;
  const submitLabel =
    action === "rename"
      ? submitting
        ? "Renaming…"
        : "Rename Table"
      : action === "truncate"
        ? submitting
          ? "Truncating…"
          : "Truncate Table"
        : submitting
          ? "Dropping…"
          : "Drop Table";

  return (
    <Modal
      title={title}
      onCancel={() => {
        if (!submitting) onCancel();
      }}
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

          {action === "rename" ? (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-new-name`}>New table name</Label>
              <Input
                id={`${idPrefix}-new-name`}
                autoFocus
                required
                disabled={submitting}
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
              />
            </div>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                {action === "truncate"
                  ? "Truncating removes all rows from this table while keeping its columns and indexes."
                  : "Dropping permanently deletes this table and all of its data."}
              </p>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-confirm`}>
                  Type <code className="font-mono">{table}</code> to confirm
                </Label>
                <Input
                  id={`${idPrefix}-confirm`}
                  autoFocus
                  disabled={submitting}
                  placeholder={table}
                  value={confirmText}
                  onChange={(event) => setConfirmText(event.target.value)}
                />
              </div>
            </>
          )}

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
            variant={action === "rename" ? "default" : "destructive"}
            disabled={submitting || !ready || !!previewError}
          >
            {submitLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
