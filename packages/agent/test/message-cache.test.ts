import { describe, expect, test } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	applyShakeRegion,
	collectShakeRegions,
	invalidateMessageCache,
	isEstimateCacheable,
	pruneSupersededToolResults,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createAssistantMessage } from "./helpers";
import { messageEntry, toolResult, usage } from "./helpers/uagent2";

const tokenizer = new Tokenizer();

function settled(content: AssistantMessage["content"]): AssistantMessage {
	const message = { ...createAssistantMessage(content), api: "anthropic-messages", provider: "anthropic" };
	return { ...message, usage: usage({ input: 120, totalTokens: 120 }) };
}
const text = (value: string): AssistantMessage["content"] => [{ type: "text", text: value }];

describe("estimate cache settle gate", () => {
	test.each([
		["a settled assistant (terminal stopReason + real usage)", settled(text("done")), true],
		["a streaming assistant (zero usage seed)", { ...settled(text("partial")), usage: usage() }, false],
		["an aborted assistant", { ...settled(text("x")), stopReason: "aborted" }, false],
		["an errored assistant", { ...settled(text("x")), stopReason: "error" }, false],
		["a tool result", toolResult("read", "out"), true],
		["a user message", { role: "user", content: "hi", timestamp: 1 }, true],
	] as [string, AgentMessage, boolean][])("%s → %p", (_case, message, cacheable) => {
		expect(isEstimateCacheable(message)).toBe(cacheable);
	});

	test("a streaming assistant re-estimates as its content grows", () => {
		const streaming: AssistantMessage = { ...settled(text("first chunk")), usage: usage() };
		const before = tokenizer.countMessage(streaming);
		streaming.content = text("first chunk plus a much longer continuation of streamed text");
		expect(tokenizer.countMessage(streaming)).toBeGreaterThan(before);
	});
});

describe("estimate cache option split", () => {
	test("default and floored estimates do not collide in one map", () => {
		const msg = settled([
			{ type: "text", text: "answer" },
			{ type: "thinking", thinking: "reasoning", thinkingSignature: "blob ".repeat(4000) },
		]);
		// Prime the default map first; the floored estimate (dropping the reasoning blob) must not read its entry.
		const withBlob = tokenizer.countMessage(msg);
		const floored = tokenizer.countMessage(msg, { excludeEncryptedReasoning: true });
		expect(withBlob).toBeGreaterThan(floored + 500);
		expect(tokenizer.countMessage(msg)).toBe(withBlob);
		expect(tokenizer.countMessage(msg, { excludeEncryptedReasoning: true })).toBe(floored);
	});

	test("counts native server-tool blocks by default and drops them from the compaction floor", () => {
		const msg = settled([
			{ type: "text", text: "answer" },
			{
				type: "anthropicServerTool",
				block: {
					type: "web_search_tool_result",
					tool_use_id: "srvtoolu_1",
					content: [{ type: "web_search_result", encrypted_content: "cipher".repeat(4000) }],
				},
			},
		]);
		const floored = tokenizer.countMessage(msg, { excludeEncryptedReasoning: true });
		expect(tokenizer.countMessage(msg)).toBeGreaterThan(floored + 500);
		expect(floored).toBe(tokenizer.countMessage(settled(text("answer"))));
	});
});

describe("estimate cache invalidation seams", () => {
	test("pruneSupersededToolResults drops the cached estimate of a blanked result", () => {
		const big = toolResult("search", "x".repeat(20_000), { useless: true });
		const before = tokenizer.countMessage(big);
		const config = { pruneUseless: true, protectedTools: [] };
		expect(pruneSupersededToolResults([messageEntry(big)], tokenizer, config).prunedCount).toBe(1);
		expect(tokenizer.countMessage(big)).toBeLessThan(before);
	});

	test("applyShakeRegion drops the cached estimate of a shaken result", () => {
		const big = toolResult("read", `\`\`\`ts\n${"const value = compute(a, b, c, d, e);\n".repeat(400)}\`\`\``);
		const before = tokenizer.countMessage(big);
		const config = { protectTokens: 0, minSavings: 0, protectedTools: [], fenceMinTokens: 0 };
		const [region] = collectShakeRegions([messageEntry(big)], tokenizer, config);
		applyShakeRegion(region, "[shaken]", tokenizer.countTokens("[shaken]"));
		expect(tokenizer.countMessage(big)).toBeLessThan(before);
	});

	test("explicit invalidateMessageCache forces a recount in every tokenizer instance", () => {
		const result = toolResult("read", "original content here");
		const second = new Tokenizer();
		const before = tokenizer.countMessage(result);
		expect(second.countMessage(result)).toBe(before);
		// An owner rewrite without invalidation leaves both memos stale.
		result.content = [{ type: "text", text: "a much longer replacement body that should count higher than before" }];
		expect(tokenizer.countMessage(result)).toBe(before);
		expect(second.countMessage(result)).toBe(before);
		invalidateMessageCache(result);
		expect(tokenizer.countMessage(result)).toBeGreaterThan(before);
		expect(second.countMessage(result)).toBeGreaterThan(before);
	});
});
