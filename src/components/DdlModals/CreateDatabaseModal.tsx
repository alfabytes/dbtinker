import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "../ConnectionModal/Modal";
import { ipc, type ActiveConnection, type CreateDatabaseRequest } from "../../lib/ipc";
import { errorText } from "../DataGrid/cells";

export function CreateDatabaseModal({
  connection,
  onCreated,
  onCancel,
}: {
  connection: ActiveConnection;
  onCreated: (database: string, switchAfter: boolean) => Promise<void> | void;
  onCancel: () => void;
}) {
  const idPrefix = useId();
  const [name, setName] = useState("");
  const [encoding, setEncoding] = useState("");
  const [charset, setCharset] = useState("");
  const [collation, setCollation] = useState("");
  const [switchAfter, setSwitchAfter] = useState(true);
  const [previewSql, setPreviewSql] = useState<string[]>([]);
  const [previewError, setPreviewError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const trimmedName = name.trim();

  useEffect(() => {
    if (!trimmedName) {
      setPreviewSql([]);
      setPreviewError("");
      return;
    }
    let active = true;
    const req: CreateDatabaseRequest = {
      name: trimmedName,
      encoding: connection.engine === "postgres" ? encoding.trim() || null : null,
      charset: connection.engine === "mysql" ? charset.trim() || null : null,
      collation: connection.engine === "mysql" ? collation.trim() || null : null,
    };
    void ipc
      .previewCreateDatabase(connection.connectionId, req)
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
  }, [connection.connectionId, connection.engine, trimmedName, encoding, charset, collation]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!trimmedName || submitting) return;
    setSubmitting(true);
    setError("");
    const req: CreateDatabaseRequest = {
      name: trimmedName,
      encoding: connection.engine === "postgres" ? encoding.trim() || null : null,
      charset: connection.engine === "mysql" ? charset.trim() || null : null,
      collation: connection.engine === "mysql" ? collation.trim() || null : null,
    };
    try {
      await ipc.createDatabase(connection.connectionId, req);
      await onCreated(trimmedName, switchAfter);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal
      title="Create database"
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

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-name`}>Database name</Label>
            <Input
              id={`${idPrefix}-name`}
              autoFocus
              required
              disabled={submitting}
              placeholder="my_database"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          {connection.engine === "postgres" && (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-encoding`}>Encoding (optional)</Label>
              <Input
                id={`${idPrefix}-encoding`}
                disabled={submitting}
                placeholder="UTF8"
                value={encoding}
                onChange={(event) => setEncoding(event.target.value)}
              />
            </div>
          )}

          {connection.engine === "mysql" && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-charset`}>Charset (optional)</Label>
                <Input
                  id={`${idPrefix}-charset`}
                  disabled={submitting}
                  placeholder="utf8mb4"
                  value={charset}
                  onChange={(event) => setCharset(event.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-collation`}>Collation (optional)</Label>
                <Input
                  id={`${idPrefix}-collation`}
                  disabled={submitting}
                  placeholder="utf8mb4_unicode_ci"
                  value={collation}
                  onChange={(event) => setCollation(event.target.value)}
                />
              </div>
            </div>
          )}

          <div className="flex items-center gap-2">
            <Checkbox
              id={`${idPrefix}-switch`}
              checked={switchAfter}
              disabled={submitting}
              onCheckedChange={(checked) => setSwitchAfter(checked === true)}
            />
            <Label htmlFor={`${idPrefix}-switch`} className="font-normal">
              Switch to new database after creating
            </Label>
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
            disabled={submitting || !trimmedName || !!previewError}
          >
            {submitting ? "Creating…" : "Create Database"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
