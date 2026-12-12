import { Button } from "@/components/ui/button";
import { Modal } from "./Modal";

export interface SshHostKeyModalProps {
  host: string;
  port: number;
  keyType: string;
  fingerprintSha256: string;
  onTrustOnce: () => void;
  onTrustAndSave: () => void;
  onCancel: () => void;
}

export function SshHostKeyModal({
  host,
  port,
  keyType,
  fingerprintSha256,
  onTrustOnce,
  onTrustAndSave,
  onCancel,
}: SshHostKeyModalProps) {
  return (
    <Modal
      title="Verify SSH host"
      onCancel={onCancel}
      className="w-[min(460px,92vw)]"
      flushBody
    >
      <div className="space-y-2.5 px-5 py-4">
        <p className="text-xs text-muted-foreground">
          This host is not in known_hosts. Verify its fingerprint before
          connecting.
        </p>
        <p className="text-xs font-medium text-foreground">
          {host}:{port} · {keyType}
        </p>
        <code className="fingerprint block rounded-md border border-border bg-muted/50 px-3 py-2 font-mono text-xs break-all text-foreground">
          {fingerprintSha256}
        </code>
      </div>
      <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" variant="outline" onClick={onTrustOnce}>
          Trust once
        </Button>
        <Button type="button" onClick={onTrustAndSave}>
          Trust and save
        </Button>
      </div>
    </Modal>
  );
}
