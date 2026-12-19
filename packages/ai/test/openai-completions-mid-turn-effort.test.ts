import { describe, expect, it } from "bun:test";
import type { Context, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { completionsModel, deltaStream, runStream, toolResult } from "./helpers/tai8";

function studioDeepseek(overrides?: Partial<ModelSpec<"openai-completions">>): Model<"openai-completions"> {
	return completionsModel({
		id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-2.7bpw",
		provider: "studio",
		baseUrl: "http://studio.tail13013.ts.net:11234/v1",
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
			requiresEffort: false,
		},
		compat: {
			thinkingFormat: "qwen",
			reasoningDisableMode: "qwen-enable-thinking-false",
			replayReasoningContent: true,
			qwenPreserveThinking: true,
			qwenTemplateReasoningEffort: true,
		},
		...overrides,
	});
}

function wireEffortDirective(budget: number): { role: "system"; content: string } {
	return {
		role: "system",
		content: `Reasoning Effort: ${budget} (range 1-100, the higher the value, the more thorough the reasoning)`,
	};
}

function systemMessages(body: Record<string, unknown>): Array<{ role: string; content: string }> {
	const messages = (body.messages ?? []) as Array<{ role: string; content: string }>;
	return messages.filter(m => m.role === "system");
}

function wireShape(body: Record<string, unknown>): string[] {
	const messages = (body.messages ?? []) as Array<{ role: string; content: string | null }>;
	return messages.map(m =>
		m.role === "system" && typeof m.content === "string" && m.content.startsWith("Reasoning Effort: ")
			? `effort:${m.content.match(/^Reasoning Effort: (\d+)/)?.[1]}`
			: m.role,
	);
}

