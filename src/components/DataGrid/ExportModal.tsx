import { useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import {
  ipc,
  type ExportFormat,
  type ExportScope,
  type TablePageRequest,
} from "../../lib/ipc";
import { Modal } from "../ConnectionModal/Modal";
import { errorText } from "./cells";

export function ExportModal({
  connectionId,
  request,
  onClose,
}: {
  connectionId: string;
  request: TablePageRequest;
  onClose: () => void;
}) {
  const [format, setFormat] = useState<ExportFormat>("csv");
  const [scope, setScope] = useState<ExportScope>("current_page");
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
    >
      <fieldset className="form-grid" disabled={busy}>
        <label>
          Format
          <select
            value={format}
            onChange={(event) => setFormat(event.target.value as ExportFormat)}
          >
            <option value="csv">CSV</option>
            <option value="json">JSON</option>
            <option value="sql_insert">SQL INSERT</option>
          </select>
        </label>
        <label>
          Scope
          <select
            value={scope}
            onChange={(event) => setScope(event.target.value as ExportScope)}
          >
            <option value="current_page">Current page</option>
            <option value="filtered">Current filtered result</option>
            <option value="full_table">Full table</option>
          </select>
        </label>
      </fieldset>
      {(busy || status) && <p role="status">{rows} rows exported</p>}
      {status && <p role="status">{status}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="modal-actions">
        {busy ? (
          <button onClick={() => void cancel()}>Cancel export</button>
        ) : (
          <>
            <button onClick={onClose}>Close</button>
            <button className="primary" onClick={() => void start()}>
              Choose destination &amp; export
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}
