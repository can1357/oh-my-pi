import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getRecentRequests, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import * as parser from "@oh-my-pi/omp-stats/parser";
import { getOverallStats } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-fork-dedup-");

const TS = "2026-06-24T10:00:00.000Z";
const LATER_TS = "2026-06-24T10:05:00.000Z";
const COST = { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 };
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

const user = (id: string, timestamp: string, content: string) => ({
	type: "message",
	id,
	parentId: null,
	timestamp,
	message: { role: "user", content },
});

/** A $0.003 request of 100 input and 50 output tokens. */
const assistant = (id: string, parentId: string, timestamp: string, content: unknown[] = []) => ({
	type: "message",
	id,
	parentId,
	timestamp,
	message: {
		role: "assistant",
		content: [{ type: "text", text: "ok" }, ...content],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-5.4",
		responseId: `resp-${id}`,
		usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: COST },
		stopReason: "stop",
		timestamp: Date.parse(timestamp),
		duration: 10,
		ttft: 5,
	},
});

const USER = user("user01ab", TS, "hello");
const ASSISTANT = assistant("asst01ab", "user01ab", TS);
/** The request with a call to `read`, and that call's approval. */
const CALLING = assistant("asst01ab", "user01ab", TS, [
	{ type: "toolCall", id: "call01ab", name: "read", arguments: { path: "a.ts" } },
]);
const APPROVAL = {
	type: "custom",
	id: "appr01ab",
	parentId: "asst01ab",
	timestamp: TS,
	customType: "tool_approval_requested",
	data: { toolCallId: "call01ab", toolName: "read", requestedAt: TS },
};
/** `forkFrom` with `resetInheritedCost` (a `/tan` clone) zeroes the copy's cost. */
const ZEROED = { ...CALLING, message: { ...CALLING.message, usage: { ...CALLING.message.usage, cost: ZERO_COST } } };
const OWN = (parentId: string) => assistant("asst02cd", parentId, LATER_TS);

async function writeSessionFile(
	fileName: string,
	header: { id: string; parentSession?: string; inheritedThroughEntryId?: string },
	entries: unknown[],
): Promise<string> {
	const sessionFile = path.join(getSessionsDir(), "--tmp--fork-dedup", fileName);
	const timestamp = new Date().toISOString();
	// `SessionManager` leads every transcript with a title slot, ahead of the header.
	const lines = [
		{ type: "title", v: 1, title: "", updatedAt: timestamp, pad: "" },
		{ type: "session", version: 3, timestamp, cwd: "/tmp/project", ...header },
		...entries,
	];
	await Bun.write(sessionFile, `${lines.map(entry => JSON.stringify(entry)).join("\n")}\n`);
	return sessionFile;
}

const writeParent = (entries: unknown[] = [USER, ASSISTANT]) =>
	writeSessionFile("01_parent.jsonl", { id: "parent00" }, entries);
const writeFork = (header: { parentSession?: string; inheritedThroughEntryId?: string }, entries: unknown[]) =>
	writeSessionFile("02_fork.jsonl", { id: "fork0000", ...header }, entries);

/**
 * Writes a fork's session file born after its parent's, as a real fork always is. A full stats
 * sync ingests transcripts in creation order (birth time, `orderForIngest`), so the fork follows
 * its parent and the parent keeps the entries the fork copied. A filesystem that stamps files
 * from the kernel's coarse clock (ext4) gives two files written back to back one birth time, and
 * their order then falls to the order the directory lists them in, which ext4 takes from a hash
 * of their names. So the fork is written again until it is born after its parent.
 */
async function writeForkBornAfter(parentFile: string, entries: unknown[]): Promise<string> {
	const born = async (file: string) => {
		const stat = await fs.stat(file);
		return stat.birthtimeMs || stat.ctimeMs;
	};
	const parentBorn = await born(parentFile);
	const deadline = Date.now() + 5_000;
	for (let attempt = 0; ; attempt++) {
		// A fresh name per attempt: Windows keeps a deleted name's first creation time when the
		// name is re-created within ~15 s (NTFS file tunneling), so rewriting the same path can
		// never move the fork's birth time past its parent's there.
		const forkFile =
			attempt === 0
				? await writeFork({ parentSession: parentFile }, entries)
				: await writeSessionFile(
						`02_fork-${attempt}.jsonl`,
						{ id: "fork0000", parentSession: parentFile },
						entries,
					);
		if ((await born(forkFile)) > parentBorn) return forkFile;
		if (Date.now() > deadline) throw new Error("the fork's session file is never born after its parent's");
		await fs.rm(forkFile);
		// The file clock moves by a kernel tick (1 to 10 ms); no fake timer moves it.
		await Bun.sleep(1);
	}
}

