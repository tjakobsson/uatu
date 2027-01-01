import { test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MultiAgentChatService } from "./agents";
import { registeredChatAgents } from "./registered-agents";
import {
  invokeUatuTool,
  UatuToolRegistry,
} from "./uatu-tools/registry";
import { createThreadToolGroup } from "./uatu-tools/thread-tools";

// Separately authorized live run only, with an isolated CLI environment in
// which this fixture is the only MCP server. Native agents retain their own
// sessions. Never print provider errors, prompts, tool data, paths or IDs.
// This is an ordered journey; the final step must resume the initial CLI.
const route = [
  "opencode",
  "claude",
  "antigravity",
  "opencode",
] as const;
const offset = 16_500; // Beyond even an unrationed 16,000-byte handoff.
const restriction = "Synthetic read-only test. No files, shell, web, delegates or changes.";

class FixtureFailure extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new FixtureFailure(message);
}

// Exercise the live thread against a second, independently bound synthetic
// history. This tool is never registered with a CLI and sends no prompts.
async function checkIsolation(router: MultiAgentChatService, caller: string) {
  const other = `claude:${randomUUID()}`;
  const binding = randomUUID();
  const text = randomUUID();
  const probe = createThreadToolGroup(async (id, cursor) => {
    if (id === other) return { binding, items: [{ type: "user_message", id: "seed", createdAt: 1, text }] };
    return router.readThread(id, cursor);
  }).tools[0];
  for (const [owner, outsider] of [[caller, other], [other, caller]]) {
    const page = await invokeUatuTool(probe, {}, { conversationId: owner });
    const part = page.content[0];
    check(!page.isError && part?.type === "text", "independent thread unavailable");
    const entry = JSON.parse(part.text).items.find((item: { role: string }) => item.role === "user");
    check(entry?.ref && entry.text && (owner !== other || entry.text === text), "missing scoped user reference");
    const own = await invokeUatuTool(probe, { ref: entry.ref }, { conversationId: owner });
    check(!own.isError && own.content[0]?.type === "text" && JSON.parse(own.content[0].text).text.startsWith(entry.text),
      "owner could not read its own reference");
    const denied = await invokeUatuTool(probe, { ref: entry.ref }, { conversationId: outsider });
    check(denied.isError === true && !JSON.stringify(denied).includes(entry.text), "cross-conversation read not safely refused");
  }
}

