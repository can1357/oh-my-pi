import { describe, expect, it, vi } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	type AnthropicEvent,
	messageEnd,
	messageStart,
	mockRequest,
	sayHiContext,
	toolUseBlock,
} from "./helpers/tai10-anthropic";

// Claude 5.6 ends a response that never matched a strict schema with a 200 and this stop reason.
// Read as a normal stop, the agent loop would run the calls that did complete.
describe("Anthropic schema_enforcement_failed", () => {
	it.each<[string, AnthropicEvent[]]>([
		["an empty response", []],
		[
			"a complete call beside an unfinished one",
			[
				...toolUseBlock(0, "toolu_done", "python", '{"code":"1"}'),
				...toolUseBlock(1, "toolu_open", "yield", '{"data":"tr', { close: false }),
			],
		],
	])("fails %s as a retriable error without resending it itself", async (_label, content) => {
		const create = vi.fn(() =>
			mockRequest([messageStart(), ...content, ...messageEnd("schema_enforcement_failed", { stop_details: null })]),
		);
		const result = await streamAnthropic(
			getBundledModel<"anthropic-messages">("anthropic", "claude-opus-5-6"),
			sayHiContext,
			{ client: { messages: { create } } as never, providerRetryWait: async () => {} },
		).result();

		expect(create).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ stopReason: "error", stopDetails: { type: "schema_enforcement_failed" } });
		expect(AIError.retriable(result.errorId)).toBe(true);
	});
});
