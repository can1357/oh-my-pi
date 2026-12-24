import { afterEach, describe, expect, it } from "bun:test";
import { statSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { compressJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal-file";
import {
	CHANGE_JOURNAL_ARCHIVE_FILE,
	CHANGE_JOURNAL_FILE,
} from "@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries";
import { tryAcquireFileLock } from "@oh-my-pi/pi-utils";
import { cleanupTempDirs, tempDir as artifactsDir } from "./helpers/tcodingagen38";

const FILE = "/repo/src/a.ts";

afterEach(cleanupTempDirs);

function record(journal: ChangeJournal, before: string, after: string): void {
	journal.recordChange({ agent: "Main", tool: "edit", path: FILE, before, after });
}

/** What `journal` replays for {@link FILE}, as `[before, after]` per write. */
async function replay(journal: ChangeJournal) {
	return (await journal.snapshots(await journal.read()))?.map(write => [write.before, write.after]);
}

describe("compressed change journal", () => {
	const unchanged = () => true;

	/** A journal of two writes, its folder, and its plain and archive paths. */
	async function twoWrites() {
		const dir = await artifactsDir();
		const journal = new ChangeJournal(dir);
		record(journal, "seed\n", "a\n");
		record(journal, "a\n", "a\nbé\n");
		const records = await journal.read();
		expect(records).toHaveLength(2);
		return {
			dir,
			records,
			plain: path.join(dir, CHANGE_JOURNAL_FILE),
			archive: path.join(dir, CHANGE_JOURNAL_ARCHIVE_FILE),
		};
	}

	it("reads the same records after each compression, with those of a resumed session last", async () => {
		const { dir, records, plain } = await twoWrites();
		await compressJournal(dir, 0o600, unchanged);
		expect(await fs.exists(plain)).toBe(false);
		expect(await new ChangeJournal(dir).read()).toEqual(records);

		const resumed = new ChangeJournal(dir);
		record(resumed, "a\nbé\n", "c\n");
		const all = await resumed.read();
		expect(all).toHaveLength(3);
		expect(all.slice(0, 2)).toEqual(records);

		await compressJournal(dir, 0o600, unchanged);
		expect(await fs.exists(plain)).toBe(false);
		expect(await new ChangeJournal(dir).read()).toEqual(all);
		expect(await replay(new ChangeJournal(dir))).toEqual([
			["seed\n", "a\n"],
			["a\n", "a\nbé\n"],
			["a\nbé\n", "c\n"],
		]);
	});

	it("counts records once when a run died before removing the plain file, even after more appends", async () => {
		const { dir, plain } = await twoWrites();
		await compressJournal(dir, 0o600, unchanged);
		const journal = new ChangeJournal(dir);
		record(journal, "a\nbé\n", "c\n");
		const expected = await journal.read();
		const text = await Bun.file(plain).text();

		await compressJournal(dir, 0o600, unchanged);
		await Bun.write(plain, text);
		expect(await journal.read()).toEqual(expected);

		record(journal, "c\n", "d\n");
		const grown = await journal.read();
		expect(grown).toHaveLength(4);
		expect(grown.slice(0, 3)).toEqual(expected);

		await compressJournal(dir, 0o600, unchanged);
		expect(await fs.exists(plain)).toBe(false);
		expect(await journal.read()).toEqual(grown);
	});

	it("keeps the plain file when it changed, and ignores a partial archive a killed run staged", async () => {
		const { dir, records, plain, archive } = await twoWrites();
		await Bun.write(`${plain}.tmp.zst`, "partial");
		expect(await new ChangeJournal(dir).read()).toEqual(records);

		expect(await compressJournal(dir, 0o600, () => false)).toBeUndefined();
		expect(await fs.exists(archive)).toBe(false);

		let checks = 0;
		expect(await compressJournal(dir, 0o600, () => checks++ === 0)).toBeUndefined();
		expect(await fs.exists(plain)).toBe(true);
		expect(await new ChangeJournal(dir).read()).toEqual(records);
	});

	it("makes an append that arrives during compression wait, and keeps it", async () => {
		const { dir, records, plain } = await twoWrites();
		const size = (await fs.stat(plain)).size;
		const journal = new ChangeJournal(dir);
		const sizes: number[] = [];
		const compressed = compressJournal(dir, 0o600, () => {
			sizes.push(statSync(plain).size);
			// Time for an append that does not wait to land before the plain file is removed.
			Bun.sleepSync(20);
			return true;
		});
		record(journal, "a\nbé\n", "c\n");
		expect(await compressed).toBeGreaterThan(0);

		expect(sizes).toEqual([size, size]);
		const all = await journal.read();
		expect(all).toHaveLength(3);
		expect(all.slice(0, 2)).toEqual(records);
		expect((await replay(journal))?.at(-1)).toEqual(["a\nbé\n", "c\n"]);
	});

	it("leaves the journal alone while a writer holds its lock", async () => {
		const { dir, plain, archive } = await twoWrites();
		const lock = tryAcquireFileLock(plain);
		expect(lock).not.toBeNull();
		try {
			expect(await compressJournal(dir, 0o600, unchanged)).toBeUndefined();
		} finally {
			lock?.release();
		}
		expect(await fs.exists(plain)).toBe(true);
		expect(await fs.exists(archive)).toBe(false);
	});

	it("replays a write after compression by a writer that had not seen the last archived one", async () => {
		const dir = await artifactsDir();
		const main = new ChangeJournal(dir);
		const worker = new ChangeJournal(dir);
		record(main, "seed\n", "a\n");
		await main.flush();
		record(worker, "a\n", "a\nb\n");
		await worker.flush();
		await compressJournal(dir, 0o600, unchanged);

		record(main, "a\nb\n", "a\nb\nc\n");
		await main.flush();
		record(worker, "a\nb\nc\n", "d\n");
		await worker.flush();
		expect(await replay(new ChangeJournal(dir))).toEqual([
			["seed\n", "a\n"],
			["a\n", "a\nb\n"],
			["a\nb\n", "a\nb\nc\n"],
			["a\nb\nc\n", "d\n"],
		]);
	});

	it("counts records once for a reader that read the plain file before they were appended to and archived", async () => {
		const { dir, plain } = await twoWrites();
		const early = await Bun.file(plain).text();
		const journal = new ChangeJournal(dir);
		record(journal, "a\nbé\n", "c\n");
		const all = await journal.read();
		await compressJournal(dir, 0o600, unchanged);
		await Bun.write(plain, early);
		expect(await journal.read()).toEqual(all);
	});

	it("fails instead of dropping history, and keeps both files, when the archive is damaged", async () => {
		const { dir, plain, archive } = await twoWrites();
		const text = await Bun.file(plain).text();
		await Bun.write(archive, Bun.zstdCompressSync(text).subarray(0, -4));

		await expect(new ChangeJournal(dir).read()).rejects.toThrow("Cannot decompress change journal");
		await expect(compressJournal(dir, 0o600, unchanged)).rejects.toThrow("Cannot decompress change journal");
		expect(await Bun.file(plain).text()).toBe(text);
		expect(await fs.exists(archive)).toBe(true);
	});

	it("does not join a torn last line to the record after it", async () => {
		const { dir, records, plain } = await twoWrites();
		await fs.appendFile(plain, '{"type":"cha');
		await compressJournal(dir, 0o600, unchanged);
		const resumed = new ChangeJournal(dir);
		record(resumed, "a\nbé\n", "c\n");
		const all = await resumed.read();
		expect(all).toHaveLength(3);
		expect(all.slice(0, 2)).toEqual(records);
	});
});
