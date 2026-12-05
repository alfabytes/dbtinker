import { useEffect, useRef, useState } from "react";
import { ipc, type SavedQuery } from "../../lib/ipc";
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
    >
      <form onSubmit={(event) => void handleSubmit(event)}>
        <label>
          Title
          <input
            value={title}
            disabled={busy}
            placeholder="Monthly revenue"
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
        <label>
          Scope
          <select
            value={scope}
            disabled={busy || !profileId}
            onChange={(event) => {
              userChangedScope.current = true;
              setScope(event.target.value as "current" | "all");
            }}
          >
            {profileId && (
              <option value="current">Current connection</option>
            )}
            <option value="all">All connections</option>
          </select>
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="modal-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="primary"
            disabled={busy || !title.trim()}
          >
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}
