import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { MemorySessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";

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

// `omp --fork <(zcat session.jsonl.gz)`
it.skipIf(process.platform === "win32")("loadSessionFile reads a pipe, which reports no size, to its end", async () => {
	using temp = TempDir.createSync("omp-piped-session-");
	const content = `${JSON.stringify({ type: "session", id: "s1", version: 1, timestamp: "t", cwd: "/c" })}\n${JSON.stringify({ type: "message", id: "m1" })}\n`;
	const source = temp.join("source.jsonl");
	fs.writeFileSync(source, content);
	const pipe = temp.join("pipe.jsonl");
	expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
	await using _writer = Bun.spawn(["bash", "-c", 'cat "$1" > "$2"', "bash", source, pipe]);
	const loaded = await loadSessionFile(pipe);
	expect(loaded.entries.map(entry => entry.type)).toEqual(["session", "message"]);
	expect(loaded.sourceSize).toBe(Buffer.byteLength(content, "utf8"));
});
