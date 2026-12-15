import { Agent, type AgentMessage, type AgentOptions, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./agent-session-setup";

let temp: TempDir | undefined;
const cleanups: Array<() => unknown> = [];

/** Lazily created temp dir shared by every harness until {@link disposeTestSessions}. */
export function harnessDir(): TempDir {
	temp ??= TempDir.createSync("pi-t-agent-session-7-");
	return temp;
}

/** Run `fn` during the next {@link disposeTestSessions}, before the temp dir goes away. */
export function onDispose(fn: () => unknown): void {
	cleanups.push(fn);
}

/** Dispose every harness session, close auth stores, and remove the shared temp dir. Call from `afterEach`. */
export async function disposeTestSessions(): Promise<void> {
	for (const fn of cleanups.splice(0).reverse()) await fn();
	await temp?.remove();
	temp = undefined;
}

/** Bundled Anthropic Sonnet 4.5, the default model for harness sessions. */
export function sonnet(): Model {
	return getBundledModel("anthropic", "claude-sonnet-4-5")!;
}

/** In-memory auth with a runtime key for `provider`, plus a registry reading a temp `models.yml`. */
export function createTestRegistry(provider = "anthropic"): { authStorage: AuthStorage; modelRegistry: ModelRegistry } {
	const authStorage = createInMemoryAuthStorage();
	onDispose(() => authStorage.close());
	authStorage.keys.setRuntime(provider, "test-key");
	return { authStorage, modelRegistry: new ModelRegistry(authStorage, harnessDir().join("models.yml")) };
}

export interface TestSessionOptions {
	/** Scripted responses for a mock stream; ignored when `agent.streamFn` is given. */
	responses?: MockModelOptions["responses"];
	mock?: MockModelOptions;
	model?: Model;
	tools?: AgentTool[];
	messages?: AgentMessage[];
	/** Settings overrides; defaults to compaction and retry disabled. */
	settings?: Settings | Record<string, unknown>;
	/** Defaults to `SessionManager.inMemory()`; `"persisted"` creates one under the harness dir. Seeds `messages`. */
	sessionManager?: SessionManager | "persisted";
	agent?: Omit<AgentOptions, "initialState">;
	/** Runs on the agent once it is built, before the session wraps it: an embedder's agent may arrive with queued messages. */
	prepareAgent?: (agent: Agent) => void;
	config?: Partial<AgentSessionConfig>;
	/** Reuse an existing auth/registry pair instead of creating one. */
	registry?: { authStorage: AuthStorage; modelRegistry: ModelRegistry };
}

export interface TestSession {
	session: AgentSession;
	agent: Agent;
	mock: MockModel;
	sessionManager: SessionManager;
	authStorage: AuthStorage;
	modelRegistry: ModelRegistry;
	settings: Settings;
}

/** Build an AgentSession over a mock stream; it is disposed by {@link disposeTestSessions}. */
export function createTestSession(options: TestSessionOptions = {}): TestSession {
	const model = options.model ?? sonnet();
	const mock = createMockModel({ responses: options.responses, ...options.mock });
	const sessionManager = resolveSessionManager(options.sessionManager);
	const messages = options.messages ?? sessionManager.buildSessionContext().messages;
	const agent = new Agent({
		getApiKey: () => "test-key",
		streamFn: mock.stream,
		...options.agent,
		initialState: { model, systemPrompt: ["Test"], tools: options.tools ?? [], messages },
	});
	options.prepareAgent?.(agent);
	const { authStorage, modelRegistry } = options.registry ?? createTestRegistry(model.provider);
	const settings =
		options.settings instanceof Settings
			? options.settings
			: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, ...options.settings });
	const session = new AgentSession({ agent, sessionManager, settings, modelRegistry, ...options.config });
	onDispose(() => session.dispose());
	return { session, agent, mock, sessionManager, authStorage, modelRegistry, settings };
}

function resolveSessionManager(manager: TestSessionOptions["sessionManager"]): SessionManager {
	if (manager === "persisted") return SessionManager.create(harnessDir().path(), harnessDir().join("sessions"));
	return manager ?? SessionManager.inMemory();
}

