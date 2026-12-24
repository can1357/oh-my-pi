import { type Agent, type AgentMessage, type Tokenizer, tokenizerEncodingForModel } from "@oh-my-pi/pi-agent-core";
import {
	calculatePromptTokens,
	findTranscriptUsageAnchor,
	isTranscriptUsageAnchor,
	type SessionMessageEntry,
	usageTailStart,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model, ProviderResponseMetadata, Usage } from "@oh-my-pi/pi-ai";
import { type } from "@oh-my-pi/omptype";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";

import type { ContextUsage } from "../extensibility/extensions/types";
import { RemoteUsage } from "../thread/services/auth-remote";
import {
	computeNonMessageBreakdown,
	computeNonMessageTokens,
	computeSessionToolSchemaTokens,
	type NonMessageTokenSource,
} from "./context-usage";
import type { ContextUsageBreakdown, SessionStats } from "./agent-session-types";
import { getLatestCompactionEntry } from "./session-context";
import type { SessionEntry } from "./session-entries";
import type { SessionManager } from "./session-manager";
import { sameMessageContent, sessionMessagePersistenceKey } from "./turn-persistence";

/** Non-message accounting recorded with a provider prompt. */
interface NonMessageSnapshot {
	nonMessageTokens: number;
	/** Schema tokens inside `nonMessageTokens`; absent on snapshots that predate the field. */
	toolSchemaTokens?: number;
}

interface PendingContextSnapshot {
	promptTokens: number;
	nonMessageTokens: number;
	toolSchemaTokens: number;
	cutoffCount: number;
	/**
	 * Compaction epoch at rebase time. Distinguishes a genuinely fresh in-turn
	 * anchor (same epoch) from a post-cutoff anchor that predates a mid-run
	 * compaction (older epoch) so the latter never out-ranks this snapshot.
	 */
	epoch: number;
}

/** Capabilities the stats tracker borrows from its owning session. */
export interface SessionStatsTrackerHost {
	session: NonMessageTokenSource & { readonly settings?: Settings };
	agent: Agent;
	sessionManager: SessionManager;
	modelRegistry: ModelRegistry;
	model(): Model | undefined;
}

export interface AuthoritativeServerOccupancy {
	/** Server occupancy plus post-anchor additions, without local pruning deductions. */
	readonly tokens: number;
	readonly anchorMessage: AssistantMessage;
}

/** Whether this assistant has current server occupancy rather than billing or a local estimate. */
export function isAuthoritativeServerAnchor(
	message: AgentMessage | undefined,
	model: Pick<Model, "provider" | "id">,
): message is AssistantMessage & { usage: Usage & { contextTokens: number } } {
	if (message?.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") {
		return false;
	}
	if (message.provider !== model.provider || message.model !== model.id) return false;
	const tokens = message.usage?.contextTokens;
	return (
		typeof tokens === "number" &&
		Number.isFinite(tokens) &&
		tokens > 0 &&
		message.usage.contextTokensSource !== "estimate"
	);
}

/** Count only messages the server has not already included in the anchor's usage. */
export function countServerOccupancyTail(
	tokenizer: Tokenizer,
	messages: readonly AgentMessage[],
	anchorIndex: number,
): number {
	let tokens = 0;
	for (let index = usageTailStart(messages, anchorIndex); index < messages.length; index++) {
		tokens += tokenizer.countMessage(messages[index]);
	}
	return tokens;
}

function correctedPromptTokens(assistant: AssistantMessage): number {
	const providerPromptTokens = assistant.contextSnapshot?.promptTokens ?? calculatePromptTokens(assistant.usage);
	return Math.max(0, providerPromptTokens - (assistant.contextSnapshot?.historyRewriteTokensRemoved ?? 0));
}

function isUsageWindowBoundary(entry: SessionEntry): boolean {
	return (
		entry.type === "message" ||
		entry.type === "custom_message" ||
		entry.type === "branch_summary" ||
		entry.type === "compaction" ||
		entry.type === "reset_boundary"
	);
}

