import { Button } from "@/components/ui/button";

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
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={onPreview}
      >
        Preview SQL
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={busy}
        onClick={onDiscard}
      >
        Discard
      </Button>
      <Button
        type="button"
        size="sm"
        disabled={busy || readOnly}
        onClick={onCommit}
      >
        {busy ? "Committing…" : "Commit ⌘S"}
      </Button>
    </div>
  );
}
