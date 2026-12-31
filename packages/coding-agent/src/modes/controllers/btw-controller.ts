import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { jsx, type JSXNode, type KeyEvent, type PasteEvent, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import type { RichTextPart, TspMenuEntry } from "@oh-my-pi/pi-wire";
import { logger, Snowflake, toError, withTimeout } from "@oh-my-pi/pi-utils";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import {
	type AgentViewSession,
	type AgentViewSessionManager,
	isLocalAgentSession,
	localObfuscator,
} from "../../session/agent-session-handle";
import type { DroppedPrompt } from "../../session/agent-session-types";
import {
	type BtwHistoryRecord,
	type BtwHistoryTurn,
	BtwHistoryStore,
	formatBtwConversation,
	getBtwCopyText,
	getBtwLatestTurn,
	getBtwRecordInject,
	getBtwTurnKey,
	getBtwTurns,
	resolveBtwInject,
} from "../../session/btw-history";
import {
	beginBtwTurn,
	btwHistoryMessages,
	btwPromptMessage,
	type BtwTurnStart,
	patchLatestBtwTurn,
	renderBtwSteerPrompt,
	runBtwTurn,
} from "../../session/btw-turn";
import { BTW_INJECT_MESSAGE_TYPE } from "../../session/messages";
import { AgentRegistry } from "../../registry/agent-registry";
import { capturePage } from "../../tools/browser/page-shot";
import { actionKey } from "../../ui/keys/hints";
import type { SideFigureOptions } from "../../ui/overlays/panels/btw-figures";
import { BtwHistoryPanel, btwHistorySheet } from "../../ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../ui/overlays/panels/btw-history-panel-model";
import { BtwPanel, BtwPanelState } from "../../ui/overlays/panels/btw-panel";
import type { SideThinkingDisplay } from "../../ui/overlays/panels/btw-thinking";
import { btwQuestionText } from "../../ui/overlays/panels/btw-question";
import { holdSettle, type OverlayHandle, type TranscriptBlock } from "../../ui/shell";
import "../../ui/styles/apps/screen/look";
import {
	type BtwAsideDelivery,
	type BtwAsideHandBack,
	BtwCard,
	type SideTurnMeta,
	showInAsideCard,
} from "../../ui/transcript/btw-aside";
import { copyToClipboard } from "../../utils/clipboard";
import { TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { replaceTabs } from "../../utils/text-width";
import { sideTernExe } from "../../tools/side-tern";
import { cfgBtwInject, cfgBtwTernActions, cfgSteeringTarget } from "../settings";
import type { InteractiveModeContext } from "../types";
import { sanitizeErrorLine } from "../view-model/chrome/error-block";
import { feedback } from "../view-model/chrome/status-notice";
import { BTW_INJECT_LABEL, type BtwInjectState } from "../view-model/overlays/btw-inject";
import type { BtwNoteAction, BtwNoteHost } from "../view-model/overlays/btw-note";

interface BtwRequest extends BtwTurnStart {
	abortController: AbortController;
	/** Plain-terminal docked `/btw` sheet state (unused for mid-turn `aside` spans). */
	panel?: BtwPanelState;
	question: string;
	images?: ImageContent[];
	leafId: string | null;
	sessionId: string;
	session: AgentViewSession;
	/** Manager of the view that asked; the request outlives focus changes. */
	sessionManager: AgentViewSessionManager;
	/** The focused subagent that was asked; undefined for main. */
	agentId: string | undefined;
	store: BtwHistoryStore;
	/** `store`'s key in {@link BtwController.#stores}. */
	storeKey: string;
	/** The plain-terminal sheet docks again when its session is back in view: not dismissed, nor opened in history. */
	docks: boolean;
	/** At least one checkpoint belongs to this request; later failures must block lifecycle changes. */
	persisted: boolean;
	/** `btw.inject` eligibility when asked, fixed so instruction, highlighted block, and inject key agree. */
	injectEnabled: boolean;
	/** Set when the request completed while active with visible text: what copy and branch act on. */
	completed?: { copyText: string; assistantMessage: AssistantMessage };
	/** The working span this turn answers in (`steeringTarget: aside`): a block it holds steers main as soon as it closes. */
	span?: BtwSpan;
	/** The message a span turn answers: what main or the composer gets if the turn cannot judge it. */
	spanMessage?: BtwSpanMessage;
	/** Turn index in the span's topic (matches `getBtwTurns(record).length - 1`). */
	spanTurnIndex?: number;
}

/** A message sent while main works, as the side turn reads it and as the user typed it. */
export interface BtwSpanMessage {
	/** The text the side turn reads (rich text projected for the model). */
	question: string;
	images?: ImageContent[];
	/** The submission as typed: sent to the agent in its place. */
	draft: { text: string; richText?: readonly RichTextPart[]; imageLinks?: readonly (string | undefined)[] };
}

/** Optimistic mid-turn aside preview shown immediately on Enter while allowing a double-Enter direct steer. */
export interface BtwAsideStage {
	/** Resolves if the agent's run ends before the double-Enter window expires. */
	readonly runEnded: Promise<"finished" | "stopped">;
	/** Cancel the staged preview without firing a side model turn (double-Enter bypass, session move, run end). */
	cancel(): void;
	/** Commit the staged message into the active working span. */
	commit(): Promise<boolean>;
}

/** Completed main turns after an aside settles before it counts as stale in a long run. */
export const ASIDE_STALE_TURNS = 4;

/** Minimum reading grace (ms) after an aside settles before staleness can fold it. */
export const ASIDE_STALE_MS = 2 * 60_000;

/** What a finished turn means for the cards around it. */
export interface TurnEndFacts {
	readonly hasToolCalls: boolean;
	readonly hasText: boolean;
	readonly aborted?: boolean;
}

export function turnEndFacts(message: AssistantMessage, toolResults: number): TurnEndFacts {
	return {
		hasToolCalls: toolResults > 0 || message.content.some(part => part.type === "toolCall"),
		hasText: message.content.some(part => part.type === "text" && part.text.trim().length > 0),
		aborted: message.stopReason === "aborted" || message.stopReason === "error",
	};
}

/**
 * How a run whose last reply is `last` ended. A stop or a provider failure leaves its unjudged messages unsent,
 * rather than sending them into the same failure.
 */
export function runOutcome(last: AssistantMessage | undefined): "finished" | "stopped" {
	return last?.stopReason === "aborted" || last?.stopReason === "error" ? "stopped" : "finished";
}

/** Meta of a mid-turn turn with nothing to report yet; shared, so an unchanged turn compares equal. */
const AUTO_STEER: SideTurnMeta = { autoSteer: true };

/** Transcript card of a side answer: one per mid-turn `aside` message, one per explicit `/btw` thread. */
interface SideCardView {
	readonly name: "aside" | "btw";
	id: string;
	/** The topic up to the card's last turn. */
	readonly record: Signal<BtwHistoryRecord>;
	/** The first turn of `record` the card draws; earlier ones show in the cards of their own messages. */
	readonly firstTurn: Signal<number>;
	readonly turnMeta: Signal<ReadonlyMap<number, SideTurnMeta>>;
	readonly folded: Signal<boolean>;
	readonly revision: Signal<number>;
	/** The user explicitly reopened this card: auto-collapse leaves it open. */
	userExpanded?: boolean;
	/** Its latest transcript block; a rebuild may have dropped it. */
	block?: TranscriptBlock;
	/** Timestamp when the latest turn settled (left `running`), used for long-run staleness. */
	settledAt?: number;
	/** Completed main turns observed after `settledAt` during the card's run. */
	mainTurnsSinceSettled: number;
	/** The run's side topic an `aside` card belongs to. */
	span?: BtwSpan;
	/** Its message never got a side turn: there is no topic to follow up on. */
	unstarted?: boolean;
	/** Its history store closed: a rebuild restores the topic from history instead of this card. */
	detached?: boolean;
	/** Session id when this card opened. */
	readonly sessionId: string;
	/** Owning session for secret names (fixed at creation so view switches keep them). */
	session: AgentViewSession;
	/** When the card opened: without its anchor, it places before the first newer message. */
	readonly sentAt: number;
	/** The transcript's last block when the card opened: places right after it. */
	readonly anchor: TranscriptBlock | undefined;
	/** Focused subagent id if the card belongs to a subagent view rather than main. */
	readonly focusedAgentId: string | undefined;
}

/** A message of a span with no model turn yet, and its card. */
interface SpanEntry {
	readonly message: BtwSpanMessage;
	readonly card: SideCardView;
}

interface StagedSpanTurn extends SpanEntry {
	readonly resolveRunEnded: (outcome: "finished" | "stopped") => void;
}

/** An agent that side answers steer. */
interface SteerTarget {
	readonly session: AgentViewSession;
	readonly sessionManager: AgentViewSessionManager;
	/** The subagent's id; undefined for main. */
	readonly agentId: string | undefined;
}

/** A message going to the span's agent as typed, and what shows its delivery: its turn, or the card of one that never started. */
interface VerbatimSend {
	readonly message: BtwSpanMessage;
	readonly span: BtwSpan;
	readonly turnIndex?: number;
	readonly unstarted?: SideCardView;
	/** The card goes once the message is in the agent's transcript; a refused one keeps it. */
	readonly dropSent?: boolean;
}

/**
 * The side topic answering what the user sends while an agent works (`steeringTarget: aside`): one per run of
 * main or a subagent. Later messages are turns following up on earlier ones; each shows in its own card, where
 * it was sent.
 */
interface BtwSpan extends SteerTarget {
	/** The agent's session id when the span opened. */
	readonly sessionId: string;
	/** Main's session when the span opened: a session move drops the span. */
	readonly mainSessionId: string;
	/** Stops watching a subagent's run; main's is reported by its host. */
	unwatch?: () => void;
	/** The topic, as of its latest started/settled turn; undefined until the first turn started. */
	record: BtwHistoryRecord | undefined;
	/** The run's cards, in the order their messages were sent. */
	readonly cards: Set<SideCardView>;
	/** The card of each started turn, by turn index, ascending. */
	readonly turnCards: Map<number, SideCardView>;
	/** Per-turn runtime metadata for turns belonging to `record`. */
	readonly metaByTurn: Map<number, SideTurnMeta>;
	/** A turn of the topic is starting or answering; new messages queue. */
	answering: boolean;
	/** `#start` is in flight: a hand-back waits for it, so the message it carries keeps its place. */
	starting: boolean;
	readonly queue: SpanEntry[];
	/** Optimistic turns waiting for the brief double-Enter direct-steer window. */
	readonly staged: StagedSpanTurn[];
	/** The run ended: what the span still holds goes to the agent, or stays unsent on its cards when the run was stopped. */
	ended?: "finished" | "stopped";
}

function assistantMessageWithReplyText(assistantMessage: AssistantMessage, replyText: string): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	let replacedText = false;
	for (const part of assistantMessage.content) {
		if (part.type === "thinking") {
			content.push({
				type: "thinking",
				thinking: part.thinking,
				...(part.summary !== undefined && { summary: part.summary }),
				...(part.narration && { narration: true }),
			});
		} else if (part.type === "text") {
			if (!replacedText) content.push({ type: "text", text: replyText });
			replacedText = true;
		} else if (part.type !== "redactedThinking") content.push(part);
	}
	if (!replacedText) content.push({ type: "text", text: replyText });
	return { ...assistantMessage, content, providerPayload: undefined };
}

function isRunning(record: BtwHistoryRecord): boolean {
	return getBtwLatestTurn(record).status === "running";
}

/** `record` with its first `count` turns only. */
function recordThrough(record: BtwHistoryRecord, count: number): BtwHistoryRecord {
	const { followUps, ...first } = record;
	if (!followUps || count > followUps.length) return record;
	return count > 1 ? { ...first, followUps: followUps.slice(0, count - 1) } : first;
}

/** Whether `record` lacks turns that `other`, a record of the same topic, already has. */
function isBehind(record: BtwHistoryRecord, other: BtwHistoryRecord): boolean {
	return (record.followUps?.length ?? 0) < (other.followUps?.length ?? 0);
}

/** Whether two records of a topic end in the same turn, in the same state. */
function sameLatestTurn(a: BtwHistoryRecord, b: BtwHistoryRecord): boolean {
	if (getBtwTurnKey(a) !== getBtwTurnKey(b)) return false;
	const x = getBtwLatestTurn(a);
	const y = getBtwLatestTurn(b);
	return (
		x.status === y.status &&
		x.answer === y.answer &&
		x.thinking === y.thinking &&
		x.updatedAt === y.updatedAt &&
		x.error === y.error
	);
}

function isCopyableRecord(record: BtwHistoryRecord): boolean {
	const latest = getBtwLatestTurn(record);
	return latest.status === "complete" && replaceTabs(latest.answer).trim().length > 0;
}

export class BtwController {
	/** The latest explicit `/btw` or note follow-up of each session, by session id (independent of mid-turn aside span). */
	readonly #btwRequests = new Map<string, BtwRequest>();
	/** The latest mid-turn `aside` request of each agent, by agent id (undefined: main). */
	readonly #spanRequests = new Map<string | undefined, BtwRequest>();
	#branchInFlight = false;
	#copyInFlight = false;
	#startingBtw = false;
	#transitionCount = 0;
	#generation = 0;
	#store: BtwHistoryStore | undefined;
	/**
	 * Every history opened since main's session began, by {@link #storeKeyOf}: a second store on the same files
	 * would take a running answer for an interrupted one and miss its writes.
	 */
	readonly #stores = new Map<string, Promise<BtwHistoryStore>>();
	/** {@link #viewStoreKey} of the view whose store is open (or opening). */
	#storeKey: string | undefined;
	/** The session whose side questions the open store holds: the names of the secrets its topics mention. */
	#storeSession: AgentViewSession | undefined;
	#historyPanel: BtwHistoryModel | undefined;
	#historyOverlay: OverlayHandle | undefined;
	/** The request whose plain-terminal `/btw` sheet is docked in `dock.slot("btw")`; it may belong to another view. */
	#docked: BtwRequest | undefined;
	/** The newest card of each topic by id: a follow-up on the topic shows there. */
	readonly #cards = new Map<string, SideCardView>();
	/** Cards in creation order, for `Tab` fold targeting and rebuild restoration. */
	readonly #cardOrder = signal<readonly SideCardView[]>([]);
	/** The newest side card: the one `app.btw.fold` acts on. */
	readonly #latestEntry = signal<SideCardView | undefined>(undefined);
	/** Topic ids started as mid-turn `aside` threads in this session (preserves their `aside` badge on rebuild). */
	readonly #asideRecordIds = new Set<string>();
	/** Full provider message replay (prompt + lookup tool rounds + reply) per topic id in this session. */
	readonly #replays = new Map<string, Message[]>();
	/** The topic whose card the composer talks to: drafts become its follow-ups (reactive: the composer follows). */
	readonly #focus = signal<string | undefined>(undefined);
	readonly #writes = new Set<Promise<boolean>>();
	readonly #failedWrites = new Map<BtwRequest, Error>();
	/**
	 * Inject state per answer turn (`getBtwTurnKey`): only turns answered in this process with the
	 * instruction and a closed block, so older history never sends. Entries outlive session changes.
	 */
	readonly #injects = new Map<string, "ready" | "sending" | "sent">();
	/**
	 * Turn keys (`getBtwTurnKey`) that originally delivered an automatic aside steer via `#steerHeld`.
	 * Retrying one reattaches the turn's reference images; regular follow-ups and `/btw` turns send text only.
	 */
	readonly #autoSteerTurns = new Set<string>();
	/**
	 * Sends awaiting dispatch, by text (the session reports drops by text alone): a dropped prompt
	 * comes back here instead of the editor. An idle send keeps its entry until its turn settles.
	 */
	readonly #droppedSends = new Map<string, (prompt: DroppedPrompt) => void>();
	/** Queued aside steers watched in main's session until taken (`message_end`) or withdrawn (`queue_update`). */
	readonly #deliveries = new Map<AgentMessage, { readonly sessionId: string; readonly stop: () => void }>();
	/** "Steer with this" per latest turn (`getBtwTurnKey`): absent until sent, so a new follow-up may steer again. */
	readonly #steers = new Map<string, "sending" | "sent">();
	/** Sends waiting for startup-deferred extensions, by key: `dispose()` runs each one's cancel. */
	readonly #awaitingExtensions = new Map<string, () => void>();
	/** The span of each agent's current run, by agent id (undefined: main); absent until a message is sent while it works. */
	readonly #spans = new Map<string | undefined, BtwSpan>();

	constructor(
		private readonly ctx: InteractiveModeContext,
		private readonly now: () => number = Date.now,
	) {}

	readonly #showImages = () => this.ctx.figureDisplay.showImages();
	readonly #thinkingDisplay: SideThinkingDisplay = {
		hidden: () => this.ctx.hideThinkingBlock,
		proseOnly: () => this.ctx.proseOnlyThinking,
		expanded: () => this.ctx.expandThinkingBlocks,
	};

	/** How figures of answers from `manager`'s session draw: relative paths resolve in its directory. */
	#figures(manager: AgentViewSessionManager): SideFigureOptions {
		return { display: this.ctx.figureDisplay, host: { cwd: () => manager.getCwd(), capturePage } };
	}

	/** /btw asks about the transcript on screen: the focused agent's session, else main. */
	get #viewSession(): AgentViewSession {
		return this.ctx.focusedAgentId ? this.ctx.viewSession : this.ctx.session;
	}

	get #sessionManager(): AgentViewSessionManager {
		return this.ctx.focusedAgentId ? this.ctx.viewSession.sessionManager : this.ctx.sessionManager;
	}

	#storeKeyOf(manager: AgentViewSessionManager, agentId: string | undefined): string {
		return JSON.stringify([manager.getSessionId(), manager.getArtifactsDir() ?? null, agentId !== undefined]);
	}

	#viewStoreKey(): string {
		return this.#storeKeyOf(this.#sessionManager, this.ctx.focusedAgentId);
	}

	/** Shows a dim status; returns `false` so refusals read `return this.#hint(…)`. */
	#hint(message: string): false {
		this.ctx.showStatus(message, { dim: true });
		return false;
	}

	/** Shows a sanitized error; returns `false` for failed actions. */
	#error(error: unknown): false {
		this.ctx.showError(sanitizeErrorLine(error));
		return false;
	}

	#busy(): boolean {
		return this.#startingBtw || this.#branchInFlight || this.#transitionCount > 0;
	}

	/** The latest `/btw` of the session on screen. */
	get #viewRequest(): BtwRequest | undefined {
		return this.#btwRequests.get(this.#sessionManager.getSessionId());
	}

	/** The `/btw` that keys act on: the docked sheet's, else the one of the session on screen. */
	get #currentRequest(): BtwRequest | undefined {
		return this.#docked ?? this.#viewRequest;
	}

	/** Whether the session on screen has a `/btw` still answering. */
	#answeringBtw(): boolean {
		const request = this.#viewRequest;
		return request !== undefined && isRunning(request.record);
	}

	/** The request holding the topic's newest turn: `/btw` and aside requests may both have asked on one topic. */
	#requestFor(recordId: string): BtwRequest | undefined {
		let newest: BtwRequest | undefined;
		for (const requests of [this.#btwRequests, this.#spanRequests]) {
			for (const request of requests.values()) {
				if (request.record.id === recordId && (!newest || isBehind(newest.record, request.record)))
					newest = request;
			}
		}
		return newest;
	}

	/** Whether /btw owns Escape: an open plain-terminal `/btw` sheet, or a focused card in Tern. */
	hasActiveRequest(): boolean {
		return this.#docked !== undefined || this.#focus() !== undefined;
	}

	/** Whether the composer talks to a card: its drafts go to {@link submitFollowUp}. */
	isFocused(): boolean {
		return this.#focus() !== undefined;
	}

	/** Sends a composer draft to the focused card's topic; false when no follow-up started. */
	submitFollowUp(question: string, images?: ImageContent[]): Promise<boolean> {
		const id = this.#focus.peek();
		return id === undefined ? Promise.resolve(false) : this.startFollowUp(id, question, undefined, images);
	}

	canBranch(): boolean {
		return this.#branchUnavailableReason() === undefined;
	}

	/** Whether plain `b` is currently reserved for a completed or pending branch action. */
	handlesBranchKey(): boolean {
		if (this.#branchInFlight) return true;
		const request = this.#currentRequest;
		const shown = this.#docked !== undefined || (this.ctx.shell.native() && this.#historyOverlay !== undefined);
		if (!shown || !request || !isCopyableRecord(request.record)) return false;
		// Branch promotion rewrites the main session; focused-subagent answers stay side-only.
		return request.session === this.ctx.session && !this.ctx.focusedAgentId && request.completed !== undefined;
	}

	#branchUnavailableReason(recordId?: string): string | undefined {
		if (this.#branchInFlight) return "a branch is already in progress";
		if ([...this.#injects.values(), ...this.#steers.values()].includes("sending"))
			return "a /btw prompt is still sending";
		if (this.#transitionCount > 0) return "a session operation is in progress";
		const request = recordId ? this.#requestFor(recordId) : this.#currentRequest;
		const shown =
			this.#docked !== undefined ||
			this.#historyOverlay !== undefined ||
			(request !== undefined && this.#cards.has(request.record.id));
		if (!shown || !request || !isCopyableRecord(request.record)) return "the answer is not ready";
		if (request.session !== this.ctx.session || this.ctx.focusedAgentId)
			return "only main-session answers can be branched";
		// Inline branch promotion carries one pair; do not drop earlier side turns.
		if (request.history?.length) return "multi-turn side conversations remain in BTW history";
		if (!request.completed) return "the answer is unavailable";
		if (!request.leafId) return "the session has no branch point";
		if (
			request.sessionId !== this.ctx.sessionManager.getSessionId() ||
			request.leafId !== this.ctx.sessionManager.getLeafId()
		)
			return "the session changed since /btw started";
		if (this.ctx.session.isStreaming) return "a turn is still running";
		return undefined;
	}

	canCopy(): boolean {
		const request = this.#docked;
		return !this.#copyInFlight && request?.completed !== undefined && isCopyableRecord(request.record);
	}

	async #copyAnswer(answer: string, historyRecordId?: string, what = "answer"): Promise<boolean> {
		if (this.#copyInFlight || !answer.trim()) return false;
		this.#copyInFlight = true;
		// Clipboard writes settle asynchronously; the user may close this panel or
		// start another /btw before they do. Confirm only the still-active surface.
		const inlineRequest = historyRecordId === undefined ? this.#docked : undefined;
		try {
			await copyToClipboard(replaceTabs(answer).trim());
			this.ctx.showStatus(`Copied /btw ${what} to clipboard`, feedback.receipt);
			if (historyRecordId !== undefined) this.#historyPanel?.markCopied(historyRecordId, answer);
			else if (inlineRequest && this.#docked === inlineRequest) inlineRequest.panel?.markCopied();
		} catch (error) {
			this.#error(error);
		} finally {
			this.#copyInFlight = false;
		}
		return true;
	}

	async handleCopy(): Promise<boolean> {
		const completed = this.#docked?.completed;
		if (!completed || !this.canCopy()) return false;
		return this.#copyAnswer(completed.copyText);
	}

	async handleBranch(recordId?: string): Promise<boolean> {
		const unavailableReason = this.#branchUnavailableReason(recordId);
		if (unavailableReason) return this.#hint(`/btw branch unavailable: ${unavailableReason}`);
		const request = recordId ? this.#requestFor(recordId) : this.#currentRequest;
		const completed = request?.completed;
		const leafId = request?.leafId;
		if (!request || !completed || !leafId) return false;
		this.#branchInFlight = true;
		request.panel?.markBranching();
		this.#bumpCard(request.record.id);
		try {
			await this.flush();
			const { question, sessionId, images } = request;
			await this.ctx.handleBtwBranch(question, completed.assistantMessage, leafId, sessionId, images);
			return true;
		} catch (error) {
			return this.#error(`Cannot branch /btw: ${toError(error).message}`);
		} finally {
			this.#branchInFlight = false;
			if (this.#isActiveRequest(request)) request.panel?.markComplete();
			this.#bumpCard(request.record.id);
		}
	}

	handleEscape(): boolean {
		if (this.#branchInFlight) {
			this.#hint("/btw branch is in progress");
			return true;
		}
		if (this.#focus.peek() !== undefined) {
			this.#focus.set(undefined);
			return true;
		}
		if (!this.#docked) return false;
		if (!this.handleCancel(this.#docked)) this.#dismissInline();
		return true;
	}

	canFollowUp(): boolean {
		const request = this.#docked;
		return (
			request !== undefined &&
			!this.#busy() &&
			this.#isActiveRequest(request) &&
			// Follow-ups reopen the request's own history; leaving its view parks them.
			request.sessionId === this.#sessionManager.getSessionId() &&
			getBtwLatestTurn(request.record).status === "complete"
		);
	}

	handleFollowUp(): boolean {
		const request = this.#docked;
		if (!request || !this.canFollowUp()) return false;
		if (this.#store === request.store) return this.#showHistory(request.store).openFollowUp(request.record.id);
		// The sheet docked again with its view, while the history open is still another view's.
		void this.#loadHistory().then(
			store => {
				if (store === this.#store) this.#showHistory(store).openFollowUp(request.record.id);
			},
			error => this.#error(`Cannot open /btw history: ${toError(error).message}`),
		);
		return true;
	}

	/** Picks the currently-injectable target for `app.btw.inject` (`Alt+I`): focused card, active `/btw`, or latest retryable aside. */
	#injectTarget(): { record: BtwHistoryRecord; card?: SideCardView } | undefined {
		if (this.#docked === undefined && this.#historyOverlay === undefined) {
			const focusedId = this.#focus.peek();
			const focused = focusedId === undefined ? undefined : this.#cards.get(focusedId);
			if (focused) {
				const record = focused.record.peek();
				if (this.#canSend(record)) return { record, card: focused };
			}
		}
		const btw = this.#currentRequest;
		if (
			btw &&
			this.#isActiveRequest(btw) &&
			this.#canSend(btw.record) &&
			(this.#docked !== undefined ||
				this.#historyOverlay !== undefined ||
				(this.ctx.shell.native() && this.#cards.has(btw.record.id)))
		) {
			return { record: btw.record };
		}
		const spanReq = this.#spanRequests.get(this.ctx.focusedAgentId);
		if (spanReq && this.#isActiveRequest(spanReq) && this.#canSend(spanReq.record)) {
			return { record: spanReq.record };
		}
		return undefined;
	}

	canInject(): boolean {
		return this.#injectTarget() !== undefined;
	}

	handleInject(): boolean {
		const target = this.#injectTarget();
		if (!target) return false;
		void this.#inject(target.record, target.card);
		return true;
	}

	/**
	 * Whether answers asked now may steer the main session (`btw.inject` on, main session in view, not
	 * a collab guest). Read once per surface so it gates instruction, block, and inject key alike.
	 */
	#injectEnabled(): boolean {
		return cfgBtwInject.get(this.ctx.settings) && !this.ctx.focusedAgentId && !this.ctx.collabGuest;
	}

	/** The topic's latest answer is ready to send, and no branch or session move would race the new main-session turn. */
	#canSend(record: BtwHistoryRecord): boolean {
		return !this.#busy() && this.#injects.get(getBtwTurnKey(record)) === "ready";
	}

	/** How a turn's `<inject>` block shows in history/cards: sent, pending on the latest turn, or plain text. */
	#injectState(record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined {
		const state = this.#injects.get(getBtwTurnKey(record, turnIndex));
		if (state === "sent") return "sent";
		return state && turnIndex === getBtwTurns(record).length - 1 ? "pending" : undefined;
	}

	/** Inject states of `record`'s turns changed: history, panel, and card show them again. */
	#injectsChanged(record: BtwHistoryRecord): void {
		this.#refreshHistory();
		this.#requestFor(record.id)?.panel?.setInjected(this.#injects.get(getBtwTurnKey(record)) === "sent");
		this.#bumpCard(record.id);
	}

	/** Redraws the topic's cards after host state they show changed. */
	#bumpCard(recordId: string): void {
		const cards = new Set(this.#cardOrder.peek().filter(card => card.id === recordId));
		const newest = this.#cards.get(recordId);
		if (newest) cards.add(newest);
		for (const card of cards) card.revision.set(card.revision.peek() + 1);
	}

	/** The span of the run on screen, opened with its first message. */
	#ensureSpan(): BtwSpan {
		const agentId = this.ctx.focusedAgentId;
		const session = this.#viewSession;
		const sessionManager = this.#sessionManager;
		const open = this.#spans.get(agentId);
		if (open && !this.#spanMoved(open) && open.session === session) return open;
		if (open) this.#endSpan(open, "stopped");
		const span: BtwSpan = {
			session,
			sessionManager,
			agentId,
			sessionId: sessionManager.getSessionId(),
			mainSessionId: this.ctx.sessionManager.getSessionId(),
			record: undefined,
			cards: new Set(),
			turnCards: new Map(),
			metaByTurn: new Map(),
			answering: false,
			starting: false,
			queue: [],
			staged: [],
		};
		this.#spans.set(agentId, span);
		if (agentId !== undefined) this.#watchRun(span);
		return span;
	}

	/** Whether main, or the span's own agent, is on another session than when the span opened. */
	#spanMoved(span: BtwSpan): boolean {
		return (
			span.mainSessionId !== this.ctx.sessionManager.getSessionId() ||
			span.sessionId !== span.sessionManager.getSessionId()
		);
	}

	/** Ends a subagent's span with its run, whichever view is on screen. */
	#watchRun(span: BtwSpan): void {
		const { session } = span;
		let outcome: "finished" | "stopped" | undefined;
		// The end event and the run state may arrive in either order: the span ends once both did.
		const events = session.subscribe(event => {
			if (event.type === "turn_end" && event.message.role === "assistant") {
				this.#noteTurnEnd(span, turnEndFacts(event.message, event.toolResults.length));
			} else if (event.type === "agent_end") {
				outcome = runOutcome(event.messages.findLast(message => message.role === "assistant"));
				if (session.runStartedAt === undefined) this.#endSpan(span, outcome);
			}
		});
		const runs = session.subscribeRunState(state => {
			if (state === "idle" ? outcome : true) this.#endSpan(span, outcome ?? "stopped");
		});
		// A killed agent's run closes without an end event.
		const registry = AgentRegistry.global().onChange(({ type, ref }) => {
			if (ref.id !== span.agentId) return;
			if (type === "removed" || ref.status === "aborted" || ref.status === "parked") this.#endSpan(span, "stopped");
		});
		span.unwatch = () => {
			events();
			runs();
			registry();
		};
	}

	/** Opens the card of a message sent while main works, at the transcript's end. */
	#openSpanCard(span: BtwSpan, message: BtwSpanMessage, meta: SideTurnMeta): SideCardView {
		const at = this.now();
		const record: BtwHistoryRecord = {
			// Provisional: the topic's id once its turn starts.
			id: `aside-${Snowflake.next()}`,
			leafId: span.sessionManager.getLeafId(),
			question: message.question,
			...(message.images?.length ? { images: message.images } : {}),
			answer: "",
			status: "running",
			createdAt: at,
			updatedAt: at,
		};
		const card = this.#createCard(record, "aside", false, span.session, span.sessionId, span.agentId, at);
		card.span = span;
		card.turnMeta.set(new Map([[0, meta]]));
		span.cards.add(card);
		this.#presentCard(card);
		return card;
	}

	/** Shows that `card`'s message never got a side turn, and where it went. */
	#showUnstarted(card: SideCardView, handBack: BtwAsideHandBack, delivery: BtwAsideDelivery | undefined): void {
		card.turnMeta.set(new Map([[0, { autoSteer: true, handBack, delivery }]]));
		card.unstarted = true;
		card.settledAt = this.now();
		card.mainTurnsSinceSettled = 0;
		if (this.#focus.peek() === card.id) this.#focus.set(undefined);
		card.record.set({ ...card.record.peek(), status: "cancelled", updatedAt: this.now() });
	}

	/** `card`'s message became turn `turnIndex` of the span's topic. */
	#attachSpanTurn(span: BtwSpan, card: SideCardView, turnIndex: number, record: BtwHistoryRecord): void {
		if (this.#cards.get(card.id) === card) this.#cards.delete(card.id);
		if (this.#focus.peek() === card.id) this.#focus.set(record.id);
		card.id = record.id;
		this.#cards.set(record.id, card);
		this.#asideRecordIds.add(record.id);
		span.record = record;
		span.turnCards.set(turnIndex, card);
		this.#syncSpanCards(span);
		// After the record that has this turn.
		card.firstTurn.set(turnIndex);
		// The topic's earlier cards no longer take its follow-ups.
		this.#bumpCard(record.id);
	}

	/** Brings the cards of the span's started turns up to date; one whose turn did not change is left alone. */
	#syncSpanCards(span: BtwSpan): void {
		const { record } = span;
		if (!record) return;
		const total = getBtwTurns(record).length;
		const starts = [...span.turnCards.keys()];
		for (const [position, first] of starts.entries()) {
			const card = span.turnCards.get(first)!;
			const end = starts[position + 1] ?? total;
			const next = recordThrough(record, end);
			const meta = new Map<number, SideTurnMeta>();
			for (let index = first; index < end; index++) meta.set(index, span.metaByTurn.get(index) ?? AUTO_STEER);
			const shownMeta = card.turnMeta.peek();
			const metaChanged =
				shownMeta.size !== meta.size || [...meta].some(([index, value]) => shownMeta.get(index) !== value);
			// Set turnMeta before record so holdSettle sees delivery="sending" on the same tick status leaves "running".
			if (metaChanged) card.turnMeta.set(meta);
			if (!sameLatestTurn(card.record.peek(), next)) card.record.set(next);
		}
	}

	/**
	 * Optimistically mounts a mid-turn `aside` card immediately on Enter (zero dead air) while
	 * waiting out the brief double-Enter window. `cancel()` removes the preview with zero LLM call;
	 * `commit()` starts or queues the side turn.
	 */
	stageAside(message: BtwSpanMessage): BtwAsideStage | undefined {
		if (!message.question.trim() || this.ctx.collabGuest) return undefined;
		const span = this.#ensureSpan();
		const card = this.#openSpanCard(span, message, { staging: true, autoSteer: true });
		const { promise: runEnded, resolve: resolveRunEnded } = Promise.withResolvers<"finished" | "stopped">();
		const entry: StagedSpanTurn = { message, card, resolveRunEnded };
		span.staged.push(entry);
		let settled = false;
		return {
			runEnded,
			cancel: () => {
				if (settled) return;
				settled = true;
				const idx = span.staged.indexOf(entry);
				if (idx >= 0) span.staged.splice(idx, 1);
				this.#dropCard(card);
			},
			commit: async () => {
				if (settled) return false;
				settled = true;
				const idx = span.staged.indexOf(entry);
				if (idx >= 0) span.staged.splice(idx, 1);
				if (span.ended || this.#spanMoved(span)) {
					this.#dropCard(card);
					return false;
				}
				card.turnMeta.set(new Map([[0, AUTO_STEER]]));
				return this.#enqueueInSpan(span, message, card);
			},
		};
	}

	/**
	 * Answers a message sent while the agent on screen works (`steeringTarget: aside`) in its own card, as a turn of the
	 * run's side topic. False when no turn started and nothing queued behind it: the caller steers the
	 * message instead.
	 */
	async askWhileWorking(message: BtwSpanMessage): Promise<boolean> {
		if (!message.question.trim() || this.ctx.collabGuest) return false;
		const span = this.#ensureSpan();
		return this.#enqueueInSpan(span, message, this.#openSpanCard(span, message, AUTO_STEER));
	}

	async #enqueueInSpan(span: BtwSpan, message: BtwSpanMessage, card: SideCardView): Promise<boolean> {
		if (span.answering) {
			span.queue.push({ message, card });
			this.#foldAsides(span, card);
			return true;
		}
		if (await this.#askInSpan(span, message, card)) {
			this.#foldAsides(span, card);
			return true;
		}
		// The agent gets it, and whatever queued behind it, as the user's own messages: no card stays of those sent.
		if (span.queue.length === 0) {
			this.#dropCard(card);
			return false;
		}
		const pending = [{ message, card }, ...span.queue.splice(0)];
		for (const item of pending) this.#showUnstarted(item.card, "agent", "sending");
		void this.#sendAllVerbatim(
			pending.map(item => ({ message: item.message, span, unstarted: item.card, dropSent: true })),
		);
		return true;
	}

	/**
	 * Main's run ended. Finished: nothing is left to protect it from, so a turn still answering without having sent
	 * a block is cancelled and its message sent to main, then every queued message, in order. Stopped (the user
	 * interrupted it): those messages stay on their cards, unsent; the composer is the user's alone.
	 */
	endWorkingSpan(outcome: "finished" | "stopped"): void {
		if (outcome === "finished") this.#autoFoldNotes(undefined);
		const span = this.#spans.get(undefined);
		if (span) this.#endSpan(span, outcome);
	}

	/** Folds the span's cards where they are: all of them, or those sent before `before`. */
	#foldAsides(span: BtwSpan, before?: SideCardView): void {
		for (const card of span.cards) {
			if (card === before) return;
			if (!card.folded.peek()) this.#autoFoldEntry(card);
		}
	}

	/** Folds the run's answered asides where they are, as an interactive prompt (`ask`, `approval`) opens. */
	foldAnsweredAside(): void {
		for (const card of this.#spans.get(undefined)?.cards ?? []) {
			if (!card.folded.peek() && !isRunning(card.record.peek())) this.#autoFoldEntry(card);
		}
	}

	/**
	 * Main finished a turn (`turn_end`). A final reply (no tool calls, with visible text) folds the run's
	 * aside cards and unfocused settled `/btw` cards right away; a tool turn advances staleness, so a long run
	 * folds an old aside once both enough turns and the reading grace window have passed.
	 */
	noteMainTurnEnd(facts: TurnEndFacts): void {
		this.#noteTurnEnd(this.#spans.get(undefined), facts);
	}

	#noteTurnEnd(span: BtwSpan | undefined, options: TurnEndFacts): void {
		if (options.aborted) return;
		if (!options.hasToolCalls && options.hasText) {
			if (span) this.#foldAsides(span);
			this.#autoFoldNotes(span?.agentId);
			return;
		}
		for (const card of span?.cards ?? []) {
			if (card.folded.peek() || card.settledAt === undefined || isRunning(card.record.peek())) continue;
			card.mainTurnsSinceSettled++;
			if (card.mainTurnsSinceSettled >= ASIDE_STALE_TURNS && this.now() - card.settledAt >= ASIDE_STALE_MS) {
				this.#autoFoldEntry(card);
			}
		}
	}

	/**
	 * Ends `span`: wakes and drops any staged previews, hands back what it has not judged, stops a turn still
	 * answering, and folds its cards (or drops them on session move).
	 */
	#endSpan(span: BtwSpan, outcome: "finished" | "stopped"): void {
		if (span.ended) return;
		span.ended = outcome;
		span.unwatch?.();
		if (this.#spans.get(span.agentId) === span) this.#spans.delete(span.agentId);
		const moved = this.#spanMoved(span);
		if (moved && span.staged.length > 0)
			this.ctx.showStatus("The session changed: your message not sent", feedback.hint);
		for (const staged of span.staged.splice(0)) {
			staged.resolveRunEnded(outcome);
			// Finished, the caller sends it as the user's own message; stopped, its card says it was not sent.
			if (outcome === "finished" || moved) this.#dropCard(staged.card);
			else this.#showUnstarted(staged.card, "unsent", undefined);
		}
		// Fold before anything below can settle a card.
		if (!moved) this.#foldAsides(span);
		this.#handBack(span);
		const request = this.#spanRequests.get(span.agentId);
		if (request?.span === span && isRunning(request.record)) this.handleCancel(request);
		if (moved) for (const card of span.cards) this.#dropCard(card);
	}

	/** Main started a run: closes any leftover span. */
	beginWorkingRun(): void {
		this.endWorkingSpan("stopped");
	}

	#handBack(span: BtwSpan): void {
		// `#askInSpan` hands back once `#start` settles, so the message it carries stays first.
		if (span.starting || !span.ended) return;
		const handBack: BtwAsideHandBack = span.ended === "stopped" ? "unsent" : "agent";
		const sending: BtwAsideDelivery | undefined = handBack === "agent" ? "sending" : undefined;
		const pending: VerbatimSend[] = [];
		const request = this.#spanRequests.get(span.agentId);
		if (
			request?.span === span &&
			request.spanMessage &&
			request.spanTurnIndex !== undefined &&
			isRunning(request.record) &&
			!this.#injects.has(getBtwTurnKey(request.record))
		) {
			const turnIndex = request.spanTurnIndex;
			const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
			span.metaByTurn.set(turnIndex, { ...prev, handBack, ...(sending ? { delivery: sending } : {}) });
			this.handleCancel(request);
			pending.push({ message: request.spanMessage, span, turnIndex });
		}
		for (const { message, card } of span.queue.splice(0)) {
			this.#showUnstarted(card, handBack, sending);
			pending.push({ message, span, unstarted: card });
		}
		this.#syncSpanCards(span);
		if (pending.length === 0) return;
		const what = pending.length === 1 ? "your message" : `your ${pending.length} messages`;
		if (span.ended === "stopped") {
			// The cards say so; only a session move takes those away too.
			if (this.#spanMoved(span)) this.ctx.showStatus(`The session changed: ${what} not sent`, feedback.hint);
			return;
		}
		this.ctx.showStatus(`${span.agentId ?? "The agent"} finished: sent it ${what}`, feedback.receipt);
		void this.#sendAllVerbatim(pending);
	}

	#createCard(
		record: BtwHistoryRecord,
		name: "aside" | "btw",
		folded: boolean,
		session: AgentViewSession,
		sessionId: string,
		focusedAgentId: string | undefined,
		sentAt = record.createdAt,
	): SideCardView {
		const card: SideCardView = {
			name,
			id: record.id,
			record: signal(record),
			firstTurn: signal(0),
			turnMeta: signal<ReadonlyMap<number, SideTurnMeta>>(new Map()),
			folded: signal(folded),
			revision: signal(0),
			mainTurnsSinceSettled: 0,
			sessionId,
			session,
			sentAt,
			anchor: untrack(this.ctx.shell.transcript.blocks).at(-1),
			focusedAgentId,
		};
		this.#cards.set(card.id, card);
		if (name === "aside") this.#asideRecordIds.add(card.id);
		return card;
	}

	/** Mounts a new `card` at the transcript's end, where it stays, as the newest side card. */
	#presentCard(card: SideCardView): void {
		this.#mountCard(card);
		this.#cardOrder.set([
			...this.#cardOrder
				.peek()
				.filter(
					other =>
						other !== card &&
						(this.#cardShown(other) || this.#returns(other) || other.focusedAgentId !== card.focusedAgentId),
				),
			card,
		]);
		this.#latestEntry.set(card);
	}

	/** Mounts `card` before `before`, else at the transcript's end. */
	#mountCard(card: SideCardView, before?: TranscriptBlock): void {
		card.block = this.ctx.present(() => this.#cardView(card), {
			live: this.ctx.shell.native(),
			...(before ? { before } : {}),
		});
	}

	#cardView(card: SideCardView): JSXNode {
		// In a plain terminal, keep the block live only while streaming or sending a steer so settled cards retire into scrollback.
		holdSettle(() => {
			if (this.ctx.shell.native()) return true;
			if (isRunning(card.record())) return true;
			for (const meta of card.turnMeta().values()) {
				if (meta.delivery === "sending" || meta.staging) return true;
			}
			return false;
		});
		return BtwCard({
			name: card.name,
			agent: card.focusedAgentId,
			record: card.record,
			firstTurn: card.firstTurn,
			turnMeta: card.turnMeta,
			showImages: this.#showImages,
			figures: this.#figures(card.session.sessionManager),
			thinking: this.#thinkingDisplay,
			folded: card.folded,
			foldKey: () => {
				if (!card.folded() && this.#tabTarget() === card) {
					const tab = actionKey("tui.input.tab", this.ctx.keybindings);
					if (tab) return tab;
				}
				return this.#latestEntry() === card ? actionKey("app.btw.fold", this.ctx.keybindings) : "";
			},
			native: () => this.ctx.shell.native(),
			active: () => {
				// A newer card of the topic takes its follow-ups; `#attachSpanTurn` bumps this one then.
				card.revision();
				return this.#focus() === card.id && this.#takesFollowUps(card);
			},
			revision: card.revision,
			host: this.#noteHost(card),
			obfuscator: () => localObfuscator(card.session),
		});
	}

	/** Whether follow-ups on `card`'s topic show in it: it is the topic's newest card, and the topic exists. */
	#takesFollowUps(card: SideCardView): boolean {
		return !card.unstarted && (this.#cards.get(card.id) ?? card) === card;
	}

	#noteHost(card: SideCardView): BtwNoteHost {
		return {
			menu: (record, folded) => this.#noteMenu(card, record, folded),
			canFollowUp: () => !card.unstarted,
			injectState: (record, turnIndex) => this.#noteInjectState(card, record, turnIndex),
			canInject: record => this.#canSend(record),
			injectKey: () => actionKey("app.btw.inject", this.ctx.keybindings),
			canSteer: record => this.#canSteer(record),
			run: (record, action) => this.#runNoteAction(card, record, action),
		};
	}

	/** Applies a fold/expand change to any side card (`aside` or `/btw`), where it is. */
	#setEntryFolded(card: SideCardView, fold: boolean, userDriven: boolean): void {
		card.folded.set(fold);
		if (userDriven) {
			card.userExpanded = !fold;
			// Rows already in terminal scrollback only change when it is rebuilt.
			if (card.block) this.ctx.shell.transcript.redraw([card.block], () => true);
		}
		// A folded card no longer takes the composer's drafts.
		if (fold && this.#focus.peek() === card.id && this.#takesFollowUps(card)) this.#focus.set(undefined);
	}

	/**
	 * Folds a side card unless the user explicitly reopened it, or its rows are already in terminal scrollback:
	 * folding those would redraw the whole history.
	 */
	#autoFoldEntry(card: SideCardView): void {
		if (card.userExpanded || (card.block && this.ctx.shell.transcript.retired(card.block))) return;
		this.#setEntryFolded(card, true, false);
	}

	/** Folds `agentId`'s settled, unfocused `/btw` cards unless the user explicitly reopened them. */
	#autoFoldNotes(agentId: string | undefined): void {
		// Out of view, its answers may still be unread.
		if (agentId !== this.ctx.focusedAgentId) return;
		const focused = this.#focus.peek();
		for (const card of this.#cards.values()) {
			if (card.name !== "btw" || card.id === focused || card.folded.peek() || isRunning(card.record.peek()))
				continue;
			if (card.focusedAgentId !== agentId) continue;
			this.#autoFoldEntry(card);
		}
	}

	/**
	 * The card Tab folds: the newest open one on screen, only while `steeringTarget` is `aside`, and only
	 * when the composer has no use for Tab but listing files.
	 */
	#tabTarget(): SideCardView | undefined {
		if (cfgSteeringTarget.get(this.ctx.settings) !== "aside" || !this.ctx.composer?.tabIdle()) return undefined;
		return this.#cardOrder().findLast(card => !card.folded() && this.#cardShown(card));
	}

	/** Tab in the composer: folds the newest open side card, never opens one; false leaves Tab to the composer. */
	handleTabKey(): boolean {
		if (this.#cardOrder.peek().length === 0) return false;
		const card = untrack(() => this.#tabTarget());
		if (!card) return false;
		this.#setEntryFolded(card, true, true);
		return true;
	}

	/** The fold key (`app.btw.fold`): folds the newest aside or /btw card on screen, or opens it again. */
	handleFoldKey(): boolean {
		const card = this.#latestEntry.peek();
		if (card && this.#cardShown(card)) {
			this.#setEntryFolded(card, !card.folded.peek(), true);
			return true;
		}
		return this.#hint("No aside or /btw answer to fold");
	}

	/** Whether the current view's transcript gets `card` (again) when missing. */
	#returns(card: SideCardView): boolean {
		const currentFocus = this.ctx.focusedAgentId;
		if (card.focusedAgentId !== currentFocus) return false;
		if (card.sessionId !== this.#sessionManager.getSessionId()) return false;
		return !card.block || !card.detached;
	}

	/** Puts cards the current transcript lacks where they were sent. */
	#restoreCards(): void {
		const blocks = untrack(this.ctx.shell.transcript.blocks);
		const shown = new Set(blocks);
		const missing = this.#cardOrder.peek().filter(card => !this.#cardShown(card, shown) && this.#returns(card));
		if (missing.length === 0) return;
		const viewSession = this.#viewSession;
		let anchors: { at: number; block: TranscriptBlock }[] | undefined;
		for (const card of missing) {
			card.session = viewSession;
			const at = card.anchor ? blocks.indexOf(card.anchor) : -1;
			if (at >= 0) this.#mountCard(card, blocks[at + 1]);
			else {
				// A rebuild replaced the anchor block: the message times place the card then.
				anchors ??= this.#messageAnchors(shown);
				this.#mountCard(card, anchors.find(anchor => anchor.at > card.sentAt)?.block);
			}
		}
		// The newest card may be one of the view just left: the fold key acts on this view's.
		const latest = this.#latestEntry.peek();
		if (!latest || !this.#cardShown(latest)) this.#latestEntry.set(missing.at(-1));
	}

	/** Whether `card` is in the transcript shown. */
	#cardShown(card: SideCardView, shown?: ReadonlySet<TranscriptBlock>): boolean {
		if (!card.block) return false;
		return shown ? shown.has(card.block) : untrack(this.ctx.shell.transcript.blocks).includes(card.block);
	}

	/** Takes a card away. */
	#dropCard(card: SideCardView): void {
		if (card.block) {
			this.ctx.shell.transcript.remove(card.block);
			card.block = undefined;
		}
		card.span?.cards.delete(card);
		if (this.#cards.get(card.id) === card) this.#cards.delete(card.id);
		const remaining = this.#cardOrder.peek().filter(other => other !== card);
		this.#cardOrder.set(remaining);
		if (this.#latestEntry.peek() === card) this.#latestEntry.set(remaining.at(-1));
		if (this.#focus.peek() === card.id) this.#focus.set(undefined);
	}

	/** Sends messages to their agent as the user's own, each once the one before was admitted, so they keep their order. */
	async #sendAllVerbatim(items: readonly VerbatimSend[]): Promise<void> {
		for (const item of items) await this.#sendVerbatim(item);
	}

	/** Starts a span turn for `message`; true once it is the span's to answer (or hand back), false when no turn started. */
	async #askInSpan(span: BtwSpan, message: BtwSpanMessage, card: SideCardView): Promise<boolean> {
		span.answering = true;
		span.starting = true;
		let started = false;
		try {
			started = await this.#start(message.question, span.record?.id, undefined, message.images, undefined, {
				span,
				message,
				card,
			});
		} finally {
			span.starting = false;
			if (!started) span.answering = false;
		}
		if (!span.ended) return started;
		// The run ended while the turn was starting: hand back now, this message first.
		if (!started) span.queue.unshift({ message, card });
		this.#handBack(span);
		return true;
	}

	/**
	 * A span turn settled. A turn that failed before its block closed sends the user's message as is, so a
	 * request never vanishes with the side turn; then the next queued message gets its turn.
	 */
	#spanTurnSettled(request: BtwRequest, span: BtwSpan): void {
		span.record = request.record;
		span.answering = false;
		const turnIndex = request.spanTurnIndex;
		if (
			request.spanMessage &&
			turnIndex !== undefined &&
			getBtwLatestTurn(request.record).status === "error" &&
			!this.#injects.has(getBtwTurnKey(request.record))
		) {
			const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
			span.metaByTurn.set(turnIndex, { ...prev, handBack: "agent", delivery: "sending" });
			this.#syncSpanCards(span);
			void this.#sendVerbatim({ message: request.spanMessage, span, turnIndex });
		}
		void this.#pumpSpan(span);
	}

	/** Answers the span's queued messages one at a time; one no turn takes goes to the agent as is. */
	async #pumpSpan(span: BtwSpan): Promise<void> {
		while (!span.answering && !span.ended) {
			// Main moved to another session: the span's messages go nowhere.
			if (this.#spanMoved(span)) return;
			const next = span.queue.shift();
			if (!next) return;
			if (await this.#askInSpan(span, next.message, next.card)) return;
			this.#showUnstarted(next.card, "agent", "sending");
			await this.#sendVerbatim({ message: next.message, span, unstarted: next.card });
		}
	}

	/**
	 * Sends the user's own message to the span's agent: a steer while it runs, a new turn when idle. Resolves once
	 * it was admitted or refused, not when a turn it started ends; a refused one stays on its card, unsent.
	 */
	async #sendVerbatim(send: VerbatimSend): Promise<void> {
		const { message, span, turnIndex, unstarted, dropSent } = send;
		const settled = Promise.withResolvers<void>();
		const finish = (sent: boolean): void => {
			if (turnIndex !== undefined) {
				const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
				span.metaByTurn.set(turnIndex, {
					...prev,
					...(sent ? {} : { handBack: "unsent" as const }),
					delivery: sent ? undefined : "failed",
				});
				this.#syncSpanCards(span);
			}
			if (unstarted && sent && dropSent) this.#dropCard(unstarted);
			else if (unstarted) this.#showUnstarted(unstarted, sent ? "agent" : "unsent", sent ? undefined : "failed");
			settled.resolve();
		};
		void this.#sendTo(
			span,
			message.draft.text,
			`verbatim:${Snowflake.next()}`,
			(sent, reason) => {
				finish(sent);
				if (!sent) this.#hint(`Message not sent${reason ? `: ${reason}` : ""}`);
			},
			() => finish(false),
			{ images: message.images, richText: message.draft.richText },
		);
		await settled.promise;
	}

	/**
	 * Watches an aside turn's queued steer in its agent's session until that records it (`message_end`) or the user
	 * takes it back (`queue_update` while neither queued nor recorded).
	 */
	#watchAsideDelivery(span: BtwSpan, turnIndex: number, message: AgentMessage): void {
		const { session } = span;
		// A worker's messages are copies here: neither its queue nor its events can be matched to this one.
		if (!isLocalAgentSession(session)) return;
		const finish = (taken: boolean): void => {
			this.#stopWatchingDelivery(message);
			const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
			span.metaByTurn.set(turnIndex, {
				...prev,
				...(taken ? {} : { handBack: "editor" as const }),
				delivery: taken ? "sent" : "failed",
			});
			this.#syncSpanCards(span);
		};
		const stop = session.subscribe(event => {
			if (event.type === "message_end" && event.message === message) finish(true);
			else if (event.type === "queue_update") {
				// The session can take a message out and put it back in one go: inspect once it is done.
				queueMicrotask(() => {
					if (!this.#deliveries.has(message) || session.isQueuedMessage(message)) return;
					// Recorded already: its `message_end` follows.
					if (!session.messages.includes(message)) finish(false);
				});
			}
		});
		this.#deliveries.set(message, { sessionId: this.ctx.sessionManager.getSessionId(), stop });
	}

	#stopWatchingDelivery(message: AgentMessage): void {
		this.#deliveries.get(message)?.stop();
		this.#deliveries.delete(message);
	}

	/**
	 * Delivers an `<inject>` steer block: a mid-turn aside's to the agent it was sent to, a `/btw` card's to main.
	 * A dropped or refused send rolls back to `"ready"` so the user can retry.
	 * A subagent aside never falls back to main when its live span is gone.
	 */
	async #deliverInject(
		record: BtwHistoryRecord,
		key: string,
		text: string,
		options?: {
			readonly images?: readonly ImageContent[];
			readonly span?: BtwSpan;
			readonly target?: SteerTarget;
			readonly turnIndex?: number;
			readonly waitKey?: string;
		},
	): Promise<void> {
		const span = options?.span;
		const turnIndex = options?.turnIndex;
		const target = span ?? options?.target;
		// Without a span or explicit target, only a main-session `/btw` may steer main.
		if (!target && this.ctx.focusedAgentId !== undefined) return;
		const dest = target ?? this.#mainTarget;
		const setDelivery = (delivery: BtwAsideDelivery) => {
			if (!span || turnIndex === undefined) return;
			const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
			span.metaByTurn.set(turnIndex, { ...prev, delivery });
			this.#syncSpanCards(span);
		};
		this.#injects.set(key, "sending");
		setDelivery("sending");
		this.#injectsChanged(record);
		let queuedMessage: AgentMessage | undefined;
		await this.#sendTo(
			dest,
			text,
			options?.waitKey ?? key,
			(sent, reason) => {
				this.#injects.set(key, sent ? "sent" : "ready");
				// Queued, not taken: the user can still withdraw it (`#watchAsideDelivery` settles it once final).
				if (!sent || !queuedMessage || !this.#deliveries.has(queuedMessage)) {
					if (queuedMessage) this.#stopWatchingDelivery(queuedMessage);
					setDelivery(sent ? "sent" : "failed");
				}
				this.#injectsChanged(record);
				if (sent) return;
				if (span || dest.agentId !== undefined) {
					this.#error(`Aside could not steer ${dest.agentId ?? "the agent"}: ${reason ?? "dropped"}`);
					return;
				}
				if (reason) {
					this.#error(`Cannot inject /btw prompt: ${reason}`);
					return;
				}
				const retry = actionKey("app.btw.inject", this.ctx.keybindings);
				this.#hint(retry ? `/btw prompt not sent · ${retry} to retry` : "/btw prompt not sent");
			},
			() => {
				this.#injects.set(key, "ready");
				setDelivery("failed");
			},
			undefined,
			span || options?.images?.length
				? {
						images: options?.images,
						span,
						turnIndex,
						onQueued: message => (queuedMessage = message),
					}
				: undefined,
			getBtwTurns(record).at(turnIndex ?? -1)?.question,
		);
	}

	/** Steers the span's agent with the block a turn holds, as soon as it closes; a failed send stays ready for retry. */
	#steerHeld(request: BtwRequest, key: string, text: string): Promise<void> {
		this.#autoSteerTurns.add(key);
		return this.#deliverInject(request.record, key, text, {
			images: request.images,
			span: request.span,
			turnIndex: request.spanTurnIndex,
			waitKey: `held:${key}`,
		});
	}

	/** Takes back a dropped prompt that was a /btw send in flight, so it can be retried; returns whether it was. */
	reclaimDroppedPrompt(prompt: DroppedPrompt): boolean {
		const reclaim = this.#droppedSends.get(prompt.text);
		if (!reclaim) return false;
		this.#droppedSends.delete(prompt.text);
		reclaim(prompt);
		return true;
	}

	/** Where a card's inject goes: main for a main card, otherwise that subagent. */
	#targetOfCard(card: SideCardView): SteerTarget {
		if (card.focusedAgentId === undefined) return this.#mainTarget;
		return {
			session: card.session,
			sessionManager: card.session.sessionManager,
			agentId: card.focusedAgentId,
		};
	}

	/** Where a request's inject goes: main for a main request, otherwise that subagent. */
	#targetOfRequest(request: BtwRequest): SteerTarget {
		if (request.agentId === undefined) return this.#mainTarget;
		return { session: request.session, sessionManager: request.sessionManager, agentId: request.agentId };
	}

	/**
	 * Steers main, or an aside's agent, with the topic's prompt. A send dropped or refused turns back to ready
	 * (the inject key retries it). A subagent aside never falls back to main.
	 */
	async #inject(record: BtwHistoryRecord, card?: SideCardView): Promise<void> {
		const text = getBtwRecordInject(record);
		if (!text) return;
		// Any of a run's cards can retry its own turn's steer, not only the latest.
		const turnIndex = getBtwTurns(record).length - 1;
		const span = this.#cardOrder
			.peek()
			.find(card => card.id === record.id && card.span?.turnCards.get(turnIndex) === card)?.span;
		const owner = card ?? this.#cards.get(record.id) ?? this.#cardOrder.peek().find(other => other.id === record.id);
		const request = this.#requestFor(record.id);
		const target =
			span ??
			(owner ? this.#targetOfCard(owner) : undefined) ??
			(request ? this.#targetOfRequest(request) : undefined) ??
			(this.ctx.focusedAgentId !== undefined
				? {
						session: this.#viewSession,
						sessionManager: this.#sessionManager,
						agentId: this.ctx.focusedAgentId,
					}
				: this.#mainTarget);
		const key = getBtwTurnKey(record);
		await this.#deliverInject(record, key, text, {
			images: this.#autoSteerTurns.has(key) ? getBtwLatestTurn(record).images : undefined,
			span,
			target,
			turnIndex,
		});
	}

	/** Whether "Steer with this" may send the topic's conversation now: answered, settled, its latest turn not sent yet. */
	#canSteer(record: BtwHistoryRecord): boolean {
		return (
			!this.#busy() &&
			!this.ctx.focusedAgentId &&
			!this.ctx.collabGuest &&
			!isRunning(record) &&
			!this.#steers.has(getBtwTurnKey(record)) &&
			this.#conversation(record) !== undefined
		);
	}

	/** The topic's questions and answers, from its first turn to the last one in `record`. */
	#conversation(record: BtwHistoryRecord): string | undefined {
		return formatBtwConversation(record, (turn, index) =>
			index === 0 && record.title ? record.title : btwQuestionText(turn),
		);
	}

	/** Steers the main session with the topic's whole conversation, once per latest turn; a failed send may be retried. */
	async #steer(record: BtwHistoryRecord): Promise<void> {
		const conversation = this.#conversation(record);
		if (!conversation) return;
		const key = getBtwTurnKey(record);
		this.#steers.set(key, "sending");
		this.#bumpCard(record.id);
		await this.#sendTo(
			this.#mainTarget,
			renderBtwSteerPrompt(conversation),
			`steer:${key}`,
			(sent, reason) => {
				if (sent) this.#steers.set(key, "sent");
				else this.#steers.delete(key);
				this.#bumpCard(record.id);
				if (sent) this.ctx.showStatus("Steered the main chat with the /btw conversation", feedback.receipt);
				else if (reason) this.#error(`Cannot steer with /btw: ${reason}`);
				else this.#hint("/btw conversation not sent");
			},
			() => this.#steers.delete(key),
		);
	}

	get #mainTarget(): SteerTarget {
		return { session: this.ctx.session, sessionManager: this.ctx.sessionManager, agentId: undefined };
	}

	/**
	 * Steers `target` with `text` (a new turn when idle). Text a side answer wrote goes as a
	 * `btw → main` message (`BTW_INJECT_MESSAGE_TYPE`), never run as a command; the user's own submission
	 * goes as their prompt, templates unexpanded. `settle` hears once whether it went: true once admitted; false when
	 * dropped or refused before reaching the transcript or steer queue, with the reason when there is one.
	 * A later failure stays sent so it is never sent twice. While deferred extensions load, the send
	 * waits under `key`, and `dispose()` runs `cancel` for it instead.
	 */
	async #sendTo(
		target: SteerTarget,
		text: string,
		key: string,
		settle: (sent: boolean, reason?: string) => void,
		cancel: () => void,
		/** The user's own submission (a verbatim send): its images and rich text go with it. */
		submission?: { images?: ImageContent[]; richText?: readonly RichTextPart[] },
		/**
		 * A `btw → main` request's images (its question's), and the aside card already showing it: while that card
		 * is on screen, the agent's transcript draws no `btw → main` block for it (one after a rebuild drops the card).
		 */
		inject?: {
			readonly images?: readonly ImageContent[];
			readonly span?: BtwSpan;
			readonly turnIndex?: number;
			readonly onQueued?: (message: AgentMessage) => void;
		},
		/** The question a side answer's text rewrites, whose magic keywords still apply. */
		keywordSource?: string,
	): Promise<void> {
		const { session, sessionManager, agentId } = target;
		if (isLocalAgentSession(session) && session.hasPendingDeferredExtensions) {
			const generation = this.#generation;
			const sessionId = sessionManager.getSessionId();
			this.#awaitingExtensions.set(key, cancel);
			let failure: string | undefined;
			try {
				await session.loadDeferredExtensions();
			} catch (error) {
				failure = toError(error).message;
			}
			if (generation !== this.#generation) return;
			this.#awaitingExtensions.delete(key);
			if (failure !== undefined || this.#transitionCount > 0 || sessionId !== sessionManager.getSessionId()) {
				settle(false, failure);
				return;
			}
		}
		let admitted = false;
		let queued = false;
		let reclaimed = false;
		const lastUserMessage = () =>
			session.messages.findLast(
				message =>
					message.role === "user" || (message.role === "custom" && message.customType === BTW_INJECT_MESSAGE_TYPE),
			);
		const userBefore = lastUserMessage();
		const reclaim = (prompt: DroppedPrompt): void => {
			reclaimed = true;
			settle(false, prompt.reason);
		};
		// Only main reports drops on its own; a subagent's prompt just rejects.
		if (agentId === undefined) this.#droppedSends.set(text, reclaim);
		const delivery = {
			streamingBehavior: "steer" as const,
			throwOnDrop: true,
			onPromptQueued: (messages: readonly AgentMessage[]) => {
				queued = true;
				const message = messages.at(-1);
				if (!inject || !message) return;
				const { span, turnIndex, onQueued } = inject;
				onQueued?.(message);
				if (!span || turnIndex === undefined) return;
				const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
				span.metaByTurn.set(turnIndex, { ...prev, injected: message });
				this.#watchAsideDelivery(span, turnIndex, message);
				const card = span.turnCards.get(turnIndex);
				if (card) showInAsideCard(message, () => this.#cardShown(card) || this.#returns(card));
			},
			onPromptAdmitted: () => {
				admitted = true;
				settle(true);
			},
		};
		try {
			if (submission) {
				await session.prompt(text, {
					...delivery,
					expandPromptTemplates: false,
					images: submission.images,
					richText: submission.richText,
				});
			} else {
				const images = inject?.images;
				await session.promptCustomMessage(
					{
						customType: BTW_INJECT_MESSAGE_TYPE,
						content: images?.length ? [{ type: "text", text }, ...images] : text,
						display: true,
						attribution: "user",
						...(agentId === undefined ? {} : { details: { agent: agentId } }),
					},
					{ ...delivery, queueChipText: text, keywordSource },
				);
			}
			// A drop while queueing resolves without admission: nothing was sent.
			if (!admitted && !reclaimed) settle(false);
		} catch (error) {
			if (reclaimed) return;
			const message = toError(error).message;
			// Already in the steer queue or the transcript: it was sent, so keep the mark.
			if (queued || lastUserMessage() !== userBefore) this.#error(message);
			else settle(false, message);
		} finally {
			if (this.#droppedSends.get(text) === reclaim) this.#droppedSends.delete(text);
		}
	}

	handleCancel(target?: BtwRequest): boolean {
		const request =
			target ?? (this.#answeringBtw() ? this.#viewRequest : this.#spanRequests.get(this.ctx.focusedAgentId));
		if (!request || !isRunning(request.record)) return false;
		this.#replays.delete(request.record.id);
		this.#updateRequest(request, { status: "cancelled", updatedAt: Date.now() });
		request.abortController.abort();
		request.panel?.markAborted();
		this.#persist(request);
		this.#publish(request);
		return true;
	}

	/** Main's session ends or moves: stops every session's `/btw` and closes the open history. */
	dispose(): Promise<void> {
		return this.#closeView(true);
	}

	/**
	 * Closes the open history with its view state. Without `end`, only the view changed: each session's `/btw`
	 * keeps answering, with its card and store ready for the return to it.
	 */
	async #closeView(end: boolean): Promise<void> {
		this.#generation++;
		// Only a session move ends delivery watches: a same-session history open disposes too while steers are queued.
		const sessionId = this.ctx.sessionManager.getSessionId();
		for (const [message, delivery] of this.#deliveries) {
			if (delivery.sessionId !== sessionId) this.#stopWatchingDelivery(message);
		}
		for (const cancel of this.#awaitingExtensions.values()) cancel();
		this.#awaitingExtensions.clear();
		this.#transitionCount++;
		try {
			// Main moved to another session mid-run (no `agent_end`): every span ends, its held card goes away.
			// The first history open closes the view too, within the same session: the spans stay.
			for (const span of this.#spans.values()) if (this.#spanMoved(span)) this.#endSpan(span, "stopped");
			if (end) for (const request of this.#btwRequests.values()) this.handleCancel(request);
			for (const request of this.#spanRequests.values()) {
				if (request.span && this.#spanMoved(request.span)) this.handleCancel(request);
			}
			// A timeout must stop the caller before it moves/deletes the old path.
			// Keep the current view/store available until outstanding writes settle.
			await this.flush();
			this.#historyOverlay?.close();
			this.#hideInline();
			this.#focus.set(undefined);
			// Retain the open spans' cards; clear other session cards/stores.
			const kept = new Set([...this.#spans.values()].flatMap(span => [...span.cards]));
			for (const card of new Set([...this.#cards.values(), ...this.#cardOrder.peek()])) {
				if (card.detached || kept.has(card) || (!end && this.#requestFor(card.id))) continue;
				if (card.sessionId !== this.#sessionManager.getSessionId()) this.#dropCard(card);
				else {
					card.detached = true;
					this.#cards.delete(card.id);
				}
			}
			if (end) {
				for (const request of this.#btwRequests.values()) request.panel?.close();
				this.#btwRequests.clear();
				const open = new Set<string>();
				for (const [agentId, request] of this.#spanRequests) {
					if (this.#spans.has(agentId)) open.add(request.storeKey);
					else this.#spanRequests.delete(agentId);
				}
				for (const key of this.#stores.keys()) if (!open.has(key)) this.#stores.delete(key);
			}
			this.#replays.clear();
			this.#store = undefined;
			this.#storeKey = undefined;
			this.#storeSession = undefined;
		} finally {
			this.#transitionCount--;
		}
	}

	async flush(timeoutMs = 10_000): Promise<void> {
		await withTimeout(
			this.#drainWrites(),
			timeoutMs,
			"BTW history is still being saved. The session operation was stopped; retry when storage responds.",
		);
	}

	async #drainWrites(): Promise<void> {
		for (const request of Array.from(this.#failedWrites.keys())) await this.#persist(request, true);
		while (this.#writes.size > 0) await Promise.all(this.#writes);
		const failure = this.#failedWrites.values().next().value;
		if (!failure) return;
		throw new Error(
			sanitizeErrorLine(
				`BTW history could not be saved: ${sanitizeErrorLine(failure)}. The session operation was stopped; retry after fixing storage. Unsaved answers remain in /btw.`,
				TRUNCATE_LENGTHS.RECAP,
			),
			{ cause: failure },
		);
	}

	async withSessionMove(operation: () => Promise<boolean>): Promise<boolean> {
		// An aside has no panel to cancel it from: the move stops it (see `dispose`).
		if (this.#busy() || [...this.#btwRequests.values()].some(request => isRunning(request.record)))
			return this.#hint("Wait for the current /btw answer to finish or cancel it before moving.");
		this.#transitionCount++;
		try {
			await this.flush();
			const moved = await operation();
			if (moved) await this.dispose();
			return moved;
		} catch (error) {
			return this.#error(error);
		} finally {
			this.#transitionCount--;
		}
	}

	async #loadHistory(): Promise<BtwHistoryStore> {
		const manager = this.#sessionManager;
		const agentId = this.ctx.focusedAgentId;
		const key = this.#storeKeyOf(manager, agentId);
		if (this.#storeKey !== key) {
			await this.#closeView(false);
			if (this.#viewStoreKey() !== key) throw new Error("The session changed while opening BTW history.");
			this.#storeKey = key;
		}
		this.#storeSession = this.#viewSession;
		const store = await this.#openStore(manager, agentId);
		if (this.#storeKey === key) this.#store = store;
		return store;
	}

	/** The history of `manager`'s session. Subagents share main's artifacts directory: theirs is scoped by session id. */
	async #openStore(manager: AgentViewSessionManager, agentId: string | undefined): Promise<BtwHistoryStore> {
		const key = this.#storeKeyOf(manager, agentId);
		let pending = this.#stores.get(key);
		if (!pending) {
			pending = BtwHistoryStore.open(
				manager.getArtifactsDir() ?? undefined,
				agentId === undefined ? undefined : manager.getSessionId(),
			);
			this.#stores.set(key, pending);
		}
		try {
			return await pending;
		} catch (error) {
			if (this.#stores.get(key) === pending) this.#stores.delete(key);
			throw error;
		}
	}

	/**
	 * Ask a side question; resolves `false` when no question started and no history opened.
	 * `title` heads the topic instead of the question, e.g. `/sitrep` rather than its expanded template.
	 */
	start(question: string, images?: ImageContent[], title?: string): Promise<boolean> {
		return this.#start(question, undefined, undefined, images, title);
	}

	async startFollowUp(
		recordId: string,
		question: string,
		signal?: AbortSignal,
		images?: ImageContent[],
	): Promise<boolean> {
		if (!question.trim()) return false;
		return this.#start(question, recordId, signal, images);
	}

	async #start(
		question: string,
		recordId?: string,
		signal?: AbortSignal,
		images?: ImageContent[],
		title?: string,
		spanTurn?: { span: BtwSpan } & SpanEntry,
	): Promise<boolean> {
		if (signal?.aborted) return false;
		// A span turn that cannot start says nothing: its message still reaches main the usual way.
		const refuse = (message: string): false => (spanTurn ? false : this.#hint(message));
		const fail = (message: string): false => (spanTurn ? false : this.#error(message));
		const trimmedQuestion = question.trim();
		if (this.#branchInFlight || this.#transitionCount > 0 || (!spanTurn && this.#startingBtw)) {
			return refuse("A /btw action is in progress. Please wait.");
		}
		// A span turn may start while another agent is on screen: it stays with the agent it was sent to.
		const span = spanTurn?.span;
		const viewSession = span ? span.session : this.#viewSession;
		const sessionManager = span ? span.sessionManager : this.#sessionManager;
		const agentId = span ? span.agentId : this.ctx.focusedAgentId;
		const sessionId = sessionManager.getSessionId();
		if (!spanTurn) {
			if (trimmedQuestion && this.#answeringBtw()) {
				return refuse("A /btw question is still running. Open /btw to view it or cancel it first.");
			}
		}
		if (!spanTurn) this.#startingBtw = true;
		try {
			const store = span ? await this.#openStore(sessionManager, agentId) : await this.#loadHistory();
			const generation = this.#generation;
			const stale = (): boolean =>
				span
					? this.#spanMoved(span)
					: signal?.aborted === true ||
						generation !== this.#generation ||
						store !== this.#store ||
						sessionId !== sessionManager.getSessionId();
			if (stale()) return false;
			if (!trimmedQuestion) {
				const panel = this.#showHistory(store);
				const active = this.#viewRequest;
				if (active?.store === store && this.#isActiveRequest(active)) {
					panel.showRecord(active.record.id);
				}
				return true;
			}
			// A just-cancelled/completed turn may still be publishing its checkpoint.
			await this.flush();
			if (stale()) return false;
			const previous = recordId ? store.getRecords().find(record => record.id === recordId) : undefined;
			if (recordId && (!previous || isRunning(previous)))
				return refuse("This side conversation is unavailable or still running.");
			if (this.ctx.collabGuest) return fail("/btw is unavailable in a collab session: the host runs every turn.");
			if (!viewSession.model) return fail("No active model available for /btw.");
			await sessionManager.ensureOnDisk();
			if (stale()) return false;
			if (!previous && !spanTurn) this.#historyOverlay?.close();
			if (!spanTurn) this.#btwRequests.get(sessionId)?.panel?.close();
			const leafId = sessionManager.getLeafId();
			const started = beginBtwTurn(trimmedQuestion, leafId, previous, images, title);
			const spanTurnIndex = spanTurn ? getBtwTurns(started.record).length - 1 : undefined;
			const request: BtwRequest = {
				...started,
				abortController: new AbortController(),
				panel: spanTurn ? undefined : new BtwPanelState(title),
				question: trimmedQuestion,
				images,
				leafId,
				sessionId,
				session: viewSession,
				sessionManager,
				agentId,
				store,
				storeKey: this.#storeKeyOf(sessionManager, agentId),
				docks: false,
				persisted: false,
				// A span's blocks are how its messages reach main: always asked for, whatever `btw.inject` says.
				injectEnabled: spanTurn !== undefined || this.#injectEnabled(),
				span: spanTurn?.span,
				spanMessage: spanTurn?.message,
				spanTurnIndex,
			};
			const native = this.ctx.shell.native();
			if (spanTurn) {
				this.#spanRequests.set(agentId, request);
			} else {
				this.#btwRequests.set(sessionId, request);
				// Plain terminal `/btw` docks in its rounded box; Tern uses unified transcript cards.
				if (!native && (!previous || !this.#historyOverlay)) this.#dock(request);
				else {
					this.#docked = undefined;
					this.ctx.shell.dock.slot("btw").clear();
				}
			}
			if (!(await this.#persist(request))) {
				if (spanTurn) {
					if (this.#spanRequests.get(agentId) === request) this.#spanRequests.delete(agentId);
				} else if (this.#btwRequests.get(sessionId) === request) {
					this.#hideInline();
					request.panel?.close();
					this.#btwRequests.delete(sessionId);
				}
				this.#stores.delete(request.storeKey);
				if (this.#store === store) {
					this.#store = undefined;
					this.#historyPanel?.update(store.getRecords());
				}
				return false;
			}
			if (
				(span ? this.#spanMoved(span) : generation !== this.#generation) ||
				!this.#isActiveRequest(request) ||
				!isRunning(request.record)
			)
				return false;
			if (signal?.aborted) {
				this.handleCancel(request);
				await this.flush();
				return false;
			}
			this.#refreshHistory();
			if (spanTurn && spanTurnIndex !== undefined) {
				this.#attachSpanTurn(spanTurn.span, spanTurn.card, spanTurnIndex, request.record);
			} else if (native) {
				const existing = this.#cards.get(request.record.id);
				if (existing) {
					existing.record.set(request.record);
					existing.folded.set(false);
					this.#latestEntry.set(existing);
				} else if (!previous) {
					const created = this.#createCard(
						request.record,
						"btw",
						false,
						viewSession,
						sessionId,
						agentId,
						request.record.createdAt,
					);
					this.#presentCard(created);
				}
			}
			void this.#runRequest(request);
			return true;
		} catch (error) {
			return fail(`Cannot open /btw history: ${toError(error).message}`);
		} finally {
			if (!spanTurn) this.#startingBtw = false;
		}
	}

	#showHistory(store: BtwHistoryStore): BtwHistoryModel {
		if (this.#historyOverlay && this.#historyPanel) {
			this.#refreshHistory();
			return this.#historyPanel;
		}
		this.#dismissInline();
		const shown = this.#viewRequest;
		if (shown) shown.docks = false;
		// Fixed here: the sheet keeps its names when the view behind it changes.
		const session = this.#storeSession;
		const historySessionId = this.#sessionManager.getSessionId();
		const [injectKey] = this.ctx.keybindings.keysFor("app.btw.inject");
		const panel = new BtwHistoryModel({
			records: this.#historyRecords(store),
			// The terminal history reader scrolls two columns side by side; graphics need whole rows.
			showImages: this.ctx.shell.native() ? this.#showImages : undefined,
			figures: this.ctx.shell.native() ? this.#figures(this.#sessionManager) : undefined,
			thinking: this.#thinkingDisplay,
			obfuscator: () => session && localObfuscator(session),
			onClose: () => this.#historyOverlay?.close(),
			onCopy: record => {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) void this.#copyAnswer(answer, record.id);
			},
			onCancel: record => {
				const req = this.#requestFor(record.id);
				if (req) this.handleCancel(req);
			},
			canBranch: record => this.#branchUnavailableReason(record.id) === undefined,
			onBranch: record => {
				if (this.#requestFor(record.id)) void this.handleBranch(record.id);
			},
			canFollowUp: record => !this.#busy() && !isRunning(record) && !this.#answeringBtw(),
			onFollowUp: (record, question, signal, images) =>
				historySessionId === this.#sessionManager.getSessionId()
					? this.startFollowUp(record.id, question, signal, images)
					: Promise.resolve(false),
			onPasteImage: () => this.ctx.handleImagePaste(),
			onPasteImagePath: path => this.ctx.handleImagePathPaste(path),
			spaceHoldKeys: this.ctx.keybindings.keysFor("app.stt.pushToTalk").map(canonicalKeyId),
			spaceHold: target => this.ctx.dictationSpaceHold(target),
			inject: this.#injectEnabled()
				? {
						state: (record, turnIndex) => this.#injectState(record, turnIndex),
						canSend: record => this.#canSend(record),
						send: record => void this.#inject(record),
					}
				: undefined,
			injectKey: injectKey === undefined ? undefined : canonicalKeyId(injectKey),
			terminalRows: () => this.ctx.shell.size().rows,
			// Tern: Esc puts the sheet away, `x` cancels; terminal: first Esc cancels a running turn, second closes.
			escapeHides: this.ctx.shell.native(),
		});
		this.#historyPanel = panel;
		const handle = this.ctx.shell.overlays.show(
			() =>
				jsx("overlay", {
					...(this.ctx.shell.native() ? btwHistorySheet(panel) : { size: "full", role: "omp.app.screen" }),
					onKey: (key: KeyEvent) => panel.key(key),
					onPaste: (paste: PasteEvent) => {
						if (!panel.composer) return false;
						panel.paste(paste.text);
						return true;
					},
					children: BtwHistoryPanel({ model: panel }),
				}),
			{ onClose: () => this.#historyClosed(handle), blockUnderlyingFocus: !this.ctx.shell.native() },
		);
		this.#historyOverlay = handle;
		this.ctx.promptPasteTarget = {
			node: handle.node,
			attachImage: image => {
				const marker = panel.attachImage(image);
				if (marker) panel.insertText(marker);
			},
			setText: text => panel.setDraft({ text, cursor: text.length }),
			insertText: text => panel.insertText(text),
		};
		return panel;
	}

	/**
	 * The store's topics, with what active requests have streamed since their last save. A settled request
	 * stays active, so one the topic has moved past since must not bring its older record back.
	 */
	#historyRecords(store: BtwHistoryStore): readonly BtwHistoryRecord[] {
		return store.getRecords().map(record => {
			const request = this.#requestFor(record.id);
			return request?.store === store && !isBehind(request.record, record) ? request.record : record;
		});
	}

	#refreshHistory(): void {
		if (this.#historyPanel && this.#store) this.#historyPanel.update(this.#historyRecords(this.#store));
	}

	/** The history sheet closed (Esc, Close, or the shell closing every overlay); focus went back where it was. */
	#historyClosed(handle: OverlayHandle): void {
		if (this.#historyOverlay !== handle) return;
		this.#historyOverlay = undefined;
		this.#historyPanel?.dispose();
		this.#historyPanel = undefined;
		if (this.ctx.promptPasteTarget?.node === handle.node) this.ctx.promptPasteTarget = undefined;
		// Closing while a BTW still answers keeps it running: text mode returns
		// to its docked box; Tern answers in its card, or says how to get back.
		const request = this.#viewRequest;
		if (!request || !this.#isActiveRequest(request) || !isRunning(request.record)) return;
		if (!this.ctx.shell.native()) this.#dock(request);
		else {
			const card = this.#cards.get(request.record.id);
			if (!card || !this.#cardShown(card)) {
				this.#hint("/btw is still answering in the background · /btw to reopen it");
			}
		}
	}

	/** Docks `request`'s sheet with its answer so far, in place of any other session's. */
	#dock(request: BtwRequest): void {
		const panel = request.panel;
		if (!panel) return;
		// Deltas reach the panel only while it is docked.
		const latest = getBtwLatestTurn(request.record);
		panel.setThinking(latest.thinking ?? "");
		panel.setAnswer(latest.answer);
		request.docks = true;
		this.#docked = request;
		this.ctx.shell.dock.slot("btw").set(() =>
			BtwPanel({
				question: btwQuestionText(request),
				images: request.images,
				showImages: this.#showImages,
				figures: this.#figures(request.sessionManager),
				thinking: this.#thinkingDisplay,
				obfuscator: () => localObfuscator(request.session),
				state: panel,
				canFollowUp: () => this.canFollowUp(),
				canBranch: () => this.canBranch(),
				canInject: request.injectEnabled ? () => this.canInject() : undefined,
				onCancel: () => this.handleCancel(request),
				onClose: () => this.#dismissInline(),
				onCopy: () => void this.handleCopy(),
				onBranch: () => void this.handleBranch(),
				onInject: () => this.handleInject(),
				onFollowUp: () => this.handleFollowUp(),
			}),
		);
	}

	/** Hides the docked sheet for good: its answer stays in history. */
	#dismissInline(): void {
		if (this.#docked) this.#docked.docks = false;
		this.#hideInline();
	}

	#hideInline(): void {
		const wasDocked = this.#docked !== undefined;
		this.#docked = undefined;
		if (wasDocked) this.ctx.shell.dismissDock("btw");
		else this.ctx.shell.dock.slot("btw").clear();
	}

	#persist(request: BtwRequest, retry = false): Promise<boolean> {
		const pending = retry ? request.store.retry(request.record) : request.store.upsert(request.record);
		const write = pending.then(
			() => {
				request.persisted = true;
				this.#failedWrites.delete(request);
				return true;
			},
			error => {
				if (request.persisted) this.#failedWrites.set(request, toError(error));
				logger.error("BTW history save failed", { error });
				if (request.sessionId === request.sessionManager.getSessionId()) {
					this.#error(`Could not save /btw history: ${toError(error).message}`);
				}
				return false;
			},
		);
		this.#writes.add(write);
		const forget = () => this.#writes.delete(write);
		void write.then(forget, forget);
		return write;
	}

	#updateRequest(request: BtwRequest, patch: Partial<BtwHistoryTurn>): void {
		request.record = patchLatestBtwTurn(request.record, patch);
		// Cancelled before it started: its message is handed back from its own card.
		const card = request.spanTurnIndex === undefined ? undefined : request.span?.turnCards.get(request.spanTurnIndex);
		if (request.span && request.spanTurnIndex !== undefined && card) {
			request.span.record = request.record;
			if (patch.status && patch.status !== "running") {
				card.settledAt = this.now();
				card.mainTurnsSinceSettled = 0;
			}
			// A failed span turn hands its message to main verbatim (`#spanTurnSettled`): keep the card live until that send finishes.
			if (patch.status === "error" && !this.#injects.has(getBtwTurnKey(request.record))) {
				const prev = request.span.metaByTurn.get(request.spanTurnIndex) ?? { autoSteer: true };
				request.span.metaByTurn.set(request.spanTurnIndex, { ...prev, handBack: "agent", delivery: "sending" });
			}
			this.#syncSpanCards(request.span);
		}
	}

	#publish(request: BtwRequest): void {
		this.#refreshHistory();
		if (request.span) {
			this.#syncSpanCards(request.span);
			return;
		}
		const card = this.#cards.get(request.record.id);
		if (card) {
			card.record.set(request.record);
			card.revision.set(card.revision.peek() + 1);
		}
	}

	async #runRequest(request: BtwRequest): Promise<void> {
		try {
			await this.#answer(request);
		} finally {
			if (request.span) this.#spanTurnSettled(request, request.span);
		}
	}

	async #answer(request: BtwRequest): Promise<void> {
		try {
			const startedAt = getBtwLatestTurn(request.record).createdAt;
			const flags = {
				inject: request.injectEnabled,
				working: request.span !== undefined,
				ternActions: sideTernExe() !== undefined && cfgBtwTernActions.get(this.ctx.settings),
			};
			const { model } = request.session;
			// All live side topics (aside and /btw) carry their earlier turns whole, lookups included. After a failed
			// or stopped turn, or a restart, their saved text stands in, here and in what later turns replay.
			const replay =
				this.#replays.get(request.record.id) ??
				(model ? btwHistoryMessages(model, request.history ?? [], flags) : []);
			const { replyText, assistantMessage, messages } = await runBtwTurn(request.session, {
				question: request.question,
				images: request.images,
				replay,
				// The same eligibility as the block and the key: no instruction where a block could never be sent.
				...flags,
				conversationKey: request.conversationKey,
				onThinkingDelta: delta => {
					const latest = getBtwLatestTurn(request.record);
					if (latest.status !== "running") return;
					this.#updateRequest(request, { thinking: (latest.thinking ?? "") + delta, updatedAt: Date.now() });
					if (!this.#isActiveRequest(request)) return;
					if (this.#docked === request) request.panel?.appendThinking(delta);
					this.#publish(request);
				},
				onTextDelta: delta => {
					const latest = getBtwLatestTurn(request.record);
					if (latest.status !== "running") return;
					const nextAnswer = latest.answer + delta;
					this.#updateRequest(request, { answer: nextAnswer, updatedAt: Date.now() });
					// A span turn's block steers main the moment it closes, while the rest of the answer streams.
					if (request.span) {
						const key = getBtwTurnKey(request.record);
						const resolved = this.#injects.has(key)
							? undefined
							: resolveBtwInject(nextAnswer, request.spanMessage?.draft.text ?? request.question);
						if (resolved !== undefined) void this.#steerHeld(request, key, resolved.text);
					}
					if (!this.#isActiveRequest(request)) return;
					if (this.#docked === request) request.panel?.appendText(delta);
					this.#publish(request);
				},
				signal: request.abortController.signal,
			});
			if (!isRunning(request.record)) return;
			if (messages?.length) {
				this.#replays.set(request.record.id, [
					...replay,
					btwPromptMessage(request.question, request.images, flags, startedAt),
					...messages,
				]);
			}
			const key = getBtwTurnKey(request.record);
			const resolved =
				request.injectEnabled && !this.#injects.has(key)
					? resolveBtwInject(replyText, request.spanMessage?.draft.text ?? request.question)
					: undefined;
			// Keep a placed span card live through the delivery of a steer that only closed in the final reply.
			if (resolved !== undefined && request.span && request.spanTurnIndex !== undefined) {
				const prev = request.span.metaByTurn.get(request.spanTurnIndex) ?? { autoSteer: true };
				request.span.metaByTurn.set(request.spanTurnIndex, { ...prev, delivery: "sending" });
			}
			this.#updateRequest(request, { answer: replyText, status: "complete", updatedAt: Date.now() });
			// A span turn's block that never closed mid-stream (the final text differs) still steers main now.
			if (resolved !== undefined && request.span) void this.#steerHeld(request, key, resolved.text);
			else if (resolved !== undefined) {
				this.#injects.set(key, "ready");
				this.#injectsChanged(request.record);
			}
			if (this.#isActiveRequest(request)) {
				request.panel?.setAnswer(replyText);
				request.panel?.markComplete();
				// An answer for a session out of view says whose it is. Tern: one folded away or left only in
				// history says it is ready. An aside shows in its own card.
				if (
					!request.span &&
					this.#docked !== request &&
					request.sessionId !== this.#sessionManager.getSessionId()
				) {
					this.ctx.showStatus(`/btw answer ready in ${request.agentId ?? "the main session"}`, feedback.hint);
				} else if (this.ctx.shell.native() && !this.#historyOverlay && !request.span) {
					const card = this.#cards.get(request.record.id);
					if (!card) this.ctx.showStatus("/btw answer ready · /btw to read it", feedback.hint);
					else if (card.folded.peek()) this.ctx.showStatus("/btw answer ready", feedback.hint);
				}
				if (isCopyableRecord(request.record)) {
					request.completed = {
						copyText: replaceTabs(replyText).trim(),
						assistantMessage: assistantMessageWithReplyText(assistantMessage, replyText),
					};
				}
			}
		} catch (error) {
			if (!isRunning(request.record)) return;
			this.#replays.delete(request.record.id);
			const cancelled = request.abortController.signal.aborted;
			const message = toError(error).message;
			this.#updateRequest(request, {
				status: cancelled ? "cancelled" : "error",
				updatedAt: Date.now(),
				...(cancelled ? {} : { error: message }),
			});
			if (this.#isActiveRequest(request)) {
				if (cancelled) request.panel?.markAborted();
				else request.panel?.markError(message);
			}
		}
		this.#persist(request);
		if (this.#isActiveRequest(request)) this.#publish(request);
	}

	/** A card's right-click entries: what can be done with its topic now; a press re-checks. */
	#noteMenu(card: SideCardView, record: BtwHistoryRecord, folded: boolean): TspMenuEntry[] {
		const entries: TspMenuEntry[] = [];
		const status = getBtwLatestTurn(record).status;
		if (!card.unstarted && status !== "running" && this.#focus.peek() !== record.id)
			entries.push({ id: "btw-reply", label: "Follow up", icon: "corner-down-right" });
		if (this.#canSteer(record)) entries.push({ id: "btw-steer", label: "Steer with this", icon: "send" });
		if (this.#canSend(record)) entries.push({ id: "btw-inject", label: BTW_INJECT_LABEL });
		if (getBtwCopyText(record, card.firstTurn.peek()) !== undefined)
			entries.push({ id: "btw-copy", label: "Copy answer", icon: "copy" });
		if (this.#conversation(record) !== undefined)
			entries.push({ id: "btw-copy-conversation", label: "Copy conversation", icon: "copy" });
		const active = this.#requestFor(record.id);
		// An earlier card of the topic has no say over the turn asked since.
		if (active && getBtwTurnKey(active.record) === getBtwTurnKey(record)) {
			if (status === "running") entries.push({ id: "btw-stop", label: "Stop answer", icon: "stop" });
			else if (status === "complete" && !record.followUps?.length) {
				entries.push({ id: "btw-branch", label: "Branch into chat", icon: "branch" });
			}
		}
		entries.push(
			{ id: "btw-history", label: "Open in BTW history", icon: "history" },
			"-",
			folded ? { id: "btw-expand", label: "Expand" } : { id: "btw-fold", label: "Fold" },
		);
		return entries;
	}

	/** A card's `<inject>` block: pending while a non-aside turn asked with the instruction streams, else as history shows it. */
	#noteInjectState(card: SideCardView, record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined {
		if (card.turnMeta.peek().get(turnIndex)?.autoSteer) return undefined;
		if (getBtwTurns(record)[turnIndex]?.status !== "running") return this.#injectState(record, turnIndex);
		const request = this.#requestFor(record.id);
		return request && !request.span && request.injectEnabled ? "pending" : undefined;
	}

	#runNoteAction(card: SideCardView, record: BtwHistoryRecord, action: BtwNoteAction): void {
		const focused = this.#focus.peek() === record.id;
		switch (action) {
			case "btw-focus":
				if (focused) this.#focus.set(undefined);
				else if (this.#takesFollowUps(card)) this.#focus.set(record.id);
				return;
			case "btw-blur":
				if (focused) this.#focus.set(undefined);
				return;
			case "btw-expand":
				this.#setEntryFolded(card, false, true);
				if (this.#takesFollowUps(card)) this.#focus.set(record.id);
				return;
			case "btw-reply":
				if (card.unstarted) return;
				// The follow-up shows in the topic's newest card.
				this.#setEntryFolded(this.#cards.get(record.id) ?? card, false, true);
				this.#focus.set(record.id);
				return;
			case "btw-fold":
				this.#setEntryFolded(card, true, true);
				return;
			case "btw-copy": {
				const answer = getBtwCopyText(record, card.firstTurn.peek());
				if (answer !== undefined) void this.#copyAnswer(answer);
				return;
			}
			case "btw-copy-conversation": {
				const conversation = this.#conversation(record);
				if (conversation !== undefined) void this.#copyAnswer(conversation, undefined, "conversation");
				return;
			}
			case "btw-inject":
				if (this.#canSend(record)) void this.#inject(record, card);
				return;
			case "btw-steer":
				if (this.#canSteer(record)) void this.#steer(record);
				return;
			case "btw-branch":
				void this.handleBranch(record.id);
				return;
			case "btw-stop": {
				const req = this.#requestFor(record.id);
				if (req) this.handleCancel(req);
				return;
			}
			case "btw-history":
				if (this.#store) this.#showHistory(this.#store).showRecord(record.id);
				return;
		}
	}

	/**
	 * After a rebuild or a view change, puts live side cards due there where their messages were sent; a plain
	 * terminal docks the view's own `/btw` sheet again, Tern restores persisted branch topics folded before the
	 * first newer message. Never rejects.
	 */
	async placeNotes(): Promise<void> {
		this.#restoreCards();
		if (!this.ctx.shell.native()) {
			const request = this.#viewRequest;
			if (request?.docks && request !== this.#docked && !this.#historyOverlay) this.#dock(request);
			return;
		}
		if (this.#store && this.#storeKey === this.#viewStoreKey()) {
			this.#storeSession = this.#viewSession;
			this.#placeNotes(this.#store);
			return;
		}
		if (this.#startingBtw || this.#transitionCount > 0) return;
		const sessionId = this.#sessionManager.getSessionId();
		try {
			const store = await this.#loadHistory();
			if (store === this.#store && sessionId === this.#sessionManager.getSessionId()) this.#placeNotes(store);
		} catch (error) {
			logger.warn("BTW notes not restored", { error: toError(error).message });
		}
	}

	/** The `shown` blocks of the view's messages, the one streaming last, in transcript order with when each was created. */
	#messageAnchors(shown: ReadonlySet<TranscriptBlock>): { at: number; block: TranscriptBlock }[] {
		const anchors: { at: number; block: TranscriptBlock }[] = [];
		for (const entry of this.#sessionManager.getBranch()) {
			if (entry.type !== "message") continue;
			const block = this.ctx.transcriptBlocks.get(entry.message);
			if (block && shown.has(block)) anchors.push({ at: entry.message.timestamp, block });
		}
		const streaming = this.ctx.streaming;
		const message = streaming?.message.peek();
		if (message && shown.has(streaming!.block)) anchors.push({ at: message.timestamp, block: streaming!.block });
		return anchors;
	}

	#placeNotes(store: BtwHistoryStore): void {
		const shown = new Set(untrack(this.ctx.shell.transcript.blocks));
		const onBranch = new Set(this.#sessionManager.getBranch().map(entry => entry.id));
		const anchors = this.#messageAnchors(shown);
		const viewSession = this.#viewSession;
		const focusedAgentId = this.ctx.focusedAgentId;
		const inserts: { before: TranscriptBlock | undefined; at: number; card: SideCardView }[] = [];
		for (const record of this.#historyRecords(store)) {
			if (record.leafId !== null && !onBranch.has(record.leafId)) continue;
			const existing = this.#cards.get(record.id);
			if (existing) {
				existing.session = viewSession;
				existing.record.set(record);
				existing.revision.set(existing.revision.peek() + 1);
				if (this.#cardShown(existing, shown)) continue;
				const before = anchors.find(anchor => anchor.at > existing.sentAt)?.block;
				inserts.push({ before, at: existing.sentAt, card: existing });
				continue;
			}
			const name = this.#asideRecordIds.has(record.id) ? "aside" : "btw";
			const created = this.#createCard(
				record,
				name,
				true,
				viewSession,
				this.#sessionManager.getSessionId(),
				focusedAgentId,
				record.createdAt,
			);
			const before = anchors.find(anchor => anchor.at > record.createdAt)?.block;
			inserts.push({ before, at: record.createdAt, card: created });
		}
		// Oldest first: cards before one anchor keep their order, each landing right before it.
		inserts.sort((a, b) => a.at - b.at);
		for (const { before, card } of inserts) this.#mountCard(card, before);
		const focus = this.#focus.peek();
		if (focus !== undefined && !this.#cards.has(focus)) this.#focus.set(undefined);
	}

	/** The request is current and its own session is still loaded, whichever view is on screen. */
	#isActiveRequest(request: BtwRequest): boolean {
		return (
			(this.#btwRequests.get(request.sessionId) === request ||
				this.#spanRequests.get(request.agentId) === request) &&
			request.sessionId === request.sessionManager.getSessionId()
		);
	}
}