/**
 * Writes a parent and its reset fork that copied the parent's prompt, its call to `read` and, with
 * `approval`, that call's approval, then leaves the state an older build left when the fork synced
 * first: the fork owns the copied rows at its zeroed cost, both cursors are current, and the
 * upgrade's one-shot has not run. The database is closed, as before an upgrade.
 */
async function writeStaleResetFork(approval: boolean): Promise<{ parentFile: string; forkFile: string }> {
	const tail = approval ? [APPROVAL] : [];
	const parentFile = await writeParent([USER, CALLING, ...tail]);
	const lastCopy = approval ? "appr01ab" : "asst01ab";
	const forkFile = await writeFork({ parentSession: "parent00", inheritedThroughEntryId: lastCopy }, [
		USER,
		ZEROED,
		...tail,
		OWN(lastCopy),
	]);
	await syncAllSessions({ workers: 1, files: [parentFile, forkFile] });

	const db = await initDb();
	db.query(
		"UPDATE messages SET session_file = ?, cost_input = 0, cost_output = 0, cost_total = 0 WHERE entry_id = ?",
	).run(forkFile, "asst01ab");
	db.query("UPDATE user_messages SET session_file = ? WHERE entry_id = ?").run(forkFile, "user01ab");
	db.query("UPDATE tool_calls SET session_file = ? WHERE tool_call_id = ?").run(forkFile, "call01ab");
	db.query("UPDATE tool_approvals SET session_file = ? WHERE tool_call_id = ?").run(forkFile, "call01ab");
	db.query("DELETE FROM meta WHERE key = ?").run("inherited_prefix_replay_v1");
	expect(getOverallStats().totalCost).toBeCloseTo(0.003, 8);
	closeDb();
	return { parentFile, forkFile };
}

const requestOwner = (entryId: string) => getRecentRequests(10).find(r => r.entryId === entryId)?.sessionFile;

/** The session files holding the copied prompt, tool call and approval rows. */
async function copiedRowOwners() {
	const db = await initDb();
	const owners = (sql: string, id: string) =>
		db
			.query<{ session_file: string }, [string]>(sql)
			.all(id)
			.map(row => row.session_file);
	return {
		prompt: owners("SELECT session_file FROM user_messages WHERE entry_id = ?", "user01ab"),
		call: owners("SELECT session_file FROM tool_calls WHERE tool_call_id = ?", "call01ab"),
		approval: owners("SELECT session_file FROM tool_approvals WHERE tool_call_id = ?", "call01ab"),
	};
}

/** Expect the copied request with the parent, the fork's own request with the fork, and each billed once. */
function expectSplitOwnership(parentFile: string, forkFile: string): void {
	expect(requestOwner("asst01ab")).toBe(parentFile);
	expect(requestOwner("asst02cd")).toBe(forkFile);
	expect(getOverallStats()).toMatchObject({ totalRequests: 2, totalCost: expect.closeTo(0.006, 8) });
}

const replayMarker = (db: Database) =>
	db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'inherited_prefix_replay_v1'").get()?.value;

