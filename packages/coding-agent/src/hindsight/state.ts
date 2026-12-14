import { logger } from "@oh-my-pi/pi-utils";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { shortenPath } from "../utils/render-utils";
import { memoryNoticeErrorText } from "../memory-backend/messages";
import { findPersistedRecall, persistRecall } from "../memory-backend/recall-entry";
import type { MemoryPromptPreparation } from "../memory-backend/types";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";
import { type BankScope, ensureBankExists, type HindsightBankSet } from "./bank";
import { type HindsightClientApi, HindsightError, hindsightRecordedServer, REJECTED_PAYLOAD_STATUSES } from "./client";
import type { HindsightConfig } from "./config";
import {
	composeRecallQuery,
	formatMemories,
	HINDSIGHT_RECALL_MAX_QUERY_TOKENS,
	type HindsightMessage,
	prepareRetentionTranscript,
	truncateRecallQuery,
} from "./content";
import {
	ensureMentalModels,
	MENTAL_MODEL_FIRST_TURN_DEADLINE_MS,
	resolveSeedsForScope,
	tryLoadMentalModelsBlock,
} from "./mental-models";
import {
	cutParts,
	findRetainedThrough,
	findUnfinishedRetain,
	newestRetainPending,
	nextDocumentTime,
	nextRetainWindow,
	persistRetainedThrough,
	persistRetainPending,
	toCodes,
} from "./retain-entry";
import { countUserTurns, extractMessages, retentionStart } from "./transcript";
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

interface RetainOwnership {
	headerId: string | undefined;
	sessionFile: string | undefined;
	scope: string;
}

