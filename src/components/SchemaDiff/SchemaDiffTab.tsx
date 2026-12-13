import { useMemo, useState } from "react";
import {
  Code2,
  Copy,
  GitCompareArrows,
  Play,
  RefreshCw,
} from "lucide-react";
import {
  ipc,
  type ActiveConnection,
  type SchemaDiffTab as SchemaDiffTabModel,
  type TableStructure,
} from "../../lib/ipc";
import { diffSchemas, type SchemaDiffResult } from "../../lib/schema-diff";
import { useConnectionsStore } from "../../state/connections";
import { useWorkspaceStore } from "../../state/workspace";
import { toast } from "../../state/toast";
import { errorText } from "../DataGrid/cells";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const SQL_ENGINES = new Set(["postgres", "mysql", "sqlite", "duckdb"]);

export function openSchemaDiffTab(
  connection: ActiveConnection,
  paneId?: string,
) {
  useWorkspaceStore.getState().openTab(
    {
      id: `schema-diff:${connection.profileId}`,
      type: "schema_diff",
      title: "Schema Diff",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
    },
    paneId,
  );
}

async function fetchSchemaStructures(
  connectionId: string,
  schemaName: string,
  tableNames: string[],
): Promise<TableStructure[]> {
  const structures: TableStructure[] = [];
  const batchSize = 8;
  for (let i = 0; i < tableNames.length; i += batchSize) {
    const slice = tableNames.slice(i, i + batchSize);
    const settled = await Promise.allSettled(
      slice.map((t) => ipc.getTableStructure(connectionId, schemaName, t)),
    );
    for (const item of settled) {
      if (item.status === "fulfilled") {
        structures.push(item.value);
      }
    }
  }
  return structures;
}

