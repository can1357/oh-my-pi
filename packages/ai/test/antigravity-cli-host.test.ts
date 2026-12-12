import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { streamAntigravityCli } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import { conversationStorePath } from "@oh-my-pi/pi-ai/providers/antigravity-cli/conversation-store";
import * as agyCredentials from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import * as agyHostModule from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import {
	AgyHost,
	type AgyConnection,
	type AgyHostOptions,
	type AgyScheduler,
	type AgyTransport,
	type AgyTransportOptions,
} from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import type { McpToolOutput } from "@oh-my-pi/pi-ai/providers/antigravity-cli/mcp-bridge";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import type { AssistantMessage, Context, Message, Model, Tool, ToolResultMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { PromptRequest, PromptResponse, SessionConfigOption } from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, testModel } from "./helpers/uai2";

const IDLE_MS = 5 * 60_000;

const model = buildModel({
	api: "antigravity-acp",
	provider: "antigravity-cli",
	id: "gemini-3.8-flash",
	name: "Test model",
	baseUrl: "",
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	maxTokens: 8_192,
	contextWindow: 200_000,
	reasoning: true,
});
const tools: Tool[] = [{ name: "read", description: "Read a file", parameters: type({ path: "string" }) }];
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });

class Queue<T> {
	#items: T[] = [];
	#waiters: PromiseWithResolvers<T>[] = [];
	push(item: T): void {
		const waiter = this.#waiters.shift();
		if (waiter) waiter.resolve(item);
		else this.#items.push(item);
	}
	next(): Promise<T> {
		if (this.#items.length > 0) return Promise.resolve(this.#items.shift()!);
		const waiter = Promise.withResolvers<T>();
		this.#waiters.push(waiter);
		return waiter.promise;
	}
}

class Clock {
	readonly timers = new Map<object, { ms: number; callback(): void }>();
	readonly schedule: AgyScheduler = (ms, callback) => {
		const token = {};
		this.timers.set(token, { ms, callback });
		return {
			cancel: () => {
				this.timers.delete(token);
			},
		};
	};
}

interface FakePrompt {
	request: PromptRequest;
	response: PromiseWithResolvers<PromptResponse>;
}

class FakeAgy implements AgyTransport {
	readonly options: AgyTransportOptions;
	readonly prompts = new Queue<FakePrompt>();
	readonly abort = new AbortController();
	readonly exit = Promise.withResolvers<number>();
	readonly exited = this.exit.promise;
	readonly connection: AgyConnection;
	closed = false;
	currentId = "";
	#pending = new Set<FakePrompt>();

	constructor(options: AgyTransportOptions) {
		this.options = options;
		const configOptions: SessionConfigOption[] = [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: model.id,
				options: [{ value: model.id, name: model.id }],
			},
			{
				id: "thought_level",
				name: "Reasoning",
				type: "select",
				currentValue: "medium",
				options: [
					{ value: "medium", name: "Medium" },
					{ value: "high", name: "High" },
				],
			},
		];
		this.connection = {
			signal: this.abort.signal,
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				this.currentId = crypto.randomUUID();
				return { sessionId: this.currentId, configOptions };
			},
			loadSession: async params => {
				this.currentId = params.sessionId;
				return { configOptions };
			},
			closeSession: async () => ({}),
			setSessionConfigOption: async () => ({ configOptions }),
			prompt: request => {
				for (const old of this.#pending) old.response.resolve({ stopReason: "end_turn" });
				const prompt = { request, response: Promise.withResolvers<PromptResponse>() };
				this.#pending.add(prompt);
				this.prompts.push(prompt);
				void prompt.response.promise.then(
					() => this.#pending.delete(prompt),
					() => this.#pending.delete(prompt),
				);
				return prompt.response.promise;
			},
			cancel: async () => {
				for (const prompt of this.#pending) prompt.response.resolve({ stopReason: "cancelled" });
			},
		};
	}

	text(text: string): void {
		this.options.onUpdate({
			sessionId: this.currentId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
		});
	}
	call(name = "read", args: Record<string, unknown> = { path: "a.txt" }, id = this.currentId): Promise<McpToolOutput> {
		this.options.onUpdate({
			sessionId: id,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: crypto.randomUUID(),
				title: `mcp_ide-tools_${name}`,
				status: "in_progress",
			},
		});
		return this.options.onCall(name, args, id);
	}
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.abort.abort();
		for (const prompt of this.#pending) prompt.response.reject(new Error("connection closed"));
		this.exit.resolve(0);
	}
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture(options: AgyHostOptions = {}) {
	const dir = await mkdtemp(path.join(os.tmpdir(), "agy-host-test-"));
	const started = new Queue<FakeAgy>();
	const clock = new Clock();
	const host = new AgyHost(dir, {
		startupTimeoutMs: 500,
		cancelTimeoutMs: 60,
		announcementTimeoutMs: 30,
		schedule: clock.schedule,
		startTransport: async input => {
			const fake = new FakeAgy(input);
			started.push(fake);
			return fake;
		},
		...options,
	});
	cleanup.push(async () => {
		await host.dispose();
		await rm(dir, { recursive: true, force: true });
	});
	return { host, started, dir };
}

function result(message: AssistantMessage, text = "actual file body"): ToolResultMessage {
	const call = message.content.find(block => block.type === "toolCall");
	if (!call || call.type !== "toolCall") throw new Error("Expected a tool call");
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 0,
	};
}

