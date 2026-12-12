import { useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import type { CellValue, ColumnInfo } from "../../lib/ipc";
import { cellText, errorText, isNumericCell, parseCellInput } from "./cells";

export function CellEditor({
  value,
  column,
  onSave,
  onCancel,
  onExpandToModal,
}: {
  value: CellValue;
  column: ColumnInfo;
  onSave: (value: CellValue, move?: "next" | "prev") => void;
  onCancel: () => void;
  onExpandToModal?: (draft: string) => void;
}) {
  const initialInput = value.kind === "null" ? "" : cellText(value);
  const [input, setInput] = useState(initialInput);
  const [error, setError] = useState("");
  const settledRef = useRef(false);
  const numeric = isNumericCell(column, value);

  function commit(move?: "next" | "prev"): boolean {
    try {
      const parsed = parseCellInput(input, value, column);
      settledRef.current = true;
      onSave(parsed, move);
      return true;
    } catch (reason) {
      setError(errorText(reason));
      return false;
    }
  }

  function handleCancel() {
    settledRef.current = true;
    onCancel();
  }

  function handleBlur() {
    if (settledRef.current) return;
    if (input === initialInput) {
      handleCancel();
      return;
    }
    commit();
  }

  return (
    <div
      className={`cell-inline-editor ${error ? "has-error" : ""}`}
      onClick={(event) => event.stopPropagation()}
    >
      <input
        autoFocus
        type="text"
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        aria-label={`Edit ${column.name}`}
        aria-invalid={!!error}
        className={`cell-inline-input ${numeric ? "numeric" : ""}`}
        value={input}
        placeholder={value.kind === "null" ? "NULL" : undefined}
        onChange={(event) => {
          setInput(event.target.value);
          if (error) setError("");
        }}
        onBlur={handleBlur}
        onKeyDown={(event) => {
          if (
            (event.metaKey || event.ctrlKey) &&
            event.key.toLowerCase() === "s"
          ) {
            event.preventDefault();
            if (!commit()) event.stopPropagation();
            return;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            handleCancel();
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            commit();
            return;
          }
          if (event.key === "Tab") {
            event.preventDefault();
            event.stopPropagation();
            commit(event.shiftKey ? "prev" : "next");
          }
        }}
      />
      {onExpandToModal && (
        <button
          type="button"
          tabIndex={-1}
          className="cell-inline-expand"
          aria-label={`Open ${column.name} in modal editor`}
          title="Open in modal editor"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            settledRef.current = true;
            onExpandToModal(input);
          }}
        >
          <Maximize2 size={11} aria-hidden="true" />
        </button>
      )}
      {error && (
        <span role="alert" className="cell-inline-error">
          {error}
        </span>
      )}
    </div>
  );
}
