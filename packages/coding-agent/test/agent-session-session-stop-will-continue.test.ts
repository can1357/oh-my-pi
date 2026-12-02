/**
 * Producer contract: when a session_stop hook schedules a hidden continuation turn, the
 * extension agent_end for that intermediate settle sets willContinue so subscribers (Warp)
 * do not emit a terminal stop before the continuation runs.
 */
import { expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness({ openai: "openai-test-key" });

it("marks extension agent_end willContinue when session_stop schedules a hidden turn", async () => {
	const agentEnds: Array<boolean | undefined> = [];
	let sessionStopCalls = 0;
	// Partial ExtensionRunner double: only the surfaces on the session_stop continuation path.
	const extensionRunner = {
		emit: async (event: { type: string; willContinue?: boolean }) => {
			if (event.type === "agent_end") agentEnds.push(event.willContinue);
		},
		emitBeforeAgentStart: async () => undefined,
		hasHandlers: (eventType: string) => eventType === "session_stop",
		// Only the first settle schedules a continuation; later settles are terminal.
		emitSessionStop: async () =>
			++sessionStopCalls === 1 ? { continue: true, additionalContext: "hook says continue" } : undefined,
	} as unknown as ExtensionRunner;
	const { session, mock } = h.create({
		model: getBundledModel("openai", "gpt-5")!,
		mock: {
			responses: [
				{ content: ["first settle"], stopReason: "stop" },
				{ content: ["after session_stop continuation"], stopReason: "stop" },
			],
		},
		settings: { "compaction.enabled": false, "retry.enabled": false },
		defaultRole: true,
		extensionRunner,
	});

	await session.prompt("Trigger session_stop continuation");
	await session.waitForIdle();

	expect(sessionStopCalls).toBe(2);
	expect(mock.calls).toHaveLength(2);
	expect(agentEnds).toHaveLength(2);
	expect(agentEnds[0]).toBe(true);
	expect(agentEnds[1]).toBeFalsy();
	expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
});
