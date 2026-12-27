/**
 * Contract: a large session snapshot is delivered as a small `welcome` frame
 * plus a train of `snapshot-chunk` frames, so the guest clears its 30s
 * first-welcome timeout long before the transcript arrives (#3144); and a
 * join that fails or is cancelled during activation leaves the local session
 * untouched.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import {
	guestContext,
	hostContext,
	joinRawGuest,
	runDeferred,
	sessionHeader,
	startHost,
} from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

/** 96 × 16 KB ≈ 1.5 MB: several of the host's 512 KB chunks. */
const snapshot = {
	header: sessionHeader("sess-large"),
	entries: Array.from({ length: 96 }, (_, i): SessionEntry => ({
		type: "message",
		id: `e${i}`,
		parentId: null,
		timestamp: "2026-06-20T00:00:00Z",
		message: { role: "user", content: "x".repeat(16 * 1024), timestamp: 0 },
	})),
};
let link: string;

beforeAll(async () => {
	installInMemoryRelay();
	link = (await startHost(hostContext({}, snapshot))).link;
});

afterAll(async () => {
	try {
		await runDeferred();
	} finally {
		uninstallInMemoryRelay();
	}
});

/** Guest whose replica activation is `switchSession`, recording UI side effects in `events`. */
function guestRecording(switchSession: () => Promise<boolean>, events: string[]): CollabGuestLink {
	const guest = new CollabGuestLink(
		guestContext({
			session: {
				switchSession,
				agent: {
					setModel: () => events.push("host-model"),
					setThinkingLevel: () => events.push("host-thinking"),
				},
			},
			clearTransientSessionUi: () => events.push("clear-transient-ui"),
			showStatus: (status: string) => events.push(`status:${status}`),
		}),
	);
	cleanups.push(() => guest.leave("test cleanup").catch(() => {}));
	return guest;
}

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("collab chunked welcome (#3144)", () => {
	it("delivers a small welcome before chunking the transcript across multiple frames", async () => {
		const frames: CollabFrame[] = [];
		const trainDone = Promise.withResolvers<void>();
		await joinRawGuest(link, {
			onFrame: frame => {
				frames.push(frame);
				if (frame.t === "snapshot-chunk" && frame.final) trainDone.resolve();
			},
		});
		await trainDone.promise;

		const welcomeIdx = frames.findIndex(f => f.t === "welcome");
		const welcome = frames[welcomeIdx];
		if (welcome?.t !== "welcome") throw new Error("expected welcome frame");
		expect(welcome.entryCount).toBe(snapshot.entries.length);
		expect(welcome.header.id).toBe(snapshot.header.id);
		// Inline transcript bytes were what spent the guest's 30s timeout in #3144.
		expect(JSON.stringify(welcome).length).toBeLessThan(JSON.stringify(snapshot).length / 10);

		// The host queues the train synchronously after the welcome: nothing interleaves.
		const train = frames.slice(welcomeIdx + 1);
		const chunks = train.filter(f => f.t === "snapshot-chunk");
		expect(chunks).toHaveLength(train.length);
		expect(chunks.length).toBeGreaterThan(1);
		expect(chunks.map(c => c.final)).toEqual([...Array(chunks.length - 1).fill(false), true]);
		expect(chunks.flatMap(c => c.entries.map(e => e.id))).toEqual(snapshot.entries.map(e => e.id));
	});

	it("releases join ownership when the transport constructor rejects", async () => {
		const original = globalThis.WebSocket;
		const failure = new Error("transport setup failed");
		globalThis.WebSocket = class {
			constructor() {
				throw failure;
			}
		} as unknown as typeof WebSocket;
		const ctx = guestContext();
		const guest = new CollabGuestLink(ctx);
		try {
			await expect(guest.join(link)).rejects.toBe(failure);
			expect(ctx.collabGuest).toBeUndefined();
		} finally {
			globalThis.WebSocket = original;
			await guest.leave("test cleanup").catch(() => {});
		}
	});

	it("rejects the pending join when snapshot resume fails", async () => {
		const failure = new Error("replica write failed during snapshot resume");
		const writeSpy = spyOn(FileSessionStorage.prototype, "writeLinesAtomic").mockRejectedValue(failure);
		cleanups.push(async () => writeSpy.mockRestore());
		const guest = guestRecording(async () => true, []);
		await expect(guest.join(link)).rejects.toThrow("replica write failed during snapshot resume");
	});

	it("does not clear the old guest session when replica activation is cancelled", async () => {
		const events: string[] = [];
		const guest = guestRecording(async () => false, events);
		guest.agentRegistry.register({
			id: "local-agent",
			displayName: "local",
			kind: "main",
			session: null,
			status: "running",
		});

		await expect(guest.join(link)).rejects.toThrow("Collab replica activation was cancelled");
		expect(guest.agentRegistry.get("local-agent")).toBeDefined();
		expect(events).not.toContain("clear-transient-ui");
		expect(events).not.toContain("status:Joined collab session");
	});

	it("applies host state only after the replica activates", async () => {
		const events: string[] = [];
		const guest = guestRecording(async () => {
			events.push("replica-activated");
			return true;
		}, events);

		await guest.join(link);
		const at = (event: string) => events.findIndex(e => e.startsWith(event));
		expect(at("replica-activated")).toBeGreaterThanOrEqual(0);
		expect(at("host-thinking")).toBeGreaterThan(at("replica-activated"));
		expect(at("status:Joined collab session")).toBeGreaterThan(at("host-thinking"));
	});
});