export function SchemaDiffTab({ tab }: { tab: SchemaDiffTabModel }) {
  const openConnections = useConnectionsStore((state) => state.openConnections);
  const schemaCache = useConnectionsStore((state) => state.schemaCache);

  const sqlConnections = useMemo(
    () =>
      Object.values(openConnections).filter((c) => SQL_ENGINES.has(c.engine)),
    [openConnections],
  );

  const [sourceConnId, setSourceConnId] = useState(
    tab.connectionId ?? sqlConnections[0]?.connectionId ?? "",
  );
  const [targetConnId, setTargetConnId] = useState(
    sqlConnections[1]?.connectionId ??
      tab.connectionId ??
      sqlConnections[0]?.connectionId ??
      "",
  );

  const sourceSchemas = useMemo(
    () => (schemaCache[sourceConnId]?.schemas ?? []).map((s) => s.name),
    [schemaCache, sourceConnId],
  );
  const targetSchemas = useMemo(
    () => (schemaCache[targetConnId]?.schemas ?? []).map((s) => s.name),
    [schemaCache, targetConnId],
  );

  const [sourceSchema, setSourceSchema] = useState(sourceSchemas[0] ?? "");
  const [targetSchema, setTargetSchema] = useState(targetSchemas[0] ?? "");
  const [comparing, setComparing] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<SchemaDiffResult | null>(null);

  const effectiveSourceSchema = sourceSchemas.includes(sourceSchema)
    ? sourceSchema
    : (sourceSchemas[0] ?? "");
  const effectiveTargetSchema = targetSchemas.includes(targetSchema)
    ? targetSchema
    : (targetSchemas[0] ?? "");

  async function runCompare() {
    const srcConn = openConnections[sourceConnId];
    const dstConn = openConnections[targetConnId];
    if (!srcConn || !dstConn) return;

    setComparing(true);
    setError("");
    try {
      const srcTree =
        schemaCache[sourceConnId] ?? (await ipc.introspectSchema(sourceConnId));
      const dstTree =
        schemaCache[targetConnId] ?? (await ipc.introspectSchema(targetConnId));

      const srcNode =
        srcTree.schemas.find((s) => s.name === effectiveSourceSchema) ??
        srcTree.schemas[0];
      const dstNode =
        dstTree.schemas.find((s) => s.name === effectiveTargetSchema) ??
        dstTree.schemas[0];

      if (!srcNode || !dstNode) {
        setError("Select valid source and target schemas to compare.");
        return;
      }

      const [srcStructures, dstStructures] = await Promise.all([
        fetchSchemaStructures(
          sourceConnId,
          srcNode.name,
          srcNode.tables.map((t) => t.name),
        ),
        fetchSchemaStructures(
          targetConnId,
          dstNode.name,
          dstNode.tables.map((t) => t.name),
        ),
      ]);

      setResult(
        diffSchemas(srcStructures, dstStructures, dstConn.engine, dstNode.name),
      );
    } catch (err) {
      setError(errorText(err));
    } finally {
      setComparing(false);
    }
  }

  function openMigrationInTarget() {
    const targetConn = openConnections[targetConnId];
    if (!targetConn || !result?.migrationSql) return;
    useWorkspaceStore.getState().openTab({
      id: crypto.randomUUID(),
      type: "sql",
      title: `Migration → ${targetConn.name}`,
      profileId: targetConn.profileId,
      connectionId: targetConn.connectionId,
      disconnected: false,
      sql: result.migrationSql,
    });
    useConnectionsStore.getState().setActiveConnection(targetConn.connectionId);
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Header Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--surface)] px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <GitCompareArrows size={14} className="text-primary" />
          <span className="text-xs font-semibold text-foreground">
            Schema Diff
          </span>

          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">Source:</span>
            <Select value={sourceConnId} onValueChange={setSourceConnId}>
              <SelectTrigger
                aria-label="Source connection"
                className="h-7 w-40 text-xs"
              >
                <SelectValue placeholder="Source" />
              </SelectTrigger>
              <SelectContent>
                {sqlConnections.map((c) => (
                  <SelectItem key={c.connectionId} value={c.connectionId}>
                    {c.name}
                    {c.database ? ` / ${c.database}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {sourceSchemas.length > 0 && (
              <Select
                value={effectiveSourceSchema}
                onValueChange={setSourceSchema}
              >
                <SelectTrigger
                  aria-label="Source schema"
                  className="h-7 w-28 text-xs"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {sourceSchemas.map((s) => (
                    <SelectItem key={s} value={s}>
                      {s}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <span className="text-xs text-muted-foreground">→</span>

          <div className="flex items-center gap-1.5">
            <span className="text-[11px] text-muted-foreground">Target:</span>
            <Select value={targetConnId} onValueChange={setTargetConnId}>
              <SelectTrigger
                aria-label="Target connection"
                className="h-7 w-40 text-xs"
              >
                <SelectValue placeholder="Target" />
              </SelectTrigger>
              <SelectContent>
                {sqlConnections.map((c) => (
                  <SelectItem key={c.connectionId} value={c.connectionId}>
                    {c.name}
                    {c.database ? ` / ${c.database}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {targetSchemas.length > 0 && (
              <Select
                value={effectiveTargetSchema}
                onValueChange={setTargetSchema}
              >
                <SelectTrigger
                  aria-label="Target schema"
                  className="h-7 w-28 text-xs"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {targetSchemas.map((s) => (
                    <SelectItem key={s} value={s}>
                      {s}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 px-3 text-xs"
            disabled={comparing || !sourceConnId || !targetConnId}
            onClick={() => void runCompare()}
          >
            {comparing ? (
              <RefreshCw size={12} className="animate-spin" />
            ) : (
              <Play size={12} />
            )}
            {comparing ? "Comparing…" : "Compare"}
          </Button>
        </div>

        {result && result.migrationSql && (
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => {
                void navigator.clipboard?.writeText(result.migrationSql);
                toast.success("Migration SQL copied");
              }}
            >
              <Copy size={12} />
              Copy SQL
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 gap-1 px-2.5 text-xs"
              onClick={openMigrationInTarget}
            >
              <Code2 size={12} />
              Open in SQL Editor
            </Button>
          </div>
        )}
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {error ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
          >
            {error}
          </div>
        ) : !result ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-xs text-muted-foreground">
            <GitCompareArrows size={24} className="opacity-50" />
            <p className="m-0">
              Choose a Source and Target SQL connection/schema and click{" "}
              <strong>Compare</strong> to detect table, column, and index
              differences.
            </p>
          </div>
        ) : result.diffs.length === 0 ? (
          <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4 text-center text-xs text-emerald-600 dark:text-emerald-400">
            Schemas are structurally identical — no table, column, or index
            differences found.
          </div>
        ) : (
          <div className="mx-auto grid max-w-6xl grid-cols-1 gap-4 lg:grid-cols-2">
            {/* Diff list */}
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-xs">
                <span className="rounded bg-emerald-500/15 px-2 py-0.5 font-medium text-emerald-600 dark:text-emerald-400">
                  +{result.addedCount} added
                </span>
                <span className="rounded bg-amber-500/15 px-2 py-0.5 font-medium text-amber-600 dark:text-amber-400">
                  ~{result.modifiedCount} modified
                </span>
                <span className="rounded bg-destructive/15 px-2 py-0.5 font-medium text-destructive">
                  -{result.removedCount} removed
                </span>
              </div>

              {result.diffs.map((diff) => (
                <div
                  key={diff.table}
                  className="rounded-md border border-border bg-card p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-foreground">
                      {diff.table}
                    </span>
                    <span
                      className={
                        diff.kind === "added"
                          ? "rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-emerald-600 dark:text-emerald-400"
                          : diff.kind === "removed"
                            ? "rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-destructive"
                            : "rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-amber-600 dark:text-amber-400"
                      }
                    >
                      {diff.kind}
                    </span>
                  </div>
                  {diff.columns.length > 0 && (
                    <ul className="mt-2 mb-0 space-y-1 pl-0 list-none font-mono text-[11px]">
                      {diff.columns.map((c) => (
                        <li key={c.column} className="flex items-baseline gap-1.5">
                          <span
                            className={
                              c.kind === "added"
                                ? "text-emerald-500"
                                : c.kind === "removed"
                                  ? "text-destructive"
                                  : "text-amber-500"
                            }
                          >
                            {c.kind === "added"
                              ? "+"
                              : c.kind === "removed"
                                ? "-"
                                : "~"}
                          </span>
                          <span className="font-medium text-foreground">
                            {c.column}
                          </span>
                          <span className="text-muted-foreground">
                            {c.kind === "added"
                              ? c.source?.dataType
                              : c.kind === "removed"
                                ? c.target?.dataType
                                : c.changes?.join(", ")}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {diff.indexes.length > 0 && (
                    <ul className="mt-1.5 mb-0 space-y-0.5 pl-0 list-none font-mono text-[11px] text-muted-foreground">
                      {diff.indexes.map((idx) => (
                        <li key={idx.name}>
                          {idx.kind === "added" ? "+ INDEX " : "- INDEX "}
                          {idx.name} ({idx.index.columns.join(", ")})
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>

            {/* Migration SQL Preview */}
            <div className="flex flex-col gap-2">
              <span className="text-xs font-semibold text-foreground">
                Generated Migration SQL
              </span>
              <pre className="m-0 max-h-[65vh] flex-1 overflow-auto rounded-md border border-border bg-card p-3 font-mono text-xs leading-relaxed text-foreground">
                {result.migrationSql}
              </pre>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
