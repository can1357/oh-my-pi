import { expect, it } from "bun:test";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { useSessionHarness } from "./helpers/agent-session-9";

const REFUSED_THINKING = "Planning entr.rs around the watcher core";
const DONE: MockResponse = { content: ["Done"] };
const h = useSessionHarness();

function refusal(thinking?: string): MockResponse {
	return {
		content: thinking ? [{ type: "thinking", thinking }] : [],
		stopReason: "error",
		stopDetails: {
			type: "refusal",
			category: "reasoning_extraction",
			explanation: "Blocked.",
			fallback_credit_token: "credit-token",
		},
		errorMessage: "Refusal (reasoning_extraction): Blocked.",
	};
}

async function run(responses: readonly MockResponse[]) {
	const mock = createMockModel({ responses: [...responses] });
	const contexts: Context[] = [];
	const { session, agent } = h.create({
		streamFn: (model, context, options) => {
			contexts.push(structuredClone(context));
			return mock.stream(model, context, options);
		},
		settings: { "compaction.enabled": false, "retry.baseDelayMs": 1, "retry.modelFallback": false },
		defaultRole: true,
	});
	await session.prompt("Implement entr");
	await session.waitForIdle();
	const records = session.sessionManager
		.getEntries()
		.flatMap(entry => (entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE ? [entry] : []));
	return { contexts, records, last: agent.state.messages.at(-1) };
}

it("resamples a mid-stream reasoning_extraction refusal on the same model without replaying it, and records it", async () => {
	const { contexts, records, last } = await run([refusal(REFUSED_THINKING), DONE]);

	expect(contexts).toHaveLength(2);
	expect(JSON.stringify(contexts[1]?.messages)).not.toContain(REFUSED_THINKING);
	expect(last).toMatchObject({ role: "assistant", stopReason: "stop" });
	expect(records).toHaveLength(1);
	expect(records[0]?.data).toMatchObject({
		stopType: "refusal",
		category: "reasoning_extraction",
		explanation: "Blocked.",
		content: [{ type: "thinking", thinking: REFUSED_THINKING }],
	});
	expect(JSON.stringify(records[0]?.data)).not.toContain("credit-token");
});

it.each([
	{
		label: "resamples only once per turn",
		responses: [refusal(REFUSED_THINKING), refusal(REFUSED_THINKING)],
		requests: 2,
		recorded: 2,
	},
	{
		label: "does not resample a refusal of the request itself",
		responses: [refusal(), DONE],
		requests: 1,
		recorded: 1,
	},
])("$label", async ({ responses, requests, recorded }) => {
	const { contexts, records } = await run(responses);
	expect(contexts).toHaveLength(requests);
	expect(records).toHaveLength(recorded);
});
