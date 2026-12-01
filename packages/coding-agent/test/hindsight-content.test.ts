import { describe, expect, it } from "bun:test";
import {
	composeRecallQuery,
	formatCurrentTime,
	formatMemories,
	type HindsightMessage,
	hasSubstantiveContent,
	prepareEmbeddableRetentionTranscript,
	prepareRetentionTranscript,
	prepareUserRetentionTranscript,
	sliceLastTurnsByUserBoundary,
	stripMemoryTags,
	stripRetentionProtocolMarkers,
	truncateRecallQuery,
} from "@oh-my-pi/pi-coding-agent/hindsight/content";

const turn =
	(role: HindsightMessage["role"]) =>
	(content: string, timestamp?: string): HindsightMessage => ({ role, content, timestamp });
const [user, assistant] = [turn("user"), turn("assistant")];
const TS = "2026-08-17T10:00:00.000Z";
const RECALLED = "<memories>\n- recalled fact about user\n</memories>\nuser-real-question-here";

describe("recall query", () => {
	it("composeRecallQuery prepends tag-stripped prior context only past one turn, without the trailing repeat", () => {
		const tagged = [user("before"), assistant("<memories>secret</memories>visible"), user("Latest")];
		expect(composeRecallQuery("  Latest  ", tagged, 0)).toBe("Latest");
		expect(composeRecallQuery("Latest", tagged, 1)).toBe("Latest");
		expect(composeRecallQuery("Latest", tagged, 5)).toBe(
			"Prior context:\n\nuser: before\nassistant: visible\n\nLatest",
		);
		// Only the trailing copy of a repeated prompt is suppressed.
		const repeated = [user("Run the tests"), assistant("1 failing spec"), user("Run the tests")];
		expect(composeRecallQuery("Run the tests", repeated, 2)).toBe(
			"Prior context:\n\nuser: Run the tests\nassistant: 1 failing spec\n\nRun the tests",
		);
	});

	it("composeRecallQuery drops punctuation-only assistant turns but keeps symbol-only user turns (#1806)", () => {
		const out = composeRecallQuery(
			"What did I approve?",
			[user("Approve deploy?"), assistant("."), user("✅"), assistant("..."), user("What did I approve?")],
			3,
		);
		expect(out).toBe("Prior context:\n\nuser: Approve deploy?\nuser: ✅\n\nWhat did I approve?");
	});

	it("truncateRecallQuery drops oldest whole messages first, falling back to the cut latest query", () => {
		const long = "x".repeat(200);
		expect(truncateRecallQuery(long, long, 50)).toBe(long.slice(0, 50));
		// Multi-line messages are not split on YAML keys or callouts.
		const composed = composeRecallQuery(
			"ZZ",
			[assistant("First line\nNote: check config\nport: 8080\nuser: quoted line"), user("Keep this"), user("ZZ")],
			3,
		);
		const kept = "Prior context:\n\nuser: Keep this\n\nZZ";
		expect(truncateRecallQuery(composed, "ZZ", kept.length + 5)).toBe(kept);
	});

	it("sliceLastTurnsByUserBoundary keeps the last N user-bounded turns, clamped to the available ones", () => {
		const messages = [user("u1"), assistant("a1"), user("u2"), assistant("a2"), user("u3")];
		expect(sliceLastTurnsByUserBoundary(messages, 1)).toEqual(messages.slice(4));
		expect(sliceLastTurnsByUserBoundary(messages, 2)).toEqual(messages.slice(2));
		expect(sliceLastTurnsByUserBoundary(messages, 99)).toEqual(messages);
		expect(sliceLastTurnsByUserBoundary(messages, 0)).toEqual([]);
		expect(sliceLastTurnsByUserBoundary([], 1)).toEqual([]);
	});
});

describe("truncateRecallQuery token cap", () => {
	it("bounds an 800-character CJK prompt to the server's 500-token limit", () => {
		const prompt = "中".repeat(800);
		expect(truncateRecallQuery(prompt, prompt, 800, 500)).toBe("中".repeat(500));
	});

	it("drops the oldest prior-context turn before cutting the latest prompt", () => {
		const latest = "中".repeat(250);
		const query = composeRecallQuery(latest, [user("中".repeat(300)), assistant("好的"), user(latest)], 3);
		expect(truncateRecallQuery(query, latest, 800, 500)).toBe(`Prior context:\n\nassistant: 好的\n\n${latest}`);
	});

	it("keeps a query that is exactly at the server's token limit", () => {
		const prompt = "中".repeat(500);
		expect(truncateRecallQuery(prompt, prompt, 800, 500)).toBe(prompt);
	});
});

