import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as path from "node:path";
import { type AgentMessage, Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	type CompactionSettings,
	calculateContextTokens,
	compact,
	compactionContextTokens,
	DEFAULT_COMPACTION_SETTINGS,
	findCutPoint,
	getLastAssistantUsage,
	hasContextTokenUsage,
	resolveThresholdTokens,
	shouldCompact,
	type SummaryOptions,
} from "@oh-my-pi/pi-agent-core/compaction/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import { encodeTextSignatureV1 } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, Model, ProviderPayload, Usage, UserMessage } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { buildAsyncResultBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { prepareCompaction } from "@oh-my-pi/pi-coding-agent/session/compaction/prepare";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type {
	BranchSummaryEntry,
	CompactionEntry,
	CustomEntry,
	CustomMessageEntry,
	ModelChangeEntry,
	SessionEntry,
	SessionMessageEntry,
	ThinkingLevelChangeEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { migrateSessionEntries } from "@oh-my-pi/pi-coding-agent/session/session-migrations";
import { mockFetch } from "./helpers/fetch-mock";
import { e2eApiKey } from "./utilities";

const tokenizer = new Tokenizer();
const sonnet = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const gpt51 = getBundledModel("openai", "gpt-5.1")!;
const codex: Model = {
	...gpt51,
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://chatgpt.com/backend-api",
	remoteCompaction: {
		...gpt51.remoteCompaction,
		enabled: true,
		endpoint: "https://chatgpt.com/backend-api/codex/responses/compact",
	},
};
const frame = { data: "ZmFrZQ==", mimeType: "image/png", cols: 64, rows: 40, chars: 4 };
const frameImage = { type: "image", data: "ZmFrZQ==", mimeType: "image/png" };
const newCompaction = { type: "compaction", encrypted_content: "new_encrypted" };

async function loadLargeSessionEntries(): Promise<SessionEntry[]> {
	const content = await Bun.file(path.join(import.meta.dirname, "fixtures/large-session.jsonl")).text();
	const entries = parseSessionEntries(content);
	migrateSessionEntries(entries); // Add id/parentId for v1 fixtures
	return entries.filter((e): e is SessionEntry => e.type !== "session");
}

function usage(input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

const user = (text: string): UserMessage => ({ role: "user", content: text, timestamp: Date.now() });

function assistant(text: string, u = usage(100, 50), model: Model = sonnet): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		usage: u,
		stopReason: "stop",
		timestamp: Date.now(),
		api: model.api,
		provider: model.provider,
		model: model.id,
	};
}

function openaiAssistant(
	text: string,
	model: Model,
	u?: Usage,
	encryptedReasoning = "encrypted-reasoning",
	providerPayload?: ProviderPayload,
): AssistantMessage {
	const signature = JSON.stringify({
		type: "reasoning",
		encrypted_content: encryptedReasoning,
		summary: [{ type: "summary_text", text: "Reasoning summary" }],
	});
	return {
		...assistant(text, u, model),
		content: [
			{ type: "thinking", thinking: "Reasoning summary", thinkingSignature: signature },
			{ type: "text", text },
		],
		providerPayload,
	};
}

function toolCall(id: string, args: Record<string, unknown> = {}): AssistantMessage {
	return {
		...assistant("", usage(0, 0)),
		content: [{ type: "toolCall", id, name: "read", arguments: args }],
		stopReason: "toolUse",
	};
}

const toolResult = (toolCallId: string, text: string, toolName = "read"): AgentMessage => ({
	role: "toolResult",
	toolCallId,
	toolName,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 0,
});

let entryCounter = 0;
let lastId: string | null = null;

beforeEach(() => {
	entryCounter = 0;
	lastId = null;
});

afterEach(() => {
	vi.restoreAllMocks();
});

/** Appends an entry to the implicit parent chain with a predictable `test-id-N` id. */
function chain<T extends SessionEntry>(body: Omit<T, "id" | "parentId" | "timestamp">): T {
	const id = `test-id-${entryCounter++}`;
	const entry = { ...body, id, parentId: lastId, timestamp: new Date().toISOString() } as T;
	lastId = id;
	return entry;
}

const msg = (message: AgentMessage) => chain<SessionMessageEntry>({ type: "message", message });

function compaction(summary: string, firstKeptEntryId: string, preserveData?: Record<string, unknown>) {
	return chain<CompactionEntry>({
		type: "compaction",
		summary,
		firstKeptEntryId,
		tokensBefore: 10000,
		...(preserveData ? { preserveData } : {}),
	});
}

/** Alternating user/assistant message entries, starting with the user. */
const convo = (...texts: string[]) => texts.map((text, i) => msg(i % 2 ? assistant(text) : user(text)));

/** `Turn N` / `Answer N` pairs whose assistant usage reads the given cache sizes. */
function turns(
	cacheReads: number[],
	reply: (text: string, u: Usage, turn: number) => AssistantMessage = (text, u) => assistant(text, u),
) {
	return cacheReads.flatMap((cacheRead, i) => [
		msg(user(`Turn ${i + 1}`)),
		msg(reply(`Answer ${i + 1}`, usage(0, 100, cacheRead), i + 1)),
	]);
}

