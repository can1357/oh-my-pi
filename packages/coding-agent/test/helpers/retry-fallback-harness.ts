import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentOptions, type AgentState } from "@oh-my-pi/pi-agent-core";
import { createCompactionSummaryMessage } from "@oh-my-pi/pi-agent-core/compaction";
import type { Api, AssistantMessage, Context, Model, ModelUsageHealth, ToolCall } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { CodexApiError } from "@oh-my-pi/pi-ai/providers/openai-codex/response-handler";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../../src/ui/theme/service";
import { restoreEnvValue } from "./settings-test-state";

export const SONNET = "anthropic/claude-sonnet-4-5";
export const HAIKU = "anthropic/claude-haiku-4-5";
export const MINI = "openai/gpt-4o-mini";
export const GPT4O = "openai/gpt-4o";
export const FLASH = "google/gemini-2.5-flash";

/** `provider/id` of a model. */
export const sel = (model: { provider: string; id: string }): string => `${model.provider}/${model.id}`;

/** A bundled catalog model by `provider/id` selector (the id may itself contain `/`). */
export function bundled(selector: string): Model<Api> {
	const slash = selector.indexOf("/");
	const model = getBundledModel(selector.slice(0, slash), selector.slice(slash + 1));
	if (!model) throw new Error(`Expected bundled model ${selector}`);
	return model;
}

/** Isolated settings with compaction off, a 5ms retry base delay, and the given roles assigned. */
export function retrySettings(
	overrides: Readonly<Record<string, unknown>> = {},
	roles: Readonly<Record<string, string>> = {},
): Settings {
	const settings = Settings.isolated({ "compaction.enabled": false, "retry.baseDelayMs": 5, ...overrides });
	for (const role in roles) settings.setModelRole(role, roles[role]);
	return settings;
}

export type Reply = MockResponse | AssistantMessageEventStream;
export interface CallInfo {
	/** Zero-based index of this call among calls to the same selector. */
	attempt: number;
	context: Context;
}
export type Responder = (model: Model<Api>, call: CallInfo) => Reply;
/** Per-selector replies: a single reply answers every call; a list answers successive calls, then `ok:<selector>`. */
export type ReplyTable = Readonly<Record<string, Reply | readonly Reply[]>>;

export interface ScriptedAgent {
	agent: Agent;
	/** `provider/id` of every request, in order. */
	requested: string[];
	contexts: Context[];
}

function tableResponder(table: ReplyTable): Responder {
	return (model, { attempt }) => {
		const entry = table[sel(model)];
		if (Array.isArray(entry)) return entry[attempt] ?? { content: [`ok:${sel(model)}`] };
		return (entry as Reply | undefined) ?? { content: [`ok:${sel(model)}`] };
	};
}

export type ScriptedAgentOptions = { state?: Partial<AgentState> } & Omit<AgentOptions, "initialState" | "streamFn">;

/** Agent whose stream answers each request through `respond` (default: `ok:<selector>`), recording every request. */
export function scriptedAgent(
	model: Model<Api>,
	respond: Responder | ReplyTable = {},
	options: ScriptedAgentOptions = {},
): ScriptedAgent {
	const responder = typeof respond === "function" ? respond : tableResponder(respond);
	const mock = createMockModel();
	const requested: string[] = [];
	const contexts: Context[] = [];
	const { state, ...agentOptions } = options;
	const agent = new Agent({
		getApiKey: target => `${target.provider}-test-key`,
		...agentOptions,
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [], ...state },
		streamFn: (target, context, streamOptions) => {
			const selector = sel(target);
			const attempt = requested.filter(entry => entry === selector).length;
			requested.push(selector);
			contexts.push(context);
			const reply = responder(target, { attempt, context });
			if (reply instanceof AssistantMessageEventStream) return reply;
			mock.push(reply);
			return mock.stream(target, context, streamOptions);
		},
	});
	return { agent, requested, contexts };
}

export function emptyUsage(): AssistantMessage["usage"] {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistantFor(model: Model<Api>, fields: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "error",
		timestamp: Date.now(),
		...fields,
	};
}

/** A stream that ends with a terminal error message carrying `fields` (stopReason defaults to `"error"`). */
export function errorStream(model: Model<Api>, fields: Partial<AssistantMessage>): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => stream.push({ type: "error", reason: "error", error: assistantFor(model, fields) }));
	return stream;
}

/** A stream ending with a finalized provider error, as a provider stream does. */
export function finalizedErrorStream(model: Model<Api>, failure: AIError.FinalizeResult): AssistantMessageEventStream {
	return errorStream(model, {
		stopReason: failure.stopReason,
		errorMessage: failure.message,
		errorStatus: failure.status,
		errorId: failure.id,
	});
}

