import { useState } from "react";
import type {
  ColumnInfo,
  FilterCondition,
  FilterOperator,
} from "../../lib/ipc";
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
      <fieldset disabled={disabled}>
        <div className="filter-actions">
          <label className="checkbox">
            <input
              type="checkbox"
              checked={raw}
              onChange={(event) => setRaw(event.target.checked)}
            />
            Raw WHERE
          </label>
          {!raw && (
            <button
              type="button"
              disabled={!columns.length}
              onClick={() =>
                setConditions((items) => [
                  ...items,
                  { column: columns[0].name, op: "eq", value: "" },
                ])
              }
            >
              + Filter
            </button>
          )}
          <button type="submit">Apply filters</button>
        </div>
        {raw ? (
          <input
            aria-label="WHERE clause"
            value={where}
            onChange={(event) => setWhere(event.target.value)}
            spellCheck={false}
          />
        ) : (
          conditions.map((condition, index) => (
            <div className="filter-condition" key={index}>
              <select
                aria-label={`Filter column ${index + 1}`}
                value={condition.column}
                onChange={(event) =>
                  update(index, { column: event.target.value })
                }
              >
                {columns.map((column) => (
                  <option key={column.name}>{column.name}</option>
                ))}
              </select>
              <select
                aria-label={`Filter operator ${index + 1}`}
                value={condition.op}
                onChange={(event) =>
                  update(index, { op: event.target.value as FilterOperator })
                }
              >
                {operators.map(([value, label]) => (
                  <option value={value} key={value}>
                    {label}
                  </option>
                ))}
              </select>
              {!["is_null", "is_not_null"].includes(condition.op) && (
                <input
                  aria-label={`Filter value ${index + 1}`}
                  value={condition.value ?? ""}
                  onChange={(event) =>
                    update(index, { value: event.target.value })
                  }
                />
              )}
              <button
                type="button"
                aria-label={`Remove filter ${index + 1}`}
                onClick={() =>
                  setConditions((items) => items.filter((_, i) => i !== index))
                }
              >
                ×
              </button>
            </div>
          ))
        )}
      </fieldset>
    </form>
  );
}