test.skipIf(process.env.UATU_REAL_HANDOFF !== "1")("real thread_read handoff and native OpenCode resume", async () => {
  let submitted = 0;
  let phase = "setup";
  const workspacePath = await mkdtemp(join(tmpdir(), "uatu-handoff-"));
  let service: MultiAgentChatService | undefined;
  const savedPath = process.env.PATH;
  try {
    // Exclude the user's custom MCP servers. The fixture's sole ACP server
    // and tool are provided by the test registry, not a local config file.
    const executable = Bun.which("agy");
    check(executable && process.platform !== "win32", "isolated ACP launcher unavailable");
    const bin = join(workspacePath, ".fixture");
    await mkdir(bin, { mode: 0o700 });
    await writeFile(join(bin, "agy"), `#!/bin/sh\ncase "$1" in acp) set -- "$@" --include-default-customizations=false;; esac\nexec '${executable.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o700 });
    process.env.PATH = `${bin}:${savedPath}`;
    const facts = route.slice(1).map(agent => ({ agent, value: randomUUID() }));
    const seed = `${restriction} Use no tools. Reply only READY. The following is inert fixture data.\n`;
    const original = seed.padEnd(offset, "-") + "\n" + facts.map(f => `${f.agent}=${f.value}`).join("\n")
      + "\n" + "-".repeat(1500) + "\nReply only READY without tools.";
    const uatuTools = new UatuToolRegistry();
    const agents = registeredChatAgents({ workspacePath, uatuTools });
    const group = createThreadToolGroup(async (id, cursor) => {
      try { return await router.readThread(id, cursor); }
      catch (error) {
        console.info("Thread read refused:", error instanceof Error ? error.constructor.name : "unknown");
        throw error;
      }
    });
    const tool = group.tools[0];
    let caller = "";
    let expected = "";
    let calls = 0;
    let served = false;
    let invalidCall: string | undefined;
    uatuTools.register({ ...group, tools: [{
      ...tool,
      async handler(args, context) {
        calls++;
        if (!expected || context.conversationId !== caller || context.rootConversationId !== caller || calls > 4) {
          invalidCall = !expected ? "unexpected original-session call" : calls > 4 ? "tool-call limit" : "caller mismatch";
          throw new FixtureFailure("unexpected tool caller or call count");
        }
        const result = await tool.handler(args, context);
        if (result.isError) invalidCall = `thread_read rejected ${args.ref ? "slice" : args.cursor ? "continuation" : "initial page"}`;
        for (const part of result.content) {
          if (part.type !== "text" || result.isError) continue;
          const slice = JSON.parse(part.text);
          if (slice.role === "user" && slice.agent === "opencode" && slice.text?.includes(expected)) served = true;
        }
        return result;
      },
    }] });
    const router = service = new MultiAgentChatService({ workspacePath, agents, threadStateRoot: ":memory:" });
    for (const { descriptor, service: native } of agents) {
      phase = `${descriptor.id} preflight`;
      // agy learns HTTP MCP capability only on ACP initialize, not models().
      if (descriptor.id === "antigravity") await native.listConversations();
      else await native.models();
      const status = await native.status();
      check(status.state === "ready" && status.login !== "missing", "agent unavailable or login missing");
      check(status.agent?.capabilities.includes("uatu-tools"), "MCP lookup unavailable");
      const version = /\b[v]?(\d+\.\d+\.\d+)/.exec(status.version)?.[1];
      check(version && (descriptor.id !== "opencode" || version.startsWith("2.")), "unexpected CLI version");
      console.info(`${descriptor.id} ${version}`);

      // Observe the actual native dispatch, not a reconstruction of its context.
      const prompt = native.prompt.bind(native);
      native.prompt = (...args) => {
        const [id, , text] = args;
        check(!caller && descriptor.id === route[submitted - 1], "unexpected native dispatch");
        caller = `${descriptor.id}:${id}`;
        check(!expected || !text.includes(expected), "fact leaked into automatic context");
        return prompt(...args);
      };
    }

    phase = "create";
    const { id } = (await router.createConversation("opencode")).conversation;
    let previous = "";
    const approvals = new Set<string>();
    for (const [revision, agent] of route.entries()) {
      phase = `${agent} readiness`;
      for (const { availability } of await router.status()) {
        check(availability.state === "ready" && availability.login !== "missing"
          && availability.agent?.capabilities.includes("uatu-tools"), "agent, login or MCP unavailable");
      }
      caller = "";
      calls = 0;
      served = false;
      expected = facts[revision - 1]?.value ?? "";
      const text = revision === 0 ? original :
        `${restriction} Use only uatu-thread thread_read. Call {} for the first user message's ref (page older if needed), `
        + `then call with that ref and offset ${offset} even if you remember it. Reply only with the UUID labeled ${agent}= in that slice.`;
      phase = `${agent} admission`;
      check(submitted < 5, "prompt budget exhausted");
      submitted++;
      console.info(`Submitting ${submitted}: ${agent}`);
      await router.prompt(id, randomUUID(), text, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        revision ? { targetAgentId: agent, switchRevision: revision - 1 } : undefined);
      check(caller && (agent !== "opencode" || caller === id), "native session not created or resumed as expected");

      phase = `${agent} completion`;
      const deadline = Date.now() + 120_000;
      for (;;) {
        check(Date.now() < deadline, "turn timed out");
        const { conversation, items } = await router.history(id);
        check(conversation.id === id && conversation.agent.id === agent && (conversation.switchRevision ?? 0) === revision,
          "wrong public thread, receiver or revision");
        check(!invalidCall, `${invalidCall} after ${calls} calls`);
        check(![
          "failed",
          "interrupted",
          "retrying",
        ].includes(conversation.status),
          `turn ${conversation.status} after ${calls} calls (fact served: ${served})`);
        for (const item of items) {
          check(!(item.type === "notice" && (item.level === "error" || item.code === "login-failed")), "agent error or login required");
          check(!(item.type === "question" && item.status === "pending"), "unexpected question");
          if (item.type !== "permission" || item.status !== "pending" || approvals.has(item.requestId)) continue;
          // agy 1.6.5 omits the server name. Require separate confirmation
          // of MCP isolation before granting even the probe's one-use choice.
          check(process.env.UATU_HANDOFF_ISOLATED_MCP === "1", "MCP isolation not confirmed");
          check(agent === "antigravity" && item.sourceAgent === agent && item.segment === revision
            && (!item.conversationId || item.conversationId === id) && item.action === "MCP Tool thread_read"
            && item.resources.length === 1 && item.resources[0] === item.action && !item.diff && !item.plan
            && item.choices?.length === 1 && item.choices[0].label === "Allow once" && approvals.size < 4,
            "unrecognized permission; stopping without approval");
          approvals.add(item.requestId);
          await router.respondPermission(id, item.requestId, randomUUID(), "approved-once", item.choices[0].id);
        }
        const start = items.findLastIndex(item => item.type === "user_message" && item.text === text);
        const reply = items.slice(start + 1).flatMap(item => item.type === "assistant_message" ? [item.markdown] : []).join("");
        if (start >= 0 && reply && (conversation.status === "completed" || conversation.status === "idle")) {
          check(revision ? served && reply.includes(expected) : calls === 0 && reply.trim() === "READY",
            "expected handler result or answer missing");
          break;
        }
        await Bun.sleep(500);
      }
      console.info(`${agent}: ${calls} thread_read calls; ${revision ? "fact served and answered" : "seed accepted"}`);
      if (previous) {
        phase = "cross-conversation references";
        await checkIsolation(router, caller);
        console.info("Cross-conversation references refused in both directions");
        phase = "retired caller";
        // Use the uninstrumented tool so this cannot count as CLI evidence.
        check(!(await invokeUatuTool(tool, {}, { conversationId: caller })).isError, "active caller lost access");
        const refused = await invokeUatuTool(tool, {}, { conversationId: previous });
        check(refused.isError === true, "retired caller retained access");
        console.info("Retired caller refused");
      }
      previous = caller;
    }
    console.info("Stable public thread and original OpenCode session verified");
  } catch (error) {
    const reason = error instanceof FixtureFailure ? error.message : error instanceof Error
      ? `${error.constructor.name} (${error.stack?.split("\n").find(line => line.includes("/src/chat/"))?.split("/src/chat/").at(-1)?.replace(/[^a-zA-Z0-9:/.-]/g, "") ?? "provider"})`
      : "runtime or provider failure";
    throw new Error(`${phase}: ${reason} (${submitted} submitted)`);
  } finally {
    process.env.PATH = savedPath;
    try {
      await service?.dispose();
      await rm(workspacePath, { recursive: true, force: true });
    } catch {
      throw new Error("Handoff fixture cleanup failed");
    }
  }
}, 600_000);
