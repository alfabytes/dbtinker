import { useState } from "react";
import { Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Modal } from "../ConnectionModal/Modal";
import type { SqlParamBinding } from "../../lib/sql-tools";

export function SqlParamsModal({
  paramNames,
  initialValues,
  onRun,
  onCancel,
}: {
  paramNames: string[];
  initialValues: Record<string, SqlParamBinding>;
  onRun: (bindings: Record<string, SqlParamBinding>) => void;
  onCancel: () => void;
}) {
  const [bindings, setBindings] = useState<Record<string, SqlParamBinding>>(
    () => {
      const init: Record<string, SqlParamBinding> = {};
      for (const name of paramNames) {
        init[name] = initialValues[name] ?? { value: "", raw: false };
      }
      return init;
    },
  );

  function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    onRun(bindings);
  }

  return (
    <Modal
      title="Query Parameters"
      onCancel={onCancel}
      className="w-[min(480px,92vw)]"
      flushBody
    >
      <form onSubmit={handleSubmit} className="flex flex-col">
        <div className="max-h-[60vh] space-y-3 overflow-y-auto px-5 py-4">
          <p className="m-0 text-xs text-muted-foreground">
            Numbers, booleans, and <code>NULL</code> are inserted directly; text
            values are safely quoted unless <strong>Raw</strong> is checked.
          </p>
          {paramNames.map((name, idx) => {
            const current = bindings[name] ?? { value: "", raw: false };
            const fieldId = `sql-param-${name}`;
            const rawId = `sql-param-raw-${name}`;
            return (
              <div key={name} className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={fieldId} className="font-mono text-xs">
                    :{name}
                  </Label>
                  <label
                    htmlFor={rawId}
                    className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground"
                  >
                    <Checkbox
                      id={rawId}
                      checked={Boolean(current.raw)}
                      onCheckedChange={(checked) =>
                        setBindings((prev) => ({
                          ...prev,
                          [name]: { ...current, raw: Boolean(checked) },
                        }))
                      }
                    />
                    Raw SQL
                  </label>
                </div>
                <Input
                  id={fieldId}
                  autoFocus={idx === 0}
                  value={current.value}
                  placeholder={`Value for ${name}`}
                  className="h-8 font-mono text-xs"
                  onChange={(e) =>
                    setBindings((prev) => ({
                      ...prev,
                      [name]: { ...current, value: e.target.value },
                    }))
                  }
                />
              </div>
            );
          })}
        </div>
        <div className="modal-actions flex items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit">
            <Play size={12} />
            Run with Parameters
          </Button>
        </div>
      </form>
    </Modal>
  );
}
