import { afterEach, describe, expect, it, vi } from "bun:test";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { extractMessages } from "@oh-my-pi/pi-coding-agent/hindsight/transcript";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { TempDir } from "@oh-my-pi/pi-utils";

import { asGlobalFetch } from "./helpers/fetch-mock";
import { hindsightConfig } from "./helpers/Ucodingagen27";

function retainHarness(timestamp: string) {
	const temp = TempDir.createSync("@hindsight-timestamps-");
	tempDirs.push(temp);
	const items: { content: string; timestamp: string }[] = [];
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
		agentDir: temp.path(),
		sessionId,
		client: new HindsightApi({ baseUrl: "http://hindsight.local" }),
		bankId: "personal",
		config: hindsightConfig({ bankId: "personal", scoping: "per-project-tagged" }),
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
	return {
		items,
		entries,
		async retain() {
			await state.retainSession(extractMessages(entries));
			await state.flushRetainQueue();
		},
	};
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

const tempDirs: TempDir[] = [];

describe("Hindsight conversation source timestamps", () => {
	afterEach(async () => {
		vi.restoreAllMocks();
		await Promise.all(tempDirs.splice(0).map(dir => dir.remove()));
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