describe("openai-completions mid-turn reasoning effort (deepseek-system)", () => {
	it("pins top-level reasoning_effort across turns, replays directives statelessly, and supports stepping back down", async () => {
		const model = studioDeepseek();
		expect(model.compat.midTurnEffortFormat).toBe("deepseek-system");

		const history: Message[] = [{ role: "user", content: "turn one", timestamp: 1 }];
		const ctx = (): Context => ({ systemPrompt: ["You are helpful."], messages: [...history] });

		// Turn 1: establishes baseline at "low" (no mid-turn directive).
		const turn1 = await runStream(model, ctx(), [deltaStream([{ content: "a1" }])], { reasoning: Effort.Low });
		const body1 = turn1.fetch.bodies[0]!;
		expect(body1.reasoning_effort).toBe("low");
		expect((body1.chat_template_kwargs as Record<string, unknown>).reasoning_effort).toBe("low");
		expect(wireShape(body1)).toEqual(["system", "user"]);
		expect(turn1.result.completionsEffortControls).toEqual({
			messageIndex: 1,
			effort: { topLevel: "low", tail: "low" },
		});

		// Turn 2: step up to "max" -> top-level stays "low", mid-turn directive precedes user 2.
		history.push(turn1.result, { role: "user", content: "turn two", timestamp: 2 });
		const turn2 = await runStream(model, ctx(), [deltaStream([{ content: "a2" }])], { reasoning: Effort.Max });
		const body2 = turn2.fetch.bodies[0]!;
		expect(body2.reasoning_effort).toBe("low");
		expect((body2.chat_template_kwargs as Record<string, unknown>).reasoning_effort).toBe("low");
		expect(wireShape(body2)).toEqual(["system", "user", "assistant", "effort:100", "user"]);
		expect(systemMessages(body2)).toEqual([
			{ role: "system", content: "You are helpful." },
			wireEffortDirective(100),
		]);
		expect(turn2.result.completionsEffortControls).toEqual({
			messageIndex: 3,
			effort: { topLevel: "low", tail: "max" },
		});

		// Turn 3: still "max", with zero shared in-memory state (simulating resume after restart).
		// Prefix through turn 2's assistant reply must stay byte-identical.
		history.push(turn2.result, { role: "user", content: "turn three", timestamp: 3 });
		const turn3 = await runStream(model, ctx(), [deltaStream([{ content: "a3" }])], { reasoning: Effort.Max });
		const body3 = turn3.fetch.bodies[0]!;
		expect(body3.reasoning_effort).toBe("low");
		expect((body3.chat_template_kwargs as Record<string, unknown>).reasoning_effort).toBe("low");
		expect(wireShape(body3)).toEqual(["system", "user", "assistant", "effort:100", "user", "assistant", "user"]);
		expect((body3.messages as unknown[]).slice(0, 5)).toEqual((body2.messages as unknown[]).slice(0, 5));

		// Turn 4: step back down to "low" -> top-level stays "low", mid-turn directive sets 50.
		history.push(turn3.result, { role: "user", content: "turn four", timestamp: 4 });
		const turn4 = await runStream(model, ctx(), [deltaStream([{ content: "a4" }])], { reasoning: Effort.Low });
		const body4 = turn4.fetch.bodies[0]!;
		expect(body4.reasoning_effort).toBe("low");
		expect(wireShape(body4)).toEqual([
			"system",
			"user",
			"assistant",
			"effort:100",
			"user",
			"assistant",
			"user",
			"assistant",
			"effort:50",
			"user",
		]);
		expect((body4.messages as unknown[]).slice(0, 7)).toEqual((body3.messages as unknown[]).slice(0, 7));
	}, 10_000);

	it("places and replays a mid-tool-loop effort drop directly after the tool result", async () => {
		const model = studioDeepseek();
		const history: Message[] = [{ role: "user", content: "check file", timestamp: 1 }];
		const ctx = (): Context => ({ systemPrompt: ["System."], messages: [...history] });

		const turn1 = await runStream(
			model,
			ctx(),
			[
				deltaStream([
					{
						tool_calls: [
							{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{}" } },
						],
					},
				]),
			],
			{ reasoning: Effort.High },
		);
		history.push(turn1.result, toolResult("call_1", "file body", { timestamp: 2 }));

		// Effort drops to low inside the tool loop (e.g. chillax).
		const turn2 = await runStream(model, ctx(), [deltaStream([{ content: "done" }])], { reasoning: Effort.Low });
		const body2 = turn2.fetch.bodies[0]!;
		expect(body2.reasoning_effort).toBe("high");
		expect(wireShape(body2)).toEqual(["system", "user", "assistant", "tool", "effort:50"]);

		// Following user turn replays the mid-loop directive in exact position before turn 2's assistant reply.
		history.push(turn2.result, { role: "user", content: "next", timestamp: 3 });
		const turn3 = await runStream(model, ctx(), [deltaStream([{ content: "ok" }])], { reasoning: Effort.Medium });
		const body3 = turn3.fetch.bodies[0]!;
		expect(body3.reasoning_effort).toBe("high");
		expect(wireShape(body3)).toEqual([
			"system",
			"user",
			"assistant",
			"tool",
			"effort:50",
			"assistant",
			"effort:62",
			"user",
		]);
		expect((body3.messages as unknown[]).slice(0, 5)).toEqual((body2.messages as unknown[]).slice(0, 5));
	}, 10_000);

	it("re-baselines cleanly when history is compacted and message indices shift", async () => {
		const model = studioDeepseek();
		const turn1 = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{ reasoning: Effort.Low },
		);
		// Simulate compaction shifting the retained assistant message from index 1 to index 2.
		const compacted: Context = {
			systemPrompt: ["System."],
			messages: [
				{ role: "user", content: "compaction summary", timestamp: 2 },
				{ role: "user", content: "one", timestamp: 1 },
				turn1.result, // stale messageIndex: 1, now at index 2
				{ role: "user", content: "after compaction", timestamp: 3 },
			],
		};
		const post = await runStream(model, compacted, [deltaStream([{ content: "a2" }])], { reasoning: Effort.XHigh });
		const body = post.fetch.bodies[0]!;
		expect(body.reasoning_effort).toBe("xhigh");
		expect((body.chat_template_kwargs as Record<string, unknown>).reasoning_effort).toBe("xhigh");
		expect(wireShape(body)).toEqual(["system", "user", "user", "assistant", "user"]);
		expect(post.result.completionsEffortControls).toEqual({
			messageIndex: 4,
			effort: { topLevel: "xhigh", tail: "xhigh" },
		});
	}, 10_000);

	it("minimizes side-turn effort via a mid-turn directive only once a baseline exists", async () => {
		const model = studioDeepseek();
		const first = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{ reasoning: Effort.High, minimizeEffort: true },
		);
		// Without an established baseline, minimizeEffort must not lower top-level effort.
		expect(first.fetch.bodies[0]!.reasoning_effort).toBe("high");
		expect(wireShape(first.fetch.bodies[0]!)).toEqual(["system", "user"]);

		// With an established baseline, minimizeEffort keeps top-level pinned and emits low mid-turn.
		const side = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					first.result,
					{ role: "user", content: "predict next", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "pred" }])],
			{ reasoning: Effort.High, minimizeEffort: true },
		);
		expect(side.fetch.bodies[0]!.reasoning_effort).toBe("high");
		expect(wireShape(side.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "effort:50", "user"]);
	}, 10_000);

	it("does not emit mid-turn directives when thinking is disabled or opted out via compat", async () => {
		const model = studioDeepseek();
		const turn1 = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{ reasoning: Effort.High },
		);
		const offTurn = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					turn1.result,
					{ role: "user", content: "off", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ disableReasoning: true },
		);
		const offBody = offTurn.fetch.bodies[0]!;
		expect(offBody.enable_thinking).toBe(false);
		expect(offBody.reasoning_effort).toBeUndefined();
		expect(wireShape(offBody)).toEqual(["system", "user", "assistant", "user"]);
		expect(offTurn.result.completionsEffortControls).toBeUndefined();

		// Explicit opt-out via compat.midTurnEffortFormat: "none".
		const optedOut = studioDeepseek({
			compat: {
				thinkingFormat: "qwen",
				reasoningDisableMode: "qwen-enable-thinking-false",
				replayReasoningContent: true,
				qwenPreserveThinking: true,
				qwenTemplateReasoningEffort: true,
				midTurnEffortFormat: "none",
			},
		});
		const plain = await runStream(
			optedOut,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					turn1.result,
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ reasoning: Effort.Max },
		);
		expect(plain.fetch.bodies[0]!.reasoning_effort).toBe("max");
		expect(wireShape(plain.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "user"]);
		expect(plain.result.completionsEffortControls).toBeUndefined();
	}, 10_000);

	it("does not record a phantom baseline when top-level effort is omitted, and activates for llama.cpp DS4.1", async () => {
		const nonTemplateQwen = studioDeepseek({
			baseUrl: "http://127.0.0.1:8080/v1",
			compat: {
				thinkingFormat: "qwen",
				reasoningDisableMode: "qwen-enable-thinking-false",
				qwenTemplateReasoningEffort: false,
				midTurnEffortFormat: "deepseek-system",
			},
		});
		const noEffortTurn = await runStream(
			nonTemplateQwen,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{ reasoning: Effort.Low },
		);
		expect(noEffortTurn.fetch.bodies[0]!.reasoning_effort).toBeUndefined();
		expect(noEffortTurn.result.completionsEffortControls).toBeUndefined();

		const llamaDs41 = completionsModel({
			id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-2.7bpw",
			provider: "llama.cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max], requiresEffort: false },
		});
		expect(llamaDs41.compat.supportsReasoningEffort).toBe(true);
		expect(llamaDs41.compat.midTurnEffortFormat).toBe("deepseek-system");
		const llamaTurn1 = await runStream(
			llamaDs41,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{ reasoning: Effort.Low },
		);
		expect(llamaTurn1.fetch.bodies[0]!.reasoning_effort).toBe("low");
		const llamaTurn2 = await runStream(
			llamaDs41,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					llamaTurn1.result,
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ reasoning: Effort.Max },
		);
		expect(llamaTurn2.fetch.bodies[0]!.reasoning_effort).toBe("low");
		expect(wireShape(llamaTurn2.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "effort:100", "user"]);
	}, 10_000);

	it("ignores failed, aborted, truncated thinking-only, and other-model assistant turns when replaying controls", async () => {
		const model = studioDeepseek();
		// Failed Turn 1 (HTTP 500) must not stamp completionsEffortControls or pin Turn 2.
		const failed = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "hi", timestamp: 1 }] },
			[new Response(JSON.stringify({ error: { message: "boom" } }), { status: 500 })],
			{ reasoning: Effort.Low, maxHttpAttempts: 1 },
		);
		expect(failed.result.stopReason).toBe("error");
		expect(failed.result.completionsEffortControls).toBeUndefined();

		const afterFailed = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "hi", timestamp: 1 },
					// Even if an older transcript carries stale controls on an error turn, replay skips it.
					{
						...failed.result,
						completionsEffortControls: { messageIndex: 1, effort: { topLevel: "low", tail: "low" } },
					},
					{ role: "user", content: "retry", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "ok" }])],
			{ reasoning: Effort.Max },
		);
		expect(afterFailed.fetch.bodies[0]!.reasoning_effort).toBe("max");
		expect(wireShape(afterFailed.fetch.bodies[0]!)).toEqual(["system", "user", "user"]);

		// Truncated thinking-only Turn 2 (dropped by transformMessages) must not replay an orphaned directive.
		const okTurn1 = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{ reasoning: Effort.Low },
		);
		const truncatedThinkingTurn2 = {
			...okTurn1.result,
			stopReason: "length" as const,
			content: [{ type: "thinking" as const, thinking: "partial reasoning" }],
			completionsEffortControls: { messageIndex: 3, effort: { topLevel: "low", tail: "max" } },
		};
		const afterTruncated = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					okTurn1.result,
					{ role: "user", content: "two", timestamp: 2 },
					truncatedThinkingTurn2,
					{ role: "user", content: "three", timestamp: 3 },
				],
			},
			[deltaStream([{ content: "a3" }])],
			{ reasoning: Effort.Low },
		);
		expect(afterTruncated.fetch.bodies[0]!.reasoning_effort).toBe("low");
		expect(wireShape(afterTruncated.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "user", "user"]);

		// Switching model id or provider must re-baseline instead of replaying another model's controls.
		const otherModel = studioDeepseek({ id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-4bpw" });
		const switched = await runStream(
			otherModel,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					okTurn1.result,
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ reasoning: Effort.Max },
		);
		expect(switched.fetch.bodies[0]!.reasoning_effort).toBe("max");
		expect(wireShape(switched.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "user"]);

		const otherProvider = studioDeepseek({ provider: "studio-ablated" });
		const switchedProvider = await runStream(
			otherProvider,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					okTurn1.result,
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ reasoning: Effort.Max },
		);
		expect(switchedProvider.fetch.bodies[0]!.reasoning_effort).toBe("max");
		expect(wireShape(switchedProvider.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "user"]);

		// Same provider/model id but different api (e.g. openai-responses -> openai-completions) must re-baseline.
		const otherApiTurn = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					{ ...okTurn1.result, api: "openai-responses" },
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ reasoning: Effort.Max },
		);
		expect(otherApiTurn.fetch.bodies[0]!.reasoning_effort).toBe("max");
		expect(wireShape(otherApiTurn.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "user"]);

		// Retrying after a dropped empty error turn places the directive before the user turn being retried, not after.
		const retryAfterDropped = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					okTurn1.result,
					{ role: "user", content: "two", timestamp: 2 },
					{ ...failed.result, content: [] },
				],
			},
			[deltaStream([{ content: "ok" }])],
			{ reasoning: Effort.Max },
		);
		expect(retryAfterDropped.fetch.bodies[0]!.reasoning_effort).toBe("low");
		expect(wireShape(retryAfterDropped.fetch.bodies[0]!)).toEqual([
			"system",
			"user",
			"assistant",
			"effort:100",
			"user",
		]);

		// An aborted assistant turn carrying visible text (not dropped by truncated-thinking) must still be skipped.
		const abortedTurn = {
			...okTurn1.result,
			stopReason: "aborted" as const,
			content: [{ type: "text" as const, text: "partial answer" }],
			completionsEffortControls: { messageIndex: 1, effort: { topLevel: "low", tail: "low" } },
		};
		const afterAborted = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					abortedTurn,
					{ role: "user", content: "continue", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "ok" }])],
			{ reasoning: Effort.Max },
		);
		expect(afterAborted.fetch.bodies[0]!.reasoning_effort).toBe("max");
		expect(wireShape(afterAborted.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "user"]);
	}, 10_000);

	it("rejects prototype keys, out-of-range/non-canonical budgets, and malformed persisted controls without crashing", async () => {
		const model = studioDeepseek();
		// Canonical numeric 1..100 values work; 0, 101, leading-zero, whitespace, and prototype keys fail closed.
		const numericModel = studioDeepseek({
			compat: {
				thinkingFormat: "qwen",
				reasoningDisableMode: "qwen-enable-thinking-false",
				qwenTemplateReasoningEffort: true,
				midTurnEffortFormat: "deepseek-system",
				reasoningEffortMap: { low: "1", medium: "62", high: "100" },
			},
		});
		const num1 = await runStream(
			numericModel,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{ reasoning: Effort.Low },
		);
		const num2 = await runStream(
			numericModel,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					num1.result,
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ reasoning: Effort.High },
		);
		expect(num2.fetch.bodies[0]!.reasoning_effort).toBe("1");
		expect(wireShape(num2.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "effort:100", "user"]);

		for (const badEffort of ["0", "101", "050", " low ", "constructor", "__proto__"]) {
			const badModel = studioDeepseek({
				compat: {
					thinkingFormat: "qwen",
					reasoningDisableMode: "qwen-enable-thinking-false",
					qwenTemplateReasoningEffort: true,
					midTurnEffortFormat: "deepseek-system",
					reasoningEffortMap: { low: "low", max: badEffort },
				},
			});
			const turn = await runStream(
				badModel,
				{
					systemPrompt: ["System."],
					messages: [
						{ role: "user", content: "one", timestamp: 1 },
						num1.result,
						{ role: "user", content: "two", timestamp: 2 },
					],
				},
				[deltaStream([{ content: "ok" }])],
				{ reasoning: Effort.Max },
			);
			expect(turn.result.completionsEffortControls).toBeUndefined();
			expect(wireShape(turn.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "user"]);
		}

		// Tampered persisted records (missing effort, null effort, numeric fields, prototype keys, slot-0 mismatch)
		// fail closed without throwing and never silently skip emitting a needed directive.
		const tamperedPayloads: unknown[] = [
			{ messageIndex: 1 },
			{ messageIndex: 1, effort: null },
			{ messageIndex: 1, effort: { topLevel: 50, tail: 50 } },
			{ messageIndex: 1, effort: { topLevel: "constructor", tail: "__proto__" } },
			{ messageIndex: 1, effort: { topLevel: "\nlow\n", tail: "max" } },
		];
		for (const tampered of tamperedPayloads) {
			const turn = await runStream(
				model,
				{
					systemPrompt: ["System."],
					messages: [
						{ role: "user", content: "one", timestamp: 1 },
						{ ...num1.result, completionsEffortControls: tampered as never },
						{ role: "user", content: "two", timestamp: 2 },
					],
				},
				[deltaStream([{ content: "ok" }])],
				{ reasoning: Effort.Max },
			);
			expect(turn.fetch.bodies[0]!.reasoning_effort).toBe("max");
			expect(wireShape(turn.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "user"]);
		}

		// A synthetic index-1 record claiming topLevel:"low" / tail:"max" cannot insert at slot 0;
		// Turn 2 requesting "max" must still emit effort:100 instead of treating tail as already "max".
		const slotZeroTurn = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					{
						...num1.result,
						completionsEffortControls: { messageIndex: 1, effort: { topLevel: "low", tail: "max" } },
					},
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "ok" }])],
			{ reasoning: Effort.Max },
		);
		expect(slotZeroTurn.fetch.bodies[0]!.reasoning_effort).toBe("low");
		expect(wireShape(slotZeroTurn.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "effort:100", "user"]);
	}, 10_000);

	it("suppresses mid-turn directives and recording once a reasoning_effort fallback is latched", async () => {
		const model = studioDeepseek();
		const providerSessionState = new Map();
		// Turn 1: server rejects reasoning_effort with HTTP 400 -> retries omitting reasoning_effort and latches fallback.
		const turn1 = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[
				new Response(JSON.stringify({ error: { message: "Unsupported parameter: 'reasoning_effort'" } }), {
					status: 400,
				}),
				deltaStream([{ content: "a1" }]),
			],
			{ reasoning: Effort.Low, providerSessionState },
		);
		expect(turn1.result.completionsEffortControls).toBeUndefined();

		// Turn 2 with the same providerSessionState must not splice mid-turn effort directives even with a prior record.
		const turn2 = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					{
						...turn1.result,
						completionsEffortControls: { messageIndex: 1, effort: { topLevel: "low", tail: "low" } },
					},
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ reasoning: Effort.Max, providerSessionState },
		);
		expect(turn2.fetch.bodies[0]!.reasoning_effort).toBeUndefined();
		expect(wireShape(turn2.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "user"]);
		expect(turn2.result.completionsEffortControls).toBeUndefined();

		// Template-kwarg strip fallback (symbol) keeps top-level reasoning_effort intact, so mid-turn controls stay active.
		const stripState = new Map();
		const stripTurn1 = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[
				new Response(
					JSON.stringify({
						error: { message: "render_template() got multiple values for keyword argument 'reasoning_effort'" },
					}),
					{ status: 500 },
				),
				deltaStream([{ content: "a1" }]),
			],
			{ reasoning: Effort.Low, providerSessionState: stripState },
		);
		expect(stripTurn1.result.completionsEffortControls).toEqual({
			messageIndex: 1,
			effort: { topLevel: "low", tail: "low" },
		});
		const stripTurn2 = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					stripTurn1.result,
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ reasoning: Effort.Max, providerSessionState: stripState },
		);
		expect(stripTurn2.fetch.bodies[0]!.reasoning_effort).toBe("low");
		expect(
			(stripTurn2.fetch.bodies[0]!.chat_template_kwargs as Record<string, unknown> | undefined)?.reasoning_effort,
		).toBeUndefined();
		expect(wireShape(stripTurn2.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "effort:100", "user"]);
		expect(stripTurn2.result.completionsEffortControls).toEqual({
			messageIndex: 3,
			effort: { topLevel: "low", tail: "max" },
		});
	}, 10_000);

	it("keeps mid-turn directives unfused under foldUserAfterToolResult while still folding steered user turns", async () => {
		const base = studioDeepseek();
		const model = { ...base, compat: { ...base.compat, foldUserAfterToolResult: true } };
		const turn1 = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "check", timestamp: 1 }] },
			[
				deltaStream([
					{
						tool_calls: [
							{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{}" } },
						],
					},
				]),
			],
			{ reasoning: Effort.High },
		);
		// Plain tool loop drop: directive stays a standalone system message after tool, never folded into tool content.
		const toolLoop = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "check", timestamp: 1 },
					turn1.result,
					toolResult("call_1", "file body", { timestamp: 2 }),
				],
			},
			[deltaStream([{ content: "done" }])],
			{ reasoning: Effort.Low },
		);
		expect(wireShape(toolLoop.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "tool", "effort:50"]);

		// Steered tool loop (`toolResult` followed by `user`): user still folds into toolResult, directive follows after.
		const steered = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "check", timestamp: 1 },
					turn1.result,
					toolResult("call_1", "file body", { timestamp: 2 }),
					{ role: "user", content: "chillax", timestamp: 3 },
				],
			},
			[deltaStream([{ content: "done" }])],
			{ reasoning: Effort.Low },
		);
		expect(wireShape(steered.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "tool", "effort:50"]);
		const toolMsg = (steered.fetch.bodies[0]!.messages as Array<{ role: string; content: string }>)[3]!;
		expect(toolMsg.content).toContain("file body");
		expect(toolMsg.content).toContain("chillax");

		// Multi-message steering run (`toolResult`, `developer`, `user`, `user`) keeps the entire run folded.
		const multiSteer = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "check", timestamp: 1 },
					turn1.result,
					toolResult("call_1", "file body", { timestamp: 2 }),
					{ role: "developer", content: "hook reminder", timestamp: 3 },
					{ role: "user", content: "steer 1", timestamp: 4 },
					{ role: "user", content: "chillax", timestamp: 5 },
				],
			},
			[deltaStream([{ content: "done" }])],
			{ reasoning: Effort.Low },
		);
		expect(wireShape(multiSteer.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "tool", "effort:50"]);

		// Unanswered toolCall + user (synthesized toolResult) also keeps the user folded before the effort directive.
		const unanswered = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "check", timestamp: 1 },
					turn1.result,
					{ role: "user", content: "stop now", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "done" }])],
			{ reasoning: Effort.Low },
		);
		expect(wireShape(unanswered.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "tool", "effort:50"]);

		// Dropped error/truncated-thinking assistant turn between toolResult and retry user must not break folding.
		const droppedBetween = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "check", timestamp: 1 },
					turn1.result,
					toolResult("call_1", "file body", { timestamp: 2 }),
					{ ...turn1.result, stopReason: "error", content: [] },
					{ role: "user", content: "retry", timestamp: 3 },
				],
			},
			[deltaStream([{ content: "done" }])],
			{ reasoning: Effort.Low },
		);
		expect(wireShape(droppedBetween.fetch.bodies[0]!)).toEqual(["system", "user", "assistant", "tool", "effort:50"]);

		// Non-foldable messages (providerPayload / developer additionalTools) break the fold run, so directive precedes user.
		for (const blocker of [
			{
				role: "user" as const,
				content: "native",
				providerPayload: { type: "openaiResponsesHistory" as const, provider: "openai", items: [] },
				timestamp: 3,
			},
			{ role: "developer" as const, content: "", additionalTools: [], timestamp: 3 },
		]) {
			const blocked = await runStream(
				model,
				{
					systemPrompt: ["System."],
					messages: [
						{ role: "user", content: "check", timestamp: 1 },
						turn1.result,
						toolResult("call_1", "file body", { timestamp: 2 }),
						blocker,
						{ role: "user", content: "after blocker", timestamp: 4 },
					],
				},
				[deltaStream([{ content: "done" }])],
				{ reasoning: Effort.Low },
			);
			const shape = wireShape(blocked.fetch.bodies[0]!);
			expect(shape.slice(-2)).toEqual(["effort:50", "user"]);
		}

		// Preserves `requiresAssistantAfterToolResult` synthetic assistant bridge even with an intervening effort directive.
		const bridgeModel = { ...base, compat: { ...base.compat, requiresAssistantAfterToolResult: true } };
		const bridged = await runStream(
			bridgeModel,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "check", timestamp: 1 },
					turn1.result,
					toolResult("call_1", "file body", { timestamp: 2 }),
					{ role: "user", content: "continue", timestamp: 3 },
				],
			},
			[deltaStream([{ content: "done" }])],
			{ reasoning: Effort.Low },
		);
		expect(wireShape(bridged.fetch.bodies[0]!)).toEqual([
			"system",
			"user",
			"assistant",
			"tool",
			"effort:50",
			"assistant",
			"user",
		]);
	}, 10_000);

	it("re-baselines on A -> B -> A model switch-back and after a malformed assistant record", async () => {
		const modelA = studioDeepseek();
		const modelB = studioDeepseek({ id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-4bpw" });
		const turnA = await runStream(
			modelA,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{ reasoning: Effort.Low },
		);
		const turnB = await runStream(
			modelB,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					turnA.result,
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "b1" }])],
			{ reasoning: Effort.High },
		);
		const returnToA = await runStream(
			modelA,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					turnA.result,
					{ role: "user", content: "two", timestamp: 2 },
					turnB.result,
					{ role: "user", content: "three", timestamp: 3 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{ reasoning: Effort.Max },
		);
		expect(returnToA.fetch.bodies[0]!.reasoning_effort).toBe("max");
		expect(wireShape(returnToA.fetch.bodies[0]!)).toEqual([
			"system",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
		]);
		expect(returnToA.result.completionsEffortControls).toEqual({
			messageIndex: 5,
			effort: { topLevel: "max", tail: "max" },
		});

		const afterMalformed = await runStream(
			modelA,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					turnA.result,
					{ role: "user", content: "two", timestamp: 2 },
					{
						...turnA.result,
						completionsEffortControls: { messageIndex: 99, effort: { topLevel: "low", tail: "low" } },
					},
					{ role: "user", content: "three", timestamp: 3 },
				],
			},
			[deltaStream([{ content: "a3" }])],
			{ reasoning: Effort.Max },
		);
		expect(afterMalformed.fetch.bodies[0]!.reasoning_effort).toBe("max");
		expect(wireShape(afterMalformed.fetch.bodies[0]!)).toEqual([
			"system",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
		]);
	}, 10_000);

	it("drops persisted replay record when extraBody or onPayload mutates top-level effort or directives", async () => {
		const model = studioDeepseek();
		const mutatedEffort = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{
				reasoning: Effort.Low,
				onPayload: payload => ({ ...(payload as Record<string, unknown>), reasoning_effort: "max" }),
			},
		);
		expect(mutatedEffort.fetch.bodies[0]!.reasoning_effort).toBe("max");
		expect(mutatedEffort.result.completionsEffortControls).toBeUndefined();

		const turn1 = await runStream(
			model,
			{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
			[deltaStream([{ content: "a1" }])],
			{ reasoning: Effort.Low },
		);
		const droppedDirective = await runStream(
			model,
			{
				systemPrompt: ["System."],
				messages: [
					{ role: "user", content: "one", timestamp: 1 },
					turn1.result,
					{ role: "user", content: "two", timestamp: 2 },
				],
			},
			[deltaStream([{ content: "a2" }])],
			{
				reasoning: Effort.Max,
				onPayload: payload => {
					const body = payload as { messages: Array<{ role?: string; content?: string }> };
					return {
						...body,
						messages: body.messages.filter(
							m => !(m.role === "system" && String(m.content).startsWith("Reasoning Effort:")),
						),
					};
				},
			},
		);
		expect(droppedDirective.result.completionsEffortControls).toBeUndefined();
	}, 10_000);

	it("does not auto-enable deepseek-system for non-Sushi loopback endpoints or when multiple system messages are disabled", () => {
		const nonSushi = completionsModel({
			id: "DeepSeek-V4.1-Flash-1214-Q4_K_M",
			provider: "llama.cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max], requiresEffort: false },
		});
		expect(nonSushi.compat.midTurnEffortFormat).toBeUndefined();

		const noMultiSys = completionsModel({
			id: "DeepSeek-V4.1-Flash-1214-Sushi-STQ-2.7bpw",
			provider: "llama.cpp",
			baseUrl: "http://127.0.0.1:8080/v1",
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.Low, Effort.High, Effort.Max], requiresEffort: false },
			compat: { supportsMultipleSystemMessages: false },
		});
		expect(noMultiSys.compat.midTurnEffortFormat).toBeUndefined();
	});

	it("does not record a baseline for non-top-level effort carriers", async () => {
		for (const compat of [
			{
				thinkingFormat: "qwen-chat-template" as const,
				reasoningDisableMode: "qwen-template-false" as const,
				qwenTemplateReasoningEffort: true,
				midTurnEffortFormat: "deepseek-system" as const,
			},
			{
				thinkingFormat: "chat-template" as const,
				reasoningDisableMode: "chat-template-thinking-false" as const,
				midTurnEffortFormat: "deepseek-system" as const,
			},
			{
				thinkingFormat: "openrouter" as const,
				reasoningDisableMode: "openrouter-enabled-false" as const,
				midTurnEffortFormat: "deepseek-system" as const,
			},
			{
				thinkingFormat: "kimi" as const,
				reasoningDisableMode: "zai-thinking-disabled" as const,
				supportsReasoningEffort: true,
				midTurnEffortFormat: "deepseek-system" as const,
			},
		]) {
			const m = studioDeepseek({ baseUrl: "http://127.0.0.1:8080/v1", compat });
			const res = await runStream(
				m,
				{ systemPrompt: ["System."], messages: [{ role: "user", content: "one", timestamp: 1 }] },
				[deltaStream([{ content: "a1" }])],
				{ reasoning: Effort.Low },
			);
			expect(res.fetch.bodies[0]!.reasoning_effort).toBeUndefined();
			expect(res.result.completionsEffortControls).toBeUndefined();
		}
	}, 10_000);
});