/** An archived turn followed by the compaction that summarized it. */
function archive(summary: string, preserveData: Record<string, unknown>): SessionEntry[] {
	const old = convo("Archived turn", "Archived answer");
	return [...old, compaction(summary, old[1].id, preserveData)];
}

function prepare(entries: SessionEntry[], overrides: Partial<CompactionSettings>, model?: Model) {
	const preparation = prepareCompaction(entries, { ...DEFAULT_COMPACTION_SETTINGS, ...overrides }, model);
	if (!preparation) throw new Error("Expected compaction preparation");
	return preparation;
}

/** Stubs local summarization: each text answers one call in order, the last answers the rest. */
function summarize(...texts: string[]) {
	const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(assistant(texts.at(-1) ?? "summary"));
	for (const text of texts) spy.mockResolvedValueOnce(assistant(text));
	return spy;
}

function promptText(spy: Mock<typeof ai.completeSimple>): string {
	let text = "";
	for (const call of spy.mock.calls) {
		for (const message of call[1].messages) {
			if (typeof message.content === "string") text += message.content;
			else for (const block of message.content) if (block.type === "text") text += block.text;
		}
	}
	return text;
}

function remoteFetch(payload: object) {
	const handler = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => Response.json(payload));
	const body = () => JSON.parse(String(handler.mock.calls[0]?.[1]?.body));
	return { handler, fetch: mockFetch(handler), body };
}

const preserved = (replacementHistory: unknown[], extra: Record<string, unknown> = {}) => ({
	...extra,
	openaiRemoteCompaction: { provider: "openai", replacementHistory, compactionItem: newCompaction },
});

const userItem = (text: string) => ({ type: "message", role: "user", content: [{ type: "input_text", text }] });

const compactWith = (preparation: CompactionPreparation, model: Model, options: SummaryOptions) =>
	compact(preparation, model, "key", undefined, undefined, options);

describe("token accounting", () => {
	it("computes context tokens from usage and provider occupancy", () => {
		expect(calculateContextTokens(usage(1000, 500, 200, 100))).toBe(1800);
		// Positive provider occupancy wins; an explicit zero is not usage.
		const occupied = { ...usage(0, 0), contextTokens: 120_000 };
		expect(calculateContextTokens(occupied)).toBe(120_000);
		expect(hasContextTokenUsage(occupied)).toBe(true);
		expect(hasContextTokenUsage({ ...occupied, contextTokens: 0 })).toBe(false);
		// Total-only provider context counts; a response-only total does not.
		const responseOnly = usage(0, 29);
		expect(hasContextTokenUsage(responseOnly)).toBe(false);
		expect(hasContextTokenUsage({ ...responseOnly, totalTokens: 120_000 })).toBe(true);
	});

	it("finds the last non-aborted assistant usage", () => {
		const aborted: AssistantMessage = { ...assistant("Aborted", usage(300, 150)), stopReason: "aborted" };
		const entries = [msg(user("Hello")), msg(assistant("Hi", usage(100, 50)))];
		expect(getLastAssistantUsage([...entries, msg(assistant("Good", usage(200, 100)))])!.input).toBe(200);
		expect(getLastAssistantUsage([...entries, msg(aborted)])!.input).toBe(100);
		expect(getLastAssistantUsage([msg(user("Hello"))])).toBeUndefined();
	});

	it.each([
		[20_000, 90_000, 90_000], // compression extensions deflate provider usage; the stored estimate floors it
		[85_000, 80_000, 85_000], // provider count is ground truth when larger
		[-5, -10, 0],
		[-5, 100, 100],
	])("compactionContextTokens(%p, %p) = %p", (provider, estimate, expected) => {
		expect(compactionContextTokens(provider, estimate)).toBe(expected);
	});

	it("floors without encrypted reasoning but still counts tool-result text", () => {
		const msgWithBlob: AssistantMessage = {
			...assistant("done", usage(0, 0), gpt51),
			content: [
				{ type: "thinking", thinking: "short", thinkingSignature: "blob ".repeat(8_000) },
				{ type: "text", text: "done" },
			],
		};
		const floored = tokenizer.countMessage(msgWithBlob, { excludeEncryptedReasoning: true });
		expect(tokenizer.countMessage(msgWithBlob)).toBeGreaterThan(floored + 1_000);
		expect(floored).toBeLessThan(50);
		const big = toolResult("t1", "alpha beta gamma ".repeat(2_000));
		expect(tokenizer.countMessage(big, { excludeEncryptedReasoning: true })).toBeGreaterThan(1_000);
	});
});

