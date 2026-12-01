import { describe, expect, it } from "bun:test";
import { streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { minimaxTokenPlanOpenAIModel } from "./helpers";
import { deltaStream, recordingFetch, runStream, userContext } from "./helpers/tai8";

// MiniMax-compatible hosts stream `function.arguments` as JSON objects rather than
// JSON-string deltas, and may fragment one call's object across several deltas with
// either cumulative or per-chunk-delta semantics. Merging, not last-chunk-wins:
// keeping only the final fragment turned an `edit` patch into a tail slice of itself.

const model = minimaxTokenPlanOpenAIModel("minimax-code-cn", "MiniMax-M3");
const context = userContext("edit a file", {
	tools: ["edit", "bash", "task"].map(name => ({
		name,
		description: name,
		parameters: { type: "object", properties: {} } as unknown as Tool["parameters"],
	})),
});

function stream(name: string, ...fragments: unknown[]): Response {
	return deltaStream(
		fragments.map((args, index) => ({
			role: "assistant",
			tool_calls: [
				{
					index: 0,
					id: "call-1",
					type: "function",
					function: index ? { arguments: args } : { name, arguments: args },
				},
			],
		})),
	);
}

async function args(name: string, ...fragments: unknown[]): Promise<unknown> {
	const { result } = await runStream(model, context, [stream(name, ...fragments)]);
	expect(result.stopReason).toBe("toolUse");
	expect(result.content).toMatchObject([{ type: "toolCall", id: "call-1", name }]);
	return JSON.parse(JSON.stringify(result.content[0]?.type === "toolCall" ? result.content[0].arguments : null));
}

describe("MiniMax object-shaped tool arguments", () => {
	it.each([
		["a single object chunk", [{ command: "printf '%s\\n' ok" }], { command: "printf '%s\\n' ok" }],
		["standard JSON-string deltas", ['{"command":', ' "printf ok"}'], { command: "printf ok" }],
		// Each delta restates everything so far: collapse to the latest snapshot.
		[
			"cumulative chunks",
			[{ input: "[a]\nSWAP 91:" }, { input: "[a]\nSWAP 91:\n+new" }],
			{ input: "[a]\nSWAP 91:\n+new" },
		],
		["keys only present in earlier chunks", [{ input: "DEL 5" }, { dryRun: true }], { input: "DEL 5", dryRun: true }],
	])("assembles %s", async (_name, fragments, expected) => {
		expect(await args("bash", ...fragments)).toEqual(expected);
	});

	it("deep-merges object and array fragments without prototype pollution", async () => {
		const merged = await args(
			"task",
			{ tasks: [{ id: "A" }], options: { env: { first: true } } },
			{ tasks: [{ id: "A" }, { id: "B" }], options: { env: { second: true }, constructor: { polluted: true } } },
			{
				tasks: [{ id: "C" }],
				options: { flags: ["fast"], prototype: { polluted: true } },
				["__proto__"]: { polluted: true },
			},
		);

		expect(merged).toEqual({
			tasks: [{ id: "A" }, { id: "B" }, { id: "C" }],
			options: { env: { first: true, second: true }, flags: ["fast"] },
		});
		expect((Object.prototype as { polluted?: unknown }).polluted).toBeUndefined();
	});

	// Object chunks are flushed as one full-JSON delta at call end, so concat consumers
	// (proxy.ts, openai-chat-server) parse the accumulated deltas to the merged args.
	it.each([
		[
			[{ input: "SWAP 91:\n+    " }, { input: 'const out = f("x", { path: "x" });' }],
			'SWAP 91:\n+    const out = f("x", { path: "x" });',
		],
		[[{ input: "DEL 5" }], "DEL 5"],
	])("emits a concat-safe toolcall_delta sequence for %j", async (fragments, input) => {
		const events = streamOpenAICompletions(model, context, {
			apiKey: "test-key",
			fetch: recordingFetch(stream("edit", ...fragments)),
		});
		let accumulated = "";
		let endArgs: unknown;
		for await (const event of events) {
			if (event.type === "toolcall_delta") accumulated += event.delta;
			else if (event.type === "toolcall_end") endArgs = event.toolCall.arguments;
		}
		expect(endArgs).toEqual({ input });
		expect(JSON.parse(accumulated)).toEqual({ input });
	});
});
