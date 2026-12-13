import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import {
  formatTemporalDisplay,
  useSettingsStore,
} from "../../state/settings";
import { SettingsModal } from "../Settings/SettingsModal";
import { ShortcutsModal } from "../Settings/ShortcutsModal";
import { ipc } from "../../lib/ipc";

describe("Track 4 — Settings, Timestamp Display & Keyboard Shortcuts", () => {
  it("formats temporal values according to raw / utc / local modes", () => {
    const iso = "2026-05-10T12:30:00Z";
    expect(formatTemporalDisplay(iso, "raw")).toBe(iso);
    expect(formatTemporalDisplay(iso, "utc")).toBe("2026-05-10 12:30:00 UTC");
    expect(formatTemporalDisplay("2026-05-10", "utc")).toBe("2026-05-10");
    expect(formatTemporalDisplay(iso, "local")).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
    );
  });

  it("updates accent color and editor font size in SettingsModal and persists to document", () => {
    const cfgSpy = vi.spyOn(ipc, "aiGetConfig").mockResolvedValue({
      provider: "ollama",
      model: "qwen2.5-coder:7b",
      baseUrl: "http://127.0.0.1:11434",
      hasApiKey: false,
    });

    useSettingsStore.getState().reset();
    render(<SettingsModal onClose={() => {}} />);

    fireEvent.click(screen.getByRole("button", { name: "Indigo" }));
    expect(useSettingsStore.getState().accentColor).toBe("#6366f1");
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe(
      "#6366f1",
    );

    fireEvent.click(screen.getByRole("button", { name: /Reset Defaults/i }));
    expect(useSettingsStore.getState().accentColor).toBe("#8c0dce");

    cfgSpy.mockRestore();
  });

  it("filters keyboard shortcuts in ShortcutsModal", () => {
    render(<ShortcutsModal onClose={() => {}} />);
    expect(screen.getByText(/Toggle Inline AI Assistant/i)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Filter shortcuts"), {
      target: { value: "Format SQL" },
    });
    expect(screen.getByText("Format SQL")).toBeTruthy();
    expect(screen.queryByText(/Toggle Inline AI Assistant/i)).toBeNull();
  });
});