interface RetainRequest {
	documentId: string;
	transcript: string;
	timestamp: Date;
	metadataSessionId: string;
	signal?: AbortSignal;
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
 * Transcript auto-retains (`HindsightSessionState.retainSession` in `full-session`
 * mode, `#retainSinceMarker` in `last-turn` mode) are not queued: each submits a
 * transcript as one item and already runs `async: true` server-side. Their
 * session-end `remaining` run is the exception: the payload is persisted here
 * before the direct send, so a shutdown deadline can abort the send without
 * losing the turns. In `last-turn` mode that covers the windows the run reached:
 * turns after an unfinished window it could not resend stay in the session file
 * for the session's next retain.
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
				signal,
			});
			if (signal?.aborted) return { context: null, ok: false };
			const results = response.results ?? [];
			if (results.length === 0) return { context: null, ok: true };
			const formatted = formatMemories(results);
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
	 * The `full-session` retain: sends the whole transcript as the session's one document, with
	 * its incremental cache (`last-turn` retains go through {@link #retainSinceMarker}); `signal`
	 * cancels a retain that has not been sent yet. `persist` marks the session-end remaining-turn
	 * retain: its payload is written to the outbox first, replacing a stale pending snapshot of the
	 * same document, so a shutdown deadline cannot drop it. Every snapshot, a persisted session-end
	 * one included, upserts the one session document, and every delivered send drops any pending
	 * snapshot of it.
	 */
	async retainSession(
		messages: HindsightMessage[],
		options: { signal?: AbortSignal; persist?: boolean } = {},
	): Promise<void> {
		const retainedAt = new Date();
		const sourceTimestamp = this.#sessionSourceTimestamp() ?? retainedAt;
		const boundary = this.#lastRetainedMessageIndex;
		let prefixKey = "";
		if (boundary <= messages.length) prefixKey = extendRetentionPrefixKey("", messages, 0, boundary);
		if (boundary > messages.length || prefixKey !== this.#lastRetainedPrefixKey) {
			this.#lastRetainedMessageIndex = 0;
			this.#cachedTranscript = "";
			this.#lastRetainedPrefixKey = "";
			prefixKey = "";
		}
		const hashedThrough = this.#lastRetainedMessageIndex;
		const newMessages = messages.slice(hashedThrough);
		const { transcript: newPart } = prepareRetentionTranscript(newMessages, true, { includeTimestamps: true });
		if (!newPart) return;
		const transcript = this.#cachedTranscript ? `${this.#cachedTranscript}\n\n${newPart}` : newPart;
		const request: RetainRequest = {
			documentId: this.sessionId,
			transcript,
			timestamp: sourceTimestamp,
			metadataSessionId: this.sessionId,
			signal: options.signal,
		};
		if (options.persist) await this.#persistTranscript(request);

		options.signal?.throwIfAborted();
		await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
		// A drain sending an older snapshot of this document must not land after the live transcript,
		// nor start before the discard; until then its drains defer.
		await this.retainQueue.deliverExclusively(async () => {
			options.signal?.throwIfAborted();
			await this.#postRetain(request);
			// The live transcript holds every turn a pending snapshot of this document does, whoever
			// wrote it: replaying that snapshot later would replace this send with older content.
			await this.#discardDelivered(() => this.retainQueue.discardDocument(this.sessionId, this.sessionId));
		});
		this.#cachedTranscript = transcript;
		// prefixKey hashes [0, hashedThrough) of this same snapshot; extend it instead of rehashing from 0.
		this.#lastRetainedPrefixKey = extendRetentionPrefixKey(prefixKey, messages, hashedThrough, messages.length);
		this.#lastRetainedMessageIndex = messages.length;
	}

	/**
	 * Sends the window a pending record holds ({@link #retainSinceMarker}). `persist`, set for a
	 * `remaining` retain, first writes the window to the outbox under the record's document and
	 * session ids, so an abort stops only the direct send and the next start replays that same
	 * document; a delivered send drops the copy. A window the bank refuses keeps its copy, which
	 * the outbox quarantines for review.
	 */
	async #sendPendingRetain(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		pendingEntryId: string,
		request: RetainRequest,
		persist: boolean,
	): Promise<"sent" | "refused" | "stale"> {
		const persisted = persist ? await this.#persistTranscript(request) : undefined;
		request.signal?.throwIfAborted();
		await ensureBankExists(this.client, this.bankId, this.config, this.banksSet);
		request.signal?.throwIfAborted();
		if (!this.#ownsPending(sessionManager, ownership, pendingEntryId)) return "stale";
		try {
			await this.#postRetain(request);
		} catch (err) {
			if (err instanceof HindsightError && REJECTED_PAYLOAD_STATUSES.has(err.statusCode ?? 0)) {
				logger.warn("Hindsight: retain refused by bank; passing over window", {
					providerSessionId: this.sessionId,
					bankId: this.bankId,
					documentId: request.documentId,
					status: err.statusCode,
					error: String(err),
				});
				return "refused";
			}
			throw err;
		}
		// Delivered directly: the durable copy is no longer needed. One a concurrent drain
		// already sent is simply gone; one a newer snapshot replaced stays for delivery.
		if (persisted) await this.#discardDelivered(() => this.retainQueue.discardTranscript(persisted));
		return "sent";
	}

	/**
	 * Write-ahead of a remaining-turn transcript: the shutdown budget may abort the request (or
	 * this process) before the server acknowledges it, and the outbox entry is what the next start
	 * drains. Undefined when the outbox cannot take it; the direct send still goes.
	 */
	async #persistTranscript(request: RetainRequest): Promise<TranscriptReceipt | undefined> {
		try {
			return await this.retainQueue.persistTranscript({
				sessionId: request.metadataSessionId,
				documentId: request.documentId,
				content: request.transcript,
				context: this.config.retainContext,
				tags: this.#transcriptTags() ?? [],
				timestamp: request.timestamp,
			});
		} catch (err) {
			logger.warn("Hindsight: could not persist the last turns before retaining", {
				bankId: this.bankId,
				error: String(err),
			});
			return undefined;
		}
	}

	async #discardDelivered(discard: () => Promise<void>): Promise<void> {
		try {
			await discard();
		} catch (err) {
			logger.warn("Hindsight: could not discard the outbox copy of a delivered transcript", {
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	/** Tags of a transcript retain: the retain tags plus `hindsight.conversationTags`, without duplicates. */
	#transcriptTags(): string[] | undefined {
		const { conversationTags } = this.config;
		return conversationTags.length
			? [...new Set([...(this.retainTags ?? []), ...conversationTags])]
			: this.retainTags;
	}

	async #postRetain({ documentId, transcript, timestamp, metadataSessionId, signal }: RetainRequest): Promise<void> {
		await this.client.retain(this.bankId, transcript, {
			documentId,
			context: this.config.retainContext,
			metadata: { session_id: metadataSessionId },
			tags: this.#transcriptTags(),
			timestamp,
			async: true,
			// Same mode as an outbox replay, so both paths overwrite the document identically.
			updateMode: "replace",
			signal,
		});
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
	 * `remaining`: retains once this process added a user turn since then. In `last-turn`
	 * mode either sends what no earlier retain sent ({@link #retainSinceMarker}).
	 * A `remaining` run persists its payload to the outbox before sending, so an abort only
	 * stops the direct send: the turns are delivered from the outbox on the next start. In
	 * `last-turn` mode that covers the windows the run reached; turns after an unfinished
	 * window it could not resend stay in the session file for the session's next retain.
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
		if (this.config.retainMode === "last-turn") {
			const everyNTurns = kind === "remaining" ? newTurns : this.config.retainEveryNTurns;
			await this.#retainSinceMarker(kind, userTurns, everyNTurns, signal);
			return;
		}
		const messages = extractMessages(entries, start);
		if (messages.length === 0) return;

		try {
			await this.retainSession(messages, { signal, persist: kind === "remaining" });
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
	 * session in `full-session` mode; in `last-turn` mode sends the last turns again plus
	 * anything no retain sent.
	 */
	forceRetainCurrentSession(): Promise<void> {
		return this.#requestRetain("forced");
	}

	/**
	 * Session end: retains the user turns added since the last auto-retain. Auto-retain waits
	 * for `retainEveryNTurns` new turns, so without this a session shorter than that never
	 * reaches the bank and a longer one loses its last turns. Honors `autoRetain`; subagent
	 * aliases, which never auto-retain, do nothing. Aborting `signal` cancels the retain,
	 * also mid-request; the turns are already in the outbox and the next start sends them.
	 * In `last-turn` mode that holds for the windows the run reached; turns after an
	 * unfinished window it could not resend stay in the session file for its next retain.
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
		if (this.config.retainMode === "last-turn") {
			await this.#retainSinceMarker("forced", countUserTurns(entries, start), this.config.retainEveryNTurns);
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
	 * A `last-turn` retain: sends what no earlier retain to this scope sent, as one new
	 * document, then appends a marker naming the last entry it sent ({@link nextRetainWindow}).
	 * `forced` (`/memory enqueue`) also sends the last turns again. `everyNTurns` sizes the
	 * window of a session with no marker. A `remaining` retain writes each window to the outbox
	 * before its send ({@link #sendPendingRetain}); `signal` cancels its direct sends, so an
	 * abort leaves the window it reached in the outbox. Runs inside {@link #drainRetains}, so
	 * two turn ends never read the same marker.
	 *
	 * In the step that reads the window, it appends a pending record of that window
	 * ({@link persistRetainPending}), and it sends only once the session's storage holds the
	 * record, so a process that stops between the send and the marker leaves the window
	 * recorded. A record with no marker of its scope after it is an unfinished window
	 * ({@link findUnfinishedRetain}): a retain first sends its transcript again under the
	 * record's document id and session id, which the bank replaces, then takes its own window.
	 * The marker that completes a record ends it. That marker is written only while the record
	 * is still the newest record of its scope that counts and no marker names a later entry
	 * than its window's last; otherwise another retain has moved the position on, and this one
	 * stops. A window that the bank refuses with a definitive answer (400, 413 or 422) is
	 * logged and completed with a marker that says `refused`, so the messages after it still go.
	 */
	async #retainSinceMarker(
		kind: RetainKind,
		userTurns: number,
		everyNTurns: number,
		signal?: AbortSignal,
	): Promise<void> {
		const sessionManager = this.session.sessionManager;
		const ownership: RetainOwnership = {
			headerId: sessionManager.getHeader?.()?.id,
			sessionFile: sessionManager.getSessionFile?.(),
			scope: this.#retainScope(),
		};
		const { scope } = ownership;
		this.#lastRetainedMessageIndex = 0;
		this.#cachedTranscript = "";
		this.#lastRetainedPrefixKey = "";
		const persist = kind === "remaining";
		let sentMessages = 0;
		try {
			let entries = sessionManager.getEntries();
			let start = retentionStart(entries, sessionManager.getHeader?.());
			let unfinished = findUnfinishedRetain(entries, scope, start);
			while (unfinished) {
				if (!(await this.#durable(sessionManager, ownership, unfinished.pendingEntryId))) return;
				const outcome = await this.#sendPendingRetain(
					sessionManager,
					ownership,
					unfinished.pendingEntryId,
					{
						documentId: unfinished.documentId,
						transcript: unfinished.transcript,
						timestamp: new Date(unfinished.sourceTime),
						metadataSessionId: unfinished.sessionId,
						signal,
					},
					persist,
				);
				if (outcome === "stale") return;
				if (!this.#completeRetain(sessionManager, ownership, unfinished, outcome === "refused")) return;
				entries = sessionManager.getEntries();
				start = retentionStart(entries, sessionManager.getHeader?.());
				unfinished = findUnfinishedRetain(entries, scope, start);
			}
			const window = nextRetainWindow(entries, scope, {
				start,
				everyNTurns,
				overlapTurns: this.config.retainOverlapTurns,
				forced: kind === "forced",
			});
			const transcript = window
				? prepareRetentionTranscript(window.messages, true, { includeTimestamps: true }).transcript
				: null;
			if (window && transcript) {
				const retainedAt = Date.now();
				const sourceTime = this.#sessionSourceTimestamp()?.getTime() ?? retainedAt;
				const documentTime = nextDocumentTime(entries, retainedAt);
				const sendingId = this.sessionId;
				const pendingEntryId = persistRetainPending(sessionManager, {
					version: 1,
					scopeCodes: toCodes(scope),
					firstEntryCodes: toCodes(window.firstEntryId),
					lastEntryCodes: toCodes(window.lastEntryId),
					transcriptParts: cutParts(transcript),
					documentTime,
					sourceTime,
					sessionIdCodes: toCodes(sendingId),
				});
				if (!(await this.#durable(sessionManager, ownership, pendingEntryId))) return;
				const outcome = await this.#sendPendingRetain(
					sessionManager,
					ownership,
					pendingEntryId,
					{
						documentId: `${sendingId}-r-${documentTime}`,
						transcript,
						timestamp: new Date(sourceTime),
						metadataSessionId: sendingId,
						signal,
					},
					persist,
				);
				if (outcome === "stale") return;
				const completed = this.#completeRetain(
					sessionManager,
					ownership,
					{
						pendingEntryId,
						lastEntryId: window.lastEntryId,
						documentTime,
						firstEntryId: window.firstEntryId,
					},
					outcome === "refused",
				);
				if (!completed) return;
				if (outcome === "sent") sentMessages = window.messages.length;
			}
			this.lastRetainedTurn = userTurns;
			if (this.config.debug) {
				logger.debug(
					kind === "forced" ? "Hindsight: forced retain succeeded" : "Hindsight: auto-retain succeeded",
					{
						providerSessionId: this.sessionId,
						bankId: this.bankId,
						kind,
						userTurns,
						messages: sentMessages,
					},
				);
			}
		} catch (err) {
			if (signal?.aborted) return;
			logger.warn(kind === "forced" ? "Hindsight: forced retain failed" : "Hindsight: auto-retain failed", {
				providerSessionId: this.sessionId,
				bankId: this.bankId,
				error: String(err),
			});
		}
	}

	#ownsPending(sessionManager: SessionManager, ownership: RetainOwnership, pendingEntryId: string): boolean {
		return (
			sessionManager.getHeader?.()?.id === ownership.headerId &&
			sessionManager.getSessionFile?.() === ownership.sessionFile &&
			sessionManager.getEntry(pendingEntryId) !== undefined
		);
	}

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

	#completeRetain(
		sessionManager: SessionManager,
		ownership: RetainOwnership,
		pending: { pendingEntryId: string; lastEntryId: string; documentTime: number; firstEntryId?: string },
		refused = false,
	): boolean {
		if (!this.#ownsPending(sessionManager, ownership, pending.pendingEntryId)) return false;
		const entries = sessionManager.getEntries();
		if (newestRetainPending(entries, ownership.scope) !== pending.pendingEntryId) return false;
		const lastIndex = entries.findIndex(entry => entry.id === pending.lastEntryId);
		if (lastIndex === -1 || lastIndex < findRetainedThrough(entries, ownership.scope)) return false;
		persistRetainedThrough(sessionManager, ownership.scope, pending.lastEntryId, pending.documentTime, {
			refused,
			firstEntryId: pending.firstEntryId,
		});
		return true;
	}

	/**
	 * Identifies the server, bank and tags a transcript retain writes to, so a retain marker
	 * only counts for the same ones and a change of bank starts that bank's position afresh.
	 * The server is named without a key the URL's userinfo or query can carry
	 * ({@link hindsightRecordedServer}). Nothing in it derives from a credential: the marker
	 * is written into the session, which is stored, copied and read wherever the transcript is.
	 */
	#retainScope(): string {
		return JSON.stringify(["hindsight", hindsightRecordedServer(this.config), this.bankId, this.retainTags ?? []]);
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
