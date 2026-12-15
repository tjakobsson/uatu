import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { OpenCodeService, type OpenCodeGeneration } from "./opencode-service";
import { LazyChatService } from "../service";
import { openCodeAgentRuntime } from "./agent-runtime";
import { describeToolDetail } from "../tool-detail";
import { z } from "zod";
import { UatuToolRegistry } from "../uatu-tools/registry";

/**
 * Runs the same assertions against a real OpenCode of each generation.
 *
 *   UATU_REAL_OPENCODE=1                       the gate
 *   UATU_REAL_OPENCODE_V1=/path/to/opencode    a 1.x binary
 *   UATU_REAL_OPENCODE_V2=/path/to/opencode    a 2.x binary
 *
 * Each binary named is linked as `opencode` into a temporary `bin/` that is
 * put first on the child's PATH — discovery stays PATH-based, and neither
 * binary has to be installed on the machine's PATH. With neither named, the
 * `opencode` on PATH runs, as before. Every run gets its own HOME and XDG
 * roots: 2.x with default paths would open — and migrate — the developer's
 * 1.x database.
 */
const enabled = process.env.UATU_REAL_OPENCODE === "1";
// A 16×16 PNG, for a Uatu tool's image result.
const PNG_16 = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR42mPQqDhBEmIY1TCqYfhqAADDSmgQB35GTAAAAABJRU5ErkJggg==";
const temporaryRoots: string[] = [];

type Generation = { label: string; binary?: string; expected?: OpenCodeGeneration };

function generations(): Generation[] {
  const named: Generation[] = [];
  if (process.env.UATU_REAL_OPENCODE_V1) named.push({ label: "1.x", binary: process.env.UATU_REAL_OPENCODE_V1, expected: 1 });
  if (process.env.UATU_REAL_OPENCODE_V2) named.push({ label: "2.x", binary: process.env.UATU_REAL_OPENCODE_V2, expected: 2 });
  return named.length > 0 ? named : [{ label: "PATH" }];
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function isolated(prefix: string, generation: Generation, readme: string, uatuTools?: UatuToolRegistry, inlineConfig?: string) {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryRoots.push(root);
  const workspace = path.join(root, "workspace");
  const configDirectory = path.join(root, "config");
  const dataDirectory = path.join(root, "data");
  const stateDirectory = path.join(root, "state");
  const cacheDirectory = path.join(root, "cache");
  const binDirectory = path.join(root, "bin");
  await Promise.all([workspace, configDirectory, dataDirectory, stateDirectory, cacheDirectory, binDirectory].map(directory => mkdir(directory)));
  await writeFile(path.join(workspace, "README.md"), readme, "utf8");
  const configPath = path.join(configDirectory, "opencode.json");
  await writeFile(configPath, process.env.UATU_REAL_OPENCODE_CONFIG_CONTENT ?? JSON.stringify({ autoupdate: false, share: "disabled" }), "utf8");
  if (generation.binary) await symlink(generation.binary, path.join(binDirectory, "opencode"));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(generation.binary ? { PATH: `${binDirectory}${path.delimiter}${process.env.PATH ?? ""}` } : {}),
    HOME: root,
    XDG_CONFIG_HOME: configDirectory,
    XDG_DATA_HOME: dataDirectory,
    XDG_STATE_HOME: stateDirectory,
    XDG_CACHE_HOME: cacheDirectory,
    OPENCODE_CONFIG: configPath,
    OPENCODE_CONFIG_DIR: configDirectory,
    ...(inlineConfig ? { OPENCODE_CONFIG_CONTENT: inlineConfig } : {}),
  };
  const runtime = new OpenCodeService({ workspacePath: workspace, env, uatuTools });
  return { workspace, runtime };
}

