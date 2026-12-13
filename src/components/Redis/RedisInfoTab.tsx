import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Cpu,
  Database,
  Gauge,
  HardDrive,
  RefreshCw,
  Server,
  Users,
} from "lucide-react";
import {
  ipc,
  type RedisInfoTab as RedisInfoTabModel,
  type RedisServerInfo,
} from "../../lib/ipc";
import { REFRESH_SPIN_CLASS, useMinSpin } from "../../lib/useMinSpin";
import { useConnectionsStore } from "../../state/connections";
import { formatRedisError, formatTtl, formatUptime } from "./redis-tree";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export function RedisInfoTab({
  tab,
  onSwitchDatabase,
}: {
  tab: RedisInfoTabModel;
  onSwitchDatabase?: (connectionId: string, database: string) => void;
}) {
  const connection = useConnectionsStore((state) =>
    tab.connectionId ? state.openConnections[tab.connectionId] : undefined,
  );
  const [info, setInfo] = useState<RedisServerInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const { spinning } = useMinSpin(loading);

  const loadInfo = useCallback(async () => {
    if (!tab.connectionId) return;
    setLoading(true);
    setError("");
    try {
      const next = await ipc.redisGetInfo(tab.connectionId);
      setInfo(next);
    } catch (err) {
      setError(formatRedisError(err));
    } finally {
      setLoading(false);
    }
  }, [tab.connectionId]);

  useEffect(() => {
    void loadInfo();
  }, [loadInfo]);

  const totalLookups = info ? info.keyspaceHits + info.keyspaceMisses : 0;
  const hitRate =
    totalLookups > 0 && info ? (info.keyspaceHits / totalLookups) * 100 : null;
  const maxMemoryLabel =
    !info?.maxmemoryHuman || info.maxmemoryHuman === "0B"
      ? "Unlimited"
      : info.maxmemoryHuman;
  const highFragmentation =
    info?.memFragmentationRatio != null && info.memFragmentationRatio > 1.5;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-[var(--surface)] px-4 py-2.5">
        <div className="flex items-center gap-2">
          <Activity size={14} className="text-primary" />
          <span className="text-xs font-semibold text-foreground">
            Redis Server Info
          </span>
          {info && (
            <span className="rounded bg-secondary px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
              {info.version} · {info.mode}
            </span>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-7 gap-1.5 px-2.5 text-xs"
          disabled={loading}
          onClick={() => void loadInfo()}
        >
          <RefreshCw
            size={12}
            className={spinning ? REFRESH_SPIN_CLASS : undefined}
          />
          Refresh
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-4">
        {error ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            {error}
          </div>
        ) : !info ? (
          <p className="text-xs text-muted-foreground">Loading server info…</p>
        ) : (
          <div className="mx-auto flex max-w-4xl flex-col gap-4">
            {/* Metric cards */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-border bg-card p-3.5">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Used Memory</span>
                  <HardDrive size={13} />
                </div>
                <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                  {info.usedMemoryHuman}
                </div>
                <div className="mt-1 text-[11px] text-muted-foreground">
                  Peak: <span className="font-mono">{info.usedMemoryPeakHuman}</span>{" "}
                  · Max: <span className="font-mono">{maxMemoryLabel}</span>
                </div>
              </div>

              <div className="rounded-lg border border-border bg-card p-3.5">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Throughput</span>
                  <Gauge size={13} />
                </div>
                <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                  {info.instantaneousOpsPerSec.toLocaleString()} ops/s
                </div>
                <div className="mt-1 text-[11px] tabular-nums text-muted-foreground">
                  Total: {info.totalCommandsProcessed.toLocaleString()} cmds
                </div>
              </div>

              <div className="rounded-lg border border-border bg-card p-3.5">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Cache Hit Rate</span>
                  <Cpu size={13} />
                </div>
                <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                  {hitRate == null ? "—" : `${hitRate.toFixed(1)}%`}
                </div>
                <div className="mt-1 text-[11px] tabular-nums text-muted-foreground">
                  {info.keyspaceHits.toLocaleString()} hits ·{" "}
                  {info.keyspaceMisses.toLocaleString()} misses
                </div>
              </div>

              <div className="rounded-lg border border-border bg-card p-3.5">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>Clients &amp; Uptime</span>
                  <Users size={13} />
                </div>
                <div className="mt-1.5 font-mono text-lg font-semibold tabular-nums text-foreground">
                  {info.connectedClients.toLocaleString()} clients
                </div>
                <div className="mt-1 text-[11px] tabular-nums text-muted-foreground">
                  Up {formatUptime(info.uptimeSeconds)}
                </div>
              </div>
            </div>

            {/* Server details strip */}
            <div className="rounded-lg border border-border bg-card p-3.5">
              <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-foreground">
                <Server size={13} className="text-muted-foreground" />
                Server Details
              </div>
              <div className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
                <div>
                  <span className="text-muted-foreground">Version: </span>
                  <span className="font-mono">{info.version}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Mode: </span>
                  <span className="font-mono">{info.mode}</span>
                </div>
                <div>
                  <span className="text-muted-foreground">Fragmentation: </span>
                  <span
                    className={cn(
                      "font-mono tabular-nums",
                      highFragmentation && "text-amber-500 font-semibold",
                    )}
                  >
                    {info.memFragmentationRatio != null
                      ? info.memFragmentationRatio.toFixed(2)
                      : "—"}
                  </span>
                </div>
                {info.os && (
                  <div className="sm:col-span-3">
                    <span className="text-muted-foreground">OS: </span>
                    <span className="font-mono text-[11px]">{info.os}</span>
                  </div>
                )}
              </div>
            </div>

            {/* Keyspace table */}
            <div className="rounded-lg border border-border bg-card">
              <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Database size={13} className="text-muted-foreground" />
                  Keyspace
                </div>
                <span className="text-[11px] text-muted-foreground">
                  {info.keyspace.length} active{" "}
                  {info.keyspace.length === 1 ? "database" : "databases"}
                </span>
              </div>
              {info.keyspace.length === 0 ? (
                <p className="px-3.5 py-4 text-xs text-muted-foreground">
                  No databases currently contain keys.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-border bg-[var(--surface-elevated)] text-[11px] text-muted-foreground">
                        <th className="px-3.5 py-2 font-medium">Database</th>
                        <th className="px-3.5 py-2 font-medium text-right">
                          Keys
                        </th>
                        <th className="px-3.5 py-2 font-medium text-right">
                          Expires
                        </th>
                        <th className="px-3.5 py-2 font-medium text-right">
                          Avg TTL
                        </th>
                        <th className="px-3.5 py-2 font-medium text-right">
                          Action
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {info.keyspace.map((entry) => {
                        const isCurrent = connection?.database === entry.db;
                        return (
                          <tr
                            key={entry.db}
                            className="border-b border-border last:border-b-0 hover:bg-muted/40"
                          >
                            <td className="px-3.5 py-2 font-mono font-medium">
                              {entry.db}
                              {isCurrent && (
                                <span className="ml-2 rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-sans text-primary">
                                  active
                                </span>
                              )}
                            </td>
                            <td className="px-3.5 py-2 text-right font-mono tabular-nums">
                              {entry.keys.toLocaleString()}
                            </td>
                            <td className="px-3.5 py-2 text-right font-mono tabular-nums">
                              {entry.expires.toLocaleString()}
                            </td>
                            <td className="px-3.5 py-2 text-right font-mono tabular-nums text-muted-foreground">
                              {entry.avgTtlMs > 0
                                ? formatTtl(Math.round(entry.avgTtlMs / 1000))
                                : "—"}
                            </td>
                            <td className="px-3.5 py-2 text-right">
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                className="h-6 px-2 text-[11px]"
                                disabled={
                                  isCurrent ||
                                  !tab.connectionId ||
                                  !onSwitchDatabase
                                }
                                onClick={() => {
                                  if (tab.connectionId && onSwitchDatabase) {
                                    onSwitchDatabase(tab.connectionId, entry.db);
                                  }
                                }}
                              >
                                {isCurrent ? "Current" : "Switch"}
                              </Button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