/** A stream terminating with a `ThinkingLoop`-flagged error, as the loop guard aborts a repetitive stream (#8760). */
export function thinkingLoopErrorStream(model: Model<Api>): AssistantMessageEventStream {
	return errorStream(model, {
		errorMessage:
			"Thinking loop detected: the model repeated near-identical content (4 near-identical segments within the last 16). Treating as a stream stall and retrying.",
		errorId: AIError.create(AIError.Flag.ThinkingLoop),
	});
}

/** A stream ending in a 503 its provider transport already retried to its own budget. */
export function retriesExhaustedErrorStream(model: Model<Api>): AssistantMessageEventStream {
	return errorStream(model, {
		errorStatus: 503,
		errorMessage: "Gemini API error (503): The model is overloaded.",
		errorId: AIError.create(AIError.Flag.Transient, AIError.Flag.RetriesExhausted),
	});
}

/** Finalize a real Codex `turn_rate_limit_exceeded` 429 the way the provider does. */
export async function finalizeCodexCapacityError(retryAfterSeconds: string): Promise<AIError.FinalizeResult> {
	const body = {
		error: {
			type: "rate_limit_error",
			code: "turn_rate_limit_exceeded",
			message: "Codex is at capacity, please try again later",
		},
	};
	const response = new Response(JSON.stringify(body), {
		status: 429,
		headers: {
			"retry-after": retryAfterSeconds,
			"x-codex-primary-used-percent": "14",
			"x-codex-primary-reset-at": String(Math.floor(Date.now() / 1000) + 3 * 60 * 60),
		},
	});
	return AIError.finalize(await CodexApiError.fromResponse(response), {
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-5.6-sol",
	});
}

/** A native-compaction summary whose replay history carries one marker message and one compaction item. */
export function advisorNativeSummary(provider: string) {
	const compactionItem = { type: "compaction", encrypted_content: "native-advisor-transition-state" };
	const replacementHistory = [
		{
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: "retained-advisor-transition-decision" }],
		},
		compactionItem,
	];
	return {
		...createCompactionSummaryMessage("Native advisor history", 100_000, new Date().toISOString(), {
			providerPayload: { type: "openaiResponsesHistory", provider, items: replacementHistory },
		}),
		preserveData: { openaiRemoteCompaction: { provider, replacementHistory, compactionItem } },
		advisorUsageAnchorStartIndex: 1,
	};
}

/** A stream that completes normally with a single text block. */
export function textStream(model: Model<Api>, text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const partial = assistantFor(model, { content: [{ type: "text", text }], stopReason: "stop" });
		stream.push({ type: "start", partial });
		stream.push({ type: "text_start", contentIndex: 0, partial });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial });
		stream.push({ type: "done", reason: "stop", message: partial });
	});
	return stream;
}

/** A stream that emits (optionally signed thinking and) a complete tool call, then a socket error. */
export function transportErrorAfterToolCallStream(
	model: Model<Api>,
	toolCall: ToolCall,
	thinkingSignature?: string,
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const partial = assistantFor(model, { stopReason: "stop" });
		const thinking =
			thinkingSignature === undefined
				? undefined
				: { type: "thinking" as const, thinking: "Signed reasoning before the tool call.", thinkingSignature };
		if (thinking) partial.content.push(thinking);
		const contentIndex = partial.content.length;
		partial.content.push(toolCall);
		stream.push({ type: "start", partial });
		if (thinking) {
			stream.push({ type: "thinking_start", contentIndex: 0, partial });
			stream.push({ type: "thinking_delta", contentIndex: 0, delta: thinking.thinking, partial });
			stream.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial });
		}
		stream.push({ type: "toolcall_start", contentIndex, partial });
		stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments), partial });
		stream.push({ type: "toolcall_end", contentIndex, toolCall, partial });
		stream.push({
			type: "error",
			reason: "error",
			error: {
				...partial,
				stopReason: "error",
				errorMessage: "The socket connection was closed unexpectedly.",
				duration: 1000,
			},
		});
	});
	return stream;
}

export type SessionEventOf<T extends AgentSessionEvent["type"]> = Extract<AgentSessionEvent, { type: T }>;
export type EventLog = <T extends AgentSessionEvent["type"]>(type: T) => SessionEventOf<T>[];

/** Records every session event; call the result with an event type to get those events in order. */
export function recordEvents(session: AgentSession): EventLog {
	const events: AgentSessionEvent[] = [];
	session.subscribe(event => {
		events.push(event);
	});
	return <T extends AgentSessionEvent["type"]>(type: T) =>
		events.filter((event): event is SessionEventOf<T> => event.type === type);
}

/**
 * `retry_fallback_applied` payload (reason matched by substring). `runs` is `to` with the effort the switch applied,
 * for an entry that names none or another one. `from` and `runs` hold a colon only before their effort.
 */
