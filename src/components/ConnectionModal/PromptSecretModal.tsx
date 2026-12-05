import { useState } from "react";
import type { ResolvedSecrets, SecretKind } from "../../lib/ipc";
import { Modal } from "./Modal";
const fields: Record<
  SecretKind,
  { key: keyof ResolvedSecrets; label: string }
> = {
  db_password: { key: "dbPassword", label: "Database password" },
  ssh_password: { key: "sshPassword", label: "SSH password" },
  ssh_passphrase: { key: "sshPassphrase", label: "SSH key passphrase" },
};
export function PromptSecretModal({
  missing,
  onSubmit,
  onCancel,
}: {
  missing: SecretKind[];
  onSubmit: (secrets: ResolvedSecrets) => void;
  onCancel: () => void;
}) {
  const [secrets, setSecrets] = useState<ResolvedSecrets>({});
  return (
    <Modal title="Credentials required" onCancel={onCancel}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit(
            Object.fromEntries(
              missing.map((kind) => [
                fields[kind].key,
                secrets[fields[kind].key] ?? "",
              ]),
            ),
          );
        }}
      >
        <p className="muted">Used in memory for this connection.</p>
        {missing.map((kind) => (
          <label key={kind}>
            {fields[kind].label}
            <input
              type="password"
              autoComplete="off"
              value={secrets[fields[kind].key] ?? ""}
              onChange={(event) =>
                setSecrets({
                  ...secrets,
                  [fields[kind].key]: event.target.value,
                })
              }
            />
          </label>
        ))}
        <div className="modal-actions">
          <button type="button" onClick={onCancel}>
            Cancel
          </button>
          <button className="primary">Continue</button>
        </div>
      </form>
    </Modal>
  );
}
