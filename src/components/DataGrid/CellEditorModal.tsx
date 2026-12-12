import { useEffect, useRef, useState } from "react";
import { Check, Copy, WandSparkles } from "lucide-react";
import type { CellValue, ColumnInfo } from "../../lib/ipc";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Modal } from "../ConnectionModal/Modal";
import { toast } from "../../state/toast";
import { cellText, errorText, parseCellInput } from "./cells";

export function CellEditorModal({
  value,
  column,
  initialDraft,
  onSave,
  onSaveAndCommit,
  onCancel,
}: {
  value: CellValue;
  column: ColumnInfo;
  initialDraft?: string;
  onSave: (value: CellValue) => void;
  onSaveAndCommit?: (value: CellValue) => void;
  onCancel: () => void;
}) {
  const [input, setInput] = useState(
    initialDraft ?? (value.kind === "null" ? "" : cellText(value)),
  );
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const isJson =
    value.kind === "json" || /\bjsonb?\b/i.test(column.dataType);

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  function commit(andCommitTable = false): boolean {
    try {
      const parsed = parseCellInput(input, value, column);
      if (andCommitTable && onSaveAndCommit) {
        onSaveAndCommit(parsed);
      } else {
        onSave(parsed);
      }
      return true;
    } catch (reason) {
      setError(errorText(reason));
      return false;
    }
  }

  function formatJson() {
    try {
      const parsed = JSON.parse(input);
      setInput(JSON.stringify(parsed, null, 2));
      setError("");
    } catch (reason) {
      setError(errorText(reason));
    }
  }

  function copyValue() {
    void navigator.clipboard
      .writeText(input)
      .then(() => {
        setCopied(true);
        toast.success("Copied to clipboard");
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

  const byteLen = new TextEncoder().encode(input).length;

  return (
    <Modal
      title={`Edit value · ${column.name}`}
      onCancel={onCancel}
      className="max-w-xl"
      flushBody
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
          <div className="flex items-center gap-1.5">
            <span className="rounded border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[10px] text-foreground">
              {column.dataType}
            </span>
            <span>{column.nullable ? "Nullable" : "NOT NULL"}</span>
          </div>
          <div className="flex items-center gap-2">
            {isJson && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={formatJson}
              >
                <WandSparkles size={11} aria-hidden="true" />
                Format JSON
              </Button>
            )}
            <span className="tabular-nums">
              {input.length} chars · {byteLen} B
            </span>
          </div>
        </div>

        <Textarea
          autoFocus
          aria-label={`Edit ${column.name}`}
          aria-invalid={!!error}
          className="min-h-52 flex-1 font-mono text-xs leading-relaxed"
          placeholder={value.kind === "null" ? "NULL" : undefined}
          value={input}
          onChange={(event) => {
            setInput(event.target.value);
            if (error) setError("");
          }}
          onKeyDown={(event) => {
            if (
              (event.metaKey || event.ctrlKey) &&
              event.key.toLowerCase() === "s"
            ) {
              event.preventDefault();
              event.stopPropagation();
              commit(true);
              return;
            }
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              commit();
            }
          }}
        />

        {error && (
          <div
            role="alert"
            className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {error}
          </div>
        )}
      </div>

      <div className="modal-actions flex shrink-0 items-center justify-between gap-2 border-t border-border bg-muted/30 px-5 py-3">
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!column.nullable}
            onClick={() => onSave({ kind: "null" })}
          >
            Set NULL
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={copyValue}
          >
            {copied ? (
              <>
                <Check size={12} aria-hidden="true" />
                Copied
              </>
            ) : (
              <>
                <Copy size={12} aria-hidden="true" />
                Copy
              </>
            )}
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="button" size="sm" onClick={() => commit()}>
            Save
          </Button>
        </div>
      </div>
    </Modal>
  );
}
