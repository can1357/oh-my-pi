import { beforeEach, describe, expect, test } from "bun:test";
import { MemorySessionStorage, readSessionTextFrom } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";

describe("MemorySessionStorage indexed mirror", () => {
	const path = "/virtual/session.jsonl";
	let storage: MemorySessionStorage;
	beforeEach(() => {
		storage = new MemorySessionStorage();
	});

	async function appendChunks(...parts: string[]): Promise<void> {
		const writer = storage.openWriter(path, { flags: "w" });
		try {
			for (const part of parts) await writer.append(part);
		} finally {
			await writer.close();
		}
	}

	test("appends across repeated materialization and tracks bytes", async () => {
		const writer = storage.openWriter(path, { flags: "w" });
		try {
			await writer.append("first\n");
			await writer.append("second\n");
			expect(await storage.readText(path)).toBe("first\nsecond\n");
			await writer.append("third\n");
			expect(await storage.readText(path)).toBe("first\nsecond\nthird\n");
			expect(storage.statSync(path).size).toBe(19);
		} finally {
			await writer.close();
		}
	});

	test("slices across chunks and caps the budget at the file size", async () => {
		await appendChunks("alpha\n", "bravo\n", "charlie\n");
		expect(await storage.readTextSlices(path, 10, 10)).toEqual(["alpha\nbrav", "o\ncharlie\n"]);
		expect(await storage.readTextSlices(path, 0, 100)).toEqual(["", "alpha\nbravo\ncharlie\n"]);
		expect(await storage.readTextSlices(path, 0, 0)).toEqual(["", ""]);
	});

	test("slices by bytes even when the cut splits a UTF-8 character", async () => {
		await appendChunks("é\n", "日本\n");
		expect(storage.statSync(path).size).toBe(10);
		expect(await storage.readTextSlices(path, 4, 5)).toEqual(["é\n�", "�本\n"]);
		expect(await storage.readTextSlices(path, 0, 4)).toEqual(["", "本\n"]);
	});

	test("keeps a U+FEFF that a read from an offset starts at", async () => {
		const header = JSON.stringify({ type: "session", id: "s", timestamp: "t", cwd: "/repo" });
		const record = JSON.stringify({ type: "custom", customType: "pad", id: "pad", parentId: null, data: "\uFEFFp" });
		const body = `${header}\n${record}\n`;
		const rest = body.slice(body.indexOf("\uFEFF"));
		const offset = Buffer.byteLength(body) - Buffer.byteLength(rest);
		// One chunk, so each read below starts inside it.
		storage.writeTextSync(path, body);

		expect({
			from: await readSessionTextFrom(storage, path, offset),
			tail: (await storage.readTextSlices(path, 0, Buffer.byteLength(rest)))[1],
		}).toEqual({ from: { text: rest, size: Buffer.byteLength(body) }, tail: rest });
	});

	test("writeTextSync resets the chunks and byte counter (overwrite semantics)", async () => {
		storage.writeTextSync(path, "abcdef");
		expect(storage.statSync(path).size).toBe(6);
		storage.writeTextSync(path, "xy");
		expect(storage.statSync(path).size).toBe(2);
		expect(await storage.readText(path)).toBe("xy");
	});

	test("updateSessionTitle replaces the fixed slot and preserves the tail", async () => {
		const tail = `${JSON.stringify({ type: "session", id: "s", timestamp: "t", cwd: "/repo" })}\n`;
		storage.writeTextSync(path, `${serializeTitleSlot({ title: "Old", source: "auto", updatedAt: "t1" })}${tail}`);

		await storage.updateSessionTitle(path, { title: "New", source: "user", updatedAt: "t2" });

		const content = await storage.readText(path);
		const [slotLine, ...rest] = content.split("\n");
		expect(JSON.parse(slotLine)).toMatchObject({ type: "title", title: "New", source: "user", updatedAt: "t2" });
		expect(rest.join("\n")).toBe(tail);
	});

	test("updateSessionTitle preserves the memory storage missing-file error", async () => {
		await expect(
			storage.updateSessionTitle("/virtual/missing.jsonl", { title: "New", updatedAt: "t2" }),
		).rejects.toThrow("File not found: /virtual/missing.jsonl");
	});
});
