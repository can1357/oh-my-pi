import * as path from "node:path";
import * as fs from "node:fs/promises";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import {
	Effort,
	type ModelUsageHealth,
	type Api,
	type Context,
	type Model,
	type AssistantMessage,
	type ToolCall,
	type AnthropicFallbackCreditHandle,
	type ProviderSessionState,
	type FetchImpl,
	type Message,
} from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { USER_INTERRUPT_LABEL, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryUsageReservePolicy } from "@oh-my-pi/pi-coding-agent/session/settings";
import { computerTurnInFlight, registerComputerController } from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { editVariantForModel } from "@oh-my-pi/pi-coding-agent/utils/edit-mode";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import {
	account,
	applied,
	bundled,
	emptyUsage,
	errorStream,
	type FallbackRun,
	type FallbackSetup,
	GPT4O,
	HAIKU,
	lastAssistant,
	MINI,
	type Responder,
	type RetryFallbackHarness,
	retriesExhaustedErrorStream,
	retrySettings,
	SONNET,
	sel,
	textStream,
	turn,
	useRetryFallbackHarness,
	advisorNativeSummary,
	FLASH,
	finalizeCodexCapacityError,
	finalizedErrorStream,
	scriptedAgent,
	type Reply,
	transportErrorAfterToolCallStream,
	recordEvents,
	thinkingLoopErrorStream,
} from "./helpers/retry-fallback-harness";
import { fixedAdvisorTools } from "./helpers/agent-session-setup";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { getRestorableSessionModels } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import { AUTO_THINKING } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import { createCodexProviderStreamError } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { type MockResponse, createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { parseModelPattern, formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import {
	type ServingModel,
	validateRetryFallbackChains,
} from "@oh-my-pi/pi-coding-agent/session/retry-fallback-chains";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { scheduler } from "node:timers/promises";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { ModelRefreshStrategy } from "@oh-my-pi/pi-catalog/model-manager";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./helpers/settings-test-state";

const OVERLOADED_503 = "overloaded_error: provider returned error 503";
const USAGE_AWARE = { "retry.usageAwareFallback": true };
const RESERVE_CONFIRM = { ...USAGE_AWARE, "retry.usageReservePolicy": "confirm" };
const RESERVE_AUTO = { ...USAGE_AWARE, "retry.usageReservePolicy": "auto" };
const RESERVED_SELECTED = account(1, "reserve", { selected: true, remainingFraction: 0.05 });
const POOL_WITH_HEALTHY_SIBLING: ModelUsageHealth = {
	state: "healthy",
	accounts: [RESERVED_SELECTED, account(2, "healthy", { remainingFraction: 0.8 })],
};

/** Usage health with one unselected account inside reserve. */
function reserveUsage(): ModelUsageHealth {
	return { state: "reserve", accounts: [account(1, "reserve", { remainingFraction: 0.05 })] };
}

/** Stubs pooled usage health: anthropic reports `anthropic()`; every other provider is healthy with no accounts. */
function stubAnthropicUsage(registry: ModelRegistry, anthropic: () => ModelUsageHealth) {
	return vi
		.spyOn(registry.authStorage.health, "model")
		.mockImplementation(async provider =>
			provider === "anthropic" ? anthropic() : { state: "healthy", accounts: [] },
		);
}

/** Responder whose first reply streams `firstReply` once it resolves, resolving `started` when that stream opens. */
function gatedFirstReply(started: PromiseWithResolvers<void>, firstReply: Promise<string>): Responder {
	let calls = 0;
	return model => {
		if (calls++ > 0) return { content: [`ok:${sel(model)}`] };
		started.resolve();
		const stream = new AssistantMessageEventStream();
		void firstReply.then(async text => {
			for await (const event of textStream(model, text)) stream.push(event);
		});
		return stream;
	};
}

/** SONNET→MINI fallback whose rebuilt system prompt is `render(run)`, counting rebuilds after the initial render. */
async function promptRenderingFallback(
	h: RetryFallbackHarness,
	render: (run: FallbackRun) => string,
	setup: FallbackSetup = {},
) {
	const stats = { rebuilds: 0 };
	const run: FallbackRun = h.fallback({
		chains: [MINI],
		respond: { [SONNET]: { throw: OVERLOADED_503 } },
		...setup,
		session: {
			toolRegistry: new Map(),
			rebuildSystemPrompt: async () => {
				stats.rebuilds++;
				return { systemPrompt: [render(run)] };
			},
		},
	});
	await run.session.proposeHeadRefresh();
	stats.rebuilds = 0;
	return { ...run, stats };
}

const modelPrompt = (run: FallbackRun): string => `model:${sel(run.session.model!)}`;

const ADVISOR_HIGH = `${SONNET}:high`;
const FAIL_CLOSED = { "retry.usageAwareFallback": true, "retry.usageReservePolicy": "fail-closed" };

function usageHealthReport(reserve: boolean): ModelUsageHealth {
	const state = reserve ? "reserve" : "healthy";
	return { state, accounts: [account(1, state, { remainingFraction: reserve ? 0.05 : 0.8 })] };
}

/** Usage health that reports reserve only for `reserveModelId`, recording each checked model id. */
function spyReserveForModel(
	h: RetryFallbackHarness,
	reserveModelId: string,
	beforeReply?: (modelId: string) => Promise<void>,
) {
	const checks: string[] = [];
	const health = vi.spyOn(h.authStorage.health, "model").mockImplementation(async (_provider, options) => {
		const modelId = options.modelId ?? "";
		checks.push(modelId);
		await beforeReply?.(modelId);
		return usageHealthReport(modelId === reserveModelId);
	});
	return { health, checks };
}

/** A text stream that starts emitting only once `gate` resolves. */
function gatedTextStream(model: Model<Api>, gate: Promise<void>, text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	void gate.then(async () => {
		for await (const event of textStream(model, text)) stream.push(event);
	});
	return stream;
}

function untilEvent(session: AgentSession, match: (event: AgentSessionEvent) => boolean): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (match(event)) resolve();
	});
	return promise;
}

const isAdvisorUnavailable = (event: AgentSessionEvent) =>
	event.type === "notice" && event.source === "advisor" && event.message.includes("unavailable");
const isFallbackSucceeded = (event: AgentSessionEvent) => event.type === "retry_fallback_succeeded";

type AdvisorSetup = Pick<FallbackSetup, "model" | "chains" | "settings" | "roles" | "respond" | "session">;

/** A session (main agent on MINI by default) with the advisor enabled and answering through `respond`. */
function advisorRun(h: RetryFallbackHarness, setup: AdvisorSetup) {
	const advisor = scriptedAgent(bundled(MINI), setup.respond);
	const run = h.fallback({
		model: setup.model ?? MINI,
		chains: setup.chains,
		settings: { "advisor.syncBacklog": "1", ...setup.settings },
		roles: setup.roles,
		session: { advisorStreamFn: advisor.agent.streamFn, ...setup.session },
	});
	run.session.setAdvisorEnabled(true);
	return { ...run, advisor };
}

/** A quota failure whose reset hint cools the advisor's primary for about a second. */
const ADVISOR_QUOTA_1S =
	"Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 1s.";

/**
 * An advisor on sonnet that falls back to flash on {@link ADVISOR_QUOTA_1S}, answering through `flash`;
 * its `read` tool moves a frozen clock by its `ms` argument.
 */
function readLoopAdvisorRun(h: RetryFallbackHarness, flash: Reply[]) {
	vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
	const { tool, moves } = clockTool(frozenClock(), "read");
	const run = advisorRun(h, {
		chains: { advisor: [FLASH] },
		roles: { advisor: ADVISOR_HIGH },
		respond: { [SONNET]: [{ throw: ADVISOR_QUOTA_1S }], [FLASH]: flash },
		session: { advisorTools: fixedAdvisorTools(tool) },
	});
	return { ...run, moves };
}

/** Advisor whose fallback chain is checked against native-compaction replay compatibility. */
function nativeReplayAdvisorRun(
	h: RetryFallbackHarness,
	policy: string,
	primary: Model<Api>,
	chain: Model<Api>[],
	respond: AdvisorSetup["respond"],
) {
	vi.spyOn(h.registry, "getAvailable").mockReturnValue([primary, ...chain]);
	vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
	return advisorRun(h, {
		model: primary,
		chains: { advisor: chain.map(sel) },
		settings: { "compaction.methodOrder": policy === "remote-disabled" ? ["soft"] : ["remote", "soft"] },
		roles: { advisor: sel(primary) },
		respond,
	});
}

function remoteCompactionDisabled(model: Model<Api>): Model<Api> {
	return { ...model, remoteCompaction: { ...model.remoteCompaction, enabled: false } };
}

/** The advisor's replayed native history appears exactly once on the Responses wire. */
function expectSingleNativeReplay(advisor: Agent, context: Context) {
	const params = buildParams(advisor.state.model as Model<"openai-responses">, context, undefined, undefined);
	const wire = JSON.stringify(params.params.input);
	expect(wire.match(/retained-advisor-transition-decision/g)).toHaveLength(1);
	expect(wire.match(/native-advisor-transition-state/g)).toHaveLength(1);
}

const OPUS = "anthropic/claude-opus-4-5";
const CODEX_SOL = "openai-codex/gpt-5.6-sol";
const RATE_LIMITED_ONCE: MockResponse[] = [{ throw: "rate limit exceeded retry-after-ms=60000" }];
const OVERLOADED_THROW: MockResponse = { throw: "503 overloaded_error: provider returned error" };
const HARD_ERROR: MockResponse = { throw: "unrecoverable model quirk" };
const UNAVAILABLE = "503 Service Unavailable";
const USAGE_LIMIT = "429 usage_limit_reached";
const SIGNED_SEED: MockResponse = {
	content: [
		{ type: "thinking", thinking: "Signed Sonnet reasoning.", thinkingSignature: "sonnet-signature" },
		"Seeded turn",
	],
};
const ANTHROPIC_TPM_429: MockResponse = {
	throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your organization\'s rate limit of 10,000,000 input tokens per minute (org: test-org, model: claude-sonnet-4-5). Reduce the prompt length or the maximum tokens requested, or try again later."}} retry-after-ms=1',
};

/** Runs a turn answered with Sonnet-signed thinking (attributed to Sonnet), then a second turn. */
async function turnAfterSignedSeed({ session, agent }: FallbackRun): Promise<void> {
	await turn(session, "Seed signed thinking");
	const seeded = agent.state.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
	if (!seeded) throw new Error("Expected seeded assistant message");
	const signer = bundled(SONNET);
	seeded.api = signer.api;
	seeded.provider = signer.provider;
	seeded.model = signer.id;
	await turn(session);
}

/** A finalized Anthropic 429 whose body is `message`. */
function finalizeAnthropic429(message: string): () => Promise<AIError.FinalizeResult> {
	return () =>
		AIError.finalize(Object.assign(new Error(message), { status: 429 }), {
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
		});
}

/** Finalize an Anthropic-wire 503 whose gateway vetoed retries with `x-should-retry: false` (#22735). */
function finalizeVetoed503(message: string): () => Promise<AIError.FinalizeResult> {
	return () =>
		AIError.finalize(
			new AIError.AnthropicApiError(
				503,
				`503 {"type":"error","error":{"type":"api_error","message":"${message}"}}`,
				new Headers({ "x-should-retry": "false" }),
			),
			{ api: "anthropic-messages", provider: "anthropic", model: "claude-sonnet-4-5" },
		);
}

/** A `cyber` classifier refusal declining with `explanation`. */
function cyberRefusal(explanation = "Declined.", fields: Partial<MockResponse> = {}): MockResponse {
	return {
		stopReason: "error",
		stopDetails: { type: "refusal", category: "cyber", explanation },
		errorMessage: `Refusal (cyber): ${explanation}`,
		...fields,
	};
}

/** Give the latest assistant turn `model`'s identity, as its real provider would have stamped it (the mock stamps its own). */
function restampLastAssistant(agent: Agent, model: Model<Api>): void {
	const message = agent.state.messages.findLast((entry): entry is AssistantMessage => entry.role === "assistant");
	if (!message) throw new Error("Expected an assistant message");
	message.api = model.api;
	message.provider = model.provider;
	message.model = model.id;
}

const RATE_LIMITED = { throw: "rate limit exceeded retry-after-ms=200" };
const COOLDOWN_REVERT = { "retry.fallbackRevertPolicy": "cooldown-expiry" };
const COMPACTING = {
	"compaction.enabled": true,
	"compaction.methodOrder": ["soft"],
	"compaction.thresholdPercent": 80,
	"compaction.thresholdTokens": -1,
	"contextPromotion.enabled": true,
};
/** ~15k estimated tokens: over a 4000 window (80% => 3200), far under a 1M one. */
const BIG_TEXT = "lorem ipsum ".repeat(5000);
const CODEX = "openai-codex/gpt-5.6-sol";
const GLM = "openrouter/z-ai/glm-4.7";

/** Freeze `Date.now`; the result advances the frozen clock. */
function frozenClock(): (ms: number) => void {
	let now = Date.now();
	vi.spyOn(Date, "now").mockImplementation(() => now);
	return ms => {
		now += ms;
	};
}

/**
 * The session's tool registry for `tools` handed to the scripted agent: a model switch re-resolves the
 * active tools against the registry, so tools living only on the agent would drop off at the first hop.
 */
function registryOf(tools: AgentTool<any, any>[]): Map<string, AgentTool> {
	return new Map(tools.map(tool => [tool.name, tool as AgentTool]));
}

/** A tool named `name` that moves the clock `advance` controls by its `ms` argument; `moves` records each call. */
function clockTool(advance: (ms: number) => void, name = "wait") {
	const toolSchema = type({ ms: type("number") });
	const moves: number[] = [];
	const tool: AgentTool<typeof toolSchema, { ms: number }> = {
		name,
		label: "Wait",
		description: "Let time pass",
		parameters: toolSchema,
		async execute(_toolCallId, params) {
			advance(params.ms);
			moves.push(params.ms);
			return { content: [{ type: "text", text: `waited ${params.ms}ms` }], details: params };
		},
	};
	return { tool, moves };
}

/** A tool call of the {@link clockTool} named `name`. */
function waitCall(ms: number, name = "wait"): ToolCall {
	return { type: "toolCall", id: `${name}-${ms}`, name, arguments: { ms } };
}

/** A stream that reports a finished reply from `model` with `fields`, with no deltas before it. */
function finishedReply(model: Model<Api>, fields: Partial<AssistantMessage>): AssistantMessageEventStream {
	const message: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: emptyUsage(),
		stopReason: "stop",
		timestamp: Date.now(),
		...fields,
	};
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "start", partial: message });
	stream.push({ type: "done", reason: message.stopReason === "length" ? "length" : "stop", message });
	stream.end();
	return stream;
}

/**
 * A session whose first prompt fell back from sonnet to `fallback` (default haiku) on a 200ms cooldown.
 * In the next prompt the fallback's first reply is `reply`, which may move the frozen clock with `advance`;
 * every other reply is a plain answer.
 */
async function primedFallback(
	h: RetryFallbackHarness,
	reply: (run: FallbackRun, model: Model<Api>, advance: (ms: number) => void) => Reply,
	setup: { fallback?: string; settings?: Readonly<Record<string, unknown>>; tools?: AgentTool[] } = {},
): Promise<FallbackRun> {
	const advance = frozenClock();
	const fallback = setup.fallback ?? HAIKU;
	const run: FallbackRun = h.fallback({
		chains: [fallback],
		settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1, ...setup.settings },
		agent: { state: { tools: setup.tools ?? [] } },
		session: { toolRegistry: registryOf(setup.tools ?? []) },
		respond: (model, { attempt }) => {
			if (sel(model) === SONNET) return attempt === 0 ? RATE_LIMITED : { content: ["answer"] };
			return attempt === 1 ? reply(run, model, advance) : { content: ["answer"] };
		},
	});
	await turn(run.session, "Fall back inside the primary's cooldown");
	expect(run.requested).toEqual([SONNET, fallback]);
	expect(sel(run.session.model!)).toBe(fallback);
	return run;
}

let windowedRegistry: ModelRegistry | undefined;
/**
 * Point the harness at a registry where sonnet and gpt-4o hold 1M tokens and gpt-4o-mini holds 4000
 * (promoting to gpt-4o); returns a lookup for those overridden models.
 */
async function useWindowedRegistry(h: RetryFallbackHarness): Promise<(selector: string) => Model<Api>> {
	if (!windowedRegistry) {
		const configPath = path.join(h.tempDir.path(), "windowed-models.json");
		const providers = {
			anthropic: { modelOverrides: { "claude-sonnet-4-5": { contextWindow: 1_000_000 } } },
			openai: {
				modelOverrides: {
					"gpt-4o-mini": { contextWindow: 4000, contextPromotionTarget: GPT4O },
					"gpt-4o": { contextWindow: 1_000_000 },
				},
			},
		};
		await Bun.write(configPath, JSON.stringify({ providers }));
		windowedRegistry = new ModelRegistry(h.authStorage, configPath);
	}
	const registry = windowedRegistry;
	registry.clearSuppressedSelectors();
	h.registry = registry;
	return selector => {
		const slash = selector.indexOf("/");
		const model = registry.find(selector.slice(0, slash), selector.slice(slash + 1));
		if (!model) throw new Error(`Expected override model ${selector}`);
		return model;
	};
}

/** Report `depletedId` as depleted and every other model healthy; returns the model ids checked. */
function depleteUsageOf(h: RetryFallbackHarness, depletedId: string): string[] {
	const checks: string[] = [];
	vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async (_provider, options) => {
		checks.push(options.modelId ?? "");
		return options.modelId === depletedId
			? { state: "depleted", accounts: [account(1, "depleted")] }
			: { state: "healthy", accounts: [] };
	});
	return checks;
}

/** `provider/id`, plus `@route` for an OpenRouter-routed model. */
function routedSelector(model: Model<Api>): string {
	const only =
		model.compat && "openRouterRouting" in model.compat ? model.compat.openRouterRouting?.only?.[0] : undefined;
	return only ? `${sel(model)}@${only}` : sel(model);
}

/** A session on a routed OpenRouter primary that rate-limits once, falling back to MINI; records routed selectors. */
function routedFallback(h: RetryFallbackHarness, model: Model<Api>, role: string, settings = {}) {
	const routed: string[] = [];
	const { session } = h.fallback({
		model,
		chains: [MINI],
		roles: { default: role },
		settings,
		respond: (target, { attempt }) => {
			routed.push(routedSelector(target));
			return target.provider === "openrouter" && attempt === 0 ? RATE_LIMITED : { content: ["ok"] };
		},
	});
	return { session, routed };
}

const LITELLM_CHAINS = { "litellm/Qwen3.8-27B": ["litellm/Qwen3.8-27B-hetzner"] };
const chainWarning = (selector: string) => `Fallback chain for role 'default' references unknown model: ${selector}`;

/** Session on `registry` whose only relevant config is its fallback chains; its agent never runs. */
function chainSession(
	h: RetryFallbackHarness,
	registry: ModelRegistry,
	chains: readonly string[] | Readonly<Record<string, readonly string[]>>,
	deferRetryFallbackValidation = false,
): AgentSession {
	return h.fallback({ model: MINI, chains, session: { modelRegistry: registry, deferRetryFallbackValidation } })
		.session;
}

/** The CLI order: deferred-validation session, background refresh started, then validation. */
function cliChainSession(
	h: RetryFallbackHarness,
	registry: ModelRegistry,
	chain: readonly string[],
	strategy: ModelRefreshStrategy = "offline",
): AgentSession {
	const session = chainSession(h, registry, chain, true);
	registry.refreshInBackground(strategy);
	session.validateRetryFallbackChains();
	return session;
}

/** Resolves on the session's next `type` event; rejects after 5s. */
function nextSessionEvent(session: AgentSession, type: AgentSessionEvent["type"]): Promise<void> {
	return withTimeout(
		untilEvent(session, event => event.type === type),
		5_000,
		`${type} was not emitted after discovery settled`,
	);
}

/** Runs `run` against a throwaway dir and auth DB, isolated from the shared fixture's keys and caches. */
async function withScratchAuth(run: (dir: TempDir, auth: AuthStorage) => Promise<void>): Promise<void> {
	using dir = TempDir.createSync("omp-fallback-scratch-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	try {
		await run(dir, auth);
	} finally {
		auth.close();
	}
}

async function writeLitellmConfig(dir: TempDir, name: string, provider: Record<string, unknown>): Promise<string> {
	const file = path.join(dir.path(), name);
	const litellm = { baseUrl: "https://litellm.example.net/v1", api: "openai-completions", ...provider };
	await Bun.write(file, JSON.stringify({ providers: { litellm } }));
	return file;
}

type CatalogModelDefaults = "name" | "reasoning" | "input" | "cost" | "maxTokens";
/** A discovery-style catalog model: free, text-only, reasoning, 32K output unless overridden. */
function catalogModel<TApi extends Api>(
	spec: Omit<ModelSpec<TApi>, CatalogModelDefaults> & Partial<Pick<ModelSpec<TApi>, CatalogModelDefaults>>,
): Model<TApi> {
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return buildModel<TApi>({ name: spec.id, reasoning: true, input: ["text"], cost, maxTokens: 32_000, ...spec });
}
const OLLAMA_CLOUD = { api: "ollama-chat", provider: "ollama-cloud", baseUrl: "https://ollama.com" } as const;

/** Fetch serving a ChatGPT Codex `/models` listing with one discovery-only model. */
function codexDiscoveryFetch(slug: string): FetchImpl {
	return async input => {
		const url = String(input);
		if (!url.startsWith("https://chatgpt.com/backend-api") || !url.includes("/models")) {
			throw new Error(`Unexpected URL: ${url}`);
		}
		const model = { slug, context_window: 500_000, supported_in_api: true, input_modalities: ["text"] };
		return Response.json({ models: [model] });
	};
}

/** A Copilot base model plus its synthesized `-1m` variant, which only discovery supplies. */
function copilotLongContextPair(baseId: string): [Model<Api>, Model<Api>] {
	const base = bundled(`github-copilot/${baseId}`);
	return [base, { ...base, id: `${baseId}-1m`, requestModelId: base.id, contextWindow: 1_050_000 }];
}

/**
 * Startup shape behind spurious Copilot `-1m` warnings: credential-scoped hydration replays a `cached` row lacking
 * an id the online refresh supplies; `publishVariant` stands in for that refresh writing the row.
 */
async function hydrateCopilotCacheWithoutVariant(dir: TempDir, auth: AuthStorage) {
	const cachedPair = copilotLongContextPair("claude-opus-5.5");
	const laterPair = copilotLongContextPair("gpt-5.3-codex");
	auth.keys.setRuntime("github-copilot", "ghp_startup_validation_token");
	const cacheDbPath = path.join(dir.path(), "models.db");
	const cacheProviderId = resolveModelCacheProviderId("github-copilot", { apiKey: "ghp_startup_validation_token" });
	writeModelCache(cacheProviderId, Date.now(), cachedPair, true, "", cacheDbPath, [cachedPair[0]]);
	const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
	await registry.hydrateCredentialScopedModelCaches();
	const allModels = [...cachedPair, ...laterPair];
	return {
		registry,
		variantSelector: `github-copilot/${laterPair[1].id}`,
		publishVariant: () =>
			writeModelCache(cacheProviderId, Date.now(), allModels, true, "", cacheDbPath, [cachedPair[0], laterPair[0]]),
	};
}

const GEMINI_1_5 = "google/gemini-1.5-flash";
const MALFORMED_FUNCTION_CALL = "Generation failed with finish reason: MALFORMED_FUNCTION_CALL";

