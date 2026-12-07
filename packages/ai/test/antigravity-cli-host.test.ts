import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	conversationStorePath,
	readConversationCheckpoint,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import {
	AgyHost,
	type AgyConnection,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { Context, Message, Model, ProviderSessionState, UserMessage } from "@oh-my-pi/pi-ai/types";
import { testModel } from "./helpers/uai2";

interface FakeTimer {
	delayMs: number;
	callback(): void;
	cancelled: boolean;
	cancel(): void;
}

class FakeTransport implements AgyTransport {
	readonly connection: AgyConnection;
	readonly #exit = Promise.withResolvers<number>();
	readonly exited = this.#exit.promise;
	closed = false;

	constructor(connection: AgyConnection) {
		this.connection = connection;
	}

	close(): void {
		this.closed = true;
		this.#exit.resolve(0);
	}
}

class Harness {
	readonly model: Model<"antigravity-acp"> = testModel("antigravity-acp", "antigravity-cli", "agy-test");
	readonly timers: FakeTimer[] = [];
	readonly transports: FakeTransport[] = [];
	readonly loadSessions: string[] = [];
	readonly sessions: string[] = [];
	readonly geminiDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-host-test-"));

	schedule = (delayMs: number, callback: () => void): FakeTimer => {
		const timer: FakeTimer = { delayMs, callback, cancelled: false, cancel: () => (timer.cancelled = true) };
		this.timers.push(timer);
		return timer;
	};

	/** A connection whose first prompt emits text, then ends the turn. */
	startTransport = (options: AgyTransportOptions): Promise<AgyTransport> => {
		const controller = new AbortController();
		const connection = {
			signal: controller.signal,
			initialize: async () => ({}),
			newSession: async () => {
				const sessionId = crypto.randomUUID();
				this.sessions.push(sessionId);
				return { sessionId, configOptions: [] };
			},
			loadSession: async (params: { sessionId: string }) => {
				this.loadSessions.push(params.sessionId);
				return { configOptions: [] };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions: [] }),
			prompt: async (params: { sessionId: string }) => {
				this.emitText(options, params.sessionId, "ok");
				return { stopReason: "end_turn" };
			},
			cancel: async () => ({}),
		} as unknown as AgyConnection;
		const transport = new FakeTransport(connection);
		this.transports.push(transport);
		return Promise.resolve(transport);
	};

	emitText(options: AgyTransportOptions, sessionId: string, text: string): void {
		options.onUpdate({
			sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}

	writer(): StepWriter {
		return new StepWriter(this.model, new AssistantMessageEventStream());
	}

	step(messages: readonly Message[], host: AgyHost, tools?: Context["tools"]): Promise<StepWriter> {
		const context = { messages, ...(tools ? { tools } : {}) } as Context;
		const writer = this.writer();
		return host.step(this.model, context, {}, writer).then(() => writer);
	}

	armedIdleStop(idleStopMs: number): FakeTimer | undefined {
		return this.timers.find(timer => timer.delayMs === idleStopMs && !timer.cancelled);
	}
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

function seedConversationStore(directory: string, id: string): string {
	const store = conversationStorePath(directory, id);
	fs.mkdirSync(path.dirname(store), { recursive: true });
	using db = new Database(store);
	db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
	db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, id]);
	for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
		db.run(`CREATE TABLE ${table} (idx INTEGER)`);
		db.run(`INSERT INTO ${table} VALUES (0)`);
	}
	return store;
}

