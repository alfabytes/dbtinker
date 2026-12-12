import { create } from "zustand";

export type ToastKind = "success" | "error" | "info";

export interface ToastItem {
  id: string;
  kind: ToastKind;
  title?: string;
  message: string;
  durationMs: number;
  updatedAt: number;
}

export interface ToastOptions {
  title?: string;
  durationMs?: number;
}

const DEFAULT_DURATION: Record<ToastKind, number> = {
  success: 4000,
  info: 4000,
  error: 8000,
};

const MAX_TOASTS = 5;

interface ToastState {
  items: ToastItem[];
  push: (kind: ToastKind, message: string, options?: ToastOptions) => string;
  dismiss: (id: string) => void;
  clear: () => void;
}

export const useToastStore = create<ToastState>((set, get) => ({
  items: [],
  push: (kind, message, options) => {
    const trimmed = message.trim();
    if (!trimmed) return "";
    const now = Date.now();
    const durationMs = options?.durationMs ?? DEFAULT_DURATION[kind];
    const existing = get().items.find(
      (item) =>
        item.kind === kind &&
        item.message === trimmed &&
        item.title === options?.title,
    );
    if (existing) {
      set((state) => ({
        items: state.items.map((item) =>
          item.id === existing.id
            ? { ...item, durationMs, updatedAt: now }
            : item,
        ),
      }));
      return existing.id;
    }
    const id =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${now}-${Math.random().toString(36).slice(2, 8)}`;
    set((state) => {
      const next = [
        ...state.items,
        {
          id,
          kind,
          title: options?.title,
          message: trimmed,
          durationMs,
          updatedAt: now,
        },
      ];
      return {
        items: next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next,
      };
    });
    return id;
  },
  dismiss: (id) =>
    set((state) => ({
      items: state.items.filter((item) => item.id !== id),
    })),
  clear: () => set({ items: [] }),
}));

export const toast = {
  success: (message: string, options?: ToastOptions) =>
    useToastStore.getState().push("success", message, options),
  error: (message: string, options?: ToastOptions) =>
    useToastStore.getState().push("error", message, options),
  info: (message: string, options?: ToastOptions) =>
    useToastStore.getState().push("info", message, options),
  dismiss: (id: string) => useToastStore.getState().dismiss(id),
  clear: () => useToastStore.getState().clear(),
};
