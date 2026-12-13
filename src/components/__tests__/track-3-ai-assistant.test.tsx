import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ipc, type SchemaTree } from "../../lib/ipc";
import { buildSchemaContextForAi } from "../../lib/ai-assistant";
import { AiPromptBar } from "../AiAssistant/AiPromptBar";

describe("Track 3 — Local-First AI Query Assistant (Ollama / BYOK)", () => {
  it("builds metadata-only schema context without row data", () => {
    const tree: SchemaTree = {
      engine: "postgres",
      schemas: [
        {
          name: "public",
          tables: [
            {
              schema: "public",
              name: "orders",
              kind: "table",
              columns: ["id", "customer_id", "total"],
              primaryKey: ["id"],
            },
          ],
          views: [
            {
              schema: "public",
              name: "monthly_sales",
              kind: "view",
              columns: ["month", "revenue"],
              primaryKey: [],
            },
          ],
          functions: [],
        },
      ],
    };

    const ctx = buildSchemaContextForAi(tree);
    expect(ctx).toContain("public.orders(id [PK], customer_id, total)");
    expect(ctx).toContain("VIEW public.monthly_sales(month, revenue)");
  });

  it("generates a reviewable SQL proposal and applies it only on user confirmation", async () => {
    const getCfgSpy = vi.spyOn(ipc, "aiGetConfig").mockResolvedValue({
      provider: "ollama",
      model: "qwen2.5-coder:7b",
      baseUrl: "http://127.0.0.1:11434",
      hasApiKey: false,
    });
    const genSpy = vi.spyOn(ipc, "aiGenerateQuery").mockResolvedValue({
      query: "SELECT customer_id, SUM(total) FROM orders GROUP BY 1 LIMIT 10;",
      explanation: "Aggregates revenue per customer.",
      provider: "ollama",
      model: "qwen2.5-coder:7b",
    });

    const onReplace = vi.fn();
    const onClose = vi.fn();

    render(
      <AiPromptBar
        engine="postgres"
        schemaContext="public.orders(id [PK], customer_id, total)"
        onReplace={onReplace}
        onClose={onClose}
      />,
    );

    const input = screen.getByLabelText("AI prompt");
    fireEvent.change(input, { target: { value: "top 10 customers by revenue" } });
    fireEvent.click(screen.getByRole("button", { name: /Ask AI/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/SELECT customer_id, SUM\(total\)/),
      ).toBeTruthy();
    });
    // Must not overwrite editor before explicit Apply click
    expect(onReplace).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Replace Editor/i }));
    expect(onReplace).toHaveBeenCalledWith(
      "SELECT customer_id, SUM(total) FROM orders GROUP BY 1 LIMIT 10;",
    );
    expect(onClose).toHaveBeenCalled();

    getCfgSpy.mockRestore();
    genSpy.mockRestore();
  });
});