function mockImplicitHosts(...hosts: AgyHost[]): void {
	vi.spyOn(agyCredentials, "agyCredentialKey").mockReturnValue("implicit-account");
	vi.spyOn(agyCredentials, "agyCredentialVersion").mockReturnValue("credential-version");
	vi.spyOn(agyCredentials, "stageAgyCredentials").mockResolvedValue(undefined);
	let next = 0;
	vi.spyOn(agyHostModule, "AgyHost").mockImplementation((() => {
		const host = hosts[next++];
		if (!host) throw new Error("Unexpected implicit host construction");
		return host;
	}) as never);
}

function implicitStep(messages: Message[], sessionId: string): AssistantMessageEventStream {
	return streamAntigravityCli(model, { messages, tools }, { apiKey: "test", sessionId });
}

async function waitForIdleTimer(
	setTimeoutSpy: { mock: { calls: unknown[][] } },
	expectedCount: number,
	errorMessage: string,
): Promise<void> {
	for (let i = 0; i < 1000; i++) {
		const armed = setTimeoutSpy.mock.calls.filter(call => call[1] === IDLE_MS).length;
		if (armed >= expectedCount) return;
		await Promise.resolve();
	}
	throw new Error(errorMessage);
}

describe("implicit host retention", () => {
	it("closes a parked host, keeps its disk history, and replays a late tool result", async () => {
		const parkedState = await fixture();
		const replayState = await fixture();
		mockImplicitHosts(parkedState.host, replayState.host);
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const sessionId = crypto.randomUUID();
		const first = implicitStep([user("read a.txt")], sessionId);
		const fake = await parkedState.started.next();
		await fake.prompts.next();
		fake.text("Reading now.");
		const heldCall = fake.call();
		const assistant = await first.result();
		expect(assistant.stopReason).toBe("toolUse");

		const store = conversationStorePath(parkedState.dir, fake.currentId);
		const artifacts = [
			store,
			`${store}.checkpoints`,
			path.join(parkedState.dir, "antigravity-cli", "brain", fake.currentId, "artifact"),
			path.join(parkedState.dir, "antigravity-cli", "annotations", `${fake.currentId}.pbtxt`),
		];
		for (const artifact of artifacts) await Bun.write(artifact, "owned conversation artifact");
		await waitForIdleTimer(setTimeoutSpy, 1, "Implicit host idle timer was not armed");
		vi.advanceTimersByTime(60 * 60_000);
		expect(fake.closed).toBe(true);
		expect((await heldCall).isError).toBe(true);
		for (const artifact of artifacts) expect(await Bun.file(artifact).exists()).toBe(true);

		const armed = setTimeoutSpy.mock.calls.filter(call => call[1] === IDLE_MS).length;
		const replay = implicitStep([user("read a.txt"), assistant, result(assistant)], sessionId);
		const replacement = await replayState.started.next();
		const prompt = await replacement.prompts.next();
		const promptText = prompt.request.prompt.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(promptText).toContain("actual file body");
		replacement.text("Replayed result received.");
		prompt.response.resolve({ stopReason: "end_turn" });
		expect((await replay.result()).content).toEqual([{ type: "text", text: "Replayed result received." }]);
		await waitForIdleTimer(setTimeoutSpy, armed + 1, "Replacement host idle timer was not armed");
		vi.advanceTimersByTime(60 * 60_000);
		await replacement.exited;
	});

	it("does not let a rejected overlapping request retire the active request", async () => {
		const state = await fixture();
		mockImplicitHosts(state.host);
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const sessionId = crypto.randomUUID();
		const first = implicitStep([user("first")], sessionId);
		const fake = await state.started.next();
		const prompt = await fake.prompts.next();
		const overlapping = implicitStep([user("second")], sessionId);
		const rejected = await overlapping.result();
		expect(rejected.stopReason).toBe("error");
		expect(rejected.errorMessage).toContain("already running");

		vi.advanceTimersByTime(60 * 60_000);
		expect(fake.closed).toBe(false);
		fake.text("First request finished.");
		prompt.response.resolve({ stopReason: "end_turn" });
		expect((await first.result()).stopReason).toBe("stop");
		await waitForIdleTimer(setTimeoutSpy, 1, "Completed host idle timer was not armed");
		vi.advanceTimersByTime(60 * 60_000);
		await fake.exited;
	});
});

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
		return host.step(this.model, context, {}, writer).then(() => writer);
	}

	armedIdleStop(idleStopMs: number): FakeTimer | undefined {
		return this.timers.find(timer => timer.delayMs === idleStopMs && !timer.cancelled);
	}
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
	const host = new AgyHost(harness.geminiDir, {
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
		await harness.step([user("read the file")], host, [READ_TOOL]);

		expect(harness.transports[0].closed).toBe(false);
		expect(harness.armedIdleStop(idleStopMs)).toBeUndefined();
	});
});

describe("AgyHost sibling tool calls", () => {
	it("hands parallel MCP calls to omp one step at a time on the same live conversation", async () => {
		const harness = new Harness();
		const outputs: McpToolOutput[] = [];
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
