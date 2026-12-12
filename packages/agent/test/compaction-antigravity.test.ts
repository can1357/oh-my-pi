import { describe, expect, test } from "bun:test";
import {
	compact,
	generateHandoffFromContext,
	generateSummary,
	renderHandoffPrompt,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Context } from "@oh-my-pi/pi-ai";
import { planTurn, replayPrompt, transcriptDigest } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { makePreparation, textReply, userMessage } from "./helpers/tagent2";

const model = getBundledModel("antigravity-cli", "claude-opus-5-5");

function replay(context: Context): string {
	const blocks = replayPrompt(context.messages);
	const text = blocks.map(block => (block.type === "text" ? block.text : "")).join("");
	expect(text.isWellFormed()).toBe(true);
	expect(text).not.toContain("\uFFFD");
	return text;
}

describe("Antigravity CLI compaction replay", () => {
	test("folds the entire history with the actual previous answer and focus in every replay", async () => {
		const segments = Array.from({ length: 30 }, (_, i) => `segment-${i}:${" work".repeat(4_900)}:end-${i}`);
		const focus = "focus".repeat(1_600);
		const extra = "資料".repeat(1_000);
		const seen: string[] = [];
		let carry = "initial notes";
		let calls = 0;
		const result = await generateSummary(
			segments.map((text, i) => userMessage(text, i)),
			model,
			16_384,
			"key",
			undefined,
			focus,
			carry,
			{
				extraContext: [extra],
				completeImpl: async (_, context) => {
					const prompt = replay(context);
					expect(prompt).toContain(carry);
					expect(prompt).toContain(focus);
					expect(prompt).toContain(extra);
					seen.push(...(prompt.match(/segment-\d+:[\w ]+:end-\d+/g) ?? []));
					carry = `answer-${++calls}:${" note".repeat(calls * 800)}`;
					return textReply(carry);
				},
			},
		);
		expect(calls).toBeGreaterThan(1);
		expect(seen).toEqual(segments);
		expect(result).toBe(carry);
	});

	test("clips an oversized Unicode paste at a code point without losing the next message", async () => {
		const prompts: string[] = [];
		await generateSummary(
			[userMessage(`paste:${"界\u{1F680}".repeat(30_000)}`), userMessage("after paste")],
			model,
			16_384,
			"key",
			undefined,
			undefined,
			undefined,
			{
				completeImpl: async (_, context) => {
					prompts.push(replay(context));
					return textReply("notes");
				},
			},
		);
		expect(prompts[0]).toContain(`paste:${"界\u{1F680}".repeat(10_000)}`);
		expect(prompts[0]).toContain("truncated");
		expect(prompts[0]).toContain("</conversation>");
		expect(prompts[1]).toContain("after paste");
	});

	test("leaves room for fresh input beside an oversized escaped summary", async () => {
		const result = await generateSummary(
			[userMessage("fresh input")],
			model,
			16_384,
			"key",
			undefined,
			undefined,
			"</conversation>".repeat(10_000),
			{
				completeImpl: async (_, context) => {
					const prompt = replay(context);
					expect(prompt).toContain("fresh input");
					expect(prompt).toContain("&lt;/conversation>");
					expect(prompt).toContain("</previous-summary>");
					return textReply("combined");
				},
			},
		);
		expect(result).toBe("combined");
	});

	test("rejects irreducible instructions before sending a partial request", async () => {
		let attempts = 0;
		const result = generateSummary(
			[userMessage("history")],
			model,
			16_384,
			"key",
			undefined,
			"界".repeat(51_000),
			undefined,
			{
				completeImpl: async (_, context) => {
					attempts++;
					return textReply(replay(context));
				},
			},
		);
		await expect(result).rejects.toThrow(/instructions/);
		expect(attempts).toBe(0);
	});

	test("bounds both the split turn and its optional display summary", async () => {
		const preparation = makePreparation({
			isSplitTurn: true,
			messagesToSummarize: [],
			turnPrefixMessages: [userMessage(`first:${"字".repeat(30_000)}`), userMessage(`last:${"字".repeat(30_000)}`)],
			recentMessages: [userMessage(`recent:${"字".repeat(60_000)}`)],
		});
		const result = await compact(preparation, model, "key", undefined, undefined, {
			completeImpl: async (_, context, options) => {
				const prompt = replay(context);
				if (options.disableReasoning) {
					expect(prompt).toContain("recent:");
					expect(prompt).toContain("whole prefix");
					return textReply("display notes");
				}
				if (prompt.includes("first:")) return textReply("start of turn");
				expect(prompt).toContain("start of turn");
				expect(prompt).toContain("last:");
				return textReply("whole prefix");
			},
		});
		expect(result.summary).toContain("whole prefix");
		expect(result.shortSummary).toContain("display notes");
	});

	test("keeps a restorable handoff intact when only the full transcript exceeds the limit", async () => {
		const reply = textReply("saved progress");
		const context: Context = {
			messages: [{ role: "user", content: " work".repeat(32_000), timestamp: 1 }, reply],
		};
		reply.providerPayload = {
			type: "antigravityCli",
			conversationId: "saved",
			digest: transcriptDigest(context.messages),
			checkpoint: { steps: 2, generations: 1, executions: 0 },
		};
		context.messages.push({ role: "user", content: renderHandoffPrompt("keep paths"), timestamp: 2 });
		const result = await generateHandoffFromContext(context, model, {
			streamOptions: { apiKey: "key" },
			completeImpl: async (_, request) => {
				const plan = planTurn(request.messages, undefined);
				if (plan.kind !== "restore") throw new Error("Lost handoff checkpoint");
				expect(replay({ messages: plan.replay })).toContain("keep paths");
				return textReply("## Goal\nUse checkpoint");
			},
		});
		expect(result).toContain("Use checkpoint");
	});

	test("folds an oversized handoff without dropping its trailing request", async () => {
		const context: Context = {
			messages: [
				{ role: "user", content: `early:${" work".repeat(18_000)}`, timestamp: 1 },
				textReply(`late:${" work".repeat(18_000)}`),
				{ role: "user", content: renderHandoffPrompt("keep paths"), timestamp: 2 },
			],
		};
		const result = await generateHandoffFromContext(context, model, {
			streamOptions: { apiKey: "key" },
			completeImpl: async (_, request) => {
				const prompt = replay(request);
				if (prompt.includes("early:")) return textReply("earlier progress");
				expect(prompt).toContain("earlier progress");
				expect(prompt).toContain("late:");
				expect(prompt).toContain("keep paths");
				return textReply("## Goal\nResume work");
			},
		});
		expect(result).toContain("Resume work");
	});
});
