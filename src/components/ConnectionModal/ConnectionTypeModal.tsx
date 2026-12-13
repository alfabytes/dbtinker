import { useEffect, useMemo, useRef, useState } from "react";
import { Database, FileCode2, Layers, Leaf, Server, Sparkles } from "lucide-react";
import type { Engine } from "../../lib/ipc";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Modal } from "./Modal";

export interface ConnectionTypeOption {
  id: "postgres" | "mysql" | "mariadb" | "sqlite" | "duckdb" | "redis" | "mongo";
  label: string;
  subtitle: string;
  engine: Engine;
  defaultPort?: number;
}

export const CONNECTION_TYPE_OPTIONS: ConnectionTypeOption[] = [
  {
    id: "postgres",
    label: "PostgreSQL",
    subtitle: "Default port 5432",
    engine: "postgres",
    defaultPort: 5432,
  },
  {
    id: "mysql",
    label: "MySQL",
    subtitle: "Default port 3306",
    engine: "mysql",
    defaultPort: 3306,
  },
  {
    id: "mariadb",
    label: "MariaDB",
    subtitle: "Default port 3306",
    engine: "mysql",
    defaultPort: 3306,
  },
  {
    id: "sqlite",
    label: "SQLite",
    subtitle: "Local database file",
    engine: "sqlite",
  },
  {
    id: "duckdb",
    label: "DuckDB",
    subtitle: "Embedded analytics & Parquet/CSV",
    engine: "duckdb",
  },
  {
    id: "redis",
    label: "Redis",
    subtitle: "Default port 6379",
    engine: "redis",
    defaultPort: 6379,
  },
  {
    id: "mongo",
    label: "MongoDB",
    subtitle: "Default port 27017",
    engine: "mongo",
    defaultPort: 27017,
  },
];

function TypeIcon({ id }: { id: ConnectionTypeOption["id"] }) {
  if (id === "sqlite") return <FileCode2 size={15} />;
  if (id === "duckdb") return <Sparkles size={15} />;
  if (id === "postgres") return <Database size={15} />;
  if (id === "redis") return <Layers size={15} />;
  if (id === "mongo") return <Leaf size={15} />;
  return <Server size={15} />;
}

export function ConnectionTypeModal({
  onSelect,
  onCancel,
}: {
  onSelect: (option: ConnectionTypeOption) => void;
  onCancel: () => void;
}) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>(
    CONNECTION_TYPE_OPTIONS[0]!.id,
  );
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return CONNECTION_TYPE_OPTIONS;
    return CONNECTION_TYPE_OPTIONS.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.id.toLowerCase().includes(q) ||
        opt.engine.toLowerCase().includes(q),
    );
  }, [query]);

  const activeOption =
    filtered.find((opt) => opt.id === selectedId) ?? filtered[0] ?? null;

  function move(delta: number) {
    if (filtered.length === 0) return;
    const currentIndex = activeOption
      ? filtered.findIndex((opt) => opt.id === activeOption.id)
      : 0;
    const nextIndex =
      (currentIndex + delta + filtered.length) % filtered.length;
    setSelectedId(filtered[nextIndex]!.id);
  }

  function confirm() {
    if (activeOption) onSelect(activeOption);
  }

  return (
    <Modal
      title="Select Connection Type"
      onCancel={onCancel}
      className="type-picker-modal w-[min(420px,92vw)]"
      flushBody
    >
      <div
        className="type-picker-body flex min-h-0 flex-1 flex-col gap-2.5 px-5 py-4"
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            move(1);
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            move(-1);
          } else if (event.key === "Enter") {
            event.preventDefault();
            confirm();
          }
        }}
      >
        <Input
          ref={inputRef}
          type="search"
          className="type-picker-search"
          placeholder="Search connection types"
          aria-label="Search connection types"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
          }}
        />
        <div
          className="type-picker-list"
          role="listbox"
          aria-label="Connection types"
        >
          {filtered.length === 0 ? (
            <p className="type-picker-empty">No matching connection types.</p>
          ) : (
            filtered.map((option) => {
              const selected = activeOption?.id === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`type-picker-option ${selected ? "selected" : ""}`}
                  onClick={() => setSelectedId(option.id)}
                  onDoubleClick={() => onSelect(option)}
                >
                  <span className="type-picker-icon">
                    <TypeIcon id={option.id} />
                  </span>
                  <span className="type-picker-copy">
                    <span className="type-picker-label">{option.label}</span>
                    <span className="type-picker-sub">{option.subtitle}</span>
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
      <div className="modal-actions flex shrink-0 items-center justify-end gap-2 border-t border-border bg-muted/30 px-5 py-3">
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button type="button" disabled={!activeOption} onClick={confirm}>
          Next
        </Button>
      </div>
    </Modal>
  );
}
