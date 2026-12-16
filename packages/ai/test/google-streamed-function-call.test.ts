import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { consumeGoogleStream } from "@oh-my-pi/pi-ai/providers/google-shared";
import type { GenerateContentResponse, Part } from "@oh-my-pi/pi-ai/providers/google-types";
import type { AssistantMessage, AssistantMessageEvent, ToolCall } from "@oh-my-pi/pi-ai/types";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { assistantMessage } from "./helpers/tai8";
import { geminiModel } from "./helpers/uai7";

// Vertex `streamFunctionCallArguments`: a call spans parts carrying `partialArgs`
// fragments keyed by JSONPath, every part but the last flagged `willContinue`.

const vertexModel = geminiModel("google-vertex", { id: "gemini-4-neon", reasoning: true });

/**
 * Drives `consumeGoogleStream` over one part per chunk. `beforeChunk` runs before
 * chunk `i` is delivered, to observe the message mid-stream.
 */
async function run(chunks: Part[], beforeChunk?: (i: number, output: AssistantMessage) => void) {
	const output = assistantMessage([], { api: vertexModel.api, provider: vertexModel.provider, model: vertexModel.id });
	const stream = new AssistantMessageEventStream();
	const deltas = new Map<number, string>();
	const ended: ToolCall[] = [];
	const collecting = (async () => {
		for await (const event of stream as AsyncIterable<AssistantMessageEvent>) {
			if (event.type === "toolcall_delta") {
				deltas.set(event.contentIndex, (deltas.get(event.contentIndex) ?? "") + event.delta);
			}
			if (event.type === "toolcall_end") ended.push(event.toolCall);
		}
	})();

	async function* googleStream(): AsyncGenerator<GenerateContentResponse> {
		for (const [i, part] of chunks.entries()) {
			beforeChunk?.(i, output);
			yield { candidates: [{ content: { role: "model", parts: [part] } }] };
		}
		yield { candidates: [{ finishReason: "STOP" }] };
	}

	try {
		await consumeGoogleStream({
			googleStream: googleStream(),
			output,
			stream,
			model: vertexModel,
			options: undefined,
		});
	} finally {
		stream.end(output);
		await collecting;
	}
	return { output, deltas, ended };
}

describe("consumeGoogleStream streamed function call arguments", () => {
	it("assembles fragments into the call's arguments and streams them as a JSON prefix", async () => {
		const expected = {
			path: "src/a.ts",
			content: 'line "1"\nline 2',
			edits: [
				{ line: 3, replace: true },
				{ note: null, tags: [] },
			],
			"a.b": "dotted",
		};
		let midStream: string | undefined;
		const { output, deltas, ended } = await run(
			[
				{ functionCall: { name: "write", willContinue: true }, thoughtSignature: "sig-1" },
				{ functionCall: { partialArgs: [{ jsonPath: "$.path", stringValue: "src/a.ts" }], willContinue: true } },
				{
					functionCall: {
						partialArgs: [{ jsonPath: "$['content']", stringValue: 'line "1"\n', willContinue: true }],
						willContinue: true,
					},
				},
				{
					functionCall: {
						partialArgs: [
							{ jsonPath: "$['content']", stringValue: "line 2", willContinue: true },
							{ jsonPath: "$['content']" },
						],
						willContinue: true,
					},
				},
				{
					functionCall: {
						partialArgs: [
							{ jsonPath: "$.edits[0].line", numberValue: 3 },
							{ jsonPath: "$.edits[0].replace", boolValue: true },
							{ jsonPath: "$.edits[1].note", nullValue: null },
							{ jsonPath: "$.edits[1].tags[]" },
							{ jsonPath: "$['a.b']", stringValue: "dotted" },
						],
						willContinue: true,
					},
				},
				{ functionCall: {} },
			],
			(i, message) => {
				const block = message.content[0];
				if (i === 4 && block?.type === "toolCall") midStream = getStreamingPartialJson(block);
			},
		);

		// Progress reaches previews before the call ends, as a prefix of the final JSON.
		expect(midStream).toBe('{"path":"src/a.ts","content":"line \\"1\\"\\nline 2');
		expect(output.stopReason).toBe("toolUse");
		// The bare end part closes the call instead of opening a nameless one.
		expect(output.content).toHaveLength(1);
		expect(ended[0]).toMatchObject({ name: "write", arguments: expected, thoughtSignature: "sig-1" });
		expect(JSON.parse(deltas.get(0) ?? "")).toEqual(expected);
	});

	it("keeps back-to-back streamed calls and a complete call separate and in order", async () => {
		const { output, deltas } = await run([
			{ functionCall: { name: "read", willContinue: true } },
			{ functionCall: { partialArgs: [{ jsonPath: "$.path", stringValue: "a" }], willContinue: true } },
			{ functionCall: {} },
			{ functionCall: { name: "read", willContinue: true } },
			{ functionCall: { partialArgs: [{ jsonPath: "$.path", stringValue: "b" }], willContinue: true } },
			{ functionCall: {} },
			{ functionCall: { name: "ls", args: { dir: "." } } },
		]);

		const calls = output.content.filter(block => block.type === "toolCall");
		expect(calls.map(call => [call.name, call.arguments])).toEqual([
			["read", { path: "a" }],
			["read", { path: "b" }],
			["ls", { dir: "." }],
		]);
		expect(new Set(calls.map(call => call.id)).size).toBe(3);
		expect([...deltas.values()].map(json => JSON.parse(json))).toEqual([{ path: "a" }, { path: "b" }, { dir: "." }]);
	});

	it("fails the stream when a fragment revisits an argument already written", async () => {
		const result = run([
			{ functionCall: { name: "write", willContinue: true } },
			{
				functionCall: {
					partialArgs: [
						{ jsonPath: "$.content", stringValue: "abc" },
						{ jsonPath: "$.mode", numberValue: 1 },
						{ jsonPath: "$.content", stringValue: "def" },
					],
					willContinue: true,
				},
			},
			{ functionCall: {} },
		]);

		await expect(result).rejects.toBeInstanceOf(AIError.ProviderResponseError);
		await expect(result).rejects.toThrow("$.content");
	});
});
