// #emit listener isolation in Agent and AgentSession: a throwing or rejecting listener must not
// keep later listeners from the event, and an async rejection must not become unhandled.
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AutoLearnController } from "@oh-my-pi/pi-coding-agent/autolearn/controller";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { COLLAB_PROTO } from "@oh-my-pi/pi-coding-agent/collab/protocol";
import { CollabSocket } from "@oh-my-pi/pi-coding-agent/collab/relay-client";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { loadHindsightConfig } from "@oh-my-pi/pi-coding-agent/hindsight/config";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { installInMemoryRelay, uninstallInMemoryRelay } from "../collab/helpers/in-memory-relay";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { sonnet } from "../helpers/agent-session-8";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";

interface Emitter {
	subscribe(listener: () => unknown): unknown;
	emit(): void;
	dispose(): Promise<void>;
}

const emitters: Record<string, () => Emitter> = {
	Agent: () => {
		const agent = new Agent();
		return {
			subscribe: listener => agent.subscribe(listener),
			emit: () =>
				agent.emitExternalEvent({ type: "tool_execution_start", toolCallId: "p", toolName: "probe", args: {} }),
			dispose: async () => {},
		};
	},
	AgentSession: () => {
		const session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet(), systemPrompt: ["t"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
		});
		return {
			subscribe: listener => session.subscribe(listener),
			emit: () => session.emitNotice("info", "probe", "test"),
			dispose: () => session.dispose(),
		};
	},
};

let emitter: Emitter | undefined;
afterEach(async () => {
	await emitter?.dispose();
	emitter = undefined;
});

describe.each(Object.keys(emitters))("%s.#emit", name => {
	it.each([
		["throws synchronously", false],
		["rejects asynchronously", true],
	])("delivers to later listeners when an earlier one %s", async (_label, isAsync) => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			emitter = emitters[name]();
			const calls: string[] = [];
			const boom = () => {
				calls.push("A");
				throw new Error("listener A boom");
			};
			emitter.subscribe(isAsync ? async () => boom() : boom);
			emitter.subscribe(() => calls.push("B"));
			emitter.emit();
			// unhandledRejection fires on a later macrotask; no signal exists to await.
			await Bun.sleep(10);
			expect(calls).toEqual(["A", "B"]);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

describe("AgentSession startup notices", () => {
	let session: AgentSession;

	afterEach(async () => {
		vi.restoreAllMocks();
		await session.dispose();
	});

	it("delivers mental-model startup warnings past an auto-started collab mirror exactly once", async () => {
		session = new AgentSession({
			agent: new Agent({ initialState: { model: sonnet(), systemPrompt: ["t"], tools: [], messages: [] } }),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(createInMemoryAuthStorage()),
		});
		const client = new HindsightApi({ baseUrl: "https://hindsight.invalid" });
		new AutoLearnController({ session, settings: Settings.isolated(), capture: async () => {} });
		session.enableIdleMaintenance();
		vi.spyOn(client, "listMentalModels").mockResolvedValue({
			items: [
				{
					id: "paused-guidance",
					bank_id: "bank",
					name: "Paused guidance",
					content: "Previous guidance",
					last_refresh_failed_at: "2026-10-09T00:00:00Z",
				},
			],
		});
		vi.spyOn(session, "refreshBaseSystemPrompt").mockResolvedValue(undefined);
		const state = new HindsightSessionState({
			sessionId: "startup-warning",
			client,
			bankId: "bank",
			config: {
				...loadHindsightConfig(Settings.isolated()),
				mentalModelsEnabled: true,
				mentalModelAutoSeed: false,
			},
			session,
			banksSet: new Set(["bank"]),
		});
		session.setHindsightSessionState(state);
		state.attachSessionListeners();

		await state.runMentalModelLoad({ bankId: "bank" });

		AgentRegistry.resetGlobalForTests();
		installInMemoryRelay();
		const ctx = createInteractiveModeContext({
			session,
			sessionManager: session.sessionManager,
			settings: session.settings,
		});
		const host = new CollabHost(ctx);
		const originalConnect = CollabSocket.prototype.connect;
		let transport: CollabSocket | undefined;
		vi.spyOn(CollabSocket.prototype, "connect").mockImplementation(function (this: CollabSocket) {
			transport = this;
			return originalConnect.call(this);
		});
		try {
			await host.start("ws://localhost:8788");
			if (!transport) throw new Error("host transport missing");
			const socket = transport;
			const send = vi.spyOn(socket, "send").mockImplementation(() => true);
			vi.spyOn(socket, "broadcastAdvisory").mockImplementation(frame => socket.send(frame));
			vi.spyOn(socket, "sendBatch").mockImplementation((frames, peer) => {
				for (const frame of frames) socket.send(frame, peer);
				return true;
			});

			const first: string[] = [];
			const unsubscribe = session.subscribe(event => {
				if (event.type === "notice" && event.source === "Hindsight") first.push(event.message);
			});
			expect(first).toHaveLength(1);
			expect(first[0]).toContain("paused-guidance");
			expect(first[0]).toContain("automatic refresh paused");
			expect(send.mock.calls).toEqual([]);
			unsubscribe();
			const later: string[] = [];
			session.subscribe(event => {
				if (event.type === "notice" && event.source === "Hindsight") later.push(event.message);
			});
			expect(later).toEqual([]);

			// A later guest gets a welcome, not a replay of the startup warning.
			transport.onFrame!({ t: "hello", proto: COLLAB_PROTO, name: "late-guest" }, 1);
			expect(String(send.mock.calls[0]?.[0])).toStartWith('{"t":"welcome"');
			expect(JSON.stringify(send.mock.calls)).not.toContain("paused-guidance");
			session.emitNotice("info", "live-probe", "test");
			expect(JSON.stringify(send.mock.calls)).toContain("live-probe");
			expect(first).toHaveLength(1);
			expect(later).toEqual([]);
		} finally {
			await host.stop("test cleanup");
			uninstallInMemoryRelay();
			AgentRegistry.resetGlobalForTests();
		}
	});
});