describe("shouldCompact", () => {
	const legacy = { reserveTokens: 10000 };
	// 16,385-token windows keep the 15% reserve instead of collapsing the threshold to one token.
	const smallDefault = { thresholdPercent: -1 };
	const smallExplicit = { thresholdPercent: -1, reserveTokens: 16_384 };
	const largeReserve = { thresholdPercent: -1, reserveTokens: 90_000 };
	const percent = { thresholdPercent: 90, reserveTokens: 10000 };
	it.each<[string, Partial<CompactionSettings>, number, number, boolean]>([
		["legacy reserve: max(15% of window, reserveTokens)", legacy, 100_000, 95_000, true],
		["legacy reserve: max(15% of window, reserveTokens)", legacy, 100_000, 86_000, true],
		["legacy reserve: max(15% of window, reserveTokens)", legacy, 100_000, 84_000, false],
		["proportional reserve when defaulted on a small window", smallDefault, 16_385, 10_000, false],
		["proportional reserve when defaulted on a small window", smallDefault, 16_385, 13_929, true],
		["explicit reserve equal to the old default is honored", smallExplicit, 16_385, 2, true],
		["large configured reserve", largeReserve, 100_000, 10_000, false],
		["large configured reserve", largeReserve, 100_000, 10_001, true],
		["configured threshold percent", percent, 100_000, 89_000, false],
		["configured threshold percent", percent, 100_000, 90_001, true],
		["strategy off", { strategy: "off", thresholdPercent: 1, reserveTokens: 10000 }, 100_000, 99_000, false],
		["disabled", { enabled: false, reserveTokens: 10000 }, 100_000, 95_000, false],
	])("%s (window %p, %p tokens) -> %p", (_name, overrides, window, tokens, expected) => {
		expect(shouldCompact(tokens, window, { enabled: true, keepRecentTokens: 20_000, ...overrides })).toBe(expected);
	});

	it.each<[Partial<CompactionSettings>, number, number]>([
		[smallExplicit, 16_385, 1],
		[largeReserve, 100_000, 10_000],
	])("resolveThresholdTokens(%o, %p) = %p", (overrides, window, threshold) => {
		expect(resolveThresholdTokens(window, { enabled: true, keepRecentTokens: 20_000, ...overrides })).toBe(threshold);
	});
});

