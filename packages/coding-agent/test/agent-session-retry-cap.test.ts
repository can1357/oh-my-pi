import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentOptions, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type {
	ApiKey,
	AssistantMessage,
	AuthStorageOptions,
	Context,
	SimpleStreamOptions,
	TextContent,
	ThinkingContent,
	ToolCall,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { createCodexProviderStreamError } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import * as aiStream from "@oh-my-pi/pi-ai/stream";
import { claudeUsageProvider } from "@oh-my-pi/pi-ai/usage/claude";
import { openaiCodexUsageProvider } from "@oh-my-pi/pi-ai/usage/openai-codex";
import { opencodeGoUsageProvider } from "@oh-my-pi/pi-ai/usage/opencode-go";
import { kCursorExecResolved, kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import {
	applied,
	bundled,
	emptyUsage,
	finalizedErrorStream,
	lastAssistant,
	MINI,
	recordEvents,
	SONNET,
	sel,
	turn,
} from "./helpers/retry-fallback-harness";

const RETRY_CAP_MOCK_API_SOURCE = "agent-session-retry-cap-test";
const GPT5 = "openai/gpt-5";
const GPT55 = "openai/gpt-5.5";
const CODEX = "openai-codex/gpt-5.6-sol";
const GEMINI = "google/gemini-3.7-flash";
const GO_FLASH = "opencode-go/deepseek-v4-flash";
const GO_PRO = "opencode-go/deepseek-v4-pro";
const DAY = 24 * 3_600_000;

const RATE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}';
const QUOTA_ERROR = "429 quota exceeded for this account";
const CODEX_BODY_READ_ERROR =
	"Anthropic stream error (api_error): Transport error reading Codex response body: error decoding response body";
const CYBER_POLICY_ERROR =
	"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)";
const CYBER_POLICY_FAILURE: MockResponse = {
	content: [{ type: "thinking", thinking: "Checking whether this security request is allowed." }],
	stopReason: "error",
	errorMessage: CYBER_POLICY_ERROR,
};
const MODEL_DENIAL =
	"Codex error event: The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account. (code=model_not_found)";

/** Retry knobs shared by the delay-cap cases. */
const CAP = { "retry.baseDelayMs": 5, "retry.maxDelayMs": 100 };
const WAIT_FOR_RESET = { ...CAP, "retry.maxRetries": 2, "retry.modelFallback": false, "retry.waitForUsageReset": true };
const TRANSIENT = { "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000, "retry.maxRetries": 1 };

/** Wall-clock `YYYY-MM-DD HH:mm:ss` stamp `inMs` from now, shifted into a UTC+`zoneHours` zone. */
function wallStamp(inMs: number, zoneHours = 8): string {
	return new Date(Date.now() + inMs + zoneHours * 3_600_000).toISOString().slice(0, 19).replace("T", " ");
}

/** The bearer the provider stream was called with. */
function keyOf(options: SimpleStreamOptions | undefined): string {
	const apiKey = options?.apiKey as ApiKey | undefined;
	const resolved = typeof apiKey === "function" ? apiKey({ lastChance: false, error: undefined }) : apiKey;
	const bearer =
		typeof resolved === "string" ? resolved : resolved && "apiKey" in resolved ? resolved.apiKey : undefined;
	if (typeof bearer !== "string") throw new Error("Expected API key to be resolved before streaming");
	return bearer;
}

const apiKeys = (keys: readonly string[]) => keys.map(key => ({ type: "api_key" as const, key }));

type Block = TextContent | ThinkingContent | ToolCall;

/**
 * A stream emitting `blocks` (indexes in `open` get no `*_end` event), then a terminal error carrying `end`,
 * or `done` when `end` is omitted. `before` runs ahead of the first event.
 */
function scriptedStream(
	model: Model,
	blocks: readonly Block[],
	end?: Partial<AssistantMessage>,
	options: { open?: readonly number[]; before?: () => unknown } = {},
): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(async () => {
		if (options.before) await options.before();
		const partial: AssistantMessage = {
			role: "assistant",
			content: [...blocks],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial });
		for (const [contentIndex, block] of blocks.entries()) {
			const closed = !options.open?.includes(contentIndex);
			if (block.type === "text") {
				stream.push({ type: "text_start", contentIndex, partial });
				stream.push({ type: "text_delta", contentIndex, delta: block.text, partial });
				if (closed) stream.push({ type: "text_end", contentIndex, content: block.text, partial });
			} else if (block.type === "thinking") {
				stream.push({ type: "thinking_start", contentIndex, partial });
				stream.push({ type: "thinking_delta", contentIndex, delta: block.thinking, partial });
				if (closed) stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial });
			} else {
				const delta = block[kStreamingPartialJson] ?? JSON.stringify(block.arguments);
				stream.push({ type: "toolcall_start", contentIndex, partial });
				stream.push({ type: "toolcall_delta", contentIndex, delta, partial });
				if (closed) stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial });
			}
		}
		if (!end) {
			stream.push({ type: "done", reason: "stop", message: partial });
			return;
		}
		const reason = end.stopReason === "aborted" ? "aborted" : "error";
		stream.push({ type: "error", reason, error: { ...partial, stopReason: "error", ...end } });
	});
	return stream;
}

type Reply = MockResponse | AssistantMessageEventStream;
interface Call {
	model: Model;
	/** 1-based index of this call across every model. */
	n: number;
	context: Context;
	options?: SimpleStreamOptions;
}
type Respond = (call: Call) => Reply | Promise<Reply>;

interface RetrySetup {
	/** Initial model; default {@link SONNET}. */
	model?: string | Model;
	/** Replies in call order (the last repeats), or a per-call responder. */
	replies?: readonly Reply[] | Respond;
	/** Settings overrides on top of disabled compaction. */
	settings?: Readonly<Record<string, unknown>>;
	/** Role assignments; default `{ default: <model> }`. */
	roles?: Readonly<Record<string, string>>;
	registry?: ModelRegistry;
	/**
	 * Keys come from the registry's credential pool (no runtime key is injected); a string also pins the
	 * provider session id. `agent.getApiKey` still overrides the resolver.
	 */
	pool?: true | string;
	/** Route calls through `streamSimple` to a mock carrying the requested provider and id. */
	simple?: boolean;
	tools?: AgentTool[];
	agent?: Partial<AgentOptions>;
	session?: Partial<AgentSessionConfig>;
	/** Mock scheduler waits, advancing the clocks with them (default true). */
	clock?: boolean;
}

/**
 * Contract: when the provider asks us to wait longer than `retry.maxDelayMs`
 * and we have no credential/model fallback to switch to, the auto-retry
 * loop MUST fail fast — preserving the terminal error message in agent
 * state and skipping the long sleep entirely.
 *
 * Without this defense, an Anthropic `429 rate_limit_error` with
 * `retry-after-ms=11180000` (≈3 hours) pinned a subagent in the retry
 * sleep, leaving the parent task tool stuck on the review phase for hours
 * (see GitHub issue #607).
 */
