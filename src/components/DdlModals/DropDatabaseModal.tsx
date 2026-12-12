import { useEffect, useId, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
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
import { ipc, type ActiveConnection } from "../../lib/ipc";
import { errorText } from "../DataGrid/cells";

export function DropDatabaseModal({
  connection,
  databases,
  onDropped,
  onCancel,
}: {
  connection: ActiveConnection;
  databases: string[];
  onDropped: (database: string) => Promise<void> | void;
  onCancel: () => void;
}) {
  const idPrefix = useId();
  const droppable = useMemo(
    () =>
      databases.filter((db) =>
        connection.engine === "mysql"
          ? db.toLowerCase() !== (connection.database ?? "").toLowerCase()
          : db !== connection.database,
      ),
    [databases, connection.database, connection.engine],
  );
  const [selected, setSelected] = useState(droppable[0] ?? "");
  const [confirmText, setConfirmText] = useState("");
  const [previewSql, setPreviewSql] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!droppable.includes(selected)) {
      setSelected(droppable[0] ?? "");
      setConfirmText("");
    }
  }, [droppable, selected]);

  useEffect(() => {
    if (!selected) {
      setPreviewSql([]);
      setPreviewError("");
      return;
    }
    let active = true;
    void ipc
      .previewDropDatabase(connection.connectionId, selected)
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
  }, [connection.connectionId, selected]);

  const confirmed = Boolean(selected) && confirmText.trim() === selected;

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!confirmed || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      await ipc.dropDatabase(connection.connectionId, selected);
      await onDropped(selected);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      title="Drop database"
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

          {droppable.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No other databases are available to drop. Switch to a different
              database first if you want to drop{" "}
              <code className="font-mono text-foreground">
                {connection.database ?? "the active database"}
              </code>
              .
            </p>
          ) : (
            <>
              <p className="text-xs text-muted-foreground">
                Dropping a database permanently deletes all of its tables and
                data. The currently active database (
                <code className="font-mono text-foreground">
                  {connection.database ?? "none"}
                </code>
                ) cannot be dropped while connected to it.
              </p>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-db`}>Database to drop</Label>
                <Select
                  value={selected}
                  disabled={submitting}
                  onValueChange={(value) => {
                    setSelected(value);
                    setConfirmText("");
                    setError("");
                  }}
                >
                  <SelectTrigger id={`${idPrefix}-db`} aria-label="Database to drop">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {droppable.map((db) => (
                      <SelectItem key={db} value={db}>
                        {db}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-confirm`}>
                  Type <code className="font-mono">{selected}</code> to confirm
                </Label>
                <Input
                  id={`${idPrefix}-confirm`}
                  disabled={submitting}
                  placeholder={selected}
                  value={confirmText}
                  onChange={(event) => setConfirmText(event.target.value)}
                />
              </div>

              {previewSql.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-[11px] font-medium text-muted-foreground">
                    SQL Preview
                  </p>
                  <pre className="overflow-x-auto rounded-md border border-border bg-muted/40 p-2.5 font-mono text-[11px] text-foreground">
                    {previewSql.map((stmt) => `${stmt};`).join("\n")}
                  </pre>
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
          <Button type="button" variant="outline" disabled={submitting} onClick={onCancel}>
            Cancel
          </Button>
          {droppable.length > 0 && (
            <Button
              type="submit"
              variant="destructive"
              disabled={submitting || !confirmed}
            >
              {submitting ? "Dropping…" : "Drop Database"}
            </Button>
          )}
        </div>
      </form>
    </Modal>
  );
}
