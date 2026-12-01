import { afterEach, describe, expect, test, vi } from "bun:test";
import { compact, generateHandoff } from "@oh-my-pi/pi-agent-core/compaction";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Effort, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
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

describe("compaction thinking-level resolution (regression)", () => {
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
