import { create } from "zustand";
import type { QueryLogEntry } from "../lib/ipc";

const MAX_ENTRIES = 500;
const MIN_HEIGHT = 120;
const MAX_HEIGHT = 520;
const DEFAULT_HEIGHT = 220;

interface QueryLogState {
  entries: QueryLogEntry[];
  open: boolean;
  height: number;
  push: (entry: QueryLogEntry) => void;
  clear: (connectionId?: string) => void;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  setHeight: (height: number) => void;
}

export const useQueryLogStore = create<QueryLogState>((set) => ({
  entries: [],
  open: false,
  height: DEFAULT_HEIGHT,
  push: (entry) =>
    set((state) => {
      const next = [entry, ...state.entries];
      return {
        entries: next.length > MAX_ENTRIES ? next.slice(0, MAX_ENTRIES) : next,
      };
    }),
  clear: (connectionId) =>
    set((state) => ({
      entries: connectionId
        ? state.entries.filter((entry) => entry.connectionId !== connectionId)
        : [],
    })),
  setOpen: (open) => set({ open }),
  toggle: () => set((state) => ({ open: !state.open })),
  setHeight: (height) =>
    set({ height: Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(height))) }),
}));
