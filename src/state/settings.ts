import { create } from "zustand";

export type TimestampDisplayMode = "raw" | "utc" | "local";

export interface AppSettings {
  editorFontSize: number;
  defaultRowLimit: number;
  timestampDisplay: TimestampDisplayMode;
  accentColor: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  editorFontSize: 13,
  defaultRowLimit: 1000,
  timestampDisplay: "raw",
  accentColor: "#8c0dce",
};

export const ACCENT_PRESETS: Array<{ name: string; hex: string }> = [
  { name: "Brand Purple", hex: "#8c0dce" },
  { name: "Indigo", hex: "#6366f1" },
  { name: "Sky", hex: "#0284c7" },
  { name: "Emerald", hex: "#10b981" },
  { name: "Amber", hex: "#d97706" },
  { name: "Rose", hex: "#e11d48" },
];

const STORAGE_KEY = "dbtinker:settings:v1";

function loadStoredSettings(): AppSettings {
  try {
    const raw =
      typeof localStorage !== "undefined"
        ? localStorage.getItem(STORAGE_KEY)
        : null;
    if (!raw) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    return {
      editorFontSize:
        typeof parsed.editorFontSize === "number" &&
        parsed.editorFontSize >= 11 &&
        parsed.editorFontSize <= 18
          ? parsed.editorFontSize
          : DEFAULT_SETTINGS.editorFontSize,
      defaultRowLimit:
        typeof parsed.defaultRowLimit === "number" &&
        parsed.defaultRowLimit >= 50 &&
        parsed.defaultRowLimit <= 10000
          ? parsed.defaultRowLimit
          : DEFAULT_SETTINGS.defaultRowLimit,
      timestampDisplay:
        parsed.timestampDisplay === "utc" ||
        parsed.timestampDisplay === "local" ||
        parsed.timestampDisplay === "raw"
          ? parsed.timestampDisplay
          : DEFAULT_SETTINGS.timestampDisplay,
      accentColor:
        typeof parsed.accentColor === "string" &&
        /^#[0-9a-f]{6}$/i.test(parsed.accentColor)
          ? parsed.accentColor
          : DEFAULT_SETTINGS.accentColor,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function applySettingsToDocument(settings: AppSettings) {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.style.setProperty("--editor-font-size", `${settings.editorFontSize}px`);
  if (settings.accentColor.toLowerCase() !== DEFAULT_SETTINGS.accentColor) {
    root.style.setProperty("--primary", settings.accentColor);
    root.style.setProperty("--ring", settings.accentColor);
    root.style.setProperty("--selection", settings.accentColor);
  } else {
    root.style.removeProperty("--primary");
    root.style.removeProperty("--ring");
    root.style.removeProperty("--selection");
  }
}

export function formatTemporalDisplay(
  raw: string,
  mode: TimestampDisplayMode,
): string {
  if (mode === "raw") return raw;
  // Only reformat full ISO-like timestamps (leave date-only or time-only values intact)
  if (!/\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}/.test(raw)) return raw;
  const normalized = raw.includes("T") ? raw : raw.replace(" ", "T");
  const parsed = new Date(
    /[zZ]|[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : `${normalized}Z`,
  );
  if (Number.isNaN(parsed.getTime())) return raw;
  if (mode === "utc") {
    return parsed.toISOString().replace("T", " ").replace(/\.\d{3}Z$/, " UTC");
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${parsed.getFullYear()}-${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}:${pad(parsed.getSeconds())}`;
}

interface SettingsState extends AppSettings {
  update: (patch: Partial<AppSettings>) => void;
  reset: () => void;
}

const initial = loadStoredSettings();
applySettingsToDocument(initial);

export const useSettingsStore = create<SettingsState>((set) => ({
  ...initial,
  update(patch) {
    set((current) => {
      const next: AppSettings = {
        editorFontSize: patch.editorFontSize ?? current.editorFontSize,
        defaultRowLimit: patch.defaultRowLimit ?? current.defaultRowLimit,
        timestampDisplay: patch.timestampDisplay ?? current.timestampDisplay,
        accentColor: patch.accentColor ?? current.accentColor,
      };
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage quota errors
      }
      applySettingsToDocument(next);
      return next;
    });
  },
  reset() {
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore
    }
    applySettingsToDocument(DEFAULT_SETTINGS);
    set(DEFAULT_SETTINGS);
  },
}));