describe("compact", () => {
	it("preserves exact bigint tool arguments in the summary prompt", async () => {
		const call: AssistantMessage = {
			...toolCall("call_bigint", { rowId: 9_007_199_254_740_993n }),
			usage: usage(1_000, 100),
		};
		const entries = [
			msg(user("Look up the row")),
			msg(call),
			msg(toolResult("call_bigint", "found")),
			...convo("Continue"),
			msg(assistant("Done", usage(2_000, 100))),
		];
		const spy = summarize("summary");
		const result = await compact(prepare(entries, { keepRecentTokens: 1, remoteEnabled: false }), sonnet, "key");
		expect(promptText(spy)).toContain('"9007199254740993"');
		expect(result.summary).toContain("summary");
	});

	it("forwards an explicit initiator override to local summarization requests", async () => {
		const preparation = prepare(turns([2000, 5000, 9000]), { keepRecentTokens: 1000, remoteEnabled: false });
		const spy = summarize("History summary", "Turn prefix summary", "Short summary");
		await compact(preparation, sonnet, "key", undefined, undefined, { initiatorOverride: "agent" });
		expect(spy).toHaveBeenCalledTimes(3);
		for (const call of spy.mock.calls) expect(call[2]?.initiatorOverride).toBe("agent");
	});

	it("uses local summarization when remote compaction is disabled", async () => {
		const preparation = prepare(turns([2000, 5000, 9000]), {
			keepRecentTokens: 1000,
			remoteEnabled: false,
			remoteEndpoint: "https://compaction.example.test/summarize",
		});
		const remote = remoteFetch({ summary: "remote summary" });
		const spy = summarize("Local history summary", "Local turn summary", "Local short summary");
		const result = await compact(preparation, getBundledModel("openai", "gpt-4o")!, "key", undefined, undefined, {
			fetch: remote.fetch,
		});
		expect(remote.handler).not.toHaveBeenCalled();
		expect(spy).toHaveBeenCalledTimes(3);
		expect(result.summary).toContain("Local history summary");
		expect(result.shortSummary).toBe("Local short summary");
	});

	it("replays prior compaction items and encrypted reasoning to OpenAI remote compaction", async () => {
		const prior = { type: "compaction", encrypted_content: "prior_encrypted" };
		const entries = [
			...archive("Previous summary", {
				openaiRemoteCompaction: {
					provider: "openai",
					replacementHistory: [userItem("Previous preserved user"), prior],
					compactionItem: prior,
				},
			}),
			...turns([4000, 9000], (text, u, turn) => openaiAssistant(text, gpt51, u, `encrypted_reasoning_${turn}`)),
		];
		const remoteOutput = [userItem("Compacted retained user"), newCompaction];
		const remote = remoteFetch({ output: remoteOutput });
		const spy = vi.spyOn(ai, "completeSimple");

		const result = await compactWith(prepare(entries, { keepRecentTokens: 1000, remoteEnabled: true }), gpt51, {
			fetch: remote.fetch,
		});
		const input: Array<Record<string, unknown>> = remote.body().input;

		expect(remote.handler).toHaveBeenCalledTimes(1);
		expect(input.slice(0, 2)).toEqual([userItem("Previous preserved user"), prior]);
		expect(input.some(item => item.type === "reasoning" && item.encrypted_content === "encrypted_reasoning_1")).toBe(
			true,
		);
		// The provider-native replay is preserved and local summarization is skipped.
		expect(result.summary).toContain("Remote compaction preserved provider-native history");
		expect(spy).not.toHaveBeenCalled();
		expect(result.preserveData).toEqual(preserved(remoteOutput));
	});

	it("prefers persisted assistant native history snapshots for OpenAI remote compaction", async () => {
		const assistantHistory = [
			userItem("Canonical user"),
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Canonical assistant" }] },
		];
		const entries = [
			msg(user("generic user that should be replaced")),
			msg(
				openaiAssistant("generic assistant", gpt51, usage(0, 100, 9000), "enc", {
					type: "openaiResponsesHistory",
					provider: "openai",
					items: assistantHistory,
				}),
			),
			msg(user("follow-up user")),
		];
		const remote = remoteFetch({ output: [newCompaction] });
		summarize("Short summary");
		await compactWith(prepare(entries, { keepRecentTokens: 1, remoteEnabled: true }), gpt51, { fetch: remote.fetch });
		expect(remote.body().input).toEqual([...assistantHistory, userItem("follow-up user")]);
	});

	it("posts codex models to the configured compact endpoint with text signature metadata", async () => {
		const answer: AssistantMessage = {
			...assistant("Answer 1", usage(0, 100, 9000), codex),
			content: [
				{ type: "text", text: "Answer 1", textSignature: encodeTextSignatureV1("msg_original", "commentary") },
			],
		};
		const remote = remoteFetch({ output: [newCompaction] });
		summarize("Short summary");
		await compactWith(
			prepare([msg(user("Turn 1")), msg(answer)], { keepRecentTokens: 1, remoteEnabled: true }),
			codex,
			{ fetch: remote.fetch },
		);
		expect(remote.handler).toHaveBeenCalledTimes(1);
		expect(remote.handler.mock.calls[0]?.[0]).toBe("https://chatgpt.com/backend-api/codex/responses/compact");
		const items: Array<Record<string, unknown>> = remote.body().input;
		expect(items.find(item => item.type === "message" && item.role === "assistant")).toMatchObject({
			id: "msg_original",
			phase: "commentary",
		});
	});

	it("filters remote compact output and uses explicit remote instructions", async () => {
		const kept = [
			userItem("Real preserved user"),
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "Kept assistant" }] },
		];
		const remote = remoteFetch({
			output: [
				{ type: "message", role: "developer", content: [{ type: "input_text", text: "stale developer" }] },
				kept[0],
				{ type: "reasoning", encrypted_content: "secret" },
				{ type: "function_call_output", call_id: "call_1", output: "ignored" },
				kept[1],
				newCompaction,
			],
		});
		summarize("Short summary");
		const entries = turns([9000], (text, u) => openaiAssistant(text, gpt51, u));
		const result = await compactWith(prepare(entries, { keepRecentTokens: 1, remoteEnabled: true }), gpt51, {
			remoteSystemPrompt: ["BASE INSTRUCTIONS"],
			fetch: remote.fetch,
		});
		expect(remote.body().instructions).toBe("BASE INSTRUCTIONS");
		expect(result.preserveData).toEqual(preserved([...kept, newCompaction]));
	});

	// The third column is archive text the summary prompt must include ("" when there is none).
	it.each<[string, Record<string, unknown>, string]>([
		[
			"stale OpenAI remote replay",
			{
				openaiRemoteCompaction: {
					replacementHistory: [{ type: "compaction", encrypted_content: "stale" }],
					compactionItem: { type: "compaction", encrypted_content: "stale" },
				},
			},
			"",
		],
		[
			"snapcompact frames, summarizing the archive text",
			{ snapcompact: { frames: [frame], totalChars: 31, truncatedChars: 0, text: "Archived snapcompact source" } },
			"Archived snapcompact source",
		],
		[
			"legacy frame-only snapcompact archive",
			{ snapcompact: { frames: [frame], totalChars: 4, truncatedChars: 0 } },
			"",
		],
	])("local compaction drops %s from preserveData", async (_name, carried, expectedPrompt) => {
		const entries = [...archive("Previous summary", { otherState: "keep-me", ...carried }), ...turns([4000, 9000])];
		const spy = summarize("History summary", "Turn prefix summary", "Short summary");
		const result = await compact(prepare(entries, { keepRecentTokens: 1000, remoteEnabled: true }), sonnet, "key");
		expect(promptText(spy)).toContain(expectedPrompt);
		expect(result.preserveData).toEqual({ otherState: "keep-me" });
	});

	it("keeps snapcompact archive text when only a split-turn prefix is summarized", async () => {
		const [oldUser, oldAssistant, retainedUser] = convo("Archived turn", "Archived answer", "Turn spanning archive");
		const previous = compaction("Split snapcompact frame summary", retainedUser.id, {
			otherState: "keep-me",
			snapcompact: { frames: [frame], totalChars: 34, truncatedChars: 0, text: "Archived split snapcompact source" },
		});
		const entries = [
			oldUser,
			oldAssistant,
			retainedUser,
			previous,
			msg(assistant("Prefix answer")),
			msg(assistant("Kept answer")),
		];
		const preparation = prepare(entries, { keepRecentTokens: 1, remoteEnabled: true });
		expect(preparation.isSplitTurn).toBe(true);
		expect(preparation.messagesToSummarize).toHaveLength(0);
		expect(preparation.turnPrefixMessages).toMatchObject([
			{ role: "user", content: "Turn spanning archive" },
			{ role: "assistant", content: [{ type: "text", text: "Prefix answer" }] },
		]);

		const spy = summarize("Archived history summary", "Turn prefix summary", "Short summary");
		const result = await compact(preparation, sonnet, "key");
		expect(promptText(spy)).toContain("Archived split snapcompact source");
		expect(result.summary).toContain("Archived history summary");
		expect(result.summary).toContain("Turn prefix summary");
		expect(result.summary).not.toContain("Archived split snapcompact source");
		expect(result.summary).not.toContain("No prior history.");
		expect(result.preserveData).toEqual({ otherState: "keep-me" });
	});

	it("sends snapcompact archive text to OpenAI remote compaction and strips frames", async () => {
		const entries = [
			...archive("Snapcompact frame summary", {
				otherState: "keep-me",
				snapcompact: {
					frames: [frame],
					totalChars: 38,
					truncatedChars: 0,
					text: "Archived remote snapcompact source",
				},
			}),
			...turns([4000, 9000], (text, u) => openaiAssistant(text, gpt51, u)),
		];
		const remoteOutput = [userItem("Compacted retained user"), newCompaction];
		const remote = remoteFetch({ output: remoteOutput });
		summarize("History summary");
		const result = await compactWith(prepare(entries, { keepRecentTokens: 1000, remoteEnabled: true }), gpt51, {
			fetch: remote.fetch,
		});
		const input: Array<{ type?: string; role?: string; content?: Array<{ type?: string; text?: string }> }> =
			remote.body().input;
		const hasArchive = input.some(
			item =>
				item.type === "message" &&
				item.role === "user" &&
				item.content?.some(
					block => block.type === "input_text" && block.text?.includes("Archived remote snapcompact source"),
				),
		);
		expect(hasArchive).toBe(true);
		expect(result.preserveData).toEqual(preserved(remoteOutput, { otherState: "keep-me" }));
	});
});

