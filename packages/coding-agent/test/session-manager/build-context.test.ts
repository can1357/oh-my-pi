import { describe, expect, it, spyOn } from "bun:test";
import { defaultConvertToLlm } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	convertToLlm,
	LIVE_DELEGATION_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { buildSessionContext, type SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type {
	CompactionEntry,
	SessionEntry,
	SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import * as snapcompact from "@oh-my-pi/snapcompact";

const T = "2025-01-01T00:00:00Z";
const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function asst(
	id: string,
	parentId: string | null,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	extra: Partial<AssistantMessage> = {},
): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: T,
		message: {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-test",
			usage,
			stopReason,
			timestamp: 1,
			...extra,
		},
	};
}

function msg(id: string, parentId: string | null, role: "user" | "assistant", text: string): SessionMessageEntry {
	if (role === "assistant") return asst(id, parentId, [{ type: "text", text }]);
	return { type: "message", id, parentId, timestamp: T, message: { role, content: text, timestamp: 1 } };
}

const call = (id: string, name = "bash", args: Record<string, unknown> = {}) =>
	({ type: "toolCall", id, name, arguments: args }) as const;

function toolResult(
	id: string,
	parentId: string,
	toolCallId: string,
	toolName = "bash",
	text = "ok",
): SessionMessageEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: T,
		message: {
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 1,
		},
	};
}

function custom(
	id: string,
	parentId: string | null,
	customType: string,
	content: string,
	attribution?: "user" | "agent",
): SessionEntry {
	return {
		type: "custom_message",
		id,
		parentId,
		timestamp: T,
		customType,
		content,
		display: true,
		...(attribution && { attribution }),
	};
}

function notes(id: string, parentId: string, text = "Keep the rollback plan."): SessionEntry {
	return {
		type: "custom",
		customType: "experimental_context_notes",
		data: { version: 1, text },
		id,
		parentId,
		timestamp: T,
	};
}

function modelChange(id: string, parentId: string, model: string, role?: string): SessionEntry {
	return { type: "model_change", id, parentId, timestamp: T, model, ...(role && { role }) };
}

function compaction(
	id: string,
	parentId: string | null,
	summary: string,
	firstKeptEntryId: string,
	preserveData?: CompactionEntry["preserveData"],
): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: T,
		summary,
		firstKeptEntryId,
		tokensBefore: 1000,
		preserveData,
	};
}

function nativeCompaction(
	id: string,
	parentId: string,
	summary: string,
	firstKept: string,
	extra = {},
): CompactionEntry {
	return compaction(id, parentId, summary, firstKept, {
		anthropicCompaction: { provider: "anthropic", content: summary, signature: "sig", ...extra },
	});
}

const roles = (ctx: SessionContext) => ctx.messages.map(message => message.role);
const collapsed = (entries: SessionEntry[]) =>
	buildSessionContext(entries, undefined, undefined, { transcript: true, collapseCompactedHistory: true });

function texts(ctx: SessionContext): string[] {
	return ctx.messages.map(m => {
		if ("summary" in m) return `summary:${m.summary}`;
		if (m.role === "user") return typeof m.content === "string" ? m.content : m.role;
		if (m.role === "assistant") return m.content.map(b => (b.type === "text" ? b.text : b.type)).join("|");
		return m.role;
	});
}

function summaryAt(ctx: SessionContext, index = 0) {
	const message = ctx.messages[index];
	if (message?.role !== "compactionSummary") throw new Error("Expected compaction summary");
	return message;
}

const imageCount = (ctx: SessionContext, index = 0) =>
	summaryAt(ctx, index).blocks?.filter(block => block.type === "image").length ?? 0;

