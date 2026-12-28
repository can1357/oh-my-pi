/** `--continue` and RPC `open_session` pick the newest session with content without reading the rest of the directory. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { findRpcOpenSessionTarget, type RpcOpenSessionSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { useTempAgentDir, writeJsonl } from "../helpers/session-dirs-3";

const SESSIONS = 200;
const START = Date.UTC(2026, 0, 1);

describe("continuing the newest session", () => {
	const dirs = useTempAgentDir("omp-continue-newest-");
	let sessionDir: string;
	let read: Set<string>;

	/** A session created and last written `minute` minutes after {@link START}, answered unless it is `empty`. */
	async function session(minute: number, options: { empty?: boolean; writtenAt?: Date } = {}): Promise<string> {
		const createdAt = new Date(START + minute * 60_000);
		const timestamp = createdAt.toISOString();
		const id = Bun.randomUUIDv7();
		const turn = (entryId: string, parentId: string | null, message: object) => ({
			type: "message",
			id: entryId,
			parentId,
			timestamp,
			message: { ...message, timestamp: createdAt.getTime() },
		});
		const file = await writeJsonl(path.join(sessionDir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`), [
			{ type: "session", version: 3, id, timestamp, cwd: dirs.cwd },
			...(options.empty
				? []
				: [
						turn("00000001", null, { role: "user", content: `prompt ${minute}` }),
						turn("00000002", "00000001", { role: "assistant", content: [{ type: "text", text: "done" }] }),
					]),
		]);
		const writtenAt = options.writtenAt ?? createdAt;
		await fs.utimes(file, writtenAt, writtenAt);
		return file;
	}

	beforeEach(async () => {
		sessionDir = path.join(dirs.dir, "sessions-here");
		await fs.mkdir(sessionDir);
		read = new Set();
		const readTextSlices = FileSessionStorage.prototype.readTextSlices;
		vi.spyOn(FileSessionStorage.prototype, "readTextSlices").mockImplementation(function (
			this: FileSessionStorage,
			file,
			prefixBytes,
			suffixBytes,
		) {
			read.add(file);
			return readTextSlices.call(this, file, prefixBytes, suffixBytes);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("--continue and open_session skip newer empty sessions and leave the older ones unread", async () => {
		for (let minute = 0; minute < SESSIONS - 3; minute++) await session(minute);
		const newest = await session(SESSIONS - 3);
		await session(SESSIONS - 2, { empty: true });
		await session(SESSIONS - 1, { empty: true });

		const manager = await SessionManager.continueRecent(dirs.cwd, sessionDir);
		try {
			expect(manager.getSessionFile()).toBe(newest);
			expect(read.size).toBeLessThanOrEqual(16);

			read.clear();
			const active = { sessionFile: path.join(dirs.dir, "active.jsonl"), messages: [] };
			const target = await findRpcOpenSessionTarget(active as unknown as RpcOpenSessionSession, { sessionDir });
			expect(target).toMatchObject({ resume: newest, alreadyOpen: false });
			expect(read.size).toBeLessThanOrEqual(16);
		} finally {
			await manager.close();
		}
	});

	it("takes the last created of the sessions written in the same millisecond", async () => {
		const writtenAt = new Date(START + SESSIONS * 60_000);
		await session(1, { writtenAt });
		const lastCreated = await session(3, { writtenAt });
		await session(2, { writtenAt });

		const manager = await SessionManager.continueRecent(dirs.cwd, sessionDir);
		expect(manager.getSessionFile()).toBe(lastCreated);
		await manager.close();
	});
});
