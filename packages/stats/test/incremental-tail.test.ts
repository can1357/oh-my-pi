import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, getFileOffset, getRecentRequests, initDb } from "@oh-my-pi/omp-stats/db";
import * as parser from "@oh-my-pi/omp-stats/parser";
import { getOverallStats } from "@oh-my-pi/omp-stats/rollup";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-tail-");

const USAGE = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;
const assistant = (id: string) =>
	line({
		type: "message",
		id,
		timestamp: "2026-09-07T12:00:00Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5.4",
			stopReason: "stop",
			timestamp: 0,
			usage: USAGE,
		},
	});
const tier = (serviceTier: string | null) => line({ type: "service_tier_change", serviceTier });
const padding = (size: number, fill = "x") => line({ type: "custom", padding: fill.repeat(size) });
const PAD = padding(8192);

const sync = (workers = 1, files?: string[]) => syncAllSessions({ workers, files });
const entryIds = (limit?: number) =>
	getRecentRequests(limit)
		.map(row => row.entryId)
		.sort();
const totals = () => {
	const { totalRequests, totalPremiumRequests } = getOverallStats();
	return [totalRequests, totalPremiumRequests];
};

async function session(content: string, name = "session.jsonl"): Promise<string> {
	const file = path.join(getSessionsDir(), "--tmp--tail", name);
	await Bun.write(file, content);
	return file;
}

/** Swap `file` for a new inode holding `content`. */
async function replace(file: string, content: string): Promise<void> {
	await Bun.write(`${file}.replacement`, content);
	await fs.rename(`${file}.replacement`, file);
}

async function dropMeta(key: string): Promise<void> {
	(await initDb()).prepare("DELETE FROM meta WHERE key = ?").run(key);
	closeDb();
}

/** Sync `session.jsonl` holding request "shared", then a fork copying it; returns both files. */
async function forkedPair(): Promise<[string, string]> {
	const original = await session(assistant("shared"));
	await sync();
	const fork = await session(assistant("shared"), "fork.jsonl");
	await sync();
	return [original, fork];
}

/** Counts bytes read through `Bun.file().bytes()` until `restore()`; `reset()` zeroes the count. */
function observeReads(file: string): { readonly bytes: number; reset(): void; restore(): void } {
	const prototype: Bun.BunFile = Object.getPrototypeOf(Bun.file(file));
	const original = prototype.bytes;
	let bytes = 0;
	const observer = spyOn(prototype, "bytes").mockImplementation(async function (this: Bun.BunFile) {
		const read = await original.call(this);
		bytes += read.length;
		return read;
	});
	return {
		get bytes() {
			return bytes;
		},
		reset() {
			bytes = 0;
		},
		restore() {
			observer.mockRestore();
		},
	};
}

/** Fail `sync` from its progress callback once `file` is reported. */
const interruptAfter = (file: string, message: string, workers = 1) =>
	expect(
		syncAllSessions({
			workers,
			onProgress(progress) {
				if (progress.sessionFile === file) throw new Error(message);
			},
		}),
	).rejects.toThrow(message);