describe("buildSessionContext", () => {
	describe("trivial cases", () => {
		it("empty entries returns empty context", () => {
			expect(buildSessionContext([])).toMatchObject({ messages: [], thinkingLevel: "off", models: {} });
		});

		it.each(["user", undefined] as const)("rehydrates custom_message attribution %p", attribution => {
			const ctx = buildSessionContext([custom("1", null, "skill-prompt", "Summarize this file", attribution)]);
			expect(ctx.messages).toHaveLength(1);
			const [message] = ctx.messages;
			if (message?.role !== "custom") throw new Error("Expected custom message");
			expect(message.attribution).toBe(attribution);
		});

		it("builds deep linear paths without quadratic unshift work", () => {
			const entries: SessionEntry[] = [];
			let parentId: string | null = null;
			for (let i = 0; i < 1000; i++) {
				entries.push(msg(`entry-${i}`, parentId, "user", `entry-${i}`));
				parentId = `entry-${i}`;
			}
			const unshift = spyOn(Array.prototype, "unshift");
			try {
				expect(texts(buildSessionContext(entries, parentId))).toEqual(entries.map(entry => entry.id));
				expect(unshift).not.toHaveBeenCalled();
			} finally {
				unshift.mockRestore();
			}
		});

		it("tracks thinking level changes", () => {
			const ctx = buildSessionContext([
				msg("1", null, "user", "hello"),
				{ type: "thinking_level_change", id: "2", parentId: "1", timestamp: T, thinkingLevel: "high" },
				msg("3", "2", "assistant", "thinking hard"),
			]);
			expect(ctx.thinkingLevel).toBe("high");
			expect(roles(ctx)).toEqual(["user", "assistant"]);
		});

		it.each([
			["the assistant message", [], "anthropic/claude-test"],
			// Issue #849: an explicit default must not be overwritten by a later mismatched reply.
			[
				"an explicit model_change over a later reply (#849)",
				[modelChange("2", "1", "openai/gpt-4")],
				"openai/gpt-4",
			],
			[
				"an explicit default through a temporary change and its reply",
				[modelChange("2", "1", "openai/gpt-4"), modelChange("2b", "2", "anthropic/claude-test", "temporary")],
				"openai/gpt-4",
			],
		] as const)("tracks the default model from %s", (_, changes, expected) => {
			const entries: SessionEntry[] = [msg("1", null, "user", "hello"), ...changes];
			entries.push(msg("4", entries.at(-1)!.id, "assistant", "hi"));
			expect(buildSessionContext(entries).models.default).toBe(expected);
		});
	});

	describe("with compaction", () => {
		it("keeps Anthropic native web-search bytes when compaction retains the assistant turn", () => {
			const nativeContent: AssistantMessage["content"] = [
				{ type: "thinking", thinking: "search", thinkingSignature: "sig-1" },
				{
					type: "anthropicServerTool",
					block: { type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "date" } },
				},
				{
					type: "anthropicServerTool",
					block: {
						type: "web_search_tool_result",
						tool_use_id: "srvtoolu_1",
						content: [{ type: "web_search_result", encrypted_content: "opaque-result" }],
					},
				},
				{ type: "thinking", thinking: "write", thinkingSignature: "sig-2" },
				call("toolu_write", "write", { path: "date.txt" }),
			];
			const ctx = buildSessionContext([
				msg("1", null, "user", "old question"),
				msg("2", "1", "assistant", "old response"),
				msg("3", "2", "user", "search then write"),
				asst("4", "3", nativeContent, "toolUse"),
				toolResult("5", "4", "toolu_write", "write", "wrote date.txt"),
				compaction("6", "5", "Old history summary", "3"),
				msg("7", "6", "user", "continue"),
			]);
			expect(ctx.messages.find(message => message.role === "assistant")).toMatchObject({ content: nativeContent });
		});

		it("uses preserved OpenAI replacement history instead of kept raw messages", () => {
			const items = [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "Preserved user" }] },
				{ type: "compaction", encrypted_content: "enc_123" },
			];
			const ctx = buildSessionContext([
				msg("1", null, "user", "first"),
				msg("2", "1", "assistant", "response"),
				compaction("3", "2", "Remote summary", "1", {
					openaiRemoteCompaction: { provider: "openai", replacementHistory: items, compactionItem: items[1] },
				}),
				msg("4", "3", "user", "after compact"),
			]);
			expect(texts(ctx)).toEqual(["summary:Remote summary", "after compact"]);
			expect(summaryAt(ctx).providerPayload).toEqual({ type: "openaiResponsesHistory", provider: "openai", items });
		});

		it("stands on the previous readable boundary for a model that cannot replay the remote payload", () => {
			const claude = getBundledModel("anthropic", "claude-sonnet-4-5");
			const openai = getBundledModel("openai", "gpt-5.4");
			if (!claude || !openai) throw new Error("Expected bundled models");
			const item = { type: "compaction", encrypted_content: "enc_123" };
			const remote = {
				openaiRemoteCompaction: { provider: "openai", replacementHistory: [item], compactionItem: item },
			};
			const entries: SessionEntry[] = [
				msg("1", null, "user", "before local"),
				msg("2", "1", "assistant", "kept by local"),
				compaction("3", "2", "Local summary", "2"),
				msg("4", "3", "user", "behind remote one"),
				msg("5", "4", "assistant", "kept by remote one"),
				compaction("6", "5", "Remote placeholder", "5", remote),
				msg("7", "6", "user", "behind remote two"),
				compaction("8", "7", "Remote placeholder", "7", remote),
				msg("9", "8", "user", "after compact"),
			];
			const contents = (model?: Model) => texts(buildSessionContext(entries, undefined, undefined, { model }));
			expect(contents(claude)).toEqual([
				"summary:Local summary",
				"kept by local",
				"behind remote one",
				"kept by remote one",
				"behind remote two",
				"after compact",
			]);
			expect(contents(openai)).toEqual(["summary:Remote placeholder", "after compact"]);
			expect(contents(undefined)).toEqual(contents(openai));
			// The display transcript ignores the reader.
			expect(
				buildSessionContext(entries, undefined, undefined, { transcript: true, model: claude }).messages,
			).toEqual(buildSessionContext(entries, undefined, undefined, { transcript: true }).messages);
		});

		it("attaches the signed Anthropic replay payload before the kept raw messages", () => {
			const ctx = buildSessionContext([
				msg("1", null, "user", "first"),
				msg("2", "1", "assistant", "response"),
				nativeCompaction("3", "2", "Native summary", "2", { model: "claude-fable-5" }),
				msg("4", "3", "user", "after compact"),
			]);
			// The Anthropic block replaces nothing in the entry stream.
			expect(texts(ctx)).toEqual(["summary:Native summary", "response", "after compact"]);
			expect(summaryAt(ctx).providerPayload).toEqual({
				type: "anthropicCompaction",
				provider: "anthropic",
				content: "Native summary",
				signature: "sig",
			});
		});

		it("replays the same voice-end notice when a native cut separates the delegation from the kept prompt", () => {
			const entries: SessionEntry[] = [
				custom("voice", null, LIVE_DELEGATION_MESSAGE_TYPE, "Read the names.", "agent"),
				msg("kept", "voice", "user", "As a table now."),
				msg("answer", "kept", "assistant", "Here is the table."),
			];
			const sent = convertToLlm(buildSessionContext(entries).messages);
			expect(sent).toHaveLength(4); // delegation, end notice, prompt, answer
			entries.push(nativeCompaction("cut", "answer", "Native summary", "kept"));
			expect(convertToLlm(buildSessionContext(entries).messages).slice(1)).toEqual(sent.slice(1));
		});

		it("replays new turns after an empty-tail snapshot with an earlier rewrite marker", () => {
			const newTurn = msg("2", "1", "assistant", "new assistant");
			const ctx = buildSessionContext([
				msg("1", null, "user", "summarized snapshot"),
				newTurn,
				{ ...nativeCompaction("3", "2", "Snapshot summary", ""), providerReplayThroughEntryId: "1" },
			]);
			expect(roles(ctx)).toEqual(["compactionSummary", "assistant"]);
			expect(summaryAt(ctx).providerPayload).toMatchObject({ signature: "sig" });
			expect(summaryAt(ctx).historyRewriteAt).toBeLessThan(new Date(newTurn.timestamp).getTime());
		});

		it("keeps context notes behind a native Anthropic summary so its block opens the request", () => {
			const ctx = buildSessionContext([
				msg("1", null, "user", "first"),
				notes("2", "1"),
				nativeCompaction("3", "2", "Native summary", ""),
				msg("4", "3", "user", "after compact"),
			]);
			expect(roles(ctx)).toEqual(["compactionSummary", "custom", "user"]);
		});

		it("keeps context notes out of the fold between a native summary and its retained assistant turn", () => {
			const ctx = buildSessionContext([
				msg("1", null, "user", "first"),
				notes("2", "1"),
				asst("3", "2", [{ type: "text", text: "checking" }, call("t1", "read")], "toolUse"),
				toolResult("4", "3", "t1", "read", "file"),
				nativeCompaction("5", "4", "Native summary", "3"),
				msg("6", "5", "user", "after compact"),
			]);
			expect(roles(ctx)).toEqual(["compactionSummary", "assistant", "toolResult", "custom", "user"]);
		});

		it("keeps the rebuilt context before a notebook write identical, so resume keeps the cached prefix", () => {
			const start = msg("1", null, "user", "start");
			const write = asst(
				"2",
				"1",
				[
					{ type: "text", text: "saving notes" },
					call("n1", "context_notes", { text: "v1" }),
					call("n2", "context_notes", { text: "v1" }),
				],
				"toolUse",
			);
			const saved = (id: string, toolCallId: string, parentId: string) =>
				toolResult(id, parentId, toolCallId, "context_notes", "Context notes saved.");
			const tail = [saved("5", "n2", "4"), msg("6", "5", "assistant", "done"), msg("7", "6", "user", "continue")];
			// The live window after the write holds the whole tool batch and its results, never the notebook.
			const live = buildSessionContext([start, write, saved("4", "n1", "2"), ...tail]);
			const resumed = buildSessionContext([start, write, notes("3", "2", "v1"), saved("4", "n1", "3"), ...tail]);
			expect(resumed.messages.slice(0, 4)).toEqual(live.messages.slice(0, 4));
			expect(roles(resumed)).toEqual([
				"user",
				"assistant",
				"toolResult",
				"toolResult",
				"custom",
				"assistant",
				"user",
			]);
		});

		it("keeps the compaction summary at the head when a notebook from before the compaction is superseded", () => {
			const prefix = [
				msg("1", null, "user", "first"),
				msg("2", "1", "assistant", "working"),
				notes("3", "2", "v1"),
				compaction("4", "3", "Summary of work", ""),
				msg("5", "4", "user", "after compact"),
			];
			// The compaction discards the earlier entry, so its notebook sits after the summary in the live window.
			const live = buildSessionContext(prefix);
			const resumed = buildSessionContext([...prefix, notes("6", "5", "v2"), msg("7", "6", "user", "continue")]);
			expect(resumed.messages[0]).toEqual(live.messages[0]);
			expect(roles(live)).toEqual(["compactionSummary", "custom", "user"]);
			expect(roles(resumed)).toEqual(["compactionSummary", "user", "custom", "user"]);
		});

		it("predates native rewrite markers before the retained tail; summaries keep commit timestamps", () => {
			// A rewrite marker newer than the tail strips the tail's bound thinking on the next
			// request; native replay must not do that. An assistant entry is saved when its stream
			// ends, after the message's own (stream start) time; the marker precedes the latter.
			const mayDay = new Date("2025-05-01T00:00:00Z").getTime();
			const june = new Date("2025-06-01T00:00:00Z").getTime();
			const streamStart = mayDay - 6_000;
			const retained = {
				...asst(
					"2",
					"1",
					[
						{ type: "thinking", thinking: "kept reasoning", thinkingSignature: "sig" },
						{ type: "text", text: "response" },
					],
					"stop",
					{ model: "claude-fable-5-1", timestamp: streamStart },
				),
				timestamp: "2025-05-01T00:00:00Z",
			};
			const build = (cut: CompactionEntry) =>
				buildSessionContext([
					msg("1", null, "user", "first"),
					retained,
					{ ...cut, timestamp: "2025-06-01T00:00:00Z" },
					msg("4", "3", "user", "after compact"),
				]);
			const rewriteAt = (ctx: SessionContext) => {
				const [llm] = defaultConvertToLlm([summaryAt(ctx)]);
				if (llm?.role !== "user") throw new Error("Expected user LLM message");
				expect(llm.timestamp).toBe(june);
				return llm.historyRewriteAt;
			};
			const exact = build(
				nativeCompaction("3", "2", "Native summary", "2", { model: "claude-fable-5", exactTail: true }),
			);
			expect(roles(exact)).toEqual(["compactionSummary", "assistant", "user"]);
			expect(summaryAt(exact).timestamp).toBe(june);
			expect(rewriteAt(exact)).toBe(streamStart - 1);
			// A summary persisted before `exactTail` keeps its entry-time marker.
			expect(rewriteAt(build(nativeCompaction("3", "2", "Native summary", "2", { model: "claude-fable-5" })))).toBe(
				mayDay - 1,
			);
			// A local compaction keeps the entry commit timestamp.
			expect(summaryAt(build(compaction("3", "2", "Local", "2"))).timestamp).toBe(june);
		});

		const frame = (data: string, extra = {}) => ({
			data,
			mimeType: "image/png",
			cols: 64,
			rows: 40,
			chars: 1000,
			...extra,
		});
		const snapEntries = (preserved: Record<string, unknown>): SessionEntry[] => [
			msg("1", null, "user", "before compact"),
			msg("2", "1", "assistant", "archived response"),
			compaction("3", "2", "Snapcompact summary", "1", { [snapcompact.PRESERVE_KEY]: preserved }),
			msg("4", "3", "user", "after compact"),
		];
		const transcriptOf = (entries: SessionEntry[]) =>
			buildSessionContext(entries, undefined, undefined, { transcript: true });

		it("caps snapcompact frame payload in LLM context but preserves transcript frames", () => {
			const oldFrame = "o".repeat(Math.ceil(snapcompact.DEFAULT_FRAME_DATA_BYTES_BUDGET / 2) + 1);
			const newFrame = "n".repeat(oldFrame.length);
			const entries = snapEntries({
				frames: [frame(oldFrame), frame(newFrame)],
				totalChars: 20,
				truncatedChars: 0,
				textHead: "old edge",
				textTail: "new edge",
			});
			const blocks = summaryAt(buildSessionContext(entries)).blocks ?? [];
			const images = blocks.filter(block => block.type === "image");
			expect(images).toMatchObject([{ data: newFrame }]);
			const noticeIndex = blocks.findIndex(
				block => block.type === "text" && block.text.includes("image middle omitted"),
			);
			expect(noticeIndex).toBeGreaterThanOrEqual(0);
			// Omitted frames are the oldest, so the gap notice precedes the kept (newer) image.
			expect(noticeIndex).toBeLessThan(blocks.indexOf(images[0]!));
			expect(imageCount(transcriptOf(entries), 2)).toBe(2);
		});

		it.each([
			["drops legacy oversized frame archives (#4470)", 17, 100_000, {}, 0],
			["keeps current oversized frame archives", 17, 100_000, { font: "8x13", variant: "bw", lineRepeat: 1 }, 17],
			["keeps small legacy frame archives", 2, 1000, {}, 2],
		])("%s in active LLM context", (_, count, size, frameExtra, activeImages) => {
			const text = `archive source\n${"archived history ".repeat(22_000)}`;
			const entries = snapEntries({
				frames: Array.from({ length: count }, (_, index) =>
					frame("A".repeat(size), { chars: 1000 + index, ...frameExtra }),
				),
				totalChars: text.length,
				truncatedChars: 1_500_000,
				text,
				textHead: "oldest retained text",
				textTail: "newest retained text",
			});
			const ctx = buildSessionContext(entries);
			expect(roles(ctx)).toEqual(["compactionSummary", "user", "assistant", "user"]);
			const summary = summaryAt(ctx);
			expect(imageCount(ctx)).toBe(activeImages);
			if (activeImages === 0) {
				expect(summary.images ?? []).toHaveLength(0);
				for (const edge of ["oldest retained text", "newest retained text"]) {
					expect(summary.blocks?.some(block => block.type === "text" && block.text.includes(edge))).toBe(true);
				}
			}
			expect(imageCount(transcriptOf(entries), 2)).toBe(count);
		});

		it("multiple compactions uses latest", () => {
			const ctx = buildSessionContext([
				msg("1", null, "user", "a"),
				msg("2", "1", "assistant", "b"),
				compaction("3", "2", "First summary", "1"),
				msg("4", "3", "user", "c"),
				msg("5", "4", "assistant", "d"),
				compaction("6", "5", "Second summary", "4"),
				msg("7", "6", "user", "e"),
			]);
			expect(texts(ctx)).toEqual(["summary:Second summary", "c", "d", "e"]);
		});
	});

	describe("collapsed transcript ordering", () => {
		const history = [
			msg("1", null, "user", "old question"),
			msg("2", "1", "assistant", "old response"),
			msg("3", "2", "user", "kept question"),
			msg("4", "3", "assistant", "kept response"),
			compaction("5", "4", "Compacted", "3"),
		];

		it("marks the first post-compaction assistant, not the kept one, as cache miss", () => {
			const transcript = collapsed([
				...history,
				msg("6", "5", "user", "after compact"),
				msg("7", "6", "assistant", "after response"),
			]);
			expect(roles(transcript)).toEqual(["user", "assistant", "compactionSummary", "user", "assistant"]);
			expect(transcript.cacheMissExplainedAt).toEqual([false, false, false, false, true]);
			expect(transcript.nextCacheMissExplained).toBe(false);
		});

		it("explains the next live turn when compaction ends the path", () => {
			// The rebuild right after compaction reseeds the live cache baseline from the kept assistant.
			const transcript = collapsed([
				msg("1", null, "user", "kept question"),
				msg("2", "1", "assistant", "kept response"),
				compaction("3", "2", "Compacted", "1"),
				msg("4", "3", "user", "after compact"),
			]);
			expect(transcript.nextCacheMissExplained).toBe(true);
		});

		it("collapsed display trims a mid-turn kept head instead of leading with stale fragments", () => {
			// A token-precise cut may land on an assistant whose tool results follow; the display must
			// not lead with those orphan rows while the wire context keeps the exact kept region.
			const entries: SessionEntry[] = [
				msg("1", null, "user", "spawn request"),
				asst(
					"2",
					"1",
					[{ type: "text", text: "Delegating." }, call("call_spawn", "task", { task: "map" })],
					"toolUse",
				),
				toolResult("3", "2", "call_spawn", "task", "subagent report"),
				msg("4", "3", "user", "kept question"),
				msg("5", "4", "assistant", "kept response"),
				compaction("6", "5", "Compacted mid-turn", "2"),
				msg("7", "6", "user", "after compact"),
			];
			expect(texts(collapsed(entries))).toEqual([
				"kept question",
				"kept response",
				"summary:Compacted mid-turn",
				"after compact",
			]);
			const wire = buildSessionContext(entries);
			expect(roles(wire)).toEqual(["compactionSummary", "assistant", "toolResult", "user", "assistant", "user"]);
			expect(JSON.stringify(wire.messages)).toContain("subagent report");
		});

		it("keeps a mid-turn suffix when no later turn boundary exists", () => {
			// The summary excludes firstKeptEntryId onward, so hiding this suffix would lose the newest response.
			const transcript = collapsed([
				msg("1", null, "user", "old request"),
				msg("2", "1", "assistant", "kept assistant suffix"),
				compaction("3", "2", "Compacted", "2"),
			]);
			expect(texts(transcript)).toEqual(["kept assistant suffix", "summary:Compacted"]);
		});

		it("keeps the final answer when advisor notes follow a kept mid-turn suffix", () => {
			const transcript = collapsed([
				msg("1", null, "user", "original request"),
				msg("2", "1", "assistant", "tool-loop continuation"),
				msg("3", "2", "assistant", "final answer"),
				custom("4", "3", "advisor-note", "review note", "agent"),
				compaction("5", "4", "Idle compaction", "2"),
			]);
			expect(texts(transcript)).toEqual([
				"tool-loop continuation",
				"final answer",
				"custom",
				"summary:Idle compaction",
			]);
		});

		it("trims past agent notes to a later user-invoked skill request", () => {
			const transcript = collapsed([
				msg("1", null, "user", "old request"),
				msg("2", "1", "assistant", "orphaned continuation"),
				custom("3", "2", "advisor-note", "note on the old turn", "agent"),
				custom("4", "3", "skill-prompt", "review this change", "user"),
				msg("5", "4", "assistant", "new response"),
				compaction("6", "5", "Summary", "2"),
			]);
			expect(roles(transcript)).toEqual(["custom", "assistant", "compactionSummary"]);
			expect(transcript.messages[0]).toMatchObject({ content: "review this change", attribution: "user" });
		});

		it("trimmed assistants consume reset state before the first visible turn", () => {
			const transcript = collapsed([
				msg("1", null, "user", "old request"),
				msg("2", "1", "assistant", "first orphan assistant"),
				modelChange("3", "2", "anthropic/claude-test"),
				msg("4", "3", "assistant", "assistant after the reset"),
				msg("5", "4", "user", "first visible question"),
				msg("6", "5", "assistant", "first visible answer"),
				compaction("7", "6", "Compacted mid-turn", "2"),
			]);
			expect(roles(transcript)).toEqual(["user", "assistant", "compactionSummary"]);
			// The hidden assistant after model_change consumed that reset.
			expect(transcript.cacheMissExplainedAt).toEqual([false, false, false]);
		});

		it("trimmed prefix entries still drive cache-miss reset tracking", () => {
			// Regression: a mode_change inside the trimmed orphan head must still update the reset tracker,
			// so both assistants following plan transitions stay marked like in the untrimmed walk.
			const transcript = collapsed([
				msg("1", null, "user", "spawn request"),
				msg("2", "1", "assistant", "delegating"),
				toolResult("3", "2", "call_spawn", "task", "subagent report"),
				{ type: "mode_change", id: "4", parentId: "3", timestamp: T, mode: "plan" },
				msg("5", "4", "user", "kept question"),
				msg("6", "5", "assistant", "kept response"),
				{ type: "mode_change", id: "7", parentId: "6", timestamp: T, mode: "none" },
				msg("8", "7", "user", "later question"),
				msg("9", "8", "assistant", "later response"),
				compaction("10", "9", "Compacted mid-turn", "2"),
				msg("11", "10", "user", "after compact"),
			]);
			expect(roles(transcript)).toEqual(["user", "assistant", "user", "assistant", "compactionSummary", "user"]);
			expect(transcript.cacheMissExplainedAt).toEqual([false, true, false, true, false, false]);
		});
	});

	describe("paths", () => {
		it("follows the leaf through compaction and branch summaries", () => {
			// 1 -> 2 -> 3 -> 4 -> compaction(5) -> 6 -> 7 (main)
			//             \-> 8 -> 9 (abandoned);  3 -> branchSummary(10) -> 11
			const entries: SessionEntry[] = [
				msg("1", null, "user", "start"),
				msg("2", "1", "assistant", "r1"),
				msg("3", "2", "user", "q2"),
				msg("4", "3", "assistant", "r2"),
				compaction("5", "4", "Compacted history", "3"),
				msg("6", "5", "user", "q3"),
				msg("7", "6", "assistant", "r3"),
				msg("8", "3", "user", "wrong path"),
				msg("9", "8", "assistant", "wrong response"),
				{
					type: "branch_summary",
					id: "10",
					parentId: "3",
					timestamp: T,
					summary: "Tried wrong approach",
					fromId: "9",
				},
				msg("11", "10", "user", "better approach"),
			];
			expect(texts(buildSessionContext(entries, "7"))).toEqual([
				"summary:Compacted history",
				"q2",
				"r2",
				"q3",
				"r3",
			]);
			expect(texts(buildSessionContext(entries, "11"))).toEqual([
				"start",
				"r1",
				"q2",
				"summary:Tried wrong approach",
				"better approach",
			]);
		});

		it.each([
			["falls back to the last entry for an unknown leaf", "1", "nonexistent", 2],
			["stops at a broken parent chain", "missing", "2", 1],
		])("%s", (_, secondParent, leaf, length) => {
			const entries = [msg("1", null, "user", "hello"), msg("2", secondParent, "assistant", "hi")];
			expect(buildSessionContext(entries, leaf).messages).toHaveLength(length);
		});

		it("strips dangling tool_use when the leaf lands on a mid-batch assistant turn", () => {
			// Rewind/restore loop: the leaf's tool results are off-path children, so unpaired tool_use
			// would make transformMessages fabricate phantom "aborted" results.
			const entries = [
				msg("u1", null, "user", "do it"),
				asst(
					"a1",
					"u1",
					[
						{ type: "thinking", thinking: "step 1", thinkingSignature: "sig_1" },
						{ type: "text", text: "Let me finish duel.py now" },
						call("call_1", "write", { path: "duel.py" }),
						{ type: "thinking", thinking: "step 2", thinkingSignature: "sig_2" },
						{ type: "redactedThinking", data: "encrypted" },
						call("call_2"),
					],
					"toolUse",
				),
			];
			const last = buildSessionContext(entries, "a1").messages[1];
			if (last?.role !== "assistant") throw new Error("Expected assistant");
			// Tool calls and redacted thinking dropped; thinking kept but de-signed (a modified latest turn
			// carrying signed thinking is rejected by Anthropic); text kept.
			expect(last.content).toEqual([
				{ type: "thinking", thinking: "step 1" },
				{ type: "text", text: "Let me finish duel.py now" },
				{ type: "thinking", thinking: "step 2" },
			]);
		});

		it("drops a trailing assistant turn that is only dangling tool_use", () => {
			const entries = [msg("u1", null, "user", "do it"), asst("a1", "u1", [call("call_1")], "aborted")];
			expect(roles(buildSessionContext(entries, "a1"))).toEqual(["user"]);
		});

		it("strips a dangling mid-path assistant turn while leaving a paired turn intact", () => {
			// The dangling turn's results live on a sibling branch; the paired turn's result is on-path.
			const ctx = buildSessionContext(
				[
					msg("u1", null, "user", "do it"),
					asst("paired", "u1", [{ type: "text", text: "running A" }, call("call_a")], "toolUse"),
					toolResult("r_a", "paired", "call_a"),
					asst("dangling", "r_a", [{ type: "text", text: "running B" }, call("call_b")], "toolUse"),
					msg("u2", "dangling", "user", "actually stop"),
				],
				"u2",
			);
			expect(texts(ctx)).toEqual(["do it", "running A|toolCall", "toolResult", "running B", "actually stop"]);
		});
	});
});

