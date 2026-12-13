import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  HardDrive,
  OctagonX,
  Pause,
  Play,
  RefreshCw,
  Search,
} from "lucide-react";
import type {
  ActiveConnection,
  MonitorTab as MonitorTabModel,
} from "../../lib/ipc";
import {
  fetchActiveProcesses,
  fetchStorageStats,
  formatStorageBytes,
  killActiveProcess,
  type ActiveProcessRow,
  type StorageStatsSummary,
} from "../../lib/server-monitor";
import { confirmProductionWrite } from "../../lib/safety-guard";
import { useConnectionsStore } from "../../state/connections";
import { useWorkspaceStore } from "../../state/workspace";
import { toast } from "../../state/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export function openMonitorTab(connection: ActiveConnection, paneId?: string) {
  useWorkspaceStore.getState().openTab(
    {
      id: `monitor:${connection.profileId}`,
      type: "monitor",
      title: "Server Monitor",
      profileId: connection.profileId,
      connectionId: connection.connectionId,
      disconnected: false,
    },
    paneId,
  );
}

export function MonitorTab({ tab }: { tab: MonitorTabModel }) {
  const connection = useConnectionsStore((state) =>
    tab.connectionId ? state.openConnections[tab.connectionId] : undefined,
  );
  const [section, setSection] = useState<"processes" | "storage">("processes");
  const [processes, setProcesses] = useState<ActiveProcessRow[]>([]);
  const [storage, setStorage] = useState<StorageStatsSummary | null>(null);
  const [filter, setFilter] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    if (!connection) return;
    setLoading(true);
    setError("");
    try {
      if (section === "processes") {
        const list = await fetchActiveProcesses(connection);
        setProcesses(list);
      } else {
        const stats = await fetchStorageStats(connection);
        setStorage(stats);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [connection, section]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!autoRefresh) return;
    const timer = setInterval(() => {
      void refresh();
    }, 3000);
    return () => clearInterval(timer);
  }, [autoRefresh, refresh]);

  const filteredProcesses = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return processes;
    return processes.filter((p) =>
      `${p.pid} ${p.user} ${p.database} ${p.state} ${p.query}`
        .toLowerCase()
        .includes(q),
    );
  }, [processes, filter]);

  const filteredTables = useMemo(() => {
    const tables = storage?.tables ?? [];
    const q = filter.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter((t) =>
      `${t.schema}.${t.name}`.toLowerCase().includes(q),
    );
  }, [storage, filter]);

  const maxBytes = useMemo(
    () => Math.max(1, ...filteredTables.map((t) => t.totalBytes)),
    [filteredTables],
  );

  async function handleKill(row: ActiveProcessRow) {
    if (!connection || connection.readOnly) return;
    const confirmed = confirmProductionWrite(
      connection,
      `Cancel/kill process ${row.pid} (${row.query.slice(0, 80)})`,
    );
    if (!confirmed) return;
    if (
      !window.confirm(
        `Cancel / kill process ${row.pid}?`,
      )
    ) {
      return;
    }
    try {
      await killActiveProcess(connection, row.pid);
      toast.success(`Cancelled process ${row.pid}`);
      await refresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  if (!connection) {
    return (
      <div className="p-6 text-xs text-muted-foreground">
        Connect to a database to inspect live activity and storage.
      </div>
    );
  }

  return (
    <section
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      aria-label="Server Monitor"
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3 py-2">
        <div className="flex items-center gap-1" role="tablist" aria-label="Monitor views">
          <Button
            type="button"
            role="tab"
            size="sm"
            variant={section === "processes" ? "secondary" : "ghost"}
            aria-selected={section === "processes"}
            onClick={() => setSection("processes")}
          >
            <Activity size={12} aria-hidden="true" />
            Active Queries
          </Button>
          <Button
            type="button"
            role="tab"
            size="sm"
            variant={section === "storage" ? "secondary" : "ghost"}
            aria-selected={section === "storage"}
            onClick={() => setSection("storage")}
          >
            <HardDrive size={12} aria-hidden="true" />
            Storage &amp; Sizes
          </Button>
        </div>

        <div className="relative ml-2 w-56">
          <Search
            size={12}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={
              section === "processes" ? "Filter queries or PID…" : "Filter tables…"
            }
            className="h-7 pl-7 text-xs"
          />
        </div>

        <div className="ml-auto flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant={autoRefresh ? "secondary" : "outline"}
            className="h-7 text-xs"
            onClick={() => setAutoRefresh((v) => !v)}
          >
            {autoRefresh ? (
              <Pause size={12} aria-hidden="true" />
            ) : (
              <Play size={12} aria-hidden="true" />
            )}
            {autoRefresh ? "Auto (3s)" : "Auto-refresh"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            disabled={loading}
            onClick={() => void refresh()}
          >
            <RefreshCw
              size={12}
              className={loading ? "animate-spin" : ""}
              aria-hidden="true"
            />
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" className="mx-3 mt-2 rounded border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {section === "processes" ? (
          connection.engine === "sqlite" || connection.engine === "duckdb" ? (
            <p className="text-xs text-muted-foreground">
              Embedded {connection.engine} connections run in-process without a
              remote server process list. Switch to{" "}
              <strong>Storage &amp; Sizes</strong> to inspect table sizes.
            </p>
          ) : filteredProcesses.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {loading ? "Loading active queries…" : "No active sessions found."}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-md border border-border">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="bg-muted/40 text-[11px] text-muted-foreground">
                  <tr>
                    <th className="px-2.5 py-1.5 font-medium">PID</th>
                    <th className="px-2.5 py-1.5 font-medium">User</th>
                    <th className="px-2.5 py-1.5 font-medium">DB</th>
                    <th className="px-2.5 py-1.5 font-medium">State</th>
                    <th className="px-2.5 py-1.5 font-medium">Duration</th>
                    <th className="px-2.5 py-1.5 font-medium">Query / Command</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border font-mono text-[11px]">
                  {filteredProcesses.map((proc, idx) => (
                    <tr key={`${proc.pid}-${idx}`} className="hover:bg-muted/30">
                      <td className="px-2.5 py-1.5">{proc.pid}</td>
                      <td className="px-2.5 py-1.5">{proc.user || "—"}</td>
                      <td className="px-2.5 py-1.5">{proc.database || "—"}</td>
                      <td className="px-2.5 py-1.5">
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px]">
                          {proc.state || "—"}
                        </span>
                      </td>
                      <td className="px-2.5 py-1.5">
                        {proc.durationSec != null
                          ? `${proc.durationSec.toFixed(1)}s`
                          : "—"}
                      </td>
                      <td className="max-w-[420px] truncate px-2.5 py-1.5" title={proc.query}>
                        {proc.query || "—"}
                      </td>
                      <td className="px-2.5 py-1.5 text-right">
                        {proc.canKill && !connection.readOnly && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="h-6 px-2 text-[11px] text-destructive hover:bg-destructive/10 hover:text-destructive"
                            aria-label={`Kill process ${proc.pid}`}
                            onClick={() => void handleKill(proc)}
                          >
                            <OctagonX size={11} aria-hidden="true" />
                            Kill
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : (
          <div className="space-y-3">
            {storage && (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div className="rounded-md border border-border bg-card p-3">
                  <div className="text-[11px] text-muted-foreground">Total Tracked Size</div>
                  <div className="mt-1 font-mono text-base font-semibold">
                    {storage.totalBytes > 0
                      ? formatStorageBytes(storage.totalBytes)
                      : "N/A"}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-card p-3">
                  <div className="text-[11px] text-muted-foreground">Cache Hit Ratio</div>
                  <div className="mt-1 font-mono text-base font-semibold">
                    {storage.cacheHitRatio != null
                      ? `${storage.cacheHitRatio}%`
                      : "N/A"}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-card p-3">
                  <div className="text-[11px] text-muted-foreground">Objects Listed</div>
                  <div className="mt-1 font-mono text-base font-semibold">
                    {storage.tables.length}
                  </div>
                </div>
              </div>
            )}

            {storage?.note && (
              <p className="text-xs text-muted-foreground">{storage.note}</p>
            )}

            {filteredTables.length > 0 && (
              <div className="space-y-2">
                {filteredTables.map((item) => {
                  const pct =
                    item.totalBytes > 0
                      ? Math.max(2, Math.round((item.totalBytes / maxBytes) * 100))
                      : 0;
                  const dataPct =
                    item.totalBytes > 0
                      ? Math.round((item.dataBytes / item.totalBytes) * 100)
                      : 100;
                  return (
                    <div
                      key={`${item.schema}.${item.name}`}
                      className="rounded-md border border-border bg-card px-3 py-2 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-mono font-medium">
                          {item.schema ? `${item.schema}.` : ""}
                          {item.name}
                        </span>
                        <span className="flex shrink-0 items-center gap-3 font-mono text-[11px] text-muted-foreground">
                          {item.estimatedRows != null && (
                            <span>{item.estimatedRows.toLocaleString()} rows</span>
                          )}
                          {item.totalBytes > 0 && (
                            <span className="text-foreground">
                              {formatStorageBytes(item.totalBytes)} (data{" "}
                              {formatStorageBytes(item.dataBytes)} · idx{" "}
                              {formatStorageBytes(item.indexBytes)})
                            </span>
                          )}
                        </span>
                      </div>
                      {pct > 0 && (
                        <div className="mt-1.5 flex h-1.5 w-full overflow-hidden rounded-full bg-muted">
                          <div
                            className="h-full bg-primary"
                            style={{ width: `${(pct * dataPct) / 100}%` }}
                          />
                          <div
                            className="h-full bg-amber-500/80"
                            style={{ width: `${(pct * (100 - dataPct)) / 100}%` }}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