describe("prepareCompaction retained history", () => {
	const settings = { remoteEnabled: false };

	it("partitions retained history across successive compactions without rewriting the journal", () => {
		const a = msg(user("Already summarized A"));
		const b1 = msg(user("Retained B1"));
		const modelChange = chain<ModelChangeEntry>({ type: "model_change", model: "anthropic/claude-sonnet-4-5" });
		const b2 = msg(user("Retained B2"));
		const entries: SessionEntry[] = [a, b1, modelChange, b2];
		const first = prepare(entries, {
			...settings,
			keepRecentTokens: tokenizer.countMessages([b1.message, b2.message]),
		});
		expect(first.messagesToSummarize).toEqual([a.message]);
		expect(first.recentMessages).toEqual([b1.message, b2.message]);
		entries.push(compaction("Summary A", first.firstKeptEntryId));
		entries.push(chain<ThinkingLevelChangeEntry>({ type: "thinking_level_change", thinkingLevel: "high" }));
		const c = msg(user("New C"));
		entries.push(c);

		// C alone fits the budget; B1 must still be summarized rather than returning a no-op.
		const second = prepare(entries, {
			...settings,
			keepRecentTokens: tokenizer.countMessages([b2.message, c.message]),
		});
		expect(second).toMatchObject({
			previousSummary: "Summary A",
			messagesToSummarize: [b1.message],
			turnPrefixMessages: [],
			recentMessages: [b2.message, c.message],
			firstKeptEntryId: b2.id,
		});
		entries.push(compaction("Summary A+B1", second.firstKeptEntryId));
		expect(buildSessionContext(entries).messages.slice(1)).toEqual([b2.message, c.message]);

		const d = msg(user("New D"));
		entries.push(d);
		const originalJournal = structuredClone(entries);
		// The keep boundary still precedes both old compaction records.
		const third = prepare(entries, { ...settings, keepRecentTokens: tokenizer.countMessage(d.message) });
		expect(third).toMatchObject({
			previousSummary: "Summary A+B1",
			messagesToSummarize: [b2.message, c.message],
			turnPrefixMessages: [],
			recentMessages: [d.message],
			firstKeptEntryId: d.id,
		});
		expect(entries).toEqual(originalJournal);
		entries.push(compaction("Summary A+B1+B2+C", third.firstKeptEntryId));
		expect(buildSessionContext(entries).messages.slice(1)).toEqual([d.message]);
	});

	it("summarizes a retained tool turn prefix across the previous compaction record", () => {
		const [a, b] = [msg(user("Summarized request")), msg(user("Inspect retained.ts"))];
		const call = msg(toolCall("read-retained", { path: "retained.ts" }));
		const result = msg(toolResult("read-retained", "Retained file contents"));
		const previous = compaction("Summary A", b.id);
		const answer = msg(assistant("Inspection complete", usage(0, 0)));
		const preparation = prepare([a, b, call, result, previous, answer], { ...settings, keepRecentTokens: 1 });
		expect(preparation).toMatchObject({
			previousSummary: "Summary A",
			isSplitTurn: true,
			messagesToSummarize: [],
			turnPrefixMessages: [b.message, call.message, result.message],
			recentMessages: [answer.message],
			firstKeptEntryId: answer.id,
		});
	});

	it("includes the retained region when calibrating the keep budget against provider usage", () => {
		const a = msg(user("Summarized A"));
		const b = msg(user("Uncompressed reasoning in B. ".repeat(256)));
		const previous = compaction("Summary A", b.id);
		const c = msg(user("Recent request C"));
		const answer = assistant("Recent answer C", usage(0, 0));
		answer.usage = usage(tokenizer.countMessages([b.message, c.message, answer]), 0);
		const preparation = prepare([a, b, previous, c, msg(answer)], {
			...settings,
			keepRecentTokens: tokenizer.countMessages([c.message, answer]),
		});
		expect(preparation).toMatchObject({
			messagesToSummarize: [b.message],
			turnPrefixMessages: [],
			recentMessages: [c.message, answer],
			firstKeptEntryId: c.id,
		});
	});

	it("keeps message-bearing custom entries and branch summaries out of journal metadata", () => {
		const a = msg(user("A"));
		const note = chain<CustomMessageEntry>({
			type: "custom_message",
			customType: "note",
			content: "Retained note",
			display: true,
		});
		const branch = chain<BranchSummaryEntry>({
			type: "branch_summary",
			fromId: a.id,
			summary: "Retained branch context",
		});
		const previous = compaction("Summary A", note.id);
		const metadata = chain<CustomEntry>({ type: "custom", customType: "state", data: { secret: "not a message" } });
		const [c1, c2] = [msg(user("New C1")), msg(user("New C2"))];
		const preparation = prepare([a, note, branch, previous, metadata, c1, c2], { ...settings, keepRecentTokens: 1 });
		expect(preparation.messagesToSummarize).toMatchObject([
			{ role: "custom", customType: "note", content: "Retained note" },
			{ role: "branchSummary", summary: "Retained branch context" },
			{ role: "user", content: "New C1" },
		]);
		expect(preparation.turnPrefixMessages).toEqual([]);
		expect(preparation.recentMessages).toMatchObject([{ role: "user", content: "New C2" }]);
	});

	it("preserves all post-summary messages in reindexed advisor snapshots", () => {
		const previous = compaction("Summary A", "pending");
		const [b, c, d] = [msg(user("Retained B")), msg(user("New C")), msg(user("New D"))];
		// Advisor snapshots rebuild IDs; an old keep ID can name a later message now.
		previous.firstKeptEntryId = d.id;
		const preparation = prepare([previous, b, c, d], { ...settings, keepRecentTokens: 1 });
		expect(preparation.messagesToSummarize).toEqual([b.message, c.message]);
		expect(preparation.recentMessages).toEqual([d.message]);
	});

	it("recovers a local kept region behind an unreadable remote compaction without duplicating reusable replay", () => {
		const [a, b] = [msg(user("Summarized A")), msg(user("Retained B"))];
		const local = compaction("Summary A", b.id);
		const c = msg(user("Original remote C"));
		const replay = { type: "compaction", encrypted_content: "replay" };
		const remote = compaction("Opaque remote summary", c.id, {
			openaiRemoteCompaction: { provider: "openai", replacementHistory: [replay], compactionItem: replay },
		});
		const [d, e] = [msg(user("New D")), msg(user("New E"))];
		const entries = [a, b, local, c, remote, d, e];
		const reused = prepare(entries, { ...settings, remoteEnabled: true, keepRecentTokens: 1 });
		expect(reused.messagesToSummarize).toEqual([d.message]);
		expect(reused.recentMessages).toEqual([e.message]);
		const expanded = prepare(entries, { ...settings, keepRecentTokens: 1 }, sonnet);
		expect(expanded.previousSummary).toBe("Summary A");
		expect(expanded.messagesToSummarize).toEqual([b.message, c.message, d.message]);
		expect(expanded.recentMessages).toEqual([e.message]);
	});
});

