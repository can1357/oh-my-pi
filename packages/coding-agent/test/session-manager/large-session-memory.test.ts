import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { listSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import * as snapcompact from "@oh-my-pi/snapcompact";

class CountingMemorySessionStorage extends MemorySessionStorage {
	writeTextSyncCalls = 0;
	override writeTextSync(filePath: string, content: string): void {
		this.writeTextSyncCalls++;
		super.writeTextSync(filePath, content);
	}
}

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const assistant = (text: string) => ({
	role: "assistant" as const,
	content: [{ type: "text" as const, text }],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop" as const,
	timestamp: 2,
});
const jsonl = (entries: object[]) => entries.map(e => `${JSON.stringify(e)}\n`).join("");
const ts = (s: number) => `2026-01-01T00:00:0${s}.000Z`;
const compaction = (id: string, parentId: string, summary: string, extra: object = {}) => ({
	type: "compaction",
	id,
	parentId,
	timestamp: ts(2),
	summary,
	firstKeptEntryId: parentId,
	tokensBefore: 1000,
	...extra,
});

function memorySession() {
	const storage = new CountingMemorySessionStorage();
	const session = SessionManager.create("/work", "/sessions", storage);
	const rootId = session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	session.appendMessage(assistant("hi"));
	return { storage, session, rootId };
}

describe("large session memory guards", () => {
	let tempDir: string | undefined;
	afterEach(() => {
		if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	});

	it("does not rewrite an already-current session during sync flush", () => {
		const { storage, session } = memorySession();
		storage.writeTextSyncCalls = 0;
		session.flushSync();
		expect(storage.writeTextSyncCalls).toBe(0);
	});

	it("elides superseded compactions only in the forward transcript", async () => {
		const { storage, session, rootId } = memorySession();
		const firstSummary = `first-${"x".repeat(4096)}`;
		const secondSummary = `second-${"y".repeat(4096)}`;
		const archivedFrame = btoa("archived frame");
		const replacementHistory = [
			{ type: "message", role: "user", content: [{ type: "input_text", text: "Preserved user" }] },
		];
		const firstPreserve = {
			openaiRemoteCompaction: { provider: "openai", replacementHistory },
			[snapcompact.PRESERVE_KEY]: {
				frames: [{ data: archivedFrame, mimeType: "image/png", cols: 10, rows: 10, chars: 14 }],
				totalChars: 14,
				truncatedChars: 0,
				textHead: "archived",
				textTail: "frame",
			},
		};
		const firstId = session.appendCompaction(firstSummary, undefined, rootId, 1000, { preserveData: firstPreserve });
		const rewindId = session.appendMessage({ role: "user", content: "between compactions", timestamp: 3 });
		session.appendCompaction(secondSummary, undefined, rewindId, 2000);
		await session.flush();

		expect(session.getEntry(firstId)).toMatchObject({ summary: firstSummary, preserveData: firstPreserve });
		const superseded = session
			.buildSessionContext({ transcript: true })
			.messages.find(m => m.role === "compactionSummary");
		if (superseded?.role !== "compactionSummary") throw new Error("Expected superseded transcript compaction");
		expect(superseded.summary).toContain("Superseded compaction");
		expect((superseded.blocks ?? []).some(block => block.type === "image")).toBeFalse();

		session.branch(rewindId);
		const rewound = session.buildSessionContext().messages[0];
		if (rewound?.role !== "compactionSummary") throw new Error("Expected rewound compaction summary");
		expect(rewound.summary).toBe(firstSummary);
		expect(rewound.providerPayload).toEqual({
			type: "openaiResponsesHistory",
			provider: "openai",
			items: replacementHistory,
		});
		expect(rewound.blocks?.find(block => block.type === "image")).toMatchObject({ data: archivedFrame });

		const persisted = await storage.readText(session.getSessionFile()!);
		for (const s of [firstSummary, archivedFrame, secondSummary]) expect(persisted).toContain(s);
	});

	it("preserves sibling-branch compactions when a newer compaction lands on another branch", () => {
		const { session, rootId } = memorySession();
		const summaryA = `branch-a-${"x".repeat(1024)}`;
		const preserveA = { openaiRemoteCompaction: { provider: "anthropic", replacementHistory: [] } };
		const idA = session.appendCompaction(summaryA, undefined, rootId, 1000, { preserveData: preserveA });
		session.branch(rootId);
		session.appendMessage(assistant("branch B reply"));
		const summaryB = `branch-b-${"y".repeat(1024)}`;
		session.appendCompaction(summaryB, undefined, rootId, 1000);

		expect(session.getEntry(idA)).toMatchObject({ summary: summaryA, preserveData: preserveA });
		expect(session.getEntries().filter(e => e.type === "compaction" && e.summary === summaryB)).toHaveLength(1);
	});

	it("streams large session files without discarding historical or sibling-branch compactions", async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-large-session-"));
		const file = path.join(tempDir, "large.jsonl");
		const summaries = {
			ca: "branch-a",
			cb1: `old-${"x".repeat(5 * 1024 * 1024)}`,
			cb2: `latest-${"y".repeat(5 * 1024 * 1024)}`,
		};
		const preserveA = { openaiRemoteCompaction: { provider: "anthropic", replacementHistory: [] } };
		fs.writeFileSync(
			file,
			jsonl([
				{ type: "session", version: 3, id: "sess", timestamp: ts(0), cwd: tempDir },
				{
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: ts(1),
					message: { role: "user", content: "hi", timestamp: 1 },
				},
				compaction("ca", "u1", summaries.ca, { preserveData: preserveA }),
				compaction("cb1", "u1", summaries.cb1, { preserveData: { stale: true } }),
				{ type: "message", id: "a1", parentId: "cb1", timestamp: ts(3), message: assistant("hello") },
				compaction("cb2", "a1", summaries.cb2),
			]),
		);

		const compactions = (await loadEntriesFromFile(file)).filter(e => e.type === "compaction");
		expect(
			compactions.map(c => [c.id, c.summary === summaries[c.id as keyof typeof summaries], c.preserveData]),
		).toEqual([
			["ca", true, preserveA],
			["cb1", true, { stale: true }],
			["cb2", true, undefined],
		]);
	});

	it("uses developer prefix text when a fork has no early user message", async () => {
		const storage = new MemorySessionStorage();
		storage.writeTextSync(
			"/sessions/project/fork.jsonl",
			jsonl([
				{ type: "session", version: 3, id: "fork", timestamp: ts(0), cwd: "/work" },
				{
					type: "message",
					id: "d1",
					parentId: null,
					timestamp: ts(1),
					message: { role: "developer", content: "Plan fork context", timestamp: 1 },
				},
			]),
		);
		const sessions = await listSessions("/sessions/project", storage);
		expect(sessions.map(s => s.firstMessage)).toEqual(["Plan fork context"]);
	});
});