/** {@link createTestSession} with a real ExtensionRunner over one inline extension. */
export async function createExtensionSession(
	factory: ExtensionFactory,
	options: TestSessionOptions = {},
): Promise<TestSession> {
	const sessionManager = resolveSessionManager(options.sessionManager);
	const registry = options.registry ?? createTestRegistry(options.model?.provider);
	const runtime = new ExtensionRuntime();
	const cwd = sessionManager.getCwd();
	const extension = await loadExtensionFromFactory(factory, cwd, new EventBus(), runtime, "test-extension");
	const extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, registry.modelRegistry);
	return createTestSession({ ...options, sessionManager, registry, config: { extensionRunner, ...options.config } });
}

export interface ParkedCompactionSession extends TestSession {
	/** Resolves once a foreground `compact()` reaches its `session_before_compact` hook. */
	parked: Promise<void>;
	/** Lets the hook return a summary, so the parked compaction can commit. */
	release(): void;
}

/**
 * {@link createExtensionSession} over a branch with something to compact, whose `compact()` parks in its
 * `session_before_compact` hook until `release()`: a foreground compaction held open with the agent detached.
 */
export async function createParkedCompactionSession(
	options: TestSessionOptions = {},
): Promise<ParkedCompactionSession> {
	const parked = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	onDispose(() => gate.resolve());
	const sessionManager = SessionManager.inMemory();
	sessionManager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
	const answer = createAssistantMessage("first answer");
	sessionManager.appendMessage({ ...answer, usage: { ...answer.usage, input: 1_000, totalTokens: 1_000 } });
	sessionManager.appendMessage({ role: "user", content: "second turn", timestamp: Date.now() });
	const session = await createExtensionSession(
		pi => {
			pi.on("session_before_compact", async event => {
				parked.resolve();
				await gate.promise;
				const { firstKeptEntryId, tokensBefore } = event.preparation;
				return {
					compaction: {
						summary: "compacted",
						shortSummary: undefined,
						firstKeptEntryId,
						tokensBefore,
						details: {},
					},
				};
			});
		},
		{ ...options, sessionManager, settings: { "compaction.keepRecentTokens": 1, ...options.settings } },
	);
	return { ...session, parked: parked.promise, release: () => gate.resolve() };
}

/** Hold every `getApiKey` call (prompt setup) until `release()`; `reached` resolves on the first call. */
export function holdApiKey(registry: ModelRegistry): { reached: Promise<void>; release: () => void } {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const getApiKey = registry.getApiKey.bind(registry);
	registry.getApiKey = async (...args) => {
		reached.resolve();
		await gate.promise;
		return getApiKey(...args);
	};
	onDispose(() => gate.resolve());
	return { reached: reached.promise, release: () => gate.resolve() };
}

export interface TodoTestSession extends TestSession {
	/** `attempt` of every `todo_reminder` event, in order. */
	reminders: number[];
}

/** Session with an active, registered `todo` tool, stop-time reminders on (max 3), and `tasks` pending in one phase. */
export function createTodoSession(tasks: string[]): TodoTestSession {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"todo.enabled": true,
		"todo.reminders": true,
		"todo.remindersMax": 3,
	});
	const todo = new TodoTool({
		cwd: harnessDir().path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
	}) as unknown as AgentTool;
	const harness = createTestSession({ settings, tools: [todo], config: { toolRegistry: new Map([["todo", todo]]) } });
	const reminders: number[] = [];
	harness.session.subscribe(event => {
		if (event.type === "todo_reminder") reminders.push(event.attempt);
	});
	harness.session.setTodoPhases([{ name: "Work", tasks: tasks.map(content => ({ content, status: "pending" })) }]);
	return { ...harness, reminders };
}

/** Emit a text-only assistant stop: `message_end`, then `agent_end`. */
export function emitTextStop(session: AgentSession, text = "paused at your instruction"): void {
	const message = createAssistantMessage(text);
	session.agent.emitExternalEvent({ type: "message_end", message });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
}

/** Emit a production-shaped tool round trip: an assistant `toolCall` turn, then its `toolResult`. */
export function emitToolRoundTrip(
	session: AgentSession,
	toolName: string,
	result: { isError?: boolean; details?: unknown } = {},
): void {
	const toolCallId = `call_${toolName}_${Bun.randomUUIDv7()}`;
	session.agent.emitExternalEvent({
		type: "message_end",
		message: {
			...createAssistantMessage(""),
			content: [{ type: "toolCall", id: toolCallId, name: toolName, arguments: {} }],
			stopReason: "toolUse",
		},
	});
	session.agent.emitExternalEvent({
		type: "message_end",
		message: {
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text: "ok" }],
			details: result.details,
			isError: result.isError ?? false,
			timestamp: Date.now(),
		},
	});
}
