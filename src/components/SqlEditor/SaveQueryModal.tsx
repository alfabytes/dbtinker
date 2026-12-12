import { useEffect, useId, useRef, useState } from "react";
import { ipc, type SavedQuery } from "../../lib/ipc";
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
import { Modal } from "../ConnectionModal/Modal";
import { errorText } from "../DataGrid/cells";

export interface SaveQueryModalProps {
  initialId?: string;
  initialTitle?: string;
  sql: string;
  profileId?: string;
  onSaved: (saved: SavedQuery) => void;
  onClose: () => void;
}

export function SaveQueryModal({
  initialId,
  initialTitle,
  sql,
  profileId,
  onSaved,
  onClose,
}: SaveQueryModalProps) {
  const idPrefix = useId();
  const defaultTitle =
    initialTitle && initialTitle !== "Untitled query" ? initialTitle : "";
  const [title, setTitle] = useState(defaultTitle);
  const [scope, setScope] = useState<"current" | "all">(
    profileId ? "current" : "all",
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const alive = useRef(true);
  const userChangedScope = useRef(false);
  const scopeLookupRef = useRef<Promise<"current" | "all"> | null>(null);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!initialId || !profileId) {
      scopeLookupRef.current = null;
      return;
    }
    const lookup = ipc
      .listSavedQueries()
      .then((queries): "current" | "all" => {
        const existing = Array.isArray(queries)
          ? queries.find((item) => item.id === initialId)
          : undefined;
        const resolved: "current" | "all" = existing
          ? existing.connectionId
            ? "current"
            : "all"
          : "current";
        if (alive.current && !userChangedScope.current) {
          setScope(resolved);
        }
        return resolved;
      })
      .catch((): "current" | "all" => "current");
    scopeLookupRef.current = lookup;
  }, [initialId, profileId]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError("");
    try {
      const effectiveScope = userChangedScope.current
        ? scope
        : scopeLookupRef.current
          ? await scopeLookupRef.current
          : scope;
      const saved = await ipc.saveQuery({
        id: initialId ?? "",
        title: trimmed,
        sql,
        connectionId:
          effectiveScope === "current" && profileId ? profileId : null,
        updatedAt: new Date().toISOString(),
      });
      if (alive.current) {
        onSaved(saved);
      }
    } catch (reason) {
      if (alive.current) {
        setError(errorText(reason));
      }
    } finally {
      if (alive.current) {
        setBusy(false);
      }
    }
  }

  return (
    <Modal
      title="Save query"
      onCancel={() => {
        if (!busy) onClose();
      }}
      className="w-[min(420px,92vw)]"
      flushBody
    >
      <form
        onSubmit={(event) => void handleSubmit(event)}
        className="flex flex-col"
      >
        <div className="space-y-3 px-5 py-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-title`}>Title</Label>
            <Input
              id={`${idPrefix}-title`}
              value={title}
              disabled={busy}
              placeholder="Monthly revenue"
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-scope`}>Scope</Label>
            <Select
              value={scope}
              disabled={busy || !profileId}
              onValueChange={(value) => {
                userChangedScope.current = true;
                setScope(value as "current" | "all");
              }}
            >
              <SelectTrigger id={`${idPrefix}-scope`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {profileId && (
                  <SelectItem value="current">Current connection</SelectItem>
                )}
                <SelectItem value="all">All connections</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>
        <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !title.trim()}>
            Save
          </Button>
        </div>
      </form>
    </Modal>
  );
}