describe("incremental stats ingestion", () => {
	it.each([
		["preserves forked message records when a replacement reuses an ID at a new timestamp", "message"],
		["preserves forked user records when a replacement reuses an ID at a new timestamp", "user"],
		["preserves forked tool records when a replacement reuses an ID at a new timestamp", "tool"],
		["preserves forked tool calls when a replacement reuses the call ID in a different entry", "tool-entry"],
	] as const)("%s", async (_, kind) => {
		const oldTime = Date.parse("2026-09-07T12:00:00Z");
		const newTime = kind === "tool-entry" ? oldTime : Date.parse("2026-09-07T13:00:00Z");
		const tool = kind === "tool" || kind === "tool-entry";
		const entry = (timestamp: number, id = "shared") =>
			line({
				type: "message",
				id,
				timestamp: new Date(timestamp).toISOString(),
				message: {
					role: kind === "user" ? "user" : "assistant",
					timestamp,
					content: tool
						? [{ type: "toolCall", id: "call", name: "read", arguments: { path: "README.md" } }]
						: [{ type: "text", text: "hello" }],
					model: "gpt-5.4",
					provider: "openai",
					api: "openai-responses",
					stopReason: "stop",
					usage: kind === "message" ? USAGE : undefined,
				},
			});
		const fork = await session("", "fork.jsonl");
		const owner = await session(entry(oldTime));
		await sync();
		await Bun.write(fork, entry(oldTime));
		await sync();
		await dropMeta("messages_cost_reingest_v1");
		await replace(owner, entry(newTime, kind === "tool-entry" ? "new-entry" : "shared"));
		await sync();
		const table = kind === "message" ? "messages" : kind === "user" ? "user_messages" : "tool_calls";
		const rows = (await initDb())
			.prepare<{ timestamp: number }, []>(`SELECT timestamp FROM ${table} ORDER BY timestamp`)
			.all();
		expect(rows.map(row => row.timestamp)).toEqual([oldTime, newTime]);
	});

	it("rebuilds a replaced transcript when a database backfill invalidates its cursor", async () => {
		const file = await session(assistant("old"));
		await sync();
		await dropMeta("messages_cost_reingest_v1");
		await replace(file, assistant("new"));
		await sync();
		expect(entryIds()).toEqual(["new"]);
	});

	it("detects a second replacement after interruption without forgetting its previous file identity", async () => {
		const fileA = await session(assistant("oldA"));
		const fileB = await session(assistant("oldB"), "second.jsonl");
		await sync();
		await fs.writeFile(fileA, assistant("newA"));
		await interruptAfter(fileA, "interrupted after A");
		closeDb();
		await fs.writeFile(fileB, assistant("newB") + PAD);
		await sync(2);
		expect(entryIds()).toEqual(["newA", "newB"]);
	}, 15_000);

	it.each([
		["missing", null],
		["invalid", "invalid JSON"],
	])("rebuilds a larger replacement when persisted parser state is %s", async (_, state) => {
		const file = await session(assistant("old"));
		await sync();
		(await initDb()).prepare("UPDATE file_offsets SET parser_state = ? WHERE session_file = ?").run(state, file);
		closeDb();
		await fs.writeFile(file, assistant("new") + PAD);
		await sync();
		expect(entryIds()).toEqual(["new"]);
	});

	it("limits reads to appended or replaced transcripts across restarts and retains priority accounting", async () => {
		const content = tier("priority") + padding(2_000_000) + assistant("first");
		const file = await session(content);
		await session(padding(2_000_000, "y"), "unrelated.jsonl");
		await sync();
		closeDb();
		const tail = assistant("second");
		await fs.appendFile(file, tail);
		const reads = observeReads(file);
		try {
			await sync();
			expect(reads.bytes).toBeLessThan(Buffer.byteLength(tail) + 4096);

			await fs.copyFile(file, `${file}.replacement`);
			await fs.rename(`${file}.replacement`, file);
			reads.reset();
			await sync();
			expect(reads.bytes).toBeLessThan(Buffer.byteLength(content + tail) + 4096);
		} finally {
			reads.restore();
		}
		expect(totals()).toEqual([2, 2]);
	});

	it("keeps reading only new bytes after the filesystem's device number changes", async () => {
		// ZFS and others renumber st_dev across mounts; cursors written before that must stay valid.
		const renumberDevice = async (sessionFile: string): Promise<void> => {
			const db = await initDb();
			const row = db
				.prepare<{ parser_state: string }, [string]>("SELECT parser_state FROM file_offsets WHERE session_file = ?")
				.get(sessionFile);
			const state = { ...JSON.parse(row?.parser_state ?? "{}"), dev: 0x7fff_fff0 };
			db.prepare("UPDATE file_offsets SET parser_state = ? WHERE session_file = ?").run(
				JSON.stringify(state),
				sessionFile,
			);
			closeDb();
		};
		const file = await session(assistant("first") + padding(2_000_000));
		await sync();

		const reads = observeReads(file);
		try {
			await renumberDevice(file);
			await sync();
			expect(reads.bytes).toBe(0);

			const tail = assistant("second");
			await fs.appendFile(file, tail);
			await renumberDevice(file);
			await sync();
			expect(reads.bytes).toBeLessThan(Buffer.byteLength(tail) + 4096);
		} finally {
			reads.restore();
		}
		expect(getOverallStats().totalRequests).toBe(2);
	});

	it.each([
		["a replace", PAD, (file: string) => replace(file, assistant("new"))],
		["a truncate", PAD, (file: string) => fs.writeFile(file, assistant("new"))],
		[
			"a same-inode rewrite that grows past the previous cursor",
			"",
			(file: string) => fs.writeFile(file, assistant("new") + PAD),
		],
	])("rebuilds derived totals after %s instead of reusing the old offset and tier", async (_, trailer, rewrite) => {
		const file = await session(tier("priority") + assistant("old") + trailer);
		await sync();
		await rewrite(file);
		await sync();
		expect(entryIds()).toEqual(["new"]);
		expect(getOverallStats().totalPremiumRequests).toBe(0);
	});

	it("upgrades offset-only databases without losing the active tier", async () => {
		const file = await session(tier("priority") + assistant("first"));
		await sync();
		closeDb();
		const raw = new Database(getStatsDbPath());
		raw.exec(
			"ALTER TABLE file_offsets RENAME TO old_offsets; CREATE TABLE file_offsets (session_file TEXT PRIMARY KEY, offset INTEGER NOT NULL, last_modified INTEGER NOT NULL); INSERT INTO file_offsets SELECT session_file, offset, last_modified FROM old_offsets; DROP TABLE old_offsets;",
		);
		raw.close();
		await sync();
		await fs.appendFile(file, assistant("second"));
		await sync();
		expect(totals()).toEqual([2, 2]);
	});

	it("carries service-tier resets through the worker protocol and database restarts", async () => {
		const file = await session(tier("priority") + assistant("first"));
		await sync(2);
		for (const tail of [assistant("second") + tier(null), assistant("third")]) {
			closeDb();
			await fs.appendFile(file, tail);
			await sync(2);
		}
		expect(totals()).toEqual([3, 2]);
	}, 15_000);

	it("retries an incomplete final entry without losing its preceding service tier", async () => {
		const reply = assistant("completed");
		const split = Math.floor(reply.length / 2);
		const file = await session(tier("priority") + reply.slice(0, split));
		await sync();
		expect(getOverallStats().totalRequests).toBe(0);
		await fs.appendFile(file, reply.slice(split));
		await sync();
		expect(totals()).toEqual([1, 1]);
	});

	it("rolls back replacement deletions and the cursor when a derived-row write fails", async () => {
		const file = await session(tier("priority") + assistant("old"));
		await sync();
		const oldOffset = getFileOffset(file);
		const db = await initDb();
		db.exec(
			"CREATE TRIGGER reject_new BEFORE INSERT ON messages WHEN NEW.entry_id = 'new' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END;",
		);
		await fs.writeFile(file, assistant("new"));
		await expect(sync()).rejects.toThrow("injected write failure");
		expect(entryIds()).toEqual(["old"]);
		expect(getFileOffset(file)).toEqual(oldOffset);
		db.exec("DROP TRIGGER reject_new");
		await sync();
		expect(entryIds()).toEqual(["new"]);
	});

	it.each([1, 2])(
		"rolls back every replacement and cursor in a failed batch with %d parsing workers",
		async workers => {
			const first = await session(assistant("oldA"));
			const second = await session(assistant("oldB"), "second.jsonl");
			await sync(workers);
			const offsets = [getFileOffset(first), getFileOffset(second)];
			const db = await initDb();
			db.exec(`
				CREATE TRIGGER reject_second_replacement BEFORE INSERT ON messages
				WHEN NEW.entry_id IN ('replacementA', 'replacementB')
					AND EXISTS (SELECT 1 FROM messages WHERE entry_id IN ('replacementA', 'replacementB'))
				BEGIN SELECT RAISE(ABORT, 'batch write failure'); END;
			`);
			await fs.writeFile(first, assistant("replacementA"));
			await fs.writeFile(second, assistant("replacementB"));
			const reported: string[] = [];
			await expect(
				syncAllSessions({ workers, onProgress: progress => void reported.push(progress.sessionFile) }),
			).rejects.toThrow("batch write failure");
			expect(entryIds()).toEqual(["oldA", "oldB"]);
			expect([getFileOffset(first), getFileOffset(second)]).toEqual(offsets);
			expect(reported).toEqual([]);

			db.exec("DROP TRIGGER reject_second_replacement");
			await syncAllSessions({
				workers,
				onProgress(progress) {
					// A reported replacement must already be visible to database readers.
					const id = progress.sessionFile === first ? "replacementA" : "replacementB";
					expect(getFileOffset(progress.sessionFile)?.offset).toBe(Buffer.byteLength(assistant(id)));
				},
			});
			expect(entryIds()).toEqual(["replacementA", "replacementB"]);
		},
		15_000,
	);

	it("stops pooled ingestion after a committed-batch callback interrupts sync, then resumes without duplicates", async () => {
		const count = 1025;
		for (let index = 0; index < count; index++) await session(assistant(`entry-${index}`), `${index}.jsonl`);
		let reports = 0;
		let committed: string[] = [];
		await expect(
			syncAllSessions({
				workers: 2,
				onProgress() {
					reports++;
					if (reports === 1) {
						committed = entryIds(count);
						throw new Error("interrupted batch progress");
					}
				},
			}),
		).rejects.toThrow("interrupted batch progress");
		closeDb();
		await initDb();
		expect(reports).toBe(1);
		expect(committed.length).toBeLessThan(count);
		expect(entryIds(count)).toEqual(committed);
		await sync(2);
		expect(getOverallStats()).toMatchObject({ totalRequests: count, totalInputTokens: count * 10 });
	}, 15_000);

	it("keeps a request still present in a fork when its original transcript is replaced", async () => {
		const [file] = await forkedPair();
		expect(getOverallStats().totalRequests).toBe(1);
		await fs.writeFile(file, assistant("new"));
		await sync();
		expect(entryIds()).toEqual(["new", "shared"]);
	});

	it("recovers requests from an unchanged fork that was unreadable during reconciliation", async () => {
		const [original, fork] = await forkedPair();
		await fs.writeFile(original, assistant("new"));
		await sync(1, [original]);

		const parse = parser.parseSessionFile;
		const probe = spyOn(parser, "parseSessionFile").mockImplementation((file, ...args) => {
			if (file === fork) throw Object.assign(new Error("locked"), { code: "EACCES" });
			return parse(file, ...args);
		});
		try {
			await sync();
			expect(entryIds()).toEqual(["new"]);
		} finally {
			probe.mockRestore();
		}
		closeDb();
		await sync();
		expect(entryIds()).toEqual(["new", "shared"]);
	});

	it("resumes fork reconciliation after interruption following a committed replacement", async () => {
		const [file] = await forkedPair();
		await fs.writeFile(file, assistant("new"));
		await interruptAfter(file, "interrupted after commit");
		closeDb();
		await sync();
		expect(entryIds()).toEqual(["new", "shared"]);
	});
});