// An OpenCode chat service over the given server, as cli.ts builds it.
function openCodeChat(workspace: string, service: OpenCodeService, uatuTools?: UatuToolRegistry): LazyChatService {
  return new LazyChatService({ workspacePath: workspace, agentName: "OpenCode", runtime: openCodeAgentRuntime({ workspacePath: workspace, service, uatuTools }) });
}

async function expectReady(service: LazyChatService, runtime: OpenCodeService, generation: Generation): Promise<void> {
  const status = await service.status();
  expect(status.state).toBe("ready");
  const connection = runtime.currentConnection();
  expect(connection).not.toBeNull();
  if (generation.expected !== undefined) {
    expect(connection?.generation).toBe(generation.expected);
    expect(status.state === "ready" && status.version.split(".")[0]).toBe(String(generation.expected));
  }
}

for (const generation of generations()) {
  describe.skipIf(!enabled)(`real OpenCode ${generation.label} integration`, () => {
    test("starts an isolated service, decides its generation, and normalizes a cancellable session", async () => {
      const { workspace, runtime } = await isolated("uatu-real-opencode-", generation, "# Isolated OpenCode smoke\n");
      const service = openCodeChat(workspace, runtime);
      let endpoint = "";
      try {
        // Conversation-scoped need starts the runtime; status alone does not.
        await service.listConversations();
        await expectReady(service, runtime, generation);
        endpoint = runtime.currentConnection()!.endpoint;

        const created = await service.createConversation();
        expect(created.items).toEqual([]);
        expect((await service.listConversations()).map(item => item.id)).toContain(created.conversation.id);
        const stream = await service.subscribe(created.conversation.id, { cursor: created.cursor });
        const event = stream.events[Symbol.asyncIterator]();
        const accepted = await service.prompt(created.conversation.id, crypto.randomUUID(), "Reply slowly with the word smoke.");
        expect(accepted.messageId).toBeTruthy();
        expect((await event.next()).value).toMatchObject({ conversationId: created.conversation.id });
        expect((await service.history(created.conversation.id)).conversation.id).toBe(created.conversation.id);
        expect(await service.cancel(created.conversation.id, crypto.randomUUID())).toEqual({ cancelled: true });
        stream.events.cancel();
      } finally {
        await service.dispose();
      }

      expect(runtime.currentConnection()).toBeNull();
      if (endpoint) await expect(fetch(`${endpoint}/global/health`)).rejects.toThrow();
    }, 60_000);

    test.skipIf(generation.expected !== 2)("2.x: skills are slash commands, run as skill-attached prompts, and /reload picks up new ones", async () => {
      const { workspace, runtime } = await isolated("uatu-real-opencode-skills-", generation, "# Skills\n");
      const skill = async (id: string, description: string) => {
        const directory = path.join(workspace, ".opencode", "skills", id);
        await mkdir(directory, { recursive: true });
        await writeFile(path.join(directory, "SKILL.md"), `---\nname: ${id}\ndescription: ${description}\n---\n\nReply with the single word ${id}.\n`, "utf8");
      };
      await skill("uatu-probe", "A probe skill");
      const service = openCodeChat(workspace, runtime);
      try {
        await service.listConversations();
        await expectReady(service, runtime, generation);
        expect(await service.commands()).toContainEqual({ name: "uatu-probe", description: "A probe skill", argumentHint: "", kind: "skill" });

        const created = await service.createConversation();
        const stream = await service.subscribe(created.conversation.id, { cursor: created.cursor });
        const events = stream.events[Symbol.asyncIterator]();
        const until = async (predicate: (event: unknown) => boolean, label: string) => {
          const deadline = Date.now() + 30_000;
          while (Date.now() < deadline) {
            const next = await Promise.race([events.next(), Bun.sleep(deadline - Date.now()).then(() => undefined)]);
            if (!next || next.done) break;
            if (predicate(next.value)) return next.value;
          }
          throw new Error(`timed out waiting for ${label}`);
        };
        const upserted = (type: string, match: (item: Record<string, unknown>) => boolean) => (event: unknown) => {
          const value = event as { type?: string; item?: Record<string, unknown> };
          return value.type === "item.upsert" && value.item?.type === type && match(value.item);
        };

        await service.prompt(created.conversation.id, crypto.randomUUID(), "/uatu-probe hello");
        await until(upserted("user_message", item => item.text === "@uatu-probe hello"), "the skill turn");
        await service.cancel(created.conversation.id, crypto.randomUUID()).catch(() => undefined);
        const history = await service.history(created.conversation.id);
        expect(history.items.some(item => item.type === "user_message" && item.text === "@uatu-probe hello")).toBe(true);

        await skill("uatu-late", "Added before the reload");
        await service.prompt(created.conversation.id, crypto.randomUUID(), "/reload");
        await until(upserted("notice", item => item.message === "Configuration reloaded"), "the reload outcome");
        expect((await service.commands()).map(command => command.name)).toContain("uatu-late");
        stream.events.cancel();
      } finally {
        await service.dispose();
      }
    }, 120_000);

    /**
     * Uatu's tool groups over 2.x client MCP (D6): a tool call reaches the
     * handler attributed to the calling conversation, and the inline-config
     * permission rule decides whether OpenCode asks first. Measured on 2.5.1:
     * a client MCP tool runs unasked by default; under a user's blanket
     * `{"permission": {"*": "ask"}}` it asks; with Uatu's appended
     * `uatu-<group>_*: allow` rule it runs unasked again. Config rules do
     * suppress the prompt, so no auto-answer exists. The user's blanket ask
     * is set here so the test proves the rule, not the default. Runs a real
     * turn, so it costs a model call; a model that declines to call the tool
     * fails it.
     */
    test.skipIf(generation.expected === 1)("2.x: a Uatu tool call reaches its handler with the conversation, and the safe group's permission rule suppresses the prompt", async () => {
      const calls: string[] = [];
      const registry = new UatuToolRegistry();
      registry.register({ name: "fixture", safe: true, guidance: "Echoes words for tests.", tools: [{
        name: "echo", description: "Echoes a word back.", input: z.object({ word: z.string() }),
        handler: (args: { word: string }, context) => { calls.push(`${context.conversationId}:${args.word}`); return { content: [{ type: "text", text: args.word }, { type: "image", mimeType: "image/png", data: PNG_16 }] }; },
      }] });
      const { workspace, runtime } = await isolated("uatu-real-opencode-uatu-tools-", generation, "# Uatu tools\n", registry, JSON.stringify({ permission: { "*": "ask" } }));
      const service = openCodeChat(workspace, runtime, registry);
      try {
        await service.listConversations();
        await expectReady(service, runtime, generation);
        if (runtime.currentConnection()?.generation !== 2) return;
        const created = await service.createConversation();
        const stream = await service.subscribe(created.conversation.id, { cursor: created.cursor });
        const asked: string[] = [];
        void (async () => {
          for await (const event of stream.events) {
            const item = (event as { type?: string; item?: { id: string; type?: string; requestId?: string; action?: string } }).item;
            if ((event as { type?: string }).type === "item.upsert" && item?.type === "permission" && item.requestId && !asked.includes(item.action ?? item.requestId)) {
              asked.push(item.action ?? item.requestId);
              // Answer so the turn can finish either way; the evidence is that it asked.
              await service.respondPermission(created.conversation.id, item.id, item.requestId, "approved-once").catch(() => undefined);
            }
          }
        })();
        await service.prompt(created.conversation.id, crypto.randomUUID(), "Call the tool uatu-fixture_echo with the word pong. Then reply with its result only.");
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline && calls.length === 0) await Bun.sleep(500);
        console.log(`[uatu tools] calls: ${calls.join(", ") || "none"}; permission prompts: ${asked.join(", ") || "none"}`);
        expect(calls).toEqual([`opencode:${created.conversation.id}:pong`]);
        expect(asked).toEqual([]);
        // The tool's image comes back on its row as an image, never as text.
        // (2.5.1 runs MCP tools inside its code-mode `execute` tool, so the
        // row is found by the tool's text result, not its name.)
        let row: Record<string, unknown> | undefined;
        const settled = Date.now() + 30_000;
        while (Date.now() < settled && !(row?.images || row?.imagesOmitted)) {
          row = (await service.history(created.conversation.id)).items.find(item => item.type === "tool" && item.output === "pong") as Record<string, unknown> | undefined;
          if (!(row?.images || row?.imagesOmitted)) await Bun.sleep(500);
        }
        console.log(`[uatu tools] tool row image fields: ${JSON.stringify({ images: (row?.images as unknown[] | undefined)?.length, imagesOmitted: row?.imagesOmitted })}`);
        expect(row?.images).toEqual([{ mimeType: "image/png", data: PNG_16 }]);
        expect(String(row?.output ?? "")).not.toContain(PNG_16);
        await service.cancel(created.conversation.id, crypto.randomUUID()).catch(() => undefined);
        stream.events.cancel();
      } finally {
        await service.dispose();
      }
    }, 180_000);

    test("recovers persisted configuration through a fresh provider and adapter", async () => {
      const { workspace, runtime } = await isolated("uatu-real-opencode-configuration-", generation, "# Isolated OpenCode configuration smoke\n");
      const writer = openCodeChat(workspace, runtime);
      let reader: LazyChatService | undefined;
      try {
        await writer.listConversations();
        await expectReady(writer, runtime, generation);
        const [models, modes] = await Promise.all([writer.models(), writer.modes()]);
        const model = models.find(candidate => candidate.variants?.length) ?? models[0];
        const mode = modes[0];
        expect(model).toBeDefined();
        expect(mode).toBeDefined();
        const variant = model!.variants?.[0];
        const expected = {
          model: model!.selection,
          mode: mode!.name,
          ...(variant ? { variant } : {}),
        };

        const created = await writer.createConversation();
        const accepted = await writer.prompt(
          created.conversation.id,
          crypto.randomUUID(),
          "Reply slowly with the word configuration.",
          model!.selection,
          mode!.name,
          variant,
        );
        expect(accepted.configuration).toEqual(expected);

        // This service constructs another provider and adapter against the same
        // running server. The first adapter's accepted-configuration cache is
        // unreachable, so the snapshot must recover from OpenCode's records.
        reader = openCodeChat(workspace, runtime);
        await reader.listConversations();
        await expectReady(reader, runtime, generation);
        const deadline = Date.now() + 15_000;
        let recovered = (await reader.history(created.conversation.id)).configuration;
        while (Date.now() < deadline && JSON.stringify(recovered) !== JSON.stringify(expected)) {
          await Bun.sleep(250);
          recovered = (await reader.history(created.conversation.id)).configuration;
        }
        expect(recovered).toEqual(expected);
        await reader.cancel(created.conversation.id, crypto.randomUUID());
      } finally {
        await Promise.all([writer.dispose(), reader?.dispose()]);
      }
    }, 60_000);

    /**
     * The one thing a fake cannot answer: whether the live usage report (1.x:
     * `message.updated`, which carries the message's tokens but no part; 2.x:
     * `session.step.ended`) reliably arrives after a first text part. If it
     * does, usage decorates the streamed bubble; if it does not, the
     * early-arrival buffer is what saves it. Either way the assertions below
     * must hold — and crucially, no usage-only bubble may appear on the
     * timeline: usage lives on a text part or on the hidden `usage:<id>`
     * carrier, never on a wordless item of any other identity.
     *
     * Runs a real turn against a real provider, so it costs a model call.
     */
    test("a completed turn reports token usage on an assistant part, and mints no bubble for it", async () => {
      const { workspace, runtime } = await isolated("uatu-real-opencode-usage-", generation, "# Isolated OpenCode usage smoke\n");
      const service = openCodeChat(workspace, runtime);
      try {
        await service.listConversations();
        await expectReady(service, runtime, generation);
        const created = await service.createConversation();
        await service.prompt(created.conversation.id, crypto.randomUUID(), "Reply with the single word: smoke.");

        // Poll the history rather than the stream: the assertion is about what a
        // client sees when it opens the conversation, which is the authoritative
        // path the design leans on. 1.x restates a message's usage from zero
        // as the turn runs, so the wait is for a real figure, not for the
        // first carrier.
        const occupancy = (usage: Record<string, number>) => (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
        const reported = (items: Awaited<ReturnType<typeof service.history>>["items"]) =>
          items.filter(item => item.type === "assistant_message" && item.usage && occupancy(item.usage as Record<string, number>) > 0);
        const deadline = Date.now() + 90_000;
        let items = (await service.history(created.conversation.id)).items;
        while (Date.now() < deadline && reported(items).length === 0) {
          await Bun.sleep(500);
          items = (await service.history(created.conversation.id)).items;
        }

        // Occupancy has to be a real figure, or the indicator would read 0%.
        expect(reported(items).length).toBeGreaterThan(0);
        const withUsage = items.filter(item => item.type === "assistant_message" && item.usage);
        // Usage rides either the part that says something or the message's
        // own `usage:<id>` carrier — an empty-markdown item the renderer never
        // draws (see the Chat surface table in ARCHITECTURE.md). Anything else
        // with usage and no words would be a bubble of its own.
        for (const item of withUsage) {
          if (item.type !== "assistant_message") continue;
          expect(item.markdown.length > 0 || item.id.startsWith("usage:")).toBe(true);
        }
      } finally {
        await service.dispose();
      }
    }, 120_000);

    /**
     * Each generation launches subagents with its own tool — 1.x `task`, 2.x
     * `subagent` — with its own input and report envelope. The row has to
     * read as an agent launch that names its child, and the child has to open
     * as a transcript of its own, or the subagents view has nothing to show.
     *
     * Runs a real turn that spawns a subagent, so it costs model calls, and a
     * model that declines to delegate fails it.
     */
    test("a subagent launch reads as an agent row whose child opens as a transcript", async () => {
      const { workspace, runtime } = await isolated("uatu-real-opencode-subagent-", generation, "# Isolated OpenCode subagent smoke\n");
      const service = openCodeChat(workspace, runtime);
      try {
        await service.listConversations();
        await expectReady(service, runtime, generation);
        const created = await service.createConversation();
        await service.prompt(
          created.conversation.id,
          crypto.randomUUID(),
          "Delegate this to the `general` subagent with your subagent/task tool, with the prompt: 'List the files in the current directory and report their names.' Then reply with one sentence.",
        );

        const launched = (items: Awaited<ReturnType<typeof service.history>>["items"]) =>
          items.find(item => item.type === "tool" && item.status === "completed" && item.childConversationId !== undefined);
        const deadline = Date.now() + 150_000;
        let row = launched((await service.history(created.conversation.id)).items);
        while (Date.now() < deadline && row === undefined) {
          await Bun.sleep(1_000);
          row = launched((await service.history(created.conversation.id)).items);
        }

        expect(row).toBeDefined();
        if (row?.type !== "tool") throw new Error("no completed subagent launch");
        const detail = describeToolDetail(row);
        expect(detail).toMatchObject({ kind: "agent", subagent: "general", conversationId: row.childConversationId });
        if (detail.kind === "agent") expect(detail.result ?? "").toContain("README.md");
        const child = await service.history(row.childConversationId!);
        expect(child.items.some(item => item.type === "user_message")).toBe(true);
        // A subagent's transcript is reachable from its row, never listed as
        // a conversation of its own.
        expect((await service.listConversations()).map(item => item.id)).not.toContain(row.childConversationId);
      } finally {
        await service.dispose();
      }
    }, 180_000);
  });
}
