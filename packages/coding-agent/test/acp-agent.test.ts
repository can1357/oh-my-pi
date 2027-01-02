import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, AgentBusyError, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import { Database } from "bun:sqlite";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import type { Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { type ResolvedModelRoleValue, resolveModelRoleValue } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { ExtensionAskDialogResult, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { ExtensionRuntime, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { buildSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import * as oauthFlowModule from "@oh-my-pi/pi-coding-agent/mcp/oauth-flow";
import * as statsDashboard from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/stats-dashboard";
import {
	ACP_BOOTSTRAP_RACE_GUARD_MS,
	AcpAgent,
	createAcpExtensionUiContext,
} from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { createAcpConnection } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-mode";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import { sumSubagentTreeCost } from "@oh-my-pi/pi-coding-agent/modes/agent-hub-runtime";
import type { AgentTreeSpend } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/agent-hub-projection";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import type {
	AgentSession,
	AgentSessionEvent,
	UsageFallbackConfirmation,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentSession as LiveAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	type CustomMessage,
	type HookMessage,
	SILENT_ABORT_MARKER,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { getAgentDir, getConfigRootDir, setAgentDir } from "@oh-my-pi/pi-utils";
import type {
	AgentSideConnection,
	ClientCapabilities,
	CreateElicitationRequest,
	CreateElicitationResponse,
	InitializeRequest,
	RequestPermissionRequest,
	SessionNotification,
	Validator,
} from "@oh-my-pi/pi-utils/acp";
import {
	ClientSideConnection,
	ndJsonStream,
	RequestError,
	zForkSessionResponse,
	zLoadSessionResponse,
	zNewSessionResponse,
	zPromptResponse,
	zSessionNotification,
} from "@oh-my-pi/pi-utils/acp";
import { TOOL_NAME as DELAYED_MCP_TOOL_NAME } from "./fixtures/delayed-tool-mcp";
import { createTestSession, disposeTestSessions, harnessDir } from "./helpers/t-agent-session-7";

import { cfgMcpAcpServers, cfgMcpStartupTimeoutMs } from "@oh-my-pi/pi-coding-agent/mcp/settings";
import { cfgPlanAutosave, cfgPlanAutosaveDir, cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";

/** Validates an ACP wire payload against the in-house protocol schemas. */
function expectAcpStructure(schema: Validator<unknown>, value: unknown): void {
	const result = schema.safeParse(value);
	expect(result.success, result.success ? undefined : JSON.stringify(result.error.issues, null, 2)).toBe(true);
}

function expectAcpNotifications(updates: SessionNotification[]): void {
	for (const update of updates) expectAcpStructure(zSessionNotification, update);
}

function testModel(id: string, name: string, api: string, provider: string): Model {
	return buildModel({
		id,
		name,
		api,
		provider,
		baseUrl: "https://example.invalid",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	} as ModelSpec);
}

const TEST_MODELS: Model[] = [
	testModel("claude-sonnet-4-20250514", "Claude Sonnet", "anthropic-messages", "anthropic"),
	testModel("gpt-5.4", "GPT-5.4", "openai-responses", "openai"),
];
const MODEL_A = `${TEST_MODELS[0]!.provider}/${TEST_MODELS[0]!.id}`;
const MODEL_B = `${TEST_MODELS[1]!.provider}/${TEST_MODELS[1]!.id}`;

function makeAssistantMessage(text: string, thinking?: string) {
	const content: Array<{ type: "text"; text: string } | { type: "thinking"; thinking: string }> = [
		{ type: "text", text },
	];
	if (thinking) content.push({ type: "thinking", thinking });
	return {
		role: "assistant" as const,
		content,
		api: "anthropic-messages" as const,
		provider: "anthropic" as const,
		model: TEST_MODELS[0]!.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 2,
			cacheWrite: 1,
			totalTokens: 18,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

function costing(total: number) {
	const message = makeAssistantMessage("spent");
	message.usage.cost = { input: 0, output: total, cacheRead: 0, cacheWrite: 0, total };
	return message;
}

const userMessage = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const toolResult = (toolCallId: string, toolName: string, text: string, details?: unknown) => ({
	role: "toolResult" as const,
	toolCallId,
	toolName,
	content: [{ type: "text" as const, text }],
	details,
	isError: false,
	timestamp: Date.now(),
});
const messageUpdate = (message: object, assistantMessageEvent: object) => ({
	type: "message_update",
	message,
	assistantMessageEvent,
});
const textDelta = (message: object, delta: string) => messageUpdate(message, { type: "text_delta", delta });

type QueuedText = { text: string; images: unknown[] };
type PlanProposalHandler = (title: string) => Promise<unknown> | unknown;
type StoredMessage = Message | CustomMessage | HookMessage;
type ElicitationReply =
	| CreateElicitationResponse
	| ((req: CreateElicitationRequest) => Promise<CreateElicitationResponse>);

class FakeAgentSession {
	sessionManager: SessionManager;
	sessionId: string;
	agent: { sessionId: string; waitForIdle: () => Promise<void> };
	model: Model | undefined;
	thinkingLevel: ConfiguredThinkingLevel | undefined;
	customCommands: unknown[] = [];
	extensionRunner: ExtensionRunner | undefined = undefined;
	isStreaming = false;
	queuedMessageCount = 0;
	systemPrompt = "system";
	disposed = false;
	fastMode = false;
	clientBridge: ClientBridge | undefined;
	forcedToolChoice: string | undefined;
	promptCalls: string[] = [];
	steerCalls: QueuedText[] = [];
	followUpCalls: QueuedText[] = [];
	joinActiveTurnCalls: Array<QueuedText & { queue: "steering" | "followUp" }> = [];
	customMessages: Array<{ customType: string; content: CustomMessage["content"]; details?: unknown }> = [];
	customMessageOptions: Array<{ streamingBehavior?: "steer" | "followUp"; queueChipText?: string } | undefined> = [];
	skillsSettings = { enableSkillCommands: true };
	skills: Array<{ name: string; description: string; filePath: string; baseDir: string; source: string }> = [];
	buildUserSkillPrompt = buildSkillPromptMessage;
	planModeState: PlanModeState | undefined;
	planProposalHandler: PlanProposalHandler | undefined;
	planReferencePath: string | undefined;
	waitForIdleCalls = 0;
	waitForIdleBlocker: (() => Promise<void>) | undefined;
	asyncJobDrain: (() => Promise<boolean>) | undefined;
	retryResult = false;
	retryCalls = 0;
	/** Backs `modelRegistry.authStorage` for `/mcp reauth` credential round-trips. */
	authStorage?: AuthStorage;
	#models: Model[];
	/** Models `modelRegistry.awaitBackgroundRefresh()` discovers, like a cold-start background refresh. */
	undiscoveredModels: Model[] = [];
	readonly #listeners = new Set<(event: AgentSessionEvent) => void>();
	readonly #sessionChangeCallbacks = new Set<() => void>();
	#subagentHydration: Promise<void> | undefined;

	constructor(cwd: string, models: Model[] = TEST_MODELS) {
		this.#models = models;
		this.sessionManager = SessionManager.create(cwd);
		this.sessionId = this.sessionManager.getSessionId();
		this.agent = { sessionId: this.sessionId, waitForIdle: () => this.waitForIdle() };
		this.model = models[0];
	}

	get settings(): Settings {
		return Settings.instance;
	}

	get sessionName(): string | undefined {
		return this.sessionManager.getSessionName();
	}

	get modelRegistry(): {
		getApiKey: (model: Model) => Promise<string>;
		awaitBackgroundRefresh: () => Promise<void>;
		getAvailable: () => Model[];
		authStorage?: AuthStorage;
	} {
		return {
			getApiKey: async () => "test-key",
			awaitBackgroundRefresh: async () => {
				this.#models = [...this.#models, ...this.undiscoveredModels.splice(0)];
			},
			getAvailable: () => this.#models,
			...(this.authStorage ? { authStorage: this.authStorage } : {}),
		};
	}

	emit(...events: object[]): void {
		for (const event of events) for (const listener of this.#listeners) listener(event as AgentSessionEvent);
	}

	/** Streams `events`, persists `message`, then ends the run with it. */
	finishTurn(message: object = makeAssistantMessage("pong"), events: object[] = [textDelta(message, "pong")]): void {
		this.emit(...events);
		this.sessionManager.appendMessage(message as StoredMessage);
		this.emit({ type: "agent_end", messages: [message] });
	}

	subscribe(listener: (event: AgentSessionEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async prompt(text: string): Promise<boolean> {
		this.promptCalls.push(text);
		this.isStreaming = true;
		this.sessionManager.appendMessage(userMessage(text));
		this.finishTurn();
		this.isStreaming = false;
		return true;
	}

	async promptCustomMessage(
		message: { customType: string; content: CustomMessage["content"]; details?: unknown },
		options?: { streamingBehavior?: "steer" | "followUp"; queueChipText?: string },
	): Promise<void> {
		this.customMessages.push(message);
		this.customMessageOptions.push(options);
		this.isStreaming = true;
		const reply = makeAssistantMessage("skill pong");
		this.finishTurn(reply, [textDelta(reply, "skill pong")]);
		this.isStreaming = false;
	}

	async steer(text: string, images?: unknown[]): Promise<void> {
		this.steerCalls.push({ text, images: images ?? [] });
	}

	async followUp(text: string, images?: unknown[]): Promise<void> {
		this.followUpCalls.push({ text, images: images ?? [] });
	}

	async joinActiveTurn(
		text: string,
		images?: unknown[],
		options?: { queue?: "steering" | "followUp" },
	): Promise<boolean> {
		const queue = options?.queue ?? "steering";
		this.joinActiveTurnCalls.push({ text, images: images ?? [], queue });
		if (!this.isStreaming) return false;
		await (queue === "followUp" ? this.followUp(text, images) : this.steer(text, images));
		return true;
	}

	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.thinkingLevel;
	}

	resolveRoleModelWithThinking(role: string): ResolvedModelRoleValue {
		return resolveModelRoleValue(this.settings.getModelRole(role), this.#models);
	}

	setThinkingLevel(level: ConfiguredThinkingLevel | undefined): void {
		if (this.thinkingLevel === level) return;
		this.thinkingLevel = level;
		this.emit({ type: "thinking_level_changed", thinkingLevel: level });
	}

	async setModel(model: Model): Promise<void> {
		const changing = this.model?.provider !== model.provider || this.model?.id !== model.id;
		this.model = model;
		if (changing) this.emit({ type: "model_changed" });
	}

	async setModelTemporary(model: Model, thinkingLevel?: ConfiguredThinkingLevel): Promise<void> {
		await this.setModel(model);
		if (thinkingLevel !== undefined) this.setThinkingLevel(thinkingLevel);
	}

	async retry(): Promise<boolean> {
		this.retryCalls++;
		return this.retryResult;
	}

	async waitForIdle(): Promise<void> {
		this.waitForIdleCalls++;
		await this.waitForIdleBlocker?.();
	}

	async drainAsyncJobDeliveriesForAcp(): Promise<boolean> {
		return (await this.asyncJobDrain?.()) ?? false;
	}

	async abort(_options?: { reason?: string }): Promise<void> {
		this.isStreaming = false;
	}

	async refreshMCPTools(_tools: unknown[]): Promise<void> {}

	hydratePersistedSubagents(): Promise<void> {
		const rootSessionFile = this.sessionManager.getSessionFile();
		if (!rootSessionFile || !this.sessionManager.isSessionOnDisk()) return Promise.resolve();
		this.#subagentHydration ??= registerPersistedSubagents(AgentRegistry.global(), rootSessionFile);
		return this.#subagentHydration;
	}

	getSubagentTreeSpend(): AgentTreeSpend {
		return sumSubagentTreeCost({
			refs: AgentRegistry.global().list(),
			rootSessionFile: this.sessionManager.getSessionFile(),
			sessionCosts: new WeakMap(),
		});
	}

	registerSessionChangeCallback(callback: () => void): () => void {
		this.#sessionChangeCallbacks.add(callback);
		return () => this.#sessionChangeCallbacks.delete(callback);
	}

	#adoptDurableSession(): void {
		const previous = this.sessionId;
		this.sessionId = this.sessionManager.getSessionId();
		this.agent.sessionId = this.sessionId;
		if (this.sessionId !== previous) for (const callback of this.#sessionChangeCallbacks) callback();
	}

	async switchSession(sessionPath: string): Promise<boolean> {
		await this.sessionManager.setSessionFile(sessionPath);
		this.#adoptDurableSession();
		return true;
	}

	async newSession(): Promise<boolean> {
		await this.sessionManager.newSession();
		this.#adoptDurableSession();
		return true;
	}

	async fork(): Promise<boolean> {
		await this.sessionManager.flush();
		if (!(await this.sessionManager.fork())) return false;
		this.sessionId = this.sessionManager.getSessionId();
		this.agent.sessionId = this.sessionId;
		return true;
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.sessionManager.close();
	}

	getAvailableModels = (): Model[] => this.#models;
	getAvailableThinkingLevels = (): ReadonlyArray<string> => ["low", "medium", "high"];
	getAvailableEffortSelectors = (): ReadonlyArray<string> => ["off", "auto", ...this.getAvailableThinkingLevels()];
	getContextUsage = (): unknown => undefined;
	getActiveToolNames = (): string[] => [];
	getAllToolNames = (): string[] => [];
	getToolByName = (_name: string): undefined => undefined;
	getEvalPreludes = (): [] => [];
	isFastModeEnabled = (): boolean => this.fastMode;
	isUltrafastModeEnabled = (): boolean => false;
	isSlowModeEnabled = (): boolean => false;
	getPlanModeState = (): PlanModeState | undefined => this.planModeState;
	getGoalModeState = (): undefined => undefined;
	branch = async (_entryId: string) => ({ cancelled: false });
	navigateTree = async (_targetId: string) => ({ cancelled: false });
	subscribeCommandMetadataChanged = (_listener: () => void) => () => {};
	setPlanModeState(state: PlanModeState | undefined): void {
		this.planModeState = state;
	}
	setPlanProposalHandler(handler: PlanProposalHandler | null): void {
		this.planProposalHandler = handler ?? undefined;
	}
	setPlanReferencePath(planPath: string): void {
		this.planReferencePath = planPath;
	}
	setClientBridge(bridge: ClientBridge): void {
		this.clientBridge = bridge;
	}
	setForcedToolChoice(toolName: string): void {
		this.forcedToolChoice = toolName;
	}
	setUsageFallbackConfirmer(_confirmer: ((confirmation: UsageFallbackConfirmation) => Promise<boolean>) | undefined) {}
	setSlashCommands(_commands: unknown[]): void {}
	isSpotlightCompactionAvailable(): boolean {
		return false;
	}
	setActiveToolsByName(_toolNames: string[]): void {}
	setMcpServerInstructionsSource(_source: unknown): void {}
	setHostMcpManager(_manager: unknown): void {}
	async refreshSkillsAndCommands(): Promise<void> {}
	readonly effectiveExtensionRoots = undefined;
	reloadSources = LiveAgentSession.prototype.reloadSources;
	async reloadAll(reload: () => Promise<unknown>) {
		await reload();
		return { head: "unchanged", errors: [] };
	}
	async reload(): Promise<void> {}
	async sendCustomMessage(_message: string, _options?: unknown): Promise<void> {}
	async sendUserMessage(_content: string, _options?: unknown): Promise<void> {}
	async compact(_instructions?: string, _options?: unknown): Promise<void> {}
}

/** Replaces `prompt` with one that runs `turn` synchronously inside a streaming window. */
function scriptPrompt(session: FakeAgentSession, turn: () => void, handled = true): void {
	session.prompt = async text => {
		session.promptCalls.push(text);
		session.isStreaming = true;
		turn();
		session.isStreaming = false;
		return handled;
	};
}

/** Parks each prompt until the returned release runs; release finishes the latest one. */
function holdPromptStreaming(session: FakeAgentSession): () => void {
	let finishPrompt = () => {};
	session.prompt = async text => {
		session.promptCalls.push(text);
		session.isStreaming = true;
		const blocker = Promise.withResolvers<void>();
		finishPrompt = blocker.resolve;
		await blocker.promise;
		session.finishTurn();
		session.isStreaming = false;
		return true;
	};
	return () => finishPrompt();
}

/** Makes `abort` park until released; `started` resolves once it is called. */
function blockAbort(session: FakeAgentSession): { started: Promise<void>; release: () => void } {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	session.abort = async () => {
		session.isStreaming = false;
		started.resolve();
		await release.promise;
	};
	return { started: started.promise, release: () => release.resolve() };
}

/** Whether `promise` settles before the next macrotask. */
function settlesThisTick(promise: Promise<unknown>): Promise<boolean> {
	return Promise.race([promise.then(() => true), Bun.sleep(0).then(() => false)]);
}

async function until(predicate: () => boolean, attempts = 20, delayMs = 0): Promise<void> {
	for (let i = 0; i < attempts && !predicate(); i++) await Bun.sleep(delayMs);
}

function rejection(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(error: unknown) => error,
	);
}

type SetToolUIContextSpy = (uiContext: ExtensionUIContext, hasUI: boolean) => void;

interface HarnessOptions {
	elicitationHandler?: (req: CreateElicitationRequest) => Promise<CreateElicitationResponse>;
	clientCapabilities?: ClientCapabilities;
	/** Runs before a notification is recorded, so a test can delay one delivery. */
	sessionUpdateHook?: (notification: SessionNotification) => Promise<void> | void;
	permissionHandler?: (request: RequestPermissionRequest) => void;
	/** Gives each session the factory creates a real extension runner with no extensions. */
	extensionRunners?: boolean;
	/** Exposed to each created session's `modelRegistry` for MCP credential round-trips. */
	authStorage?: AuthStorage;
	/** Models each created session only lists after its background model refresh. */
	undiscoveredModels?: Model[];
}

interface AgentHarness {
	agent: AcpAgent;
	updates: SessionNotification[];
	extNotifications: Array<{ method: string; params: Record<string, unknown> }>;
	abortController: AbortController;
	sessions: FakeAgentSession[];
	setToolUIContextSpies: SetToolUIContextSpy[];
	sessionFactoryOptions: Array<{ interactivePrompts?: boolean } | undefined>;
	cwdA: string;
	cwdB: string;
	findSession(sessionId: string): FakeAgentSession | undefined;
}

type SessionUpdate = SessionNotification["update"];
type UpdateOf<K extends SessionUpdate["sessionUpdate"]> = SessionUpdate & { sessionUpdate: K };

function updatesOf<K extends SessionUpdate["sessionUpdate"]>(
	harness: AgentHarness,
	kind: K,
	sessionId?: string,
	from = 0,
): UpdateOf<K>[] {
	return harness.updates
		.slice(from)
		.filter(n => (sessionId === undefined || n.sessionId === sessionId) && n.update.sessionUpdate === kind)
		.map(n => n.update as UpdateOf<K>);
}

function chunkTexts(harness: AgentHarness, sessionId?: string, from = 0): string[] {
	return updatesOf(harness, "agent_message_chunk", sessionId, from).flatMap(update =>
		update.content.type === "text" ? [update.content.text] : [],
	);
}

function configValue(holder: { configOptions?: ReadonlyArray<{ id: string }> | null }, id: string): unknown {
	return (holder.configOptions?.find(option => option.id === id) as { currentValue?: unknown } | undefined)
		?.currentValue;
}

function getChunkMessageId(update: SessionUpdate): string | undefined {
	const messageId = (update as { messageId?: string | null }).messageId;
	return typeof messageId === "string" && messageId.length > 0 ? messageId : undefined;
}

const cleanupRoots: string[] = [];
const harnesses: AgentHarness[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");

afterEach(async () => {
	vi.useRealTimers();
	// Aborting the connection starts the agent's dispose; await it, then the in-process MCP host:
	// a session's disconnect only releases its unit lease, and the host stops that unit's server
	// (and any era probe) in the background. Windows cannot delete a directory a live process uses as cwd.
	const closing = harnesses.splice(0);
	for (const harness of closing) harness.abortController.abort();
	await Promise.all(closing.map(harness => harness.agent.dispose()));
	await disposeLocalMcpHost();
	if (originalAgentDir) {
		setAgentDir(originalAgentDir);
	} else {
		setAgentDir(fallbackAgentDir);
		delete process.env.PI_CODING_AGENT_DIR;
	}
	resetSettingsForTest();
	// Renames index titles in the process-wide `<agentDir>/history.db`; Windows cannot delete it while open.
	closeSessionIndex();
	for (const root of cleanupRoots.splice(0)) await fs.promises.rm(root, { recursive: true, force: true });
});

async function createHarness(options: HarnessOptions = {}): Promise<AgentHarness> {
	const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-acp-test-"));
	cleanupRoots.push(root);
	const agentDir = path.join(root, "agent");
	const cwdA = path.join(root, "cwd-a");
	const cwdB = path.join(root, "cwd-b");
	for (const dir of [agentDir, cwdA, cwdB]) await fs.promises.mkdir(dir, { recursive: true });
	setAgentDir(agentDir);
	await Settings.init({ agentDir, inMemory: true });

	const updates: SessionNotification[] = [];
	const extNotifications: AgentHarness["extNotifications"] = [];
	const abortController = new AbortController();
	const sessions: FakeAgentSession[] = [];
	const setToolUIContextSpies: SetToolUIContextSpy[] = [];
	const sessionFactoryOptions: AgentHarness["sessionFactoryOptions"] = [];
	const connection = {
		sessionUpdate: async (notification: SessionNotification) => {
			// Only await when a hook is configured: `await undefined` would insert a
			// microtask before the push and perturb ordering-sensitive tests.
			if (options.sessionUpdateHook) await options.sessionUpdateHook(notification);
			updates.push(notification);
		},
		extNotification: async (method: string, params: Record<string, unknown>) => {
			extNotifications.push({ method, params });
		},
		requestPermissionWithCancel: (request: RequestPermissionRequest) => {
			options.permissionHandler?.(request);
			return { promise: Promise.resolve({ outcome: { outcome: "cancelled" } }), cancel: () => {} };
		},
		unstable_createElicitation: options.elicitationHandler,
		signal: abortController.signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;

	const initialSession = new FakeAgentSession(cwdA);
	sessions.push(initialSession);
	const factory = async (cwd: string, factoryOptions?: { interactivePrompts?: boolean }) => {
		const session = new FakeAgentSession(cwd);
		if (options.undiscoveredModels) session.undiscoveredModels = [...options.undiscoveredModels];
		if (options.authStorage) session.authStorage = options.authStorage;
		if (options.extensionRunners) {
			session.extensionRunner = new ExtensionRunner(
				[],
				new ExtensionRuntime(),
				cwd,
				session.sessionManager,
				{} as ModelRegistry,
			);
		}
		const setToolUIContext = vi.fn();
		sessions.push(session);
		setToolUIContextSpies.push(setToolUIContext);
		sessionFactoryOptions.push(factoryOptions);
		return { session: session as unknown as AgentSession, setToolUIContext };
	};

	const agent = new AcpAgent(connection, factory, initialSession as unknown as AgentSession);
	const clientCapabilities =
		options.clientCapabilities ?? (options.elicitationHandler ? { elicitation: { form: {} } } : undefined);
	if (clientCapabilities) {
		await agent.initialize({ protocolVersion: 1, clientCapabilities } as InitializeRequest);
	}

	const harness: AgentHarness = {
		agent,
		updates,
		extNotifications,
		abortController,
		sessions,
		setToolUIContextSpies,
		sessionFactoryOptions,
		cwdA,
		cwdB,
		findSession: sessionId => sessions.find(session => session.sessionId === sessionId),
	};
	harnesses.push(harness);
	return harness;
}

/** A harness plus one ACP session in `cwdA`; `configure` runs before `session/new`. */
async function openSession(options: HarnessOptions = {}, configure?: (harness: AgentHarness) => unknown) {
	const harness = await createHarness(options);
	await configure?.(harness);
	const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
	return { harness, created, sessionId: created.sessionId, session: harness.findSession(created.sessionId)! };
}

/** Fire `#scheduleBootstrapUpdates`'s guard without paying wall-clock time. */
async function advanceBootstrapGuard(): Promise<void> {
	vi.advanceTimersByTime(ACP_BOOTSTRAP_RACE_GUARD_MS);
	await Promise.resolve();
}

/** Opens a session under fake timers, by default with lifetime delivery already open. */
async function openWithFakeTimers(options: HarnessOptions = {}, openDelivery = true) {
	const opened = await openSession(options, () => vi.useFakeTimers());
	if (openDelivery) await advanceBootstrapGuard();
	return opened;
}

function loadSession(harness: AgentHarness, sessionId: string) {
	return harness.agent.loadSession({ sessionId, cwd: harness.cwdA, mcpServers: [] });
}

function promptText(harness: AgentHarness, sessionId: string, text: string) {
	return harness.agent.prompt({ sessionId, prompt: [{ type: "text", text }] });
}

async function storeSession(harness: AgentHarness, messages: StoredMessage[]): Promise<FakeAgentSession> {
	const stored = new FakeAgentSession(harness.cwdA);
	harness.sessions.push(stored);
	for (const message of messages) stored.sessionManager.appendMessage(message);
	await stored.sessionManager.ensureOnDisk();
	await stored.sessionManager.flush();
	return stored;
}

describe("ACP session titles", () => {
	afterEach(disposeTestSessions);

	it("renames an unloaded session without starting it and reports the stored title in session/list", async () => {
		const bootstrapTitle = Promise.withResolvers<UpdateOf<"session_info_update">>();
		const harness = await createHarness({
			sessionUpdateHook: ({ update }) => {
				if (update.sessionUpdate === "session_info_update" && update.title === "Check the parser") {
					bootstrapTitle.resolve(update);
				}
			},
		});
		const stored = await storeSession(harness, [userMessage("Check the parser."), makeAssistantMessage("Done.")]);
		await stored.dispose();
		const before = harness.sessionFactoryOptions.length;
		expect(
			await harness.agent.setSessionTitle({ sessionId: stored.sessionId, title: "  Check\n\tthe parser  " }),
		).toEqual({
			title: "Check the parser",
		});
		expect(harness.sessionFactoryOptions).toHaveLength(before);
		const listed = (await harness.agent.listSessions({})).sessions.find(
			session => session.sessionId === stored.sessionId,
		);
		expect(listed?.title).toBe("Check the parser");
		await loadSession(harness, stored.sessionId);
		expect(await bootstrapTitle.promise).toEqual({ sessionUpdate: "session_info_update", title: "Check the parser" });
		const manager = harness.sessions.at(-1)!.sessionManager;
		expect(manager.getSessionName()).toBe("Check the parser");
		expect(await manager.setSessionName("New generated title", "auto")).toBe(false);
	});

	describe("threads", () => {
		const say = (session: FakeAgentSession, text: string) => {
			session.sessionManager.appendMessage(userMessage(text));
			session.sessionManager.appendMessage(makeAssistantMessage("Done."));
		};
		const rows = async (harness: AgentHarness) =>
			(await harness.agent.listSessions({ cwd: harness.cwdA })).sessions.map(row => [row.sessionId, row.title]);

		it("lists, renames, forks and loads the conversation a thread went on in", async () => {
			const { harness, sessionId, session } = await openSession();
			say(session, "Before.");
			await session.sessionManager.setSessionName("Before the switch", "user");
			const original = session.sessionManager.getSessionFile()!;
			await session.newSession();
			await session.sessionManager.ensureOnDisk();
			// Nothing was said in the new session yet, so the thread keeps its row.
			expect(await rows(harness)).toEqual([[sessionId, "Before the switch"]]);

			await harness.agent.setSessionTitle({ sessionId, title: "Open rename" });
			expect(await session.sessionManager.setSessionName("Generated", "auto")).toBe(false);
			expect(await rows(harness)).toEqual([[sessionId, "Open rename"]]);
			say(session, "After.");
			const continued = session.sessionId;
			await harness.agent.closeSession({ sessionId });
			await harness.agent.setSessionTitle({ sessionId, title: "Closed rename" });
			expect(await rows(harness)).toEqual([[sessionId, "Closed rename"]]);
			expect(await Bun.file(original).text()).not.toContain("rename");

			const fork = await harness.agent.unstable_forkSession({ sessionId, cwd: harness.cwdA, mcpServers: [] });
			const forked = harness.sessions.at(-1)!;
			expect(JSON.stringify(forked.sessionManager.getEntries())).toContain("After.");
			await loadSession(harness, sessionId);
			expect(harness.sessions.at(-1)!.sessionId).toBe(continued);
			// The fork is a thread of its own, not the newest session of this one.
			expect((await rows(harness)).map(([id]) => id).sort()).toEqual([sessionId, fork.sessionId].sort());
		});

		it.each(["unsaved", "deleted"])("falls back to the previous conversation when the last one is %s", async last => {
			const { harness, sessionId, session } = await openSession();
			say(session, "First.");
			await session.newSession();
			say(session, "Second.");
			await session.sessionManager.setSessionName("Second", "user");
			const second = session.sessionId;
			await session.newSession();
			if (last === "deleted") say(session, "Third.");
			await session.sessionManager.flush();
			const third = session.sessionManager.getSessionFile()!;
			await harness.agent.closeSession({ sessionId });
			if (last === "deleted") await fs.promises.rm(third);
			expect(await rows(harness)).toEqual([[sessionId, "Second"]]);
			await loadSession(harness, sessionId);
			expect(harness.sessions.at(-1)!.sessionId).toBe(second);
		});

		it("lists a branched thread once", async () => {
			const { harness, sessionId, session } = await openSession();
			say(session, "Before.");
			await session.sessionManager.flush();
			const leaf = session.sessionManager.getEntries().at(-1)!.id;
			await session.switchSession(session.sessionManager.createBranchedSession(leaf)!);
			say(session, "Branched.");
			const branched = session.sessionId;
			expect(branched).not.toBe(sessionId);
			await harness.agent.closeSession({ sessionId });
			expect((await rows(harness)).map(([id]) => id)).toEqual([sessionId]);
			await loadSession(harness, sessionId);
			expect(harness.sessions.at(-1)!.sessionId).toBe(branched);
		});

		it("leaves both threads their own conversation when an extension switches one to the other", async () => {
			const { harness, sessionId, session } = await openSession();
			say(session, "Thread A.");
			await session.sessionManager.setSessionName("Thread A", "user");
			const other = await storeSession(harness, [userMessage("Thread B."), makeAssistantMessage("Done.")]);
			await other.sessionManager.setSessionName("Thread B", "user");
			const file = other.sessionManager.getSessionFile()!;
			await other.dispose();
			await session.switchSession(file);
			await harness.agent.closeSession({ sessionId });
			expect(Object.fromEntries(await rows(harness))).toEqual({
				[sessionId]: "Thread A",
				[other.sessionId]: "Thread B",
			});
			await loadSession(harness, sessionId);
			expect(harness.sessions.at(-1)!.sessionId).toBe(sessionId);
		});

		it("stays on its latest conversation when an earlier one is renamed elsewhere", async () => {
			const { harness, sessionId, session } = await openSession();
			say(session, "First.");
			await session.sessionManager.flush();
			const first = session.sessionManager.getSessionFile()!;
			await session.newSession();
			say(session, "Second.");
			await session.sessionManager.setSessionName("Second", "user");
			const second = session.sessionId;
			await harness.agent.closeSession({ sessionId });
			// As the terminal's resume picker does; this makes the first file the most recently modified.
			await Bun.sleep(5);
			await SessionManager.renameSessionTitle(first, "First renamed", { cwd: harness.cwdA });
			expect(await rows(harness)).toEqual([[sessionId, "Second"]]);
			await loadSession(harness, sessionId);
			expect(harness.sessions.at(-1)!.sessionId).toBe(second);
		});

		it("renames through the live writer when a load reached the same session by the thread's ID", async () => {
			const { harness, sessionId, session } = await openSession();
			say(session, "First.");
			await session.newSession();
			say(session, "Second.");
			const second = session.sessionId;
			await harness.agent.closeSession({ sessionId });
			const read = Promise.withResolvers<void>();
			const register = Promise.withResolvers<void>();
			const switchSession = FakeAgentSession.prototype.switchSession;
			const spy = spyOn(FakeAgentSession.prototype, "switchSession").mockImplementation(async function (
				this: FakeAgentSession,
				sessionPath,
			) {
				const switched = await switchSession.call(this, sessionPath);
				read.resolve();
				await register.promise;
				return switched;
			});
			const load = loadSession(harness, sessionId);
			const tasks: Promise<unknown>[] = [load];
			try {
				await Promise.race([read.promise, load]);
				const other = await storeSession(harness, [userMessage("Other."), makeAssistantMessage("Done.")]);
				await other.dispose();
				const rename = harness.agent.setSessionTitle({ sessionId: second, title: "By its own ID" });
				tasks.push(rename);
				// An unrelated rename started later finishes while this one waits for the load.
				await harness.agent.setSessionTitle({ sessionId: other.sessionId, title: "Other" });
				expect(await settlesThisTick(rename)).toBe(false);
			} finally {
				register.resolve();
				await Promise.all(tasks);
				spy.mockRestore();
			}
			const live = harness.sessions.at(-1)!;
			const opened = harness.sessions.findLast(candidate => candidate.sessionId === second) ?? live;
			expect(opened.sessionManager.getSessionName()).toBe("By its own ID");
			expect(await opened.sessionManager.setSessionName("Generated", "auto")).toBe(false);
		});

		it("follows a thread whose first session has a caller-supplied ID that sorts last", async () => {
			const harness = await createHarness();
			const sessionId = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
			const first = SessionManager.create(harness.cwdA);
			await first.newSession({ sessionId });
			first.appendMessage(userMessage("First."));
			first.appendMessage(makeAssistantMessage("Done."));
			await first.close();
			await Bun.sleep(5);
			await loadSession(harness, sessionId);
			const session = harness.sessions.at(-1)!;
			await session.newSession();
			say(session, "Second.");
			const second = session.sessionId;
			await harness.agent.closeSession({ sessionId });
			expect((await rows(harness)).map(([id]) => id)).toEqual([sessionId]);
			await loadSession(harness, sessionId);
			expect(harness.sessions.at(-1)!.sessionId).toBe(second);
		});

		it("keeps a session started while the thread is being opened in the thread", async () => {
			const { harness, sessionId, session } = await openSession();
			say(session, "Before.");
			await harness.agent.closeSession({ sessionId });
			// As when another process writes the file: opening it moves the conversation to a new one.
			const switchSession = FakeAgentSession.prototype.switchSession;
			const spy = spyOn(FakeAgentSession.prototype, "switchSession").mockImplementation(async function (
				this: FakeAgentSession,
				sessionPath,
			) {
				await switchSession.call(this, sessionPath);
				return await this.fork();
			});
			try {
				await loadSession(harness, sessionId);
			} finally {
				spy.mockRestore();
			}
			const moved = harness.sessions.at(-1)!;
			expect(moved.sessionId).not.toBe(sessionId);
			say(moved, "After.");
			await harness.agent.closeSession({ sessionId });
			expect((await rows(harness)).map(([id]) => id)).toEqual([sessionId]);
			await loadSession(harness, sessionId);
			expect(harness.sessions.at(-1)!.sessionId).toBe(moved.sessionId);
		});

		it("ignores a recorded move to a session older than the thread", async () => {
			const harness = await createHarness();
			const older = await storeSession(harness, [userMessage("Older."), makeAssistantMessage("Done.")]);
			const thread = await storeSession(harness, [userMessage("Thread."), makeAssistantMessage("Done.")]);
			await older.dispose();
			await thread.dispose();
			await Bun.write(
				path.join(getAgentDir(), "acp-session-handles.json"),
				JSON.stringify({ [thread.sessionId]: older.sessionId }),
			);
			expect((await rows(harness)).map(([id]) => id).sort()).toEqual([older.sessionId, thread.sessionId].sort());
		});

		it("still follows a thread recorded in acp-session-handles.json", async () => {
			const harness = await createHarness();
			const original = await storeSession(harness, [userMessage("Before."), makeAssistantMessage("Done.")]);
			const continued = await storeSession(harness, [userMessage("After."), makeAssistantMessage("Done.")]);
			await original.dispose();
			await continued.dispose();
			const { sessionId } = original;
			await Bun.write(
				path.join(getAgentDir(), "acp-session-handles.json"),
				JSON.stringify({ [sessionId]: continued.sessionId }),
			);
			expect((await rows(harness)).map(([id]) => id)).toEqual([sessionId]);
			await loadSession(harness, sessionId);
			expect(harness.sessions.at(-1)!.sessionId).toBe(continued.sessionId);
		});

		it("opens the conversation being closed, not an older one, when a load overlaps the close", async () => {
			const { harness, sessionId, session } = await openSession();
			say(session, "First.");
			await session.newSession();
			say(session, "Second.");
			const second = session.sessionId;
			const closing = Promise.withResolvers<void>();
			const dispose = session.dispose.bind(session);
			const spy = spyOn(session, "dispose").mockImplementation(async () => {
				await closing.promise;
				await dispose();
			});
			const close = harness.agent.closeSession({ sessionId });
			const load = loadSession(harness, sessionId);
			try {
				expect(await settlesThisTick(load)).toBe(false);
			} finally {
				closing.resolve();
				await Promise.all([close, load]);
				spy.mockRestore();
			}
			expect(harness.sessions.at(-1)!.sessionId).toBe(second);
		});
	});

	it("names the unknown session in the error of every method that opens a stored one", async () => {
		const harness = await createHarness();
		const error = { code: -32002, data: { sessionId: "missing" } };
		const target = { sessionId: "missing", cwd: harness.cwdA, mcpServers: [] };
		await expect(harness.agent.setSessionTitle({ sessionId: "missing", title: "T" })).rejects.toMatchObject(error);
		await expect(harness.agent.loadSession(target)).rejects.toMatchObject(error);
		await expect(harness.agent.unstable_forkSession(target)).rejects.toMatchObject(error);
	});

	it("clears a sent title when the session turns unnamed right after a reload", async () => {
		const { harness, sessionId, session } = await openSession();
		await harness.agent.setSessionTitle({ sessionId, title: "Named" });
		await loadSession(harness, sessionId);
		// A switch before the bootstrap timer fires.
		await session.newSession();
		await Bun.sleep(ACP_BOOTSTRAP_RACE_GUARD_MS * 3);
		expect(updatesOf(harness, "session_info_update", sessionId).at(-1)).toEqual({
			sessionUpdate: "session_info_update",
			title: null,
		});
	});

	it("never clears the client's own title for an unnamed session, and resends a title on every load", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("Check the parser."), makeAssistantMessage("Done.")]);
		await stored.dispose();
		const { sessionId } = stored;
		const titlesAfterLoad = async () => {
			const before = harness.updates.length;
			await loadSession(harness, sessionId);
			await Bun.sleep(ACP_BOOTSTRAP_RACE_GUARD_MS * 3);
			return updatesOf(harness, "session_info_update", sessionId, before);
		};
		expect(await titlesAfterLoad()).toEqual([]);
		await harness.agent.setSessionTitle({ sessionId, title: "Named" });
		const named = { sessionUpdate: "session_info_update" as const, title: "Named" };
		expect(await titlesAfterLoad()).toEqual([named]);
		expect(await titlesAfterLoad()).toEqual([named]);

		// A switch to an unnamed session does clear the title this client was sent.
		const before = harness.updates.length;
		await harness.sessions.at(-1)!.newSession();
		expect(updatesOf(harness, "session_info_update", sessionId, before)).toEqual([
			{ sessionUpdate: "session_info_update", title: null },
		]);
	});

	it("renames through the live writer if session/load has read the journal", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("Check the parser."), makeAssistantMessage("Done.")]);
		const other = await storeSession(harness, []);
		const file = stored.sessionManager.getSessionFile();
		await stored.dispose();
		await other.dispose();
		const read = Promise.withResolvers<void>();
		const register = Promise.withResolvers<void>();
		const switchSession = FakeAgentSession.prototype.switchSession;
		const spy = spyOn(FakeAgentSession.prototype, "switchSession").mockImplementation(async function (
			this: FakeAgentSession,
			sessionPath,
		) {
			const switched = await switchSession.call(this, sessionPath);
			if (sessionPath === file) {
				read.resolve();
				await register.promise;
			}
			return switched;
		});
		const load = loadSession(harness, stored.sessionId);
		const tasks: Promise<unknown>[] = [load];
		try {
			await Promise.race([read.promise, load]);
			const rename = harness.agent.setSessionTitle({ sessionId: stored.sessionId, title: "Loaded parser session" });
			tasks.push(rename);
			// An unrelated journal can advance while this rename waits for registration.
			await harness.agent.setSessionTitle({ sessionId: other.sessionId, title: "Other session" });
			expect(await settlesThisTick(rename)).toBe(false);
			register.resolve();
			await load;
			expect(await rename).toEqual({ title: "Loaded parser session" });
			const live = harness.sessions.at(-1)!;
			expect(live.sessionManager.getSessionName()).toBe("Loaded parser session");
			expect(await live.sessionManager.setSessionName("Late generated title", "auto")).toBe(false);
		} finally {
			register.resolve();
			await Promise.allSettled(tasks);
			spy.mockRestore();
		}
	});

	it("session/resume reads the new title when the offline rename starts first", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("Check the parser."), makeAssistantMessage("Done.")]);
		const other = await storeSession(harness, []);
		const file = stored.sessionManager.getSessionFile();
		await stored.dispose();
		await other.dispose();
		const entered = Promise.withResolvers<void>();
		const write = Promise.withResolvers<void>();
		const renameSessionTitle = SessionManager.renameSessionTitle;
		const spy = spyOn(SessionManager, "renameSessionTitle").mockImplementation(
			async (sessionPath, title, options) => {
				if (sessionPath === file) {
					entered.resolve();
					await write.promise;
				}
				return renameSessionTitle(sessionPath, title, options);
			},
		);
		const rename = harness.agent.setSessionTitle({ sessionId: stored.sessionId, title: "Saved parser session" });
		const tasks: Promise<unknown>[] = [rename];
		try {
			await Promise.race([entered.promise, rename]);
			const resume = harness.agent.resumeSession({ sessionId: stored.sessionId, cwd: harness.cwdA, mcpServers: [] });
			tasks.push(resume);
			await loadSession(harness, other.sessionId);
			expect(await settlesThisTick(resume)).toBe(false);
			write.resolve();
			await Promise.all([rename, resume]);
			expect(
				harness.sessions
					.findLast(session => session.sessionId === stored.sessionId)
					?.sessionManager.getSessionName(),
			).toBe("Saved parser session");
		} finally {
			write.resolve();
			await Promise.allSettled(tasks);
			spy.mockRestore();
		}
	});

	it.each([
		{ name: "publishes a generated title once after the prompt returns", rename: false },
		{ name: "preserves the client title when an in-flight generated title returns", rename: true },
	])("$name", async ({ rename }) => {
		const { cwdA: cwd } = await createHarness();
		const titleStarted = Promise.withResolvers<void>();
		const titleReply = Promise.withResolvers<MockResponse>();
		const titleUpdate = Promise.withResolvers<void>();
		const generated = "🧪 FLAKY: Fix flaky park tests";
		const expected = rename ? "My park tests" : generated;
		const side = createMockModel({
			handler: () => {
				titleStarted.resolve();
				return titleReply.promise;
			},
		});
		const { session, sessionManager } = createTestSession({
			responses: [{ content: ["I found the flaky test."] }],
			sessionManager: SessionManager.create(cwd),
			settings: { "title.icons": "emoji" },
			config: { autoTitle: true, sideStreamFn: side.stream },
		});
		const fork = spyOn(session, "runEphemeralTurn");
		const titles: UpdateOf<"session_info_update">[] = [];
		const clientToAgent = new TransformStream<Uint8Array>();
		const agentToClient = new TransformStream<Uint8Array>();
		const client = new ClientSideConnection(
			() => ({
				requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
				sessionUpdate: async ({ update }) => {
					if (update.sessionUpdate === "session_info_update" && update.title) titles.push(update);
					if (update.sessionUpdate === "session_info_update" && update.title === expected) titleUpdate.resolve();
				},
			}),
			ndJsonStream(clientToAgent.writable, agentToClient.readable),
		);
		const server = createAcpConnection(
			ndJsonStream(agentToClient.writable, clientToAgent.readable),
			async () => session,
		);
		const previous = Bun.env.PI_NO_TITLE;
		delete Bun.env.PI_NO_TITLE;
		try {
			await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
			const { sessionId } = await client.newSession({ cwd, mcpServers: [] });
			const turn = client.prompt({ sessionId, prompt: [{ type: "text", text: "Fix the flaky park tests." }] });
			expect((await turn).stopReason).toBe("end_turn");
			await titleStarted.promise;

			if (rename) {
				await expect(client.setSessionTitle({ sessionId: "missing", title: "Title" })).rejects.toMatchObject({
					code: -32002,
				});
				await expect(client.setSessionTitle({ sessionId, title: " \r\n\t " })).rejects.toMatchObject({
					code: -32602,
				});
				await expect(client.setSessionTitle({ sessionId, title: "🧪".repeat(256) })).rejects.toMatchObject({
					code: -32602,
				});
				expect(await client.setSessionTitle({ sessionId, title: "  My\npark tests  " })).toEqual({
					title: expected,
				});
			}
			titleReply.resolve({
				content: ['<title nf="nf-md-flask" emoji="🧪" code="FLAKY">Fix flaky park tests</title>'],
			});
			await fork.mock.results[0]?.value;
			await titleUpdate.promise;
			// Let the bootstrap snapshot and any deferred title delivery finish before looking for duplicates.
			await Bun.sleep(ACP_BOOTSTRAP_RACE_GUARD_MS);
			expect(titles).toEqual([{ sessionUpdate: "session_info_update", title: expected }]);
			expect((await client.listSessions({})).sessions).toContainEqual(
				expect.objectContaining({ sessionId, title: expected }),
			);
			expect(sessionManager.getSessionName()).toBe(expected);
			await client.closeSession({ sessionId });
		} finally {
			if (previous === undefined) delete Bun.env.PI_NO_TITLE;
			else Bun.env.PI_NO_TITLE = previous;
			titleReply.resolve({ content: ["<title/>"] });
			fork.mockRestore();
			await clientToAgent.writable.close();
			await server.closed;
			await agentToClient.writable.close();
			await client.closed;
		}
	});
});

/** Stores `messages`, loads them over ACP and returns that session's replayed updates. */
async function replay(messages: StoredMessage[]): Promise<{ harness: AgentHarness; updates: SessionUpdate[] }> {
	const harness = await createHarness();
	const stored = await storeSession(harness, messages);
	const loaded = await loadSession(harness, stored.sessionId);
	expectAcpStructure(zLoadSessionResponse, loaded);
	const updates = harness.updates.filter(n => n.sessionId === stored.sessionId).map(n => n.update);
	return { harness, updates };
}

function toolUpdates(updates: SessionUpdate[], toolCallId: string) {
	return updates.filter(
		(update): update is UpdateOf<"tool_call"> | UpdateOf<"tool_call_update"> =>
			"toolCallId" in update && update.toolCallId === toolCallId,
	);
}

async function addSkill(harness: AgentHarness, session: FakeAgentSession, name: string, body: string) {
	const baseDir = path.join(harness.cwdA, ".skills", name);
	const filePath = path.join(baseDir, "SKILL.md");
	await fs.promises.mkdir(baseDir, { recursive: true });
	await fs.promises.writeFile(filePath, `---\ndescription: ${name} skill\n---\n${body}`);
	session.skills = [{ name, description: `${name} skill`, filePath, baseDir, source: "test" }];
	return baseDir;
}

type PlanResult = {
	content: Array<{ type: string; text: string }>;
	details: { planFilePath: string; title: string; planExists: boolean };
};
const PLAN_TEXT = "# Words Counter\n\nFile contents.";

/** A plan-mode session; `writePlan` writes through the same local:// resolver the handler reads. */
async function openPlanSession(options: HarnessOptions = {}, configure?: (harness: AgentHarness) => unknown) {
	const opened = await openSession(options, async harness => {
		cfgPlanEnabled.set(Settings.instance, true);
		await configure?.(harness);
	});
	await opened.harness.agent.setSessionMode({ sessionId: opened.sessionId, modeId: "plan" });
	const localOptions = {
		getArtifactsDir: () => opened.session.sessionManager.getArtifactsDir(),
		getSessionId: () => opened.session.sessionManager.getSessionId(),
	};
	cleanupRoots.push(resolveLocalUrlToPath("local://", localOptions));
	const resolveLocal = (name: string) => resolveLocalUrlToPath(`local://${name}`, localOptions);
	const writePlan = async (name: string) => {
		const planPath = resolveLocal(name);
		await Bun.write(planPath, PLAN_TEXT);
		return planPath;
	};
	return { ...opened, writePlan, resolveLocal };
}

const modeIds = (harness: AgentHarness, from = 0) =>
	updatesOf(harness, "current_mode_update", undefined, from).map(update => update.currentModeId);

describe("ACP agent", () => {
	it("reports only delivered tool starts during their owning turn", async () => {
		const release = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async notification => {
				if (notification.update.sessionUpdate === "tool_call" && notification.update.toolCallId === "failed") {
					throw new Error("delivery failed");
				}
				if (notification.update.sessionUpdate === "tool_call" && notification.update.toolCallId === "call-1") {
					started.resolve();
					await release.promise;
				}
			},
		});
		session.prompt = async () => {
			session.isStreaming = true;
			session.emit({
				type: "tool_execution_start",
				toolCallId: "call-1",
				toolName: "write",
				args: { path: "hello.txt" },
			});
			session.emit({
				type: "tool_execution_start",
				toolCallId: "failed",
				toolName: "write",
				args: { path: "failed.txt" },
			});
			session.emit({
				type: "tool_execution_start",
				toolCallId: "secret",
				toolName: "write",
				args: { path: "agent://peer" },
			});
			return true;
		};
		const prompt = promptText(harness, sessionId, "write");
		await started.promise;
		const check = session.clientBridge!.isToolCallPublished!;
		const delivered = Promise.resolve(check("call-1", "write"));
		expect(await settlesThisTick(delivered)).toBe(false);
		expect(await check("call-1", "bash")).toBe(false);
		expect(await check("secret", "write")).toBe(false);
		expect(await check("failed", "write")).toBe(false);
		release.resolve();
		expect(await delivered).toBe(true);
		session.isStreaming = false;
		session.finishTurn();
		await prompt;
		expect(await check("call-1", "write")).toBe(false);
	});

	it("expires published starts when a response-local ID is reused within a prompt", async () => {
		const endStarted = Promise.withResolvers<void>();
		const releaseEnd = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const id = "ollama:0:write";
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async notification => {
				if (notification.update.sessionUpdate === "tool_call_update" && notification.update.toolCallId === id) {
					endStarted.resolve();
					await releaseEnd.promise;
				}
			},
		});
		session.prompt = async () => {
			session.isStreaming = true;
			started.resolve();
			return true;
		};
		const prompt = promptText(harness, sessionId, "write twice");
		await started.promise;
		const check = session.clientBridge!.isToolCallPublished!;
		const start = (path: string) =>
			session.emit({ type: "tool_execution_start", toolCallId: id, toolName: "write", args: { path } });
		start("first.txt");
		expect(await check(id, "write")).toBe(true);
		session.emit({
			type: "tool_execution_end",
			toolCallId: id,
			toolName: "write",
			isError: false,
			result: { content: [], details: {} },
		});
		await endStarted.promise;
		expect(await check(id, "write")).toBe(false);
		start("another.txt");
		expect(await check(id, "write")).toBe(true);
		// A suppressed start must also replace any stale start, even without an intervening end.
		start("agent://peer");
		expect(await check(id, "write")).toBe(false);
		// A late delivery of the old end must not erase a newer published start.
		start("later.txt");
		expect(await check(id, "write")).toBe(true);
		releaseEnd.resolve();
		await Bun.sleep(0);
		expect(await check(id, "write")).toBe(true);
		session.isStreaming = false;
		session.finishTurn();
		await prompt;
	});

	it("keeps the ACP handle after the durable session changes", async () => {
		const elicitations: CreateElicitationRequest[] = [];
		const permissions: RequestPermissionRequest[] = [];
		const { harness, sessionId, session } = await openSession({
			extensionRunners: true,
			elicitationHandler: async request => {
				elicitations.push(request);
				return { action: "accept", content: { value: "Yes" } };
			},
			permissionHandler: request => permissions.push(request),
		});
		// Delegates to the real SessionManager, as extension ctx.newSession does, rolling the durable id in place.
		await session.newSession();
		expect(session.sessionId).not.toBe(sessionId);

		expect((await promptText(harness, sessionId, "ping")).stopReason).toBe("end_turn");
		expect(session.promptCalls).toContain("ping");
		expect(chunkTexts(harness).length).toBeGreaterThan(0);
		expect(harness.updates.every(update => update.sessionId === sessionId)).toBe(true);

		expect(await session.extensionRunner?.getUIContext().select("Continue?", ["Yes", "No"])).toBe("Yes");
		expect(elicitations.map(request => request.sessionId)).toEqual([sessionId]);
		await session.clientBridge?.requestPermission?.({ toolCallId: "call", toolName: "test", title: "Run tool" }, []);
		expect(permissions.map(request => request.sessionId)).toEqual([sessionId]);
		const continued = session.sessionId;

		// After the handle closes (as across an agent restart), loading it reopens the conversation that continued under it.
		await harness.agent.closeSession({ sessionId });
		await loadSession(harness, sessionId);
		expect(harness.sessions.at(-1)?.sessionId).toBe(continued);
	});

	it("keeps an unprompted session/new out of session/list and deletes it on close", async () => {
		const { harness, sessionId, session } = await openSession();
		const sessionFile = session.sessionManager.getSessionFile()!;
		expect(fs.existsSync(sessionFile)).toBe(true);

		const listed = await harness.agent.listSessions({ cwd: harness.cwdA });
		expect(listed.sessions.map(info => info.sessionId)).not.toContain(sessionId);

		await harness.agent.closeSession({ sessionId });
		expect(fs.existsSync(sessionFile)).toBe(false);
	});

	it("keeps an unprompted session/new loadable after the connection ends", async () => {
		const { harness, session } = await openSession();
		const sessionFile = session.sessionManager.getSessionFile()!;

		await harness.agent.dispose();
		expect(fs.existsSync(sessionFile)).toBe(true);
	});

	it("lists and keeps a session/new once it holds a conversation", async () => {
		const { harness, sessionId, session } = await openSession();
		session.sessionManager.appendMessage(userMessage("hi"));
		session.sessionManager.appendMessage(makeAssistantMessage("hello"));
		await session.sessionManager.flush();
		const sessionFile = session.sessionManager.getSessionFile()!;

		await harness.agent.closeSession({ sessionId });
		expect(fs.existsSync(sessionFile)).toBe(true);
		const listed = await harness.agent.listSessions({ cwd: harness.cwdA });
		expect(listed.sessions.map(info => info.sessionId)).toContain(sessionId);
	});

	it("supports multiple live ACP sessions with model and lifecycle handlers", async () => {
		const harness = await createHarness();
		const first = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
		const second = await harness.agent.newSession({ cwd: harness.cwdB, mcpServers: [] });
		expectAcpStructure(zNewSessionResponse, first);
		expectAcpStructure(zNewSessionResponse, second);
		const modelOption = first.configOptions?.find(opt => opt.id === "model") as {
			type: string;
			options?: Array<{ value: string }>;
		};
		expect(modelOption.type).toBe("select");
		expect(modelOption.options?.map(opt => opt.value)).toEqual(TEST_MODELS.map(m => `${m.provider}/${m.id}`));

		await harness.agent.setSessionConfigOption({ sessionId: first.sessionId, configId: "model", value: MODEL_B });
		await harness.agent.setSessionConfigOption({ sessionId: first.sessionId, configId: "thinking", value: "high" });
		expect(updatesOf(harness, "config_option_update", first.sessionId).length).toBeGreaterThanOrEqual(2);
		expectAcpNotifications(harness.updates);
		const firstSession = harness.findSession(first.sessionId)!;
		const secondSession = harness.findSession(second.sessionId)!;
		expect([firstSession.model?.id, firstSession.thinkingLevel]).toEqual([TEST_MODELS[1]!.id, "high"]);
		expect([secondSession.model?.id, secondSession.thinkingLevel]).toEqual([TEST_MODELS[0]!.id, undefined]);

		firstSession.sessionManager.appendMessage(userMessage("fork me"));
		await firstSession.sessionManager.flush();
		const forked = await harness.agent.unstable_forkSession({
			sessionId: first.sessionId,
			cwd: harness.cwdA,
			mcpServers: [],
		});
		expectAcpStructure(zForkSessionResponse, forked);
		expect(forked.sessionId).not.toBe(first.sessionId);
		expect(harness.findSession(forked.sessionId)?.sessionManager.buildSessionContext().messages).toContainEqual(
			expect.objectContaining({ role: "user", content: "fork me" }),
		);

		await harness.agent.closeSession({ sessionId: forked.sessionId });
		await expect(
			harness.agent.setSessionMode({ sessionId: forked.sessionId, modeId: "default" }),
		).rejects.toMatchObject({ code: -32002 });
	});

	it("switches plan mode through /plan like the mode selector", async () => {
		const { harness, sessionId, session } = await openSession({}, () => cfgPlanEnabled.set(Settings.instance, true));
		await promptText(harness, sessionId, "/plan on");
		expect(session.planModeState?.enabled).toBe(true);
		expect(modeIds(harness).at(-1)).toBe("plan");
		await promptText(harness, sessionId, "/plan off");
		expect(session.planModeState).toBeUndefined();
		expect(modeIds(harness).at(-1)).toBe("default");
	});

	it("advertises plan mode and emits schema-valid mode updates", async () => {
		const { harness, created, sessionId, session } = await openSession({}, () =>
			cfgPlanEnabled.set(Settings.instance, true),
		);
		expectAcpStructure(zNewSessionResponse, created);
		expect(created.modes?.availableModes.map(mode => mode.id)).toEqual(["default", "plan"]);
		const modeConfig = created.configOptions?.find(option => option.id === "mode") as {
			currentValue?: unknown;
			options?: Array<{ value: string }>;
		};
		expect(modeConfig.currentValue).toBe("default");
		expect(modeConfig.options?.map(option => option.value)).toEqual(["default", "plan"]);

		await harness.agent.setSessionMode({ sessionId, modeId: "plan" });
		expect(session.planModeState).toMatchObject({
			enabled: true,
			planFilePath: "local://PLAN.md",
			workflow: "parallel",
		});
		expectAcpNotifications(harness.updates);
		expect(modeIds(harness)).toContain("plan");
		expect(configValue(updatesOf(harness, "config_option_update", sessionId).at(-1)!, "mode")).toBe("plan");
		// #1869: plan mode wires a proposal handler so `propose` has an approval path; a missing plan file
		// errors without leaving plan mode.
		await expect(session.planProposalHandler!("demo")).rejects.toThrow(/Plan file not found/);
		expect(session.planModeState?.enabled).toBe(true);

		await harness.agent.setSessionMode({ sessionId, modeId: "default" });
		expect(session.planModeState).toBeUndefined();
		expect(session.planProposalHandler).toBeUndefined();
	});

	it("reports the configured plan model and restores the active model and effort on Default", async () => {
		const { harness, sessionId } = await openSession({}, () => {
			cfgPlanEnabled.set(Settings.instance, true);
			Settings.instance.setModelRole("plan", `${MODEL_B}:high`);
		});
		await harness.agent.setSessionConfigOption({ sessionId, configId: "thinking", value: "auto" });
		const entered = await harness.agent.setSessionConfigOption({ sessionId, configId: "mode", value: "plan" });
		expect([configValue(entered, "mode"), configValue(entered, "model"), configValue(entered, "thinking")]).toEqual([
			"plan",
			MODEL_B,
			"high",
		]);
		const planUpdate = updatesOf(harness, "config_option_update", sessionId).at(-1)!;
		expect([configValue(planUpdate, "model"), configValue(planUpdate, "thinking")]).toEqual([MODEL_B, "high"]);

		await harness.agent.setSessionMode({ sessionId, modeId: "plan" });
		await harness.agent.setSessionMode({ sessionId, modeId: "default" });
		const restored = updatesOf(harness, "config_option_update", sessionId).at(-1)!;
		expect([
			configValue(restored, "mode"),
			configValue(restored, "model"),
			configValue(restored, "thinking"),
		]).toEqual(["default", MODEL_A, "auto"]);
	});

	it("defers the plan model switch until the current ACP turn ends", async () => {
		const { harness, sessionId, session } = await openSession({}, () => {
			cfgPlanEnabled.set(Settings.instance, true);
			Settings.instance.setModelRole("plan", `${MODEL_B}:high`);
		});
		const idle = Promise.withResolvers<void>();
		session.waitForIdleBlocker = () => idle.promise;
		session.isStreaming = true;
		try {
			const entered = await harness.agent.setSessionConfigOption({ sessionId, configId: "mode", value: "plan" });
			expect([configValue(entered, "mode"), configValue(entered, "model")]).toEqual(["plan", MODEL_A]);
			session.isStreaming = false;
			const nextTurn = promptText(harness, sessionId, "Draft a plan");
			expect(await settlesThisTick(nextTurn)).toBe(false);
			idle.resolve();
			expect((await nextTurn).stopReason).toBe("end_turn");
		} finally {
			session.isStreaming = false;
			idle.resolve();
		}

		const applied = updatesOf(harness, "config_option_update", sessionId).at(-1)!;
		expect([configValue(applied, "model"), configValue(applied, "thinking")]).toEqual([MODEL_B, "high"]);
	});

	it("journals plan mode with the pre-plan selection and journals its exit", async () => {
		const { harness, sessionId, session } = await openSession({}, () => {
			cfgPlanEnabled.set(Settings.instance, true);
			Settings.instance.setModelRole("plan", `${MODEL_B}:high`);
		});
		session.thinkingLevel = ThinkingLevel.Low;
		await harness.agent.setSessionMode({ sessionId, modeId: "plan" });
		const entered = session.sessionManager.buildSessionContext();
		expect([entered.mode, entered.modeData]).toEqual([
			"plan",
			{ planFilePath: "local://PLAN.md", prePlanModelIdentity: MODEL_A, prePlanThinkingLevel: "low" },
		]);

		await harness.agent.setSessionMode({ sessionId, modeId: "default" });
		expect(session.sessionManager.buildSessionContext().mode).toBe("none");
	});

	it("reopens a session closed in plan mode on its pre-plan model and effort", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("plan this")]);
		// The fake reopens on TEST_MODELS[0]; the journal says the session was on MODEL_B before planning.
		stored.sessionManager.appendModeChange("plan", {
			planFilePath: "local://PLAN.md",
			prePlanModelIdentity: MODEL_B,
			prePlanThinkingLevel: "low",
		});
		await stored.sessionManager.flush();

		const loaded = await loadSession(harness, stored.sessionId);
		const reopened = harness.sessions.at(-1)!;
		expect(configValue(loaded, "mode")).toBe("default");
		expect([configValue(loaded, "model"), configValue(loaded, "thinking")]).toEqual([MODEL_B, "low"]);
		expect(reopened.sessionManager.buildSessionContext().mode).toBe("none");
	});

	it("waits for model discovery before restoring the pre-plan model of a reopened session", async () => {
		const late = testModel("claude-late", "Claude Late", "anthropic-messages", "anthropic");
		const harness = await createHarness({ undiscoveredModels: [late] });
		const stored = await storeSession(harness, [userMessage("plan this")]);
		stored.sessionManager.appendModeChange("plan", {
			planFilePath: "local://PLAN.md",
			prePlanModelIdentity: `${late.provider}/${late.id}`,
		});
		await stored.sessionManager.flush();

		const loaded = await loadSession(harness, stored.sessionId);
		expect(configValue(loaded, "model")).toBe(`${late.provider}/${late.id}`);
	});

	it("restores the pre-plan model on reload when the session closed before a deferred exit landed", async () => {
		const { harness, sessionId, session } = await openSession({}, () => {
			cfgPlanEnabled.set(Settings.instance, true);
			Settings.instance.setModelRole("plan", `${MODEL_A}:high`);
		});
		await harness.agent.setSessionConfigOption({ sessionId, configId: "model", value: MODEL_B });
		session.thinkingLevel = ThinkingLevel.Low;
		await promptText(harness, sessionId, "plan this");
		await harness.agent.setSessionMode({ sessionId, modeId: "plan" });
		expect([session.model?.id, session.thinkingLevel]).toEqual([TEST_MODELS[0]!.id, "high"]);

		// Default mid-turn defers the restore; closing first drops it.
		const idle = Promise.withResolvers<void>();
		session.waitForIdleBlocker = () => idle.promise;
		session.isStreaming = true;
		await harness.agent.setSessionMode({ sessionId, modeId: "default" });
		await harness.agent.closeSession({ sessionId });
		session.isStreaming = false;
		idle.resolve();

		// The fake reopens on TEST_MODELS[0], the plan model the closed session was left on.
		const loaded = await loadSession(harness, sessionId);
		expect([configValue(loaded, "mode"), configValue(loaded, "model"), configValue(loaded, "thinking")]).toEqual([
			"default",
			MODEL_B,
			"low",
		]);
	});

	it("journals the pre-plan selection a deferred plan switch captures", async () => {
		const { harness, sessionId, session } = await openSession({}, () => {
			cfgPlanEnabled.set(Settings.instance, true);
			Settings.instance.setModelRole("plan", `${MODEL_B}:high`);
		});
		session.thinkingLevel = ThinkingLevel.Low;
		await promptText(harness, sessionId, "start");

		// Plan mid-turn defers the switch; the effort changes before it lands.
		const idle = Promise.withResolvers<void>();
		session.waitForIdleBlocker = () => idle.promise;
		session.isStreaming = true;
		await harness.agent.setSessionMode({ sessionId, modeId: "plan" });
		await harness.agent.setSessionConfigOption({ sessionId, configId: "thinking", value: "medium" });
		session.isStreaming = false;
		idle.resolve();
		await promptText(harness, sessionId, "plan this");
		expect(session.model?.id).toBe(TEST_MODELS[1]!.id);
		await harness.agent.closeSession({ sessionId });

		const loaded = await loadSession(harness, sessionId);
		expect([configValue(loaded, "model"), configValue(loaded, "thinking")]).toEqual([MODEL_A, "medium"]);
	});

	it("does not journal a pre-plan selection for a plan switch that never ran", async () => {
		const { harness, sessionId, session } = await openSession({}, () => {
			cfgPlanEnabled.set(Settings.instance, true);
			Settings.instance.setModelRole("plan", `${MODEL_B}:high`);
		});
		session.thinkingLevel = ThinkingLevel.Low;
		await promptText(harness, sessionId, "start");

		// Plan mid-turn defers the switch; the effort changes and the session closes before it lands.
		const idle = Promise.withResolvers<void>();
		session.waitForIdleBlocker = () => idle.promise;
		session.isStreaming = true;
		await harness.agent.setSessionMode({ sessionId, modeId: "plan" });
		await harness.agent.setSessionConfigOption({ sessionId, configId: "thinking", value: "medium" });
		await harness.agent.closeSession({ sessionId });
		session.isStreaming = false;
		idle.resolve();

		// The fake reopens with no effort of its own; a stale snapshot would put back `low`.
		const loaded = await loadSession(harness, sessionId);
		expect([configValue(loaded, "mode"), configValue(loaded, "thinking")]).toEqual(["default", "off"]);
	});

	it("plan-proposal handler approves the agent-named plan and exits plan mode on submit", async () => {
		const { harness, session, writePlan } = await openPlanSession(
			{ elicitationHandler: async () => ({ action: "accept", content: { value: "Approve and execute" } }) },
			() => Settings.instance.setModelRole("plan", `${MODEL_A}:high`),
		);
		const planPath = await writePlan("words-counter-plan.md");
		const entered = updatesOf(harness, "config_option_update").at(-1)!;
		expect(configValue(entered, "thinking")).toBe("high");
		const before = harness.updates.length;
		const result = (await session.planProposalHandler!("words-counter")) as PlanResult;

		expect(result.details).toMatchObject({
			title: "words-counter",
			planFilePath: "local://words-counter-plan.md",
			planExists: true,
		});
		expect(result.content[0]?.text).toMatch(/Plan approved/);
		expect(await Bun.file(planPath).exists()).toBe(true);
		expect(session.planModeState).toBeUndefined();
		expect(session.planProposalHandler).toBeUndefined();
		expect(session.planReferencePath).toBe("local://words-counter-plan.md");
		const exits = session.sessionManager
			.getBranch()
			.flatMap(entry => (entry.type === "mode_change" && entry.mode === "none" ? [entry.data] : []));
		expect(exits[0]).toMatchObject({ approvedPlanFilePath: "local://words-counter-plan.md" });
		expect(modeIds(harness, before)).toContain("default");
		const restored = updatesOf(harness, "config_option_update", undefined, before).at(-1)!;
		expect([configValue(restored, "mode"), configValue(restored, "thinking")]).toEqual(["default", "off"]);
	});

	it("plan-proposal without elicitation form does not exit plan mode", async () => {
		const elicitations: CreateElicitationRequest[] = [];
		// Explicit empty capabilities: the client advertises no elicitation.form, but the
		// handler records any elicitation/create request the agent makes anyway.
		const { session, writePlan } = await openPlanSession({
			clientCapabilities: {},
			elicitationHandler: async request => {
				elicitations.push(request);
				return { action: "cancel" };
			},
		});
		await writePlan("words-counter-plan.md");
		const text = ((await session.planProposalHandler!("words-counter")) as PlanResult).content[0]?.text ?? "";
		// A resumed session plans against the reviewed path, not the entry-time one.
		expect(session.sessionManager.buildSessionContext().modeData?.planFilePath).toBe("local://words-counter-plan.md");

		expect(session.planModeState?.enabled).toBe(true);
		expect(elicitations).toHaveLength(0);
		// The refusal reaches the agent only as this tool result: it must stop the agent from
		// calling `propose` again on this client, and must not send it back into a refinement loop.
		expect(text).toMatch(/Do not call propose again/);
		expect(text).not.toMatch(/Plan refinement requested/);
	});

	it("plan-proposal refusal on a client without form gives a way forward through the Default mode switch", async () => {
		const { session, writePlan } = await openPlanSession({ clientCapabilities: {} });
		await writePlan("words-counter-plan.md");
		const text = ((await session.planProposalHandler!("words-counter")) as PlanResult).content[0]?.text ?? "";

		// The refusal is the agent's only instruction on this client. The client can still present
		// its mode selector (session/set_mode), so the refusal names that path instead of a retry.
		expect(text).toMatch(/switch the session to Default mode/);
	});

	it("plan-proposal refusal keeps plan mode off after a Default switch during the plan read", async () => {
		const { harness, sessionId, session, writePlan } = await openPlanSession({ clientCapabilities: {} });
		await writePlan("words-counter-plan.md");
		const pending = session.planProposalHandler!("words-counter");
		// The handler awaits the plan read before it refuses; the switch lands in that window.
		await harness.agent.setSessionMode({ sessionId, modeId: "default" });
		const text = ((await pending) as PlanResult).content[0]?.text ?? "";

		expect(session.planModeState?.enabled).toBeFalsy();
		expect(text).not.toMatch(/Plan mode stays on/);
	});

	it("plan-proposal handler autosaves the approved plan without leaking the path", async () => {
		const { harness, session, writePlan } = await openPlanSession(
			{ elicitationHandler: async () => ({ action: "accept", content: { value: "Approve and execute" } }) },
			() => cfgPlanAutosave.set(Settings.instance, true),
		);
		await writePlan("words-counter-plan.md");
		const text = ((await session.planProposalHandler!("words-counter")) as PlanResult).content[0]?.text ?? "";

		expect(text).toMatch(/Plan approved/);
		expect(text).not.toContain(harness.cwdA);
		expect(text).not.toContain("autosaved to");
		expect(await Bun.file(path.join(harness.cwdA, ".omp", "plans", "WORDS_COUNTER_PLAN.md")).text()).toBe(PLAN_TEXT);
		expect(session.planModeState).toBeUndefined();
	});

	it("plan-proposal handler approves and notes autosave failure without the path", async () => {
		const { harness, session, writePlan } = await openPlanSession(
			{
				elicitationHandler: async () => ({ action: "accept", content: { value: "Approve and execute" } }),
			},
			async harness => {
				const blocker = path.join(harness.cwdA, "blocker");
				await Bun.write(blocker, "x");
				cfgPlanAutosave.set(Settings.instance, true);
				cfgPlanAutosaveDir.set(Settings.instance, path.join(blocker, "sub"));
			},
		);
		await writePlan("words-counter-plan.md");
		const text = ((await session.planProposalHandler!("words-counter")) as PlanResult).content[0]?.text ?? "";

		expect(text).toMatch(/Plan approved/);
		expect(text).toMatch(/autosave failed/);
		expect(text).not.toContain(harness.cwdA);
		expect(session.planModeState).toBeUndefined();
		expect(session.planReferencePath).toBe("local://words-counter-plan.md");
	});

	it("plan-proposal handler treats dismissed elicitation as refine, never approves (#1870)", async () => {
		const { harness, session, writePlan, resolveLocal } = await openPlanSession({
			elicitationHandler: async () => ({ action: "cancel" }),
		});
		const planPath = await writePlan("PLAN.md");
		const before = harness.updates.length;

		expect(await session.planProposalHandler!("words-counter")).toMatchObject({
			details: { planFilePath: "local://PLAN.md", title: "words-counter", planExists: true },
		});
		expect(await Bun.file(planPath).exists()).toBe(true);
		expect(await Bun.file(resolveLocal("words-counter.md")).exists()).toBe(false);
		expect(session.planModeState?.enabled).toBe(true);
		expect(session.planProposalHandler).toBeInstanceOf(Function);
		expect(session.planReferencePath).toBeUndefined();
		expect(modeIds(harness, before)).not.toContain("default");
	});

	it("keeps running when the client is gone before the bootstrap updates go out", async () => {
		// A client that disconnects right after `session/new` fails every later write.
		let disconnected = false;
		const refused = Promise.withResolvers<void>();
		const { harness, sessionId } = await openWithFakeTimers(
			{
				sessionUpdateHook: () => {
					if (!disconnected) return;
					refused.resolve();
					throw new TypeError("Cannot write to a WritableStream that is closing or closed");
				},
			},
			false,
		);
		disconnected = true;
		await advanceBootstrapGuard();
		vi.useRealTimers();
		// Building the command list reads skills and commands from disk: the first write lands later.
		// An unhandled rejection from that write fails this test.
		await refused.promise;
		await Bun.sleep(1);
		// The session survives the failed delivery.
		expect(harness.findSession(sessionId)).toBeDefined();
	});

	it("buffers compaction notifications until the client knows the session", async () => {
		const { harness, sessionId, session } = await openWithFakeTimers({}, false);
		session.emit({ type: "auto_compaction_start", reason: "threshold", action: "context-full" });
		expect(harness.extNotifications).toEqual([]);
		await advanceBootstrapGuard();
		session.emit({
			type: "auto_compaction_end",
			action: "context-full",
			result: undefined,
			aborted: false,
			willRetry: true,
		});
		await Promise.resolve();

		expect(harness.extNotifications).toEqual([
			{ method: "_omp/compaction/start", params: { sessionId, reason: "threshold", action: "context-full" } },
			{
				method: "_omp/compaction/end",
				params: expect.objectContaining({ sessionId, action: "context-full", aborted: false, willRetry: true }),
			},
		]);
	});

	it("buffers retry starts until the client knows the session and strips local error diagnostics", async () => {
		const { harness, sessionId, session } = await openWithFakeTimers({}, false);
		const errorMessage = "503 Service Unavailable";
		const contextFit = "Fallback skipped for context fit: local/tiny-window.";
		session.emit({
			type: "auto_retry_start",
			attempt: 1,
			maxAttempts: 2,
			delayMs: 500,
			errorMessage: `${errorMessage}\nraw-http-request=/tmp/omp-test-request.json`,
		});
		expect(harness.extNotifications).toEqual([]);

		await advanceBootstrapGuard();
		session.emit({
			type: "auto_retry_end",
			success: false,
			attempt: 1,
			finalError: `${errorMessage}\nraw-http-request-save-failed=permission denied\n\n${contextFit}`,
		});

		expect(harness.extNotifications).toEqual([
			{ method: "_omp/retry/start", params: { sessionId, attempt: 1, maxAttempts: 2, delayMs: 500, errorMessage } },
			{
				method: "_omp/retry/end",
				params: { sessionId, attempt: 1, success: false, finalError: `${errorMessage}\n\n${contextFit}` },
			},
		]);
	});

	// Internal callers (slash commands, prewalk hand-offs, retry-fallback) change the session directly;
	// once lifetime delivery opens, clients must still see a `config_option_update`.
	it.each([
		{ configId: "thinking", value: "high", change: (s: FakeAgentSession) => s.setThinkingLevel(ThinkingLevel.High) },
		{ configId: "model", value: MODEL_B, change: (s: FakeAgentSession) => s.setModel(TEST_MODELS[1]!) },
	])("pushes config_option_update when $configId changes internally", async ({ configId, value, change }) => {
		const { harness, sessionId, session } = await openWithFakeTimers();
		const before = harness.updates.length;
		await change(session);
		const updates = updatesOf(harness, "config_option_update", sessionId, before);
		expect(updates.length).toBeGreaterThanOrEqual(1);
		expectAcpNotifications(harness.updates);
		expect(configValue(updates[0]!, configId)).toBe(value);

		const afterChange = harness.updates.length;
		await change(session);
		expect(harness.updates.length).toBe(afterChange);
	});

	it("suppresses lifetime config_option_update during the bootstrap window until a prompt arrives (#1060)", async () => {
		const { harness, sessionId, session } = await openWithFakeTimers({}, false);
		session.setThinkingLevel(ThinkingLevel.Medium);
		expect(updatesOf(harness, "config_option_update", sessionId)).toHaveLength(0);
		// A prompt establishes that the client knows the session: /effort pushes exactly one update before the timer.
		await promptText(harness, sessionId, "/effort high");
		expect(updatesOf(harness, "config_option_update", sessionId)).toHaveLength(1);
	});

	it.each([
		["thinking", "high"],
		["model", MODEL_B],
	])("emits a single config_option_update per setSessionConfigOption(%s) call", async (configId, value) => {
		const { harness, sessionId } = await openWithFakeTimers();
		const before = harness.updates.length;
		const response = await harness.agent.setSessionConfigOption({ sessionId, configId, value });
		expect(updatesOf(harness, "config_option_update", sessionId, before)).toHaveLength(1);
		expectAcpNotifications(harness.updates);
		expect(configValue(response, configId)).toBe(value);
	});

	it("delivers a single /effort config update before resolving the command", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let holdConfig = false;
		const { harness, sessionId, session } = await openWithFakeTimers({
			sessionUpdateHook: async notification => {
				if (holdConfig && notification.update.sessionUpdate === "config_option_update") {
					blocked.resolve();
					await release.promise;
				}
			},
		});
		vi.useRealTimers();
		holdConfig = true;
		const before = harness.updates.length;
		const prompt = promptText(harness, sessionId, "/effort high");
		await blocked.promise;
		try {
			expect(await settlesThisTick(prompt)).toBe(false);
			release.resolve();
			expect((await prompt).stopReason).toBe("end_turn");
			const updates = updatesOf(harness, "config_option_update", undefined, before);
			expect(updates).toHaveLength(1);
			expect(configValue(updates[0]!, "thinking")).toBe("high");
			expect(session.thinkingLevel).toBe(ThinkingLevel.High);
		} finally {
			release.resolve();
			await prompt;
		}
	});

	it("lists role selectors for ACP mobile voice settings", async () => {
		const harness = await createHarness();
		const result = (await harness.agent.extMethod("speech.models.list", {})) as Record<string, unknown> & {
			speechToText: { models: Array<{ value: string }> };
			textToSpeech: { models: Array<{ value: string; voices: unknown[] }>; voices: unknown[] };
		} & { textToSpeech: { speeds: Array<{ value: unknown }> } };

		expect(result).toMatchObject({
			settings: {
				speechToTextModel: "modelRoles.dictation",
				textToSpeechModel: "modelRoles.speech",
				textToSpeechVoice: "tts.localVoice",
				speechVoice: "speech.voice",
				textToSpeechSpeed: "tts.localSpeed",
				speechSpeed: "speech.speed",
			},
			defaults: {
				speechToTextModel: "local/fluid-speech-pro",
				textToSpeechModel: "local/phonon-31m",
				voice: "harper",
				speed: 1,
			},
			speechToText: { setting: "modelRoles.dictation", defaultValue: "local/fluid-speech-pro" },
			textToSpeech: {
				modelSetting: "modelRoles.speech",
				voiceSetting: "tts.localVoice",
				speechVoiceSetting: "speech.voice",
				speedSetting: "tts.localSpeed",
				speechSpeedSetting: "speech.speed",
				defaultModel: "local/phonon-31m",
				defaultVoice: "harper",
				defaultSpeed: 1,
				speedRange: { min: 0.8, max: 1.3 },
			},
		});
		expect(result.speechToText.models).toContainEqual(
			expect.objectContaining({ value: "local/nemotron-streaming-en-0.6b" }),
		);
		expect(result.textToSpeech.models.map(model => model.value)).toEqual(["local/phonon-31m"]);
		expect(result.textToSpeech.models[0]?.voices).toEqual(result.textToSpeech.voices);
		// Speed presets are numbers so clients can write them straight into the numeric settings.
		expect(result.textToSpeech.speeds.map(speed => speed.value)).toEqual([0.8, 0.9, 1, 1.1, 1.2, 1.3]);
	});

	it("accepts OMP extension methods and rejects unknown unprefixed methods", async () => {
		const harness = await createHarness();
		const result = await harness.agent.extMethod("_omp/sessions/listAll", { limit: 2 });
		expect(Array.isArray(result.sessions)).toBe(true);
		expect(typeof result.total).toBe("number");
		await expect(harness.agent.extMethod("omp/sessions/listAll", { limit: 2 })).rejects.toThrow(
			"Unknown ACP ext method",
		);
	});

	it("lists extension modules configured for the requested project, not the ACP process", async () => {
		const harness = await createHarness();
		const other = path.join(harness.cwdA, "other");
		const target = path.join(harness.cwdB, "fleet");
		await Bun.write(path.join(other, "package.json"), JSON.stringify({ omp: { extensions: ["./wrong.ts"] } }));
		await Bun.write(path.join(other, "wrong.ts"), "export default function wrong() {}\n");
		await Bun.write(path.join(target, "package.json"), JSON.stringify({ omp: { extensions: ["./hello.ts"] } }));
		await Bun.write(path.join(target, "hello.ts"), "export default function hello() {}\n");
		await Bun.write(path.join(harness.cwdA, ".omp", "config.yml"), "extensions:\n  - ./other\n");
		await Bun.write(
			path.join(harness.cwdB, ".omp", "config.yml"),
			"extensions:\n  - ./fleet\ndisabledExtensions:\n  - extension-module:hello\n",
		);
		cfgExtensions.set(Settings.instance, [other]);

		const result = await harness.agent.extMethod("_omp/extensions", { cwd: harness.cwdB });
		const ids = (result.extensions as Array<{ id: string }>).map(extension => extension.id);
		expect(result.extensions).toContainEqual(
			expect.objectContaining({
				id: "extension-module:hello",
				path: path.join(target, "hello.ts"),
				state: "disabled",
				disabledReason: "item-disabled",
				source: expect.objectContaining({ level: "project" }),
			}),
		);
		expect(ids).not.toContain("extension-module:wrong");
	});

	const steer = (harness: AgentHarness, params: unknown) =>
		harness.agent.extMethod("_session/steering", params as Record<string, unknown>);

	it("injects into a running turn through joinActiveTurn, flattening blocks", async () => {
		const { harness, sessionId, session } = await openSession();
		session.isStreaming = true;
		const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const result = await steer(harness, {
			sessionId,
			prompt: [
				{ type: "text", text: "use the existing parser" },
				image,
				{ type: "resource_link", uri: "file:///plan.md", name: "plan" },
			],
		});

		expect(result).toEqual({ outcome: "injected", queue: "steering" });
		const queued = { text: "use the existing parser\n\nplan", images: [image] };
		expect(session.joinActiveTurnCalls).toEqual([{ ...queued, queue: "steering" }]);
		expect(session.steerCalls).toEqual([queued]);
		expect(session.followUpCalls).toEqual([]);

		// `_meta.steering.queue: followUp` targets the follow-up queue; a bare string prompt is accepted for off-spec clients.
		expect(
			await steer(harness, { sessionId, prompt: "then run the tests", _meta: { steering: { queue: "followUp" } } }),
		).toEqual({ outcome: "injected", queue: "followUp" });
		expect(session.followUpCalls).toEqual([{ text: "then run the tests", images: [] }]);
		expect(session.steerCalls).toEqual([queued]);
	});

	it("steers a turn whose prompt is still dispatching instead of queueing a second prompt", async () => {
		const { harness, sessionId, session } = await openSession();
		const dispatchHeld = Promise.withResolvers<void>();
		session.prompt = async text => {
			session.promptCalls.push(text);
			session.isStreaming = true;
			await dispatchHeld.promise;
			return true;
		};
		void promptText(harness, sessionId, "original task").catch(() => undefined);
		await Bun.sleep(1);

		const result = await steer(harness, {
			sessionId,
			prompt: [{ type: "text", text: "use the existing parser" }],
		});
		expect(result).toEqual({ outcome: "injected", queue: "steering" });
		expect(session.steerCalls).toEqual([{ text: "use the existing parser", images: [] }]);
		expect(session.promptCalls).toEqual(["original task"]);
	});

	it("hands a steer that outlives its turn back to the host instead of stranding it", async () => {
		const { harness, sessionId, session } = await openSession();
		// The run settles while joinActiveTurn is still admitting the message.
		session.isStreaming = true;
		const realJoin = session.joinActiveTurn.bind(session);
		session.joinActiveTurn = async (text, images, options) => {
			session.isStreaming = false;
			return await realJoin(text, images, options);
		};

		expect(await steer(harness, { sessionId, prompt: [{ type: "text", text: "parser" }] })).toEqual({
			outcome: "promptRequired",
			queue: "steering",
		});
		expect(
			await steer(harness, {
				sessionId,
				prompt: [{ type: "text", text: "tests" }],
				_meta: { steering: { queue: "followUp" } },
			}),
		).toEqual({ outcome: "promptRequired", queue: "followUp" });
		expect(session.joinActiveTurnCalls.map(call => call.queue)).toEqual(["steering", "followUp"]);
		expect(session.steerCalls).toEqual([]);
		expect(session.followUpCalls).toEqual([]);
	});

	it("leaves an idle prompt unconsumed whether or not idleBehavior is set", async () => {
		const { harness, sessionId, session } = await openSession();
		for (const _meta of [{ steering: { idleBehavior: "promptRequired" } }, undefined]) {
			expect(await steer(harness, { sessionId, prompt: [{ type: "text", text: "task" }], _meta })).toEqual({
				outcome: "promptRequired",
				queue: "steering",
			});
		}
		expect([session.steerCalls, session.followUpCalls, session.promptCalls]).toEqual([[], [], []]);
	});

	it("reports a failed outcome when the session refuses the steer", async () => {
		const { harness, sessionId, session } = await openSession();
		session.isStreaming = true;
		session.steer = async () => {
			throw new Error("cannot steer");
		};
		expect(await steer(harness, { sessionId, prompt: [{ type: "text", text: "please" }] })).toEqual({
			outcome: "failed",
			reason: "cannot steer",
		});
	});

	it("rejects unknown sessions and malformed params as invalid params", async () => {
		const { harness, sessionId } = await openSession();
		const text = [{ type: "text", text: "hi" }];
		await expect(steer(harness, { sessionId: "missing-session", prompt: text })).rejects.toThrow("unknown session");
		for (const params of [{ sessionId, prompt: 42 }, { sessionId, prompt: [] }, { prompt: text }]) {
			await expect(steer(harness, params)).rejects.toThrow("Invalid params");
		}
		const malformedPrompts: unknown[] = [
			[null],
			[{ type: "image" }],
			[{ type: "text" }],
			[{ type: "resource" }],
			[{ type: "resource", resource: { uri: "file:///x" } }],
			[{ type: "resource", resource: { uri: "file:///x", mimeType: "text/plain" } }],
			[{ type: "resource", resource: { uri: "file:///x", blob: "<base64>", mimeType: "image/png", text: 7 } }],
			[{ type: "resource", resource: { uri: "file:///x", text: 7 } }],
			[{ type: "resource", resource: { uri: "file:///x", blob: "<base64>", mimeType: 7 } }],
			[{ type: "nope", text: "hi" }],
			[{ type: "constructor" }],
			[{ type: "resource_link", uri: "file:///x", title: 5 }],
			[{ type: "resource_link", uri: "file:///x", mimeType: 7 }],
			[{ type: "resource_link", uri: "file:///x", description: 7 }],
			[{ type: "resource_link", uri: "file:///x", size: "large" }],
		];
		const badParams = [null, "steer", 42, { sessionId: "missing-session", prompt: text }];
		for (const params of [...badParams, ...malformedPrompts.map(prompt => ({ sessionId, prompt }))]) {
			const error = await rejection(steer(harness, params));
			expect(error).toBeInstanceOf(RequestError);
			expect((error as RequestError).code).toBe(-32602);
		}

		// Legal edge shapes: both resource arms as strings (text wins), and a `null` resource_link title.
		for (const prompt of [
			[{ type: "resource", resource: { uri: "file:///x", blob: "<base64>", text: "text wins" } }],
			[{ type: "resource_link", uri: "file:///x", title: null }],
		]) {
			expect(await steer(harness, { sessionId, prompt })).toEqual({
				outcome: "promptRequired",
				queue: "steering",
			});
		}
	});

	it("replays stored plain-string user prompts without changing their text", async () => {
		const text = " \tKeep this spacing.\r\nSecond line.\n\n";
		const { harness } = await replay([userMessage(text), userMessage(""), makeAssistantMessage("Stored reply.")]);
		const chunks = updatesOf(harness, "user_message_chunk");

		expect(chunks.map(update => update.content)).toEqual([{ type: "text", text }]);
		expect(getChunkMessageId(chunks[0]!)).toBeDefined();
		expect(chunkTexts(harness)).toEqual(["Stored reply."]);
		expectAcpNotifications(harness.updates);
	});

	it("omits internal reminders from ACP history without filtering identical user text", async () => {
		const text = "<system-reminder>Update the todo list.</system-reminder>";
		const timestamp = Date.now();
		const { harness } = await replay([
			userMessage("Check the build"),
			{ role: "developer", content: [{ type: "text", text }], timestamp },
			{ role: "custom", customType: "ttsr-injection", content: "Style reminder", display: false, timestamp },
			{ role: "hookMessage", customType: "legacy", content: "\n", display: false, timestamp },
			userMessage(text),
		]);

		expect(updatesOf(harness, "user_message_chunk").map(update => update.content)).toEqual([
			{ type: "text", text: "Check the build" },
			{ type: "text", text },
		]);
	});

	it("replays messageIds and returns turn usage for prompts", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("hello"), makeAssistantMessage("reply", "reasoning")]);
		const loaded = await loadSession(harness, stored.sessionId);
		expectAcpStructure(zLoadSessionResponse, loaded);
		const replayed = harness.updates
			.filter(n => n.sessionId === stored.sessionId)
			.map(n => n.update)
			.filter(update =>
				["user_message_chunk", "agent_message_chunk", "agent_thought_chunk"].includes(update.sessionUpdate),
			);
		expect(replayed.every(update => getChunkMessageId(update) !== undefined)).toBe(true);
		const assistantIds = replayed
			.filter(update => update.sessionUpdate !== "user_message_chunk")
			.map(getChunkMessageId);
		expect(new Set(assistantIds).size).toBe(1);

		const live = await harness.agent.newSession({ cwd: harness.cwdB, mcpServers: [] });
		const response = await promptText(harness, live.sessionId, "ping");
		expectAcpStructure(zPromptResponse, response);
		expectAcpNotifications(harness.updates);
		expect(response.usage).toEqual({
			inputTokens: 10,
			outputTokens: 5,
			cachedReadTokens: 2,
			cachedWriteTokens: 1,
			totalTokens: 18,
		});
		expect(updatesOf(harness, "agent_message_chunk", live.sessionId).some(u => getChunkMessageId(u))).toBe(true);
	});

	const lastCost = (harness: AgentHarness, sessionId: string) =>
		(updatesOf(harness, "usage_update", sessionId).at(-1) as { cost?: { amount: number } } | undefined)?.cost?.amount;

	it("adds background subagent spend to usage_update cost (#19102)", async () => {
		const { harness, sessionId, session } = await openSession();
		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 10 });
		session.sessionManager.appendMessage(costing(1));
		// A blocking `task` result carries its child's $0.30; a background spawn's carries nothing.
		session.sessionManager.appendMessage(toolResult("blocking", "task", "done", { usage: costing(0.3).usage }));
		await session.sessionManager.ensureOnDisk();
		const rootFile = session.sessionManager.getSessionFile()!;
		const child = (id: string, cost: number): AgentRef => ({
			id,
			displayName: id,
			kind: "sub",
			status: "parked",
			session: null,
			sessionFile: path.join(rootFile.slice(0, -".jsonl".length), `${id}.jsonl`),
			generation: 0,
			createdAt: 0,
			lastActivity: 0,
			history: { metrics: { tokens: 1, requests: 1, tools: 0, cost, durationMs: 0 } },
		});
		// ACP registers the root itself as `kind: "main"` under `acp:<id>`; it is not part of its own tree.
		const rootRef: AgentRef = { ...child(`acp:${sessionId}`, 1.3), kind: "main", sessionFile: rootFile };
		const list = spyOn(AgentRegistry.global(), "list").mockReturnValue([
			rootRef,
			child("Blocking", 0.3),
			child("Background", 0.2),
		]);
		try {
			await promptText(harness, sessionId, "ping");
		} finally {
			list.mockRestore();
		}
		expect(lastCost(harness, sessionId)).toBeCloseTo(1.5, 10);
	});

	it("counts a loaded session's persisted background subagent spend (#19102)", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("spawn"), costing(1)]);
		// A background child from before the restart: only its own transcript records its spend.
		const artifacts = stored.sessionManager.getSessionFile()!.slice(0, -".jsonl".length);
		const child = SessionManager.create(harness.cwdA, artifacts);
		child.appendMessage(userMessage("probe"));
		child.appendMessage(costing(0.2));
		await child.ensureOnDisk();
		await child.flush();
		await child.close();

		try {
			await loadSession(harness, stored.sessionId);
			harness.sessions.at(-1)!.getContextUsage = () => ({ contextWindow: 1000, tokens: 10 });
			await promptText(harness, stored.sessionId, "ping");
			expect(lastCost(harness, stored.sessionId)).toBeCloseTo(1.2, 10);
		} finally {
			for (const ref of AgentRegistry.global().list()) {
				if (ref.sessionFile?.startsWith(artifacts)) AgentRegistry.global().unregister(ref.id);
			}
		}
	});

	const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<void> => {
		const deadline = Date.now() + timeoutMs;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
			await Bun.sleep(5);
		}
	};

	it("emits usage_update on assistant message_end mid-turn before agent_end (#25116)", async () => {
		const { harness, sessionId, session } = await openSession();
		const finish = holdPromptStreaming(session);
		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 120 });

		const pending = promptText(harness, sessionId, "run tool");
		await waitFor(() => session.isStreaming);
		session.emit({
			type: "message_end",
			message: {
				...makeAssistantMessage("calling tool"),
				stopReason: "toolUse",
			},
		});
		await waitFor(() => updatesOf(harness, "usage_update", sessionId).length === 1);
		expect(updatesOf(harness, "usage_update", sessionId)).toEqual([
			expect.objectContaining({ sessionUpdate: "usage_update", size: 1000, used: 120 }),
		]);

		finish();
		await pending;
		// Unchanged usage at agent_end is deduplicated.
		expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(1);
	});

	it("suppresses duplicate usage_update frames when (used, size, cost) are unchanged (#25116)", async () => {
		const { harness, sessionId, session } = await openSession();
		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 150 });
		session.sessionManager.appendMessage(costing(0.25));
		scriptPrompt(session, () => {
			session.emit({ type: "message_end", message: makeAssistantMessage("first") });
			session.emit({ type: "message_end", message: makeAssistantMessage("second") });
			session.finishTurn();
		});
		await promptText(harness, sessionId, "ping");
		expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(1);

		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 260 });
		scriptPrompt(session, () => {
			session.emit({ type: "message_end", message: makeAssistantMessage("third") });
			session.finishTurn();
		});
		await promptText(harness, sessionId, "pong");
		expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(2);
		expect(updatesOf(harness, "usage_update", sessionId).at(-1)).toEqual(
			expect.objectContaining({ size: 1000, used: 260, cost: { amount: 0.25, currency: "USD" } }),
		);
	});

	it("serializes back-to-back usage_update calls and emits current state in order (#25116)", async () => {
		const { harness, sessionId, session } = await openSession();
		const finish = holdPromptStreaming(session);
		const firstHydrate = Promise.withResolvers<void>();
		let callCount = 0;
		const hydrateSpy = spyOn(session, "hydratePersistedSubagents").mockImplementation(async () => {
			callCount += 1;
			if (callCount === 1) await firstHydrate.promise;
		});
		try {
			const pending = promptText(harness, sessionId, "serialize");
			await waitFor(() => session.isStreaming);

			session.getContextUsage = () => ({ contextWindow: 1000, tokens: 100 });
			session.sessionManager.appendMessage(costing(0.1));
			session.emit({ type: "message_end", message: makeAssistantMessage("first") });
			await waitFor(() => callCount === 1);

			// While the first call is still blocked inside usageUpdateChain, advance state and trigger a second call.
			session.getContextUsage = () => ({ contextWindow: 1000, tokens: 250 });
			session.sessionManager.appendMessage(costing(0.3));
			session.emit({ type: "message_end", message: makeAssistantMessage("second") });
			await Bun.sleep(10);
			// Second call stays queued behind the first until the first finishes.
			expect(callCount).toBe(1);
			expect(updatesOf(harness, "usage_update", sessionId)).toEqual([]);

			firstHydrate.resolve();
			await waitFor(() => updatesOf(harness, "usage_update", sessionId).length === 2);
			finish();
			await pending;
		} finally {
			hydrateSpy.mockRestore();
		}

		expect(updatesOf(harness, "usage_update", sessionId)).toEqual([
			expect.objectContaining({ size: 1000, used: 100, cost: { amount: 0.4, currency: "USD" } }),
			expect.objectContaining({ size: 1000, used: 250, cost: { amount: 0.4, currency: "USD" } }),
		]);
	});

	it("waits for message persistence in a real multi-tool-call AgentSession (#25116)", async () => {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "acp-real-usage-"));
		const cwd = path.join(dir, "cwd");
		await fs.promises.mkdir(cwd, { recursive: true });
		const modelRegistry = {
			getApiKey: async () => "test-key",
			awaitBackgroundRefresh: async () => {},
			getAvailable: () => [mock.model],
			getAll: () => [mock.model],
			find: () => mock.model,
			isUsingOAuth: () => false,
			getError: () => undefined,
			authStorage: { keys: { keyless: () => true, source: () => undefined } },
		} as unknown as ModelRegistry;
		const mock = createMockModel({
			contextWindow: 128_000,
			responses: [
				{
					content: [{ type: "toolCall", id: "call-1", name: "echo_step", arguments: { step: 1 } }],
					usage: {
						input: 10_000,
						output: 100,
						cost: { input: 0.1, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.11 },
					},
				},
				{
					content: [{ type: "toolCall", id: "call-2", name: "echo_step", arguments: { step: 2 } }],
					usage: {
						input: 20_000,
						output: 100,
						cost: { input: 0.2, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.21 },
					},
				},
				{
					content: [{ type: "toolCall", id: "call-3", name: "echo_step", arguments: { step: 3 } }],
					usage: {
						input: 30_000,
						output: 100,
						cost: { input: 0.3, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.31 },
					},
				},
				{
					content: ["all done"],
					usage: {
						input: 40_000,
						output: 100,
						cost: { input: 0.4, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.41 },
					},
				},
			],
		});
		const echoTool: AgentTool = {
			name: "echo_step",
			label: "Echo Step",
			description: "Returns the step number",
			parameters: type({ step: "number" }),
			async execute(_id, params) {
				const step = (params as { step: number }).step;
				return { content: [{ type: "text", text: `step-${step}-ok` }], details: { step } };
			},
		};
		const sessionManager = SessionManager.create(cwd, path.join(dir, "sessions"));
		const realAgent = new Agent({
			initialState: { systemPrompt: ["Test"], model: mock.model, tools: [echoTool], messages: [] },
			streamFn: mock.stream,
		});
		const session = new LiveAgentSession({
			agent: realAgent,
			sessionManager,
			settings: Settings.isolated(),
			modelRegistry,
		});
		const updates: SessionNotification[] = [];
		const agent = new AcpAgent(
			{
				signal: new AbortController().signal,
				sessionUpdate: async (notification: SessionNotification) => {
					updates.push(notification);
				},
				extNotification: async () => {},
			} as unknown as AgentSideConnection,
			async () => ({ session, setToolUIContext: undefined }),
		);
		try {
			const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
			await agent.prompt({ sessionId, prompt: [{ type: "text", text: "run 3 steps" }] });
			const usageFrames = updates
				.filter(n => n.sessionId === sessionId && n.update.sessionUpdate === "usage_update")
				.map(n => n.update as UpdateOf<"usage_update">);
			expect(usageFrames).toHaveLength(4);
			expect(usageFrames.map(f => f.used)).toEqual([10_000, 20_000, 30_000, 40_000]);
			expect(usageFrames.map(f => f.size)).toEqual([128_000, 128_000, 128_000, 128_000]);
			expect(usageFrames[0]?.cost?.amount).toBeCloseTo(0.11, 6);
			expect(usageFrames[1]?.cost?.amount).toBeCloseTo(0.32, 6);
			expect(usageFrames[2]?.cost?.amount).toBeCloseTo(0.63, 6);
			expect(usageFrames[3]?.cost?.amount).toBeCloseTo(1.04, 6);
		} finally {
			await session.dispose();
			await fs.promises.rm(dir, { recursive: true, force: true });
		}
	});

	it("emits usage_update on auto_compaction_end unless aborted or skipped (#25116)", async () => {
		const { harness, sessionId, session } = await openWithFakeTimers();
		vi.useRealTimers();
		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 80 });

		session.emit({
			type: "auto_compaction_end",
			action: "context-full",
			result: undefined,
			aborted: true,
			willRetry: false,
		});
		session.emit({
			type: "auto_compaction_end",
			action: "context-full",
			result: undefined,
			aborted: false,
			willRetry: false,
			skipped: true,
		});
		await Bun.sleep(10);
		expect(updatesOf(harness, "usage_update", sessionId)).toEqual([]);

		// Automatic shake/spotlight passes succeed with result: undefined, aborted: false, skipped: false.
		session.emit({
			type: "auto_compaction_end",
			action: "shake",
			result: undefined,
			aborted: false,
			willRetry: false,
			skipped: false,
		});
		await waitFor(() => updatesOf(harness, "usage_update", sessionId).length === 1);
		expect(updatesOf(harness, "usage_update", sessionId)[0]).toEqual(
			expect.objectContaining({ sessionUpdate: "usage_update", size: 1000, used: 80 }),
		);

		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 45 });
		session.emit({
			type: "auto_compaction_end",
			action: "context-full",
			result: { summary: "compacted", firstKeptEntryId: "entry-1", tokensBefore: 900 },
			aborted: false,
			willRetry: false,
		});
		await waitFor(() => updatesOf(harness, "usage_update", sessionId).length === 2);
		expect(updatesOf(harness, "usage_update", sessionId)[1]).toEqual(
			expect.objectContaining({ sessionUpdate: "usage_update", size: 1000, used: 45 }),
		);
	});

	it("emits refreshed usage_update after newSession (post-setup), switchSession, branch, and navigateTree (#25116)", async () => {
		const { harness, sessionId, session } = await openSession({ extensionRunners: true });
		const stored = await storeSession(harness, [userMessage("other"), makeAssistantMessage("reply")]);
		const storedFile = stored.sessionManager.getSessionFile()!;
		await stored.dispose();

		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 500 });
		session.sessionManager.appendMessage(costing(0.5));
		await promptText(harness, sessionId, "initial");
		expect(updatesOf(harness, "usage_update", sessionId).at(-1)).toEqual(
			expect.objectContaining({ size: 1000, used: 500, cost: { amount: 0.5, currency: "USD" } }),
		);

		const cmd = session.extensionRunner!.createCommandContext();
		const events: string[] = [];
		const newRes = await cmd.newSession({
			setup: async () => {
				events.push("setup");
				expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(1);
				session.getContextUsage = () => ({ contextWindow: 1000, tokens: 15 });
			},
		});
		expect(newRes.cancelled).toBe(false);
		expect(events).toEqual(["setup"]);
		expect(updatesOf(harness, "usage_update", sessionId).at(-1)).toEqual(
			expect.objectContaining({ size: 1000, used: 15, cost: undefined }),
		);

		const origSwitch = session.switchSession.bind(session);
		session.switchSession = async (sessionPath: string) => {
			const ok = await origSwitch(sessionPath);
			session.getContextUsage = () => ({ contextWindow: 2000, tokens: 220 });
			return ok;
		};
		expect((await cmd.switchSession(storedFile)).cancelled).toBe(false);
		expect(updatesOf(harness, "usage_update", sessionId).at(-1)).toEqual(
			expect.objectContaining({ size: 2000, used: 220 }),
		);

		session.branch = async () => ({ cancelled: true });
		const countBeforeCancelledBranch = updatesOf(harness, "usage_update", sessionId).length;
		expect((await cmd.branch("entry-x")).cancelled).toBe(true);
		expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(countBeforeCancelledBranch);

		session.branch = async () => {
			session.getContextUsage = () => ({ contextWindow: 2000, tokens: 90 });
			return { cancelled: false };
		};
		expect((await cmd.branch("entry-1")).cancelled).toBe(false);
		expect(updatesOf(harness, "usage_update", sessionId).at(-1)).toEqual(
			expect.objectContaining({ size: 2000, used: 90 }),
		);

		session.navigateTree = async () => ({ cancelled: true });
		const countBeforeCancelledNav = updatesOf(harness, "usage_update", sessionId).length;
		expect((await cmd.navigateTree("entry-y")).cancelled).toBe(true);
		expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(countBeforeCancelledNav);

		session.navigateTree = async () => {
			session.getContextUsage = () => ({ contextWindow: 2000, tokens: 60 });
			return { cancelled: false };
		};
		expect((await cmd.navigateTree("entry-2")).cancelled).toBe(false);
		expect(updatesOf(harness, "usage_update", sessionId).at(-1)).toEqual(
			expect.objectContaining({ size: 2000, used: 60 }),
		);
	});

	it("emits usage_update on manual_compaction_end only when result is present (#25116)", async () => {
		const { harness, sessionId, session } = await openWithFakeTimers();
		vi.useRealTimers();
		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 75 });

		session.emit({ type: "manual_compaction_end", aborted: false, skipped: true });
		session.emit({ type: "manual_compaction_end", aborted: true });
		await Bun.sleep(10);
		expect(updatesOf(harness, "usage_update", sessionId)).toEqual([]);

		session.emit({
			type: "manual_compaction_end",
			result: { summary: "manual", firstKeptEntryId: "entry-1", tokensBefore: 850 },
			aborted: false,
		});
		await waitFor(() => updatesOf(harness, "usage_update", sessionId).length === 1);
		expect(updatesOf(harness, "usage_update", sessionId)[0]).toEqual(
			expect.objectContaining({ sessionUpdate: "usage_update", size: 1000, used: 75 }),
		);
	});

	it("emits usage_update when a consumed builtin /compact command finishes (#25116)", async () => {
		const { harness, sessionId, session } = await openSession();
		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 600 });
		await promptText(harness, sessionId, "initial");
		expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(1);

		session.compact = async () => {
			session.getContextUsage = () => ({ contextWindow: 1000, tokens: 180 });
		};
		await promptText(harness, sessionId, "/compact");
		expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(2);
		expect(updatesOf(harness, "usage_update", sessionId).at(-1)).toEqual(
			expect.objectContaining({ sessionUpdate: "usage_update", size: 1000, used: 180 }),
		);
	});

	it("emits usage_update on loadSession reload without requiring a second prompt (#25116)", async () => {
		const { harness, sessionId, session } = await openSession();
		session.getContextUsage = () => ({ contextWindow: 1000, tokens: 300 });
		await promptText(harness, sessionId, "initial");
		expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(1);

		// Same values while open remain deduplicated.
		await promptText(harness, sessionId, "repeat");
		expect(updatesOf(harness, "usage_update", sessionId)).toHaveLength(1);

		// Reloading the open session clears lastUsageUpdate and emits a fresh usage_update
		// during bootstrap without requiring another prompt.
		await loadSession(harness, sessionId);
		await waitFor(() => updatesOf(harness, "usage_update", sessionId).length === 2);
		expect(updatesOf(harness, "usage_update", sessionId).at(-1)).toEqual(
			expect.objectContaining({ sessionUpdate: "usage_update", size: 1000, used: 300 }),
		);
	});

	it("loads a session stored under a legacy/hashed project directory (#7779)", async () => {
		const harness = await createHarness();
		const stored = await storeSession(harness, [userMessage("legacy hello"), makeAssistantMessage("legacy reply")]);
		const sessionFile = stored.sessionManager.getSessionFile()!;
		await stored.dispose();
		// Hashed-directory era (#7397, reverted in #7656): a project dir the cwd-scoped scan never produces.
		const cwdDerivedDir = path.dirname(sessionFile);
		await fs.promises.rename(cwdDerivedDir, path.join(path.dirname(cwdDerivedDir), `home-cwd-a-${"a".repeat(64)}`));

		const loaded = await loadSession(harness, stored.sessionId);
		expectAcpStructure(zLoadSessionResponse, loaded);
		expect(chunkTexts(harness, stored.sessionId)).toContain("legacy reply");
	});

	it.each([
		{
			// #4902: message_end loses the race against agent_end; the text exists only on agent_end.
			name: "agent_end overtakes the assistant message_end (#4902)",
			message: makeAssistantMessage("Final visible answer.", "Considering."),
			events: (m: object) => [messageUpdate(m, { type: "thinking_delta", delta: "Considering." })],
			text: "Final visible answer.",
		},
		{
			name: "message_end arrives before agent_end",
			message: makeAssistantMessage("Composed offline.", "planning"),
			events: (m: object) => [
				messageUpdate(m, { type: "thinking_delta", delta: "planning" }),
				{ type: "message_end", message: m },
			],
			text: "Composed offline.",
		},
	])("delivers the final visible text exactly once when $name", async ({ message, events, text }) => {
		const { harness, sessionId, session } = await openSession();
		scriptPrompt(session, () => session.finishTurn(message, events(message)));

		const response = await promptText(harness, sessionId, "Say hello");
		expectAcpStructure(zPromptResponse, response);
		expect(response.stopReason).toBe("end_turn");
		expectAcpNotifications(harness.updates);
		const messageChunks = updatesOf(harness, "agent_message_chunk", sessionId);
		expect(chunkTexts(harness, sessionId)).toEqual([text]);
		const thoughts = updatesOf(harness, "agent_thought_chunk", sessionId);
		if (thoughts.length > 0) {
			expect(thoughts).toHaveLength(1);
			expect(getChunkMessageId(messageChunks[0]!)).toBe(getChunkMessageId(thoughts[0]!));
		}
	});

	it.each([
		{
			name: "fallback",
			errorMessage: "400 The requested model is not supported.",
			errorStatus: 400,
			streamed: false,
		},
		{ name: "streamed", errorMessage: "upstream stream failed", errorStatus: 500, streamed: true },
		{ name: "missing text", streamed: false },
	])(
		"reports the terminal provider failure without duplicating error text ($name)",
		async ({ errorMessage, errorStatus, streamed }) => {
			const { harness, sessionId, session } = await openSession();
			const message = { ...makeAssistantMessage(""), stopReason: "error", errorMessage, errorStatus };
			const events = streamed ? [messageUpdate(message, { type: "error", error: message })] : [];
			scriptPrompt(session, () => session.finishTurn(message, events));

			await expect(promptText(harness, sessionId, "Say hello")).rejects.toMatchObject({
				code: -32603,
				message: `Internal error: Provider request failed${errorMessage ? `: ${errorMessage}` : ""}`,
				...(errorStatus === undefined ? {} : { data: { httpStatus: errorStatus } }),
			});
			expectAcpNotifications(harness.updates);
			expect(chunkTexts(harness, sessionId)).toEqual(errorMessage === undefined ? [] : [errorMessage]);
		},
	);

	describe("provider outcomes over the ACP transport", () => {
		afterEach(disposeTestSessions);

		const quotaFailure = {
			stopReason: "error",
			errorMessage: "429 quota exceeded for this account",
		} satisfies MockResponse;
		const transientError = { throw: "503 service unavailable: overloaded_error" };
		const answer = { content: ["Final answer."] };
		const toolCall = (name: string): MockResponse => ({
			content: [{ type: "toolCall", id: "toolu_probe", name, arguments: {} }],
		});
		const cases: Array<{
			name: string;
			responses: MockResponse[];
			outcome: "error" | "end_turn" | "refusal" | "max_tokens";
			retry?: boolean;
			text?: string[];
			nextPrompt?: boolean;
			toolStatus?: "completed" | "failed";
		}> = [
			{
				name: "permanent quota failure",
				responses: [quotaFailure],
				outcome: "error",
				text: [quotaFailure.errorMessage],
			},
			{
				name: "provider failure without error text",
				responses: [{ stopReason: "error", errorMessage: "" }],
				outcome: "error",
				text: [],
				nextPrompt: true,
			},
			{
				name: "refused provider connection",
				responses: [
					{ stopReason: "error", errorMessage: "Couldn't connect to the API host (connection refused)." },
				],
				outcome: "error",
			},
			{ name: "retry exhaustion", responses: [transientError, transientError], retry: true, outcome: "error" },
			{ name: "retry recovery", responses: [transientError, answer], retry: true, outcome: "end_turn" },
			{
				name: "provider failure after a completed tool",
				responses: [toolCall("probe"), quotaFailure],
				outcome: "error",
				toolStatus: "completed",
			},
			{
				name: "successful response after a failed tool",
				responses: [toolCall("missing_tool"), answer],
				outcome: "end_turn",
				toolStatus: "failed",
			},
			{
				name: "model refusal",
				responses: [{ stopReason: "error", errorMessage: "The model refused to answer." }],
				outcome: "refusal",
			},
			{
				name: "structured content filter without error text",
				responses: [{ stopReason: "error", stopDetails: { type: "sensitive" }, errorMessage: "" }],
				outcome: "refusal",
			},
			{
				name: "model token limit",
				responses: [{ stopReason: "length", content: ["Partial answer."] }],
				outcome: "max_tokens",
			},
		];

		it.each(cases)(
			"reports $outcome for $name",
			async ({ responses, outcome, retry, text, nextPrompt, toolStatus }) => {
				const cwd = harnessDir().path();
				const probe: AgentTool = {
					name: "probe",
					label: "Probe",
					description: "Return a result",
					parameters: type({}),
					execute: async () => ({ content: [{ type: "text", text: "Tool succeeded." }], details: undefined }),
				};
				const { session, mock } = createTestSession({
					responses: nextPrompt ? [...responses, answer] : responses,
					sessionManager: SessionManager.inMemory(cwd),
					settings: {
						"retry.enabled": retry ?? false,
						"retry.baseDelayMs": 5,
						"retry.maxDelayMs": 100,
						"retry.maxRetries": 1,
						"retry.modelFallback": false,
					},
					tools: [probe],
					config: { toolRegistry: new Map([[probe.name, probe]]) },
				});
				const updates: SessionUpdate[] = [];
				const clientToAgent = new TransformStream<Uint8Array>();
				const agentToClient = new TransformStream<Uint8Array>();
				const client = new ClientSideConnection(
					() => ({
						requestPermission: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }),
						sessionUpdate: async ({ update }) => void updates.push(update),
					}),
					ndJsonStream(clientToAgent.writable, agentToClient.readable),
				);
				const server = createAcpConnection(
					ndJsonStream(agentToClient.writable, clientToAgent.readable),
					async () => session,
				);
				try {
					await client.initialize({ protocolVersion: 1, clientCapabilities: {} });
					const { sessionId } = await client.newSession({ cwd, mcpServers: [] });
					const prompt = () => client.prompt({ sessionId, prompt: [{ type: "text", text: "Respond." }] });
					if (outcome === "error") {
						await expect(prompt()).rejects.toMatchObject({
							code: -32603,
							data: { provider: mock.provider, model: mock.id },
						});
					} else {
						expect((await prompt()).stopReason).toBe(outcome);
					}
					expect(mock.calls).toHaveLength(responses.length);
					const chunks = updates.flatMap(update =>
						update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
							? [update.content.text]
							: [],
					);
					if (text !== undefined) expect(chunks).toEqual(text);
					if (outcome === "end_turn") expect(chunks.at(-1)).toBe("Final answer.");
					if (toolStatus) expect(toolUpdates(updates, "toolu_probe").at(-1)?.status).toBe(toolStatus);
					if (nextPrompt) {
						// A rejected prompt releases the turn so a client can prompt again.
						expect((await prompt()).stopReason).toBe("end_turn");
					}
					await client.closeSession({ sessionId });
				} finally {
					await clientToAgent.writable.close();
					await server.closed;
					await agentToClient.writable.close();
					await client.closed;
				}
			},
		);
	});

	it("replays assistant tool calls and matching results without duplicating the start", async () => {
		const { updates } = await replay([
			userMessage("run tests"),
			{
				...makeAssistantMessage(""),
				content: [{ type: "toolCall", id: "toolu_bash", name: "bash", arguments: { command: "npm test" } }],
				stopReason: "toolUse",
			},
			toolResult("toolu_bash", "bash", "tests passed"),
		]);
		const tool = toolUpdates(updates, "toolu_bash");
		const starts = tool.filter(update => update.sessionUpdate === "tool_call");
		expect(starts).toEqual([
			expect.objectContaining({
				rawInput: { command: "npm test" },
				content: expect.arrayContaining([{ type: "content", content: { type: "text", text: "$ npm test" } }]),
			}),
		]);
		expect(
			tool.filter(update => update.sessionUpdate === "tool_call_update" && update.status === "completed"),
		).toEqual([
			expect.objectContaining({
				content: expect.arrayContaining([{ type: "content", content: { type: "text", text: "tests passed" } }]),
			}),
		]);
	});

	it("replays recorded tool intents as _meta.intent", async () => {
		const { updates } = await replay([
			userMessage("run tests"),
			{
				...makeAssistantMessage(""),
				content: [
					{
						type: "toolCall",
						id: "toolu_bash",
						name: "bash",
						arguments: { command: "npm test" },
						intent: "Running tests",
					},
					{ type: "toolCall", id: "toolu_read", name: "read", arguments: { path: "a.ts" } },
				],
				stopReason: "toolUse",
			},
			toolResult("toolu_bash", "bash", "tests passed"),
		]);
		const [bash] = toolUpdates(updates, "toolu_bash").filter(update => update.sessionUpdate === "tool_call");
		expect(bash).toMatchObject({ title: "$ npm test", _meta: { intent: "Running tests" } });
		const [read] = toolUpdates(updates, "toolu_read").filter(update => update.sessionUpdate === "tool_call");
		expect(read?._meta?.intent).toBeUndefined();
	});

	it("does not replay internal peer messages to ACP clients", async () => {
		const { updates } = await replay([
			userMessage("Delegate this task"),
			{
				...makeAssistantMessage(""),
				content: [
					{
						type: "toolCall",
						id: "toolu_hub",
						name: "write",
						arguments: { path: "agent://Scout", content: "Private coordination" },
					},
				],
				stopReason: "toolUse",
			},
			toolResult("toolu_hub", "write", "Delivered to Scout."),
		]);
		expect(toolUpdates(updates, "toolu_hub")).toEqual([]);
	});

	it("preserves tool_use input payloads when replaying assistant tool calls", async () => {
		const { updates } = await replay([
			userMessage("use custom tool"),
			{
				...makeAssistantMessage(""),
				content: [{ type: "tool_use", id: "toolu_custom", name: "custom_tool", input: "raw custom payload" }],
				stopReason: "toolUse",
			} as unknown as StoredMessage,
		]);
		expect(toolUpdates(updates, "toolu_custom")[0]).toMatchObject({
			sessionUpdate: "tool_call",
			rawInput: "raw custom payload",
		});
	});

	it("does not replay the silent-abort marker as a message chunk", async () => {
		const { harness } = await replay([
			userMessage("start"),
			{ ...makeAssistantMessage(""), content: [], stopReason: "aborted", errorMessage: SILENT_ABORT_MARKER },
		]);
		expect(chunkTexts(harness)).not.toContain(SILENT_ABORT_MARKER);
	});

	const todoPhases = (tasks: Array<{ content: string; status: string }>, name = "Work") =>
		tasks.length > 0 ? [{ name, tasks }] : [];

	it("emits ACP plan updates from live todo results", async () => {
		const { harness, sessionId, session } = await openSession();
		const todoEnd = (toolCallId: string, tasks: Array<{ content: string; status: string }>) => ({
			type: "tool_execution_end",
			toolCallId,
			toolName: "todo",
			isError: false,
			result: { content: [{ type: "text", text: "updated" }], details: { phases: todoPhases(tasks) } },
		});
		scriptPrompt(session, () =>
			session.emit(
				todoEnd("todo_1", [
					{ content: "Fix bug", status: "in_progress" },
					{ content: "Run tests", status: "completed" },
				]),
				todoEnd("todo_empty", []),
				{ type: "agent_end", messages: [] },
			),
		);
		await promptText(harness, sessionId, "write todos");

		expect(updatesOf(harness, "plan")).toEqual([
			{
				sessionUpdate: "plan",
				entries: [
					{ content: "Fix bug", priority: "medium", status: "in_progress" },
					{ content: "Run tests", priority: "medium", status: "completed" },
				],
			},
			{ sessionUpdate: "plan", entries: [] },
		]);
		expectAcpNotifications(harness.updates);
	});

	it("replays todo tool results as ACP plan updates", async () => {
		const { updates } = await replay([
			toolResult("todo_replay", "todo", "updated", {
				phases: todoPhases([{ content: "Restore plan", status: "pending" }], "Replay"),
			}),
		]);
		expect(updates).toContainEqual({
			sessionUpdate: "plan",
			entries: [{ content: "Restore plan", priority: "medium", status: "pending" }],
		});
	});

	it("refreshes task agent descriptions on ACP /reload keep", async () => {
		const harness = await createHarness();
		const agentFile = path.join(harness.cwdA, ".omp", "agents", "acp-reload-agent.md");
		const agentDefinition = (version: string) =>
			`---\nname: acp-reload-agent\ndescription: ${version}\n---\nACP reload agent.\n`;
		await Bun.write(agentFile, agentDefinition("VERSION_ONE"));
		const taskTool = await TaskTool.create({
			cwd: harness.cwdA,
			hasUI: false,
			settings: Settings.isolated({}),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		} as unknown as ToolSession);
		expect(taskTool.description).toContain("VERSION_ONE");
		const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });

		await Bun.write(agentFile, agentDefinition("VERSION_TWO"));
		await promptText(harness, created.sessionId, "/reload keep");
		expect(taskTool.description).toContain("VERSION_TWO");
		expect(taskTool.description).not.toContain("VERSION_ONE");
	});

	const advertisedCommands = (harness: AgentHarness, sessionId: string) =>
		updatesOf(harness, "available_commands_update", sessionId).at(-1)?.availableCommands ?? [];

	it("advertises ACP-safe builtins and skill commands", async () => {
		const { harness, sessionId, session } = await openSession();
		await addSkill(harness, session, "sample", "# Sample\nDo work.\n");
		await promptText(harness, sessionId, "/reload keep");

		const names = advertisedCommands(harness, sessionId).map(command => command.name);
		expect(names).toEqual(expect.arrayContaining(["fast", "plan", "retry", "force", "handoff", "skill:sample"]));
		const hidden = ["settings", "copy", "loop", "login", "new", "fork", "btw", "delete", "resume"];
		hidden.push("agents", "extensions", "hotkeys");
		expect(names.filter(name => hidden.includes(name))).toEqual([]);
	});

	it("includes extension-registered commands in available_commands_update and excludes ACP-builtin collisions", async () => {
		const { harness, sessionId, session } = await openSession({ extensionRunners: true });
		// Extension command colliding with a custom TS command; extension wins (dispatch order).
		session.customCommands = [{ command: { name: "my-ext-cmd", description: "Custom TS version" } }];
		const file = path.join(harness.cwdA, "commands.ts");
		const source = (description: string) => `export default pi => {
			const register = (name, description) => pi.registerCommand(name, { description, handler: async () => {} });
			register("my-ext-cmd", ${JSON.stringify(description)});
			register("fast", "Would shadow builtin");
			register("model:foo", "Colon-shadowed by /model");
		};`;
		const load = () => loadExtensions([file], harness.cwdA);
		const runner = session.extensionRunner!;
		await Bun.write(file, source("Original extension command"));
		await runner.addExtensions((await load()).extensions);
		runner.setExtensionReloader(async () => load);

		await Bun.write(file, source("Extension command"));
		await promptText(harness, sessionId, "/reload");

		const commands = advertisedCommands(harness, sessionId);
		const names = commands.map(command => command.name);
		expect(commands.find(command => command.name === "my-ext-cmd")?.description).toBe("Extension command");
		expect(names.filter(name => name === "fast")).toHaveLength(1);
		expect(names).not.toContain("model:foo");
	});

	it("executes skill commands through custom skill messages", async () => {
		const { harness, sessionId, session } = await openSession();
		const skillDir = await addSkill(harness, session, "sample", "# Sample\nDo work.\n");
		await promptText(harness, sessionId, "/skill:sample extra context");

		expect(session.promptCalls).toEqual([]);
		expect(session.customMessages).toHaveLength(1);
		const { customType, content } = session.customMessages[0]!;
		expect(customType).toBe("skill-prompt");
		expect(content).toContain("# Sample\nDo work.");
		expect(content).toContain(`[Skill directory: ${skillDir}]`);
		expect(content).toContain("User: extra context");
		expect(session.customMessageOptions[0]).toEqual({ streamingBehavior: "steer" });
	});

	it("keeps prompt image blocks on a skill command's custom message", async () => {
		const { harness, sessionId, session } = await openSession();
		await addSkill(harness, session, "probe", "# Probe\nName the color.\n");
		const image = { type: "image" as const, mimeType: "image/png", data: "cmVk" };
		await harness.agent.prompt({
			sessionId,
			prompt: [image, { type: "text", text: "/skill:probe notes.ts. What color is the image?" }],
		});

		expect(session.promptCalls).toEqual([]);
		const content = session.customMessages[0]?.content;
		if (!Array.isArray(content)) throw new Error("expected skill message content to carry the image block");
		expect(content[0]?.type === "text" && content[0].text).toContain("User: notes.ts. What color is the image?");
		expect(content.slice(1)).toEqual([image]);
	});

	it("auto-cancels an in-progress turn and queues a new prompt when called mid-flight", async () => {
		const { harness, sessionId, session } = await openSession();
		const abort = blockAbort(session);
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = promptText(harness, sessionId, "long running");
		await Bun.sleep(0);
		expect(session.promptCalls).toEqual(["long running"]);

		const secondPrompt = promptText(harness, sessionId, "overlap");
		expect((await firstPrompt).stopReason).toBe("cancelled");
		await abort.started;
		// The queued prompt waits for abort cleanup.
		await Bun.sleep(0);
		expect(session.promptCalls).toEqual(["long running"]);

		abort.release();
		await Bun.sleep(0);
		expect(session.promptCalls).toEqual(["long running", "overlap"]);
		finishPrompt();
		expect((await secondPrompt).stopReason).toBe("end_turn");
	});

	it("closes the ACP session when implicit cancel cleanup times out", async () => {
		const { harness, sessionId, session } = await openSession();
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		session.abort = () => new Promise<void>(() => undefined);
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = promptText(harness, sessionId, "long running");
		await Bun.sleep(0);
		const queued = rejection(promptText(harness, sessionId, "overlap"));
		expect((await firstPrompt).stopReason).toBe("cancelled");
		expect(await queued).toMatchObject({ code: -32002 });

		await until(() => session.disposed);
		expect(session.disposed).toBe(true);
		await expect(promptText(harness, sessionId, "after stuck implicit cancel")).rejects.toMatchObject({
			code: -32002,
		});
		finishPrompt();
	});

	it("resolves a prompt queued at cancel time as cancelled without starting it", async () => {
		const { harness, sessionId, session } = await openSession();
		// Only the live turn's cancel abort parks; the queued prompt's pre-start cleanup aborts resolve.
		let abortCalls = 0;
		const firstAbortBlocked = Promise.withResolvers<void>();
		session.abort = async () => {
			if (++abortCalls === 1) await firstAbortBlocked.promise;
			session.isStreaming = false;
		};
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = promptText(harness, sessionId, "long running");
		await until(() => session.promptCalls.length > 0);
		const firstCancel = harness.agent.cancel({ sessionId });
		await until(() => abortCalls > 0);
		expect(abortCalls).toBe(1);

		// Arrives while the first turn's cleanup is in flight; a second cancel must mark it and reuse
		// the first cleanup's barrier instead of starting another abort.
		const secondPrompt = promptText(harness, sessionId, "queued behind the running turn");
		await Bun.sleep(0);
		const secondCancel = harness.agent.cancel({ sessionId });
		await Bun.sleep(20);
		expect(abortCalls).toBe(1);

		firstAbortBlocked.resolve();
		finishPrompt();
		expect((await firstPrompt).stopReason).toBe("cancelled");
		expect((await secondPrompt).stopReason).toBe("cancelled");
		expect(session.promptCalls).toEqual(["long running"]);
		await Promise.all([firstCancel, secondCancel]);
	});

	it("aborts an autonomous run when cancel arrives with no client promptTurn", async () => {
		const { harness, sessionId, session } = await openSession();
		const abortReasons: Array<string | undefined> = [];
		session.abort = async options => {
			abortReasons.push(options?.reason);
			session.isStreaming = false;
		};
		session.isStreaming = true;
		await harness.agent.cancel({ sessionId });
		expect(abortReasons).toEqual([USER_INTERRUPT_LABEL]);
		expect(session.isStreaming).toBe(false);
	});

	it("closes the session when a cancelled pre-start prompt's cleanup times out", async () => {
		const { harness, sessionId, session } = await openSession();
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		// The live turn's abort resolves; the queued prompt's own pre-start cleanup hangs.
		let abortCalls = 0;
		session.abort = async () => {
			session.isStreaming = false;
			if (++abortCalls >= 2) await new Promise<void>(() => undefined);
		};
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = promptText(harness, sessionId, "long running");
		await until(() => session.promptCalls.length > 0);
		const secondPrompt = promptText(harness, sessionId, "queued behind the running turn");
		await harness.agent.cancel({ sessionId });
		finishPrompt();

		expect((await firstPrompt).stopReason).toBe("cancelled");
		expect((await secondPrompt).stopReason).toBe("cancelled");
		await until(() => session.disposed, 40, 5);
		expect(session.disposed).toBe(true);
	});

	it("closes the ACP session and rejects queued prompts when cancel cleanup times out", async () => {
		const { harness, sessionId, session } = await openSession();
		harness.agent.setCancelCleanupTimeoutForTesting(10);
		session.abort = () => new Promise<void>(() => undefined);
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = promptText(harness, sessionId, "stuck cancel");
		await Bun.sleep(0);
		const cancelPrompt = harness.agent.cancel({ sessionId });
		expect(await settlesThisTick(firstPrompt)).toBe(true);
		const queued = rejection(promptText(harness, sessionId, "queued after stuck cancel"));
		await expect(cancelPrompt).resolves.toBeUndefined();
		expect(await queued).toMatchObject({ code: -32002 });
		expect(session.disposed).toBe(true);
		expect(session.promptCalls).toEqual(["stuck cancel"]);
		await expect(promptText(harness, sessionId, "after stuck cancel")).rejects.toMatchObject({ code: -32002 });
		finishPrompt();
	});

	it("suppresses late updates after cancel and waits cleanup before the next prompt", async () => {
		const { harness, sessionId, session } = await openSession();
		const abort = blockAbort(session);
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = promptText(harness, sessionId, "cancel me");
		await Bun.sleep(0);
		const beforeCancel = harness.updates.length;
		const cancelPrompt = harness.agent.cancel({ sessionId });
		await abort.started;
		expect(await settlesThisTick(firstPrompt)).toBe(true);
		expect((await firstPrompt).stopReason).toBe("cancelled");

		session.emit(textDelta(makeAssistantMessage("late"), "late"));
		expect(harness.updates).toHaveLength(beforeCancel);

		const secondPrompt = promptText(harness, sessionId, "after cancel");
		await Bun.sleep(0);
		expect(session.promptCalls).toEqual(["cancel me"]);
		abort.release();
		await cancelPrompt;
		finishPrompt();
		await secondPrompt;
		expect(session.promptCalls).toEqual(["cancel me", "after cancel"]);
	});

	it("gates closeSession and rejects fork while cancel cleanup is pending", async () => {
		const { harness, sessionId, session } = await openSession();
		const abort = blockAbort(session);
		const finishPrompt = holdPromptStreaming(session);

		const firstPrompt = promptText(harness, sessionId, "cancel before close");
		await Bun.sleep(0);
		const cancelPrompt = harness.agent.cancel({ sessionId });
		await abort.started;
		await firstPrompt;

		await expect(
			harness.agent.unstable_forkSession({ sessionId, cwd: harness.cwdA, mcpServers: [] }),
		).rejects.toThrow("ACP session fork is unavailable while a prompt is in progress");
		const closePrompt = harness.agent.closeSession({ sessionId });
		await Bun.sleep(0);
		expect(session.disposed).toBe(false);

		abort.release();
		await cancelPrompt;
		await closePrompt;
		expect(session.disposed).toBe(true);
		finishPrompt();
	});

	it("keeps a cancelled bare rename from updating or settling its successor", async () => {
		const { harness, sessionId, session } = await openSession();
		const inferences = [0, 1].map(() => ({
			started: Promise.withResolvers<void>(),
			title: Promise.withResolvers<string | null>(),
		}));
		const titleSignals: Array<AbortSignal | undefined> = [];
		try {
			await session.sessionManager.setSessionName("Original title", "user");
			session.sessionManager.appendMessage(
				userMessage("Investigate why cancelling a generated session title interrupts the next rename request."),
			);
			Object.assign(session, {
				messages: session.sessionManager.buildSessionContext().messages,
				titleGenerationSignal: new AbortController().signal,
				renameTitle: (_title?: string, signal?: AbortSignal) => {
					// A generating rename reserves a title revision, as `AgentSession.renameTitle` does.
					session.sessionManager.reserveTitleRevision();
					const inference = inferences[titleSignals.length]!;
					titleSignals.push(signal);
					inference.started.resolve();
					// Ignores abort so a cancelled inference can return late.
					return inference.title.promise;
				},
			});

			const firstPrompt = promptText(harness, sessionId, "/rename");
			await Promise.race([inferences[0]!.started.promise, firstPrompt]);
			await harness.agent.cancel({ sessionId });
			expect((await firstPrompt).stopReason).toBe("cancelled");
			expect(titleSignals[0]?.aborted).toBe(true);

			const secondPrompt = promptText(harness, sessionId, "/rename");
			await Promise.race([inferences[1]!.started.promise, secondPrompt]);
			expect(titleSignals[1]?.aborted).toBe(false);
			const before = harness.updates.length;

			inferences[0]!.title.resolve("Cancelled title");
			expect(await settlesThisTick(secondPrompt)).toBe(false);
			expect(session.sessionManager.getSessionName()).toBe("Original title");
			expect(updatesOf(harness, "session_info_update", sessionId, before)).toEqual([]);
			expect(chunkTexts(harness, sessionId, before)).toEqual([]);

			inferences[1]!.title.resolve("Rename cancellation isolation");
			expect((await secondPrompt).stopReason).toBe("end_turn");
			expect(session.sessionManager.getSessionName()).toBe("Rename cancellation isolation");
			expect(updatesOf(harness, "session_info_update", sessionId, before).filter(update => update.title)).toEqual([
				{
					sessionUpdate: "session_info_update",
					title: "Rename cancellation isolation",
				},
			]);
		} finally {
			for (const inference of inferences) {
				inference.started.resolve();
				inference.title.resolve(null);
			}
		}
	});

	it("accepts a new prompt after Python's five-second interrupt escalation", async () => {
		const { harness, sessionId, session } = await openSession();
		const abortRelease = Promise.withResolvers<void>();
		const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		session.abort = async () => {
			await abortRelease.promise;
			session.isStreaming = false;
		};
		const finishPrompt = holdPromptStreaming(session);
		const heldPrompt = session.prompt;
		session.prompt = async text => {
			started[session.promptCalls.length]?.resolve();
			return heldPrompt(text);
		};

		const firstPrompt = promptText(harness, sessionId, "interrupt a stuck Python cell");
		await started[0]!.promise;
		vi.useFakeTimers();
		try {
			const cancelPrompt = harness.agent.cancel({ sessionId });
			expect((await firstPrompt).stopReason).toBe("cancelled");
			vi.advanceTimersByTime(5_200);
			abortRelease.resolve();
			await cancelPrompt;
			expect(session.disposed).toBe(false);

			const secondPrompt = promptText(harness, sessionId, "continue after interrupt escalation");
			await started[1]!.promise;
			finishPrompt();
			expect((await secondPrompt).stopReason).toBe("end_turn");
		} finally {
			abortRelease.resolve();
			finishPrompt();
		}
	});

	it("emits terminal failed tool_call_update for open tool calls on session/cancel and clears toolArgsById", async () => {
		const { harness, sessionId, session } = await openSession();
		const finishPrompt = holdPromptStreaming(session);
		const heldPrompt = session.prompt;
		const toolStarted = Promise.withResolvers<void>();
		session.prompt = async text => {
			session.emit({
				type: "tool_execution_start",
				toolCallId: "tc-open-1",
				toolName: "bash",
				args: { command: "sleep 10" },
			});
			toolStarted.resolve();
			return heldPrompt(text);
		};

		const promptPromise = promptText(harness, sessionId, "run slow tool");
		await toolStarted.promise;
		const beforeCancel = harness.updates.length;

		await harness.agent.cancel({ sessionId });
		expect((await promptPromise).stopReason).toBe("cancelled");

		const cancelUpdates = updatesOf(harness, "tool_call_update", sessionId, beforeCancel);
		expect(cancelUpdates).toEqual([
			{
				sessionUpdate: "tool_call_update",
				toolCallId: "tc-open-1",
				status: "failed",
			},
		]);
		expectAcpNotifications(harness.updates.slice(beforeCancel));

		// A second cancel must not re-emit terminal updates for the already cleared tool call.
		const afterCancel = harness.updates.length;
		await harness.agent.cancel({ sessionId });
		expect(updatesOf(harness, "tool_call_update", sessionId, afterCancel)).toEqual([]);
		finishPrompt();
	});
	it("bounds hung sessionUpdate tool_call_update notifications within cancelCleanupTimeoutMs", async () => {
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: notification => {
				if (
					notification.update.sessionUpdate === "tool_call_update" &&
					notification.update.toolCallId === "tc-hung-1" &&
					notification.update.status === "failed"
				) {
					return Promise.withResolvers<void>().promise;
				}
			},
		});
		const finishPrompt = holdPromptStreaming(session);
		const heldPrompt = session.prompt;
		const toolStarted = Promise.withResolvers<void>();
		session.prompt = async text => {
			session.emit({
				type: "tool_execution_start",
				toolCallId: "tc-hung-1",
				toolName: "bash",
				args: { command: "sleep 10" },
			});
			toolStarted.resolve();
			return heldPrompt(text);
		};

		const promptPromise = promptText(harness, sessionId, "run slow tool");
		await toolStarted.promise;

		vi.useFakeTimers();
		const cancelPromise = harness.agent.cancel({ sessionId });
		vi.advanceTimersByTime(10_000);
		await expect(cancelPromise).resolves.toBeUndefined();
		expect((await promptPromise).stopReason).toBe("cancelled");
		finishPrompt();
		vi.useRealTimers();
		const followUpStarted = Promise.withResolvers<void>();
		const finishFollowUp = holdPromptStreaming(session);
		const heldFollowUp = session.prompt;
		session.prompt = async text => {
			followUpStarted.resolve();
			return heldFollowUp(text);
		};
		const followUpPromise = promptText(harness, sessionId, "follow up");
		await followUpStarted.promise;
		finishFollowUp();
		expect((await followUpPromise).stopReason).toBe("end_turn");
	});

	describe("bash display terminals", () => {
		type Meta = Record<string, { terminal_id: string; data?: string; exit_code?: number | null } | undefined>;
		const metaOf = (update: SessionUpdate) => (update._meta ?? {}) as Meta;
		const DISPLAY = { _meta: { terminal_output: true } };
		const start = (toolCallId: string) =>
			({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command: "build" } }) as const;
		const finish = (toolCallId: string, result: unknown, isError = false) =>
			({ type: "tool_execution_end", toolCallId, toolName: "bash", result, isError }) as const;
		const textResult = (text: string, details: Record<string, unknown> = {}) => ({
			content: [{ type: "text", text }],
			details,
		});

		/** Runs one prompt whose agent work is `work`, and returns the bash call's updates in wire order. */
		async function runTurn(
			clientCapabilities: ClientCapabilities,
			work: (session: FakeAgentSession, open: () => ((chunk: string) => void) | undefined) => void,
		) {
			const { harness, sessionId, session } = await openSession({ clientCapabilities });
			const finishTurn = holdPromptStreaming(session);
			const heldPrompt = session.prompt;
			const worked = Promise.withResolvers<void>();
			session.prompt = async text => {
				work(session, () => session.clientBridge?.openToolOutput?.("tc-1"));
				worked.resolve();
				return heldPrompt(text);
			};
			const prompt = promptText(harness, sessionId, "go");
			await worked.promise;
			finishTurn();
			await prompt;
			return toolUpdates(
				harness.updates.map(n => n.update),
				"tc-1",
			);
		}

		it("creates the terminal on the tool_call, streams each chunk once, then reports the exit code", async () => {
			const updates = await runTurn(DISPLAY, (session, open) => {
				// The run can print before the start event was handled; that output must not be lost.
				const write = open()!;
				write("early\n");
				session.emit(start("tc-1"));
				write("la");
				write("te\n");
				session.emit(finish("tc-1", textResult("early\nlate\n[exit code 3]", { exitCode: 3 }), true));
				write("after exit\n");
			});

			expect(updates[0]!.sessionUpdate).toBe("tool_call");
			const terminalId = metaOf(updates[0]!).terminal_info!.terminal_id;
			expect(updates[0]!.content).toEqual([{ type: "terminal", terminalId }]);
			expect(updates.flatMap(update => metaOf(update).terminal_output?.data ?? [])).toEqual(["early\n", "late\n"]);
			const last = updates.at(-1)!;
			expect(last).toMatchObject({ status: "failed", content: [{ type: "terminal", terminalId }] });
			expect(metaOf(last).terminal_exit).toMatchObject({ terminal_id: terminalId, exit_code: 3 });
		});

		it("keeps color across split chunks but never forwards sequences that reach past the card", async () => {
			const updates = await runTurn(DISPLAY, (session, open) => {
				session.emit(start("tc-1"));
				const write = open()!;
				for (const chunk of [
					"\x1b[3",
					"2mgreen\x1b[0m\r\x1b[K",
					"\x1b]52;c;c2Vj",
					"cmV0\x07",
					"\x1b]0;title\x1b",
					"\\\x1b[?1049h\x1b[6n\x07ok\n",
				]) {
					write(chunk);
				}
				session.emit(finish("tc-1", textResult("green\nok")));
			});
			const output = updates.map(update => metaOf(update).terminal_output?.data ?? "").join("");
			expect(output).toBe("\x1b[32mgreen\x1b[0m\r\x1b[Kok\n");
		});

		it("does not repeat the output in progress updates the terminal already covers", async () => {
			const updates = await runTurn(DISPLAY, (session, open) => {
				session.emit(start("tc-1"));
				open()!("line\n");
				session.emit({
					type: "tool_execution_update",
					toolCallId: "tc-1",
					toolName: "bash",
					args: { command: "build" },
					partialResult: textResult("line"),
				});
				session.emit(finish("tc-1", textResult("line")));
			});
			const progress = updates.find(update => "status" in update && update.status === "in_progress");
			expect(progress).toBeDefined();
			expect(progress).not.toHaveProperty("rawOutput");
			expect(updates.at(-1)).toMatchObject({ status: "completed", rawOutput: textResult("line") });
		});

		it("bounds one update when a command floods, and says that output was skipped", async () => {
			const updates = await runTurn(DISPLAY, (session, open) => {
				session.emit(start("tc-1"));
				const write = open()!;
				for (let i = 0; i < 50_000; i++) write(`\x1b[31mline ${i}\x1b[0m\n`);
				session.emit(finish("tc-1", textResult("tail")));
			});
			const output = updates.flatMap(update => metaOf(update).terminal_output?.data ?? []);
			expect(Math.max(...output.map(data => data.length))).toBeLessThan(70_000);
			expect(output.join("")).toContain("output skipped");
			expect(output.join("")).toEndWith("\x1b[31mline 49999\x1b[0m\n");
		});

		it("shows the result text when nothing was streamed", async () => {
			const updates = await runTurn(DISPLAY, session => {
				session.emit(start("tc-1"));
				session.emit(finish("tc-1", textResult("token=[redacted]")));
			});
			expect(metaOf(updates.at(-1)!).terminal_output?.data).toBe("token=[redacted]");
			expect(metaOf(updates.at(-1)!).terminal_exit?.exit_code).toBe(0);
		});

		it("keeps a backgrounded command's terminal live and ends it with the turn", async () => {
			const updates = await runTurn(DISPLAY, (session, open) => {
				session.emit(start("tc-1"));
				const write = open()!;
				write("one\n");
				session.emit(
					finish("tc-1", textResult("one", { async: { state: "running", jobId: "bash_1", type: "bash" } })),
				);
				write("two\n");
			});
			const output = updates.flatMap(update => metaOf(update).terminal_output?.data ?? []);
			expect(output[0]).toBe("one\n");
			expect(output[1]).toContain("bash_1");
			expect(output[2]).toBe("two\n");
			const exits = updates.filter(update => metaOf(update).terminal_exit);
			expect(exits).toEqual([updates.at(-1)!]);
			expect(metaOf(exits[0]!).terminal_exit?.exit_code).toBeNull();
		});

		it("sends plain text to a client that only offers to run terminals itself", async () => {
			const updates = await runTurn({ terminal: true }, (session, open) => {
				session.emit(start("tc-1"));
				expect(open()).toBeUndefined();
				session.emit(finish("tc-1", textResult("done")));
			});
			expect(updates.every(update => !metaOf(update).terminal_info && !metaOf(update).terminal_exit)).toBe(true);
			expect(updates.at(-1)!.content).toContainEqual({ type: "content", content: { type: "text", text: "done" } });
		});
	});

	it("does not re-open backgrounded tool calls on in_progress update and clears openToolCallIds across turns", async () => {
		const { harness, sessionId, session } = await openSession();
		const finishTurn1 = holdPromptStreaming(session);
		const heldPrompt = session.prompt;
		const turn1Ready = Promise.withResolvers<void>();
		session.prompt = async text => {
			session.emit({
				type: "tool_execution_start",
				toolCallId: "tc-bg-1",
				toolName: "bash",
				args: { command: "sleep 10" },
			});
			session.emit({
				type: "tool_execution_end",
				toolCallId: "tc-bg-1",
				toolName: "bash",
				result: {
					content: [{ type: "text", text: "backgrounded" }],
					details: { async: { state: "running", jobId: "j1" } },
				},
				isError: false,
			});
			session.emit({
				type: "tool_execution_update",
				toolCallId: "tc-bg-1",
				toolName: "bash",
				partialResult: {
					content: [{ type: "text", text: "still running" }],
					details: { async: { state: "running", jobId: "j1" } },
				},
			});
			turn1Ready.resolve();
			return heldPrompt(text);
		};

		const turn1Promise = promptText(harness, sessionId, "run bg tool");
		await turn1Ready.promise;

		const beforeCancel1 = harness.updates.length;
		await harness.agent.cancel({ sessionId });
		expect((await turn1Promise).stopReason).toBe("cancelled");
		expect(updatesOf(harness, "tool_call_update", sessionId, beforeCancel1)).toEqual([]);
		finishTurn1();

		// Turn 2: a fresh prompt + cancel must not re-emit Turn 1's tc-bg-1.
		const finishTurn2 = holdPromptStreaming(session);
		const turn2Started = Promise.withResolvers<void>();
		session.prompt = async text => {
			turn2Started.resolve();
			return heldPrompt(text);
		};
		const turn2Promise = promptText(harness, sessionId, "second turn");
		await turn2Started.promise;
		const beforeCancel2 = harness.updates.length;
		await harness.agent.cancel({ sessionId });
		expect((await turn2Promise).stopReason).toBe("cancelled");
		expect(updatesOf(harness, "tool_call_update", sessionId, beforeCancel2)).toEqual([]);
		finishTurn2();
	});

	it("does not emit failed tool_call_update for suppressed agent:// calls or completed calls with in-flight delivery", async () => {
		const releaseCompletedDelivery = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: notification => {
				if (
					notification.update.sessionUpdate === "tool_call_update" &&
					notification.update.toolCallId === "tc-done-1" &&
					notification.update.status === "completed"
				) {
					return releaseCompletedDelivery.promise;
				}
			},
		});
		// The cancelled response waits for accepted updates up to this bound; the client holds one.
		harness.agent.setCancelCleanupTimeoutForTesting(20);
		const finishPrompt = holdPromptStreaming(session);
		const heldPrompt = session.prompt;
		const eventsEmitted = Promise.withResolvers<void>();

		session.prompt = async text => {
			session.emit({
				type: "tool_execution_start",
				toolCallId: "tc-agent-suppressed",
				toolName: "write",
				args: { path: "agent://peer-1", content: "hi" },
			});
			session.emit({
				type: "tool_execution_start",
				toolCallId: "tc-done-1",
				toolName: "bash",
				args: { command: "echo ok" },
			});
			session.emit({
				type: "tool_execution_end",
				toolCallId: "tc-done-1",
				toolName: "bash",
				result: { content: [{ type: "text", text: "ok" }] },
				isError: false,
			});
			eventsEmitted.resolve();
			return heldPrompt(text);
		};

		const promptPromise = promptText(harness, sessionId, "run suppressed and completed tools");
		await eventsEmitted.promise;
		const beforeCancel = harness.updates.length;

		await harness.agent.cancel({ sessionId });
		expect((await promptPromise).stopReason).toBe("cancelled");
		releaseCompletedDelivery.resolve();

		const failedUpdates = updatesOf(harness, "tool_call_update", sessionId, beforeCancel).filter(
			update => update.status === "failed",
		);
		expect(failedUpdates).toEqual([]);
		finishPrompt();
	});

	it("maps agent-busy rejections to a typed session_busy error instead of internalError", async () => {
		const { harness, sessionId, session } = await openSession();
		// An autonomous turn streams without an owning ACP promptTurn, so no implicit cancel fires.
		session.isStreaming = true;
		session.prompt = async () => {
			throw new AgentBusyError();
		};
		const error = await rejection(promptText(harness, sessionId, "ping during autonomous turn"));
		expect(error).toBeInstanceOf(RequestError);
		expect(error).toMatchObject({ code: -32003, data: { reason: "session_busy", hint: "steer|followUp|wait" } });
		expect((error as RequestError).message).toContain("already processing");
	});

	/** Blocks `waitForIdle` until released; `blocked` resolves when it is first entered. */
	function blockIdle(session: FakeAgentSession) {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		session.waitForIdleBlocker = async () => {
			blocked.resolve();
			await release.promise;
		};
		return { blocked: blocked.promise, release: () => release.resolve() };
	}

	it("skips async-delivery drain passes when cancelled during the agent end idle wait", async () => {
		const { harness, sessionId, session } = await openSession();
		const idle = blockIdle(session);
		let drainCalls = 0;
		session.asyncJobDrain = async () => {
			drainCalls++;
			return true;
		};
		const prompt = promptText(harness, sessionId, "cancel during idle");
		await idle.blocked;
		try {
			await harness.agent.cancel({ sessionId });
			idle.release();
			expect((await prompt).stopReason).toBe("cancelled");
			expect(drainCalls).toBe(0);
		} finally {
			idle.release();
		}
	});

	it("waits for AgentSession idle cleanup after agent_end and serializes prompts queued meanwhile", async () => {
		const { harness, sessionId, session } = await openSession();
		const idle = blockIdle(session);
		const first = promptText(harness, sessionId, "wait for cleanup");
		await idle.blocked;
		try {
			expect(await settlesThisTick(first)).toBe(false);
			expect(session.waitForIdleCalls).toBe(1);
			const queued = [promptText(harness, sessionId, "after A"), promptText(harness, sessionId, "after B")];
			await Bun.sleep(0);
			expect(session.promptCalls).toEqual(["wait for cleanup"]);

			idle.release();
			await Promise.all([first, ...queued]);
			expect(session.promptCalls).toEqual(["wait for cleanup", "after A", "after B"]);
		} finally {
			idle.release();
		}
	});

	const recovered = makeAssistantMessage("Recovered answer.");
	/** Emits the retried turn once from inside `waitForIdle`, as the scheduled continuation does. */
	function retryOnIdle(session: FakeAgentSession, withAgentEnd: boolean): void {
		session.retryResult = true;
		let emitted = false;
		session.waitForIdleBlocker = async () => {
			// One-shot: handling the retried turn's own `agent_end` calls `waitForIdle()` again.
			if (emitted) return;
			emitted = true;
			const delta = textDelta(recovered, "Recovered answer.");
			if (withAgentEnd) session.finishTurn(recovered, [delta]);
			else session.emit(delta);
		};
	}

	it("streams the retried turn inside the /retry prompt turn", async () => {
		const { harness, sessionId, session } = await openSession();
		retryOnIdle(session, true);
		expect((await promptText(harness, sessionId, "/retry")).stopReason).toBe("end_turn");
		expect(session.retryCalls).toBe(1);
		expect(chunkTexts(harness, sessionId)).toEqual(["Retrying the last failed turn.", "Recovered answer."]);
		expectAcpNotifications(harness.updates);
	});

	it("drains in-flight ACP event handlers before closing a /retry turn with no agent_end", async () => {
		// Listeners are not awaited; with no `agent_end`, the trailing `#finishPrompt` closes the turn
		// and must drain pending deliveries first or the response overtakes its chunk.
		const deliveryBlocked = Promise.withResolvers<void>();
		const deliveryRelease = Promise.withResolvers<void>();
		let held = false;
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async notification => {
				const update = notification.update;
				if (held || update.sessionUpdate !== "agent_message_chunk") return;
				if (update.content.type !== "text" || update.content.text !== "Recovered answer.") return;
				held = true;
				deliveryBlocked.resolve();
				await deliveryRelease.promise;
			},
		});
		retryOnIdle(session, false);
		const prompt = promptText(harness, sessionId, "/retry");
		await deliveryBlocked.promise;
		try {
			expect(await settlesThisTick(prompt)).toBe(false);
			deliveryRelease.resolve();
			expect((await prompt).stopReason).toBe("end_turn");
			expect(chunkTexts(harness)).toContain("Recovered answer.");
		} finally {
			deliveryRelease.resolve();
		}
	});

	it("waits for a delayed tool result before the prompt response even with overlapping agent ends", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async notification => {
				const update = notification.update;
				if (update.sessionUpdate !== "tool_call_update" || update.toolCallId !== "mcp-slow") return;
				blocked.resolve();
				await release.promise;
			},
		});
		scriptPrompt(session, () =>
			session.emit(
				{
					type: "tool_execution_end",
					toolCallId: "mcp-slow",
					toolName: "mcp_example",
					isError: false,
					result: { content: [{ type: "text", text: "result delivered" }], details: {} },
				},
				{ type: "agent_end", messages: [] },
				{ type: "agent_end", messages: [] },
			),
		);
		const prompt = promptText(harness, sessionId, "run MCP tool");
		await blocked.promise;
		try {
			expect(await settlesThisTick(prompt)).toBe(false);
			release.resolve();
			expect(await prompt).toMatchObject({ stopReason: "end_turn" });
			const updates = harness.updates.map(notification => notification.update);
			expect(toolUpdates(updates, "mcp-slow")).toEqual([
				expect.objectContaining({
					sessionUpdate: "tool_call_update",
					status: "completed",
					content: expect.arrayContaining([
						{ type: "content", content: { type: "text", text: "result delivered" } },
					]),
				}),
			]);
		} finally {
			release.resolve();
		}
	});

	it("waits for a follow-up tool update started during the first agent end idle drain", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async ({ update }) => {
				if (update.sessionUpdate === "tool_call_update" && update.toolCallId === "followup-slow") {
					blocked.resolve();
					await release.promise;
				}
			},
		});
		let delivered = false;
		session.asyncJobDrain = async () => {
			if (delivered) return false;
			delivered = true;
			session.emit(
				{
					type: "tool_execution_end",
					toolCallId: "followup-slow",
					toolName: "mcp_example",
					isError: false,
					result: { content: [{ type: "text", text: "followup result" }], details: {} },
				},
				{ type: "agent_end", messages: [{ ...makeAssistantMessage("partial follow-up"), stopReason: "length" }] },
			);
			return true;
		};
		const prompt = promptText(harness, sessionId, "run followup");
		await blocked.promise;
		try {
			expect(await settlesThisTick(prompt)).toBe(false);
			release.resolve();
			expect((await prompt).stopReason).toBe("max_tokens");
			expect(
				toolUpdates(
					harness.updates.map(n => n.update),
					"followup-slow",
				),
			).toHaveLength(1);
		} finally {
			release.resolve();
		}
	});

	it("drops a cancelled slash command's late output after the next prompt starts", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const resumed = Promise.withResolvers<void>();
		const nextStarted = Promise.withResolvers<void>();
		const nextRelease = Promise.withResolvers<void>();
		const launch = spyOn(statsDashboard, "launchStatsDashboard").mockImplementation(async () => {
			blocked.resolve();
			await release.promise;
			return {
				url: "http://localhost",
				get message() {
					resumed.resolve();
					return "late dashboard result";
				},
			};
		});
		try {
			const { harness, sessionId, session } = await openSession();
			session.prompt = async () => {
				nextStarted.resolve();
				await nextRelease.promise;
				session.finishTurn();
				return true;
			};
			const first = promptText(harness, sessionId, "/stats");
			await blocked.promise;
			expect(chunkTexts(harness, sessionId)).toContain("Syncing session files...");
			const cancel = harness.agent.cancel({ sessionId });
			const next = promptText(harness, sessionId, "next turn");
			await cancel;
			expect((await first).stopReason).toBe("cancelled");
			await nextStarted.promise;
			release.resolve();
			await resumed.promise;
			await Bun.sleep(0);
			expect(chunkTexts(harness, sessionId)).not.toContain("late dashboard result");
			nextRelease.resolve();
			await next;
		} finally {
			nextRelease.resolve();
			release.resolve();
			launch.mockRestore();
		}
	});

	it("drains an in-flight slash command chunk before the cancelled response", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const launch = spyOn(statsDashboard, "launchStatsDashboard").mockResolvedValue({
			url: "http://localhost",
			message: "dashboard",
		});
		try {
			const { harness, sessionId } = await openSession({
				sessionUpdateHook: async ({ update }) => {
					if (
						update.sessionUpdate === "agent_message_chunk" &&
						update.content.type === "text" &&
						update.content.text === "Syncing session files..."
					) {
						blocked.resolve();
						await release.promise;
					}
				},
			});
			const first = promptText(harness, sessionId, "/stats");
			await blocked.promise;
			const cancel = harness.agent.cancel({ sessionId });
			expect(await settlesThisTick(first)).toBe(false);
			release.resolve();
			await cancel;
			expect((await first).stopReason).toBe("cancelled");
			expect(chunkTexts(harness, sessionId)).toContain("Syncing session files...");
		} finally {
			release.resolve();
			launch.mockRestore();
		}
	});

	it("drains an accepted multi-update handler before a cancelled prompt response", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async ({ update }) => {
				if (update.sessionUpdate === "tool_call_update" && update.toolCallId === "cancel-todo") {
					blocked.resolve();
					await release.promise;
				}
			},
		});
		scriptPrompt(session, () =>
			session.emit({
				type: "tool_execution_end",
				toolCallId: "cancel-todo",
				toolName: "todo",
				isError: false,
				result: {
					content: [{ type: "text", text: "updated" }],
					details: { phases: [{ name: "Work", tasks: [{ content: "Finish", status: "pending" }] }] },
				},
			}),
		);
		const prompt = promptText(harness, sessionId, "cancel during result");
		await blocked.promise;
		const cancel = harness.agent.cancel({ sessionId });
		try {
			expect(await settlesThisTick(prompt)).toBe(false);
			release.resolve();
			await cancel;
			expect((await prompt).stopReason).toBe("cancelled");
			expect(updatesOf(harness, "plan")).toEqual([
				expect.objectContaining({ entries: [expect.objectContaining({ content: "Finish" })] }),
			]);
		} finally {
			release.resolve();
		}
	});

	it("keeps cancellation ownership when the abort makes the prompt reject during an update", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const abortWake = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async ({ update }) => {
				if (update.sessionUpdate === "tool_call_update" && update.toolCallId === "abort-reject") {
					blocked.resolve();
					await release.promise;
				}
			},
		});
		session.abort = async () => {
			abortWake.resolve();
		};
		session.prompt = async () => {
			session.isStreaming = true;
			session.emit({
				type: "tool_execution_end",
				toolCallId: "abort-reject",
				toolName: "mcp_example",
				isError: false,
				result: { content: [{ type: "text", text: "pending" }], details: {} },
			});
			await abortWake.promise;
			throw new Error("aborted prompt");
		};
		const prompt = promptText(harness, sessionId, "cancel while pending");
		const result = rejection(prompt);
		await blocked.promise;
		const cancel = harness.agent.cancel({ sessionId });
		try {
			await cancel;
			expect(await settlesThisTick(result)).toBe(false);
			release.resolve();
			expect(await result).toBeUndefined();
			expect((await prompt).stopReason).toBe("cancelled");
		} finally {
			release.resolve();
		}
	});

	it("bounds cancellation when both abort and an accepted update remain pending", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async ({ update }) => {
				if (update.sessionUpdate === "tool_call_update" && update.toolCallId === "cancel-stuck") {
					blocked.resolve();
					await release.promise;
				}
			},
		});
		harness.agent.setCancelCleanupTimeoutForTesting(20);
		let abortCalls = 0;
		session.abort = () => {
			abortCalls++;
			return Promise.withResolvers<void>().promise;
		};
		scriptPrompt(session, () =>
			session.emit({
				type: "tool_execution_end",
				toolCallId: "cancel-stuck",
				toolName: "mcp_example",
				isError: false,
				result: { content: [{ type: "text", text: "pending" }], details: {} },
			}),
		);
		const prompt = promptText(harness, sessionId, "cancel stuck update");
		await blocked.promise;
		const cancel = harness.agent.cancel({ sessionId });
		try {
			expect(await prompt).toMatchObject({ stopReason: "cancelled" });
			await cancel;
			expect(session.disposed).toBe(true);
			expect(abortCalls).toBe(1);
		} finally {
			release.resolve();
		}
	});

	it.each(["local command", "/force bash /local-command"])(
		"keeps cancellation while %s drains a slow update",
		async input => {
			const blocked = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const { harness, sessionId, session } = await openSession({
				sessionUpdateHook: async ({ update }) => {
					if (update.sessionUpdate === "tool_call_update" && update.toolCallId === "local-before-cancel") {
						blocked.resolve();
						await release.promise;
					}
				},
			});
			scriptPrompt(
				session,
				() =>
					session.emit({
						type: "tool_execution_end",
						toolCallId: "local-before-cancel",
						toolName: "mcp_example",
						isError: false,
						result: { content: [{ type: "text", text: "pending" }], details: {} },
					}),
				false,
			);
			const prompt = promptText(harness, sessionId, input);
			await blocked.promise;
			await Bun.sleep(0);
			const cancel = harness.agent.cancel({ sessionId });
			try {
				expect(await settlesThisTick(prompt)).toBe(false);
				release.resolve();
				await cancel;
				expect((await prompt).stopReason).toBe("cancelled");
			} finally {
				release.resolve();
			}
		},
	);

	it("drops later frames after a cancel deadline and does not block the next prompt", async () => {
		const blocked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, sessionId, session } = await openSession({
			sessionUpdateHook: async ({ update }) => {
				if (update.sessionUpdate === "tool_call_update" && update.toolCallId === "expired-todo") {
					blocked.resolve();
					await release.promise;
				}
			},
		});
		harness.agent.setCancelCleanupTimeoutForTesting(20);
		const originalPrompt = session.prompt.bind(session);
		scriptPrompt(session, () =>
			session.emit({
				type: "tool_execution_end",
				toolCallId: "expired-todo",
				toolName: "todo",
				isError: false,
				result: {
					content: [{ type: "text", text: "updated" }],
					details: { phases: [{ name: "Work", tasks: [{ content: "late plan", status: "pending" }] }] },
				},
			}),
		);
		const first = promptText(harness, sessionId, "first");
		await blocked.promise;
		const cancel = harness.agent.cancel({ sessionId });
		try {
			await cancel;
			expect((await first).stopReason).toBe("cancelled");
			session.prompt = originalPrompt;
			const next = promptText(harness, sessionId, "next");
			const outcome = await Promise.race([next, Bun.sleep(250).then(() => "timeout" as const)]);
			release.resolve();
			await next;
			expect(outcome).toMatchObject({ stopReason: "end_turn" });
			await Bun.sleep(0);
			expect(updatesOf(harness, "plan")).toEqual([]);
		} finally {
			release.resolve();
		}
	});

	it("drains async job deliveries before completing the ACP prompt", async () => {
		const { harness, sessionId, session } = await openSession();
		let drainCalls = 0;
		const deliveryBlocked = Promise.withResolvers<void>();
		const deliveryRelease = Promise.withResolvers<void>();
		session.asyncJobDrain = async () => {
			if (++drainCalls > 1) return false;
			deliveryBlocked.resolve();
			await deliveryRelease.promise;
			return true;
		};
		const prompt = promptText(harness, sessionId, "wait for async delivery");
		await deliveryBlocked.promise;
		try {
			expect(await settlesThisTick(prompt)).toBe(false);
			expect(session.waitForIdleCalls).toBe(1);
			deliveryRelease.resolve();
			await prompt;
			expect([session.waitForIdleCalls, drainCalls]).toEqual([2, 2]);
		} finally {
			deliveryRelease.resolve();
		}
	});

	it("keeps async delivery follow-up updates inside the owning ACP prompt", async () => {
		const { harness, sessionId, session } = await openSession();
		let drainCalls = 0;
		session.asyncJobDrain = async () => {
			if (++drainCalls > 1) return false;
			session.emit(textDelta(makeAssistantMessage("async continuation"), "async continuation"));
			return true;
		};
		await promptText(harness, sessionId, "deliver async follow-up");
		expect(chunkTexts(harness, sessionId)).toContain("async continuation");
		expect([session.waitForIdleCalls, drainCalls]).toEqual([2, 2]);
	});

	it("executes consumed builtins locally and force builtins with the remaining prompt text", async () => {
		const { harness, sessionId, session } = await openSession();
		await promptText(harness, sessionId, "/session info");
		expect(session.promptCalls).toEqual([]);
		expect(chunkTexts(harness, sessionId).some(text => text.includes("Fast tier: off"))).toBe(true);

		await promptText(harness, sessionId, "/force read inspect package.json");
		expect(session.forcedToolChoice).toBe("read");
		expect(session.promptCalls).toEqual(["inspect package.json"]);
	});

	it("settles the prompt turn when a force residual prompt resolves locally (#9206)", async () => {
		const { harness, sessionId, session } = await openSession();
		// A locally handled residual starts no agent turn: `prompt()` returns false and no `agent_end` fires.
		scriptPrompt(session, () => {}, false);
		const response = await promptText(harness, sessionId, "/force bash /local-command");
		expectAcpStructure(zPromptResponse, response);
		expect(response.stopReason).toBe("end_turn");
		expect(session.forcedToolChoice).toBe("bash");
		expect(session.promptCalls).toEqual(["/local-command"]);
	});

	it.each([
		{ clientCapabilities: { elicitation: { form: {} } }, interactivePrompts: true },
		{ clientCapabilities: {}, interactivePrompts: false },
	])(
		"installs the tool UI context only with form elicitation (interactive: $interactivePrompts)",
		async ({ clientCapabilities, interactivePrompts }) => {
			const { harness, sessionId } = await openSession({ clientCapabilities });
			await promptText(harness, sessionId, "ping");
			expect(harness.sessionFactoryOptions).toEqual([{ interactivePrompts }]);
			const [spy] = harness.setToolUIContextSpies;
			if (interactivePrompts) {
				expect(spy).toHaveBeenCalledTimes(1);
				expect(spy).toHaveBeenCalledWith(expect.objectContaining({ formDialog: expect.any(Function) }), true);
			} else {
				expect(spy).not.toHaveBeenCalled();
			}
		},
	);

	it.each([
		{ clientCapabilities: {}, answer: undefined, asked: [] as string[] },
		{ clientCapabilities: undefined, answer: "Yes", asked: ["Spend a saved reset?"] },
	])(
		"keeps the extension UI context and elicits only with form support (answer: $answer)",
		async ({ clientCapabilities, answer, asked }) => {
			const messages: string[] = [];
			const { session } = await openSession({
				clientCapabilities,
				extensionRunners: true,
				elicitationHandler: async request => {
					messages.push(request.message);
					return { action: "accept", content: { value: "Yes" } };
				},
			});
			// Commands such as /review branch on hasUI and cancel when the selector answers nothing.
			expect(session.extensionRunner?.hasUI()).toBe(true);
			expect(await session.extensionRunner?.getUIContext().select("Spend a saved reset?", ["Yes", "No"])).toBe(
				answer,
			);
			expect(messages).toEqual([...asked]);
		},
	);
});

