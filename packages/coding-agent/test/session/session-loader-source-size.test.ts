import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { FileSessionStorage, MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { statPathByHandle } from "@oh-my-pi/pi-coding-agent/utils/atomic-file";
import { skewPathIdentity } from "../fixtures/open-journal";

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
			expect(loaded.sourceIdentity?.ino).toBe(statPathByHandle(file)!.ino);
		} finally {
			swap.mockRestore();
		}
	},
);

it.each(["before read", "before read and append", "after read", "after read and append", "unchanged"])(
	"retains the matching identity for a wrapped small load: %s",
	async when => {
		using dir = TempDir.createSync("omp-small-wrapped-");
		const file = dir.join("session.jsonl");
		const next = dir.join("next.jsonl");
		const journal = (id: string) =>
			JSON.stringify({ type: "session", id, version: 3, cwd: dir.path(), timestamp: "t" }) + "\n";
		fs.writeFileSync(file, journal("first"));
		fs.writeFileSync(next, journal("other"));
		const replacedBeforeRead = when.startsWith("before read");
		const expected = replacedBeforeRead ? next : file;
		const { ino, dev } = statPathByHandle(expected)!;
		using _skew = skewPathIdentity(file);
		const storage = new FileSessionStorage();
		const read = storage.readText.bind(storage);
		storage.readText = async path => {
			if (replacedBeforeRead) fs.renameSync(next, file);
			const content = await read(path);
			if (when.startsWith("after read")) fs.renameSync(next, file);
			if (when.endsWith("and append"))
				fs.appendFileSync(file, JSON.stringify({ type: "custom", id: "tail", data: "café" }) + "\n");
			return content;
		};
		const result = await loadSessionFile(file, storage);
		const loadedId = replacedBeforeRead ? "other" : "first";
		expect(result.entries.map(entry => entry.id)).toEqual([loadedId]);
		expect(result.sourceSize).toBe(Buffer.byteLength(journal(loadedId)));
		expect(result.sourceIdentity).toMatchObject({ ino, dev });
	},
);

it("keeps wrapped bytes and records from one snapshot when a split character completes", async () => {
	using dir = TempDir.createSync("omp-growing-utf8-");
	const file = dir.join("journal.jsonl");
	const initial = JSON.stringify({ type: "session", version: 3, id: "split", timestamp: "t", cwd: dir.path() }) + "\n";
	fs.writeFileSync(file, initial);
	const storage = new FileSessionStorage();
	const read = storage.readText.bind(storage);
	const entry = Buffer.from(
		JSON.stringify({
			type: "message",
			id: "kept",
			parentId: null,
			message: { role: "user", content: "café", timestamp: 1 },
		}) + "\n",
	);
	const split = entry.indexOf(0xc3) + 1;
	storage.readText = async target => {
		fs.appendFileSync(file, entry.subarray(0, split));
		const text = await read(target);
		fs.appendFileSync(file, entry.subarray(split));
		return text;
	};
	const loaded = await loadSessionFile(file, storage);
	const bytes = Buffer.byteLength(initial) + (loaded.malformedRecords ? split : entry.length);
	expect(loaded.sourceSize).toBe(bytes);
	expect(loaded.entries.map(entry => entry.id)).toEqual(loaded.malformedRecords ? ["split"] : ["split", "kept"]);
});

it("binds a wrapped read to a replacement above the streaming threshold", async () => {
	using dir = TempDir.createSync("omp-wrapped-large-");
	const file = dir.join("session.jsonl");
	const next = dir.join("next.jsonl");
	fs.writeFileSync(file, "{}");
	const header = JSON.stringify({ type: "session", id: "large", version: 3, cwd: dir.path(), timestamp: "t" });
	fs.writeFileSync(next, header + "\n" + " ".repeat(8 * 1024 * 1024));
	const storage = new FileSessionStorage();
	const read = storage.readText.bind(storage);
	storage.readText = async target => {
		fs.renameSync(next, file);
		return read(target);
	};
	const loaded = await loadSessionFile(file, storage);
	expect(loaded.entries[0]?.id).toBe("large");
	expect(loaded.sourceIdentity?.ino).toBe(statPathByHandle(file)!.ino);
});

