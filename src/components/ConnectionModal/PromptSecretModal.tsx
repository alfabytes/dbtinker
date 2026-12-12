import { useId, useState } from "react";
import type { ResolvedSecrets, SecretKind } from "../../lib/ipc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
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
  const idPrefix = useId();
  const [secrets, setSecrets] = useState<ResolvedSecrets>({});
  return (
    <Modal
      title="Credentials required"
      onCancel={onCancel}
      className="w-[min(420px,92vw)]"
      flushBody
    >
      <form
        className="flex flex-col"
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
        <div className="space-y-3 px-5 py-4">
          <p className="text-xs text-muted-foreground">
            Used in memory for this connection.
          </p>
          {missing.map((kind) => (
            <div key={kind} className="flex flex-col gap-1.5">
              <Label htmlFor={`${idPrefix}-${kind}`}>
                {fields[kind].label}
              </Label>
              <Input
                id={`${idPrefix}-${kind}`}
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
            </div>
          ))}
        </div>
        <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit">Continue</Button>
        </div>
      </form>
    </Modal>
  );
}
