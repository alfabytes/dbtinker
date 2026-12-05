import type { CellValue } from "../../lib/ipc";
import { cellText, isTruncated } from "./cells";

export interface CellRendererProps {
  value: CellValue;
  /** Supply a handler only when the caller can safely resolve the full value. */
  onInspect?: () => void;
}
export function CellRenderer({ value, onInspect }: CellRendererProps) {
  const text = cellText(value);
  return (
    <span className={`cell-value cell-${value.kind}`}>
      <span className="cell-text">
        {value.kind === "text" && text === "" ? (
          <span className="cell-empty">""</span>
        ) : (
          text
        )}
      </span>
      {isTruncated(value) &&
        (onInspect ? (
          <button
            type="button"
            className="cell-inspect"
            aria-label="Inspect truncated value"
            onClick={(event) => {
              event.stopPropagation();
              onInspect();
            }}
          >
            …
          </button>
        ) : (
          <span title="Full value unavailable">…</span>
        ))}
    </span>
  );
}
