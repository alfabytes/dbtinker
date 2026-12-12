import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, CheckCircle2, Copy, Info, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useToastStore, type ToastItem } from "@/state/toast";

const EXIT_ANIMATION_MS = 180;

function ToastCard({
  item,
  onDismiss,
}: {
  item: ToastItem;
  onDismiss: (id: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [paused, setPaused] = useState(false);
  const [closing, setClosing] = useState(false);
  const remainingRef = useRef(item.durationMs);
  const startedAtRef = useRef(Date.now());
  const exitTimerRef = useRef<number | null>(null);

  function startClose() {
    if (closing) return;
    setClosing(true);
    exitTimerRef.current = window.setTimeout(() => {
      exitTimerRef.current = null;
      onDismiss(item.id);
    }, EXIT_ANIMATION_MS);
  }

  useEffect(() => {
    return () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    remainingRef.current = item.durationMs;
    if (closing) {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
        exitTimerRef.current = null;
      }
      setClosing(false);
    }
  }, [item.durationMs, item.updatedAt]);

  useEffect(() => {
    if (paused || closing || item.durationMs <= 0) return;
    startedAtRef.current = Date.now();
    const delay = Math.max(0, remainingRef.current);
    const timer = window.setTimeout(() => startClose(), delay);
    return () => {
      window.clearTimeout(timer);
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [item.id, item.durationMs, item.updatedAt, paused, closing]);

  async function copyMessage() {
    try {
      await navigator.clipboard?.writeText(item.message);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      /* Clipboard unavailable. */
    }
  }

  const isError = item.kind === "error";
  const isSuccess = item.kind === "success";

  return (
    <div
      role={isError ? "alert" : "status"}
      aria-live={isError ? "assertive" : "polite"}
      data-state={closing ? "closing" : "open"}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      className={cn(
        "toast-card pointer-events-auto flex items-start gap-2.5 rounded-lg border bg-card/95 px-3.5 py-2.5 text-xs text-card-foreground shadow-lg backdrop-blur-md",
        isError && "border-destructive/45",
        isSuccess && "border-emerald-500/40",
        item.kind === "info" && "border-primary/40",
      )}
    >
      <span className="flex h-5 shrink-0 items-center" aria-hidden="true">
        {isError ? (
          <AlertCircle size={15} className="text-destructive" />
        ) : isSuccess ? (
          <CheckCircle2 size={15} className="text-emerald-500" />
        ) : (
          <Info size={15} className="text-primary" />
        )}
      </span>
      <div className="min-w-0 flex-1">
        {item.title && (
          <div className="mb-0.5 font-medium leading-5 text-foreground">
            {item.title}
          </div>
        )}
        <p className="m-0 break-words leading-5 text-foreground/90">
          {item.message}
        </p>
      </div>
      <div className="flex h-5 shrink-0 items-center gap-0.5">
        {isError && (
          <button
            type="button"
            className="inline-flex size-5 min-h-5 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Copy error message"
            title={copied ? "Copied" : "Copy error"}
            onClick={() => void copyMessage()}
          >
            {copied ? (
              <Check size={12} className="text-emerald-500" aria-hidden="true" />
            ) : (
              <Copy size={12} aria-hidden="true" />
            )}
          </button>
        )}
        <button
          type="button"
          className="inline-flex size-5 min-h-5 items-center justify-center rounded border-0 bg-transparent p-0 text-muted-foreground hover:bg-accent hover:text-foreground"
          aria-label="Dismiss notification"
          title="Dismiss"
          onClick={startClose}
        >
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

export function Toaster() {
  const items = useToastStore((state) => state.items);
  const dismiss = useToastStore((state) => state.dismiss);
  if (items.length === 0) return null;
  return (
    <div
      className="pointer-events-none fixed right-4 bottom-11 z-50 flex w-[380px] max-w-[calc(100vw-2rem)] flex-col gap-2"
      aria-label="Notifications"
    >
      {items.map((item) => (
        <ToastCard key={item.id} item={item} onDismiss={dismiss} />
      ))}
    </div>
  );
}
