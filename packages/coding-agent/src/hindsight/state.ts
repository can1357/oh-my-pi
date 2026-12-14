import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { logger } from "@oh-my-pi/pi-utils";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { shortenPath } from "../utils/render-utils";
import { memoryNoticeErrorText } from "../memory-backend/messages";
import { findPersistedRecall, persistRecall } from "../memory-backend/recall-entry";
import type { MemoryPromptPreparation } from "../memory-backend/types";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";
import { resolveEditMode } from "../utils/edit-mode";
import {
	type AppendDocumentState,
	appendDocumentEntities,
	appendDocumentId,
	appendOperationId,
	appendRequestText,
	cutParts,
	findAppendState,
	findRetainedThrough,
	findUnfinishedRecord,
	fromCodes,
	newestPendingRecord,
	nextAppendWindow,
	persistAppendClaim,
	persistAppendMarker,
	persistRetainPosition,
	retainedEntryId,
	toCodes,
	type UnfinishedAppend,
	type UnfinishedRetain,
	unfinishedAppendOf,
	unfinishedRetainOf,
} from "./append-entry";
import { type BankScope, ensureBankExists, type HindsightBankSet } from "./bank";
import {
	type HindsightClientApi,
	HindsightError,
	hindsightRecordedServer,
	REJECTED_PAYLOAD_STATUSES,
	type RetainEntity,
} from "./client";
import type { HindsightConfig } from "./config";
import {
	composeRecallQuery,
	formatMemories,
	HINDSIGHT_RECALL_MAX_QUERY_TOKENS,
	type HindsightMessage,
	prepareRetentionTranscript,
	recallIncludeOptions,
	recallReferences,
	sliceLastTurnsByUserBoundary,
	truncateRecallQuery,
} from "./content";
import {
	ensureMentalModels,
	MENTAL_MODEL_FIRST_TURN_DEADLINE_MS,
	resolveSeedsForScope,
	tryLoadMentalModelsBlock,
} from "./mental-models";
import { type AppendExtractOptions, countUserTurns, extractMessages, retentionStart } from "./transcript";
import {
	type DrainResult,
	HindsightOutbox,
	type RetainInput,
	type TranscriptReceipt,
	type TranscriptRetain,
} from "./outbox";

/** `notice` source of Hindsight recall/retain failures; print mode writes these to stderr. */
export const HINDSIGHT_NOTICE_SOURCE = "Hindsight";

const RETAIN_FLUSH_BATCH_SIZE = 16;
const RETAIN_FLUSH_INTERVAL_MS = 5_000;
const RETAIN_RETRY_MAX_MS = 30 * 60 * 1000;
/** Delays of an append retain held behind an open operation: each later try waits the next, the last repeats. */
const HELD_RETAIN_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 32_000, 60_000];
/** Operation states after which an operation can no longer change its document. */
const FINAL_OPERATION_STATES: Record<string, "completed" | "lost"> = {
	completed: "completed",
	failed: "lost",
	cancelled: "lost",
	not_found: "lost",
};
const NO_PATTERNS: readonly string[] = [];
const MENTAL_MODEL_LOAD_TIMED_OUT = Symbol("mental-model-load-timed-out");

/**
 * Transcript retain requests: `auto` after a turn once `retainEveryNTurns` new turns
 * arrived, `remaining` at session end for any turns left, `forced` for `/memory enqueue`.
 */
type RetainKind = "auto" | "remaining" | "forced";
const RETAIN_KIND_RANK: Record<RetainKind, number> = { auto: 0, remaining: 1, forced: 2 };

interface RecallOutcome {
	context: string | null;
	ok: boolean;
}
/** The session a retain read and the scope it writes to: after each `await` it sends and writes nothing unless the state still holds that session. */
interface RetainOwnership {
	headerId: string | undefined;
	sessionFile: string | undefined;
	scope: string;
}
/**
 * How the bank answered one append-mode write: `sent` (accepted), `conflict` (409: its operation id
 * is in use, nothing was written), `no-text` (400 on an append to a bank that keeps no document
 * text) or `refused` (400, 413 or 422 otherwise).
 */
type AppendOutcome = "sent" | "conflict" | "no-text" | "refused";

/**
 * The repository path (`owner/name`) of a git remote URL in the `https://`, `ssh://` or
 * `git@host:` form, without userinfo and a trailing `.git`; undefined for any other form.
 */
function repositoryPath(remoteUrl: string | null | undefined): string | undefined {
	const trimmed = remoteUrl?.trim();
	if (!trimmed) return undefined;
	let repoPath: string | undefined;
	if (trimmed.includes("://")) {
		const url = URL.parse(trimmed);
		if (url && (url.protocol === "https:" || url.protocol === "http:" || url.protocol === "ssh:"))
			repoPath = url.pathname;
	} else {
		repoPath = /^(?:[^@/\s]+@)?[^:/\s]+:(.+)$/.exec(trimmed)?.[1];
	}
	const name = repoPath
		?.replace(/^\/+/, "")
		.replace(/\/+$/, "")
		.replace(/\.git$/, "");
	return name || undefined;
}
/**
 * What a subagent alias reads from its parent state: the routing it copies and the
 * snippets the developer prompt shows. A subagent worker holds a remote implementation
 * whose client and bank set are main's live ones.
 */
export interface HindsightSessionStateApi {
	readonly client: HindsightClientApi;
	readonly bankId: string;
	readonly retainTags?: string[];
	readonly recallTags?: string[];
	readonly recallTagsMatch?: "any" | "all" | "any_strict" | "all_strict";
	readonly config: HindsightConfig;
	readonly banksSet: HindsightBankSet;
	readonly lastRecallSnippet?: string;
	readonly mentalModelsSnippet?: string;
}

export interface HindsightSessionStateOptions {
	agentDir?: string;
	/** Session id used for retain-queue metadata. */
	sessionId: string;
	client: HindsightClientApi;
	bankId: string;
	/** Tags on project-scoped retains (transcripts and tool writes) — non-empty in per-project-tagged mode. Global tool writes omit them. */
	retainTags?: string[];
	/** Tag filter applied to every recall/reflect — non-empty in per-project-tagged mode. */
	recallTags?: string[];
	recallTagsMatch?: "any" | "all" | "any_strict" | "all_strict";
	config: HindsightConfig;
	session: AgentSession;
	banksSet: HindsightBankSet;
	lastRetainedTurn?: number;
	hasRecalledForFirstTurn?: boolean;
	/**
	 * When set, this entry is a subagent alias that reuses the parent's bank,
	 * scope, config, client, and banksSet. Aliases skip auto-recall and
	 * auto-retain — those run on the parent only — but the recall/retain/reflect
	 * tools resolve via the alias so they persist to the same bank as the parent.
	 */
	aliasOf?: HindsightSessionStateApi;
}

/**
 * Debounced delivery of tool-initiated `retain` calls owned by one Hindsight
 * session state. Items are persisted in the {@link HindsightOutbox} before
 * `enqueue` resolves; flushes deliver every pending event for this destination,
 * including ones earlier processes left behind.
 *
 * Auto-retain (`HindsightSessionState.retainSession`) is not queued: it submits a
 * full transcript as one large item and already runs `async: true` server-side.
 * Its session-end `remaining` run is the exception: the payload is persisted here
 * before the direct send, so a shutdown deadline can abort the send without
 * losing the turns.
 */
export class HindsightRetainQueue {
	readonly #state: HindsightSessionState;
	readonly #agentDir: string;
	#outbox?: HindsightOutbox;
	#timer?: NodeJS.Timeout;
	/** The in-flight drain; resolves `true` when it ended without a retryable failure or contention. */
	#flushing?: Promise<boolean>;
	#closed = false;
	/** Events this queue published since its last drain started. */
	#pending = 0;
	/** Consecutive drains stopped by a retryable failure; drives the retry backoff. */
	#failures = 0;

	constructor(state: HindsightSessionState, agentDir: string) {
		this.#state = state;
		this.#agentDir = agentDir;
	}

