import { useState } from "react";
import type { CellValue, ColumnInfo } from "../../lib/ipc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cellText, errorText, parseCellInput } from "./cells";

export function CellEditor({
  value,
  column,
  onSave,
  onCancel,
}: {
  value: CellValue;
  column: ColumnInfo;
  onSave: (value: CellValue) => void;
  onCancel: () => void;
}) {
  const [input, setInput] = useState(
    value.kind === "null" ? "" : cellText(value),
  );
  const [error, setError] = useState("");
  const multiline =
    value.kind === "json" || input.includes("\n") || input.length > 200;

  function save() {
    try {
      onSave(parseCellInput(input, value, column));
      return true;
    } catch (reason) {
      setError(errorText(reason));
      return false;
    }
  }

  const props = {
    autoFocus: true,
    "aria-label": `Edit ${column.name}`,
    value: input,
    onChange: (
      event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
    ) => setInput(event.target.value),
    onKeyDown: (event: React.KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (!save()) event.stopPropagation();
      }
      if (event.key === "Escape") {
        event.stopPropagation();
        onCancel();
      }
      if (
        event.key === "Enter" &&
        (!multiline || event.ctrlKey || event.metaKey)
      ) {
        event.preventDefault();
        event.stopPropagation();
        save();
      }
      if (event.key === "Tab") {
        event.preventDefault();
        save();
      }
    },
  };

  return (
    <div className="cell-editor" onClick={(event) => event.stopPropagation()}>
      {multiline ? (
        <Textarea {...props} className="min-h-16 text-xs" />
      ) : (
        <Input {...props} className="h-7 min-h-7 text-xs" />
      )}
      <div className="flex items-center gap-1">
        <Button type="button" size="xs" onClick={save}>
          Save
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={!column.nullable}
          onClick={() => onSave({ kind: "null" })}
        >
          Set NULL
        </Button>
        <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {error && (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      )}
    </div>
  );
}
