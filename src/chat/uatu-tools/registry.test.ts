import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { UNATTRIBUTED_CALL_MESSAGE, UatuToolRegistry, invokeUatuTool, isUatuServerName, uatuServerName, uatuToolJsonSchema, type UatuTool, type UatuToolGroup } from "./registry";

function fixtureGroup(calls: Array<{ args: unknown; conversationId: string }> = []): UatuToolGroup {
  const echo: UatuTool<z.ZodObject<{ word: z.ZodString }>> = {
    name: "echo",
    description: "Echoes a word.",
    input: z.object({ word: z.string().min(1) }),
    handler: (args, context) => {
      calls.push({ args, conversationId: context.conversationId });
      return { content: [{ type: "text", text: args.word }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] };
    },
  };
  const fail: UatuTool = { name: "fail", description: "Throws.", input: z.object({}), handler: () => { throw new Error("broken on purpose"); } };
  return { name: "fixture", safe: true, guidance: "Echoes words for tests.", tools: [echo, fail] };
}

describe("UatuToolRegistry", () => {
  test("registers groups once, in order, and names their servers uatu-<group>", () => {
    const registry = new UatuToolRegistry();
    registry.register(fixtureGroup());
    registry.register({ name: "second", safe: false, guidance: "Second.", tools: [] });
    expect(registry.groups().map(group => uatuServerName(group))).toEqual(["uatu-fixture", "uatu-second"]);
    expect(() => registry.register(fixtureGroup())).toThrow("already registered");
    expect(() => registry.register({ name: "Bad Name", safe: true, guidance: "", tools: [] })).toThrow("Invalid Uatu tool group name");
  });

  test("guidance names each group's server and purpose, and is empty without groups", () => {
    const registry = new UatuToolRegistry();
    expect(registry.guidance()).toBe("");
    registry.register(fixtureGroup());
    expect(registry.guidance()).toContain("`uatu-fixture`: Echoes words for tests.");
  });

  test("recognizes only uatu-<group> server names", () => {
    expect(isUatuServerName("uatu-render")).toBe(true);
    expect(isUatuServerName("uatu-")).toBe(false);
    expect(isUatuServerName("playwright")).toBe(false);
  });
});

describe("invokeUatuTool", () => {
  test("an attributed call reaches the handler with its qualified conversation and returns text and image content", async () => {
    const calls: Array<{ args: unknown; conversationId: string }> = [];
    const [echo] = fixtureGroup(calls).tools;
    const result = await invokeUatuTool(echo!, { word: "hello" }, { conversationId: "claude:abc" });
    expect(calls).toEqual([{ args: { word: "hello" }, conversationId: "claude:abc" }]);
    expect(result).toEqual({ content: [{ type: "text", text: "hello" }, { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] });
  });

  test("the top-level conversation defaults to the calling one and is passed through when attributed", async () => {
    const roots: string[] = [];
    const tool: UatuTool = { name: "root", description: "Names its root.", input: z.object({}), handler: (_args, context) => { roots.push(context.rootConversationId); return { content: [] }; } };
    await invokeUatuTool(tool, {}, { conversationId: "claude:abc" });
    await invokeUatuTool(tool, {}, { conversationId: "opencode:child", rootConversationId: "opencode:parent" });
    await invokeUatuTool(tool, {}, { conversationId: "opencode:child", rootConversationId: "not-qualified" });
    expect(roots).toEqual(["claude:abc", "opencode:parent", "opencode:child"]);
  });

  test("a call without an attributable conversation is refused and does no work", async () => {
    const calls: Array<{ args: unknown; conversationId: string }> = [];
    const [echo] = fixtureGroup(calls).tools;
    for (const conversationId of [undefined, null, "", "abc", "claude:", ":abc"]) {
      const result = await invokeUatuTool(echo!, { word: "hello" }, { conversationId });
      expect(result).toEqual({ content: [{ type: "text", text: UNATTRIBUTED_CALL_MESSAGE }], isError: true });
    }
    expect(calls).toEqual([]);
  });

  test("invalid arguments and a throwing handler become tool errors", async () => {
    const calls: Array<{ args: unknown; conversationId: string }> = [];
    const [echo, fail] = fixtureGroup(calls).tools;
    const invalid = await invokeUatuTool(echo!, { word: 3 }, { conversationId: "opencode:s1" });
    expect(invalid.isError).toBe(true);
    expect(invalid.content[0]).toMatchObject({ type: "text" });
    expect(calls).toEqual([]);
    expect(await invokeUatuTool(fail!, {}, { conversationId: "opencode:s1" })).toEqual({ content: [{ type: "text", text: "broken on purpose" }], isError: true });
  });

  test("tool input converts to a JSON Schema object without a $schema key", () => {
    const [echo] = fixtureGroup().tools;
    const schema = uatuToolJsonSchema(echo!);
    expect(schema.type).toBe("object");
    expect(schema.$schema).toBeUndefined();
    expect(schema.properties).toMatchObject({ word: { type: "string" } });
  });
});
