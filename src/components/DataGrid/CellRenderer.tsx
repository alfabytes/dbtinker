import type { CellValue } from "../../lib/ipc";
import {
  formatTemporalDisplay,
  useSettingsStore,
} from "../../state/settings";
import { cellText, isTruncated } from "./cells";

export interface CellRendererProps {
  value: CellValue;
  /** Supply a handler only when the caller can safely resolve the full value. */
  onInspect?: () => void;
}
export function CellRenderer({ value, onInspect }: CellRendererProps) {
  const timestampDisplay = useSettingsStore((s) => s.timestampDisplay);
  const rawText = cellText(value);
  const text =
    value.kind === "temporal"
      ? formatTemporalDisplay(rawText, timestampDisplay)
      : rawText;
  return (
    <span
      className={`cell-value cell-${value.kind}`}
      title={value.kind === "temporal" && text !== rawText ? rawText : undefined}
    >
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