describe("retention content", () => {
	it("stripMemoryTags removes <memories>, legacy, and <mental_models> blocks, keeping surrounding text", () => {
		const stripped = stripMemoryTags(
			"hello\n<memories>\n- fact\n</memories>\nmiddle\n<hindsight_memories>old</hindsight_memories>\n" +
				"<relevant_memories>more</relevant_memories>\n<mental_models>\n# User Preferences\n</mental_models>\nend",
		);
		expect(stripped.split(/\s+/).filter(Boolean)).toEqual(["hello", "middle", "end"]);
		expect(stripMemoryTags("<memories>a</memories><memories>b</memories>tail")).toBe("tail");
	});

	it("stripMemoryTags removes Supermemory profile and recall blocks", () => {
		const stripped = stripMemoryTags(
			"keep <supermemory_profile>\nfact\n</supermemory_profile> and <supermemory_recall>\nold\n</supermemory_recall> end",
		);
		expect(stripped).toBe("keep  and  end");
	});

	it("uses only the last turn by default and every message with retainFullWindow", () => {
		const messages = [user("earlier"), assistant("earlier reply"), user("latest"), assistant("latest reply")];
		expect(prepareRetentionTranscript(messages)).toEqual({
			transcript: "[role: user]\nlatest\n[user:end]\n\n[role: assistant]\nlatest reply\n[assistant:end]",
			messageCount: 2,
		});
		expect(prepareRetentionTranscript(messages, true).messageCount).toBe(4);
		// Nothing left after stripping recalled memories means nothing to retain.
		expect(prepareRetentionTranscript([user("<memories>x</memories>")], true).transcript).toBeNull();
	});

	it("skips punctuation-only assistant turns so retain never stores `.` noise (#1806)", () => {
		const messages = [user("u1"), assistant("."), user("u2"), assistant("..."), user("u3"), assistant("  \n\t")];
		const { transcript, messageCount } = prepareRetentionTranscript([...messages, assistant("done")], true);
		expect(messageCount).toBe(4);
		expect(transcript).not.toMatch(/\[role: assistant\]\n[.\s]*\n\[assistant:end\]/);
		expect(transcript).toContain("done");
	});

	it("formats user-only transcripts for extraction and marker-free ones for embedding and FTS", () => {
		const messages = [user("I prefer tabs"), assistant("parser"), user("<memories>old</memories>\nno semicolons")];
		expect(prepareUserRetentionTranscript(messages)).toEqual({
			transcript: "[role: user]\nI prefer tabs\n[user:end]\n\n[role: user]\nno semicolons\n[user:end]",
			messageCount: 2,
		});
		const embeddable = prepareEmbeddableRetentionTranscript(messages);
		expect(embeddable.messageCount).toBe(3);
		expect(embeddable.transcript).toContain("parser");
		expect(embeddable.transcript).toContain("no semicolons");
		expect(embeddable.transcript).not.toMatch(/\[role:|:end\]|<memories>/);
	});

	it("frames source timestamps only when opted in, still stripping recalled memories", () => {
		const messages = [user(RECALLED, TS), assistant("sunday then", "2026-08-17T10:00:05.000Z")];
		const { transcript } = prepareRetentionTranscript(messages, true, { includeTimestamps: true });
		expect(transcript).toContain(`[role: user]\n[timestamp: ${TS}]\nuser-real-question-here\n[user:end]`);
		expect(transcript).toContain("[role: assistant]\n[timestamp: 2026-08-17T10:00:05.000Z]\nsunday then\n");
		expect(transcript).not.toContain("recalled fact");
		const plain = prepareRetentionTranscript([user("yesterday", TS)], true).transcript;
		expect(plain).toBe("[role: user]\nyesterday\n[user:end]");
		// Stored transcripts lose every protocol marker when recalled.
		const stored = `[role: user]\n[timestamp: ${TS}]\ni stopped doing that\n[user:end]`;
		expect(stripRetentionProtocolMarkers(stored)).toBe("i stopped doing that");
	});

	it("hasSubstantiveContent requires a letter or digit in any script", () => {
		for (const text of ["ok", "4", "こんにちは"]) expect(hasSubstantiveContent(text)).toBe(true);
		for (const text of ["", "...", " \t\n", "— ! ?"]) expect(hasSubstantiveContent(text)).toBe(false);
	});

	it("formatMemories renders optional type and date suffixes; formatCurrentTime emits UTC YYYY-MM-DD HH:MM", () => {
		const out = formatMemories([{ text: "one", type: "world", mentioned_at: "2024-01-01" }, { text: "two" }]);
		expect(out).toContain("- one [world] (2024-01-01)");
		expect(out).toContain("- two");
		expect(formatMemories([])).toBe("");
		expect(formatCurrentTime(new Date(Date.UTC(2024, 5, 7, 9, 5)))).toBe("2024-06-07 09:05");
	});
});
