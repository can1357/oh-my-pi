import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { loadSessionTranscriptReadOnly } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { attachRpcTranscriptEntryIds, pageRpcMessages } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-messages";
import { loadRpcTranscript, type RpcTranscriptSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-transcript";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const header = (id: string, timestamp: string, extra: Record<string, unknown> = {}) => ({
	type: "session",
	version: 3,
	id,
	timestamp,
	cwd: "/tmp",
	...extra,
});

function messageEntry(
	id: string,
	parentId: string | null,
	timestamp: string,
	message: AgentMessage,
): Record<string, unknown> {
	return { type: "message", id, parentId, timestamp, message };
}

const user = (text: string, timestamp: number): AgentMessage => ({ role: "user", content: text, timestamp });
const toolResult = (timestamp: number): AgentMessage => ({
	role: "toolResult",
	toolCallId: "call-1",
	toolName: "bash",
	content: [{ type: "text", text: "ok" }],
	details: { command: "echo hi" },
	isError: false,
	timestamp,
});

/** Writes one JSON line per value to `name` in `dir` and returns its path. */
async function writeSession(dir: TempDir, name: string, values: unknown[]): Promise<string> {
	const file = path.join(dir.path(), name);
	await Bun.write(file, values.map(value => JSON.stringify(value)).join("\n") + "\n");
	return file;
}

/** A live-session double for the disk-resolution tests; the live path is never taken. */
function fakeSession(dir: TempDir): RpcTranscriptSession {
	return {
		sessionManager: {
			getSessionId: () => "some-current-session",
			getLeafId: () => null,
			getCwd: () => dir.path(),
			getSessionDir: () => dir.path(),
		},
		buildTranscriptSessionContext: () => ({ messages: [], models: {}, injectedTtsrRules: [], mode: "none" }),
	};
}

/** The persisted entry id `attachRpcTranscriptEntryIds` added to a message. */
function entryIdOf(message: AgentMessage): string {
	if (!("entryId" in message) || typeof message.entryId !== "string") throw new Error("expected a transcript entryId");
	return message.entryId;
}

describe("read-only session transcript", () => {
	let dir: TempDir;

	beforeEach(() => {
		dir = TempDir.createSync("@omp-rpc-transcript-");
	});
	afterEach(() => {
		dir.removeSync();
	});

	it("replays every message with its persisted entry id, tool results included", async () => {
		const file = await writeSession(dir, "session.jsonl", [
			header("session", "2026-01-01T00:00:00.000Z"),
			messageEntry("u1", null, "2026-01-01T00:00:01.000Z", user("hello", 1000)),
			messageEntry("t1", "u1", "2026-01-01T00:00:02.000Z", toolResult(2000)),
			messageEntry("u2", "t1", "2026-01-01T00:00:03.000Z", user("again", 3000)),
		]);

		const { messages, entryIds, leafId } = await loadSessionTranscriptReadOnly(file);

		expect(leafId).toBe("u2");
		expect(messages.map(m => m.role)).toEqual(["user", "toolResult", "user"]);
		expect(entryIds).toEqual(["u1", "t1", "u2"]);
		const result = messages[1];
		expect(result.role).toBe("toolResult");
		if (result.role === "toolResult") expect(result.details).toEqual({ command: "echo hi" });
	});

	it("follows the continuation chain to the newest copy of a conversation", async () => {
		const agentDir = TempDir.createSync("@omp-rpc-transcript-agent-");
		setAgentDir(agentDir.join("agent"));
		try {
			await writeSession(dir, "orig.jsonl", [
				header("orig", "2026-01-01T00:00:00.000Z"),
				messageEntry("e1", null, "2026-01-01T00:00:01.000Z", user("before", 1000)),
			]);
			// A continuation file republishes the whole transcript under a new id.
			await writeSession(dir, "2026-01-02T00-00-00-000Z_cont.jsonl", [
				header("cont", "2026-01-02T00:00:00.000Z", { continuationOf: "orig" }),
				messageEntry("e1", null, "2026-01-01T00:00:01.000Z", user("before", 1000)),
				messageEntry("e2", "e1", "2026-01-02T00:00:01.000Z", user("continued turn", 2000)),
			]);

			const snapshot = await loadRpcTranscript(fakeSession(dir), { sessionId: "orig" });
			expect(snapshot).toBeDefined();
			// The named conversation moved into the continuation copy.
			expect(snapshot!.sessionId).toBe("cont");
			expect(snapshot!.messages.map(m => m.role)).toEqual(["user", "user"]);
			const second = snapshot!.messages[1];
			expect(second.role).toBe("user");
			if (second.role === "user") expect(second.content).toBe("continued turn");
			expect(snapshot!.entryIds).toEqual(["e1", "e2"]);
		} finally {
			agentDir.removeSync();
			__resetDirsFromEnvForTests();
		}
	});

	it("returns undefined for an unknown session id", async () => {
		const agentDir = TempDir.createSync("@omp-rpc-transcript-agent-");
		setAgentDir(agentDir.join("agent"));
		try {
			await expect(loadRpcTranscript(fakeSession(dir), { sessionId: "no-such-session" })).resolves.toBeUndefined();
		} finally {
			agentDir.removeSync();
			__resetDirsFromEnvForTests();
		}
	});
});

describe("RPC transcript pagination", () => {
	function transcriptMessage(index: number): AgentMessage {
		return { role: "user", content: `turn-${index}`, timestamp: index };
	}

	it("pages a large transcript losslessly with entry ids intact and stable totals", () => {
		const messages = Array.from({ length: 300 }, (_, index) => transcriptMessage(index));
		const entryIds = messages.map((_, index) => `entry-${index}`);
		const withIds = attachRpcTranscriptEntryIds(messages, entryIds);
		expect(withIds.map(entryIdOf)).toEqual(entryIds);

		const snapshot = { sessionId: "session-1", leafId: "leaf-1", messageCount: withIds.length };
		const reconstructed: AgentMessage[] = [];
		let cursor: string | undefined;
		let pages = 0;
		do {
			const page = pageRpcMessages(withIds, snapshot, { cursor, limit: 256 });
			reconstructed.push(...page.messages);
			expect(page.totalMessages).toBe(300);
			cursor = page.nextCursor;
			pages++;
		} while (cursor);

		expect(pages).toBe(2);
		expect(reconstructed).toEqual(withIds);
		// Entry ids survive paging.
		expect(reconstructed.map(entryIdOf)).toEqual(entryIds);
	});

	it("returns exactly one message per page at the limit-1 boundary", () => {
		const messages = Array.from({ length: 5 }, (_, index) => transcriptMessage(index));
		const withIds = attachRpcTranscriptEntryIds(
			messages,
			messages.map((_, index) => `entry-${index}`),
		);
		const snapshot = { sessionId: "s", leafId: "l", messageCount: withIds.length };

		const first = pageRpcMessages(withIds, snapshot, { limit: 1 });
		expect(first.messages).toHaveLength(1);
		expect(first.nextCursor).toBeDefined();
		// Walk the rest; the last page carries no cursor.
		let cursor = first.nextCursor;
		let total = 1;
		while (cursor) {
			const page = pageRpcMessages(withIds, snapshot, { cursor, limit: 1 });
			expect(page.messages).toHaveLength(1);
			total += page.messages.length;
			cursor = page.nextCursor;
		}
		expect(total).toBe(5);
	});

	it("throws when entry ids and messages do not line up", () => {
		expect(() => attachRpcTranscriptEntryIds([transcriptMessage(0)], [])).toThrow(
			"RPC transcript entry ids do not match messages",
		);
	});
});
