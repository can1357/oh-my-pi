import { describe, expect, test } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	DEFAULT_COMPACTION_SETTINGS,
	prepareBranchEntries,
	prepareCompaction,
	type SessionEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { createAssistantMessage, createUserMessage } from "./helpers";

let seq = 0;
const base = () => ({ id: `e${seq++}`, parentId: null, timestamp: new Date().toISOString() });
const user = (text: string): SessionEntry => ({ ...base(), type: "message", message: createUserMessage(text) });
const assistant = (text: string): SessionEntry => ({
	...base(),
	type: "message",
	message: createAssistantMessage([{ type: "text", text }]),
});
const draft = (text: string): SessionEntry => ({
	...base(),
	type: "replaced_draft",
	message: createAssistantMessage([{ type: "text", text }]),
});
const advisorNote = (text: string): SessionEntry => ({
	...base(),
	type: "custom_message",
	customType: "advisor",
	content: text,
	display: true,
});

/** A turn whose final reply `advisor.syncEnd` replaced: draft, the advisor's note on it, the rewrite. */
const rewrittenTurn = () => [
	user("question"),
	draft("DRAFT_ANSWER"),
	advisorNote("the draft misses the edge case"),
	assistant("REWRITE_ANSWER"),
];

describe("replaced drafts in summary inputs", () => {
	test("compaction summarizes the draft the advisor note refers to", () => {
		const prep = prepareCompaction([...rewrittenTurn(), user("next"), assistant("next answer")], {
			...DEFAULT_COMPACTION_SETTINGS,
			keepRecentTokens: 1,
		});
		if (!prep) throw new Error("expected a compaction preparation");
		const summarized = prep.messagesToSummarize;
		const draftMessage = summarized.find(message => JSON.stringify(message).includes("DRAFT_ANSWER"));
		expect(draftMessage?.role).toBe("assistant");
		// In order: the draft precedes the note about it and the rewrite.
		const text = JSON.stringify(summarized);
		expect(text.indexOf("DRAFT_ANSWER")).toBeLessThan(text.indexOf("the draft misses"));
		expect(text.indexOf("the draft misses")).toBeLessThan(text.indexOf("REWRITE_ANSWER"));
	});

	test("branch summary includes and counts the draft", () => {
		const tokenizer = new Tokenizer();
		const entries = rewrittenTurn();
		const withDraft = prepareBranchEntries(entries, tokenizer);
		const withoutDraft = prepareBranchEntries(
			entries.filter(entry => entry.type !== "replaced_draft"),
			tokenizer,
		);
		const draftMessage = withDraft.messages.find(message => JSON.stringify(message).includes("DRAFT_ANSWER"));
		expect(draftMessage?.role).toBe("assistant");
		expect(withDraft.messages).toHaveLength(4);
		expect(withDraft.totalTokens).toBeGreaterThan(withoutDraft.totalTokens);
	});
});
