import { useEffect, useMemo, useRef, useState } from "react";
import { Radio, Send, Square, Trash2 } from "lucide-react";
import {
  ipc,
  type RedisPubSubMessage,
  type RedisPubSubTab as RedisPubSubTabModel,
} from "../../lib/ipc";
import { useConnectionsStore } from "../../state/connections";
import { toast } from "../../state/toast";
import { formatRedisError } from "./redis-tree";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const MAX_MESSAGES = 500;

export function RedisPubSubTab({ tab }: { tab: RedisPubSubTabModel }) {
  const connection = useConnectionsStore((state) =>
    tab.connectionId ? state.openConnections[tab.connectionId] : undefined,
  );
  const subIdRef = useRef(`pubsub:${tab.id}`);
  const [channelsInput, setChannelsInput] = useState("*");
  const [isPattern, setIsPattern] = useState(true);
  const [listening, setListening] = useState(false);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("");
  const [messages, setMessages] = useState<RedisPubSubMessage[]>([]);
  const [pubChannel, setPubChannel] = useState("notifications");
  const [pubPayload, setPubPayload] = useState('{"event": "ping"}');
  const [publishing, setPublishing] = useState(false);

  useEffect(() => {
    const subId = subIdRef.current;
    let active = true;
    let unlisten: (() => void) | undefined;
    void ipc
      .onRedisPubSubMessage((msg) => {
        if (!active || msg.subId !== subId) return;
        setMessages((prev) => [msg, ...prev].slice(0, MAX_MESSAGES));
      })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => {});

    return () => {
      active = false;
      unlisten?.();
      void ipc.redisPubsubStop(subId).catch(() => {});
    };
  }, []);

  async function toggleSubscribe() {
    if (!tab.connectionId || busy) return;
    setBusy(true);
    try {
      if (listening) {
        await ipc.redisPubsubStop(subIdRef.current);
        setListening(false);
      } else {
        const channels = channelsInput
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        await ipc.redisPubsubStart(
          tab.connectionId,
          subIdRef.current,
          channels,
          isPattern,
        );
        setListening(true);
      }
    } catch (err) {
      toast.error(formatRedisError(err));
    } finally {
      setBusy(false);
    }
  }

  async function handlePublish(event: React.FormEvent) {
    event.preventDefault();
    if (!tab.connectionId || !pubChannel.trim() || publishing) return;
    setPublishing(true);
    try {
      const receivers = await ipc.redisPublish(
        tab.connectionId,
        pubChannel.trim(),
        pubPayload,
      );
      toast.success(
        `Published to "${pubChannel.trim()}" (${receivers} ${receivers === 1 ? "subscriber" : "subscribers"})`,
      );
    } catch (err) {
      toast.error(formatRedisError(err));
    } finally {
      setPublishing(false);
    }
  }

  const visibleMessages = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return messages;
    return messages.filter((m) =>
      `${m.channel} ${m.payload}`.toLowerCase().includes(q),
    );
  }, [messages, filter]);

  return (
    <section
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
      aria-label="Redis Pub/Sub"
    >
      {/* Subscribe bar */}
      <div className="flex flex-wrap items-center gap-2 border-b border-border bg-muted/20 px-3 py-2 text-xs">
        <Input
          value={channelsInput}
          onChange={(e) => setChannelsInput(e.target.value)}
          disabled={listening}
          placeholder="Channel(s) comma-separated, e.g. events:* or orders"
          aria-label="Subscribe channels"
          className="h-7 w-72 font-mono text-xs"
        />
        <label className="flex items-center gap-1.5 text-xs">
          <Checkbox
            checked={isPattern}
            disabled={listening}
            onCheckedChange={(v) => setIsPattern(v === true)}
          />
          <span>Pattern (PSUBSCRIBE)</span>
        </label>
        <Button
          type="button"
          size="sm"
          variant={listening ? "destructive" : "default"}
          className="h-7 text-xs"
          disabled={busy || !tab.connectionId}
          onClick={() => void toggleSubscribe()}
        >
          {listening ? (
            <>
              <Square size={11} aria-hidden="true" />
              Stop Listening
            </>
          ) : (
            <>
              <Radio size={12} aria-hidden="true" />
              Subscribe
            </>
          )}
        </Button>

        <Input
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter messages…"
          className="ml-auto h-7 w-44 text-xs"
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          disabled={messages.length === 0}
          onClick={() => setMessages([])}
        >
          <Trash2 size={11} aria-hidden="true" />
          Clear ({messages.length})
        </Button>
      </div>

      {/* Message stream */}
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {visibleMessages.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 text-xs text-muted-foreground">
            <Radio size={20} className={listening ? "animate-pulse text-primary" : "opacity-50"} />
            <p>
              {listening
                ? "Listening for incoming Pub/Sub messages…"
                : "Click Subscribe to stream live Redis Pub/Sub messages."}
            </p>
          </div>
        ) : (
          <ul className="space-y-1.5">
            {visibleMessages.map((msg, idx) => (
              <li
                key={`${msg.timestampMs}-${idx}`}
                className="rounded-md border border-border bg-card px-3 py-2 font-mono text-xs"
              >
                <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
                  <span className="rounded bg-primary/15 px-1.5 py-0.5 font-semibold text-primary">
                    {msg.channel}
                  </span>
                  {msg.pattern && (
                    <span className="text-[10px]">pattern: {msg.pattern}</span>
                  )}
                  <span className="ml-auto">
                    {new Date(msg.timestampMs).toLocaleTimeString()}
                  </span>
                </div>
                <pre className="mt-1.5 whitespace-pre-wrap break-all text-foreground">
                  {msg.payload}
                </pre>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Publisher bar */}
      <form
        onSubmit={(e) => void handlePublish(e)}
        className="flex flex-wrap items-center gap-2 border-t border-border bg-muted/20 px-3 py-2"
      >
        <Label htmlFor="redis-pub-channel" className="text-xs text-muted-foreground">
          Publish
        </Label>
        <Input
          id="redis-pub-channel"
          value={pubChannel}
          onChange={(e) => setPubChannel(e.target.value)}
          disabled={Boolean(connection?.readOnly)}
          placeholder="channel"
          className="h-7 w-40 font-mono text-xs"
        />
        <Input
          value={pubPayload}
          onChange={(e) => setPubPayload(e.target.value)}
          disabled={Boolean(connection?.readOnly)}
          placeholder="Message payload"
          aria-label="Publish payload"
          className="h-7 min-w-[200px] flex-1 font-mono text-xs"
        />
        <Button
          type="submit"
          size="sm"
          className="h-7 text-xs"
          disabled={Boolean(connection?.readOnly) || publishing || !pubChannel.trim()}
        >
          <Send size={11} aria-hidden="true" />
          Publish
        </Button>
      </form>
    </section>
  );
}
