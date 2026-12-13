import { useEffect, useState } from "react";
import {
  Check,
  KeyRound,
  Loader2,
  Settings2,
  Sparkles,
  X,
} from "lucide-react";
import {
  ipc,
  type AiConfigStatus,
  type AiProvider,
  type AiQueryResponse,
  type Engine,
} from "../../lib/ipc";
import { AI_PROVIDER_DEFAULTS } from "../../lib/ai-assistant";
import { errorText } from "../DataGrid/cells";
import { toast } from "../../state/toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface AiPromptBarProps {
  engine: Engine;
  mode?: "generate" | "fix" | "optimize";
  initialPrompt?: string;
  currentQuery?: string;
  errorMessage?: string;
  schemaContext?: string;
  onReplace: (query: string) => void;
  onInsert?: (query: string) => void;
  onClose: () => void;
}

export function AiPromptBar({
  engine,
  mode = "generate",
  initialPrompt = "",
  currentQuery,
  errorMessage,
  schemaContext,
  onReplace,
  onInsert,
  onClose,
}: AiPromptBarProps) {
  const [prompt, setPrompt] = useState(initialPrompt);
  const [activeMode, setActiveMode] = useState<"generate" | "fix" | "optimize">(
    mode,
  );
  const [config, setConfig] = useState<AiConfigStatus | null>(null);
  const [showConfig, setShowConfig] = useState(false);
  const [cfgProvider, setCfgProvider] = useState<AiProvider>("ollama");
  const [cfgModel, setCfgModel] = useState(AI_PROVIDER_DEFAULTS.ollama.defaultModel);
  const [cfgBaseUrl, setCfgBaseUrl] = useState(AI_PROVIDER_DEFAULTS.ollama.defaultBaseUrl);
  const [cfgApiKey, setCfgApiKey] = useState("");
  const [savingConfig, setSavingConfig] = useState(false);

  const [generating, setGenerating] = useState(false);
  const [result, setResult] = useState<AiQueryResponse | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    setActiveMode(mode);
    if (initialPrompt) setPrompt(initialPrompt);
  }, [mode, initialPrompt]);

  useEffect(() => {
    void ipc
      .aiGetConfig()
      .then((loaded) => {
        setConfig(loaded);
        setCfgProvider(loaded.provider);
        setCfgModel(loaded.model);
        setCfgBaseUrl(
          loaded.baseUrl ?? AI_PROVIDER_DEFAULTS[loaded.provider].defaultBaseUrl,
        );
      })
      .catch(() => {});
  }, []);

  async function saveConfig(event: React.FormEvent) {
    event.preventDefault();
    setSavingConfig(true);
    setError("");
    try {
      const updated = await ipc.aiSaveConfig({
        provider: cfgProvider,
        model: cfgModel,
        baseUrl: cfgBaseUrl.trim() || null,
        apiKey: cfgApiKey.trim() || null,
      });
      setConfig(updated);
      setCfgApiKey("");
      setShowConfig(false);
      toast.success(
        `AI provider saved (${AI_PROVIDER_DEFAULTS[updated.provider].label} · ${updated.model})`,
      );
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSavingConfig(false);
    }
  }

  async function runAi(event?: React.FormEvent) {
    event?.preventDefault();
    if (generating) return;
    if (activeMode === "generate" && !prompt.trim()) return;
    setGenerating(true);
    setError("");
    setResult(null);
    try {
      const response = await ipc.aiGenerateQuery({
        mode: activeMode,
        engine,
        prompt:
          prompt.trim() ||
          (activeMode === "fix"
            ? "Fix this query error."
            : "Optimize this query."),
        currentQuery: currentQuery || null,
        errorMessage: errorMessage || null,
        schemaContext: schemaContext || null,
      });
      setResult(response);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setGenerating(false);
    }
  }

  return (
    <div
      className="border-b border-primary/30 bg-primary/[0.04] px-3 py-2 text-xs"
      role="region"
      aria-label="AI Query Assistant"
    >
      <form onSubmit={(e) => void runAi(e)} className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-[11px] font-medium text-primary">
          <Sparkles size={11} aria-hidden="true" />
          AI{" "}
          {activeMode === "fix"
            ? "Fix"
            : activeMode === "optimize"
              ? "Optimize"
              : "Generate"}
        </span>

        <Input
          autoFocus
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          disabled={generating}
          placeholder={
            activeMode === "fix"
              ? "Optional notes for fixing the error…"
              : activeMode === "optimize"
                ? "Optional optimization goal…"
                : "Describe the query in plain English (schema metadata only — never row data)…"
          }
          aria-label="AI prompt"
          className="h-7 min-w-[240px] flex-1 text-xs"
        />

        <Button
          type="submit"
          size="sm"
          className="h-7 text-xs"
          disabled={generating || (activeMode === "generate" && !prompt.trim())}
        >
          {generating ? (
            <>
              <Loader2 size={12} className="animate-spin" aria-hidden="true" />
              Thinking…
            </>
          ) : (
            <>
              <Sparkles size={11} aria-hidden="true" />
              Ask AI
            </>
          )}
        </Button>

        <Button
          type="button"
          size="sm"
          variant={showConfig ? "secondary" : "outline"}
          className="h-7 gap-1 px-2 text-[11px]"
          title="Configure local Ollama or BYOK API key (stored in OS Keychain)"
          onClick={() => setShowConfig((v) => !v)}
        >
          <Settings2 size={11} aria-hidden="true" />
          {config ? `${config.provider} · ${config.model}` : "Provider"}
        </Button>

        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-7"
          aria-label="Close AI bar"
          onClick={onClose}
        >
          <X size={13} />
        </Button>
      </form>

      {showConfig && (
        <form
          onSubmit={(e) => void saveConfig(e)}
          className="mt-2 grid grid-cols-1 gap-2 rounded-md border border-border bg-card p-2.5 sm:grid-cols-4"
        >
          <div className="flex flex-col gap-1">
            <Label className="text-[11px]">Provider</Label>
            <Select
              value={cfgProvider}
              onValueChange={(v) => {
                const next = v as AiProvider;
                setCfgProvider(next);
                setCfgModel(AI_PROVIDER_DEFAULTS[next].defaultModel);
                setCfgBaseUrl(AI_PROVIDER_DEFAULTS[next].defaultBaseUrl);
              }}
            >
              <SelectTrigger size="sm" className="h-7 text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(Object.keys(AI_PROVIDER_DEFAULTS) as AiProvider[]).map((p) => (
                  <SelectItem key={p} value={p}>
                    {AI_PROVIDER_DEFAULTS[p].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1">
            <Label className="text-[11px]">Model</Label>
            <Input
              value={cfgModel}
              onChange={(e) => setCfgModel(e.target.value)}
              className="h-7 font-mono text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label className="text-[11px]">Endpoint URL</Label>
            <Input
              value={cfgBaseUrl}
              onChange={(e) => setCfgBaseUrl(e.target.value)}
              className="h-7 font-mono text-xs"
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label className="flex items-center gap-1 text-[11px]">
              <KeyRound size={10} aria-hidden="true" />
              API Key (Keychain)
            </Label>
            <div className="flex items-center gap-1">
              <Input
                type="password"
                value={cfgApiKey}
                onChange={(e) => setCfgApiKey(e.target.value)}
                disabled={!AI_PROVIDER_DEFAULTS[cfgProvider].requiresKey}
                placeholder={
                  !AI_PROVIDER_DEFAULTS[cfgProvider].requiresKey
                    ? "Not needed for Ollama"
                    : config?.provider === cfgProvider && config.hasApiKey
                      ? "Saved in Keychain (leave blank to keep)"
                      : "Paste API key…"
                }
                className="h-7 text-xs"
              />
              <Button
                type="submit"
                size="sm"
                className="h-7 shrink-0 text-xs"
                disabled={savingConfig}
              >
                Save
              </Button>
            </div>
          </div>
        </form>
      )}

      {error && (
        <div role="alert" className="mt-2 rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
          {error}
        </div>
      )}

      {result && (
        <div className="mt-2 rounded-md border border-border bg-card p-2.5">
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">
              Proposed query ({result.provider} · {result.model}) — review before applying
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="default"
                className="h-6 px-2 text-[11px]"
                onClick={() => {
                  onReplace(result.query);
                  setResult(null);
                  onClose();
                }}
              >
                <Check size={11} aria-hidden="true" />
                Replace Editor
              </Button>
              {onInsert && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-6 px-2 text-[11px]"
                  onClick={() => {
                    onInsert(result.query);
                    setResult(null);
                    onClose();
                  }}
                >
                  Append
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-6 px-2 text-[11px]"
                onClick={() => setResult(null)}
              >
                Discard
              </Button>
            </div>
          </div>
          <pre className="max-h-48 overflow-auto rounded bg-muted/50 p-2 font-mono text-xs text-foreground">
            {result.query}
          </pre>
          {result.explanation && (
            <p className="mt-1.5 text-[11px] text-muted-foreground">
              {result.explanation}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
