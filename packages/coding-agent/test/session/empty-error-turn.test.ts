import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { isEmptyErrorTurn, sanitizeAssistantForReparentedHistory } from "@oh-my-pi/pi-coding-agent/session/messages";
import { assistant } from "../helpers/session-dirs-3";

describe("isEmptyErrorTurn", () => {
	it.each<[AssistantMessage["stopReason"], AssistantMessage["content"], boolean]>([
		// The content-less provider rejection that replays on reload.
		["error", [], true],
		["error", [{ type: "text", text: "   " }], true],
		["error", [{ type: "text", text: "partial answer" }], false],
		["error", [{ type: "thinking", thinking: "partial reasoning" }], false],
		["error", [{ type: "thinking", thinking: "", thinkingSignature: "sig" }], false],
		["error", [{ type: "redactedThinking", data: "encrypted" }], false],
		["error", [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }], false],
		["stop", [], false],
		["aborted", [], false],
	])("%s turn with %j → %p", (stopReason, content, expected) => {
		expect(isEmptyErrorTurn({ stopReason, content })).toBe(expected);
	});
});

describe("sanitizeAssistantForReparentedHistory", () => {
	it("drops Anthropic server-tool history, signatures and the provider payload", () => {
		const message = assistant(
			[
				{ type: "thinking", thinking: "search first", thinkingSignature: "signed-thinking" },
				{
					type: "anthropicServerTool",
					block: { type: "server_tool_use", id: "srv", name: "web_search", input: { query: "date" } },
				},
				{ type: "text", text: "done" },
			],
			{ providerPayload: { type: "openaiResponsesHistory", items: [{ id: "provider-bound" }] } },
		);
		expect(sanitizeAssistantForReparentedHistory(message)).toEqual({
			...message,
			content: [
				{ type: "thinking", thinking: "search first" },
				{ type: "text", text: "done" },
			],
			providerPayload: undefined,
		});
	});

	it("keeps whether a thinking block is a summary or the confirmed trace", () => {
		const message = assistant(
			[
				{ type: "thinking", thinking: "summary", itemId: "rs_1", summary: true },
				{ type: "thinking", thinking: "trace", itemId: "rs_2", summary: false },
				{ type: "thinking", thinking: "unknown", itemId: "rs_3" },
			],
			{ api: "openai-responses", provider: "openrouter" },
		);
		expect(sanitizeAssistantForReparentedHistory(message).content).toEqual([
			{ type: "thinking", thinking: "summary", summary: true },
			{ type: "thinking", thinking: "trace", summary: false },
			{ type: "thinking", thinking: "unknown" },
		]);
	});
});