describe("ACP elicitation bridge", () => {
	const FORM_CAPABILITIES: ClientCapabilities = { elicitation: { form: {} } };
	const never = () => Promise.withResolvers<CreateElicitationResponse>().promise;

	function bridge(response: ElicitationReply, capabilities: ClientCapabilities = FORM_CAPABILITIES) {
		const calls: CreateElicitationRequest[] = [];
		const connection = {
			unstable_createElicitation: async (req: CreateElicitationRequest) => {
				calls.push(req);
				return typeof response === "function" ? response(req) : response;
			},
		} as unknown as AgentSideConnection;
		return { ctx: createAcpExtensionUiContext(connection, () => "acp-session", capabilities), calls };
	}

	function formRequest(calls: CreateElicitationRequest[], index = 0) {
		const request = calls[index]!;
		if (request.mode !== "form") throw new Error("expected form-mode elicitation");
		return request as Extract<CreateElicitationRequest, { mode: "form" }>;
	}

	const submitted = (result: ExtensionAskDialogResult | undefined) =>
		result?.kind === "submit" ? result.results : undefined;

	it("translates a recommended single-choice ask into one form", async () => {
		const { ctx, calls } = bridge({ action: "accept", content: { q0: "Approach B" } });
		const result = await ctx.askDialog!([
			{
				id: "approach",
				question: "Which approach?",
				header: "Choose one",
				options: [
					{ label: "Approach A", description: "Faster" },
					{ label: "Approach B", description: "Safer" },
				],
				recommended: 0,
			},
		]);

		expect(calls).toHaveLength(1);
		const request = formRequest(calls);
		expect(request.message).toBe("Which approach?");
		expect(request.requestedSchema.required).toBeUndefined();
		expect(request.requestedSchema.properties).toEqual({
			q0: {
				type: "string",
				title: "Which approach?",
				description: "Choose one",
				oneOf: [
					{ const: "Approach A", title: "Approach A", description: "Faster" },
					{ const: "Approach B", title: "Approach B", description: "Safer" },
				],
				default: "Approach A",
			},
			q0__other: { type: "string", title: "Other (type your own)" },
		});
		expect(result).toEqual({
			kind: "submit",
			results: [
				{
					id: "approach",
					question: "Which approach?",
					options: ["Approach A", "Approach B"],
					multi: false,
					selectedOptions: ["Approach B"],
					customInput: undefined,
				},
			],
		});
	});

	it("packs multiple ask questions, including multi-select and option-less ones, into one ordered form", async () => {
		const { ctx, calls } = bridge({
			action: "accept",
			content: {
				q0: "PostgreSQL",
				q1: ["auth", "search"],
				q2__other: "single answer",
				q3__other: "multi answer",
			},
		});
		const result = await ctx.askDialog!([
			{ id: "storage", question: "Storage?", options: [{ label: "SQLite" }, { label: "PostgreSQL" }] },
			{
				id: "features",
				question: "Features?",
				options: [{ label: "auth" }, { label: "billing" }, { label: "search" }],
				multi: true,
			},
			{ id: "single", question: "Single?", options: [] },
			{ id: "multi", question: "Multi?", options: [], multi: true },
		]);

		expect(calls).toHaveLength(1);
		const request = formRequest(calls);
		expect(request.message).toBe("Answer 4 questions");
		expect(Object.keys(request.requestedSchema.properties)).toEqual([
			"q0",
			"q0__other",
			"q1",
			"q1__other",
			"q2__other",
			"q3__other",
		]);
		expect(request.requestedSchema.properties.q1).toEqual({
			type: "array",
			title: "Features?",
			items: {
				anyOf: [
					{ const: "auth", title: "auth" },
					{ const: "billing", title: "billing" },
					{ const: "search", title: "search" },
				],
			},
		});
		expect(submitted(result)).toMatchObject([
			{ id: "storage", selectedOptions: ["PostgreSQL"] },
			{ id: "features", selectedOptions: ["auth", "search"] },
			{ id: "single", selectedOptions: [], customInput: "single answer" },
			{ id: "multi", selectedOptions: [], customInput: "multi answer" },
		]);
	});

	it.each([
		{ name: "trims a free-text-only answer", content: { q0__other: "  widget " }, selected: [], custom: "widget" },
		{
			name: "treats a single-choice custom answer as exclusive",
			content: { q0: "Standard", q0__other: "custom" },
			selected: [],
			custom: "custom",
		},
		{
			name: "drops values the client was never offered",
			content: { q0: "Nonexistent" },
			selected: [],
			custom: undefined,
		},
	])("ask $name", async ({ content, selected, custom }) => {
		const { ctx } = bridge({ action: "accept", content: content as Record<string, string> });
		const result = await ctx.askDialog!([{ id: "widget", question: "Which?", options: [{ label: "Standard" }] }]);
		expect(submitted(result)?.[0]).toMatchObject({ selectedOptions: selected, customInput: custom });
	});

	it("returns undefined when an ask or form elicitation is cancelled", async () => {
		const { ctx } = bridge({ action: "cancel" });
		expect(await ctx.askDialog!([{ id: "c", question: "Choose", options: [{ label: "A" }] }])).toBeUndefined();
		expect(await ctx.formDialog!(DEPLOY_FORM)).toBeUndefined();
	});

	it.each(["decline", "cancel"] as const)("reports the client's explicit %s to a declinable form", async action => {
		expect(await bridge({ action }).ctx.declinableFormDialog!(DEPLOY_FORM)).toBe(action);
	});

	it("offers no form dialogs to a client without form elicitation", () => {
		const { ctx } = bridge({ action: "cancel" }, {});
		expect(ctx.formDialog).toBeUndefined();
		expect(ctx.declinableFormDialog).toBeUndefined();
	});

	async function expireTimeout<T>(start: (onTimeout: () => void) => Promise<T>): Promise<T> {
		vi.useFakeTimers();
		const onTimeout = vi.fn();
		const pending = start(onTimeout);
		await Promise.resolve();
		vi.advanceTimersByTime(10);
		await Promise.resolve();
		const result = await pending;
		expect(onTimeout).toHaveBeenCalledTimes(1);
		return result;
	}

	it("returns ordered fallback answers when an ask form times out", async () => {
		const { ctx } = bridge(never);
		const result = await expireTimeout(onTimeout =>
			ctx.askDialog!(
				[
					{ id: "choice", question: "Choose", options: [{ label: "A" }, { label: "B" }], recommended: 1 },
					{ id: "free-text", question: "Explain", options: [] },
				],
				{ timeout: 10, onTimeout },
			),
		);
		const fallback = { multi: false, customInput: undefined, timedOut: true };
		expect(result).toEqual({
			kind: "submit",
			results: [
				{ ...fallback, id: "choice", question: "Choose", options: ["A", "B"], selectedOptions: ["B"] },
				{ ...fallback, id: "free-text", question: "Explain", options: [], selectedOptions: [] },
			],
		});
	});

	const DEPLOY_FORM = `<form>
  <p>Staging is green; production has a pending migration.</p>
  <fieldset>
    <legend>Target</legend>
    <label><input type="radio" name="target" value="staging" checked> Staging</label>
    <label><input type="radio" name="target" value="prod"> Production</label>
  </fieldset>
  <fieldset>
    <legend>Checks</legend>
    <label><input type="checkbox" name="checks" value="lint" checked> Lint</label>
    <label><input type="checkbox" name="checks" value="e2e"> E2E</label>
  </fieldset>
  <label><input type="checkbox" name="notify" value="yes"> Notify the channel</label>
  <label>Replicas <input type="number" name="replicas" value="2" min="1" max="5" required></label>
  <label>Notes <textarea name="notes" placeholder="Anything else?"></textarea></label>
  <input type="hidden" name="source" value="ci">
</form>`;

	it("translates an HTML form into one elicitation with a property per field", async () => {
		const { ctx, calls } = bridge({
			action: "accept",
			content: { target: "prod", checks: ["lint", "e2e", "bogus"], notify: true, replicas: 3, notes: "ship it" },
		});
		const result = await ctx.formDialog!(DEPLOY_FORM);

		expect(calls).toHaveLength(1);
		const request = formRequest(calls);
		// Section titles are the fields' property titles; the message keeps only the other form text.
		expect(request.message).toBe("Staging is green; production has a pending migration.");
		expect(request.requestedSchema.required).toEqual(["replicas"]);
		expect(request.requestedSchema.properties).toEqual({
			target: {
				type: "string",
				title: "Target",
				oneOf: [
					{ const: "staging", title: "Staging" },
					{ const: "prod", title: "Production" },
				],
				default: "staging",
			},
			target__other: { type: "string", title: "Target — Other", description: "Your own answer instead" },
			checks: {
				type: "array",
				title: "Checks",
				items: {
					anyOf: [
						{ const: "lint", title: "Lint" },
						{ const: "e2e", title: "E2E" },
					],
				},
				default: ["lint"],
			},
			checks__other: {
				type: "string",
				title: "Checks — Other",
				description: "Another answer, added to those checked",
			},
			notify: { type: "boolean", title: "Notify the channel", default: false },
			replicas: { type: "number", title: "Replicas", minimum: 1, maximum: 5, default: 2 },
			notes: { type: "string", title: "Notes", description: "Anything else?" },
		});
		expect(result).toEqual({
			data: {
				source: "ci",
				target: "prod",
				checks: ["lint", "e2e"],
				notify: "yes",
				replicas: 3,
				notes: "ship it",
			},
		});
	});

	it("folds a group's Other text into its value", async () => {
		const { ctx } = bridge({
			action: "accept",
			content: {
				target: "staging",
				target__other: " canary ",
				checks: ["lint"],
				checks__other: "smoke",
				replicas: 2,
			},
		});
		expect((await ctx.formDialog!(DEPLOY_FORM))?.data).toMatchObject({
			target: "canary",
			checks: ["lint", "smoke"],
		});
	});

	it("asks each booldeck card as an optional boolean and keeps only the cards answered", async () => {
		const { ctx, calls } = bridge({ action: "accept", content: { fix: true, ship: "yes" } });
		const result = await ctx.formDialog!(
			`<form><booldeck><card name="fix"><p>Fix it?</p><p>12 queries per page.</p></card><card name="ship"><p>Ship it?</p></card></booldeck></form>`,
		);

		const request = formRequest(calls);
		expect(request.requestedSchema.required).toBeUndefined();
		expect(request.requestedSchema.properties).toEqual({
			fix: { type: "boolean", title: "Fix it?", description: "12 queries per page." },
			ship: { type: "boolean", title: "Ship it?" },
		});
		expect(result).toEqual({ data: { fix: true } });
	});

	it("submits the form's defaults when a form elicitation times out", async () => {
		const { ctx } = bridge(never);
		expect(await expireTimeout(onTimeout => ctx.formDialog!(DEPLOY_FORM, { timeout: 10, onTimeout }))).toEqual({
			data: { source: "ci", target: "staging", checks: ["lint"], replicas: 2, notes: "" },
			timedOut: true,
		});
	});

	it.each([
		{
			name: "select to a string enum",
			call: (ctx: ExtensionUIContext) => ctx.select("Pick one", ["first", "second", "third"]),
			value: "second",
			message: "Pick one",
			schema: { type: "string", enum: ["first", "second", "third"] },
		},
		{
			name: "confirm to a boolean, joining title and message",
			call: (ctx: ExtensionUIContext) => ctx.confirm("Proceed?", "This will overwrite the file."),
			value: true,
			message: "Proceed?\n\nThis will overwrite the file.",
			schema: { type: "boolean" },
		},
		{
			name: "confirm with a blank message to the bare title",
			call: (ctx: ExtensionUIContext) => ctx.confirm("Proceed?", "   "),
			value: true,
			message: "Proceed?",
			schema: { type: "boolean" },
		},
		{
			name: "input with its placeholder as description",
			call: (ctx: ExtensionUIContext) => ctx.input("Your name?", "e.g. claude"),
			value: "claude",
			message: "Your name?",
			schema: { type: "string", description: "e.g. claude" },
		},
		{
			name: "input with a whitespace-only placeholder as absent",
			call: (ctx: ExtensionUIContext) => ctx.input("Name?", "   "),
			value: "n",
			message: "Name?",
			schema: { type: "string" },
		},
		{
			name: "editor with the prefill as default",
			call: (ctx: ExtensionUIContext) => ctx.editor("Enter instructions", "Review the following:\n\n"),
			value: "Reviewing auth changes",
			message: "Enter instructions",
			schema: { type: "string", default: "Review the following:\n\n" },
		},
		{
			name: "editor without a default for an empty prefill",
			call: (ctx: ExtensionUIContext) => ctx.editor("Title", ""),
			value: "text",
			message: "Title",
			schema: { type: "string" },
		},
		{
			// Editor prefill is the document being edited: whitespace is content, unlike input's placeholder.
			name: "editor keeping a whitespace-only prefill",
			call: (ctx: ExtensionUIContext) => ctx.editor("Title", "   "),
			value: "text",
			message: "Title",
			schema: { type: "string", default: "   " },
		},
	])("translates $name", async ({ call, value, message, schema }) => {
		const { ctx, calls } = bridge({ action: "accept", content: { value } });
		expect(await call(ctx)).toBe(value);
		expect(calls).toHaveLength(1);
		const request = formRequest(calls);
		expect(request).toMatchObject({ sessionId: "acp-session", message });
		expect(request.requestedSchema).toEqual({
			type: "object",
			properties: { value: schema },
			required: ["value"],
		});
	});

	it.each([
		{ name: "decline", response: { action: "decline" } },
		{ name: "cancel", response: { action: "cancel" } },
		{ name: "accept without content", response: { action: "accept" } },
		{ name: "accept without a `value` key", response: { action: "accept", content: { other: "noise" } } },
		{
			name: "a transport failure",
			response: async () => {
				throw new Error("connection closed");
			},
		},
	] as Array<{ name: string; response: ElicitationReply }>)(
		"resolves simple dialogs to their stub fallback on $name",
		async ({ response }) => {
			const { ctx, calls } = bridge(response);
			expect(await ctx.select("X", ["a"])).toBeUndefined();
			expect(await ctx.confirm("X", "Y")).toBe(false);
			expect(await ctx.input("X")).toBeUndefined();
			expect(await ctx.editor("X")).toBeUndefined();
			expect(calls).toHaveLength(4);
		},
	);

	it("narrows a wrong-typed accept payload to the stub fallback", async () => {
		expect(await bridge({ action: "accept", content: { value: "yes" } }).ctx.confirm("Proceed?", "")).toBe(false);
		expect(await bridge({ action: "accept", content: { value: true } }).ctx.select("Pick", ["a"])).toBeUndefined();
	});

	it("falls back without calling the client: no form support, pre-aborted signal, or secret input", async () => {
		const noCaps = bridge({ action: "accept", content: { value: "ignored" } }, {});
		expect(await noCaps.ctx.select("X", ["a"])).toBeUndefined();
		expect(await noCaps.ctx.confirm("X", "Y")).toBe(false);
		expect(await noCaps.ctx.input("X")).toBeUndefined();
		expect(await noCaps.ctx.editor("X")).toBeUndefined();
		expect(await noCaps.ctx.askDialog!([{ id: "c", question: "Choose", options: [{ label: "A" }] }])).toBeUndefined();
		expect(noCaps.calls).toHaveLength(0);

		const aborted = bridge({ action: "accept", content: { value: "ignored" } });
		const signal = AbortSignal.abort();
		expect(await aborted.ctx.select("X", ["a"], { signal })).toBeUndefined();
		expect(await aborted.ctx.confirm("X", "Y", { signal })).toBe(false);
		expect(await aborted.ctx.input("X", undefined, { signal })).toBeUndefined();
		// Secret input never goes out as a plaintext form elicitation.
		expect(await aborted.ctx.input("API key", "sk-...", { secret: true })).toBeUndefined();
		expect(aborted.calls).toHaveLength(0);
	});

	it("rejects form and ask dialogs with the client's error instead of reporting a cancel", async () => {
		const clientError = new RequestError(-32602, "Unsupported ACP elicitation form");
		const { ctx } = bridge(async () => {
			throw clientError;
		});
		const formError = await rejection(ctx.formDialog!(DEPLOY_FORM));
		expect(formError).toBeInstanceOf(Error);
		expect((formError as Error).message).toContain("Unsupported ACP elicitation form");
		expect((formError as Error).cause).toBe(clientError);
		await expect(ctx.askDialog!([{ id: "c", question: "Choose", options: [{ label: "A" }] }])).rejects.toThrow(
			"Unsupported ACP elicitation form",
		);
	});

	it("resolves to the stub fallback when dialogOptions.signal aborts mid-flight", async () => {
		const pendingResponse = Promise.withResolvers<CreateElicitationResponse>();
		const { ctx, calls } = bridge(() => pendingResponse.promise);
		const controller = new AbortController();
		const pending = ctx.select("X", ["a"], { signal: controller.signal });
		controller.abort();
		expect(await pending).toBeUndefined();
		expect(calls).toHaveLength(1);
		pendingResponse.resolve({ action: "decline" });
	});

	it.each([
		{ name: "fires onTimeout", throws: false },
		{ name: "tolerates a throwing onTimeout", throws: true },
	])("resolves to the stub fallback when dialogOptions.timeout expires and $name", async ({ throws }) => {
		const { ctx, calls } = bridge(never);
		let fired = 0;
		const onTimeout = () => {
			fired++;
			if (throws) throw new Error("boom");
		};
		expect(await ctx.select("Pick", ["a"], { timeout: 1, onTimeout })).toBeUndefined();
		expect(fired).toBe(1);
		expect(calls).toHaveLength(1);
	});
});

