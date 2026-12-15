import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

it("loads a virtual journal through a file storage subclass without requiring a host file", async () => {
	const content = JSON.stringify({ type: "session", id: "virtual", version: 3, timestamp: "t", cwd: "/c" }) + "\n";
	class VirtualStorage extends FileSessionStorage {
		override statSync() {
			return { size: Buffer.byteLength(content), mtimeMs: 0, mtime: new Date(0) };
		}
		override async readText() {
			return content;
		}
	}
	const loaded = await loadSessionFile("/virtual/session.jsonl", new VirtualStorage());
	expect(loaded.entries[0]?.id).toBe("virtual");
	expect(loaded.sourceIdentity).toBeUndefined();
});

it.each(["native", "wrapped read", "wrapped stat"])(
	"binds a streaming load to the file actually opened: %s",
	async mode => {
		using dir = TempDir.createSync("omp-stream-inode-");
		const file = dir.join("stream.jsonl");
		const next = dir.join("new.jsonl");
		fs.writeFileSync(file, "");
		fs.truncateSync(file, 8 * 1024 * 1024);
		fs.writeFileSync(
			next,
			JSON.stringify({ type: "session", id: "replacement", version: 3, cwd: dir.path(), timestamp: "t" }) + "\n",
		);
		const open = fs.promises.open.bind(fs.promises);
		const swap = spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
			fs.renameSync(next, file);
			return open(...args);
		});
		try {
			const storage = new FileSessionStorage();
			if (mode === "wrapped read") storage.readText = storage.readText.bind(storage);
			if (mode === "wrapped stat") storage.statSync = storage.statSync.bind(storage);
			const loaded = await loadSessionFile(file, storage);
			expect(loaded.entries[0]?.id).toBe("replacement");
			expect(loaded.sourceIdentity?.ino).toBe(fs.statSync(file, { bigint: true }).ino);
		} finally {
			swap.mockRestore();
		}
	},
);

it("binds a small native load to the descriptor actually read when the journal is replaced at open", async () => {
	using dir = TempDir.createSync("omp-small-inode-");
	const file = dir.join("small.jsonl");
	const next = dir.join("new.jsonl");
	const original =
		JSON.stringify({ type: "session", id: "original", version: 3, cwd: dir.path(), timestamp: "t" }) + "\n";
	const replacement =
		JSON.stringify({ type: "session", id: "replacement", version: 3, cwd: dir.path(), timestamp: "t" }) + "\n";
	fs.writeFileSync(file, original);
	fs.writeFileSync(next, replacement);
	const originalIno = fs.statSync(file, { bigint: true }).ino;
	const open = fs.promises.open.bind(fs.promises);
	const swap = spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
		fs.renameSync(next, file);
		return open(...args);
	});
	try {
		const loaded = await loadSessionFile(file);
		const current = fs.statSync(file, { bigint: true });
		expect(loaded.entries[0]?.id).toBe("replacement");
		expect(loaded.sourceSize).toBe(Buffer.byteLength(replacement, "utf8"));
		expect(loaded.sourceIdentity?.ino).toBe(current.ino);
		expect(loaded.sourceIdentity?.dev).toBe(current.dev);
		expect(loaded.sourceIdentity?.ino).not.toBe(originalIno);
	} finally {
		swap.mockRestore();
	}
});

/** Storage whose stat lags its content, simulating an interleaving appender. */
class SkewedStorage extends MemorySessionStorage {
	override statSync(path: string) {
		const stat = super.statSync(path);
		return { ...stat, size: Math.max(0, stat.size - 12) };
	}
}

it("loadSessionFile sourceSize describes the snapshot actually read, and is null for a missing path", async () => {
	const storage = new SkewedStorage();
	const content = `${JSON.stringify({ type: "session", id: "s1", version: 1, timestamp: "t", cwd: "/c" })}\n${JSON.stringify({ type: "message", id: "m1" })}\n`;
	storage.writeTextSync("/s/l.jsonl", content);
	const loaded = await loadSessionFile("/s/l.jsonl", storage);
	expect(loaded.entries.length).toBeGreaterThan(0);
	expect(loaded.sourceSize).toBe(Buffer.byteLength(content, "utf8"));
	expect(await loadSessionFile("/s/missing.jsonl", storage)).toMatchObject({ sourceSize: null, entries: [] });
});
