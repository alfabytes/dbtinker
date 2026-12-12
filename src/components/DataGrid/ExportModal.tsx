import { useEffect, useId, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  ipc,
  type ExportFormat,
  type ExportScope,
  type TablePageRequest,
} from "../../lib/ipc";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Modal } from "../ConnectionModal/Modal";
import { toast } from "../../state/toast";
import { errorText } from "./cells";

export function ExportModal({
  connectionId,
  request,
  initialFormat = "csv",
  initialScope = "current_page",
  onClose,
}: {
  connectionId: string;
  request: TablePageRequest;
  initialFormat?: ExportFormat;
  initialScope?: ExportScope;
  onClose: () => void;
}) {
  const idPrefix = useId();
  const [format, setFormat] = useState<ExportFormat>(initialFormat);
  const [scope, setScope] = useState<ExportScope>(initialScope);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState(0);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const exportId = useRef<string | null>(null);
  const alive = useRef(true);
  const choosing = useRef(false);
  const cancelled = useRef(false);
  const unlisten = useRef<(() => void) | null>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      cancelled.current = true;
      unlisten.current?.();
      unlisten.current = null;
      if (exportId.current)
        void ipc.cancelExport(exportId.current).catch(() => {});
    };
  }, []);
  async function start() {
    if (choosing.current || exportId.current) return;
    choosing.current = true;
    cancelled.current = false;
    setBusy(true);
    setError("");
    setStatus("");
    setRows(0);
    try {
      const extension = format === "sql_insert" ? "sql" : format;
      const destPath = await save({
        title: "Export table",
        defaultPath: `${request.table}.${extension}`,
        filters: [
          {
            name: format === "sql_insert" ? "SQL" : format.toUpperCase(),
            extensions: [extension],
          },
        ],
      });
      if (!destPath || !alive.current || cancelled.current) return;
      const id = crypto.randomUUID();
      const cleanup = await ipc.onExportProgress((progress) => {
        if (alive.current && progress.exportId === exportId.current)
          setRows(progress.rowsExported);
      });
      if (!alive.current || cancelled.current) {
        cleanup();
        return;
      }
      unlisten.current = cleanup;
      exportId.current = id;
      const result = await ipc.exportTable(connectionId, id, {
        ...request,
        format,
        scope,
        destPath,
      });
      if (alive.current) {
        setRows(result.rowsExported);
        setStatus(`Saved to ${result.destPath}`);
        toast.success(
          `Exported ${result.rowsExported.toLocaleString()} rows`,
        );
      }
    } catch (reason) {
      if (alive.current) {
        if ((reason as { kind?: string })?.kind === "queryCancelled")
          setStatus("Export cancelled.");
        else setError(errorText(reason));
      }
    } finally {
      unlisten.current?.();
      unlisten.current = null;
      exportId.current = null;
      choosing.current = false;
      if (alive.current) setBusy(false);
    }
  }
  async function cancel() {
    cancelled.current = true;
    if (!exportId.current) return;
    try {
      await ipc.cancelExport(exportId.current);
    } catch (reason) {
      if (alive.current) setError(errorText(reason));
    }
  }
  return (
    <Modal
      title="Export table"
      onCancel={() => {
        if (busy) void cancel();
        else onClose();
      }}
      flushBody
    >
      <div className="space-y-3 px-5 py-4">
        <fieldset className="grid grid-cols-2 gap-3" disabled={busy}>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-format`}>Format</Label>
            <Select
              value={format}
              disabled={busy}
              onValueChange={(value) => setFormat(value as ExportFormat)}
            >
              <SelectTrigger id={`${idPrefix}-format`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="csv">CSV</SelectItem>
                <SelectItem value="json">JSON</SelectItem>
                <SelectItem value="sql_insert">SQL INSERT</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-scope`}>Scope</Label>
            <Select
              value={scope}
              disabled={busy}
              onValueChange={(value) => setScope(value as ExportScope)}
            >
              <SelectTrigger id={`${idPrefix}-scope`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="current_page">Current page</SelectItem>
                <SelectItem value="filtered">
                  Current filtered result
                </SelectItem>
                <SelectItem value="full_table">Full table</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </fieldset>
        {(busy || status) && (
          <p role="status" className="text-xs text-muted-foreground">
            {rows} rows exported
          </p>
        )}
        {status && (
          <p role="status" className="text-xs text-foreground">
            {status}
          </p>
        )}
        {error && (
          <p role="alert" className="text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
        {busy ? (
          <Button type="button" variant="outline" onClick={() => void cancel()}>
            Cancel export
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={onClose}>
              Close
            </Button>
            <Button type="button" onClick={() => void start()}>
              Choose destination &amp; export
            </Button>
          </>
        )}
      </div>
    </Modal>
  );
}
