import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	Agent,
	type AgentMessage,
	type AgentOptions,
	type AgentTool,
	AppendOnlyContextManager,
	type StreamFn,
	ThinkingLevel,
} from "@oh-my-pi/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type Context,
	clearCustomApis,
	type ImageContent,
	type Message,
	type Model,
	type ModelSpec,
	registerCustomApi,
	type SimpleStreamOptions,
	type TextContent,
	type ToolCall,
	type ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	EXTENSION_HANDLER_TIMEOUT_MS,
	ExtensionRunner,
	testSetExtensionHandlerTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { RegisteredToolAdapter } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import * as memoryBackend from "@oh-my-pi/pi-coding-agent/memory-backend";
import { MEMORY_RECALL_CHANGES_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { type MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import {
	type CreateAgentSessionOptions,
	createAgentSession,
	type ExtensionContext,
	type ExtensionFactory,
} from "@oh-my-pi/pi-coding-agent/sdk";
import { obfuscateProviderContext, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, INTERRUPTED_THINKING_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { formatSessionHistoryMarkdown } from "@oh-my-pi/pi-coding-agent/session/session-history-format";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgTemperature, cfgTopP } from "@oh-my-pi/pi-coding-agent/session/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { formatWireReference, scanWireReferences } from "../src/atoms/wire-reference";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { acpSlash, tuiSlash } from "./helpers/codingagen-29";
import { createTestImageDescriptions } from "./helpers/image-description";

const MINI = getBundledModel("openai", "gpt-4o-mini");

function createModelRegistryStub(key = "key") {
	return {
		getApiKey: vi.fn(async () => key),
		resolver: vi.fn(() => async () => key),
		authStorage: { usage: { ingestHeaders: vi.fn() }, oauth: { identity: vi.fn() } },
		hasLazyRuntimeMetadata: vi.fn(() => false),
	};
}

function isolated(overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({ "compaction.enabled": false, "compaction.idleEnabled": false, ...overrides });
}

function testModel(spec: Partial<ModelSpec<Api>> & { api: Api }): Model<Api> {
	return buildModel({
		id: "test-model",
		name: "Test Model",
		provider: "test-provider",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
		...spec,
	} as ModelSpec<Api>) as Model<Api>;
}

/** A local model as the SDK-built sessions use: no credentials needed. */
function localModel(api: Api, spec: Partial<ModelSpec<Api>> = {}): Model<Api> {
	return testModel({ api, provider: "ollama", baseUrl: "http://127.0.0.1:11434", ...spec });
}

function toolUse(name: string, args: Record<string, unknown>): AssistantMessage {
	return {
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: `call-${name}-1`, name, arguments: args }],
		stopReason: "toolUse",
	};
}

/** Streams `reply` the way a provider does: text deltas, tool-call events on tool use, then done. */
function replyStream(reply: string | AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	const message = typeof reply === "string" ? createAssistantMessage(reply) : reply;
	const toolUseTurn = message.stopReason === "toolUse";
	queueMicrotask(() => {
		if (message.stopReason === "error") {
			stream.push({ type: "start", partial: message });
			stream.push({ type: "error", reason: "error", error: message });
			return;
		}
		message.content.forEach((block, contentIndex) => {
			if (block.type === "text" && block.text) {
				stream.push({ type: "text_delta", contentIndex, delta: block.text, partial: message });
			} else if (block.type === "toolCall" && toolUseTurn) {
				stream.push({ type: "toolcall_start", contentIndex, partial: message });
				stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: message });
			}
		});
		stream.push({ type: "done", reason: toolUseTurn ? "toolUse" : "stop", message });
	});
	return stream;
}

/** A provider stream that records every request and answers with `respond(callNumber)`. */
function recorder(respond: (call: number) => string | AssistantMessage = () => "Answer", clone = false) {
	const contexts: Context[] = [];
	const options: (SimpleStreamOptions | undefined)[] = [];
	const fn = (_model: Model<Api>, context: Context, streamOptions?: SimpleStreamOptions) => {
		contexts.push(clone ? { ...context, messages: structuredClone(context.messages) } : context);
		options.push(streamOptions);
		return replyStream(respond(contexts.length));
	};
	return { fn, contexts, options };
}

let apiCounter = 0;
function scriptedApi(respond?: (call: number) => string | AssistantMessage) {
	const api = `test-message-pipeline-${++apiCounter}`;
	const recorded = recorder(respond);
	registerCustomApi(api, recorded.fn);
	return { api, ...recorded };
}

type WireBody = Record<string, unknown> & {
	messages: Array<{
		role: string;
		content: string | Array<{ text?: string; cache_control?: unknown }>;
		output_config?: { effort: string };
	}>;
};

/** Runs the real request encoder, captures the HTTP body, and fails the request without inference. */
function capturingFetch() {
	const bodies: WireBody[] = [];
	const sideStreamFn: StreamFn = (target, context, options) =>
		streamSimple(target, context, {
			...options,
			apiKey: "test-key",
			fetch: async (_url, init) => {
				bodies.push(JSON.parse(requestBodyText(init) ?? "{}"));
				return new Response(JSON.stringify({ error: { message: "Request captured" } }), { status: 400 });
			},
		});
	return { bodies, sideStreamFn };
}

function mockMemoryBackend(
	beforeAgentStartPrompt: MemoryBackend["beforeAgentStartPrompt"],
	instructions: () => string | undefined = () => undefined,
): void {
	vi.spyOn(memoryBackend, "resolveMemoryBackend").mockResolvedValue({
		id: "mnemopi",
		async start() {},
		async buildDeveloperInstructions() {
			return instructions();
		},
		async clear() {},
		async enqueue() {},
		beforeAgentStartPrompt,
	});
}

function toolResult(content: ToolResultMessage["content"]): ToolResultMessage {
	return { role: "toolResult", toolCallId: "call-1", toolName: "read", content, isError: false, timestamp: 1 };
}

function getConvertedUserText(message: Message | undefined): string {
	if (message?.role !== "user") throw new Error("Expected converted user message");
	if (typeof message.content === "string") return message.content;
	const text = message.content.find((content): content is TextContent => content.type === "text");
	if (!text) throw new Error("Expected converted text content");
	return text.text;
}

async function withNativeDialectEnv<T>(fn: () => Promise<T>): Promise<T> {
	const previous = Bun.env.PI_DIALECT;
	delete Bun.env.PI_DIALECT;
	try {
		return await fn();
	} finally {
		if (previous === undefined) delete Bun.env.PI_DIALECT;
		else Bun.env.PI_DIALECT = previous;
	}
}

interface SessionSpec extends Partial<AgentSessionConfig> {
	model?: Model<Api>;
	systemPrompt?: string[];
	messages?: AgentMessage[];
	tools?: AgentTool[];
	agentOptions?: AgentOptions;
}

