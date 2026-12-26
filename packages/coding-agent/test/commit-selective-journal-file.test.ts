import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { ChangeJournal } from "@oh-my-pi/pi-coding-agent/commit/selective/journal";
import { compressJournal, readArchiveId } from "@oh-my-pi/pi-coding-agent/commit/selective/journal-file";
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
		expect(await fs.promises.exists(plain)).toBe(false);
		expect(await new ChangeJournal(dir).read()).toEqual(records);

		const resumed = new ChangeJournal(dir);
		record(resumed, "a\nbé\n", "c\n");
		const all = await resumed.read();
		expect(all).toHaveLength(3);
		expect(all.slice(0, 2)).toEqual(records);

		await compressJournal(dir, 0o600, unchanged);
		expect(await fs.promises.exists(plain)).toBe(false);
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
		expect(await fs.promises.exists(plain)).toBe(false);
		expect(await journal.read()).toEqual(grown);
	});

	it("keeps the plain file when it changed, and ignores a partial archive a killed run staged", async () => {
		const { dir, records, plain, archive } = await twoWrites();
		await Bun.write(`${plain}.tmp.zst`, "partial");
		expect(await new ChangeJournal(dir).read()).toEqual(records);

		expect(await compressJournal(dir, 0o600, () => false)).toBeUndefined();
		expect(await fs.promises.exists(archive)).toBe(false);

		let checks = 0;
		expect(await compressJournal(dir, 0o600, () => checks++ === 0)).toBeUndefined();
		expect(await fs.promises.exists(plain)).toBe(true);
		expect(await new ChangeJournal(dir).read()).toEqual(records);
	});

	it("makes an append that arrives during compression wait, and keeps it", async () => {
		const { dir, records, plain } = await twoWrites();
		const size = (await fs.promises.stat(plain)).size;
		const journal = new ChangeJournal(dir);
		const sizes: number[] = [];
		const compressed = compressJournal(dir, 0o600, () => {
			sizes.push(fs.statSync(plain).size);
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
		expect(await fs.promises.exists(plain)).toBe(true);
		expect(await fs.promises.exists(archive)).toBe(false);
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

	describe("a writer whose journal changed while it wrote another path", () => {
		const [A, B, C] = ["/repo/a.ts", "/repo/b.ts", "/repo/c.ts"];
		const write = async (journal: ChangeJournal, file: string, before: string, after: string) => {
			journal.recordChange({ agent: "Main", tool: "edit", path: file, before, after });
			await journal.flush();
		};

		/** Main writes A and B, the worker B, `between` runs, then main writes A and B; returns what B replays. */
		async function replayB(between: (dir: string, worker: ChangeJournal, seen: fs.Stats) => Promise<void>) {
			const dir = await artifactsDir();
			const main = new ChangeJournal(dir);
			const worker = new ChangeJournal(dir);
			await write(main, A, "s\n", "a\n");
			await write(main, B, "s\n", "b\n");
			const seen = await fs.promises.stat(path.join(dir, CHANGE_JOURNAL_FILE));
			await write(worker, B, "b\n", "b\nx\n");
			await between(dir, worker, seen);
			await write(main, A, "a\n", "a\ny\n");
			await write(main, B, "b\nx\n", "b\nx\ny\n");
			const journal = new ChangeJournal(dir);
			const records = (await journal.read()).filter(entry => entry.path === B);
			return (await journal.snapshots(records))?.map(entry => [entry.before, entry.after]);
		}
		const everyWrite = [
			["s\n", "b\n"],
			["b\n", "b\nx\n"],
			["b\nx\n", "b\nx\ny\n"],
		];

		it("replays that path when another writer appended to it", async () => {
			expect(await replayB(async () => {})).toEqual(everyWrite);
		});

		it("replays that path when the journal was compressed and another writer started a new one", async () => {
			const replayed = await replayB(async (dir, worker) => {
				await compressJournal(dir, 0o600, unchanged);
				await write(worker, C, "s\n", "c\n");
			});
			expect(replayed).toEqual(everyWrite);
		});

		it.each([1, 2])(
			"replays that path when, after %i compressions, the new journal has the size, inode and mtime it last saw",
			async compressions => {
				const replayed = await replayB(async (dir, worker, seen) => {
					const plain = path.join(dir, CHANGE_JOURNAL_FILE);
					// A second link keeps the inode, so the new journal can be put back into it on any filesystem.
					const kept = path.join(dir, "kept");
					await fs.promises.link(plain, kept);
					const probe = await artifactsDir();
					await write(new ChangeJournal(probe), C, "s\n", "c\n");
					const padding = seen.size - (await fs.promises.stat(path.join(probe, CHANGE_JOURNAL_FILE))).size;
					for (let round = 0; round < compressions; round++) {
						await compressJournal(dir, 0o600, unchanged);
						await write(worker, C + String(round).repeat(padding), "s\n", "c\n");
					}
					await fs.promises.writeFile(kept, await fs.promises.readFile(plain));
					await fs.promises.rename(kept, plain);
					await fs.promises.utimes(plain, seen.mtimeMs / 1000, seen.mtimeMs / 1000);
					const { size, ino, mtimeMs } = await fs.promises.stat(plain);
					expect({ size, ino, mtimeMs }).toEqual({ size: seen.size, ino: seen.ino, mtimeMs: seen.mtimeMs });
				});
				expect(replayed).toEqual(everyWrite);
			},
		);
	});

	it("stores one base per path while a single writer alternates between paths", async () => {
		const journal = new ChangeJournal(await artifactsDir());
		const files = ["/repo/a.ts", "/repo/b.ts"];
		for (let edit = 0; edit < 5; edit++) {
			for (const file of files) {
				journal.recordChange({
					agent: "Main",
					tool: "edit",
					path: file,
					before: `${edit}\n`,
					after: `${edit + 1}\n`,
				});
				await journal.flush();
			}
		}
		const records = await journal.read();
		expect(records).toHaveLength(10);
		expect(records.filter(entry => entry.base !== undefined).map(entry => entry.path)).toEqual(files);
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

	it("gives every archive a new id that zstd decoders skip", async () => {
		const { dir, plain, archive } = await twoWrites();
		const text = await Bun.file(plain).text();
		expect(await readArchiveId(dir)).toBe("");
		const ids = new Set<string>();
		for (let round = 0; round < 3; round++) {
			await Bun.write(plain, text);
			await compressJournal(dir, 0o600, unchanged);
			ids.add(await readArchiveId(dir));
			expect((await Bun.zstdDecompress(await Bun.file(archive).bytes())).toString()).toBe(text);
		}
		expect(ids.size).toBe(3);
	});

	it("fails instead of dropping history, and keeps both files, when the archive is damaged", async () => {
		const { dir, plain, archive } = await twoWrites();
		const text = await Bun.file(plain).text();
		await Bun.write(archive, Bun.zstdCompressSync(text).subarray(0, -4));

		await expect(new ChangeJournal(dir).read()).rejects.toThrow("Cannot decompress change journal");
		await expect(compressJournal(dir, 0o600, unchanged)).rejects.toThrow("Cannot decompress change journal");
		expect(await Bun.file(plain).text()).toBe(text);
		expect(await fs.promises.exists(archive)).toBe(true);
	});

	it("does not join a torn last line to the record after it", async () => {
		const { dir, records, plain } = await twoWrites();
		await fs.promises.appendFile(plain, '{"type":"cha');
		await compressJournal(dir, 0o600, unchanged);
		const resumed = new ChangeJournal(dir);
		record(resumed, "a\nbé\n", "c\n");
		const all = await resumed.read();
		expect(all).toHaveLength(3);
		expect(all.slice(0, 2)).toEqual(records);
	});
});