/** Index of the first entry in the active transcript window of `agent.state.messages`. */
function activeUsageWindowStart(branch: readonly SessionEntry[]): number {
	const latestCompaction = getLatestCompactionEntry(branch);
	const compactionIndex = latestCompaction ? branch.lastIndexOf(latestCompaction) : -1;
	let resetIndex = -1;
	for (let index = branch.length - 1; index > compactionIndex; index--) {
		if (branch[index].type === "reset_boundary") {
			resetIndex = index;
			break;
		}
	}
	if (resetIndex > compactionIndex) return resetIndex + 1;
	if (!latestCompaction) return 0;
	const firstKeptIndex = branch.findIndex(entry => entry.id === latestCompaction.firstKeptEntryId);
	let startIndex = firstKeptIndex >= 0 ? firstKeptIndex : compactionIndex + 1;
	while (startIndex > 0 && !isUsageWindowBoundary(branch[startIndex - 1])) startIndex--;
	return startIndex;
}

/** Billed calls omitted from the active messages: side requests and journaled failures. */
function forEachAdditionalUsage(
	branch: readonly SessionEntry[],
	activeMessages: readonly AgentMessage[],
	visit: (usage: Usage) => void,
): void {
	let liveErrors: Map<string, AssistantMessage[]> | undefined;
	for (let index = activeUsageWindowStart(branch); index < branch.length; index++) {
		const entry = branch[index];
		if (entry.type === "model_usage") {
			visit(entry.usage);
			continue;
		}
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const message = entry.message;
		// Count a failure as soon as it leaves the active messages. Waiting for
		// `retryRecovery` would dip the total mid-retry and charge goals twice.
		if (!message.usage || (message.stopReason !== "error" && !message.retryRecovery)) continue;

		// An attempt may still be live until retry or context rebuild. Index
		// these only when the journal actually contains a failed attempt.
		if (!liveErrors) {
			liveErrors = new Map();
			for (const live of activeMessages) {
				if (live.role !== "assistant" || !live.usage || (live.stopReason !== "error" && !live.retryRecovery))
					continue;
				const key = sessionMessagePersistenceKey(live)!;
				const bucket = liveErrors.get(key);
				if (bucket) bucket.push(live);
				else liveErrors.set(key, [live]);
			}
		}
		// Empty failures in the same millisecond can share a key and content.
		// As in session persistence, distinguish the terminal error by its text.
		const candidates = liveErrors.size && liveErrors.get(sessionMessagePersistenceKey(message)!);
		if (candidates) {
			const match = candidates.findIndex(
				live => live.errorMessage === message.errorMessage && sameMessageContent(live, message),
			);
			if (match >= 0) {
				candidates.splice(match, 1);
				continue;
			}
		}
		visit(message.usage);
	}
}

/** Computes session totals and tracks the in-flight context estimate. */
export class SessionStatsTracker {
	readonly #host: SessionStatsTrackerHost;
	#pendingContextSnapshot: PendingContextSnapshot | undefined;
	#contextUsageRevision = 0;
	#compactionEpoch = 0;

	constructor(host: SessionStatsTrackerHost) {
		this.#host = host;
	}

