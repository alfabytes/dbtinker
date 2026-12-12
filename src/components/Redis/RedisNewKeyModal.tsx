import { useId, useState } from "react";
import { ipc, type RedisSetKeyRequest } from "../../lib/ipc";
import { toast } from "../../state/toast";
import { Modal } from "../ConnectionModal/Modal";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

type NewRedisKeyType = "string" | "hash" | "list" | "set" | "zset";

export function RedisNewKeyModal({
  connectionId,
  onCreated,
  onCancel,
}: {
  connectionId: string;
  onCreated: (key: string) => void;
  onCancel: () => void;
}) {
  const idPrefix = useId();
  const [keyName, setKeyName] = useState("");
  const [keyType, setKeyType] = useState<NewRedisKeyType>("string");
  const [ttlInput, setTtlInput] = useState("");
  const [stringValue, setStringValue] = useState("");
  const [fieldName, setFieldName] = useState("");
  const [fieldValue, setFieldValue] = useState("");
  const [scoreInput, setScoreInput] = useState("0");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmedKey = keyName.trim();
    if (!trimmedKey) {
      setError("Key name is required.");
      return;
    }

    let ttlSeconds: number | null = null;
    if (ttlInput.trim()) {
      const parsed = Number(ttlInput.trim());
      if (!Number.isInteger(parsed) || parsed <= 0) {
        setError("TTL must be a positive integer (seconds).");
        return;
      }
      ttlSeconds = parsed;
    }

    let request: RedisSetKeyRequest;
    if (keyType === "string") {
      request = {
        op: "set_string",
        key: trimmedKey,
        value: stringValue,
        ttlSeconds,
      };
    } else if (keyType === "hash") {
      if (!fieldName.trim()) {
        setError("Initial hash field name is required.");
        return;
      }
      request = {
        op: "hash_set",
        key: trimmedKey,
        field: fieldName.trim(),
        value: fieldValue,
        ttlSeconds,
      };
    } else if (keyType === "list") {
      request = {
        op: "list_push",
        key: trimmedKey,
        value: stringValue,
        head: false,
        ttlSeconds,
      };
    } else if (keyType === "set") {
      request = {
        op: "set_add",
        key: trimmedKey,
        member: stringValue,
        ttlSeconds,
      };
    } else {
      const score = Number(scoreInput);
      if (!Number.isFinite(score)) {
        setError("Score must be a valid number.");
        return;
      }
      request = {
        op: "zset_add",
        key: trimmedKey,
        member: stringValue,
        score,
        ttlSeconds,
      };
    }

    setSaving(true);
    setError("");
    try {
      await ipc.redisSetKey(connectionId, request);
      toast.success(`Created key "${trimmedKey}"`);
      onCreated(trimmedKey);
    } catch (err) {
      setError(
        typeof err === "object" && err && "data" in err
          ? String((err as { data: unknown }).data)
          : String(err),
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      title="New Redis Key"
      onCancel={onCancel}
      className="w-[min(460px,92vw)]"
      flushBody
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex flex-col">
        <div className="space-y-3.5 px-5 py-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={`${idPrefix}-key`}>Key Name</Label>
            <Input
              id={`${idPrefix}-key`}
              autoFocus
              required
              placeholder="e.g. user:1001:profile"
              value={keyName}
              onChange={(e) => setKeyName(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${idPrefix}-type`}>Type</Label>
              <Select
                value={keyType}
                onValueChange={(val) => setKeyType(val as NewRedisKeyType)}
              >
                <SelectTrigger id={`${idPrefix}-type`}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="string">String</SelectItem>
                  <SelectItem value="hash">Hash</SelectItem>
                  <SelectItem value="list">List</SelectItem>
                  <SelectItem value="set">Set</SelectItem>
                  <SelectItem value="zset">Sorted Set (ZSet)</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${idPrefix}-ttl`}>TTL (seconds)</Label>
              <Input
                id={`${idPrefix}-ttl`}
                type="number"
                min="1"
                placeholder="No expiry"
                value={ttlInput}
                onChange={(e) => setTtlInput(e.target.value)}
              />
            </div>
          </div>

          {keyType === "hash" ? (
            <div className="grid grid-cols-2 gap-3">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${idPrefix}-field`}>Initial Field</Label>
                <Input
                  id={`${idPrefix}-field`}
                  required
                  placeholder="name"
                  value={fieldName}
                  onChange={(e) => setFieldName(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${idPrefix}-fval`}>Value</Label>
                <Input
                  id={`${idPrefix}-fval`}
                  placeholder="Alice"
                  value={fieldValue}
                  onChange={(e) => setFieldValue(e.target.value)}
                />
              </div>
            </div>
          ) : keyType === "zset" ? (
            <div className="grid grid-cols-3 gap-3">
              <div className="col-span-2 flex flex-col gap-1.5">
                <Label htmlFor={`${idPrefix}-member`}>Initial Member</Label>
                <Input
                  id={`${idPrefix}-member`}
                  required
                  placeholder="player:1"
                  value={stringValue}
                  onChange={(e) => setStringValue(e.target.value)}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${idPrefix}-score`}>Score</Label>
                <Input
                  id={`${idPrefix}-score`}
                  type="number"
                  step="any"
                  value={scoreInput}
                  onChange={(e) => setScoreInput(e.target.value)}
                />
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${idPrefix}-val`}>
                {keyType === "string"
                  ? "Value"
                  : keyType === "list"
                    ? "Initial Element"
                    : "Initial Member"}
              </Label>
              <Textarea
                id={`${idPrefix}-val`}
                rows={4}
                className="font-mono text-xs"
                placeholder={
                  keyType === "string"
                    ? '{"hello": "world"}'
                    : "Enter initial item"
                }
                value={stringValue}
                onChange={(e) => setStringValue(e.target.value)}
              />
            </div>
          )}

          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>

        <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
          <Button
            type="button"
            variant="outline"
            disabled={saving}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? "Creating…" : "Create Key"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
