import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONPTY_CHUNK_BYTES, chunkForConPTY, streamSink } from "@oh-my-pi/pi-tui/driver/output/sink";

function fakeStream() {
	const writes: string[] = [];
	return {
		writes,
		stream: { write: (data: string) => (writes.push(data), true), writableLength: 42, once: () => {} },
	};
}

describe("streamSink", () => {
	it("splits large writes for a ConPTY host at line terminators, keeping every byte", () => {
		const row = `\x1b[2;1Hrow ${"é".repeat(30)}\r`;
		const text = row.repeat(1 + Math.floor(CONPTY_CHUNK_BYTES / Buffer.byteLength(row)));
		const { writes, stream } = fakeStream();
		streamSink(stream, { conpty: () => true }).write(text);
		expect(writes).toHaveLength(2);
		expect(writes.join("")).toBe(text);
		for (const chunk of writes) {
			expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(CONPTY_CHUNK_BYTES);
			expect(chunk).toEndWith("\r");
		}
	});

	it("never splits a CRLF pair or a surrogate pair", () => {
		const text = `${"a".repeat(9)}\r\n${"😀".repeat(10)}`;
		const chunks = chunkForConPTY(text, 10);
		for (const chunk of chunks) {
			expect(chunk.endsWith("\r")).toBe(false);
			expect(/[\ud800-\udbff]$/.test(chunk)).toBe(false);
		}
		expect(chunks.join("")).toBe(text);
	});

	it("writes once outside ConPTY and reports the backlog", () => {
		const { writes, stream } = fakeStream();
		const sink = streamSink(stream, { conpty: () => false });
		sink.write("x".repeat(CONPTY_CHUNK_BYTES * 2));
		expect(writes).toHaveLength(1);
		expect(sink.pending()).toBe(42);
	});

	it("logs writes to PI_TUI_WRITE_LOG with clipboard payloads reduced to their length", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ui-sink-"));
		const log = path.join(dir, "writes.log");
		try {
			const { stream } = fakeStream();
			streamSink(stream, { logPath: log }).write("a\x1b]52;c;c2VjcmV0\x07b");
			expect(fs.readFileSync(log, "utf8")).toBe("a\x1b]52;c;<8 bytes>\x07b");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
