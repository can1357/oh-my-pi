import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { mergeSessionRanking } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-selector";
import { rankSessionSearchMatches } from "./helpers/session-selector";
import { listSessions, type SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getHistoryDbPath, getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";

function makeSession(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path: `${id}.jsonl`,
		id,
		cwd: "/repo",
		created: new Date(0),
		modified: new Date(0),
		messageCount: 1,
		size: 100,
		firstMessage: "",
		allMessagesText: "",
		...overrides,
	};
}

const ids = (sessions: SessionInfo[]): string[] => sessions.map(s => s.id);
const updatedAt = "2026-06-27T00:00:00.000Z";
const jsonl = (...entries: object[]): string => [...entries.map(entry => JSON.stringify(entry)), ""].join("\n");

describe("slotted session headers", () => {
	it("lists and ranks sessions whose mutable title slot is the first JSONL entry", async () => {
		const storage = new MemorySessionStorage();
		storage.writeTextSync(
			"/sessions/project/slotted.jsonl",
			jsonl(
				{ type: "title", v: 1, title: "Slot Title", updatedAt },
				{ type: "session", id: "header-id", cwd: "/repo", title: "Stale Header Title", timestamp: updatedAt },
				{ type: "message", message: { role: "user", content: "first prompt" } },
			),
		);
		const sessions = await listSessions("/sessions/project", storage);
		expect(sessions.map(({ id, cwd, title }) => ({ id, cwd, title }))).toEqual([
			{ id: "header-id", cwd: "/repo", title: "Slot Title" },
		]);
		expect(ids(rankSessionSearchMatches(sessions, "slot"))).toEqual(["header-id"]);
	});

	it("cleans history rows for archived slotted sessions by reading the header after the title slot", async () => {
		using tempDir = TempDir.createSync("@test-slotted-archive-");
		const root = tempDir.path();
		await Bun.write(
			path.join(root, "archive", "sessions", "project", "legacy-name.jsonl.gz"),
			gzipSync(
				jsonl(
					{ type: "title", v: 1, title: "Archived Slot Title", updatedAt },
					{ type: "session", version: 3, id: "archive-header-id", timestamp: updatedAt, cwd: "/repo" },
				),
			),
		);
		const db = new Database(getHistoryDbPath(root));
		db.run("CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, prompt TEXT NOT NULL, session_id TEXT)");
		db.run("INSERT INTO history (prompt, session_id) VALUES ('old prompt', 'archive-header-id')");
		db.close();

		const result = await runGcCommand({
			flags: {
				agentDir: root,
				archive: true,
				coldArchiveAfterDays: 30,
				retainNewestGlobal: 0,
				retainNewestPerCwd: 0,
				apply: true,
			},
		});

		expect(result.archive?.historyRowsDeleted).toBe(1);
		const check = new Database(getHistoryDbPath(root));
		expect(check.prepare("SELECT session_id FROM history").all()).toEqual([]);
		check.close();
		expect(await Bun.file(path.join(getSessionsDir(root), "project", "legacy-name.jsonl")).exists()).toBe(false);
	});
});

