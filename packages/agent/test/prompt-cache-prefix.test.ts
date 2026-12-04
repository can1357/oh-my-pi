/**
 * A provider's prompt cache reads a request's prefix only while it matches the prefix an earlier request wrote, and on
 * Anthropic a change of the thinking parameters invalidates the cached messages. These rows check the request settings
 * the agent loop sends around a change that would otherwise move them.
 */
import { expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, streamMock } from "@oh-my-pi/pi-ai/providers/mock";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

// A `context` hook (`transformContext`) switches model and thinking level together, as a fallback restore does. The
// request it runs for is already bound to the model read before it: that request must keep the model's thinking
// level too, and the next request must send the new model with the new level.
it("a model and thinking change made in the context hook applies to the next request", async () => {
	const initial = createMockModel({ id: "initial", reasoning: true, handler: { content: ["ok"] } });
	const target = createMockModel({ id: "target", reasoning: true, handler: { content: ["ok"] } });
	let transforms = 0;
	const agent: Agent = new Agent({
		initialState: { model: initial, systemPrompt: ["Test"], tools: [], messages: [], thinkingLevel: Effort.High },
		streamFn: streamMock,
		transformContext: async messages => {
			transforms++;
			if (transforms === 2) {
				agent.setModel(target);
				agent.setThinkingLevel(Effort.Low);
			}
			return messages;
		},
	});

	await agent.prompt("first");
	await agent.prompt("second");
	await agent.prompt("third");

	expect(initial.calls.map(call => call.options?.reasoning)).toEqual([Effort.High, Effort.High]);
	expect(target.calls.map(call => call.options?.reasoning)).toEqual([Effort.Low]);
});
