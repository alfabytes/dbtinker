import { useEffect, useState } from "react";
import type { CellValue } from "../../lib/ipc";
import { Modal } from "../ConnectionModal/Modal";
import { cellText, errorText, isTruncated } from "./cells";

export interface CellInspectorPopoverProps {
  value: CellValue;
  /** Table callers use exact rowKeys; SQL callers use fetchBufferedCell. */
  loadFull?: () => Promise<CellValue>;
  onClose: () => void;
}
export function CellInspectorPopover({
  value,
  loadFull,
  onClose,
}: CellInspectorPopoverProps) {
  const [full, setFull] = useState(value);
  const [loading, setLoading] = useState(isTruncated(value) && !!loadFull);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setFull(value);
    setError("");
    setLoading(isTruncated(value) && !!loadFull);
    if (isTruncated(value) && loadFull)
      void loadFull()
        .then((result) => {
          if (active) setFull(result);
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
  }, [value, loadFull]);
  return (
    <Modal title="Cell value" onCancel={onClose} className="cell-inspector">
      {loading ? (
        <p role="status">Loading value…</p>
      ) : (
        <pre>{cellText(full)}</pre>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="modal-actions">
        <button
          disabled={loading || !!error}
          onClick={() => {
            void navigator.clipboard
              .writeText(cellText(full))
              .catch((reason) => setError(errorText(reason)));
          }}
        >
          Copy value
        </button>
        <button onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}
