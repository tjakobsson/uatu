// OpenCode's TUI divides the last call's tokens by `context`. Keep the
// prompt and reply limits separate for the expanded meter: `input` can
// constrain compaction without being the denominator the TUI displays.

import type { ChatModel } from "../types";

export type OpenCodeCatalogLimit = { context?: number; input?: number; output?: number };

const positive = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

export function catalogContextWindow(limit: OpenCodeCatalogLimit | undefined): Pick<ChatModel, "contextLimit" | "contextWindow" | "inputLimit" | "outputLimit"> {
  const context = positive(limit?.context);
  const input = positive(limit?.input);
  const output = positive(limit?.output);
  return {
    ...(context !== undefined ? { contextLimit: context, contextWindow: { source: "catalog" as const, freshness: "current" as const } } : {}),
    ...(input !== undefined ? { inputLimit: input } : {}),
    ...(output !== undefined ? { outputLimit: output } : {}),
  };
}
