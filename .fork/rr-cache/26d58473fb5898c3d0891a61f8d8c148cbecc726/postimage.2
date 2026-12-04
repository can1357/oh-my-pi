import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { findSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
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

	/** A one-turn laptop session packed to `out.tar`; returns its file and id. */
	async function laptopSessionPacked(): Promise<{ file: string; id: string }> {
		const session = SessionManager.create(dirs.cwd);
		await appendTurn(session, "first");
		const file = session.getSessionFile()!;
		await packSession(file, path.join(dirs.dir, "out.tar"));
		return { file, id: session.getSessionId() };
	}

	/** Unpacks `out.tar` on the cloud, adds a turn, packs it back, then unpacks that on the laptop. */
	async function roundTripThroughCloud() {
		const laptopAgent = dirs.dir;
		const cloudCwd = path.join(dirs.dir, "cloud", "project");
		fs.mkdirSync(cloudCwd, { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		const unpacked = await unpackSession(path.join(dirs.dir, "out.tar"), { cwd: cloudCwd });
		await appendTurn(await SessionManager.open(unpacked.sessionFile), "cloud work");
		await packSession(unpacked.sessionFile, path.join(dirs.dir, "back.tar"));
		setAgentDir(laptopAgent);
		return { cloudCwd, result: await unpackSession(path.join(dirs.dir, "back.tar"), { cwd: dirs.cwd }) };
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
});
