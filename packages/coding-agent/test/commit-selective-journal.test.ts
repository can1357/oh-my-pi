import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ChangeJournal, type ChangeRecord } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { CHANGE_BLOBS_DIR } from "@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries";
import { cleanupTempDirs, tempDir as artifactsDir } from "./helpers/tcodingagen38";

const FILE = "/repo/src/a.ts";

afterEach(cleanupTempDirs);

function record(journal: ChangeJournal, before: string | null, after: string | null): void {
	journal.recordChange({ agent: "Main", tool: "edit", path: FILE, before, after });
}

/** What `journal` replays for {@link FILE}, as `[before, after]` per write. */
async function replay(
	journal: ChangeJournal,
	settled?: string | null,
): Promise<Array<[string | null, string | null]> | undefined> {
	const records = (await journal.read()).filter((entry): entry is ChangeRecord => entry.type === "change");
	return (await journal.snapshots(records, settled))?.map(write => [write.before, write.after]);
}

async function bytesUnder(dir: string): Promise<number> {
	let total = 0;
	for (const entry of await fs.readdir(dir, { recursive: true })) {
		const stat = await fs.stat(path.join(dir, entry));
		if (stat.isFile()) total += stat.size;
	}
	return total;
}

describe("change journal", () => {
	it("replays every write with the content around it, through changes nobody recorded", async () => {
		const journal = new ChangeJournal(await artifactsDir());
		const old = `${Array.from({ length: 3000 }, (_, line) => `old ${line}`).join("\n")}\n`;
		const rewritten = `${Array.from({ length: 3000 }, (_, line) => `new ${line}`).join("\n")}\n`;
		const writes: Array<[string | null, string | null]> = [
			[null, "a\nb\nc\n"],
			["a\nb\nc\n", "a\nB\nc\n"],
			// Someone appended a line without a final newline before this write.
			["a\nB\nc\nextra", "a\nB\nextra"],
			// More lines change than a write is diffed for.
			[old, rewritten],
			[rewritten, rewritten.replace("new 1500\n", "new 1500 edited\n").replace("new 7\n", "")],
			["\uFEFFx\r\ny\r\n", "\uFEFFx\r\nz\r\n"],
			["\uFEFFx\r\nz\r\n", null],
			[null, ""],
		];
		for (const [before, after] of writes) record(journal, before, after);

		expect(await replay(journal)).toEqual(writes);
	});

	it("stores a later write as its changes, not as another copy of the file", async () => {
		const dir = await artifactsDir();
		const journal = new ChangeJournal(dir);
		let seed = 1;
		const lines = Array.from({ length: 4000 }, () => {
			seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
			return `${seed.toString(36)} ${Bun.hash(String(seed)).toString(36)} ${seed.toString(16)}`;
		});
		const versions = [`${lines.join("\n")}\n`];
		for (let edit = 0; edit < 30; edit++) {
			lines[edit * 100] = `edited ${edit}`;
			versions.push(`${lines.join("\n")}\n`);
			record(journal, versions[edit], versions[edit + 1]);
		}

		expect((await replay(journal))?.at(-1)).toEqual([versions[29], versions[30]]);
		// Thirty more copies of the file would take thirty times its compressed size.
		expect(await bytesUnder(dir)).toBeLessThan(versions[0].length);
	});

	it("keeps the chain coherent across journal instances", async () => {
		const dir = await artifactsDir();
		const main = new ChangeJournal(dir);
		const worker = new ChangeJournal(dir);
		record(main, null, "v1\n");
		await main.flush();
		record(worker, "v1\n", "v2\n");
		await worker.flush();
		record(main, "v2\n", "v3\n");
		await main.flush();
		expect(await replay(main)).toEqual([
			[null, "v1\n"],
			["v1\n", "v2\n"],
			["v2\n", "v3\n"],
		]);
	});

	it("does not turn repeated cross-instance writes into full snapshots", async () => {
		const dir = await artifactsDir();
		const main = new ChangeJournal(dir);
		const worker = new ChangeJournal(dir);
		const prefix = "x".repeat(1024 * 1024);
		let before = `${prefix} 0\n`;
		for (let edit = 0; edit < 40; edit++) {
			const after = `${prefix} ${edit + 1}\n`;
			record(edit % 2 === 0 ? main : worker, before, after);
			before = after;
		}
		await main.flush();
		await worker.flush();

		const records = await main.read();
		expect(records).toHaveLength(40);
		expect(records.slice(1).every(record => record.base === undefined)).toBe(true);
	});

	it("does not lose a path's history when another path was written between its records", async () => {
		const dir = await artifactsDir();
		const write = (journal: ChangeJournal, file: string, before: string | null, after: string | null) =>
			journal.recordChange({ agent: "Main", tool: "edit", path: file, before, after });
		const main = new ChangeJournal(dir);
		const worker = new ChangeJournal(dir);
		const A = "/repo/src/a.ts";
		const B = "/repo/src/b.ts";
		write(main, A, null, "a1\n");
		write(main, B, null, "b1\n");
		await main.flush();
		// Another context appends a record for B; the main instance's next write of A
		// marks the whole journal as seen without touching B's cached tip.
		write(worker, B, "b1\n", "b2\n");
		await worker.flush();
		write(main, A, "a1\n", "a2\n");
		write(main, B, "b2\n", "b3\n");
		await main.flush();

		const bRecords = (await main.read()).filter(
			(entry): entry is ChangeRecord => entry.type === "change" && entry.path === B,
		);
		expect((await main.snapshots(bRecords))?.map(w => [w.before, w.after])).toEqual([
			[null, "b1\n"],
			["b1\n", "b2\n"],
			["b2\n", "b3\n"],
		]);
	});

	it("continues a path after a restart and keeps history written by other contexts", async () => {
		const dir = await artifactsDir();
		const first = new ChangeJournal(dir);
		record(first, null, "one\n");
		await first.flush();
		// A new process knows nothing of the file's last recorded content; the user changed it meanwhile.
		const second = new ChangeJournal(dir);
		record(second, "one\nuser\n", "one\nuser\ntwo\n");
		expect(await replay(second)).toEqual([
			[null, "one\n"],
			["one\nuser\n", "one\nuser\ntwo\n"],
		]);

		// The first process refreshes its tip before appending to the history written by the second.
		record(first, "one\nuser\ntwo\n", "one\nuser\ntwo\nthree\n");
		record(first, "one\nuser\ntwo\nthree\n", "one\nuser\ntwo\nthree\nfour\n");
		await first.flush();
		expect(await replay(second)).toEqual([
			[null, "one\n"],
			["one\nuser\n", "one\nuser\ntwo\n"],
			["one\nuser\ntwo\n", "one\nuser\ntwo\nthree\n"],
			["one\nuser\ntwo\nthree\n", "one\nuser\ntwo\nthree\nfour\n"],
		]);

		const third = new ChangeJournal(dir);
		record(third, "one\nuser\ntwo\nthree\nfour\n", "five\n");
		expect(await replay(third)).toEqual([
			[null, "one\n"],
			["one\nuser\n", "one\nuser\ntwo\n"],
			["one\nuser\ntwo\n", "one\nuser\ntwo\nthree\n"],
			["one\nuser\ntwo\nthree\n", "one\nuser\ntwo\nthree\nfour\n"],
			["one\nuser\ntwo\nthree\nfour\n", "five\n"],
		]);
	});

	it("replays the writes HEAD lacks from HEAD's content, without the committed history before them", async () => {
		const dir = await artifactsDir();
		const journal = new ChangeJournal(dir);
		record(journal, "seed\n", "a\n");
		record(journal, "a\n", "a\nb\n");
		record(journal, "a\nb\n", "a\nb\nc\n");
		await journal.flush();
		// Losing the first write's stored base breaks the whole chain, not the part after HEAD.
		await fs.rm(path.join(dir, CHANGE_BLOBS_DIR), { recursive: true });

		expect(await replay(journal)).toBeUndefined();
		expect(await replay(journal, "a\nb\n")).toEqual([
			["a\nb\n", "a\nb\n"],
			["a\nb\n", "a\nb\nc\n"],
		]);
	});

	it("finds the write HEAD holds in a checkout with CRLF line endings", async () => {
		const dir = await artifactsDir();
		const journal = new ChangeJournal(dir);
		record(journal, "seed\r\n", "a\r\n");
		record(journal, "a\r\n", "a\r\nb\r\n");
		await journal.flush();
		await fs.rm(path.join(dir, CHANGE_BLOBS_DIR), { recursive: true });

		expect(await replay(journal, "a\n")).toEqual([
			["a\r\n", "a\r\n"],
			["a\r\n", "a\r\nb\r\n"],
		]);
	});
});
