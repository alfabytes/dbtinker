export function StagedChangesBar({
  count,
  busy,
  readOnly,
  onPreview,
  onDiscard,
  onCommit,
}: {
  count: number;
  busy: boolean;
  readOnly?: boolean;
  onPreview: () => void;
  onDiscard: () => void;
  onCommit: () => void;
}) {
  if (!count) return null;
  return (
    <div className="staged-bar" role="status">
      <span>
        {count} pending {count === 1 ? "change" : "changes"}
      </span>
      <span className="bar-spacer" />
      <button disabled={busy} onClick={onPreview}>
        Preview SQL
      </button>
      <button disabled={busy} onClick={onDiscard}>
        Discard
      </button>
      <button
        className="primary"
        disabled={busy || readOnly}
        onClick={onCommit}
      >
        {busy ? "Committing…" : "Commit ⌘S"}
      </button>
    </div>
  );
}
