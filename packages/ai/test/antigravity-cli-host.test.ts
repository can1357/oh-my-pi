import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	AgyHost,
	type AgyConnection,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { transcriptDigest } from "@oh-my-pi/pi-ai/providers/antigravity-cli/reconcile";
import {
	forkConversation,
	readConversationCheckpoint,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { Context, Message, Model, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai/types";
import type { McpToolOutput } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { conversationStorePath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import type { ContentBlock, PromptResponse, Usage as AgyUsage } from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, testModel } from "./helpers/uai2";
import { Database } from "bun:sqlite";

interface FakeTimer {
	delayMs: number;
	callback(): void;
	cancelled: boolean;
	cancel(): void;
}

class FakeTransport implements AgyTransport {
	readonly connection: AgyConnection;
	readonly exited: Promise<number>;
	closed = false;

	constructor(connection: AgyConnection) {
		this.connection = connection;
		this.exited = new Promise<number>(() => undefined);
	}

	close(): void {
		this.closed = true;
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
		return host.step(this.model, context, { geminiDir: this.geminiDir }, writer).then(() => writer);
	}

	armedIdleStop(idleStopMs: number): FakeTimer | undefined {
		return this.timers.find(timer => timer.delayMs === idleStopMs && !timer.cancelled);
	}
}

/** Fabricate a minimal agy conversation store readConversationCheckpoint/forkConversation accept. */
function seedConversationStore(geminiDir: string, id: string): void {
	const store = path.join(geminiDir, "antigravity-cli", "conversations", `${id}.db`);
	fs.mkdirSync(path.dirname(store), { recursive: true });
	const db = new Database(store, { create: true });
	try {
		db.exec("PRAGMA journal_mode=WAL");
		db.exec("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
		db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, data TEXT)");
		db.exec("CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data TEXT)");
		db.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data TEXT)");
		db.exec("CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data TEXT)");
		db.exec("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
		db.exec("INSERT INTO steps VALUES (0, 's0')");
		db.exec("INSERT INTO parent_references VALUES (0, 'p0')");
		db.exec("INSERT INTO gen_metadata VALUES (0, 'g0')");
		db.exec("INSERT INTO executor_metadata VALUES (0, 'e0')");
	} finally {
		db.close();
	}
}

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 0 };
}

const READ_TOOL = {
	name: "read",
	description: "Read a file",
	parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};

