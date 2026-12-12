import { useEffect, useState, type ReactNode } from "react";
import { Plus, Search, X } from "lucide-react";
import type {
  ColumnInfo,
  FilterCondition,
  FilterOperator,
} from "../../lib/ipc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

const operators: [FilterOperator, string][] = [
  ["eq", "equals"],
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

function pickDefaultColumn(
  columns: ColumnInfo[],
  primaryKey?: string[],
): string {
  if (primaryKey?.length && columns.some((c) => c.name === primaryKey[0])) {
    return primaryKey[0]!;
  }
  const pkCol = columns.find((c) => c.isPrimaryKey);
  if (pkCol) return pkCol.name;
  const idCol = columns.find((c) => c.name.toLowerCase() === "id");
  if (idCol) return idCol.name;
  return columns[0]?.name ?? "";
}

function makeDefaultCondition(column: string): FilterCondition {
  return { column, op: "eq", value: "" };
}

export function FilterBar({
  columns,
  primaryKey,
  filters,
  onApply,
  disabled,
  actions,
}: {
  columns: ColumnInfo[];
  primaryKey?: string[];
  filters: FilterCondition[];
  onApply: (filters: FilterCondition[]) => void;
  disabled?: boolean;
  actions?: ReactNode;
}) {
  const defaultColumn = pickDefaultColumn(columns, primaryKey);
  const [conditions, setConditions] = useState<FilterCondition[]>(() =>
    filters.length > 0 ? filters : [makeDefaultCondition(defaultColumn)],
  );

  useEffect(() => {
    if (!defaultColumn) return;
    setConditions((items) => {
      if (items.length === 0) return [makeDefaultCondition(defaultColumn)];
      if (
        items.length === 1 &&
        !items[0]!.column &&
        !(items[0]!.value ?? "").trim()
      ) {
        return [{ ...items[0]!, column: defaultColumn }];
      }
      return items;
    });
  }, [defaultColumn]);

  function update(index: number, patch: Partial<FilterCondition>) {
    setConditions((items) =>
      items.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    );
  }

  function submitConditions(list: FilterCondition[]) {
    const active = list.filter((condition) => {
      if (!condition.column) return false;
      if (condition.op === "is_null" || condition.op === "is_not_null") {
        return true;
      }
      return (condition.value ?? "").trim() !== "";
    });
    onApply(active);
  }

  function removeOrClear(index: number) {
    if (conditions.length <= 1) {
      setConditions([makeDefaultCondition(defaultColumn)]);
      if (filters.length > 0) {
        onApply([]);
      }
      return;
    }
    setConditions((items) => items.filter((_, i) => i !== index));
  }

  const hasClearableFirst =
    conditions.length > 1 ||
    filters.length > 0 ||
    (conditions[0]?.value ?? "").length > 0 ||
    conditions[0]?.op === "is_null" ||
    conditions[0]?.op === "is_not_null";

  return (
    <form
      className="grid-filters"
      aria-label="Table filters"
      onSubmit={(event) => {
        event.preventDefault();
        submitConditions(conditions);
      }}
    >
      <fieldset disabled={disabled} className="space-y-1.5">
        {conditions.map((condition, index) => {
          const isNullOp =
            condition.op === "is_null" || condition.op === "is_not_null";
          return (
            <div
              className="filter-condition flex items-center gap-1.5"
              key={index}
            >
              <Select
                value={condition.column}
                disabled={disabled || !columns.length}
                onValueChange={(value) => update(index, { column: value })}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={`Filter column ${index + 1}`}
                  className="w-36 shrink-0"
                >
                  <SelectValue placeholder="Column" />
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
                disabled={disabled || !columns.length}
                onValueChange={(value) =>
                  update(index, { op: value as FilterOperator })
                }
              >
                <SelectTrigger
                  size="sm"
                  aria-label={`Filter operator ${index + 1}`}
                  className="w-28 shrink-0"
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
              {isNullOp ? (
                <div className="flex-1" />
              ) : (
                <Input
                  aria-label={`Filter value ${index + 1}`}
                  placeholder="Enter value"
                  className="h-7 min-h-7 flex-1 text-xs"
                  disabled={disabled || !columns.length}
                  value={condition.value ?? ""}
                  onChange={(event) =>
                    update(index, { value: event.target.value })
                  }
                />
              )}
              {index === 0 ? (
                <>
                  {hasClearableFirst && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      disabled={disabled}
                      aria-label={
                        conditions.length > 1
                          ? "Remove filter 1"
                          : "Clear filter"
                      }
                      title={
                        conditions.length > 1
                          ? "Remove filter"
                          : "Clear filter"
                      }
                      onClick={() => removeOrClear(0)}
                    >
                      <X size={13} aria-hidden="true" />
                    </Button>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="icon"
                    disabled={disabled || !columns.length}
                    aria-label="Add filter"
                    title="Add filter condition"
                    onClick={() =>
                      setConditions((items) => [
                        ...items,
                        makeDefaultCondition(defaultColumn),
                      ])
                    }
                  >
                    <Plus size={14} aria-hidden="true" />
                  </Button>
                  <Button
                    type="submit"
                    size="icon"
                    variant="secondary"
                    disabled={disabled || !columns.length}
                    aria-label="Apply filters"
                    title="Apply filters"
                  >
                    <Search size={13} aria-hidden="true" />
                  </Button>
                  {actions && (
                    <>
                      <span
                        className="mx-1 h-4 w-px shrink-0 bg-border"
                        aria-hidden="true"
                      />
                      <div className="flex shrink-0 items-center gap-1.5">
                        {actions}
                      </div>
                    </>
                  )}
                </>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={disabled}
                  aria-label={`Remove filter ${index + 1}`}
                  title="Remove filter"
                  onClick={() => removeOrClear(index)}
                >
                  <X size={13} aria-hidden="true" />
                </Button>
              )}
            </div>
          );
        })}
      </fieldset>
    </form>
  );
}
