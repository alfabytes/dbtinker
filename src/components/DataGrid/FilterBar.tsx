import { useId, useState } from "react";
import type {
  ColumnInfo,
  FilterCondition,
  FilterOperator,
} from "../../lib/ipc";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const operators: [FilterOperator, string][] = [
  ["eq", "="],
  ["binary_eq", "= (hex bytes)"],
  ["neq", "!="],
  ["gt", ">"],
  ["gte", ">="],
  ["lt", "<"],
  ["lte", "<="],
  ["like", "LIKE"],
  ["ilike", "ILIKE"],
  ["is_null", "IS NULL"],
  ["is_not_null", "IS NOT NULL"],
  ["in", "IN"],
];

export function FilterBar({
  columns,
  filters,
  rawWhere,
  onApply,
  disabled,
}: {
  columns: ColumnInfo[];
  filters: FilterCondition[];
  rawWhere?: string | null;
  onApply: (filters: FilterCondition[], rawWhere: string | null) => void;
  disabled?: boolean;
}) {
  const idPrefix = useId();
  const [raw, setRaw] = useState(!!rawWhere);
  const [where, setWhere] = useState(rawWhere ?? "");
  const [conditions, setConditions] = useState<FilterCondition[]>(filters);

  function update(index: number, patch: Partial<FilterCondition>) {
    setConditions((items) =>
      items.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    );
  }

  return (
    <form
      className="grid-filters"
      aria-label="Table filters"
      onSubmit={(event) => {
        event.preventDefault();
        onApply(raw ? [] : conditions, raw ? where : null);
      }}
    >
      <fieldset disabled={disabled} className="space-y-2">
        <div className="filter-actions flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <Checkbox
              id={`${idPrefix}-raw`}
              checked={raw}
              disabled={disabled}
              onCheckedChange={(checked) => setRaw(checked === true)}
            />
            <Label htmlFor={`${idPrefix}-raw`} className="font-normal">
              Raw WHERE
            </Label>
          </div>
          {!raw && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || !columns.length}
              onClick={() =>
                setConditions((items) => [
                  ...items,
                  { column: columns[0].name, op: "eq", value: "" },
                ])
              }
            >
              + Filter
            </Button>
          )}
          <Button type="submit" size="sm" variant="secondary" disabled={disabled}>
            Apply filters
          </Button>
        </div>
        {raw ? (
          <Input
            aria-label="WHERE clause"
            className="h-7 min-h-7 font-mono text-xs"
            value={where}
            onChange={(event) => setWhere(event.target.value)}
            spellCheck={false}
          />
        ) : (
          conditions.map((condition, index) => (
            <div className="filter-condition flex items-center gap-1.5" key={index}>
              <Select
                value={condition.column}
                disabled={disabled}
                onValueChange={(value) => update(index, { column: value })}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={`Filter column ${index + 1}`}
                  className="w-40"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {columns.map((column) => (
                    <SelectItem key={column.name} value={column.name}>
                      {column.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={condition.op}
                disabled={disabled}
                onValueChange={(value) =>
                  update(index, { op: value as FilterOperator })
                }
              >
                <SelectTrigger
                  size="sm"
                  aria-label={`Filter operator ${index + 1}`}
                  className="w-32"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {operators.map(([value, label]) => (
                    <SelectItem value={value} key={value}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {!["is_null", "is_not_null"].includes(condition.op) && (
                <Input
                  aria-label={`Filter value ${index + 1}`}
                  className="h-7 min-h-7 flex-1 text-xs"
                  value={condition.value ?? ""}
                  onChange={(event) =>
                    update(index, { value: event.target.value })
                  }
                />
              )}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                disabled={disabled}
                aria-label={`Remove filter ${index + 1}`}
                onClick={() =>
                  setConditions((items) => items.filter((_, i) => i !== index))
                }
              >
                ×
              </Button>
            </div>
          ))
        )}
      </fieldset>
    </form>
  );
}
