/**
 * A U+FEFF that a read from an offset starts at is the transcript's own
 * character, not a byte order mark: on SQL storage the text of `readTextFrom`
 * and the tail of `readTextSlices` keep it, so the text is that of the bytes
 * read, and a reader that counts its bytes (the Agent Hub roster's window read)
 * goes on from the byte where it stopped.
 */
import { SQL } from "bun";
import { expect, it } from "bun:test";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";

it("keeps a U+FEFF that a read from an offset starts at", async () => {
	const header = JSON.stringify({ type: "session", version: 3, id: "bom", timestamp: "t0", cwd: "/cwd" });
	const record = JSON.stringify({ type: "custom", customType: "pad", id: "pad", parentId: null, data: "\uFEFFp" });
	const body = `${header}\n${record}\n`;
	const rest = body.slice(body.indexOf("\uFEFF"));
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText("/s/bom.jsonl", body);
		expect({
			from: await storage.readTextFrom("/s/bom.jsonl", Buffer.byteLength(body) - Buffer.byteLength(rest)),
			tail: (await storage.readTextSlices("/s/bom.jsonl", 0, Buffer.byteLength(rest)))[1],
		}).toEqual({ from: { text: rest, size: Buffer.byteLength(body) }, tail: rest });
	} finally {
		await client.end();
	}
});
