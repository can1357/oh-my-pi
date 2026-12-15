import { expect, it } from "bun:test";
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
