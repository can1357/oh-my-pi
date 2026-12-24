/**
 * Contract: a web guest can ask for a bounded recent tail instead of the full
 * transcript. The host only serializes the returned tail, rewrites parent links
 * to stay inside that tail, and leaves guests that omit the request on the full
 * snapshot path.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import {
	hostContext,
	joinRawGuest,
	type RawGuest,
	runDeferred,
	sessionHeader,
	startHost,
} from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

function userEntry(index: number, bytes = 16 * 1024): SessionEntry {
	return {
		type: "message",
		id: `e${index}`,
		parentId: index === 0 ? null : `e${index - 1}`,
		timestamp: "2026-12-16T00:00:00Z",
		message: { role: "user", content: `${index}:` + "x".repeat(bytes), timestamp: index },
	};
}

const SNAPSHOT = {
	header: sessionHeader("sess-tail"),
	entries: Array.from({ length: 10 }, (_, i) => userEntry(i)),
};
let link: string;

beforeAll(async () => {
	installInMemoryRelay();
	const byId = new Map(SNAPSHOT.entries.map(entry => [entry.id, entry]));
	link = (
		await startHost(
			hostContext(
				{
					sessionManager: {
						getEntry: (id: string) => byId.get(id),
					},
				},
				SNAPSHOT,
			),
		)
	).link;
});

afterAll(async () => {
	try {
		await runDeferred();
	} finally {
		uninstallInMemoryRelay();
	}
});

async function joinTail(request: Extract<CollabFrame, { t: "hello" }>["snapshot"]): Promise<{
	welcome: Extract<CollabFrame, { t: "welcome" }>;
	entries: SessionEntry[];
	guest: RawGuest;
}> {
	const frames: CollabFrame[] = [];
	const done = Promise.withResolvers<void>();
	const guest = await joinRawGuest(link, {
		snapshot: request,
		onFrame: frame => {
			frames.push(frame);
			if (frame.t === "snapshot-chunk" && frame.final) done.resolve();
		},
	});
	await done.promise;
	const welcome = frames.find((frame): frame is Extract<CollabFrame, { t: "welcome" }> => frame.t === "welcome");
	if (!welcome) throw new Error("expected welcome frame");
	return {
		welcome,
		entries: frames.flatMap(frame => (frame.t === "snapshot-chunk" ? frame.entries : [])),
		guest,
	};
}

describe("collab tail snapshot", () => {
	it("delivers only the newest entries and reconnects their parent chain to the tail root", async () => {
		const { welcome, entries } = await joinTail({ mode: "tail", limit: 3 });
		expect(welcome.entryCount).toBe(3);
		expect(welcome.hasEarlier).toBe(true);
		expect(entries.map(entry => entry.id)).toEqual(["e7", "e8", "e9"]);
		expect(entries.map(entry => entry.parentId)).toEqual([null, "e7", "e8"]);
	});

	it("stops at the byte budget instead of shipping a multi-megabyte tail", async () => {
		const { welcome, entries } = await joinTail({ mode: "tail", limit: 5, maxBytes: 40 * 1024 });
		expect(welcome.entryCount).toBe(2);
		expect(entries.map(entry => entry.id)).toEqual(["e8", "e9"]);
	});

	it("keeps the full snapshot when the guest does not request a tail", async () => {
		const { welcome, entries } = await joinTail(undefined);
		expect(welcome.entryCount).toBe(SNAPSHOT.entries.length);
		expect(welcome.hasEarlier).toBeUndefined();
		expect(entries.map(entry => entry.id)).toEqual(SNAPSHOT.entries.map(entry => entry.id));
	});

	it("pages older entries on demand without changing the initial tail", async () => {
		const { entries, guest } = await joinTail({ mode: "tail", limit: 3 });
		const older: string[] = [];
		let cursor = entries[0]!.id;
		for (let reqId = 1; ; reqId++) {
			guest.send({ t: "history", reqId, before: cursor, limit: 2 });
			const page = await guest.until("history-page");
			expect(page.reqId).toBe(reqId);
			expect(page.error).toBeUndefined();
			older.unshift(...page.entries.map(entry => entry.id));
			if (!page.hasMore) break;
			expect(page.entries.length).toBeGreaterThan(0);
			cursor = page.entries[0]!.id;
		}
		expect(older).toEqual(SNAPSHOT.entries.slice(0, 7).map(entry => entry.id));
	});

	it("bounds history pages by bytes and rejects an unknown cursor", async () => {
		const { guest } = await joinTail({ mode: "tail", limit: 3 });
		guest.send({ t: "history", reqId: 41, before: "e7", limit: 5, maxBytes: 40 * 1024 });
		const bounded = await guest.until("history-page");
		expect(bounded.entries.map(entry => entry.id)).toEqual(["e5", "e6"]);
		expect(bounded.hasMore).toBe(true);

		guest.send({ t: "history", reqId: 42, before: "missing", limit: 2 });
		const missing = await guest.until("history-page");
		expect(missing).toMatchObject({ reqId: 42, entries: [], hasMore: false });
		expect(missing.error).toBeString();
	});
});