	/** Created on first use: states that never retain touch no disk. */
	#getOutbox(): HindsightOutbox {
		const state = this.#state;
		this.#outbox ??= new HindsightOutbox({
			agentDir: this.#agentDir,
			apiUrl: state.config.hindsightApiUrl!,
			bankId: state.bankId,
			apiToken: state.config.hindsightApiToken,
			client: state.client,
			ensureBank: () => ensureBankExists(state.client, state.bankId, state.config, state.banksSet),
		});
		return this.#outbox;
	}

	/** Resolves once every item is durable; rejects, queueing nothing, when it cannot be. */
	async enqueue(toolCallId: string, items: RetainInput[]): Promise<void> {
		if (this.#closed) {
			throw new Error("Hindsight retain queue is closed.");
		}
		const state = this.#state;
		if (items.some(item => item.scope === "global")) state.assertGlobalRetainAvailable();
		this.#pending += await this.#getOutbox().enqueue(
			{ sessionId: state.sessionId, toolCallId, context: state.config.retainContext, tags: state.retainTags },
			items,
		);
		if (this.#pending >= RETAIN_FLUSH_BATCH_SIZE) {
			void this.flush();
			return;
		}
		this.#schedule(RETAIN_FLUSH_INTERVAL_MS);
	}

	/**
	 * Persists a remaining-turn transcript before its direct send, replacing a pending
	 * snapshot of the same document. Deliberately not gated on {@link dispose}: the final
	 * retain runs on a disposed state (see `hindsight-auto-retain.test.ts`). Not counted in
	 * {@link #pending}: the direct send owns delivery, and a snapshot it leaves behind (aborted
	 * at the shutdown deadline) waits for the next start's drain, so a flush already in
	 * flight must not re-drain it alongside that send.
	 */
	persistTranscript(retain: TranscriptRetain): Promise<TranscriptReceipt> {
		return this.#getOutbox().enqueueTranscript(retain);
	}

	/** Drops the durable copy of a transcript its direct send delivered, unless a newer snapshot replaced it. */
	discardTranscript(receipt: TranscriptReceipt): Promise<void> {
		return this.#getOutbox().discard(receipt);
	}

	/** Drops any pending snapshot of a document a direct send just replaced with the live transcript. */
	discardDocument(sessionId: string, documentId: string): Promise<void> {
		return this.#getOutbox().discardDocument(sessionId, documentId);
	}

	/** Runs a direct send that supersedes a pending snapshot apart from this process's drains of the destination. */
	deliverExclusively<T>(deliver: () => Promise<T>): Promise<T> {
		return this.#getOutbox().deliverExclusively(deliver);
	}

	#schedule(delay: number): void {
		if (!this.#closed && !this.#timer) {
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				void this.flush();
			}, delay);
			// Don't pin the event loop alive just for a pending retain flush.
			this.#timer.unref?.();
		}
	}

	async flush(): Promise<void> {
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}

		if (this.#flushing) {
			// Coalesce: wait for the in-flight drain and any re-drain its owner starts, then
			// drain anything that landed after them so we don't strand items.
			let drained = true;
			while (this.#flushing) drained = await this.#flushing;
			if (drained && this.#pending > 0) await this.flush();
			return;
		}

		this.#pending = 0;
		this.#flushing = this.#drain();
		let drained: boolean;
		try {
			drained = await this.#flushing;
		} finally {
			this.#flushing = undefined;
		}
		// An event published after this drain took its outbox snapshot missed it. Drain it now
		// instead of waiting for another caller to flush, unless the drain failed or met
		// contention: the retry it scheduled picks the event up without bypassing its backoff.
		if (drained && this.#pending > 0) await this.flush();
	}

	/** Returns whether the drain ended without a retryable failure or contention; otherwise it scheduled a retry. */
	async #drain(): Promise<boolean> {
		const notice = (message: string) => this.#state.session.emitNotice("warning", message, HINDSIGHT_NOTICE_SOURCE);
		let outbox: HindsightOutbox;
		let result: DrainResult;
		try {
			outbox = this.#getOutbox();
			result = await outbox.drain();
		} catch (err) {
			const errorText = err instanceof Error ? err.message : String(err);
			logger.warn("Hindsight outbox drain failed", { bankId: this.#state.bankId, error: errorText });
			notice(
				`Hindsight outbox unavailable: ${memoryNoticeErrorText(errorText)}. Undelivered memories stay on disk.`,
			);
			this.#schedule(RETAIN_FLUSH_INTERVAL_MS);
			return false;
		}
		if (result.quarantined > 0) {
			notice(
				`${result.quarantined} Hindsight ${result.quarantined === 1 ? "memory" : "memories"} moved to ${shortenPath(outbox.quarantineDir)} (refused by the server, malformed, or undelivered for 7 days); review within 30 days.`,
			);
		}
		if (result.error === undefined) {
			this.#failures = 0;
			// Another holder owns this destination (draining it, sending a transcript directly, or
			// enqueueing a batch that may still roll back); events it did not list wait for us.
			if (result.busy) {
				this.#schedule(RETAIN_FLUSH_INTERVAL_MS);
				return false;
			}
			return true;
		}
		logger.warn("Hindsight retain delivery failed", {
			bankId: this.#state.bankId,
			kept: result.kept,
			error: result.error,
		});
		// One notice per outage, not per retry.
		if (++this.#failures === 1) {
			notice(
				`Memory retention failed; ${result.kept} ${result.kept === 1 ? "memory" : "memories"} kept in the Hindsight outbox for retry: ${memoryNoticeErrorText(result.error)}`,
			);
		}
		// Exponential backoff from the debounce interval; ±20% jitter spreads processes sharing an outage.
		const backoff = Math.min(RETAIN_RETRY_MAX_MS, RETAIN_FLUSH_INTERVAL_MS * 2 ** (this.#failures - 1));
		this.#schedule(Math.round(backoff * (0.8 + Math.random() * 0.4)));
		return false;
	}

	dispose(): void {
		this.#closed = true;
		if (this.#timer) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}
}

/**
 * Rolling hash of messages[0, to) for retention-cache validation (see #lastRetainedPrefixKey),
 * continued from `key` = the rolling hash of messages[0, from).
 */
function extendRetentionPrefixKey(key: string, messages: HindsightMessage[], from: number, to: number): string {
	for (let i = from; i < to; i++) {
		const m = messages[i];
		if (m === undefined) break;
		key = Bun.hash(`${key}\u0000${m.role}\u0000${m.content}\u0000${m.timestamp ?? ""}`).toString(36);
	}
	return key;
}

/** Per-session Hindsight runtime state owned by its AgentSession. */
export class HindsightSessionState implements HindsightSessionStateApi {
	/** Session id used for retain-queue metadata. */
	sessionId: string;
	client: HindsightClientApi;
	bankId: string;
	/** Tags on project-scoped retains (transcripts and tool writes) — non-empty in per-project-tagged mode. Global tool writes omit them. */
	retainTags?: string[];
	/** Tag filter applied to every recall/reflect — non-empty in per-project-tagged mode. */
	recallTags?: string[];
	recallTagsMatch?: "any" | "all" | "any_strict" | "all_strict";
	config: HindsightConfig;
	session: AgentSession;
	banksSet: HindsightBankSet;
	lastRetainedTurn: number;
	#lastRetainedMessageIndex: number = 0;
	#cachedTranscript: string = "";
	// Rolling hash of ALL messages in [0, #lastRetainedMessageIndex) at cache
	// time. The incremental full-session cache assumes the branch is append-only;
	// a rewind, branch switch, compaction, or in-place edit rewrites the prefix
	// without changing the session id. Re-hashing the current prefix at use time
	// makes the cache self-healing: on ANY prefix change (not just the boundary
	// message) we rebuild the full transcript instead of retaining stale content
	// or silently retaining nothing forever. Hashing is orders of magnitude
	// cheaper than the re-formatting this cache avoids.
	#lastRetainedPrefixKey: string = "";
	/** In-flight transcript retain run; see {@link #requestRetain}. */
	#retainRun?: Promise<void>;
	/** Retain requested while {@link #retainRun} is in flight; the strongest request wins. */
	#pendingRetain?: RetainKind;
	/** Cancels the pending `remaining` retain; see {@link retainRemainingTurns}. */
	#remainingSignal?: AbortSignal;
	/**
	 * User turns the transcript already held when tracking started (a resumed or branched
	 * session). A `remaining` retain does not count them as new: this process did not add them.
	 */
	#turnsAtTrackingStart = 0;
	/** Append mode: the bank's resolved `config.store_document_text`, read once before the first write. */
	#bankKeepsText?: boolean;
	/** Append mode: the next try of a retain held behind an open operation ({@link #holdAppendRetain}). */
	#heldRetainTimer?: NodeJS.Timeout;
	/** The strongest kind of the held retain, so its next try is as strong (a held `/memory enqueue` stays forced). */
	#heldRetainKind?: RetainKind;
	/** Tries of the held retain since a retain last ran through; picks the next delay. */
	#heldRetainTries = 0;
	/** The session a held retain belongs to: its next try sends nothing once the state holds another. */
	#heldRetainOwnership?: RetainOwnership;
	/** Metadata sources of `hindsight.retainMetadata` already logged as having no known form. */
	readonly #warnedMetadataSources = new Set<string>();
	#disposed = false;
	hasRecalledForFirstTurn: boolean;
	lastRecallSnippet?: string;
	#recallGeneration = 0;
	/** Cached `<mental_models>` block injected into developer instructions. */
	mentalModelsSnippet?: string;
	/** When the current bootstrap/boundary load settled; gates the first-turn race. */
	mentalModelsLoadedAt?: number;
	/**
	 * In-flight bootstrap or transcript-boundary load. `beforeAgentStartPrompt`
	 * awaits it on the first turn so a timely snapshot lands before generation,
	 * even though startup and transcript transitions remain non-blocking.
	 */
	mentalModelsLoadPromise?: Promise<void>;
	#mentalModelsLoadGeneration = 0;
	unsubscribe?: () => void;
	/** Alias states delegate persistence config to a primary parent state. */
	aliasOf?: HindsightSessionStateApi;
	readonly retainQueue: HindsightRetainQueue;

	constructor(options: HindsightSessionStateOptions) {
		this.sessionId = options.sessionId;
		this.client = options.client;
		this.bankId = options.bankId;
		this.retainTags = options.retainTags;
		this.recallTags = options.recallTags;
		this.recallTagsMatch = options.recallTagsMatch;
		this.config = options.config;
		this.session = options.session;
		this.banksSet = options.banksSet;
		this.lastRetainedTurn = options.lastRetainedTurn ?? 0;
		this.#lastRetainedMessageIndex = 0;
		this.#cachedTranscript = "";
		this.#lastRetainedPrefixKey = "";
		this.hasRecalledForFirstTurn = options.hasRecalledForFirstTurn ?? false;
		this.aliasOf = options.aliasOf;
		this.retainQueue = new HindsightRetainQueue(this, options.agentDir ?? getAgentDir());
		this.#turnsAtTrackingStart = this.#currentUserTurns();
	}

	/** User turns in the retention span of the current transcript. */
	#currentUserTurns(): number {
		const manager = this.session.sessionManager;
		const entries = manager?.getEntries?.();
		if (!entries) return 0;
		return countUserTurns(entries, retentionStart(entries, manager.getHeader?.()));
	}

	setSessionId(sessionId: string): void {
		if (this.sessionId !== sessionId) this.#recallGeneration++;
		this.sessionId = sessionId;
		this.#lastRetainedMessageIndex = 0;
		this.#cachedTranscript = "";
		this.#lastRetainedPrefixKey = "";
	}

	resetConversationTracking(): void {
		this.#recallGeneration++;
		this.lastRetainedTurn = 0;
		this.hasRecalledForFirstTurn = false;
		this.lastRecallSnippet = undefined;
		this.#lastRetainedMessageIndex = 0;
		this.#cachedTranscript = "";
		this.#lastRetainedPrefixKey = "";
		this.#turnsAtTrackingStart = this.#currentUserTurns();
	}

	/**
	 * Whether `scope: "global"` is enabled (`hindsight.globalScope`, off by default) and has a destination every
	 * project recalls: untagged memories in the shared bank. `per-project` scoping recalls only the project's own bank,
	 * so a global write there would never surface. Reads this state's config, which a subagent alias copies from its
	 * parent, so tool exposure and enforcement agree even after the live settings change.
	 */
	isGlobalRetainAvailable(): boolean {
		return this.config.globalScope && this.config.scoping !== "per-project";
	}

	/** Throws, naming the reason, unless {@link isGlobalRetainAvailable}. */
	assertGlobalRetainAvailable(): void {
		if (!this.config.globalScope) {
			throw new Error("Hindsight global scope is off; set hindsight.globalScope to true to enable it.");
		}
		if (this.config.scoping === "per-project") {
			throw new Error("Hindsight global scope requires global or per-project-tagged scoping.");
		}
	}

	/** Queues a tool-initiated retain; `scope: "global"` retains it untagged (see {@link assertGlobalRetainAvailable}). */
	async enqueueRetain(toolCallId: string, items: RetainInput[]): Promise<void> {
		await this.retainQueue.enqueue(toolCallId, items);
	}

	async flushRetainQueue(): Promise<void> {
		await this.retainQueue.flush();
	}

	async recallForContext(query: string, signal?: AbortSignal): Promise<RecallOutcome> {
		const generation = this.#recallGeneration;
		try {
			const response = await this.client.recall(this.bankId, query, {
				budget: this.config.recallBudget,
				maxTokens: this.config.recallMaxTokens,
				types: this.config.recallTypes.length > 0 ? this.config.recallTypes : undefined,
				tags: this.recallTags,
				tagsMatch: this.recallTagsMatch,
				include: recallIncludeOptions(this.config.recallReferenceKeys),
				signal,
			});
			if (signal?.aborted) return { context: null, ok: false };
			const results = response.results ?? [];
			if (results.length === 0) return { context: null, ok: true };
			const formatted = formatMemories(results, recallReferences(this.config.recallReferenceKeys, response));
			const block = `<memories>\n${this.config.recallPromptPreamble}\n\n${formatted}\n</memories>`;
			return { context: block, ok: true };
		} catch (err) {
			// A cancelled turn (Esc) is not a failure.
			if (signal?.aborted) return { context: null, ok: false };
			const errorText = err instanceof Error ? err.message : String(err);
			logger.warn("Hindsight: recall failed", { bankId: this.bankId, error: errorText });
			// A conversation reset or session switch since the request makes its failure stale.
			if (this.#recallGeneration === generation) {
				this.session.emitNotice(
					"warning",
					`Memory recall failed: ${memoryNoticeErrorText(errorText)}`,
					HINDSIGHT_NOTICE_SOURCE,
				);
			}
			return { context: null, ok: false };
		}
	}

	#sessionSourceTimestamp(): Date | undefined {
		const header = this.session.sessionManager?.getHeader?.();
		const timestamp = header?.timestamp;
		if (typeof timestamp !== "string") return undefined;
		const trimmed = timestamp.trim();
		if (!trimmed) return undefined;
		const parsed = new Date(trimmed);
		return Number.isNaN(parsed.getTime()) ? undefined : parsed;
	}

	/**
	 * Sends the transcript. `windowTurns` sizes the chunk in `last-turn` mode (default
	 * `retainEveryNTurns + retainOverlapTurns`); `signal` cancels a retain that has not
	 * been sent yet. `persist` marks the session-end remaining-turn retain: its payload
	 * is written to the outbox first, replacing a stale pending snapshot of the same
	 * document, so a shutdown deadline cannot drop it. `full-session` keeps its one
	 * session document, and every delivered send drops any pending snapshot of it;
	 * `last-turn` keys the document by the turns it covers, so a replay cannot
	 * overwrite a snapshot of a different turn range.
	 */
	async retainSession(
		messages: HindsightMessage[],
		options: {
			windowTurns?: number;
			signal?: AbortSignal;
			persist?: { firstTurn: number; lastTurn: number };
		} = {},
	): Promise<void> {
		const retainedAt = new Date();
		const sourceTimestamp = this.#sessionSourceTimestamp() ?? retainedAt;
		const retainFullWindow = this.config.retainMode === "full-session";
		const persist = options.persist;
		let documentId: string;
		let transcript: string;
		let nextCachedTranscript: string | undefined;
		let prefixKey = "";
		let hashedThrough = 0;

		if (retainFullWindow) {
			// Every snapshot, a persisted session-end one included, upserts the one session
			// document: it already holds every turn, so a second document would duplicate them.
			documentId = this.sessionId;
			const boundary = this.#lastRetainedMessageIndex;
			if (boundary <= messages.length) prefixKey = extendRetentionPrefixKey("", messages, 0, boundary);
			if (boundary > messages.length || prefixKey !== this.#lastRetainedPrefixKey) {
				this.#lastRetainedMessageIndex = 0;
				this.#cachedTranscript = "";
				this.#lastRetainedPrefixKey = "";
				prefixKey = "";
			}
			hashedThrough = this.#lastRetainedMessageIndex;
			const newMessages = messages.slice(hashedThrough);
			const { transcript: newPart } = prepareRetentionTranscript(newMessages, true, { includeTimestamps: true });
			if (!newPart) return;
			nextCachedTranscript = this.#cachedTranscript ? `${this.#cachedTranscript}\n\n${newPart}` : newPart;
			transcript = nextCachedTranscript;
		} else {
			const windowTurns = options.windowTurns ?? this.config.retainEveryNTurns + this.config.retainOverlapTurns;
			const target = sliceLastTurnsByUserBoundary(messages, windowTurns);
			// Key a persisted remaining retain by session and turn range instead of the wall
			// clock, so a replay after an aborted send replaces the same document on the server.
			documentId = persist
				? `${this.sessionId}-${persist.firstTurn}-${persist.lastTurn}`
				: `${this.sessionId}-${retainedAt.getTime()}`;
			this.#lastRetainedMessageIndex = 0;
			this.#cachedTranscript = "";
			this.#lastRetainedPrefixKey = "";
			const { transcript: windowTranscript } = prepareRetentionTranscript(target, true, { includeTimestamps: true });
			if (!windowTranscript) return;
			transcript = windowTranscript;
		}

		const tags = this.#transcriptTags();
		let persisted: TranscriptReceipt | undefined;
		if (persist) {
			// Write-ahead: the shutdown budget may abort the request (or this process) before
			// the server acknowledges it, and the outbox entry is what the next start drains.
			try {
				persisted = await this.retainQueue.persistTranscript({
					sessionId: this.sessionId,
					documentId,
					content: transcript,
					context: this.config.retainContext,
					tags: tags ?? [],
					timestamp: sourceTimestamp,
				});
			} catch (err) {
				logger.warn("Hindsight: could not persist the last turns before retaining", {
					bankId: this.bankId,
					error: String(err),
				});
			}
		}

		options.signal?.throwIfAborted();
		await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
		const send = async () => {
			options.signal?.throwIfAborted();
			await this.client.retain(this.bankId, transcript, {
				documentId,
				context: this.config.retainContext,
				metadata: { session_id: this.sessionId },
				tags,
				timestamp: sourceTimestamp,
				async: true,
				// Same mode as an outbox replay, so both paths overwrite the document identically.
				updateMode: "replace",
				signal: options.signal,
			});
			try {
				if (retainFullWindow) {
					// The live transcript holds every turn a pending snapshot of this document does, whoever
					// wrote it: replaying that snapshot later would replace this send with older content.
					await this.retainQueue.discardDocument(this.sessionId, documentId);
				} else if (persisted) {
					// Delivered directly: the durable copy is no longer needed. One a concurrent drain
					// already sent is simply gone; one a newer snapshot replaced stays for delivery.
					await this.retainQueue.discardTranscript(persisted);
				}
			} catch (err) {
				logger.warn("Hindsight: could not discard the outbox copy of a delivered transcript", {
					bankId: this.bankId,
					error: String(err),
				});
			}
		};
		// A drain sending an older snapshot of this document must not land after the live transcript,
		// nor start before the discard; until then its drains defer.
		if (retainFullWindow) await this.retainQueue.deliverExclusively(send);
		else await send();
		if (nextCachedTranscript !== undefined) {
			this.#cachedTranscript = nextCachedTranscript;
			// prefixKey hashes [0, hashedThrough) of this same snapshot; extend it instead of rehashing from 0.
			this.#lastRetainedPrefixKey = extendRetentionPrefixKey(prefixKey, messages, hashedThrough, messages.length);
			this.#lastRetainedMessageIndex = messages.length;
		}
	}

	/**
	 * Single-flight entry for transcript retains. At most one retain runs per session;
	 * requests arriving meanwhile coalesce into one follow-up that re-reads the session
	 * when it starts, so it carries the latest turns. A stronger request (forced over
	 * remaining over auto) wins over a pending weaker one. Resolves once the queue drains.
	 */
	#requestRetain(kind: RetainKind): Promise<void> {
		if (!this.#pendingRetain || RETAIN_KIND_RANK[kind] > RETAIN_KIND_RANK[this.#pendingRetain]) {
			this.#pendingRetain = kind;
		}
		// #drainRetains always awaits before returning, so its `finally` cannot clear
		// #retainRun before this assignment lands.
		this.#retainRun ??= this.#drainRetains();
		return this.#retainRun;
	}

	async #drainRetains(): Promise<void> {
		try {
			while (this.#pendingRetain) {
				const kind = this.#pendingRetain;
				this.#pendingRetain = undefined;
				if (kind === "forced") await this.#forceRetain();
				else await this.#retainIfDue(kind);
			}
		} finally {
			this.#retainRun = undefined;
		}
	}

	/**
	 * `auto`: retains once `retainEveryNTurns` user turns arrived since the last retain.
	 * `remaining`: retains any turns this process added since then, in `last-turn` mode
	 * only those plus the configured overlap. Outside `append` mode a `remaining` run persists
	 * its payload to the outbox before sending, so an abort only stops the direct send: the turns
	 * are delivered from the outbox on the next start. In `append` mode either sends what follows
	 * the scope's position ({@link #appendRetain}); a `remaining` run aborted before it starts
	 * sends nothing, and one aborted after it claimed its window leaves the claim in the session
	 * file for the session's next retain.
	 */
	async #retainIfDue(kind: "auto" | "remaining"): Promise<void> {
		if (!this.config.autoRetain) return;
		const signal = kind === "remaining" ? this.#remainingSignal : undefined;
		// Cheap gate first: most turn ends are not retain turns, so skip text extraction.
		const manager = this.session.sessionManager;
		const entries = manager.getEntries();
		const start = retentionStart(entries, manager.getHeader?.());
		const userTurns = countUserTurns(entries, start);
		const retainedThrough =
			kind === "remaining" ? Math.max(this.lastRetainedTurn, this.#turnsAtTrackingStart) : this.lastRetainedTurn;
		const newTurns = userTurns - retainedThrough;
		if (newTurns < (kind === "remaining" ? 1 : this.config.retainEveryNTurns)) return;
		if (this.config.retainMode === "append") {
			// Append mode has no outbox copy to write first, and its bank reads ignore the signal.
			if (signal?.aborted) return;
			const everyNTurns = kind === "remaining" ? newTurns : this.config.retainEveryNTurns;
			await this.#appendRetain(kind, userTurns, everyNTurns, signal);
			return;
		}
		const messages = extractMessages(entries, start);
		if (messages.length === 0) return;

		try {
			await this.retainSession(
				messages,
				kind === "remaining"
					? {
							windowTurns: newTurns + this.config.retainOverlapTurns,
							signal,
							persist: { firstTurn: retainedThrough + 1, lastTurn: userTurns },
						}
					: undefined,
			);
			this.lastRetainedTurn = userTurns;
			if (this.config.debug) {
				logger.debug("Hindsight: auto-retain succeeded", {
					providerSessionId: this.sessionId,
					bankId: this.bankId,
					kind,
					userTurns,
					messages: messages.length,
				});
			}
		} catch (err) {
			// An abort still persisted the payload; it is not a failure and the next start drains it.
			if (signal?.aborted) return;
			logger.warn("Hindsight: auto-retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	/**
	 * The retain a turn's end (`agent_end`, or a yielded `agent_pause`) asks for: it runs once
	 * `retainEveryNTurns` user turns have passed since the last one, after any in-flight retain settles.
	 */
	maybeRetainOnAgentEnd(): Promise<void> {
		return this.#requestRetain("auto");
	}

	/**
	 * `/memory enqueue`, after any in-flight retain settles: rebuilds retention for the current
	 * session; in `append` mode sends the document whole, once its open operations are final.
	 */
	forceRetainCurrentSession(): Promise<void> {
		return this.#requestRetain("forced");
	}

	/**
	 * Session end: retains the user turns added since the last auto-retain. Auto-retain waits
	 * for `retainEveryNTurns` new turns, so without this a session shorter than that never
	 * reaches the bank and a longer one loses its last turns. Honors `autoRetain`; subagent
	 * aliases, which never auto-retain, do nothing. Aborting `signal` cancels the retain,
	 * also mid-request; outside `append` mode the turns are already in the outbox and the
	 * next start sends them.
	 */
	retainRemainingTurns(signal?: AbortSignal): Promise<void> {
		if (this.aliasOf) return Promise.resolve();
		this.#remainingSignal = signal;
		return this.#requestRetain("remaining");
	}

	async #forceRetain(): Promise<void> {
		const manager = this.session.sessionManager;
		const entries = manager.getEntries();
		const start = retentionStart(entries, manager.getHeader?.());
		if (this.config.retainMode === "append") {
			await this.#appendRetain("forced", countUserTurns(entries, start), this.config.retainEveryNTurns);
			return;
		}
		const messages = extractMessages(entries, start);
		if (messages.length === 0) return;
		// Forced retains are user-initiated rebuilds (`/memory enqueue`): drop the
		// incremental cache so the full transcript is reformatted and resent even
		// when no new messages arrived since the last auto-retain — otherwise a
		// rebuild could never recover an upstream document that was deleted or a
		// previous async retain that never materialized.
		this.#lastRetainedMessageIndex = 0;
		this.#cachedTranscript = "";
		this.#lastRetainedPrefixKey = "";
		try {
			await this.retainSession(messages);
			this.lastRetainedTurn = messages.filter(m => m.role === "user").length;
		} catch (err) {
			logger.warn("Hindsight: forced retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	/**
	 * An append-mode retain: each message after the scope's position goes to the session's one
	 * document of the scope ({@link appendDocumentId}), as one async write with its own
	 * `operation_id`. A document's first write, a write after `/memory enqueue` (`forced`) or after
	 * the client lost track of what the document holds (`replaceNext`), and every write to a bank
	 * that keeps no document text replaces the document with every claim's text; any other write
	 * appends. `everyNTurns` sizes the window of a session with no position; `signal` cancels a
	 * `remaining` retain before each flush and during its send. Runs inside {@link #drainRetains}.
	 *
	 * Each run first finishes every unfinished record of the scope ({@link #finishUnfinished}).
	 * A document has at most one open write: before a new write, the client reads each operation
	 * of the document that no read has shown final; while one is still open the run sends
	 * nothing, leaves the position where it is and tries again by itself ({@link #holdAppendRetain}).
	 * A lost operation (`failed`, `cancelled`, `not_found`) sets `replaceNext`. The claim is read
	 * and appended in one synchronous step, and sent once the session's storage holds it.
	 */
	async #appendRetain(kind: RetainKind, userTurns: number, everyNTurns: number, signal?: AbortSignal): Promise<void> {
		const sessionManager = this.session.sessionManager;
		const ownership = this.#retainOwnership(sessionManager);
		// A retry held for another session ends here: the state no longer holds that session.
		if (this.#heldRetainOwnership && !this.#ownsSession(sessionManager, this.#heldRetainOwnership)) {
			this.#clearHeldRetain();
		}
		const { headerId, scope } = ownership;
		this.#lastRetainedMessageIndex = 0;
		this.#cachedTranscript = "";
		this.#lastRetainedPrefixKey = "";
		if (!headerId) return;
		const forced = kind === "forced";
		const documentId = appendDocumentId(headerId, scope);
		const header = sessionManager.getHeader();
		const extract: AppendExtractOptions = {
			cwd: sessionManager.getCwd(),
			excludePatterns: this.config.retainExcludePatterns ?? NO_PATTERNS,
			editMode: resolveEditMode(this.session),
		};
		let replaceAll = forced;
		let sentMessages = 0;
		try {
			for (;;) {
				if (!(await this.#finishUnfinished(sessionManager, ownership, documentId, signal))) return;
				let entries = sessionManager.getEntries();
				let state = findAppendState(entries, scope, documentId);
				if (replaceAll) {
					replaceAll = false;
					if (state.written && !state.replaceNext) {
						state = { ...state, replaceNext: true };
						this.#writeAppendState(sessionManager, scope, documentId, state);
					}
				}
				let window = nextAppendWindow(entries, scope, everyNTurns, retentionStart(entries, header), extract);
				if (window.length === 0 && !(state.written && state.replaceNext)) break;

				await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
				const keepsText = await this.#readBankKeepsText();
				if (!this.#ownsSession(sessionManager, ownership)) return;
				if (state.openOperationIds.length > 0) {
					const read = await this.#readOperations(state.openOperationIds);
					if (!this.#ownsSession(sessionManager, ownership)) return;
					if (read.lost || read.open.length !== state.openOperationIds.length) {
						state = { ...state, openOperationIds: read.open, replaceNext: state.replaceNext || read.lost };
						this.#writeAppendState(sessionManager, scope, documentId, state);
					}
					if (read.open.length > 0) {
						this.#holdAppendRetain(kind, ownership);
						return;
					}
				}
				const metadata = await this.#resolveMetadata(extract.cwd);
				if (!this.#ownsSession(sessionManager, ownership)) return;

				// One synchronous step from here: read the window, claim it, then send.
				entries = sessionManager.getEntries();
				const start = retentionStart(entries, header);
				if (findUnfinishedRecord(entries, scope, start)) continue;
				const fresh = findAppendState(entries, scope, documentId);
				// Another retain wrote this document meanwhile: start over from what it left.
				if (fresh.lastOperationId !== state.lastOperationId) continue;
				state = { ...fresh, openOperationIds: [], replaceNext: fresh.replaceNext || state.replaceNext };
				window = nextAppendWindow(entries, scope, everyNTurns, start, extract);
				if (window.length === 0 && !(state.written && state.replaceNext)) break;
				const replace = state.replaceNext || !state.written || !keepsText;
				const transcript =
					window.length > 0
						? prepareRetentionTranscript(
								window.flatMap(record => record.messages),
								true,
								{ includeTimestamps: true },
							).transcript
						: null;
				const parts = transcript ? cutParts(transcript) : [];
				const text = appendRequestText(entries, scope, documentId, replace, parts);
				const lastEntryId = window.at(-1)?.entryId ?? retainedEntryId(entries, scope);
				if (!text || lastEntryId === undefined) {
					// Nothing left after the cut: the position still moves past the window.
					const last = window.at(-1);
					if (last) this.#writeAppendState(sessionManager, scope, documentId, state, last.entryId);
					break;
				}
				const operationId = appendOperationId(
					this.bankId,
					documentId,
					replace ? "replace" : "append",
					state.lastOperationId,
					text,
				);
				const files = [...new Set(window.flatMap(record => record.files))];
				const entities: RetainEntity[] = [
					...(this.config.retainEntityKeys ?? []).flatMap(key =>
						metadata[key] ? [{ text: metadata[key], type: key }] : [],
					),
					...files.map(file => ({ text: file, type: "file" })),
				];
				const firstEntry = window[0];
				const data = {
					version: 1 as const,
					scopeCodes: toCodes(scope),
					lastEntryCodes: toCodes(lastEntryId),
					documentCodes: toCodes(documentId),
					operationCodes: toCodes(operationId),
					replace,
					parts,
					sourceTime: this.#sessionSourceTimestamp()?.getTime() ?? Date.now(),
					sessionIdCodes: toCodes(headerId),
					metadata,
					entities,
					...(firstEntry ? { firstEntryCodes: toCodes(firstEntry.entryId) } : {}),
				};
				const entryId = persistAppendClaim(sessionManager, data);
				const claim: UnfinishedAppend = { data, entryId, lastEntryId, documentId, operationId };
				const outcome = await this.#sendAppendClaim(sessionManager, ownership, claim, false, signal);
				if (outcome === undefined) return;
				if (outcome === "sent") {
					for (const record of window) sentMessages += record.messages.length;
				}
			}
			this.#clearHeldRetain();
			this.lastRetainedTurn = userTurns;
			if (this.config.debug) {
				logger.debug(forced ? "Hindsight: forced retain succeeded" : "Hindsight: auto-retain succeeded", {
					providerSessionId: this.sessionId,
					bankId: this.bankId,
					documentId,
					kind,
					userTurns,
					messages: sentMessages,
				});
			}
		} catch (err) {
			if (signal?.aborted) return;
			logger.warn(forced ? "Hindsight: forced retain failed" : "Hindsight: auto-retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				documentId,
				error: String(err),
			});
		}
	}

	/**
	 * Sends again each unfinished record of the scope, as each becomes the newest, by its own
	 * mode's resend, until none is left: a `last-turn` record under its own document id, an append
	 * claim as it was claimed. An append claim of a document other than `currentDocument` is
	 * finished whole: when its operation turns out lost, one replace of that document follows
	 * here. False when this run must stop: a flush failed, the manager moved to another session,
	 * or another retain moved the position on.
	 */
	async #finishUnfinished(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		currentDocument: string,
		signal: AbortSignal | undefined,
	): Promise<boolean> {
		const repaired = new Set<string>();
		for (;;) {
			const entries = sessionManager.getEntries();
			const start = retentionStart(entries, sessionManager.getHeader());
			const record = findUnfinishedRecord(entries, ownership.scope, start);
			if (!record) return true;
			if (record.kind === "retain") {
				const unfinished = unfinishedRetainOf(entries, record);
				if (!(await this.#finishRetainRecord(sessionManager, ownership, unfinished, signal))) return false;
				continue;
			}
			const claim = unfinishedAppendOf(entries, record);
			const outcome = await this.#sendAppendClaim(sessionManager, ownership, claim, true, signal);
			if (outcome === undefined) return false;
			if (claim.documentId !== currentDocument && !repaired.has(claim.documentId)) {
				repaired.add(claim.documentId);
				this.#claimRepair(sessionManager, ownership.scope, claim);
			}
		}
	}

	/**
	 * Sends a `last-turn` window that its mode recorded and no marker finished, under its own
	 * document id and session id, which the bank replaces, then writes the `last-turn` marker that
	 * finishes it; a window the bank refuses with a definitive answer gets a marker that says
	 * `refused`. False when this run must stop.
	 */
	async #finishRetainRecord(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		unfinished: UnfinishedRetain,
		signal: AbortSignal | undefined,
	): Promise<boolean> {
		signal?.throwIfAborted();
		if (!(await this.#durable(sessionManager, ownership, unfinished.pendingEntryId))) return false;
		await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
		if (!this.#ownsPending(sessionManager, ownership, unfinished.pendingEntryId)) return false;
		let refused = false;
		try {
			await this.client.retain(this.bankId, unfinished.transcript, {
				documentId: unfinished.documentId,
				context: this.config.retainContext,
				metadata: { session_id: unfinished.sessionId },
				tags: this.#transcriptTags(),
				timestamp: new Date(unfinished.sourceTime),
				async: true,
				signal,
			});
		} catch (err) {
			if (!(err instanceof HindsightError) || !REJECTED_PAYLOAD_STATUSES.has(err.statusCode ?? 0)) throw err;
			logger.warn("Hindsight: retain refused by bank; passing over window", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				documentId: unfinished.documentId,
				status: err.statusCode,
				error: String(err),
			});
			refused = true;
		}
		if (!this.#mayComplete(sessionManager, ownership, unfinished.pendingEntryId, unfinished.lastEntryId))
			return false;
		persistRetainPosition(sessionManager, ownership.scope, unfinished.lastEntryId, {
			documentTime: unfinished.documentTime,
			refused,
			firstEntryId: unfinished.firstEntryId,
		});
		return true;
	}

	/**
	 * Sends `claim` as it was claimed (its joined parts, or for a replace every earlier claim's
	 * text and its own; its metadata; the document's entities so far), then records the answer in
	 * a marker while the claim is still the newest record of its scope. `resend`: the claim may
	 * have reached the bank before, so the document's open operations, its own included, are read
	 * after the answer. Undefined when this run must stop, sending or writing nothing more.
	 */
	async #sendAppendClaim(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		claim: UnfinishedAppend,
		resend: boolean,
		signal: AbortSignal | undefined,
	): Promise<AppendOutcome | undefined> {
		signal?.throwIfAborted();
		if (!(await this.#durable(sessionManager, ownership, claim.entryId))) return undefined;
		await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
		if (!this.#ownsPending(sessionManager, ownership, claim.entryId)) return undefined;
		const { data, documentId, operationId } = claim;
		const { scope } = ownership;
		const entries = sessionManager.getEntries();
		const at = entries.findIndex(entry => entry.id === claim.entryId);
		let outcome: AppendOutcome;
		try {
			await this.client.retain(
				this.bankId,
				appendRequestText(entries, scope, documentId, data.replace, data.parts, at),
				{
					documentId,
					context: this.config.retainContext,
					metadata: { ...data.metadata, session_id: fromCodes(data.sessionIdCodes) },
					tags: this.#transcriptTags(),
					timestamp: new Date(data.sourceTime),
					async: true,
					updateMode: data.replace ? "replace" : "append",
					operationId,
					entities: appendDocumentEntities(entries, scope, documentId, data.entities, at),
					signal,
				},
			);
			outcome = "sent";
		} catch (err) {
			if (!(err instanceof HindsightError)) throw err;
			outcome = await this.#appendRefusal(err, data.replace, documentId);
		}
		if (!this.#ownsPending(sessionManager, ownership, claim.entryId)) return undefined;
		const prior = findAppendState(sessionManager.getEntries(), scope, documentId);
		let open =
			outcome === "sent" || outcome === "no-text"
				? [...new Set([...prior.openOperationIds, operationId])]
				: prior.openOperationIds;
		let replaceNext = outcome === "conflict" || outcome === "no-text" || (prior.replaceNext && !data.replace);
		if (resend && open.length > 0) {
			const read = await this.#readOperations(open);
			open = read.open;
			replaceNext ||= read.lost;
		}
		if (!this.#mayComplete(sessionManager, ownership, claim.entryId, claim.lastEntryId)) return undefined;
		persistAppendMarker(sessionManager, {
			version: 1,
			scopeCodes: toCodes(scope),
			lastEntryCodes: toCodes(claim.lastEntryId),
			documentCodes: data.documentCodes,
			lastOperationCodes: data.operationCodes,
			openOperationCodes: open.map(toCodes),
			replaceNext,
			refused: outcome === "refused",
			...(outcome === "refused" && data.firstEntryCodes ? { firstEntryCodes: data.firstEntryCodes } : {}),
		});
		return outcome;
	}

	/**
	 * What a refused append-mode write means. 409: the operation id is in use, so the document
	 * is sent whole next. 400 on an append to a bank that, read again, keeps no document text:
	 * the document is sent whole once the write's own operation is final. Any other 400, 413 or
	 * 422 passes the window over. Every other failure is thrown: the claim stays unfinished.
	 */
	async #appendRefusal(err: HindsightError, replace: boolean, documentId: string): Promise<AppendOutcome> {
		const status = err.statusCode ?? 0;
		if (status === 409) {
			logger.warn("Hindsight: retain operation id in use; sending the document whole next", {
				bankId: this.bankId,
				documentId,
				error: String(err),
			});
			return "conflict";
		}
		if (!REJECTED_PAYLOAD_STATUSES.has(status)) throw err;
		if (status === 400 && !replace && !(await this.#readBankKeepsText(true))) return "no-text";
		logger.warn("Hindsight: retain refused by bank; passing over window", {
			providerSessionId: this.sessionId,
			bankId: this.bankId,
			documentId,
			status,
			error: String(err),
		});
		return "refused";
	}

	/**
	 * After a finished claim of a document that this run does not write, whose state now says
	 * `replaceNext` with no open operation: claims a replace of that document from this file's
	 * claims, which {@link #finishUnfinished} then sends (a whole-file copy repairing its parent's).
	 */
	#claimRepair(sessionManager: SessionManager, scope: string, claim: UnfinishedAppend): void {
		const entries = sessionManager.getEntries();
		const { documentId } = claim;
		const state = findAppendState(entries, scope, documentId);
		if (!state.replaceNext || state.openOperationIds.length > 0) return;
		if (findUnfinishedRecord(entries, scope, retentionStart(entries, sessionManager.getHeader()))) return;
		if (!entries.some(entry => entry.id === claim.lastEntryId)) return;
		const text = appendRequestText(entries, scope, documentId, true, []);
		if (!text) return;
		const operationId = appendOperationId(this.bankId, documentId, "replace", state.lastOperationId, text);
		persistAppendClaim(sessionManager, {
			...claim.data,
			lastEntryCodes: toCodes(claim.lastEntryId),
			operationCodes: toCodes(operationId),
			replace: true,
			parts: [],
			entities: [],
		});
	}

	/**
	 * Records `state` of `documentId` in a marker at the scope's position, or at `lastEntryId`
	 * (past a window the cut left empty). Writes nothing while a record of the scope is
	 * unfinished, since a marker would end it, or when the scope has no position entry.
	 */
	#writeAppendState(
		sessionManager: SessionManager,
		scope: string,
		documentId: string,
		state: AppendDocumentState,
		lastEntryId?: string,
	): void {
		const entries = sessionManager.getEntries();
		if (findUnfinishedRecord(entries, scope, retentionStart(entries, sessionManager.getHeader()))) return;
		const at = lastEntryId ?? retainedEntryId(entries, scope);
		if (at === undefined) return;
		persistAppendMarker(sessionManager, {
			version: 1,
			scopeCodes: toCodes(scope),
			lastEntryCodes: toCodes(at),
			documentCodes: toCodes(documentId),
			lastOperationCodes: toCodes(state.lastOperationId),
			openOperationCodes: state.openOperationIds.map(toCodes),
			replaceNext: state.replaceNext,
			refused: false,
		});
	}

	/** Reads each operation of `ids`: those still open, and whether any ended without its write applied. */
	async #readOperations(ids: readonly string[]): Promise<{ open: string[]; lost: boolean }> {
		const open: string[] = [];
		let lost = false;
		for (const id of ids) {
			let status: string | undefined;
			try {
				status = (await this.client.getOperation(this.bankId, id)).status;
			} catch (err) {
				logger.debug("Hindsight: operation read failed; it stays open", {
					bankId: this.bankId,
					operationId: id,
					error: String(err),
				});
				open.push(id);
				continue;
			}
			const final =
				status !== undefined && Object.hasOwn(FINAL_OPERATION_STATES, status)
					? FINAL_OPERATION_STATES[status]
					: undefined;
			if (final === undefined) open.push(id);
			else if (final === "lost") lost = true;
		}
		return { open, lost };
	}

	/** The bank's resolved `config.store_document_text`, read once per state, and again on `refresh`. */
	async #readBankKeepsText(refresh = false): Promise<boolean> {
		if (refresh || this.#bankKeepsText === undefined) {
			const response = await this.client.getBankConfig(this.bankId);
			this.#bankKeepsText = response.config?.store_document_text !== false;
		}
		return this.#bankKeepsText;
	}

	/**
	 * The values of `hindsight.retainMetadata` at this retain: `env:<NAME>` from the process's
	 * environment, `repository` (the `origin` remote's path) and `commit` (the head commit) from
	 * the working directory's git repository. A key with no value is left out, and a source of no
	 * known form is logged once and left out; `session_id` is the client's own.
	 */
	async #resolveMetadata(cwd: string): Promise<Record<string, string>> {
		const metadata: Record<string, string> = {};
		let repo: VcsGitRepo | null | undefined;
		const gitRepo = (): VcsGitRepo | null => {
			if (repo === undefined) repo = vcs.git(cwd);
			return repo;
		};
		for (const [key, source] of Object.entries(this.config.retainMetadata ?? {})) {
			if (key === "session_id") continue;
			let value: string | null | undefined;
			try {
				if (source.startsWith("env:")) value = Bun.env[source.slice("env:".length)];
				else if (source === "repository") value = repositoryPath(await gitRepo()?.remoteUrl("origin"));
				else if (source === "commit") value = gitRepo()?.headSync().commit;
				else {
					if (!this.#warnedMetadataSources.has(source)) {
						this.#warnedMetadataSources.add(source);
						logger.warn("Hindsight: retain metadata source has no known form; leaving its key out", {
							key,
							source,
						});
					}
					continue;
				}
			} catch (err) {
				logger.debug("Hindsight: retain metadata source gave no value", { key, source, error: String(err) });
				continue;
			}
			if (value) metadata[key] = value;
		}
		return metadata;
	}

	/**
	 * A retain held behind an open operation tries again by itself, after 2, 4, 8, 16 and 32
	 * seconds and then every minute, so the session's last turn reaches the document once the
	 * open write is final, with no further turn. A held `/memory enqueue` tries again as an
	 * enqueue, so its replace is sent with no further turn either. A retain that runs through
	 * clears it. The hold belongs to the session of `ownership`: once the state holds another
	 * session, its next try sends nothing and clears it, and so does a retain of another session.
	 */
	#holdAppendRetain(kind: RetainKind, ownership: RetainOwnership): void {
		if (!this.#heldRetainKind || RETAIN_KIND_RANK[kind] > RETAIN_KIND_RANK[this.#heldRetainKind]) {
			this.#heldRetainKind = kind;
		}
		this.#heldRetainOwnership = ownership;
		if (this.#disposed || this.#heldRetainTimer) return;
		const delay = HELD_RETAIN_DELAYS_MS[Math.min(this.#heldRetainTries, HELD_RETAIN_DELAYS_MS.length - 1)];
		this.#heldRetainTries++;
		this.#heldRetainTimer = setTimeout(() => {
			this.#heldRetainTimer = undefined;
			if (!this.#ownsSession(this.session.sessionManager, ownership)) {
				this.#clearHeldRetain();
				return;
			}
			void this.#requestRetain(this.#heldRetainKind ?? "auto");
		}, delay);
		this.#heldRetainTimer.unref?.();
	}

	#clearHeldRetain(): void {
		clearTimeout(this.#heldRetainTimer);
		this.#heldRetainTimer = undefined;
		this.#heldRetainTries = 0;
		this.#heldRetainKind = undefined;
		this.#heldRetainOwnership = undefined;
	}

	/** The session `sessionManager` holds now and this state's scope: what a retain checks it still owns. */
	#retainOwnership(sessionManager: SessionManager): RetainOwnership {
		return {
			headerId: sessionManager.getHeader()?.id,
			sessionFile: sessionManager.getSessionFile(),
			scope: this.#retainScope(),
		};
	}

	#ownsSession(sessionManager: SessionManager, ownership: RetainOwnership): boolean {
		return (
			sessionManager.getHeader()?.id === ownership.headerId &&
			sessionManager.getSessionFile() === ownership.sessionFile
		);
	}

	#ownsPending(sessionManager: SessionManager, ownership: RetainOwnership, pendingEntryId: string): boolean {
		return this.#ownsSession(sessionManager, ownership) && sessionManager.getEntry(pendingEntryId) !== undefined;
	}

	/** Waits until the session's storage holds `entryId`; false when the flush failed or the state left its session. */
	async #durable(sessionManager: SessionManager, ownership: RetainOwnership, entryId: string): Promise<boolean> {
		try {
			await sessionManager.flush();
		} catch (err) {
			logger.warn("Hindsight: session flush before retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
			return false;
		}
		return this.#ownsPending(sessionManager, ownership, entryId);
	}

	/**
	 * Whether a marker may complete the pending record `pendingEntryId`: the state still holds its
	 * session and the record, the record is still the newest counted one of the scope, and the
	 * session still holds its window's last entry, `lastEntryId`, with no marker naming a later one.
	 */
	#mayComplete(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		pendingEntryId: string,
		lastEntryId: string,
	): boolean {
		if (!this.#ownsPending(sessionManager, ownership, pendingEntryId)) return false;
		const entries = sessionManager.getEntries();
		if (newestPendingRecord(entries, ownership.scope) !== pendingEntryId) return false;
		const lastIndex = entries.findIndex(entry => entry.id === lastEntryId);
		return lastIndex !== -1 && lastIndex >= findRetainedThrough(entries, ownership.scope);
	}

	/**
	 * Identifies the server, bank and project tags a transcript retain writes to, so a position
	 * only counts for the same ones and a change of bank starts that bank's position afresh.
	 * `hindsight.conversationTags` stay out: changing them keeps the session's position and
	 * document instead of starting a document that resends turns already retained. Nothing in
	 * it derives from a credential: the record is written into the session, which is stored,
	 * copied and read wherever the transcript is.
	 */
	#retainScope(): string {
		return JSON.stringify(["hindsight", hindsightRecordedServer(this.config), this.bankId, this.retainTags ?? []]);
	}

	#transcriptTags(): string[] | undefined {
		const { conversationTags } = this.config;
		return conversationTags.length
			? [...new Set([...(this.retainTags ?? []), ...conversationTags])]
			: this.retainTags;
	}

	async beforeAgentStartPrompt(
		promptText: string,
		signal?: AbortSignal,
	): Promise<MemoryPromptPreparation | undefined> {
		if (this.config.mentalModelsEnabled && this.mentalModelsLoadPromise && this.mentalModelsLoadedAt === undefined) {
			await Promise.race([this.mentalModelsLoadPromise, Bun.sleep(MENTAL_MODEL_FIRST_TURN_DEADLINE_MS)]);
		}

		if (!this.config.autoRecall || this.hasRecalledForFirstTurn) return undefined;

		const latestPrompt = promptText.trim();
		if (!latestPrompt) return undefined;
		const generation = ++this.#recallGeneration;
		// Reuse this transcript's recall so a resumed session sends the same prompt. Hindsight
		// memories cannot be looked up by id, so changes since are not reported.
		const persisted = findPersistedRecall(this.session.sessionManager, this.#recallScope());
		if (persisted !== undefined) {
			return {
				context: persisted.text || undefined,
				commit: () => this.#commitRecall(generation, persisted.text, false),
			};
		}

		const history = extractMessages(this.session.sessionManager.getEntries());
		const queryMessages = [...history, { role: "user" as const, content: latestPrompt }];
		const query = composeRecallQuery(latestPrompt, queryMessages, this.config.recallContextTurns);
		const truncated = truncateRecallQuery(
			query,
			latestPrompt,
			this.config.recallMaxQueryChars,
			HINDSIGHT_RECALL_MAX_QUERY_TOKENS,
		);
		const { context, ok } = await this.recallForContext(truncated, signal);
		// A cancelled turn sends nothing, so the next prompt is still the first turn.
		if (signal?.aborted) return undefined;
		// A failed recall still consumes the first turn: a later success would change the cached system prompt (#21424).
		if (!ok) return { context: undefined, commit: () => this.#commitRecall(generation, "", false) };

		return {
			context: context ?? undefined,
			commit: () => this.#commitRecall(generation, context ?? "", true),
		};
	}

	/** Adopts a first-turn recall unless a newer turn or reset superseded it; `""` means it found nothing. */
	#commitRecall(generation: number, context: string, persist: boolean): boolean {
		if (this.#recallGeneration !== generation) return false;
		this.hasRecalledForFirstTurn = true;
		if (context) this.lastRecallSnippet = context;
		if (persist) persistRecall(this.session.sessionManager, this.#recallScope(), { text: context, memories: [] });
		return true;
	}

	/**
	 * Identifies the server, account, bank and tag filter a recall reads, so a persisted
	 * recall is only reused for the same ones. The account is a hash of the API token.
	 */
	#recallScope(): string {
		return JSON.stringify([
			"hindsight",
			this.config.hindsightApiUrl,
			Bun.hash(this.config.hindsightApiToken ?? "").toString(16),
			this.bankId,
			this.recallTags ?? [],
			this.recallTagsMatch ?? null,
		]);
	}

	async recallForCompaction(messages: HindsightMessage[], signal?: AbortSignal): Promise<string | undefined> {
		const lastUser = messages.findLast(m => m.role === "user");
		if (!lastUser) return undefined;

		const query = composeRecallQuery(lastUser.content, messages, this.config.recallContextTurns);
		const truncated = truncateRecallQuery(
			query,
			lastUser.content,
			this.config.recallMaxQueryChars,
			HINDSIGHT_RECALL_MAX_QUERY_TOKENS,
		);
		const { context } = await this.recallForContext(truncated, signal);
		return context ?? undefined;
	}

	async runMentalModelLoad(scope: BankScope): Promise<void> {
		if (!this.config.mentalModelsEnabled) return;
		const generation = ++this.#mentalModelsLoadGeneration;
		const previousSnippet = this.mentalModelsSnippet;
		this.mentalModelsLoadedAt = undefined;

		const bootstrap = (async () => {
			// Create/ensure the bank BEFORE the first mental-model POST so we don't
			// land `createMentalModel` against a bank the server has never seen —
			// that surfaces as a FK / 404 on Hindsight's side. `ensureBankExists`
			// is idempotent (PUT) and skips after the first call via `banksSet`.
			await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);

			// Seeding is opt-in (`hindsight.mentalModelAutoSeed`). Default behaviour is
			// read-only: we surface whatever models the operator has curated on the
			// bank, but we do NOT POST to create new ones unless they explicitly
			// asked. `/memory mm seed` remains the explicit-write entry point.
			if (this.config.mentalModelAutoSeed) {
				const seeds = resolveSeedsForScope(scope, this.config.scoping, this.config.mentalModelMaxTokens);
				if (seeds.length > 0) {
					await ensureMentalModels(this.client, this.bankId, seeds, this.config.debug);
				}
			}

			await this.#loadAndPublishMentalModels(generation, previousSnippet, "MM load");
		})();
		await this.#settleMentalModelsLoadWithinDeadline(bootstrap, generation, previousSnippet);
	}

	/**
	 * Starts a bounded reload for a new transcript without blocking the session
	 * transition. A result that misses the first-turn deadline is discarded so
	 * the previous snapshot stays frozen for the whole transcript.
	 */
	beginMentalModelsTranscriptReload(): void {
		if (!this.config.mentalModelsEnabled) return;
		const generation = ++this.#mentalModelsLoadGeneration;
		const previousSnippet = this.mentalModelsSnippet;
		this.mentalModelsLoadedAt = undefined;
		const reload = this.#settleMentalModelsLoadWithinDeadline(
			this.#loadAndPublishMentalModels(generation, previousSnippet, "MM transcript reload"),
			generation,
			previousSnippet,
		).catch(error => {
			if (generation === this.#mentalModelsLoadGeneration) {
				this.mentalModelsSnippet = previousSnippet;
				this.mentalModelsLoadedAt = Date.now();
			}
			logger.debug("Hindsight: mental-model transcript reload failed", { error: String(error) });
		});
		this.mentalModelsLoadPromise = reload;
	}

	async #settleMentalModelsLoadWithinDeadline(
		load: Promise<void>,
		generation: number,
		previousSnippet: string | undefined,
	): Promise<void> {
		const outcome = await Promise.race([
			load,
			Bun.sleep(MENTAL_MODEL_FIRST_TURN_DEADLINE_MS).then(() => MENTAL_MODEL_LOAD_TIMED_OUT),
		]);
		if (outcome !== MENTAL_MODEL_LOAD_TIMED_OUT || generation !== this.#mentalModelsLoadGeneration) return;

		// Invalidate the still-running load before restoring the stable snapshot.
		// SessionTools checks the same generation before committing a prompt build,
		// so a queued publication cannot rewrite the prefix after this deadline.
		this.#mentalModelsLoadGeneration++;
		this.mentalModelsSnippet = previousSnippet;
		this.mentalModelsLoadedAt = Date.now();
	}

	async #loadAndPublishMentalModels(
		generation: number,
		previousSnippet: string | undefined,
		reason: "MM load" | "MM reload" | "MM transcript reload",
	): Promise<void> {
		const result = await tryLoadMentalModelsBlock(
			this.client,
			this.bankId,
			this.config.mentalModelMaxRenderChars,
			this.recallTags,
		);
		if (generation !== this.#mentalModelsLoadGeneration) return;
		if (!result.ok) {
			this.mentalModelsLoadedAt = Date.now();
			return;
		}

		this.mentalModelsSnippet = result.block;
		const published = await this.#refreshBaseSystemPromptAfter(
			reason,
			() => generation === this.#mentalModelsLoadGeneration,
		);
		if (generation !== this.#mentalModelsLoadGeneration) return;
		if (!published) this.mentalModelsSnippet = previousSnippet;
		this.mentalModelsLoadedAt = Date.now();
	}

	async reloadMentalModels(): Promise<boolean> {
		if (this.aliasOf) return false;
		if (!this.config.mentalModelsEnabled) return false;
		const generation = ++this.#mentalModelsLoadGeneration;
		const previousSnippet = this.mentalModelsSnippet;
		await this.#loadAndPublishMentalModels(generation, previousSnippet, "MM reload");
		return generation === this.#mentalModelsLoadGeneration;
	}

	attachSessionListeners(): void {
		this.unsubscribe?.();
		this.unsubscribe = this.session.subscribe(event => {
			// The run's `agent_end` waits until no job, child agent or peer can resume it;
			// a yielded pause is the model finishing its turn while such work keeps the run
			// open. Non-yielded pauses continue the model's own work (retry, compaction).
			if (event.type === "agent_end" || (event.type === "agent_pause" && event.yielded)) {
				void this.maybeRetainOnAgentEnd();
				// Drain any queued tool-initiated retain calls now that the turn
				// is settled. The queue is also debounced/size-bounded, but
				// flushing here keeps the bank fresh between turns.
				void this.flushRetainQueue();
				// Mental models are deliberately NOT re-listed here. Rewriting the
				// cached <mental_models> block mid-session changes the base system
				// prompt bytes and busts the provider prompt-cache prefix (#11961).
				// The block is frozen for the current transcript — like local-memory
				// guidance after #3745 — so a background reflect applies when the
				// next transcript/session boundary reloads it. `/memory mm reload`
				// stays the explicit in-session invalidation.
			}
		});
	}

	dispose(): void {
		this.#recallGeneration++;
		this.#mentalModelsLoadGeneration++;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.retainQueue.dispose();
		this.#disposed = true;
		this.#clearHeldRetain();
	}

	async #refreshBaseSystemPromptAfter(
		reason: "MM load" | "MM reload" | "MM transcript reload",
		commitIf?: () => boolean,
	): Promise<boolean> {
		try {
			await this.session.refreshBaseSystemPrompt(commitIf);
			return !commitIf || commitIf();
		} catch (err) {
			logger.debug(`Hindsight: refreshBaseSystemPrompt after ${reason} failed`, { error: String(err) });
			return false;
		}
	}
}
