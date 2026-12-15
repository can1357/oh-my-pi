/**
 * Contract: a subagent session owns a local slash-command surface. A user-authored
 * command (`/tools`, `/dump`, `/fast`, …) runs against the subagent's own session and
 * lands in its transcript as a displayed, non-context custom message — the model is
 * never called. The same prompt on a main session is an ordinary prompt (the model
 * answers), and an unsupported command (the task executor's agent-attributed prompts
 * included) is never captured.
 */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { useSessionHarness } from "./helpers/agent-session-8";

const OUTPUT_TYPE = "slash-command-output";

/** The displayed, non-context outputs a subagent command appended to its transcript. */
function commandOutputs(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message =>
		message.role === "custom" && message.customType === OUTPUT_TYPE ? [String(message.content)] : [],
	);
}

describe("subagent-owned slash commands", () => {
	const harness = useSessionHarness();

	it("runs /tools on the subagent session without a model turn", async () => {
		const { session, mock } = harness.create({
			mock: { responses: [{ content: ["should not run"] }] },
			config: { agentKind: "sub" },
		});

		const dispatched = await session.prompt("/tools");

		expect(dispatched).toBe(false);
		expect(mock.calls).toHaveLength(0);
		expect(commandOutputs(session.messages)).toEqual(["No tools are available."]);
	});

	it("leaves a slash prompt on the main session for the model", async () => {
		const { session, mock } = harness.create({
			mock: { responses: [{ content: ["answered"] }] },
			config: { agentKind: "main" },
		});

		await session.prompt("/tools");

		expect(mock.calls).toHaveLength(1);
		expect(commandOutputs(session.messages)).toEqual([]);
	});

	it("forwards a command the subagent does not own to the model", async () => {
		const { session, mock } = harness.create({
			mock: { responses: [{ content: ["answered"] }] },
			config: { agentKind: "sub" },
		});

		await session.prompt("/compact");

		expect(mock.calls).toHaveLength(1);
		expect(commandOutputs(session.messages)).toEqual([]);
	});
});
