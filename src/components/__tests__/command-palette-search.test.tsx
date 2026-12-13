import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  CommandPalette,
  scorePaletteItem,
  type PaletteItem,
} from "../CommandPalette/CommandPalette";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Phase C: Smarter Cmd+K CommandPalette & Column Search", () => {
  it("hides searchOnly column items by default and ranks exact column matches first when typing", () => {
    const onOpenOrders = vi.fn();
    const items: PaletteItem[] = [
      { id: "tbl-users", label: "public.users", detail: "table", onSelect: vi.fn() },
      {
        id: "col-org-orders",
        label: "organization_id",
        detail: "column · public.orders",
        keywords: "public.orders.organization_id",
        searchOnly: true,
        onSelect: onOpenOrders,
      },
      {
        id: "redis-key",
        label: "skypiea:ads:homepage:top",
        detail: "redis · string",
        onSelect: vi.fn(),
      },
    ];

    expect(scorePaletteItem("", items[1]!)).toBe(-1);
    expect(scorePaletteItem("organization_id", items[1]!)).toBe(100);

    render(<CommandPalette items={items} open onOpenChange={vi.fn()} />);

    // Default open view hides searchOnly columns
    expect(screen.getByText("public.users")).toBeTruthy();
    expect(screen.queryByText("organization_id")).toBeNull();

    // Typing column name reveals and selects it
    const input = screen.getByRole("combobox", { name: "Search commands" });
    fireEvent.change(input, { target: { value: "organization_id" } });
    expect(screen.getByText("organization_id")).toBeTruthy();
    expect(screen.getByText("column · public.orders")).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpenOrders).toHaveBeenCalledTimes(1);
  });
});