describe("buildSessionContext with aborted turns", () => {
	const model = getBundledModel<"openai-completions">("mistral", "mistral-small-latest");
	const source = { api: model.api, provider: model.provider, model: model.id };
	const interrupted = { ...source, errorMessage: USER_INTERRUPT_LABEL };

	const wire = (messages: SessionContext["messages"]) =>
		convertMessages(model, { messages: convertToLlm(messages) }, model.compat);
	/** The request from live state (every entry's message) and from a rebuild of the same entries. */
	const requests = (entries: SessionMessageEntry[]) => ({
		live: wire(entries.map(entry => entry.message)),
		rebuilt: wire(buildSessionContext(entries).messages),
	});

	it("keeps a user-interrupted reply so the rebuilt request equals the live one", () => {
		const { live, rebuilt } = requests([
			msg("u1", null, "user", "explain"),
			asst("a1", "u1", [{ type: "text", text: "partial answer" }], "aborted", interrupted),
			msg("u2", "a1", "user", "shorter"),
		]);
		expect(rebuilt).toEqual(live);
		expect(JSON.stringify(rebuilt)).toContain("partial answer");
	});

	it("keeps an interrupted tool call paired with its result", () => {
		const { live, rebuilt } = requests([
			msg("u1", null, "user", "run it"),
			asst("a1", "u1", [{ type: "text", text: "running" }, call("call_1")], "aborted", interrupted),
			toolResult("r1", "a1", "call_1", "bash", "stopped early"),
			msg("u2", "r1", "user", "never mind"),
		]);
		expect(rebuilt).toEqual(live);
		const assistant = rebuilt.find(message => message.role === "assistant");
		const result = rebuilt.find(message => message.role === "tool");
		if (assistant?.role !== "assistant" || result?.role !== "tool") throw new Error("Expected a paired tool call");
		expect(assistant.tool_calls?.map(toolCall => toolCall.id)).toEqual([result.tool_call_id]);
		expect(JSON.stringify(result.content)).toContain("stopped early");
	});

	it("still drops an error turn together with its tool result", () => {
		const ctx = buildSessionContext([
			msg("u1", null, "user", "run it"),
			asst("a1", "u1", [{ type: "text", text: "failing" }, call("call_1")], "error", {
				...source,
				errorMessage: "overloaded",
			}),
			toolResult("r1", "a1", "call_1"),
			msg("u2", "r1", "user", "again"),
		]);
		expect(roles(ctx)).toEqual(["user", "user"]);
	});

	/** What /retry appends on the branch where it replaced an interrupted reply. */
	const retryDiscard = (id: string, parentId: string, entryId: string): SessionEntry => ({
		type: "custom",
		customType: "retry-discard",
		data: { entryId },
		id,
		parentId,
		timestamp: T,
	});

	it("drops an interrupted reply and its result only on the path where /retry discarded it", () => {
		const u1 = msg("u1", null, "user", "run it");
		const a1 = asst("a1", "u1", [{ type: "text", text: "discarded" }, call("call_1")], "aborted", interrupted);
		const r1 = toolResult("r1", "a1", "call_1", "bash", "discarded result");
		// The replacement reuses the call id: only the discarded turn's result goes.
		const a2 = asst("a2", "m1", [call("call_1")], "toolUse", source);
		const r2 = toolResult("r2", "a2", "call_1", "bash", "replacement result");
		const u2 = msg("u2", "r2", "user", "thanks");
		const sibling = msg("u3", "r1", "user", "go on");
		const entries = [u1, a1, r1, sibling, retryDiscard("m1", "r1", "a1"), a2, r2, u2];

		const retried = wire(buildSessionContext(entries, "u2").messages);
		expect(retried).toEqual(wire([u1.message, a2.message, r2.message, u2.message]));

		const kept = wire(buildSessionContext(entries, "u3").messages);
		expect(kept).toEqual(wire([u1.message, a1.message, r1.message, sibling.message]));
	});

	it("drops a discarded reply when nothing follows the marker", () => {
		const ctx = buildSessionContext([
			msg("u1", null, "user", "explain"),
			asst("a1", "u1", [{ type: "text", text: "discarded" }], "aborted", interrupted),
			retryDiscard("m1", "a1", "a1"),
		]);
		expect(roles(ctx)).toEqual(["user"]);
	});

	const bangBash = (id: string, parentId: string): SessionMessageEntry => ({
		type: "message",
		id,
		parentId,
		timestamp: T,
		message: {
			role: "bashExecution",
			command: "ls",
			output: "file",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			excludeFromContext: true,
			timestamp: 1,
		},
	});

	it("keeps an interrupted reply followed by a `!!` bash row and a user follow-up", () => {
		const { live, rebuilt } = requests([
			msg("u1", null, "user", "explain"),
			asst("a1", "u1", [{ type: "text", text: "partial answer" }], "aborted", interrupted),
			bangBash("x1", "a1"),
			msg("u2", "x1", "user", "shorter"),
			asst("a2", "u2", [{ type: "text", text: "short" }], "stop", source),
		]);
		expect(rebuilt).toEqual(live);
		expect(JSON.stringify(rebuilt)).toContain("partial answer");
	});

	it("sends the same request for an empty interrupted turn", () => {
		const { live, rebuilt } = requests([
			msg("u1", null, "user", "explain"),
			asst("a1", "u1", [], "aborted", interrupted),
			msg("u2", "a1", "user", "shorter"),
		]);
		expect(rebuilt).toEqual(live);
	});
});
