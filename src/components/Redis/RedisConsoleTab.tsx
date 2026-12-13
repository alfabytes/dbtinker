import { useState } from "react";
import { Copy, Play, Sparkles, Terminal, Trash2 } from "lucide-react";
import { AiPromptBar } from "../AiAssistant/AiPromptBar";
import {
  ipc,
  type RedisCommandLineResult,
  type RedisConsoleTab as RedisConsoleTabModel,
} from "../../lib/ipc";
import { useConnectionsStore } from "../../state/connections";
import { useWorkspaceStore } from "../../state/workspace";
import { useRedisRefreshStore } from "../../state/redis-events";
import { toast } from "../../state/toast";
import { formatRedisError } from "./redis-tree";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

interface ConsoleEntry extends RedisCommandLineResult {
  id: string;
}

export function RedisConsoleTab({ tab }: { tab: RedisConsoleTabModel }) {
  const connection = useConnectionsStore((state) =>
    tab.connectionId ? state.openConnections[tab.connectionId] : undefined,
  );
  const [commandText, setCommandText] = useState(tab.commandText ?? "");
  const [running, setRunning] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [outputLog, setOutputLog] = useState<ConsoleEntry[]>([]);

  function updateCommand(next: string) {
    setCommandText(next);
    useWorkspaceStore.getState().updateTab(tab.id, { commandText: next });
  }

  async function runCommands() {
    if (!tab.connectionId || !commandText.trim() || running) return;
    setRunning(true);
    const startedAt = Date.now();
    try {
      const batch = await ipc.redisExecuteCommand(
        tab.connectionId,
        commandText,
      );
      const nextEntries: ConsoleEntry[] = batch.results.map((item) => ({
        ...item,
        id: crypto.randomUUID(),
      }));
      setOutputLog((prev) => [...prev, ...nextEntries]);
      setHistory((prev) => {
        const trimmed = commandText.trim();
        return prev[prev.length - 1] === trimmed ? prev : [...prev, trimmed];
      });
      setHistoryIdx(-1);
      if (batch.results.some((item) => !item.isError)) {
        useRedisRefreshStore.getState().bump(tab.connectionId);
      }
    } catch (err) {
      const message = formatRedisError(err);
      setOutputLog((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          command: commandText.trim().split("\n")[0] ?? commandText.trim(),
          output: message,
          isError: true,
          elapsedMs: Date.now() - startedAt,
        },
      ]);
      toast.error(message);
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-[var(--surface)] px-3 py-2">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 px-3 text-xs"
            disabled={running || !commandText.trim()}
            onClick={() => void runCommands()}
          >
            <Play size={12} />
            <span>{running ? "Running…" : "Run"}</span>
            <kbd className="ml-1 rounded bg-white/15 px-1 text-[10px]">⌘↵</kbd>
          </Button>

          {connection?.readOnly && (
            <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-600 dark:text-amber-400">
              Read-only
            </span>
          )}
        </div>

        <div className="flex items-center gap-2">
          <span className="hidden text-[11px] text-muted-foreground sm:inline">
            One command per line · ↑/↓ history
          </span>
          <Button
            type="button"
            variant={aiOpen ? "secondary" : "outline"}
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            onClick={() => setAiOpen((v) => !v)}
          >
            <Sparkles size={12} />
            AI
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
            disabled={outputLog.length === 0}
            onClick={() => setOutputLog([])}
          >
            <Trash2 size={12} />
            Clear
          </Button>
        </div>
      </div>

      {aiOpen && (
        <AiPromptBar
          engine="redis"
          currentQuery={commandText}
          onReplace={(next) => updateCommand(next)}
          onInsert={(next) =>
            updateCommand(`${commandText}\n${next}`.trimStart())
          }
          onClose={() => setAiOpen(false)}
        />
      )}

      <div className="shrink-0 border-b border-border p-3">
        <Textarea
          aria-label="Redis command input"
          rows={4}
          placeholder={`PING\nGET user:1001\nHGETALL session:abc`}
          value={commandText}
          onChange={(e) => updateCommand(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void runCommands();
              return;
            }
            if (
              !commandText.includes("\n") &&
              history.length > 0 &&
              (e.key === "ArrowUp" || e.key === "ArrowDown")
            ) {
              e.preventDefault();
              if (e.key === "ArrowUp") {
                const nextIdx =
                  historyIdx < 0
                    ? history.length - 1
                    : Math.max(0, historyIdx - 1);
                setHistoryIdx(nextIdx);
                updateCommand(history[nextIdx]!);
              } else {
                if (historyIdx < 0) return;
                const nextIdx = historyIdx + 1;
                if (nextIdx >= history.length) {
                  setHistoryIdx(-1);
                  updateCommand("");
                } else {
                  setHistoryIdx(nextIdx);
                  updateCommand(history[nextIdx]!);
                }
              }
            }
          }}
          className="font-mono text-xs leading-relaxed"
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto p-3 font-mono text-xs">
        {outputLog.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1.5 text-center font-sans text-xs text-muted-foreground">
            <Terminal size={22} strokeWidth={1.4} />
            <p className="m-0">Run Redis commands with ⌘↵ / Ctrl+Enter.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {outputLog.map((entry) => (
              <div
                key={entry.id}
                className="rounded-md border border-border bg-[var(--surface)]"
              >
                <div className="flex items-center justify-between gap-2 border-b border-border/60 px-2.5 py-1 text-[11px]">
                  <span className="truncate font-semibold text-foreground">
                    &gt; {entry.command}
                  </span>
                  <div className="flex shrink-0 items-center gap-2 text-muted-foreground">
                    <span className="tabular-nums">{entry.elapsedMs}ms</span>
                    <button
                      type="button"
                      aria-label="Copy output"
                      className="inline-flex size-5 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:bg-accent hover:text-foreground"
                      onClick={() => {
                        void navigator.clipboard?.writeText(entry.output);
                        toast.success("Output copied");
                      }}
                    >
                      <Copy size={11} />
                    </button>
                  </div>
                </div>
                <pre
                  className={cn(
                    "m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words px-2.5 py-2 text-xs leading-relaxed",
                    entry.isError ? "text-destructive" : "text-foreground/90",
                  )}
                >
                  {entry.output}
                </pre>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
