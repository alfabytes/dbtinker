import { useEffect, useRef, useState } from "react";
import type { ConnectionProfile } from "../../lib/ipc";
import { parseConnectionUri } from "../../lib/uri-parser";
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
        "Enter a valid postgres://, postgresql://, or mysql:// connection URL.",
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
      className="import-url-modal"
    >
      <form onSubmit={handleSubmit}>
        <label className="import-url-field">
          Connection URL
          <input
            ref={inputRef}
            type="text"
            value={url}
            autoComplete="off"
            placeholder="postgres://user:password@host:5432/database"
            onChange={(event) => {
              setUrl(event.target.value);
              if (error) setError("");
            }}
          />
        </label>
        {error && (
          <p role="alert" className="import-url-error">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button className="primary" disabled={!url.trim()}>
            Import
          </button>
        </div>
      </form>
    </Modal>
  );
}
