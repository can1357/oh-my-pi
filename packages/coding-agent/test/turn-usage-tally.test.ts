import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { TurnUsageTally } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/usage-row";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const AT = 1_000_000;

function reply(completedAt: number, usage: Partial<AssistantMessage["usage"]> = {}): AssistantMessage {
	const message = createAssistantMessage("done");
	return { ...message, usage: { ...message.usage, ...usage }, timestamp: completedAt - 100, completedAt };
}

describe("TurnUsageTally turn clock", () => {
	it("times a turn from a user-invoked /skill prompt, as from a user message", () => {
		const tally = new TurnUsageTally();
		const skill = {
			role: "custom",
			customType: SKILL_PROMPT_MESSAGE_TYPE,
			content: "run the skill",
			display: true,
			attribution: "user",
			timestamp: AT,
		} as unknown as AgentMessage;
		expect(tally.observe(skill)).toBe(true);
		expect(tally.add(reply(AT + 4_000, { input: 10, output: 1 }))?.elapsedMs).toBe(4_000);
	});

	it("keeps the user's prompt as the start across an agent-attributed redirect", () => {
		const tally = new TurnUsageTally();
		tally.observe({ role: "user", content: "go", timestamp: AT } as AgentMessage);
		const redirect = { role: "user", content: "redirect", attribution: "agent", timestamp: AT + 2_000 };
		expect(tally.observe(redirect as AgentMessage)).toBe(false);
		expect(tally.add(reply(AT + 5_000, { input: 10, output: 1 }))?.elapsedMs).toBe(5_000);
	});

	it("leaves a run started by a synthetic auto-continue untimed", () => {
		const tally = new TurnUsageTally();
		tally.observe({ role: "user", content: "go", timestamp: AT } as AgentMessage);
		tally.observe({ role: "developer", content: "continue", synthetic: true, timestamp: AT + 1_000 } as AgentMessage);
		const summary = tally.add(reply(AT + 5_000, { input: 10, output: 1 }));
		expect(summary?.elapsedMs).toBeUndefined();
		expect(summary?.input).toBe(10);
	});
});
