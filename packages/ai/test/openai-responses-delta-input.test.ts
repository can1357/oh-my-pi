import { describe, expect, it } from "bun:test";
import { buildResponsesDeltaInput, SentResponsesRequest } from "@oh-my-pi/pi-ai/providers/openai-responses-baseline";
import type { ResponseInputItem } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import {
	kStreamingArgumentsDone,
	kStreamingBlockIndex,
	kStreamingBlockKind,
	kStreamingLastParseLen,
	kStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";

// The live current input can carry transient decode symbols that providers stamp onto stream
// blocks and that the previous request and response never had.
const user = (text: string): ResponseInputItem => ({
	type: "message",
	role: "user",
	content: [{ type: "input_text", text }],
});
const fnCall = (n: number): ResponseInputItem => ({
	type: "function_call",
	id: `fc_${n}`,
	call_id: `call_${n}`,
	name: "foo",
	arguments: "{}",
});
const appended = user("follow-up");

const baselineOf = (input: ResponseInputItem[], responseItems: ResponseInputItem[], options = {}, ignored?: string[]) =>
	new SentResponsesRequest({ ...options, input }, input, undefined, ignored).complete("resp_1", responseItems);

/** Delta of `[hello] + response [call_1]` against `current`'s `[hello, call_1, follow-up]` input. */
function delta(
	previousOptions: Record<string, unknown>,
	currentOptions: Record<string, unknown>,
	ignored?: string[],
	liveCall = fnCall(1),
) {
	return buildResponsesDeltaInput(baselineOf([user("hello")], [fnCall(1)], previousOptions, ignored), {
		input: [user("hello"), liveCall, appended],
		...currentOptions,
	});
}

const schema = (properties: Record<string, unknown>) => ({ type: "object", properties });

describe("buildResponsesDeltaInput", () => {
	it("returns only the appended delta when live current items carry streaming symbols", () => {
		const live = fnCall(1);
		Reflect.set(live, kStreamingBlockIndex, 3);
		Reflect.set(live, kStreamingPartialJson, '{"par');
		Reflect.set(live, kStreamingLastParseLen, 4);
		Reflect.set(live, kStreamingArgumentsDone, true);
		Reflect.set(live, kStreamingBlockKind, "mcp");
		const result = delta({}, {}, undefined, live);
		expect(result).toEqual([appended]);
		// The scrub is comparison-only: the delta carries the original live item.
		expect(result?.[0]).toBe(appended);
	});

	it("chains a replay-sanitized custom tool call when live history retains its output id", () => {
		const previousCall = { type: "custom_tool_call", call_id: "call_eval_1", name: "eval", input: "print('ok')" };
		const liveCall = { ...previousCall, id: "ctc_eval_1", status: "completed" };
		const output = { type: "custom_tool_call_output", call_id: "call_eval_1", output: "ok" } as ResponseInputItem;
		const base = user("edit the file");
		expect(
			buildResponsesDeltaInput(baselineOf([base], [previousCall as ResponseInputItem]), {
				input: [base, liveCall as ResponseInputItem, output],
			}),
		).toEqual([output]);
	});

	it("ignores key order and per-turn client metadata", () => {
		const reordered = Object.fromEntries(Object.entries(fnCall(1)).reverse()) as unknown as ResponseInputItem;
		expect(
			delta(
				{ text: { verbosity: "low", format: { type: "text" } }, client_metadata: { turn: "1" } },
				{ client_metadata: { turn: "2" }, text: { format: { type: "text" }, verbosity: "low" } },
				undefined,
				reordered,
			),
		).toEqual([appended]);
	});

	it("breaks the chain when the history moved on or nothing was appended", () => {
		const baseline = baselineOf([user("hello")], [user("side answer")]);
		const chain = (...input: ResponseInputItem[]) => buildResponsesDeltaInput(baseline, { input });
		expect(chain(user("hello"), user("side answer"), appended)).toEqual([appended]);
		expect(chain(user("hello"), user("main moved on"), user("side answer"), appended)).toBeNull();
		expect(chain(user("hello"), user("side answer"))).toBeNull();
	});

	it("covers only the history, not scaffolding sent after it", () => {
		const input = [user("hello"), user("scaffolding")];
		const baseline = new SentResponsesRequest({ input }, input, 1).complete("resp_1", [fnCall(1)]);
		expect(buildResponsesDeltaInput(baseline, { input: [user("hello"), fnCall(1), appended] })).toEqual([appended]);
	});

	it("breaks the chain on a real prefix content change", () => {
		expect(delta({}, {}, undefined, { ...fnCall(1), name: "renamed" } as ResponseInputItem)).toBeNull();
	});

	it("treats assistant message phase as part of chained-prefix equality", () => {
		const commentary: ResponseInputItem = {
			type: "message",
			role: "assistant",
			content: "intermediate update",
			phase: "commentary",
		};
		const chain = (live: ResponseInputItem) =>
			buildResponsesDeltaInput(baselineOf([user("hello")], [commentary]), {
				input: [user("hello"), live, appended],
			});
		expect(chain(commentary)).toEqual([appended]);
		expect(chain({ ...commentary, phase: "final_answer" })).toBeNull();
	});

	it("chains across a service_tier change only when the caller excludes it", () => {
		expect(delta({ service_tier: "default" }, { service_tier: "priority" })).toBeNull();
		expect(delta({ service_tier: "default" }, { service_tier: "priority" }, ["service_tier"])).toEqual([appended]);
	});

	it.each([
		["model", { model: "gpt-before" }, { model: "gpt-after" }],
		// A present-`undefined` option must not equal a defined one.
		["undefined → value reasoning", { reasoning: undefined }, { reasoning: { effort: "high" } }],
		["instructions", { instructions: "before" }, { instructions: "after" }],
		[
			"tool schema",
			{ tools: [{ type: "function", name: "lookup", parameters: schema({}) }] },
			{ tools: [{ type: "function", name: "lookup", parameters: schema({ query: { type: "string" } }) }] },
		],
		["reasoning mode", { reasoning: { effort: "low" } }, { reasoning: { effort: "high" } }],
		["text verbosity", { text: { verbosity: "low" } }, { text: { verbosity: "high" } }],
		[
			"response format",
			{ text: { format: { type: "text" } } },
			{ text: { format: { type: "json_schema", name: "result", schema: schema({ result: { type: "string" } }) } } },
		],
	])("keeps a %s change chain-breaking when service_tier is excluded", (_name, before, after) => {
		expect(
			delta({ service_tier: "default", ...before }, { service_tier: "priority", ...after }, ["service_tier"]),
		).toBeNull();
	});
});
