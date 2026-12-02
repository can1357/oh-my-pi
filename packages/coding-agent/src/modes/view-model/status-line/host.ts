import type { AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Tool, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import type { JobWidgetEntry } from "../../../tools/details/job-widget";
import type { CompactionBoundaries } from "../../../session/context-usage";
import type { StatusLineSettings, StatusResetExpiry } from "./types";

export interface StatusAccountIdentity {
	accountId?: string;
	email?: string;
	projectId?: string;
	orgId?: string;
	/**
	 * Durable credential row id, set when the identity is credential-scoped
	 * rather than OAuth-scoped (an API-key account carries no email/account
	 * identifiers to attribute by). Usage reports probed from stored rows
	 * carry the matching `metadata.credentialId`.
	 */
	credentialId?: number;
}

/** Nested repository selected as the active workspace context. */
export interface ActiveRepoContext {
	cwd: string;
	repoRoot: string;
	relativeRepoRoot: string;
	source: "single-direct-child-repo";
}

/** Why the next request rewrites the cached prompt prefix instead of reading it. */
export type PromptCacheColdReason =
	| { kind: "expired"; at: number }
	/** omp's warm refresh found the entry gone. */
	| { kind: "refresh-missed" }
	| { kind: "model"; from: string; to: string }
	| { kind: "thinking"; from: string; to: string }
	| { kind: "tools" }
	| { kind: "system-prompt" }
	| { kind: "retention" }
	| { kind: "compaction" };

/** omp's cache warmer as it concerns the entry. */
export interface PromptCacheWarming {
	/** `scheduled`: a refresh decision is armed; `refreshing`: a refresh was sent and is in flight. */
	state: "scheduled" | "refreshing" | "inactive";
	/** When the armed refresh decides. */
	nextWarmAt?: number;
	/** When warming gives up: the 30-minute idle window, or while streaming, when refreshing stops paying at current prices. */
	stopsAt?: number;
	/** Why nothing is scheduled. */
	reason?: string;
}

/** The provider's usage report on a reply: what it read from the prompt cache, 0 on a miss. */
export interface PromptCacheReport {
	/** Prompt tokens the provider reported reading from the cache. */
	cachedTokens: number;
	/** Prompt tokens the reply sent: input, cache read and cache write. */
	promptTokens: number;
}

/** Local cache policy and the provider's most recent cache report. */
export interface PromptCacheStatus {
	/** Expiry and invalidation verdict for the idle gate. Without a tracked expiry or invalidation,
	 * `promptCacheLook` displays `lastReply` instead: a warm entry can coexist with a reported miss. */
	state: "warm" | "cold";
	/** Why the entry is cold. A report without a cache entry is cold with no reason, like no entry at the idle gate. */
	reason?: PromptCacheColdReason;
	/** Read off the transcript of a reopened session, not a response this process saw: thinking level, tools and credential are unknown. */
	inferred: boolean;
	/** Retention tier the entry was written under: `short` (5m) or `long` (1h). */
	tier: "short" | "long";
	/** Send time of the last request that read or wrote the entry. */
	touchedAt: number;
	/** Lifetime after the last touch; undefined when omp tracks none for the provider (`prompt-cache-persistent`). */
	ttlMs?: number;
	/** When the entry lapses: its lifetime after the last touch, or later while a keepalive holds it. Undefined with `ttlMs`. */
	expiresAt?: number;
	/** Prompt tokens of the request that wrote or last read the entry: what a warm cache serves. */
	cachedTokens: number;
	/** Estimated prompt tokens of the next request. */
	nextTokens: number;
	/** The branch's newest reply's report, when that reply came from the entry's model and reported its prompt. */
	lastReply?: PromptCacheReport;
	/** Absent when the entry was inferred. */
	warming?: PromptCacheWarming;
}

/**
 * Where a session's active leaf sits in its tree, when that is anywhere but
 * the tip of a single line: after a rewind (turns wait below the leaf) or on
 * one branch of a fork. The `tree` segment shows it; a click opens `/tree`.
 */
export interface SessionTreePosition {
	/**
	 * The deepest fork the active path passes through: the path's branch there
	 * (1-based, oldest first) and how many branches it has. Only branches
	 * holding conversation count, besides the path's own.
	 */
	readonly branch?: { readonly index: number; readonly count: number };
	/**
	 * Turns on the newest continuation below the leaf, a partly rewound turn
	 * counting as one; 0 at a branch's tip.
	 */
	readonly ahead: number;
}

export interface StatusLineSession {
	state: { model?: Model; thinkingLevel?: ThinkingLevel; messages: readonly AgentMessage[] };
	model?: Model;
	messages?: readonly AgentMessage[];
	sessionFile?: string;
	isStreaming: boolean;
	isAutoThinking: boolean;
	contextUsageRevision?: number;
	systemPrompt?: readonly string[];
	agent?: { state?: { tools?: readonly Pick<Tool, "name" | "description" | "parameters">[] }; tokenizer?: unknown };
	skills?: readonly unknown[];
	compactionSpeculation?: "idle" | "running" | "armed";
	sessionManager: {
		getSessionName(): string | undefined;
		getSessionId(): string;
		/**
		 * The active leaf's place in the session tree; undefined at the tip of a
		 * session without forks. Returns the same object while it is unchanged.
		 */
		getTreePosition?(): SessionTreePosition | undefined;
		getUsageStatistics(): {
			input: number;
			output: number;
			cacheRead: number;
			cacheWrite: number;
			totalTokens: number;
			orchestrationInput: number;
			orchestrationOutput: number;
			orchestrationCacheRead: number;
			premiumRequests: number;
			cost: number;
			/** Portion of `cost` carried by completed subagent task results. */
			subagentCost?: number;
		};
		getAssistantCacheStatistics(): { input: number; cacheRead: number; cacheWrite: number };
	};
	modelRegistry: {
		isUsingSubscription(model: Model): boolean;
	};
	getContextUsage(): { tokens: number; contextWindow: number; percent: number | null } | undefined;
	autoResolvedThinkingLevel(): string | undefined;
	isFastModeActive(): boolean;
	/** Anthropic usage-limit label (`limit reached · wrapping up · resets 14:30`, `low priority until 14:30 · 62% left`). */
	getAnthropicSlowModeLabel?(): string | undefined;
	getPrewalkState?(): unknown;
	getAsyncJobSnapshot(): { running: readonly { type: string; agentId?: string }[] } | null | undefined;
	/** Widgets of the running background jobs, in job order; the jobs segment appends the freshest one's glance. */
	getRunningJobWidgets?(): readonly JobWidgetEntry[];
	getGoalModeState(): { goal?: { status: string; tokensUsed: number; tokenBudget?: number } } | undefined;
	getAdvisorStatusOverview?(): { configured: boolean; advisors: readonly { status: string; yielded: boolean }[] };
	getAdvisorCost?(): number;
	isAdvisorUsingSubscription?(): boolean;
	/**
	 * What the next request finds in the prompt cache at `nowMs`; undefined when there is nothing to reason about.
	 * `nextTokens` is the caller's current context token count, so the session need not recount it.
	 */
	getPromptCacheStatus?(nowMs: number, nextTokens?: number): PromptCacheStatus | undefined;
}

/**
 * Runtime services stay in the host; renderers only consume these capabilities.
 * `TSession` is the host's concrete session type (a structural superset of {@link StatusLineSession}).
 */
export interface StatusLineHost<TSession extends StatusLineSession = StatusLineSession> {
	getSettings(): StatusLineSettings;
	gitEnabled(): boolean;
	codexResetFireworksEnabled(): boolean;
	getSettingsRevision(): number;
	getSessionSettingsIdentity(session: TSession): unknown;
	getSessionSettingsRevision(session: TSession): number;
	goalStatusInFooter(session: TSession): boolean;
	activeAccount(session: TSession, provider: string): StatusAccountIdentity | undefined;
	/** Usage refresh interval in milliseconds (`usage.refreshInterval`); `null` when polling is off. */
	usageRefreshIntervalMs(): number | null;
	/**
	 * Advisor roster whose provider usage windows the cost segment may show
	 * instead of the token-imputed dollar amount: one entry per live advisor.
	 * Empty when no advisors run.
	 */
	getAdvisorUsageAccounts(session: TSession): readonly { provider: string; providerSessionId?: string }[];
	canFetchUsageReports(session: TSession): boolean;
	fetchUsageReports(session: TSession, signal: AbortSignal, background: boolean): Promise<unknown>;
	resolveActiveRepo(cwd: string): ActiveRepoContext | null;
	lookupPullRequest(cwd: string): Promise<{ stdout: string; exitCode: number }>;
	calculateTokensPerSecond(messages: readonly AgentMessage[], isStreaming: boolean): number | null;
	limitMatchesActiveAccount(report: UsageReport, limit: UsageLimit, identity: StatusAccountIdentity): boolean;
	classifyResetExpiry?(report: UsageReport, nowMs: number): StatusResetExpiry | undefined;
	/**
	 * One-line warning for saved resets anywhere in the pool that are about to expire.
	 * The host owns deduplication: a returned warning counts as shown, so each saved
	 * reset is warned about once, not once per refresh or conversation.
	 */
	resetExpiryNotice?(session: TSession, reports: readonly UsageReport[], nowMs: number): string | undefined;
	computeCompactionBoundaries(session: TSession, contextWindow: number, model?: Model): CompactionBoundaries | null;
}