describe("AgyHost side-session release", () => {
	it("stops only the released side transport and deletes its fork", async () => {
		const harness = new Harness();
		const mainId = "main";
		const sideId = `${mainId}:side:1`;
		const foreignId = "foreign:side:1";
		const mainKey = `antigravity-acp:account:${mainId}`;
		const sideKey = `antigravity-acp:account:${sideId}`;
		const foreignKey = `other-provider:${foreignId}`;
		const states = new Map<string, ProviderSessionState>();
		const options = { schedule: harness.schedule, startTransport: harness.startTransport };
		const main = new AgyHost(harness.geminiDir, options);
		const side = new AgyHost(harness.geminiDir, { ...options, sideSession: { id: sideId, key: sideKey, states } });
		const foreign = {
			close() {
				throw new Error("Release must not close another provider's state");
			},
		};
		states.set(mainKey, main).set(sideKey, side).set(foreignKey, foreign);

		try {
			const first = user("first");
			const { output } = await harness.step([first], main);
			const payload = output.providerPayload;
			if (payload?.type !== "antigravityCli") throw new Error("Missing Antigravity conversation payload");
			const mainStore = seedConversationStore(harness.geminiDir, payload.conversationId);
			payload.checkpoint = readConversationCheckpoint(harness.geminiDir, payload.conversationId, payload.digest);
			await harness.step([first, output, user("predict my next message")], side);
			const forkId = side.conversationId!;
			const forkStore = conversationStorePath(harness.geminiDir, forkId);
			expect(forkId).not.toBe(payload.conversationId);
			expect(harness.loadSessions).toEqual([forkId]);
			expect(fs.existsSync(forkStore)).toBe(true);

			// The caller broadcasts the released id across the shared map.
			for (const id of [mainId, "side:1", foreignId]) {
				for (const state of states.values()) state.releaseSession?.(id);
			}
			expect([...states.keys()]).toEqual([mainKey, sideKey, foreignKey]);
			expect(harness.transports.map(transport => transport.closed)).toEqual([false, false]);

			main.releaseSession?.(sideId);
			const cleanup = side.releaseSession?.(sideId);
			expect(harness.transports.map(transport => transport.closed)).toEqual([false, true]);
			expect(states.has(sideKey)).toBe(false);
			expect(states.get(mainKey)).toBe(main);
			expect(states.get(foreignKey)).toBe(foreign);
			await cleanup;

			expect(fs.existsSync(forkStore)).toBe(false);
			expect(fs.existsSync(`${forkStore}.checkpoints`)).toBe(false);
			expect(fs.existsSync(mainStore)).toBe(true);
			expect(fs.existsSync(`${mainStore}.checkpoints`)).toBe(true);
			await harness.step([first, output, user("continue the main session")], main);
			expect(harness.transports).toHaveLength(2);
			expect(main.conversationId).toBe(payload.conversationId);
		} finally {
			main.close();
			side.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});

describe("AgyHost idle stop", () => {
	it("stops the transport on the idle timer and reloads the same conversation on the next turn", async () => {
		const harness = new Harness();
		const idleStopMs = 1_000;
		const host = new AgyHost(harness.geminiDir, {
			idleStopMs,
			schedule: harness.schedule,
			startTransport: harness.startTransport,
		});
		const messages = [user("first")];
		const first = await harness.step(messages, host);

		expect(host.conversationId).toBe(harness.sessions[0]);
		expect(harness.transports[0].closed).toBe(false);
		const idle = harness.armedIdleStop(idleStopMs);
		expect(idle).toBeDefined();

		idle!.callback();
		expect(harness.transports[0].closed).toBe(true);

		const next = user("second");
		await harness.step([...messages, first.output, next], host);
		expect(harness.transports.length).toBe(2);
		expect(harness.transports[1].closed).toBe(false);
		expect(harness.loadSessions).toEqual([harness.sessions[0]]);
		expect(host.conversationId).toBe(harness.sessions[0]);
	});

	it("does not arm the idle timer while a tool call is parked", async () => {
		const harness = new Harness();
		const idleStopMs = 1_000;
		const host = new AgyHost(harness.geminiDir, {
			idleStopMs,
			schedule: harness.schedule,
			startTransport: options => {
				const controller = new AbortController();
				const connection = {
					signal: controller.signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async (params: { sessionId: string }) => {
						harness.loadSessions.push(params.sessionId);
						return { configOptions: [] };
					},
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						harness.emitText(options, params.sessionId, "reading");
						options.onUpdate({
							sessionId: params.sessionId,
							update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
						});
						// Park the host at the unresolved tool call; the result never arrives.
						await options.onCall("read", { path: "foo" }, params.sessionId);
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		const read = {
			name: "read",
			description: "Read a file",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
		};
		await harness.step([user("read the file")], host, [read]);

		expect(harness.transports[0].closed).toBe(false);
		expect(harness.armedIdleStop(idleStopMs)).toBeUndefined();
	});
});
