// Stale tool-result eviction (src/advisor/tool-result-eviction.ts): only oversized, still-live
// `read`/`grep`/`glob` results from reviews before the latest one are blanked, and only where the
// cut pays for the prompt-cache rewrite it forces.
import { describe, expect, it } from "bun:test";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { evictStaleToolResults, lastAssistantTurnStart } from "../../src/advisor/tool-result-eviction";
import { assistant, toolResult, user } from "../helpers/tcodingagen25";

const tokenizer = new Tokenizer();

/** ~`approxTokens` of filler; exact sizes are measured through the tokenizer. */
const filler = (approxTokens: number) => "lorem ipsum dolor sit amet ".repeat(Math.ceil((approxTokens * 4) / 27));
const result = (id: string, body: string, toolName = "read") => toolResult(id, toolName, body);
const stub = (tokens: number) => `[Stale result elided - ${tokens} tokens]`;

/** The message union hides `content`/`prunedAt` behind roles that lack them. */
const view = (message: AgentMessage) => message as unknown as { content: unknown; prunedAt?: number };

/** Evicts and asserts exactly `messages[index]` was replaced by its stub. */
function expectEvictedOnly(messages: AgentMessage[], index: number) {
	const tokens = tokenizer.countMessage(messages[index]);
	expect(evictStaleToolResults(messages, tokenizer)).toEqual({
		evicted: 1,
		tokensSaved: tokens - tokenizer.countTokens(stub(tokens)),
	});
	expect(view(messages[index]).content).toEqual([{ type: "text", text: stub(tokens) }]);
	expect(view(messages[index]).prunedAt).toBeGreaterThan(0);
	messages.forEach((message, i) => i === index || expect(view(message).prunedAt).toBeUndefined());
}

describe("evictStaleToolResults", () => {
	it("blanks an older review's read and keeps the latest review, recall output, and small results", () => {
		const messages = [
			user("review 1 delta"),
			assistant("investigating"),
			result("t1", filler(8_000)),
			// Memory is not re-derivable from the deltas or notes, so it stays.
			result("t2", filler(300), "recall"),
			assistant("done"),
			// Under the 50-token floor.
			result("t3", "Note delivered to the primary agent.", "advise"),
			user("review 2 delta"),
			assistant("checking"),
			// The review that just finished is protected.
			result("t4", filler(300)),
		];
		expect(tokenizer.countMessage(messages[3])).toBeGreaterThan(50);
		expect(tokenizer.countMessage(messages[5])).toBeLessThan(50);
		expectEvictedOnly(messages, 2);
		expect(view(messages[8]).content).toEqual([{ type: "text", text: filler(300) }]);
	});

	it("does not reach back past a review's worth of rewrite for a small result", () => {
		const messages = [
			result("old", filler(60)),
			assistant(filler(3_000)),
			user(filler(3_000)),
			assistant("ok"),
			result("new", filler(5_000)),
			user("latest delta"),
			assistant("ok"),
		];
		expect(tokenizer.countMessage(messages[0])).toBeGreaterThanOrEqual(50);
		// Reclaiming ~60 tokens would force a rewrite of the 6k tokens behind it.
		expectEvictedOnly(messages, 4);
	});

	it.each([
		[
			"the latest review, however large",
			[user("review 1 delta"), assistant("investigating"), result("t1", filler(8_000))],
		],
		[
			"a result whose rewrite costs more than it saves",
			[assistant(filler(3_000)), result("t1", filler(60)), assistant(filler(3_000)), user("latest delta")],
		],
	])("never blanks %s", (_label, messages) => {
		expect(evictStaleToolResults(messages, tokenizer)).toEqual({ evicted: 0, tokensSaved: 0 });
		for (const message of messages) expect(view(message).prunedAt).toBeUndefined();
	});

	it("is idempotent: an already-evicted context has nothing left to reclaim", () => {
		const messages = [
			user("review 1 delta"),
			assistant("investigating"),
			result("t1", filler(2_000)),
			user("review 2 delta"),
		];
		expect(evictStaleToolResults(messages, tokenizer).evicted).toBe(1);
		const { content, prunedAt } = view(messages[2]);
		expect(evictStaleToolResults(messages, tokenizer)).toEqual({ evicted: 0, tokensSaved: 0 });
		expect(view(messages[2]).content).toBe(content);
		expect(view(messages[2]).prunedAt).toBe(prunedAt);
	});

	it("evicts older tool turns within a single in-flight review when protectFrom uses lastAssistantTurnStart", () => {
		const messages = [
			user("single incoming delta"),
			assistant("turn 1"),
			result("t1", filler(6_000)),
			assistant("turn 2"),
			result("t2", filler(2_000)),
		];

		const protectFrom = lastAssistantTurnStart(messages);
		expect(protectFrom).toBe(3);

		const evicted = evictStaleToolResults(messages, tokenizer, { protectFrom });
		expect(evicted.evicted).toBe(1);
		expect(view(messages[2]).prunedAt).toBeGreaterThan(0);
		// Latest assistant turn stays intact.
		expect(view(messages[4]).prunedAt).toBeUndefined();
	});
});