/** Text of a developer message, asserting the role. */
function developerText(message: Message | undefined): string {
	if (message?.role !== "developer") throw new Error(`Expected developer message, got ${message?.role}`);
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

/** The `servingModel` a session reports for a bundled selector with no thinking suffix. */
function servedBy(selector: string, isFallback: boolean): ServingModel {
	return {
		selector,
		modelIdentity: selector,
		thinkingLevel: undefined,
		isFallback,
		contextWindow: bundled(selector).contextWindow,
	};
}

interface SagaWriteFailure {
	name: string;
	responses: MockResponse[];
	settings: Record<string, unknown>;
	chains?: Record<string, string[]>;
	// "rewrite": the transcript rewrite annotating retried attempts. "error-turn": the append of an
	// empty error turn. "error-turn-after-first-retry": that append, failing only once the saga
	// announced its first retry, so the attempt before it still records.
	failingWrite: "rewrite" | "error-turn" | "error-turn-after-first-retry";
	end: { success: boolean; attempt: number; finalError?: unknown };
}

const REFUSAL = "Refusal (cyber): Classifier declined this retried turn.";
const NO_FALLBACK_RETRY = { "retry.maxRetries": 1, "retry.modelFallback": false };
const SAGA_WRITE_FAILURES: SagaWriteFailure[] = [
	{
		name: "closes a saga that exhausted its retry budget",
		responses: [{ throw: OVERLOADED_503 }, { throw: OVERLOADED_503 }],
		settings: NO_FALLBACK_RETRY,
		failingWrite: "rewrite",
		end: { success: false, attempt: 1, finalError: OVERLOADED_503 },
	},
	{
		name: "closes a saga whose retry succeeded",
		responses: [{ throw: OVERLOADED_503 }, { content: ["Recovered after one retry."] }],
		settings: NO_FALLBACK_RETRY,
		failingWrite: "rewrite",
		end: { success: true, attempt: 1 },
	},
	{
		name: "closes a saga that ended on a classifier refusal",
		responses: [
			{ throw: OVERLOADED_503 },
			{
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined." },
				errorMessage: REFUSAL,
			},
		],
		settings: { "retry.maxRetries": 2 },
		failingWrite: "error-turn-after-first-retry",
		end: { success: false, attempt: 1, finalError: REFUSAL },
	},
	{
		name: "closes a saga whose hard error found no fallback to switch to",
		responses: [{ throw: OVERLOADED_503 }, { throw: "unrecoverable model quirk" }],
		settings: { "retry.maxRetries": 3 },
		chains: { "anthropic/*": [MINI] },
		failingWrite: "error-turn-after-first-retry",
		end: { success: false, attempt: 1, finalError: "unrecoverable model quirk" },
	},
	{
		name: "closes a saga whose provider asked to wait past retry.maxDelayMs",
		responses: [
			{
				throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after=11180.0005',
			},
		],
		settings: { "retry.maxDelayMs": 100 },
		failingWrite: "error-turn",
		end: {
			success: false,
			attempt: 1,
			finalError: expect.stringMatching(/^Provider requested \d+ms wait, exceeds retry\.maxDelayMs \(100ms\)/),
		},
	},
	{
		name: "closes a saga that could not record the attempt it was about to retry",
		responses: [{ throw: OVERLOADED_503 }],
		settings: NO_FALLBACK_RETRY,
		failingWrite: "error-turn",
		end: { success: false, attempt: 1, finalError: OVERLOADED_503 },
	},
];
function trackRetryEvents(session: AgentSession): {
	retryStartEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_start" }>>;
	retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>>;
} {
	const retryStartEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_start" }>> = [];
	const retryEndEvents: Array<Extract<AgentSessionEvent, { type: "auto_retry_end" }>> = [];
	session.subscribe(event => {
		if (event.type === "auto_retry_start") retryStartEvents.push(event);
		if (event.type === "auto_retry_end") retryEndEvents.push(event);
	});
	return { retryStartEvents, retryEndEvents };
}

describe("AgentSession retry fallback", () => {
	const h = useRetryFallbackHarness();
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(() => {
		tempDir = h.tempDir;
		authStorage = h.authStorage;
		modelRegistry = h.registry;
	});
	afterEach(async () => {
		if (!session) return;
		await session.dispose();
		session = undefined;
	});

	it("advances through a role-keyed fallback chain across retries", async () => {
		const { session, requested, contexts, events } = h.fallback({
			chains: [MINI, GPT4O],
			respond: {
				[SONNET]: { throw: "overloaded_error: provider returned error 503" },
				[MINI]: { throw: "service unavailable: 503 overloaded" },
			},
		});

		await turn(session, "Recover from rate limits");

		expect(requested).toEqual([SONNET, MINI, GPT4O]);
		expect(new Set(contexts.map(context => JSON.stringify(context))).size).toBe(1);
		expect(sel(session.model!)).toBe(GPT4O);
		expect(events("auto_retry_start").map(event => event.delayMs)).toEqual([0, 0]);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "default", "overloaded_error: provider returned error 503"),
			applied(MINI, GPT4O, "default", "service unavailable: 503 overloaded"),
		]);
		expect(events("auto_retry_end")).toMatchObject([{ success: true, attempt: 2 }]);
		expect(events("retry_fallback_succeeded")).toEqual([
			{ type: "retry_fallback_succeeded", model: GPT4O, role: "default" },
		]);
	});

	it("retries a Codex quota failure on a background result without waiting for speculative handoff", async () => {
		const codex = bundled("openai-codex/gpt-6.2-sol");
		const opus = "anthropic/claude-opus-5-5";
		const failure = await AIError.finalize(
			createCodexProviderStreamError({
				type: "error",
				error: { code: "usage_limit_reached", message: "The usage limit has been reached" },
			}),
			{ api: codex.api, provider: codex.provider, model: codex.id },
		);
		const handoff = Promise.withResolvers<string>();
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(() => handoff.promise);
		const jobs = new AsyncJobManager({});
		const { session, requested, contexts, events } = h.fallback({
			model: codex,
			chains: [opus],
			settings: {
				"compaction.enabled": true,
				"compaction.thresholdTokens": 268_000,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["handoff"],
			},
			agent: { convertToLlm },
			session: { agentId: "Main", asyncJobManager: jobs },
			respond: {
				[sel(codex)]: [
					{ content: ["Initial answer"], usage: { input: 256_500, output: 100 } },
					finalizedErrorStream(codex, failure),
				],
			},
		});
		try {
			await turn(session, "Start the lead session");
			expect(session.compactionSpeculation).toBe("running");

			jobs.register("task", "Background analysis", async () => "Background analysis finished", { ownerId: "Main" });
			await jobs.waitForOwnerJobs("Main");
			await jobs.drainDeliveries({ filter: { ownerId: "Main" } });
			await session.waitForIdle();

			expect(requested).toEqual([sel(codex), sel(codex), opus]);
			expect(JSON.stringify(contexts.at(-1)?.messages)).toContain("Background analysis finished");
			expect(events("auto_retry_end")).toMatchObject([{ success: true }]);
		} finally {
			handoff.resolve("## Goal\nHandle the background result");
		}
	});

	const SOFT_TOOL_ABORT =
		"Soft tool requirement 'bash' was not satisfied after 3 retries; aborting to avoid an unbounded retry loop.";
	it.each([
		{
			cause: "a failed request",
			model: SONNET,
			to: MINI,
			failure: { errorMessage: "overloaded_error: provider returned error 503" },
			trigger: "request-error",
			notice: "Request failed: overloaded_error: provider returned error 503",
		},
		{
			cause: "a turn the agent loop stopped",
			model: SONNET,
			to: MINI,
			failure: { errorMessage: SOFT_TOOL_ABORT, errorFromAgentLoop: true },
			trigger: "agent-loop",
			notice: `Turn stopped: ${SOFT_TOOL_ABORT}`,
		},
		{
			cause: "the Fast tier rejecting a request (Fireworks Fast → Standard)",
			model: "fireworks/kimi-k3-fast",
			to: "fireworks/kimi-k3",
			failure: { errorMessage: "upstream connect error or disconnect/reset before headers" },
			trigger: "request-error",
			notice: "Request rejected by the Fast tier. Retrying on the Standard tier.",
		},
		{
			cause: "the agent loop stopping a Fireworks Fast turn",
			model: "fireworks/kimi-k3-fast",
			to: "fireworks/kimi-k3",
			failure: { errorMessage: SOFT_TOOL_ABORT, errorFromAgentLoop: true },
			trigger: "agent-loop",
			notice: `Turn stopped: ${SOFT_TOOL_ABORT} Retrying on the Standard tier.`,
		},
	])(
		"records why $cause moved the session to a fallback on its model_change entry",
		async ({ model, to, failure, trigger, notice }) => {
			const { session, sessionManager, events } = h.fallback({
				model,
				chains: model === SONNET ? [MINI] : undefined,
				respond: { [model]: errorStream(bundled(model), failure) },
			});

			await turn(session, "Recover on the fallback");

			expect(sel(session.model!)).toBe(to);
			expect(events("retry_fallback_applied").map(event => event.reason)).toEqual([notice]);
			const fallbackChange = sessionManager
				.getEntries()
				.find(entry => entry.type === "model_change" && entry.resolvedModelIsFallback === true);
			expect(fallbackChange).toMatchObject({
				model: to,
				fallback: { from: model, trigger, reason: failure.errorMessage },
			});
		},
	);

	it("walks the fallback chain when the primary provider has no credential, then restores it once one returns", async () => {
		let primaryCredential = false;
		const getApiKey = h.registry.getApiKey.bind(h.registry);
		vi.spyOn(h.registry, "getApiKey").mockImplementation((model, ...rest) =>
			model.provider === "anthropic" && !primaryCredential ? Promise.resolve(undefined) : getApiKey(model, ...rest),
		);
		const { session, requested, events } = h.fallback({ chains: { "anthropic/*": [GPT4O] } });

		await turn(session, "Work while the primary is logged out");
		expect(requested).toEqual([GPT4O]);
		expect(events("retry_fallback_applied")).toEqual([
			{ ...applied(SONNET, GPT4O, "anthropic/*", ""), reason: "no credential for anthropic" },
		]);

		primaryCredential = true;
		await turn(session, "Work after the primary logs back in");
		expect(requested).toEqual([GPT4O, SONNET]);
		expect(session.model?.provider).toBe("anthropic");
	});

	it("re-syncs the edit-mode system prompt after a retry-fallback model swap (#11983)", async () => {
		const { session } = await promptRenderingFallback(
			h,
			run => `edit:${editVariantForModel(run.settings, sel(run.session.model!)) ?? "hashline"}`,
			{ settings: { "edit.modelVariants": { "gpt-4o-mini": "replace" } } },
		);
		expect(session.agent.state.systemPrompt).toEqual(["edit:hashline"]);

		await turn(session, "Force a fallback onto the pinned-variant model");

		expect(sel(session.model!)).toBe(MINI);
		expect(session.agent.state.systemPrompt).toEqual(["edit:replace"]);
	});

	// Each model keeps its own head: the fallback's cache is separate from the primary's, so its first
	// request renders the fallback's policy once, and staying on it never re-renders.
	it("renders the fallback's own head once on a retry-fallback hop that leaves the edit mode alone", async () => {
		const { session, contexts, stats } = await promptRenderingFallback(h, modelPrompt);

		await turn(session, "Force a fallback that keeps the edit mode");

		expect(sel(session.model!)).toBe(MINI);
		expect(stats.rebuilds).toBe(1);
		expect(contexts.map(context => context.systemPrompt)).toEqual([[`model:${SONNET}`], [`model:${MINI}`]]);
		// A deliberate switch onto the model the head was already folded for keeps that head.
		await session.setModel(bundled(MINI));
		expect(stats.rebuilds).toBe(1);
		expect(session.agent.state.systemPrompt).toEqual([`model:${MINI}`]);
	});

	// The hop kept the primary's prompt, but a rebuild while on the fallback (memory recall, a tool
	// change) renders the fallback's policy; the restored primary must not keep it.
	it("re-renders the primary's prompt on restore when a rebuild on the fallback rendered the fallback's", async () => {
		let primaryDown = true;
		const { session } = await promptRenderingFallback(h, modelPrompt, {
			settings: { "retry.fallbackRevertPolicy": "cooldown-expiry" },
			respond: model =>
				sel(model) === SONNET && primaryDown
					? { throw: "rate limit exceeded retry-after-ms=200" }
					: { content: [`served by ${model.id}`] },
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);

		await turn(session, "Fail over to the fallback");
		expect(sel(session.model!)).toBe(MINI);
		await session.proposeHeadRefresh();
		expect(session.agent.state.systemPrompt).toEqual([`model:${MINI}`]);

		primaryDown = false;
		now += 240;
		await turn(session, "Cooldown expired: revert to the primary");

		expect(sel(session.model!)).toBe(SONNET);
		expect(session.agent.state.systemPrompt).toEqual([`model:${SONNET}`]);
	});
	it("hops to the chain owned by a fallback that is the last entry of the chain it came from", async () => {
		// The role chain ends at MINI, itself a chain key: reaching GPT4O re-resolves the chain for the active model.
		const { session, requested, events } = h.fallback({
			chains: { default: [MINI], [MINI]: [GPT4O] },
			respond: {
				[SONNET]: { throw: OVERLOADED_503 },
				[MINI]: { throw: "503 Hosted inference is temporarily unavailable" },
			},
		});

		await turn(session, "Recover across two chains");

		expect(requested).toEqual([SONNET, MINI, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "default", OVERLOADED_503),
			applied(MINI, GPT4O, MINI, "503 Hosted inference is temporarily unavailable"),
		]);
	});

	it("walks the default chain when the live model matches no role primary (#12421)", async () => {
		// A live model no role names resolved no chain, so a wait past `retry.maxDelayMs` aborted at once.
		const RETRY_AFTER_3H = "429 rate_limit_error retry-after-ms=11180001";
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			roles: { default: GPT4O },
			settings: { "retry.maxDelayMs": 100 },
			respond: { [SONNET]: [{ throw: RETRY_AFTER_3H }] },
		});

		await turn(session, "Recover from a long provider wait on an off-role model");

		expect(events("retry_fallback_applied")).toEqual([applied(SONNET, GPT4O, "default", RETRY_AFTER_3H)]);
		expect(requested).toEqual([SONNET, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
		expect(events("auto_retry_end")).toMatchObject([{ success: true }]);
	});

	// A candidate that availability-filtered resolution missed was looked up in the full catalog,
	// so a chain naming a disabled provider's model sent the retry there anyway.
	it.each([
		{
			title: "keeps non-Gemini empty-body errors on the model-fallback path",
			disabledProviders: [],
			expected: [SONNET, MINI],
			stopReason: "stop",
		},
		{
			title: "never falls back to a model of a provider that settings disable",
			disabledProviders: ["openai"],
			expected: [SONNET],
			stopReason: "error",
		},
	])("$title", async ({ disabledProviders, expected, stopReason }) => {
		const settings = retrySettings(
			{ disabledProviders, "retry.fallbackChains": { default: [MINI] } },
			{ default: SONNET },
		);
		const modelRegistry = new ModelRegistry(h.authStorage, path.join(h.tempDir.path(), "models-disabled.yml"), {
			settings,
		});
		const emptyBody = new AIError.ProviderResponseError("Devin API error: empty response body", {
			provider: "devin",
			kind: "empty-body",
		});
		const { session, requested } = h.fallback({
			respond: { [SONNET]: [{ throw: emptyBody }] },
			session: { settings, modelRegistry },
		});

		await turn(session, "Recover the empty provider body");

		expect(requested).toEqual([...expected]);
		expect(lastAssistant(session).stopReason).toBe(stopReason);
		expect(requested.at(-1)).toBe(sel(session.model!));
	});

	describe("a 503 the transport already retried to its budget", () => {
		const exhaustedPrimary: Responder = model =>
			sel(model) === SONNET ? retriesExhaustedErrorStream(model) : { content: [`ok:${sel(model)}`] };

		it("walks the fallback chain at once, without another request to the primary", async () => {
			const { session, requested } = h.fallback({ chains: [MINI], respond: exhaustedPrimary });

			await turn(session, "Recover the overloaded provider");

			expect(requested).toEqual([SONNET, MINI]);
			expect(sel(session.model!)).toBe(MINI);
		});

		it("ends the turn with the provider's message when no fallback is configured", async () => {
			const { session, requested } = h.fallback({ respond: exhaustedPrimary });

			await turn(session, "Fail on the overloaded provider");

			expect(requested).toEqual([SONNET]);
			expect(lastAssistant(session)).toMatchObject({
				stopReason: "error",
				errorMessage: "Gemini API error (503): The model is overloaded.",
			});
		});
	});

	it("forwards retry fallback events to extension handlers", async () => {
		const sessionManager = SessionManager.inMemory();
		const runtime = new ExtensionRuntime();
		const seen: object[] = [];
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("retry_fallback_applied", ({ type, from, to, role }) => {
					seen.push({ type, from, to, role });
				});
				pi.on("retry_fallback_succeeded", ({ type, model, role }) => {
					seen.push({ type, model, role });
				});
			},
			h.tempDir.path(),
			new EventBus(),
			runtime,
			"retry-fallback-observer",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, h.tempDir.path(), sessionManager, h.registry);
		const { session, events } = h.fallback({
			chains: [MINI],
			respond: { [SONNET]: [{ throw: OVERLOADED_503 }] },
			session: { sessionManager, extensionRunner },
		});

		await turn(session, "Recover onto the fallback model");

		expect(seen).toEqual([
			{ type: "retry_fallback_applied", from: SONNET, to: MINI, role: "default" },
			{ type: "retry_fallback_succeeded", model: MINI, role: "default" },
		]);
		expect([...events("retry_fallback_applied"), ...events("retry_fallback_succeeded")]).toMatchObject(seen);
	});

	it("confirms before crossing models when every pooled account is inside reserve, letting the computer display sleep meanwhile", async () => {
		stubAnthropicUsage(h.registry, () => ({
			state: "reserve",
			accounts: [
				account(1, "reserve", { remainingFraction: 0.08 }),
				account(2, "reserve", { selected: true, remainingFraction: 0.02 }),
			],
		}));
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...RESERVE_CONFIRM, "retry.usageReservePct": 10 },
		});
		const owner = session.getEvalKernelOwnerId();
		const releases: number[] = [];
		const unregister = registerComputerController(owner, {
			async run() {
				throw new Error("not used");
			},
			async capabilities() {
				return undefined;
			},
			releaseDisplay(computerTurn) {
				releases.push(computerTurn);
			},
			async reset() {},
			async close() {},
		});
		let asked: { turn: number | undefined; releases: number[] } | undefined;
		const confirmFallback = vi.fn(async () => {
			asked = { turn: computerTurnInFlight(owner), releases: [...releases] };
			return true;
		});
		session.setUsageFallbackConfirmer(confirmFallback);
		try {
			await turn(session, "Keep working on the same task");
		} finally {
			unregister();
		}

		expect(confirmFallback).toHaveBeenCalledWith(
			{ from: SONNET, to: MINI, remainingPercent: 2 },
			expect.any(AbortSignal),
		);
		expect(requested).toEqual([MINI]);
		expect(asked).toEqual({ turn: undefined, releases: [1] });
		expect(releases).toEqual([1, 2]);
	});

	it("keeps a declined reserve fallback until the selected account recovers", async () => {
		let health: ModelUsageHealth["state"] = "reserve";
		let selectedHealth: ModelUsageHealth["state"] | undefined = "reserve";
		stubAnthropicUsage(h.registry, () => ({
			state: health,
			accounts: [
				account(1, selectedHealth ?? "reserve", selectedHealth ? { selected: true } : {}),
				account(2, health),
			],
		}));
		const { session } = h.fallback({
			chains: [MINI],
			settings: RESERVE_CONFIRM,
			session: { providerSessionId: "shared-provider-session" },
		});
		const confirmFallback = vi.fn(async () => false);
		session.setUsageFallbackConfirmer(confirmFallback);
		session.setThinkingLevel(Effort.Medium);
		await turn(session, "Stay on the primary");
		session.setThinkingLevel(Effort.High);
		await turn(session, "Continue with more thinking");
		expect(confirmFallback).toHaveBeenCalledTimes(1);

		// [pool health, selected account health, confirmations so far]
		const steps: [ModelUsageHealth["state"], ModelUsageHealth["state"] | undefined, number][] = [
			["unknown", "reserve", 1], // no quota data
			["reserve", "reserve", 1], // quota data returns
			["healthy", "reserve", 1], // only another account is healthy
			["reserve", "reserve", 1], // the other account reaches reserve
			["healthy", undefined, 1], // account selection temporarily unavailable
			["reserve", "reserve", 1], // the same reserved account is selected again
			["healthy", "healthy", 1], // quota recovery
			["reserve", "reserve", 2], // a new reserve episode asks again
		];
		for (const [pool, selected, confirmations] of steps) {
			health = pool;
			selectedHealth = selected;
			await turn(session);
			expect(confirmFallback).toHaveBeenCalledTimes(confirmations);
		}
		expect(sel(session.model!)).toBe(SONNET);

		session.freshSession();
		await turn(session, "Keep the decision after resetting the provider connection");
		expect(confirmFallback).toHaveBeenCalledTimes(2);
		await session.setModel(bundled(HAIKU));
		await turn(session, "Ask before spending another model's reserve");
		expect(confirmFallback).toHaveBeenCalledTimes(3);
		await session.newSession();
		await session.setModel(bundled(HAIKU));
		await turn(session, "Ask in a different transcript with the same provider session override");
		expect(confirmFallback).toHaveBeenCalledTimes(4);
	});

	it("honors a live fail-closed policy after reserve spending was approved", async () => {
		const usageHealth = stubAnthropicUsage(h.registry, reserveUsage);
		const { session, settings } = h.fallback({ chains: [MINI], settings: RESERVE_CONFIRM });
		const confirmFallback = vi.fn(async () => false);
		session.setUsageFallbackConfirmer(confirmFallback);

		await turn(session, "Stay on the primary");
		cfgRetryUsageReservePolicy.override(settings, "fail-closed");

		await expect(session.prompt("Do not spend reserve")).rejects.toThrow("reserve policy is fail-closed");
		expect(confirmFallback).toHaveBeenCalledTimes(1);
		expect(usageHealth).toHaveBeenCalledTimes(3);
	});

	it("reselects a healthy same-provider account before considering a model fallback", async () => {
		vi.spyOn(h.registry.authStorage.health, "model").mockResolvedValue(POOL_WITH_HEALTHY_SIBLING);
		const release = vi.spyOn(h.registry.authStorage.sessions, "release").mockReturnValue(true);
		const { session, requested } = h.fallback({ chains: [MINI], settings: USAGE_AWARE });
		const confirmFallback = vi.fn(async () => true);
		session.setUsageFallbackConfirmer(confirmFallback);

		await turn(session, "Stay on this provider");

		expect(release).toHaveBeenCalledWith("anthropic", session.sessionId);
		expect(confirmFallback).not.toHaveBeenCalled();
		expect(requested).toEqual([SONNET]);
	});

	it("reselects a healthy sibling before applying a same-provider model fallback", async () => {
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async (_provider, options) =>
			options.modelId === bundled(SONNET).id
				? { state: "reserve", accounts: [RESERVED_SELECTED] }
				: POOL_WITH_HEALTHY_SIBLING,
		);
		const release = vi.spyOn(h.registry.authStorage.sessions, "release").mockReturnValue(true);
		const { session, requested } = h.fallback({ chains: [HAIKU], settings: RESERVE_AUTO });

		await turn(session, "Use the healthy sibling for the fallback model");

		expect(release).toHaveBeenCalledWith("anthropic", session.sessionId);
		expect(requested).toEqual([HAIKU]);
	});

	it("does not dispatch a prompt after its usage preflight is cancelled", async () => {
		const probeStarted = Promise.withResolvers<void>();
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation((_provider, options) => {
			probeStarted.resolve();
			const aborted = Promise.withResolvers<ModelUsageHealth>();
			options.signal?.addEventListener("abort", () => aborted.reject(options.signal?.reason), { once: true });
			return aborted.promise;
		});
		const { session, requested } = h.fallback({ settings: USAGE_AWARE });

		const prompt = session.prompt("Do not send this after cancellation");
		await probeStarted.promise;
		await session.abort();
		await prompt;

		expect(requested).toEqual([]);
	});

	it.each([
		{ cancel: "the prompt is aborted", deliver: "prompt" },
		{ cancel: "post-prompt work for a queued turn is disposed", deliver: "steer" },
	] as const)("cancels a pending reserve confirmation without dispatching when $cancel", async ({ deliver }) => {
		stubAnthropicUsage(h.registry, reserveUsage);
		const { session, requested } = h.fallback({ chains: [MINI], settings: USAGE_AWARE });
		const confirmationStarted = Promise.withResolvers<void>();
		const confirmationAborted = Promise.withResolvers<void>();
		session.setUsageFallbackConfirmer((_confirmation, signal) => {
			confirmationStarted.resolve();
			signal.addEventListener("abort", () => confirmationAborted.resolve(), { once: true });
			return Promise.withResolvers<boolean>().promise;
		});

		if (deliver === "steer") {
			await session.sendUserMessage("Queue this turn", { deliverAs: "steer" });
			await confirmationStarted.promise;
			await session.dispose();
		} else {
			const prompt = session.prompt("Do not send after confirmation cancellation");
			await confirmationStarted.promise;
			await session.abort();
			await confirmationAborted.promise;
			await prompt;
		}

		expect(requested).toEqual([]);
	});

	it("defers usage fallback for a queued steer until the active stream finishes", async () => {
		const streamStarted = Promise.withResolvers<void>();
		const firstReply = Promise.withResolvers<string>();
		let useReserve = false;
		const usageHealth = stubAnthropicUsage(h.registry, () =>
			useReserve
				? reserveUsage()
				: { state: "healthy", accounts: [account(1, "healthy", { remainingFraction: 0.8 })] },
		);
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: RESERVE_AUTO,
			respond: gatedFirstReply(streamStarted, firstReply.promise),
		});

		const firstPrompt = session.prompt("Keep the primary stream active");
		await streamStarted.promise;
		useReserve = true;
		await session.sendUserMessage("Queue this steer", { deliverAs: "steer" });

		expect(usageHealth).toHaveBeenCalledTimes(1);
		expect(sel(session.model!)).toBe(SONNET);

		firstReply.resolve("primary stream completed");
		await firstPrompt;
		await session.waitForIdle();

		expect(requested).toEqual([SONNET, MINI]);
	});

	it("answers queued steering after its usage preflight is interrupted", async () => {
		const streamStarted = Promise.withResolvers<void>();
		const firstReply = Promise.withResolvers<string>();
		const probeStarted = Promise.withResolvers<void>();
		const releaseProbe = Promise.withResolvers<void>();
		let blockNextProbe = false;
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async () => {
			if (blockNextProbe) {
				blockNextProbe = false;
				probeStarted.resolve();
				await releaseProbe.promise;
			}
			return { state: "healthy", accounts: [] };
		});
		const { session, contexts } = h.fallback({
			settings: USAGE_AWARE,
			respond: gatedFirstReply(streamStarted, firstReply.promise),
		});

		const run = session.prompt("start");
		await streamStarted.promise;
		blockNextProbe = true;
		await session.steer("change direction");
		firstReply.resolve("first response");
		await probeStarted.promise;
		const interrupt = session.abort({ reason: USER_INTERRUPT_LABEL, deliverQueuedMessages: true });
		releaseProbe.resolve();
		await interrupt;
		await session.waitForIdle();
		await run;

		expect(contexts).toHaveLength(2);
		expect(JSON.stringify(contexts[1].messages)).toContain("change direction");
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("does not reschedule a queued drain after a dequeue hook rejects", async () => {
		const { session, agent, requested } = h.fallback();
		const hookRan = Promise.withResolvers<void>();
		let attempts = 0;
		const failingHook = vi.fn(() => {
			hookRan.resolve();
			if (++attempts === 1) throw new Error("blocked before dequeue");
		});
		agent.addBeforeQueuedMessageDequeueHook(failingHook);

		await session.sendUserMessage("Keep this queued", { deliverAs: "steer" });
		await hookRan.promise;
		await session.waitForIdle();

		expect(failingHook).toHaveBeenCalledTimes(1);
		expect(agent.hasQueuedMessages()).toBe(true);
		expect(requested).toEqual([]);
	});

	it("enforces fail-closed usage health when model fallback is disabled", async () => {
		vi.spyOn(h.authStorage.health, "model").mockResolvedValue(usageHealthReport(true));
		const { session } = h.fallback({ settings: { ...FAIL_CLOSED, "retry.modelFallback": false } });

		await expect(session.prompt("Do not spend reserve")).rejects.toThrow("reserve policy is fail-closed");
	});

	it("does not degrade Fireworks Fast or retry a chain after queued fail-closed preflight", async () => {
		const fast = "fireworks/kimi-k3-fast";
		let useReserve = false;
		const health = vi
			.spyOn(h.authStorage.health, "model")
			.mockImplementation(async () => usageHealthReport(useReserve));
		const streamStarted = Promise.withResolvers<void>();
		const finishFirst = Promise.withResolvers<void>();
		const { session, agent, requested } = h.fallback({
			model: fast,
			chains: [MINI],
			settings: FAIL_CLOSED,
			respond: model => {
				streamStarted.resolve();
				return gatedTextStream(model, finishFirst.promise, "primary stream completed");
			},
		});

		const firstPrompt = session.prompt("Keep the primary stream active");
		await streamStarted.promise;
		useReserve = true;
		await session.sendUserMessage("Queue blocked work", { deliverAs: "steer" });
		finishFirst.resolve();
		await firstPrompt;
		await session.waitForIdle();

		expect(health).toHaveBeenCalledTimes(2);
		expect(requested).toEqual([fast]);
		expect(sel(session.model!)).toBe(fast);
		expect(agent.hasQueuedMessages()).toBe(true);
	});

	it.each([
		{ continuation: "an internally scheduled continuation", viaTool: false },
		{ continuation: "a same-turn tool continuation", viaTool: true },
	])("rechecks fail-closed usage health before $continuation", async ({ viaTool }) => {
		let useReserve = false;
		const health = vi
			.spyOn(h.authStorage.health, "model")
			.mockImplementation(async () => usageHealthReport(useReserve));
		const toolSchema = type({ value: type("string") });
		const consume: AgentTool<typeof toolSchema, { value: string }> = {
			name: "consume",
			label: "Consume",
			description: "Consume plan quota",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				useReserve = true;
				return { content: [{ type: "text", text: params.value }], details: params };
			},
		};
		const { session, requested } = h.fallback({
			settings: FAIL_CLOSED,
			agent: { state: { tools: [consume] } },
			session: { toolRegistry: registryOf([consume]) },
			respond: () => {
				if (viaTool) {
					return { content: [{ type: "toolCall", id: "tool-1", name: "consume", arguments: { value: "done" } }] };
				}
				// An empty response schedules a continuation once it lands.
				useReserve = true;
				return { content: [], stopReason: "stop" };
			},
		});

		await turn(session, "Use the tool or retry the empty response");

		expect(health).toHaveBeenCalledTimes(2);
		expect(requested).toEqual([SONNET]);
	});

	it("rechecks fail-closed usage health when prompt setup changes the model", async () => {
		const setupTarget = bundled("anthropic/claude-sonnet-4-6");
		const { health, checks } = spyReserveForModel(h, setupTarget.id);
		const created = Promise.withResolvers<AgentSession>();
		const extensionRunner = {
			emit: vi.fn().mockResolvedValue(undefined),
			hasHandlers: vi.fn().mockReturnValue(false),
			emitBeforeAgentStart: vi.fn(async () => {
				const target = await created.promise;
				await target.setModelTemporary(setupTarget, undefined, { ephemeral: true });
				return undefined;
			}),
		} as unknown as ExtensionRunner;
		const { session, requested } = h.fallback({ settings: FAIL_CLOSED, session: { extensionRunner } });
		created.resolve(session);

		await session.prompt("Change models during setup");

		expect(health).toHaveBeenCalledTimes(2);
		expect(checks).toEqual(["claude-sonnet-4-5", setupTarget.id]);
		expect(requested).toEqual([]);
	});

	it("restarts usage preflight when the model changes during a health request", async () => {
		const selected = bundled("anthropic/claude-sonnet-4-6");
		const healthStarted = Promise.withResolvers<void>();
		const releaseHealth = Promise.withResolvers<void>();
		const { health, checks } = spyReserveForModel(h, selected.id, async modelId => {
			if (modelId !== "claude-sonnet-4-5") return;
			healthStarted.resolve();
			await releaseHealth.promise;
		});
		const { session, requested } = h.fallback({ settings: FAIL_CLOSED });

		const prompting = session.prompt("Change models during preflight");
		await healthStarted.promise;
		await session.setModelTemporary(selected, undefined, { ephemeral: true });
		releaseHealth.resolve();
		await expect(prompting).rejects.toThrow(`reserve reached for ${sel(selected)}`);

		expect(health).toHaveBeenCalledTimes(2);
		expect(checks).toEqual(["claude-sonnet-4-5", selected.id]);
		expect(session.model?.id).toBe(selected.id);
		expect(requested).toEqual([]);
	});

	it("finishes usage preflight when no model is selected", async () => {
		const agent = new Agent({ initialState: { model: undefined, systemPrompt: ["Test"], tools: [], messages: [] } });
		const session = h.session({ agent, settings: retrySettings({ "retry.usageAwareFallback": true }) });
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));

		await expect(session.prompt("No model configured")).rejects.toThrow("No model selected");
		expect(dropped).toEqual(["No model configured"]);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("continues a startup-owned role fallback chain from the active fallback", async () => {
		const missing = "missing-provider/missing-model";
		const { session, requested, events } = h.fallback({
			model: MINI,
			chains: { slow: [MINI, GPT4O] },
			roles: { slow: missing },
			respond: { [MINI]: { throw: OVERLOADED_503 } },
			session: {
				initialRetryFallback: { role: "slow", originalSelector: missing, originalThinkingLevel: undefined },
			},
		});
		// Startup-owned: selected before the session ran, so it owns every turn
		// from the first request — there is no earlier model's work to misattribute.
		expect(session.servingModel).toEqual(servedBy(MINI, true));
		const servingAtSwap: unknown[] = [];
		session.subscribe(event => {
			if (event.type === "retry_fallback_applied") servingAtSwap.push(session.servingModel);
		});

		await turn(session, "Continue the startup fallback chain");

		expect(requested).toEqual([MINI, GPT4O]);
		expect(sel(session.model!)).toBe(GPT4O);
		expect(events("retry_fallback_applied")).toEqual([applied(MINI, GPT4O, "slow", OVERLOADED_503)]);
		// Nothing had served when the chain advanced, so the candidate being attempted
		// is the only answer — but it is still reported as fallback-routed.
		expect(servingAtSwap).toEqual([servedBy(GPT4O, true)]);
		expect(session.servingModel).toEqual(servedBy(GPT4O, true));
	});

	it("keeps advisor fallback recovery on its role chain when another role shares its model", async () => {
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const quota =
			"Devin stream error failed_precondition: Your daily usage quota has been exhausted. Your quota will reset after 1s.";
		const { session, advisor, events } = advisorRun(h, {
			chains: { commit: [GPT4O], advisor: [FLASH] },
			roles: { commit: `${SONNET}:medium`, advisor: ADVISOR_HIGH },
			respond: { [SONNET]: [{ throw: quota }] },
		});
		const recovered = untilEvent(session, isFallbackSucceeded);

		await turn(session, "Complete one primary turn");
		// The catch-up gate releases immediately while the advisor is mid-failure
		// (a failing advisor must never park the primary), so waitForIdle can
		// return before the fallback retry lands — await the success event.
		await recovered;

		expect(advisor.requested).toEqual([SONNET, FLASH]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(FLASH);
		expect(events("retry_fallback_applied")).toEqual([
			applied(ADVISOR_HIGH, FLASH, "advisor", "daily usage quota has been exhausted"),
		]);
		expect(events("retry_fallback_succeeded")).toEqual([
			{ type: "retry_fallback_succeeded", model: `${FLASH}:high`, role: "advisor" },
		]);
		expect(events("notice").filter(isAdvisorUnavailable)).toEqual([]);

		const getApiKey = vi.spyOn(h.registry, "getApiKey");
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
		await turn(session, "Complete another primary turn after the advisor cooldown");

		expect(getApiKey).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "anthropic", id: "claude-sonnet-4-5" }),
			expect.any(String),
			{ signal: expect.any(AbortSignal) },
		);
		expect(advisor.requested).toEqual([SONNET, FLASH, SONNET]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(SONNET);
	});

	it("returns an advisor to its primary at the next turn of a review once the cooldown ends", async () => {
		// The first review recovers on the fallback. The second starts there, inside the cooldown,
		// and its two reads end inside it and past it.
		const { session, advisor, moves } = readLoopAdvisorRun(h, [
			{ content: ["first review"] },
			{ content: [waitCall(200, "read")] },
			{ content: [waitCall(1_800, "read")] },
		]);
		const recovered = untilEvent(session, isFallbackSucceeded);

		await turn(session, "Complete one primary turn");
		await recovered;
		await turn(session, "Complete another primary turn inside the advisor cooldown");
		expect(await session.waitForAdvisorCatchup(5_000)).toBe(true);

		expect(advisor.requested).toEqual([SONNET, FLASH, FLASH, FLASH, SONNET]);
		expect(moves).toEqual([200, 1_800]);
	});

	it("finishes the advisor review that recovered on the fallback there, past the cooldown", async () => {
		const { session, advisor, events } = readLoopAdvisorRun(h, [
			{ content: [waitCall(2_000, "read")] },
			{ content: ["first review"] },
		]);

		await turn(session, "Complete one primary turn");
		expect(await session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);

		// The recovering review stays on the fallback until it succeeds, so that success is reported.
		expect(advisor.requested).toEqual([SONNET, FLASH, FLASH]);
		expect(events("retry_fallback_succeeded")).toEqual([
			{ type: "retry_fallback_succeeded", model: `${FLASH}:high`, role: "advisor" },
		]);
	});

	it("keeps an advisor's pause_turn re-sample on its fallback in a later review", async () => {
		const advance = frozenClock();
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const { session, advisor, events } = advisorRun(h, {
			chains: { advisor: [HAIKU] },
			roles: { advisor: SONNET },
			respond: (model, { attempt }) => {
				if (sel(model) === SONNET && attempt === 0) return { throw: ADVISOR_QUOTA_1S };
				if (sel(model) === HAIKU && attempt === 1) {
					advance(2_000);
					return { content: ["Still reviewing"], stopDetails: { type: "pause_turn" } };
				}
				return { content: ["Review done"] };
			},
		});

		await turn(session, "First review recovers on the fallback");
		expect(await session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);
		expect(advisor.requested).toEqual([SONNET, HAIKU]);
		expect(events("retry_fallback_succeeded")).toHaveLength(1);
		await turn(session, "Second review starts inside the cooldown and pauses past it");
		expect(await session.waitForAdvisorCatchup(5_000, { waitThroughRecovery: true })).toBe(true);

		expect(advisor.requested).toEqual([SONNET, HAIKU, HAIKU, HAIKU]);
	});

	it.each(["enabled", "remote-disabled", "model-disabled"])(
		"skips incompatible advisor retries and replays compatible history with %s compaction",
		async policy => {
			const primary = bundled("openai/gpt-5");
			const compatibleBase = bundled("openai/gpt-5-mini");
			const compatible = policy === "model-disabled" ? remoteCompactionDisabled(compatibleBase) : compatibleBase;
			const wrongApi: Model = { ...bundled(GPT4O), api: "openai-completions" };
			const wrongAnthropicApi: Model = {
				...bundled(MINI),
				api: "anthropic-messages",
				remoteCompaction: { enabled: true, api: "openai-responses" },
			};
			const chain = [bundled(SONNET), wrongApi, wrongAnthropicApi, compatible];
			const { session, advisor } = nativeReplayAdvisorRun(h, policy, primary, chain, {
				[sel(primary)]: { throw: "rate limit exceeded retry-after-ms=60000" },
			});
			const recovered = untilEvent(session, isFallbackSucceeded);
			const advisorAgent = session.getAdvisorAgent()!;
			advisorAgent.replaceMessages([advisorNativeSummary(primary.provider)]);

			await session.prompt("review with native history through a provider outage");
			await recovered;

			expect(advisor.requested).toEqual([sel(primary), sel(compatible)]);
			expect(advisorAgent.requireModel().api).toBe(compatible.api);
			expectSingleNativeReplay(advisorAgent, advisor.contexts.at(-1)!);
		},
	);

	it.each(["foreign", "enabled", "remote-disabled", "model-disabled"])(
		"restores an advisor primary without losing native replay with %s compaction",
		async policy => {
			const compatible = policy !== "foreign";
			const primaryBase = bundled(compatible ? "openai/gpt-5-mini" : SONNET);
			const primary = policy === "model-disabled" ? remoteCompactionDisabled(primaryBase) : primaryBase;
			const fallback = bundled("openai/gpt-5");
			const { session, advisor } = nativeReplayAdvisorRun(h, policy, primary, [fallback], {
				[sel(primary)]: [{ throw: "rate limit exceeded retry-after-ms=1000" }],
			});
			const recovered = untilEvent(session, isFallbackSucceeded);

			await session.prompt("cross providers while history is still portable");
			await recovered;
			expect(advisor.requested).toEqual([sel(primary), sel(fallback)]);
			const advisorAgent = session.getAdvisorAgent()!;
			advisorAgent.replaceMessages([advisorNativeSummary(fallback.provider)]);
			vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2_000);
			await turn(session, "review after primary cooldown expires");

			const restored = compatible ? primary : fallback;
			expect(advisor.requested).toEqual([sel(primary), sel(fallback), sel(restored)]);
			expect(advisorAgent.requireModel().id).toBe(restored.id);
			expectSingleNativeReplay(advisorAgent, advisor.contexts.at(-1)!);
		},
	);

	it.each([
		{ outcome: "switches an advisor off a dual-classified media-budget 413 with no token excess", input: 5_000 },
		{
			outcome: "keeps a usage-backed media-budget overflow from switching the advisor",
			input: (bundled(SONNET).contextWindow ?? 200_000) + 100_000,
		},
	])("$outcome", async ({ input }) => {
		const switches = input === 5_000;
		const { session, advisor, events } = advisorRun(h, {
			chains: { advisor: [FLASH] },
			roles: { commit: MINI, advisor: ADVISOR_HIGH },
			respond: {
				[SONNET]: {
					stopReason: "error",
					errorMessage: "request_too_large: image count exceeds the limit of 20",
					usage: { input },
				},
			},
		});
		const settled = untilEvent(session, switches ? isFallbackSucceeded : isAdvisorUnavailable);

		await turn(session, "Complete one primary turn");
		await settled;

		expect(advisor.requested).toEqual(switches ? [SONNET, FLASH] : [SONNET]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(switches ? FLASH : SONNET);
		if (switches) expect(events("notice").filter(isAdvisorUnavailable)).toEqual([]);
	});

	it("retries an advisor's transient error on its own model under retry.fallbackOn usage-limit", async () => {
		const secondRequest = Promise.withResolvers<void>();
		let requests = 0;
		const { session, advisor } = advisorRun(h, {
			chains: { advisor: [FLASH] },
			settings: { "retry.fallbackOn": "usage-limit" },
			roles: { commit: MINI, advisor: ADVISOR_HIGH },
			respond: () => {
				if (++requests === 1) return { stopReason: "error", errorMessage: "503 Service Unavailable" };
				secondRequest.resolve();
				return { content: ["Advisor recovered"] };
			},
		});

		await turn(session, "Complete one primary turn");
		await secondRequest.promise;

		expect(advisor.requested).toEqual([SONNET, SONNET]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(SONNET);
	});

	it("pauses an advisor on a usage limit instead of switching under retry.fallbackOn except-usage-limit", async () => {
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const { session, advisor } = advisorRun(h, {
			chains: { advisor: [FLASH] },
			settings: { "retry.fallbackOn": "except-usage-limit" },
			roles: { commit: MINI, advisor: ADVISOR_HIGH },
			respond: { [SONNET]: { stopReason: "error", errorMessage: "429 usage_limit_reached" } },
		});
		const yielded = untilEvent(session, event => event.type === "advisor_yielded");

		await turn(session, "Complete one primary turn");
		await yielded;

		expect(advisor.requested).not.toContain(FLASH);
		expect(advisor.requested[0]).toBe(SONNET);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(SONNET);
		expect(session.getAdvisorStatusOverview().advisors[0]).toMatchObject({
			status: "quota_exhausted",
			yielded: true,
		});
	});

	it("pauses an advisor whose credential switches keep landing on the capped account", async () => {
		// A three-account pool whose sibling check claims a free account on every
		// mark, yet each retry fails on the same capped credential (issue #17472).
		vi.spyOn(h.authStorage.credentials, "list").mockReturnValue(
			[1, 2, 3].map(id => ({
				id,
				provider: "anthropic",
				credential: { type: "api_key", key: `anthropic-key-${id}` },
				disabledCause: null,
			})),
		);
		const markReached = vi
			.spyOn(h.authStorage.limits, "markReached")
			.mockResolvedValue({ switched: true, blockedUntilMs: Date.now() + 9_516 * 60_000 });
		const settled = Promise.withResolvers<void>();
		let requests = 0;
		const { session } = advisorRun(h, {
			settings: { "retry.baseDelayMs": 0, "retry.modelFallback": false },
			roles: { advisor: SONNET },
			respond: () => {
				// Runaway cap so a regression fails on the count instead of hanging.
				if (++requests >= 50) settled.resolve();
				return { stopReason: "error", errorMessage: "429 usage_limit_reached" };
			},
		});
		session.subscribe(event => {
			if (event.type === "advisor_yielded") settled.resolve();
		});

		await turn(session, "Complete one primary turn");
		await settled.promise;

		// One request plus one switch per sibling account, then the quota pause.
		expect(requests).toBe(3);
		expect(markReached).toHaveBeenCalledTimes(3);
		expect(session.getAdvisorStatusOverview().advisors[0]).toMatchObject({
			status: "quota_exhausted",
			yielded: true,
		});
	});

	describe("advisor on a timed Codex capacity 429", () => {
		async function runAdvisorAgainstCapacityErrors(failures: number, maxRetries: number) {
			const markReached = vi.spyOn(h.authStorage.limits, "markReached");
			// 10ms Retry-After keeps each provider-timed wait short.
			const failure = await finalizeCodexCapacityError("0.01");
			let advisorRequests = 0;
			const { session } = advisorRun(h, {
				settings: {
					"retry.enabled": true,
					"retry.baseDelayMs": 0,
					"retry.maxDelayMs": 1_000,
					"retry.maxRetries": maxRetries,
					"retry.modelFallback": false,
				},
				roles: { advisor: "openai-codex/gpt-5.6-sol" },
				respond: model =>
					++advisorRequests <= failures
						? finalizedErrorStream(model, failure)
						: textStream(model, "Advisor recovered"),
			});
			// Settles on a completed review (yield) or a dropped batch (advisor failure notice).
			const settled = untilEvent(
				session,
				event => event.type === "advisor_yielded" || (event.type === "notice" && event.source === "advisor"),
			);

			await turn(session, "Complete one primary turn");
			await settled;
			return { advisorRequests, markReached, status: session.getAdvisorStatusOverview().advisors[0]?.status };
		}

		it("waits out the Retry-After and completes the review", async () => {
			// Three failures used to exhaust the runtime's 1s retries and drop the batch.
			const result = await runAdvisorAgainstCapacityErrors(3, 5);

			expect(result.advisorRequests).toBe(4);
			expect(result.status).toBe("running");
			expect(result.markReached).not.toHaveBeenCalled();
		});

		it("drops the batch once retry.maxRetries waits are spent", async () => {
			// maxRetries provider-timed waits, then the runtime's three strikes.
			const result = await runAdvisorAgainstCapacityErrors(Number.POSITIVE_INFINITY, 2);

			expect(result.advisorRequests).toBe(2 + 3);
			expect(result.status).toBe("error");
			expect(result.markReached).not.toHaveBeenCalled();
		}, 15_000);
	});

	it("hops an advisor to the chain owned by the fallback it landed on", async () => {
		vi.spyOn(h.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		// The advisor role chain ends at the first fallback, which owns a chain of
		// its own. Reaching the second requires re-resolving from the live model.
		const { session, advisor, events } = advisorRun(h, {
			chains: { advisor: [FLASH], [FLASH]: [GPT4O] },
			roles: { advisor: ADVISOR_HIGH },
			respond: { [SONNET]: { throw: OVERLOADED_503 }, [FLASH]: { throw: OVERLOADED_503 } },
		});
		const recovered = untilEvent(session, isFallbackSucceeded);

		await turn(session, "Complete one primary turn");
		await recovered;

		expect(advisor.requested).toEqual([SONNET, FLASH, GPT4O]);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(GPT4O);
		expect(events("retry_fallback_applied")).toEqual([
			applied(ADVISOR_HIGH, FLASH, "advisor", OVERLOADED_503),
			applied(`${FLASH}:high`, GPT4O, FLASH, OVERLOADED_503),
		]);
	});

	it("ignores late advisor fallback credentials after a session transition", async () => {
		const { session } = advisorRun(h, {
			chains: { [SONNET]: [GPT4O] },
			roles: { advisor: SONNET },
			respond: { [SONNET]: [{ throw: "service unavailable: 503 overloaded" }] },
		});
		const credentialStarted = Promise.withResolvers<void>();
		const releaseCredential = Promise.withResolvers<void>();
		const credentialReturned = Promise.withResolvers<void>();
		let credentialSignal: AbortSignal | undefined;
		vi.spyOn(h.registry, "getApiKey").mockImplementation(async (model, _sessionId, options) => {
			if (sel(model) === GPT4O) {
				credentialSignal = options?.signal;
				credentialStarted.resolve();
				await releaseCredential.promise;
				credentialReturned.resolve();
			}
			return `${model.provider}-test-key`;
		});

		await session.prompt("Trigger advisor fallback");
		await credentialStarted.promise;
		await session.newSession();
		releaseCredential.resolve();
		await credentialReturned.promise;
		await Bun.sleep(0);

		expect(credentialSignal?.aborted).toBe(true);
		expect(sel(session.getAdvisorAgent()!.requireModel())).toBe(SONNET);
	});

	it.each<{
		name: string;
		model: string;
		chains: Record<string, string[]>;
		roles?: Record<string, string>;
		to: string;
		role: string;
	}>([
		{
			name: "a model-keyed chain without any role",
			model: SONNET,
			chains: { [SONNET]: [MINI] },
			to: MINI,
			role: SONNET,
		},
		{
			name: "a model-keyed chain over the matching role chain",
			model: SONNET,
			chains: { default: [GPT4O], [SONNET]: [MINI] },
			roles: { default: SONNET },
			to: MINI,
			role: SONNET,
		},
		{
			name: "a provider wildcard",
			model: OPUS,
			chains: { "anthropic/*": [MINI] },
			to: MINI,
			role: "anthropic/*",
		},
		{
			name: "a provider wildcard entry adopting the failing id",
			model: "google/gemini-3.5-flash",
			chains: { "google/*": ["google-vertex/*"] },
			to: "google-vertex/gemini-3.5-flash",
			role: "google/*",
		},
		{
			name: "an id-prefixed wildcard entry re-prefixing the bare id",
			model: "google/gemini-3.5-flash",
			chains: { "google/*": ["openrouter/google/*"] },
			to: "openrouter/google/gemini-3.5-flash",
			role: "google/*",
		},
		{
			name: "an id-prefixed wildcard key with the vendor prefix stripped for a direct provider",
			model: "openrouter/google/gemini-3.5-flash",
			chains: { "openrouter/google/*": ["google-vertex/*"] },
			to: "google-vertex/gemini-3.5-flash",
			role: "openrouter/google/*",
		},
		{
			name: "the default chain for the active initial model when other role chains exist",
			model: SONNET,
			chains: { default: [MINI], smol: [GPT4O] },
			to: MINI,
			role: "default",
		},
	])("resolves the fallback through $name", async ({ model, chains, roles = {}, to, role }) => {
		const { session, requested, events } = h.fallback({
			model,
			chains,
			roles,
			settings: { "retry.maxRetries": 1 },
			respond: { [model]: RATE_LIMITED_ONCE },
		});

		await turn(session);

		expect(requested).toEqual([model, to]);
		expect(sel(session.model!)).toBe(to);
		expect(events("retry_fallback_applied")).toEqual([applied(model, to, role, "")]);
	});

	it("falls back to the chain when credential rotation exhausts the retry budget", async () => {
		// Rotation always claims a sibling is available while every request keeps failing.
		vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: true });
		const { session, requested, events } = h.fallback({
			chains: { [SONNET]: [MINI] },
			roles: {},
			settings: { "retry.maxRetries": 2 },
			respond: { [SONNET]: { throw: USAGE_LIMIT } },
		});

		await turn(session);

		expect(requested).toEqual([SONNET, SONNET, SONNET, MINI]);
		expect(sel(session.model!)).toBe(MINI);
		// The fallback model gets a fresh retry budget.
		expect(events("auto_retry_start").map(event => event.attempt)).toEqual([1, 2, 1]);
		expect(events("auto_retry_end")).toMatchObject([{ success: true }]);
	});

	// The mock reduces a thrown error to its message text, so the 402 lives in the message.
	it.each(["HTTP 402 Payment is required", "HTTP 402"])(
		"rotates sibling credentials on %p without invoking model fallback",
		async message => {
			let currentKey = "key-A";
			const keys: string[] = [];
			const markReached = vi.spyOn(h.registry.authStorage.limits, "markReached").mockImplementation(async () => {
				currentKey = "key-B";
				return { switched: true };
			});
			const getApiKey = () => {
				keys.push(currentKey);
				return currentKey;
			};
			const { session, requested } = h.fallback({
				model: GPT4O,
				chains: { [GPT4O]: [FLASH] },
				settings: { "retry.maxRetries": 2, "retry.modelFallback": true },
				respond: { [GPT4O]: [{ throw: message }] },
				agent: { getApiKey },
			});

			await turn(session);

			expect(markReached).toHaveBeenCalledTimes(1);
			expect(requested).toEqual([GPT4O, GPT4O]);
			expect(keys).toEqual(["key-A", "key-B"]);
			expect(sel(session.model!)).toBe(GPT4O);
		},
	);

	it.each([
		{
			name: "a 402 Payment Required once every sibling is exhausted",
			message: "Payment Required",
			fallbackOn: "any",
			fallsBack: true,
		},
		{
			name: "a muse 402 billing verification failure",
			message:
				"402 Billing verification failed. Billing Issue. To use this API key, your team needs to resolve a billing issue first. To resolve this issue, go here: https://dev.meta.ai/billing/?team_id=1 (type=billing_error param=billing_not_configured)",
			fallsBack: true,
		},
		{
			name: "an OpenRouter 402 'requires more credits'",
			message: "402 This request requires more credits, or fewer max_tokens. You can only afford 5519.",
			fallsBack: true,
		},
		{
			name: "the same billing body on a 400 bad request",
			message:
				"400 Billing verification failed. Billing Issue. To use this API key, your team needs to resolve a billing issue first. (type=billing_error param=billing_not_configured)",
			fallsBack: false,
		},
		{
			name: "an informative 402 subscription requirement with billing prose",
			message: "402 A subscription is required for this endpoint; see the billing page",
			fallsBack: false,
		},
	])("model fallback on $name: $fallsBack", async ({ message, fallbackOn = "usage-limit", fallsBack }) => {
		vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
		const { session, requested } = h.fallback({
			model: GPT4O,
			chains: { [GPT4O]: [FLASH] },
			settings: { "retry.maxRetries": 1, "retry.modelFallback": true, "retry.fallbackOn": fallbackOn },
			respond: { [GPT4O]: { throw: message } },
		});

		await turn(session);

		expect(requested).toEqual(fallsBack ? [GPT4O, FLASH] : [GPT4O]);
		expect(sel(session.model!)).toBe(fallsBack ? FLASH : GPT4O);
	});

	it("consults the fallback chain on a non-retryable hard error instead of failing the turn", async () => {
		const { session, requested, events } = h.fallback({
			chains: { "anthropic/*": [MINI] },
			roles: {},
			respond: { [SONNET]: HARD_ERROR },
		});

		await turn(session);

		// A hard error switches models at once; it never backoff-retries the same model.
		expect(requested).toEqual([SONNET, MINI]);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "anthropic/*", "unrecoverable model quirk"),
		]);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("surfaces a non-retryable error without same-model retries when no fallback candidate has a credential", async () => {
		const getApiKey = h.registry.getApiKey.bind(h.registry);
		vi.spyOn(h.registry, "getApiKey").mockImplementation((model, ...rest) =>
			model.provider === "openai" ? Promise.resolve(undefined) : getApiKey(model, ...rest),
		);
		const { session, requested, events } = h.fallback({
			chains: { "anthropic/*": [MINI] },
			roles: {},
			respond: { [SONNET]: HARD_ERROR },
		});

		await turn(session);

		expect(requested).toEqual([SONNET]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(lastAssistant(session).stopReason).toBe("error");
	});

	it.each([
		{ fallbackOn: "usage-limit", error: UNAVAILABLE, failures: 1, requests: [SONNET, SONNET], stop: "stop" },
		{ fallbackOn: "usage-limit", error: UNAVAILABLE, failures: 9, requests: [SONNET, SONNET, SONNET], stop: "error" },
		{ fallbackOn: "usage-limit", error: HARD_ERROR.throw, failures: 9, requests: [SONNET], stop: "error" },
		{ fallbackOn: "usage-limit", error: USAGE_LIMIT, failures: 9, requests: [SONNET, MINI], stop: "stop" },
		{ fallbackOn: "except-usage-limit", error: USAGE_LIMIT, failures: 9, requests: [SONNET], stop: "error" },
		{ fallbackOn: "except-usage-limit", error: UNAVAILABLE, failures: 9, requests: [SONNET, MINI], stop: "stop" },
	])(
		"retry.fallbackOn $fallbackOn: $error failing $failures time(s) requests $requests",
		async ({ fallbackOn, error, failures, requests, stop }) => {
			mockSchedulerWaitWithClock();
			vi.spyOn(h.registry.authStorage.limits, "markReached").mockResolvedValue({ switched: false });
			const { session, requested } = h.fallback({
				chains: { [SONNET]: [MINI] },
				roles: {},
				settings: { "retry.maxRetries": 2, "retry.fallbackOn": fallbackOn },
				respond: (model, { attempt }) =>
					sel(model) === SONNET && attempt < failures ? { throw: error } : { content: ["ok"] },
			});

			await turn(session);

			expect(requested).toEqual([...requests]);
			expect(sel(session.model!)).toBe(requests.at(-1)!);
			expect(lastAssistant(session).stopReason).toBe(stop);
		},
	);

	// Signed content Anthropic rejects as modified fails identically on retry, fallback or compaction (#15377).
	it.each([
		"400 invalid_request_error: messages.1.content.5: `thinking` or `redacted_thinking` blocks in the latest assistant message cannot be modified",
		"400 invalid_request_error: compaction_content_mismatch: signed compaction content was modified",
		"400 invalid_request_error: compaction_content_mismatch: prompt is too long",
		"400 invalid_request_error: compaction_content_mismatch: signed compaction content was modified; quota exceeded",
	])("surfaces a signed-content rejection without retry, fallback or compaction: %s", async immutableThinkingError => {
		const run = h.fallback({
			chains: { "anthropic/*": [OPUS] },
			roles: {},
			settings: { "retry.baseDelayMs": 1, "compaction.enabled": true },
			respond: (_model, { attempt }) => (attempt === 0 ? SIGNED_SEED : { throw: immutableThinkingError }),
		});

		await turnAfterSignedSeed(run);

		expect(run.requested).toEqual([SONNET, SONNET]);
		expect(run.events("retry_fallback_applied")).toEqual([]);
		expect(run.events("auto_retry_start")).toEqual([]);
		expect(sel(run.session.model!)).toBe(SONNET);
		expect(lastAssistant(run.session)).toMatchObject({ stopReason: "error", errorMessage: immutableThinkingError });
	});

	it("keeps signed Anthropic thinking on its source model during transient retry", async () => {
		const run = h.fallback({
			chains: { "anthropic/*": [OPUS] },
			roles: {},
			settings: { "retry.baseDelayMs": 1, "retry.maxRetries": 1 },
			respond: { [SONNET]: [SIGNED_SEED, OVERLOADED_THROW] },
		});

		await turnAfterSignedSeed(run);

		expect(run.requested).toEqual([SONNET, SONNET, SONNET]);
		expect(run.events("retry_fallback_applied")).toEqual([]);
		expect(run.events("auto_retry_start")).toHaveLength(1);
		expect(run.events("auto_retry_end")).toMatchObject([{ success: true }]);
		expect(sel(run.session.model!)).toBe(SONNET);
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});

	it.each<{
		name: string;
		model?: string;
		failure: Reply | (() => Promise<AIError.FinalizeResult>);
		settings?: Record<string, unknown>;
		attempts: number;
	}>([
		{
			name: "a transient error on a model that did not sign the replayed thinking",
			model: MINI,
			failure: OVERLOADED_THROW,
			settings: { "retry.maxRetries": 1 },
			attempts: 1,
		},
		{
			name: "a transient error once same-model retries are spent",
			failure: OVERLOADED_THROW,
			settings: { "retry.maxRetries": 1 },
			attempts: 2,
		},
		// The gateway already ruled out a replay; its verdict spends the same-model budget at once.
		{
			name: "a 503 its gateway marked x-should-retry: false",
			failure: finalizeVetoed503("upstream unavailable"),
			attempts: 1,
		},
		// The model itself is throttled: with retry.rateLimitWalksChain on, the chain is walked at once.
		{
			name: "a per-minute rate limit with retry.rateLimitWalksChain on",
			failure: ANTHROPIC_TPM_429,
			settings: { "retry.rateLimitWalksChain": true },
			attempts: 1,
		},
		{
			name: "a 429 concurrency cap with retry.rateLimitWalksChain on",
			failure: finalizeAnthropic429("concurrent connections limit (retry-after-ms=1)"),
			settings: { "retry.rateLimitWalksChain": true },
			attempts: 1,
		},
		// "Too many tokens" on a 429 is a throttle, not overflow.
		{
			name: "a Bedrock 429 token-cap body with retry.rateLimitWalksChain on",
			failure: finalizeAnthropic429(
				"429 Too many tokens, please wait before trying again. (type=rate_limit_error param=rate_limit_exceeded) retry-after-ms=1",
			),
			settings: { "retry.rateLimitWalksChain": true },
			attempts: 1,
		},
		// By default the throttled signing model keeps its whole retry budget before the chain.
		{ name: "a per-minute rate limit under the default settings", failure: ANTHROPIC_TPM_429, attempts: 4 },
		{
			name: "a rate-limit wait past retry.maxDelayMs",
			failure: {
				throw: '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after=11180',
			},
			settings: { "retry.maxDelayMs": 100 },
			attempts: 1,
		},
		{
			name: "a classifier refusal",
			failure: {
				stopReason: "error",
				stopDetails: { type: "refusal", category: "cyber", explanation: "Classifier declined." },
				errorMessage: "Refusal (cyber): Classifier declined this turn.",
			},
			attempts: 1,
		},
		{
			name: "an account-policy denial and no sibling credential to rotate to",
			failure: {
				stopReason: "error",
				errorMessage:
					"This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)",
			},
			attempts: 1,
		},
		{ name: "a non-retryable error", failure: HARD_ERROR, attempts: 1 },
	])(
		"reaches the Anthropic fallback after $attempts attempt(s) when the model replaying signed thinking fails with $name",
		async ({ model = SONNET, failure, settings, attempts }) => {
			const finalized = typeof failure === "function" ? await failure() : undefined;
			const run = h.fallback({
				model,
				chains: { [model]: [OPUS] },
				roles: {},
				settings: { "retry.baseDelayMs": 1, "retry.maxRetries": 3, ...settings },
				respond: (target, { attempt }) => {
					if (sel(target) !== model) return { content: ["Recovered on Opus"] };
					if (attempt === 0) return SIGNED_SEED;
					return finalized ? finalizedErrorStream(target, finalized) : (failure as Reply);
				},
			});

			await turnAfterSignedSeed(run);

			expect(run.requested).toEqual([model, ...Array<string>(attempts).fill(model), OPUS]);
			expect(run.events("retry_fallback_applied")).toEqual([expect.objectContaining({ to: OPUS })]);
			expect(sel(run.session.model!)).toBe(OPUS);
			expect(lastAssistant(run.session).stopReason).toBe("stop");
		},
	);

	it("keeps signed thinking in a preserved transport-error turn on its source Anthropic model", async () => {
		const toolCall: ToolCall = {
			type: "toolCall",
			id: "signed-transport-call",
			name: "bash",
			arguments: { command: "ssh host" },
		};
		const { session, requested, events } = h.fallback({
			chains: { "anthropic/*": [OPUS] },
			roles: {},
			settings: { "retry.baseDelayMs": 1, "retry.maxRetries": 1 },
			respond: (model, { attempt }) =>
				attempt === 0
					? transportErrorAfterToolCallStream(model, toolCall, "sonnet-signature")
					: { content: ["Recovered on Sonnet"] },
		});

		await turn(session, "Run a signed tool turn");

		expect(requested).toEqual([SONNET, SONNET]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	describe("when a fallback candidate's provider is outside the session's account pool", () => {
		// A session restricted to an OAuth account pool (`task.agentAccountPools`) gets a
		// MissingApiKeyError, not `undefined`, for any provider whose pooled accounts are
		// all unavailable. The fallback walk must treat that candidate as unavailable.
		function poolBlockedFallback(chain: string[], settings: Record<string, unknown> = {}): FallbackRun {
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			vi.spyOn(h.registry, "getApiKey").mockImplementation((model, sessionId, options) =>
				model.provider === "openai-codex"
					? Promise.reject(
							new AIError.MissingApiKeyError(
								model.provider,
								`No API key for provider: ${model.provider} (session ${sessionId} is restricted to its OAuth account pool and none of those accounts is available)`,
							),
						)
					: getApiKey(model, sessionId, options),
			);
			return h.fallback({ chains: chain, settings, respond: { [SONNET]: OVERLOADED_THROW } });
		}

		it("skips the blocked candidate and switches to the next one in the chain", async () => {
			const { session, requested, events } = poolBlockedFallback([CODEX_SOL, MINI]);

			await turn(session);

			expect(requested).toEqual([SONNET, MINI]);
			expect(events("auto_retry_end")).toMatchObject([{ success: true }]);
			expect(lastAssistant(session).stopReason).toBe("stop");
		});

		it("ends the retry as a failure when the blocked candidate is the only one left", async () => {
			const { session, requested, events } = poolBlockedFallback([CODEX_SOL], { "retry.maxRetries": 1 });

			await turn(session);

			expect(requested).toEqual([SONNET, SONNET]);
			expect(events("auto_retry_end")).toMatchObject([{ success: false, attempt: 1 }]);
			const last = lastAssistant(session);
			expect(last.stopReason).toBe("error");
			expect(last.errorMessage).toStartWith("Retry budget exhausted after 1 retry:");
		});
	});

	it("falls back on structured classifier refusals and pins the fallback", async () => {
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: { "retry.maxRetries": 1, "retry.fallbackRevertPolicy": "cooldown-expiry" },
			respond: {
				[SONNET]: cyberRefusal("Classifier declined this turn.", {
					content: [{ type: "thinking", thinking: "Classifier evaluation before refusal." }],
				}),
			},
		});
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);

		await turn(session, "Recover from classifier refusal");

		expect(requested).toEqual([SONNET, MINI]);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "default", "Classifier declined this turn."),
		]);
		expect(events("retry_fallback_succeeded")).toEqual([
			{ type: "retry_fallback_succeeded", model: MINI, role: "default" },
		]);
		expect(sel(session.model!)).toBe(MINI);

		now += 10 * 60 * 1000;
		await turn(session, "Next turn stays pinned on fallback");
		expect(requested).toEqual([SONNET, MINI, MINI]);
	});

	describe("reasoning_extraction refusal of other models' reasoning", () => {
		const reasoningRefusal = (demotedReasoningBlocks: number | undefined): MockResponse => ({
			content: [{ type: "thinking", thinking: "Classifier evaluation before refusal." }],
			stopReason: "error",
			stopDetails: { type: "refusal", category: "reasoning_extraction", explanation: null },
			errorMessage: "Refusal (reasoning_extraction)",
			demotedReasoningBlocks,
		});

		it("recovers a repeatedly refused thinking-only turn with one lower-effort call, preserving results and restoring effort", async () => {
			const model = bundled("anthropic/claude-opus-5-5");
			const schema = type({});
			const executed: string[] = [];
			const tool: AgentTool<typeof schema> = {
				name: "measure",
				label: "Measure",
				description: "Measure the current state",
				parameters: schema,
				async execute(id) {
					executed.push(id);
					return { content: [{ type: "text", text: `measured ${id}` }], details: {} };
				},
			};
			const run = h.fallback({
				model,
				chains: [],
				settings: { "retry.maxRetries": 3 },
				session: { thinkingLevel: Effort.Medium, toolRegistry: registryOf([tool]) },
				agent: { state: { tools: [tool], thinkingLevel: Effort.Medium } },
				respond: (_, { attempt }) => {
					if (attempt === 1 || attempt === 2) return reasoningRefusal(undefined);
					if (attempt === 0 || attempt === 3)
						return { content: [{ type: "toolCall", id: `m${attempt}`, name: "measure", arguments: {} }] };
					return { content: ["Finished"] };
				},
			});
			const send = run.agent.streamFn;
			const efforts: (Effort | undefined)[] = [];
			run.agent.streamFn = (target, context, opts) => {
				efforts.push(opts?.reasoning);
				return send(target, context, opts);
			};
			await turn(run.session, "Measure the state");
			expect(efforts).toEqual([
				Effort.Medium,
				Effort.Medium,
				Effort.Medium,
				model.thinking!.efforts[0],
				Effort.Medium,
			]);
			expect(executed).toEqual(["m0", "m3"]);
			expect(run.contexts[3].messages.find(m => m.role === "toolResult")).toMatchObject({
				toolCallId: "m0",
				content: [{ type: "text", text: "measured m0" }],
			});
			expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: "Finished" }]);
		});

		it.each([
			{ effort: Effort.Medium, attempts: 3 },
			{ effort: Effort.Low, attempts: 2 },
		])(
			"stops a repeated refusal at $effort without looping or retrying an equivalent wire effort",
			async ({ effort, attempts }) => {
				const run = h.fallback({
					model: "anthropic/claude-opus-5-5",
					chains: [],
					settings: { "retry.maxRetries": 5 },
					session: { thinkingLevel: effort },
					agent: { state: { thinkingLevel: effort } },
					respond: () => reasoningRefusal(undefined),
				});
				await turn(run.session);
				expect(run.requested).toHaveLength(attempts);
				expect(run.events("auto_retry_end").at(-1)?.success).toBe(false);
			},
		);

		it.each([
			{
				name: "retries once on the same model without the reasoning, before the fallback chain, and keeps it out",
				refusals: [2],
				prompts: 2,
				requests: [`${SONNET} omit=false`, `${SONNET} omit=true`, `${SONNET} omit=true`],
				answer: "Claude answer",
			},
			{
				name: "resamples a mid-stream refusal that carried no reasoning once, then walks the fallback chain",
				refusals: [undefined, undefined],
				prompts: 1,
				requests: [`${SONNET} omit=false`, `${SONNET} omit=false`, `${MINI} omit=false`],
				answer: "GPT answer",
			},
			{
				name: "walks the fallback chain when the refusal outlives the strip",
				refusals: [2, 2],
				prompts: 1,
				requests: [`${SONNET} omit=false`, `${SONNET} omit=true`, `${MINI} omit=false`],
				answer: "GPT answer",
			},
		])("$name", async ({ refusals, prompts, requests, answer }) => {
			const omits: string[] = [];
			const run: FallbackRun = h.fallback({
				chains: [MINI],
				settings: { "retry.maxRetries": 1 },
				respond: (model, { attempt }) => {
					omits.push(`${sel(model)} omit=${run.session.omitsDemotedReasoning(model)}`);
					if (sel(model) === MINI) return { content: ["GPT answer"] };
					return attempt < refusals.length ? reasoningRefusal(refusals[attempt]) : { content: ["Claude answer"] };
				},
			});

			for (let index = 0; index < prompts; index++) await turn(run.session, `Prompt ${index}`);

			expect(omits).toEqual([...requests]);
			expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: answer }]);
		});

		it("recovers a gateway Claude id the catalog does not recognize, and only for that model (#21172)", async () => {
			// A gateway alias for Claude the taxonomy cannot place: no catalog identity, same classifier.
			const gatewayClaude = buildModel({
				id: "corp-frontier-large",
				name: "Claude Opus 5.5",
				api: "anthropic-messages",
				provider: "corp-gateway",
				baseUrl: "http://localhost:4000",
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				maxTokens: 8192,
				contextWindow: 200_000,
				reasoning: true,
			});
			vi.spyOn(h.registry, "getApiKey").mockResolvedValue("sk-test");
			const omits: string[] = [];
			const run: FallbackRun = h.fallback({
				model: gatewayClaude,
				respond: (model, { attempt }) => {
					omits.push(`${sel(model)} omit=${run.session.omitsDemotedReasoning(model)}`);
					return attempt === 0 ? reasoningRefusal(1) : { content: ["Claude answer"] };
				},
			});
			const gateway = sel(gatewayClaude);

			await turn(run.session, "Prompt");
			await turn(run.session, "Next prompt");

			expect(omits).toEqual([`${gateway} omit=false`, `${gateway} omit=true`, `${gateway} omit=true`]);
			expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: "Claude answer" }]);
			// A model that neither refused nor runs the classifier keeps getting the reasoning.
			expect(run.session.omitsDemotedReasoning(bundled(MINI))).toBe(false);
		});

		it("keeps the reasoning out after a restart of a session that recorded the refusal", async () => {
			const dir = path.join(h.tempDir.path(), "omit-restart");
			const omits: string[] = [];
			const first: FallbackRun = h.fallback({
				chains: [MINI],
				settings: { "retry.maxRetries": 1 },
				respond: (model, { attempt }) => {
					omits.push(`${sel(model)} omit=${first.session.omitsDemotedReasoning(model)}`);
					return attempt === 0 ? reasoningRefusal(2) : { content: ["Claude answer"] };
				},
				session: { sessionManager: SessionManager.create(dir, dir) },
			});
			await turn(first.session, "Prompt before restart");
			await first.sessionManager.flush();

			// A new process: fresh recovery state over the same transcript.
			const resumed = await SessionManager.open(first.sessionManager.getSessionFile()!, dir);
			const second: FallbackRun = h.fallback({
				chains: [MINI],
				respond: model => {
					omits.push(`${sel(model)} omit=${second.session.omitsDemotedReasoning(model)}`);
					return { content: ["Claude answer"] };
				},
				session: { sessionManager: resumed },
			});
			await turn(second.session, "Prompt after restart");

			expect(omits).toEqual([`${SONNET} omit=false`, `${SONNET} omit=true`, `${SONNET} omit=true`]);
		});
	});

	describe("compaction while a retry fallback stands in for the primary", () => {
		// An OpenAI remote compaction is an encrypted payload only OpenAI replays; a Claude primary the
		// session returns to would skip it and re-read everything behind it.
		const CODEX_PRIMARY = "openai-codex/gpt-6-astra";
		const fallbackRun = (primary: string, settings: Record<string, unknown>) => {
			vi.spyOn(h.registry, "getAvailable").mockReturnValue([
				bundled(SONNET),
				bundled(CODEX_PRIMARY),
				bundled(CODEX_SOL),
			]);
			const compact = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "summary",
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
			}));
			const run = h.fallback({
				model: primary,
				chains: [CODEX_SOL],
				settings: { "compaction.keepRecentTokens": 1, ...settings },
				respond: { [primary]: [OVERLOADED_THROW] },
			});
			return { ...run, compact };
		};
		const compactionMethods = (run: FallbackRun) =>
			run.sessionManager.getBranch().flatMap(entry => (entry.type === "compaction" ? [entry.method] : []));

		it.each([
			{
				name: "skips OpenAI remote compaction for a Claude primary",
				primary: SONNET,
				mode: undefined,
				method: "soft",
			},
			{
				name: "keeps it for a primary on the same provider",
				primary: CODEX_PRIMARY,
				mode: undefined,
				method: "remote",
			},
			{ name: "keeps an explicit /compact remote", primary: SONNET, mode: "remote" as const, method: "remote" },
		])("$name", async ({ primary, mode, method }) => {
			const run = fallbackRun(primary, { "compaction.methodOrder": ["remote", "soft"] });
			await turn(run.session, "First prompt");
			await turn(run.session, "Second prompt");
			expect(sel(run.session.model!)).toBe(CODEX_SOL);

			await run.session.compact(undefined, mode ? { mode } : undefined);

			expect(run.compact).toHaveBeenCalledTimes(1);
			expect(compactionMethods(run)).toEqual([method]);
		});

		it.each([
			{ name: "summarizes in place when remote is the only method", order: ["remote"], methods: ["soft"] },
			{ name: "keeps automatic compaction off when no method is configured", order: [], methods: [] },
		])("at the threshold, $name", async ({ order, methods }) => {
			const run = fallbackRun(SONNET, {
				"compaction.enabled": true,
				"compaction.methodOrder": order,
				"compaction.thresholdPercent": -1,
				"compaction.thresholdTokens": 50,
				"compaction.asyncEnabled": false,
				"compaction.autoContinue": false,
			});
			await turn(run.session, `First prompt ${BIG_TEXT}`);
			await turn(run.session, "Second prompt");
			expect(sel(run.session.model!)).toBe(CODEX_SOL);

			expect([...new Set(compactionMethods(run))]).toEqual([...methods]);
		});
	});

	it.each(
		[
			// Fable → Opus 4.8 and Opus 5.5 → Opus 5 are catalog-permitted fallback-credit target pairs.
			{
				primaryId: "claude-fable-5",
				fallbackId: "claude-opus-4-8",
				swapRebuildsPrompt: false,
				nonTargetFirst: false,
			},
			{
				primaryId: "claude-fable-5",
				fallbackId: "claude-opus-4-8",
				swapRebuildsPrompt: true,
				nonTargetFirst: false,
			},
			{
				primaryId: "claude-opus-5-5",
				fallbackId: "claude-opus-5",
				swapRebuildsPrompt: false,
				nonTargetFirst: false,
			},
			// A refusal may move to another Claude model, but a chain entry the credit cannot
			// target (Opus 5.5 for Fable) must not take the hop ahead of one it can and forfeit the credit.
			{
				primaryId: "claude-fable-5",
				fallbackId: "claude-opus-4-8",
				swapRebuildsPrompt: false,
				nonTargetFirst: true,
			},
		].flatMap(scenario =>
			(["default", "after-success"] as const).map(revertPolicy => ({ ...scenario, revertPolicy })),
		),
	)(
		"redeems Anthropic fallback credit across a same-provider refusal fallback with signed thinking unless the swap rebuilt the prompt (%o)",
		async ({ primaryId, fallbackId, swapRebuildsPrompt, nonTargetFirst, revertPolicy }) => {
			const primary = `anthropic/${primaryId}`;
			const fallback = `anthropic/${fallbackId}`;
			const anthropicMock = createMockModel({ provider: "anthropic", id: primaryId });
			const script: MockResponse[] = [
				{
					content: [
						{ type: "thinking", thinking: "Signed Sonnet reasoning.", thinkingSignature: "sonnet-signature" },
						"Seeded turn",
					],
				},
				cyberRefusal("Classifier declined this turn.", {
					content: [
						{
							type: "thinking",
							thinking: "Fable thinking before refusal.",
							thinkingSignature: "sig_fable_opaque_signature_12345",
						},
					],
					stopDetails: {
						type: "refusal",
						category: "cyber",
						explanation: "Classifier declined this turn.",
						fallback_credit_token: "fct_signed_test",
						fallback_has_prefill_claim: true,
					},
					fallbackCreditHandle: {
						token: "fct_signed_test",
						prefillClaim: true,
						params: {
							model: primaryId,
							messages: [{ role: "user", content: "Test prompt" }],
							max_tokens: 1024,
							stream: true,
						},
						betas: ["fallback-credit-2026-06-01"],
						expiresAt: Date.now() + 60000,
					},
				}),
				{ content: ["Recovered on Opus with credit"] },
			];
			let redemption: AnthropicFallbackCreditHandle | undefined;
			const run: FallbackRun = h.fallback({
				model: primary,
				chains: [...(nonTargetFirst ? ["anthropic/claude-opus-5-5"] : []), fallback],
				settings: {
					"retry.maxRetries": 1,
					"retry.fallbackRevertPolicy": "cooldown-expiry",
					"retry.refusalFallbackRevertPolicy": revertPolicy,
				},
				respond: (model, { context }) => {
					if (run.requested.length === 3) redemption = run.session.consumeActiveFallbackCreditRedemption(model);
					anthropicMock.push(script[run.requested.length - 1]);
					return anthropicMock.stream(model, context);
				},
			});
			run.session.subscribe(event => {
				// The frozen body carries the refused request's system prompt; a swap that
				// rebuilt it must not replay the stale body.
				if (event.type === "retry_fallback_applied" && swapRebuildsPrompt) {
					run.agent.setSystemPrompt(["Rebuilt for the fallback model"]);
				}
			});

			await turn(run.session, "Seed signed thinking");
			restampLastAssistant(run.agent, bundled(primary));
			await turn(run.session, "Recover from classifier refusal with signed thinking");

			expect(run.requested).toEqual([primary, primary, fallback]);
			expect(run.events("retry_fallback_applied").map(event => event.to)).toEqual([fallback]);
			expect(sel(run.session.model!)).toBe(revertPolicy === "after-success" ? primary : fallback);
			expect(redemption).toEqual(
				swapRebuildsPrompt ? undefined : expect.objectContaining({ token: "fct_signed_test" }),
			);
			expect(run.session.consumeActiveFallbackCreditRedemption(bundled(fallback))).toBeUndefined();
			expect(run.session.consumeActiveFallbackCreditRedemption()).toBeUndefined();
		},
	);
	it.each([0, 2])("bounds cyclic content-block fallbacks with a retry budget of %s", async maxRetries => {
		const primaryModel = getBundledModel("openai-codex", "gpt-5.6-sol")!;
		const fallbackModel = getBundledModel("openai", "gpt-4o-mini")!;
		const primary = `${primaryModel.provider}/${primaryModel.id}`;
		const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
		const requestedModels: string[] = [];
		const mock = createMockModel({
			handler: () => ({ stopReason: "error", errorMessage: "Policy denied (code=cyber_policy)" }),
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(`${model.provider}/${model.id}`);
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.maxRetries": maxRetries,
			"retry.fallbackChains": { [primary]: [fallback], [fallback]: [primary] },
			"retry.refusalFallbackRevertPolicy": "after-success",
		});
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		const { retryEndEvents } = trackRetryEvents(session);

		await session.prompt("Handle a persistent policy rejection");
		await session.waitForIdle();

		// The walk never revisits a failed request shape, even with retry budget left.
		expect(requestedModels).toEqual([primary, fallback]);
		expect(retryEndEvents).toMatchObject([{ success: false, attempt: 1 }]);
		expect(session.getLastAssistantMessage()?.stopReason).toBe("error");
	});

	it.each(["sensitive", "cyber-policy"] as const)(
		"restores the primary before a %s fallback's tool-result continuation",
		async failureType => {
			const primaryModel =
				failureType === "sensitive"
					? getBundledModel("anthropic", "claude-sonnet-4-5")!
					: getBundledModel("openai-codex", "gpt-5.6-sol")!;
			const fallbackModel = getBundledModel("openai", "gpt-4o-mini")!;
			const primary = `${primaryModel.provider}/${primaryModel.id}`;
			const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
			const requestedModels: string[] = [];
			let executions = 0;
			const parameters = type({});
			const tool: AgentTool<typeof parameters> = {
				name: "inspect",
				label: "Inspect",
				description: "Inspect the local fixture",
				parameters,
				async execute() {
					executions++;
					return { content: [{ type: "text", text: "Inspection complete" }], details: {} };
				},
			};
			const mock = createMockModel({
				responses: [
					failureType === "sensitive"
						? { stopReason: "error", stopDetails: { type: "sensitive" }, errorMessage: "Content rejected" }
						: {
								stopReason: "error",
								errorMessage:
									"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)",
							},
					{ content: [{ type: "toolCall", id: "inspect-1", name: "inspect", arguments: {} }] },
					{ content: ["Completed using the inspection result"] },
					{ content: ["Next request also uses the primary"] },
				],
			});
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [tool], messages: [] },
				streamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					return mock.stream(model, context, options);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.fallbackChains": { [primary]: [fallback] },
				"retry.refusalFallbackRevertPolicy": "after-success",
			});
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.inMemory(),
				settings,
				modelRegistry,
				toolRegistry: new Map([[tool.name, tool]]),
			});

			await session.prompt("Inspect the fixture");
			await session.waitForIdle();

			expect(requestedModels).toEqual([primary, fallback, primary]);
			expect(executions).toBe(1);
			expect(mock.calls[2].context.messages).toContainEqual(
				expect.objectContaining({ role: "toolResult", toolCallId: "inspect-1" }),
			);
			expect(session.servingModel).toMatchObject({ modelIdentity: primary, isFallback: false });
			await session.prompt("Continue");
			await session.waitForIdle();
			expect(requestedModels).toEqual([primary, fallback, primary, primary]);
		},
	);

	it.each(["fallback", "primary"] as const)("commits a refitted %s model through refusal recovery", async refitted => {
		const primary = "openai-codex/gpt-5.6-terra";
		const fallback = "openai-codex/gpt-5.6-sol";
		modelRegistry = new ModelRegistry(authStorage, tempDir.join(`refitted-${refitted}-models.yml`), {
			settings: Settings.isolated({
				"compaction.modelThresholds": { [refitted === "primary" ? primary : fallback]: 400_000 },
			}),
		});
		const primaryModel = modelRegistry.find("openai-codex", "gpt-5.6-terra")!;
		const fallbackModel = modelRegistry.find("openai-codex", "gpt-5.6-sol")!;
		const settings = Settings.isolated({
			extendedContext: false,
			"compaction.enabled": false,
			"compaction.modelThresholdsEnabled": false,
			"retry.maxRetries": 0,
			"retry.fallbackChains": { [primary]: [`${fallback}:low`] },
			"retry.refusalFallbackRevertPolicy": "after-success",
			"edit.modelVariants": { [primaryModel.id]: "hashline", [fallbackModel.id]: "replace" },
		});
		settings.setModelRole("default", `${primary}:high`);
		const manager = SessionManager.create(tempDir.path(), tempDir.join(`refitted-${refitted}-sessions`));
		manager.appendModelChange(`${primary}:high`);
		manager.appendThinkingLevelChange(Effort.High, Effort.High);
		await Bun.write(tempDir.join("refitted-read.txt"), "refitted-context-fixture\n");
		const created = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			authStorage,
			modelRegistry,
			model: primaryModel,
			thinkingLevel: Effort.High,
			sessionManager: manager,
			settings,
			disableExtensionDiscovery: true,
			skills: [],
			rules: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			enableIrc: false,
			skipPythonPreflight: true,
			toolNames: ["read", "edit"],
			restrictToolNames: false,
			bindProcessState: false,
			cacheWarming: "off",
		});
		session = created.session;
		const activeSession = session;
		const responses: MockResponse[] = [
			{ stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Classifier declined" },
			{
				content: [
					{
						type: "toolCall",
						id: "refitted-read",
						name: "read",
						arguments: { path: "refitted-read.txt", i: "Reading refit fixture" },
					},
				],
			},
			{ content: ["The primary continued with the read result"] },
		];
		const requests: {
			model: string;
			contextWindow: number | null;
			thinkingLevel: string | undefined;
			recordedModel: string | undefined;
			recordedThinkingLevel: string | null | undefined;
			editSchema: string | undefined;
			systemPrompt: string[];
		}[] = [];
		let readSucceeded = false;
		activeSession.agent.streamFn = (model, context, options) => {
			const recorded = manager.getEntries().findLast(entry => entry.type === "model_change");
			// Resume context intentionally excludes temporary fallback thinking; inspect the persisted change.
			const recordedThinking = manager.getEntries().findLast(entry => entry.type === "thinking_level_change");
			requests.push({
				model: model.id,
				contextWindow: model.contextWindow,
				thinkingLevel: activeSession.configuredThinkingLevel(),
				recordedModel: recorded
					? parseModelPattern(recorded.model, [primaryModel, fallbackModel]).model?.id
					: undefined,
				recordedThinkingLevel: recordedThinking?.configured ?? recordedThinking?.thinkingLevel,
				editSchema: JSON.stringify(context.tools?.find(tool => tool.name === "edit")?.parameters),
				systemPrompt: context.systemPrompt ?? [],
			});
			readSucceeded ||= context.messages.some(
				message =>
					message.role === "toolResult" &&
					message.toolName === "read" &&
					!message.isError &&
					message.content.some(block => block.type === "text" && block.text.includes("refitted-context-fixture")),
			);
			const response = responses.shift();
			if (!response) throw new Error(`Unexpected refitted model request: ${model.provider}/${model.id}`);
			return createMockModel({ provider: model.provider, id: model.id, responses: [response] }).stream(
				model,
				context,
				options,
			);
		};

		await activeSession.prompt("Read the fixture and continue after the refusal");
		await activeSession.waitForIdle();

		const expectedModels = [primaryModel.id, fallbackModel.id, primaryModel.id];
		const expectedThinking = [Effort.High, Effort.Low, Effort.High];
		expect(requests.map(request => request.model)).toEqual(expectedModels);
		expect(requests.map(request => request.recordedModel)).toEqual(expectedModels);
		expect(requests.map(request => request.thinkingLevel)).toEqual(expectedThinking);
		expect(requests.map(request => request.recordedThinkingLevel)).toEqual(expectedThinking);
		expect(requests.map(request => request.contextWindow)).toEqual([
			modelRegistry.contextWindowTiers(primaryModel)!.standard,
			modelRegistry.contextWindowTiers(fallbackModel)!.standard,
			modelRegistry.contextWindowTiers(primaryModel)!.standard,
		]);
		expect(requests[1].editSchema).not.toBe(requests[0].editSchema);
		expect(requests[2].editSchema).toBe(requests[0].editSchema);
		expect(requests[1].systemPrompt).not.toEqual(requests[0].systemPrompt);
		expect(requests[2].systemPrompt).toEqual(requests[0].systemPrompt);
		expect(readSucceeded).toBe(true);
	});

	it.each([
		["mechanical", 1],
		["none", 0],
	] as const)(
		"keeps a failed pause_turn resample on the refusal fallback with %s detection",
		async (mode, maxRetries) => {
			const { session, requested, contexts, events } = h.fallback({
				chains: [HAIKU],
				settings: {
					"retry.maxRetries": maxRetries,
					"retry.refusalFallbackRevertPolicy": "after-success",
					"features.unexpectedStopDetection": mode,
				},
				respond: {
					[SONNET]: [cyberRefusal()],
					[HAIKU]: [{ content: ["Still working"], stopDetails: { type: "pause_turn" } }, OVERLOADED_THROW],
				},
			});

			await turn(session, "Finish the request");
			expect(h.registry.isSelectorSuppressed(SONNET)).toBe(false);
			expect(h.registry.isSelectorSuppressed(HAIKU)).toBe(true);
			if (maxRetries === 0) {
				expect(requested).toEqual([SONNET, HAIKU, HAIKU]);
				expect(lastAssistant(session).stopReason).toBe("error");
				expect(sel(session.model!)).toBe(HAIKU);
				expect(session.servingModel).toEqual(servedBy(HAIKU, true));
				await turn(session, "Resume the unfinished request");
			} else {
				expect(contexts.at(-1)?.messages.at(-1)).toMatchObject({
					role: "assistant",
					content: [{ type: "text", text: "Still working" }],
				});
			}

			expect(requested).toEqual([SONNET, HAIKU, HAIKU, HAIKU]);
			expect(events("retry_fallback_succeeded").map(event => event.model)).toEqual([HAIKU]);
			expect(sel(session.model!)).toBe(SONNET);
		},
	);

	it("keeps a truncated refusal fallback active until it completes a response", async () => {
		const { session, requested } = h.fallback({
			chains: [HAIKU],
			settings: { "retry.refusalFallbackRevertPolicy": "after-success" },
			respond: {
				[SONNET]: [cyberRefusal()],
				[HAIKU]: [{ content: ["Partial answer"], stopReason: "length" }],
			},
		});

		await turn(session, "Start the answer");
		expect(sel(session.model!)).toBe(HAIKU);
		await turn(session, "Finish the answer");
		expect(requested).toEqual([SONNET, HAIKU, HAIKU]);
		expect(sel(session.model!)).toBe(SONNET);
	});

	it("does not restore after an aborted refusal fallback response", async () => {
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const fallbackModel = getBundledModel("openai", "gpt-4o-mini")!;
		const primary = `${primaryModel.provider}/${primaryModel.id}`;
		const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
		const requestedModels: string[] = [];
		const mock = createMockModel({
			responses: [
				{ stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Classifier declined" },
				{ content: ["Interrupted partial output"], stopReason: "aborted", errorMessage: "Cancelled by user" },
				{ content: ["Completed the interrupted request"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(`${model.provider}/${model.id}`);
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.fallbackChains": { [primary]: [fallback] },
			"retry.refusalFallbackRevertPolicy": "after-success",
		});
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });

		await session.prompt("Start the request");
		await session.waitForIdle();
		expect(requestedModels).toEqual([primary, fallback]);
		expect(session.model?.id).toBe(fallbackModel.id);
		await session.prompt("Complete the interrupted request");
		await session.waitForIdle();
		expect(requestedModels).toEqual([primary, fallback, fallback]);
		expect(session.model?.id).toBe(primaryModel.id);
	});

	it.each([false, true])(
		"uses reloaded model ownership for an unfinished refusal fallback (keepModel: %s)",
		async keepModel => {
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const fallbackModel = getBundledModel("openai", "gpt-4o-mini")!;
			const primary = `${primaryModel.provider}/${primaryModel.id}`;
			const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
			const requestedModels: string[] = [];
			const responses: MockResponse[] = [
				{ stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Classifier declined" },
				{ content: [], stopReason: "aborted", errorMessage: "Cancelled" },
				{ content: ["Reply after reloading the active transcript"] },
			];
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					const response = responses.shift();
					if (!response) throw new Error("Unexpected model request after transcript reload");
					return createMockModel({ provider: model.provider, id: model.id, responses: [response] }).stream(
						model,
						context,
						options,
					);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.maxRetries": 1,
				"retry.fallbackChains": { [primary]: [fallback] },
				"retry.refusalFallbackRevertPolicy": "after-success",
			});
			settings.setModelRole("default", primary);
			const manager = SessionManager.create(tempDir.path(), tempDir.join(`refusal-reload-${keepModel}`));
			manager.appendModelChange(primary);
			session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
			const succeeded: Array<Extract<AgentSessionEvent, { type: "retry_fallback_succeeded" }>> = [];
			session.subscribe(event => {
				if (event.type === "retry_fallback_succeeded") succeeded.push(event);
			});

			await session.prompt("Leave an unfinished refusal fallback");
			await session.waitForIdle();
			await session.flushToDisk();
			const sessionFile = session.sessionFile;
			if (!sessionFile) throw new Error("Expected persisted active transcript");
			if (keepModel) {
				expect(await session.switchSession(sessionFile, { keepModel: true })).toBe(true);
			} else {
				await session.reload();
			}
			expect(session.model?.id).toBe(keepModel ? fallbackModel.id : primaryModel.id);

			await session.prompt("Continue after transcript reload");
			await session.waitForIdle();
			expect(requestedModels).toEqual([primary, fallback, keepModel ? fallback : primary]);
			expect(
				succeeded.map(event => parseModelPattern(event.model, [primaryModel, fallbackModel]).model?.id),
			).toEqual(keepModel ? [fallbackModel.id] : []);
			expect(session.servingModel).toMatchObject({
				modelIdentity: keepModel ? fallback : primary,
				isFallback: keepModel,
			});
			expect(session.model?.id).toBe(primaryModel.id);
		},
	);

	it.each([false, true])(
		"restores the primary on cold resume after /new (starts on fallback: %s)",
		async startsOnFallback => {
			const primaryModel = getBundledModel("openai-codex", "gpt-5.6-sol")!;
			const fallbackModel = getBundledModel("openai", "gpt-4o-mini")!;
			const primary = `${primaryModel.provider}/${primaryModel.id}`;
			const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
			const requestedModels: string[] = [];
			const responses: MockResponse[] = [
				...(startsOnFallback ? [{ content: ["Completed work in the previous conversation"] }] : []),
				{ stopReason: "error", errorMessage: "Content flagged (code=cyber_policy)" },
				...(startsOnFallback ? [{ content: [], stopReason: "aborted" as const, errorMessage: "Cancelled" }] : []),
				{ content: ["Recovered using the fallback"] },
				{ content: ["Continued after restarting"] },
			];
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					const response = responses.shift();
					if (!response) throw new Error("Unexpected request after refusal recovery");
					return createMockModel({ provider: model.provider, id: model.id, responses: [response] }).stream(
						model,
						context,
						options,
					);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.fallbackChains": { [primary]: [fallback] },
				"retry.refusalFallbackRevertPolicy": "after-success",
			});
			settings.setModelRole("default", primary);
			const manager = SessionManager.create(tempDir.path(), tempDir.join("new-session-refusal"));
			manager.appendModelChange(primary);
			session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });

			if (startsOnFallback) {
				await session.prompt("Finish an earlier conversation");
				await session.waitForIdle();
				await session.prompt("Leave an unfinished refusal fallback");
				await session.waitForIdle();
				expect(session.model?.id).toBe(fallbackModel.id);
				expect(session.servingModel).toMatchObject({ modelIdentity: primary, isFallback: false });
			}

			await session.newSession();
			if (startsOnFallback) {
				expect(session.servingModel).toMatchObject({ modelIdentity: fallback, isFallback: true });
			}
			await session.prompt("Recover this new conversation");
			await session.waitForIdle();
			const beforeResume = startsOnFallback ? [primary, primary, fallback, fallback] : [primary, fallback];
			expect(requestedModels).toEqual(beforeResume);
			expect(session.model?.id).toBe(primaryModel.id);
			if (startsOnFallback) {
				expect(session.servingModel).toMatchObject({ modelIdentity: fallback, isFallback: true });
			}
			await session.flushToDisk();
			const sessionFile = session.sessionFile!;
			await session.dispose();
			session = undefined;

			const resumedManager = await SessionManager.open(sessionFile, tempDir.join("resumed-refusal"));
			if (startsOnFallback) {
				expect(resumedManager.getEntries()).toContainEqual(
					expect.objectContaining({
						type: "model_change",
						model: fallback,
						role: "fallback",
						resolvedModelIsFallback: true,
					}),
				);
			}
			const resumed = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				sessionManager: resumedManager,
				settings,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				skipPythonPreflight: true,
				toolNames: [],
				restrictToolNames: true,
			});
			session = resumed.session;
			session.agent.streamFn = agent.streamFn;
			expect(session.model?.id).toBe(primaryModel.id);
			await session.prompt("Continue after restarting");
			await session.waitForIdle();
			expect(requestedModels).toEqual([...beforeResume, primary]);
		},
	);

	it.each([
		[Effort.High, undefined],
		[AUTO_THINKING, undefined],
		[Effort.High, Effort.Medium],
	] as const)(
		"cold-resumes the primary's %s thinking across an unfinished /new fallback (manual override: %s)",
		async (originalThinking, manualOverride) => {
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const fallbackModel = getBundledModel("anthropic", "claude-opus-4-8")!;
			const primary = `${primaryModel.provider}/${primaryModel.id}`;
			const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
			const requestedModels: string[] = [];
			const responses: MockResponse[] = [
				{ stopReason: "error", stopDetails: { type: "sensitive" }, errorMessage: "Content rejected" },
				{ content: ["Interrupted fallback"], stopReason: "aborted", errorMessage: "Cancelled" },
				{ content: ["Still unfinished in the new conversation"], stopReason: "aborted", errorMessage: "Cancelled" },
				{ content: ["Continued after restarting"] },
			];
			if (originalThinking === AUTO_THINKING) {
				vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.High);
			}
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					const response = responses.shift();
					if (!response) throw new Error("Unexpected request after refusal recovery");
					return createMockModel({ provider: model.provider, id: model.id, responses: [response] }).stream(
						model,
						context,
						options,
					);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.fallbackChains": { [primary]: [`${fallback}:low`] },
				"retry.refusalFallbackRevertPolicy": "after-success",
			});
			settings.setModelRole("default", `${primary}:${originalThinking}`);
			const manager = SessionManager.create(tempDir.path(), tempDir.join("new-session-refusal-thinking"));
			manager.appendModelChange(`${primary}:${originalThinking}`);
			session = new AgentSession({ agent, sessionManager: manager, settings, modelRegistry });
			session.setThinkingLevel(originalThinking);
			await session.prompt("Leave an unfinished refusal fallback");
			await session.waitForIdle();
			expect(session.model?.id).toBe(fallbackModel.id);
			if (manualOverride !== undefined) session.setThinkingLevel(manualOverride);
			await session.newSession();
			// Persisting the primary's effort must not prematurely change the live fallback.
			expect(session.configuredThinkingLevel()).toBe(manualOverride ?? Effort.Low);
			await session.prompt("Continue the unfinished fallback");
			await session.waitForIdle();
			await session.flushToDisk();
			const sessionFile = session.sessionFile!;
			await session.dispose();
			session = undefined;

			const resumedManager = await SessionManager.open(sessionFile, tempDir.join("resumed-refusal-thinking"));
			const resumed = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				sessionManager: resumedManager,
				settings,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				skipPythonPreflight: true,
				toolNames: [],
				restrictToolNames: true,
			});
			session = resumed.session;
			session.agent.streamFn = agent.streamFn;
			expect(session.model?.id).toBe(primaryModel.id);
			expect(session.configuredThinkingLevel()).toBe(manualOverride ?? originalThinking);
			await session.prompt("Continue after restarting");
			await session.waitForIdle();
			expect(requestedModels).toEqual([primary, fallback, fallback, primary]);
		},
	);

	it.each([true, false])(
		"replaces refusal fallback ownership only after a session switch commits (committed: %s)",
		async committed => {
			const primaryModel = getBundledModel("openai-codex", "gpt-5.6-sol")!;
			const fallbackModel = getBundledModel("openai", "gpt-4o-mini")!;
			const selectedModel = getBundledModel("openai", "gpt-4o")!;
			const primary = `${primaryModel.provider}/${primaryModel.id}`;
			const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
			const selected = `${selectedModel.provider}/${selectedModel.id}`;
			const requestedModels: string[] = [];
			const mock = createMockModel({
				responses: [
					{ stopReason: "error", errorMessage: "Content flagged (code=cyber_policy)" },
					{ content: ["Interrupted fallback"], stopReason: "aborted", errorMessage: "Cancelled" },
					{ content: ["Completed in the selected conversation"] },
					{ content: ["Continued in the selected conversation"] },
				],
			});
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					return mock.stream(model, context, options);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.fallbackChains": { [primary]: [fallback] },
				"retry.refusalFallbackRevertPolicy": "after-success",
			});
			session = new AgentSession({
				agent,
				sessionManager: SessionManager.create(tempDir.path(), tempDir.join(`refusal-switch-source-${committed}`)),
				settings,
				modelRegistry,
			});
			await session.prompt("Leave an unfinished refusal fallback");
			await session.waitForIdle();
			expect(session.model?.id).toBe(fallbackModel.id);

			if (!committed) await fs.mkdir(tempDir.join("rejected-cwd"), { recursive: true });
			const target = SessionManager.create(
				committed ? tempDir.path() : tempDir.join("rejected-cwd"),
				tempDir.join(`refusal-switch-target-${committed}`),
			);
			target.appendModelChange(selected);
			target.appendMessage({ role: "user", content: "Target conversation", timestamp: Date.now() });
			await target.ensureOnDisk();
			await target.flush();
			await target.close();
			expect(
				await session.switchSession(target.getSessionFile()!, {
					model: selectedModel,
					onCwdChange: async () => false,
				}),
			).toBe(committed);
			await session.prompt("Complete the selected conversation");
			await session.waitForIdle();
			expect(session.model?.id).toBe(committed ? selectedModel.id : primaryModel.id);
			await session.prompt("Continue with the selected model");
			await session.waitForIdle();
			expect(requestedModels).toEqual(
				committed ? [primary, fallback, selected, selected] : [primary, fallback, fallback, primary],
			);
		},
	);

	it("does not overwrite a manual model switch while refusal restoration resolves credentials", async () => {
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const fallbackModel = getBundledModel("openai", "gpt-4o-mini")!;
		const selectedModel = getBundledModel("openai", "gpt-4o")!;
		const primary = `${primaryModel.provider}/${primaryModel.id}`;
		const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
		const selected = `${selectedModel.provider}/${selectedModel.id}`;
		const requestedModels: string[] = [];
		let fallbackResponded = false;
		const mock = createMockModel({
			responses: [
				{ stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Classifier declined" },
				{ content: ["Recovered"] },
				{ content: ["Manually selected model"] },
			],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(`${model.provider}/${model.id}`);
				if (model.id === fallbackModel.id) fallbackResponded = true;
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.fallbackChains": { [primary]: [fallback] },
			"retry.refusalFallbackRevertPolicy": "after-success",
		});
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		const getApiKey = modelRegistry.getApiKey.bind(modelRegistry);
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
			if (model.id === primaryModel.id && fallbackResponded) {
				fallbackResponded = false;
				await session!.setModel(selectedModel);
			}
			return getApiKey(model, sessionId, options);
		});

		await session.prompt("Recover this request");
		await session.waitForIdle();
		expect(session.model?.id).toBe(selectedModel.id);
		await session.prompt("Use the model I selected");
		await session.waitForIdle();
		expect(requestedModels).toEqual([primary, fallback, selected]);
	});

	it.each([
		["application", "different model"],
		["application", "same model"],
		["restoration", "different model"],
		["restoration", "same model"],
	] as const)(
		"preserves explicit %s reconciliation selections of the %s, including on reload",
		async (phase, selection) => {
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const fallbackModel = getBundledModel("openai", "gpt-5")!;
			const primary = `${primaryModel.provider}/${primaryModel.id}`;
			const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
			const requestedModels: string[] = [];
			const mock = createMockModel({
				responses: [
					{ stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Classifier declined" },
					{ content: ["Recovered"] },
					{ content: ["Explicitly selected model"] },
				],
			});
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					return mock.stream(model, context, options);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.fallbackChains": { [primary]: [fallback] },
				"retry.refusalFallbackRevertPolicy": "after-success",
			});
			const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
			const activeSession = new AgentSession({
				agent,
				sessionManager,
				settings,
				modelRegistry,
				thinkingLevel: Effort.High,
			});
			session = activeSession;
			// Model choices must be durable even if application stops before a successful reply.
			await sessionManager.ensureOnDisk();
			const reconciliationStarted = Promise.withResolvers<void>();
			const releaseReconciliation = Promise.withResolvers<void>();
			let pauseReconciliation = true;
			const reconcileThinkTool = SessionTools.prototype.reconcileThinkTool;
			vi.spyOn(SessionTools.prototype, "reconcileThinkTool").mockImplementation(async function (this: SessionTools) {
				if (
					pauseReconciliation &&
					requestedModels.at(-1) === (phase === "application" ? primary : fallback) &&
					activeSession.model?.id === (phase === "application" ? fallbackModel.id : primaryModel.id)
				) {
					pauseReconciliation = false;
					reconciliationStarted.resolve();
					await releaseReconciliation.promise;
				}
				return reconcileThinkTool.call(this);
			});

			const prompt = activeSession.prompt("Recover this request");
			let selectedModel: Model;
			try {
				await reconciliationStarted.promise;
				selectedModel =
					selection === "same model" ? activeSession.model! : getBundledModel("anthropic", "claude-opus-4-8")!;
				await activeSession.setModel(selectedModel, "temporary");
				if (selection === "same model") expect(activeSession.model).toBe(selectedModel);
				activeSession.setThinkingLevel(Effort.Low);
			} finally {
				releaseReconciliation.resolve();
				await prompt;
				await activeSession.waitForIdle();
			}

			const selected = `${selectedModel.provider}/${selectedModel.id}`;
			expect(activeSession.model?.id).toBe(selectedModel.id);
			expect(activeSession.thinkingLevel).toBe(Effort.Low);
			await sessionManager.flush();
			const reloaded = await SessionManager.open(sessionManager.getSessionFile()!);
			const restoredContext = reloaded.buildSessionContext();
			expect(getRestorableSessionModels(restoredContext.models, reloaded.getLastModelChangeRole())[0]).toBe(
				selected,
			);
			expect(restoredContext.thinkingLevel).toBe(Effort.Low);

			await activeSession.prompt("Use the model I selected");
			await activeSession.waitForIdle();
			expect(requestedModels).toEqual(phase === "application" ? [primary, selected] : [primary, fallback, selected]);
			expect(activeSession.model?.id).toBe(selectedModel.id);
			expect(activeSession.thinkingLevel).toBe(Effort.Low);
		},
	);

	it.each([
		["application", "abort"],
		["application", "new"],
		["application", "switch"],
		["restoration", "abort"],
		["restoration", "new"],
		["restoration", "switch"],
	] as const)(
		"keeps runtime and persisted model/effort coherent when %s reconciliation is interrupted by %s",
		async (phase, interruption) => {
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const fallbackModel = getBundledModel("anthropic", "claude-opus-4-8")!;
			const switchedModel = getBundledModel("openai", "gpt-5")!;
			const primary = `${primaryModel.provider}/${primaryModel.id}`;
			const fallback = `${fallbackModel.provider}/${fallbackModel.id}`;
			const switched = `${switchedModel.provider}/${switchedModel.id}`;
			const requestedModels: string[] = [];
			const responses: MockResponse[] = [
				{ stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Classifier declined" },
				{ content: ["Recovered"] },
				{ content: ["Continued after interruption"] },
			];
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					const response = responses.shift();
					if (!response) throw new Error("Unexpected model request after interruption");
					return createMockModel({ provider: model.provider, id: model.id, responses: [response] }).stream(
						model,
						context,
						options,
					);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.fallbackChains": { [primary]: [`${fallback}:low`] },
				"retry.refusalFallbackRevertPolicy": "after-success",
			});
			const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
			sessionManager.appendModelChange(`${primary}:high`);
			sessionManager.appendThinkingLevelChange(Effort.High, Effort.High);
			const activeSession = new AgentSession({
				agent,
				sessionManager,
				settings,
				modelRegistry,
				thinkingLevel: Effort.High,
			});
			session = activeSession;
			await sessionManager.ensureOnDisk();
			let targetSessionFile: string | undefined;
			if (interruption === "switch") {
				const target = SessionManager.create(tempDir.path(), tempDir.join("interruption-switch"));
				target.appendModelChange(switched);
				target.appendThinkingLevelChange(Effort.Medium, Effort.Medium);
				await target.ensureOnDisk();
				await target.flush();
				targetSessionFile = target.getSessionFile();
				await target.close();
				if (!targetSessionFile) throw new Error("Expected a persisted switch target");
			}
			const reconciliationStarted = Promise.withResolvers<void>();
			const releaseReconciliation = Promise.withResolvers<void>();
			let pauseReconciliation = true;
			const reconcileThinkTool = SessionTools.prototype.reconcileThinkTool;
			vi.spyOn(SessionTools.prototype, "reconcileThinkTool").mockImplementation(async function (this: SessionTools) {
				if (
					pauseReconciliation &&
					requestedModels.at(-1) === (phase === "application" ? primary : fallback) &&
					activeSession.model?.id === (phase === "application" ? fallbackModel.id : primaryModel.id)
				) {
					pauseReconciliation = false;
					reconciliationStarted.resolve();
					await releaseReconciliation.promise;
				}
				return reconcileThinkTool.call(this);
			});
			const prompt = activeSession.prompt("Interrupt the automatic model change");
			try {
				await reconciliationStarted.promise;
				const transition =
					interruption === "abort"
						? activeSession.abort()
						: interruption === "new"
							? activeSession.newSession()
							: activeSession.switchSession(targetSessionFile!);
				releaseReconciliation.resolve();
				await Promise.all([prompt, transition]);
				await activeSession.waitForIdle();
			} finally {
				releaseReconciliation.resolve();
				await prompt;
			}

			const expected = interruption === "switch" ? switched : primary;
			const expectedThinking = interruption === "switch" ? Effort.Medium : Effort.High;
			expect(`${activeSession.model?.provider}/${activeSession.model?.id}`).toBe(expected);
			expect(activeSession.configuredThinkingLevel()).toBe(expectedThinking);
			expect(activeSession.thinkingLevel).toBe(expectedThinking);
			await activeSession.flushToDisk();
			const reloaded = await SessionManager.open(activeSession.sessionFile!);
			try {
				const restoredContext = reloaded.buildSessionContext();
				const selected = getRestorableSessionModels(restoredContext.models, reloaded.getLastModelChangeRole())[0];
				expect(parseModelPattern(selected!, [primaryModel, switchedModel]).model?.id).toBe(activeSession.model?.id);
				expect(restoredContext.thinkingLevel).toBe(expectedThinking);
			} finally {
				await reloaded.close();
			}
			const beforeContinuation = phase === "application" ? [primary] : [primary, fallback];
			await activeSession.prompt("Continue after the interruption");
			await activeSession.waitForIdle();
			expect(requestedModels).toEqual([...beforeContinuation, expected]);
		},
	);

	it.each(["fallback rollback", "primary restoration"] as const)(
		"keeps busy whole-session forks coherent during %s",
		async phase => {
			const restoring = phase === "primary restoration";
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const outerModel = getBundledModel("anthropic", "claude-opus-4-8")!;
			const innerModel = getBundledModel("openai", "gpt-4o-mini")!;
			const primary = `${primaryModel.provider}/${primaryModel.id}`;
			const outer = `${outerModel.provider}/${outerModel.id}`;
			const inner = `${innerModel.provider}/${innerModel.id}`;
			const refusal: MockResponse = {
				stopReason: "error",
				stopDetails: { type: "refusal" },
				errorMessage: "Classifier declined",
			};
			const responses: MockResponse[] = restoring
				? [
						refusal,
						{
							content: [
								{
									type: "toolCall",
									id: "read-1",
									name: "read",
									arguments: { path: "busy-fork-read.txt", i: "Reading fork fixture" },
								},
							],
						},
						{ content: ["The primary continued after the read"] },
					]
				: [
						{ throw: "overloaded_error: provider returned error 503 retry-after-ms=60000" },
						{ content: [], stopReason: "aborted", errorMessage: "Cancelled" },
						refusal,
						{ content: ["The retained outer fallback answered in the fork"] },
					];
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.maxRetries": 2,
				"retry.baseDelayMs": 1,
				"retry.fallbackRevertPolicy": "cooldown-expiry",
				"retry.refusalFallbackRevertPolicy": "after-success",
				"retry.fallbackChains": { [primary]: restoring ? [`${outer}:low`] : [`${outer}:low`, inner] },
				"edit.modelVariants": { [primaryModel.id]: "hashline", [outerModel.id]: "replace" },
			});
			settings.setModelRole("default", `${primary}:high`);
			const manager = SessionManager.create(tempDir.path(), tempDir.join(`busy-fork-${restoring}`));
			manager.appendModelChange(`${primary}:high`);
			manager.appendThinkingLevelChange(Effort.High, Effort.High);
			if (restoring) await Bun.write(tempDir.join("busy-fork-read.txt"), "fork-fixture-payload\n");
			const created = await createAgentSession({
				cwd: tempDir.path(),
				agentDir: tempDir.path(),
				authStorage,
				modelRegistry,
				model: primaryModel,
				thinkingLevel: Effort.High,
				sessionManager: manager,
				settings,
				disableExtensionDiscovery: true,
				skills: [],
				rules: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableMCP: false,
				enableLsp: false,
				enableIrc: false,
				skipPythonPreflight: true,
				toolNames: ["read", "edit"],
				restrictToolNames: false,
				bindProcessState: false,
				cacheWarming: "off",
			});
			session = created.session;
			const activeSession = session;
			const requestedModels: string[] = [];
			const systemPrompts: string[][] = [];
			let readSucceeded = false;
			activeSession.agent.streamFn = (model, context, options) => {
				requestedModels.push(`${model.provider}/${model.id}`);
				systemPrompts.push(context.systemPrompt ?? []);
				readSucceeded ||= context.messages.some(
					message =>
						message.role === "toolResult" &&
						message.toolName === "read" &&
						!message.isError &&
						message.content.some(block => block.type === "text" && block.text.includes("fork-fixture-payload")),
				);
				const response = responses.shift();
				if (!response) throw new Error(`Unexpected busy-fork model request: ${model.provider}/${model.id}`);
				return createMockModel({ provider: model.provider, id: model.id, responses: [response] }).stream(
					model,
					context,
					options,
				);
			};
			if (!restoring) {
				await activeSession.prompt("Leave an unserved availability fallback");
				await activeSession.waitForIdle();
			}

			const reconciliationStarted = Promise.withResolvers<void>();
			const releaseReconciliation = Promise.withResolvers<void>();
			const reconcileThinkTool = SessionTools.prototype.reconcileThinkTool;
			let pauseReconciliation = true;
			vi.spyOn(SessionTools.prototype, "reconcileThinkTool").mockImplementation(async function (this: SessionTools) {
				if (
					pauseReconciliation &&
					activeSession.model?.id === (restoring ? primaryModel.id : innerModel.id) &&
					requestedModels.length === (restoring ? 2 : 3)
				) {
					pauseReconciliation = false;
					reconciliationStarted.resolve();
					await releaseReconciliation.promise;
				}
				return reconcileThinkTool.call(this);
			});
			const prompt = activeSession.prompt("Recover and continue in the fork");
			try {
				await reconciliationStarted.promise;
				const originalId = manager.getSessionId();
				expect(await activeSession.fork()).toBe(true);
				const firstForkId = manager.getSessionId();
				expect(firstForkId).not.toBe(originalId);
				if (restoring) {
					expect(await activeSession.fork()).toBe(true);
					expect(manager.getSessionId()).not.toBe(firstForkId);
					expect(manager.getSessionId()).not.toBe(originalId);
				}
				releaseReconciliation.resolve();
				await prompt;
				await activeSession.waitForIdle();
			} finally {
				releaseReconciliation.resolve();
				await prompt;
			}

			if (restoring) {
				expect(requestedModels).toEqual([primary, outer, primary]);
				expect(systemPrompts[1]).not.toEqual(systemPrompts[0]);
				expect(systemPrompts[2]).toEqual(systemPrompts[0]);
				expect(readSucceeded).toBe(true);
				expect(activeSession.configuredThinkingLevel()).toBe(Effort.High);
			} else {
				expect(activeSession.servingModel).toMatchObject({ modelIdentity: outer, isFallback: true });
				await activeSession.prompt("Answer on the retained outer fallback");
				await activeSession.waitForIdle();
				expect(requestedModels).toEqual([primary, outer, outer, outer]);
				expect(activeSession.servingModel).toMatchObject({
					modelIdentity: outer,
					thinkingLevel: Effort.Low,
					isFallback: true,
				});
			}
		},
	);

	it("waits for a successful fallback response before restoring and preserves its attribution", async () => {
		const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		const firstFallback = getBundledModel("openai", "gpt-4o-mini")!;
		const secondFallback = getBundledModel("openai", "gpt-4o")!;
		const primary = `${primaryModel.provider}/${primaryModel.id}`;
		const first = `${firstFallback.provider}/${firstFallback.id}`;
		const second = `${secondFallback.provider}/${secondFallback.id}`;
		const requestedModels: string[] = [];
		const refusal = {
			stopReason: "error" as const,
			stopDetails: { type: "refusal" },
			errorMessage: "Classifier declined",
		};
		const mock = createMockModel({
			responses: [refusal, refusal, { content: ["Recovered"] }, { content: ["Primary resumed"] }],
		});
		const agent = new Agent({
			getApiKey: model => `${model.provider}-test-key`,
			initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (model, context, options) => {
				requestedModels.push(`${model.provider}/${model.id}`);
				return mock.stream(model, context, options);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.maxRetries": 2,
			"retry.fallbackChains": { [primary]: [first, second] },
			"retry.fallbackRevertPolicy": "never",
			"retry.refusalFallbackRevertPolicy": "after-success",
		});
		session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
		const { retryEndEvents } = trackRetryEvents(session);

		await session.prompt("Recover this request");
		await session.waitForIdle();

		expect(requestedModels).toEqual([primary, first, second]);
		expect(session.model?.id).toBe(primaryModel.id);
		expect(session.servingModel).toMatchObject({ modelIdentity: second, isFallback: true });
		expect(retryEndEvents).toHaveLength(1);
		expect(retryEndEvents[0]).toMatchObject({ success: true, attempt: 2 });
		await session.prompt("A fresh request");
		await session.waitForIdle();
		expect(requestedModels).toEqual([primary, first, second, primary]);
	});

	it.each([false, true])(
		"restores availability only after a successful refusal fallback (replacement refuses first: %s)",
		async replacementRefuses => {
			const primaryModel = getBundledModel("anthropic", "claude-sonnet-4-5")!;
			const availableModel = getBundledModel("openai", "gpt-4o-mini")!;
			const refusalModel = getBundledModel("openai", "gpt-4o")!;
			const primary = `${primaryModel.provider}/${primaryModel.id}`;
			const available = `${availableModel.provider}/${availableModel.id}`;
			const refusal = `${refusalModel.provider}/${refusalModel.id}`;
			const requestedModels: string[] = [];
			const mock = createMockModel({
				responses: [
					{ throw: "overloaded_error: provider returned error 503 retry-after-ms=60000" },
					{ content: ["Availability fallback"] },
					{ stopReason: "error", stopDetails: { type: "refusal" }, errorMessage: "Classifier declined" },
					...(replacementRefuses
						? [
								{
									stopReason: "error" as const,
									stopDetails: { type: "refusal" },
									errorMessage: "Replacement also declined",
								},
								{ content: ["Request-scoped fallback recovered after the failed walk"] },
							]
						: [{ content: ["Request-scoped fallback"] }]),
					{ content: ["Availability fallback resumed"] },
					{ content: ["Primary available again"] },
				],
			});
			const agent = new Agent({
				getApiKey: model => `${model.provider}-test-key`,
				initialState: { model: primaryModel, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: (model, context, options) => {
					requestedModels.push(`${model.provider}/${model.id}`);
					return mock.stream(model, context, options);
				},
			});
			const settings = Settings.isolated({
				"compaction.enabled": false,
				"retry.maxRetries": 2,
				"retry.fallbackChains": { [primary]: [available, refusal], [refusal]: [available] },
				"retry.refusalFallbackRevertPolicy": "after-success",
			});
			session = new AgentSession({ agent, sessionManager: SessionManager.inMemory(), settings, modelRegistry });
			const { retryEndEvents } = trackRetryEvents(session);
			let now = Date.now();
			vi.spyOn(Date, "now").mockImplementation(() => now);

			await session.prompt("Primary is unavailable");
			await session.waitForIdle();
			await session.prompt("Availability fallback declines this request");
			await session.waitForIdle();
			expect(session.model?.id).toBe(replacementRefuses ? refusalModel.id : availableModel.id);
			if (replacementRefuses) {
				expect(requestedModels).toEqual([primary, available, available, refusal]);
				expect(retryEndEvents.at(-1)).toMatchObject({ success: false });
			}
			expect(modelRegistry.isSelectorSuppressed(primary)).toBe(true);
			await session.prompt("Complete the unfinished request before resuming availability");
			await session.waitForIdle();
			expect(session.model?.id).toBe(availableModel.id);
			if (replacementRefuses) {
				expect(session.servingModel).toMatchObject({ modelIdentity: refusal, isFallback: true });
				await session.prompt("Keep using the available model");
				await session.waitForIdle();
			}
			const expectedModels = replacementRefuses
				? [primary, available, available, refusal, refusal, available]
				: [primary, available, available, refusal, available];
			expect(requestedModels).toEqual(expectedModels);
			expect(session.servingModel).toMatchObject({ modelIdentity: available, isFallback: true });

			now += 60_001;
			await session.prompt("Primary is available again");
			await session.waitForIdle();
			expect(requestedModels).toEqual([...expectedModels, primary]);
			expect(session.servingModel).toMatchObject({ modelIdentity: primary, isFallback: false });
		},
	);

	it("prunes a classifier refusal from later prompts while reporting it as the settled outcome until the next run", async () => {
		const declined = "Classifier declined this turn.";
		const stops: Array<{ requests: number; last?: AssistantMessage }> = [];
		const extensionRunner = {
			emit: vi.fn().mockResolvedValue(undefined),
			emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
			hasHandlers: vi.fn((eventType: string) => eventType === "session_stop"),
			emitSessionStop: vi.fn((event: { last_assistant_message?: AssistantMessage }) => {
				stops.push({ requests: run.requested.length, last: event.last_assistant_message });
				return Promise.resolve(undefined);
			}),
		} as unknown as ExtensionRunner;
		const run: FallbackRun = h.fallback({
			settings: { "retry.maxRetries": 1, "retry.modelFallback": false },
			respond: { [SONNET]: [cyberRefusal(declined, { content: [declined] })] },
			session: { extensionRunner },
		});
		const refusalDetails = { type: "refusal", category: "cyber", explanation: declined };

		await turn(run.session, "Trigger classifier refusal");

		// The refusal turn is pruned from active context (no assistant tail), but terminal-outcome
		// consumers (print mode, task executor) still see the settled error.
		expect(run.session.agent.state.messages.at(-1)?.role).toBe("user");
		expect(run.session.getLastAssistantMessage()).toMatchObject({
			stopReason: "error",
			errorMessage: `Refusal (cyber): ${declined}`,
			stopDetails: refusalDetails,
		});

		await turn(run.session, "Next prompt should not replay the refusal");

		expect(run.requested).toEqual([SONNET, SONNET]);
		expect(JSON.stringify(run.contexts[1].messages)).not.toContain(declined);
		expect(run.session.getLastAssistantMessage()).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: `ok:${SONNET}` }],
		});
		// session_stop fires after each settled turn, including the refusal turn (regression: before
		// PR #3594's review fix the refusal branch short-circuited before `#emitSessionStopEvent`).
		expect(stops).toMatchObject([
			{ requests: 1, last: { stopReason: "error", stopDetails: refusalDetails } },
			{ requests: 2 },
		]);
	});

	it("keeps walking the chain on a refusal after the retry budget is spent, each model once", async () => {
		const declined = "Classifier declined this fallback turn.";
		const { session, requested, events } = h.fallback({
			chains: [MINI, GPT4O],
			settings: { "retry.maxRetries": 1, "retry.refusalFallbackRevertPolicy": "after-success" },
			respond: {
				[SONNET]: { throw: "overloaded_error: provider returned error 503" },
				[MINI]: cyberRefusal(declined),
				[GPT4O]: cyberRefusal(declined),
			},
		});

		await turn(session, "Walk the chain once the budget is spent");

		// The budget bounds same-model retries against a failing provider; it does not stop a
		// refusal from reaching the rest of the chain. The walk is bounded by the chain instead.
		expect(requested).toEqual([SONNET, MINI, GPT4O]);
		expect(events("retry_fallback_applied").map(event => `${event.from} -> ${event.to}`)).toEqual([
			`${SONNET} -> ${MINI}`,
			`${MINI} -> ${GPT4O}`,
		]);
		const ends = events("auto_retry_end");
		expect(ends).toMatchObject([{ success: false, attempt: 1, finalError: `Refusal (cyber): ${declined}` }]);
		// Both superseded attempts are aggregated onto the one terminal event, so the transcript
		// renders a single error rather than a row per model the walk tried.
		const superseded = expect.objectContaining({ kind: "auto-retry", recovery: "model", status: "superseded" });
		expect(ends[0].retryErrors?.map(error => error.retryRecovery)).toEqual([superseded, superseded]);
	});

	it.each([{ thinkingLevel: undefined }, { thinkingLevel: Effort.High }])(
		"terminates a refusal walk across chains that name each other, and starts each later turn's walk fresh (%o)",
		async ({ thinkingLevel }) => {
			// The walk visits each model at most once; at a thinking level the current selector
			// (`…:high`) and the bare chain entries must reduce to the same model. Every model declines
			// the first prompt; each later turn is declined once and then answered.
			const { session, requested } = h.fallback({
				chains: { [SONNET]: [MINI], [MINI]: [SONNET] },
				settings: { "retry.maxRetries": 0 },
				session: { thinkingLevel },
				respond: {
					[SONNET]: [cyberRefusal(), { content: ["answered request 4"] }, cyberRefusal()],
					[MINI]: [cyberRefusal(), cyberRefusal(), { content: ["answered request 6"] }],
				},
			});

			await turn(session, "Both chains point at each other");
			expect(requested).toEqual([SONNET, MINI]);

			// A turn that ended on the walk's last refusal must not carry its record into the next
			// prompt: the other model, which would now answer, has to be asked rather than skipped.
			await turn(session, "Ask again");
			expect(requested.slice(2)).toEqual([MINI, SONNET]);
			expect(lastAssistant(session).content).toEqual([{ type: "text", text: "answered request 4" }]);

			// The same holds for an extension-started turn, which skips prompt()'s per-prompt reset.
			await session.sendCustomMessage(
				{ customType: "test-nudge", content: "Carry on", display: false },
				{ triggerTurn: true },
			);
			await session.waitForIdle();
			expect(requested.slice(4)).toEqual([SONNET, MINI]);
			expect(lastAssistant(session).content).toEqual([{ type: "text", text: "answered request 6" }]);
		},
	);

	it("walks a refusal on an Anthropic fallback to the next entry of the requested model's chain", async () => {
		// A Codex session running on its Anthropic fallback signs its thinking every turn. A refusal
		// there must follow the chain that served the refused model, not skip the remaining Anthropic
		// entries because the latest turn carried another Anthropic model's signed thinking.
		const codex = "openai-codex/gpt-5.6-terra";
		const opus55 = "anthropic/claude-opus-5-5";
		const opus5 = "anthropic/claude-opus-5";
		const { session, requested, events, agent, sessionManager } = h.fallback({
			model: codex,
			chains: { [codex]: [opus55, opus5], [opus55]: ["anthropic/claude-opus-4-8"] },
			settings: { "retry.maxRetries": 1 },
			respond: {
				[codex]: { throw: "503 overloaded_error: provider returned error" },
				[opus55]: [
					{
						content: [
							{ type: "thinking", thinking: "Opus 5.5 reasoning.", thinkingSignature: "opus-5-5-signature" },
							"Answered on the fallback",
						],
					},
					cyberRefusal(),
				],
				[opus5]: { content: ["Answered on the next chain entry"] },
			},
		});

		await turn(session, "Fail over to the Anthropic fallback");
		restampLastAssistant(agent, bundled(opus55));
		await turn(session, "Declined by the fallback's classifier");

		expect(requested).toEqual([codex, opus55, opus55, opus5]);
		expect(events("retry_fallback_applied").map(event => `${event.from} -> ${event.to}`)).toEqual([
			`${codex} -> ${opus55}`,
			`${opus55} -> ${opus5}`,
		]);
		expect(sel(session.model!)).toBe(opus5);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "Answered on the next chain entry" }]);
		const modelChanges = sessionManager.getEntries().filter(entry => entry.type === "model_change");
		expect(modelChanges.at(-1)).toMatchObject({ model: opus5, role: "fallback" });
	});

	it("starts a fresh refusal walk on the next turn after an abort cut the previous one short", async () => {
		// An extension-started turn skips prompt()'s reset, so abort must clear the fallback's refusal walk.
		const fallbackRequestStarted = Promise.withResolvers<void>();
		const run: FallbackRun = h.fallback({
			chains: { [SONNET]: [MINI], [MINI]: [SONNET] },
			settings: { "retry.maxRetries": 3 },
			respond: () => {
				const request = run.requested.length;
				if (request === 2) {
					fallbackRequestStarted.resolve();
					return { content: ["never delivered"], delayMs: 60_000 };
				}
				return request === 4 ? { content: ["answered after the abort"] } : cyberRefusal();
			},
		});

		const firstPrompt = run.session.prompt("Refused, then aborted on the fallback");
		await fallbackRequestStarted.promise;
		await run.session.abort();
		await firstPrompt;
		expect(run.requested).toEqual([SONNET, MINI]);

		await run.session.sendCustomMessage(
			{ customType: "test-nudge", content: "Carry on", display: false },
			{ triggerTurn: true },
		);
		await run.session.waitForIdle();

		expect(run.requested.slice(2)).toEqual([MINI, SONNET]);
		expect(lastAssistant(run.session).content).toEqual([{ type: "text", text: "answered after the abort" }]);
	});

	it("emits auto_retry_end when a mid-saga classifier refusal has no fallback to switch to", async () => {
		// Regression: the classifier-refusal branch returned without `auto_retry_end` when no fallback
		// was available, latching open a saga an earlier attempt had announced. With maxRetries 2 and
		// no chain, the second attempt's refusal hits that branch below the maxRetries-exceeded path.
		const finalError = "Refusal (cyber): Classifier declined.";
		const { session, requested, events } = h.fallback({
			settings: { "retry.maxRetries": 2 },
			respond: {
				[SONNET]: [
					{ throw: "overloaded_error: provider returned error 503" },
					cyberRefusal("Classifier declined."),
				],
			},
		});

		await turn(session, "Retry once, then hit a classifier refusal with no fallback");

		expect(requested).toEqual([SONNET, SONNET]);
		expect(events("auto_retry_start")).toMatchObject([{ attempt: 1 }]);
		expect(events("auto_retry_end")).toEqual([{ type: "auto_retry_end", success: false, attempt: 1, finalError }]);
	});

	interface SameModelRetryCase {
		name: string;
		model: string;
		error: string;
		delayMs?: number;
		chains?: string[];
		settings?: Record<string, unknown>;
	}
	it.each<SameModelRetryCase>([
		{
			name: "a Google quota error, honouring its retry hint before quota backoff",
			model: "google/gemini-1.5-flash",
			error: "Google API error (429): Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 250000. Please retry in 0.05s.",
			delayMs: 50,
		},
		{
			name: "a rate limit on the primary model when retry model fallback is disabled",
			model: SONNET,
			error: "rate limit exceeded retry-after-ms=200",
			delayMs: 200,
			chains: [MINI],
			settings: { "retry.modelFallback": false },
		},
		{
			name: "a preserved OpenAI first-event timeout",
			model: MINI,
			error: "OpenAI responses stream timed out while waiting for the first event",
		},
		{ name: "a stream stall", model: MINI, error: "Provider stream stalled while waiting for the next event" },
		{
			name: "an OpenAI processing-request transient error",
			model: MINI,
			error: "An error occurred while processing your request. You can retry your request, or contact us through our help center at help.openai.com if the error persists. Please include the request ID 4a4c6b73-a07c-4de0-aaaf-82560f9f626a in your message.",
		},
		{
			name: "an Anthropic stream-envelope failure before message_stop",
			model: SONNET,
			error: "Anthropic stream envelope error: stream ended before message_stop",
		},
	])("auto-retries $name on the same model", async ({ model, error, delayMs, chains, settings }) => {
		mockSchedulerWaitWithClock();
		const { session, requested, events } = h.fallback({
			model,
			chains,
			settings: { "retry.maxRetries": 1, ...settings },
			respond: { [model]: [{ throw: error }] },
		});

		await turn(session);

		expect(requested).toEqual([model, model]);
		expect(events("auto_retry_start")).toMatchObject([
			{ attempt: 1, maxAttempts: 1, errorMessage: error, ...(delayMs === undefined ? {} : { delayMs }) },
		]);
		expect(events("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(sel(session.model!)).toBe(model);
		expect(lastAssistant(session)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: `ok:${model}` }],
		});
	});

	it.each([
		{ name: "stale item-id replay", error: "Item with id 'rs_stale' not found." },
		// The live wire error from OpenAI ZDR orgs after the in-provider retry exhausted itself.
		{
			name: "Zero Data Retention",
			error: "400 Previous response cannot be used for this organization due to Zero Data Retention.",
		},
	])("restarts Responses provider state before retrying $name errors instead of falling back", async ({ error }) => {
		const { session, requested, events } = h.fallback({
			model: MINI,
			chains: [SONNET],
			settings: { "retry.maxRetries": 1 },
			respond: { [MINI]: [{ throw: error }] },
		});
		const close = vi.fn();
		session.providerSessionState.set("openai-responses:openai", { close } satisfies ProviderSessionState);

		await turn(session);

		expect(close).toHaveBeenCalledTimes(1);
		expect(session.providerSessionState.has("openai-responses:openai")).toBe(true);
		expect(requested).toEqual([MINI, MINI]);
		expect(events("retry_fallback_applied")).toEqual([]);
		expect(events("auto_retry_start")).toMatchObject([{ attempt: 1, delayMs: 0, errorMessage: error }]);
		expect(events("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
		expect(lastAssistant(session).stopReason).toBe("stop");
	});

	it("falls back on mid-stream Anthropic envelope failures without same-model retries", async () => {
		// Partial content may have been delivered, so no same-model retry, but a different model is a
		// fresh chance. The fallback fails the same way and the exhausted chain surfaces the failure.
		const envelopeError = "Anthropic stream envelope error: received content_block_delta before terminal stop signal";
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: { "retry.maxRetries": 1 },
			respond: () => ({ throw: envelopeError }),
		});

		await turn(session);

		expect(requested).toEqual([SONNET, MINI]);
		expect(events("retry_fallback_applied")).toEqual([
			applied(SONNET, MINI, "default", "content_block_delta before terminal stop signal"),
		]);
		expect(events("retry_fallback_succeeded")).toEqual([]);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(lastAssistant(session)).toMatchObject({ stopReason: "error", errorMessage: envelopeError });
	});

	it("closes the retry lifecycle when a retried turn ends with a non-retryable error", async () => {
		mockSchedulerWaitWithClock();
		const terminalError = "invalid request: schema violation";
		const { session, requested, events } = h.fallback({
			model: MINI,
			settings: { "retry.maxRetries": 1 },
			respond: { [MINI]: [{ throw: "rate limit exceeded retry-after-ms=5" }, { throw: terminalError }] },
		});

		await turn(session);

		expect(requested).toEqual([MINI, MINI]);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toEqual([
			expect.objectContaining({ success: false, attempt: 1, finalError: terminalError }),
		]);
		expect(session.retryAttempt).toBe(0);
		expect(lastAssistant(session).stopReason).toBe("error");
	});

	it.each(["Request was aborted.", "The operation was aborted", "The operation was aborted."])(
		"auto-retries empty abort errors: %s",
		async abortMessage => {
			// A dropped stream surfaces the bare abort sentinel; the same model is retried once.
			const { session, requested, events } = h.fallback({
				model: MINI,
				settings: { "retry.maxRetries": 1 },
				respond: { [MINI]: [{ throw: abortMessage }, { content: ["recovered after bare abort error"] }] },
			});
			mockSchedulerWaitWithClock();

			await turn(session, "Retry the bare abort error");

			expect(requested).toEqual([MINI, MINI]);
			expect(events("auto_retry_start")).toHaveLength(1);
			expect(events("auto_retry_end")).toMatchObject([{ success: true, attempt: 1 }]);
			expect(lastAssistant(session).stopReason).toBe("stop");
			expect(lastAssistant(session).content).toContainEqual({
				type: "text",
				text: "recovered after bare abort error",
			});
		},
	);

	it("matches plain fallback roles for compat-routed primary models", async () => {
		const routedPrimary = buildModel({
			id: "z-ai/glm-4.7",
			name: "GLM 4.7",
			api: "openai-completions",
			provider: "openrouter",
			baseUrl: "https://openrouter.ai/api/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
			compat: { openRouterRouting: { only: ["cerebras"] } },
		});
		const { session, routed } = routedFallback(h, routedPrimary, GLM);

		await turn(session);

		expect(routed).toEqual([`${GLM}@cerebras`, MINI]);
		expect(sel(session.model!)).toBe(MINI);
	});

	it("restores routed fallback primaries after cooldown expiry", async () => {
		const routedPrimary = parseModelPattern(`${GLM}@cerebras`, [bundled(GLM)]).model;
		if (!routedPrimary) throw new Error("Expected routed OpenRouter primary to resolve");
		const { session, routed } = routedFallback(h, routedPrimary, `${GLM}@cerebras`, COOLDOWN_REVERT);
		const advance = frozenClock();

		await turn(session);
		expect(routed).toEqual([`${GLM}@cerebras`, MINI]);

		advance(240);
		await turn(session);
		expect(routed).toEqual([`${GLM}@cerebras`, MINI, `${GLM}@cerebras`]);
		expect(routedSelector(session.model!)).toBe(`${GLM}@cerebras`);
	});

	it("keeps exact @-suffixed model IDs in fallback selectors", async () => {
		const vertex = "google-vertex/claude-opus-4-8@default";
		// Vertex partner rows carry a `{project}`/`{location}` URL template; the registry only offers them
		// once both are configured.
		const savedEnv = ["GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"].map(key => [key, process.env[key]] as const);
		restoreEnvValue("GOOGLE_CLOUD_PROJECT", "test-project");
		restoreEnvValue("GOOGLE_CLOUD_LOCATION", "us-east5");
		try {
			h.registry = new ModelRegistry(h.authStorage, path.join(h.tempDir.path(), "models-vertex.yml"));
			const { session, requested } = h.fallback({
				model: MINI,
				chains: [vertex],
				respond: { [MINI]: [RATE_LIMITED] },
			});

			await turn(session);

			expect(requested).toEqual([MINI, vertex]);
			expect(sel(session.model!)).toBe(vertex);
		} finally {
			for (const [key, value] of savedEnv) restoreEnvValue(key, value);
		}
	});

	it.each([
		{
			label: "the role's configured effort",
			fallback: MINI,
			change: undefined,
			immediateFallbackTurn: false,
			expected: Effort.High,
		},
		{
			label: "explicit disablement",
			fallback: MINI,
			change: ThinkingLevel.Off,
			immediateFallbackTurn: false,
			expected: ThinkingLevel.Off,
		},
		{
			label: "a user effort change",
			fallback: CODEX,
			change: Effort.Low,
			immediateFallbackTurn: true,
			expected: Effort.Low,
		},
	] as const)(
		"restores bare-fallback thinking and preserves $label",
		async ({ fallback, change, immediateFallbackTurn, expected }) => {
			const { session, requested } = h.fallback({
				chains: [fallback],
				roles: { default: `${SONNET}:high` },
				settings: { ...COOLDOWN_REVERT, "retry.refusalFallbackRevertPolicy": "after-success" },
				session: { thinkingLevel: Effort.High },
				respond: { [SONNET]: [RATE_LIMITED] },
			});
			const advance = frozenClock();

			await turn(session, "First prompt triggers bare-selector fallback");
			expect(requested).toEqual([SONNET, fallback]);
			expect(sel(session.model!)).toBe(fallback);
			expect(session.thinkingLevel).toBe(fallback === MINI ? undefined : Effort.High);

			if (change !== undefined) session.setThinkingLevel(change);
			if (immediateFallbackTurn) {
				await turn(session, "Immediate second prompt should stay on fallback");
				expect(requested).toEqual([SONNET, fallback, fallback]);
			}

			advance(240);
			await turn(session, "Next prompt restores the model and preserves its thinking policy");
			expect(requested).toEqual(
				immediateFallbackTurn ? [SONNET, fallback, fallback, SONNET] : [SONNET, fallback, SONNET],
			);
			expect(sel(session.model!)).toBe(SONNET);
			expect(session.thinkingLevel).toBe(expected);
			// The restored primary answered, so attribution moves back with it.
			expect(session.servingModel).toEqual({
				...servedBy(SONNET, false),
				selector: `${SONNET}:${expected}`,
				thinkingLevel: expected,
			});
		},
	);

	it("keeps credit with the fallback when a restored primary fails without serving", async () => {
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 2 },
			respond: { [SONNET]: RATE_LIMITED },
		});
		const advance = frozenClock();

		await turn(session, "Fail over to the fallback");
		expect(session.servingModel).toEqual(servedBy(MINI, true));

		// Capture attribution inside the restore's synchronous `model_changed` fan-out.
		const servingDuringSwaps: Array<ServingModel | undefined> = [];
		session.subscribe(event => {
			if (event.type === "model_changed") servingDuringSwaps.push(session.servingModel);
		});

		advance(240);
		await turn(session, "Cooldown expired: revert to the primary and fail there");

		expect(requested).toContain(SONNET);
		expect(servingDuringSwaps.length).toBeGreaterThan(0);
		for (const serving of servingDuringSwaps) expect(serving?.selector).not.toBe(SONNET);
	});

	it("reports a Fireworks Fast degrade as fallback-routed even though it arms no chain", async () => {
		const fast = "fireworks/kimi-k3-fast";
		const base = "fireworks/kimi-k3";
		const { session, requested } = h.fallback({ model: fast, respond: { [fast]: RATE_LIMITED } });

		await turn(session, "Degrade off Fast and answer on the base model");

		expect(requested).toEqual([fast, base]);
		expect(session.servingModel).toEqual(servedBy(base, true));
		// Switching sessions in place must not describe the new session's model as fallback-routed.
		vi.spyOn(session.sessionManager, "getSessionId").mockReturnValue("some-other-session");
		expect(session.servingModel).toEqual(servedBy(base, false));
	});

	it("re-checks context before a cooldown-expiry revert onto a smaller-window model in the auto-continue path", async () => {
		// Regression for #7952: the agent.continue() path skipped the post-revert context check, so a
		// queued follow-up after cooldown expiry sent the accumulated context to the 4000-window primary.
		const windowed = await useWindowedRegistry(h);
		const { session, requested } = h.fallback({
			model: windowed(MINI),
			chains: [GPT4O],
			settings: { ...COMPACTING, ...COOLDOWN_REVERT },
			respond: { [MINI]: [RATE_LIMITED], [GPT4O]: [{ content: [BIG_TEXT] }] },
		});
		const advance = frozenClock();

		await turn(session, "Trigger fallback and grow context past the primary window");
		expect(requested).toEqual([MINI, GPT4O]);

		advance(60_000);
		await session.followUp("Please continue on the reverted primary");
		await session.waitForIdle();

		// The revert promotes back to the large window instead of issuing the oversized request.
		expect(sel(session.model!)).toBe(GPT4O);
		expect(requested.at(-1)).toBe(GPT4O);
		expect(requested.filter(selector => selector === MINI)).toHaveLength(1);
	});

	it.each([
		{ name: "returns to the primary at the first turn after its cooldown ends", failure: RATE_LIMITED, back: true },
		{ name: "keeps a pinned fallback", failure: cyberRefusal("Classifier declined this turn."), back: false },
	])("in one tool loop on a fallback, with no new prompt, $name", async ({ failure, back }) => {
		const advance = frozenClock();
		const { tool, moves } = clockTool(advance);
		const { session, requested, contexts, events } = h.fallback({
			chains: [MINI],
			settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
			agent: { state: { tools: [tool] } },
			session: { toolRegistry: registryOf([tool]) },
			// The primary cools for 200ms: the first wait ends inside the cooldown, the second past it.
			respond: { [SONNET]: [failure], [MINI]: [{ content: [waitCall(100)] }, { content: [waitCall(140)] }] },
		});

		await turn(session, "Work through the tool loop");

		expect(requested).toEqual([SONNET, MINI, MINI, back ? SONNET : MINI]);
		expect(moves).toEqual([100, 140]);
		// The returned request carries both of the fallback's tool results.
		expect(contexts.at(-1)!.messages.filter(message => message.role === "toolResult")).toHaveLength(2);
		expect(events("retry_fallback_applied")).toHaveLength(1);
	});

	it("promotes a tool loop's return to a primary whose window the history outgrew to the large-window model", async () => {
		const windowed = await useWindowedRegistry(h);
		const advance = frozenClock();
		const { tool } = clockTool(advance);
		const { session, requested } = h.fallback({
			model: windowed(MINI),
			chains: [GPT4O],
			settings: { ...COMPACTING, ...COOLDOWN_REVERT },
			agent: { state: { tools: [tool] } },
			session: { toolRegistry: registryOf([tool]) },
			respond: { [MINI]: [RATE_LIMITED], [GPT4O]: [{ content: [BIG_TEXT, waitCall(240)] }] },
		});

		await turn(session, "Grow the context past the primary window, then wait out its cooldown");

		// The return reaches the 4000-window primary, so mid-run maintenance promotes it to the large
		// window: the next request goes to gpt-4o as a promotion, not as the fallback, and none to the primary.
		expect(requested).toEqual([MINI, GPT4O, GPT4O]);
		expect(session.servingModel).toMatchObject({ selector: GPT4O, isFallback: false });
	});

	it.each([false, true])(
		"keeps a pause_turn re-sample on its fallback past the cooldown (queued steer: %p)",
		async steer => {
			const run = await primedFallback(h, (run, _model, advance) => {
				advance(240);
				if (steer) run.agent.steer({ role: "user", content: "queued steer", timestamp: Date.now() });
				return { content: ["Still working"], stopDetails: { type: "pause_turn" } };
			});

			await turn(run.session, "Continue the same provider turn across pause_turn");

			if (steer) expect(JSON.stringify(run.contexts.at(-1)!.messages)).toContain("queued steer");
			expect(run.requested.slice(2)).toEqual([HAIKU, HAIKU]);
		},
	);

	it("keeps a pause_turn reply that ran a tool call on its fallback past the cooldown", async () => {
		const { tool, moves } = clockTool(() => {});
		const run = await primedFallback(
			h,
			(_run, _model, advance) => {
				advance(240);
				return { content: [waitCall(0)], stopReason: "stop", stopDetails: { type: "pause_turn" } };
			},
			{ tools: [tool] },
		);

		await turn(run.session, "Continue the paused turn after its tool result");

		expect(moves).toEqual([0]);
		expect(run.requested.slice(2)).toEqual([HAIKU, HAIKU]);
	});

	it("keeps the continuation of a tool call cut at the output limit on its fallback", async () => {
		const { tool } = clockTool(() => {});
		const run = await primedFallback(
			h,
			(_run, _model, advance) => {
				advance(240);
				return { content: [waitCall(0)], stopReason: "length" };
			},
			{ tools: [tool] },
		);

		await turn(run.session, "Continue a truncated tool call");

		expect(run.requested.slice(2)).toEqual([HAIKU, HAIKU]);
	});

	it("changes no model when a fallback's text reply stops at its output limit", async () => {
		const run = await primedFallback(h, (_run, _model, advance) => {
			advance(240);
			return { content: ["An incomplete answ"], stopReason: "length" };
		});
		const changes: string[] = [];
		run.session.subscribe(event => {
			if (event.type === "model_changed") changes.push(sel(run.session.model!));
		});

		await turn(run.session, "Continue after a max-tokens stop");

		expect(changes).toEqual([]);
		expect(run.requested.slice(2)).toEqual([HAIKU]);
	});

	it("still recovers a thinking-only fallback reply cut at the output limit after the cooldown ends", async () => {
		const run = await primedFallback(
			h,
			(_run, model, advance) => {
				advance(240);
				return finishedReply(model, {
					content: [{ type: "thinking", thinking: "Still reasoning" }],
					usage: { ...emptyUsage(), output: 100, totalTokens: 100 },
					stopReason: "length",
				});
			},
			{
				settings: {
					"compaction.enabled": true,
					"compaction.methodOrder": ["soft"],
					"contextPromotion.enabled": false,
				},
			},
		);

		await turn(run.session, "Finish the reply after its thinking exhausted the output budget");

		expect(run.requested.slice(2)).toHaveLength(2);
		expect(lastAssistant(run.session).stopReason).toBe("stop");
	});

	it("never sends a steer queued behind a final answer to a primary too small for the history", async () => {
		const windowed = await useWindowedRegistry(h);
		const advance = frozenClock();
		const run: FallbackRun = h.fallback({
			model: windowed(MINI),
			chains: [GPT4O],
			settings: { ...COMPACTING, ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
			respond: (model, { attempt }) => {
				if (sel(model) === MINI) return attempt === 0 ? RATE_LIMITED : { content: ["done"] };
				if (attempt === 1) {
					advance(240);
					run.agent.steer({ role: "user", content: "One more detail", timestamp: Date.now() });
					return { content: [BIG_TEXT] };
				}
				return { content: ["done"] };
			},
		});
		await turn(run.session, "Fall back inside the primary's cooldown");
		expect(run.requested).toEqual([MINI, GPT4O]);

		await turn(run.session, "Give a long final answer while a steer is queued");

		expect(JSON.stringify(run.contexts.at(-1)!.messages)).toContain("One more detail");
		expect(run.requested).toEqual([MINI, GPT4O, GPT4O, GPT4O]);
	});

	describe("a turn-end restore waiting on the primary's credential", () => {
		/** Falls back to mini, then holds sonnet's credential lookup at the turn end after mini's tool batch. */
		async function pendingTurnEndRestore() {
			const advance = frozenClock();
			const { tool } = clockTool(advance);
			const run = h.fallback({
				chains: [MINI],
				settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
				agent: { state: { tools: [tool] } },
				session: { toolRegistry: registryOf([tool]) },
				respond: { [SONNET]: [RATE_LIMITED], [MINI]: [{ content: ["primed"] }, { content: [waitCall(240)] }] },
			});
			await turn(run.session, "Fall back inside the primary's cooldown");
			expect(run.requested).toEqual([SONNET, MINI]);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			let held = false;
			vi.spyOn(h.registry, "getApiKey").mockImplementation(async (model, sessionId, options) => {
				if (sel(model) === SONNET && !held) {
					held = true;
					entered.resolve();
					await release.promise;
				}
				return getApiKey(model, sessionId, options);
			});
			const prompting = run.session.prompt("Restore after this tool batch");
			await entered.promise;
			return { ...run, prompting, release };
		}

		it("keeps a model chosen with /model while the lookup runs", async () => {
			const run = await pendingTurnEndRestore();
			await run.session.setModel(bundled(GPT4O));
			expect(sel(run.session.model!)).toBe(GPT4O);

			run.release.resolve();
			await run.prompting;
			await run.session.waitForIdle();

			expect(run.requested).toEqual([SONNET, MINI, MINI, GPT4O]);
			expect(sel(run.session.model!)).toBe(GPT4O);
		});

		it("changes no model after an abort during the lookup", async () => {
			const run = await pendingTurnEndRestore();
			const aborting = run.session.abort();
			run.release.resolve();
			await aborting;
			await run.prompting;
			await run.session.waitForIdle();

			expect(run.requested).toEqual([SONNET, MINI, MINI]);
			expect(sel(run.session.model!)).toBe(MINI);
		});

		it("does not carry the restore past the abort of a session switch", async () => {
			const run = await pendingTurnEndRestore();
			const priorId = run.session.sessionId;
			const switching = run.session.newSession();
			run.release.resolve();
			expect(await switching).toBe(true);
			expect(run.session.sessionId).not.toBe(priorId);
			const modelAtSwitch = sel(run.session.model!);
			await run.prompting;

			expect(modelAtSwitch).not.toBe(SONNET);
			expect(sel(run.session.model!)).toBe(modelAtSwitch);
		});

		it.each([
			{ settles: "returns no key", reject: false },
			{ settles: "rejects", reject: true },
		])("cancels the lookup when the run aborts (the cancelled lookup $settles)", async ({ reject }) => {
			const advance = frozenClock();
			const { tool } = clockTool(advance);
			const run = h.fallback({
				chains: [MINI],
				settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
				agent: { state: { tools: [tool] } },
				session: { toolRegistry: registryOf([tool]) },
				respond: { [SONNET]: [RATE_LIMITED], [MINI]: [{ content: ["primed"] }, { content: [waitCall(240)] }] },
			});
			await turn(run.session, "Fall back inside the primary's cooldown");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<string | undefined>();
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			let lookupSignal: AbortSignal | undefined;
			// The held lookup settles only on its own abort signal, or on the release in `finally`.
			vi.spyOn(h.registry, "getApiKey").mockImplementation((model, sessionId, options) => {
				if (sel(model) !== SONNET) return getApiKey(model, sessionId, options);
				lookupSignal = options?.signal;
				options?.signal?.addEventListener(
					"abort",
					() => (reject ? release.reject(options.signal?.reason) : release.resolve(undefined)),
					{ once: true },
				);
				entered.resolve();
				return release.promise;
			});
			const prompting = run.session.prompt("Restore after this tool batch");
			await entered.promise;

			try {
				expect(lookupSignal).toBeDefined();
				// Without the signal reaching the lookup, this abort would wait for the release.
				await run.session.abort();
				await prompting;
				await run.session.waitForIdle();
			} finally {
				release.resolve("primary-key");
			}

			expect(lookupSignal?.aborted).toBe(true);
			expect(sel(run.session.model!)).toBe(MINI);
			expect(lastAssistant(run.session).stopReason).toBe("aborted");
		});
	});

	it.each([false, true])(
		"disableModelFallback=%p gates context promotion, usage-aware fallback and retry fallback",
		async disableModelFallback => {
			const windowed = await useWindowedRegistry(h);
			const promotion = h.fallback({
				model: windowed(MINI),
				settings: COMPACTING,
				session: { disableModelFallback },
			});
			promotion.session.agent.appendMessage({
				role: "user",
				content: [{ type: "text", text: BIG_TEXT }],
				timestamp: Date.now(),
			});
			await turn(promotion.session);
			expect(promotion.requested).toContain(disableModelFallback ? MINI : GPT4O);
			expect(promotion.requested).not.toContain(disableModelFallback ? GPT4O : MINI);

			depleteUsageOf(h, "claude-sonnet-4-5");
			const usage = h.fallback({ chains: [MINI], settings: RESERVE_AUTO, session: { disableModelFallback } });
			await turn(usage.session);
			expect(usage.requested).toEqual([disableModelFallback ? SONNET : MINI]);
			vi.restoreAllMocks();

			const retry = h.fallback({
				chains: [MINI],
				respond: { [SONNET]: [{ throw: "overloaded_error: provider returned error 503" }] },
				session: { disableModelFallback },
			});
			await turn(retry.session);
			expect(retry.requested).toEqual([SONNET, disableModelFallback ? SONNET : MINI]);
			expect(sel(retry.session.model!)).toBe(disableModelFallback ? SONNET : MINI);
		},
	);

	const bigToolCall: ToolCall = {
		type: "toolCall",
		id: "large-transport-call",
		name: "write",
		arguments: { path: "report.txt", content: BIG_TEXT },
	};
	it.each<{ name: string; prompt: string; settings: Record<string, unknown>; respond: Responder; expected: string[] }>(
		[
			{
				// #8065: a large-window primary must not fall onto an undersized candidate.
				name: "skips a candidate too small for the live prompt (#8065)",
				prompt: BIG_TEXT,
				settings: COMPACTING,
				respond: (model, { attempt }) =>
					sel(model) === SONNET && attempt === 0 ? RATE_LIMITED : { content: ["ok"] },
				expected: [SONNET, GPT4O],
			},
			{
				name: "excludes the failed thinking-only assistant turn, which is dropped before retry",
				prompt: "small retry input",
				settings: COMPACTING,
				respond: model =>
					sel(model) === SONNET
						? {
								content: [{ type: "thinking", thinking: BIG_TEXT }],
								stopReason: "error",
								errorMessage: RATE_LIMITED.throw,
							}
						: { content: ["ok"] },
				expected: [SONNET, MINI],
			},
			{
				// The first mid-stream drop gets one same-model retry before fallback selection.
				name: "includes a preserved transport-error turn",
				prompt: "Write a large report",
				settings: { "retry.maxRetries": 1 },
				respond: (model, { attempt }) =>
					sel(model) === SONNET && attempt < 2
						? transportErrorAfterToolCallStream(model, bigToolCall)
						: { content: ["Recovered on a fitting fallback"] },
				expected: [SONNET, SONNET, GPT4O],
			},
		],
	)("fits retry fallback windows to the resent context: $name", async ({ prompt, settings, respond, expected }) => {
		const windowed = await useWindowedRegistry(h);
		const { session, requested } = h.fallback({ model: windowed(SONNET), chains: [MINI, GPT4O], settings, respond });

		await turn(session, prompt);

		expect(requested).toEqual(expected);
		expect(sel(session.model!)).toBe(expected.at(-1)!);
	});

	it("names the fallback skipped for context fit when the provider's wait ends the saga (#21531)", async () => {
		// The only candidate cannot hold the live prompt, so it is never sent. The saga must say so,
		// not only report the provider's wait.
		const windowed = await useWindowedRegistry(h);
		const { session, requested, events } = h.fallback({
			model: windowed(SONNET),
			chains: [MINI],
			settings: { ...COMPACTING, "retry.maxDelayMs": 100 },
			respond: { [SONNET]: [{ throw: "rate limit exceeded retry-after-ms=200000" }] },
		});

		await turn(session, BIG_TEXT);

		expect(requested).toEqual([SONNET]);
		expect(events("auto_retry_end")).toEqual([
			expect.objectContaining({
				success: false,
				finalError: expect.stringContaining(
					`exceeds retry.maxDelayMs (100ms). Fallback skipped for context fit: ${MINI}.`,
				),
			}),
		]);
	});

	it("names the fallback skipped for context fit when the retry budget ends the saga", async () => {
		const windowed = await useWindowedRegistry(h);
		const { session, requested, events } = h.fallback({
			model: windowed(SONNET),
			chains: [MINI],
			settings: { ...COMPACTING, "retry.maxRetries": 1, "retry.baseDelayMs": 1 },
			respond: model =>
				sel(model) === SONNET ? { throw: "overloaded_error: provider returned error 503" } : { content: ["ok"] },
		});

		await turn(session, BIG_TEXT);

		expect(requested).not.toContain(MINI);
		expect(events("auto_retry_end")).toEqual([
			expect.objectContaining({
				success: false,
				finalError: expect.stringContaining(`Fallback skipped for context fit: ${MINI}.`),
			}),
		]);
	});

	it.each<{
		name: string;
		primary: ConfiguredThinkingLevel;
		suffix: string;
		expected: ConfiguredThinkingLevel;
		ceiling?: Effort;
	}>([
		{
			name: "switches fixed effort to auto for an explicit :auto fallback",
			primary: Effort.High,
			suffix: ":auto",
			expected: "auto",
		},
		{ name: "preserves auto thinking for a bare fallback", primary: "auto", suffix: "", expected: "auto" },
		{
			name: "applies an explicit concrete fallback effort instead of auto",
			primary: "auto",
			suffix: ":low",
			expected: Effort.Low,
		},
		{
			name: "clamps a fallback selector's explicit thinking level to the session effort ceiling",
			primary: Effort.Low,
			suffix: ":high",
			expected: Effort.Low,
			ceiling: Effort.Low,
		},
	])("$name", async ({ primary, suffix, expected, ceiling }) => {
		const { session, requested } = h.fallback({
			chains: [`${CODEX}${suffix}`],
			roles: { default: `${SONNET}:${primary}` },
			session: { thinkingLevel: primary, thinkingLevelCeiling: ceiling },
			respond: { [SONNET]: [RATE_LIMITED] },
		});

		await turn(session, "Recover with the configured fallback thinking");

		expect(requested).toEqual([SONNET, CODEX]);
		expect(session.isAutoThinking).toBe(expected === "auto");
		expect(session.configuredThinkingLevel()).toBe(expected);
		if (ceiling) expect(session.thinkingLevel).toBe(ceiling);
	});

	it("skips usage fallbacks whose effort floor exceeds the session ceiling", async () => {
		const { session, requested } = h.fallback({
			chains: ["openrouter/deepseek/deepseek-v4-pro", MINI],
			settings: RESERVE_AUTO,
			session: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
		});
		const checks = depleteUsageOf(h, "claude-sonnet-4-5");

		await turn(session, "Use an effort-compatible fallback");

		expect(checks).toEqual(["claude-sonnet-4-5", "gpt-4o-mini"]);
		expect(requested).toEqual([MINI]);
	});

	it("accepts cached Ollama Cloud fallback selectors during startup validation", () => {
		const models = [catalogModel({ ...OLLAMA_CLOUD, id: "deepseek-v4-pro", contextWindow: 1_000_000 })];
		writeModelCache("ollama-cloud", Date.now(), models, true, "", path.join(h.tempDir.path(), "models.db"));
		const registry = new ModelRegistry(h.authStorage, path.join(h.tempDir.path(), "models.json"));

		const session = chainSession(h, registry, ["ollama-cloud/deepseek-v4-pro"]);

		expect(session.configWarnings).not.toContain(chainWarning("ollama-cloud/deepseek-v4-pro"));
	});

	// Cold cache: the provider contributes no models yet and its discovery is pending — the exact
	// state that made valid selectors look unknown (#10048).
	it.each([
		{ kind: "config-declared discovery", provider: { discovery: { type: "litellm" } }, hydrate: false },
		// LiteLLM's cache is keyed by credential, so its cold state is known only after hydration.
		{ kind: "catalog descriptor", provider: { apiKey: "sk-litellm-test" }, hydrate: true },
	])("suppresses unknown-model warnings for a cold-cache $kind provider", async ({ kind, provider, hydrate }) => {
		const config = await writeLitellmConfig(h.tempDir, `${kind}.json`, provider);
		const registry = new ModelRegistry(h.authStorage, config);
		if (hydrate) await registry.hydrateCredentialScopedModelCaches();
		expect(registry.find("litellm", "Qwen3.8-27B")).toBeUndefined();
		expect(registry.isProviderDiscoveryPending("litellm")).toBe(true);

		const session = chainSession(h, registry, LITELLM_CHAINS);
		await session.waitForIdle();

		expect(session.configWarnings.filter(warning => warning.includes("litellm/"))).toEqual([]);
	});

	it("defers warnings for a cached provider during refresh, then resolves supplied selectors and warns once for others", () =>
		withScratchAuth(async (dir, auth) => {
			const { registry, variantSelector, publishVariant } = await hydrateCopilotCacheWithoutVariant(dir, auth);
			expect(registry.getProviderDiscoveryState("github-copilot")?.status).toBe("cached");
			expect(registry.find("github-copilot", "gpt-5.3-codex-1m")).toBeUndefined();
			const unknown = chainWarning("github-copilot/no-such-model");
			// An embedder managing discovery itself never starts a background refresh, so nothing would lift a deferral.
			expect(chainSession(h, registry, ["github-copilot/no-such-model"]).configWarnings).toContain(unknown);

			publishVariant();
			const session = cliChainSession(h, registry, [variantSelector, "github-copilot/no-such-model"]);
			const warningsChanged = nextSessionEvent(session, "config_warnings_changed");
			expect(session.configWarnings).not.toContain(chainWarning(variantSelector));
			expect(session.configWarnings).not.toContain(unknown);
			await warningsChanged;

			expect(registry.find("github-copilot", "gpt-5.3-codex-1m")).toBeDefined();
			expect(session.configWarnings).not.toContain(chainWarning(variantSelector));
			expect(session.configWarnings.filter(message => message === unknown)).toHaveLength(1);
		}));

	it("defers unknown-model warnings for an authenticated special provider on a cold cache and resolves or warns once after online discovery settles", () =>
		withScratchAuth(async (dir, auth) => {
			auth.keys.setRuntime("openai-codex", "codex-startup-token");
			const discoveredId = "codex-discovery-only-model";
			const fetch = codexDiscoveryFetch(discoveredId);
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"), { fetch });
			expect(registry.find("openai-codex", discoveredId)).toBeUndefined();
			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("idle");
			expect(registry.isProviderDiscoveryPending("openai-codex")).toBe(true);

			const resolved = `openai-codex/${discoveredId}:xhigh`;
			const unresolved = "openai-codex/no-such-codex-model";
			const session = cliChainSession(h, registry, [resolved, unresolved], "online-if-uncached");
			const warningsChanged = nextSessionEvent(session, "config_warnings_changed");
			expect(session.configWarnings).not.toContain(chainWarning(resolved));
			expect(session.configWarnings).not.toContain(chainWarning(unresolved));
			await warningsChanged;

			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("ok");
			expect(session.configWarnings).not.toContain(chainWarning(resolved));
			expect(session.configWarnings.filter(message => message === chainWarning(unresolved))).toHaveLength(1);
		}));

	it("does not overwrite completed special-provider discovery status during lazy composition", () =>
		withScratchAuth(async (dir, auth) => {
			const cacheDbPath = path.join(dir.path(), "models.db");
			const baseCodex = bundled("openai-codex/gpt-6.1-sol");
			writeModelCache(resolveModelCacheProviderId("openai-codex"), Date.now(), [baseCodex], true, "", cacheDbPath);
			auth.keys.setRuntime("openai-codex", "codex-startup-token");
			// No find("openai-codex", ...) before the refresh, so the startup cache stays lazy.
			const fetch = codexDiscoveryFetch("codex-lazy-discovery-model");
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"), { fetch });
			await registry.refresh("online");

			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("ok");
			expect(registry.find("openai-codex", "codex-lazy-discovery-model")).toBeDefined();
			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("ok");
		}));

	it("does not defer unknown-model warnings for unauthenticated or disabled special model-manager providers", () =>
		withScratchAuth(async (dir, auth) => {
			const previousCodexToken = process.env.OPENAI_CODEX_OAUTH_TOKEN;
			delete process.env.OPENAI_CODEX_OAUTH_TOKEN;
			try {
				const unauthed = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
				expect(unauthed.find("openai-codex", "codex-discovery-only-model")).toBeUndefined();
				expect(unauthed.isProviderDiscoveryPending("openai-codex")).toBe(false);
				const selector = "openai-codex/codex-discovery-only-model:xhigh";
				expect(cliChainSession(h, unauthed, [selector]).configWarnings).toContain(chainWarning(selector));
				await unauthed.awaitInitialBackgroundRefresh();

				auth.keys.setRuntime("openai-codex", "codex-startup-token");
				const disabled = new ModelRegistry(auth, path.join(dir.path(), "disabled-models.yml"), {
					settings: Settings.isolated({ disabledProviders: ["openai-codex"] }),
				});
				// Force standard-cache materialization before checking pending state.
				disabled.getAll();
				expect(disabled.getAvailable().some(model => model.provider === "openai-codex")).toBe(false);
				expect(disabled.find("openai-codex", "codex-discovery-only-model")).toBeUndefined();
				expect(disabled.isProviderDiscoveryPending("openai-codex")).toBe(false);
			} finally {
				restoreEnvValue("OPENAI_CODEX_OAUTH_TOKEN", previousCodexToken);
			}
		}));

	it("defers unknown-model warnings for a cached special provider during refresh and warns at construction for an empty cache", () =>
		withScratchAuth(async (dir, auth) => {
			const baseCodex = bundled("openai-codex/gpt-6.1-sol");
			const discovered = { ...baseCodex, id: "codex-cached-later-model" };
			const cacheDbPath = path.join(dir.path(), "models.db");
			const writeCodexCache = (models: Model<Api>[]) =>
				writeModelCache(resolveModelCacheProviderId("openai-codex"), Date.now(), models, true, "", cacheDbPath);
			auth.keys.setRuntime("openai-codex", "codex-startup-token");
			const selector = `openai-codex/${discovered.id}:xhigh`;

			// A fresh authoritative row with zero models is settled, not pending.
			writeCodexCache([]);
			const emptyCache = new ModelRegistry(auth, path.join(dir.path(), "empty-models.yml"));
			expect(emptyCache.find("openai-codex", discovered.id)).toBeUndefined();
			expect(emptyCache.getProviderDiscoveryState("openai-codex")?.status).toBe("unavailable");
			expect(emptyCache.isProviderDiscoveryPending("openai-codex")).toBe(false);
			expect(chainSession(h, emptyCache, [selector]).configWarnings).toContain(chainWarning(selector));

			writeCodexCache([baseCodex]);
			const registry = new ModelRegistry(auth, path.join(dir.path(), "models.yml"));
			expect(registry.find("openai-codex", discovered.id)).toBeUndefined();
			expect(registry.getProviderDiscoveryState("openai-codex")?.status).toBe("cached");
			writeCodexCache([baseCodex, discovered]);
			const session = cliChainSession(h, registry, [selector]);
			expect(session.configWarnings).not.toContain(chainWarning(selector));
			await registry.awaitInitialBackgroundRefresh();
			await scheduler.wait(0);

			expect(registry.find("openai-codex", discovered.id)).toBeDefined();
			expect(session.configWarnings).not.toContain(chainWarning(selector));
		}));

	it("defers fallback warnings while a selector's provider discovery is pending, then surfaces them once settled", () => {
		const settings = Settings.isolated({ "retry.fallbackChains": LITELLM_CHAINS });
		const warnings: string[] = [];
		const collect = (message: string) => warnings.push(message);
		validateRetryFallbackChains(settings, h.registry, collect, {
			isDiscoveryPending: provider => provider === "litellm",
		});
		expect(warnings).toEqual([]);
		validateRetryFallbackChains(settings, h.registry, collect);
		expect(warnings).toEqual([
			"retry.fallbackChains key references unknown model: litellm/Qwen3.8-27B",
			"Fallback chain for model 'litellm/Qwen3.8-27B' references unknown model: litellm/Qwen3.8-27B-hetzner",
		]);
	});

	it("resolves awaitInitialBackgroundRefresh for a refresh started after the waiter is armed (#10048)", async () => {
		const config = await writeLitellmConfig(h.tempDir, "late-refresh-models.json", {
			discovery: { type: "litellm" },
		});
		const registry = new ModelRegistry(h.authStorage, config);
		const cancelled = new AbortController();
		const cancelledWaiter = registry.awaitInitialBackgroundRefresh(cancelled.signal);
		cancelled.abort();
		await cancelledWaiter;

		// The CLI starts background discovery only after the session (and this waiter) is constructed.
		let settled = false;
		const waiter = registry.awaitInitialBackgroundRefresh().then(() => {
			settled = true;
		});
		await scheduler.wait(10);
		expect(settled).toBe(false);
		registry.refreshInBackground("offline");
		await waiter;

		// Once settled, a fresh waiter resolves immediately.
		await registry.awaitInitialBackgroundRefresh();
	});

	it("rebinds the active model to its post-discovery same-selector window (#10488)", async () => {
		// Discovery caps the selector below the pre-discovery snapshot pinned at startup (cf. Copilot gpt-5.6-sol).
		h.authStorage.keys.setRuntime("ollama-cloud", "ollama-cloud-test-key");
		const models = [catalogModel({ ...OLLAMA_CLOUD, id: "deepseek-v4-tiered", contextWindow: 400_000 })];
		writeModelCache("ollama-cloud", Date.now(), models, true, "", path.join(h.tempDir.path(), "models.db"));
		const registry = new ModelRegistry(h.authStorage, path.join(h.tempDir.path(), "models.json"));
		const { session } = h.fallback({
			model: catalogModel({
				...OLLAMA_CLOUD,
				id: "deepseek-v4-tiered",
				contextWindow: 1_050_000,
				input: ["text", "image"],
			}),
			session: { modelRegistry: registry, rebindModelAfterDiscovery: true },
		});
		expect(session.model?.contextWindow).toBe(1_050_000);
		expect(session.getContextUsage()?.contextWindow).toBe(1_050_000);

		const modelChanged = nextSessionEvent(session, "model_changed");
		registry.refreshInBackground("offline");
		await modelChanged;

		expect(session.model?.id).toBe("deepseek-v4-tiered");
		expect(session.model?.contextWindow).toBe(400_000);
		expect(session.getContextUsage()?.contextWindow).toBe(400_000);
	});

	it("stops counting pass list prices when the active Stencil model moves to the free pool", async () => {
		const spec = {
			provider: "stencil",
			api: "openai-completions",
			id: "vendor/chat",
			baseUrl: "https://pass.example.test/v1",
			contextWindow: 128_000,
		} as const;
		const model = catalogModel({ ...spec, cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 } });
		vi.spyOn(h.registry, "find").mockReturnValue(catalogModel({ ...spec, pricingStatus: "free" }));
		const { session } = h.fallback({ model });
		await session.refreshScopedModels();
		expect(session.model).toMatchObject({ pricingStatus: "free", cost: { input: 0, output: 0 } });
	});

	it("revokes a pass speed on discovery even when the selected model and window stay the same", async () => {
		const model = catalogModel({
			provider: "stencil",
			api: "openai-responses",
			id: "openai/gpt-6.2-sol",
			baseUrl: "https://pass.example.test/v1",
			contextWindow: 128_000,
			serviceTiers: ["priority", "ultrafast"],
		});
		const { promise: discovered, resolve: settleDiscovery } = Promise.withResolvers<void>();
		vi.spyOn(h.registry, "awaitInitialBackgroundRefresh").mockReturnValue(discovered);
		vi.spyOn(h.registry, "find").mockReturnValue({ ...model, serviceTiers: ["priority"] });
		const { session } = h.fallback({
			model,
			session: { rebindModelAfterDiscovery: true, serviceTierByFamily: { openai: "ultrafast" } },
		});
		expect(session.isFastModeActive()).toBe(true);
		const changed = nextSessionEvent(session, "model_changed");
		settleDiscovery();
		await changed;
		expect(session.isFastModeActive()).toBe(false);
		expect(session.model && session.effectiveServiceTier(session.model)).toBeUndefined();
	});

	it("gains image input on discovery when a pinned context window hides every other change", async () => {
		const model = catalogModel({
			provider: "anthropic",
			id: "claude-test-vision",
			api: "anthropic-messages",
			baseUrl: "https://api.anthropic.com/v1",
			contextWindow: 500_000,
			input: ["text"],
		});
		const { promise: discovered, resolve: settleDiscovery } = Promise.withResolvers<void>();
		vi.spyOn(h.registry, "awaitInitialBackgroundRefresh").mockReturnValue(discovered);
		vi.spyOn(h.registry, "find").mockReturnValue({ ...model, input: ["text", "image"] });
		const { session } = h.fallback({ model, session: { rebindModelAfterDiscovery: true } });
		const changed = nextSessionEvent(session, "model_changed");
		settleDiscovery();
		await changed;
		expect(session.model?.input).toEqual(["text", "image"]);
	});

	it("gains image input when a local model's first response reveals it at an unchanged window", async () => {
		const model = catalogModel({
			provider: "llama.cpp",
			id: "local-vision",
			api: "openai-completions",
			baseUrl: "http://127.0.0.1:8080/v1",
			contextWindow: 32_000,
			input: ["text"],
		});
		vi.spyOn(h.registry, "hasLazyRuntimeMetadata").mockReturnValue(true);
		vi.spyOn(h.registry, "refreshSelectedModelMetadata").mockResolvedValue({ ...model, input: ["text", "image"] });
		const { session } = h.fallback({
			model,
			session: {
				sideStreamFn: async (requested, _context, options) => {
					await options?.onResponse?.({ status: 200, headers: {} }, requested);
					return gatedTextStream(requested, Promise.resolve(), "ok");
				},
			},
		});
		await session.runEphemeralTurn({ promptText: "Question?" });
		expect(session.model?.input).toEqual(["text", "image"]);
	});

	it("keeps an upstream pin when the post-discovery rebind refreshes the window", async () => {
		const routedModel = (contextWindow: number, upstream?: string) =>
			catalogModel({
				id: "z-ai/glm-tiered",
				api: "openai-completions",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				contextWindow,
				...(upstream ? { compat: { openRouterRouting: { only: [upstream] } } } : {}),
			});
		const { promise: discovered, resolve: settleDiscovery } = Promise.withResolvers<void>();
		vi.spyOn(h.registry, "awaitInitialBackgroundRefresh").mockReturnValue(discovered);
		vi.spyOn(h.registry, "find").mockReturnValue(routedModel(128_000));
		const { session } = h.fallback({
			model: routedModel(200_000, "cerebras"),
			session: { rebindModelAfterDiscovery: true },
		});

		const modelChanged = nextSessionEvent(session, "model_changed");
		settleDiscovery();
		await modelChanged;

		expect(session.model?.contextWindow).toBe(128_000);
		expect(session.model && formatModelStringWithRouting(session.model)).toBe("openrouter/z-ai/glm-tiered@cerebras");
	});

	it("surfaces deferred unknown chain-key warnings once, with a config_warnings_changed event", () => {
		const warning = "retry.fallbackChains key references unknown model: nonexistent-provider/nonexistent-model";
		const chains = { "nonexistent-provider/nonexistent-model": [MINI], [MINI]: [GPT4O] };
		const session = chainSession(h, h.registry, chains, true);
		const events = recordEvents(session);

		expect(session.configWarnings).not.toContain(warning);
		session.validateRetryFallbackChains();
		session.validateRetryFallbackChains();

		expect(session.configWarnings.filter(message => message === warning)).toHaveLength(1);
		expect(session.configWarnings.filter(message => message.includes(MINI))).toEqual([]);
		expect(events("config_warnings_changed")).toHaveLength(1);
	});

	it("normalizes suppression by base selector and clears it on model refresh", async () => {
		h.registry.suppressSelector("openai/gpt-4o:max", Date.now() + 60_000);
		for (const selector of ["openai/gpt-4o", "openai/gpt-4o:low", "openai/gpt-4o:xhigh", "openai/gpt-4o:max"]) {
			expect(h.registry.isSelectorSuppressed(selector)).toBe(true);
		}

		await h.registry.refresh("offline");
		expect(h.registry.isSelectorSuppressed("openai/gpt-4o")).toBe(false);
	});

	it("auto-retries Gemini MALFORMED_FUNCTION_CALL after an unexecuted tool call", async () => {
		let toolExecutions = 0;
		const toolSchema = type({ value: type("string") });
		const tool: AgentTool<typeof toolSchema, { value: string }> = {
			name: "record",
			label: "Record",
			description: "Record a value",
			parameters: toolSchema,
			async execute(_toolCallId, params) {
				toolExecutions += 1;
				return { content: [{ type: "text", text: params.value }], details: params };
			},
		};
		const toolCall = { type: "toolCall", id: "malformed-call", name: "record", arguments: { value: "no" } } as const;
		const { session, requested, events } = h.fallback({
			model: GEMINI_1_5,
			settings: { "retry.maxRetries": 1 },
			agent: { state: { tools: [tool] } },
			session: { toolRegistry: registryOf([tool]) },
			respond: {
				[GEMINI_1_5]: [{ content: [toolCall], stopReason: "error", errorMessage: MALFORMED_FUNCTION_CALL }],
			},
		});

		await turn(session, "recover from Gemini malformed error");

		expect(requested).toEqual([GEMINI_1_5, GEMINI_1_5]);
		expect(toolExecutions).toBe(0);
		expect(events("auto_retry_start")).toHaveLength(1);
		expect(events("auto_retry_end")).toHaveLength(1);
		expect(session.agent.state.messages).toMatchObject([
			{ role: "user" },
			{ role: "assistant", errorMessage: MALFORMED_FUNCTION_CALL },
			{
				role: "toolResult",
				toolCallId: "malformed-call",
				details: { executed: false, source: "assistant_stop_error" },
			},
			{ role: "assistant", content: [{ type: "text", text: `ok:${GEMINI_1_5}` }] },
		]);
	});

	const TRANSCRIBED_CALL = "```call:default_api:read{i:Read call_frame.rs,path:src/call_frame.rs:215-320}```";
	it.each([
		{
			// The committed text vetoes the replay retry; the preserved-turn continuation carries the
			// failed turn plus the corrective reminder.
			name: "continues a Gemini MALFORMED_FUNCTION_CALL transcribed as text with a corrective reminder",
			reply: { content: [TRANSCRIBED_CALL], stopReason: "error" as const, errorMessage: MALFORMED_FUNCTION_CALL },
			retries: 0,
			request: [
				{ role: "user" },
				{ role: "assistant", content: [{ type: "text", text: TRANSCRIBED_CALL }] },
				{ role: "developer" },
			],
			reminder: ["malformed"],
		},
		{
			name: "injects a corrective developer reminder when retrying a content-less MALFORMED_RESPONSE on the same model",
			reply: {
				content: [],
				stopReason: "error" as const,
				errorMessage: "Provider returned error (native_finish_reason: MALFORMED_RESPONSE); response ID: gen-1",
			},
			retries: 1,
			request: [{ role: "user" }, { role: "developer" }],
			reminder: ["malformed", "Attempt #1/1"],
		},
	])("$name", async ({ reply, retries, request, reminder }) => {
		const { session, contexts, events } = h.fallback({
			model: GEMINI_1_5,
			settings: { "retry.maxRetries": 1 },
			// agent-core's default converter drops developer messages; the CLI wires the coding-agent one.
			agent: { convertToLlm },
			respond: { [GEMINI_1_5]: [reply] },
		});

		await turn(session, "recover from a malformed response");

		expect(events("auto_retry_start")).toHaveLength(retries);
		expect(events("auto_retry_end")).toHaveLength(retries);
		expect(contexts).toHaveLength(2);
		expect(contexts[1].messages).toMatchObject(request);
		const text = developerText(contexts[1].messages.at(-1));
		for (const fragment of reminder) expect(text).toContain(fragment);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: `ok:${GEMINI_1_5}` }]);
	});

	it("retries a finish_reason error after partial text even when the failed tail was recreated mid-retry", async () => {
		// Issue #5382: a context rebuild can recreate the failed turn's message object between settle
		// and retry (fresh identity, same failed tail), so the identity-keyed removal misses. The
		// scheduled continue() then rejected the assistant tail before any provider request,
		// auto_retry_end never fired, and the in-flight prompt() hung behind the pending retryPromise.
		const errorMessage = "Provider returned error finish_reason";
		const { session, agent, requested, events } = h.fallback({
			model: MINI,
			settings: NO_FALLBACK_RETRY,
			respond: { [MINI]: [{ content: ["   "], stopReason: "error", errorMessage }] },
		});
		session.subscribe(event => {
			if (event.type !== "auto_retry_start") return;
			const messages = agent.state.messages;
			const tail = messages.at(-1);
			if (tail?.role !== "assistant" || tail.stopReason !== "error") return;
			agent.replaceMessages([...messages.slice(0, -1), { ...tail, timestamp: tail.timestamp + 1 }]);
		});

		const outcome = await Promise.race([
			session.prompt("recover after the failed tail is rebuilt").then(() => "completed" as const),
			scheduler.wait(3_000).then(() => "stuck" as const),
		]);

		expect(outcome).toBe("completed");
		expect(requested).toEqual([MINI, MINI]);
		expect(events("auto_retry_start")).toMatchObject([{ errorMessage }]);
		expect(events("auto_retry_end")).toEqual([expect.objectContaining({ success: true, attempt: 1 })]);
		expect(session.isRetrying).toBe(false);
		expect(session.agent.state.messages).toMatchObject([
			{ role: "user" },
			{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: `ok:${MINI}` }] },
		]);
	});

	describe("when a retry saga's session write throws", () => {
		// Once SessionManager has recorded a disk failure, rewriteEntries rejects on every call, and a
		// saga rewrites the attempts it annotates on its way out ("rewrite" rows). appendMessage records
		// its own write failures instead of throwing, so the "error-turn" rows inject a throw there to
		// cover every other exit. The saga must close anyway and publish its auto_retry_end. Left open,
		// prompt() hangs as in #5382, `isStreaming` stays true, and every later message (an extension's
		// wake-up) is queued as a steer that never drains.
		const delivery = "DELIVERY-1 from an extension";

		it.each(SAGA_WRITE_FAILURES)("$name", async scenario => {
			// The only chain (the hard-error row) has no usable credential.
			const getApiKey = h.registry.getApiKey.bind(h.registry);
			vi.spyOn(h.registry, "getApiKey").mockImplementation((model, sessionId) =>
				model.provider === "openai" ? Promise.resolve(undefined) : getApiKey(model, sessionId),
			);
			const { session, sessionManager, requested, contexts, events } = h.fallback({
				chains: scenario.chains,
				settings: scenario.settings,
				// The coding-agent converter turns the extension message into model input.
				agent: { convertToLlm },
				respond: { [SONNET]: scenario.responses },
			});

			let failedWrites = 0;
			if (scenario.failingWrite === "rewrite") {
				vi.spyOn(sessionManager, "rewriteEntries").mockImplementation(async () => {
					failedWrites++;
					throw new Error("EACCES: permission denied, open 'session.jsonl.tmp'");
				});
			} else {
				let armed = scenario.failingWrite === "error-turn";
				session.subscribe(event => {
					if (event.type === "auto_retry_start") armed = true;
				});
				const appendMessage = sessionManager.appendMessage.bind(sessionManager);
				vi.spyOn(sessionManager, "appendMessage").mockImplementation(message => {
					if (armed && message.role === "assistant" && message.stopReason === "error") {
						failedWrites++;
						throw new RangeError("Out of memory");
					}
					return appendMessage(message);
				});
			}

			await session.prompt("Fail, then settle the retry saga");

			expect(failedWrites).toBeGreaterThan(0);
			expect(session.isRetrying).toBe(false);
			expect(session.isStreaming).toBe(false);
			expect(events("auto_retry_end")).toEqual([expect.objectContaining(scenario.end)]);

			const callsBeforeDelivery = requested.length;
			await session.sendCustomMessage(
				{ customType: "test-delivery", content: delivery, display: true, attribution: "agent" },
				{ deliverAs: "steer", triggerTurn: true },
			);
			await session.waitForIdle();
			expect(requested).toHaveLength(callsBeforeDelivery + 1);
			expect(JSON.stringify(contexts.at(-1)?.messages)).toContain(delivery);
			expect(lastAssistant(session).content).toEqual([{ type: "text", text: `ok:${SONNET}` }]);
		});
	});

	// `session.servingModel` is what the Agent Hub row reads. A fallback that errors on its first
	// request produced none of the session's work, so announcing it credits the primary's output to it.
	it("withholds the fallback selector until the target has served a turn", async () => {
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { "retry.maxRetries": 1 },
			respond: (model, { attempt }) =>
				sel(model) === SONNET && attempt === 0 ? { content: ["primary did the work"] } : { throw: OVERLOADED_503 },
		});

		await turn(session, "Do the work on the primary");
		expect(session.servingModel).toEqual(servedBy(SONNET, false));

		await turn(session, "Fail over and die on the fallback");
		// Routing moved; attribution stayed with the model that produced the work.
		expect(sel(session.model!)).toBe(MINI);
		expect(requested).toContain(MINI);
		expect(session.servingModel).toEqual(servedBy(SONNET, false));
		// Attribution and routing belong to the session they were earned in. Every real switch mints a
		// new session id, so both drop, leaving only the model this session currently points at.
		vi.spyOn(session.sessionManager, "getSessionId").mockReturnValue("some-other-session");
		expect(session.servingModel).toEqual(servedBy(MINI, false));
	});

	it("carries an explicit pick beside the served attribution until the pick answers", async () => {
		const { session } = h.fallback({ chains: [MINI] });

		await turn(session, "Do the work on the primary");
		expect(session.servingModel).toEqual(servedBy(SONNET, false));

		// The user picks another model: the hub names it at once, still crediting the primary's work.
		await session.setModelTemporary(bundled(MINI));
		expect(session.servingModel).toMatchObject({
			selector: SONNET,
			isFallback: false,
			picked: { modelIdentity: MINI },
		});
		expect(session.servingModel).toBe(session.servingModel);

		await turn(session, "Answer on the pick");
		expect(session.servingModel?.picked).toBeUndefined();
		expect(session.servingModel).toMatchObject({ modelIdentity: MINI, isFallback: false });
	});

	it("reports the fallback selector once the target serves a turn and carries it across a fork", async () => {
		const dir = path.join(h.tempDir.path(), "fork");
		const { session, sessionManager } = h.fallback({
			chains: [MINI],
			respond: { [SONNET]: [{ throw: "rate limit exceeded retry-after-ms=60000" }] },
			session: { sessionManager: SessionManager.create(dir, dir) },
		});
		// Observers poll this per streaming event and render; before anything served it is computed,
		// so a fresh allocation per call would show up here.
		expect(session.servingModel).toBe(session.servingModel);

		await turn(session, "Fail over to a working fallback");
		expect(sel(session.model!)).toBe(MINI);
		expect(session.servingModel).toEqual(servedBy(MINI, true));

		const sessionIdBeforeFork = sessionManager.getSessionId();
		expect(await session.fork()).toBe(true);
		expect(sessionManager.getSessionId()).not.toBe(sessionIdBeforeFork);
		// A fork keeps running the same session, so the fallback's work is still this session's.
		expect(session.servingModel).toEqual(servedBy(MINI, true));
	});

	it("keeps attribution on a served fallback while the next candidate is unproven", async () => {
		const { session } = h.fallback({
			chains: [MINI, FLASH],
			settings: { "retry.maxRetries": 1 },
			respond: (model, { attempt }) =>
				sel(model) === MINI && attempt === 0
					? { content: ["candidate A did the work"] }
					: { throw: OVERLOADED_503 },
		});

		await turn(session, "Fail over to candidate A");
		expect(session.servingModel).toEqual(servedBy(MINI, true));

		// `model_changed` fans out synchronously from inside the swap: the window where the incoming
		// candidate could inherit the previous one's proof.
		const servingAtModelChange: Array<ServingModel | undefined> = [];
		session.subscribe(event => {
			if (event.type === "model_changed") servingAtModelChange.push(session.servingModel);
		});
		await turn(session, "Advance to candidate B and die there");

		expect(sel(session.model!)).toBe(FLASH);
		expect(session.servingModel).toEqual(servedBy(MINI, true));
		expect(servingAtModelChange.length).toBeGreaterThan(0);
		for (const serving of servingAtModelChange) expect(serving?.selector).not.toBe(FLASH);
	});

	// A usage-aware fallback is applied before a request and never increments the retry counter, so
	// gating "served" on a retry saga hid it for the whole session.
	it("reports a usage-aware fallback selector without any retry saga", async () => {
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic"
				? {
						state: "depleted",
						accounts: [{ ...account(1, "depleted"), resetsAt: Date.parse("2030-01-02T03:04:05Z") }],
					}
				: { state: "healthy", accounts: [] },
		);
		const { session, sessionManager, requested, events } = h.fallback({
			chains: [MINI],
			settings: { "retry.usageAwareFallback": true },
		});

		await turn(session, "Work on the healthy model");

		expect(requested).toEqual([MINI]);
		const fallbacks = events("retry_fallback_applied");
		expect(fallbacks).toHaveLength(1);
		expect(fallbacks[0].reason).toMatch(/preflight/i);
		expect(fallbacks[0].reason).toMatch(/no request.*source model/i);
		expect(session.servingModel).toEqual(servedBy(MINI, true));
		// #13240: the transcript alone attributes the switch, with what the live event carried.
		const fallbackChange = sessionManager
			.getEntries()
			.find(entry => entry.type === "model_change" && entry.resolvedModelIsFallback === true);
		expect(fallbackChange).toMatchObject({
			model: MINI,
			fallback: { from: SONNET, trigger: "usage-preflight", reason: fallbacks[0].reason },
		});
	});

	it("returns to the model a usage fallback left once its usage reads healthy, even before its reported reset", async () => {
		const advance = frozenClock();
		const hour = 60 * 60_000;
		const firstReset = Date.now() + hour;
		let anthropic: ModelUsageHealth = {
			state: "depleted",
			accounts: [account(1, "depleted", { resetsAt: firstReset })],
		};
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic" ? anthropic : { state: "healthy", accounts: [] },
		);
		const { session, requested, events } = h.fallback({ chains: [MINI], settings: USAGE_AWARE });

		await turn(session, "Work on the fallback");
		expect(session.preferredModel).toEqual({ selector: SONNET, returns: true, resetsAt: firstReset });
		expect(events("retry_fallback_applied")[0].reason).toMatch(/returns to it once its usage recovers/);

		advance(hour);
		const secondReset = Date.now() + hour;
		anthropic = {
			state: "reserve",
			accounts: [account(1, "reserve", { remainingFraction: 0.05, resetsAt: secondReset })],
		};
		await turn(session, "Still inside the reserve after the reset");
		expect(session.preferredModel?.resetsAt).toBe(secondReset);

		anthropic = { state: "healthy", accounts: [account(1, "healthy", { remainingFraction: 0.9 })] };
		await turn(session, "Back on the preferred model");

		expect(requested).toEqual([MINI, MINI, SONNET]);
		expect(session.preferredModel).toBeUndefined();
		expect(session.servingModel).toEqual(servedBy(SONNET, false));
		expect(events("notice").map(event => event.message)).toEqual([`Back on ${SONNET}: its usage recovered.`]);
	});

	it("keeps the fallback model exactly once it is picked explicitly", async () => {
		const advance = frozenClock();
		let anthropic: ModelUsageHealth = { state: "depleted", accounts: [account(1, "depleted")] };
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic" ? anthropic : { state: "healthy", accounts: [] },
		);
		const { session, requested } = h.fallback({ chains: [MINI], settings: USAGE_AWARE });

		await turn(session, "Work on the fallback");
		await session.setModelTemporary(bundled(MINI));
		expect(session.preferredModel).toBeUndefined();
		advance(60 * 60_000);
		anthropic = { state: "healthy", accounts: [account(1, "healthy", { remainingFraction: 0.9 })] };
		await turn(session, "Stay on the picked model");

		expect(requested).toEqual([MINI, MINI]);
	});

	it("returns from a rate-limit fallback after its cooldown in a new session", async () => {
		const advance = frozenClock();
		const { session, requested } = h.fallback({
			chains: [HAIKU],
			settings: { ...COOLDOWN_REVERT, "retry.maxRetries": 1 },
			respond: (model, { attempt }) =>
				sel(model) === SONNET && attempt === 0 ? RATE_LIMITED : { content: ["answer"] },
		});
		await turn(session, "Fall back on a rate limit");
		await session.newSession();
		advance(60 * 60_000);
		await turn(session, "Back on the primary");
		expect(requested).toEqual([SONNET, HAIKU, SONNET]);
	});

	it("returns from a new session's fallback to its own model, not the previous session's", async () => {
		let depleted = "anthropic";
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === depleted
				? { state: "depleted", accounts: [account(1, "depleted")] }
				: { state: "healthy", accounts: [] },
		);
		const { session, requested } = h.fallback({
			chains: { [SONNET]: [MINI], [MINI]: [HAIKU] },
			settings: USAGE_AWARE,
		});
		await turn(session, "Work on the fallback");
		await session.newSession();
		expect(session.preferredModel).toBeUndefined();
		depleted = "openai";
		await turn(session, "Fall back again");
		expect(session.preferredModel?.selector).toBe(MINI);
		depleted = "";
		await turn(session, "Return to this session's model");
		expect(requested).toEqual([MINI, HAIKU, MINI]);
	});

	it("keeps a usage fallback under the never revert policy", async () => {
		const advance = frozenClock();
		let anthropic: ModelUsageHealth = { state: "depleted", accounts: [account(1, "depleted")] };
		vi.spyOn(h.registry.authStorage.health, "model").mockImplementation(async provider =>
			provider === "anthropic" ? anthropic : { state: "healthy", accounts: [] },
		);
		const { session, requested } = h.fallback({
			chains: [MINI],
			settings: { ...USAGE_AWARE, "retry.fallbackRevertPolicy": "never" },
		});

		await turn(session, "Work on the fallback");
		expect(session.preferredModel).toEqual({ selector: SONNET, returns: false, resetsAt: undefined });
		advance(60 * 60_000);
		anthropic = { state: "healthy", accounts: [account(1, "healthy", { remainingFraction: 0.9 })] };
		await turn(session, "Stay on the fallback");

		expect(requested).toEqual([MINI, MINI]);
	});

	// A thinking-loop abort is a same-model resample signal, not a provider failure. It must not walk
	// `retry.fallbackChains` or park the selector on a cooldown (issue #8760).
	it("retries the same model on a thinking-loop error instead of switching via fallback", async () => {
		mockSchedulerWaitWithClock();
		const { session, requested, events } = h.fallback({
			chains: [MINI],
			settings: {
				"retry.baseDelayMs": 0,
				"retry.maxRetries": 2,
				"retry.modelFallback": true,
				"model.loopGuard.enabled": true,
			},
			respond: (model, { attempt }) =>
				attempt === 0 ? thinkingLoopErrorStream(model) : textStream(model, "Recovered on the same model."),
		});

		await turn(session, "Plan the ticket, then act");

		expect(requested).toEqual([SONNET, SONNET]);
		expect(sel(session.model!)).toBe(SONNET);
		expect(events("retry_fallback_applied")).toHaveLength(0);
		const retries = events("auto_retry_start");
		expect(retries).toHaveLength(1);
		expect(AIError.is(retries[0].errorId, AIError.Flag.ThinkingLoop)).toBe(true);
		expect(h.registry.isSelectorSuppressed(SONNET)).toBe(false);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "Recovered on the same model." }]);
	});

	// A chain entry that is a different selector string for the request already failing is not a
	// switch: the retry budget must still bound attempts (it used to reset on every failure).
	const GLM_5 = "openrouter/z-ai/glm-5.2";
	it.each([
		{
			name: "does not reset the retry budget for a chain entry that resolves to the failing model",
			entry: "openrouter/glm-5.2",
			session: {},
		},
		{
			// `:high` clamps back to the `low` ceiling already in use: the same request.
			name: "treats a chain entry clamped back to the current effort as no switch",
			entry: "openrouter/glm-5.2:high",
			session: { thinkingLevel: Effort.Low, thinkingLevelCeiling: Effort.Low },
		},
	])("$name", async ({ entry, session: sessionOptions }) => {
		mockSchedulerWaitWithClock();
		const { session, requested } = h.fallback({
			model: GLM_5,
			roles: {},
			chains: { [GLM_5]: [entry] },
			settings: { "retry.maxRetries": 2 },
			respond: () => ({ throw: "500 upstream is unwell" }),
			session: sessionOptions,
		});

		await turn(session, "Fail on a route that cannot recover");

		expect(requested.length).toBeLessThanOrEqual(1 + 2);
		expect(requested.every(selector => selector === GLM_5)).toBe(true);
		expect(lastAssistant(session).stopReason).toBe("error");
	});

	it("still switches to the same model on a different upstream route", async () => {
		const routedPrimary = parseModelPattern("openrouter/z-ai/glm-4.7@cerebras", [
			bundled("openrouter/z-ai/glm-4.7"),
		]).model;
		if (!routedPrimary) throw new Error("Expected routed OpenRouter primary to resolve");
		const routes: string[] = [];
		mockSchedulerWaitWithClock();
		const { session } = h.fallback({
			model: routedPrimary,
			roles: { default: "openrouter/z-ai/glm-4.7@cerebras" },
			chains: ["openrouter/z-ai/glm-4.7@chutes"],
			settings: { "retry.maxRetries": 2 },
			respond: model => {
				const route = (model.compat as { openRouterRouting?: { only?: string[] } } | undefined)?.openRouterRouting
					?.only?.[0];
				const requested = `${sel(model)}${route ? `@${route}` : ""}`;
				routes.push(requested);
				return requested === "openrouter/z-ai/glm-4.7@cerebras"
					? { throw: "500 upstream is unwell" }
					: { content: [`ok:${requested}`] };
			},
		});

		await turn(session, "Fail over to another route of the same model");

		expect(routes).toContain("openrouter/z-ai/glm-4.7@chutes");
		expect(lastAssistant(session).stopReason).not.toBe("error");
	});
});
