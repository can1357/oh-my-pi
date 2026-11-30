import { describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";

// Regression #6344: a message queued on an empty transcript must open the turn; leaving it queued made the
// RPC idle-drain re-arm `continue()` on every microtask until the process was OOM-killed.
describe("Agent.continue() on an empty transcript", () => {
	it.each(["steer", "followUp"] as const)(
		"runs a queued %s as the opening turn and drains the queue",
		async method => {
			const mock = createMockModel({ responses: [{ content: ["Answer"] }] });
			const agent = new Agent({ streamFn: mock.stream });
			agent[method]({ role: "user", content: [{ type: "text", text: "hello" }], timestamp: Date.now() });

			await agent.continue();

			expect(mock.calls.length).toBe(1);
			expect(agent.hasQueuedMessages()).toBe(false);
			expect(agent.state.messages.map(m => m.role)).toEqual(["user", "assistant"]);
			expect(agent.state.messages[0]).toMatchObject({ content: [{ type: "text", text: "hello" }] });
		},
	);

	it("still throws when the transcript is empty and nothing is queued", async () => {
		await expect(new Agent().continue()).rejects.toThrow("No messages to continue from");
	});
});
