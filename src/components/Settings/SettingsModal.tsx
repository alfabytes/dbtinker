import { useEffect, useState } from "react";
import { KeyRound, RotateCcw, Sparkles, SlidersHorizontal } from "lucide-react";
import { ipc, type AiConfigStatus, type AiProvider } from "../../lib/ipc";
import { AI_PROVIDER_DEFAULTS } from "../../lib/ai-assistant";
import {
  ACCENT_PRESETS,
  useSettingsStore,
  type TimestampDisplayMode,
} from "../../state/settings";
import { toast } from "../../state/toast";
import { errorText } from "../DataGrid/cells";
import { Modal } from "../ConnectionModal/Modal";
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

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const settings = useSettingsStore();
  const [tab, setTab] = useState<"general" | "ai">("general");

  const [aiStatus, setAiStatus] = useState<AiConfigStatus | null>(null);
  const [provider, setProvider] = useState<AiProvider>("ollama");
  const [model, setModel] = useState(AI_PROVIDER_DEFAULTS.ollama.defaultModel);
  const [baseUrl, setBaseUrl] = useState(
    AI_PROVIDER_DEFAULTS.ollama.defaultBaseUrl,
  );
  const [apiKey, setApiKey] = useState("");
  const [savingAi, setSavingAi] = useState(false);

  useEffect(() => {
    void ipc
      .aiGetConfig()
      .then((cfg) => {
        setAiStatus(cfg);
        setProvider(cfg.provider);
        setModel(cfg.model);
        setBaseUrl(
          cfg.baseUrl ?? AI_PROVIDER_DEFAULTS[cfg.provider].defaultBaseUrl,
        );
      })
      .catch(() => {});
  }, []);

  async function saveAi(clearKey = false) {
    setSavingAi(true);
    try {
      const updated = await ipc.aiSaveConfig({
        provider,
        model,
        baseUrl: baseUrl.trim() || null,
        apiKey: clearKey ? null : apiKey.trim() || null,
        clearApiKey: clearKey,
      });
      setAiStatus(updated);
      setApiKey("");
      toast.success(
        clearKey ? "API key removed from Keychain" : "AI settings saved",
      );
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSavingAi(false);
    }
  }

  return (
    <Modal
      title="Settings"
      onCancel={onClose}
      className="w-[min(560px,94vw)]"
      flushBody
    >
      <div className="flex items-center gap-1 border-b border-border bg-muted/20 px-5 py-2">
        <Button
          type="button"
          size="sm"
          variant={tab === "general" ? "secondary" : "ghost"}
          onClick={() => setTab("general")}
        >
          <SlidersHorizontal size={12} aria-hidden="true" />
          Editor &amp; Appearance
        </Button>
        <Button
          type="button"
          size="sm"
          variant={tab === "ai" ? "secondary" : "ghost"}
          onClick={() => setTab("ai")}
        >
          <Sparkles size={12} aria-hidden="true" />
          AI Assistant
        </Button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {tab === "general" ? (
          <>
            <div className="space-y-2">
              <Label>Accent Color</Label>
              <div className="flex flex-wrap items-center gap-2">
                {ACCENT_PRESETS.map((preset) => {
                  const active =
                    settings.accentColor.toLowerCase() ===
                    preset.hex.toLowerCase();
                  return (
                    <button
                      key={preset.hex}
                      type="button"
                      className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
                        active
                          ? "border-primary bg-primary/10 font-medium text-foreground"
                          : "border-border bg-card text-muted-foreground hover:text-foreground"
                      }`}
                      onClick={() =>
                        settings.update({ accentColor: preset.hex })
                      }
                    >
                      <span
                        className="size-3 rounded-full"
                        style={{ backgroundColor: preset.hex }}
                        aria-hidden="true"
                      />
                      {preset.name}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="settings-font-size">Editor Font Size</Label>
                <Select
                  value={String(settings.editorFontSize)}
                  onValueChange={(v) =>
                    settings.update({ editorFontSize: Number(v) })
                  }
                >
                  <SelectTrigger id="settings-font-size" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[11, 12, 13, 14, 15, 16, 18].map((px) => (
                      <SelectItem key={px} value={String(px)}>
                        {px}px
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="settings-row-limit">Default Row Limit</Label>
                <Select
                  value={String(settings.defaultRowLimit)}
                  onValueChange={(v) =>
                    settings.update({ defaultRowLimit: Number(v) })
                  }
                >
                  <SelectTrigger id="settings-row-limit" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[100, 500, 1000, 5000].map((limit) => (
                      <SelectItem key={limit} value={String(limit)}>
                        {limit.toLocaleString()} rows
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor="settings-tz">Timestamp Display</Label>
                <Select
                  value={settings.timestampDisplay}
                  onValueChange={(v) =>
                    settings.update({
                      timestampDisplay: v as TimestampDisplayMode,
                    })
                  }
                >
                  <SelectTrigger id="settings-tz" size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="raw">Raw (as stored)</SelectItem>
                    <SelectItem value="utc">UTC</SelectItem>
                    <SelectItem value="local">Local timezone</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              The AI assistant only sends table/column metadata — never row
              data. API keys are stored strictly in your OS Keychain.
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label>Provider</Label>
                <Select
                  value={provider}
                  onValueChange={(v) => {
                    const next = v as AiProvider;
                    setProvider(next);
                    setModel(AI_PROVIDER_DEFAULTS[next].defaultModel);
                    setBaseUrl(AI_PROVIDER_DEFAULTS[next].defaultBaseUrl);
                  }}
                >
                  <SelectTrigger size="sm">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(AI_PROVIDER_DEFAULTS) as AiProvider[]).map(
                      (p) => (
                        <SelectItem key={p} value={p}>
                          {AI_PROVIDER_DEFAULTS[p].label}
                        </SelectItem>
                      ),
                    )}
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="settings-ai-model">Model</Label>
                <Input
                  id="settings-ai-model"
                  value={model}
                  onChange={(e) => setModel(e.target.value)}
                  className="font-mono text-xs"
                />
              </div>
              <div className="col-span-full flex flex-col gap-1.5">
                <Label htmlFor="settings-ai-url">Endpoint Base URL</Label>
                <Input
                  id="settings-ai-url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  className="font-mono text-xs"
                />
              </div>
              <div className="col-span-full flex flex-col gap-1.5">
                <Label
                  htmlFor="settings-ai-key"
                  className="flex items-center gap-1"
                >
                  <KeyRound size={11} aria-hidden="true" />
                  API Key (OS Keychain)
                </Label>
                <div className="flex items-center gap-2">
                  <Input
                    id="settings-ai-key"
                    type="password"
                    value={apiKey}
                    disabled={!AI_PROVIDER_DEFAULTS[provider].requiresKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={
                      !AI_PROVIDER_DEFAULTS[provider].requiresKey
                        ? "Not required for local Ollama"
                        : aiStatus?.provider === provider && aiStatus.hasApiKey
                          ? "Saved in Keychain (leave blank to keep)"
                          : "sk-..."
                    }
                  />
                  {aiStatus?.provider === provider && aiStatus.hasApiKey && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={savingAi}
                      onClick={() => void saveAi(true)}
                    >
                      Clear Key
                    </Button>
                  )}
                </div>
              </div>
            </div>
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                disabled={savingAi}
                onClick={() => void saveAi(false)}
              >
                {savingAi ? "Saving…" : "Save AI Provider"}
              </Button>
            </div>
          </div>
        )}
      </div>

      <div className="modal-actions flex shrink-0 items-center justify-between gap-2 border-t border-border bg-muted/30 px-5 py-3">
        {tab === "general" ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              settings.reset();
              toast.success("Settings reset to defaults");
            }}
          >
            <RotateCcw size={12} aria-hidden="true" />
            Reset Defaults
          </Button>
        ) : (
          <span />
        )}
        <Button type="button" variant="outline" onClick={onClose}>
          Done
        </Button>
      </div>
    </Modal>
  );
}
