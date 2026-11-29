// Regression for https://github.com/can1357/oh-my-pi/issues/1880.
//
// llama.cpp (and any OpenAI-Responses-compatible host that interleaves
// multiple function_call items) emits `output_item.added` for every parallel
// call before the deltas arrive, then routes deltas via `item_id`/`output_index`.
// A singleton `currentBlock` folded every delta into the most recently added
// block, so all calls but the last dispatched with `{}`. Each
// `function_call_arguments.{delta,done}` and `output_item.done` event must be
// routed by `output_index`/`item_id`, not by arrival order.
import { describe, expect, test } from "bun:test";
import type { ResponseStreamEvent } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { processResponsesStream } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const model = buildModel({
	api: "openai-responses",
	name: "Llama",
	id: "llama-3",
	provider: "llama.cpp",
	baseUrl: "http://127.0.0.1:8080/v1",
	contextWindow: 8192,
	maxTokens: 2048,
	input: ["text"],
	reasoning: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

type Args = Record<string, unknown>;
type Key = { output_index?: number; item_id?: string };
type FunctionCall = { call_id: string; id?: string; arguments?: string };

const fc = ({ arguments: args = "", ...ids }: FunctionCall) => ({
	type: "function_call",
	...ids,
	name: "read",
	arguments: args,
});
/** The common shape: item `fc_<k>` with call id `call_<k>`. */
const call = (k: string, args = "") => fc({ id: `fc_${k}`, call_id: `call_${k}`, arguments: args });
const added = (item: object, output_index?: number) => ({ type: "response.output_item.added", output_index, item });
const done = (item: object, output_index?: number) => ({ type: "response.output_item.done", output_index, item });
const delta = (text: string, key: Key = {}) => ({
	type: "response.function_call_arguments.delta",
	...key,
	delta: text,
});
const argsDone = (args: string, key: Key = {}) => ({
	type: "response.function_call_arguments.done",
	...key,
	arguments: args,
});

interface RunResult {
	blocks: unknown[];
	ends: unknown[];
	deltas: unknown[];
}

async function run(events: object[]): Promise<RunResult> {
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		timestamp: 0,
		provider: "llama.cpp",
		model: "llama-3",
		api: "openai-responses",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};
	const emitted: Array<{ type: string } & Record<string, unknown>> = [];
	const stream = { push: (e: { type: string }) => emitted.push(e), end: () => {} } as never;
	async function* source(): AsyncIterable<ResponseStreamEvent> {
		for (const event of events) yield event as ResponseStreamEvent;
	}
	await processResponsesStream(source(), output, stream, model);
	const blocks = output.content.map(block =>
		block.type === "toolCall" ? { id: block.id.split("|")[0], arguments: block.arguments } : { type: block.type },
	);
	const ends = emitted
		.filter(e => e.type === "toolcall_end")
		.map(e => {
			const { toolCall, contentIndex } = e as unknown as {
				toolCall: { id: string; arguments: Args };
				contentIndex: number;
			};
			return { id: toolCall.id.split("|")[0], arguments: toolCall.arguments, contentIndex };
		});
	const deltas = emitted
		.filter(e => e.type === "toolcall_delta")
		.map(e => ({ delta: e.delta, contentIndex: e.contentIndex }));
	return { blocks, ends, deltas };
}

/** Each call id finalizes with its own arguments, in its own content slot, in both the message and `toolcall_end`. */
function expectCalls(result: RunResult, expected: Record<string, Args>) {
	const entries = Object.entries(expected);
	expect(result.blocks).toEqual(entries.map(([id, args]) => ({ id, arguments: args })));
	expect(result.ends).toEqual(entries.map(([id, args], contentIndex) => ({ id, arguments: args, contentIndex })));
}

describe("processResponsesStream: parallel function_call items", () => {
	test("routes keyed deltas to the correct block when both items are added before any delta", async () => {
		const a = JSON.stringify({ path: "test.txt" });
		const b = JSON.stringify({ path: "test.md" });
		const result = await run([
			added(call("a"), 0),
			added(call("b"), 1),
			delta(a, { output_index: 0, item_id: "fc_a" }),
			delta(b, { output_index: 1, item_id: "fc_b" }),
			argsDone(a, { output_index: 0, item_id: "fc_a" }),
			argsDone(b, { output_index: 1, item_id: "fc_b" }),
			done(call("a", a), 0),
			done(call("b", b), 1),
		]);
		expectCalls(result, { call_a: { path: "test.txt" }, call_b: { path: "test.md" } });
		// Deltas carry the per-block contentIndex, or the streaming UI updates the wrong block.
		expect(result.deltas).toEqual([
			{ delta: a, contentIndex: 0 },
			{ delta: b, contentIndex: 1 },
		]);
	});

	test("drops stale keyed deltas after their item closes instead of routing to a sibling", async () => {
		const result = await run([
			added(call("a"), 0),
			added(call("b"), 1),
			done(call("a", '{"path":"a"}'), 0),
			delta('{"late":true}', { output_index: 0, item_id: "fc_a" }),
			done(call("b", '{"path":"b"}'), 1),
			{ type: "response.completed", response: { id: "resp_parallel_stale_delta", status: "completed" } },
		]);
		expectCalls(result, { call_a: { path: "a" }, call_b: { path: "b" } });
		expect(result.deltas).toEqual([]);
	});

	test("finalizes done-only items whose full arguments arrive on added/done", async () => {
		// Some local Responses-compat hosts skip the per-delta protocol entirely.
		const a = '{"path":"test.txt"}';
		const b = '{"path":"test.md"}';
		const result = await run([
			added(call("a", a), 0),
			added(call("b", b), 1),
			done(call("a", a), 0),
			done(call("b", b), 1),
		]);
		expectCalls(result, { call_a: { path: "test.txt" }, call_b: { path: "test.md" } });
	});

	test("routes identifierless final argument events in item order", async () => {
		const result = await run([
			added(call("a"), 0),
			added(call("b"), 1),
			argsDone('{"command":"printf a"}'),
			argsDone('{"command":"printf b"}'),
			done(call("a"), 0),
			done(call("b"), 1),
		]);
		expectCalls(result, { call_a: { command: "printf a" }, call_b: { command: "printf b" } });
	});

	const hello = '{"command":"echo hello"}';
	test.each([
		{
			name: "starts the next sibling when a new JSON object begins",
			chunks: ['{"command":"echo hello\n', '{"command":"echo goodbye"}'],
			doneArgs: [hello, '{"command":"echo goodbye"}'],
			expected: [{ command: "echo hello" }, { command: "echo goodbye" }],
			indexes: [0, 1],
		},
		{
			name: "keeps split sibling chunks together",
			chunks: [hello, '{"command":"echo ', 'goodbye"}'],
			doneArgs: [hello, ""],
			expected: [{ command: "echo hello" }, { command: "echo goodbye" }],
			indexes: [0, 1, 1],
		},
		{
			name: "keeps brace-prefixed chunks on a single call",
			chunks: ['{"command":"echo ', '{1..3}"}'],
			doneArgs: [""],
			expected: [{ command: "echo {1..3}" }],
			indexes: [0, 0],
		},
		{
			name: "keeps brace-prefixed chunks on the current sibling while concatenation stays valid",
			chunks: ['{"command":"echo ', '{1..3}"}', '{"command":"echo goodbye"}'],
			doneArgs: ["", ""],
			expected: [{ command: "echo {1..3}" }, { command: "echo goodbye" }],
			indexes: [0, 0, 1],
		},
	])("identifierless deltas: $name", async ({ chunks, doneArgs, expected, indexes }) => {
		const keys = ["a", "b"].slice(0, doneArgs.length);
		const result = await run([
			...keys.map(k => added(call(k))),
			...chunks.map(chunk => delta(chunk)),
			...keys.map((k, i) => done(call(k, doneArgs[i]))),
		]);
		expectCalls(result, Object.fromEntries(keys.map((k, i) => [`call_${k}`, expected[i]!])));
		expect(result.deltas).toEqual(chunks.map((chunk, i) => ({ delta: chunk, contentIndex: indexes[i] })));
	});

	// llama.cpp/Ollama add each parallel call with only `call_id` (no `item.id`, no
	// `output_index`) and route deltas by an `item_id` derived from it. Without
	// indexing those aliases, every delta lands on the trailing call and the earlier
	// calls dispatch with `{}`.
	test.each([
		{
			// llama.cpp `to_json_oaicompat_resp`: delta `item_id` equals the `call_id`.
			name: "item_id equals call_id (issue #2015)",
			callIds: ["fc_a", "fc_b", "fc_c"],
			itemIds: ["fc_a", "fc_b", "fc_c"],
			outputIndexed: false,
			argsOnDone: true,
		},
		{
			// Ollama prefixes `fc_` even when the call_id already starts with it.
			name: "item_id is fc_<call_id> (Ollama)",
			callIds: ["x", "fc_x", "call_c"],
			itemIds: ["fc_x", "fc_fc_x", "fc_call_c"],
			outputIndexed: false,
			argsOnDone: false,
		},
		{
			// Spec-shaped deltas carry an `output_index` that was never registered; the
			// prefixed alias must still win over the stale index.
			name: "prefixed item_id with an unregistered output_index (issue #2715)",
			callIds: ["a", "b", "c"],
			itemIds: ["fc_a", "fc_b", "fc_c"],
			outputIndexed: true,
			argsOnDone: false,
		},
	])("routes call_id-only items: $name", async ({ callIds, itemIds, outputIndexed, argsOnDone }) => {
		const args = callIds.map((_, i) => JSON.stringify({ path: `${i}.txt` }));
		const result = await run([
			...callIds.map(call_id => added(fc({ call_id }))),
			...itemIds.map((item_id, i) => delta(args[i]!, { item_id, output_index: outputIndexed ? i : undefined })),
			...callIds.map((call_id, i) => done(fc({ call_id, arguments: argsOnDone ? args[i] : "" }))),
		]);
		expectCalls(result, Object.fromEntries(callIds.map((id, i) => [id, { path: `${i}.txt` }])));
	});
});
