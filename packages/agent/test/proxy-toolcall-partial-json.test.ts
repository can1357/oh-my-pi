/**
 * Contract: `streamProxy` MUST parse streaming tool-call arguments from
 * `toolcall_delta` events and MUST NOT leak internal `partialJson` state into
 * the final `AssistantMessage` content blocks, even when the stream ends
 * without a `toolcall_end` event.
 */
import { describe, expect, it } from "bun:test";
import type { ProxyAssistantMessageEvent } from "@oh-my-pi/pi-agent-core/proxy";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { parseToolCallArguments } from "@oh-my-pi/pi-ai/utils/tool-call-arguments";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { firstToolCall, runProxy, THROTTLED_LS_DELTAS, ZERO_USAGE } from "./helpers/uagent1";

const toolStart = (toolName: string): ProxyAssistantMessageEvent[] => [
	{ type: "start" },
	{ type: "toolcall_start", contentIndex: 0, id: "call_1", toolName },
];
const delta = (text: string): ProxyAssistantMessageEvent => ({ type: "toolcall_delta", contentIndex: 0, delta: text });
const END: ProxyAssistantMessageEvent = { type: "toolcall_end", contentIndex: 0 };
const done = (name?: string, args?: Record<string, unknown>): ProxyAssistantMessageEvent => ({
	type: "done",
	reason: "toolUse",
	usage: ZERO_USAGE,
	...(name && { content: [{ type: "toolCall", id: "call_1", name, arguments: args ?? {} }] }),
});

describe("streamProxy — tool-call streaming and partialJson isolation", () => {
	it("exposes partialJson on content during streaming for renderers, and scrubs it after", async () => {
		// Renderers read getStreamingPartialJson(content) during toolcall_delta to pace previews.
		// `partial` is a shared mutable reference, so snapshot the value during iteration.
		const snapshots: (string | undefined)[] = [];
		const { result } = await runProxy(
			[...toolStart("bash"), delta('{"comm'), delta('and":"ls"}'), END, done("bash", { command: "ls" })],
			{},
			event => {
				if (event.type === "toolcall_delta") snapshots.push(getStreamingPartialJson(event.partial.content[0]));
			},
		);
		expect(snapshots).toHaveLength(2);
		for (const value of snapshots) expect(value).toBeTruthy();
		expect(getStreamingPartialJson(firstToolCall(result))).toBeUndefined();
	});

	it("parses the full buffer at toolcall_end even when throttled deltas lag", async () => {
		// Mirrors the unconditional final parse native providers perform.
		const { events, result } = await runProxy([
			...toolStart("bash"),
			...THROTTLED_LS_DELTAS,
			END,
			done("bash", { command: "ls" }),
		]);
		expect(events.find(event => event.type === "toolcall_end")).toMatchObject({
			toolCall: { arguments: { command: "ls" } },
		});
		expect(firstToolCall(result).arguments).toEqual({ command: "ls" });
	});

	it("finalizes throttled trailing deltas when done arrives without toolcall_end", async () => {
		// done with content omitted finalizes the partial as-is.
		const { result } = await runProxy([...toolStart("bash"), ...THROTTLED_LS_DELTAS, done()]);
		expect(firstToolCall(result).arguments).toEqual({ command: "ls" });
	});

	it("does not leak partialJson when stream ends without toolcall_end", async () => {
		const { result } = await runProxy([
			...toolStart("edit"),
			delta('{"path'),
			delta('":"/a"}'),
			done("edit", { path: "/a" }),
		]);
		const toolCall = firstToolCall(result);
		expect(getStreamingPartialJson(toolCall)).toBeUndefined();
		expect(toolCall.arguments).toEqual({ path: "/a" });
	});

	it.each([true, false])(
		"refuses a cut-off argument buffer instead of executing its preview (toolcall_end=%s)",
		async withEnd => {
			const raw = '{"path":"a.txt","content":"hel';
			const { result } = await runProxy([...toolStart("write"), delta(raw), ...(withEnd ? [END] : []), done()]);
			const toolCall = firstToolCall(result);
			expect(toolCall.arguments).toEqual({ __parseError: expect.any(String), __rawJson: raw });
			expect(() =>
				validateToolArguments({ name: "write", description: "", parameters: { type: "object" } }, toolCall),
			).toThrow("Tool call arguments are not valid JSON");
		},
	);

	it.each([true, false])(
		"preserves incomplete JSON retry guidance across deserialized terminal content (toolcall_end=%s)",
		async withEnd => {
			const raw = `{"path":"long.txt","content":"${"x".repeat(900)}`;
			const serializedArgs = JSON.parse(JSON.stringify(parseToolCallArguments(raw))) as Record<string, unknown>;
			const { result } = await runProxy([
				...toolStart("write"),
				delta(raw),
				...(withEnd ? [END] : []),
				done("write", serializedArgs),
			]);
			const toolCall = firstToolCall(result);
			let message = "";
			try {
				validateToolArguments({ name: "write", description: "", parameters: { type: "object" } }, toolCall);
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message).toContain("Tool call arguments are not valid JSON.");
			expect(message).toContain("ended before completion");
			expect(message).toContain("smaller payload");
		},
	);

	it("omits incomplete JSON retry guidance for long malformed JSON across deserialized terminal content", async () => {
		const raw = `{"path":"long.txt","content":"${"a".repeat(900)}" nope}`;
		const serializedArgs = JSON.parse(JSON.stringify(parseToolCallArguments(raw))) as Record<string, unknown>;
		const { result } = await runProxy([...toolStart("write"), delta(raw), END, done("write", serializedArgs)]);
		const toolCall = firstToolCall(result);
		let message = "";
		try {
			validateToolArguments({ name: "write", description: "", parameters: { type: "object" } }, toolCall);
		} catch (error) {
			message = error instanceof Error ? error.message : String(error);
		}
		expect(message).toContain("Tool call arguments are not valid JSON.");
		expect(message).not.toContain("ended before completion");
	});
});