	get #tokenizer() {
		return this.#host.agent.tokenizer;
	}

	/** Tool-schema tokens the active model carries in its prompt. */
	#currentToolSchemaTokens(tokenizer = this.#tokenizer): number {
		const session = this.#host.session;
		return computeSessionToolSchemaTokens(session, tokenizer, session.settings?.revision);
	}

	/**
	 * Whether `assistant`'s provider-reported prompt tokens are in `tokenizer`'s
	 * units. A turn billed under another encoding (o200k before a switch to a
	 * Claude model) measures the same history in different tokens, often 1.5×
	 * apart on code, so usage counts locally until the new model reports its own.
	 * An unresolvable billing model keeps the anchor: unknown is not different.
	 */
	#sharesEncoding(assistant: AssistantMessage, tokenizer: Tokenizer): boolean {
		const active = this.#host.agent.state.model;
		if (assistant.provider === active?.provider && assistant.model === active.id) return true;
		const billed = this.#host.modelRegistry.find(assistant.provider, assistant.model);
		return billed === undefined || tokenizerEncodingForModel(billed) === tokenizer.encoding;
	}

	/**
	 * Anchored used-token arithmetic shared by every anchored branch: provider
	 * base + non-message change since the anchor + local tail + pending.
	 *
	 * Non-schema overhead only ever adds growth. Schema tokens move both ways:
	 * the provider base already contains every schema it was sent, so a roster
	 * shrink or a switch to a model that defers schemas must leave the base.
	 */
	#anchoredUsedTokens(
		base: number,
		anchor: NonMessageSnapshot,
		current: Required<NonMessageSnapshot>,
		tailFromIndex: number,
		activeMessages: readonly AgentMessage[],
		pendingTokens: number,
		tokenizer: Tokenizer,
	): number {
		const nonMessageDelta =
			anchor.toolSchemaTokens === undefined
				? Math.max(0, current.nonMessageTokens - anchor.nonMessageTokens)
				: Math.max(
						0,
						current.nonMessageTokens -
							current.toolSchemaTokens -
							(anchor.nonMessageTokens - anchor.toolSchemaTokens),
					) +
					current.toolSchemaTokens -
					anchor.toolSchemaTokens;
		return (
			Math.max(0, base + nonMessageDelta) +
			tokenizer.countMessages(activeMessages.slice(tailFromIndex)) +
			pendingTokens
		);
	}

	/**
	 * Token totals of {@link getSessionStats} without the message counts or the
	 * context breakdown — for per-turn accounting (goal budgets) that only
	 * needs the counters.
	 */
	getTokenTotals(): SessionStats["tokens"] {
		const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const addUsage = (usage: Usage): void => {
			tokens.input += usage.input;
			tokens.output += usage.output;
			tokens.reasoning += usage.reasoningTokens ?? 0;
			tokens.cacheRead += usage.cacheRead;
			tokens.cacheWrite += usage.cacheWrite;
			tokens.total += usage.totalTokens;
		};
		for (const message of this.#host.agent.state.messages) {
			if (message.role === "assistant") {
				if (message.usage) addUsage(message.usage);
			} else if (message.role === "toolResult" && message.toolName === "task") {
				const usage = taskToolUsage(message.details);
				if (usage) addUsage(usage);
			}
		}
		forEachAdditionalUsage(this.#host.sessionManager.getBranchView(), this.#host.agent.state.messages, addUsage);
		return tokens;
	}

	/** Returns aggregate message, token, and cost statistics for the session. */
	getSessionStats(): SessionStats {
		const state = this.#host.agent.state;
		let userMessages = 0;
		let assistantMessages = 0;
		let toolResults = 0;
		let toolCalls = 0;
		let totalInput = 0;
		let totalOutput = 0;
		let totalCacheRead = 0;
		let totalReasoning = 0;
		let totalCacheWrite = 0;
		let totalTokens = 0;
		let totalCost = 0;
		let totalPremiumRequests = 0;
		let creditCost = 0;
		let committedCreditCost = 0;
		let committedAcuCost = 0;
		let hasCredits = false;
		let tokensMissingCalls = 0;
		const routedModels: Record<string, number> = {};
		const editRejections: Record<string, number> = {};
		const addUsage = (usage: Usage): void => {
			totalInput += usage.input;
			totalOutput += usage.output;
			totalReasoning += usage.reasoningTokens ?? 0;
			totalCacheRead += usage.cacheRead;
			totalCacheWrite += usage.cacheWrite;
			totalTokens += usage.totalTokens;
			totalPremiumRequests += usage.premiumRequests ?? 0;
			totalCost += usage.cost.total;
			if (usage.tokensMissing) tokensMissingCalls++;
			const credits = usage.credits;
			if (credits !== undefined) {
				hasCredits = true;
				creditCost += credits.cost ?? 0;
				committedCreditCost += credits.committedCost ?? 0;
				committedAcuCost += credits.acuCost ?? 0;
			}
		};
		for (const message of state.messages) {
			if (message.role === "user") {
				userMessages++;
			} else if (message.role === "toolResult") {
				toolResults++;
				if (message.toolName === "task") {
					const usage = taskToolUsage(message.details);
					if (usage) addUsage(usage);
				} else if (message.toolName === "edit" && message.isError) {
					const { details } = message;
					if (details && typeof details === "object" && "errorKind" in details) {
						const kind = details.errorKind;
						if (typeof kind === "string") editRejections[kind] = (editRejections[kind] ?? 0) + 1;
					}
				}
			} else if (message.role === "assistant") {
				assistantMessages++;
				for (const content of message.content) {
					if (content.type === "toolCall") toolCalls++;
				}
				// Persisted and imported transcripts can predate usage metadata despite the current message type.
				const usage = message.usage;
				if (!usage) continue;
				addUsage(usage);
				if (message.upstreamModel !== undefined) {
					routedModels[message.upstreamModel] = (routedModels[message.upstreamModel] ?? 0) + 1;
				}
			}
		}
		forEachAdditionalUsage(this.#host.sessionManager.getBranchView(), state.messages, addUsage);
		return {
			sessionFile: this.#host.sessionManager.getSessionFile(),
			sessionId: this.#host.sessionManager.getSessionId(),
			userMessages,
			assistantMessages,
			toolCalls,
			toolResults,
			totalMessages: state.messages.length,
			tokens: {
				input: totalInput,
				output: totalOutput,
				reasoning: totalReasoning,
				cacheRead: totalCacheRead,
				cacheWrite: totalCacheWrite,
				total: totalTokens,
			},
			cost: totalCost,
			premiumRequests: totalPremiumRequests,
			...(tokensMissingCalls > 0 ? { tokensMissingCalls } : undefined),
			...(hasCredits
				? {
						credits: {
							cost: creditCost,
							committedCost: committedCreditCost,
							acuCost: committedAcuCost,
						},
					}
				: undefined),
			...(Object.keys(routedModels).length > 0 ? { routedModels } : undefined),
			...(Object.keys(editRejections).length > 0 ? { editRejections } : undefined),
			contextUsage: this.getContextUsage(),
		};
	}

	/** Resolves active context token count against provider anchors, pending snapshots, and live tail. */
	#computeUsedTokens(
		tokenizer: Tokenizer,
		current: Required<NonMessageSnapshot>,
		pendingMessages?: AgentMessage[],
	): { usedTokens: number; anchored: boolean } {
		const branchEntries = this.#host.sessionManager.getBranchView();
		const latestCompaction = getLatestCompactionEntry(branchEntries);
		const compactionIndex = latestCompaction ? branchEntries.lastIndexOf(latestCompaction) : -1;
		let usedTokens = 0;
		let anchored = false;
		const pendingTokens =
			pendingMessages && pendingMessages.length > 0 ? tokenizer.countMessages(pendingMessages) : 0;
		const pending = this.#pendingContextSnapshot;

		let anchorEntry: SessionMessageEntry | undefined;
		for (let index = branchEntries.length - 1; index > compactionIndex; index--) {
			const entry = branchEntries[index];
			if (entry.type !== "message" || !isTranscriptUsageAnchor(entry.message)) continue;
			anchorEntry = entry;
			break;
		}

		const activeMessages = this.#host.agent.state.messages;
		let anchorIndex = -1;
		let anchorAssistant: AssistantMessage | undefined;
		if (anchorEntry?.message.role === "assistant") {
			const assistant = anchorEntry.message;
			anchorIndex = activeMessages.indexOf(assistant);
			if (anchorIndex === -1) {
				anchorIndex = activeMessages.findIndex(
					message => message.role === "assistant" && message.timestamp === assistant.timestamp,
				);
			}
			// A branch-local shake may have credited this anchor without altering the journal row.
			const projected = activeMessages[anchorIndex];
			if (projected?.role === "assistant") anchorAssistant = projected;
		}

		const anchorEpoch = anchorAssistant?.contextSnapshot?.compactionEpoch ?? 0;
		const useAnchor =
			anchorAssistant !== undefined &&
			anchorIndex !== -1 &&
			(!pending || (anchorIndex >= pending.cutoffCount && anchorEpoch >= pending.epoch)) &&
			this.#sharesEncoding(anchorAssistant, tokenizer);
		if (useAnchor && anchorAssistant) {
			anchored = true;
			usedTokens = this.#anchoredUsedTokens(
				correctedPromptTokens(anchorAssistant),
				anchorAssistant.contextSnapshot ?? current,
				current,
				usageTailStart(activeMessages, anchorIndex),
				activeMessages,
				pendingTokens,
				tokenizer,
			);
		} else if (pending) {
			anchored = true;
			usedTokens = this.#anchoredUsedTokens(
				pending.promptTokens,
				pending,
				current,
				pending.cutoffCount,
				activeMessages,
				pendingTokens,
				tokenizer,
			);
		}

		if (!anchored && !pending && branchEntries.length === 0) {
			const liveAnchor = findTranscriptUsageAnchor(activeMessages);
			if (liveAnchor && this.#sharesEncoding(liveAnchor.message, tokenizer)) {
				usedTokens = this.#anchoredUsedTokens(
					correctedPromptTokens(liveAnchor.message),
					liveAnchor.message.contextSnapshot ?? current,
					current,
					usageTailStart(activeMessages, liveAnchor.index),
					activeMessages,
					pendingTokens,
					tokenizer,
				);
				anchored = true;
			}
		}
		if (!anchored) {
			usedTokens = current.nonMessageTokens + tokenizer.countMessages(activeMessages) + pendingTokens;
		}
		return { usedTokens, anchored };
	}

	/**
	 * Resolve the newest persisted server report after the last compaction or reset, never a pending snapshot.
	 * Aborted and failed turns carry no report, so they count as additions after the previous one. A newer
	 * estimate, another model's turn, or a rejection demanding a shorter history voids it instead.
	 */
	getServerManagedOccupancy(
		model: Pick<Model, "provider" | "id">,
		pendingMessages?: readonly AgentMessage[],
	): AuthoritativeServerOccupancy | undefined {
		const branch = this.#host.sessionManager.getBranchView();
		for (let index = branch.length - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry.type === "compaction" || entry.type === "reset_boundary") break;
			if (entry.type !== "message" || entry.message.role !== "assistant") continue;
			const anchorMessage = entry.message;
			if (
				anchorMessage.stopReason === "aborted" ||
				(anchorMessage.stopReason === "error" && anchorMessage.errorRequiresCompaction !== true)
			) {
				continue;
			}
			if (!isAuthoritativeServerAnchor(anchorMessage, model)) return undefined;
			const snapshot = anchorMessage.contextSnapshot;
			// A reopened session's process-local epoch restarts at zero.
			if (!((snapshot?.compactionEpoch ?? 0) >= this.#compactionEpoch)) return undefined;

			const messages = this.#host.agent.state.messages;
			let anchorIndex = messages.lastIndexOf(anchorMessage);
			if (anchorIndex < 0) {
				anchorIndex = messages.findLastIndex(
					message =>
						message.role === "assistant" &&
						message.timestamp === anchorMessage.timestamp &&
						message.model === anchorMessage.model &&
						message.provider === anchorMessage.provider,
				);
			}
			if (anchorIndex < 0) return undefined;

			const tokenizer = this.#tokenizer;
			let nonMessageGrowth = 0;
			if (snapshot) {
				const current = this.#currentNonMessageSnapshot(tokenizer);
				if (snapshot.toolSchemaTokens === undefined) {
					nonMessageGrowth = Math.max(0, current.nonMessageTokens - snapshot.nonMessageTokens);
				} else {
					const schemaDelta = current.toolSchemaTokens - snapshot.toolSchemaTokens;
					nonMessageGrowth =
						Math.max(0, schemaDelta) +
						Math.max(0, current.nonMessageTokens - snapshot.nonMessageTokens - schemaDelta);
				}
			}
			return {
				anchorMessage,
				tokens:
					anchorMessage.usage.contextTokens +
					nonMessageGrowth +
					countServerOccupancyTail(tokenizer, messages, anchorIndex) +
					(pendingMessages ? tokenizer.countMessages(pendingMessages) : 0),
			};
		}
		return undefined;
	}

	/** Returns the current provider-context token breakdown. */
	getContextBreakdown(options?: {
		contextWindow?: number;
		pendingMessages?: AgentMessage[];
	}): ContextUsageBreakdown | undefined {
		const rawContextWindow = options?.contextWindow ?? this.#host.model()?.contextWindow ?? 0;
		const contextWindow = Number.isFinite(rawContextWindow) && rawContextWindow > 0 ? rawContextWindow : 0;
		const tokenizer = this.#tokenizer;
		const revision = this.#host.session.settings?.revision;
		const { skillsTokens, instructionFilesTokens, toolsTokens, systemContextTokens, systemPromptTokens } =
			computeNonMessageBreakdown(this.#host.session, tokenizer, revision);
		const categoryNonMessageTokens =
			skillsTokens + instructionFilesTokens + toolsTokens + systemContextTokens + systemPromptTokens;
		const current = {
			nonMessageTokens: computeNonMessageTokens(this.#host.session, tokenizer, revision),
			toolSchemaTokens: toolsTokens,
		};
		const { usedTokens, anchored } = this.#computeUsedTokens(tokenizer, current, options?.pendingMessages);
		return {
			contextWindow,
			anchored,
			usedTokens,
			systemPromptTokens,
			systemToolsTokens: toolsTokens,
			systemContextTokens,
			instructionFilesTokens,
			skillsTokens,
			messagesTokens: Math.max(0, usedTokens - categoryNonMessageTokens),
		};
	}

	/** Returns current context tokens, capacity, and percentage. */
	getContextUsage(options?: { contextWindow?: number }): ContextUsage | undefined {
		const rawContextWindow = options?.contextWindow ?? this.#host.model()?.contextWindow ?? 0;
		const contextWindow = Number.isFinite(rawContextWindow) && rawContextWindow > 0 ? rawContextWindow : 0;
		const tokenizer = this.#tokenizer;
		const current = this.#currentNonMessageSnapshot(tokenizer);
		const { usedTokens } = this.#computeUsedTokens(tokenizer, current);
		return {
			tokens: usedTokens,
			contextWindow,
			percent: contextWindow > 0 ? (usedTokens / contextWindow) * 100 : 0,
		};
	}

	/** Monotonic revision for in-flight context snapshot changes. */
	get revision(): number {
		return this.#contextUsageRevision;
	}

	/**
	 * Monotonic compaction epoch, bumped whenever history is compacted. Stamped
	 * onto each assistant snapshot at record time so {@link getContextBreakdown}
	 * can reject a post-cutoff anchor whose usage predates the last compaction.
	 */
	get compactionEpoch(): number {
		return this.#compactionEpoch;
	}

	/**
	 * Non-message accounting for a provider response: the values captured for
	 * the in-flight request, or the current values when none is pending.
	 */
	nonMessageSnapshot(): Required<NonMessageSnapshot> {
		const pending = this.#pendingContextSnapshot;
		if (pending) return { nonMessageTokens: pending.nonMessageTokens, toolSchemaTokens: pending.toolSchemaTokens };
		return this.#currentNonMessageSnapshot();
	}

	#currentNonMessageTokens(tokenizer = this.#tokenizer): number {
		const session = this.#host.session;
		return computeNonMessageTokens(session, tokenizer, session.settings?.revision);
	}

	#currentNonMessageSnapshot(tokenizer = this.#tokenizer): Required<NonMessageSnapshot> {
		return {
			nonMessageTokens: this.#currentNonMessageTokens(tokenizer),
			toolSchemaTokens: this.#currentToolSchemaTokens(tokenizer),
		};
	}

	/** A held change may fold after prompt setup. Anchor the reply to the head this request captured. */
	capturePendingHead(): void {
		const pending = this.#pendingContextSnapshot;
		if (!pending) return;
		const tokenizer = this.#tokenizer;
		const nonMessageTokens = this.#currentNonMessageTokens(tokenizer);
		const toolSchemaTokens = this.#currentToolSchemaTokens(tokenizer);
		if (pending.nonMessageTokens === nonMessageTokens && pending.toolSchemaTokens === toolSchemaTokens) return;
		pending.promptTokens = Math.max(0, pending.promptTokens + nonMessageTokens - pending.nonMessageTokens);
		pending.nonMessageTokens = nonMessageTokens;
		pending.toolSchemaTokens = toolSchemaTokens;
		this.#contextUsageRevision++;
	}

	/** Copy the projected anchor snapshot and credit the prefix that the provider previously billed. */
	shakeAnchorSnapshot(
		assistant: AssistantMessage,
		tokensRemoved: number,
	): NonNullable<AssistantMessage["contextSnapshot"]> {
		const snapshot = assistant.contextSnapshot ?? {
			promptTokens: calculatePromptTokens(assistant.usage),
			...this.#currentNonMessageSnapshot(),
			compactionEpoch: this.#compactionEpoch,
		};
		return {
			...snapshot,
			historyRewriteTokensRemoved: (snapshot.historyRewriteTokensRemoved ?? 0) + Math.floor(tokensRemoved),
		};
	}

	/** Sets or clears the in-flight context snapshot. */
	setPendingSnapshot(snapshot: Omit<PendingContextSnapshot, "epoch" | "toolSchemaTokens"> | undefined): void {
		this.#pendingContextSnapshot = snapshot
			? { ...snapshot, toolSchemaTokens: this.#currentToolSchemaTokens(), epoch: this.#compactionEpoch }
			: undefined;
		this.#contextUsageRevision++;
	}

	/** Recomputes an in-flight snapshot after history is compacted or rewritten. */
	rebaseAfterCompaction(): void {
		this.#compactionEpoch++;
		if (!this.#pendingContextSnapshot) return;
		const tokenizer = this.#tokenizer;
		const nonMessageTokens = this.#currentNonMessageTokens(tokenizer);
		const messages = this.#host.agent.state.messages;
		this.setPendingSnapshot({
			promptTokens: nonMessageTokens + tokenizer.countMessages(messages),
			nonMessageTokens,
			cutoffCount: messages.length,
		});
	}

	/** Records provider usage headers against the credential that signed the request. */
	ingestProviderUsageHeaders(response: ProviderResponseMetadata, model?: Model): void {
		const provider = model?.provider;
		if (!provider) return;
		const { usage } = this.#host.modelRegistry.authStorage;
		const options = {
			sessionId: this.#host.agent.sessionId,
			baseUrl: this.#host.modelRegistry.getProviderBaseUrl?.(provider),
			responseStatus: response.status,
			credentialId: response.credentialId,
		};
		if (usage instanceof RemoteUsage) usage.recordHeaders(provider, response.headers, options);
		else usage.ingestHeaders(provider, response.headers, options);
	}
}

function taskToolUsage(details: unknown): Usage | undefined {
	if (!details || typeof details !== "object") return undefined;
	const usage = Reflect.get(details, "usage");
	return isUsage(usage) ? usage : undefined;
}

const UsageShape = type({
	input: "number",
	output: "number",
	cacheRead: "number",
	cacheWrite: "number",
	totalTokens: "number",
	cost: { total: "number" },
});

function isUsage(value: unknown): value is Usage {
	return UsageShape.allows(value);
}
