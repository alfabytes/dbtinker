import type { AiProvider, SchemaTree } from "./ipc";

export const AI_PROVIDER_DEFAULTS: Record<
  AiProvider,
  { label: string; defaultModel: string; defaultBaseUrl: string; requiresKey: boolean }
> = {
  ollama: {
    label: "Ollama (Local)",
    defaultModel: "qwen2.5-coder:7b",
    defaultBaseUrl: "http://127.0.0.1:11434",
    requiresKey: false,
  },
  openai: {
    label: "OpenAI",
    defaultModel: "gpt-4o-mini",
    defaultBaseUrl: "https://api.openai.com/v1",
    requiresKey: true,
  },
  anthropic: {
    label: "Anthropic",
    defaultModel: "claude-3-5-sonnet-latest",
    defaultBaseUrl: "https://api.anthropic.com",
    requiresKey: true,
  },
  gemini: {
    label: "Google Gemini",
    defaultModel: "gemini-2.0-flash",
    defaultBaseUrl: "https://generativelanguage.googleapis.com",
    requiresKey: true,
  },
};

/**
 * Builds a compact metadata-only schema summary (table & column names only — never row data).
 */
export function buildSchemaContextForAi(
  schemaTree?: SchemaTree,
  maxTables = 100,
): string {
  if (!schemaTree || schemaTree.schemas.length === 0) return "";
  const lines: string[] = [];
  let count = 0;
  for (const schema of schemaTree.schemas) {
    for (const table of [...schema.tables, ...schema.views]) {
      if (count >= maxTables) break;
      const prefix = schema.name && schema.name !== "main" ? `${schema.name}.` : "";
      const pkSet = new Set(table.primaryKey ?? []);
      const cols = (table.columns ?? [])
        .map((c) => (pkSet.has(c) ? `${c} [PK]` : c))
        .join(", ");
      lines.push(`${table.kind === "view" ? "VIEW " : ""}${prefix}${table.name}(${cols})`);
      count += 1;
    }
    if (count >= maxTables) break;
  }
  return lines.join("\n");
}
