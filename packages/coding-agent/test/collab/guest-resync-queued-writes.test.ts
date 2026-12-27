/**
 * Contract: a collab guest whose disk is slow holds every entry of the host once after a resync,
 * and shows the ones it missed. The entries it had queued for its replica file are written before
 * the fresh snapshot replaces that file, not after the snapshot's last entry.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { setBackgroundSessionWrites } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { holdSessionWrites } from "../helpers/held-session-write";
import { createTestSession, disposeTestSessions, harnessDir } from "../helpers/t-agent-session-7";
import { defer, runDeferred, scriptedRoom } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

beforeEach(() => {
	installInMemoryRelay();
});
afterEach(async () => {
	await runDeferred();
	await disposeTestSessions();
	uninstallInMemoryRelay();
});

const userEntry = (id: string, parentId: string | null): SessionEntry => ({
	type: "message",
	id,
	parentId,
	timestamp: "2026-07-20T00:00:00Z",
	message: { role: "user", content: id, timestamp: 0 },
});

/** The ids of the message entries in `file`, in file order. */
function messageIdsIn(file: string): string[] {
	return fs
		.readFileSync(file, "utf8")
		.trimEnd()
		.split("\n")
		.map(line => JSON.parse(line))
		.filter(entry => entry.type === "message")
		.map(entry => entry.id);
}

describe.skipIf(process.platform === "win32")("collab guest resync on a slow disk", () => {
	it("keeps an entry still queued for the replica once, and the entries missed while disconnected", async () => {
		const { session, sessionManager } = createTestSession({ sessionManager: "persisted" });
		const room = await scriptedRoom({ ctx: { session, sessionManager } });
		const seen = userEntry("seen", null);
		const queued = userEntry("queued", "seen");
		room.send({ t: "entry", entry: seen });
		await room.barrier();
		const replica = sessionManager.getSessionFile()!;

		const held = holdSessionWrites(harnessDir().path());
		defer(() => {
			held.release();
			setBackgroundSessionWrites(false);
		});
		room.send({ t: "entry", entry: queued });
		await room.barrier();
		expect(messageIdsIn(replica)).toEqual(["seen"]);

		const entries = [seen, queued, userEntry("missed-1", "queued"), userEntry("missed-2", "missed-1")];
		room.sendWelcome({ entryCount: entries.length });
		room.send({ t: "snapshot-chunk", entries, final: true });
		await room.barrier();

		const ids = entries.map(entry => entry.id);
		expect(messageIdsIn(replica)).toEqual(ids);
		expect(session.messages.map(message => "content" in message && message.content)).toEqual(ids);
	});
});
