import { describe, expect, test } from "bun:test";
import { catalogContextWindow } from "./context-window";

describe("catalogContextWindow", () => {
  test("keeps total capacity separate from the prompt and reply limits", () => {
    // OpenAI's GPT-5.5 as OpenCode 1.19.5 lists it under a ChatGPT login.
    expect(catalogContextWindow({ context: 400000, input: 272000, output: 128000 })).toEqual({
      contextLimit: 400000, inputLimit: 272000, outputLimit: 128000,
      contextWindow: { source: "catalog", freshness: "current" },
    });
  });

  test("without a prompt limit the capacity is the window", () => {
    expect(catalogContextWindow({ context: 262144, output: 65536 })).toEqual({
      contextLimit: 262144, outputLimit: 65536,
      contextWindow: { source: "catalog", freshness: "current" },
    });
  });

  test("the prompt and reply limits need not add up to capacity", () => {
    expect(catalogContextWindow({ context: 1048576, input: 1048576, output: 131072 })).toEqual({
      contextLimit: 1048576, inputLimit: 1048576, outputLimit: 131072,
      contextWindow: { source: "catalog", freshness: "current" },
    });
  });

  test("absent, zero, or malformed limits state no window", () => {
    expect(catalogContextWindow(undefined)).toEqual({});
    expect(catalogContextWindow({ context: 0, output: 0 })).toEqual({});
    expect(catalogContextWindow({ context: 0, input: 0 })).toEqual({});
    expect(catalogContextWindow({ context: Number.NaN, input: -1 })).toEqual({});
  });

  test("a prompt limit alone does not establish total capacity", () => {
    expect(catalogContextWindow({ input: 100000 })).toEqual({ inputLimit: 100000 });
  });
});
