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
    <Modal title="Verify SSH host" onCancel={onCancel}>
      <p>
        This host is not in known_hosts. Verify its fingerprint before
        connecting.
      </p>
      <p>
        {host}:{port} · {keyType}
      </p>
      <code className="fingerprint">{fingerprintSha256}</code>
      <div className="modal-actions">
        <button onClick={onCancel}>Cancel</button>
        <button onClick={onTrustOnce}>Trust once</button>
        <button className="primary" onClick={onTrustAndSave}>
          Trust and save
        </button>
      </div>
    </Modal>
  );
}
