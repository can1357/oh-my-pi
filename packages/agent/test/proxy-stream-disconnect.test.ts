/**
 * Contract: `streamProxy` MUST emit an error event and resolve `stream.result()`
 * when the SSE stream ends without a terminal event; it must NOT silently
 * complete with the default stopReason 'stop'.
 */
import { describe, expect, it } from "bun:test";
import type { ProxyAssistantMessageEvent } from "@oh-my-pi/pi-agent-core/proxy";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { firstToolCall, proxyModel, runProxy, THROTTLED_LS_DELTAS, ZERO_USAGE } from "./helpers/uagent1";

const TEXT_HEL: ProxyAssistantMessageEvent[] = [
	{ type: "start" },
	{ type: "text_start", contentIndex: 0 },
	{ type: "text_delta", contentIndex: 0, delta: "Hel" },
];
const BASH_START: ProxyAssistantMessageEvent = {
	type: "toolcall_start",
	contentIndex: 0,
	id: "call_1",
	toolName: "bash",
};

describe("streamProxy — server disconnect without terminal event", () => {
	it("emits an error event and resolves stopReason='error' when the server disconnects mid-stream", async () => {
		for (const events of [[{ type: "start" } as const], TEXT_HEL]) {
			const { events: seen, result } = await runProxy(events);
			expect(seen.find(e => e.type === "error")).toMatchObject({ reason: "error" });
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBeTruthy();
		}
	});

	// A custom reason must not be overwritten by the generic "ended without a terminal event" message.
	it.each([undefined, "user-interrupt"])(
		"handles a client abort (reason %p) with stopReason='aborted'",
		async reason => {
			const controller = new AbortController();
			controller.abort(reason);
			const { events, result } = await runProxy([{ type: "start" }], { signal: controller.signal });
			expect(events.find(e => e.type === "error")).toMatchObject({ reason: "aborted" });
			expect(result.stopReason).toBe("aborted");
			if (reason) expect(result.errorMessage).toBe(reason);
		},
	);

	it("completes normally when server sends a 'done' event", async () => {
		const { events, result } = await runProxy([
			{ type: "start" },
			{ type: "text_start", contentIndex: 0 },
			{ type: "text_delta", contentIndex: 0, delta: "Hello" },
			{ type: "text_end", contentIndex: 0 },
			{ type: "done", reason: "stop", usage: ZERO_USAGE },
		]);
		expect(events.some(e => e.type === "done")).toBe(true);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "Hello" }]);
	});

	it("completes with error event when server sends an 'error' terminal event", async () => {
		const { events, result } = await runProxy([
			...TEXT_HEL,
			{ type: "error", reason: "error", errorMessage: "rate_limit_exceeded", usage: ZERO_USAGE },
		]);
		expect(events.some(e => e.type === "error")).toBe(true);
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "rate_limit_exceeded",
			content: [{ type: "text", text: "Hel" }],
		});
	});

	it("preserves server-priced usage for both terminal events, including a zero charge", async () => {
		const model = { ...proxyModel, cost: { input: 10, output: 20, cacheRead: 1, cacheWrite: 5 } };
		for (const total of [0, 0.75]) {
			const usage = {
				...ZERO_USAGE,
				input: 1_000_000,
				totalTokens: 1_000_000,
				cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
			};
			const terminals: ProxyAssistantMessageEvent[] = [
				{ type: "done", reason: "stop", usage },
				{ type: "error", reason: "error", errorMessage: "provider disconnected", usage },
			];
			for (const terminal of terminals) {
				const { result } = await runProxy([{ type: "start" }, terminal], {}, undefined, model);
				expect(result.usage.cost).toEqual(usage.cost);
			}
		}
	});

	it("restores terminal blocks that have no proxy stream events", async () => {
		const finalizedContent: AssistantMessage["content"] = [
			{ type: "thinking", thinking: "Search first.", thinkingSignature: "sig-1" },
			{
				type: "anthropicServerTool",
				block: {
					type: "server_tool_use",
					id: "srvtoolu_1",
					name: "web_search",
					input: { query: "current UTC date" },
				},
			},
			{
				type: "anthropicServerTool",
				block: {
					type: "web_search_tool_result",
					tool_use_id: "srvtoolu_1",
					content: [{ type: "web_search_result", encrypted_content: "opaque-result" }],
				},
			},
			{ type: "thinking", thinking: "Use the result.", thinkingSignature: "sig-2" },
			{ type: "toolCall", id: "toolu_write", name: "write", arguments: { path: "date.txt" } },
		];
		const { result } = await runProxy([
			{ type: "start" },
			{ type: "thinking_start", contentIndex: 0 },
			{ type: "thinking_delta", contentIndex: 0, delta: "Search first." },
			{ type: "thinking_end", contentIndex: 0, contentSignature: "sig-1" },
			{ type: "thinking_start", contentIndex: 1 },
			{ type: "thinking_delta", contentIndex: 1, delta: "Use the result." },
			{ type: "thinking_end", contentIndex: 1, contentSignature: "sig-2" },
			{ type: "toolcall_start", contentIndex: 2, id: "toolu_write", toolName: "write" },
			{ type: "toolcall_delta", contentIndex: 2, delta: '{"path":"date.txt"}' },
			{ type: "toolcall_end", contentIndex: 2 },
			{ type: "done", reason: "toolUse", usage: ZERO_USAGE, content: finalizedContent },
		]);
		expect(result.content).toEqual(finalizedContent);
	});

	it("does not leak partialJson when server disconnects mid-tool-call", async () => {
		// The catch-block error path must scrub partialJson before pushing the error event.
		const { events, result } = await runProxy([
			{ type: "start" },
			BASH_START,
			{ type: "toolcall_delta", contentIndex: 0, delta: '{"comm' },
		]);
		expect(events.some(e => e.type === "error")).toBe(true);
		expect(result.stopReason).toBe("error");
		expect(getStreamingPartialJson(firstToolCall(result))).toBeUndefined();
	});

	it("finalizes throttled trailing deltas when the server disconnects mid-tool-call", async () => {
		// Mid-stream parses never fire; the disconnect path must still finalize the buffered arguments.
		const { result } = await runProxy([{ type: "start" }, BASH_START, ...THROTTLED_LS_DELTAS]);
		expect(result.stopReason).toBe("error");
		const toolCall = firstToolCall(result);
		expect(toolCall.arguments).toEqual({ command: "ls" });
		expect(getStreamingPartialJson(toolCall)).toBeUndefined();
	});
});
