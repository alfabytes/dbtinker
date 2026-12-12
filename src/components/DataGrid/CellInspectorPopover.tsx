import { useEffect, useState } from "react";
import type { CellValue } from "../../lib/ipc";
import { Button } from "@/components/ui/button";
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
    <Modal
      title="Cell value"
      onCancel={onClose}
      className="cell-inspector"
      flushBody
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {loading ? (
          <p role="status" className="text-xs text-muted-foreground">
            Loading value…
          </p>
        ) : (
          <pre>{cellText(full)}</pre>
        )}
        {error && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {error}
          </p>
        )}
      </div>
      <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
        <Button
          type="button"
          variant="outline"
          disabled={loading || !!error}
          onClick={() => {
            void navigator.clipboard
              .writeText(cellText(full))
              .catch((reason) => setError(errorText(reason)));
          }}
        >
          Copy value
        </Button>
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
    </Modal>
  );
}