describe("stats sync deduplicates forked-session entries", () => {
	it("keeps each request attributed to its original transcript when the fork finishes parsing first", async () => {
		const parentFile = await writeParent();
		// Fork copies deep-copy the parent's entries with `parentSession` in the header; keying uniqueness on
		// (session_file, entry_id) let both files contribute the same provider request to every aggregate.
		const forkFile = await writeForkBornAfter(parentFile, [USER, ASSISTANT]);
		const parse = parser.parseSessionFile;
		const forkParsed = parse(forkFile);
		const observer = spyOn(parser, "parseSessionFile").mockImplementation(async (file, offset, state, replay) => {
			if (file === forkFile) return forkParsed;
			// Finish the real fork read before allowing its parent's read to start.
			await forkParsed;
			return parse(file, offset, state, replay);
		});
		try {
			await syncAllSessions({ workers: 1 });
		} finally {
			observer.mockRestore();
		}

		expect(
			getRecentRequests(10)
				.filter(r => r.entryId === "asst01ab")
				.map(r => r.sessionFile),
		).toEqual([parentFile]);
		expect(getOverallStats()).toMatchObject({
			totalRequests: 1,
			totalInputTokens: 100,
			totalOutputTokens: 50,
			totalCost: expect.closeTo(0.003, 8),
		});
	});

	it("admits new entries appended in the forked session", async () => {
		const parentFile = await writeParent();
		await writeFork({ parentSession: parentFile }, [
			USER,
			ASSISTANT,
			user("user02cd", LATER_TS, "follow-up"),
			assistant("asst02cd", "user02cd", LATER_TS),
		]);
		await syncAllSessions({ workers: 1 });

		expect(getOverallStats()).toMatchObject({
			totalRequests: 2,
			totalInputTokens: 200,
			totalOutputTokens: 100,
			totalCost: expect.closeTo(0.006, 8),
		});
	});

	it("collapses pre-existing duplicate rows on init (one-shot migration)", async () => {
		await initDb();
		closeDb();
		// Clear the fork-dedupe sentinel, then plant messages and user_messages rows that share
		// (entry_id, timestamp) under different session files: the shape `SessionManager.fork()` leaves behind.
		const database = new Database(getStatsDbPath());
		database.prepare("DELETE FROM meta WHERE key = ?").run("fork_dedupe_v1");
		const ts = Date.now();
		for (const file of ["/tmp/parent.jsonl", "/tmp/fork.jsonl"]) {
			database
				.prepare(`
					INSERT INTO messages (
						session_file, entry_id, folder, model, provider, api, timestamp, duration, ttft, stop_reason,
						input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, premium_requests,
						cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total, agent_type
					) VALUES (?, 'asst01ab', '/tmp/fork-dedup/project', 'gpt-5.4', 'openai', 'openai-responses', ?, 10, 5,
						'stop', 100, 50, 0, 0, 150, 0, 0.001, 0.002, 0, 0, 0.003, 'main')
				`)
				.run(file, ts);
			database
				.prepare(`
					INSERT INTO user_messages (
						session_file, entry_id, folder, timestamp, model, provider,
						chars, words, yelling, profanity, anguish, negation, repetition, blame
					) VALUES (?, 'user01ab', '/tmp/fork-dedup/project', ?, 'gpt-5.4', 'openai', 5, 1, 0, 0, 0, 0, 0, 0)
				`)
				.run(file, ts);
		}
		database.close();

		await initDb();
		expect(
			getRecentRequests(10)
				.filter(r => r.entryId === "asst01ab")
				.map(r => r.sessionFile),
		).toEqual(["/tmp/parent.jsonl"]);
		expect(getOverallStats()).toMatchObject({ totalRequests: 1, totalCost: expect.closeTo(0.003, 8) });
		// The migration is idempotent: re-running init must not delete the surviving row.
		closeDb();
		await initDb();
		expect(getOverallStats().totalRequests).toBe(1);
	});

	it("still upserts premium_requests for re-syncs of the same session file", async () => {
		await initDb();
		const stat: MessageStats = {
			sessionFile: "/tmp/session-a.jsonl",
			entryId: "asst01ab",
			folder: "/tmp/fork-dedup",
			model: "gpt-5.4",
			provider: "openai",
			api: "openai-responses",
			timestamp: Date.now(),
			duration: 10,
			ttft: 5,
			stopReason: "stop",
			errorMessage: null,
			usage: {
				input: 100,
				output: 50,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 150,
				premiumRequests: 0,
				cost: COST,
			},
			agentType: "main",
		};
		insertMessageStats([stat]);
		insertMessageStats([{ ...stat, usage: { ...stat.usage, premiumRequests: 1 } }]);

		expect(
			getRecentRequests(10)
				.filter(r => r.entryId === "asst01ab")
				.map(r => r.usage.premiumRequests),
		).toEqual([1]);
	});

	it.each([
		{ name: "its header's inherited-prefix marker", boundary: null },
		// Written before `inheritedThroughEntryId`: no header marker, only a boundary entry after the copies.
		{ name: "a legacy /tan clone's fork boundary", boundary: "fork0000" },
		// An ordinary fork of such a clone keeps the clone's boundary and id under its own header.
		{ name: "the fork boundary of a file derived from a legacy /tan clone", boundary: "tanclone" },
	])("leaves a reset fork's copies to the parent, even when the fork syncs first, by $name", async ({ boundary }) => {
		const parentFile = await writeParent([USER, CALLING, APPROVAL]);
		const forkFile = boundary
			? await writeFork({ parentSession: parentFile }, [
					USER,
					ZEROED,
					APPROVAL,
					{
						type: "custom",
						id: "bound001",
						parentId: "appr01ab",
						timestamp: TS,
						customType: "tan-fork-boundary",
						data: boundary,
					},
					OWN("bound001"),
				])
			: await writeFork({ parentSession: parentFile, inheritedThroughEntryId: "appr01ab" }, [
					USER,
					ZEROED,
					APPROVAL,
					OWN("appr01ab"),
				]);

		// The fork lands first, as a from-scratch sync of a fork newer than an idle parent does.
		await syncAllSessions({ workers: 1, files: [forkFile, parentFile] });

		// Without the marker the fork's zeroed copy claims the request and the parent's $0.003 is lost.
		expectSplitOwnership(parentFile, forkFile);
		// The copied call, prompt (so the parent's reply link names its model) and approval stay the parent's.
		expect(await copiedRowOwners()).toEqual({ prompt: [parentFile], call: [parentFile], approval: [parentFile] });
		const prompt = (await initDb()).query<{ model: string | null }, []>("SELECT model FROM user_messages").get();
		expect(prompt?.model).toBe("gpt-5.4");
	});

	it.each([
		{ name: "its requests, prompts and tool calls", approval: false, apart: false },
		{ name: "its tool approvals too", approval: true, apart: false },
		// Blocked by the fork's old rows, the parent takes them back in the replay their removal marks.
		{ name: "after the parent re-parsed in an earlier batch", approval: true, apart: true },
	])(
		"hands a reset fork's copies that an older build gave the fork back to the parent on upgrade: $name",
		async ({ approval, apart }) => {
			const { parentFile, forkFile } = await writeStaleResetFork(approval);

			await initDb();
			if (apart) {
				await syncAllSessions({ workers: 1, files: [parentFile] });
				await syncAllSessions({ workers: 1, files: [forkFile] });
				const pending = (await initDb()).query("SELECT 1 FROM meta WHERE key = 'session_reconciliation'").get();
				expect(pending).not.toBeNull();
			}
			await syncAllSessions({ workers: 1, files: [forkFile, parentFile] });

			expectSplitOwnership(parentFile, forkFile);
			expect(await copiedRowOwners()).toEqual({
				prompt: [parentFile],
				call: [parentFile],
				approval: approval ? [parentFile] : [],
			});
		},
	);

	it("re-reads no transcript on upgrade when none is a reset fork", async () => {
		const parentFile = await writeParent();
		// An ordinary fork names its parent but copies at full cost: nothing of it needs repair.
		const forkFile = await writeFork({ parentSession: "parent00" }, [USER, ASSISTANT]);
		await syncAllSessions({ workers: 1, files: [parentFile, forkFile] });
		const db = await initDb();
		db.query("DELETE FROM meta WHERE key = ?").run("inherited_prefix_replay_v1");

		const parse = parser.parseSessionFile;
		const parsed: string[] = [];
		const observer = spyOn(parser, "parseSessionFile").mockImplementation(async (file, offset, state, replay) => {
			parsed.push(file);
			return parse(file, offset, state, replay);
		});
		try {
			await syncAllSessions({ workers: 1, files: [parentFile, forkFile] });
		} finally {
			observer.mockRestore();
		}

		expect(parsed).toEqual([]);
		expect(db.query("SELECT 1 FROM meta WHERE key = 'session_reconciliation'").get()).toBeNull();
		expect(replayMarker(db)).toBe("complete");
	});

	it("finishes the upgrade scan when a tracked transcript cannot be read", async () => {
		const parentFile = await writeParent([USER]);
		await syncAllSessions({ workers: 1, files: [parentFile] });
		// A tracked path that no longer opens as a file (here a directory) must not wedge every later sync.
		const unreadable = path.join(getSessionsDir(), "--tmp--fork-dedup", "02_unreadable.jsonl");
		await fs.mkdir(unreadable, { recursive: true });
		const db = await initDb();
		db.query("INSERT INTO file_offsets (session_file, offset, last_modified) VALUES (?, 1, 1)").run(unreadable);
		db.query("DELETE FROM meta WHERE key = ?").run("inherited_prefix_replay_v1");

		await syncAllSessions({ workers: 1, files: [parentFile] });
		expect(replayMarker(db)).toBe("complete");
	});

	it("counts every call of a session whose header marks an entry its file does not hold", async () => {
		const sessionFile = await writeSessionFile(
			"01_session.jsonl",
			{ id: "session0", inheritedThroughEntryId: "gone0000" },
			[USER, ASSISTANT, user("user02cd", LATER_TS, "again"), assistant("asst02cd", "user02cd", LATER_TS)],
		);

		await syncAllSessions({ workers: 1, files: [sessionFile] });

		expect(getOverallStats()).toMatchObject({ totalRequests: 2, totalCost: expect.closeTo(0.006, 8) });
		const prompts = (await initDb())
			.query<{ entry_id: string }, []>("SELECT entry_id FROM user_messages ORDER BY entry_id")
			.all();
		expect(prompts.map(prompt => prompt.entry_id)).toEqual(["user01ab", "user02cd"]);
	});
});
