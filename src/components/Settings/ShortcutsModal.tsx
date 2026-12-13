import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import { Modal } from "../ConnectionModal/Modal";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export interface ShortcutEntry {
  category: string;
  action: string;
  keys: string[];
}

export const KEYBOARD_SHORTCUTS: ShortcutEntry[] = [
  { category: "Workspace", action: "Command Palette (tables, columns, keys, actions)", keys: ["⌘ / Ctrl", "K"] },
  { category: "Workspace", action: "Toggle Schema Sidebar", keys: ["⌘ / Ctrl", "B"] },
  { category: "Workspace", action: "Toggle Query Log & History Drawer", keys: ["⌘ / Ctrl", "J"] },
  { category: "Workspace", action: "Close Active Tab", keys: ["⌘ / Ctrl", "W"] },
  { category: "Workspace", action: "Open Settings", keys: ["⌘ / Ctrl", ","] },
  { category: "Workspace", action: "Open Keyboard Shortcuts", keys: ["⌘ / Ctrl", "/"] },
  { category: "SQL Editor", action: "Run Selection or All Statements", keys: ["⌘ / Ctrl", "↵"] },
  { category: "SQL Editor", action: "Run Full Script", keys: ["⇧", "⌘ / Ctrl", "↵"] },
  { category: "SQL Editor", action: "Format SQL", keys: ["⇧", "⌘ / Ctrl", "F"] },
  { category: "SQL Editor", action: "Toggle Inline AI Assistant", keys: ["⌘ / Ctrl", "I"] },
  { category: "SQL Editor", action: "Cancel Running Query", keys: ["Esc"] },
  { category: "Data Grid", action: "Commit Staged Changes", keys: ["⌘ / Ctrl", "S"] },
  { category: "Data Grid", action: "Edit Selected Cell", keys: ["Enter", "or Double-Click"] },
  { category: "Data Grid", action: "Add Secondary Sort Column", keys: ["Shift", "Click Header"] },
  { category: "Data Grid", action: "Auto-fit Column Width", keys: ["Double-Click Divider"] },
  { category: "Redis / Mongo", action: "Execute Console Command", keys: ["⌘ / Ctrl", "↵"] },
];

export function ShortcutsModal({ onClose }: { onClose: () => void }) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return KEYBOARD_SHORTCUTS;
    return KEYBOARD_SHORTCUTS.filter((entry) =>
      `${entry.category} ${entry.action} ${entry.keys.join(" ")}`
        .toLowerCase()
        .includes(q),
    );
  }, [query]);

  const categories = useMemo(() => {
    const map = new Map<string, ShortcutEntry[]>();
    for (const item of filtered) {
      const list = map.get(item.category) ?? [];
      list.push(item);
      map.set(item.category, list);
    }
    return Array.from(map.entries());
  }, [filtered]);

  return (
    <Modal
      title="Keyboard Shortcuts"
      onCancel={onClose}
      className="w-[min(520px,94vw)]"
      flushBody
    >
      <div className="border-b border-border px-5 py-3">
        <div className="relative">
          <Search
            size={13}
            className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            autoFocus
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter shortcuts…"
            aria-label="Filter shortcuts"
            className="h-8 pl-8 text-xs"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
        {categories.length === 0 ? (
          <p className="text-xs text-muted-foreground">No matching shortcuts.</p>
        ) : (
          categories.map(([category, items]) => (
            <div key={category} className="space-y-1.5">
              <h3 className="text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">
                {category}
              </h3>
              <ul className="divide-y divide-border rounded-md border border-border bg-card">
                {items.map((item) => (
                  <li
                    key={`${category}-${item.action}`}
                    className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
                  >
                    <span className="text-foreground">{item.action}</span>
                    <span className="flex shrink-0 items-center gap-1">
                      {item.keys.map((k) => (
                        <kbd
                          key={k}
                          className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-foreground"
                        >
                          {k}
                        </kbd>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          ))
        )}
      </div>

      <div className="modal-actions flex shrink-0 items-center justify-end border-t border-border bg-muted/30 px-5 py-3">
        <Button type="button" variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
    </Modal>
  );
}