describe("findCutPoint", () => {
	it("keeps a delivered background result with the request when the cut follows the receipt", () => {
		const session = SessionManager.inMemory();
		const history = [
			user("Design an export format. Do not deploy."),
			...Array.from({ length: 69 }, (_, i) => assistant(`progress ${i}`)),
		];
		const request = user("Include migration steps in the report.");
		const progress = assistant("Checking the existing exports.");
		for (const message of [...history, request, progress]) session.appendMessage(message);
		const receipt = buildAsyncResultBatchMessage([
			{ jobId: "export", result: "5 attachments", job: undefined, durationMs: 15, epoch: 0 },
		])!;
		session.appendCustomMessageEntry(
			receipt.customType,
			receipt.content,
			receipt.display,
			receipt.details,
			receipt.attribution,
		);
		const tail = Array.from({ length: 13 }, (_, i) => assistant(`next step ${i}`));
		const tailIds = tail.map(message => session.appendMessage(message));
		const preparation = prepare(session.getModelBranch(), { keepRecentTokens: tokenizer.countMessages(tail) });

		expect(preparation.recentEntryIds).toEqual(tailIds);
		expect(preparation.messagesToSummarize).toEqual(history);
		expect(preparation.turnPrefixMessages).toEqual([
			request,
			progress,
			expect.objectContaining({ role: "custom", content: receipt.content, attribution: "agent" }),
		]);
	});

	it("retains an idle receipt from an existing session at the cut without starting a new request", () => {
		const [request, answer] = convo("Report the export status", "The export is running.");
		const receipt = chain<CustomMessageEntry>({
			type: "custom_message",
			customType: "async-result",
			attribution: "agent",
			display: true,
			content: "Export complete",
		});
		const header = { type: "session", id: "old-session", cwd: "/tmp", timestamp: request.timestamp };
		const entries = parseSessionEntries(
			[header, request, answer, receipt].map(entry => JSON.stringify(entry)).join("\n"),
		).filter(entry => entry.type !== "session");
		const preparation = prepare(entries, { keepRecentTokens: 1 });
		expect(preparation.recentEntryIds).toEqual([receipt.id]);
		expect(preparation.turnPrefixMessages).toEqual([request.message, answer.message]);
		expect(findCutPoint(entries, tokenizer, 0, entries.length, 1).isSplitTurn).toBe(false);
	});

	it.each([
		["async-result", "user"],
		["note", "agent"],
	] as const)("keeps %s attributed to %s as a custom turn boundary", (customType, attribution) => {
		const request = msg(user("Earlier request"));
		const custom = chain<CustomMessageEntry>({
			type: "custom_message",
			customType,
			attribution,
			display: true,
			content: "New context",
		});
		const preparation = prepare([request, custom, msg(assistant("Answer"))], { keepRecentTokens: 1 });
		expect(preparation.messagesToSummarize).toEqual([request.message]);
		expect(preparation.turnPrefixMessages).toMatchObject([{ role: "custom", customType }]);
	});

	it("summarizes the older reasoning step when retaining it would exceed the recent-history budget (#11365)", () => {
		// One user turn holds a 22k-token reasoning step followed by an 18k-token step.
		const older = toolCall("older-call");
		older.content.unshift({ type: "thinking", thinking: "r".repeat(87_382) });
		const latest = { ...toolCall("latest-call"), usage: usage(44_806, 18_840) };
		latest.content.unshift(
			{ type: "thinking", thinking: "r".repeat(67_448) },
			{ type: "text", text: "t".repeat(1_412) },
		);
		const entries = [
			msg(user("Continue the review")),
			msg(older),
			msg(toolResult("older-call", "small result")),
			msg(latest),
			msg(toolResult("latest-call", "small result")),
		];
		const preparation = prepare(entries, { keepRecentTokens: 20_000 });
		expect(preparation.firstKeptEntryId).toBe(entries[3].id);
		expect(preparation.turnPrefixMessages).toContain(older);
		expect(preparation.recentMessages).toEqual([latest, entries[4].message]);
		expect(tokenizer.countMessages(preparation.recentMessages)).toBeLessThanOrEqual(20_000);
	});

	it("retains the newest oversized tool group without dragging earlier history into the tail", () => {
		const entries = [
			...convo("Old request", "Old answer"),
			msg(toolCall("large-call")),
			msg(toolResult("large-call", "x".repeat(100_000))),
		];
		expect(findCutPoint(entries, tokenizer, 0, entries.length, 20_000).firstKeptEntryIndex).toBe(2);
	});

	it("keeps everything when all messages fit within budget", () => {
		const entries = convo("1", "a", "2", "b");
		expect(findCutPoint(entries, tokenizer, 0, entries.length, 50000).firstKeptEntryIndex).toBe(0);
	});

	it("cuts the large session fixture at a user or assistant message", async () => {
		const entries = await loadLargeSessionEntries();
		const cut = findCutPoint(entries, tokenizer, 0, entries.length, DEFAULT_COMPACTION_SETTINGS.keepRecentTokens);
		const entry = entries[cut.firstKeptEntryIndex] as SessionMessageEntry;
		expect(entry.type).toBe("message");
		expect(["user", "assistant"]).toContain(entry.message.role);
	});
});

