import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { collectThreads } from "@oh-my-pi/pi-coding-agent/memories";
import {
	closeMemoryDb,
	type MemoryThread,
	openMemoryDb,
	upsertThreads,
} from "@oh-my-pi/pi-coding-agent/memories/storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";

describe("collectThreads", () => {
	let tempDir: string;
	const collect = (activeThreadId?: string) =>
		collectThreads(
			{
				sessionManager: { getSessionDir: () => tempDir, getCwd: () => tempDir, getSessionId: () => "current" },
			} as unknown as AgentSession,
			activeThreadId,
		);
	const header = (id: string, cwd: string) => `${JSON.stringify({ type: "session", id, cwd })}\n`;
	const summary = async (activeThreadId?: string) =>
		(await collect(activeThreadId)).map(t => [t.id, t.cwd, t.sourceKind]).sort();

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-collect-threads-test-"));
	});

	afterEach(async () => {
		setSystemTime();
		await fs.rm(tempDir, { recursive: true, force: true });
	});

	/** Runs `act` with the clock `offsetMs` past the change time of `file`: the moment a startup takes its stamps. */
	async function stampedAt<T>(file: string, offsetMs: number, act: () => Promise<T>): Promise<T> {
		const { ctimeMs } = await fs.stat(file, { bigint: true });
		setSystemTime(new Date(Number(ctimeMs) + offsetMs));
		try {
			return await act();
		} finally {
			setSystemTime();
		}
	}

	it("parses session headers, skips the active thread and non-jsonl files, and degrades malformed entries", async () => {
		await Bun.write(
			path.join(tempDir, "sess-1.jsonl"),
			`${header("custom-id-1", "/projects/my-app")}{"type":"user"}\n`,
		);
		await Bun.write(path.join(tempDir, "active.jsonl"), header("active-thread", "/work"));
		await Bun.write(path.join(tempDir, "notes.txt"), "not a session");
		await Bun.write(path.join(tempDir, "broken.jsonl"), "{invalid json\n");
		// A malformed file degrades to its filename as id and an empty cwd.
		const broken = ["broken", "", "cli"];
		expect(await summary("active-thread")).toEqual([broken, ["custom-id-1", "/projects/my-app", "cli"]]);
	});

	it("falls back to a full read when the header crosses the head-cap boundary", async () => {
		const longTitle = `${JSON.stringify({ type: "title", title: "a".repeat(65530) })}\n`;
		await Bun.write(
			path.join(tempDir, "padded.jsonl"),
			`${longTitle}${header("boundary-id", "/boundary/dir")}tail\n`,
		);
		expect(await summary()).toEqual([["boundary-id", "/boundary/dir", "cli"]]);
	});

	it("extracts the header of a large session without reading its whole body", async () => {
		const filePath = path.join(tempDir, "big-session.jsonl");
		const body = `${JSON.stringify({ type: "assistant", message: "x".repeat(1000) })}\n`.repeat(250);
		await Bun.write(filePath, header("big-id", "/big/project") + body);
		const originalFile = Bun.file.bind(Bun);
		const fileSpy = spyOn(Bun, "file").mockImplementation(((arg: string, options?: BlobPropertyBag) => {
			const file = originalFile(arg, options);
			if (arg === filePath) {
				file.text = async () => {
					throw new Error("full session body read");
				};
			}
			return file;
		}) as typeof Bun.file);
		try {
			expect(await summary()).toEqual([["big-id", "/big/project", "cli"]]);
		} finally {
			fileSpy.mockRestore();
		}
	});

	// If this regresses, every memory startup reads the header of every past session again.
	it("reads the header of only the sessions the memory store lacks or that changed", async () => {
		const session = {
			sessionManager: { getSessionDir: () => tempDir, getCwd: () => tempDir, getSessionId: () => "current" },
		} as unknown as AgentSession;
		const knownFile = path.join(tempDir, "known.jsonl");
		await Bun.write(knownFile, header("known-id", "/work"));
		const lateFile = path.join(tempDir, "late.jsonl");
		await Bun.write(lateFile, "");
		const db = openMemoryDb(path.join(tempDir, "state.db"));
		try {
			upsertThreads(db, await stampedAt(knownFile, 3_000, () => collectThreads(session, undefined, db)));
			await Bun.write(lateFile, header("late-id", "/late"));
			const reads = spyOn(Bun, "file");
			let threads: MemoryThread[];
			let readPaths: unknown[];
			try {
				threads = await collectThreads(session, undefined, db);
			} finally {
				readPaths = reads.mock.calls.map(call => call[0]);
				reads.mockRestore();
			}

			expect(readPaths).toEqual([lateFile]);
			expect(threads.map(thread => [thread.id, thread.cwd]).sort()).toEqual([
				["known-id", "/work"],
				["late-id", "/late"],
			]);
		} finally {
			closeMemoryDb(db);
		}
	});

	// If this regresses, a session moved to another project keeps the old project in memory for good: a move leaves
	// the file at its path with the same size and its old modification time, the header padded to fit.
	it("reads again a known session moved in place to another project", async () => {
		const session = {
			sessionManager: { getSessionDir: () => tempDir, getCwd: () => tempDir, getSessionId: () => "current" },
		} as unknown as AgentSession;
		const movedFile = path.join(tempDir, "moved.jsonl");
		await Bun.write(movedFile, header("moved-id", "/before"));
		const wholeSecond = new Date(Math.floor(Date.now() / 1000) * 1000 - 10_000);
		await fs.utimes(movedFile, wholeSecond, wholeSecond);
		const db = openMemoryDb(path.join(tempDir, "state.db"));
		try {
			upsertThreads(db, await stampedAt(movedFile, 3_000, () => collectThreads(session, undefined, db)));
			const before = await fs.stat(movedFile);
			// File times advance at the clock's granularity; past it, the rewrite gets a later change time.
			await Bun.sleep(20);
			await Bun.write(movedFile, header("moved-id", "/after_"));
			await fs.utimes(movedFile, before.atime, before.mtime);
			const after = await fs.stat(movedFile);

			const threads = await collectThreads(session, undefined, db);

			expect([after.mtimeMs, after.size]).toEqual([before.mtimeMs, before.size]);
			expect(threads.map(thread => [thread.id, thread.cwd])).toEqual([["moved-id", "/after_"]]);
		} finally {
			closeMemoryDb(db);
		}
	});

	// If this regresses, a session rewritten at the same size within the file system's clock tick of the startup that
	// read it keeps the old header's project: the rewrite leaves its stamp as it was.
	it("reads again a session whose stamps were taken within 2 s of its change time, or before it", async () => {
		const session = {
			sessionManager: { getSessionDir: () => tempDir, getCwd: () => tempDir, getSessionId: () => "current" },
		} as unknown as AgentSession;
		const file = path.join(tempDir, "racy.jsonl");
		await Bun.write(file, header("racy-id", "/work"));
		const db = openMemoryDb(path.join(tempDir, "state.db"));
		try {
			const readAgainAfter = async (offsetMs: number) => {
				upsertThreads(db, await stampedAt(file, offsetMs, () => collectThreads(session, undefined, db)));
				const reads = spyOn(Bun, "file");
				try {
					await collectThreads(session, undefined, db);
					const readPaths: unknown[] = reads.mock.calls.map(call => call[0]);
					return readPaths.includes(file);
				} finally {
					reads.mockRestore();
				}
			};

			// 100 ms either side of the 2 s window: the clock stays where stampedAt sets it, and the change time loses
			// under 1 ms to whole milliseconds, so a window off 2 s by more than 100 ms fails one of the two.
			expect([await readAgainAfter(1_900), await readAgainAfter(-10_000), await readAgainAfter(2_100)]).toEqual([
				true,
				true,
				false,
			]);
		} finally {
			closeMemoryDb(db);
		}
	});
});
