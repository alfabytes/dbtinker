import { useEffect, useId, useRef, useState } from "react";
import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Modal } from "../ConnectionModal/Modal";
export interface PaletteItem {
  id: string;
  label: string;
  detail?: string;
  keywords?: string;
  /** Only shown once the user starts typing (e.g. cross-table columns). */
  searchOnly?: boolean;
  onSelect: () => void;
}
export function fuzzyMatch(query: string, label: string) {
  let index = 0;
  const haystack = label.toLowerCase();
  for (const char of query.toLowerCase().replace(/\s/g, "")) {
    index = haystack.indexOf(char, index);
    if (index < 0) return false;
    index++;
  }
  return true;
}

export function scorePaletteItem(query: string, item: PaletteItem): number {
  const q = query.trim().toLowerCase();
  if (!q) return item.searchOnly ? -1 : 0;
  const label = item.label.toLowerCase();
  const hay = `${label} ${(item.detail ?? "").toLowerCase()} ${(item.keywords ?? "").toLowerCase()}`;
  if (label === q) return 100;
  if (label.startsWith(q)) return 80;
  if (label.includes(q)) return 60;
  if (hay.includes(q)) return 40;
  if (fuzzyMatch(q, hay)) return 10;
  return -1;
}
export function CommandPalette({
  items,
  open: controlled,
  onOpenChange,
}: {
  items: PaletteItem[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const listId = useId();
  const open = controlled ?? internalOpen;
  const state = useRef({ open, onOpenChange });
  state.current = { open, onOpenChange };
  function changeOpen(value: boolean) {
    setInternalOpen(value);
    onOpenChange?.(value);
    if (value) {
      setQuery("");
      setSelected(0);
    }
  }
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        const next = !state.current.open;
        setInternalOpen(next);
        state.current.onOpenChange?.(next);
        setQuery("");
        setSelected(0);
      }
    }
    document.addEventListener("keydown", keydown);
    return () => document.removeEventListener("keydown", keydown);
  }, []);
  const matches = (() => {
    const q = query.trim();
    if (!q) {
      return items.filter((item) => !item.searchOnly).slice(0, 60);
    }
    return items
      .map((item) => ({ item, score: scorePaletteItem(q, item) }))
      .filter((entry) => entry.score >= 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 60)
      .map((entry) => entry.item);
  })();
  const index = Math.min(selected, Math.max(0, matches.length - 1));
  useEffect(() => {
    if (open)
      document
        .getElementById(`${listId}-${index}`)
        ?.scrollIntoView?.({ block: "nearest" });
  }, [open, listId, index]);
  if (!open) return null;
  function choose(item?: PaletteItem) {
    if (!item) return;
    changeOpen(false);
    item.onSelect();
  }
  return (
    <Modal
      title="Search"
      onCancel={() => changeOpen(false)}
      className="command-palette top-[14vh] translate-y-0"
      flushBody
      hideTitle
    >
      <div className="palette-input">
        <Search size={15} className="text-muted-foreground" />
        <Input
          role="combobox"
          aria-label="Search commands"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={
            matches.length ? `${listId}-${index}` : undefined
          }
          autoComplete="off"
          value={query}
          placeholder="Tables, columns, keys, collections, actions…"
          className="border-0 bg-transparent shadow-none focus-visible:ring-0"
          onChange={(event) => {
            setQuery(event.target.value);
            setSelected(0);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setSelected(
                (index +
                  (event.key === "ArrowDown" ? 1 : -1) +
                  matches.length) %
                  Math.max(1, matches.length),
              );
            } else if (event.key === "Enter") {
              event.preventDefault();
              choose(matches[index]);
            }
          }}
        />
      </div>
      <div
        id={listId}
        role="listbox"
        aria-label="Commands"
        className="palette-results"
      >
        {matches.map((item, position) => (
          <button
            key={item.id}
            id={`${listId}-${position}`}
            role="option"
            aria-selected={position === index}
            aria-label={item.label}
            className={position === index ? "selected" : ""}
            onClick={() => choose(item)}
          >
            <span>{item.label}</span>
            {item.detail && <small>{item.detail}</small>}
          </button>
        ))}
        {!matches.length && <p>No matches.</p>}
      </div>
      <footer>
        <span>↑ ↓ navigate</span>
        <span>↵ open</span>
        <span>esc close</span>
      </footer>
    </Modal>
  );
}
