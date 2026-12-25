/**
 * Messages between two omp instances: this process joins the daemon's real
 * `agents` room through its {@link AgentMesh}, the other instance is a tunnel
 * speaking the wire protocol under its own pid.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as daemonClientModule from "../../src/daemon/client";
import { agentsModule } from "../../src/daemon/modules/agents";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { IrcBus } from "../../src/irc/bus";
import type { IrcMessage } from "../../src/irc/irc-types";
import * as meshModule from "../../src/irc/mesh";
import { AgentMesh } from "../../src/irc/mesh-link";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	lineReader,
	type MeshDown,
	type MeshUp,
} from "../../src/irc/mesh-protocol";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { delivered, LocalModuleDaemon } from "../fixtures/local-module-daemon";

const PEER_PID = process.pid + 1;

describe("a wake-turn relay between two instances", () => {
	let mesh: AgentMesh;
	let peer: DaemonTunnel;
	/** What the room handed the other instance for its agents. */
	let peerInbox: Extract<MeshDown, { t: "deliver" }>[];
	/** What reached the local subagent `A`. */
	let received: IrcMessage[];

	const emit = (message: MeshUp): boolean => peer.send(`${JSON.stringify(message)}\n`);

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		received = [];
		peerInbox = [];
		const session = {
			deliverIrcMessage: async (message: IrcMessage) => {
				received.push(message);
				return "woken" as const;
			},
		} as unknown as AgentSession;
		AgentRegistry.global().register({ id: "A", displayName: "A", kind: "sub", parentId: "Main", session });

		const daemon = new LocalModuleDaemon(agentsModule);
		vi.spyOn(daemonClientModule, "daemonClient").mockResolvedValue(daemon as unknown as DaemonClient);
		await daemon.open({ kind: AGENT_MESH_KIND, scope: GLOBAL_SCOPE, key: AGENT_MESH_ROOM_KEY });
		peer = await daemon.attachAs(PEER_PID);
		peer.start(
			lineReader(line => {
				const message = line as MeshDown;
				if (message.t !== "deliver") return;
				peerInbox.push(message);
				emit({ t: "receipt", id: message.id, receipt: { to: message.to, outcome: "woken" } });
			}),
			() => {},
		);
		emit({
			t: "state",
			state: { project: "/elsewhere", sessionFile: null, status: "idle", agents: [] },
		});

		mesh = new AgentMesh(import.meta.dir, {
			sessionManager: SessionManager.inMemory(),
			registerSessionChangeCallback: () => () => {},
		} as unknown as AgentSession);
		vi.spyOn(meshModule, "agentMesh").mockReturnValue(mesh);
		while (!mesh.peer(PEER_PID)) await delivered();
	});

	afterEach(() => {
		mesh.stop();
		vi.restoreAllMocks();
		IrcBus.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	// Unmarked, the relay counts as a new message: its recipient relays its own
	// last text back, and two idle subagents keep waking each other.
	it("arrives marked, while a plain message does not", async () => {
		emit({ t: "send", id: "1", toPid: process.pid, to: "A", from: "B", body: "Done.", wakeRelay: true });
		emit({ t: "send", id: "2", toPid: process.pid, to: "A", from: "B", body: "Any news?" });
		while (received.length < 2) await delivered();
		expect(received.map(({ from, body, wakeRelay }) => [from, body, wakeRelay === true])).toEqual([
			[`${PEER_PID}/B`, "Done.", true],
			[`${PEER_PID}/B`, "Any news?", false],
		]);
	});

	it("leaves marked, while a plain message does not", async () => {
		const bus = IrcBus.global();
		const to = `${PEER_PID}/B`;
		expect((await bus.send({ from: "A", to, body: "Done.", wakeRelay: true })).outcome).toBe("woken");
		expect((await bus.send({ from: "A", to, body: "Any news?" })).outcome).toBe("woken");
		expect(peerInbox.map(({ from, body, wakeRelay }) => [from, body, wakeRelay === true])).toEqual([
			["A", "Done.", true],
			["A", "Any news?", false],
		]);
	});
});