it.each(["directory", "denied"])("keeps a parsed snapshot if its wrapped path becomes unreadable: %s", async kind => {
	using dir = TempDir.createSync("omp-wrapped-gone-");
	const file = dir.join("session.jsonl");
	fs.writeFileSync(
		file,
		JSON.stringify({ type: "session", id: "snapshot", version: 3, cwd: dir.path(), timestamp: "t" }) + "\n",
	);
	const original = statPathByHandle(file)!;
	const storage = new FileSessionStorage();
	const read = storage.readText.bind(storage);
	const open = spyOn(fs, "openSync");
	storage.readText = async target => {
		const content = await read(target);
		if (kind === "denied")
			open.mockImplementationOnce(() => {
				throw Object.assign(new Error("replacement unreadable"), { code: "EACCES" });
			});
		else {
			fs.renameSync(file, file + ".old");
			fs.mkdirSync(file);
		}
		return content;
	};
	const loaded = await loadSessionFile(file, storage).finally(() => open.mockRestore());
	expect(loaded.entries[0]?.id).toBe("snapshot");
	expect(loaded.sourceIdentity?.ino).toBe(original.ino);
});

it.each(["missing", "directory", "grew then moved", "readable"])(
	"retains a wrapped incomplete UTF-8 snapshot after replacement: %s",
	async kind => {
		using dir = TempDir.createSync("omp-wrapped-invalidated-");
		const file = dir.join("session.jsonl");
		const data = Buffer.concat([
			Buffer.from(
				JSON.stringify({ type: "session", id: "original", version: 3, cwd: dir.path(), timestamp: "t" }) + "\n",
			),
			Buffer.from([0xc3]),
		]);
		fs.writeFileSync(file, kind === "grew then moved" ? data.subarray(0, -1) : data);
		const original = statPathByHandle(file)!;
		const storage = new FileSessionStorage();
		const read = storage.readText.bind(storage);
		storage.readText = async target => {
			if (kind === "grew then moved") fs.appendFileSync(file, data.subarray(-1));
			const content = await read(target);
			if (kind !== "readable") fs.renameSync(file, file + ".old");
			if (kind === "directory") fs.mkdirSync(file);
			return content;
		};
		const loaded = await loadSessionFile(file, storage);
		expect(loaded.entries[0]?.id).toBe("original");
		expect(loaded.malformedRecords).toBe(1);
		expect(loaded.sourceSize).toBe(data.byteLength);
		expect(loaded.sourceIdentity?.ino).toBe(original.ino);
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
	const originalIno = statPathByHandle(file)!.ino;
	const open = fs.promises.open.bind(fs.promises);
	const swap = spyOn(fs.promises, "open").mockImplementationOnce(async (...args) => {
		fs.renameSync(next, file);
		return open(...args);
	});
	try {
		const loaded = await loadSessionFile(file);
		const current = statPathByHandle(file)!;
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

it.each([
	{ name: "torn multibyte tail", tail: Buffer.from([0xc3]) },
	{ name: "invalid multibyte bytes", tail: Buffer.from([0xff, 0x80, 0xc3, 0x28]) },
])("records raw byte length for native and wrapped small loads: $name", async ({ tail }) => {
	using dir = TempDir.createSync("omp-source-size-tail-");
	const file = dir.join("session.jsonl");
	const header = JSON.stringify({ type: "session", id: "tail", version: 3, cwd: dir.path(), timestamp: "t" }) + "\n";
	const written = Buffer.concat([Buffer.from(header, "utf8"), tail]);
	fs.writeFileSync(file, written);
	const storage = new FileSessionStorage();
	const native = await loadSessionFile(file, storage);
	expect(native.sourceSize).toBe(written.length);
	storage.readText = storage.readText.bind(storage);
	const wrapped = await loadSessionFile(file, storage);
	expect(wrapped.sourceSize).toBe(written.length);
	expect(wrapped.sourceIdentity?.ino).toBe(statPathByHandle(file)!.ino);
	class MeasuredStorage extends FileSessionStorage {
		override statSync(path: string) {
			return super.statSync(path);
		}
	}
	const measured = await loadSessionFile(file, new MeasuredStorage());
	expect(measured.sourceSize).toBe(written.length);
	expect(measured.sourceIdentity?.ino).toBe(statPathByHandle(file)!.ino);
});
