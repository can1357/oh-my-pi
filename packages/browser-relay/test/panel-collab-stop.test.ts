import { afterEach, expect, it, spyOn } from "bun:test";
import { GuestClient } from "@oh-my-pi/collab-web/src/lib/client";
import { COLLAB_PROTO, encodeBase64Url } from "@oh-my-pi/collab-web/src/lib/link";
import type { SessionState } from "@oh-my-pi/pi-wire";
import { CollabPanelSession } from "../extension/panel/sessions/collab";

const running: SessionState = {
	isStreaming: true,
	queuedMessageCount: 0,
	cwd: "/work",
	participants: [],
	runStartedAt: 1,
};

let cleanup: (() => void) | undefined;
afterEach(() => {
	cleanup?.();
	cleanup = undefined;
});

/** A panel session joined to a host in `state`, with the client that receives the host's frames. */
function join(state: SessionState): { session: CollabPanelSession; client: GuestClient } {
	let client: GuestClient | undefined;
	const connect = spyOn(GuestClient.prototype, "connect").mockImplementation(function (this: GuestClient) {
		client = this;
	});
	const sendAbort = spyOn(GuestClient.prototype, "sendAbort").mockImplementation(() => {});
	const session = new CollabPanelSession(`roomroomroom1234#${encodeBase64Url(new Uint8Array(32))}`, "tester");
	cleanup = () => {
		session.close();
		connect.mockRestore();
		sendAbort.mockRestore();
	};
	if (!client) throw new Error("the session did not connect");
	client.applyFrameForTest({
		t: "welcome",
		proto: COLLAB_PROTO,
		header: { type: "session", id: "s1", timestamp: "2026-01-01T00:00:00Z", cwd: "/work" },
		state,
		agents: [],
		entryCount: 0,
	});
	return { session, client };
}

/** Whether `stop` has settled by now. */
async function settled(stop: Promise<unknown>): Promise<boolean> {
	const pending = Symbol("pending");
	return (await Promise.race([stop, Promise.resolve(pending)])) !== pending;
}

it("stops once the turn ends, though the host goes on to a queued message", async () => {
	const { session, client } = join({ ...running, queuedMessageCount: 1 });
	const stop = session.abort();
	expect(await settled(stop)).toBe(false);
	client.applyFrameForTest({ t: "event", event: { type: "agent_end", isTerminal: false } });
	client.applyFrameForTest({ t: "event", event: { type: "agent_start" } });
	expect(session.getSnapshot().working).toBe(true);
	expect(await settled(stop)).toBe(true);
});

it("stops a run that only waits for background work once the run ends", async () => {
	const waiting = { ...running, isStreaming: false };
	const { session, client } = join(waiting);
	const stop = session.abort();
	client.applyFrameForTest({ t: "state", state: waiting });
	expect(await settled(stop)).toBe(false);
	client.applyFrameForTest({ t: "state", state: { ...waiting, runStartedAt: undefined } });
	expect(await settled(stop)).toBe(true);
});

it("stops a background result's turn that started before the stop arrived", async () => {
	const { session, client } = join({ ...running, isStreaming: false });
	const stop = session.abort();
	client.applyFrameForTest({ t: "event", event: { type: "agent_start" } });
	expect(await settled(stop)).toBe(false);
	client.applyFrameForTest({ t: "event", event: { type: "agent_end", isTerminal: false } });
	expect(await settled(stop)).toBe(true);
});
