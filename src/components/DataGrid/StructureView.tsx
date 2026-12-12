import { useEffect, useRef, useState } from "react";
import { Check, Copy, KeyRound, Link2, Minus, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { ipc, type TableStructure, type TableTab } from "../../lib/ipc";
import { errorText } from "./cells";

type StructureSection = "columns" | "indexes" | "relations" | "constraints" | "ddl";

export function StructureView({ tab }: { tab: TableTab }) {
  const [structure, setStructure] = useState<TableStructure>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [section, setSection] = useState<StructureSection>("columns");
  const [columnFilter, setColumnFilter] = useState("");
  const [refreshTick, setRefreshTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    setStructure(undefined);
    setColumnFilter("");
    setCopied(false);
    clearTimeout(copyTimer.current);
  }, [tab.connectionId, tab.schema, tab.table]);

  useEffect(() => {
    return () => clearTimeout(copyTimer.current);
  }, []);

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
        if (active) setError(errorText(reason));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tab.connectionId, tab.schema, tab.table, refreshTick]);

  function copyDdl() {
    if (!structure) return;
    void navigator.clipboard
      .writeText(structure.ddl)
      .then(() => {
        setCopied(true);
        clearTimeout(copyTimer.current);
        copyTimer.current = setTimeout(() => setCopied(false), 1500);
      })
      .catch((reason) => setError(errorText(reason)));
  }

  const normalizedFilter = columnFilter.trim().toLowerCase();
  const filteredColumns = (structure?.columns ?? []).filter((column) => {
    if (!normalizedFilter) return true;
    return (
      column.name.toLowerCase().includes(normalizedFilter) ||
      column.dataType.toLowerCase().includes(normalizedFilter) ||
      (column.comment ?? "").toLowerCase().includes(normalizedFilter)
    );
  });

  const tabs: Array<{ id: StructureSection; label: string; count?: number }> = [
    { id: "columns", label: "Columns", count: structure?.columns.length },
    { id: "indexes", label: "Indexes", count: structure?.indexes.length },
    {
      id: "relations",
      label: "Relations",
      count: structure?.foreignKeys.length,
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
      {error && (
        <div
          role="alert"
          className="border-b border-destructive/30 bg-destructive/10 px-6 py-2 text-xs text-destructive"
        >
          {error}
        </div>
      )}
      {!structure ? (
        !error && (
          <p
            role="status"
            className="px-6 py-6 text-xs text-muted-foreground"
          >
            Loading structure…
          </p>
        )
      ) : (
        <>
          <div
            role="tablist"
            aria-label="Structure sections"
            className="flex shrink-0 items-center gap-1 border-b border-border bg-background/60 px-6"
          >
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
                    "-mb-px inline-flex items-center gap-1.5 border-0 border-b-2 bg-transparent px-3 py-2.5 text-xs transition-colors rounded-none cursor-pointer",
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
                      `${structure.foreignKeys.length} foreign key ${structure.foreignKeys.length === 1 ? "relation" : "relations"}`}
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
                    disabled={loading}
                    aria-label="Refresh structure"
                    title="Refresh structure"
                    onClick={() => setRefreshTick((tick) => tick + 1)}
                  >
                    <RefreshCw
                      size={13}
                      aria-hidden="true"
                      className={loading ? "animate-spin" : undefined}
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
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {filteredColumns.length === 0 ? (
                        <tr>
                          <td
                            colSpan={6}
                            className="px-3.5 py-8 text-center text-xs text-muted-foreground"
                          >
                            {normalizedFilter
                              ? `No columns matching “${columnFilter.trim()}”.`
                              : "No columns found."}
                          </td>
                        </tr>
                      ) : (
                        filteredColumns.map((column) => (
                          <tr
                            key={column.name}
                            className="transition-colors hover:bg-muted/30"
                          >
                            <th
                              scope="row"
                              className="px-3.5 py-2.5 text-left font-medium text-foreground"
                            >
                              {column.name}
                            </th>
                            <td className="px-3.5 py-2.5 font-mono text-[11px] text-muted-foreground">
                              {column.dataType}
                            </td>
                            <td className="px-3.5 py-2.5">
                              {column.nullable ? (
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
                            <td className="px-3.5 py-2.5">
                              {column.defaultExpr ? (
                                <code className="rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                                  {column.defaultExpr}
                                </code>
                              ) : (
                                <span className="font-mono text-[11px] text-muted-foreground/60">
                                  (NULL)
                                </span>
                              )}
                            </td>
                            <td className="px-3.5 py-2.5">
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
                            <td className="px-3.5 py-2.5 text-muted-foreground">
                              {column.comment || (
                                <span className="text-muted-foreground/50">
                                  —
                                </span>
                              )}
                            </td>
                          </tr>
                        ))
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
                        <th className="px-3.5 py-2.5 font-medium">
                          Properties
                        </th>
                        <th className="px-3.5 py-2.5 font-medium">Type</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {structure.indexes.length === 0 ? (
                        <tr>
                          <td
                            colSpan={4}
                            className="px-3.5 py-8 text-center text-xs text-muted-foreground"
                          >
                            No indexes on this table.
                          </td>
                        </tr>
                      ) : (
                        structure.indexes.map((index) => (
                          <tr
                            key={index.name}
                            className="transition-colors hover:bg-muted/30"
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
                          </tr>
                        ))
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
                        <th className="px-3.5 py-2.5 font-medium">
                          References
                        </th>
                        <th className="px-3.5 py-2.5 font-medium">On delete</th>
                        <th className="px-3.5 py-2.5 font-medium">On update</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border/70">
                      {structure.foreignKeys.length === 0 ? (
                        <tr>
                          <td
                            colSpan={5}
                            className="px-3.5 py-8 text-center text-xs text-muted-foreground"
                          >
                            No foreign key relations.
                          </td>
                        </tr>
                      ) : (
                        structure.foreignKeys.map((fk) => (
                          <tr
                            key={fk.name}
                            className="transition-colors hover:bg-muted/30"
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
                          </tr>
                        ))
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
                        <th className="px-3.5 py-2.5 font-medium">
                          Expression
                        </th>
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
        </>
      )}
    </div>
  );
}
