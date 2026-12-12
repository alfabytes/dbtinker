import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  KeyRound,
  Link2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  ipc,
  type ColumnDef,
  type ColumnInfo,
  type TableDdlOp,
  type TableStructure,
  type TableTab,
} from "../../lib/ipc";
import { useConnectionsStore } from "../../state/connections";
import { useStagedEditsStore } from "../../state/staged-edits";
import { toast } from "../../state/toast";
import { Modal } from "../ConnectionModal/Modal";
import { errorText } from "./cells";
import { REFRESH_SPIN_CLASS, useMinSpin } from "../../lib/useMinSpin";

type StructureSection = "columns" | "indexes" | "relations" | "constraints" | "ddl";

interface AddedColumnDraft {
  id: string;
  column: ColumnDef;
}

interface AddedIndexDraft {
  id: string;
  name: string;
  columns: string;
  unique: boolean;
}

interface AddedForeignKeyDraft {
  id: string;
  name: string;
  columns: string;
  referencedTarget: string; // "schema\0table" or "\0table"
  referencedColumns: string;
  onDelete: string;
  onUpdate: string;
}

const FK_ACTIONS = [
  "NO ACTION",
  "RESTRICT",
  "CASCADE",
  "SET NULL",
  "SET DEFAULT",
] as const;

function columnInfoToDef(col: ColumnInfo): ColumnDef {
  return {
    name: col.name,
    dataType: col.dataType,
    nullable: col.nullable,
    defaultExpr: col.defaultExpr ?? null,
    isPrimaryKey: col.isPrimaryKey,
    comment: col.comment ?? null,
    extra: col.extra ?? null,
  };
}

function normOpt(v: string | null | undefined): string {
  return (v ?? "").trim();
}

function isColumnModified(orig: ColumnInfo, draft: ColumnDef): boolean {
  return (
    orig.name !== draft.name.trim() ||
    orig.dataType.trim() !== draft.dataType.trim() ||
    orig.nullable !== draft.nullable ||
    normOpt(orig.defaultExpr) !== normOpt(draft.defaultExpr) ||
    normOpt(orig.comment) !== normOpt(draft.comment)
  );
}

