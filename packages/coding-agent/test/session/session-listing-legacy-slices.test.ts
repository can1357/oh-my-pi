import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { recordSessionTitle } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { getRecentSessions, listSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { useTempAgentDir } from "../helpers/session-dirs-3";

const timestamp = "2024-01-01T00:00:00.000Z";
const STREAMED_BYTES = 8 * 1024 * 1024;

interface BoundaryCase {
	name: string;
	marks: number;
	slot?: boolean;
	padding?: number;
	firstLine?: string;
	streamed?: boolean;
}

/**
 * Where a 4 KiB listing prefix differs from what a real load parses: file text reads drop one leading BOM before a
 * header or title slot, while loads of at least 8 MiB stream the file's bytes; a header can run past the prefix; and
 * the prefix cannot show whether a BOM preceded a blank or whitespace-only streamed first line.
 */
const cases: BoundaryCase[] = [
	{ name: "one BOM header", marks: 1 },
	{ name: "two BOM header", marks: 2 },
	{ name: "one BOM physical slot", marks: 1, slot: true },
	{ name: "two BOM physical slot", marks: 2, slot: true },
	{ name: "one BOM header beyond 4 KiB", marks: 1, padding: 5000 },
	{ name: "two BOM header beyond 4 KiB", marks: 2, padding: 5000 },
	{ name: "two BOM slot with header beyond 4 KiB", marks: 2, slot: true, padding: 5000 },
	{ name: "two BOM slot with header beyond 1 MiB", marks: 2, slot: true, padding: 1024 * 1024 + 100 },
	{ name: "streamed two BOM header", marks: 2, streamed: true },
	{ name: "streamed three BOM header", marks: 3, streamed: true },
	{ name: "streamed two BOM physical slot", marks: 2, slot: true, streamed: true },
	{ name: "streamed blank first line", marks: 0, firstLine: "\n", streamed: true },
	{ name: "streamed one BOM before blank first line", marks: 1, firstLine: "\n", streamed: true },
	{ name: "streamed one BOM before whitespace first line", marks: 1, firstLine: " \t\r\n", streamed: true },
	{ name: "streamed two BOM before blank first line", marks: 2, firstLine: "\n", streamed: true },
];

function sessionBody(id: string, cwd: string, boundary: BoundaryCase): string {
	const header = JSON.stringify({
		type: "session",
		version: 4,
		id,
		timestamp,
		cwd,
		pad: "p".repeat(boundary.padding ?? 0),
		title: "header title",
	});
	const turns = [
		{ role: "user", content: "boundary prompt", timestamp: 1 },
		{ role: "assistant", content: [{ type: "text", text: "answer" }], stopReason: "stop", timestamp: 2 },
	].map((message, index) =>
		JSON.stringify({ type: "message", id: `m${index}`, parentId: index ? "m0" : null, timestamp, message }),
	);
	const slot = boundary.slot ? serializeTitleSlot({ title: "slot title", source: "user", updatedAt: timestamp }) : "";
	const body = `${"\uFEFF".repeat(boundary.marks)}${boundary.firstLine ?? ""}${slot}${header}\n${turns.join("\n")}\n`;
	return boundary.streamed ? body + " ".repeat(STREAMED_BYTES + 1 - Buffer.byteLength(body)) : body;
}

describe("file listings adopt the loaded header across BOM, prefix and stream boundaries", () => {
	const dirs = useTempAgentDir("omp-listing-boundaries-");
	for (const boundary of cases) {
		it(`${boundary.name}: directory and indexed welcome rows match the real loader`, async () => {
			const storage = new FileSessionStorage();
			const id = Bun.randomUUIDv7();
			const dir = SessionManager.getDefaultSessionDir(dirs.cwd);
			const file = path.join(dir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
			await storage.writeText(file, sessionBody(id, dirs.cwd, boundary));
			recordSessionTitle(id, "stale indexed title");

			const loaded = await loadSessionFile(file, storage);
			const adopted = loaded.entries[0];
			const valid = adopted?.type === "session";
			const title = valid && adopted.title?.trim() ? adopted.title : undefined;
			expect((await listSessions(dir, storage)).map(row => ({ id: row.id, title: row.title }))).toEqual(
				valid ? [{ id: adopted.id, title }] : [],
			);
			expect((await getRecentSessions(dir, 4, storage)).map(row => ({ path: row.path, name: row.name }))).toEqual(
				valid ? [{ path: file, name: title?.trim() || "boundary prompt" }] : [],
			);
		});
	}
});
