import { useCallback, useEffect, useMemo, useState } from "react";
import type { ColumnInfo } from "../../lib/ipc";

export type DropPlacement = "before" | "after";

export interface StoredColumnLayout {
  order: string[];
  hidden: string[];
  pinned: string[];
}

const EMPTY_LAYOUT: StoredColumnLayout = {
  order: [],
  hidden: [],
  pinned: [],
};

const STORAGE_PREFIX = "dbtinker:col-layout:v1:";

function readStoredLayout(scopeKey: string): StoredColumnLayout {
  try {
    if (typeof localStorage === "undefined") return EMPTY_LAYOUT;
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${scopeKey}`);
    if (!raw) return EMPTY_LAYOUT;
    const parsed = JSON.parse(raw) as Partial<StoredColumnLayout>;
    return {
      order: Array.isArray(parsed.order)
        ? parsed.order.filter((v): v is string => typeof v === "string")
        : [],
      hidden: Array.isArray(parsed.hidden)
        ? parsed.hidden.filter((v): v is string => typeof v === "string")
        : [],
      pinned: Array.isArray(parsed.pinned)
        ? parsed.pinned.filter((v): v is string => typeof v === "string")
        : [],
    };
  } catch {
    return EMPTY_LAYOUT;
  }
}

function writeStoredLayout(scopeKey: string, layout: StoredColumnLayout) {
  try {
    if (typeof localStorage === "undefined") return;
    const isEmpty =
      layout.order.length === 0 &&
      layout.hidden.length === 0 &&
      layout.pinned.length === 0;
    if (isEmpty) {
      localStorage.removeItem(`${STORAGE_PREFIX}${scopeKey}`);
    } else {
      localStorage.setItem(
        `${STORAGE_PREFIX}${scopeKey}`,
        JSON.stringify(layout),
      );
    }
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Pure helper to reorder a list of column names by moving `fromName` before or after `toName`.
 */
export function reorderColumnList(
  allNames: string[],
  fromName: string,
  toName: string,
  placement: DropPlacement = "before",
): string[] {
  if (!fromName || !toName || fromName === toName) return allNames;
  const fromIdx = allNames.indexOf(fromName);
  const toIdxOrig = allNames.indexOf(toName);
  if (fromIdx < 0 || toIdxOrig < 0) return allNames;

  const without = allNames.filter((n) => n !== fromName);
  const toIdx = without.indexOf(toName);
  const insertAt = placement === "after" ? toIdx + 1 : toIdx;
  without.splice(insertAt, 0, fromName);
  return without;
}

/**
 * Pure helper to apply a saved column order to the live column list, preserving any newly added columns.
 */
export function resolveOrderedColumns<T extends { name: string }>(
  columns: T[],
  savedOrder: string[],
): Array<{ column: T; rawIndex: number }> {
  if (savedOrder.length === 0) {
    return columns.map((column, rawIndex) => ({ column, rawIndex }));
  }
  const byName = new Map<string, { column: T; rawIndex: number }>();
  columns.forEach((column, rawIndex) => {
    byName.set(column.name, { column, rawIndex });
  });
  const ordered: Array<{ column: T; rawIndex: number }> = [];
  const seen = new Set<string>();
  for (const name of savedOrder) {
    const entry = byName.get(name);
    if (entry && !seen.has(name)) {
      ordered.push(entry);
      seen.add(name);
    }
  }
  for (let rawIndex = 0; rawIndex < columns.length; rawIndex += 1) {
    const column = columns[rawIndex]!;
    if (!seen.has(column.name)) {
      ordered.push({ column, rawIndex });
      seen.add(column.name);
    }
  }
  return ordered;
}

export function useColumnLayout(scopeKey: string, columns: ColumnInfo[]) {
  const [layout, setLayout] = useState<StoredColumnLayout>(() =>
    readStoredLayout(scopeKey),
  );

  useEffect(() => {
    setLayout(readStoredLayout(scopeKey));
  }, [scopeKey]);

  const updateLayout = useCallback(
    (updater: (prev: StoredColumnLayout) => StoredColumnLayout) => {
      setLayout((prev) => {
        const next = updater(prev);
        writeStoredLayout(scopeKey, next);
        return next;
      });
    },
    [scopeKey],
  );

  const orderedEntries = useMemo(
    () => resolveOrderedColumns(columns, layout.order),
    [columns, layout.order],
  );

  const hiddenSet = useMemo(() => new Set(layout.hidden), [layout.hidden]);
  const pinnedSet = useMemo(() => new Set(layout.pinned), [layout.pinned]);

  const displayColumns = useMemo(() => {
    const visible = orderedEntries
      .filter((entry) => !hiddenSet.has(entry.column.name))
      .map((entry) => ({
        ...entry,
        pinned: pinnedSet.has(entry.column.name),
      }));
    const pinned = visible.filter((e) => e.pinned);
    const unpinned = visible.filter((e) => !e.pinned);
    return [...pinned, ...unpinned];
  }, [orderedEntries, hiddenSet, pinnedSet]);

  const hasCustom = useMemo(() => {
    if (hiddenSet.size > 0 || pinnedSet.size > 0) return true;
    if (layout.order.length === 0) return false;
    return orderedEntries.some((entry, idx) => entry.rawIndex !== idx);
  }, [hiddenSet, pinnedSet, layout.order.length, orderedEntries]);

  const moveColumn = useCallback(
    (fromName: string, toName: string, placement: DropPlacement = "before") => {
      updateLayout((prev) => {
        const currentNames = resolveOrderedColumns(columns, prev.order).map(
          (e) => e.column.name,
        );
        const nextOrder = reorderColumnList(
          currentNames,
          fromName,
          toName,
          placement,
        );
        return { ...prev, order: nextOrder };
      });
    },
    [columns, updateLayout],
  );

  const moveColumnByDelta = useCallback(
    (name: string, delta: -1 | 1) => {
      updateLayout((prev) => {
        const currentNames = resolveOrderedColumns(columns, prev.order).map(
          (e) => e.column.name,
        );
        const idx = currentNames.indexOf(name);
        const target = idx + delta;
        if (idx < 0 || target < 0 || target >= currentNames.length) return prev;
        const next = [...currentNames];
        const [item] = next.splice(idx, 1);
        next.splice(target, 0, item!);
        return { ...prev, order: next };
      });
    },
    [columns, updateLayout],
  );

  const toggleHidden = useCallback(
    (name: string) => {
      updateLayout((prev) => {
        const nextHidden = new Set(prev.hidden);
        const nextPinned = new Set(prev.pinned);
        if (nextHidden.has(name)) {
          nextHidden.delete(name);
        } else {
          nextHidden.add(name);
          nextPinned.delete(name);
        }
        return {
          ...prev,
          hidden: Array.from(nextHidden),
          pinned: Array.from(nextPinned),
        };
      });
    },
    [updateLayout],
  );

  const togglePinned = useCallback(
    (name: string) => {
      updateLayout((prev) => {
        const nextPinned = new Set(prev.pinned);
        if (nextPinned.has(name)) nextPinned.delete(name);
        else nextPinned.add(name);
        return { ...prev, pinned: Array.from(nextPinned) };
      });
    },
    [updateLayout],
  );

  const reset = useCallback(() => {
    updateLayout(() => EMPTY_LAYOUT);
  }, [updateLayout]);

  return {
    orderedColumns: orderedEntries.map((e) => e.column),
    displayColumns,
    hiddenSet,
    pinnedSet,
    hasCustom,
    moveColumn,
    moveColumnByDelta,
    toggleHidden,
    togglePinned,
    reset,
  };
}
