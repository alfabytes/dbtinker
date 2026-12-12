import { useEffect, useRef, useState } from "react";
import { Check, Code2, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Modal } from "../ConnectionModal/Modal";
import { ipc, type ActiveConnection } from "../../lib/ipc";
import { toast } from "../../state/toast";
import { errorText } from "../DataGrid/cells";

export function CreateStatementModal({
  connection,
  schema,
  name,
  objectKind,
  onOpenInSql,
  onCancel,
}: {
  connection: ActiveConnection;
  schema: string;
  name: string;
  objectKind: "table" | "view";
  onOpenInSql?: (sql: string, title: string) => void;
  onCancel: () => void;
}) {
  const [sql, setSql] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    setSql("");
    const loader =
      objectKind === "view"
        ? ipc
            .getObjectDefinition(
              connection.connectionId,
              "view",
              schema || null,
              name,
            )
            .then((res) => res.definitionSql)
        : ipc
            .getTableStructure(connection.connectionId, schema || null, name)
            .then((res) => res.ddl ?? "");
    void loader
      .then((text) => {
        if (active) setSql(text || "-- No CREATE statement available.");
      })
      .catch((reason) => {
        if (active) setError(errorText(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [connection.connectionId, objectKind, schema, name]);

  function copySql() {
    if (!sql) return;
    void navigator.clipboard
      .writeText(sql)
      .then(() => {
        setCopied(true);
        toast.success("CREATE statement copied to clipboard");
        if (copyTimer.current !== null) {
          window.clearTimeout(copyTimer.current);
        }
        copyTimer.current = window.setTimeout(() => {
          copyTimer.current = null;
          setCopied(false);
        }, 1200);
      })
      .catch((reason) => setError(errorText(reason)));
  }

  return (
    <Modal
      title={`CREATE Statement · ${schema ? `${schema}.${name}` : name}`}
      onCancel={onCancel}
      className="max-w-2xl"
      flushBody
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {loading ? (
          <p role="status" className="text-xs text-muted-foreground">
            Loading CREATE statement…
          </p>
        ) : error ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </div>
        ) : (
          <pre className="ddl-preview overflow-x-auto rounded-md border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground">
            {sql}
          </pre>
        )}
      </div>
      <div className="modal-actions flex shrink-0 items-center justify-between gap-2 border-t border-border bg-muted/30 px-5 py-3">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading || !!error || !sql}
            onClick={copySql}
          >
            {copied ? (
              <>
                <Check size={12} aria-hidden="true" />
                Copied
              </>
            ) : (
              <>
                <Copy size={12} aria-hidden="true" />
                Copy SQL
              </>
            )}
          </Button>
          {onOpenInSql && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={loading || !!error || !sql}
              onClick={() => {
                onOpenInSql(sql, `${name} DDL`);
                onCancel();
              }}
            >
              <Code2 size={13} aria-hidden="true" />
              Open in SQL Tab
            </Button>
          )}
        </div>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>
          Close
        </Button>
      </div>
    </Modal>
  );
}
