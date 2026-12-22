import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { type HindsightConfig, loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";

import { asGlobalFetch } from "./helpers/fetch-mock";
import { hindsightConfig } from "./helpers/Ucodingagen27";

function retainHarness(
	timestamp: string,
	settings = Settings.isolated(),
	retainTags?: string[],
	config: Partial<HindsightConfig> = {},
) {
	const items: { content: string; timestamp: string; tags?: string[] }[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (_url, init) => {
			const body = JSON.parse(String(init?.body));
			items.push(...body.items);
			return Response.json({});
		}),
	);
	const sessionId = "sess-ts";
	const entries = conversationEntries();
	const state = new HindsightSessionState({
		sessionId,
		client: new HindsightApi({ baseUrl: "http://hindsight.local" }),
		bankId: "personal",
		config: hindsightConfig({
			bankId: "personal",
			scoping: "per-project-tagged",
			conversationTags: loadHindsightConfig(settings).conversationTags,
			...config,
		}),
		retainTags,
		session: {
			sessionId,
			sessionManager: {
				getEntries: () => entries,
				getHeader: () => ({ type: "session", id: sessionId, timestamp, cwd: "/tmp" }),
			},
			getHindsightSessionState: () => state,
		} as object as AgentSession,
		banksSet: new Set(["personal"]),
	});
	return { items, entries, retain: () => state.retainSession(extractMessages(entries)) };
}

function expectSameInstant(actual: unknown, isoUtc: string): void {
	expect(typeof actual).toBe("string");
	expect(String(actual)).not.toBe(isoUtc);
	expect(Date.parse(String(actual))).toBe(Date.parse(isoUtc));
}

const SESSION_START = "2026-08-17T09:00:00.000Z";
const USER_TS = "2026-08-17T10:00:00.000Z";
const ASSISTANT_TS = "2026-08-17T10:00:05.000Z";

function conversationEntries(): SessionEntry[] {
	return [
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: USER_TS,
			message: {
				role: "user",
				content: "i stopped doing that yesterday",
				timestamp: Date.parse(USER_TS),
			},
		},
		{
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: ASSISTANT_TS,
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "internal monologue must not be retained" },
					{ type: "text", text: "got it, that was sunday then" },
					{
						type: "toolCall",
						id: "call-1",
						name: "bash",
						arguments: { command: "echo secret" },
					},
				],
				timestamp: Date.parse(ASSISTANT_TS),
			},
		},
		{
			type: "thinking_level_change",
			id: "tl1",
			parentId: "a1",
			timestamp: "2026-08-17T10:00:06.000Z",
			thinkingLevel: "high",
		},
		{
			type: "message",
			id: "tool-noise",
			parentId: "tl1",
			timestamp: "2026-08-17T10:00:07.000Z",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				content: [{ type: "text", text: "secret tool output" }],
				isError: false,
				timestamp: Date.parse("2026-08-17T10:00:07.000Z"),
			},
		},
	] as SessionEntry[];
}

describe("Hindsight conversation source timestamps", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps user/assistant SessionEntry timestamps and drops thinking/tool entries", () => {
		const extracted = extractMessages(conversationEntries());
		expect(extracted).toEqual([
			{
				role: "user",
				content: "i stopped doing that yesterday",
				timestamp: USER_TS,
			},
			{
				role: "assistant",
				content: "got it, that was sunday then",
				timestamp: ASSISTANT_TS,
			},
		]);
		expect(extracted.some(m => m.content.includes("internal monologue"))).toBe(false);
		expect(extracted.some(m => m.content.includes("secret tool output"))).toBe(false);
	});

	it("uses the same session-start timestamp as the conversation grows", async () => {
		const { entries, items, retain } = retainHarness(SESSION_START);
		await retain();
		const timestamp = "2026-08-21T15:00:00.000Z";
		entries.push({
			type: "message",
			id: "u2",
			parentId: "a1",
			timestamp,
			message: { role: "user", content: "same conversation, later thursday turn", timestamp: Date.parse(timestamp) },
		});
		await retain();
		expect(items).toHaveLength(2);
		for (const item of items) expectSameInstant(item.timestamp, SESSION_START);
		expect(items[0].content).toContain(`[timestamp: ${USER_TS}]`);
		expect(items[0].content).toContain(`[timestamp: ${ASSISTANT_TS}]`);
		expect(items[1].content).toContain("same conversation, later thursday turn");
		expect(items[1].content).not.toMatch(/internal monologue|secret tool output|<memories>/);
	});

	it("dates each last-turn window by its own first message", async () => {
		const { entries, items, retain } = retainHarness(SESSION_START, undefined, undefined, {
			retainMode: "last-turn",
			retainEveryNTurns: 1,
			retainOverlapTurns: 0,
		});
		await retain();
		const resumed = "2026-08-21T15:00:00.000Z";
		entries.push({
			type: "message",
			id: "u2",
			parentId: "a1",
			timestamp: resumed,
			message: { role: "user", content: "resumed four days later", timestamp: Date.parse(resumed) },
		});
		await retain();
		expect(items).toHaveLength(2);
		expectSameInstant(items[0].timestamp, USER_TS);
		expectSameInstant(items[1].timestamp, resumed);
		expect(items[1].content).not.toContain("i stopped doing that yesterday");
	});

	it("falls back to the session start when a last-turn window has no valid message timestamp", async () => {
		const { entries, items, retain } = retainHarness(SESSION_START, undefined, undefined, {
			retainMode: "last-turn",
		});
		entries[0].timestamp = "not-a-date";
		await retain();
		expect(items).toHaveLength(1);
		expectSameInstant(items[0].timestamp, SESSION_START);
	});

	it("falls back to retain time for an invalid session header timestamp", async () => {
		const { items, retain } = retainHarness("not-a-date");
		const before = Date.now();
		await retain();
		expect(items).toHaveLength(1);
		const retainedAt = Date.parse(items[0].timestamp);
		expect(retainedAt).toBeGreaterThanOrEqual(before - 1_000);
		expect(retainedAt).toBeLessThanOrEqual(Date.now());
	});
});

describe("Hindsight conversation tags", () => {
	afterEach(() => vi.restoreAllMocks());

	it("trims and deduplicates configured tags against project and conversation tags", async () => {
		const settings = Settings.isolated({
			"hindsight.conversationTags": [" source:chat", "harness:omp ", " project:pi ", "source:chat"],
		});
		const { items, retain } = retainHarness(SESSION_START, settings, ["project:pi"]);
		await retain();
		expect(items[0].tags).toEqual(["project:pi", "source:chat", "harness:omp"]);
	});

	it("preserves the original tags when no conversation tags are configured", async () => {
		const { items, retain } = retainHarness(SESSION_START, Settings.isolated(), ["project:pi"]);
		await retain();
		expect(items[0].tags).toEqual(["project:pi"]);
	});

	it("uses configured tags without a project tag and skips invalid entries", async () => {
		const settings = Settings.isolated({ "hindsight.conversationTags": ["harness:omp", 42, " "] });
		const { items, retain } = retainHarness(SESSION_START, settings);
		await retain();
		expect(items[0].tags).toEqual(["harness:omp"]);
	});
});
