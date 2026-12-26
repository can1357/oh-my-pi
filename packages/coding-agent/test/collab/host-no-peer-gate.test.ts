/**
 * Contract: an auto-started collab host mirrors nothing while no guest is
 * joined (events, entries and state refreshes are all skipped), the first
 * frame after a guest's welcome reaches it, and the state dedupe baseline
 * restarts from the welcome so a change made while the room was empty is not
 * mistaken for one guests already have.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { COLLAB_PROTO, type CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cleanupCollab, hostFixture, startHost } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";

beforeEach(() => {
	AgentRegistry.resetGlobalForTests();
	installInMemoryRelay();
});

afterEach(async () => {
	vi.useRealTimers();
	await cleanupCollab();
	vi.restoreAllMocks();
	AgentRegistry.resetGlobalForTests();
});

/** A host whose transport sends are recorded (and swallowed) by frame tag. */
async function quietHost(fixture = hostFixture()) {
	const connect = CollabSocket.prototype.connect;
	let transport: CollabSocket | undefined;
	const capture = spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
		transport = this;
		return connect.call(this);
	});
	await startHost(fixture.ctx);
	capture.mockRestore();
	if (!transport) throw new Error("host transport missing");
	const socket = transport;
	const send = spyOn(socket, "send").mockImplementation(() => true);
	spyOn(socket, "broadcastAdvisory").mockImplementation(frame => socket.send(frame));
	spyOn(socket, "sendBatch").mockImplementation((frames, peer) => {
		for (const frame of frames) socket.send(frame, peer);
		return true;
	});
	// Pre-serialized broadcasts lead with their frame tag.
	const sent = () =>
		send.mock.calls.map(([frame]) => (typeof frame === "string" ? /^\{"t":"([a-z-]+)"/.exec(frame)?.[1] : frame.t));
	const hello = (peer: number) =>
		socket.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "guest" } as CollabFrame, peer);
	const setStreaming = (streaming: boolean) => {
		Object.assign(fixture.ctx.session, { isStreaming: streaming });
		fixture.emit({ type: streaming ? "agent_start" : "agent_end" } as AgentSessionEvent);
	};
	return { ...fixture, socket, send, sent, hello, setStreaming };
}

const note = (id: string) => ({
	type: "custom_message" as const,
	id,
	parentId: null,
	timestamp: "2026-07-20T00:00:00Z",
	customType: "note",
	content: id,
	display: true,
});

describe("collab host with no joined guest", () => {
	it("mirrors no events or entries until a guest joins, then delivers the first frame after its welcome", async () => {
		const h = await quietHost();
		h.emit({ type: "agent_start" });
		h.append(note("before-join"));
		expect(h.sent()).toEqual([]);

		h.hello(1);
		h.emit({ type: "agent_start" });
		h.append(note("after-join"));
		expect(h.sent()[0]).toBe("welcome");
		expect(h.sent()).toEqual(expect.arrayContaining(["event", "entry"]));
	});

	it("re-sends a state that matches the last one sent before the room emptied", async () => {
		const h = await quietHost();
		vi.useFakeTimers();
		const states = () => h.sent().filter(type => type === "state").length;

		h.hello(1);
		h.setStreaming(true);
		vi.advanceTimersByTime(500);
		expect(states()).toBe(1);

		// The room empties and the session goes idle while nobody is watching.
		h.socket.onControl!({ t: "peer-left", peer: 1 });
		h.setStreaming(false);
		vi.advanceTimersByTime(500);
		expect(states()).toBe(1);

		// The same guest rejoins; its welcome carries the idle state, and going busy
		// again before the join's state refresh fires must still reach it.
		h.hello(2);
		h.setStreaming(true);
		vi.advanceTimersByTime(500);
		expect(states()).toBe(2);
	});
});

const compactionStart: AgentSessionEvent = {
	type: "auto_compaction_start",
	reason: "threshold",
	action: "context-full",
};
const compactionEnd: AgentSessionEvent = {
	type: "auto_compaction_end",
	action: "context-full",
	result: undefined,
	aborted: false,
	willRetry: false,
};

function sentStates(h: { send: { mock: { calls: unknown[][] } } }): Extract<CollabFrame, { t: "state" }>[] {
	return h.send.mock.calls
		.map(([frame]) => (typeof frame === "string" ? JSON.parse(frame) : frame) as CollabFrame)
		.filter((frame): frame is Extract<CollabFrame, { t: "state" }> => frame.t === "state");
}

it("tells guests as soon as a question opens, and when it is answered", async () => {
	const h = hostFixture();
	let changed = () => {};
	Object.assign(h.ctx.session, {
		subscribeUserWaits: (listener: () => void) => {
			changed = listener;
			return () => {};
		},
	});
	const quiet = await quietHost(h);
	vi.useFakeTimers();
	quiet.hello(1);
	for (const userWaits of [{ ms: 0, since: 5_000 }, { ms: 600_000 }]) {
		const activeTime = { ms: 60_000, ...(userWaits.since === undefined ? { since: 605_000 } : {}) };
		Object.assign(h.ctx.session, { userWaits });
		Object.assign(h.ctx.sessionManager, { getActiveTime: () => activeTime });
		changed();
		vi.advanceTimersByTime(150);
		expect(sentStates(quiet).at(-1)?.state).toMatchObject({ userWaits, activeTime });
	}
});

describe("collab host compaction state broadcast", () => {
	it("re-arms state broadcast when auto_compaction_end fires before session.isCompacting clears", async () => {
		const h = await quietHost();
		vi.useFakeTimers();
		h.hello(1);

		Object.assign(h.ctx.session, { isCompacting: true });
		h.emit(compactionStart);
		vi.advanceTimersByTime(150);
		expect(sentStates(h).at(-1)?.state.isCompacting).toBe(true);

		// auto_compaction_end fires while isCompacting is still true (e.g. a slow hook >100 ms).
		h.emit(compactionEnd);
		vi.advanceTimersByTime(150);
		expect(sentStates(h).at(-1)?.state.isCompacting).toBe(true);

		// Once the finally block clears isCompacting, the re-armed debounce emits isCompacting: false.
		Object.assign(h.ctx.session, { isCompacting: false });
		vi.advanceTimersByTime(150);
		expect(sentStates(h).at(-1)?.state.isCompacting).toBe(false);
	});

	it("sends the settled snapshot when compaction starts and ends inside one debounce window", async () => {
		const h = await quietHost();
		vi.useFakeTimers();
		h.hello(1);
		vi.advanceTimersByTime(150);
		const before = sentStates(h).length;

		// The snapshot never changed, but a guest that saw the start and lost the end needs a settled frame.
		Object.assign(h.ctx.session, { isCompacting: true });
		h.emit(compactionStart);
		Object.assign(h.ctx.session, { isCompacting: false });
		h.emit(compactionEnd);
		vi.advanceTimersByTime(150);
		expect(sentStates(h).length).toBe(before + 1);
		expect(sentStates(h).at(-1)?.state.isCompacting).toBe(false);

		// Only once: the end edge is spent.
		vi.advanceTimersByTime(500);
		expect(sentStates(h).length).toBe(before + 1);
	});
});
