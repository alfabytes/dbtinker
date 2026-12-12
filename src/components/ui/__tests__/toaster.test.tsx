import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Toaster } from "../toaster";
import { toast } from "@/state/toast";

beforeEach(() => {
  toast.clear();
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  toast.clear();
  vi.useRealTimers();
});

it("auto-dismisses success toasts after 4s and pauses countdown on hover", () => {
  render(<Toaster />);
  act(() => {
    toast.success("Committed 1 inserted");
  });

  const status = screen.getByRole("status");
  expect(status.textContent).toContain("Committed 1 inserted");
  expect(screen.queryByRole("button", { name: "Copy error message" })).toBeNull();

  act(() => {
    vi.advanceTimersByTime(2500);
  });
  expect(screen.getByRole("status")).toBeTruthy();

  // Hovering pauses auto-dismiss indefinitely
  fireEvent.mouseEnter(status);
  act(() => {
    vi.advanceTimersByTime(10000);
  });
  expect(screen.getByRole("status")).toBeTruthy();

  // Leaving resumes the remaining ~1500ms, then runs the 180ms exit transition
  fireEvent.mouseLeave(status);
  act(() => {
    vi.advanceTimersByTime(1550);
  });
  expect(screen.getByRole("status").getAttribute("data-state")).toBe("closing");
  act(() => {
    vi.advanceTimersByTime(200);
  });
  expect(screen.queryByRole("status")).toBeNull();
});

it("shows error toasts for 8s with Copy and Dismiss controls and dedupes identical messages", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  render(<Toaster />);
  act(() => {
    toast.error('null value in column "id" violates not-null constraint');
    toast.error('null value in column "id" violates not-null constraint');
  });

  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]!.getAttribute("data-state")).toBe("open");
  expect(alerts[0]!.textContent).toContain('violates not-null constraint');

  fireEvent.click(screen.getByRole("button", { name: "Copy error message" }));
  expect(writeText).toHaveBeenCalledWith(
    'null value in column "id" violates not-null constraint',
  );

  // Still visible at 5s
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  expect(screen.getByRole("alert")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Dismiss notification" }));
  expect(screen.getByRole("alert").getAttribute("data-state")).toBe("closing");
  act(() => {
    vi.advanceTimersByTime(200);
  });
  expect(screen.queryByRole("alert")).toBeNull();
});
