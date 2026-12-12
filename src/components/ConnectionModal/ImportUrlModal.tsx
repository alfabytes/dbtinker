import { useEffect, useId, useRef, useState } from "react";
import type { ConnectionProfile } from "../../lib/ipc";
import { parseConnectionUri } from "../../lib/uri-parser";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "./Modal";

export interface ImportedUrlDraft {
  profile: Partial<ConnectionProfile>;
  password?: string;
}

export function ImportUrlModal({
  onImport,
  onCancel,
}: {
  onImport: (draft: ImportedUrlDraft) => void;
  onCancel: () => void;
}) {
  const inputId = useId();
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const parsed = parseConnectionUri(url.trim());
    if (!parsed) {
      setError(
        "Enter a valid postgres://, postgresql://, mysql://, or redis:// connection URL.",
      );
      return;
    }
    const { password, ...profile } = parsed;
    onImport({ profile, password });
  }

  return (
    <Modal
      title="Import from URL"
      onCancel={onCancel}
      className="import-url-modal w-[min(460px,92vw)]"
      flushBody
    >
      <form onSubmit={handleSubmit} className="flex flex-col">
        <div className="space-y-2.5 px-5 py-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={inputId}>Connection URL</Label>
            <Input
              id={inputId}
              ref={inputRef}
              type="text"
              value={url}
              autoComplete="off"
              placeholder="postgres://user:password@host:5432/database or redis://..."
              aria-invalid={error ? true : undefined}
              onChange={(event) => {
                setUrl(event.target.value);
                if (error) setError("");
              }}
            />
          </div>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>
        <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={!url.trim()}>
            Import
          </Button>
        </div>
      </form>
    </Modal>
  );
}
