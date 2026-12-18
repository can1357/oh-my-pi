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
});
