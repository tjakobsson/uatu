import type { ChatAgentDescriptor } from "../../src/chat/types";
import { FakeE2EChatService } from "./chat-service";

// Inspect the native delivery, not the public snapshot (which should hide
// the handoff). Keep the ordinary fakes' identities and capabilities intact.
class SwitchAgent extends FakeE2EChatService {
  readonly prompts: { conversationId: string; text: string }[] = [];

  override async status() {
    const status = await super.status();
    return status.state === "ready" && status.agent?.id === "opencode"
      ? { ...status, version: "2.0.28" } : status;
  }

  override async prompt(...args: Parameters<FakeE2EChatService["prompt"]>) {
    this.prompts.push({ conversationId: args[0], text: args[2] });
    return super.prompt(...args);
  }

  override reset(): void {
    super.reset();
    this.prompts.length = 0;
  }
}

export const createSwitchAgents = (agents: readonly { descriptor: ChatAgentDescriptor }[]) => agents.map(({ descriptor }) => ({
  descriptor,
  service: new SwitchAgent({
    agentId: descriptor.id,
    agentName: descriptor.name,
    loginCommand: descriptor.login.command,
    capabilities: ["models", "variants", "modes", "commands", "permissions", "context", "uatu-tools"],
  }),
}));
