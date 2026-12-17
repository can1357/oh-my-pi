/**
 * What a session does for the room once bound: which sessions name the
 * instance, and when a subagent's mutexes are given back. The room's unit runs
 * in this process (see test/fixtures/coord-room.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import { Settings } from "../../src/config/settings";
import { bindCoordination } from "../../src/coord/bind";
import { CoordLink, setCoordLinkForTests } from "../../src/coord/link";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { LocalCoordRoom } from "../fixtures/coord-room";

let room: LocalCoordRoom;
const links: CoordLink[] = [];

beforeEach(() => {
	room = new LocalCoordRoom();
});

afterEach(() => {
	setCoordLinkForTests(undefined);
	for (const link of links.splice(0)) link.stop();
});

/** A session as the binding sees it. */
function boundSession(agentId = "Main"): AgentSession {
	return {
		isStreaming: false,
		sessionManager: { getSessionName: () => "bound", onSessionNameChanged: () => () => {} },
		registerSessionChangeCallback: () => () => {},
		subscribeRunState: () => () => {},
		getAsyncJobTree: () => undefined,
		runToolRegistryMutation: (mutation: () => Promise<unknown>) => mutation(),
		getEnabledToolNames: () => ["bash", "mutex"],
		getAgentId: () => agentId,
	} as unknown as AgentSession;
}

async function bound(interactive: boolean, extra: { agentId?: string; sharesProcess?: boolean } = {}) {
	const link = new CoordLink({ connect: async () => room.as(100), pid: 100, replyMs: 200 });
	links.push(link);
	setCoordLinkForTests(link);
	const hellos: { title?: string }[] = [];
	const announce = link.announce.bind(link);
	link.announce = hello => {
		hellos.push(hello);
		announce(hello);
	};
	const unbind = bindCoordination(
		os.tmpdir(),
		Settings.isolated({ "mutex.enabled": true }),
		boundSession(extra.agentId),
		{
			interactive,
			sharesProcess: extra.sharesProcess,
		},
	);
	return { hellos, unbind, link };
}

describe("binding the room to a session", () => {
	it("lets only an interactive session name the instance, and sends nothing more when closed", async () => {
		const interactive = await bound(true);
		expect(interactive.hellos.at(-1)?.title).toBe("bound");
		const sent = interactive.hellos.length;
		interactive.unbind();
		// A closing session must not announce itself again as it was.
		expect(interactive.hellos).toHaveLength(sent);
		const headless = await bound(false);
		expect(headless.hellos.at(-1)?.title).toBeUndefined();
		headless.unbind();
	});

	it("gives back the mutexes of a session its process closes while it keeps serving others", async () => {
		const shared = await bound(false, { agentId: "acp:one", sharesProcess: true });
		await shared.link.acquire("deploy", "acp:one");
		await shared.link.acquire("build", "acp:other");
		shared.unbind();
		await Bun.sleep(0);
		expect(shared.link.mutex("deploy")).toBeUndefined();
		// The other session of the process keeps its own.
		expect(shared.link.mutex("build")?.holder.agent).toBe("acp:other");

		// A process with one session leaves its mutexes to the room's grace period.
		const alone = await bound(false, { agentId: "Main" });
		await alone.link.acquire("lint", "Main");
		alone.unbind();
		await Bun.sleep(0);
		expect(alone.link.mutex("lint")?.holder.agent).toBe("Main");
	});

	it("does not reach the daemon to close a session that never had coordination on", async () => {
		let connects = 0;
		const link = new CoordLink({
			connect: async () => {
				connects++;
				return room.as(100);
			},
			pid: 100,
			replyMs: 200,
		});
		links.push(link);
		setCoordLinkForTests(link);
		const unbind = bindCoordination(os.tmpdir(), Settings.isolated({}), boundSession("acp:one"), {
			interactive: false,
			sharesProcess: true,
		});
		unbind();
		await Bun.sleep(0);
		expect(connects).toBe(0);
	});

	it("gives back the mutexes of a subagent that ended, also in a session nobody sits at", async () => {
		const { link, unbind } = await bound(false);
		const released: string[] = [];
		link.releaseAgent = agent => {
			released.push(agent);
		};
		const registry = AgentRegistry.global();
		registry.register({ id: "0-Worker", displayName: "Worker", kind: "sub", session: null, status: "running" });
		registry.unregister("0-Worker");
		expect(released).toContain("0-Worker");
		unbind();
	});
});
