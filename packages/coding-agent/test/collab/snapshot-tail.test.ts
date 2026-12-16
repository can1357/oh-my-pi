/**
 * Contract: a web guest can ask for a bounded recent tail instead of the full
 * transcript. The host only serializes the returned tail, rewrites parent links
 * to stay inside that tail, and leaves guests that omit the request on the full
 * snapshot path.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { hostContext, joinRawGuest, runDeferred, sessionHeader, startHost } from "../helpers/tcodingagen21";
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

async function joinTail(
	request: Extract<CollabFrame, { t: "hello" }>["snapshot"],
): Promise<{ welcome: Extract<CollabFrame, { t: "welcome" }>; entries: SessionEntry[] }> {
	const frames: CollabFrame[] = [];
	const done = Promise.withResolvers<void>();
	await joinRawGuest(link, {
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
	};
}

describe("collab tail snapshot", () => {
	it("delivers only the newest entries and reconnects their parent chain to the tail root", async () => {
		const { welcome, entries } = await joinTail({ mode: "tail", limit: 3 });
		expect(welcome.entryCount).toBe(3);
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
		expect(entries.map(entry => entry.id)).toEqual(SNAPSHOT.entries.map(entry => entry.id));
	});
});