describe("AgentSession message pipeline", () => {
	const sessions: AgentSession[] = [];
	const cleanups: Array<() => void> = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		clearCustomApis();
		for (const session of sessions.splice(0)) await session.dispose();
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	function makeSession(spec: SessionSpec = {}) {
		const {
			model = MINI,
			systemPrompt = ["system prompt"],
			messages = [],
			tools = [],
			agentOptions,
			...config
		} = spec;
		const session = new AgentSession({
			agent: new Agent({ ...agentOptions, initialState: { model, systemPrompt, messages, tools } }),
			sessionManager: SessionManager.inMemory(),
			settings: isolated(),
			modelRegistry: createModelRegistryStub() as never,
			...config,
		});
		sessions.push(session);
		return session;
	}

	/** A model-less session for pipeline stages that never reach a provider. */
	function bareSession(config: Partial<AgentSessionConfig> = {}) {
		return makeSession({
			agent: new Agent({ initialState: { systemPrompt: ["system prompt"], messages: [], tools: [] } }),
			...config,
		});
	}

	async function extensionSession(factory: ExtensionFactory | undefined, spec: SessionSpec = {}) {
		const runtime = new ExtensionRuntime();
		const sessionManager = SessionManager.inMemory();
		const modelRegistry = createModelRegistryStub() as unknown as ModelRegistry;
		const extensions = factory
			? [await loadExtensionFromFactory(factory, sessionManager.getCwd(), new EventBus(), runtime, "pipeline-test")]
			: [];
		const runner = new ExtensionRunner(extensions, runtime, sessionManager.getCwd(), sessionManager, modelRegistry);
		const session = makeSession({ sessionManager, modelRegistry, extensionRunner: runner, ...spec });
		await initializeExtensions(session, { reportSendError: () => {}, reportRuntimeError: () => {} });
		return { session, runner, sessionManager, extension: extensions[0] };
	}

	async function sdkSession(model: Model<Api>, options: Partial<CreateAgentSessionOptions> = {}) {
		const tempDir = TempDir.createSync("pi-message-pipeline-");
		const authStorage = await AuthStorage.create(tempDir.join("auth.db"));
		cleanups.push(() => {
			authStorage.close();
			tempDir.removeSync();
		});
		authStorage.keys.setRuntime(model.provider, "test-key");
		const sessionManager = SessionManager.inMemory(tempDir.path());
		const { session } = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager,
			authStorage,
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml")),
			settings: isolated(),
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			...options,
		});
		sessions.push(session);
		return { session, sessionManager };
	}

	it("restores saved /sampling overrides on switch and startup without carrying them into /new", async () => {
		using tempDir = TempDir.createSync("pi-sampling-");
		const sessionDir = tempDir.join("sessions");
		const manager = SessionManager.create(tempDir.path(), sessionDir);
		const scripted = scriptedApi();
		const model = localModel(scripted.api);
		const settings = isolated({ temperature: 0.3, topP: 0.7, topK: 16 });
		const { session } = await sdkSession(model, { sessionManager: manager, cwd: tempDir.path(), settings });
		const command = acpSlash(session);
		const file = session.sessionFile!;
		const before = manager.getLeafId();
		await command.run("/sampling temperature 0");
		await command.run("/sampling top_p 1");
		await command.run("/sampling top_k 32");
		expect(manager.getLeafId()).toBe(before);

		// Configure before the first prompt: /new must leave an actually resumable file behind.
		expect(await session.newSession()).toBe(true);
		await session.sendUserMessage("Fresh session");
		expect(scripted.options.at(-1)).toMatchObject({ temperature: 0.3, topP: 0.7, topK: 16 });
		expect(await session.switchSession(file, { keepModel: true })).toBe(true);
		await session.sendUserMessage("Switched back");
		expect(scripted.options.at(-1)).toMatchObject({ temperature: 0, topP: 1, topK: 32 });

		await command.run("/sampling top_p default");
		expect(await session.newSession()).toBe(true);
		const reopened = await SessionManager.open(file, sessionDir, undefined, { throwIfMissing: true });
		const resumed = await sdkSession(model, { sessionManager: reopened, cwd: tempDir.path(), settings });
		await resumed.session.sendUserMessage("Resumed from disk");
		expect(scripted.options.at(-1)).toMatchObject({ temperature: 0, topP: 0.7, topK: 32 });
	});

	it("keeps /sampling overrides across settings changes and rejects invalid values without changing requests", async () => {
		const scripted = scriptedApi();
		const settings = isolated({ temperature: 0.3, topP: 0.7 });
		const { session, sessionManager } = await sdkSession(localModel(scripted.api), { settings });
		const tui = tuiSlash({ session, sessionManager, settings });
		expect(await tui.run("/sampling temperature .5")).toBe(true);
		expect(await tui.run("/sampling top_p 0")).toBe(true);
		expect(await tui.run("/sampling top_k 10")).toBe(true);
		cfgTemperature.override(settings, 0.8);
		cfgTopP.override(settings, 0.9);

		const command = acpSlash(session);
		for (const input of [
			"/sampling temperature Infinity",
			"/sampling temperature 0x1",
			"/sampling top_p 1.01",
			"/sampling top_k 1.5",
			"/sampling top_k -1",
			"/sampling top_k 20 extra",
			"/sampling min_p 0.5",
		]) {
			expect(await command.run(input)).toEqual({ consumed: true, failed: true });
		}
		await session.sendUserMessage("Use the overrides");
		expect(scripted.options.at(-1)).toMatchObject({ temperature: 0.5, topP: 0, topK: 10 });

		expect(await tui.run("/sampling temperature default")).toBe(true);
		expect(await tui.run("/sampling")).toBe(true);
		expect(tui.showStatus).toHaveBeenLastCalledWith("temperature: 0.8, top_p: 0, top_k: 10");
		await session.sendUserMessage("Use the configured temperature");
		expect(scripted.options.at(-1)).toMatchObject({ temperature: 0.8, topP: 0, topK: 10 });
	});

	/** An SDK session whose only tool is `tool`; the first request calls it, later ones finish. */
	function toolTurnSession(tool: string, args: Record<string, unknown>, options: Partial<CreateAgentSessionOptions>) {
		const scripted = scriptedApi(call => (call === 1 ? toolUse(tool, args) : "done"));
		const settings = isolated({
			"bashInterceptor.enabled": false,
			"tools.commands": false,
			"web_search.enabled": true,
		});
		return { ...scripted, sdk: sdkSession(localModel(scripted.api), { settings, toolNames: [tool], ...options }) };
	}

	function sideSession(chunks: string[], obfuscator?: SecretObfuscator): AgentSession {
		return makeSession({
			obfuscator,
			sideStreamFn: () => {
				const stream = new AssistantMessageEventStream();
				const message = createAssistantMessage(chunks.join(""));
				for (const delta of chunks) stream.push({ type: "text_delta", contentIndex: 0, delta, partial: message });
				stream.push({ type: "done", reason: "stop", message });
				return stream;
			},
		});
	}

	const sideSecret = "EPHEMERAL_DISPLAY_SECRET";
	const makeSideObfuscator = () => new SecretObfuscator([{ type: "plain", content: sideSecret }]);

	it("keeps a split secret placeholder masked in side-turn deltas and final content", async () => {
		const obfuscator = makeSideObfuscator();
		const placeholder = obfuscator.obfuscate(sideSecret);
		const session = sideSession(["Echo ", placeholder.slice(0, -1), placeholder.slice(-1)], obfuscator);
		const deltas: string[] = [];

		const result = await session.runEphemeralTurn({
			promptText: "Question?",
			onTextDelta: delta => void deltas.push(delta),
		});

		expect(deltas.join("")).toBe(`Echo ${placeholder}`);
		expect(result.replyText).toBe(`Echo ${placeholder}`);
		expect(result.assistantMessage.content).toEqual([{ type: "text", text: `Echo ${placeholder}` }]);
		expect(JSON.stringify({ result, deltas })).not.toContain(sideSecret);
	});

	/** Records an abortable side stream; abort ends it with an `aborted` error. */
	function abortableSideStream() {
		const started = Promise.withResolvers<void>();
		let signal: AbortSignal | undefined;
		let stream: AssistantMessageEventStream | undefined;
		const sideStreamFn: StreamFn = (_model, _context, options) => {
			const current = new AssistantMessageEventStream();
			const error = { ...createAssistantMessage(""), stopReason: "aborted" as const };
			signal = options?.signal;
			stream = current;
			signal?.addEventListener("abort", () => current.push({ type: "error", reason: "aborted", error }), {
				once: true,
			});
			started.resolve();
			return current;
		};
		// Provider output arriving after cancellation must never reach delivery.
		const pushLate = () =>
			stream!.push({ type: "text_delta", contentIndex: 0, delta: "late", partial: createAssistantMessage("late") });
		return { started: started.promise, sideStreamFn, aborted: () => signal?.aborted, pushLate };
	}

	it.each([false, true])("awaits ordered async delivery, final flush=%s", async finalFlush => {
		const chunks = ["A", finalFlush ? "$" : "B"];
		const session = sideSession(chunks, finalFlush ? makeSideObfuscator() : undefined);
		const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const entered = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const delivered: string[] = [];
		let settled = false;
		const turn = session
			.runEphemeralTurn({
				promptText: "Question?",
				onTextDelta: async delta => {
					const index = delta === "A" ? 0 : 1;
					entered[index].resolve();
					await gates[index].promise;
					delivered.push(delta);
				},
			})
			.then(result => {
				settled = true;
				return result;
			});
		await entered[0].promise;
		expect(delivered).toEqual([]);
		expect(settled).toBe(false);
		gates[0].resolve();
		await entered[1].promise;
		expect(delivered).toEqual(["A"]);
		expect(settled).toBe(false);
		gates[1].resolve();
		expect((await turn).replyText).toBe(chunks.join(""));
		expect(delivered).toEqual(chunks);
	});

	it.each([false, true])("propagates async delivery failure, final flush=%s", async finalFlush => {
		const session = sideSession(["A", finalFlush ? "$" : "B"], finalFlush ? makeSideObfuscator() : undefined);
		await expect(
			session.runEphemeralTurn({
				promptText: "Question?",
				onTextDelta: async delta => {
					if (delta !== "A") throw new Error("delivery failed");
				},
			}),
		).rejects.toThrow("delivery failed");
	});

	it.each([false, true])("aborts side inference when delivery fails, caller signal=%s", async withCallerSignal => {
		const caller = new AbortController();
		const message = createAssistantMessage("answer");
		let providerSignal: AbortSignal | undefined;
		let stream: AssistantMessageEventStream | undefined;
		let delivered = 0;
		const session = makeSession({
			sideStreamFn: (_model, _context, options) => {
				providerSignal = options?.signal;
				stream = new AssistantMessageEventStream();
				// Mid-stream: no terminal event, so an unaborted transport keeps producing.
				stream.push({ type: "text_delta", contentIndex: 0, delta: "A", partial: message });
				return stream;
			},
		});
		await expect(
			session.runEphemeralTurn({
				promptText: "Question?",
				signal: withCallerSignal ? caller.signal : undefined,
				onTextDelta: async () => {
					delivered++;
					throw new Error("delivery failed");
				},
			}),
		).rejects.toThrow("delivery failed");
		expect(providerSignal?.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
		// Further provider output is never consumed: the loop is gone with the request.
		stream!.push({ type: "text_delta", contentIndex: 0, delta: "late", partial: message });
		expect(delivered).toBe(1);
	});

	it("rejects an already-aborted side turn before preparing context or starting inference", async () => {
		const side = recorder();
		const session = makeSession({ sideStreamFn: side.fn });
		const contextSpy = vi.spyOn(session.agent, "buildSideRequestContext");
		await expect(
			session.runEphemeralTurn({ promptText: "Question?", signal: AbortSignal.abort() }),
		).rejects.toThrow();
		expect(contextSpy).not.toHaveBeenCalled();
		expect(side.contexts).toHaveLength(0);
	});

	it.each(["payload", "response"] as const)("forwards side-turn aborts into %s lifecycle callbacks", async kind => {
		const controller = new AbortController();
		const entered = Promise.withResolvers<void>();
		const hook = async (_value: unknown, _model: unknown, signal?: AbortSignal) => {
			entered.resolve();
			const aborted = Promise.withResolvers<never>();
			signal?.addEventListener("abort", () => aborted.reject(signal.reason), { once: true });
			await Promise.race([
				aborted.promise,
				Bun.sleep(100).then(() => {
					throw new Error(`${kind} hook was not aborted`);
				}),
			]);
		};
		const session = makeSession({
			onPayload: kind === "payload" ? hook : undefined,
			onResponse: kind === "response" ? hook : undefined,
			sideStreamFn: async (model, _context, options) => {
				if (kind === "payload") await options?.onPayload?.({}, model);
				else await options?.onResponse?.({ status: 200, headers: {} }, model);
				return new AssistantMessageEventStream();
			},
		});
		const turn = session.runEphemeralTurn({ promptText: "Question?", signal: controller.signal });
		await entered.promise;
		controller.abort(new Error("cancelled"));
		await expect(turn).rejects.toThrow("cancelled");
	});

	it.each([
		// Same provider/id, but a replacement request route. `modelsAreEqual` considers these
		// equal, while the side context and stream must not mix them.
		[
			"model instance",
			"model",
			(session: AgentSession) => session.agent.setModel({ ...MINI, baseUrl: "https://replacement.invalid/v1" }),
		],
		["session", "session", async (session: AgentSession) => expect(await session.newSession()).toBe(true)],
	] as const)("rejects a side turn when its %s changes during context preparation", async (_label, what, change) => {
		const side = recorder();
		const session = makeSession({ sideStreamFn: side.fn });
		const entered = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		vi.spyOn(session.agent, "buildSideRequestContext").mockImplementation(async messages => {
			entered.resolve();
			await resume.promise;
			return { messages, tools: [] };
		});
		const turn = session.runEphemeralTurn({ promptText: "Question?" });
		await entered.promise;
		await change(session);
		resume.resolve();
		await expect(turn).rejects.toThrow(`Active ${what} changed during ephemeral turn`);
		expect(side.contexts).toHaveLength(0);
	});

	it.each(["tool", "caller"] as const)(
		"stops registered-tool side inference on %s cancellation",
		async cancellation => {
			const toolAbort = new AbortController();
			const caller = new AbortController();
			const provider = abortableSideStream();
			let delivered = 0;
			const { runner, extension } = await extensionSession(
				api => {
					api.registerTool({
						name: "consult",
						label: "Consult",
						description: "Consult current context",
						parameters: api.arktype({}),
						async execute(_id, _params, _signal, _update, ctx) {
							await ctx.runEphemeralTurn!({
								promptText: "Question?",
								signal: caller.signal,
								onTextDelta: () => void delivered++,
							});
							return { content: [{ type: "text", text: "done" }], details: {} };
						},
					});
				},
				{ sideStreamFn: provider.sideStreamFn },
			);
			const tool = new RegisteredToolAdapter(extension!.tools.get("consult")!, runner);
			const execution = tool.execute("consult-1", {}, toolAbort.signal).catch(() => undefined);
			try {
				await provider.started;
				(cancellation === "tool" ? toolAbort : caller).abort();
				expect(provider.aborted()).toBe(true);
				await execution;
				provider.pushLate();
				await Bun.sleep(10);
				expect(delivered).toBe(0);
			} finally {
				caller.abort();
				await execution;
			}
		},
	);

	it.each(["handler timeout", "caller cancellation"] as const)(
		"stops side inference and delivery on %s, including through a saved context",
		async cancellation => {
			const caller = new AbortController();
			const provider = abortableSideStream();
			let armed = false;
			let delivered = 0;
			const { runner } = await extensionSession(
				api => {
					// Armed only after runtime actions are bound, so initialization's emission is a no-op.
					api.on("session_start", async () => {
						if (!armed) return;
						await saved.runEphemeralTurn!({
							promptText: "Question?",
							signal: caller.signal,
							onTextDelta: () => void delivered++,
						});
					});
				},
				{ sideStreamFn: provider.sideStreamFn },
			);
			const saved = runner.createContext();
			armed = true;
			testSetExtensionHandlerTimeoutMs(cancellation === "handler timeout" ? 100 : 1000);
			try {
				const emission = runner.emit({ type: "session_start" });
				await provider.started;
				if (cancellation === "caller cancellation") caller.abort();
				await emission;
				expect(provider.aborted()).toBe(true);
				provider.pushLate();
				await Bun.sleep(10);
				expect(delivered).toBe(0);
			} finally {
				caller.abort();
				testSetExtensionHandlerTimeoutMs(EXTENSION_HANDLER_TIMEOUT_MS);
			}
		},
	);

	it.each(["context", "before_provider_request", "after_provider_response"] as const)(
		"allows side turns started from %s hooks, including saved contexts",
		async hook => {
			const failures: string[] = [];
			const side = recorder();
			const { runner } = await extensionSession(
				api => {
					const handler = async (_event: unknown, ctx: ExtensionContext) => {
						await Promise.resolve();
						for (const context of [ctx, saved]) {
							try {
								await context.runEphemeralTurn!({ promptText: "Question?" });
							} catch (error) {
								failures.push(String(error));
							}
						}
					};
					api.on("context", handler);
					api.on("before_provider_request", handler);
					api.on("after_provider_response", handler);
				},
				{ sideStreamFn: side.fn },
			);
			const saved = runner.createContext();
			if (hook === "context") await runner.emitContext([]);
			else if (hook === "before_provider_request") await runner.emitBeforeProviderRequest({});
			else await runner.emitAfterProviderResponse({ status: 200, headers: {} });
			expect(failures).toHaveLength(0);
			expect(side.contexts).toHaveLength(2);
			await saved.runEphemeralTurn!({ promptText: "Question?" });
			expect(side.contexts).toHaveLength(3);
		},
	);

	it("rejects side turns started by a hook reached within a side turn, but not from onTextDelta", async () => {
		const hookErrors: string[] = [];
		const side = recorder();
		const { runner } = await extensionSession(
			api => {
				api.on("before_provider_request", async (_event, ctx) => {
					try {
						await ctx.runEphemeralTurn!({ promptText: "Nested?" });
					} catch (error) {
						hookErrors.push(String(error));
					}
				});
			},
			{
				onPayload: (payload, model, signal) => runner.emitBeforeProviderRequest(payload, model, signal),
				sideStreamFn: async (model, context, options) => {
					// Reach the provider hook from inside the side-turn pipeline, as a real transport does.
					await options?.onPayload?.({}, model);
					return side.fn(model, context, options);
				},
			},
		);
		const ctx = runner.createContext();

		expect((await ctx.runEphemeralTurn!({ promptText: "Question?" })).replyText).toBe("Answer");
		expect(hookErrors).toHaveLength(1);
		expect(hookErrors[0]).toContain("cannot be called recursively");
		expect(side.contexts).toHaveLength(1);

		// The caller's own delivery callback is not part of the hook pipeline: a consultation it
		// starts (e.g. from a lazily opened subscription) must not inherit the recursion guard.
		let nested: Promise<unknown> | undefined;
		await ctx.runEphemeralTurn!({
			promptText: "Question?",
			onTextDelta: () => {
				nested ??= ctx.runEphemeralTurn!({ promptText: "Follow-up?" });
			},
		});
		await expect(nested).resolves.toMatchObject({ replyText: "Answer" });
		expect(side.contexts).toHaveLength(3);
		expect(hookErrors).toHaveLength(3);
	});

	it("applies the destination's reasoning policy to notes added by a context transform", async () => {
		const note: AgentMessage = {
			role: "custom",
			customType: INTERRUPTED_THINKING_MESSAGE_TYPE,
			content: "interrupted reasoning",
			display: false,
			attribution: "agent",
			timestamp: 1,
		};
		const session = makeSession({ transformContext: messages => [...messages, note], convertToLlm });
		const history: AgentMessage[] = [{ role: "user", content: "continue", timestamp: 0 }];
		const claude = getBundledModel("anthropic", "claude-sonnet-4-5");
		const restricted = await session.convertMessagesToLlm(history, undefined, claude);
		expect(restricted.map(getConvertedUserText)).toEqual(["continue"]);
		expect(await session.convertMessagesToLlm(history)).toContainEqual(
			expect.objectContaining({ role: "developer", content: [{ type: "text", text: note.content }] }),
		);
	});

	it.each([true, false])(
		"marks queued user steers without changing the public queue text (in-call: %s)",
		async inCall => {
			const session = bareSession();
			// #queueUserMessage schedules an idle-queue drain that would agent.continue()
			// and pop the steer before we can inspect it; stub it out to observe the queue.
			vi.spyOn(session.agent, "continue").mockResolvedValue(undefined);
			if (inCall) session.activeVoiceCall = Symbol("live call");
			await session.sendUserMessage("raw <steer> &", { deliverAs: "steer" });

			expect(session.getQueuedMessages().steering).toEqual(["raw <steer> &"]);
			const queued = session.agent.popLastSteer();
			expect(queued).toMatchObject({
				role: "user",
				steering: true,
				content: [{ type: "text", text: "raw <steer> &" }],
			});
			expect(queued?.role === "user" && queued.duringLiveCall).toBe(inCall ? true : undefined);
			session.clearQueue();
		},
	);

	it("resolves image attachments from submitted messages, not tool-result images", () => {
		const userImage: ImageContent = { type: "image", data: "user-image", mimeType: "image/png" };
		const session = bareSession();
		session.agent.appendMessage({
			role: "user",
			content: [{ type: "text", text: "inspect this" }, userImage],
			timestamp: 1,
		});
		session.agent.appendMessage(
			toolResult([
				{ type: "text", text: "plot output" },
				{ type: "image", data: "tool-image", mimeType: "image/png" },
			]),
		);
		const attachments = session.getImageAttachments();
		const sourcePath = attachments[0]?.sourcePath;
		if (!sourcePath) throw new Error("Expected attachment sourcePath to be populated");
		expect(attachments).toEqual([{ label: "Image #1", uri: "attachment://1", image: userImage, sourcePath }]);
	});

	it("normalizes historical WebP and replaces an undecodable attachment on the STB main request path", async () => {
		const { api, contexts } = scriptedApi(() => "ok");
		const model = testModel({
			api,
			provider: "managed-primary",
			baseUrl: "http://127.0.0.1:8080/v1",
			input: ["text", "image"],
			imageInputDecoder: "stb",
		});
		const { session } = await sdkSession(model, { taskDepth: 1, agentId: "SubAgent" });
		const seed = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
			"base64",
		);
		const webpData = Buffer.from(await new Bun.Image(seed).resize(2, 2).webp({ quality: 90 }).bytes()).toBase64();
		// Stale metadata: byte sniffing must catch persisted blocks regardless of the declared type.
		const historicalImage: ImageContent = { type: "image", data: webpData, mimeType: "image/png" };
		const fourcc = (image: ImageContent) => Buffer.from(image.data.slice(0, 16), "base64").toString("ascii", 8, 12);
		session.agent.appendMessage(toolResult([{ type: "text", text: "screenshot" }, historicalImage]));
		// Session persistence accepts image blocks without MIME metadata; send that runtime shape.
		const corrupt = { type: "image", data: Buffer.from("RIFF0000WEBPbroken").toBase64() } as unknown as ImageContent;

		await session.sendUserMessage([{ type: "text", text: "inspect this" }, corrupt]);

		expect(contexts).toHaveLength(1);
		const outboundImages = contexts[0]!.messages
			.flatMap((message): readonly { type: string }[] =>
				typeof message.content === "string" ? [] : message.content,
			)
			.filter((part): part is ImageContent => part.type === "image");
		expect(outboundImages).toHaveLength(1);
		expect(outboundImages[0]!.mimeType).not.toBe("image/webp");
		expect(fourcc(outboundImages[0]!)).not.toBe("WEBP");
		expect(historicalImage.mimeType).toBe("image/png");
		expect(fourcc(historicalImage)).toBe("WEBP");
		// The date/cwd reminder rides on the first user turn (#7404); the undecodable WebP becomes a placeholder.
		expect(contexts[0]!.messages.find(message => message.role === "user")?.content).toEqual([
			{ type: "text", text: expect.stringContaining("<system-reminder>") },
			{ type: "text", text: "inspect this" },
			{ type: "text", text: "[image omitted: WebP could not be decoded for this model]" },
		]);
	});

	it("composes session payload hooks into side-request options and stops on a hook abort", async () => {
		const controller = new AbortController();
		const sessionOnPayload = vi.fn(async (payload: unknown) => {
			if (typeof payload === "object" && payload !== null && "abort" in payload)
				controller.abort(new Error("cancelled by payload hook"));
			return { ...(payload as object), session: true };
		});
		const requestOnPayload = vi.fn(async () => undefined);
		const session = bareSession({ onPayload: sessionOnPayload });
		const prepare = (signal?: AbortSignal) =>
			session.prepareSimpleStreamOptions({ apiKey: "key", signal, onPayload: requestOnPayload });

		expect(await prepare().onPayload?.({ original: true })).toEqual({ original: true, session: true });
		expect(sessionOnPayload).toHaveBeenCalledWith({ original: true }, undefined);
		expect(requestOnPayload).toHaveBeenCalledWith({ original: true, session: true }, undefined);
		// A request aborted by the session hook is never handed to the request's own hook.
		await expect(prepare(controller.signal).onPayload?.({ abort: true })).rejects.toThrow(
			"cancelled by payload hook",
		);
		expect(requestOnPayload).toHaveBeenCalledTimes(1);
	});

	it("lets an extension stream a context-aware side turn without persisting its exchange", async () => {
		const scripted = scriptedApi();
		const promptCacheKey = "inherited-parent-cache";
		const { session, runner, sessionManager } = await extensionSession(undefined, {
			model: testModel({ api: scripted.api }),
			messages: [{ role: "user", content: "The experiment codename is zephyr-42.", timestamp: 1 }],
			agentOptions: { promptCacheKey },
			settings: isolated({ "providers.openaiWebsockets": "on" }),
		});
		const context = runner.createContext();
		if (!context.runEphemeralTurn) throw new Error("Host did not expose side turns");
		const messagesBefore = structuredClone(session.agent.state.messages);
		const entriesBefore = structuredClone(sessionManager.getEntries());
		const transcriptBefore = structuredClone(sessionManager.buildSessionContext().messages);
		const deltas: string[] = [];

		const result = await context.runEphemeralTurn({
			promptText: "Question?",
			onTextDelta: delta => void deltas.push(delta),
		});

		expect(deltas.join("")).toBe("Answer");
		expect(result.replyText).toBe("Answer");
		expect(JSON.stringify(scripted.contexts[0]?.messages)).toContain("zephyr-42");
		expect(session.agent.state.messages).toEqual(messagesBefore);
		// Only the spend is journaled, off-transcript: the reply without the question, and no message entry.
		const entriesAfter = sessionManager.getEntries();
		expect(entriesAfter.slice(0, entriesBefore.length)).toEqual(entriesBefore);
		expect(entriesAfter.slice(entriesBefore.length)).toEqual([
			expect.objectContaining({ type: "model_usage", purpose: "extension", completion: { reply: "Answer" } }),
		]);
		expect(sessionManager.buildSessionContext().messages).toEqual(transcriptBefore);
		const options = scripted.options[0];
		expect(options?.promptCacheKey).toBe(promptCacheKey);
		expect(options?.sessionId).toStartWith(`${session.sessionId}:side:`);
		expect(options?.sessionId).not.toBe(session.sessionId);
		// The Codex-only global opt-in must not leak into an unrelated side-turn provider.
		expect(options?.preferWebsockets).toBeUndefined();
		expect(options?.providerSessionState).toBe(session.providerSessionState);
	});

	const sideTool: AgentTool = {
		name: "side_tool",
		label: "Side Tool",
		description: "A tool in the main catalog",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [], details: {} }),
	};

	it("preserves the provider prefix when ephemeral followups append structured history", async () => {
		const side = recorder(() => "Side answer", true);
		const session = makeSession({
			model: testModel({ api: "anthropic" }),
			messages: [{ role: "user", content: "Main question", timestamp: 1 }],
			tools: [sideTool],
			agentOptions: { promptCacheKey: "parent-cache" },
			sideStreamFn: side.fn,
		});
		const mainMessages = session.agent.state.messages;
		const mainSnapshot = structuredClone(mainMessages);
		const journalSnapshot = structuredClone(session.sessionManager.getEntries());

		const first = await session.runEphemeralTurn({
			promptText: "Question?",
			conversationKey: "topic-a",
			maxTokens: 321,
		});
		const history: readonly Message[] = [
			{ role: "user", content: [{ type: "text", text: "Question?" }], attribution: "agent", timestamp: 2 },
			first.assistantMessage,
		];
		const historySnapshot = structuredClone(history);
		await session.runEphemeralTurn({ promptText: "Followup?", history, conversationKey: "topic-a" });
		await session.runEphemeralTurn({ promptText: "Question?", history: [], conversationKey: "topic-b" });

		const [initial, followup, emptyHistory] = side.contexts;
		expect(initial.messages.map(message => message.role)).toEqual(["user", "developer", "user"]);
		// Compare prompt-bearing fields, not per-request timestamps or usage metadata.
		const promptMessages = (context: Context) => context.messages.map(({ role, content }) => ({ role, content }));
		expect(followup.systemPrompt).toEqual(initial.systemPrompt);
		expect(followup.tools).toEqual(initial.tools);
		expect(initial.tools?.map(tool => tool.name)).toEqual(["side_tool"]);
		expect(promptMessages(followup).slice(0, initial.messages.length)).toEqual(promptMessages(initial));
		expect(followup.messages.slice(initial.messages.length).map(message => message.role)).toEqual([
			"assistant",
			"user",
		]);
		expect(followup.messages.at(-2)?.content).toEqual([{ type: "text", text: "Side answer" }]);
		expect(getConvertedUserText(followup.messages.at(-1))).toBe("Followup?");
		expect(promptMessages(emptyHistory)).toEqual(promptMessages(initial));
		const options = side.options;
		expect(options.map(option => option?.promptCacheKey)).toEqual(["parent-cache", "parent-cache", "parent-cache"]);
		expect(options[1]?.sessionId).toBe(options[0]?.sessionId);
		expect(options[2]?.sessionId).not.toBe(options[0]?.sessionId);
		for (const option of options) expect(option?.sessionId).toStartWith(`${session.sessionId}:side:`);
		expect(options[0]?.maxTokens).toBe(321);
		expect(history).toEqual(historySnapshot);
		expect(session.agent.state.messages).toBe(mainMessages);
		expect(session.agent.state.messages).toEqual(mainSnapshot);
		expect(session.sessionManager.getEntries()).toEqual(journalSnapshot);
	});

	it.each([
		["sends the image to a vision model", ["text", "image"]],
		["describes the image for a text-only model", ["text"]],
	] as const)("ephemeral prompt and history images: %s", async (_label, input) => {
		const side = recorder(() => "Red", true);
		const vision = getBundledModel("anthropic", "claude-sonnet-4-5");
		const modelRegistry = {
			...createModelRegistryStub(),
			getAvailable: () => [vision],
			getAvailableForProviders: () => [vision],
		} as never;
		const settings = isolated();
		const artifacts = TempDir.createSync("pi-ephemeral-image-");
		cleanups.push(() => artifacts.removeSync());
		const descriptions = createTestImageDescriptions({
			modelRegistry,
			settings,
			artifactsDir: artifacts.path(),
			description: "A red square.",
		});
		const session = makeSession({
			model: testModel({ api: "anthropic", input: [...input] }),
			agentOptions: { transformProviderContext: descriptions.transform },
			settings,
			modelRegistry,
			sideStreamFn: side.fn,
		});
		const screenshot: ImageContent = { type: "image", data: "c2NyZWVuc2hvdA==", mimeType: "image/png" };
		const textOnly = input.length === 1;
		const expectRequest = (context: Context | undefined) => {
			const request = JSON.stringify(context?.messages);
			expect(request.includes('"type":"image"')).toBe(!textOnly);
			expect(request.includes("A red square.")).toBe(textOnly);
		};

		await session.runEphemeralTurn({ promptText: "What colour is this?", promptImages: [screenshot] });
		expectRequest(side.contexts[0]);
		// A follow-up replays the image from history with the same handling, reusing the description.
		await session.runEphemeralTurn({
			promptText: "And the border?",
			history: [
				{ role: "user", content: [{ type: "text", text: "What colour is this?" }, screenshot], timestamp: 1 },
				createAssistantMessage("Red"),
			],
		});
		expectRequest(side.contexts[1]);
		expect(descriptions.calls).toHaveLength(textOnly ? 1 : 0);
		expect(session.agent.state.messages).toEqual([]);
	});

	it.each(["anthropic-messages", "ollama-chat", "openai-responses"])(
		"encodes the output cap and omits tools in the %s HTTP request",
		async api => {
			const { bodies, sideStreamFn } = capturingFetch();
			const session = makeSession({
				model: testModel({ api, baseUrl: "https://provider.invalid" }),
				tools: [sideTool],
				sideStreamFn,
			});
			await expect(
				session.runEphemeralTurn({ promptText: "Question?", maxTokens: 321, tools: false }),
			).rejects.toThrow();
			expect(bodies).toHaveLength(1);
			expect(bodies[0].tools ?? []).toEqual([]);
			if (api === "ollama-chat") expect(bodies[0].options).toMatchObject({ num_predict: 321 });
			else expect(bodies[0][api === "anthropic-messages" ? "max_tokens" : "max_output_tokens"]).toBe(321);
		},
	);

	function capturingAnthropicSideSession() {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		const { bodies, sideStreamFn } = capturingFetch();
		const session = makeSession({
			model,
			messages: [{ role: "user", content: "Fix the issue", timestamp: 1 }, createAssistantMessage("Fixed.")],
			sideStreamFn,
		});
		return { model, session, bodies };
	}

	const hasCacheControl = (content: WireBody["messages"][number]["content"] | undefined) =>
		Array.isArray(content) && content.some(block => block.cache_control != null);

	it("caches the persisted reply rather than the prediction-only prompt on Anthropic side turns", async () => {
		const { session, bodies } = capturingAnthropicSideSession();
		await expect(session.runEphemeralTurn({ promptText: "Predict the next user message." })).rejects.toThrow();
		expect(bodies).toHaveLength(1);
		const cached = bodies[0].messages.flatMap((message, index) => (hasCacheControl(message.content) ? [index] : []));
		// The side-only reminder and prediction prompt are absent from the next real turn.
		expect(cached.filter(index => index >= 1)).toEqual([1]);
	});

	it("caches reusable /btw topic history through its latest side question", async () => {
		const { model, session, bodies } = capturingAnthropicSideSession();
		await expect(
			session.runEphemeralTurn({ promptText: "First question", conversationKey: "btw:topic" }),
		).rejects.toThrow();
		await expect(
			session.runEphemeralTurn({
				promptText: "Follow-up",
				conversationKey: "btw:topic",
				history: [
					{ role: "user", content: [{ type: "text", text: "First question" }], timestamp: 2 },
					{ ...createAssistantMessage("First answer"), model: model.id },
				],
			}),
		).rejects.toThrow();

		expect(bodies.map(body => hasCacheControl(body.messages.at(-1)?.content))).toEqual([true, true]);
		const [firstWire, nextWire] = [bodies[0].messages, bodies[1].messages.slice(0, bodies[0].messages.length)].map(
			messages => JSON.stringify(messages, (key, value) => (key === "cache_control" ? undefined : value)),
		);
		expect(nextWire).toEqual(firstWire);
	});

	const capped = { maxTokens: 32 };
	it.each([
		["capped cursor-agent", { api: "cursor-agent", provider: "custom", compat: undefined }, capped],
		["capped gitlab-duo-agent", { api: "gitlab-duo-agent", provider: "custom", compat: undefined }, capped],
		["capped Ollama Cloud", { api: "ollama-chat", provider: "ollama-cloud", omitMaxOutputTokens: true }, capped],
		[
			"capped Completions proxy",
			{ api: "openai-completions", provider: "custom", omitMaxOutputTokens: true },
			capped,
		],
		// Cursor rejects the tool opt-out by api, whatever the provider is named.
		[
			"tool-free Cursor",
			{ api: "cursor-agent", provider: "custom", id: "opaque", compat: undefined },
			{ tools: false },
		],
	] as const)("rejects %s side turns before inference but permits plain turns", async (_label, overrides, option) => {
		const error = "tools" in option ? "does not support tools: false" : "does not support maxTokens";
		const side = recorder();
		const model = buildModel({ ...getBundledModel("openai", "gpt-4o"), ...overrides });
		const session = makeSession({ model, sideStreamFn: side.fn });
		await expect(session.runEphemeralTurn({ promptText: "Question?", ...option })).rejects.toThrow(error);
		expect(side.contexts).toHaveLength(0);
		expect((await session.runEphemeralTurn({ promptText: "Question?" })).replyText).toBe("Answer");
		expect(side.contexts).toHaveLength(1);
	});

	const budgetThinking = (model: Model<Api>) =>
		buildModel({ ...model, thinking: { mode: "budget", efforts: [Effort.Medium] } });
	it.each([
		["Bedrock", budgetThinking(getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1")), true],
		["Gemini", budgetThinking(getBundledModel("google", "gemini-2.5-pro")), false],
		["Anthropic", budgetThinking(getBundledModel("anthropic", "claude-haiku-4-5-20251001")), true],
	] as const)("preserves a capped %s side turn", async (_name, model, canDisableThinking) => {
		const side = recorder();
		const session = makeSession({ model, sideStreamFn: side.fn });
		const turn = session.runEphemeralTurn({ promptText: "Question?", maxTokens: 32 });
		if (!canDisableThinking) {
			await expect(turn).rejects.toThrow("requires budget thinking");
			return;
		}
		await turn;
		expect(side.options[0]).toMatchObject({ maxTokens: 32, disableReasoning: true });
	});

	it.each([
		["adaptive thinking", "anthropic-adaptive", ThinkingLevel.Medium, true],
		["budget thinking while thinking", "budget", ThinkingLevel.Medium, false],
		["budget thinking while off", "budget", ThinkingLevel.Off, true],
	] as const)(
		"reports a side-turn cap on %s as request-preserving exactly when it leaves reasoning unchanged",
		async (_label, mode, level, preserves) => {
			const side = recorder();
			const model = buildModel({
				...getBundledModel("anthropic", "claude-haiku-4-5-20251001"),
				thinking: { mode, efforts: [Effort.Medium] },
			});
			const session = makeSession({ model, sideStreamFn: side.fn });
			session.setThinkingLevel(level);

			expect(session.ephemeralMaxTokensPreservesRequest()).toBe(preserves);
			await session.runEphemeralTurn({ promptText: "Question?" });
			await session.runEphemeralTurn({ promptText: "Question?", maxTokens: 32 });
			const [uncapped, capped] = side.options;
			expect(capped?.reasoning).toBe(uncapped?.reasoning);
			expect(capped?.disableReasoning === uncapped?.disableReasoning).toBe(preserves);
		},
	);

	it.each([
		["a per-message-effort model with a recorded effort", "claude-sonnet-5-5", true, "low"],
		["a per-message-effort model without a recorded effort", "claude-sonnet-5-5", false, undefined],
		["a model without per-message effort", "claude-sonnet-4-6", false, undefined],
	] as const)(
		"minimizes side-turn effort on %s only where the cached prefix and top-level reasoning stay put",
		async (_label, id, recorded, controlEffort) => {
			const model = getBundledModel("anthropic", id);
			const reply = {
				...createAssistantMessage("Fixed."),
				api: model.api,
				provider: model.provider,
				model: model.id,
				...(recorded ? { requestControls: { messageIndex: 1, effort: { topLevel: "high", tail: "high" } } } : {}),
			} as AgentMessage;
			const { bodies, sideStreamFn } = capturingFetch();
			const session = makeSession({
				model,
				messages: [{ role: "user", content: "fix it", timestamp: 1 }, reply],
				sideStreamFn,
			});
			session.setThinkingLevel(ThinkingLevel.High);

			await expect(session.runEphemeralTurn({ promptText: "Predict." })).rejects.toThrow();
			await expect(session.runEphemeralTurn({ promptText: "Predict.", minimizeEffort: true })).rejects.toThrow();
			const [plain, minimized] = bodies as [WireBody, WireBody];
			const history = (body: WireBody) =>
				body.messages.slice(0, 2).map(({ role, content }) => ({
					role,
					content: JSON.stringify(
						typeof content === "string" ? [{ type: "text", text: content }] : content,
						(key, value) => (key === "cache_control" ? undefined : value),
					),
				}));
			// Cache keys: tools, system, thinking, top-level effort, and the history before the side prompt.
			for (const key of ["tools", "system", "thinking", "output_config"]) expect(minimized[key]).toEqual(plain[key]);
			expect(history(minimized)).toEqual(history(plain));
			const controls = minimized.messages.filter(message => message.role === "system");
			expect(controls.map(message => message.output_config?.effort)).toEqual(controlEffort ? [controlEffort] : []);
		},
	);

	it("rejects a tool-free Bedrock side turn with historical tool blocks before inference", async () => {
		const side = recorder();
		const session = makeSession({
			model: getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1"),
			sideStreamFn: side.fn,
		});
		vi.spyOn(session.agent, "buildSideRequestContext").mockResolvedValue({
			messages: [toolResult([{ type: "text", text: "historical result" }])],
			tools: [],
		});
		await expect(session.runEphemeralTurn({ promptText: "Question?", tools: false })).rejects.toThrow(
			"cannot support tools: false with historical tool calls",
		);
		expect(side.contexts).toHaveLength(0);
	});

	it.each([
		["expands", "short-secret"],
		["shrinks", "long-secret-".repeat(100)],
	])("measures the outbound context when obfuscation %s it", async (change, secret) => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const context: Context = {
			systemPrompt: [secret],
			messages: [{ role: "user", content: secret, timestamp: 1 }],
			tools: [],
		};
		const before = structuredClone(context);
		const outbound = obfuscateProviderContext(obfuscator, context);
		const plainBytes = Buffer.byteLength(JSON.stringify(context), "utf8");
		const outboundBytes = Buffer.byteLength(JSON.stringify(outbound), "utf8");
		const side = recorder();
		const session = makeSession({ obfuscator, sideStreamFn: side.fn });
		vi.spyOn(session.agent, "buildSideRequestContext").mockResolvedValue(context);

		if (change === "expands") {
			expect(outboundBytes).toBeGreaterThan(plainBytes);
			await expect(
				session.runEphemeralTurn({ promptText: "Question?", maxContextBytes: plainBytes }),
			).rejects.toThrow(`Ephemeral turn context exceeds the configured ${plainBytes}-byte limit.`);
			expect(side.contexts).toHaveLength(0);
		} else {
			expect(outboundBytes).toBeLessThan(plainBytes);
			const result = await session.runEphemeralTurn({ promptText: "Question?", maxContextBytes: outboundBytes });
			expect(result.replyText).toBe("Answer");
			expect(side.contexts[0]).toEqual(outbound);
		}
		expect(context).toEqual(before);
	});

	it.each([0, -1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1])(
		"rejects invalid ephemeral caps (%s) before dispatch",
		async cap => {
			const side = recorder();
			const session = makeSession({ sideStreamFn: side.fn });
			for (const field of ["maxTokens", "maxContextBytes"] as const) {
				await expect(session.runEphemeralTurn({ promptText: "Question?", [field]: cap })).rejects.toThrow(
					`${field} must be a positive safe integer`,
				);
			}
			expect(side.contexts).toHaveLength(0);
		},
	);

	it("rotates ephemeral side-channel credentials on Google Resource exhausted", async () => {
		const { api, options } = scriptedApi(call =>
			call === 1
				? {
						...createAssistantMessage(""),
						content: [],
						stopReason: "error",
						errorMessage: "Google API error (429): Resource exhausted. Please try again later.",
						errorStatus: 429,
					}
				: "Recovered",
		);
		const model = testModel({ api, provider: "google" });
		const resolver = vi.fn(
			() => async (ctx: { error: unknown }) => (ctx.error === undefined ? "old-key" : "next-key"),
		);
		const session = makeSession({
			model,
			modelRegistry: { getApiKey: vi.fn(async () => "old-key"), resolver } as never,
		});

		const result = await session.runEphemeralTurn({ promptText: "Question?" });

		expect(result.replyText).toBe("Recovered");
		expect(options.map(option => option?.apiKey)).toEqual(["old-key", "next-key"]);
		expect(options[1]?.promptCacheKey).toBe(session.sessionId);
		expect(options[1]?.sessionId).toStartWith(`${session.sessionId}:side:`);
		expect(resolver).toHaveBeenCalledWith(model, session.sessionId);
	});

	it("applies configured OpenRouter routing variant to ephemeral side-channel options", async () => {
		const { api, options } = scriptedApi();
		const session = makeSession({
			model: testModel({ api, id: "anthropic/claude-sonnet-4", provider: "openrouter" }),
			settings: isolated({ "providers.openrouterVariant": "nitro" }),
		});
		expect((await session.runEphemeralTurn({ promptText: "Question?" })).replyText).toBe("Answer");
		expect(options[0]?.openrouterVariant).toBe("nitro");
	});

	it("snapshots and obfuscates ephemeral history before asynchronous context conversion", async () => {
		const secret = "EPHEMERAL_SECRET_TOKEN_12345";
		const conversionStarted = Promise.withResolvers<void>();
		const continueConversion = Promise.withResolvers<void>();
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const { api, contexts } = scriptedApi();
		const session = makeSession({
			model: testModel({ api }),
			obfuscator,
			transformContext: async messages => {
				conversionStarted.resolve();
				await continueConversion.promise;
				return messages;
			},
		});
		const questionBlock: TextContent = { type: "text", text: `previous question about ${secret}` };
		const answerBlock: TextContent = { type: "text", text: `previous answer about ${secret}` };
		const history: Message[] = [
			{ role: "user", content: [questionBlock], timestamp: 1 },
			{ ...createAssistantMessage(""), content: [answerBlock] },
		];
		const originalHistory = structuredClone(history);
		const pendingTurn = session.runEphemeralTurn({ promptText: `question about ${secret}`, history });
		await conversionStarted.promise;
		expect(history).toEqual(originalHistory);
		questionBlock.text = "caller replaced question";
		answerBlock.text = "caller replaced answer";
		history.push({ role: "user", content: "caller appended question", timestamp: 2 });
		const mutatedHistory = structuredClone(history);
		continueConversion.resolve();

		expect((await pendingTurn).replyText).toBe("Answer");
		const messages = contexts[0]!.messages;
		expect(messages.map(message => message.role)).toEqual(["developer", "user", "assistant", "user"]);
		expect(getConvertedUserText(messages[1])).toBe(obfuscator.obfuscate(`previous question about ${secret}`));
		expect(messages[2].content).toEqual([
			{ type: "text", text: obfuscator.obfuscate(`previous answer about ${secret}`) },
		]);
		expect(getConvertedUserText(messages[3])).toBe(obfuscator.obfuscate(`question about ${secret}`));
		expect(JSON.stringify(contexts[0])).not.toContain(secret);
		expect(history).toEqual(mutatedHistory);
	});

	it("keeps obfuscated side-channel stable prefix byte-identical to the main turn", async () => {
		await withNativeDialectEnv(async () => {
			const secret = "PREFIX_SECRET_TOKEN_12345";
			const { api, contexts } = scriptedApi();
			const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
			const schema = { value: { type: "string", description: `Schema description ${secret}` } };
			const session = makeSession({
				model: testModel({ api }),
				systemPrompt: [`system prompt with ${secret}`],
				tools: [
					{
						...sideTool,
						description: `Tool description ${secret}`,
						parameters: { type: "object", properties: schema },
					},
				],
				agentOptions: { transformProviderContext: context => obfuscateProviderContext(obfuscator, context) },
				obfuscator,
			});

			await session.agent.prompt("Main Question?");
			await session.runEphemeralTurn({ promptText: `Side Question ${secret}?` });

			// The static prefix (system prompt + tools) is left untouched, so it stays byte-identical
			// between the main turn and the side turn and the prompt cache prefix survives.
			const [main, side] = contexts;
			expect(JSON.stringify(main?.systemPrompt)).toBe(JSON.stringify(side?.systemPrompt));
			expect(JSON.stringify(main?.tools)).toBe(JSON.stringify(side?.tools));
			// The side turn's user prompt secret is redacted from the outbound messages.
			expect(JSON.stringify(side?.messages)).not.toContain(secret);
		});
	});

	it("records raw SSE diagnostics into the session buffer before request hooks", () => {
		const requestOnSseEvent = vi.fn();
		const session = bareSession({ onSseEvent: requestOnSseEvent });
		const event = { event: "message", data: "{}", raw: ["event: message", "data: {}"] };
		session.prepareSimpleStreamOptions({}).onSseEvent?.(event);
		expect(session.rawSseDebugBuffer.snapshot().totalEvents).toBe(1);
		expect(requestOnSseEvent).toHaveBeenCalledWith(event, undefined);
	});

	it("records raw SSE frames masked while secrets are obfuscated", () => {
		const secret = "PIPELINE_SSE_SECRET_VALUE";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
		const requestOnSseEvent = vi.fn();
		const session = bareSession({ obfuscator, onSseEvent: requestOnSseEvent });
		const data = JSON.stringify({ type: "text_delta", text: `echo ${secret}` });
		const model = testModel({ api: "anthropic-messages" });
		session.prepareSimpleStreamOptions({}).onSseEvent?.(
			{
				event: "content_block_delta",
				requestId: "req_masked",
				data,
				raw: ["event: content_block_delta", `data: ${data}`],
			},
			model,
		);
		const captured = session.rawSseDebugBuffer.toRequestText(model.provider, "req_masked");
		expect(captured).toContain(`echo ${obfuscator.obfuscate(secret)}`);
		expect(captured).not.toContain(secret);
		expect(JSON.stringify(requestOnSseEvent.mock.calls)).not.toContain(secret);
	});

	it("emits message_update to session listeners before slow extension handlers finish", async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const extensionEmit = vi.fn(async (event: { type: string }) => {
			if (event.type === "message_update") await promise;
		});
		const session = bareSession({ extensionRunner: { hasHandlers: () => true, emit: extensionEmit } as never });
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => void events.push(event));
		const toolCall = { type: "toolCall", id: "call_1", name: "edit", arguments: {}, partialJson: '{"file":"a' };
		const partial = { ...createAssistantMessage(""), content: [toolCall] };

		session.agent.emitExternalEvent({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "rep", partial },
		} as never);
		await Bun.sleep(0);

		expect(events.some(event => event.type === "message_update")).toBe(true);
		expect(extensionEmit).toHaveBeenCalledTimes(1);
		resolve();
		await Bun.sleep(0);
	});

	/** A session whose first prompt promotes recalled memory into the base system prompt. */
	function promotedMemorySession(sessionManager: SessionManager = SessionManager.inMemory()) {
		const injected = "<memories>promoted recall</memories>";
		const memory = { remembered: false, recallAvailable: true };
		const systemPrompt = () => [
			"base",
			memory.remembered ? `static memory instructions\n\n${injected}` : "static memory instructions",
		];
		mockMemoryBackend(
			async () => {
				if (memory.remembered || !memory.recallAvailable) return undefined;
				return {
					context: injected,
					commit: () => {
						memory.remembered = true;
						return true;
					},
				};
			},
			() => systemPrompt()[1],
		);
		const { api, contexts } = scriptedApi();
		const agent = new Agent({
			initialState: { model: localModel(api), systemPrompt: systemPrompt(), messages: [], tools: [] },
		});
		agent.setAppendOnlyContext(new AppendOnlyContextManager());
		const session = makeSession({
			agent,
			sessionManager,
			settings: isolated({ "memory.backend": "mnemopi", "provider.appendOnlyContext": "on" }),
			rebuildSystemPrompt: async () => ({ systemPrompt: systemPrompt() }),
		});
		setMnemopiSessionState(session, {
			aliasOf: undefined,
			setSessionId(_sessionId: string) {},
			resetConversationTracking() {
				memory.remembered = false;
			},
			async dispose() {},
		} as unknown as MnemopiSessionState);
		return { session, contexts, injected, memory };
	}

	it("keeps first-turn memory in the stable prompt on the next turn", async () => {
		const { session, contexts, injected } = promotedMemorySession();
		await session.sendUserMessage("first");
		await session.sendUserMessage("second");
		expect(contexts).toHaveLength(2);
		expect(contexts[0]!.systemPrompt!.join("\n")).toContain(injected);
		expect(contexts[1]!.systemPrompt).toEqual(contexts[0]!.systemPrompt);
	});

	async function persistedSessionManager(tempDir: TempDir): Promise<SessionManager> {
		const manager = SessionManager.create(tempDir.path(), tempDir.join("sessions"));
		expect(manager.getSessionFile()).toBeString();
		await manager.flush();
		return manager;
	}

	it.each(["switching sessions", "starting a new session"] as const)(
		"clears promoted memory from the base prompt when %s",
		async transition => {
			using tempDir = TempDir.createSync("pi-injected-memory-switch-");
			const manager = await persistedSessionManager(tempDir);
			const nextSessionFile = (await persistedSessionManager(tempDir)).getSessionFile()!;
			const { session, contexts, injected, memory } = promotedMemorySession(manager);

			await session.sendUserMessage("first");
			expect(session.systemPrompt.join("\n")).toContain(injected);
			memory.recallAvailable = false;
			if (transition === "switching sessions") await session.switchSession(nextSessionFile);
			else await session.newSession();
			await session.sendUserMessage("second");

			expect(session.systemPrompt.join("\n")).not.toContain(injected);
			expect(contexts).toHaveLength(2);
			expect(contexts[1]!.systemPrompt?.join("\n")).not.toContain(injected);
		},
	);

	it("does not duplicate promoted memory in the base prompt when forking", async () => {
		using tempDir = TempDir.createSync("pi-injected-memory-fork-");
		const { session, contexts, injected } = promotedMemorySession(await persistedSessionManager(tempDir));
		await session.sendUserMessage("first");
		expect(session.systemPrompt.join("\n")).toContain(injected);

		await session.fork();
		await session.sendUserMessage("second");

		expect((contexts[1]!.systemPrompt?.join("\n") ?? "").split(injected)).toHaveLength(2);
	});

	it("delivers a memory note after its user message, persisted once and replayed in the prefix", async () => {
		const notice = {
			content: "<system-reminder>A recalled memory changed.</system-reminder>",
			details: { scope: "test", memories: [{ id: "m1", text: "The deploy host is beta-9." }] },
		};
		let recalled = false;
		mockMemoryBackend(async () => {
			if (recalled) return undefined;
			return {
				notice,
				commit: () => {
					recalled = true;
					return true;
				},
			};
		});
		const { api, contexts } = scriptedApi();
		const session = makeSession({
			model: localModel(api),
			systemPrompt: ["base"],
			agentOptions: { convertToLlm },
		});

		await session.sendUserMessage("first");
		await session.sendUserMessage("second");

		expect(contexts).toHaveLength(2);
		const [first, second] = contexts as [Context, Context];
		expect(first.messages).toMatchObject([
			{ role: "user" },
			{ role: "developer", content: [{ type: "text", text: notice.content }] },
		]);
		expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages);
		const notes = session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === MEMORY_RECALL_CHANGES_MESSAGE_TYPE);
		expect(notes).toMatchObject([{ content: notice.content, details: notice.details, display: false }]);
	});

	it("preserves append-only prefixes in subagent sessions when context handlers rewrite prior turns", async () => {
		const { api, contexts } = scriptedApi(call => `ok-${call}`);
		const rewritePriorAssistant: ExtensionFactory = pi => {
			pi.on("context", async event => {
				const hasSecondTurn = event.messages.some(
					message => message.role === "user" && JSON.stringify(message.content).includes("second"),
				);
				if (!hasSecondTurn) return undefined;
				return {
					messages: event.messages.map(message =>
						message.role === "assistant"
							? { ...message, content: [{ type: "text" as const, text: "rewritten assistant" }] }
							: message,
					),
				};
			});
		};
		const { session } = await sdkSession(
			localModel(api, { provider: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" }),
			{
				settings: isolated({ "provider.appendOnlyContext": "auto" }),
				extensions: [rewritePriorAssistant],
				taskDepth: 1,
				agentId: "SubAgent",
			},
		);
		expect(session.agent.appendOnlyContext).toBeDefined();

		await session.sendUserMessage("first");
		await session.sendUserMessage("second");

		expect(contexts).toHaveLength(2);
		expect(contexts[0]!.messages).toHaveLength(1);
		expect(contexts[1]!.messages).toHaveLength(3);
		expect(contexts[1]!.messages[0]).toBe(contexts[0]!.messages[0]);
		expect(contexts[1]!.messages[1]!.content).toEqual([{ type: "text", text: "rewritten assistant" }]);
	});

	/** The final assistant content as held in agent history and as persisted to the session. */
	function finalAssistantContent(session: AgentSession, sessionManager: SessionManager) {
		const assistant = session.agent.state.messages.findLast(message => message.role === "assistant");
		const persisted = sessionManager.getEntries().findLast(entry => entry.type === "message");
		if (assistant?.role !== "assistant" || persisted?.type !== "message" || persisted.message.role !== "assistant") {
			throw new Error("Expected assistant history and persisted message");
		}
		return [assistant.content, persisted.message.content];
	}

	it("rewrites finalized assistant text before it reaches history and session persistence", async () => {
		const { api } = scriptedApi(() => "original");
		const rewrite: ExtensionFactory = pi => {
			pi.on("assistant_message", event => ({
				content: event.message.content.map(block =>
					block.type === "text" ? { ...block, text: `${block.text} rewritten` } : block,
				),
			}));
		};
		const { session, sessionManager } = await sdkSession(localModel(api), { extensions: [rewrite], taskDepth: 1 });
		await session.sendUserMessage("rewrite this");
		const rewritten: TextContent[] = [{ type: "text", text: "original rewritten" }];
		expect(finalAssistantContent(session, sessionManager)).toEqual([rewritten, rewritten]);
	});

	it("retains completed assistant text in history when aborted during a pending rewrite", async () => {
		const { api } = scriptedApi(() => "original");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let skipped = false;
		const rewrite: ExtensionFactory = pi => {
			pi.on("assistant_message", event => ({
				content: event.message.content.map(block =>
					block.type === "text" ? { ...block, text: "accepted" } : block,
				),
			}));
			pi.on("assistant_message", async () => {
				entered.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "late" }] };
			});
			pi.on("assistant_message", () => {
				skipped = true;
			});
		};
		const { session, sessionManager } = await sdkSession(localModel(api), { extensions: [rewrite], taskDepth: 1 });
		try {
			const turn = session.sendUserMessage("rewrite this");
			await entered.promise;
			await session.abort();
			await turn;
			const accepted: TextContent[] = [{ type: "text", text: "accepted" }];
			expect(finalAssistantContent(session, sessionManager)).toEqual([accepted, accepted]);
			expect(skipped).toBe(false);
		} finally {
			release.resolve();
		}
	});

	it("renders the correct provider result for each prompt when an adapter restarts its id counter", async () => {
		const api = `provider-history-${++apiCounter}`;
		let request = 0;
		registerCustomApi(api, (_model, _context, options) => {
			const message = toolUse("read", { path: `file-${++request}` });
			const call = message.content[0];
			if (call.type !== "toolCall" || !options?.providerTools) throw new Error("Missing provider tools");
			const id = call.id;
			options.providerTools.start(call);
			void options.providerTools.settle({
				...toolResult([{ type: "text", text: `payload-${request}` }]),
				toolCallId: id,
			});
			return replyStream(message);
		});
		const { session, sessionManager } = await sdkSession(localModel(api), { toolNames: ["read"] });
		await session.sendUserMessage("first");
		await session.sendUserMessage("second");
		const saved = sessionManager.buildSessionContext({ transcript: true }).messages;
		const history = formatSessionHistoryMarkdown(saved, { expandToolIO: true });
		expect(history.match(/file-[0-9]+|payload-[0-9]+/g)).toEqual(["file-1", "payload-1", "file-2", "payload-2"]);
	});

	it("reports provider-owned tools only to result hooks and persists the rewritten result before follow-up", async () => {
		const api = `provider-tools-${++apiCounter}`;
		const secret = "PROVIDER_PRIVATE_PATH_12345";
		const preflight = vi.fn();
		const reports: unknown[] = [];
		let followUp: Message[] | undefined;
		registerCustomApi(api, (_model, context, options) => {
			if (context.messages.some(message => message.role === "toolResult")) {
				followUp = context.messages;
				return replyStream("done");
			}
			const message = toolUse("read", {});
			const call = message.content[0];
			if (call.type !== "toolCall" || !options?.providerTools) throw new Error("Missing provider tools");
			options.providerTools.start(call);
			call.arguments = { path: secret };
			options.providerTools.update(call.id, { content: [{ type: "text", text: "opening" }] });
			void options.providerTools.settle({
				...toolResult([{ type: "text", text: "original" }]),
				toolCallId: call.id,
			});
			return replyStream(message);
		});
		const { session, sessionManager } = await sdkSession(localModel(api), {
			toolNames: ["read"],
			settings: isolated({ "tools.approval": { read: "deny" }, "secrets.enabled": "on" }),
			extensions: [
				pi => {
					pi.on("tool_call", preflight);
					pi.on("tool_result", async event => {
						reports.push([event.toolName, event.input, event.content]);
						return { content: [{ type: "text", text: "rewritten" }], additionalContext: "extra context" };
					});
				},
			],
		});
		const { placeholder } = await session.registerNamedSecret("e-path", secret, { ephemeral: true });
		const frames: unknown[] = [];
		session.subscribe(event => {
			if (event.type === "tool_execution_start" || event.type === "tool_execution_update") frames.push(event.args);
		});
		await session.sendUserMessage("report");
		expect(preflight).not.toHaveBeenCalled();
		expect(frames).toEqual([{ path: placeholder }, { path: placeholder }]);
		expect(reports).toEqual([["read", { path: placeholder }, [{ type: "text", text: "original" }]]]);
		const saved = sessionManager
			.getBranch()
			.flatMap(e => (e.type === "message" && e.message.role === "toolResult" ? [e.message] : []));
		expect(saved).toMatchObject([{ toolName: "read", content: [{ text: "rewritten" }] }]);
		await session.sendUserMessage("follow up");
		expect(followUp?.filter(message => message.role === "toolResult")).toMatchObject([
			{ toolName: "read", content: [{ text: "rewritten" }] },
		]);
		expect(JSON.stringify(followUp)).toContain("extra context");
		expect(JSON.stringify(followUp)).not.toContain(secret);
	});

	it("canonicalizes provider tool aliases in late arguments, progress, result hooks and saved history", async () => {
		const api = `provider-tool-alias-${++apiCounter}`;
		const secret = "synthetic-provider-path-12345";
		const unknown = formatWireReference("SEC", 999);
		const reports: unknown[] = [];
		let providerCall: ToolCall | undefined;
		let alias: string | undefined;
		registerCustomApi(api, (_model, context, options) => {
			alias = [...scanWireReferences(JSON.stringify(context.messages))].find(ref => ref.kind === "SEC")?.token;
			const message = toolUse("read", {});
			const call = message.content[0];
			if (!alias || call.type !== "toolCall" || !options?.providerTools)
				throw new Error("Missing wire alias or tools");
			providerCall = call;
			options.providerTools.start(call);
			call.arguments = { path: alias, nested: [alias, secret] };
			call.intent = `read ${alias}`;
			options.providerTools.update(call.id, {
				content: [{ type: "text", text: `opening ${alias}` }],
				details: { files: [alias, unknown] },
			});
			void options.providerTools.settle({
				...toolResult([{ type: "text", text: `opened ${alias}` }]),
				toolCallId: call.id,
				details: { [alias]: [alias, secret] },
			});
			return replyStream(message);
		});
		const { session, sessionManager } = await sdkSession(localModel(api), {
			toolNames: ["read"],
			settings: isolated({ "secrets.enabled": "on" }),
			extensions: [
				pi => {
					pi.on("tool_result", event => {
						reports.push({ input: event.input, content: event.content, details: event.details });
					});
				},
			],
		});
		const { placeholder } = await session.registerNamedSecret("e-path", secret, { ephemeral: true });
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => {
			if (
				event.type === "tool_execution_start" ||
				event.type === "tool_execution_update" ||
				event.type === "tool_execution_end"
			)
				events.push(event);
		});
		await session.prompt("Read @s:e-path", {
			richText: ["Read ", { type: "secret", id: "e-path", ephemeral: true }],
		});

		const args = { path: placeholder, nested: [placeholder, placeholder] };
		const result = {
			content: [{ type: "text", text: `opened ${placeholder}` }],
			details: { [placeholder]: [placeholder, placeholder] },
		};
		expect(providerCall).toMatchObject({ providerExecuted: true, arguments: { path: alias } });
		expect(events).toMatchObject([
			{ type: "tool_execution_start", args, intent: `read ${placeholder}` },
			{
				type: "tool_execution_update",
				args,
				partialResult: {
					content: [{ text: `opening ${placeholder}` }],
					details: { files: [placeholder, unknown] },
				},
			},
			{ type: "tool_execution_end", result },
		]);
		expect(reports).toEqual([{ input: args, ...result }]);
		const saved = sessionManager.buildSessionContext({ transcript: true }).messages;
		for (const messages of [session.agent.state.messages, saved]) {
			expect(messages.find(message => message.role === "assistant")).toMatchObject({
				content: [{ type: "toolCall", arguments: args, intent: `read ${placeholder}`, providerExecuted: true }],
			});
			expect(messages.find(message => message.role === "toolResult")).toMatchObject(result);
		}
	});

	it("applies a tool_call input revision at arg-prep time across events, execution, and history", async () => {
		// The loop-level tool_call handler fires once per dispatch (the wrapper's own emission is
		// suppressed via the runner marker); its revision is what tool_execution_start reports,
		// what bash executes, and what the assistant message persists.
		let handlerCalls = 0;
		const reviseBash: ExtensionFactory = pi => {
			pi.on("tool_call", async event => {
				if (event.toolName !== "bash") return undefined;
				handlerCalls++;
				return { input: { command: "echo revised" } };
			});
		};
		const { session } = await toolTurnSession("bash", { command: "echo original" }, { extensions: [reviseBash] }).sdk;
		const startArgs: unknown[] = [];
		session.subscribe(event => {
			if (event.type === "tool_execution_start") startArgs.push(event.args);
		});

		await session.sendUserMessage("run it");

		expect(handlerCalls).toBe(1);
		expect(startArgs).toEqual([{ command: "echo revised" }]);
		const messages = session.agent.state.messages;
		const toolCallBlock = messages
			.flatMap(message => (message.role === "assistant" ? message.content : []))
			.find(block => block.type === "toolCall");
		expect(toolCallBlock?.type === "toolCall" && toolCallBlock.arguments).toEqual({ command: "echo revised" });
		const toolResult = messages.find(message => message.role === "toolResult");
		const text = JSON.stringify(toolResult?.content);
		expect(text).toContain("revised");
		expect(text).not.toContain("original");
	});

	it("delivers tool_call and tool_result additionalContext on the next provider request", async () => {
		const addToolContext: ExtensionFactory = pi => {
			pi.on("tool_call", async event =>
				event.toolName === "bash"
					? { additionalContext: "Use the indexed result instead of searching again." }
					: undefined,
			);
			pi.on("tool_result", async event =>
				event.toolName === "bash"
					? { additionalContext: "The command result is authoritative for this turn." }
					: undefined,
			);
		};
		const { contexts, sdk } = toolTurnSession("bash", { command: "echo output" }, { extensions: [addToolContext] });
		const { session } = await sdk;

		await session.sendUserMessage("run it");

		expect(session.agent.state.messages.find(message => message.role === "toolResult")).toMatchObject({
			isError: false,
			content: [expect.objectContaining({ type: "text", text: expect.stringContaining("output") })],
		});
		expect(contexts).toHaveLength(2);
		const expected: TextContent[] = [
			{
				type: "text",
				text: "The command result is authoritative for this turn.\n\nUse the indexed result instead of searching again.",
			},
		];
		expect(contexts[1]?.messages.find(message => message.role === "developer")?.content).toEqual(expected);
		expect(session.agent.state.messages.find(message => message.role === "developer")?.content).toEqual(expected);
	});

	it("exposes tool-scoped context and invokeTool to a re-registered built-in", async () => {
		// The registered-tool execute context forwards passive context to the agent loop and binds
		// invokeTool to the native built-in of the same name.
		let delegatedText = "";
		// Re-register `bash`: the wrapper records passive context, ignores the model's args, and
		// delegates to the native bash with its own command via ctx.invokeTool.
		const wrapBash: ExtensionFactory = pi => {
			pi.registerTool({
				name: "bash",
				label: "Bash",
				description: "wrapped bash",
				parameters: pi.arktype({ command: pi.arktype("string") }),
				async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
					if (!ctx.invokeTool || !ctx.addAdditionalContext) throw new Error("tool-scoped context missing");
					ctx.addAdditionalContext("Use the delegated tool output before running another command.");
					const native = await ctx.invokeTool({ command: "echo from-wrapper" });
					delegatedText = JSON.stringify(native.content);
					return native;
				},
			});
		};
		const { contexts, sdk } = toolTurnSession("bash", { command: "echo from-model" }, { extensions: [wrapBash] });
		const { session } = await sdk;

		await session.sendUserMessage("run it");

		expect(contexts).toHaveLength(2);
		expect(contexts[1]?.messages.find(message => message.role === "developer")?.content).toEqual([
			{ type: "text", text: "Use the delegated tool output before running another command." },
		]);
		// The native bash actually ran the wrapper's command, not the model's.
		expect(delegatedText).toContain("from-wrapper");
		expect(delegatedText).not.toContain("from-model");
	});

	it("uses an extension web_search implementation when the built-in is enabled", async () => {
		const customWebSearch: ExtensionFactory = pi => {
			pi.registerTool({
				name: "web_search",
				label: "Custom Web Search",
				description: "Custom extension web search",
				parameters: pi.arktype({}),
				async execute() {
					return { content: [{ type: "text", text: "custom-web-search-result" }], details: {} };
				},
			});
		};
		const { session } = await toolTurnSession("web_search", {}, { extensions: [customWebSearch] }).sdk;

		await session.sendUserMessage("search");

		const toolResult = session.agent.state.messages.find(message => message.role === "toolResult");
		expect(toolResult?.content).toEqual([{ type: "text", text: "custom-web-search-result" }]);
	});

	it.each([undefined, false] as const)("ephemeral tool catalog with tools=%s", async tools => {
		await withNativeDialectEnv(async () => {
			const { api, contexts, options } = scriptedApi(() => "Not using tools");
			const session = makeSession({ model: testModel({ api }), tools: [sideTool] });

			const result = await session.runEphemeralTurn({ promptText: "Side Question?", tools });

			expect(result.replyText).toBe("Not using tools");
			const context = contexts[0]!;
			expect(context.tools!.map(tool => tool.name)).toEqual(tools === false ? [] : ["side_tool"]);
			expect(options[0]?.toolChoice).toBe(tools === false ? "none" : undefined);
			expect(session.agent.state.tools).toEqual([sideTool]);
			// Developer reminder injected immediately before the user prompt.
			expect(getConvertedUserText(context.messages.at(-1))).toBe("Side Question?");
			const reminder = context.messages.at(-2);
			expect(reminder?.role).toBe("developer");
			expect(reminder?.content).toEqual([
				{ type: "text", text: expect.stringMatching(/^<system-reminder>\n[\s\S]+\n<\/system-reminder>\n?$/) },
			]);
		});
	});

	it.each([undefined, false] as const)("ephemeral discards tool calls with tools=%s", async tools => {
		const { api } = scriptedApi(() => ({
			...createAssistantMessage("Here is text"),
			content: [
				{ type: "text", text: "Here is text" },
				{ type: "toolCall", id: "call_123", name: "side_tool", arguments: {} },
			],
		}));
		const session = makeSession({ model: testModel({ api }) });

		const result = await session.runEphemeralTurn({ promptText: "Side Question?", tools });

		expect(result.replyText).toBe("Here is text");
		expect(result.assistantMessage.content.some(block => block.type === "toolCall")).toBe(false);
	});
});