function readResult(writer: StepWriter, text: string): ToolResultMessage {
	const call = writer.output.content.find(block => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("step emitted no tool call");
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

it("rejects an oversized UTF-8 replay before starting a new conversation", async () => {
	const harness = new Harness();
	const host = new AgyHost({
		schedule: harness.schedule,
		startTransport: harness.startTransport,
	});
	try {
		const history = assistantMessage([{ type: "text", text: "é".repeat(75_000) }], { stopReason: "stop" });
		await expect(harness.step([user("earlier request"), history, user("latest request")], host)).rejects.toThrow(
			/Antigravity CLI conversation replay.*byte limit.*prompt was not sent/,
		);
		expect(harness.sessions).toEqual([]);
	} finally {
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("does not kill the live process or conversation when replay exceeds the byte limit after a turn", async () => {
	const harness = new Harness();
	const host = new AgyHost(harness.geminiDir, {
		schedule: harness.schedule,
		startTransport: harness.startTransport,
	});
	try {
		await harness.step([user("first request")], host);
		expect(harness.transports[0]!.closed).toBe(false);
		expect(harness.sessions).toHaveLength(1);
		const conversationId = host.conversationId;
		expect(conversationId).toBe(harness.sessions[0]);
		// A different leading user text breaks the ledger prefix, so this step is a fresh
		// replay (not a resume) and the oversized history trips replayPrompt before sending.
		const history = assistantMessage([{ type: "text", text: "\u00e9".repeat(75_000) }], { stopReason: "stop" });
		await expect(
			harness.step([user("different earlier request"), history, user("latest request")], host),
		).rejects.toThrow(/Antigravity CLI conversation replay.*byte limit.*prompt was not sent/);
		expect(harness.transports[0]!.closed).toBe(false);
		expect(host.conversationId).toBe(conversationId);
	} finally {
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("does not kill the process or ledger when a hanging step is aborted", async () => {
	const harness = new Harness();
	const gate = Promise.withResolvers<void>();
	let prompts = 0;
	let cancelled = false;
	const host = new AgyHost(harness.geminiDir, {
		schedule: harness.schedule,
		startTransport: options => {
			const connection = {
				signal: new AbortController().signal,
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
					prompts++;
					// Prompt 1 completes a normal first turn (populating the ledger);
					// prompt 2 is the hanging steer the abort interrupts.
					if (prompts === 2) await gate.promise;
					// The cancelled prompt settles with stopReason "cancelled", not a normal completion.
					if (prompts === 2 && cancelled) return { stopReason: "cancelled" };
					harness.emitText(options, params.sessionId, "ok");
					return { stopReason: "end_turn" };
				},
				// The fake records a cancel as releasing the hanging prompt.
				cancel: async () => {
					cancelled = true;
					gate.resolve();
				},
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		},
	});
	try {
		const firstMessages: Message[] = [user("first request")];
		const first = await harness.step(firstMessages, host);
		expect(first.output.stopReason).toBe("stop");
		expect(harness.transports[0]!.closed).toBe(false);
		expect(harness.sessions).toHaveLength(1);
		const conversationId = host.conversationId;

		const controller = new AbortController();
		const writer = harness.writer();
		const stepping = host.step(
			harness.model,
			{ messages: [...firstMessages, first.output, user("hanging request")] } as Context,
			{ signal: controller.signal },
			writer,
		);
		// Wait until the hanging prompt is actually in flight, then abort the step.
		while (prompts < 2) await Promise.resolve();
		controller.abort();
		await expect(stepping).rejects.toThrow("Request was aborted");
		expect(harness.transports[0]!.closed).toBe(false);
		expect(host.conversationId).toBe(conversationId);

		// The aborted partial output is not in the transcript the caller retries with:
		// the completed first turn plus a new user message should resume on the same transport.
		const resumed = await harness.step([...firstMessages, first.output, user("after abort")], host);
		expect(resumed.output.stopReason).toBe("stop");
		expect(harness.transports).toHaveLength(1);
		expect(harness.sessions).toHaveLength(1);
		expect(harness.transports[0]!.closed).toBe(false);
	} finally {
		gate.resolve();
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("settles a parked tool call when the delivering step is aborted", async () => {
	const harness = new Harness();
	let prompts = 0;
	let cancelled = false;
	// Set only when cancel() lands while prompt 2 (the steer) is in flight: that
	// steer is then the host's latest #turn, so its response must report "cancelled".
	// A later retry prompt must not take that branch once `cancelled` is latched.
	let steerCancelled = false;
	// Resolved by cancel(): the cancelled prompt settles on the notification itself,
	// because the host awaits that ack before settling the parked call — a prompt
	// waiting on the parked call would deadlock the acknowledgement.
	const cancelGate = Promise.withResolvers<void>();
	let callPromise: Promise<McpToolOutput> | undefined;
	const host = new AgyHost(harness.geminiDir, {
		schedule: harness.schedule,
		startTransport: options => {
			const connection = {
				signal: new AbortController().signal,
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
					prompts++;
					if (prompts === 1) {
						options.onUpdate({
							sessionId: params.sessionId,
							update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
						});
						callPromise = options.onCall("read", { path: "foo" }, params.sessionId);
						const out = await callPromise;
						// agy holds one prompt at a time: the steer is accepted (end_turn) once
						// the parked call settles, cancelled only if cancel() had marked it.
						if (cancelled && out.isError) return { stopReason: "cancelled" };
						return { stopReason: "end_turn" };
					}
					// The steering prompt waits for the parked call, like the prompt it steers,
					// but a cancel settles it first: see cancelGate.
					await Promise.race([callPromise!, cancelGate.promise]);
					// When the abort cancelled this steer, it IS the host's #turn (#turn=
					// the latest prompt), and #cancelTurn requires stopReason "cancelled"
					// from it; returning end_turn would throw and close the transport.
					// Gated to prompt 2 (not the latched `cancelled`) so the retry's
					// prompt 3, whose settled callPromise is still an error, takes done path.
					if (prompts === 2 && steerCancelled) return { stopReason: "cancelled" };
					harness.emitText(options, params.sessionId, "done");
					return { stopReason: "end_turn" };
				},
				cancel: async () => {
					cancelled = true;
					if (prompts === 2) steerCancelled = true;
					cancelGate.resolve();
				},
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		},
	});
	try {
		const messages: Message[] = [user("read the file")];
		const parked = await harness.step(messages, host, [READ_TOOL]);
		expect(parked.output.stopReason).toBe("toolUse");
		expect(callPromise).toBeDefined();
		const conversationId = host.conversationId;
		expect(harness.transports[0]!.closed).toBe(false);

		// The trailing user message makes the delivering step steer (a second prompt) and
		// wait for the parked prompt to settle before releasing the tool result: abort
		// lands in that window, with the call still parked.
		const delivering: Message[] = [...messages, parked.output, readResult(parked, "A"), user("now also say done")];
		const controller = new AbortController();
		const stepping = host.step(
			harness.model,
			{ messages: delivering, tools: [READ_TOOL] } as Context,
			{ signal: controller.signal },
			harness.writer(),
		);
		// Wait until the steer prompt is actually in flight (#configure has resolved
		// and #prompt started), otherwise the abort lands during setup, before the
		// parked call is ever delivered a cancellation.
		while (prompts < 2) await Promise.resolve();
		// Attach the rejection expectation after aborting: `expect().rejects` must not
		// run while the delivering step is parked on the call, or its lazy matcher
		// spins the event loop and the abort below is never reached.
		controller.abort();
		const timeout = Promise.withResolvers<never>();
		const timer = setTimeout(() => timeout.reject(new Error("parked tool call did not settle on abort")), 500);
		const settled = await Promise.race([callPromise!, timeout.promise]);
		clearTimeout(timer);
		expect(settled).toEqual({
			content: [{ type: "text", text: "Tool call cancelled: the host stopped this turn." }],
			isError: true,
		});
		await expect(stepping).rejects.toThrow("Request was aborted");
		expect(harness.transports).toHaveLength(1);
		expect(harness.transports[0]!.closed).toBe(false);
		expect(host.conversationId).toBe(conversationId);

		// The aborted step's partial output is discarded; retrying the delivering
		// transcript completes on the same transport.
		const retried = await harness.step(delivering, host, [READ_TOOL]);
		expect(retried.output.stopReason).toBe("stop");
		expect(retried.output.content).toEqual([{ type: "text", text: "done" }]);
		expect(harness.transports).toHaveLength(1);
		expect(harness.transports[0]!.closed).toBe(false);
	} finally {
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("prices a turn's reported usage at the model's list rates", () => {
	const model = testModel("antigravity-acp", "antigravity-cli", "gemini-4-neon", {
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	});
	const writer = new StepWriter(model, new AssistantMessageEventStream());
	writer.usage(32_148, { inputTokens: 21_851, outputTokens: 297, cachedReadTokens: 10_000, totalTokens: 32_148 });
	const { cost } = writer.output.usage;
	expect(cost.input).toBeCloseTo(0.065553, 9);
	expect(cost.output).toBeCloseTo(0.004455, 9);
	expect(cost.cacheRead).toBeCloseTo(0.0015, 9);
	expect(cost.total).toBeCloseTo(0.071508, 9);
});

describe("AgyHost idle stop", () => {
	it("stops the transport on the idle timer and reloads the same conversation on the next turn", async () => {
		const harness = new Harness();
		const idleStopMs = 1_000;
		const host = new AgyHost({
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
		const host = new AgyHost({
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
		await harness.step([user("read the file")], host, [READ_TOOL]);

		expect(harness.transports[0].closed).toBe(false);
		expect(harness.armedIdleStop(idleStopMs)).toBeUndefined();
	});
});

it("does not kill the transport when a cancel ack races the aborted step's retry", async () => {
	const harness = new Harness();
	const gate = Promise.withResolvers<void>();
	let prompts = 0;
	let cancels = 0;
	const host = new AgyHost(harness.geminiDir, {
		schedule: harness.schedule,
		startTransport: options => {
			const connection = {
				signal: new AbortController().signal,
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
					prompts++;
					if (prompts === 2) {
						// Hangs until the delayed cancel ack below releases it, then settles cancelled.
						await gate.promise;
						return { stopReason: "cancelled" };
					}
					harness.emitText(options, params.sessionId, "ok");
					return { stopReason: "end_turn" };
				},
				// The cancel ack is delayed: it resolves only after this test releases the gate,
				// by which time the aborted step has rejected and a retry has already started.
				cancel: async () => {
					cancels++;
					await gate.promise;
				},
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		},
	});
	try {
		const firstMessages: Message[] = [user("first request")];
		const first = await harness.step(firstMessages, host);
		expect(first.output.stopReason).toBe("stop");
		const conversationId = host.conversationId;
		const controller = new AbortController();
		const stepping = host.step(
			harness.model,
			{ messages: [...firstMessages, first.output, user("hanging request")] } as Context,
			{ signal: controller.signal },
			harness.writer(),
		);
		while (prompts < 2) await Promise.resolve();
		controller.abort();
		await expect(stepping).rejects.toThrow("Request was aborted");
		// Start the retry without awaiting the delayed cancel ack (gate still closed,
		// cancels === 1 in flight). Old code: the late ack path threw through #fail
		// and closed the transport under the retry.
		expect(cancels).toBe(1);
		const retriedPromise = harness.step([...firstMessages, first.output, user("after abort")], host);
		gate.resolve();
		// Flush the delayed ack so any #fail it triggers would land before these assertions.
		for (let tick = 0; tick < 20; tick++) await Promise.resolve();
		const retried = await retriedPromise;
		expect(retried.output.stopReason).toBe("stop");
		expect(harness.transports).toHaveLength(1);
		expect(harness.transports[0]!.closed).toBe(false);
		expect(host.conversationId).toBe(conversationId);
	} finally {
		gate.resolve();
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("re-runs initialize after an abort during initialize instead of reusing an uninitialized connection", async () => {
	const harness = new Harness();
	const initGate = Promise.withResolvers<void>();
	let initializes = 0;
	let initialized = false;
	const host = new AgyHost(harness.geminiDir, {
		schedule: harness.schedule,
		startTransport: options => {
			const connection = {
				signal: new AbortController().signal,
				initialize: async () => {
					initializes++;
					if (initializes === 1) await initGate.promise;
					initialized = true;
					return {};
				},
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
					// A real ACP connection refuses prompts before initialize completes;
					// reusing the half-initialized connection would fail here.
					if (!initialized) throw new Error("connection not initialized");
					harness.emitText(options, params.sessionId, "ok");
					return { stopReason: "end_turn" };
				},
				cancel: async () => ({}),
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		},
	});
	try {
		const controller = new AbortController();
		const stepping = host.step(
			harness.model,
			{ messages: [user("first request")] } as Context,
			{ signal: controller.signal },
			harness.writer(),
		);
		while (initializes < 1) await Promise.resolve();
		controller.abort();
		await expect(stepping).rejects.toThrow("Request was aborted");
		// Do NOT release the in-flight initialize: it never completes for the aborted
		// attempt. The next step (same tools/cwd, so processMoves is false) must not
		// reuse that uninitialized connection; it must re-run initialize.
		const retried = await harness.step([user("first request")], host);
		expect(retried.output.stopReason).toBe("stop");
		expect(initializes).toBeGreaterThan(1);
		// The abort during initialize closes the first transport; the retry starts a
		// second one and re-runs initialize on it. The contract is that the re-run
		// succeeds, not that the half-initialized transport is reused.
		expect(harness.transports).toHaveLength(2);
		expect(harness.transports[0]!.closed).toBe(true);
		expect(harness.transports[1]!.closed).toBe(false);
	} finally {
		initGate.resolve();
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("does not kill the transport or conversation when the stale-replay fallback is oversized", async () => {
	const harness = new Harness();
	const host = new AgyHost(harness.geminiDir, {
		schedule: harness.schedule,
		startTransport: harness.startTransport,
	});
	try {
		const first = await harness.step([user("first request")], host);
		expect(first.output.stopReason).toBe("stop");
		expect(harness.transports[0]!.closed).toBe(false);
		const conversationId = host.conversationId;
		// Forge a checkpoint-bearing assistant turn in the shape planTurn's restore scan
		// accepts: the transcript digest matches and a checkpoint is present, so the step
		// takes the restore path, forkConversation throws (no recorded store), and the
		// fallback replays the whole transcript fresh. The oversized history must trip
		// the byte limit at that fallback buildReplay, not tear down the live transport.
		// The oversized history sits BEFORE the checkpoint turn, so the restore
		// plan's own replay (just the trailing user message) is small and passes
		// the first buildReplay; only the stale fallback's full-transcript replay
		// trips the byte limit.
		const oversized = assistantMessage([{ type: "text", text: "\u00e9".repeat(75_000) }], { stopReason: "stop" });
		const small = assistantMessage([{ type: "text", text: "ok" }], { stopReason: "stop" });
		const prefix: Message[] = [oversized, small];
		const payload = {
			type: "antigravityCli" as const,
			conversationId: conversationId!,
			digest: transcriptDigest(prefix),
			checkpoint: { steps: 1, generations: 1, executions: 1 },
		};
		const forged = { ...small, providerPayload: payload };
		const messages: Message[] = [oversized, forged, user("latest request")];
		await expect(harness.step(messages, host)).rejects.toThrow(
			/Antigravity CLI conversation replay.*byte limit.*prompt was not sent/,
		);
		expect(harness.transports[0]!.closed).toBe(false);
		expect(host.conversationId).toBe(conversationId);
		// The host is still usable on the same conversation for a small next step.
		const next = await harness.step([user("first request"), first.output, user("small next request")], host);
		expect(next.output.stopReason).toBe("stop");
		expect(harness.transports).toHaveLength(1);
		expect(harness.transports[0]!.closed).toBe(false);
		expect(host.conversationId).toBe(conversationId);
	} finally {
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("restore: a valid checkpoint restores an over-limit transcript and sends only the suffix", async () => {
	const harness = new Harness();
	const prompts: string[] = [];
	const host = new AgyHost(harness.geminiDir, {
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
				prompt: async (params: { sessionId: string; prompt: { type: string; text?: string }[] }) => {
					prompts.push(params.prompt.map(block => block.text ?? "").join("\n"));
					harness.emitText(options, params.sessionId, "restored");
					return { stopReason: "end_turn" };
				},
				cancel: async () => ({}),
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		},
	});
	try {
		const first = await harness.step([user("first request")], host);
		expect(first.output.stopReason).toBe("stop");
		const conversationId = host.conversationId!;
		seedConversationStore(harness.geminiDir, conversationId);
		const oversized = assistantMessage([{ type: "text", text: "\u00e9".repeat(75_000) }], { stopReason: "stop" });
		const small = assistantMessage([{ type: "text", text: "ok" }], { stopReason: "stop" });
		const prefix: Message[] = [oversized, small];
		const checkpoint = readConversationCheckpoint(harness.geminiDir, conversationId, transcriptDigest(prefix));
		const forkId = forkConversation(harness.geminiDir, conversationId, checkpoint, transcriptDigest(prefix));
		const payload = { type: "antigravityCli" as const, conversationId, digest: transcriptDigest(prefix), checkpoint };
		const forged = { ...small, providerPayload: payload };
		const restored = await harness.step([oversized, forged, user("tiny suffix")], host);
		expect(restored.output.stopReason).toBe("stop");
		// The host forks again inside the step (a fresh id); it loaded that fork, not the source.
		expect(forkId).not.toBe(conversationId);
		expect(harness.loadSessions).toHaveLength(1);
		expect(harness.loadSessions[0]).not.toBe(conversationId);
		expect(harness.loadSessions[0]).not.toBe(forkId);
		expect(prompts.at(-1)).toBe("tiny suffix");
		expect(prompts.at(-1)).not.toContain("é");
	} finally {
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

it("abort during configure: a retry for A reconfigures to A before prompting", async () => {
	const harness = new Harness();
	const modelA = harness.model;
	const modelB = testModel("antigravity-acp", "antigravity-cli", "agy-test-b");
	const configGate = Promise.withResolvers<void>();
	const calls: string[] = [];
	const promptsOn: string[] = [];
	let nativeModel: string | undefined;
	const host = new AgyHost(harness.geminiDir, {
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
				loadSession: async () => ({ configOptions: [] }),
				closeSession: async () => ({}),
				setSessionConfigOption: async (params: { configId: string; value: string }) => {
					calls.push(`${params.configId}=${params.value}`);
					if (params.configId === "model") {
						if (params.value === modelB.id) await configGate.promise;
						nativeModel = params.value;
					}
					return { configOptions: [] };
				},
				prompt: async (params: { sessionId: string }) => {
					promptsOn.push(nativeModel ?? "(unset)");
					harness.emitText(options, params.sessionId, "ok");
					return { stopReason: "end_turn" };
				},
				cancel: async () => ({}),
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		},
	});
	try {
		const first = await harness.step([user("first request")], host);
		expect(first.output.stopReason).toBe("stop");
		const conversationId = host.conversationId;
		calls.length = 0;
		promptsOn.length = 0;
		const controller = new AbortController();
		const writerB = new StepWriter(modelB, new AssistantMessageEventStream());
		const steppingB = host.step(
			modelB,
			{ messages: [user("first request"), first.output, user("second request")] } as Context,
			{ signal: controller.signal },
			writerB,
		);
		while (!calls.includes(`model=${modelB.id}`)) await Promise.resolve();
		controller.abort();
		const retryWriter = harness.writer();
		const retryPromise = host
			.step(modelA, { messages: [user("first request"), first.output, user("retry request")] } as Context, {}, retryWriter)
			.then(() => retryWriter);
		configGate.resolve();
		await expect(steppingB).rejects.toThrow("Request was aborted");
		const retried = await retryPromise;
		expect(retried.output.stopReason).toBe("stop");
		expect(calls).toEqual([`model=${modelB.id}`, `model=${modelA.id}`]);
		expect(promptsOn).toEqual([modelA.id]);
		expect(harness.transports).toHaveLength(1);
		expect(harness.transports[0]!.closed).toBe(false);
		expect(host.conversationId).toBe(conversationId);
	} finally {
		configGate.resolve();
		host.close();
		fs.rmSync(harness.geminiDir, { recursive: true, force: true });
	}
});

describe("AgyHost sibling tool calls", () => {
	it("hands parallel MCP calls to omp one step at a time on the same live conversation", async () => {
		const harness = new Harness();
		const outputs: McpToolOutput[] = [];
		const host = new AgyHost({
			schedule: harness.schedule,
			startTransport: options => {
				const connection = {
					signal: new AbortController().signal,
					initialize: async () => ({}),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params: { sessionId: string }) => {
						for (const id of ["t1", "t2", "t3"]) {
							options.onUpdate({
								sessionId: params.sessionId,
								update: { sessionUpdate: "tool_call", toolCallId: id, title: "mcp_ide-tools_read" },
							});
						}
						// One model response with three sibling calls: agy issues all MCP requests at once.
						outputs.push(
							...(await Promise.all(
								["a", "b", "c"].map(file => options.onCall("read", { path: file }, params.sessionId)),
							)),
						);
						harness.emitText(options, params.sessionId, "summary");
						return { stopReason: "end_turn" };
					},
					cancel: async () => ({}),
				} as unknown as AgyConnection;
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});

		const messages: Message[] = [user("read a, b and c")];
		const paths: unknown[] = [];
		for (const text of ["A", "B", "C"]) {
			const step = await harness.step(messages, host, [READ_TOOL]);
			expect(step.output.stopReason).toBe("toolUse");
			const call = step.output.content.find(block => block.type === "toolCall");
			paths.push(call?.type === "toolCall" ? call.arguments.path : undefined);
			messages.push(step.output, readResult(step, text));
		}
		const last = await harness.step(messages, host, [READ_TOOL]);

		expect(paths).toEqual(["a", "b", "c"]);
		expect(outputs.map(output => output.content)).toEqual([
			[{ type: "text", text: "A" }],
			[{ type: "text", text: "B" }],
			[{ type: "text", text: "C" }],
		]);
		expect(last.output.stopReason).toBe("stop");
		expect(last.output.content).toEqual([{ type: "text", text: "summary" }]);
		expect(harness.sessions).toHaveLength(1);
		expect(harness.transports).toHaveLength(1);
		expect(harness.transports[0].closed).toBe(false);
	});
});

describe("AgyHost usage of prompts that end without a live step", () => {
	// Totals agy 1.5.29 reported for a cancelled two-call prompt and for a later one-call prompt.
	const EARLIER: AgyUsage = {
		inputTokens: 4_349,
		outputTokens: 262,
		cachedReadTokens: 14_811,
		cachedWriteTokens: 0,
		thoughtTokens: 170,
		totalTokens: 19_422,
	};
	const LATER: AgyUsage = {
		inputTokens: 995,
		outputTokens: 823,
		cachedReadTokens: 34_492,
		cachedWriteTokens: 0,
		thoughtTokens: 0,
		totalTokens: 36_310,
	};
	const model = testModel("antigravity-acp", "antigravity-cli", "agy-test", {
		cost: { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
	});

	/** A typed connection whose prompts run `prompts` in order; `cancel` ends the prompt it interrupts. */
	function scriptedConnection(
		harness: Harness,
		prompts: ((sessionId: string, cancelled: Promise<void>) => Promise<PromptResponse>)[],
	): AgyConnection {
		let cancelled = Promise.withResolvers<void>();
		return {
			signal: new AbortController().signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				const sessionId = crypto.randomUUID();
				harness.sessions.push(sessionId);
				return { sessionId, configOptions: [] };
			},
			loadSession: async () => ({ configOptions: [] }),
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions: [] }),
			prompt: async params => {
				const next = prompts.shift();
				if (!next) throw new Error("unexpected prompt");
				return next(params.sessionId, cancelled.promise);
			},
			cancel: async () => {
				cancelled.resolve();
				cancelled = Promise.withResolvers<void>();
			},
		};
	}

	function announce(options: AgyTransportOptions, sessionId: string, id: string): void {
		options.onUpdate({
			sessionId,
			update: { sessionUpdate: "tool_call", toolCallId: id, title: "mcp_ide-tools_read" },
		});
	}

	async function step(harness: Harness, host: AgyHost, messages: Message[], stepModel = model): Promise<StepWriter> {
		const writer = new StepWriter(stepModel, new AssistantMessageEventStream());
		await host.step(stepModel, { messages, tools: [READ_TOOL] }, { geminiDir: harness.geminiDir }, writer);
		return writer;
	}

	it("bills a prompt cancelled by a detached tool call on the next published step, once", async () => {
		const harness = new Harness();
		const holdLimitMs = 1_000;
		const host = new AgyHost({
			holdLimitMs,
			schedule: harness.schedule,
			startTransport: options => {
				const connection = scriptedConnection(harness, [
					async (sessionId, cancelled) => {
						announce(options, sessionId, "t1");
						void options.onCall("read", { path: "a" }, sessionId);
						await cancelled;
						return { stopReason: "cancelled", usage: EARLIER };
					},
					async sessionId => {
						announce(options, sessionId, "t2");
						await options.onCall("read", { path: "b" }, sessionId);
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a, then b")];
			const parked = await step(harness, host, messages);
			expect(parked.output.usage.totalTokens).toBe(0);
			// omp's tool outlives the hold limit: the host cancels agy's prompt and keeps running the tool.
			const hold = harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled);
			hold!.callback();
			messages.push(parked.output, readResult(parked, "A"));

			const late = await step(harness, host, messages);
			expect(late.output.stopReason).toBe("toolUse");
			expect(late.output.usage).toMatchObject({
				input: 4_349,
				output: 262,
				cacheRead: 14_811,
				totalTokens: 4_349 + 262 + 14_811,
				reasoningTokens: 170,
				// agy reported no occupancy for this prompt yet, so the step must not anchor context accounting.
				contextTokens: 0,
			});
			expect(late.output.usage.cost.total).toBeCloseTo(0.01919865, 9);
			messages.push(late.output, readResult(late, "B"));

			const last = await step(harness, host, messages);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.usage).toMatchObject({ input: 995, output: 823, cacheRead: 34_492, totalTokens: 36_310 });
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("runs a tool call whose announcement arrives late, then orders the next call after its own announcement", async () => {
		const harness = new Harness();
		const announcementTimeoutMs = 2_000;
		const host = new AgyHost({
			announcementTimeoutMs,
			schedule: harness.schedule,
			startTransport: options => {
				const connection = scriptedConnection(harness, [
					async sessionId => {
						const result = options.onCall("read", { path: "a" }, sessionId);
						// ACP lags MCP: the wait for the announcement expires before agy's tool_call update lands.
						harness.timers.find(timer => timer.delayMs === announcementTimeoutMs && !timer.cancelled)!.callback();
						if ((await result).isError) throw new Error("late-announced call was rejected");
						announce(options, sessionId, "t1");
						// The late t1 must not stand in for t2: text agy streamed before t2 belongs ahead of the call.
						const second = options.onCall("read", { path: "b" }, sessionId);
						// Drain microtasks so an already-credited announcement would let b park before agy's ACP channel catches up.
						for (let tick = 0; tick < 10; tick++) await Promise.resolve();
						harness.emitText(options, sessionId, "reading b");
						announce(options, sessionId, "t2");
						await second;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn" };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			expect(parked.output.stopReason).toBe("toolUse");
			messages.push(parked.output, readResult(parked, "A"));

			const next = await step(harness, host, messages);
			expect(next.output.stopReason).toBe("toolUse");
			expect(next.output.content.map(block => block.type)).toEqual(["text", "toolCall"]);
			expect(next.output.content[0]).toEqual({ type: "text", text: "reading b" });
			messages.push(next.output, readResult(next, "B"));

			const last = await step(harness, host, messages);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.content).toEqual([{ type: "text", text: "done" }]);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("drops a cancelled prompt's usage when the next step runs on another model", async () => {
		const harness = new Harness();
		const holdLimitMs = 1_000;
		const otherModel = testModel("antigravity-acp", "antigravity-cli", "agy-test-other", {
			cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 },
		});
		const detached = Promise.withResolvers<McpToolOutput>();
		const host = new AgyHost({
			holdLimitMs,
			schedule: harness.schedule,
			startTransport: options => {
				const connection = scriptedConnection(harness, [
					async (sessionId, cancelled) => {
						announce(options, sessionId, "t1");
						// Settles once the host has detached the call, so a model switch keeps the conversation.
						options.onCall("read", { path: "a" }, sessionId).then(detached.resolve);
						await cancelled;
						return { stopReason: "cancelled", usage: EARLIER };
					},
					async sessionId => {
						// Parks before this prompt reports usage, so only the model check keeps the old totals off it.
						announce(options, sessionId, "t2");
						await options.onCall("read", { path: "b" }, sessionId);
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a, then b")];
			const parked = await step(harness, host, messages);
			const hold = harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled);
			hold!.callback();
			await detached.promise;
			messages.push(parked.output, readResult(parked, "A"));

			const switched = await step(harness, host, messages, otherModel);
			expect(harness.sessions).toHaveLength(1);
			expect(switched.output.model).toBe("agy-test-other");
			expect(switched.output.stopReason).toBe("toolUse");
			expect(switched.output.usage.totalTokens).toBe(0);
			expect(switched.output.usage.cost.total).toBe(0);
			messages.push(switched.output, readResult(switched, "B"));

			const last = await step(harness, host, messages, otherModel);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.usage).toMatchObject({ input: 995, output: 823, cacheRead: 34_492, totalTokens: 36_310 });
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("adds a prompt ended by a steering message to the turn that finishes after it", async () => {
		const harness = new Harness();
		const host = new AgyHost({
			schedule: harness.schedule,
			startTransport: options => {
				const steered = Promise.withResolvers<void>();
				let toolResult: Promise<McpToolOutput> | undefined;
				const connection = scriptedConnection(harness, [
					async sessionId => {
						announce(options, sessionId, "t1");
						toolResult = options.onCall("read", { path: "a" }, sessionId);
						await steered.promise;
						return { stopReason: "end_turn", usage: EARLIER };
					},
					async sessionId => {
						steered.resolve();
						await toolResult;
						harness.emitText(options, sessionId, "done");
						return { stopReason: "end_turn", usage: LATER };
					},
				]);
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await step(harness, host, messages);
			messages.push(parked.output, readResult(parked, "A"), user("also say done"));

			const last = await step(harness, host, messages);
			expect(last.output.stopReason).toBe("stop");
			expect(last.output.usage).toMatchObject({
				input: 4_349 + 995,
				output: 262 + 823,
				cacheRead: 14_811 + 34_492,
				totalTokens: 19_422 + 36_310,
				reasoningTokens: 170,
			});
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});

describe("AgyHost on-disk conversations", () => {
	/** An agy-shaped store, as agy creates one for a new conversation. */
	function createStore(geminiDir: string, id: string): void {
		const file = conversationStorePath(geminiDir, id);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const db = new Database(file);
		try {
			db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
			db.run("CREATE TABLE steps (idx INTEGER PRIMARY KEY, data TEXT)");
			db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
		} finally {
			db.close();
		}
	}

	function storedSteps(geminiDir: string, id: string): string[] {
		const db = new Database(conversationStorePath(geminiDir, id), { readonly: true });
		try {
			return db
				.query<{ data: string }, []>("SELECT data FROM steps ORDER BY idx")
				.all()
				.map(row => row.data);
		} finally {
			db.close();
		}
	}

	const promptText = (blocks: ContentBlock[]) =>
		blocks.map(block => (block.type === "text" ? block.text : "")).join("");

	/** Records each prompt as a step, as agy does; the first prompt parks a `read` call until answered or cancelled. */
	function toolLoop(harness: Harness, prompts: ContentBlock[][], failIn?: string) {
		return (options: AgyTransportOptions): Promise<AgyTransport> => {
			const cancelled = Promise.withResolvers<void>();
			const connection = {
				signal: new AbortController().signal,
				initialize: async () => ({ protocolVersion: 1 }),
				newSession: async () => {
					const sessionId = crypto.randomUUID();
					createStore(options.geminiDir, sessionId);
					harness.sessions.push(sessionId);
					return { sessionId, configOptions: [] };
				},
				loadSession: async (params: { sessionId: string }) => {
					harness.loadSessions.push(params.sessionId);
					return { configOptions: [] };
				},
				closeSession: async () => ({}),
				setSessionConfigOption: async () => ({ configOptions: [] }),
				prompt: async (params: { sessionId: string; prompt: ContentBlock[] }): Promise<PromptResponse> => {
					prompts.push(params.prompt);
					const db = new Database(conversationStorePath(options.geminiDir, params.sessionId));
					try {
						db.run("INSERT INTO steps (data) VALUES (?)", [promptText(params.prompt)]);
					} finally {
						db.close();
					}
					if (options.geminiDir === failIn) throw new Error("quota exhausted");
					if (prompts.length === 1) {
						options.onUpdate({
							sessionId: params.sessionId,
							update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
						});
						const answered = options.onCall("read", { path: "a" }, params.sessionId).then(() => true);
						if (!(await Promise.race([answered, cancelled.promise.then(() => false)]))) {
							return { stopReason: "cancelled" };
						}
					}
					harness.emitText(options, params.sessionId, "done");
					return { stopReason: "end_turn" };
				},
				cancel: async () => cancelled.resolve(),
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		};
	}

	async function run(
		host: AgyHost,
		harness: Harness,
		messages: Message[],
		geminiDir: string,
		credentialVersion: string,
	) {
		const writer = harness.writer();
		await host.step(
			harness.model,
			{ messages, tools: [READ_TOOL] } as Context,
			{ geminiDir, credentialVersion },
			writer,
		);
		return writer;
	}

	it("continues the on-disk conversation in a new host after agy stopped at a tool call", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const options = { schedule: harness.schedule, startTransport: toolLoop(harness, prompts) };
		const first = new AgyHost(options);
		const second = new AgyHost(options);
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(first, harness, messages, harness.geminiDir, "v1");
			first.close();
			messages.push(parked.output, readResult(parked, "contents of a"));

			const answer = await run(second, harness, messages, harness.geminiDir, "v1");

			expect(answer.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions).toHaveLength(1);
			// The new host continues its own copy, never the store the first host may still write.
			expect(harness.loadSessions[0]).not.toBe(harness.sessions[0]);
			expect(storedSteps(harness.geminiDir, harness.loadSessions[0]!)[0]).toContain("read a");
			expect(promptText(prompts[1]!)).toContain("contents of a");
			expect(promptText(prompts[1]!)).not.toContain("conversation-checkpoint");
		} finally {
			second.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("carries the latest conversation across account rotations without replaying it", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const host = new AgyHost({ schedule: harness.schedule, startTransport: toolLoop(harness, prompts) });
		const accountA = path.join(harness.geminiDir, "a");
		const accountB = path.join(harness.geminiDir, "b");
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(host, harness, messages, accountA, "a");
			messages.push(parked.output, readResult(parked, "contents of a"));
			const answered = await run(host, harness, messages, accountB, "b");
			messages.push(answered.output, user("summarize"));

			const back = await run(host, harness, messages, accountA, "a");

			expect(back.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions).toHaveLength(2);
			expect(harness.loadSessions).not.toContain(harness.sessions[0]);
			// Back under the first account, agy holds the turn that ran under the second.
			const steps = storedSteps(accountA, harness.loadSessions[1]!);
			expect(steps.some(step => step.includes("contents of a"))).toBe(true);
			expect(steps.at(-1)).toContain("summarize");
			expect(prompts.slice(1).some(prompt => promptText(prompt).includes("conversation-checkpoint"))).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("keeps the conversation when the first step under a rotated account fails", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const accountA = path.join(harness.geminiDir, "a");
		const accountB = path.join(harness.geminiDir, "b");
		const accountC = path.join(harness.geminiDir, "c");
		const host = new AgyHost({ schedule: harness.schedule, startTransport: toolLoop(harness, prompts, accountB) });
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(host, harness, messages, accountA, "a");
			messages.push(parked.output, readResult(parked, "contents of a"));
			await expect(run(host, harness, messages, accountB, "b")).rejects.toThrow("quota exhausted");

			const answer = await run(host, harness, messages, accountC, "c");

			expect(answer.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(promptText(prompts.at(-1)!)).toContain("contents of a");
			expect(promptText(prompts.at(-1)!)).not.toContain("conversation-checkpoint");
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});