describe("AgentSession retry delay cap", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;
	const storages: AuthStorage[] = [];

	beforeAll(async () => {
		tempDir = TempDir.createSync("pi-retry-cap-");
		// Fake Copilot keys must not reach github.com through the background billing probe.
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"), { copilotBillingProbe: false });
		modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	});

	beforeEach(async () => {
		// A live env var now overrides a stored static api_key; these tests rotate stored
		// credentials, so neutralize env resolution (ignores every provider's ambient env key).
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		for (const provider of ["anthropic", "openai-codex", "opencode-go"]) {
			await authStorage.credentials.remove(provider);
		}
		for (const provider of [
			"anthropic",
			"openai",
			"openai-codex",
			"opencode-go",
			"openrouter",
			"github-copilot",
			"zai",
			"cc-switch-zhipu-glm",
			"cursor",
		]) {
			authStorage.keys.removeRuntime(provider);
		}
		authStorage.keys.setRuntime("anthropic", "anthropic-test-key");
		modelRegistry.clearSuppressedSelectors();
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		for (const storage of storages.splice(0)) storage.close();
		unregisterCustomApis(RETRY_CAP_MOCK_API_SOURCE);
		vi.restoreAllMocks();
	});

	afterAll(() => {
		authStorage.close();
		tempDir.removeSync();
	});

	function retrySession(setup: RetrySetup = {}) {
		const model = typeof setup.model === "object" ? setup.model : bundled(setup.model ?? SONNET);
		const registry = setup.registry ?? modelRegistry;
		const replies = setup.replies ?? [];
		const respond: Respond =
			typeof replies === "function" ? replies : ({ n }) => replies[n - 1] ?? replies.at(-1) ?? { content: ["ok"] };
		const requested: string[] = [];
		const times: number[] = [];
		const contexts: Context[] = [];
		const mocks = new Map<string, MockModel>();
		let calls = 0;
		const answer = (target: Model, context: Context, options?: SimpleStreamOptions) => {
			contexts.push(context);
			return respond({ model: target, n: ++calls, context, options });
		};
		const mockFor = (target: Model): MockModel => {
			let mock = mocks.get(sel(target));
			if (!mock) {
				const handler = setup.simple
					? (context: Context, options?: SimpleStreamOptions) =>
							answer(target, context, options) as MockResponse | Promise<MockResponse>
					: undefined;
				mock = createMockModel({ id: target.id, provider: target.provider, handler });
				mocks.set(sel(target), mock);
			}
			return mock;
		};
		if (setup.simple) registerMockApi(RETRY_CAP_MOCK_API_SOURCE);
		const sessionId = typeof setup.pool === "string" ? setup.pool : undefined;
		const agent: Agent = new Agent({
			getApiKey: setup.pool
				? target => registry.resolver(target, sessionId ?? agent.sessionId)
				: target => `${target.provider}-test-key`,
			...(sessionId ? { sessionId } : {}),
			...setup.agent,
			initialState: { model, systemPrompt: ["Test"], tools: setup.tools ?? [], messages: [] },
			streamFn: (target, context, options) => {
				requested.push(sel(target));
				times.push(Date.now());
				if (setup.simple) return aiStream.streamSimple(mockFor(target), context, options);
				const toStream = (reply: Reply) => {
					if (reply instanceof AssistantMessageEventStream) return reply;
					const mock = mockFor(target);
					mock.push(reply);
					return mock.stream(target, context, options);
				};
				const reply = answer(target, context, options);
				return reply instanceof Promise ? reply.then(toStream) : toStream(reply);
			},
		});
		const settings = Settings.isolated({ "compaction.enabled": false, ...setup.settings });
		const roles = setup.roles ?? { default: sel(model) };
		for (const role in roles) settings.setModelRole(role, roles[role]);
		if (!setup.registry && !setup.pool) authStorage.keys.setRuntime(model.provider, `${model.provider}-test-key`);
		const created = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: registry,
			...(sessionId ? { providerSessionId: sessionId } : {}),
			...setup.session,
		});
		session = created;
		const events = recordEvents(created);
		// Spy after construction so the constructor's no-op work isn't intercepted.
		const waitSpy = setup.clock === false ? undefined : mockSchedulerWaitWithClock();
		const waits = (): number[] => waitSpy?.mock.calls.map(call => call[0]) ?? [];
		return { session: created, model, requested, times, contexts, events, waits };
	}

	async function run(setup: RetrySetup, prompt = "Go") {
		const result = retrySession(setup);
		await turn(result.session, prompt);
		return result;
	}

	async function isolatedStorage(
		options: AuthStorageOptions,
		store = new SqliteAuthCredentialStore(new Database(":memory:")),
	): Promise<AuthStorage> {
		const storage = new AuthStorage(store, options);
		storages.push(storage);
		await storage.credentials.reload();
		return storage;
	}

	interface UsageWindow {
		limited?: boolean;
		resetInMs: number;
	}
	interface UsageReport {
		/** Default: an unexhausted window resetting in 5 minutes. */
		rolling?: UsageWindow;
		weekly: UsageWindow;
	}
	interface PriorBlock {
		retryAfterMs: number;
		providerTimed?: true;
		/** Read the block back through a fresh storage over the same database, as after a restart. */
		restart?: true;
	}

	/**
	 * OpenCode Go credentials whose usage endpoint reports `report(authorization)`, so tests drive
	 * report-derived unblock deadlines without network access. A past reset models an exhausted window
	 * with no future reset (a permanent cap). `prior` is a block a sibling session already stored.
	 */
	async function opencodeUsage(
		report: (authorization: string | null) => UsageReport,
		keys: readonly string[] = ["opencode-go-usage-key"],
		prior?: PriorBlock,
	): Promise<{ storage: AuthStorage; registry: ModelRegistry }> {
		const startMs = Date.now();
		const window = ({ limited, resetInMs }: UsageWindow) => ({
			status: limited ? "rate-limited" : "ok",
			percent: limited ? 100 : 12,
			resetsAt: new Date(startMs + resetInMs).toISOString(),
		});
		const options: AuthStorageOptions = {
			usageProviderResolver: provider => (provider === "opencode-go" ? opencodeGoUsageProvider : undefined),
			usageFetch: (async (_url: string, init?: RequestInit) => {
				const { rolling = { resetInMs: 300_000 }, weekly } = report(
					new Headers(init?.headers).get("authorization"),
				);
				return Response.json({
					usage: { rolling: window(rolling), weekly: window(weekly), monthly: window({ resetInMs: 30 * DAY }) },
				});
			}) as unknown as typeof fetch,
		};
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		let storage = await isolatedStorage(options, store);
		await storage.credentials.set("opencode-go", apiKeys(keys));
		if (prior) {
			// Binding the credential to the sibling session, as a real prior turn would have.
			await storage.keys.get("opencode-go", "sibling-session");
			const { retryAfterMs, providerTimed } = prior;
			await storage.limits.markReached("opencode-go", "sibling-session", { retryAfterMs, providerTimed });
			if (prior.restart) storage = await isolatedStorage(options, store);
		}
		return { storage, registry: new ModelRegistry(storage, path.join(tempDir.path(), "models.yml")) };
	}

	interface ReportCase {
		model?: string | (() => Model);
		usage?: UsageReport;
		prior?: PriorBlock;
	}

	async function caseSetup({ model, usage, prior }: ReportCase): Promise<RetrySetup> {
		if (!usage) return { model: typeof model === "function" ? model() : model };
		const { registry } = await opencodeUsage(() => usage, undefined, prior);
		return { model: GO_FLASH, registry, pool: true };
	}

	interface FailFastCase extends ReportCase {
		name: string;
		error: () => string;
		settings: Readonly<Record<string, unknown>>;
		/** Exact terminal error, or substrings it must contain. */
		finalError: string | readonly string[];
		lastError: string;
	}

	it.each<FailFastCase>([
		{
			name: "a retry-after past retry.maxDelayMs (#607)",
			// 11.18M ms == ~3.1 hours, matching the report on the original incident.
			error: () => `${RATE_LIMIT_ERROR} retry-after=11180.0005`,
			settings: CAP,
			finalError: ["exceeds retry.maxDelayMs", "Provider requested 11180001ms wait"],
			lastError: "rate_limit_error",
		},
		{
			// The default is unchanged: a multi-hour usage-limit wait without the opt-in MUST fail fast.
			name: "a long usage-limit reset when retry.waitForUsageReset is off",
			error: () => `429 已达到 5 小时的使用上限。您的限额将在 ${wallStamp(7_200_000, 0)} 重置。`,
			settings: { ...CAP, "retry.modelFallback": false },
			finalError: ["exceeds retry.maxDelayMs"],
			lastError: "使用上限",
		},
		{
			// The opt-in covers usage-limit resets only, so the hung-subagent guard keeps working for overloads.
			name: "a long transient retry-after when retry.waitForUsageReset is set",
			error: () => "503 service unavailable: overloaded_error retry-after-ms=3600000",
			settings: { ...CAP, "retry.waitForUsageReset": true },
			finalError: ["exceeds retry.maxDelayMs"],
			lastError: "overloaded_error",
		},
		{
			// A hintless usage limit only gets the 30-minute heuristic, which must not authorize the opt-in.
			// An out-of-money balance has no reset clock, so the error surfaces as the provider stated it.
			name: "a hintless usage limit (402 balance) when retry.waitForUsageReset is set",
			error: () => "402 Insufficient balance, please top up your account",
			settings: { ...WAIT_FOR_RESET, "retry.maxDelayMs": 3_000_000 },
			finalError: "402 Insufficient balance, please top up your account",
			lastError: "Insufficient balance",
		},
		{
			// A report is authoritative only when EVERY exhausted window carries a future reset.
			name: "a co-exhausted usage window with no future reset despite a timed one",
			usage: { rolling: { limited: true, resetInMs: 7_200_000 }, weekly: { limited: true, resetInMs: -3_600_000 } },
			error: () => QUOTA_ERROR,
			settings: WAIT_FOR_RESET,
			finalError: ["exceeds retry.maxDelayMs"],
			lastError: "quota exceeded",
		},
	])("fails fast on $name", async row => {
		const { session, model, requested, events, waits } = await run({
			...(await caseSetup(row)),
			replies: [{ throw: row.error() }],
			settings: row.settings,
		});

		// The cap fires before scheduler.wait: one model call, no retry, no long sleep.
		expect(requested).toEqual([sel(model)]);
		expect(events("auto_retry_start")).toHaveLength(0);
		const [end, ...moreEnds] = events("auto_retry_end");
		expect(moreEnds).toEqual([]);
		expect(end.success).toBe(false);
		if (typeof row.finalError === "string") expect(end.finalError).toBe(row.finalError);
		else for (const part of row.finalError) expect(end.finalError).toContain(part);
		expect(Math.max(0, ...waits())).toBeLessThanOrEqual(100);
		// The terminal error stays as the last assistant message so the caller can act on it.
		const last = lastAssistant(session);
		expect(last.stopReason).toBe("error");
		expect(last.errorMessage).toContain(row.lastError);
		expect(session.isRetrying).toBe(false);
	});

	interface SleepCase extends ReportCase {
		name: string;
		error: () => string;
		/** Default {@link WAIT_FOR_RESET}. */
		settings?: Readonly<Record<string, unknown>>;
		/** Exact delay, or an exclusive-inclusive `(low, high]` range. */
		delay: number | readonly [number, number];
		/** Upper bound for every scheduler wait. */
		maxWait?: number;
	}

	const codingPlan = (baseUrlSuffix: string) => (): Model => {
		const model = bundled("zhipu-coding-plan/glm-5.3-flashx");
		return { ...model, provider: "cc-switch-zhipu-glm", baseUrl: `${model.baseUrl}${baseUrlSuffix}` };
	};
	const codingPlanError = () => `429 已达到 5 小时的使用上限，您的限额将在 ${wallStamp(4_900_000)} 重置. (type=1308)`;

	it.each<SleepCase>([
		{
			// Z.AI's English code-1308: a timezone-naive Beijing reset plus a shorter retry-after-ms.
			name: "past retry.maxDelayMs until a Z.AI usage-limit reset when retry.waitForUsageReset is set",
			model: "zai/glm-5.3",
			error: () =>
				`429 code 1308, Usage limit reached for 5 hour. Your limit will reset at ${wallStamp(7_200_000)} retry-after-ms=5000`,
			delay: [7_000_000, 7_200_000],
		},
		{
			name: "until the Coding Plan endpoint reset for a custom provider",
			model: codingPlan(""),
			error: codingPlanError,
			delay: [4_890_000, 4_900_000],
		},
		{
			name: "until the Coding Plan endpoint reset for a custom provider with a trailing-slash base URL",
			model: codingPlan("/"),
			error: codingPlanError,
			delay: [4_890_000, 4_900_000],
		},
		{
			// A naive stamp conflicting with the relative hint sleeps the relative signal only; the retry is the probe.
			name: "the relative hint when a naive reset stamp conflicts with it",
			error: () =>
				`429 Usage limit reached for 5 hour. Your limit will reset at ${wallStamp(1_788_000)} retry-after-ms=1788000`,
			delay: 1_788_000,
		},
		{
			// `retry-after-ms=0` is "retry now", not "no hint" (which would trip the cap on the heuristic).
			name: "briefly on a zero-valued usage-limit retry hint",
			error: () => "429 quota exceeded. retry-after-ms=0",
			delay: [0, 100],
			maxWait: 100,
		},
		{
			// Waking on the shorter appended hint would retry a still-blocked credential.
			name: "until the account reset over a shorter appended retry hint",
			error: () => "429 quota exceeded. Your limit will reset in 13 minutes. retry-after-ms=5000",
			delay: 13 * 60_000,
		},
		{
			name: "past retry.maxDelayMs until a 429 'rests until <ISO> (quota)' reset",
			// `HTTP 429` prefix: the mock omits `errorStatus`, so the text alone must classify as 429.
			error: () =>
				`HTTP 429 rests until ${new Date(Date.now() + 360_000).toISOString().replace(/\.\d{3}Z$/, "Z")} (quota)`,
			settings: { ...WAIT_FOR_RESET, "retry.maxDelayMs": 300_000 },
			delay: [358_000, 360_000],
		},
		{
			name: "the reason backoff for a transient rate-limit 429 without a provider hint",
			error: () => "429 Rate limit exceeded, too many requests",
			settings: {
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 60_000,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			delay: 30_000,
		},
		{
			name: "the 45-75s backoff for a hintless Google MODEL_CAPACITY_EXHAUSTED 429",
			error: () =>
				`429 ${JSON.stringify({
					error: {
						code: 429,
						message: "Resource has been exhausted (e.g. check quota).",
						status: "RESOURCE_EXHAUSTED",
						details: [
							{
								"@type": "type.googleapis.com/google.rpc.ErrorInfo",
								reason: "MODEL_CAPACITY_EXHAUSTED",
								domain: "googleapis.com",
							},
						],
					},
				})}`,
			settings: {
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 90_000,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			delay: [44_999, 75_000],
		},
		{
			// Sanity: a short retry-after still goes through the normal transient recovery.
			name: "a retry-after under retry.maxDelayMs",
			error: () => "503 service unavailable: overloaded_error retry-after-ms=50",
			settings: { "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000 },
			delay: [0, 5_000],
		},
		{
			// The weekly window outlasts the 60s error hint: waking on the hint would retry a blocked credential.
			name: "until the report-derived unblock deadline when it outlasts the error hint",
			usage: { weekly: { limited: true, resetInMs: 7_200_000 } },
			error: () => "429 Weekly usage limit reached. type=GoUsageLimitError retry-after-ms=60000",
			delay: [7_100_000, 7_200_000],
		},
		{
			name: "on a report-derived reset with no error-text hint",
			usage: { weekly: { limited: true, resetInMs: 7_200_000 } },
			error: () => QUOTA_ERROR,
			delay: [7_100_000, 7_200_000],
		},
		{
			// A complete report window resetting sooner than the 30-minute heuristic replaces it.
			name: "on a shorter authoritative report reset with no error-text hint",
			usage: { weekly: { limited: true, resetInMs: 300_000 } },
			error: () => QUOTA_ERROR,
			delay: [290_000, 300_000],
		},
		{
			// The stored block merges every mark for the shared credential (longest wins).
			name: "a sibling session's longer stored block over a short report reset",
			usage: { weekly: { limited: true, resetInMs: 300_000 } },
			prior: { retryAfterMs: 7_200_000, providerTimed: true },
			error: () => QUOTA_ERROR,
			delay: [7_100_000, 7_200_000],
		},
		{
			// A provider-timed prior block shorter than the 30-minute heuristic must survive the merge too.
			name: "a pre-existing block shorter than the heuristic over a short report reset",
			usage: { weekly: { limited: true, resetInMs: 300_000 } },
			prior: { retryAfterMs: 1_200_000, providerTimed: true },
			error: () => QUOTA_ERROR,
			delay: [1_150_000, 1_200_000],
		},
		{
			// A prior heuristic-only guess has no provider authority.
			name: "the report reset over a heuristic-only prior block",
			usage: { weekly: { limited: true, resetInMs: 300_000 } },
			prior: { retryAfterMs: 1_800_000 },
			error: () => QUOTA_ERROR,
			delay: [290_000, 300_000],
		},
		{
			// Persisted blocks carry no provenance, so a persisted guess must not read as provider timing.
			name: "the report reset over a persisted heuristic prior block after a restart",
			usage: { weekly: { limited: true, resetInMs: 300_000 } },
			prior: { retryAfterMs: 1_800_000, restart: true },
			error: () => QUOTA_ERROR,
			delay: [290_000, 300_000],
		},
	])("sleeps $name, then recovers", async row => {
		const { session, model, requested, events, waits } = await run({
			...(await caseSetup(row)),
			replies: [{ throw: row.error() }, { content: ["recovered"] }],
			settings: row.settings ?? WAIT_FOR_RESET,
		});

		const [start, ...moreStarts] = events("auto_retry_start");
		expect(moreStarts).toEqual([]);
		if (typeof row.delay === "number") {
			expect(start.delayMs).toBe(row.delay);
		} else {
			expect(start.delayMs).toBeGreaterThan(row.delay[0]);
			expect(start.delayMs).toBeLessThanOrEqual(row.delay[1]);
		}
		if (row.maxWait !== undefined) expect(Math.max(0, ...waits())).toBeLessThanOrEqual(row.maxWait);
		expect(requested).toEqual([sel(model), sel(model)]);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
		expect(lastAssistant(session).stopReason).toBe("stop");
		expect(session.isRetrying).toBe(false);
	});

	it.each([
		{ hint: "future", optedIn: true },
		{ hint: "future", optedIn: false },
		{ hint: "missing", optedIn: true },
		{ hint: "expired", optedIn: true },
		{ hint: "malformed", optedIn: true },
	] as const)(
		"handles a $hint Codex stream reset with 99% cached usage (opt-in: $optedIn)",
		async ({ hint, optedIn }) => {
			const provider = "openai-codex";
			const sessionId = "codex-stream-reset";
			const reset = Math.floor(Date.now() / 1000) + 3600;
			const usageProvider = { ...openaiCodexUsageProvider, fetchUsage: async () => null };
			const storage = await isolatedStorage({
				usageProviderResolver: id => (id === provider ? usageProvider : undefined),
			});
			await storage.credentials.set(provider, [
				{
					type: "oauth",
					access: "test-access",
					refresh: "test-refresh",
					expires: Date.now() + DAY,
					accountId: "test",
				},
			]);
			await storage.keys.get(provider, sessionId);
			expect(
				storage.usage.ingestHeaders(
					provider,
					{
						"x-codex-primary-used-percent": "99",
						"x-codex-primary-window-minutes": "300",
						"x-codex-primary-reset-at": String(reset),
					},
					{ sessionId, responseStatus: 200 },
				),
			).toBe(true);

			const stamps = { future: reset, expired: reset - 7200, malformed: "later" };
			const { session, requested, times, events } = await run({
				model: CODEX,
				registry: new ModelRegistry(storage, path.join(tempDir.path(), "models.yml")),
				pool: sessionId,
				settings: { ...WAIT_FOR_RESET, "retry.maxDelayMs": 300_000, "retry.waitForUsageReset": optedIn },
				replies: async ({ model, n }) => {
					if (n > 1) return { content: ["resumed"] };
					const error = createCodexProviderStreamError({
						type: "error",
						status: 429,
						error: {
							type: "usage_limit_reached",
							message: "The usage limit has been reached",
							...(hint === "missing" ? {} : { resets_at: stamps[hint] }),
						},
					});
					const failure = await AIError.finalize(error, { api: model.api, provider, model: model.id });
					return finalizedErrorStream(model, failure);
				},
			});

			if (!optedIn || hint !== "future") {
				expect(requested).toEqual([CODEX]);
				expect(events("auto_retry_start")).toEqual([]);
				expect(events("auto_retry_end")).toEqual([
					expect.objectContaining({
						success: false,
						finalError: expect.stringContaining("exceeds retry.maxDelayMs"),
					}),
				]);
				return;
			}
			expect(events("auto_retry_start")).toHaveLength(1);
			expect(requested).toEqual([CODEX, CODEX]);
			expect(times[1]).toBeGreaterThanOrEqual(reset * 1000);
			expect(times[1]).toBeLessThan(reset * 1000 + 10_000);
			expect(lastAssistant(session).content).toEqual([{ type: "text", text: "resumed" }]);
		},
	);

	it.each([
		{ name: "waits for an in-cap reset", maxDelayMs: 3_000_000, outcome: "wait" },
		{ name: "reports the actual over-cap reset and configured cap", maxDelayMs: 1_500_000, outcome: "fail" },
		{ name: "waits for an over-cap reset when opted in", maxDelayMs: 1_500_000, outcome: "opt-in" },
		{
			name: "tries the usage-limit model fallback before failing an over-cap reset",
			maxDelayMs: 1_500_000,
			outcome: "fallback",
		},
	])("Gemini quota $name", async ({ maxDelayMs, outcome }) => {
		authStorage.keys.setRuntime("openai", "openai-test-key");
		const quotaError = `Google API error (429): ${JSON.stringify({
			error: {
				code: 429,
				status: "RESOURCE_EXHAUSTED",
				message: "Resets in 2s.",
				details: [
					{
						"@type": "type.googleapis.com/google.rpc.ErrorInfo",
						reason: "RATE_LIMIT_EXCEEDED",
						domain: "generativelanguage.googleapis.com",
						metadata: { quotaResetDelay: "30m" },
					},
				],
			},
		})}`;
		const { session, requested, times, events } = await run({
			model: GEMINI,
			replies: [{ throw: quotaError }, { content: ["Recovered"] }],
			settings: {
				"retry.maxDelayMs": maxDelayMs,
				"retry.maxRetries": 1,
				"retry.waitForUsageReset": outcome === "opt-in",
				"retry.modelFallback": outcome === "fallback",
				"retry.fallbackOn": "usage-limit",
				"retry.fallbackChains": { [GEMINI]: [MINI] },
			},
		});

		if (outcome === "fail") {
			expect(requested).toEqual([GEMINI]);
			expect(events("auto_retry_start")).toHaveLength(0);
			expect(events("auto_retry_end")).toEqual([
				expect.objectContaining({
					success: false,
					finalError: `Provider requested 1800000ms wait, exceeds retry.maxDelayMs (${maxDelayMs}ms). Original error: ${quotaError}`,
				}),
			]);
			return;
		}
		expect(requested).toEqual([GEMINI, outcome === "fallback" ? MINI : GEMINI]);
		expect(events("auto_retry_start")).toEqual([
			expect.objectContaining({ delayMs: outcome === "fallback" ? 0 : 1_800_000 }),
		]);
		if (outcome !== "fallback") expect(times[1] - times[0]).toBeGreaterThanOrEqual(1_800_000);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
		expect(lastAssistant(session).content).toContainEqual({ type: "text", text: "Recovered" });
	});

	it("continues a quota-blocked turn after sleep passes the wall deadline but not the uptime deadline", async () => {
		const delayMs = 220 * 60_000;
		const { session } = retrySession({
			replies: [
				{ throw: `429 Usage limit reached. retry-after-ms=${delayMs}` },
				{ content: ["recovered after wake"] },
			],
			settings: { "retry.maxDelayMs": 0, "retry.modelFallback": false, "retry.waitForUsageReset": true },
			clock: false,
		});
		let wall = Date.now();
		let monotonic = performance.now();
		let resumed = false;
		vi.spyOn(Date, "now").mockImplementation(() => wall);
		vi.spyOn(performance, "now").mockImplementation(() => monotonic);
		vi.spyOn(scheduler, "wait").mockImplementation(async (delay, options) => {
			options?.signal?.throwIfAborted();
			if (!resumed && session.isRetrying) {
				wall += delayMs + 60_000;
				monotonic += 1_000;
				resumed = true;
			} else {
				if (resumed && delay > 1_000) throw new Error("Re-armed an expired quota deadline");
				wall += delay;
				monotonic += delay;
			}
		});

		await turn(session, "Continue after the quota reset");
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "recovered after wake" }]);
		expect(session.isRetrying).toBe(false);
	});

	it.each([
		{ name: "resumes an hours-long usage wait on", exhausted: false },
		{ name: "keeps waiting out a usage limit past an already exhausted", exhausted: true },
	])("$name account another process signs in", async ({ exhausted }) => {
		const provider = "openai-codex";
		const sessionId = "codex-cross-process-login";
		const resetInMs = 4 * 3_600_000;
		const dbPath = path.join(tempDir.path(), `cross-process-login-${exhausted}.db`);
		const oauth = (name: string) => ({
			type: "oauth" as const,
			access: `access-${name}`,
			refresh: `refresh-${name}`,
			expires: Date.now() + 30 * DAY,
			accountId: name,
		});
		const options: AuthStorageOptions = { usageProviderResolver: () => undefined };
		const storage = await isolatedStorage(options, new SqliteAuthCredentialStore(new Database(dbPath)));
		await storage.credentials.set(provider, [oauth("spent")]);
		// A second connection to the same database, as another omp process holds.
		const otherProcess = await isolatedStorage(options, new SqliteAuthCredentialStore(new Database(dbPath)));

		const keys: string[] = [];
		const { session, times, events } = retrySession({
			model: CODEX,
			registry: new ModelRegistry(storage, path.join(tempDir.path(), "models.yml")),
			pool: sessionId,
			settings: WAIT_FOR_RESET,
			clock: false,
			replies: ({ options: request }) => {
				keys.push(keyOf(request));
				return keys.at(-1) === "access-spent"
					? { throw: `429 Usage limit reached. retry-after-ms=${resetInMs}` }
					: { content: ["continued"] };
			},
		});
		const waitSpy = mockSchedulerWaitWithClock();
		const advanceClock = waitSpy.getMockImplementation()!;
		let loginAtMs: number | undefined;
		const waitStartMs = Date.now();
		waitSpy.mockImplementation(async (delayMs, waitOptions) => {
			await advanceClock(delayMs, waitOptions);
			if (loginAtMs === undefined && session.isRetrying && Date.now() - waitStartMs > 60_000) {
				loginAtMs = Date.now();
				await otherProcess.credentials.set(provider, [oauth("spent"), oauth("fresh")]);
				if (exhausted) {
					await otherProcess.limits.markReached(provider, undefined, {
						apiKey: "access-fresh",
						retryAfterMs: 2 * resetInMs,
						providerTimed: true,
					});
				}
			}
		});

		await turn(session, "Go");
		if (exhausted) {
			expect(times[1] - times[0]).toBeGreaterThanOrEqual(resetInMs);
			return;
		}
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(keys).toEqual(["access-spent", "access-fresh"]);
		expect(times[1] - loginAtMs!).toBeLessThan(60_000);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "continued" }]);
	});

	/**
	 * Claude's OAuth endpoints for accounts blocked on their 5h window, each with one saved reset,
	 * as two omp processes sharing one database see them.
	 */
	async function claudeSavedReset(dbName: string, accounts: readonly string[]) {
		const spent = new Set<string>();
		const resetInMs = 4 * 3_600_000;
		const options: AuthStorageOptions = {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsageProvider : undefined),
			usageFetch: (async (input: string | URL | Request, init?: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : input);
				const account = new Headers(init?.headers).get("authorization")?.replace("Bearer access-", "") ?? "";
				if (url.pathname.endsWith("/reset_rate_limits")) {
					spent.add(account);
					return Response.json({ result: "reset", resets_left: 0, cleared: ["five_hour"] });
				}
				const used = spent.has(account) ? 0 : 100;
				return Response.json({
					five_hour: { utilization: used, resets_at: new Date(Date.now() + resetInMs).toISOString() },
					seven_day: { utilization: 40, resets_at: new Date(Date.now() + 3 * DAY).toISOString() },
					cedar_ember: {
						eligible: true,
						at_limit: used === 100,
						exhausted: used === 100 ? ["five_hour"] : [],
						next_grant_id: spent.has(account) ? null : "saved-reset",
						grants: spent.has(account)
							? []
							: [
									{
										id: "saved-reset",
										label: "Saved reset",
										resets_total: 1,
										resets_left: 1,
										starts_at: new Date(Date.now() - DAY).toISOString(),
										ends_at: new Date(Date.now() + DAY).toISOString(),
										clears: ["five_hour"],
										paused: false,
										usable_now: true,
										use_requires_limit: true,
										percent_used: { five_hour: 100 },
										blocking: [],
									},
								],
					},
					juniper_tide: { eligible: false, in_experiment: false, available: false, arm: "control" },
				});
			}) as typeof fetch,
		};
		const dbPath = path.join(tempDir.path(), dbName);
		const open = () => isolatedStorage(options, new SqliteAuthCredentialStore(new Database(dbPath)));
		const storage = await open();
		await storage.credentials.set(
			"anthropic",
			accounts.map(name => ({
				type: "oauth" as const,
				access: `access-${name}`,
				refresh: `refresh-${name}`,
				expires: Date.now() + 30 * DAY,
				accountId: name,
				orgId: `org-${name}`,
				email: `${name}@example.com`,
			})),
		);
		const otherProcess = await open();
		const redeem = async (name: string) => {
			const account = otherProcess.oauth.accounts("anthropic").find(row => row.accountId === name)!;
			const outcome = await otherProcess.resets.redeem({
				target: { provider: "anthropic", credentialId: account.credentialId, creditId: "saved-reset" },
			});
			expect(outcome.code).toBe("reset");
		};
		return { storage, otherProcess, redeem, resetInMs };
	}

	/** A session on the first account, refused until `served` says otherwise, that acts once while waiting. */
	function claudeWaitingSession(storage: AuthStorage, served: () => boolean, resetInMs: number) {
		const sessionId = "claude-cross-process-reset";
		const run = retrySession({
			registry: new ModelRegistry(storage, path.join(tempDir.path(), "models.yml")),
			pool: sessionId,
			settings: WAIT_FOR_RESET,
			clock: false,
			replies: () =>
				served() ? { content: ["continued"] } : { throw: `429 Usage limit reached. retry-after-ms=${resetInMs}` },
		});
		const waitSpy = mockSchedulerWaitWithClock();
		const advanceClock = waitSpy.getMockImplementation()!;
		const startMs = Date.now();
		let actedAtMs: number | undefined;
		const whileWaiting = (act: () => Promise<void> | void) =>
			waitSpy.mockImplementation(async (delayMs, waitOptions) => {
				await advanceClock(delayMs, waitOptions);
				if (actedAtMs === undefined && run.session.isRetrying && Date.now() - startMs > 60_000) {
					actedAtMs = Date.now();
					await act();
				}
			});
		return { ...run, sessionId, whileWaiting, actedAtMs: () => actedAtMs! };
	}

	it("resumes an hours-long usage wait when another process redeems a saved reset", async () => {
		const { storage, redeem, resetInMs } = await claudeSavedReset("saved-reset-resume.db", ["limited"]);
		let restored = false;
		const run = claudeWaitingSession(storage, () => restored, resetInMs);
		run.whileWaiting(async () => {
			await redeem("limited");
			restored = true;
		});

		await turn(run.session, "Go");

		expect(run.times).toHaveLength(2);
		expect(run.times[1] - run.actedAtMs()).toBeLessThan(60_000);
		expect(run.events("auto_retry_start")).toHaveLength(1);
		expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: "continued" }]);
	});

	it("keeps waiting when the redeemed reset belongs to an account outside its pool", async () => {
		const { storage, otherProcess, redeem, resetInMs } = await claudeSavedReset("saved-reset-isolation.db", [
			"mine",
			"theirs",
		]);
		await otherProcess.limits.markReached("anthropic", undefined, {
			apiKey: "access-theirs",
			retryAfterMs: resetInMs,
			providerTimed: true,
		});
		const run = claudeWaitingSession(storage, () => run.times.length > 1, resetInMs);
		const own = storage.oauth.accounts("anthropic").find(row => row.accountId === "mine")!;
		storage.sessions.restrict("anthropic", run.sessionId, [`email:${own.email}|org:${own.orgId}`]);
		run.whileWaiting(() => redeem("theirs"));

		await turn(run.session, "Go");

		expect(run.times[1] - run.times[0]).toBeGreaterThanOrEqual(resetInMs);
	});

	it("does not resume a cancelled wait when a reset is redeemed afterwards", async () => {
		const { storage, redeem, resetInMs } = await claudeSavedReset("saved-reset-cancel.db", ["limited"]);
		const run = claudeWaitingSession(storage, () => false, resetInMs);
		run.whileWaiting(async () => {
			run.session.abortRetry();
			await redeem("limited");
		});

		await turn(run.session, "Go");

		expect(run.times).toHaveLength(1);
		expect(run.session.isRetrying).toBe(false);
		expect(run.events("auto_retry_end")).toMatchObject([{ success: false }]);
	});

	it("keeps a fallback chain off its primary until the reported usage reset", async () => {
		// Returning on the 30-minute heuristic would hit a still-exhausted primary and switch models twice.
		const startMs = Date.now();
		const { storage, registry } = await opencodeUsage(() => ({ weekly: { limited: true, resetInMs: 7_200_000 } }));
		storage.keys.setRuntime("anthropic", "anthropic-test-key");
		let now = startMs;
		const { session, requested } = retrySession({
			model: GO_FLASH,
			registry,
			pool: true,
			clock: false,
			settings: {
				"retry.baseDelayMs": 5,
				"retry.fallbackChains": { [GO_FLASH]: [SONNET] },
				"retry.fallbackRevertPolicy": "cooldown-expiry",
			},
			replies: ({ model }) =>
				sel(model) === GO_FLASH && now < startMs + 7_200_000
					? { throw: QUOTA_ERROR }
					: { content: [`ok:${sel(model)}`] },
		});
		vi.spyOn(Date, "now").mockImplementation(() => now);

		await turn(session, "Primary hits its usage limit");
		expect(requested).toEqual([GO_FLASH, SONNET]);
		// Past the 30-minute heuristic, still inside the reported window.
		now = startMs + 31 * 60_000;
		await turn(session, "Primary is still exhausted");
		expect(requested).toEqual([GO_FLASH, SONNET, SONNET]);
		now = startMs + 7_260_000;
		await turn(session, "Primary has reset");
		expect(requested).toEqual([GO_FLASH, SONNET, SONNET, GO_FLASH]);
		expect(session.model).toMatchObject({ provider: "opencode-go", id: "deepseek-v4-flash" });
	});

	it("keeps the short fallback cooldown when a sibling account is still free", async () => {
		// Once the retry budget is spent, account A's usage limit walks the fallback chain even though
		// `markReached` switched to a free account B; A's two-day window says nothing about B.
		const startMs = Date.now();
		let now = startMs;
		let exhaustedKey: string | undefined;
		const { storage, registry } = await opencodeUsage(
			authorization => ({
				weekly: {
					limited: exhaustedKey !== undefined && authorization === `Bearer ${exhaustedKey}`,
					resetInMs: 2 * DAY,
				},
			}),
			["opencode-go-key-a", "opencode-go-key-b"],
		);
		storage.keys.setRuntime("anthropic", "anthropic-test-key");
		const primaryKeys: string[] = [];
		const { session, requested } = retrySession({
			model: GO_FLASH,
			registry,
			pool: true,
			clock: false,
			settings: {
				"retry.baseDelayMs": 5,
				"retry.maxRetries": 1,
				"retry.fallbackChains": { [GO_FLASH]: [SONNET] },
				"retry.fallbackRevertPolicy": "cooldown-expiry",
			},
			replies: async ({ model, options }) => {
				if (sel(model) !== GO_FLASH) return { content: [`ok:${sel(model)}`] };
				const key = keyOf(options);
				primaryKeys.push(key);
				if (primaryKeys.length === 1) {
					// A socket drop after streamed reasoning retries the same model, spending the retry on A.
					return {
						content: [{ type: "thinking", thinking: "Partial reasoning." }],
						stopReason: "error",
						errorMessage: "The socket connection was closed unexpectedly",
					};
				}
				if (key !== primaryKeys[0]) return { content: [`ok:${sel(model)}`] };
				// A's usage report now shows its weekly window spent.
				exhaustedKey = key;
				await storage.usage.invalidate("opencode-go");
				return { throw: QUOTA_ERROR };
			},
		});
		vi.spyOn(Date, "now").mockImplementation(() => now);

		await turn(session, "Transient failure, then account A hits its usage limit");
		expect(requested).toEqual([GO_FLASH, GO_FLASH, SONNET]);
		expect(primaryKeys[1]).toBe(primaryKeys[0]);
		// Past the 30-minute heuristic, still inside A's two-day window.
		now = startMs + 31 * 60_000;
		await turn(session, "Account B can serve the primary");
		expect(requested).toEqual([GO_FLASH, GO_FLASH, SONNET, GO_FLASH]);
		expect(primaryKeys.at(-1)).not.toBe(primaryKeys[0]);
		expect(lastAssistant(session).content).toContainEqual({ type: "text", text: `ok:${GO_FLASH}` });
	});

	it("switches a long OpenCode Go usage limit to an earlier cross-provider fallback", async () => {
		authStorage.keys.setRuntime("opencode-go", "opencode-go-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		const refusal: MockResponse = {
			content: [{ type: "thinking", thinking: "Classifier refusal." }],
			errorMessage: "Refusal (cyber): Declined.",
			stopDetails: { type: "refusal", category: "cyber", explanation: "Declined." },
			stopReason: "error",
		};
		const { session, requested, events, waits } = await run({
			replies: [
				{ throw: "503 service unavailable: overloaded_error retry-after-ms=60000" },
				refusal,
				refusal,
				{ throw: "429 Weekly usage limit reached. Resets in 55min. type=GoUsageLimitError retry-after-ms=3242000" },
				{ content: ["recovered on cross-provider fallback"] },
			],
			settings: {
				"retry.maxDelayMs": 300_000,
				"retry.maxRetries": 3,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [GO_PRO, GPT55, GO_FLASH] },
			},
		});

		expect(requested).toEqual([SONNET, GO_PRO, GPT55, GO_FLASH, GPT55]);
		expect(events("retry_fallback_applied")).toContainEqual(
			applied(GO_FLASH, GPT55, "default", "429 Weekly usage limit reached"),
		);
		expect(Math.max(0, ...waits())).toBeLessThan(300_000);
		expect(lastAssistant(session).content).toContainEqual({
			type: "text",
			text: "recovered on cross-provider fallback",
		});
	});

	it("keeps a free OpenCode Go chain entry under a long Go usage limit", async () => {
		// Go's usage limit caps the subscription models only; its free models keep answering (issue #23359).
		const goFree = "opencode-go/subq-savant-1.4-free";
		await authStorage.credentials.set("opencode-go", apiKeys(["opencode-go-key"]));
		const { session, requested, events } = await run({
			model: GO_FLASH,
			pool: true,
			replies: [
				{ throw: "429 Weekly usage limit reached. type=GoUsageLimitError retry-after-ms=197039000" },
				{ content: ["recovered on free Go model"] },
			],
			settings: {
				"retry.maxDelayMs": 300_000,
				"retry.maxRetries": 3,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [GO_PRO, goFree] },
			},
		});

		expect(requested).toEqual([GO_FLASH, goFree]);
		expect(events("retry_fallback_applied")).toEqual([
			applied(GO_FLASH, goFree, "default", "429 Weekly usage limit reached"),
		]);
		expect(lastAssistant(session).content).toContainEqual({ type: "text", text: "recovered on free Go model" });
	});

	it.each([
		{ maxRetries: 2, nextModel: GO_FLASH },
		{ maxRetries: 0, nextModel: GPT55 },
	])(
		"recovers from a usage limit on $nextModel with $maxRetries same-model retries",
		async ({ maxRetries, nextModel }) => {
			await authStorage.credentials.set("opencode-go", apiKeys(["opencode-go-key-1", "opencode-go-key-2"]));
			authStorage.keys.setRuntime("openai", "openai-test-key");
			await modelRegistry.getApiKeyForProvider("opencode-go", "other-session");
			const blocked = await authStorage.limits.markReached("opencode-go", "other-session", { retryAfterMs: 2_000 });
			expect(blocked.switched).toBe(true);
			const markSpy = vi.spyOn(authStorage.limits, "markReached");

			const { session, requested, events, waits } = await run({
				model: GO_FLASH,
				pool: true,
				replies: [
					{ throw: "429 Weekly usage limit reached. type=GoUsageLimitError retry-after-ms=3242000" },
					{ content: ["recovered"] },
				],
				settings: {
					"retry.maxDelayMs": 300_000,
					"retry.maxRetries": maxRetries,
					"retry.modelFallback": true,
					"retry.fallbackChains": { default: [GPT55] },
				},
			});

			expect(markSpy).toHaveBeenCalledTimes(1);
			expect(await markSpy.mock.results[0]?.value).toMatchObject({ retryAtMs: expect.any(Number), switched: false });
			expect(requested).toEqual([GO_FLASH, nextModel]);
			if (maxRetries > 0) {
				expect(events("retry_fallback_applied")).toEqual([]);
				expect(waits().some(ms => ms >= 1_000 && ms <= 3_000)).toBe(true);
			} else {
				expect(events("retry_fallback_applied")).toHaveLength(1);
			}
			expect(lastAssistant(session).content).toContainEqual({ type: "text", text: "recovered" });
		},
	);

	it("waits for the earliest sibling unblock instead of failing the delay cap", async () => {
		// Regression: with every sibling momentarily blocked, a usage-limit 429 with a multi-hour retry-after
		// adopted the full provider wait and tripped the fail-fast cap, though a sibling was usable seconds later.
		authStorage.keys.removeRuntime("anthropic");
		await authStorage.credentials.set("anthropic", apiKeys(["anthropic-key-1", "anthropic-key-2"]));
		// Another session holds one credential and parks it for 2s; the test session lands on the sibling.
		await modelRegistry.getApiKeyForProvider("anthropic", "other-session");
		const blocked = await authStorage.limits.markReached("anthropic", "other-session", { retryAfterMs: 2_000 });
		expect(blocked.switched).toBe(true);

		const { session, requested, events, waits } = await run({
			pool: true,
			replies: [
				{ throw: `${RATE_LIMIT_ERROR} retry-after-ms=11180000` },
				{ content: ["recovered after sibling unblock"] },
			],
			settings: { "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000, "retry.maxRetries": 1 },
		});

		expect(requested).toHaveLength(2);
		// ~2s sibling block + 1s buffer: not the provider's 11180s window, not the fail-fast bail.
		const [start, ...moreStarts] = events("auto_retry_start");
		expect(moreStarts).toEqual([]);
		expect(start.delayMs).toBeGreaterThanOrEqual(1_000);
		expect(start.delayMs).toBeLessThanOrEqual(3_000);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		expect(Math.max(0, ...waits())).toBeLessThanOrEqual(5_000);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after sibling unblock" }],
		});
	});

	const TRANSIENT_FAILURES: Array<{ name: string; model?: string; failure: MockResponse; settings?: object }> = [
		{
			name: "OpenAI Responses stream_read_error",
			model: GPT5,
			failure: { throw: "Error Code stream_read_error: stream_read_error" },
		},
		{
			name: "Unable to connect transport failures",
			model: GPT5,
			failure: { throw: "Unable to connect. Is the computer able to access the url?" },
		},
		{
			name: "generic upstream_error gateway failures",
			failure: { throw: "upstream_error: Upstream request failed" },
		},
		{
			name: "Bun HTTP/2 stream interruptions",
			failure: {
				throw: 'HTTP2StreamReset fetching "https://chatgpt.com/backend-api/codex/responses". For more information, pass `verbose: true` in the second argument to fetch()',
			},
		},
		{
			name: "relayed upstream HTTP/2 stream failures",
			model: GPT5,
			failure: { throw: "Error Code upstream_http2_stream_error: Upstream HTTP/2 stream failed" },
		},
		{
			name: "proxied Python HTTP/2 stream interruptions",
			failure: {
				content: [{ type: "thinking", thinking: "Checking the request." }],
				stopReason: "error",
				errorMessage:
					"Codex error event: <StreamReset stream_id:1283, error_code:2, remote_reset:True> (code=api_error)",
			},
		},
		{
			name: "proxied Python HTTP/1.1 chunked body interruptions",
			failure: {
				stopReason: "error",
				errorMessage:
					"Codex error event: peer closed connection without sending complete message body (incomplete chunked read) (code=api_error)",
			},
		},
		{
			name: "empty reasonless aborted turns on the same model",
			failure: { stopReason: "aborted", errorMessage: "Request was aborted" },
			settings: { "retry.modelFallback": true },
		},
	];

	it.each(TRANSIENT_FAILURES)("auto-retries $name", async ({ model, failure, settings }) => {
		const { session, requested, events } = await run({
			model,
			replies: [failure, { content: ["recovered"] }],
			settings: { ...TRANSIENT, ...settings },
		});

		expect(requested).toHaveLength(2);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered" }],
		});
	});

	it("marks extension agent_end willContinue when auto-retry schedules a continue", async () => {
		const extensionEmits: Array<{ type: string; willContinue?: boolean }> = [];
		// Partial ExtensionRunner double: only the emit surfaces used on the auto-retry path.
		const extensionRunner = {
			emit: async (event: { type: string; willContinue?: boolean }) => {
				extensionEmits.push({ type: event.type, willContinue: event.willContinue });
			},
			emitBeforeAgentStart: async () => undefined,
			hasHandlers: () => false,
			emitSessionStop: async () => undefined,
		} as unknown as ExtensionRunner;
		const { session } = await run({
			model: GPT5,
			replies: [{ throw: "Error Code stream_read_error: stream_read_error" }, { content: ["recovered"] }],
			settings: TRANSIENT,
			session: { extensionRunner },
		});

		const agentEnds = extensionEmits.filter(event => event.type === "agent_end");
		expect(agentEnds.length).toBeGreaterThanOrEqual(2);
		// First settle is the failed attempt that scheduled continue; final settle is terminal.
		expect(agentEnds[0]?.willContinue).toBe(true);
		expect(agentEnds.at(-1)?.willContinue).toBeFalsy();
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("rolls through four sibling credentials inside one AgentSession prompt before delay-cap retry", async () => {
		authStorage.keys.removeRuntime("anthropic");
		authStorage.keys.setRuntime("openai", "openai-fallback-key");
		await authStorage.credentials.set("anthropic", apiKeys(["A", "B", "C", "D"].map(id => `anthropic-key-${id}`)));
		const keys: string[] = [];
		const { session, requested, contexts, events } = await run({
			pool: "retry-four-credential-session-3",
			simple: true,
			settings: {
				"retry.baseDelayMs": 1,
				"retry.maxDelayMs": 1,
				"retry.maxRetries": 0,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [GPT5] },
			},
			replies: ({ options }) => {
				keys.push(keyOf(options));
				// The session-hash start index is arbitrary: only pin that all four siblings are rolled through.
				return new Set(keys).size >= 4
					? { content: ["recovered on fourth credential"] }
					: { throw: `${RATE_LIMIT_ERROR} retry-after-ms=11180000` };
			},
		});

		expect(requested).toEqual([SONNET]);
		expect(keys).toHaveLength(4);
		expect(new Set(keys).size).toBe(4);
		expect(events("auto_retry_start")).toHaveLength(0);
		expect(events("auto_retry_end")).toHaveLength(0);
		expect(session.model).toMatchObject({ provider: "anthropic", id: "claude-sonnet-4-5" });
		for (const context of contexts) {
			expect(context.messages.filter(message => message.role === "user")).toHaveLength(1);
		}
		expect(session.messages.filter(message => message.role === "user")).toHaveLength(1);
		expect(
			session.messages.some(
				message => message.role === "custom" && "customType" in message && message.customType === "irc:incoming",
			),
		).toBe(false);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered on fourth credential" }],
		});
	});

	it("switches same-provider credentials before model fallback on ChatGPT usage limits", async () => {
		authStorage.keys.removeRuntime("anthropic");
		authStorage.keys.setRuntime("openai", "openai-fallback-key");
		await authStorage.credentials.set("anthropic", apiKeys(["anthropic-key-1", "anthropic-key-2"]));
		const keys: string[] = [];
		const { session, requested } = await run({
			pool: true,
			settings: {
				...CAP,
				"retry.maxRetries": 1,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [GPT55] },
			},
			replies: ({ options }) => {
				keys.push(keyOf(options));
				return keys.length === 1
					? { throw: "Error: You have hit your ChatGPT usage limit (k12 plan). Try again in ~231 min." }
					: { content: ["recovered after sibling account"] };
			},
		});

		expect(requested).toEqual([SONNET, SONNET]);
		expect([...keys].sort()).toEqual(["anthropic-key-1", "anthropic-key-2"]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after sibling account" }],
		});
	});

	it.each(["sibling", "fallback", "exhausted"] as const)("recovers a spent Anthropic balance: %s", async outcome => {
		const keys = ["anthropic-key-1", "anthropic-key-2"];
		const spent =
			'400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}';
		authStorage.keys.removeRuntime("anthropic");
		authStorage.keys.setRuntime("openai", "openai-fallback-key");
		await authStorage.credentials.set("anthropic", apiKeys(keys));
		const attemptedKeys: string[] = [];
		const { session, requested, waits } = await run({
			pool: true,
			settings: {
				"retry.maxDelayMs": 1_800_000,
				"retry.modelFallback": outcome !== "exhausted",
				"retry.fallbackOn": "usage-limit",
				"retry.fallbackChains": { default: [GPT55] },
			},
			replies: ({ model, options }) => {
				if (sel(model) === GPT55) return { content: ["answered by fallback"] };
				const key = keyOf(options);
				attemptedKeys.push(key);
				if (outcome === "sibling" && key !== attemptedKeys[0]) return { content: ["answered by sibling"] };
				return { throw: spent };
			},
		});

		expect(attemptedKeys.sort()).toEqual(keys);
		expect(requested).toEqual(outcome === "fallback" ? [SONNET, SONNET, GPT55] : [SONNET, SONNET]);
		expect(Math.max(0, ...waits())).toBeLessThan(1_800_000);
		if (outcome === "exhausted") {
			expect(lastAssistant(session)).toMatchObject({ stopReason: "error", errorMessage: spent });
		} else {
			expect(lastAssistant(session)).toMatchObject({
				stopReason: "stop",
				content: [{ type: "text", text: `answered by ${outcome}` }],
			});
		}
	});

	it("moves a Devin session off a login whose weekly quota is spent", async () => {
		// No usage provider: the rotation must come from the refusal alone, with no GetUserStatus call.
		const storage = await isolatedStorage({ usageProviderResolver: () => undefined });
		await storage.credentials.set("devin", apiKeys(["devin-key-1", "devin-key-2"]));
		const keys: string[] = [];
		const { session } = await run({
			model: "devin/swe-1-6",
			registry: new ModelRegistry(storage, path.join(tempDir.path(), "models.yml")),
			pool: true,
			replies: ({ options }) => {
				const key = keyOf(options);
				keys.push(key);
				// Whichever login the session starts on is the spent one: Devin refuses it every time.
				// Devin's end-of-stream Connect trailer carries no HTTP status and no reset time.
				return key === keys[0]
					? {
							throw: "Devin stream error failed_precondition: Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage to purchase on-demand usage or turn on auto-reload.",
						}
					: { content: ["answered on the other login"] };
			},
		});

		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "answered on the other login" }],
		});
		expect([...keys].sort()).toEqual(["devin-key-1", "devin-key-2"]);
	});

	it("tries every Codex account before the configured model fallback on cyber-policy denials", async () => {
		authStorage.keys.setRuntime("openai", "openai-fallback-key");
		await authStorage.credentials.set("openai-codex", apiKeys(["A", "B", "C", "D"].map(id => `codex-key-${id}`)));
		const keys: string[] = [];
		const { session, requested, events } = await run({
			model: CODEX,
			pool: "cyber-policy-account-rotation",
			simple: true,
			settings: { "retry.maxRetries": 0, "retry.modelFallback": true, "retry.fallbackChains": { default: [GPT55] } },
			replies: ({ options }) => {
				keys.push(keyOf(options));
				return new Set(keys).size >= 4
					? { content: ["recovered on cyber-approved account"] }
					: CYBER_POLICY_FAILURE;
			},
		});

		expect(requested).toEqual([CODEX, CODEX, CODEX, CODEX]);
		expect([...keys].sort()).toEqual(["codex-key-A", "codex-key-B", "codex-key-C", "codex-key-D"]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(session.model).toMatchObject({ provider: "openai-codex", id: "gpt-5.6-sol" });
		expect(lastAssistant(session).content).toContainEqual({
			type: "text",
			text: "recovered on cyber-approved account",
		});
	});

	it.each([false, true])(
		"bounds alternating account-policy denials to one account walk (model fallback: %s)",
		async modelFallback => {
			const maxRetries = 2;
			const keys = ["codex-policy-A", "codex-policy-B"];
			await authStorage.credentials.set(
				"openai-codex",
				keys.map((access, index) => ({
					type: "oauth" as const,
					access,
					refresh: `policy-refresh-${index}`,
					expires: Date.now() + 3_600_000,
					accountId: `policy-account-${index}`,
				})),
			);
			authStorage.keys.setRuntime("openai", "openai-fallback-key");
			// A selector repeatedly offering the same two accounts despite their denials: recovery must stay
			// bounded independently of block expiry.
			const rotateSpy = vi.spyOn(authStorage.limits, "rotate").mockResolvedValue({ switched: true });
			const requestedKeys: string[] = [];
			let sagaAttempts = 0;
			const { session, requested, events } = await run({
				model: CODEX,
				pool: true,
				simple: true,
				agent: {
					getApiKey: target =>
						target.provider === "openai-codex" ? keys[requestedKeys.length % keys.length] : "openai-fallback-key",
				},
				settings: {
					"retry.maxRetries": maxRetries,
					"retry.baseDelayMs": 1,
					"retry.modelFallback": modelFallback,
					"retry.fallbackChains": { default: [GPT55] },
				},
				replies: ({ model, options }) => {
					if (model.provider !== "openai-codex") return { content: ["recovered on fallback"] };
					const key = keyOf(options);
					requestedKeys.push(key);
					// A hard cap makes the unfixed loop fail assertions rather than hang.
					if (++sagaAttempts > maxRetries + keys.length + 1) {
						return { content: ["unexpected retry past account bound"] };
					}
					return { stopReason: "error", errorMessage: key === keys[0] ? CYBER_POLICY_ERROR : MODEL_DENIAL };
				},
			});

			expect(requestedKeys).toEqual(keys);
			expect(rotateSpy).toHaveBeenCalledTimes(keys.length);
			expect(session.isRetrying).toBe(false);
			if (modelFallback) {
				expect(requested.at(-1)).toBe(GPT55);
				expect(lastAssistant(session).stopReason).toBe("stop");
				expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
				return;
			}
			expect(lastAssistant(session)).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringContaining(MODEL_DENIAL),
			});
			expect(events("auto_retry_end")).toEqual([
				expect.objectContaining({ success: false, finalError: MODEL_DENIAL }),
			]);

			// A later prompt gets its own account walk, not the spent saga's bound.
			sagaAttempts = 0;
			await turn(session, "Try a new turn");
			expect(requestedKeys).toEqual([...keys, ...keys]);
			expect(events("auto_retry_end")).toHaveLength(2);
			expect(session.isRetrying).toBe(false);
		},
	);

	it.each([0, 1])("explains a restricted OAuth pool denial with retry.maxRetries=%d", async maxRetries => {
		const providerSessionId = `restricted-org-policy-${maxRetries}`;
		const identity = "email:denied@example.test|org:denied-org";
		await authStorage.credentials.set("anthropic", [
			{
				type: "oauth",
				access: "denied-access",
				refresh: "denied-refresh",
				expires: Date.now() + 3_600_000,
				email: "denied@example.test",
				orgId: "denied-org",
			},
		]);
		const lease = authStorage.sessions.restrict("anthropic", providerSessionId, [identity]);
		try {
			const providerError =
				'403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}},"request_id":"req_org_policy_test"}';
			const keys: string[] = [];
			const { session } = await run({
				pool: providerSessionId,
				simple: true,
				agent: { getApiKey: target => modelRegistry.getApiKey(target, providerSessionId) },
				settings: { "retry.maxRetries": maxRetries, "retry.modelFallback": false },
				replies: ({ options }) => {
					keys.push(keyOf(options));
					return { stopReason: "error", errorMessage: providerError };
				},
			});

			expect(keys).toEqual(["denied-access"]);
			expect(session.isRetrying).toBe(false);
			const terminal = lastAssistant(session);
			expect(terminal.stopReason).toBe("error");
			expect(terminal.errorMessage).toContain(providerError);
			expect(terminal.errorMessage).toContain("session OAuth account pool");
			expect(terminal.errorMessage).toContain(`${identity} rejected by org policy`);
			expect(terminal.errorMessage?.startsWith("Retry budget exhausted")).toBe(maxRetries === 0);
		} finally {
			authStorage.sessions.unrestrict("anthropic", providerSessionId, lease);
		}
	});

	it("attributes a failover org-policy 403 to message.credentialId instead of the quota-limited pin", async () => {
		const providerSessionId = "failover-org-policy-credential-id";
		const now = Date.now();
		authStorage.keys.removeRuntime("anthropic");
		await authStorage.credentials.set("anthropic", [
			{
				type: "oauth",
				access: "healthy-access",
				refresh: "healthy-refresh",
				expires: now + 8 * 24 * 60 * 60_000,
				email: "healthy@example.test",
				orgId: "healthy-org",
			},
			{
				type: "oauth",
				access: "denied-access",
				refresh: "denied-refresh",
				expires: now + 8 * 24 * 60 * 60_000,
				email: "denied@example.test",
				orgId: "denied-org",
			},
		]);
		const rows = authStorage.credentials.list("anthropic");
		const healthyRow = rows.find(
			row => row.credential.type === "oauth" && row.credential.access === "healthy-access",
		);
		const deniedRow = rows.find(row => row.credential.type === "oauth" && row.credential.access === "denied-access");
		if (!healthyRow || !deniedRow) throw new Error("Expected seeded Anthropic OAuth credentials");
		// Pin the session to the healthy account, then put it on a temporary quota block.
		expect(await modelRegistry.getApiKeyForProvider("anthropic", providerSessionId)).toBe("healthy-access");
		authStorage.blocks.upsert({
			credentialId: healthyRow.id,
			providerKey: "anthropic:oauth",
			blockScope: "",
			blockedUntilMs: now + 6 * 60 * 60_000,
		});
		const providerError =
			'403 {"type":"error","error":{"type":"permission_error","message":"OAuth authentication is currently not allowed for this organization.","details":{"error_code":"oauth_not_allowed_for_organization"}},"request_id":"req_org_policy_failover"}';
		const { session } = await run({
			pool: providerSessionId,
			simple: true,
			agent: {
				// Return a resolver with no request-layer rotation so only turn-recovery reports the 403.
				getApiKey:
					() =>
					async ({ error }) =>
						error === undefined ? { apiKey: "denied-access", credentialId: deniedRow.id } : undefined,
			},
			settings: { "retry.maxRetries": 0, "retry.modelFallback": false },
			replies: () => ({ stopReason: "error", errorMessage: providerError }),
		});

		expect(session.isRetrying).toBe(false);
		const blocksFor = (credentialId: number) =>
			authStorage.blocks.list([credentialId]).filter(block => block.providerKey === "anthropic:oauth");
		expect(blocksFor(deniedRow.id).some(block => block.blockScope === "oauth-org-policy")).toBe(true);
		expect(blocksFor(healthyRow.id).some(block => block.blockScope === "oauth-org-policy")).toBe(false);
	});

	it("skips a short sibling wait after account-policy exhaustion", async () => {
		const providerSessionId = "spent-policy-account-allowance";
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now);
		await authStorage.credentials.set("openai-codex", apiKeys(["short-policy-A", "short-policy-B"]));
		const rows = authStorage.credentials.list("openai-codex");
		const keys: string[] = [];
		const { session, waits } = await run({
			model: CODEX,
			pool: providerSessionId,
			simple: true,
			agent: { getApiKey: target => modelRegistry.getApiKey(target, providerSessionId) },
			settings: { "retry.maxRetries": 0, "retry.modelFallback": false },
			replies: ({ options }) => {
				keys.push(keyOf(options));
				if (keys.length === 1) return { stopReason: "error", errorMessage: CYBER_POLICY_ERROR };
				// The first denied account is about to unblock, but the saga already tried both accounts and
				// must not wait to offer it again.
				const firstRow = rows.find(row => row.credential.type === "api_key" && row.credential.key === keys[0]);
				if (!firstRow) throw new Error("Expected first denied credential");
				authStorage.blocks.delete(firstRow.id, "openai-codex:api_key", "account-policy");
				authStorage.blocks.upsert({
					credentialId: firstRow.id,
					providerKey: "openai-codex:api_key",
					blockScope: "account-policy",
					blockedUntilMs: now + 2_000,
				});
				return { stopReason: "error", errorMessage: MODEL_DENIAL };
			},
		});

		expect(waits().some(ms => ms >= 2_000)).toBe(false);
		expect(keys).toHaveLength(2);
		expect(session.isRetrying).toBe(false);
		expect(lastAssistant(session).errorMessage).toContain(MODEL_DENIAL);
	});

	it("falls back instead of waiting on siblings that only lack the requested model", async () => {
		// Two accounts refused this model and one entitled account spent for days: no account can serve the model
		// before the spent one resets, so the short model-policy blocks must not pace another try at them.
		const providerSessionId = "model-denied-siblings-usage-limit";
		const deniedKeys = ["denied-model-A", "denied-model-B"];
		const spentKey = "entitled-spent";
		await authStorage.credentials.set("openai-codex", apiKeys([...deniedKeys, spentKey]));
		authStorage.keys.setRuntime("openai", "openai-fallback-key");
		const usageLimit = "Codex error event: The usage limit has been reached (code=usage_limit_reached)";
		const keys: string[] = [];
		const { session, requested, waits } = await run({
			model: CODEX,
			pool: providerSessionId,
			simple: true,
			agent: {
				getApiKey: target =>
					target.provider === "openai-codex"
						? modelRegistry.getApiKey(target, providerSessionId)
						: "openai-fallback-key",
			},
			settings: {
				"retry.maxRetries": 10,
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: [GPT55] },
			},
			replies: ({ model, options }) => {
				if (model.provider !== "openai-codex") return { content: ["recovered on fallback"] };
				const key = keyOf(options);
				keys.push(key);
				// A hard cap makes the unfixed loop fail assertions rather than hang.
				if (keys.length > 3 * (deniedKeys.length + 1)) {
					return { content: ["unexpected retry past the account walk"] };
				}
				return { stopReason: "error", errorMessage: key === spentKey ? usageLimit : MODEL_DENIAL };
			},
		});

		expect(new Set(keys)).toEqual(new Set([...deniedKeys, spentKey]));
		expect(keys).toHaveLength(deniedKeys.length + 1);
		// Long sleeps arrive as one-second slices; bound their sum.
		expect(waits().reduce((total, ms) => total + ms, 0)).toBeLessThan(30_000);
		expect(requested.at(-1)).toBe(GPT55);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("tries sibling Codex accounts before advisor model fallback on cyber-policy denials", async () => {
		registerMockApi(RETRY_CAP_MOCK_API_SOURCE);
		authStorage.keys.setRuntime("openai", "openai-fallback-key");
		await authStorage.credentials.set("openai-codex", apiKeys(["A", "B", "C"].map(id => `advisor-codex-key-${id}`)));
		const advisorKeys: string[] = [];
		const advisorModels: string[] = [];
		const advisorRecovered = Promise.withResolvers<void>();
		const advisorMock = createMockModel({
			id: "gpt-5.6-sol",
			provider: "openai-codex",
			handler: (_context, options) => {
				advisorKeys.push(keyOf(options));
				if (new Set(advisorKeys).size < 3) return CYBER_POLICY_FAILURE;
				advisorRecovered.resolve();
				return { content: ["Advisor recovered on cyber-approved account"] };
			},
		});
		const { session, events } = retrySession({
			replies: [{ content: ["Primary complete"] }],
			roles: { default: SONNET, advisor: CODEX },
			settings: {
				"advisor.syncBacklog": "1",
				"retry.maxRetries": 0,
				"retry.modelFallback": true,
				"retry.fallbackChains": { [CODEX]: [GPT55] },
			},
			session: {
				advisorConfigs: [{ name: "cyber-policy", model: CODEX }],
				advisorStreamFn: (target, context, options) => {
					advisorModels.push(sel(target));
					return aiStream.streamSimple(advisorMock, context, options);
				},
			},
		});

		expect(session.setAdvisorEnabled(true)).toBe(true);
		await session.prompt("Complete one primary turn");
		await advisorRecovered.promise;
		await session.waitForIdle();

		expect(advisorModels).toEqual([CODEX, CODEX, CODEX]);
		expect([...advisorKeys].sort()).toEqual(["advisor-codex-key-A", "advisor-codex-key-B", "advisor-codex-key-C"]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(session.getAdvisorAgent()?.state.model).toMatchObject({ provider: "openai-codex", id: "gpt-5.6-sol" });
	});

	it.each([
		["a timeout after streaming a complete unexecuted write tool call", "The operation timed out.", ["complete"]],
		["a Codex body-read error with incomplete args", CODEX_BODY_READ_ERROR, ["partial"]],
		["a Codex body-read error with a completed unexecuted call", CODEX_BODY_READ_ERROR, ["complete"]],
		["a Codex body-read error with toolcall_end after partial args", CODEX_BODY_READ_ERROR, ["partial-ended"]],
		["a Codex body-read error with a complete+partial batch", CODEX_BODY_READ_ERROR, ["complete", "partial"]],
	] as const)("auto-retries %s", async (_scenario, errorMessage, callStates) => {
		const oldCalls: ToolCall[] = callStates.map((state, index) => ({
			type: "toolCall",
			id: `tc-old-${index}`,
			name: "write",
			arguments:
				state === "complete" ? { path: "doc/report.md", content: "large report chunk" } : { path: "doc/report.md" },
			...(state !== "complete" ? { [kStreamingPartialJson]: '{"path":"doc/report.md","content":' } : {}),
		}));
		const freshCall: ToolCall = {
			type: "toolCall",
			id: "tc-fresh",
			name: "write",
			arguments: { path: "doc/report.md", content: "complete recovered report" },
		};
		const executedIds: string[] = [];
		const countingTool: AgentTool = {
			name: "write",
			label: "Count writes",
			description: "Records invocations without writing files",
			// Accept partial args so an unsafe execution cannot hide behind schema validation.
			parameters: type({ "path?": "string", "content?": "string" }),
			execute: async id => {
				executedIds.push(id);
				return { content: [{ type: "text", text: "Counted write" }] };
			},
		};
		let resumedWithSafeHistory = false;
		const { session, requested, events } = await run({
			tools: [countingTool],
			settings: { "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000 },
			replies: ({ model, n, context }) => {
				if (n === 1) {
					const open = callStates.flatMap((state, index) => (state === "partial" ? [index] : []));
					return scriptedStream(model, oldCalls, { errorMessage }, { open });
				}
				if (n === 2) {
					// Partial calls are dropped from the replay; complete ones get a synthetic unexecuted result.
					resumedWithSafeHistory = oldCalls.every((toolCall, index) =>
						callStates[index] === "partial"
							? !context.messages.some(
									message =>
										message.role === "assistant" &&
										message.content.some(block => block.type === "toolCall" && block.id === toolCall.id),
								)
							: context.messages.some(
									message =>
										message.role === "toolResult" &&
										message.toolCallId === toolCall.id &&
										(message.details as { executed?: boolean } | undefined)?.executed === false,
								),
					);
				}
				return { content: n === 2 ? [freshCall] : ["Recovered after transport error"] };
			},
		});

		expect(requested).toHaveLength(3);
		expect(executedIds).toEqual([freshCall.id]);
		expect(resumedWithSafeHistory).toBe(true);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toContainEqual(expect.objectContaining({ success: true, attempt: 1 }));
		expect(lastAssistant(session).content).toContainEqual({ type: "text", text: "Recovered after transport error" });
	});

	it("discards a turn that failed schema enforcement and resends it at most three times", async () => {
		const executedIds: string[] = [];
		const contexts: string[] = [];
		const { requested, events } = await run({
			tools: [
				{
					name: "write",
					label: "Count writes",
					description: "Records invocations without writing files",
					parameters: type({ "path?": "string" }),
					execute: async id => {
						executedIds.push(id);
						return { content: [{ type: "text", text: "Counted write" }] };
					},
				},
			],
			settings: { "retry.baseDelayMs": 5, "retry.maxDelayMs": 5_000, "retry.maxRetries": 10 },
			replies: ({ model, context }) => {
				contexts.push(JSON.stringify(context.messages));
				return scriptedStream(
					model,
					[{ type: "toolCall", id: "call-schema", name: "write", arguments: { path: "a.txt" } }],
					{
						errorMessage: "The model's output did not match a strict tool schema (schema_enforcement_failed)",
						errorId: AIError.create(AIError.Flag.ProviderFinishError),
						stopDetails: { type: "schema_enforcement_failed" },
					},
				);
			},
		});

		expect(executedIds).toEqual([]);
		expect(requested).toHaveLength(4);
		expect(contexts.filter(context => context.includes("call-schema"))).toEqual([]);
		expect(events("auto_retry_end")).toContainEqual(expect.objectContaining({ success: false }));
	});

	const STALL = "Provider stream stalled while waiting for the next event";
	const mcpCall = (id: string): ToolCall => ({
		type: "toolCall",
		id,
		name: "mcp__databricks_production_execute_sql",
		arguments: { query: "SELECT 1" },
	});
	interface ResumeCase {
		name: string;
		error: string;
		stopReason?: "error" | "aborted";
		errorId?: number;
		/** A Cursor call whose real result arrives through `cursorOnToolResult` before the stream dies. */
		cursor?: ToolCall;
	}

	it.each<ResumeCase>([
		{
			name: "OpenAI-completions stall after a synthetic unexecuted tool result",
			error: "OpenAI completions stream stalled while waiting for the next event",
		},
		{
			name: "pi-native premature close after a synthetic unexecuted tool result",
			error: "pi-native stream read error: stream closed before a terminal response event",
		},
		{
			name: "Codex premature close after a synthetic unexecuted tool result",
			error: "Codex stream ended before terminal completion event",
			errorId: AIError.create(AIError.Flag.Transient),
		},
		{
			name: "reasonless abort after a synthetic unexecuted tool result",
			error: "Request was aborted",
			stopReason: "aborted",
		},
		{
			name: "stalled Cursor stream after its exec tool result",
			error: STALL,
			cursor: Object.assign(
				{ type: "toolCall" as const, id: "cursor-shell-1", name: "shell", arguments: { command: "pwd" } },
				{ [kCursorExecResolved]: true as const },
			),
		},
		{
			name: "Cursor HTTP/2 stream reset after an unmarked MCP tool result",
			error: "Stream closed with error code NGHTTP2_INTERNAL_ERROR",
			cursor: mcpCall("cursor-mcp-1"),
		},
		{
			name: "Cursor idle stall after an unmarked MCP tool result",
			error: STALL,
			cursor: mcpCall("cursor-mcp-idle-1"),
		},
	])("resumes a $name", async ({ error, stopReason = "error", errorId, cursor }) => {
		const toolCall: ToolCall = cursor ?? {
			type: "toolCall",
			id: "grok-write-1",
			name: "write",
			arguments: { path: "review.md", content: "partial review" },
		};
		const model = createMockModel(
			cursor ? { id: "composer-2.5", provider: "cursor" } : { id: "grok-4", provider: "openrouter" },
		);
		const toolResult: ToolResultMessage = {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: [{ type: "text", text: "tool output" }],
			isError: false,
			timestamp: Date.now(),
		};
		let resumedWith: unknown;
		const { session, requested, events } = await run({
			model,
			settings: { "retry.baseDelayMs": 5, "retry.maxRetries": 1 },
			agent: cursor ? { cursorOnToolResult: message => message } : {},
			replies: ({ n, context, options }) => {
				if (n === 1) {
					const before = cursor ? () => options?.cursorOnToolResult?.(toolResult) : undefined;
					return scriptedStream(model, [toolCall], { stopReason, errorMessage: error, errorId }, { before });
				}
				resumedWith = context.messages.find(
					message => message.role === "toolResult" && message.toolCallId === toolCall.id,
				);
				return { content: ["Recovered after interrupted tool call"] };
			},
		});

		expect(requested).toHaveLength(2);
		expect(resumedWith).toMatchObject(cursor ? { content: toolResult.content } : { details: { executed: false } });
		const results = session.messages.filter(
			message => message.role === "toolResult" && message.toolCallId === toolCall.id,
		);
		// An unmarked MCP result only has to be present; exec-resolved and synthetic results appear exactly once.
		if (cursor && !(kCursorExecResolved in cursor)) expect(results.length).toBeGreaterThan(0);
		else expect(results).toHaveLength(1);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toContainEqual(expect.objectContaining({ success: true, attempt: 1 }));
		expect(lastAssistant(session).content).toContainEqual({
			type: "text",
			text: "Recovered after interrupted tool call",
		});
	});

	it.each([
		["verbose socket close", "The socket connection was closed unexpectedly"],
		["bare socket close", "Socket is closed"],
		["pi-native premature close", "pi-native stream read error: stream closed before a terminal response event"],
		["gateway 500", "auth-gateway 500: <none>"],
		["gateway 524", "auth-gateway 524: <none>"],
	])("retries a transient %s after partial text and thinking", async (_label, errorMessage) => {
		const { session, requested, events } = retrySession({
			settings: TRANSIENT,
			replies: ({ model, n }) =>
				n === 1
					? scriptedStream(
							model,
							[
								{ type: "thinking", thinking: "partial thought" },
								{ type: "text", text: "partial buffered answer" },
							],
							{ errorMessage },
							{ open: [1] },
						)
					: { content: ["recovered after partial socket close"] },
		});
		session.setTextOutput("buffered");
		await turn(session, "Trigger partial socket close");

		expect(requested).toHaveLength(2);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after partial socket close" }],
		});
	});

	it.each([
		["sub", 2, 1],
		["main", 2, 0],
	] as const)(
		"a %s session recovers the partial-text Anthropic envelope error with %s stream call(s)",
		async (agentKind, expectedStreamCalls, expectedRetryStarts) => {
			// Production 2026-09-21: `scout` subagents whose stream died with "stream ended before message_stop"
			// after streaming prose exited 1 instead of retrying. A subagent's streamed text reaches no output sink,
			// so it is replay-safe and the provider replay retries it. A main session keeps the replay veto because
			// the text is already rendered, so it continues from the partial answer instead, with no auto-retry.
			const { session, requested, events } = await run({
				settings: { ...TRANSIENT, "retry.modelFallback": false },
				session: { agentKind },
				replies: ({ model, n }) =>
					n === 1
						? scriptedStream(
								model,
								[{ type: "text", text: "I'll systematically investigate the codebase" }],
								{ errorMessage: "Anthropic stream envelope error: stream ended before message_stop" },
								{ open: [0] },
							)
						: { content: ["recovered after envelope retry"] },
			});

			expect(requested).toHaveLength(expectedStreamCalls);
			expect(events("auto_retry_start")).toHaveLength(expectedRetryStarts);
			const last = lastAssistant(session);
			expect(last.stopReason).toBe("stop");
			expect(last.content).toContainEqual({ type: "text", text: "recovered after envelope retry" });
		},
	);

	it("stops same-model retries after three consecutive generic aborts", async () => {
		const abort: MockResponse = { stopReason: "aborted", errorMessage: "Request was aborted" };
		const { session, requested, events } = await run({
			replies: [abort, abort, abort, { content: ["unused success"] }],
			settings: { ...TRANSIENT, "retry.maxRetries": 10, "retry.modelFallback": true },
		});

		expect(requested).toHaveLength(3);
		expect(events("auto_retry_start")).toHaveLength(2);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: false, attempt: 2 })]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(lastAssistant(session).errorMessage).toBe("Retry budget exhausted after 2 retries: Request was aborted");
		expect(session.isRetrying).toBe(false);
	});

	it("does not retry reasonless aborted turns that have partial content", async () => {
		const { session, events } = await run({
			replies: [{ content: ["partial"], stopReason: "aborted", errorMessage: "Request was aborted" }],
			settings: TRANSIENT,
		});

		expect(events("auto_retry_start")).toHaveLength(0);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "aborted",
			content: [{ type: "text", text: "partial" }],
		});
	});

	it("records visible-text usage limits without replaying the failed turn", async () => {
		const { session, requested, events } = retrySession({
			replies: [{ content: ["Already visible"], stopReason: "error", errorMessage: RATE_LIMIT_ERROR }],
			settings: { "retry.baseDelayMs": 5, "retry.maxRetries": 1 },
			clock: false,
		});
		const markSpy = vi.spyOn(authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		await turn(session, "Trigger visible usage limit");

		expect(requested).toHaveLength(1);
		expect(markSpy).toHaveBeenCalledTimes(1);
		expect(events("auto_retry_start")).toHaveLength(0);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "error",
			content: [{ type: "text", text: "Already visible" }],
		});
	});

	it("does not auto-retry empty reasonless aborts once the session is disposing", async () => {
		// A dispose-driven abort has the same empty/reasonless shape as a transient provider abort. It MUST settle
		// the turn: a retry would schedule a continuation the disposed guard skips without resolving
		// #retryPromise, hanging prompt() during shutdown.
		const { session, requested, events } = retrySession({
			replies: [
				{ stopReason: "aborted", errorMessage: "Request was aborted" },
				{ content: ["should not be reached after dispose"] },
			],
			settings: TRANSIENT,
		});
		session.beginDispose();
		await turn(session, "Trigger empty aborted turn while disposing");

		expect(events("auto_retry_start")).toHaveLength(0);
		expect(requested).toHaveLength(1);
		expect(lastAssistant(session).stopReason).toBe("aborted");
	});

	it.each([
		{
			name: "OpenRouter stream closes",
			model: "openrouter/~google/gemini-flash-latest",
			errorMessage: "server_error: stream closed with reason: error",
		},
		{
			name: "Copilot Grok Responses closes",
			model: "github-copilot/grok-4.6",
			errorMessage: "OpenAI responses stream closed before a terminal response event was received",
		},
	])("caps repeated $name after streamed thinking at one retry", async ({ model, errorMessage }) => {
		const { session, requested, events } = await run({
			model,
			settings: { "retry.baseDelayMs": 5, "retry.maxRetries": 10, "retry.modelFallback": false },
			replies: ({ model: target, n }) =>
				n > 2
					? { content: ["must remain unused"] }
					: scriptedStream(target, [{ type: "thinking", thinking: `reasoning attempt ${n}` }], {
							errorMessage,
							errorId: AIError.create(AIError.Flag.Transient),
						}),
		});

		expect(requested).toHaveLength(2);
		expect(events("auto_retry_start")).toEqual([expect.objectContaining({ attempt: 1, maxAttempts: 1 })]);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: false, attempt: 1 })]);
		expect(lastAssistant(session).errorMessage).toBe(`Retry budget exhausted after 1 retry: ${errorMessage}`);
		expect(session.isRetrying).toBe(false);
	});

	it.each([
		{ api: "openai-completions", failure: "503" },
		{ api: "openai-completions", failure: "interrupted" },
		{ api: "openai-responses", failure: "503" },
		{ api: "anthropic-messages", failure: "503" },
	])("shares one Stencil retry across session and $api transport on $failure", async ({ api, failure }) => {
		let posts = 0;
		using gateway = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch() {
				posts++;
				if (failure === "interrupted") {
					return new Response(
						'data: {"choices":[{"index":0,"delta":{"reasoning_content":"Thinking"}}]}\n\n' +
							'data: {"error":{"type":"server_error","code":"stream_interrupted","message":"Stream interrupted"}}\n\n',
						{ headers: { "content-type": "text/event-stream" } },
					);
				}
				return Response.json(
					{ error: { type: "server_error", code: "upstream_unavailable", message: "Temporarily unavailable" } },
					{ status: 503, headers: { "retry-after": "0" } },
				);
			},
		});
		const model = buildModel({
			provider: "stencil",
			api,
			id: "vendor/retry-test",
			name: "Retry test",
			baseUrl: `http://127.0.0.1:${gateway.port}/v1`,
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200_000,
			maxTokens: 1024,
		});
		const settings = { "retry.baseDelayMs": 5, "retry.modelFallback": false, "providers.deltaTunnel": false };
		const stream = createSettingsAwareStreamFn(Settings.isolated(settings));
		const { session, requested } = await run({
			model,
			settings,
			clock: false,
			replies: call => stream(call.model, call.context, { ...call.options, apiKey: "sk-omp-test" }),
		});
		expect(posts).toBe(2);
		expect(requested).toHaveLength(2);
		expect(lastAssistant(session).stopReason).toBe("error");
		expect(session.isRetrying).toBe(false);
	});

	it("defaults 502 auto-retry to ten capped backoff attempts", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0);
		const { session, requested, events } = await run({
			replies: ({ n }) =>
				n <= 10
					? { throw: "502 Bad Gateway upstream_error" }
					: { content: ["recovered after default 502 retry budget"] },
		});

		expect(requested).toHaveLength(11);
		const starts = events("auto_retry_start");
		expect(starts.map(event => event.maxAttempts)).toEqual(Array.from({ length: 10 }, () => 10));
		expect(starts.map(event => event.delayMs)).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000, 8000, 8000, 8000]);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true, attempt: 10 })]);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "recovered after default 502 retry budget" }],
		});
	});
});
