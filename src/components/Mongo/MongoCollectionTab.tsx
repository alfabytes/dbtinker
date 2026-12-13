import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Braces,
  ChevronLeft,
  ChevronRight,
  Copy,
  KeyRound,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Table2,
  Trash2,
} from "lucide-react";
import {
  ipc,
  type MongoCollectionTab as MongoCollectionTabModel,
  type MongoIndexInfo,
} from "../../lib/ipc";
import { REFRESH_SPIN_CLASS, useMinSpin } from "../../lib/useMinSpin";
import { useConnectionsStore } from "../../state/connections";
import { useMongoRefreshStore } from "../../state/mongo-events";
import { toast } from "../../state/toast";
import {
  collectMongoColumns,
  formatBsonValuePreview,
  formatMongoError,
  parseMongoDocumentJson,
  type ParsedMongoDoc,
} from "./mongo-helpers";
import { MongoAggregationBuilder } from "./MongoAggregationBuilder";
import { Modal } from "../ConnectionModal/Modal";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

export function MongoCollectionTab({
  tab,
}: {
  tab: MongoCollectionTabModel;
}) {
  const connection = useConnectionsStore((state) =>
    tab.connectionId ? state.openConnections[tab.connectionId] : undefined,
  );
  const readOnly = Boolean(connection?.readOnly);

  const [view, setView] = useState<"table" | "json" | "indexes" | "aggregate">(
    "json",
  );
  const [filterInput, setFilterInput] = useState("{}");
  const [sortInput, setSortInput] = useState("");
  const [appliedFilter, setAppliedFilter] = useState("{}");
  const [appliedSort, setAppliedSort] = useState("");
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(50);

  const [rawDocs, setRawDocs] = useState<string[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [indexes, setIndexes] = useState<MongoIndexInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Insert / Edit Document modal
  const [docModal, setDocModal] = useState<
    | { mode: "insert"; draft: string }
    | { mode: "edit"; idJson: string; draft: string }
    | null
  >(null);
  const [savingDoc, setSavingDoc] = useState(false);
  const [docModalError, setDocModalError] = useState("");

  const { spinning } = useMinSpin(loading);

  const loadDocuments = useCallback(async () => {
    if (!tab.connectionId) return;
    setLoading(true);
    setError("");
    try {
      const res = await ipc.mongoFindDocuments(tab.connectionId, {
        collection: tab.collection,
        filterJson: appliedFilter.trim() || "{}",
        sortJson: appliedSort.trim() || null,
        skip: page * pageSize,
        limit: pageSize,
      });
      setRawDocs(res.documents);
      setTotalCount(res.totalCount);
      setElapsedMs(res.elapsedMs);
      setSelectedIds([]);
    } catch (err) {
      setError(formatMongoError(err));
    } finally {
      setLoading(false);
    }
  }, [tab.connectionId, tab.collection, appliedFilter, appliedSort, page, pageSize]);

  const loadIndexes = useCallback(async () => {
    if (!tab.connectionId) return;
    setLoading(true);
    setError("");
    try {
      const list = await ipc.mongoListIndexes(tab.connectionId, tab.collection);
      setIndexes(list);
    } catch (err) {
      setError(formatMongoError(err));
    } finally {
      setLoading(false);
    }
  }, [tab.connectionId, tab.collection]);

  useEffect(() => {
    if (view === "indexes") {
      void loadIndexes();
    } else if (view !== "aggregate") {
      void loadDocuments();
    }
  }, [view, loadDocuments, loadIndexes]);

  const parsedDocs = useMemo<ParsedMongoDoc[]>(
    () => rawDocs.map(parseMongoDocumentJson),
    [rawDocs],
  );
  const columns = useMemo(() => collectMongoColumns(parsedDocs), [parsedDocs]);

  function applyQuery(event?: React.FormEvent) {
    event?.preventDefault();
    setPage(0);
    setAppliedFilter(filterInput);
    setAppliedSort(sortInput);
  }

  async function saveDocumentModal(event: React.FormEvent) {
    event.preventDefault();
    if (!docModal || !tab.connectionId || readOnly) return;
    setDocModalError("");
    try {
      const parsed = JSON.parse(docModal.draft);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        setDocModalError("Document must be a JSON object.");
        return;
      }
    } catch (err) {
      setDocModalError(
        `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }

    setSavingDoc(true);
    try {
      if (docModal.mode === "insert") {
        await ipc.mongoInsertDocument(
          tab.connectionId,
          tab.collection,
          docModal.draft,
        );
        toast.success("Document inserted");
      } else {
        await ipc.mongoReplaceDocument(
          tab.connectionId,
          tab.collection,
          docModal.idJson,
          docModal.draft,
        );
        toast.success("Document updated");
      }
      setDocModal(null);
      useMongoRefreshStore.getState().bump(tab.connectionId);
      await loadDocuments();
    } catch (err) {
      setDocModalError(formatMongoError(err));
    } finally {
      setSavingDoc(false);
    }
  }

  async function deleteDocumentIds(ids: string[]) {
    if (!tab.connectionId || readOnly || ids.length === 0) return;
    if (
      !window.confirm(
        `Delete ${ids.length} ${ids.length === 1 ? "document" : "documents"} from "${tab.collection}"?`,
      )
    ) {
      return;
    }
    try {
      const deleted = await ipc.mongoDeleteDocuments(
        tab.connectionId,
        tab.collection,
        ids,
      );
      toast.success(
        `Deleted ${deleted} ${deleted === 1 ? "document" : "documents"}`,
      );
      useMongoRefreshStore.getState().bump(tab.connectionId);
      await loadDocuments();
    } catch (err) {
      toast.error(formatMongoError(err));
    }
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
  const selectableIds = parsedDocs
    .map((d) => d.idJson)
    .filter((id): id is string => id !== null);
  const allSelected =
    selectableIds.length > 0 && selectedIds.length === selectableIds.length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Query Filter Bar */}
      <form
        onSubmit={applyQuery}
        className="flex flex-wrap items-center gap-2 border-b border-border bg-[var(--surface)] px-3 py-2"
      >
        <div className="flex min-w-[200px] flex-1 items-center gap-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">
            Filter
          </span>
          <Input
            aria-label="MongoDB filter JSON"
            value={filterInput}
            onChange={(e) => setFilterInput(e.target.value)}
            placeholder='{ "status": "active" }'
            className="h-7 flex-1 font-mono text-xs"
          />
        </div>
        <div className="flex w-48 items-center gap-1.5">
          <span className="text-[11px] font-medium text-muted-foreground">
            Sort
          </span>
          <Input
            aria-label="MongoDB sort JSON"
            value={sortInput}
            onChange={(e) => setSortInput(e.target.value)}
            placeholder='{ "_id": -1 }'
            className="h-7 flex-1 font-mono text-xs"
          />
        </div>
        <Button type="submit" size="sm" className="h-7 gap-1 px-2.5 text-xs">
          <Search size={12} />
          Find
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-7"
          aria-label="Refresh collection"
          disabled={loading}
          onClick={() =>
            void (view === "indexes" ? loadIndexes() : loadDocuments())
          }
        >
          <RefreshCw
            size={12}
            className={spinning ? REFRESH_SPIN_CLASS : undefined}
          />
        </Button>
        {!readOnly && (
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-7 gap-1 px-2.5 text-xs"
            onClick={() => {
              setDocModalError("");
              setDocModal({ mode: "insert", draft: "{\n  \n}" });
            }}
          >
            <Plus size={12} />
            Insert Document
          </Button>
        )}
        {selectedIds.length > 0 && !readOnly && (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            className="h-7 gap-1 px-2.5 text-xs"
            onClick={() => void deleteDocumentIds(selectedIds)}
          >
            <Trash2 size={12} />
            Delete ({selectedIds.length})
          </Button>
        )}
      </form>

      {/* View Switcher & Stats */}
      <div className="flex items-center justify-between gap-2 border-b border-border bg-[var(--surface)]/60 px-3 py-1.5">
        <div className="flex items-center gap-1">
          <Button
            type="button"
            size="sm"
            variant={view === "json" ? "default" : "secondary"}
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={() => setView("json")}
          >
            <Braces size={11} />
            JSON
          </Button>
          <Button
            type="button"
            size="sm"
            variant={view === "table" ? "default" : "secondary"}
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={() => setView("table")}
          >
            <Table2 size={11} />
            Table
          </Button>
          <Button
            type="button"
            size="sm"
            variant={view === "indexes" ? "default" : "secondary"}
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={() => setView("indexes")}
          >
            <KeyRound size={11} />
            Indexes
          </Button>
          <Button
            type="button"
            size="sm"
            variant={view === "aggregate" ? "default" : "secondary"}
            className="h-6 gap-1 px-2 text-[11px]"
            onClick={() => setView("aggregate")}
          >
            <Layers size={11} />
            Aggregate
          </Button>
        </div>

        <span className="text-[11px] tabular-nums text-muted-foreground">
          {view === "indexes"
            ? `${indexes.length} ${indexes.length === 1 ? "index" : "indexes"}`
            : view === "aggregate"
              ? `Aggregation pipeline · ${tab.collection}`
              : `${totalCount.toLocaleString()} documents · ${elapsedMs}ms`}
        </span>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {view === "aggregate" ? (
          <MongoAggregationBuilder
            connectionId={tab.connectionId}
            collection={tab.collection}
          />
        ) : error ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
          >
            {error}
          </div>
        ) : loading && rawDocs.length === 0 && indexes.length === 0 ? (
          <p className="text-xs text-muted-foreground">Loading…</p>
        ) : view === "indexes" ? (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-[var(--surface-elevated)] text-[11px] text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Name</th>
                  <th className="px-3 py-2 font-medium">Keys</th>
                  <th className="px-3 py-2 font-medium">Options</th>
                </tr>
              </thead>
              <tbody>
                {indexes.map((idx) => (
                  <tr
                    key={idx.name}
                    className="border-b border-border last:border-b-0"
                  >
                    <td className="px-3 py-2 font-mono font-medium">
                      {idx.name}
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">
                      {idx.keysJson}
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        {idx.unique && (
                          <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] text-primary">
                            unique
                          </span>
                        )}
                        {idx.sparse && (
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                            sparse
                          </span>
                        )}
                        {!idx.unique && !idx.sparse && (
                          <span className="text-[11px] text-muted-foreground">
                            —
                          </span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : parsedDocs.length === 0 ? (
          <p className="py-6 text-center text-xs text-muted-foreground">
            No documents match this query.
          </p>
        ) : view === "json" ? (
          <div className="space-y-2.5">
            {parsedDocs.map((doc, idx) => (
              <div
                key={doc.idJson ?? idx}
                className="rounded-md border border-border bg-card"
              >
                <div className="flex items-center justify-between gap-2 border-b border-border bg-[var(--surface-elevated)] px-3 py-1.5">
                  <div className="flex min-w-0 items-center gap-2">
                    {doc.idJson && !readOnly && (
                      <Checkbox
                        aria-label={`Select document ${doc.idDisplay}`}
                        checked={selectedIds.includes(doc.idJson)}
                        onCheckedChange={(checked) => {
                          setSelectedIds((prev) =>
                            checked
                              ? Array.from(new Set([...prev, doc.idJson!]))
                              : prev.filter((item) => item !== doc.idJson),
                          );
                        }}
                      />
                    )}
                    <span className="truncate font-mono text-[11px] font-medium text-foreground">
                      _id: {doc.idDisplay}
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-6 text-muted-foreground"
                      title="Copy JSON"
                      onClick={() => {
                        void navigator.clipboard?.writeText(doc.rawJson);
                        toast.success("Document copied");
                      }}
                    >
                      <Copy size={12} />
                    </Button>
                    {!readOnly && doc.idJson && (
                      <>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-6 text-muted-foreground"
                          title="Edit document"
                          aria-label={`Edit document ${doc.idDisplay}`}
                          onClick={() => {
                            setDocModalError("");
                            setDocModal({
                              mode: "edit",
                              idJson: doc.idJson!,
                              draft: doc.rawJson,
                            });
                          }}
                        >
                          <Pencil size={12} />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          className="size-6 text-muted-foreground hover:text-destructive"
                          title="Delete document"
                          aria-label={`Delete document ${doc.idDisplay}`}
                          onClick={() => void deleteDocumentIds([doc.idJson!])}
                        >
                          <Trash2 size={12} />
                        </Button>
                      </>
                    )}
                  </div>
                </div>
                <pre className="m-0 overflow-x-auto p-3 font-mono text-xs leading-relaxed text-foreground">
                  {doc.rawJson}
                </pre>
              </div>
            ))}
          </div>
        ) : (
          <div className="overflow-x-auto rounded-md border border-border">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-border bg-[var(--surface-elevated)] text-[11px] text-muted-foreground">
                  <th className="w-8 px-2.5 py-2">
                    <Checkbox
                      aria-label="Select all documents"
                      checked={allSelected}
                      disabled={readOnly || selectableIds.length === 0}
                      onCheckedChange={(checked) =>
                        setSelectedIds(checked ? selectableIds : [])
                      }
                    />
                  </th>
                  {columns.map((col) => (
                    <th
                      key={col}
                      className="px-2.5 py-2 font-mono font-medium whitespace-nowrap"
                    >
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {parsedDocs.map((doc, idx) => (
                  <tr
                    key={doc.idJson ?? idx}
                    className="border-b border-border last:border-b-0 hover:bg-muted/40"
                    onDoubleClick={() => {
                      if (!readOnly && doc.idJson) {
                        setDocModalError("");
                        setDocModal({
                          mode: "edit",
                          idJson: doc.idJson,
                          draft: doc.rawJson,
                        });
                      }
                    }}
                  >
                    <td className="px-2.5 py-1.5">
                      {doc.idJson && (
                        <Checkbox
                          aria-label={`Select row ${idx + 1}`}
                          checked={selectedIds.includes(doc.idJson)}
                          disabled={readOnly}
                          onCheckedChange={(checked) => {
                            setSelectedIds((prev) =>
                              checked
                                ? Array.from(new Set([...prev, doc.idJson!]))
                                : prev.filter((item) => item !== doc.idJson),
                            );
                          }}
                        />
                      )}
                    </td>
                    {columns.map((col) => {
                      const val = doc.parsed[col];
                      const preview = formatBsonValuePreview(val);
                      return (
                        <td
                          key={col}
                          className="max-w-[240px] truncate px-2.5 py-1.5 font-mono text-[11px]"
                          title={preview}
                        >
                          {val === undefined ? (
                            <span className="text-muted-foreground/50">—</span>
                          ) : val === null ? (
                            <span className="italic text-muted-foreground">
                              null
                            </span>
                          ) : (
                            preview
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Pagination Bar */}
      {view !== "indexes" && (
        <div className="flex items-center justify-between gap-2 border-t border-border bg-[var(--surface)] px-3 py-1.5 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground">Page size</span>
            <Select
              value={String(pageSize)}
              onValueChange={(val) => {
                setPage(0);
                setPageSize(Number(val));
              }}
            >
              <SelectTrigger className="h-6 w-16 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="25">25</SelectItem>
                <SelectItem value="50">50</SelectItem>
                <SelectItem value="100">100</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-2">
            <span className="tabular-nums text-muted-foreground">
              Page {page + 1} of {totalPages}
            </span>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="size-6"
              aria-label="Previous page"
              disabled={page <= 0 || loading}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              <ChevronLeft size={12} />
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="size-6"
              aria-label="Next page"
              disabled={page + 1 >= totalPages || loading}
              onClick={() => setPage((p) => p + 1)}
            >
              <ChevronRight size={12} />
            </Button>
          </div>
        </div>
      )}

      {docModal && (
        <Modal
          title={
            docModal.mode === "insert"
              ? `Insert Document into ${tab.collection}`
              : `Edit Document in ${tab.collection}`
          }
          onCancel={() => {
            if (!savingDoc) setDocModal(null);
          }}
          className="w-[min(600px,92vw)]"
          flushBody
        >
          <form
            onSubmit={(e) => void saveDocumentModal(e)}
            className="flex flex-col"
          >
            <div className="space-y-2.5 px-5 py-4">
              <Label htmlFor="mongo-doc-editor">
                Document JSON (Extended JSON supported)
              </Label>
              <Textarea
                id="mongo-doc-editor"
                autoFocus
                rows={12}
                className="font-mono text-xs leading-relaxed"
                value={docModal.draft}
                onChange={(e) =>
                  setDocModal({ ...docModal, draft: e.target.value })
                }
              />
              {docModalError && (
                <p role="alert" className="text-xs text-destructive">
                  {docModalError}
                </p>
              )}
            </div>
            <div className="modal-actions flex items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
              <Button
                type="button"
                variant="outline"
                disabled={savingDoc}
                onClick={() => setDocModal(null)}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={savingDoc}>
                {savingDoc
                  ? "Saving…"
                  : docModal.mode === "insert"
                    ? "Insert"
                    : "Save"}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