function parseColumnList(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function StructureView({
  tab,
  onDirtyChange,
}: {
  tab: TableTab;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const connection = useConnectionsStore((state) =>
    tab.connectionId ? state.openConnections[tab.connectionId] : undefined,
  );
  const schemaTree = useConnectionsStore((state) =>
    tab.connectionId ? state.schemaCache[tab.connectionId] : undefined,
  );

  const [structure, setStructure] = useState<TableStructure>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [section, setSection] = useState<StructureSection>("columns");
  const [columnFilter, setColumnFilter] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const { spinning: minSpinning, trigger: triggerRefreshSpin } =
    useMinSpin(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const busyRef = useRef(false);
  const previewingRef = useRef(false);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);

  // Staged schema edit state
  const [addedColumns, setAddedColumns] = useState<AddedColumnDraft[]>([]);
  const [editedColumns, setEditedColumns] = useState<Record<string, ColumnDef>>({});
  const [droppedColumns, setDroppedColumns] = useState<string[]>([]);
  const [addedIndexes, setAddedIndexes] = useState<AddedIndexDraft[]>([]);
  const [droppedIndexes, setDroppedIndexes] = useState<string[]>([]);
  const [addedForeignKeys, setAddedForeignKeys] = useState<AddedForeignKeyDraft[]>([]);
  const [droppedForeignKeys, setDroppedForeignKeys] = useState<string[]>([]);

  const [previewSql, setPreviewSql] = useState<string[] | null>(null);
  const [applying, setApplying] = useState(false);

  const editable = Boolean(
    connection &&
      !connection.readOnly &&
      tab.objectKind !== "view" &&
      structure?.kind !== "view",
  );
  const isSqlite = connection?.engine === "sqlite";

  function clearDrafts() {
    generationRef.current++;
    setAddedColumns([]);
    setEditedColumns({});
    setDroppedColumns([]);
    setAddedIndexes([]);
    setDroppedIndexes([]);
    setAddedForeignKeys([]);
    setDroppedForeignKeys([]);
    setPreviewSql(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current++;
      clearTimeout(copyTimer.current);
    };
  }, []);

  useEffect(() => {
    setStructure(undefined);
    setColumnFilter("");
    setCopied(false);
    clearTimeout(copyTimer.current);
    clearDrafts();
  }, [tab.connectionId, tab.schema, tab.table]);

  useEffect(() => {
    let active = true;
    setError("");
    if (!tab.connectionId) {
      setStructure(undefined);
      setLoading(false);
      return;
    }
    setLoading(true);
    void ipc
      .getTableStructure(tab.connectionId, tab.schema, tab.table)
      .then((value) => {
        if (active) setStructure(value);
      })
      .catch((reason) => {
        if (active) {
          const message = errorText(reason);
          setError(message);
          toast.error(message);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tab.connectionId, tab.schema, tab.table, refreshTick]);

  const referenceTableOptions = useMemo(() => {
    const options: Array<{ value: string; label: string; schema: string; table: string }> = [];
    for (const node of schemaTree?.schemas ?? []) {
      for (const tbl of node.tables) {
        options.push({
          value: `${node.name}\0${tbl.name}`,
          label: `${node.name}.${tbl.name}`,
          schema: node.name,
          table: tbl.name,
        });
      }
    }
    return options;
  }, [schemaTree]);

  const { pendingOps, hasIncompleteDrafts, totalPendingDrafts } = useMemo(() => {
    if (!structure) {
      return {
        pendingOps: [] as TableDdlOp[],
        hasIncompleteDrafts: false,
        totalPendingDrafts: 0,
      };
    }
    const ops: TableDdlOp[] = [];
    let incompleteCount = 0;

    for (const fkName of droppedForeignKeys) {
      ops.push({ op: "drop_foreign_key", name: fkName });
    }
    for (const idxName of droppedIndexes) {
      ops.push({ op: "drop_index", name: idxName });
    }
    for (const colName of droppedColumns) {
      ops.push({ op: "drop_column", name: colName });
    }
    for (const orig of structure.columns) {
      if (droppedColumns.includes(orig.name)) continue;
      const draft = editedColumns[orig.name];
      if (!draft || !isColumnModified(orig, draft)) continue;
      if (!draft.name.trim() || !draft.dataType.trim()) {
        incompleteCount++;
        continue;
      }
      ops.push({
        op: "alter_column",
        oldName: orig.name,
        original: columnInfoToDef(orig),
        column: {
          ...draft,
          name: draft.name.trim(),
          dataType: draft.dataType.trim(),
          defaultExpr: draft.defaultExpr?.trim() || null,
          comment: draft.comment?.trim() || null,
          extra: draft.extra ?? orig.extra ?? null,
        },
      });
    }
    for (const added of addedColumns) {
      if (!added.column.name.trim() || !added.column.dataType.trim()) {
        incompleteCount++;
        continue;
      }
      ops.push({
        op: "add_column",
        column: {
          ...added.column,
          name: added.column.name.trim(),
          dataType: added.column.dataType.trim(),
          defaultExpr: added.column.defaultExpr?.trim() || null,
          comment: added.column.comment?.trim() || null,
        },
      });
    }
    for (const idx of addedIndexes) {
      const cols = parseColumnList(idx.columns);
      if (!idx.name.trim() || cols.length === 0) {
        incompleteCount++;
        continue;
      }
      ops.push({
        op: "add_index",
        name: idx.name.trim(),
        columns: cols,
        unique: idx.unique,
      });
    }
    for (const fk of addedForeignKeys) {
      const localCols = parseColumnList(fk.columns);
      const refCols = parseColumnList(fk.referencedColumns);
      const [refSchema, refTable] = fk.referencedTarget.split("\0");
      if (
        !fk.name.trim() ||
        localCols.length === 0 ||
        !refTable?.trim() ||
        refCols.length !== localCols.length
      ) {
        incompleteCount++;
        continue;
      }
      ops.push({
        op: "add_foreign_key",
        name: fk.name.trim(),
        columns: localCols,
        referencedSchema: refSchema || null,
        referencedTable: refTable.trim(),
        referencedColumns: refCols,
        onDelete: fk.onDelete || null,
        onUpdate: fk.onUpdate || null,
      });
    }

    return {
      pendingOps: ops,
      hasIncompleteDrafts: incompleteCount > 0,
      totalPendingDrafts: ops.length + incompleteCount,
    };
  }, [
    structure,
    droppedForeignKeys,
    droppedIndexes,
    droppedColumns,
    editedColumns,
    addedColumns,
    addedIndexes,
    addedForeignKeys,
  ]);

  function copyDdl() {
    if (!structure) return;
    void navigator.clipboard
      .writeText(structure.ddl)
      .then(() => {
        setCopied(true);
        toast.success("DDL copied to clipboard");
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 1500);
      })
      .catch((reason) => {
        const message = errorText(reason);
        setError(message);
        toast.error(message);
      });
  }

  function handleRefresh() {
    if (
      totalPendingDrafts > 0 &&
      !window.confirm("Discard staged schema changes and refresh structure?")
    ) {
      return;
    }
    triggerRefreshSpin();
    clearDrafts();
    setRefreshTick((tick) => tick + 1);
  }

  function patchExistingColumn(orig: ColumnInfo, patch: Partial<ColumnDef>) {
    setEditedColumns((prev) => {
      const base = prev[orig.name] ?? columnInfoToDef(orig);
      const next = { ...base, ...patch };
      if (!isColumnModified(orig, next)) {
        const copy = { ...prev };
        delete copy[orig.name];
        return copy;
      }
      return { ...prev, [orig.name]: next };
    });
  }

  function addColumnRow() {
    const defaultType =
      connection?.engine === "mysql"
        ? "varchar(255)"
        : connection?.engine === "sqlite"
          ? "TEXT"
          : "text";
    setAddedColumns((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        column: {
          name: "",
          dataType: defaultType,
          nullable: true,
          defaultExpr: "",
          isPrimaryKey: false,
          comment: "",
        },
      },
    ]);
  }

  function addIndexRow() {
    const defaultCol = structure?.columns[0]?.name ?? "";
    setAddedIndexes((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        name: `idx_${tab.table}_${defaultCol || prev.length + 1}`,
        columns: defaultCol,
        unique: false,
      },
    ]);
  }

  function addForeignKeyRow() {
    const firstTarget = referenceTableOptions[0]?.value ?? "";
    const defaultCol = structure?.columns[0]?.name ?? "";
    setAddedForeignKeys((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        name: `fk_${tab.table}_${defaultCol || prev.length + 1}`,
        columns: defaultCol,
        referencedTarget: firstTarget,
        referencedColumns: "id",
        onDelete: "NO ACTION",
        onUpdate: "NO ACTION",
      },
    ]);
  }

  useEffect(() => {
    onDirtyChange?.(totalPendingDrafts > 0);
  }, [totalPendingDrafts, onDirtyChange]);

  async function openSqlPreview() {
    if (
      !tab.connectionId ||
      pendingOps.length === 0 ||
      hasIncompleteDrafts ||
      previewingRef.current ||
      busyRef.current
    )
      return;
    previewingRef.current = true;
    const gen = generationRef.current;
    setError("");
    try {
      const statements = await ipc.previewTableDdl(
        tab.connectionId,
        tab.schema,
        tab.table,
        pendingOps,
      );
      if (mountedRef.current && generationRef.current === gen) {
        setPreviewSql(statements);
      }
    } catch (reason) {
      if (mountedRef.current && generationRef.current === gen) {
        const message = errorText(reason);
        setError(message);
        toast.error(message);
      }
    } finally {
      previewingRef.current = false;
    }
  }

  async function applyChanges() {
    if (
      !tab.connectionId ||
      pendingOps.length === 0 ||
      hasIncompleteDrafts ||
      busyRef.current
    ) {
      return;
    }
    busyRef.current = true;
    const gen = generationRef.current;
    const connectionId = tab.connectionId;
    setApplying(true);
    setError("");
    try {
      await ipc.applyTableDdl(connectionId, tab.schema, tab.table, pendingOps);
      if (mountedRef.current && generationRef.current === gen) {
        clearDrafts();
        setRefreshTick((tick) => tick + 1);
      }
      toast.success(`Updated structure for ${tab.table}`);
      useStagedEditsStore.getState().bumpRevision(tab.id);
      void useConnectionsStore
        .getState()
        .refreshSchema(connectionId)
        .catch((reason) => {
          const message = errorText(reason);
          if (mountedRef.current) setError(message);
          toast.error(message);
        });
    } catch (reason) {
      if (mountedRef.current && generationRef.current === gen) {
        const message = errorText(reason);
        setError(message);
        toast.error(message);
      }
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setApplying(false);
    }
  }

  const normalizedFilter = columnFilter.trim().toLowerCase();
  const filteredColumns = (structure?.columns ?? []).filter((column) => {
    if (!normalizedFilter) return true;
    const effective = editedColumns[column.name] ?? columnInfoToDef(column);
    return (
      effective.name.toLowerCase().includes(normalizedFilter) ||
      effective.dataType.toLowerCase().includes(normalizedFilter) ||
      (effective.comment ?? "").toLowerCase().includes(normalizedFilter)
    );
  });

  const tabs: Array<{ id: StructureSection; label: string; count?: number }> = [
    {
      id: "columns",
      label: "Columns",
      count: structure ? structure.columns.length + addedColumns.length : undefined,
    },
    {
      id: "indexes",
      label: "Indexes",
      count: structure ? structure.indexes.length + addedIndexes.length : undefined,
    },
    {
      id: "relations",
      label: "Relations",
      count: structure
        ? structure.foreignKeys.length + addedForeignKeys.length
        : undefined,
    },
    {
      id: "constraints",
      label: "Constraints",
      count: structure?.checkConstraints.length,
    },
    { id: "ddl", label: "DDL" },
  ];

  return (
    <div className="structure-view flex min-h-0 flex-1 flex-col overflow-hidden">
      {!structure ? (
        error ? (
          <div className="flex flex-col items-start gap-2 px-6 py-6 text-xs text-muted-foreground">
            <p className="text-destructive">{error}</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setRefreshTick((tick) => tick + 1)}
            >
              Retry
            </Button>
          </div>
        ) : (
          <p role="status" className="px-6 py-6 text-xs text-muted-foreground">
            Loading structure…
          </p>
        )
      ) : (
        <>
          <div
            role="tablist"
            aria-label="Structure sections"
            className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background/60 px-6"
          >
            <div className="flex items-center gap-1">
              {tabs.map((item) => {
                const selected = section === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    onClick={() => setSection(item.id)}
                    className={cn(
                      "-mb-px inline-flex cursor-pointer items-center gap-1.5 rounded-none border-0 border-b-2 bg-transparent px-3 py-2.5 text-xs transition-colors",
                      selected
                        ? "border-primary font-medium text-foreground"
                        : "border-transparent text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <span>{item.label}</span>
                    {item.count !== undefined && (
                      <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] leading-none tabular-nums text-muted-foreground">
                        {item.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            {!editable && (
              <span className="text-[10px] text-muted-foreground">
                {connection?.readOnly ? "Read-only connection" : "Read-only view"}
              </span>
            )}
          </div>

          <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
            <div className="mx-auto w-full max-w-5xl space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {section === "columns" ? (
                  <div className="relative w-full max-w-xs">
                    <Search
                      size={13}
                      aria-hidden="true"
                      className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
                    />
                    <Input
                      type="search"
                      aria-label="Filter columns"
                      placeholder="Filter columns…"
                      value={columnFilter}
                      onChange={(event) => setColumnFilter(event.target.value)}
                      className="h-7 min-h-7 pl-8 text-xs"
                    />
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {section === "indexes" &&
                      `${structure.indexes.length} ${structure.indexes.length === 1 ? "index" : "indexes"}`}
                    {section === "relations" &&
                      (isSqlite
                        ? "SQLite does not support adding or dropping foreign keys after table creation."
                        : `${structure.foreignKeys.length} foreign key ${structure.foreignKeys.length === 1 ? "relation" : "relations"}`)}
                    {section === "constraints" &&
                      `${structure.checkConstraints.length} check ${structure.checkConstraints.length === 1 ? "constraint" : "constraints"}`}
                    {section === "ddl" && "Table definition SQL"}
                  </p>
                )}
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    disabled={loading || applying}
                    aria-label="Refresh structure"
                    title="Refresh structure"
                    onClick={handleRefresh}
                  >
                    <RefreshCw
                      size={13}
                      aria-hidden="true"
                      className={
                        loading || minSpinning ? REFRESH_SPIN_CLASS : undefined
                      }
                    />
                  </Button>
                  {(section === "columns" || section === "ddl") && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={copyDdl}
                    >
                      {copied ? (
                        <>
                          <Check size={13} aria-hidden="true" />
                          Copied
                        </>
                      ) : (
                        <>
                          <Copy size={13} aria-hidden="true" />
                          Copy SQL
                        </>
                      )}
                    </Button>
                  )}
                  {editable && section === "columns" && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={applying}
                      onClick={addColumnRow}
                    >
                      <Plus size={13} aria-hidden="true" />
                      Column
                    </Button>
                  )}
                  {editable && section === "indexes" && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={applying}
                      onClick={addIndexRow}
                    >
                      <Plus size={13} aria-hidden="true" />
                      Index
                    </Button>
                  )}
                  {editable && !isSqlite && section === "relations" && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={applying}
                      onClick={addForeignKeyRow}
                    >
                      <Plus size={13} aria-hidden="true" />
                      Relation
                    </Button>
                  )}
                </div>
              </div>

              {section === "columns" && (
                <div className="overflow-x-auto rounded-md border border-border bg-card/30">
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-left text-[11px] font-medium text-muted-foreground">
                        <th className="px-3.5 py-2.5 font-medium">Name</th>
                        <th className="px-3.5 py-2.5 font-medium">Type</th>
                        <th className="px-3.5 py-2.5 font-medium">Nullable</th>
                        <th className="px-3.5 py-2.5 font-medium">Default</th>
                        <th className="px-3.5 py-2.5 font-medium">Keys</th>
                        <th className="px-3.5 py-2.5 font-medium">Comment</th>
                        {editable && <th className="w-10 px-2 py-2.5" />}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {filteredColumns.length === 0 && addedColumns.length === 0 ? (
                        <tr>
                          <td
                            colSpan={editable ? 7 : 6}
                            className="px-3.5 py-8 text-center text-xs text-muted-foreground"
                          >
                            {normalizedFilter
                              ? `No columns matching “${columnFilter.trim()}”.`
                              : "No columns found."}
                          </td>
                        </tr>
                      ) : (
                        <>
                          {filteredColumns.map((column) => {
                            const draft =
                              editedColumns[column.name] ?? columnInfoToDef(column);
                            const dropped = droppedColumns.includes(column.name);
                            const modified =
                              !dropped && isColumnModified(column, draft);
                            const canEditRow =
                              editable && !dropped && !column.isGenerated && !applying;
                            const canEditTypeAndMeta = canEditRow && !isSqlite;
                            const sqliteHint = isSqlite
                              ? "SQLite only supports renaming existing columns in place"
                              : undefined;

                            return (
                              <tr
                                key={column.name}
                                className={cn(
                                  "transition-colors hover:bg-muted/30",
                                  modified && "bg-primary/5",
                                  dropped && "bg-destructive/5 opacity-60 line-through",
                                )}
                              >
                                <th
                                  scope="row"
                                  aria-label={draft.name || column.name}
                                  className="px-3 py-2 text-left font-medium text-foreground"
                                >
                                  {editable ? (
                                    <Input
                                      aria-label={`Column ${column.name} name`}
                                      disabled={!canEditRow}
                                      value={draft.name}
                                      onChange={(e) =>
                                        patchExistingColumn(column, {
                                          name: e.target.value,
                                        })
                                      }
                                      className={cn(
                                        "h-7 min-h-7 text-xs font-medium",
                                        dropped && "line-through",
                                      )}
                                    />
                                  ) : (
                                    column.name
                                  )}
                                </th>
                                <td className="px-3 py-2 font-mono text-[11px] text-muted-foreground">
                                  {editable ? (
                                    <Input
                                      aria-label={`Column ${column.name} type`}
                                      disabled={!canEditTypeAndMeta}
                                      title={sqliteHint}
                                      value={draft.dataType}
                                      onChange={(e) =>
                                        patchExistingColumn(column, {
                                          dataType: e.target.value,
                                        })
                                      }
                                      className="h-7 min-h-7 font-mono text-[11px]"
                                    />
                                  ) : (
                                    column.dataType
                                  )}
                                </td>
                                <td className="px-3 py-2">
                                  {editable ? (
                                    <Checkbox
                                      aria-label={`Column ${column.name} nullable`}
                                      checked={draft.nullable}
                                      disabled={!canEditTypeAndMeta || column.isPrimaryKey}
                                      title={sqliteHint}
                                      onCheckedChange={(checked) =>
                                        patchExistingColumn(column, {
                                          nullable: checked === true,
                                        })
                                      }
                                    />
                                  ) : column.nullable ? (
                                    <span className="inline-flex items-center gap-1 text-foreground">
                                      <Check size={13} aria-hidden="true" />
                                      <span className="sr-only">Yes</span>
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center text-muted-foreground/50">
                                      <Minus size={13} aria-hidden="true" />
                                      <span className="sr-only">No</span>
                                    </span>
                                  )}
                                </td>
                                <td className="px-3 py-2">
                                  {editable ? (
                                    <Input
                                      aria-label={`Column ${column.name} default`}
                                      disabled={!canEditTypeAndMeta}
                                      title={sqliteHint}
                                      placeholder="(NULL)"
                                      value={draft.defaultExpr ?? ""}
                                      onChange={(e) =>
                                        patchExistingColumn(column, {
                                          defaultExpr: e.target.value,
                                        })
                                      }
                                      className="h-7 min-h-7 font-mono text-[11px]"
                                    />
                                  ) : column.defaultExpr ? (
                                    <code className="rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                                      {column.defaultExpr}
                                    </code>
                                  ) : (
                                    <span className="font-mono text-[11px] text-muted-foreground/60">
                                      (NULL)
                                    </span>
                                  )}
                                </td>
                                <td className="px-3 py-2">
                                  <div className="flex flex-wrap items-center gap-1">
                                    {column.isPrimaryKey && (
                                      <span className="inline-flex items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                        <KeyRound size={10} aria-hidden="true" />
                                        PK
                                      </span>
                                    )}
                                    {column.isForeignKey && (
                                      <span className="inline-flex items-center gap-1 rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground">
                                        <Link2 size={10} aria-hidden="true" />
                                        FK
                                      </span>
                                    )}
                                    {column.isGenerated && (
                                      <span className="inline-flex items-center rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                                        GEN
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td className="px-3 py-2 text-muted-foreground">
                                  {editable && !isSqlite ? (
                                    <Input
                                      aria-label={`Column ${column.name} comment`}
                                      disabled={!canEditTypeAndMeta}
                                      placeholder="—"
                                      value={draft.comment ?? ""}
                                      onChange={(e) =>
                                        patchExistingColumn(column, {
                                          comment: e.target.value,
                                        })
                                      }
                                      className="h-7 min-h-7 text-xs"
                                    />
                                  ) : (
                                    column.comment || (
                                      <span className="text-muted-foreground/50">
                                        —
                                      </span>
                                    )
                                  )}
                                </td>
                                {editable && (
                                  <td className="px-2 py-2 text-center">
                                    {dropped ? (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon"
                                        disabled={applying}
                                        aria-label={`Undo drop column ${column.name}`}
                                        title="Undo drop column"
                                        onClick={() =>
                                          setDroppedColumns((prev) =>
                                            prev.filter((n) => n !== column.name),
                                          )
                                        }
                                      >
                                        <RotateCcw size={13} aria-hidden="true" />
                                      </Button>
                                    ) : (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon"
                                        disabled={applying || column.isPrimaryKey}
                                        aria-label={`Drop column ${column.name}`}
                                        title={
                                          column.isPrimaryKey
                                            ? "Primary key columns cannot be dropped here"
                                            : "Drop column"
                                        }
                                        onClick={() =>
                                          setDroppedColumns((prev) => [
                                            ...prev,
                                            column.name,
                                          ])
                                        }
                                      >
                                        <X size={13} aria-hidden="true" />
                                      </Button>
                                    )}
                                  </td>
                                )}
                              </tr>
                            );
                          })}
                          {addedColumns.map((draft, idx) => (
                            <tr key={draft.id} className="bg-primary/5">
                              <td className="px-3 py-2">
                                <Input
                                  aria-label={`New column ${idx + 1} name`}
                                  autoFocus={idx === addedColumns.length - 1}
                                  placeholder="column_name"
                                  disabled={applying}
                                  value={draft.column.name}
                                  onChange={(e) =>
                                    setAddedColumns((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? {
                                              ...item,
                                              column: {
                                                ...item.column,
                                                name: e.target.value,
                                              },
                                            }
                                          : item,
                                      ),
                                    )
                                  }
                                  className="h-7 min-h-7 text-xs font-medium"
                                />
                              </td>
                              <td className="px-3 py-2">
                                <Input
                                  aria-label={`New column ${idx + 1} type`}
                                  placeholder="text"
                                  disabled={applying}
                                  value={draft.column.dataType}
                                  onChange={(e) =>
                                    setAddedColumns((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? {
                                              ...item,
                                              column: {
                                                ...item.column,
                                                dataType: e.target.value,
                                              },
                                            }
                                          : item,
                                      ),
                                    )
                                  }
                                  className="h-7 min-h-7 font-mono text-[11px]"
                                />
                              </td>
                              <td className="px-3 py-2">
                                <Checkbox
                                  aria-label={`New column ${idx + 1} nullable`}
                                  checked={draft.column.nullable}
                                  disabled={applying}
                                  onCheckedChange={(checked) =>
                                    setAddedColumns((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? {
                                              ...item,
                                              column: {
                                                ...item.column,
                                                nullable: checked === true,
                                              },
                                            }
                                          : item,
                                      ),
                                    )
                                  }
                                />
                              </td>
                              <td className="px-3 py-2">
                                <Input
                                  aria-label={`New column ${idx + 1} default`}
                                  placeholder="(NULL)"
                                  disabled={applying}
                                  value={draft.column.defaultExpr ?? ""}
                                  onChange={(e) =>
                                    setAddedColumns((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? {
                                              ...item,
                                              column: {
                                                ...item.column,
                                                defaultExpr: e.target.value,
                                              },
                                            }
                                          : item,
                                      ),
                                    )
                                  }
                                  className="h-7 min-h-7 font-mono text-[11px]"
                                />
                              </td>
                              <td className="px-3 py-2">
                                <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                  NEW
                                </span>
                              </td>
                              <td className="px-3 py-2">
                                {!isSqlite ? (
                                  <Input
                                    aria-label={`New column ${idx + 1} comment`}
                                    placeholder="—"
                                    disabled={applying}
                                    value={draft.column.comment ?? ""}
                                    onChange={(e) =>
                                      setAddedColumns((prev) =>
                                        prev.map((item) =>
                                          item.id === draft.id
                                            ? {
                                                ...item,
                                                column: {
                                                  ...item.column,
                                                  comment: e.target.value,
                                                },
                                              }
                                            : item,
                                        ),
                                      )
                                    }
                                    className="h-7 min-h-7 text-xs"
                                  />
                                ) : (
                                  <span className="text-muted-foreground/50">—</span>
                                )}
                              </td>
                              <td className="px-2 py-2 text-center">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  disabled={applying}
                                  aria-label={`Remove new column ${idx + 1}`}
                                  onClick={() =>
                                    setAddedColumns((prev) =>
                                      prev.filter((item) => item.id !== draft.id),
                                    )
                                  }
                                >
                                  <X size={13} aria-hidden="true" />
                                </Button>
                              </td>
                            </tr>
                          ))}
                        </>
                      )}
                    </tbody>
                  </table>
                </div>
              )}

              {section === "indexes" && (
                <div className="overflow-x-auto rounded-md border border-border bg-card/30">
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-left text-[11px] font-medium text-muted-foreground">
                        <th className="px-3.5 py-2.5 font-medium">Name</th>
                        <th className="px-3.5 py-2.5 font-medium">Columns</th>
                        <th className="px-3.5 py-2.5 font-medium">Properties</th>
                        <th className="px-3.5 py-2.5 font-medium">Type</th>
                        {editable && <th className="w-10 px-2 py-2.5" />}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {structure.indexes.length === 0 && addedIndexes.length === 0 ? (
                        <tr>
                          <td
                            colSpan={editable ? 5 : 4}
                            className="px-3.5 py-8 text-center text-xs text-muted-foreground"
                          >
                            No indexes on this table.
                          </td>
                        </tr>
                      ) : (
                        <>
                          {structure.indexes.map((index) => {
                            const dropped = droppedIndexes.includes(index.name);
                            return (
                              <tr
                                key={index.name}
                                className={cn(
                                  "transition-colors hover:bg-muted/30",
                                  dropped && "bg-destructive/5 opacity-60 line-through",
                                )}
                              >
                                <th
                                  scope="row"
                                  className="px-3.5 py-2.5 text-left font-medium text-foreground"
                                >
                                  {index.name}
                                </th>
                                <td className="px-3.5 py-2.5 font-mono text-[11px] text-muted-foreground">
                                  {index.columns.join(", ")}
                                </td>
                                <td className="px-3.5 py-2.5">
                                  <div className="flex flex-wrap items-center gap-1">
                                    {index.primary && (
                                      <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
                                        Primary
                                      </span>
                                    )}
                                    {index.unique && (
                                      <span className="rounded bg-secondary px-1.5 py-0.5 text-[10px] font-medium text-secondary-foreground">
                                        Unique
                                      </span>
                                    )}
                                    {!index.primary && !index.unique && (
                                      <span className="text-muted-foreground/50">
                                        —
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td className="px-3.5 py-2.5 font-mono text-[11px] text-muted-foreground">
                                  {index.indexType ?? "—"}
                                </td>
                                {editable && (
                                  <td className="px-2 py-2 text-center">
                                    {!index.primary &&
                                      (dropped ? (
                                        <Button
                                          type="button"
                                          variant="ghost"
                                          size="icon"
                                          disabled={applying}
                                          aria-label={`Undo drop index ${index.name}`}
                                          onClick={() =>
                                            setDroppedIndexes((prev) =>
                                              prev.filter((n) => n !== index.name),
                                            )
                                          }
                                        >
                                          <RotateCcw size={13} aria-hidden="true" />
                                        </Button>
                                      ) : (
                                        <Button
                                          type="button"
                                          variant="ghost"
                                          size="icon"
                                          disabled={applying}
                                          aria-label={`Drop index ${index.name}`}
                                          onClick={() =>
                                            setDroppedIndexes((prev) => [
                                              ...prev,
                                              index.name,
                                            ])
                                          }
                                        >
                                          <X size={13} aria-hidden="true" />
                                        </Button>
                                      ))}
                                  </td>
                                )}
                              </tr>
                            );
                          })}
                          {addedIndexes.map((draft, idx) => (
                            <tr key={draft.id} className="bg-primary/5">
                              <td className="px-3 py-2">
                                <Input
                                  aria-label={`New index ${idx + 1} name`}
                                  placeholder="idx_name"
                                  disabled={applying}
                                  value={draft.name}
                                  onChange={(e) =>
                                    setAddedIndexes((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? { ...item, name: e.target.value }
                                          : item,
                                      ),
                                    )
                                  }
                                  className="h-7 min-h-7 text-xs font-medium"
                                />
                              </td>
                              <td className="px-3 py-2">
                                <Input
                                  aria-label={`New index ${idx + 1} columns`}
                                  placeholder="col1, col2"
                                  disabled={applying}
                                  value={draft.columns}
                                  onChange={(e) =>
                                    setAddedIndexes((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? { ...item, columns: e.target.value }
                                          : item,
                                      ),
                                    )
                                  }
                                  className="h-7 min-h-7 font-mono text-[11px]"
                                />
                              </td>
                              <td className="px-3 py-2">
                                <label className="inline-flex flex-row items-center gap-1.5 text-xs font-normal">
                                  <Checkbox
                                    aria-label={`New index ${idx + 1} unique`}
                                    checked={draft.unique}
                                    disabled={applying}
                                    onCheckedChange={(checked) =>
                                      setAddedIndexes((prev) =>
                                        prev.map((item) =>
                                          item.id === draft.id
                                            ? { ...item, unique: checked === true }
                                            : item,
                                        ),
                                      )
                                    }
                                  />
                                  <span>Unique</span>
                                </label>
                              </td>
                              <td className="px-3 py-2 text-muted-foreground">NEW</td>
                              <td className="px-2 py-2 text-center">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  disabled={applying}
                                  aria-label={`Remove new index ${idx + 1}`}
                                  onClick={() =>
                                    setAddedIndexes((prev) =>
                                      prev.filter((item) => item.id !== draft.id),
                                    )
                                  }
                                >
                                  <X size={13} aria-hidden="true" />
                                </Button>
                              </td>
                            </tr>
                          ))}
                        </>
                      )}
                    </tbody>
                  </table>
                </div>
              )}

              {section === "relations" && (
                <div className="overflow-x-auto rounded-md border border-border bg-card/30">
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-left text-[11px] font-medium text-muted-foreground">
                        <th className="px-3.5 py-2.5 font-medium">Name</th>
                        <th className="px-3.5 py-2.5 font-medium">Columns</th>
                        <th className="px-3.5 py-2.5 font-medium">References</th>
                        <th className="px-3.5 py-2.5 font-medium">On delete</th>
                        <th className="px-3.5 py-2.5 font-medium">On update</th>
                        {editable && !isSqlite && <th className="w-10 px-2 py-2.5" />}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {structure.foreignKeys.length === 0 &&
                      addedForeignKeys.length === 0 ? (
                        <tr>
                          <td
                            colSpan={editable && !isSqlite ? 6 : 5}
                            className="px-3.5 py-8 text-center text-xs text-muted-foreground"
                          >
                            No foreign key relations.
                          </td>
                        </tr>
                      ) : (
                        <>
                          {structure.foreignKeys.map((fk) => {
                            const dropped = droppedForeignKeys.includes(fk.name);
                            return (
                              <tr
                                key={fk.name}
                                className={cn(
                                  "transition-colors hover:bg-muted/30",
                                  dropped && "bg-destructive/5 opacity-60 line-through",
                                )}
                              >
                                <th
                                  scope="row"
                                  className="px-3.5 py-2.5 text-left font-medium text-foreground"
                                >
                                  {fk.name}
                                </th>
                                <td className="px-3.5 py-2.5 font-mono text-[11px] text-muted-foreground">
                                  {fk.columns.join(", ")}
                                </td>
                                <td className="px-3.5 py-2.5 font-mono text-[11px] text-foreground">
                                  {fk.referencedSchema
                                    ? `${fk.referencedSchema}.`
                                    : ""}
                                  {fk.referencedTable} (
                                  {fk.referencedColumns.join(", ")})
                                </td>
                                <td className="px-3.5 py-2.5 text-muted-foreground">
                                  {fk.onDelete ?? "—"}
                                </td>
                                <td className="px-3.5 py-2.5 text-muted-foreground">
                                  {fk.onUpdate ?? "—"}
                                </td>
                                {editable && !isSqlite && (
                                  <td className="px-2 py-2 text-center">
                                    {dropped ? (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon"
                                        disabled={applying}
                                        aria-label={`Undo drop relation ${fk.name}`}
                                        onClick={() =>
                                          setDroppedForeignKeys((prev) =>
                                            prev.filter((n) => n !== fk.name),
                                          )
                                        }
                                      >
                                        <RotateCcw size={13} aria-hidden="true" />
                                      </Button>
                                    ) : (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="icon"
                                        disabled={applying}
                                        aria-label={`Drop relation ${fk.name}`}
                                        onClick={() =>
                                          setDroppedForeignKeys((prev) => [
                                            ...prev,
                                            fk.name,
                                          ])
                                        }
                                      >
                                        <X size={13} aria-hidden="true" />
                                      </Button>
                                    )}
                                  </td>
                                )}
                              </tr>
                            );
                          })}
                          {addedForeignKeys.map((draft, idx) => (
                            <tr key={draft.id} className="bg-primary/5">
                              <td className="px-3 py-2">
                                <Input
                                  aria-label={`New relation ${idx + 1} name`}
                                  placeholder="fk_name"
                                  disabled={applying}
                                  value={draft.name}
                                  onChange={(e) =>
                                    setAddedForeignKeys((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? { ...item, name: e.target.value }
                                          : item,
                                      ),
                                    )
                                  }
                                  className="h-7 min-h-7 text-xs font-medium"
                                />
                              </td>
                              <td className="px-3 py-2">
                                <Input
                                  aria-label={`New relation ${idx + 1} columns`}
                                  placeholder="user_id"
                                  disabled={applying}
                                  value={draft.columns}
                                  onChange={(e) =>
                                    setAddedForeignKeys((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? { ...item, columns: e.target.value }
                                          : item,
                                      ),
                                    )
                                  }
                                  className="h-7 min-h-7 font-mono text-[11px]"
                                />
                              </td>
                              <td className="px-3 py-2">
                                <div className="flex items-center gap-1.5">
                                  {referenceTableOptions.length > 0 ? (
                                    <Select
                                      value={draft.referencedTarget}
                                      disabled={applying}
                                      onValueChange={(value) =>
                                        setAddedForeignKeys((prev) =>
                                          prev.map((item) =>
                                            item.id === draft.id
                                              ? { ...item, referencedTarget: value }
                                              : item,
                                          ),
                                        )
                                      }
                                    >
                                      <SelectTrigger
                                        size="sm"
                                        aria-label={`New relation ${idx + 1} target table`}
                                        className="min-w-28 flex-1"
                                      >
                                        <SelectValue placeholder="Table…" />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {referenceTableOptions.map((opt) => (
                                          <SelectItem
                                            key={opt.value}
                                            value={opt.value}
                                          >
                                            {opt.label}
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  ) : (
                                    <Input
                                      aria-label={`New relation ${idx + 1} target table`}
                                      placeholder="ref_table"
                                      disabled={applying}
                                      value={draft.referencedTarget.replace(/^\0/, "")}
                                      onChange={(e) =>
                                        setAddedForeignKeys((prev) =>
                                          prev.map((item) =>
                                            item.id === draft.id
                                              ? {
                                                  ...item,
                                                  referencedTarget: `\0${e.target.value}`,
                                                }
                                              : item,
                                          ),
                                        )
                                      }
                                      className="h-7 min-h-7 min-w-24 flex-1 font-mono text-[11px]"
                                    />
                                  )}
                                  <Input
                                    aria-label={`New relation ${idx + 1} referenced columns`}
                                    placeholder="id"
                                    disabled={applying}
                                    value={draft.referencedColumns}
                                    onChange={(e) =>
                                      setAddedForeignKeys((prev) =>
                                        prev.map((item) =>
                                          item.id === draft.id
                                            ? {
                                                ...item,
                                                referencedColumns: e.target.value,
                                              }
                                            : item,
                                        ),
                                      )
                                    }
                                    className="h-7 min-h-7 w-24 font-mono text-[11px]"
                                  />
                                </div>
                              </td>
                              <td className="px-3 py-2">
                                <Select
                                  value={draft.onDelete}
                                  disabled={applying}
                                  onValueChange={(value) =>
                                    setAddedForeignKeys((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? { ...item, onDelete: value }
                                          : item,
                                      ),
                                    )
                                  }
                                >
                                  <SelectTrigger
                                    size="sm"
                                    aria-label={`New relation ${idx + 1} on delete`}
                                    className="w-28"
                                  >
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {FK_ACTIONS.map((act) => (
                                      <SelectItem key={act} value={act}>
                                        {act}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </td>
                              <td className="px-3 py-2">
                                <Select
                                  value={draft.onUpdate}
                                  disabled={applying}
                                  onValueChange={(value) =>
                                    setAddedForeignKeys((prev) =>
                                      prev.map((item) =>
                                        item.id === draft.id
                                          ? { ...item, onUpdate: value }
                                          : item,
                                      ),
                                    )
                                  }
                                >
                                  <SelectTrigger
                                    size="sm"
                                    aria-label={`New relation ${idx + 1} on update`}
                                    className="w-28"
                                  >
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {FK_ACTIONS.map((act) => (
                                      <SelectItem key={act} value={act}>
                                        {act}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>
                              </td>
                              <td className="px-2 py-2 text-center">
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  disabled={applying}
                                  aria-label={`Remove new relation ${idx + 1}`}
                                  onClick={() =>
                                    setAddedForeignKeys((prev) =>
                                      prev.filter((item) => item.id !== draft.id),
                                    )
                                  }
                                >
                                  <X size={13} aria-hidden="true" />
                                </Button>
                              </td>
                            </tr>
                          ))}
                        </>
                      )}
                    </tbody>
                  </table>
                </div>
              )}

              {section === "constraints" && (
                <div className="overflow-x-auto rounded-md border border-border bg-card/30">
                  <table className="w-full border-collapse text-xs">
                    <thead>
                      <tr className="border-b border-border bg-muted/40 text-left text-[11px] font-medium text-muted-foreground">
                        <th className="px-3.5 py-2.5 font-medium">Name</th>
                        <th className="px-3.5 py-2.5 font-medium">Expression</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {structure.checkConstraints.length === 0 ? (
                        <tr>
                          <td
                            colSpan={2}
                            className="px-3.5 py-8 text-center text-xs text-muted-foreground"
                          >
                            No check constraints.
                          </td>
                        </tr>
                      ) : (
                        structure.checkConstraints.map((check) => (
                          <tr
                            key={check.name}
                            className="transition-colors hover:bg-muted/30"
                          >
                            <th
                              scope="row"
                              className="px-3.5 py-2.5 text-left font-medium text-foreground"
                            >
                              {check.name}
                            </th>
                            <td className="px-3.5 py-2.5">
                              <code className="rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                                {check.expression}
                              </code>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              )}

              {section === "ddl" && (
                <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card/40 p-4 font-mono text-xs leading-relaxed text-foreground">
                  {structure.ddl}
                </pre>
              )}
            </div>
          </div>

          {totalPendingDrafts > 0 && (
            <div
              role="region"
              aria-label="Staged schema changes"
              className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-accent/40 px-6 py-2.5"
            >
              <div className="flex items-center gap-2 text-xs">
                <span className="font-medium text-foreground">
                  {pendingOps.length} pending schema{" "}
                  {pendingOps.length === 1 ? "change" : "changes"}
                </span>
                {hasIncompleteDrafts && (
                  <span className="text-destructive">
                    Complete required fields before applying.
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={applying || pendingOps.length === 0 || hasIncompleteDrafts}
                  onClick={() => void openSqlPreview()}
                >
                  Preview SQL
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={applying}
                  onClick={clearDrafts}
                >
                  Discard
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={applying || pendingOps.length === 0 || hasIncompleteDrafts}
                  onClick={() => void applyChanges()}
                >
                  {applying ? "Applying…" : "Apply"}
                </Button>
              </div>
            </div>
          )}
        </>
      )}

      {previewSql && (
        <Modal
          title="Staged schema SQL"
          onCancel={() => {
            if (!applying) setPreviewSql(null);
          }}
          flushBody
        >
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
            {error && (
              <div
                role="alert"
                className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {error}
              </div>
            )}
            <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed text-foreground">
              {previewSql.map((stmt) => `${stmt};`).join("\n")}
            </pre>
          </div>
          <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
            <Button
              type="button"
              variant="outline"
              disabled={applying}
              onClick={() => setPreviewSql(null)}
            >
              Close
            </Button>
            <Button
              type="button"
              disabled={applying}
              onClick={() => void applyChanges()}
            >
              {applying ? "Applying…" : "Apply Changes"}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
