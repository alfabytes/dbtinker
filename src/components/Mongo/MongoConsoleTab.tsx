import { useState } from "react";
import { Copy, Play, Sparkles, Terminal, Trash2 } from "lucide-react";
import { AiPromptBar } from "../AiAssistant/AiPromptBar";
import {
  ipc,
  type MongoCommandResult,
  type MongoConsoleTab as MongoConsoleTabModel,
} from "../../lib/ipc";
import { useWorkspaceStore } from "../../state/workspace";
import { toast } from "../../state/toast";
import { formatMongoError } from "./mongo-helpers";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

const PRESETS: { label: string; command: string }[] = [
  { label: "ping", command: '{\n  "ping": 1\n}' },
  { label: "dbStats", command: '{\n  "dbStats": 1\n}' },
  { label: "listCollections", command: '{\n  "listCollections": 1\n}' },
  { label: "serverStatus", command: '{\n  "serverStatus": 1\n}' },
];

export function MongoConsoleTab({ tab }: { tab: MongoConsoleTabModel }) {
  const [commandJson, setCommandJson] = useState(
    tab.commandJson || '{\n  "ping": 1\n}',
  );
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<MongoCommandResult | null>(null);
  const [error, setError] = useState("");
  const [aiOpen, setAiOpen] = useState(false);

  async function runCommand() {
    if (!tab.connectionId || running) return;
    const trimmed = commandJson.trim();
    if (!trimmed) return;
    useWorkspaceStore
      .getState()
      .updateTab(tab.id, { commandJson: trimmed });
    setRunning(true);
    setError("");
    try {
      const res = await ipc.mongoRunCommand(tab.connectionId, trimmed);
      setResult(res);
    } catch (err) {
      setResult(null);
      setError(formatMongoError(err));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-[var(--surface)] px-3 py-2">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            className="h-7 gap-1.5 px-3 text-xs"
            disabled={running || !tab.connectionId || !commandJson.trim()}
            onClick={() => void runCommand()}
          >
            <Play size={12} />
            <span>{running ? "Running…" : "Run Command"}</span>
            <kbd className="ml-0.5 rounded bg-white/15 px-1 py-0.5 text-[10px] font-normal">
              ⌘↵
            </kbd>
          </Button>
          <div className="flex items-center gap-1">
            {PRESETS.map((preset) => (
              <Button
                key={preset.label}
                type="button"
                variant="secondary"
                size="sm"
                className="h-6 px-2 font-mono text-[10px]"
                onClick={() => setCommandJson(preset.command)}
              >
                {preset.label}
              </Button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {result && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => {
                void navigator.clipboard?.writeText(result.outputJson);
                toast.success("Result copied");
              }}
            >
              <Copy size={12} />
              Copy
            </Button>
          )}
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
            onClick={() => {
              setResult(null);
              setError("");
            }}
          >
            <Trash2 size={12} />
            Clear
          </Button>
        </div>
      </div>

      {aiOpen && (
        <AiPromptBar
          engine="mongo"
          currentQuery={commandJson}
          errorMessage={error || undefined}
          onReplace={(next) => setCommandJson(next)}
          onClose={() => setAiOpen(false)}
        />
      )}

      <div className="border-b border-border p-3">
        <Textarea
          aria-label="MongoDB command JSON"
          rows={6}
          value={commandJson}
          onChange={(e) => setCommandJson(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void runCommand();
            }
          }}
          placeholder='{ "aggregate": "orders", "pipeline": [{ "$limit": 10 }], "cursor": {} }'
          className="resize-y font-mono text-xs leading-relaxed"
        />
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-3">
        {error ? (
          <div
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 p-3 font-mono text-xs text-destructive"
          >
            {error}
          </div>
        ) : result ? (
          <div className="space-y-2">
            <div className="text-[11px] tabular-nums text-muted-foreground">
              Completed in {result.elapsedMs}ms
            </div>
            <pre className="m-0 rounded-md border border-border bg-card p-3 font-mono text-xs leading-relaxed text-foreground">
              {result.outputJson}
            </pre>
          </div>
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
            <Terminal size={20} />
            <p className="m-0">
              Run MongoDB database commands as JSON with ⌘↵ / Ctrl+Enter.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
