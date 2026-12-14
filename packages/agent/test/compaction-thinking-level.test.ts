import { afterEach, describe, expect, test, vi } from "bun:test";
import { compact, generateHandoff, generateSummary } from "@oh-my-pi/pi-agent-core/compaction";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Effort, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { commandCodeModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { makePreparation, SPLIT_TURN, sonnet, spyComplete, textReply, userMessage } from "./helpers/tagent2";

// Regression: compaction summarizers hardcoded `reasoning: Effort.High`, ignoring the user's
// thinking selection (and failing on models without effort support, e.g. xai-oauth/grok-build).
// `resolveCompactionEffort`: Off → undefined; undefined/Inherit → High; explicit → itself; all clamped per model.

const grokBuild = (): Model => getBundledModel("xai-oauth", "grok-build");

afterEach(() => {
	vi.restoreAllMocks();
});

const cases: [string, () => Model, ThinkingLevel | undefined, Effort | undefined][] = [
	["default on Anthropic", sonnet, undefined, Effort.High],
	["Off on Anthropic", sonnet, ThinkingLevel.Off, undefined],
	["Low on Anthropic", sonnet, ThinkingLevel.Low, Effort.Low],
	["Inherit on Anthropic", sonnet, ThinkingLevel.Inherit, Effort.High],
	// grok-build has no supported efforts, so the clamp drops reasoning.
	["High on grok-build", grokBuild, ThinkingLevel.High, undefined],
];

const reasoningOf = (calls: unknown[][]) => calls.map(call => call[2] as SimpleStreamOptions | undefined);

async function summaryRequests(row: { id: string; [key: string]: unknown }, levels: (ThinkingLevel | undefined)[]) {
	const discovery = commandCodeModelManagerOptions({
		fetch: async () => Response.json({ data: [{ ...row, context_length: 128_000 }] }),
	});
	const specs = await discovery.fetchDynamicModels!();
	const model = buildModel(specs!.find(spec => spec.id === row.id)!);
	const messages = [userMessage("start work", 1)];
	const bodies: Record<string, unknown>[] = [];
	for (const thinkingLevel of levels) {
		await generateSummary(messages, model, 10_000, "test-key", undefined, undefined, undefined, {
			thinkingLevel,
			fetch: async (_, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				return new Response(
					'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"summary"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
	}
	return bodies;
}

describe("compaction thinking-level resolution (regression)", () => {
	test("default high and explicit medium use their own advertised wire efforts", async () => {
		const bodies = await summaryRequests(
			{
				id: "vendor/chat",
				supported_reasoning_levels: ["low", "medium"],
				reasoning_effort_map: { high: "medium", medium: "low" },
			},
			[undefined, ThinkingLevel.Medium],
		);
		expect(bodies.map(body => body.reasoning_effort)).toEqual(["medium", "low"]);
	});

	test("default and explicit high enable binary thinking while off disables it without a depth", async () => {
		const bodies = await summaryRequests({ id: "Qwen/Qwen3.8-Max", reasoning: true }, [
			undefined,
			ThinkingLevel.High,
			ThinkingLevel.Off,
		]);
		expect(bodies.map(body => body.enable_thinking)).toEqual([true, true, false]);
		for (const body of bodies) expect(body.reasoning_effort).toBeUndefined();
	});

	test.each(cases)("generateHandoff: %s", async (_name, model, thinkingLevel, effort) => {
		const spy = spyComplete(textReply("handoff"));
		await generateHandoff([userMessage("start work", 1), textReply("started")], model(), "test-key", {
			systemPrompt: ["sp"],
			tools: [],
			thinkingLevel,
		});
		expect(reasoningOf(spy.mock.calls).map(opts => opts?.reasoning)).toEqual([effort]);
	});

	// compact() must forward thinkingLevel into every fan-out summarizer (history, turn prefix);
	// the 512-token display summary always runs with reasoning disabled.
	test.each(cases)("compact() split turn: %s", async (_name, model, thinkingLevel, effort) => {
		const spy = spyComplete();
		await compact(makePreparation(SPLIT_TURN), model(), "test-key", undefined, undefined, { thinkingLevel });

		const options = reasoningOf(spy.mock.calls);
		expect(options).toHaveLength(3);
		const display = options.filter(opts => opts?.disableReasoning === true);
		expect(display.map(opts => opts?.reasoning)).toEqual([undefined]);
		const full = options.filter(opts => opts?.disableReasoning !== true);
		expect(full.map(opts => opts?.reasoning)).toEqual([effort, effort]);
	});
});
