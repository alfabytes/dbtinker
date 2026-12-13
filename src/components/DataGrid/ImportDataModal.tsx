import { useMemo, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FileUp, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ipc, type ColumnInfo, type StagedOp } from "../../lib/ipc";
import {
  coerceImportValue,
  parseImportContent,
  type ParsedImportData,
} from "../../lib/import-parser";
import { toast } from "../../state/toast";
import { Modal } from "../ConnectionModal/Modal";
import { errorText } from "./cells";

const SKIP_COLUMN = "__skip__";
const IMPORT_BATCH_SIZE = 500;

export function ImportDataModal({
  connectionId,
  schema,
  table,
  columns,
  onClose,
  onImported,
}: {
  connectionId: string;
  schema?: string | null;
  table: string;
  columns: ColumnInfo[];
  onClose: () => void;
  onImported: () => void;
}) {
  const [format, setFormat] = useState<"csv" | "json">("csv");
  const [sourceLabel, setSourceLabel] = useState("");
  const [rawText, setRawText] = useState("");
  const [parsed, setParsed] = useState<ParsedImportData | null>(null);
  const [mapping, setMapping] = useState<Record<number, string>>({});
  const [parseError, setParseError] = useState("");
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(
    null,
  );
  const [importError, setImportError] = useState("");

  const writableColumns = useMemo(
    () => columns.filter((col) => !col.isGenerated),
    [columns],
  );

  function autoMapHeaders(headers: string[]): Record<number, string> {
    const byLower = new Map(
      writableColumns.map((col) => [col.name.toLowerCase(), col.name]),
    );
    const next: Record<number, string> = {};
    headers.forEach((header, idx) => {
      const matched = byLower.get(header.trim().toLowerCase());
      next[idx] = matched ?? SKIP_COLUMN;
    });
    return next;
  }

  function applyContent(text: string, nextFormat: "csv" | "json") {
    setRawText(text);
    setParseError("");
    setImportError("");
    if (!text.trim()) {
      setParsed(null);
      setMapping({});
      return;
    }
    try {
      const result = parseImportContent(text, nextFormat);
      setParsed(result);
      setMapping(autoMapHeaders(result.headers));
    } catch (err) {
      setParsed(null);
      setMapping({});
      setParseError(err instanceof Error ? err.message : String(err));
    }
  }

  async function chooseFile() {
    try {
      const selected = await openDialog({
        title: `Import CSV or JSON into ${table}`,
        multiple: false,
        filters: [
          { name: "CSV / JSON", extensions: ["csv", "json", "ndjson"] },
          { name: "All Files", extensions: ["*"] },
        ],
      });
      if (!selected || Array.isArray(selected)) return;
      const lower = selected.toLowerCase();
      const detected: "csv" | "json" =
        lower.endsWith(".json") || lower.endsWith(".ndjson") ? "json" : "csv";
      setFormat(detected);
      setSourceLabel(selected.split(/[\\/]/).pop() ?? selected);
      const content = await ipc.readImportFile(selected);
      applyContent(content, detected);
    } catch (err) {
      setParseError(errorText(err));
    }
  }

  const mappedColumnsCount = useMemo(
    () => Object.values(mapping).filter((val) => val && val !== SKIP_COLUMN).length,
    [mapping],
  );

  async function runImport() {
    if (!parsed || parsed.rows.length === 0 || mappedColumnsCount === 0) return;
    setImporting(true);
    setImportError("");
    const colByName = new Map(writableColumns.map((c) => [c.name, c]));
    const ops: StagedOp[] = parsed.rows.map((row) => {
      const values: [string, ReturnType<typeof coerceImportValue>][] = [];
      parsed.headers.forEach((_, idx) => {
        const target = mapping[idx];
        if (!target || target === SKIP_COLUMN) return;
        const col = colByName.get(target);
        if (!col) return;
        values.push([col.name, coerceImportValue(row[idx], col)]);
      });
      return { op: "insert", values };
    });

    let insertedTotal = 0;
    setProgress({ done: 0, total: ops.length });
    try {
      for (let offset = 0; offset < ops.length; offset += IMPORT_BATCH_SIZE) {
        const chunk = ops.slice(offset, offset + IMPORT_BATCH_SIZE);
        const summary = await ipc.commitStagedChanges(
          connectionId,
          schema,
          table,
          chunk,
        );
        insertedTotal += summary.inserted;
        setProgress({
          done: Math.min(ops.length, offset + chunk.length),
          total: ops.length,
        });
      }
      toast.success(
        `Imported ${insertedTotal.toLocaleString()} ${insertedTotal === 1 ? "row" : "rows"} into ${table}`,
      );
      onImported();
      onClose();
    } catch (err) {
      setImportError(
        insertedTotal > 0
          ? `Imported ${insertedTotal} rows before error: ${errorText(err)}`
          : errorText(err),
      );
    } finally {
      setImporting(false);
    }
  }

  const previewRows = parsed ? parsed.rows.slice(0, 5) : [];

  return (
    <Modal
      title={`Import into ${schema ? `${schema}.${table}` : table}`}
      onCancel={() => {
        if (!importing) onClose();
      }}
      className="w-[min(740px,94vw)]"
      flushBody
    >
      <div className="flex max-h-[72vh] flex-col gap-3.5 overflow-y-auto px-5 py-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={importing}
              onClick={() => void chooseFile()}
            >
              <FileUp size={13} />
              Choose CSV / JSON File…
            </Button>
            {sourceLabel && (
              <span className="max-w-[260px] truncate font-mono text-xs text-muted-foreground">
                {sourceLabel}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <Label htmlFor="import-format-select" className="text-xs">
              Format
            </Label>
            <Select
              value={format}
              disabled={importing}
              onValueChange={(next) => {
                const fmt = next as "csv" | "json";
                setFormat(fmt);
                if (rawText.trim()) applyContent(rawText, fmt);
              }}
            >
              <SelectTrigger id="import-format-select" className="h-8 w-28 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="csv">CSV</SelectItem>
                <SelectItem value="json">JSON</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor="import-paste-input" className="text-xs text-muted-foreground">
            Or paste {format.toUpperCase()} content directly
          </Label>
          <Textarea
            id="import-paste-input"
            rows={4}
            disabled={importing}
            placeholder={
              format === "csv"
                ? "name,email\nAlice,alice@example.com"
                : '[{"name": "Alice", "email": "alice@example.com"}]'
            }
            className="font-mono text-xs"
            value={rawText}
            onChange={(e) => {
              setSourceLabel("");
              applyContent(e.target.value, format);
            }}
          />
        </div>

        {parseError && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {parseError}
          </div>
        )}

        {parsed && (
          <>
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-foreground">
                  Column Mapping ({mappedColumnsCount}/{parsed.headers.length}{" "}
                  mapped)
                </span>
                <span className="text-muted-foreground tabular-nums">
                  {parsed.rows.length.toLocaleString()}{" "}
                  {parsed.rows.length === 1 ? "row" : "rows"} ready
                </span>
              </div>
              <div className="grid grid-cols-1 gap-2 rounded-md border border-border bg-muted/20 p-3 sm:grid-cols-2">
                {parsed.headers.map((header, idx) => (
                  <div
                    key={`${header}-${idx}`}
                    className="flex items-center justify-between gap-2 text-xs"
                  >
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-foreground"
                      title={header}
                    >
                      {header}
                    </span>
                    <span className="text-muted-foreground">→</span>
                    <Select
                      value={mapping[idx] ?? SKIP_COLUMN}
                      disabled={importing}
                      onValueChange={(val) =>
                        setMapping((prev) => ({ ...prev, [idx]: val }))
                      }
                    >
                      <SelectTrigger
                        aria-label={`Map ${header}`}
                        className="h-7 w-40 text-xs"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={SKIP_COLUMN}>Skip column</SelectItem>
                        {writableColumns.map((col) => (
                          <SelectItem key={col.name} value={col.name}>
                            {col.name} ({col.dataType})
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ))}
              </div>
            </div>

            {previewRows.length > 0 && (
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground">
                  Preview (first {previewRows.length}{" "}
                  {previewRows.length === 1 ? "row" : "rows"})
                </span>
                <div className="overflow-x-auto rounded-md border border-border">
                  <table className="w-full border-collapse text-left text-[11px]">
                    <thead>
                      <tr className="border-b border-border bg-[var(--surface-elevated)] text-muted-foreground">
                        {parsed.headers.map((h, idx) => (
                          <th key={idx} className="px-2.5 py-1.5 font-mono font-medium">
                            {h}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {previewRows.map((row, rIdx) => (
                        <tr
                          key={rIdx}
                          className="border-b border-border last:border-b-0"
                        >
                          {parsed.headers.map((_, cIdx) => {
                            const val = row[cIdx];
                            const text =
                              val === null || val === undefined
                                ? "NULL"
                                : typeof val === "object"
                                  ? JSON.stringify(val)
                                  : String(val);
                            return (
                              <td
                                key={cIdx}
                                className="max-w-[180px] truncate px-2.5 py-1 font-mono"
                                title={text}
                              >
                                {text}
                              </td>
                            );
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </>
        )}

        {progress && importing && (
          <p role="status" className="text-xs text-muted-foreground tabular-nums">
            Importing {progress.done.toLocaleString()} /{" "}
            {progress.total.toLocaleString()} rows…
          </p>
        )}

        {importError && (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          >
            {importError}
          </div>
        )}
      </div>

      <div className="modal-actions flex items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
        <Button
          type="button"
          variant="outline"
          disabled={importing}
          onClick={onClose}
        >
          Cancel
        </Button>
        <Button
          type="button"
          disabled={
            importing ||
            !parsed ||
            parsed.rows.length === 0 ||
            mappedColumnsCount === 0
          }
          onClick={() => void runImport()}
        >
          <Upload size={13} />
          {importing
            ? "Importing…"
            : parsed
              ? `Import ${parsed.rows.length.toLocaleString()} Rows`
              : "Import"}
        </Button>
      </div>
    </Modal>
  );
}