// #16502: a session started with `/skill:<name>` previewed its second prompt or "(no messages)".
describe("skill-started session previews", () => {
	const skillPrompt = (attribution: string, args: string | undefined, content = "Internal skill instructions") => ({
		type: "custom_message",
		customType: "skill-prompt",
		attribution,
		content,
		details: { name: "model-selection", args, path: "/skills/model-selection" },
	});
	const header = { type: "session", id: "skill", cwd: "/repo", timestamp: updatedAt };

	it.each([
		["a user-invoked skill", skillPrompt("user", "compare haiku"), "/skill:model-selection compare haiku"],
		["not an agent-injected skill", skillPrompt("agent", "not user input"), "second prompt"],
	])("previews %s, never its expanded body", async (_label, entry, expected) => {
		const storage = new MemorySessionStorage();
		storage.writeTextSync(
			"/sessions/skill/skill.jsonl",
			jsonl(
				header,
				entry,
				{ type: "message", message: { role: "assistant", content: "Done" } },
				{ type: "message", message: { role: "user", content: "second prompt" } },
			),
		);
		const [session] = await listSessions("/sessions/skill", storage);
		expect(session?.firstMessage).toBe(expected);
		expect(session?.allMessagesText).not.toContain("Internal skill instructions");
	});

	it("previews a skill whose expanded body runs past the scanned prefix", async () => {
		const storage = new MemorySessionStorage();
		storage.writeTextSync(
			"/sessions/long-skill/skill.jsonl",
			jsonl(header, skillPrompt("user", undefined, "Expanded skill body ".repeat(400)), {
				type: "message",
				message: { role: "assistant", content: "Done" },
			}),
		);
		const sessions = await listSessions("/sessions/long-skill", storage);
		expect(sessions[0]?.firstMessage).toBe("/skill:model-selection");
		expect(ids(rankSessionSearchMatches(sessions, "/skill:model-selection"))).toEqual(["skill"]);
	});
});

describe("rankSessionSearchMatches", () => {
	const day = (date: number, hour = 0): Date => new Date(Date.UTC(2024, 0, date, hour));

	it.each<{ name: string; query: string; sessions: SessionInfo[]; expected: string[] }>([
		{
			name: "keeps literal matches recency-first instead of overvaluing earlier word position",
			query: "resize",
			sessions: [
				makeSession("old-prefix", {
					title: "Resize Buffer Issue",
					firstMessage: "why doesnt resize properly clean the scrollback buffer",
					modified: day(1),
				}),
				makeSession("old-controls", {
					title: "Resize Controls",
					firstMessage: "can you make width height resize always clean reset",
					modified: day(1, 1),
				}),
				makeSession("recent-window", {
					title: "Window Resize Issues",
					firstMessage: "when i resize the window rapidly i end up with this",
					modified: day(3),
				}),
			],
			expected: ["recent-window", "old-controls", "old-prefix"],
		},
		{
			name: "keeps literal substring matches ahead of pure fuzzy matches",
			query: "rb",
			sessions: [
				makeSession("fuzzy-recent", { title: "Render Buffer", modified: day(3) }),
				makeSession("literal-old", { title: "RB Notes", modified: day(1) }),
			],
			expected: ["literal-old", "fuzzy-recent"],
		},
		{
			name: "filters low-quality pure fuzzy matches while keeping exact matches",
			query: "mn",
			sessions: [makeSession("exact", { title: "MN Discussion" }), makeSession("low", { title: "Random Notes" })],
			expected: ["exact"],
		},
	])("$name", ({ sessions, query, expected }) => {
		expect(ids(rankSessionSearchMatches(sessions, query))).toEqual(expected);
	});

	it("returns all sessions unchanged for an empty query", () => {
		const sessions = [makeSession("a"), makeSession("b")];
		expect(rankSessionSearchMatches(sessions, "   ")).toBe(sessions);
	});
});

describe("mergeSessionRanking", () => {
	// [name, resumable list, ranked metadata matches, prompt-history matches best→worst, expected]
	it.each<[string, string[], string[], string[], string[]]>([
		[
			"leads with history matches by history rank, then metadata-only",
			["a", "b", "c", "d", "e"],
			["a", "b", "c"],
			["c", "a", "e"],
			["c", "a", "e", "b"],
		],
		["surfaces purely history-matched sessions", ["a", "b", "c"], [], ["c", "a"], ["c", "a"]],
		["ignores history matches absent from the list", ["a"], ["a"], ["a", "z"], ["a"]],
		["returns the fuzzy result unchanged without history", ["a", "b"], ["b", "a"], [], ["b", "a"]],
	])("%s", (_name, all, fuzzy, history, expected) => {
		const sessions = all.map(id => makeSession(id));
		const fuzzySessions = fuzzy.map(id => sessions.find(s => s.id === id)!);
		expect(ids(mergeSessionRanking(sessions, fuzzySessions, history))).toEqual(expected);
	});
});
