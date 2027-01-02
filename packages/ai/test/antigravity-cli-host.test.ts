import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { completeSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamAntigravityCli } from "@oh-my-pi/pi-ai/providers/antigravity-cli";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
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
import * as builtins from "@oh-my-pi/pi-ai/providers/register-builtins";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	ProviderSessionState,
	Tool,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	type ContentBlock,
	type PromptRequest,
	type PromptResponse,
	RequestError,
	type SessionConfigOption,
	type Usage as AgyUsage,
} from "@oh-my-pi/pi-utils/acp";
import { assistantMessage, testModel, toolResultMessage } from "./helpers/uai2";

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
	const tempDir = await TempDir.create("agy-host-test-");
	const dir = tempDir.path();
	const started = new Queue<FakeAgy>();
	const clock = new Clock();
	const host = new AgyHost({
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
		await tempDir.remove();
	});
	return { host, started, dir };
}

function mockImplicitHosts(root: () => string, ...hosts: AgyHost[]): void {
	vi.spyOn(agyBinary, "agyGeminiDir").mockImplementation(root);
	// "." keeps the fixture root itself as the host's account-scoped directory.
	vi.spyOn(agyCredentials, "agyCredentialKey").mockReturnValue(".");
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
		let root = parkedState.dir;
		mockImplicitHosts(() => root, parkedState.host, replayState.host);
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
		root = replayState.dir;
		const replay = implicitStep(
			[user("read a.txt"), assistant, readResult(assistant, "actual file body")],
			sessionId,
		);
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
		mockImplicitHosts(() => state.dir, state.host);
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

	it("mints a session id uniformly and disposes one-off hosts and their files even with an explicit sessionId", async () => {
		const ordinaryState = await fixture();
		const oneOffMintedState = await fixture();
		const oneOffExplicitState = await fixture();
		let root = ordinaryState.dir;
		mockImplicitHosts(() => root, ordinaryState.host, oneOffMintedState.host, oneOffExplicitState.host);
		vi.useFakeTimers();
		const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
		const streamSpy = vi.spyOn(builtins, "streamAntigravityCli");
		const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
		const waitForDispose = async (disposeSpy: { mock: { results: { value: unknown }[] } }) => {
			for (let i = 0; i < 1000; i++) {
				if (disposeSpy.mock.results.length > 0) {
					await disposeSpy.mock.results[0]?.value;
					return;
				}
				await Promise.resolve();
			}
			throw new Error("Expected AgyHost.dispose() to be called");
		};

		const ordinaryCall = completeSimple(model, { messages: [user("hello")] }, { apiKey: "test-token" });
		const ordinaryFake = await ordinaryState.started.next();
		const ordinaryPrompt = await ordinaryFake.prompts.next();
		const ordinaryStore = conversationStorePath(ordinaryState.dir, ordinaryFake.currentId);
		await Bun.write(ordinaryStore, "ordinary conversation");
		ordinaryFake.text("answer");
		ordinaryPrompt.response.resolve({ stopReason: "end_turn" });
		expect((await ordinaryCall).stopReason).toBe("stop");
		const ordinaryOptions = streamSpy.mock.calls[0]?.[2];
		expect(ordinaryOptions?.sessionId).toMatch(uuidPattern);
		expect(ordinaryOptions?.oneOff).toBeUndefined();
		await waitForIdleTimer(setTimeoutSpy, 1, "Ordinary host idle timer was not armed");
		expect(ordinaryFake.closed).toBe(false);
		expect(await Bun.file(ordinaryStore).exists()).toBe(true);

		root = oneOffMintedState.dir;
		const mintedDispose = vi.spyOn(oneOffMintedState.host, "dispose");
		const mintedCall = completeSimple(
			model,
			{ messages: [user("summarize")] },
			{ apiKey: "test-token", oneOff: true },
		);
		const mintedFake = await oneOffMintedState.started.next();
		const mintedPrompt = await mintedFake.prompts.next();
		const mintedStore = conversationStorePath(oneOffMintedState.dir, mintedFake.currentId);
		const mintedArtifacts = [
			mintedStore,
			`${mintedStore}.checkpoints`,
			path.join(oneOffMintedState.dir, "antigravity-cli", "brain", mintedFake.currentId, "artifact"),
			path.join(oneOffMintedState.dir, "antigravity-cli", "annotations", `${mintedFake.currentId}.pbtxt`),
		];
		for (const artifact of mintedArtifacts) await Bun.write(artifact, "one-off artifact");
		mintedFake.text("summary");
		mintedPrompt.response.resolve({ stopReason: "end_turn" });
		expect((await mintedCall).stopReason).toBe("stop");
		const mintedOptions = streamSpy.mock.calls[1]?.[2];
		expect(mintedOptions?.sessionId).toMatch(uuidPattern);
		expect(mintedOptions?.oneOff).toBe(true);
		await waitForDispose(mintedDispose);
		expect(mintedFake.closed).toBe(true);
		for (const artifact of mintedArtifacts) expect(await Bun.file(artifact).exists()).toBe(false);

		root = oneOffExplicitState.dir;
		const explicitDispose = vi.spyOn(oneOffExplicitState.host, "dispose");
		const explicitCall = completeSimple(
			model,
			{ messages: [user("title")] },
			{ apiKey: "test-token", sessionId: ordinaryOptions!.sessionId, oneOff: true },
		);
		const explicitFake = await oneOffExplicitState.started.next();
		const explicitPrompt = await explicitFake.prompts.next();
		const explicitStore = conversationStorePath(oneOffExplicitState.dir, explicitFake.currentId);
		await Bun.write(explicitStore, "explicit-session one-off");
		explicitFake.text("session title");
		explicitPrompt.response.resolve({ stopReason: "end_turn" });
		expect((await explicitCall).stopReason).toBe("stop");
		const explicitOptions = streamSpy.mock.calls[2]?.[2];
		expect(explicitOptions?.sessionId).toBe(ordinaryOptions?.sessionId);
		expect(explicitOptions?.oneOff).toBe(true);
		await waitForDispose(explicitDispose);
		expect(explicitFake.closed).toBe(true);
		expect(await Bun.file(explicitStore).exists()).toBe(false);
		expect(setTimeoutSpy.mock.calls.filter(call => call[1] === IDLE_MS)).toHaveLength(1);

		expect(ordinaryFake.closed).toBe(false);
		expect(await Bun.file(ordinaryStore).exists()).toBe(true);
		vi.advanceTimersByTime(60 * 60_000);
		await ordinaryFake.exited;
		expect(await Bun.file(ordinaryStore).exists()).toBe(true);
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
		return host.step(this.model, context, { geminiDir: this.geminiDir }, writer).then(() => writer);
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

function readResult(message: AssistantMessage, text: string): ToolResultMessage {
	const call = message.content.find(block => block.type === "toolCall");
	if (call?.type !== "toolCall") throw new Error("step emitted no tool call");
	return toolResultMessage(call.id, text, { toolName: call.name });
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

it("reports a rejected agy sign-in as a retryable 401", async () => {
	const state = await fixture({
		startTransport: async input => {
			const fake = new FakeAgy(input);
			fake.connection.newSession = async () => {
				throw RequestError.internalError(undefined, "Authentication required");
			};
			return fake;
		},
	});
	const error = await state.host
		.step(
			model,
			{ messages: [user("hello")] },
			{ geminiDir: state.dir, credentialVersion: "v1" },
			new StepWriter(model, new AssistantMessageEventStream()),
		)
		.catch((caught: unknown) => caught);
	expect(AIError.status(error)).toBe(401);
	expect(AIError.isAuthRetryableError(error)).toBe(true);
});

describe("AgyHost turns without new input", () => {
	it("rejects a resumed turn whose only new message is empty instead of waiting for a prompt", async () => {
		const { host, started, dir } = await fixture();
		const options = { geminiDir: dir };
		const first = new StepWriter(model, new AssistantMessageEventStream());
		const opening = host.step(model, { messages: [user("hello")] }, options, first);
		const fake = await started.next();
		const prompt = await fake.prompts.next();
		fake.text("Hi there.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await opening;
		expect(first.output.stopReason).toBe("stop");

		const promptSpy = vi.spyOn(fake.connection, "prompt");
		const empty: Message = { role: "user", content: [], timestamp: 0 };
		const resumed = new StepWriter(model, new AssistantMessageEventStream());
		// Without the guard the host sends no prompt and this step waits for one that never comes.
		const step = host.step(model, { messages: [user("hello"), first.output, empty] }, options, resumed);
		const outcome = await Promise.race([
			step.then(
				() => "settled",
				() => "rejected",
			),
			Bun.sleep(1_000).then(() => "pending"),
		]);
		expect(outcome).toBe("rejected");
		await expect(step).rejects.toThrow("Antigravity CLI has nothing new to send for this request");
		expect(promptSpy).not.toHaveBeenCalled();
	});

	it("delivers an empty tool result to the parked call instead of rejecting the turn", async () => {
		const { host, started, dir } = await fixture();
		const options = { geminiDir: dir };
		const messages: Message[] = [user("read a.txt")];
		const parked = new StepWriter(model, new AssistantMessageEventStream());
		const opening = host.step(model, { messages, tools }, options, parked);
		const fake = await started.next();
		const prompt = await fake.prompts.next();
		fake.text("Reading now.");
		const held = fake.call();
		await opening;
		expect(parked.output.stopReason).toBe("toolUse");
		const call = parked.output.content.find(block => block.type === "toolCall");
		if (call?.type !== "toolCall") throw new Error("step emitted no tool call");
		messages.push(parked.output, toolResultMessage(call.id, "ok", { content: [], toolName: call.name }));

		const continuation = new StepWriter(model, new AssistantMessageEventStream());
		const step = host.step(model, { messages, tools }, options, continuation);
		// An empty result is still the answer the parked call waits for, so it must reach agy.
		expect(await held).toEqual({ content: [], isError: false });
		fake.text("Done.");
		prompt.response.resolve({ stopReason: "end_turn" });
		await step;
		expect(continuation.output.stopReason).toBe("stop");
		expect(continuation.output.content).toEqual([{ type: "text", text: "Done." }]);
	});
});

describe("AgyHost managed binary resolution", () => {
	it("keeps a slow managed install outside the ACP setup deadline", async () => {
		const harness = new Harness();
		const startupTimeoutMs = 20;
		const release = Promise.withResolvers<string>();
		let resolving = false;
		let binary: string | undefined;
		const host = new AgyHost({
			startupTimeoutMs,
			schedule: harness.schedule,
			resolveBinary: () => {
				resolving = true;
				return release.promise;
			},
			startTransport: options => {
				binary = options.binary;
				return harness.startTransport(options);
			},
		});
		try {
			const stream = new AssistantMessageEventStream();
			const writer = new StepWriter(model, stream);
			const step = host.step(model, { messages: [user("hi")] }, { geminiDir: harness.geminiDir }, writer);
			// An assertion below can fail while the step is still pending; keep its rejection observed.
			void step.catch(() => undefined);
			for (let round = 0; round < 20 && !resolving && harness.transports.length === 0; round++) await Bun.sleep(0);
			expect(resolving).toBe(true);
			expect(harness.transports).toHaveLength(0);
			// The setup deadline must not be running while the download is pending: a host
			// that armed it around the install would reject the step before spawning agy.
			expect(harness.timers.filter(timer => timer.delayMs === startupTimeoutMs && !timer.cancelled)).toEqual([]);
			expect(stream.hasPendingLocalWork).toBe(true);
			release.resolve("agy-downloaded");
			await step;
			expect(binary).toBe("agy-downloaded");
			expect(stream.hasPendingLocalWork).toBe(false);
			expect(writer.output.stopReason).toBe("stop");
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("times out when transport startup hangs after the binary resolves", async () => {
		const harness = new Harness();
		const startupTimeoutMs = 20;
		const starting = Promise.withResolvers<AgyTransport>();
		const started = Promise.withResolvers<void>();
		const host = new AgyHost({
			startupTimeoutMs,
			schedule: harness.schedule,
			resolveBinary: async () => "agy-downloaded",
			startTransport: () => {
				started.resolve();
				return starting.promise;
			},
		});
		try {
			const writer = new StepWriter(model, new AssistantMessageEventStream());
			const step = host.step(model, { messages: [user("hi")] }, { geminiDir: harness.geminiDir }, writer);
			void step.catch(() => undefined);
			await started.promise;
			const active = harness.timers.filter(timer => timer.delayMs === startupTimeoutMs && !timer.cancelled);
			expect(active).toHaveLength(1);
			active[0]!.callback();
			await expect(step).rejects.toThrow("Antigravity CLI setup timed out");
			// A transport that finishes spawning after timeout must be closed immediately.
			const late = new FakeTransport({ signal: new AbortController().signal } as AgyConnection);
			starting.resolve(late);
			await Bun.sleep(0);
			expect(late.closed).toBe(true);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("times out when ACP initialize hangs after transport startup", async () => {
		const harness = new Harness();
		const startupTimeoutMs = 20;
		const init = Promise.withResolvers<never>();
		const initializing = Promise.withResolvers<void>();
		const host = new AgyHost({
			startupTimeoutMs,
			schedule: harness.schedule,
			resolveBinary: async () => "agy-downloaded",
			startTransport: async options => {
				const transport = await harness.startTransport(options);
				transport.connection.initialize = () => {
					initializing.resolve();
					return init.promise;
				};
				return transport;
			},
		});
		try {
			const writer = new StepWriter(model, new AssistantMessageEventStream());
			const step = host.step(model, { messages: [user("hi")] }, { geminiDir: harness.geminiDir }, writer);
			void step.catch(() => undefined);
			await initializing.promise;
			const active = harness.timers.filter(timer => timer.delayMs === startupTimeoutMs && !timer.cancelled);
			expect(active).toHaveLength(1);
			active[0]!.callback();
			await expect(step).rejects.toThrow("Antigravity CLI setup timed out");
			expect(harness.transports[0]!.closed).toBe(true);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("aborts promptly while the managed binary is still resolving", async () => {
		const harness = new Harness();
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<string>();
		const host = new AgyHost({
			startupTimeoutMs: 20,
			schedule: harness.schedule,
			resolveBinary: () => {
				started.resolve();
				return release.promise;
			},
			startTransport: harness.startTransport,
		});
		try {
			const stream = new AssistantMessageEventStream();
			const writer = new StepWriter(model, stream);
			const step = host.step(
				model,
				{ messages: [user("hi")] },
				{ geminiDir: harness.geminiDir, signal: controller.signal },
				writer,
			);
			void step.catch(() => undefined);
			await started.promise;
			expect(stream.hasPendingLocalWork).toBe(true);
			controller.abort();
			await expect(step).rejects.toThrow("Request was aborted");
			expect(stream.hasPendingLocalWork).toBe(false);
			expect(harness.transports).toHaveLength(0);
			// Even if the background install finishes later, no transport starts for the cancelled step.
			release.resolve("agy-downloaded");
			await Bun.sleep(0);
			expect(harness.transports).toHaveLength(0);
			expect(stream.hasPendingLocalWork).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("fails the step when resolving the managed binary fails", async () => {
		const harness = new Harness();
		const host = new AgyHost({
			startupTimeoutMs: 20,
			schedule: harness.schedule,
			resolveBinary: () => Promise.reject(new Error("manifest unreachable")),
			startTransport: harness.startTransport,
		});
		try {
			const writer = new StepWriter(model, new AssistantMessageEventStream());
			await expect(
				host.step(model, { messages: [user("hi")] }, { geminiDir: harness.geminiDir }, writer),
			).rejects.toThrow(/manifest unreachable/);
			expect(harness.transports).toHaveLength(0);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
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
			messages.push(step.output, readResult(step.output, text));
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
			messages.push(parked.output, readResult(parked.output, "A"));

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
			messages.push(late.output, readResult(late.output, "B"));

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
			messages.push(parked.output, readResult(parked.output, "A"));

			const next = await step(harness, host, messages);
			expect(next.output.stopReason).toBe("toolUse");
			expect(next.output.content.map(block => block.type)).toEqual(["text", "toolCall"]);
			expect(next.output.content[0]).toEqual({ type: "text", text: "reading b" });
			messages.push(next.output, readResult(next.output, "B"));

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
			messages.push(parked.output, readResult(parked.output, "A"));

			const switched = await step(harness, host, messages, otherModel);
			expect(harness.sessions).toHaveLength(1);
			expect(switched.output.model).toBe("agy-test-other");
			expect(switched.output.stopReason).toBe("toolUse");
			expect(switched.output.usage.totalTokens).toBe(0);
			expect(switched.output.usage.cost.total).toBe(0);
			messages.push(switched.output, readResult(switched.output, "B"));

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
			messages.push(parked.output, readResult(parked.output, "A"), user("also say done"));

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

	it("keeps steering alive past the cancel timeout while agy settles the previous prompt", async () => {
		const harness = new Harness();
		const cancelTimeoutMs = 5;
		const steerTimeoutMs = 40;
		let releasePrevious!: () => void;
		const host = new AgyHost({
			cancelTimeoutMs,
			steerTimeoutMs,
			schedule: harness.schedule,
			startTransport: options => {
				const previous = Promise.withResolvers<void>();
				releasePrevious = previous.resolve;
				let toolResult: Promise<McpToolOutput> | undefined;
				const connection = scriptedConnection(harness, [
					async sessionId => {
						announce(options, sessionId, "t1");
						toolResult = options.onCall("read", { path: "a" }, sessionId);
						await previous.promise;
						return { stopReason: "end_turn", usage: EARLIER };
					},
					async sessionId => {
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
			messages.push(parked.output, readResult(parked.output, "A"), user("also say done"));
			const steered = step(harness, host, messages);
			// Let the steer prompt start, then fire the cancel cliff before agy settles the previous prompt.
			for (let round = 0; round < 10; round++) {
				await Bun.sleep(0);
				for (const timer of harness.timers) {
					if (timer.delayMs === cancelTimeoutMs && !timer.cancelled) timer.callback();
				}
			}
			releasePrevious();
			const finished = await steered;
			expect(harness.sessions).toHaveLength(1);
			expect(finished.output.stopReason).toBe("stop");
			expect(harness.transports[0]!.closed).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("keeps steering alive past the startup timeout cap while agy settles the previous prompt", async () => {
		const harness = new Harness();
		const cancelTimeoutMs = 5;
		const steerTimeoutMs = 200;
		const startupTimeoutMs = 20;
		let releasePrevious!: () => void;
		const host = new AgyHost({
			cancelTimeoutMs,
			steerTimeoutMs,
			startupTimeoutMs,
			schedule: harness.schedule,
			startTransport: options => {
				const previous = Promise.withResolvers<void>();
				releasePrevious = previous.resolve;
				let toolResult: Promise<McpToolOutput> | undefined;
				const connection = scriptedConnection(harness, [
					async sessionId => {
						announce(options, sessionId, "t1");
						toolResult = options.onCall("read", { path: "a" }, sessionId);
						await previous.promise;
						return { stopReason: "end_turn", usage: EARLIER };
					},
					async sessionId => {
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
			messages.push(parked.output, readResult(parked.output, "A"), user("also say done"));
			const steered = step(harness, host, messages);
			// Let the steer prompt start, then fire the startup cap before agy settles the previous prompt.
			for (let round = 0; round < 10; round++) {
				await Bun.sleep(0);
				for (const timer of harness.timers) {
					if (timer.delayMs === startupTimeoutMs && !timer.cancelled) timer.callback();
				}
			}
			releasePrevious();
			const finished = await steered;
			expect(harness.sessions).toHaveLength(1);
			expect(finished.output.stopReason).toBe("stop");
			expect(harness.transports[0]!.closed).toBe(false);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});

describe("AgyHost failed cancellation drains", () => {
	const holdLimitMs = 1_000;
	const cancelTimeoutMs = 60;

	function runStep(
		harness: Harness,
		host: AgyHost,
		messages: readonly Message[],
		options: { credentialVersion?: string; reasoning?: string; signal?: AbortSignal } = {},
	): Promise<StepWriter> {
		const writer = harness.writer();
		return host
			.step(
				harness.model,
				{ messages: [...messages], tools: [READ_TOOL] } as Context,
				{
					geminiDir: harness.geminiDir,
					...options,
				},
				writer,
			)
			.then(() => writer);
	}

	function promptText(blocks: readonly ContentBlock[] | undefined): string {
		return (blocks ?? []).flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
	}

	function unresponsiveHost(harness: Harness, prompts: ContentBlock[][], onCancel: () => void): AgyHost {
		return new AgyHost({
			holdLimitMs,
			cancelTimeoutMs,
			startupTimeoutMs: 500,
			announcementTimeoutMs: 30,
			schedule: harness.schedule,
			startTransport: options => {
				// The first agy never answers its prompt, not even once cancelled.
				const unresponsive = harness.transports.length === 0;
				const sessionId = crypto.randomUUID();
				const connection: AgyConnection = {
					signal: new AbortController().signal,
					initialize: async () => ({ protocolVersion: 1 }),
					newSession: async () => {
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: [] };
					},
					loadSession: async () => ({ configOptions: [] }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => ({ configOptions: [] }),
					prompt: async (params): Promise<PromptResponse> => {
						prompts.push(params.prompt);
						if (unresponsive) {
							options.onUpdate({
								sessionId: params.sessionId,
								update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
							});
							void options.onCall("read", { path: "a" }, params.sessionId);
							return Promise.withResolvers<never>().promise;
						}
						harness.emitText(options, params.sessionId, "done");
						return { stopReason: "end_turn" };
					},
					cancel: async () => {
						onCancel();
					},
				};
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
	}

	it("kills agy when it never confirms a cancellation and replays the supplied transcript instead of failing the waiting step", async () => {
		// A changed conversation abandons the parked turn; the tool result resumes it in the same process.
		for (const supplied of ["another conversation", "actual file body"] as const) {
			const harness = new Harness();
			const prompts: ContentBlock[][] = [];
			const host = unresponsiveHost(harness, prompts, () => {});
			try {
				const messages: Message[] = [user("read a")];
				const parked = await runStep(harness, host, messages);
				// omp's tool outlives the hold limit, so the host cancels agy's prompt; agy stays silent.
				harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled)!.callback();
				const resumed = runStep(
					harness,
					host,
					supplied === "actual file body"
						? [...messages, parked.output, readResult(parked.output, supplied)]
						: [user(supplied)],
				);
				await Bun.sleep(0);
				harness.timers.find(timer => timer.delayMs === cancelTimeoutMs && !timer.cancelled)!.callback();

				const finished = await resumed;
				expect(finished.output.stopReason).toBe("stop");
				expect(harness.transports.map(transport => transport.closed)).toEqual([true, false]);
				const replayed = promptText(prompts.at(-1));
				expect(replayed).toContain(supplied);
			} finally {
				host.close();
				fs.rmSync(harness.geminiDir, { recursive: true, force: true });
			}
		}
	});

	/**
	 * A same-model continuation where #configure calls setSessionConfigOption again: step 1's
	 * model RPC returns a roster that newly advertises the bare model id alongside the effort id.
	 */
	function rosterShiftHost(
		harness: Harness,
		controls: {
			configStarted: PromiseWithResolvers<void>;
			releaseConfig: PromiseWithResolvers<void>;
			cancelAck: PromiseWithResolvers<PromptResponse>;
			prompts: ContentBlock[][];
			mcpOutputs: McpToolOutput[];
			onCancel: () => void;
		},
	): AgyHost {
		const modelOptions = (values: string[]): SessionConfigOption[] => [
			{
				id: "model",
				name: "Model",
				type: "select",
				currentValue: values[0]!,
				options: values.map(value => ({ value, name: value })),
			},
			{
				id: "thought_level",
				name: "Reasoning",
				type: "select",
				currentValue: "high",
				options: [{ value: "high", name: "High" }],
			},
		];
		const initialOptions = modelOptions([`${harness.model.id}-high`]);
		const shiftedOptions = modelOptions([harness.model.id, `${harness.model.id}-high`]);

		return new AgyHost({
			holdLimitMs,
			cancelTimeoutMs,
			startupTimeoutMs: 500,
			announcementTimeoutMs: 30,
			schedule: harness.schedule,
			startTransport: options => {
				const processIndex = harness.transports.length;
				let promptCount = 0;
				let configCalls = 0;
				const connection: AgyConnection = {
					signal: new AbortController().signal,
					initialize: async () => ({ protocolVersion: 1 }),
					newSession: async () => {
						const sessionId = crypto.randomUUID();
						harness.sessions.push(sessionId);
						return { sessionId, configOptions: initialOptions };
					},
					loadSession: async () => ({ configOptions: initialOptions }),
					closeSession: async () => ({}),
					setSessionConfigOption: async () => {
						configCalls++;
						if (processIndex === 0 && configCalls === 2) {
							controls.configStarted.resolve();
							await controls.releaseConfig.promise;
						}
						return { configOptions: shiftedOptions };
					},
					prompt: async (params): Promise<PromptResponse> => {
						promptCount++;
						controls.prompts.push(params.prompt);
						if (processIndex === 0 && promptCount === 1) {
							options.onUpdate({
								sessionId: params.sessionId,
								update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "mcp_ide-tools_read" },
							});
							void options.onCall("read", { path: "a" }, params.sessionId).then(output => {
								controls.mcpOutputs.push(output);
							});
							return controls.cancelAck.promise;
						}
						harness.emitText(options, params.sessionId, "done");
						return { stopReason: "end_turn" };
					},
					cancel: async () => {
						controls.onCancel();
					},
				};
				const transport = new FakeTransport(connection);
				harness.transports.push(transport);
				return Promise.resolve(transport);
			},
		});
	}

	it("finishes a tool continuation whose cancellation is confirmed after the hold limit expires during configuration", async () => {
		const harness = new Harness();
		const configStarted = Promise.withResolvers<void>();
		const releaseConfig = Promise.withResolvers<void>();
		const cancelAck = Promise.withResolvers<PromptResponse>();
		const prompts: ContentBlock[][] = [];
		const mcpOutputs: McpToolOutput[] = [];
		let cancelCalls = 0;
		const host = rosterShiftHost(harness, {
			configStarted,
			releaseConfig,
			cancelAck,
			prompts,
			mcpOutputs,
			onCancel: () => {
				cancelCalls++;
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await runStep(harness, host, messages, { reasoning: "high" });
			const resumed = runStep(
				harness,
				host,
				[...messages, parked.output, readResult(parked.output, "actual file body")],
				{ reasoning: "high" },
			);
			void resumed.catch(() => undefined);
			await configStarted.promise;

			// The hold limit passes while the config RPC is in flight; configuration finishes, then agy acks.
			harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled)!.callback();
			expect(cancelCalls).toBe(1);
			releaseConfig.resolve();
			await Bun.sleep(0);
			cancelAck.resolve({ stopReason: "cancelled" });

			const finished = await resumed;
			expect(finished.output.stopReason).toBe("stop");
			expect(harness.transports.map(transport => transport.closed)).toEqual([false]);
			expect(harness.sessions).toHaveLength(1);
			// The parked call was detached, so agy gets the late result in a prompt, not the MCP reply.
			expect(mcpOutputs[0]?.isError).toBe(true);
			expect(promptText(prompts[1])).toContain("actual file body");
		} finally {
			releaseConfig.resolve();
			cancelAck.resolve({ stopReason: "cancelled" });
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("restarts and replays when cancellation never confirms after the hold limit expires during configuration", async () => {
		const harness = new Harness();
		const configStarted = Promise.withResolvers<void>();
		const releaseConfig = Promise.withResolvers<void>();
		const cancelAck = Promise.withResolvers<PromptResponse>();
		const prompts: ContentBlock[][] = [];
		const mcpOutputs: McpToolOutput[] = [];
		let cancelCalls = 0;
		const host = rosterShiftHost(harness, {
			configStarted,
			releaseConfig,
			cancelAck,
			prompts,
			mcpOutputs,
			onCancel: () => {
				cancelCalls++;
			},
		});
		try {
			const messages: Message[] = [user("read a")];
			const parked = await runStep(harness, host, messages, { reasoning: "high" });
			const resumed = runStep(
				harness,
				host,
				[...messages, parked.output, readResult(parked.output, "actual file body")],
				{ reasoning: "high" },
			);
			void resumed.catch(() => undefined);
			await configStarted.promise;

			harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled)!.callback();
			expect(cancelCalls).toBe(1);
			releaseConfig.resolve();
			await Bun.sleep(0);
			// agy still has not answered the cancelled prompt once its cancel timeout expires.
			harness.timers.find(timer => timer.delayMs === cancelTimeoutMs && !timer.cancelled)!.callback();

			const finished = await resumed;
			expect(finished.output.stopReason).toBe("stop");
			expect(harness.transports.map(transport => transport.closed)).toEqual([true, false]);
			const replayed = promptText(prompts.at(-1));
			expect(replayed).toContain("read a");
			expect(replayed).toContain("actual file body");
		} finally {
			releaseConfig.resolve();
			cancelAck.resolve({ stopReason: "cancelled" });
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("detaches on a credential version change without firing the hold timer and replays after a failed drain", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const cancelNotified = Promise.withResolvers<void>();
		const host = unresponsiveHost(harness, prompts, () => cancelNotified.resolve());
		try {
			const messages: Message[] = [user("read a")];
			const parked = await runStep(harness, host, messages, { credentialVersion: "v1" });
			const hold = harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled)!;
			const resumed = runStep(
				harness,
				host,
				[...messages, parked.output, readResult(parked.output, "actual file body")],
				{ credentialVersion: "v2" },
			);
			void resumed.catch(() => undefined);
			await cancelNotified.promise;

			// Credential rotation cancelled agy's prompt immediately, cancelling the pending hold timer.
			expect(hold.cancelled).toBe(true);
			harness.timers.find(timer => timer.delayMs === cancelTimeoutMs && !timer.cancelled)!.callback();

			const finished = await resumed;
			expect(finished.output.stopReason).toBe("stop");
			expect(harness.transports.map(transport => transport.closed)).toEqual([true, false]);
			const replayed = promptText(prompts.at(-1));
			expect(replayed).toContain("read a");
			expect(replayed).toContain("actual file body");
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("reports Request was aborted without spawning a replacement when the user aborts during the drain", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const cancelNotified = Promise.withResolvers<void>();
		const host = unresponsiveHost(harness, prompts, () => cancelNotified.resolve());
		const abortController = new AbortController();
		try {
			const messages: Message[] = [user("read a")];
			const parked = await runStep(harness, host, messages);
			harness.timers.find(timer => timer.delayMs === holdLimitMs && !timer.cancelled)!.callback();
			const resumed = runStep(
				harness,
				host,
				[...messages, parked.output, readResult(parked.output, "actual file body")],
				{ signal: abortController.signal },
			);
			void resumed.catch(() => undefined);
			await cancelNotified.promise;
			await Bun.sleep(0);

			abortController.abort();
			await expect(resumed).rejects.toThrow("Request was aborted");
			expect(harness.transports).toHaveLength(1);
			expect(harness.transports[0]!.closed).toBe(true);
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
			messages.push(parked.output, readResult(parked.output, "contents of a"));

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

	it("releasing a side session stops its agy and deletes its fork while the main session continues", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const options = { schedule: harness.schedule, startTransport: toolLoop(harness, prompts) };
		const states = new Map<string, ProviderSessionState>();
		const main = new AgyHost(options, { id: "main", key: "main-key", states });
		const side = new AgyHost(options, { id: "main:side", key: "side-key", states });
		states.set("main-key", main).set("side-key", side);
		try {
			const messages: Message[] = [user("read a")];
			const parked = await run(main, harness, messages, harness.geminiDir, "v1");
			messages.push(parked.output, readResult(parked.output, "contents of a"));
			await run(side, harness, messages, harness.geminiDir, "v1");
			const mainStore = conversationStorePath(harness.geminiDir, harness.sessions[0]!);
			const forkStore = conversationStorePath(harness.geminiDir, harness.loadSessions[0]!);
			expect(fs.existsSync(forkStore)).toBe(true);

			expect(main.releaseSession("main:side")).toBeUndefined();
			const cleanup = side.releaseSession("main:side");

			expect([...states.keys()]).toEqual(["main-key"]);
			expect(harness.transports.map(transport => transport.closed)).toEqual([false, true]);
			await cleanup;
			expect(fs.existsSync(forkStore)).toBe(false);
			expect(fs.existsSync(mainStore)).toBe(true);
			const answer = await run(main, harness, messages, harness.geminiDir, "v1");
			expect(answer.output.stopReason).toBe("stop");
		} finally {
			main.close();
			side.close();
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
			messages.push(parked.output, readResult(parked.output, "contents of a"));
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
			messages.push(parked.output, readResult(parked.output, "contents of a"));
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

	/** Turn-end loop whose SQLite store carries all four tables `readConversationCheckpoint` hashes. */
	function checkpointedLoop(harness: Harness, prompts: ContentBlock[][], replyText?: (turn: number) => string) {
		const createCheckpointedStore = (geminiDir: string, id: string): void => {
			const file = conversationStorePath(geminiDir, id);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const db = new Database(file);
			try {
				db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
				for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
					db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, data TEXT)`);
				}
				db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
			} finally {
				db.close();
			}
		};
		return (options: AgyTransportOptions): Promise<AgyTransport> => {
			const connection = {
				signal: new AbortController().signal,
				initialize: async () => ({ protocolVersion: 1 }),
				newSession: async () => {
					const sessionId = crypto.randomUUID();
					createCheckpointedStore(options.geminiDir, sessionId);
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
						for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
							const row = db
								.query<{ next: number }, []>(`SELECT coalesce(max(idx) + 1, 0) AS next FROM ${table}`)
								.get();
							db.run(`INSERT INTO ${table} VALUES (?, ?)`, [row?.next ?? 0, promptText(params.prompt)]);
						}
					} finally {
						db.close();
					}
					harness.emitText(
						options,
						params.sessionId,
						replyText ? replyText(prompts.length) : `reply ${prompts.length}`,
					);
					return { stopReason: "end_turn" };
				},
				cancel: async () => undefined,
			} as unknown as AgyConnection;
			const transport = new FakeTransport(connection);
			harness.transports.push(transport);
			return Promise.resolve(transport);
		};
	}

	it("resumes in place at a clean checkpoint for the same ownerId, and forks for other sessions or omitted ownerId", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const options = { schedule: harness.schedule, startTransport: checkpointedLoop(harness, prompts) };
		const first = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
		const resumed = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
		const forkedSession = new AgyHost(options, { id: "sess-2", ownerId: "sess-2", key: "k", states: new Map() });
		const fallbackA = new AgyHost(options, { id: "default", key: "k", states: new Map() });
		const fallbackB = new AgyHost(options, { id: "default", key: "k", states: new Map() });
		try {
			const messages: Message[] = [user("turn 1")];
			const firstTurn = await run(first, harness, messages, harness.geminiDir, "v1");
			first.close();
			messages.push(firstTurn.output, user("turn 2"));

			// Same explicit ownerId resuming at a clean tip checkpoint loads the original cascade_id in place.
			const secondTurn = await run(resumed, harness, messages, harness.geminiDir, "v1");
			expect(secondTurn.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions[0]).toBe(harness.sessions[0]);
			expect(promptText(prompts[1]!)).not.toContain("conversation-checkpoint");

			// Disposing the resumed host must not delete the pre-existing store it resumed.
			await resumed.dispose();
			const originalStore = conversationStorePath(harness.geminiDir, harness.sessions[0]!);
			expect(fs.existsSync(originalStore)).toBe(true);

			// Another session sharing the transcript forks instead of writing the original store.
			messages.push(secondTurn.output, user("turn 3"));
			await run(forkedSession, harness, messages, harness.geminiDir, "v1");
			expect(harness.loadSessions[1]).not.toBe(harness.sessions[0]);

			// Two hosts using the `"default"` fallback id (no explicit ownerId) never share a store in place.
			const fallbackMessages: Message[] = [user("fallback 1")];
			const fbTurn = await run(fallbackA, harness, fallbackMessages, harness.geminiDir, "v1");
			fallbackA.close();
			fallbackMessages.push(fbTurn.output, user("fallback 2"));
			await run(fallbackB, harness, fallbackMessages, harness.geminiDir, "v1");
			expect(harness.loadSessions[2]).not.toBe(harness.sessions[1]);
		} finally {
			first.close();
			resumed.close();
			forkedSession.close();
			fallbackA.close();
			fallbackB.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("forks to rewind on dirty trailing rows, rewind after resume, and account rotation after resume", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const accountA = path.join(harness.geminiDir, "a");
		const accountB = path.join(harness.geminiDir, "b");
		const options = { schedule: harness.schedule, startTransport: checkpointedLoop(harness, prompts) };
		const first = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
		const resumed = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
		const dirtyFirst = new AgyHost(options, { id: "sess-dirty", ownerId: "sess-dirty", key: "k", states: new Map() });
		const dirtyResumed = new AgyHost(options, {
			id: "sess-dirty",
			ownerId: "sess-dirty",
			key: "k",
			states: new Map(),
		});
		try {
			const messages: Message[] = [user("turn 1")];
			const turn1 = await run(first, harness, messages, accountA, "a");
			first.close();
			messages.push(turn1.output, user("turn 2"));

			// Clean resume in accountA stays on the original cascade_id.
			const turn2 = await run(resumed, harness, messages, accountA, "a");
			const originalId = harness.sessions[0]!;
			expect(harness.loadSessions[0]).toBe(originalId);

			// Rewinding back to turn 1's checkpoint forks instead of mutating the live store.
			const rewoundMessages: Message[] = [user("turn 1"), turn1.output, user("branch 2")];
			const branched = await run(resumed, harness, rewoundMessages, accountA, "a");
			const branchId = harness.loadSessions[1]!;
			expect(branchId).not.toBe(originalId);
			expect(storedSteps(accountA, branchId)).toEqual(["turn 1", "branch 2"]);
			expect(storedSteps(accountA, originalId)).toEqual(["turn 1", "turn 2"]);

			// Account rotation after resuming forks into the rotated account directory.
			const rotated = new AgyHost(options, { id: "sess-1", ownerId: "sess-1", key: "k", states: new Map() });
			try {
				await run(rotated, harness, [...messages, turn2.output, user("turn 3")], accountB, "b");
				expect(harness.loadSessions[2]).not.toBe(originalId);
				expect(fs.existsSync(conversationStorePath(accountB, harness.loadSessions[2]!))).toBe(true);
			} finally {
				rotated.close();
			}

			// Dirty trailing rows after a tip checkpoint still force a rewind fork for the same ownerId,
			// even when an earlier message was locally elided before reopening.
			const dirtyMessages: Message[] = [
				user("clean 1"),
				assistantMessage([{ type: "toolCall", id: "t-dirty", name: "read", arguments: { path: "note" } }]),
				toolResultMessage("t-dirty", "original dirty tool body", { toolName: "read" }),
			];
			const dirtyTurn = await run(dirtyFirst, harness, dirtyMessages, accountA, "a");
			dirtyFirst.close();
			const dirtyId = harness.sessions[1]!;
			const db = new Database(conversationStorePath(accountA, dirtyId));
			try {
				db.run("INSERT INTO steps VALUES (1, 'aborted prompt')");
			} finally {
				db.close();
			}
			dirtyMessages[2] = toolResultMessage("t-dirty", "[Uneventful result elided]", {
				toolName: "read",
				prunedAt: 1,
			});
			dirtyMessages.push(dirtyTurn.output, user("clean 2"));
			const dirtyAnswer = await run(dirtyResumed, harness, dirtyMessages, accountA, "a");
			expect(dirtyAnswer.output.stopReason).toBe("stop");
			const dirtyForkId = harness.loadSessions[3]!;
			expect(dirtyForkId).not.toBe(dirtyId);
			const dirtySteps = storedSteps(accountA, dirtyForkId);
			expect(dirtySteps).toHaveLength(2);
			expect(dirtySteps[0]).toContain("original dirty tool body");
			expect(dirtySteps[1]).toBe("clean 2");
			expect(branched.output.stopReason).toBe("stop");
		} finally {
			first.close();
			resumed.close();
			dirtyFirst.close();
			dirtyResumed.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("restores a checkpoint across local tool-result pruning after a fallback turn instead of a full replay", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const filler = "z".repeat(24_000);
		const host = new AgyHost({
			schedule: harness.schedule,
			startTransport: checkpointedLoop(harness, prompts, turn => `${filler}-${turn}`),
		});
		try {
			// A 30 KB tool result and eight 24 KB replies: too long to replay whole.
			const toolBody = "x".repeat(30_000);
			const messages: Message[] = [
				user("read the file"),
				assistantMessage([{ type: "toolCall", id: "t0", name: "read", arguments: { path: "big" } }]),
				toolResultMessage("t0", toolBody, { toolName: "read" }),
			];
			for (let turn = 0; turn < 8; turn++) {
				const step = await run(host, harness, messages, harness.geminiDir, "v1");
				messages.push(step.output);
				if (turn < 7) messages.push(user(`continue ${turn}`));
			}
			const originalConversation = harness.sessions[0]!;
			expect(harness.sessions).toHaveLength(1);

			messages[2] = toolResultMessage("t0", "[Uneventful result elided]", { toolName: "read", prunedAt: 1 });
			messages.push(
				assistantMessage([{ type: "text", text: "answer from a fallback model" }], { stopReason: "stop" }),
				user("short follow-up"),
			);

			const answer = await run(host, harness, messages, harness.geminiDir, "v1");

			expect(answer.output.stopReason).toBe("stop");
			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions).toHaveLength(1);
			const forkId = harness.loadSessions[0]!;
			expect(forkId).not.toBe(originalConversation);
			const steps = storedSteps(harness.geminiDir, forkId);
			expect(steps).toHaveLength(9);
			// The forked checkpoint still holds agy's original tool result; only the suffix was replayed.
			expect(steps[0]).toContain(toolBody);
			expect(steps[8]).toContain("answer from a fallback model");
			expect(steps[8]).toContain("short follow-up");
			expect(steps[8]!.length).toBeLessThan(1_000);
		} finally {
			host.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});

	it("skips a deleted side conversation and restores the main checkpoint for a follow-up over the replay limit", async () => {
		const harness = new Harness();
		const prompts: ContentBlock[][] = [];
		const filler = "z".repeat(24_000);
		const options = {
			schedule: harness.schedule,
			startTransport: checkpointedLoop(harness, prompts, turn =>
				turn === 8 ? "first side answer" : `${filler}-${turn}`,
			),
		};
		const states = new Map<string, ProviderSessionState>();
		const main = new AgyHost(options, { id: "main", ownerId: "main", key: "main-key", states });
		const sideFirst = new AgyHost(options, { id: "main:side-first", key: "side-first", states });
		const sideFollowUp = new AgyHost(options, { id: "main:side-followup", key: "side-followup", states });
		states.set("main-key", main).set("side-first", sideFirst).set("side-followup", sideFollowUp);
		try {
			const messages: Message[] = [user("turn 0")];
			for (let turn = 0; turn < 7; turn++) {
				const step = await run(main, harness, messages, harness.geminiDir, "v1");
				messages.push(step.output);
				if (turn < 6) messages.push(user(`continue ${turn}`));
			}
			const reminder: Message = { role: "developer", content: "side reminder", timestamp: 0 };

			const firstSideReply = await run(
				sideFirst,
				harness,
				[...messages, reminder, user("first side question")],
				harness.geminiDir,
				"v1",
			);
			expect(firstSideReply.output.stopReason).toBe("stop");
			await sideFirst.releaseSession("main:side-first");

			const followUpReply = await run(
				sideFollowUp,
				harness,
				[...messages, reminder, user("first side question"), firstSideReply.output, user("follow up?")],
				harness.geminiDir,
				"v1",
			);
			expect(followUpReply.output.stopReason).toBe("stop");
			const followUpPrompt = promptText(prompts[8]!);
			expect(followUpPrompt).toContain("first side answer");
			expect(followUpPrompt).toContain("follow up?");
			expect(followUpPrompt).not.toContain("z".repeat(1_000));

			expect(harness.sessions).toHaveLength(1);
			expect(harness.loadSessions).toHaveLength(2);
			expect(harness.loadSessions).not.toContain(harness.sessions[0]);

			const mainReply = await run(main, harness, [...messages, user("main next")], harness.geminiDir, "v1");
			expect(mainReply.output.stopReason).toBe("stop");
		} finally {
			main.close();
			sideFirst.close();
			sideFollowUp.close();
			fs.rmSync(harness.geminiDir, { recursive: true, force: true });
		}
	});
});
