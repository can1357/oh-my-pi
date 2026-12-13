import { describe, expect, it } from "bun:test";
import type { ResponseInputItem } from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { buildResponsesDeltaInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import {
	kStreamingArgumentsDone,
	kStreamingBlockIndex,
	kStreamingBlockKind,
	kStreamingLastParseLen,
	kStreamingPartialJson,
} from "@oh-my-pi/pi-ai/utils/block-symbols";

// Stateful callers store the previous request/response through `structuredCloneJSON`, so the
// baseline side is always symbol-free, while the live current input can still carry the
// transient decode symbols providers stamp onto stream blocks.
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

/** Delta of `[hello] + response [call_1]` against `current`'s `[hello, call_1, follow-up]` input. */
function delta(
	previousOptions: Record<string, unknown>,
	currentOptions: Record<string, unknown>,
	exclude?: { service_tier?: boolean },
	liveCall = fnCall(1),
) {
	return buildResponsesDeltaInput(
		{ input: [user("hello")], ...previousOptions },
		[fnCall(1)],
		{ input: [user("hello"), liveCall, appended], ...currentOptions },
		exclude,
	);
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
			buildResponsesDeltaInput({ input: [base] }, [previousCall as ResponseInputItem], {
				input: [base, liveCall as ResponseInputItem, output],
			}),
		).toEqual([output]);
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
			buildResponsesDeltaInput({ input: [user("hello")] }, [commentary], { input: [user("hello"), live, appended] });
		expect(chain(commentary)).toEqual([appended]);
		expect(chain({ ...commentary, phase: "final_answer" })).toBeNull();
	});

	it("chains across a service_tier change only when the caller excludes it", () => {
		expect(delta({ service_tier: "default" }, { service_tier: "priority" })).toBeNull();
		expect(delta({ service_tier: "default" }, { service_tier: "priority" }, { service_tier: true })).toEqual([
			appended,
		]);
	});

	it.each([
		["model", { model: "gpt-before" }, { model: "gpt-after" }],
		// `deepEqualsWithout` must not treat a present-`undefined` option as equal to a defined one.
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
			delta({ service_tier: "default", ...before }, { service_tier: "priority", ...after }, { service_tier: true }),
		).toBeNull();
	});
});
