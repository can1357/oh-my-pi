import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	getRecentSessions,
	listSessions,
	listSessionsForPicker,
} from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	lookupSessionTitle,
	recordSessionTitle,
	recordSessionTitles,
} from "@oh-my-pi/pi-coding-agent/session/session-index";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { useTempAgentDir, writeJsonl } from "../helpers/session-dirs-3";
import { makeAssistantMessage } from "../session-manager/helpers";

type SessionRead = [method: string, file: string, ...windows: number[]];

/** Records real file-storage reads while retaining the title-index path's instanceof check. */
class ReadCountingStorage extends FileSessionStorage {
	readonly reads: SessionRead[] = [];

	override readText(file: string): Promise<string> {
		this.reads.push(["readText", file]);
		return super.readText(file);
	}

	override readTextSync(file: string): string {
		this.reads.push(["readTextSync", file]);
		return super.readTextSync(file);
	}

	override readTextSlices(file: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		this.reads.push(["readTextSlices", file, prefixBytes, suffixBytes]);
		return super.readTextSlices(file, prefixBytes, suffixBytes);
	}

	override scanLines(file: string, visit: (line: string) => boolean): Promise<void> {
		this.reads.push(["scanLines", file]);
		return super.scanLines(file, visit);
	}
}

/** Indexed welcome candidates still validate their current header; legacy scans backfill their titles. */
describe("recent sessions title index", () => {
	const dirs = useTempAgentDir("omp-recent-titles-");

	it("omits an indexed session once its file no longer holds a session header", async () => {
		const session = SessionManager.create(dirs.cwd);
		session.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		await session.setSessionName("Indexed title", "user");
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const sessionFile = session.getSessionFile()!;
		await session.close();
		expect(await getRecentSessions(path.dirname(sessionFile))).toMatchObject([
			{ name: "Indexed title", path: sessionFile },
		]);
		fs.truncateSync(sessionFile, 0);

		expect(lookupSessionTitle(session.getSessionId())).toBe("Indexed title");
		expect(await getRecentSessions(path.dirname(sessionFile))).toEqual([]);
	});

	it("header-scans unindexed files in mtime order up to the limit, naming untitled ones by first prompt, and backfills the index", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		const writeSession = async (timestamp: string, title: string | undefined, prompt: string) => {
			const id = Bun.randomUUIDv7();
			const file = await writeJsonl(path.join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`), [
				{ type: "session", version: 4, id, timestamp, cwd: dirs.cwd, title },
				{ type: "message", id: "m1", parentId: null, message: { role: "user", content: prompt, timestamp: 1 } },
			]);
			fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
			return file;
		};
		await writeSession("2024-01-01T00:00:00.000Z", "Oldest", "old prompt");
		const middle = await writeSession("2024-02-01T00:00:00.000Z", undefined, "middle prompt");
		const newest = await writeSession("2024-03-01T00:00:00.000Z", "Newest", "new prompt");

		expect(await getRecentSessions(sessionDir, 2)).toMatchObject([
			{ path: newest, name: "Newest" },
			{ path: middle, name: "middle prompt" },
		]);
		const newestId = path.basename(newest, ".jsonl").split("_").at(-1)!;
		expect(lookupSessionTitle(newestId)).toBe("Newest");
		expect(await getRecentSessions(sessionDir, 1)).toMatchObject([{ path: newest, name: "Newest" }]);
	});

	it("refreshes a stale indexed title from the same header the real open adopts", async () => {
		const id = Bun.randomUUIDv7();
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		const file = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
		await Bun.write(
			file,
			serializeTitleSlot({ title: "Current title", updatedAt: "2024-01-01T00:00:00.000Z" }) +
				JSON.stringify({
					type: "session",
					version: 4,
					id,
					timestamp: "2024-01-01T00:00:00.000Z",
					cwd: dirs.cwd,
					title: "Old header title",
				}) +
				"\n",
		);
		recordSessionTitle(id, "Stale index title");
		const opened = await SessionManager.open(file, sessionDir, new FileSessionStorage(), {
			suppressBreadcrumb: true,
		});
		try {
			expect(opened.getSessionName()).toBe("Current title");
			expect(await getRecentSessions(sessionDir)).toMatchObject([{ path: file, name: opened.getSessionName() }]);
			expect(lookupSessionTitle(id)).toBe("Current title");
		} finally {
			await opened.close();
		}
	});

	it("reads an indexed file whose header the 4 KiB prefix cannot settle once, until the file changes", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		const timestamp = "2024-01-01T00:00:00.000Z";
		const [longId, brokenId] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
		const fileOf = (id: string) => path.join(sessionDir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
		const longHeader = (title: string) => ({
			type: "session",
			version: 4,
			id: longId,
			timestamp,
			cwd: dirs.cwd,
			additionalDirectories: [path.join(dirs.cwd, "d".repeat(5000))],
			title,
		});
		const message = {
			type: "message",
			id: "m1",
			parentId: null,
			message: { role: "user", content: "hi", timestamp: 1 },
		};
		await writeJsonl(fileOf(longId), [longHeader("Long header"), message]);
		await Bun.write(
			fileOf(brokenId),
			`{"type":"session","id":"${brokenId}","cwd":"${"x".repeat(5000)}\n${JSON.stringify(message)}\n`,
		);
		recordSessionTitle(longId, "Long header");
		recordSessionTitle(brokenId, "Broken header");

		const storage = new ReadCountingStorage();
		const rows = [{ path: fileOf(longId), name: "Long header" }];
		expect(await getRecentSessions(sessionDir, 4, storage)).toMatchObject(rows);
		const wholeReads = storage.reads.filter(([method]) => method === "readText").map(([, file]) => file);
		expect(wholeReads.sort()).toEqual([fileOf(longId), fileOf(brokenId)].sort());

		storage.reads.length = 0;
		expect(await getRecentSessions(sessionDir, 4, storage)).toMatchObject(rows);
		expect(storage.reads).toEqual([]);

		await writeJsonl(fileOf(longId), [longHeader("Renamed"), message]);
		expect(await getRecentSessions(sessionDir, 4, storage)).toMatchObject([
			{ path: fileOf(longId), name: "Renamed" },
		]);
	});

	it("reads exactly four 4 KiB headers and no other content for fifty valid indexed sessions", async () => {
		const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
		const titles = new Map<string, string>();
		const files: string[] = [];
		for (let index = 0; index < 50; index++) {
			const id = Bun.randomUUIDv7();
			const timestamp = new Date(Date.UTC(2024, 0, 1, 0, index)).toISOString();
			const title = `Indexed ${index}`;
			const file = await writeJsonl(path.join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`), [
				{ type: "session", version: 4, id, timestamp, cwd: dirs.cwd, title },
				{
					type: "message",
					id: "m1",
					parentId: null,
					message: { role: "user", content: `prompt ${index}`, timestamp: 1 },
				},
			]);
			fs.utimesSync(file, new Date(timestamp), new Date(timestamp));
			titles.set(id, title);
			files.push(file);
		}
		recordSessionTitles(titles);
		const storage = new ReadCountingStorage();
		const recent = await getRecentSessions(sessionDir, 4, storage);
		const newest = files.slice(-4).reverse();
		expect(recent.map(row => ({ path: row.path, name: row.name }))).toEqual(
			newest.map((file, rank) => ({ path: file, name: `Indexed ${49 - rank}` })),
		);
		expect(storage.reads).toEqual(newest.map((file): SessionRead => ["readTextSlices", file, 4096, 0]));
	});

	for (const surface of ["directory", "indexed picker"] as const) {
		it(`${surface} reuses one head/tail read per ordinary session, including a leading BOM`, async () => {
			const sessionDir = SessionManager.getDefaultSessionDir(dirs.cwd);
			const files: string[] = [];
			for (let index = 0; index < 8; index++) {
				const id = Bun.randomUUIDv7();
				const timestamp = "2024-01-01T00:00:00.000Z";
				const file = path.join(sessionDir, `2024-01-01T00-00-00-000Z_${id}.jsonl`);
				const entries = [
					{ type: "session", version: 4, id, timestamp, cwd: dirs.cwd, title: "old header title" },
					{
						type: "message",
						id: "u1",
						parentId: null,
						message: { role: "user", content: "prompt", timestamp: 1 },
					},
					{ type: "message", id: "a1", parentId: "u1", message: makeAssistantMessage() },
				];
				await Bun.write(
					file,
					(index % 2 === 0 ? "\uFEFF" : "") +
						serializeTitleSlot({ title: "current title", updatedAt: timestamp }) +
						`${entries.map(entry => JSON.stringify(entry)).join("\n")}\n`,
				);
				recordSessionTitle(id, "stale indexed title");
				files.push(file);
			}
			const storage = new ReadCountingStorage();
			if (surface === "directory") {
				expect((await listSessions(sessionDir, storage)).map(row => row.title)).toEqual(
					Array(8).fill("current title"),
				);
			} else {
				const listing = await listSessionsForPicker(sessionDir, storage, new Set());
				expect(listing.sessions.map(row => row.title)).toEqual(Array(8).fill("current title"));
				expect((await listing.complete).map(row => row.title)).toEqual(Array(8).fill("current title"));
			}
			expect(storage.reads).toHaveLength(files.length);
			expect(storage.reads.map(read => read[1]).sort()).toEqual(files.sort());
			for (const [method, , prefix, suffix] of storage.reads) {
				expect([method, prefix, suffix]).toEqual(["readTextSlices", 4096, 32768]);
			}
		});
	}
});
