import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { findSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import * as sessionLoader from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	lastSessionTransfer,
	markSessionMoved,
	packSession,
	unpackSession,
} from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { setAgentDir } from "@oh-my-pi/pi-utils";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { makeAssistantMessage } from "./session-manager/helpers";

async function userTexts(file: string): Promise<string[]> {
	return (await loadEntriesFromFile(file)).flatMap(entry =>
		entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string"
			? [entry.message.content]
			: [],
	);
}

async function appendTurn(session: SessionManager, text: string): Promise<void> {
	session.appendMessage({ role: "user", content: text, timestamp: Date.now() });
	session.appendMessage(makeAssistantMessage());
	await session.flush();
	await session.close();
}

describe("omp session unpack against a local copy", () => {
	const dirs = useTempAgentDir("omp-session-transfer-copy-");

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** A one-turn laptop session packed to `out.tar`; returns its file and id. */
	async function laptopSessionPacked(): Promise<{ file: string; id: string }> {
		const session = SessionManager.create(dirs.cwd);
		await appendTurn(session, "first");
		const file = session.getSessionFile()!;
		await packSession(file, path.join(dirs.dir, "out.tar"));
		return { file, id: session.getSessionId() };
	}

	/** Unpacks `out.tar` on the cloud, adds a turn, and packs it back to `back.tar`; returns the cloud cwd. */
	async function continueOnCloud(): Promise<string> {
		const laptopAgent = dirs.dir;
		const cloudCwd = path.join(dirs.dir, "cloud", "project");
		fs.mkdirSync(cloudCwd, { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		const unpacked = await unpackSession(path.join(dirs.dir, "out.tar"), { cwd: cloudCwd });
		await appendTurn(await SessionManager.open(unpacked.sessionFile), "cloud work");
		await packSession(unpacked.sessionFile, path.join(dirs.dir, "back.tar"));
		setAgentDir(laptopAgent);
		return cloudCwd;
	}

	/** {@link continueOnCloud}, then unpacks `back.tar` on the laptop. */
	async function roundTripThroughCloud() {
		const cloudCwd = await continueOnCloud();
		return { cloudCwd, result: await unpackSession(path.join(dirs.dir, "back.tar"), { cwd: dirs.cwd }) };
	}

	/**
	 * Laptop session packed, continued on the laptop so it diverged, continued on the cloud and packed back to
	 * `back.tar`, plus a second laptop copy under another name that unpack finds by its name and header.
	 */
	async function divergedWithSecondCopy(): Promise<{ laptopFile: string; secondCopy: string; id: string }> {
		const { file: laptopFile, id } = await laptopSessionPacked();
		await appendTurn(await SessionManager.open(laptopFile), "laptop work");
		await continueOnCloud();
		const secondCopy = path.join(path.dirname(laptopFile), `2000-01-01T00-00-00-000Z_${id}.jsonl`);
		await fs.promises.copyFile(laptopFile, secondCopy);
		return { laptopFile, secondCopy, id };
	}

	/** Run `change` once, right before unpack's prefix check reads `file`; returns whether it ran. */
	function beforePrefixCheckOf(file: string, change: () => Promise<void>): () => boolean {
		const visit = sessionLoader.visitEntriesFromFile;
		let changed = false;
		vi.spyOn(sessionLoader, "visitEntriesFromFile").mockImplementation(async (filePath, visitor, storage) => {
			if (!changed && path.basename(filePath) === path.basename(file)) {
				await change();
				changed = true;
			}
			return visit(filePath, visitor, storage);
		});
		return () => changed;
	}

	it("replaces a stale prefix copy, keeping one live copy", async () => {
		const { file, id } = await laptopSessionPacked();
		// Marked moved after packing, so only the copy left behind holds that marker.
		await markSessionMoved(file, "cloud");
		const { cloudCwd, result } = await roundTripThroughCloud();

		expect(result).toMatchObject({ mode: "replaced", id });
		expect(await findSessionFiles(id)).toEqual([result.sessionFile]);
		expect(await userTexts(result.sessionFile)).toEqual(["first", "cloud work"]);
		expect(lastSessionTransfer(await loadEntriesFromFile(result.sessionFile))).toEqual({
			kind: "arrived",
			fromCwd: path.resolve(cloudCwd),
			cwd: path.resolve(dirs.cwd),
		});
	});

	it("unpacks as a fork when the local copy diverged, leaving the local copy untouched", async () => {
		const { file, id } = await laptopSessionPacked();
		await appendTurn(await SessionManager.open(file), "laptop work");
		const { result } = await roundTripThroughCloud();

		expect(result.mode).toBe("forked");
		expect(result.id).not.toBe(id);
		const header = (await loadEntriesFromFile(result.sessionFile))[0] as SessionHeader;
		expect(header).toMatchObject({ parentSession: id, cwd: path.resolve(dirs.cwd) });
		expect(await userTexts(result.sessionFile)).toEqual(["first", "cloud work"]);
		expect(await userTexts(file)).toEqual(["first", "laptop work"]);
	});

	it("forks when one local copy diverged and another was removed after unpack found it", async () => {
		const { laptopFile, secondCopy, id } = await divergedWithSecondCopy();
		const removed = beforePrefixCheckOf(secondCopy, () => fs.promises.rm(secondCopy));

		const result = await unpackSession(path.join(dirs.dir, "back.tar"), { cwd: dirs.cwd });

		expect(removed()).toBe(true);
		expect(result.mode).toBe("forked");
		const header = (await loadEntriesFromFile(result.sessionFile))[0] as SessionHeader;
		expect(header.parentSession).toBe(id);
		expect(await userTexts(result.sessionFile)).toEqual(["first", "cloud work"]);
		expect(await userTexts(laptopFile)).toEqual(["first", "laptop work"]);
	});

	it("refuses to unpack when a local copy it found fails to read for a reason other than its removal", async () => {
		const { laptopFile, secondCopy } = await divergedWithSecondCopy();
		const replaced = beforePrefixCheckOf(secondCopy, async () => {
			await fs.promises.rm(secondCopy);
			await fs.promises.mkdir(secondCopy);
		});

		await expect(unpackSession(path.join(dirs.dir, "back.tar"), { cwd: dirs.cwd })).rejects.toMatchObject({
			code: "EISDIR",
		});

		expect(replaced()).toBe(true);
		// No fork was placed beside the local copies.
		const sessionFiles = (await fs.promises.readdir(path.dirname(laptopFile))).filter(name =>
			name.endsWith(".jsonl"),
		);
		expect(sessionFiles.sort()).toEqual([path.basename(secondCopy), path.basename(laptopFile)].sort());
	});
});