describe("buildSessionContext", () => {
	it("loads all messages and infers the model when there is no compaction", () => {
		const loaded = buildSessionContext(convo("1", "a", "2", "b"));
		expect(loaded.messages.length).toBe(4);
		expect(loaded.thinkingLevel).toBe("off");
		expect(loaded.models.default).toBe("anthropic/claude-sonnet-4-5");
	});

	it("replaces history before the latest compaction's kept entry with its summary", () => {
		const [u1, a1] = convo("1", "a");
		const keepFirst = compaction("First summary", u1.id);
		const [u2, b, u3, c] = convo("2", "b", "3", "c");
		// Keeping from the first entry drops nothing but adds the summary.
		expect(buildSessionContext([u1, a1, keepFirst, u2, b]).messages.length).toBe(5);

		const latest = compaction("Second summary", u3.id, {
			snapcompact: { frames: [frame], totalChars: 4, truncatedChars: 0 },
		});
		const loaded = buildSessionContext([u1, a1, keepFirst, u2, b, u3, c, latest, ...convo("4", "d")]);
		expect(loaded.messages.map(m => m.role)).toEqual(["compactionSummary", "user", "assistant", "user", "assistant"]);
		// Snapcompact frames re-attach as summary images.
		expect(loaded.messages[0]).toMatchObject({
			summary: expect.stringContaining("Second summary"),
			images: [frameImage],
		});
	});

	it("transcript option keeps full history with every compaction inline at its position", () => {
		const [u1, a1] = convo("1", "a");
		const compact1 = compaction("First summary", u1.id);
		const u2 = msg(user("2"));
		const compact2 = compaction("Second summary", u2.id, {
			snapcompact: { frames: [frame], totalChars: 4, truncatedChars: 0 },
		});
		const entries = [u1, a1, compact1, u2, compact2, msg(user("3"))];

		// Superseded summaries are elided; only the active compaction keeps its text.
		const transcript = buildSessionContext(entries, undefined, undefined, { transcript: true });
		expect(transcript.messages.map(m => m.role)).toEqual([
			"user",
			"assistant",
			"compactionSummary",
			"user",
			"compactionSummary",
			"user",
		]);
		const first = transcript.messages[2] as { summary: string };
		expect(first.summary).toContain("Superseded compaction summary elided");
		expect(first.summary).not.toContain("First summary");
		expect(transcript.messages[4]).toMatchObject({
			summary: expect.stringContaining("Second summary"),
			images: [frameImage],
		});

		// LLM context is untouched by the option.
		expect(buildSessionContext(entries).messages.map(m => m.role)).toEqual(["compactionSummary", "user", "user"]);
	});

	it("renders a snapcompact frame rescue as one replacement divider", () => {
		const [u1, a1] = convo("1", "a");
		const stale = compaction("Oversized archive", u1.id);
		Object.assign(stale, { method: "snapcompact", tokensBefore: 188_789, tokensAfter: 168_131 });
		const rebuilt = compaction("Rebuilt archive", u1.id);
		Object.assign(rebuilt, { method: "snapcompact", tokensBefore: 188_789, tokensAfter: 163_107 });

		const transcript = buildSessionContext([u1, a1, stale, rebuilt], undefined, undefined, { transcript: true });
		const dividers = transcript.messages.filter(message => message.role === "compactionSummary");
		expect(dividers).toHaveLength(1);
		expect(dividers[0]).toMatchObject({ summary: "Rebuilt archive", tokensBefore: 188_789, tokensAfter: 163_107 });
	});

	it("transcript collapse option elides compacted display history", () => {
		const [u1, a1] = convo("1", "a");
		const compact1 = compaction("First summary", u1.id);
		const u2 = msg(user("2"));
		const entries = [u1, a1, compact1, u2, compaction("Second summary", u2.id), msg(user("3"))];

		const transcript = buildSessionContext(entries, undefined, undefined, {
			transcript: true,
			collapseCompactedHistory: true,
		});
		expect(transcript.messages.map(m => m.role)).toEqual(["user", "compactionSummary", "user"]);
		expect(transcript.messages[1]).toMatchObject({ summary: expect.stringContaining("Second summary") });
		expect(transcript.cacheMissExplainedAt).toEqual([false, false, false]);
	});

	it("keeps kept turns visible when collapsing a remote (OpenAI) compaction", () => {
		const [uOld, uKept, aKept] = [msg(user("old-before-keep")), ...convo("kept-user", "kept-assistant")];
		const enc = { type: "compaction", encrypted_content: "enc" };
		const remote = compaction("Remote summary", uKept.id, {
			openaiRemoteCompaction: {
				provider: "openai",
				replacementHistory: [userItem("preserved"), enc],
				compactionItem: enc,
			},
		});
		const entries = [uOld, uKept, aKept, remote, msg(user("after-compact"))];

		// The provider payload is for LLM replay only; the collapsed display still shows kept rows.
		const transcript = buildSessionContext(entries, undefined, undefined, {
			transcript: true,
			collapseCompactedHistory: true,
		});
		expect(transcript.messages.map(m => m.role)).toEqual(["user", "assistant", "compactionSummary", "user"]);
		const dump = JSON.stringify(transcript.messages);
		for (const text of ["kept-user", "kept-assistant", "after-compact"]) expect(dump).toContain(text);
	});

	it("tracks model and thinking level changes (#849: explicit model_change beats assistant inference)", () => {
		const loaded = buildSessionContext([
			msg(user("1")),
			chain<ModelChangeEntry>({ type: "model_change", model: "openai/gpt-4" }),
			msg(assistant("a")),
			chain<ThinkingLevelChangeEntry>({ type: "thinking_level_change", thinkingLevel: "high" }),
		]);
		expect(loaded.models.default).toBe("openai/gpt-4");
		expect(loaded.thinkingLevel).toBe("high");
	});
});

describe.skipIf(!e2eApiKey("ANTHROPIC_API_KEY"))("LLM summarization", () => {
	it("should produce valid session after compaction", async () => {
		const entries = await loadLargeSessionEntries();
		const loaded = buildSessionContext(entries);
		const result = await compact(prepare(entries, {}), sonnet, e2eApiKey("ANTHROPIC_API_KEY")!);
		const reloaded = buildSessionContext([
			...entries,
			{
				type: "compaction",
				id: "compaction-test-id",
				parentId: entries.at(-1)!.id,
				timestamp: new Date().toISOString(),
				...result,
			},
		]);
		expect(reloaded.messages.length).toBeLessThan(loaded.messages.length);
		expect(reloaded.messages[0]).toMatchObject({
			role: "compactionSummary",
			summary: expect.stringContaining(result.summary),
		});
	}, 60000);
});