export function applied(
	from: string,
	to: string,
	role: string,
	reason: string,
	runs = to,
): SessionEventOf<"retry_fallback_applied"> {
	return {
		type: "retry_fallback_applied",
		from,
		fromLabel: from.replace(":", " · "),
		to,
		toLabel: runs.replace(":", " · "),
		role,
		reason: expect.stringContaining(reason),
	};
}

/** Prompt and wait for the session to go idle. */
export async function turn(session: AgentSession, text = "Continue"): Promise<void> {
	await session.prompt(text);
	await session.waitForIdle();
}

/** The final message, asserted to be an assistant message. */
export function lastAssistant(session: AgentSession): AssistantMessage {
	const last = session.messages.at(-1);
	if (last?.role !== "assistant") throw new Error("Expected final assistant message");
	return last;
}

/** One pooled account entry of a usage-health report. */
export function account(
	credentialId: number,
	state: ModelUsageHealth["state"],
	extra: { remainingFraction?: number; selected?: true; resetsAt?: number } = {},
): ModelUsageHealth["accounts"][number] {
	return { credentialId, credentialType: "oauth", state, ...extra };
}

export type SessionOptions = Omit<AgentSessionConfig, "sessionManager" | "modelRegistry"> &
	Partial<Pick<AgentSessionConfig, "sessionManager" | "modelRegistry">>;

export interface FallbackSetup {
	/** The agent's initial model; default {@link SONNET}. */
	model?: string | Model<Api>;
	/** Retry fallback chains (`retry.fallbackChains`); an array is the `default` chain. */
	chains?: readonly string[] | Readonly<Record<string, readonly string[]>>;
	/** Extra settings overrides. */
	settings?: Readonly<Record<string, unknown>>;
	/** Role assignments; default `{ default: <model> }`. */
	roles?: Readonly<Record<string, string>>;
	respond?: Responder | ReplyTable;
	agent?: ScriptedAgentOptions;
	session?: Partial<SessionOptions>;
}

export interface FallbackRun extends ScriptedAgent {
	session: AgentSession;
	settings: Settings;
	sessionManager: SessionManager;
	model: Model<Api>;
	events: EventLog;
}

export interface RetryFallbackHarness {
	readonly tempDir: TempDir;
	readonly authStorage: AuthStorage;
	/** The model registry used by new sessions; tests may replace it (reset before each test). */
	registry: ModelRegistry;
	/** Construct a session disposed after the test. */
	session(options: SessionOptions): AgentSession;
	/** Scripted agent + retry settings + session in one call. */
	fallback(setup?: FallbackSetup): FallbackRun;
}

/**
 * Registers the shared fixture hooks: one auth DB and model registry for the file (building the
 * registry's catalog index is costly), cooldown suppressions cleared per test, sessions disposed and
 * env restored after each test.
 */
export function useRetryFallbackHarness(): RetryFallbackHarness {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let shared: ModelRegistry;
	let registry: ModelRegistry;
	const sessions: AgentSession[] = [];
	const savedEnv = ["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE"].map(key => [key, process.env[key]] as const);

	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-retry-fallback-");
		initTheme();
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		for (const provider of [
			"anthropic",
			"openai",
			"fireworks",
			"google",
			"google-vertex",
			"openrouter",
			"devin",
			"openai-codex",
		]) {
			authStorage.keys.setRuntime(provider, `${provider}-test-key`);
		}
		shared = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});
	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});
	beforeEach(() => {
		registry = shared;
		registry.clearSuppressedSelectors();
	});
	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		vi.restoreAllMocks();
		for (const [key, value] of savedEnv) restoreEnvValue(key, value);
		__resetDirsFromEnvForTests();
	});

	const harness: RetryFallbackHarness = {
		get tempDir() {
			return tempDir;
		},
		get authStorage() {
			return authStorage;
		},
		get registry() {
			return registry;
		},
		set registry(value) {
			registry = value;
		},
		session(options) {
			const session = new AgentSession({
				sessionManager: SessionManager.inMemory(),
				modelRegistry: registry,
				...options,
			});
			sessions.push(session);
			return session;
		},
		fallback(setup = {}) {
			const model = typeof setup.model === "object" ? setup.model : bundled(setup.model ?? SONNET);
			const chains = Array.isArray(setup.chains) ? { default: setup.chains } : setup.chains;
			const settings = retrySettings(
				{ ...(chains ? { "retry.fallbackChains": chains } : {}), ...setup.settings },
				setup.roles ?? { default: sel(model) },
			);
			const scripted = scriptedAgent(model, setup.respond, setup.agent);
			const sessionManager = setup.session?.sessionManager ?? SessionManager.inMemory();
			const session = harness.session({ agent: scripted.agent, settings, ...setup.session, sessionManager });
			return { ...scripted, session, settings, sessionManager, model, events: recordEvents(session) };
		},
	};
	return harness;
}