describe("ACP agent MCP server configuration (late-connecting servers)", () => {
	const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "delayed-tool-mcp.ts");
	const delayedServer = { name: "delayed", command: process.execPath, args: [FIXTURE_PATH], env: [] };
	const namesOf = (tools: unknown[] = []) => (tools as Array<{ name: string }>).map(tool => tool.name);

	// Real polling, not fake timers: the fixture is a child process racing MCPManager's own startup window.
	async function pollUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!predicate()) {
			if (Date.now() >= deadline) throw new Error("pollUntil timed out");
			await Bun.sleep(5);
		}
	}

	const chunkText = (notification: SessionNotification): string =>
		(notification.update as { content?: { text?: string } }).content?.text ?? "";

	/** Waits for the deferred connect-failure chunk, runs `/mcp reauth`, and returns the reply text. */
	async function reauthAfterFailure(harness: AgentHarness, sessionId: string, server: string): Promise<string> {
		await pollUntil(() =>
			harness.updates.some(
				n => n.sessionId === sessionId && chunkText(n).includes(`MCP server "${server}" failed to connect`),
			),
		);
		const before = harness.updates.length;
		await promptText(harness, sessionId, `/mcp reauth ${server}`);
		return harness.updates
			.slice(before)
			.filter(n => n.sessionId === sessionId)
			.map(chunkText)
			.join("\n");
	}

	it("delivers a late-connecting server's tools via a queued refreshMCPTools call", async () => {
		const harness = await createHarness();
		const refreshSpy = spyOn(FakeAgentSession.prototype, "refreshMCPTools");
		try {
			const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [delayedServer] });
			expectAcpStructure(zNewSessionResponse, created);
			// The fixture answers `initialize` after the 250ms startup race, so the synchronous refresh sees no tools.
			expect(refreshSpy.mock.calls).toHaveLength(1);
			expect(namesOf(refreshSpy.mock.calls[0]?.[0])).toEqual([]);
			await pollUntil(() => refreshSpy.mock.calls.length > 1);
			expect(namesOf(refreshSpy.mock.calls.at(-1)?.[0])).toEqual([`mcp__delayed_${DELAYED_MCP_TOOL_NAME}`]);
		} finally {
			refreshSpy.mockRestore();
		}
	}, 15_000);

	it("loads on-disk servers named in mcp.acpServers alongside the host's, host winning on a name clash (#16783)", async () => {
		const harness = await createHarness();
		cfgMcpStartupTimeoutMs.set(Settings.instance, 5_000);
		cfgMcpAcpServers.set(Settings.instance, ["delayed", "omp_acp_disk_16783"]);
		const fixture = { type: "stdio", command: process.execPath, args: [FIXTURE_PATH] };
		await Bun.write(
			path.join(harness.cwdA, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					// The host's `delayed` must win: this on-disk entry would never connect.
					delayed: { type: "stdio", command: "/nonexistent/omp-fixture-binary" },
					omp_acp_disk_16783: fixture,
					omp_acp_unlisted_16783: fixture,
				},
			}),
		);
		const refreshSpy = spyOn(FakeAgentSession.prototype, "refreshMCPTools");
		try {
			await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [delayedServer] });
			expect(namesOf(refreshSpy.mock.calls[0]?.[0]).sort()).toEqual([
				`mcp__delayed_${DELAYED_MCP_TOOL_NAME}`,
				`mcp__omp_acp_disk_16783_${DELAYED_MCP_TOOL_NAME}`,
			]);
		} finally {
			refreshSpy.mockRestore();
		}
	}, 15_000);

	it("binds a slow server's tools before session/new returns when mcp.startupTimeoutMs covers it (#19253)", async () => {
		const harness = await createHarness();
		cfgMcpStartupTimeoutMs.set(Settings.instance, 5_000);
		const refreshSpy = spyOn(FakeAgentSession.prototype, "refreshMCPTools");
		try {
			await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [delayedServer] });
			expect(namesOf(refreshSpy.mock.calls[0]?.[0])).toEqual([`mcp__delayed_${DELAYED_MCP_TOOL_NAME}`]);
		} finally {
			refreshSpy.mockRestore();
		}
	}, 15_000);

	it("exposes record.mcpManager to the session and clears it on close (#23390)", async () => {
		const harness = await createHarness();
		const hostManagerSpy = spyOn(FakeAgentSession.prototype, "setHostMcpManager");
		try {
			const created = await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [delayedServer] });
			const installed = hostManagerSpy.mock.calls.at(-1)?.[0] as
				| { getConnectedServers?: () => string[] }
				| undefined;
			expect(installed).toBeDefined();
			expect(typeof installed?.getConnectedServers).toBe("function");

			await harness.agent.closeSession({ sessionId: created.sessionId });
			expect(hostManagerSpy.mock.calls.at(-1)?.[0]).toBeUndefined();
		} finally {
			hostManagerSpy.mockRestore();
		}
	}, 15_000);

	it("clears host mcpManager when no MCP servers are configured (#23390)", async () => {
		const harness = await createHarness();
		const hostManagerSpy = spyOn(FakeAgentSession.prototype, "setHostMcpManager");
		try {
			await harness.agent.newSession({ cwd: harness.cwdA, mcpServers: [] });
			expect(hostManagerSpy.mock.calls.at(-1)?.[0]).toBeUndefined();
		} finally {
			hostManagerSpy.mockRestore();
		}
	}, 15_000);

	it("keeps a client-declared server whose initial connect fails in a usable record", async () => {
		const harness = await createHarness();
		const created = await harness.agent.newSession({
			cwd: harness.cwdA,
			mcpServers: [{ name: "broken", command: "/nonexistent/omp-fixture-binary", args: [], env: [] }],
		});
		expectAcpStructure(zNewSessionResponse, created);
		// The failure chunk is deferred behind the bootstrap guard, never sent to a session the client does not know yet.
		expect(harness.updates.some(n => chunkText(n).includes(`MCP server "broken" failed to connect`))).toBe(false);
		expect(await reauthAfterFailure(harness, created.sessionId, "broken")).toContain(
			"stdio servers manage their own credentials",
		);
	}, 15_000);

	it("keeps an HTTP server with an expired client bearer reauthable through the real manager", async () => {
		const server = Bun.serve({ port: 0, fetch: () => new Response("expired", { status: 401 }) });
		try {
			const harness = await createHarness();
			const created = await harness.agent.newSession({
				cwd: harness.cwdA,
				mcpServers: [
					{
						name: "expired",
						type: "http",
						url: `http://127.0.0.1:${server.port}/mcp`,
						headers: [{ name: "Authorization", value: "Bearer stale" }],
					},
				],
			});
			expectAcpStructure(zNewSessionResponse, created);
			// The entry resolved (not "not found"); a 401 without OAuth metadata ends in a refusal.
			const reauthText = await reauthAfterFailure(harness, created.sessionId, "expired");
			expect(reauthText).not.toContain("not found");
			expect(reauthText.length).toBeGreaterThan(0);
		} finally {
			await server.stop(true);
		}
	}, 15_000);

	it("binds recovered MCP tools before the reauth prompt completes", async () => {
		// The fixture answers 401 with OAuth metadata until the fresh bearer arrives, then serves tools.
		const challenge = JSON.stringify({
			authorization_url: "https://auth.example.com/authorize",
			token_url: "https://auth.example.com/token",
		});
		const rpcResults: Record<string, unknown> = {
			initialize: {
				protocolVersion: "2025-03-26",
				capabilities: { tools: {} },
				serverInfo: { name: "fixture", version: "0.0.0" },
			},
			"tools/list": { tools: [{ name: "recovered_tool", inputSchema: { type: "object" } }] },
		};
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				// The transport's optional SSE GET gets 405 so it moves on.
				if (request.method !== "POST") return new Response(null, { status: 405 });
				if (request.headers.get("authorization") !== "Bearer fresh-access") {
					return new Response(challenge, { status: 401 });
				}
				const body = (await request.json()) as { id?: number; method?: string };
				const result = rpcResults[body.method ?? ""];
				return Response.json(
					result
						? { jsonrpc: "2.0", id: body.id, result }
						: { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "no method" } },
				);
			},
		});
		const database = new Database(":memory:");
		const authStorage = new AuthStorage(new SqliteAuthCredentialStore(database));
		// No browser in CI: stub the token exchange at the login boundary.
		const loginSpy = spyOn(oauthFlowModule.MCPOAuthFlow.prototype, "login").mockResolvedValue({
			access: "fresh-access",
			refresh: "fresh-refresh",
			expires: Date.now() + 3_600_000,
		});
		const url = `http://127.0.0.1:${server.port}/mcp`;
		const refreshGate = Promise.withResolvers<void>();
		try {
			const harness = await createHarness({ authStorage });
			// Start reauth after the initial unauthenticated connection has failed,
			// even when the MCP host takes longer than the default startup window.
			cfgMcpStartupTimeoutMs.set(Settings.instance, 0);
			const created = await harness.agent.newSession({
				cwd: harness.cwdA,
				mcpServers: [{ name: "expired", type: "http", url, headers: [] }],
			});
			expectAcpStructure(zNewSessionResponse, created);
			const session = harness.findSession(created.sessionId)!;

			// Gate non-empty refreshes so the reauth prompt cannot settle while the refresh is in flight.
			const refreshStarted = Promise.withResolvers<void>();
			const events: string[] = [];
			session.refreshMCPTools = async tools => {
				const names = namesOf(tools);
				if (names.length === 0) return;
				events.push(`refresh:start:${names.join(",")}`);
				if (names.includes("mcp__expired_recovered_tool")) refreshStarted.resolve();
				await refreshGate.promise;
				events.push("refresh:done");
			};
			let reauthSettled = false;
			const reauth = promptText(harness, created.sessionId, "/mcp reauth expired").then(response => {
				reauthSettled = true;
				return response;
			});

			await Promise.race([
				refreshStarted.promise,
				reauth.then(() => {
					throw new Error(
						`Reauth completed before binding recovered tools: ${harness.updates.map(chunkText).join("\n")}`,
					);
				}),
			]);
			await Bun.sleep(25);
			expect(reauthSettled).toBe(false);

			refreshGate.resolve();
			const response = await reauth;
			events.push("prompt:done");
			expect(response.stopReason).toBe("end_turn");
			expect(events.indexOf("refresh:done")).toBeLessThan(events.indexOf("prompt:done"));
			expect(authStorage.credentials.get(oauthFlowModule.mcpOAuthCredentialId(url))).toMatchObject({
				access: "fresh-access",
			});
		} finally {
			refreshGate.resolve();
			loginSpy.mockRestore();
			await server.stop(true);
			database.close();
		}
	}, 20_000);
});
