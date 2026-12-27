import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { jsx, type JSXNode, type KeyEvent, type PasteEvent, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import type { RichTextPart, TspMenuEntry } from "@oh-my-pi/pi-wire";
import { logger, Snowflake, toError, withTimeout } from "@oh-my-pi/pi-utils";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import {
	type AgentViewSession,
	type AgentViewSessionManager,
	localObfuscator,
} from "../../session/agent-session-handle";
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
import {
	composerDraft,
	holdsDraft,
	type HeldDraft,
	restoreDetachedDraft,
	type ReturnedDraft,
	type ReturnedPlace,
} from "../../slash-commands/helpers/draft";
import { capturePage } from "../../tools/browser/page-shot";
import { actionKey } from "../../ui/keys/hints";
import type { SideFigureOptions } from "../../ui/overlays/panels/btw-figures";
import { BtwHistoryPanel, btwHistorySheet } from "../../ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../ui/overlays/panels/btw-history-panel-model";
import { BtwPanel, BtwPanelState } from "../../ui/overlays/panels/btw-panel";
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
	store: BtwHistoryStore;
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
	/** The submission as typed: sent to main in its place, or handed back to the composer. */
	draft: { text: string; richText?: readonly RichTextPart[]; imageLinks?: readonly (string | undefined)[] };
}

export type ReturnAsidesOptions =
	| { readonly unrecorded?: false }
	| {
			/** Also those on their way to the agent, when the stop that follows would drop them. */
			readonly unrecorded: true;
			/**
			 * Puts other input back in the composer, behind the asides; `queued` of them waited on the agent's queue.
			 * Calls `open` right before it changes the composer: asides that returned earlier step out of its way.
			 */
			readonly behind?: (queued: number, open: () => void) => void;
	  };

/** Optimistic mid-turn aside preview shown immediately on Enter while allowing a double-Enter direct steer. */
export interface BtwAsideStage {
	/** Resolves if main's run ends before the double-Enter window expires. */
	readonly runEnded: Promise<void>;
	/** Main's run ended first: the message is on its way to main or back in the composer, so its sender lets it go. */
	readonly taken: boolean;
	/** Drops the staged preview; the message is its sender's again. */
	cancel(): void;
	/** Commits the staged message into the active working span. */
	commit(): Promise<void>;
	/** Sends the staged message to main as is. It returns to the composer if main leaves before recording it. */
	steer(): Promise<void>;
}

/** Completed main turns after an aside settles before it counts as stale in a long run. */
export const ASIDE_STALE_TURNS = 4;

/** Minimum reading grace (ms) after an aside settles before staleness can fold it. */
export const ASIDE_STALE_MS = 2 * 60_000;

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
	readonly resolveRunEnded: () => void;
}

/** A user's message on its way to main (as is, or as an aside's request), which main has not recorded yet. */
interface MainSend {
	/** Ends the send for good, and those that waited behind it: their messages, for the composer. */
	take(): BtwSpanMessage[];
	/** What main will record for it, once it waits on main's queue (`queued`) or its own turn is being prepared. */
	recorded?: AgentMessage;
	queued?: boolean;
	returned?: boolean;
	/** Main refused it; its card offers a retry. */
	failed?: boolean;
}

/** A message going to main as typed, and what shows its delivery: its turn, or the card of one that never started. */
interface VerbatimSend {
	readonly message: BtwSpanMessage;
	readonly spanTurn?: { readonly span: BtwSpan; readonly turnIndex: number };
	readonly unstarted?: SideCardView;
}

/**
 * The side topic answering what the user sends while main works (`steeringTarget: aside`): one per main run.
 * Later messages are turns following up on earlier ones; each shows in its own card, where it was sent.
 */
interface BtwSpan {
	/** Main's session when the span opened: a session move drops the span. */
	readonly sessionId: string;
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
	/** Opened while main's turn was still in its setup, before its run. */
	beforeRun: boolean;
	/** The message `#start` is in flight for: a hand-back waits for it, so that message keeps its place. */
	starting?: SpanEntry;
	readonly queue: SpanEntry[];
	/** Optimistic turns waiting for the brief double-Enter direct-steer window. */
	readonly staged: StagedSpanTurn[];
	/** Main's run ended: what the span still holds goes to main, or back to the composer when the run was stopped. */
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

/** Whether two records of a topic end in the same turn, in the same state. */
function sameLatestTurn(a: BtwHistoryRecord, b: BtwHistoryRecord): boolean {
	if (getBtwTurnKey(a) !== getBtwTurnKey(b)) return false;
	const x = getBtwLatestTurn(a);
	const y = getBtwLatestTurn(b);
	return x.status === y.status && x.answer === y.answer && x.updatedAt === y.updatedAt && x.error === y.error;
}

function isCopyableRecord(record: BtwHistoryRecord): boolean {
	const latest = getBtwLatestTurn(record);
	return latest.status === "complete" && replaceTabs(latest.answer).trim().length > 0;
}

export class BtwController {
	/** Active explicit `/btw` or note follow-up request (independent of mid-turn aside span). */
	#activeBtwRequest: BtwRequest | undefined;
	/** Active mid-turn `aside` span request. */
	#activeSpanRequest: BtwRequest | undefined;
	#branchInFlight = false;
	#copyInFlight = false;
	#startingBtw = false;
	#transitionCount = 0;
	#generation = 0;
	#store: BtwHistoryStore | undefined;
	#storePromise: Promise<BtwHistoryStore> | undefined;
	/** {@link #viewStoreKey} of the view whose store is open (or opening). */
	#storeKey: string | undefined;
	/** The session whose side questions the open store holds: the names of the secrets its topics mention. */
	#storeSession: AgentViewSession | undefined;
	#historyPanel: BtwHistoryModel | undefined;
	#historyOverlay: OverlayHandle | undefined;
	/** True while the plain-terminal `/btw` sheet is docked in `dock.slot("btw")`. */
	#visible = false;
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
	readonly #injects = new Map<string, "ready" | "sending" | "sent" | "returned">();
	/** The user's messages main has not recorded, by send key, in the order they were sent. */
	readonly #sends = new Map<string, MainSend>();
	/** Sends followed in main's session until recorded (`message_end`) or withdrawn (`queue_update`). */
	readonly #deliveries = new Map<
		AgentMessage,
		{ readonly sessionId: string; readonly stop: () => void; readonly finish: (taken: boolean) => void }
	>();
	/** "Steer with this" per latest turn (`getBtwTurnKey`): absent until sent, so a new follow-up may steer again. */
	readonly #steers = new Map<string, "sending" | "sent">();
	/** Sends waiting for startup-deferred extensions, by key: `dispose()` runs each one's cancel. */
	readonly #awaitingExtensions = new Map<string, () => void>();
	/** The span of main's current run; undefined until a message is sent while it works. */
	#span: BtwSpan | undefined;
	/** Spans whose run ended while a turn of theirs was still starting: their messages are on their way to main. */
	readonly #closing = new Set<BtwSpan>();
	/** When each message was sent, relative to the others: together they return in that order. */
	readonly #sendOrder = new WeakMap<BtwSpanMessage, number>();
	#sendCount = 0;
	readonly #bySendOrder = (a: BtwSpanMessage, b: BtwSpanMessage): number =>
		this.#sendOrder.get(a)! - this.#sendOrder.get(b)!;
	/**
	 * The messages that last went back to the composer, the user's draft `behind` them, and what it `held` then. While
	 * it still holds that, others that return take their place among them.
	 */
	#returned:
		| { readonly messages: readonly BtwSpanMessage[]; readonly behind: HeldDraft; readonly held: ReturnedDraft }
		| undefined;

	constructor(
		private readonly ctx: InteractiveModeContext,
		private readonly now: () => number = Date.now,
	) {}

	readonly #showImages = () => this.ctx.figureDisplay.showImages();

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

	/** Focused agents share main's artifacts directory; scope their history by session id. */
	get #historyScope(): string | undefined {
		return this.ctx.focusedAgentId ? this.#sessionManager.getSessionId() : undefined;
	}

	#viewStoreKey(): string {
		const manager = this.#sessionManager;
		return JSON.stringify([manager.getSessionId(), manager.getArtifactsDir() ?? null, this.#historyScope ?? null]);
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

	#answeringBtw(): boolean {
		return this.#activeBtwRequest !== undefined && isRunning(this.#activeBtwRequest.record);
	}

	#requestFor(recordId: string): BtwRequest | undefined {
		if (this.#activeBtwRequest?.record.id === recordId) return this.#activeBtwRequest;
		if (this.#activeSpanRequest?.record.id === recordId) return this.#activeSpanRequest;
		return undefined;
	}

	/** Whether /btw owns Escape: an open plain-terminal `/btw` sheet, or a focused card in Tern. */
	hasActiveRequest(): boolean {
		return this.#visible || this.#focus() !== undefined;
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
		const request = this.#activeBtwRequest;
		const shown = this.#visible || (this.ctx.shell.native() && this.#historyOverlay !== undefined);
		if (!shown || !request || !isCopyableRecord(request.record)) return false;
		// Branch promotion rewrites the main session; focused-subagent answers stay side-only.
		return request.session === this.ctx.session && !this.ctx.focusedAgentId && request.completed !== undefined;
	}

	#branchUnavailableReason(recordId?: string): string | undefined {
		if (this.#branchInFlight) return "a branch is already in progress";
		if ([...this.#injects.values(), ...this.#steers.values()].includes("sending"))
			return "a /btw prompt is still sending";
		if (this.#transitionCount > 0) return "a session operation is in progress";
		const request = recordId ? this.#requestFor(recordId) : this.#activeBtwRequest;
		const shown =
			this.#visible ||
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
		const request = this.#activeBtwRequest;
		return (
			this.#visible && !this.#copyInFlight && request?.completed !== undefined && isCopyableRecord(request.record)
		);
	}

	async #copyAnswer(answer: string, historyRecordId?: string, what = "answer"): Promise<boolean> {
		if (this.#copyInFlight || !answer.trim()) return false;
		this.#copyInFlight = true;
		// Clipboard writes settle asynchronously; the user may close this panel or
		// start another /btw before they do. Confirm only the still-active surface.
		const inlineRequest = historyRecordId === undefined ? this.#activeBtwRequest : undefined;
		try {
			await copyToClipboard(replaceTabs(answer).trim());
			this.ctx.showStatus(`Copied /btw ${what} to clipboard`, feedback.receipt);
			if (historyRecordId !== undefined) this.#historyPanel?.markCopied(historyRecordId, answer);
			else if (inlineRequest && this.#visible && this.#activeBtwRequest === inlineRequest) {
				inlineRequest.panel?.markCopied();
			}
		} catch (error) {
			this.#error(error);
		} finally {
			this.#copyInFlight = false;
		}
		return true;
	}

	async handleCopy(): Promise<boolean> {
		const completed = this.#activeBtwRequest?.completed;
		if (!completed || !this.canCopy()) return false;
		return this.#copyAnswer(completed.copyText);
	}

	async handleBranch(recordId?: string): Promise<boolean> {
		const unavailableReason = this.#branchUnavailableReason(recordId);
		if (unavailableReason) return this.#hint(`/btw branch unavailable: ${unavailableReason}`);
		const request = recordId ? this.#requestFor(recordId) : this.#activeBtwRequest;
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
			if (this.#activeBtwRequest === request) request.panel?.markComplete();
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
		if (!this.#visible) return false;
		if (!this.handleCancel(this.#activeBtwRequest)) this.#hideInline();
		return true;
	}

	canFollowUp(): boolean {
		const request = this.#activeBtwRequest;
		return (
			this.#visible &&
			!this.#busy() &&
			request !== undefined &&
			this.#isActiveRequest(request) &&
			// Follow-ups reopen the request's own history; leaving its view parks them.
			request.sessionId === this.#sessionManager.getSessionId() &&
			getBtwLatestTurn(request.record).status === "complete"
		);
	}

	handleFollowUp(): boolean {
		const request = this.#activeBtwRequest;
		if (!request || !this.canFollowUp()) return false;
		return this.#showHistory(request.store).openFollowUp(request.record.id);
	}

	/** Picks the currently-injectable request for `app.btw.inject` (`Alt+I`): active `/btw` or latest retryable aside. */
	#injectTarget(): BtwRequest | undefined {
		const btw = this.#activeBtwRequest;
		if (
			btw &&
			this.#isActiveRequest(btw) &&
			this.#canSend(btw.record) &&
			(this.#visible ||
				this.#historyOverlay !== undefined ||
				(this.ctx.shell.native() && this.#cards.has(btw.record.id)))
		) {
			return btw;
		}
		const spanReq = this.#activeSpanRequest;
		if (spanReq && this.#isActiveRequest(spanReq) && this.#canSend(spanReq.record)) {
			return spanReq;
		}
		return undefined;
	}

	canInject(): boolean {
		return this.#injectTarget() !== undefined;
	}

	handleInject(): boolean {
		const target = this.#injectTarget();
		if (!target) return false;
		void this.#inject(target.record);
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
		return state && state !== "returned" && turnIndex === getBtwTurns(record).length - 1 ? "pending" : undefined;
	}

	/** Inject states of `record`'s turns changed: history, panel, and card show them again. */
	#injectsChanged(record: BtwHistoryRecord): void {
		this.#refreshHistory();
		const active = this.#activeBtwRequest;
		if (active?.record.id === record.id) {
			active.panel?.setInjected(this.#injects.get(getBtwTurnKey(record)) === "sent");
		}
		this.#bumpCard(record.id);
	}

	/** Redraws the topic's cards after host state they show changed. */
	#bumpCard(recordId: string): void {
		const cards = new Set(this.#cardOrder.peek().filter(card => card.id === recordId));
		const newest = this.#cards.get(recordId);
		if (newest) cards.add(newest);
		for (const card of cards) card.revision.set(card.revision.peek() + 1);
	}

	#ensureSpan(): BtwSpan {
		const sessionId = this.ctx.sessionManager.getSessionId();
		if (this.#span?.sessionId === sessionId) return this.#span;
		// Main is moving to another session, and `sessionChanged` has yet to return what the span of the one it left holds.
		this.returnAsides();
		this.#span = {
			sessionId,
			record: undefined,
			cards: new Set(),
			turnCards: new Map(),
			metaByTurn: new Map(),
			answering: false,
			beforeRun: !this.ctx.session.isRunActive,
			queue: [],
			staged: [],
		};
		return this.#span;
	}

	/** Opens the card of a message sent while main works, at the transcript's end. */
	#openSpanCard(span: BtwSpan, message: BtwSpanMessage, meta: SideTurnMeta): SideCardView {
		const at = this.now();
		const record: BtwHistoryRecord = {
			// Provisional: the topic's id once its turn starts.
			id: `aside-${Snowflake.next()}`,
			leafId: this.ctx.sessionManager.getLeafId(),
			question: message.question,
			...(message.images?.length ? { images: message.images } : {}),
			answer: "",
			status: "running",
			createdAt: at,
			updatedAt: at,
		};
		const card = this.#createCard(record, "aside", false, this.ctx.session, span.sessionId, undefined, at);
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
	 * waiting out the brief double-Enter window. `cancel()` and `steer()` remove the preview with zero side turns;
	 * `commit()` starts or queues the side turn.
	 */
	stageAside(message: BtwSpanMessage): BtwAsideStage | undefined {
		if (!message.question.trim() || this.ctx.focusedAgentId || this.ctx.collabGuest) return undefined;
		const span = this.#ensureSpan();
		this.#sendOrder.set(message, this.#sendCount++);
		const card = this.#openSpanCard(span, message, { staging: true, autoSteer: true });
		const { promise: runEnded, resolve: resolveRunEnded } = Promise.withResolvers<void>();
		const entry: StagedSpanTurn = { message, card, resolveRunEnded };
		span.staged.push(entry);
		/** False once the message was cancelled, sent or taken by the end of the run. */
		const unstage = (): boolean => {
			const idx = span.staged.indexOf(entry);
			if (idx < 0) return false;
			span.staged.splice(idx, 1);
			return true;
		};
		return {
			runEnded,
			get taken() {
				return !span.staged.includes(entry);
			},
			cancel: () => {
				if (unstage()) this.#dropCard(card);
			},
			commit: async () => {
				if (!unstage()) return;
				card.turnMeta.set(new Map([[0, AUTO_STEER]]));
				await this.#enqueueInSpan(span, message, card);
			},
			steer: async () => {
				if (!unstage()) return;
				this.#dropCard(card);
				await this.#sendVerbatim({ message });
			},
		};
	}

	/**
	 * Answers a message sent while main works (`steeringTarget: aside`) in its own card, as a turn of the
	 * run's side topic. False when the message cannot be an aside: the caller steers it instead.
	 */
	async askWhileWorking(message: BtwSpanMessage): Promise<boolean> {
		if (!message.question.trim() || this.ctx.focusedAgentId || this.ctx.collabGuest) return false;
		const span = this.#ensureSpan();
		this.#sendOrder.set(message, this.#sendCount++);
		await this.#enqueueInSpan(span, message, this.#openSpanCard(span, message, AUTO_STEER));
		return true;
	}

	/** Starts a side turn for `message` or queues it for one; when none starts, it goes to main with those behind it. */
	async #enqueueInSpan(span: BtwSpan, message: BtwSpanMessage, card: SideCardView): Promise<void> {
		if (span.answering) {
			span.queue.push({ message, card });
			this.#foldAsides(span, card);
			return;
		}
		if (await this.#askInSpan(span, message, card)) {
			this.#foldAsides(span, card);
			return;
		}
		// Main gets it, and whatever queued behind it, as the user's own messages: no card stays.
		const unasked = [{ message, card }, ...span.queue.splice(0)];
		for (const item of unasked) this.#dropCard(item.card);
		await this.#sendAllToMain(unasked.map(item => ({ message: item.message })));
	}

	/**
	 * Main's run ended. Finished: nothing is left to protect it from, so a turn still answering without having sent
	 * a block is cancelled and its message sent to main, then every queued message, in order. Stopped (the user
	 * interrupted it): those messages go back to the composer instead, like queued steers.
	 */
	endWorkingSpan(outcome: "finished" | "stopped"): void {
		this.#restore(this.#endSpan(outcome));
	}

	/** {@link endWorkingSpan}, which leaves the messages of a stopped run to the caller. */
	#endSpan(outcome: "finished" | "stopped"): BtwSpanMessage[] {
		if (outcome === "finished") this.#autoFoldNotes();
		const span = this.#span;
		if (!span) return [];
		this.#span = undefined;
		const taken = this.#closeSpan(span, outcome);
		if (span.starting) this.#closing.add(span);
		return taken;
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
		for (const card of this.#span?.cards ?? []) {
			if (!card.folded.peek() && !isRunning(card.record.peek())) this.#autoFoldEntry(card);
		}
	}

	/**
	 * Main finished a turn (`turn_end`). A final reply (no tool calls, with visible text) folds the run's
	 * aside cards and unfocused settled `/btw` cards right away; a tool turn advances staleness, so a long run
	 * folds an old aside once both enough turns and the reading grace window have passed.
	 */
	noteMainTurnEnd(options: {
		readonly hasToolCalls: boolean;
		readonly hasText: boolean;
		readonly aborted?: boolean;
	}): void {
		if (options.aborted) return;
		if (!options.hasToolCalls && options.hasText) {
			if (this.#span) this.#foldAsides(this.#span);
			this.#autoFoldNotes();
			return;
		}
		for (const card of this.#span?.cards ?? []) {
			if (card.folded.peek() || card.settledAt === undefined || isRunning(card.record.peek())) continue;
			card.mainTurnsSinceSettled++;
			if (card.mainTurnsSinceSettled >= ASIDE_STALE_TURNS && this.now() - card.settledAt >= ASIDE_STALE_MS) {
				this.#autoFoldEntry(card);
			}
		}
	}

	/**
	 * Ends `span`: takes over any staged previews, hands back what it has not judged, stops a turn still
	 * answering, and folds its cards (or drops them on session move).
	 */
	#closeSpan(span: BtwSpan, outcome: "finished" | "stopped"): BtwSpanMessage[] {
		span.ended = outcome;
		for (const staged of span.staged.splice(0)) {
			// It goes where the rest goes, behind them.
			span.queue.push(staged);
			staged.resolveRunEnded();
		}
		const moved = span.sessionId !== this.ctx.sessionManager.getSessionId();
		// Fold before anything below can settle a card.
		if (!moved) this.#foldAsides(span);
		const taken = this.#handBack(span);
		const request = this.#activeSpanRequest;
		if (request?.span === span && isRunning(request.record)) this.handleCancel(request);
		if (moved) for (const card of span.cards) this.#dropCard(card);
		return taken;
	}

	/**
	 * Main started a run: a span opened during its setup goes on with it; one left by a run that ended without
	 * `agent_end` (a transition) is handed back as stopped.
	 */
	beginWorkingRun(): void {
		const span = this.#span;
		if (span?.beforeRun) {
			span.beforeRun = false;
			return;
		}
		this.endWorkingSpan("stopped");
	}

	/** Ends the span at once and returns the messages it had not judged, now back in the composer. */
	returnAsides(): BtwSpanMessage[] {
		return this.#restore(this.#takeAsides());
	}

	#takeAsides(): BtwSpanMessage[] {
		const span = this.#span;
		if (span) this.#takeStarting(span);
		return this.#endSpan("stopped");
	}

	/** Takes back the message `span` is starting a turn for; `#start` gives up once its message is no longer the one. */
	#takeStarting(span: BtwSpan): void {
		const item = span.starting;
		if (!item) return;
		span.starting = undefined;
		// `#handBack` takes the message of a turn that shows in its card already.
		if (span.turnCards.get(item.card.firstTurn.peek()) === item.card) return;
		// One whose turn is still being saved goes back from its own card.
		const request = this.#activeSpanRequest;
		if (request?.spanMessage === item.message) this.handleCancel(request);
		span.queue.unshift(item);
	}

	/**
	 * {@link returnAsides}, and the messages on their way to main it has not recorded: those a run that ended left
	 * behind, a side turn still starting, and every send. The caller stops main's run next, unless that only waits for
	 * background work. A request main refused keeps its retry. `behind`: see {@link ReturnAsidesOptions}.
	 */
	returnUnrecorded(behind?: (queued: number, open: () => void) => void): BtwSpanMessage[] {
		return this.#returnAll({ aborting: true, behind });
	}

	/**
	 * Main is about to leave its session, or omp to quit (`quit`): {@link returnUnrecorded}, and the requests main
	 * refused. A turn that began is recorded when a quit stops it, but not when main leaves.
	 */
	leaveSession(options?: { readonly quit?: boolean }): void {
		this.#returnAll({ aborting: true, refused: true, unrecordedRun: !options?.quit });
	}

	/** {@link leaveSession}; resolves once the side turn it stopped is saved, so its files can go with the session. */
	async conversationLeaving(): Promise<void> {
		this.leaveSession();
		try {
			await this.flush();
		} catch (error) {
			// Nothing stops the move any more, and `#persist` has shown the failure.
			logger.warn("Left a session with unsaved BTW history", { error: String(error) });
		}
	}

	/**
	 * A session switch or a quit is being prepared, which makes a side turn still starting give up. Takes back those of
	 * a run that ended: they would go to the session about to be left, and no run holds them should it be cancelled.
	 */
	returnClosing(): void {
		this.#restore(this.#takeClosing());
	}

	#takeClosing(): BtwSpanMessage[] {
		const taken: BtwSpanMessage[] = [];
		for (const span of this.#closing) {
			span.ended = "stopped";
			this.#takeStarting(span);
			taken.push(...this.#handBack(span));
		}
		this.#closing.clear();
		return taken;
	}

	/** Main is in another session now, its run perhaps still going: what was sent since it began to leave returns too. */
	sessionChanged(): void {
		this.#returnAll({ refused: true });
		const sessionId = this.ctx.sessionManager.getSessionId();
		for (const card of this.#cardOrder.peek()) {
			if (card.name === "aside" && card.sessionId !== sessionId) this.#dropCard(card);
		}
		if (!this.#span) this.#activeSpanRequest = undefined;
	}

	/** Returns everything not recorded, in send order, whether it was an aside or on its way to main. */
	#returnAll(options: {
		readonly aborting?: boolean;
		readonly refused?: boolean;
		readonly unrecordedRun?: boolean;
		readonly behind?: (queued: number, open: () => void) => void;
	}): BtwSpanMessage[] {
		const taken = [...this.#takeAsides(), ...this.#takeClosing()];
		if (options.refused) {
			for (const cancel of this.#awaitingExtensions.values()) cancel();
			this.#awaitingExtensions.clear();
		}
		let queued = 0;
		for (const send of this.#sends.values()) {
			if (!(send.failed ? options.refused : this.#withdraw(send, options))) continue;
			if (send.queued) queued++;
			taken.push(...send.take());
		}
		let earlier: readonly BtwSpanMessage[] = [];
		options.behind?.(queued, () => {
			const { composer } = this.ctx;
			const last = this.#returned;
			if (!last || !holdsDraft(composer, last.held)) return;
			const { behind } = last;
			composer.setRichText(behind.richText, behind.images, behind.links, behind.audios, behind.audioLinks);
			earlier = last.messages;
			this.#returned = undefined;
		});
		this.#restore([...earlier, ...taken]);
		return taken.sort(this.#bySendOrder);
	}

	/** Whether main will not record `send` any more, so its message may return to the composer. */
	#withdraw(
		{ recorded, queued }: MainSend,
		options: { readonly aborting?: boolean; readonly unrecordedRun?: boolean },
	): boolean {
		// Not admitted yet: `#sendToMain` withdraws it once it is.
		if (!recorded) return true;
		const { session } = this.ctx;
		if (session.messages.includes(recorded)) return false;
		if (session.withdrawPrompt(recorded, options)) return true;
		// Off the queue, the user took it back or the run goes on with it; else its own turn runs.
		return !queued && options.unrecordedRun === true;
	}

	/** Sends what an ended `span` has not judged to main, or returns it for the composer when the run was stopped. */
	#handBack(span: BtwSpan): BtwSpanMessage[] {
		// `#askInSpan` hands back once `#start` settles, so the message it carries stays first.
		if (span.starting || !span.ended) return [];
		const handBack: BtwAsideHandBack = span.ended === "stopped" ? "editor" : "agent";
		const sending: BtwAsideDelivery | undefined = handBack === "agent" ? "sending" : undefined;
		const pending: VerbatimSend[] = [];
		const request = this.#activeSpanRequest;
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
			pending.push({ message: request.spanMessage, spanTurn: { span, turnIndex } });
		}
		for (const { message, card } of span.queue.splice(0)) {
			this.#showUnstarted(card, handBack, sending);
			pending.push({ message, unstarted: card });
		}
		this.#syncSpanCards(span);
		if (pending.length === 0) return [];
		const what = pending.length === 1 ? "your message" : `your ${pending.length} messages`;
		if (span.ended === "stopped") {
			this.ctx.showStatus(`The agent stopped: ${what} went back to the editor`, feedback.hint);
			return pending.map(item => item.message);
		}
		this.ctx.showStatus(`The agent finished: sent it ${what}`, feedback.receipt);
		void this.#sendAllToMain(pending);
		return [];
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
			...this.#cardOrder.peek().filter(other => other !== card && (this.#cardShown(other) || this.#returns(other))),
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
			record: card.record,
			firstTurn: card.firstTurn,
			turnMeta: card.turnMeta,
			showImages: this.#showImages,
			figures: this.#figures(card.session.sessionManager),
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

	/** Folds settled, unfocused `/btw` cards unless the user explicitly reopened them. */
	#autoFoldNotes(): void {
		const focused = this.#focus.peek();
		for (const card of this.#cards.values()) {
			if (card.name !== "btw" || card.id === focused || card.folded.peek() || isRunning(card.record.peek()))
				continue;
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

	/** Whether the user has a draft in the composer, beyond messages that went back to it. */
	hasUserDraft(): boolean {
		const { composer } = this.ctx;
		const last = this.#returned;
		const text = last && holdsDraft(composer, last.held) ? last.behind.text : composer.text();
		return text.trim().length > 0;
	}

	/** What the composer held when messages last went back to it: a new object each time. */
	get returnedDraft(): ReturnedDraft | undefined {
		return this.#returned?.held;
	}

	/** Puts messages back in front of the composer's draft, with their images, in the order they were sent. */
	#restore(messages: readonly BtwSpanMessage[]): BtwSpanMessage[] {
		if (messages.length === 0) return [];
		const { composer } = this.ctx;
		const before = this.#returned;
		const last = before && holdsDraft(composer, before.held) ? before : undefined;
		const behind = last?.behind ?? composerDraft(composer);
		const { length } = behind.text;
		// Those that went back before and are part of `behind` keep their place in it.
		const places: ReturnedPlace[] = [];
		if (last) places.push(...last.held.places.filter(({ start }) => start <= length));
		else if (before && behind.text.endsWith(before.held.text)) places.push(...before.held.places);
		const all = [...(last?.messages ?? []), ...messages].sort(this.#bySendOrder);
		if (last) composer.setRichText(behind.richText, behind.images, behind.links, behind.audios, behind.audioLinks);
		// Each goes in front of the draft, so the first sent goes last.
		for (const message of all.toReversed()) {
			const { draft, images } = message;
			const end = composer.text().length;
			restoreDetachedDraft(composer, draft.richText ?? draft.text, images, draft.imageLinks);
			places.push({ message, start: composer.text().length, end });
		}
		composer.markReturned();
		this.#returned = { messages: all, behind, held: { ...composerDraft(composer), places, behind: length } };
		return messages.toSorted(this.#bySendOrder);
	}

	/** Sends messages to main as the user's own, each once the one before was admitted, so they keep their order. */
	async #sendAllToMain(items: readonly VerbatimSend[]): Promise<void> {
		// The send under way owns those still waiting, and empties the list when it takes them back.
		const waiting = [...items];
		for (let item = waiting.shift(); item; item = waiting.shift())
			if (!(await this.#sendVerbatim(item, waiting))) return;
	}

	/** Starts a span turn for `message`; true once it is the span's to answer (or hand back), false when no turn started. */
	async #askInSpan(span: BtwSpan, message: BtwSpanMessage, card: SideCardView): Promise<boolean> {
		span.answering = true;
		const item: SpanEntry = { message, card };
		span.starting = item;
		let started = false;
		let returned = false;
		try {
			started = await this.#start(message.question, span.record?.id, undefined, message.images, undefined, {
				span,
				message,
				card,
			});
		} finally {
			returned = span.starting !== item;
			span.starting = undefined;
			this.#closing.delete(span);
			if (!started) span.answering = false;
		}
		if (!span.ended) return started;
		// Main's run ended while the turn was starting: hand back now, this message first.
		if (!started && !returned) span.queue.unshift(item);
		this.#restore(this.#handBack(span));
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
			void this.#sendVerbatim({ message: request.spanMessage, spanTurn: { span, turnIndex } });
		}
		void this.#pumpSpan(span);
	}

	/** Answers the span's queued messages one at a time; one no turn takes goes to main as is. */
	async #pumpSpan(span: BtwSpan): Promise<void> {
		while (!span.answering && !span.ended) {
			// Main moved to another session: the span's messages go nowhere.
			if (span.sessionId !== this.ctx.sessionManager.getSessionId()) return;
			const next = span.queue.shift();
			if (!next) return;
			if (await this.#askInSpan(span, next.message, next.card)) return;
			this.#showUnstarted(next.card, "agent", "sending");
			await this.#sendVerbatim({ message: next.message, unstarted: next.card });
		}
	}

	/** Shows on its card whether main took a message sent as is, or it went back to the composer. */
	#verbatimSettled({ spanTurn, unstarted }: VerbatimSend, sent: boolean): void {
		if (unstarted) this.#showUnstarted(unstarted, sent ? "agent" : "editor", sent ? undefined : "failed");
		if (spanTurn) {
			const prev = spanTurn.span.metaByTurn.get(spanTurn.turnIndex) ?? { autoSteer: true };
			spanTurn.span.metaByTurn.set(spanTurn.turnIndex, {
				...prev,
				...(sent ? {} : { handBack: "editor" as const }),
				delivery: sent ? undefined : "failed",
			});
			this.#syncSpanCards(spanTurn.span);
		}
	}

	/**
	 * Sends the user's own message to main: a steer while it runs, a new turn when idle. Resolves once it was
	 * admitted (true) or not (false), not when a turn it started ends. One that did not go returns to the composer,
	 * followed by the messages `waiting` behind it, unless the next one is already on its way. It stays in
	 * {@link #sends} until main records it: a turn's setup or a queue main leaves can still drop it.
	 */
	async #sendVerbatim(item: VerbatimSend, waiting: VerbatimSend[] = []): Promise<boolean> {
		const { message } = item;
		const key = `verbatim:${Snowflake.next()}`;
		const settled = Promise.withResolvers<boolean>();
		const behind = waiting.length;
		const send: MainSend = {
			take: () => {
				this.#endSend(key, send);
				const unsent = waiting.length === behind ? [item, ...waiting.splice(0)] : [item];
				for (const one of unsent) this.#verbatimSettled(one, false);
				settled.resolve(false);
				return unsent.map(one => one.message);
			},
		};
		this.#sends.set(key, send);
		void this.#sendToMain(
			message.draft.text,
			key,
			(sent, reason) => {
				if (send.returned) return;
				if (sent) {
					if (!send.recorded) this.#sends.delete(key);
					this.#verbatimSettled(item, true);
					settled.resolve(true);
					return;
				}
				this.#restore(send.take());
				this.#hint(`Message not sent${reason ? `: ${reason}` : ""} · back in the editor`);
			},
			() => {},
			{ images: message.images, richText: message.draft.richText },
			undefined,
			{
				send,
				delivered: taken => {
					this.#sends.delete(key);
					if (!taken) this.#verbatimSettled(item, false);
				},
			},
		);
		return settled.promise;
	}

	/** `send` goes back to the composer: nothing may send or return it again. */
	#endSend(key: string, send: MainSend): void {
		send.returned = true;
		this.#sends.delete(key);
		if (send.recorded) this.#stopFollowing(send.recorded);
	}

	/**
	 * Follows a message in main's session until main records it (`message_end`), or the user takes one that was
	 * `queued` back (`queue_update` while neither queued nor recorded).
	 */
	#follow(message: AgentMessage, queued: boolean, delivered: (taken: boolean) => void): void {
		const { session } = this.ctx;
		const finish = (taken: boolean): void => {
			this.#stopFollowing(message);
			delivered(taken);
		};
		const stop = session.subscribe(event => {
			if (event.type === "message_end" && event.message === message) finish(true);
			else if (queued && event.type === "queue_update") {
				// The session can take a message out and put it back in one go: inspect once it is done.
				queueMicrotask(() => {
					if (!this.#deliveries.has(message) || session.isQueuedMessage(message)) return;
					// Recorded already: its `message_end` follows.
					if (!session.messages.includes(message)) finish(false);
				});
			}
		});
		this.#deliveries.set(message, { sessionId: this.ctx.sessionManager.getSessionId(), stop, finish });
	}

	#stopFollowing(message: AgentMessage): void {
		this.#deliveries.get(message)?.stop();
		this.#deliveries.delete(message);
	}

	/**
	 * Delivers an `<inject>` steer block to the main session (shared by mid-turn asides and `/btw` cards).
	 * A dropped or refused send rolls back to `"ready"` so the user can retry; an aside's message main has not taken
	 * by the time it leaves the session returns to the composer.
	 */
	async #deliverInject(
		record: BtwHistoryRecord,
		key: string,
		text: string,
		options?: {
			readonly images?: readonly ImageContent[];
			/** The message an aside's block stands for. */
			readonly message?: BtwSpanMessage;
			readonly span?: BtwSpan;
			readonly turnIndex?: number;
			readonly waitKey?: string;
		},
	): Promise<void> {
		const span = options?.span;
		const turnIndex = options?.turnIndex;
		const setDelivery = (delivery: BtwAsideDelivery) => {
			if (!span || turnIndex === undefined) return;
			const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
			span.metaByTurn.set(turnIndex, { ...prev, delivery });
			this.#syncSpanCards(span);
		};
		const message = options?.message;
		// A retry goes on with the entry of the send that failed.
		let send = this.#sends.get(key);
		if (send) send.failed = false;
		else if (message && span && turnIndex !== undefined) {
			const created: MainSend = {
				take: () => {
					this.#endSend(key, created);
					// Back in the composer: neither a retry nor a turn still answering may send it again.
					this.#injects.set(key, "returned");
					const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
					span.metaByTurn.set(turnIndex, { ...prev, handBack: "editor", delivery: "failed" });
					this.#syncSpanCards(span);
					this.#injectsChanged(record);
					return [message];
				},
			};
			send = created;
			this.#sends.set(key, send);
		}
		this.#injects.set(key, "sending");
		setDelivery("sending");
		this.#injectsChanged(record);
		await this.#sendToMain(
			text,
			options?.waitKey ?? key,
			(sent, reason) => {
				if (send?.returned) return;
				this.#injects.set(key, sent ? "sent" : "ready");
				if (sent) {
					if (!send?.recorded) this.#sends.delete(key);
				} else if (send) {
					send.failed = true;
					send.recorded = undefined;
					send.queued = false;
				}
				// Queued, not taken: the user can still withdraw it, so its card settles once that is final.
				if (!sent || !send?.queued) setDelivery(sent ? "sent" : "failed");
				this.#injectsChanged(record);
				if (sent) return;
				if (span) {
					this.#error(`Aside could not steer the agent: ${reason ?? "dropped"}`);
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
				if (send) send.failed = true;
			},
			undefined,
			span && turnIndex !== undefined ? { images: options?.images, span, turnIndex } : undefined,
			send && {
				send,
				delivered: taken => {
					this.#sends.delete(key);
					if (!span || turnIndex === undefined) return;
					const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
					span.metaByTurn.set(turnIndex, {
						...prev,
						...(taken ? {} : { handBack: "editor" as const }),
						delivery: taken ? "sent" : "failed",
					});
					this.#syncSpanCards(span);
				},
			},
			getBtwTurns(record).at(turnIndex ?? -1)?.question,
		);
	}

	/** Steers main with the block a span turn holds, as soon as it closes; a failed send stays ready for retry. */
	#steerHeld(request: BtwRequest, key: string, text: string): Promise<void> {
		return this.#deliverInject(request.record, key, text, {
			images: request.images,
			message: request.spanMessage,
			span: request.span,
			turnIndex: request.spanTurnIndex,
			waitKey: `held:${key}`,
		});
	}

	/**
	 * Steers the main session with the topic's prompt. A send dropped or refused turns back to ready
	 * (the inject key retries it).
	 */
	async #inject(record: BtwHistoryRecord): Promise<void> {
		const text = getBtwRecordInject(record);
		if (!text) return;
		// Any of a run's cards can retry its own turn's steer, not only the latest.
		const turnIndex = getBtwTurns(record).length - 1;
		const span = this.#cardOrder
			.peek()
			.find(card => card.id === record.id && card.span?.turnCards.get(turnIndex) === card)?.span;
		await this.#deliverInject(
			record,
			getBtwTurnKey(record),
			text,
			span && { images: getBtwLatestTurn(record).images, span, turnIndex },
		);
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
		await this.#sendToMain(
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

	/**
	 * Steers the main session with `text` (a new turn when idle). Text a side answer wrote goes as a
	 * `btw → main` message (`BTW_INJECT_MESSAGE_TYPE`), never run as a command; the user's own submission
	 * goes as their prompt, templates unexpanded. `settle` hears once whether it went: true once admitted; false when
	 * dropped or refused before reaching the transcript or steer queue, with the reason when there is one.
	 * A later failure stays sent so it is never sent twice. While deferred extensions load, the send
	 * waits under `key`, and `leaveSession()` runs `cancel` for it instead.
	 */
	async #sendToMain(
		text: string,
		key: string,
		settle: (sent: boolean, reason?: string) => void,
		cancel: () => void,
		/** The user's own submission (a verbatim send): its images and rich text go with it. */
		submission?: { images?: ImageContent[]; richText?: readonly RichTextPart[] },
		/**
		 * A `btw → main` request's images (its question's), and the aside card already showing it: while that card
		 * is on screen, main's transcript draws no `btw → main` block for it (one after a rebuild drops the card).
		 */
		inject?: {
			readonly images?: readonly ImageContent[];
			readonly span: BtwSpan;
			readonly turnIndex: number;
		},
		/** The entry that names main's message from admission on; `delivered` hears what {@link #follow} finds. */
		tracked?: { readonly send: MainSend; readonly delivered: (taken: boolean) => void },
		/** The question a side answer's text rewrites, whose magic keywords still apply. */
		keywordSource?: string,
	): Promise<void> {
		const session = this.ctx.session;
		if (session.hasPendingDeferredExtensions) {
			// `prompt()` would wait for deferred extensions before its own session-switch checks, so a
			// `/new` meanwhile could land this prompt in the new session. Wait here instead: `leaveSession()`
			// cancels the wait, and a session move in progress drops the send.
			const sessionId = this.ctx.sessionManager.getSessionId();
			this.#awaitingExtensions.set(key, cancel);
			let failure: string | undefined;
			try {
				await session.loadDeferredExtensions();
			} catch (error) {
				failure = toError(error).message;
			}
			if (this.#awaitingExtensions.get(key) !== cancel) return;
			this.#awaitingExtensions.delete(key);
			if (
				failure !== undefined ||
				this.#transitionCount > 0 ||
				sessionId !== this.ctx.sessionManager.getSessionId()
			) {
				settle(false, failure);
				return;
			}
			if (tracked?.send.returned) return;
		}
		let admitted = false;
		let queued = false;
		let reclaimed = false;
		let main: AgentMessage | undefined;
		let recorded = false;
		/** False when the message went back to the composer before main admitted it: it must not go after all. */
		const follow = (message: AgentMessage): boolean => {
			if (tracked?.send.returned) {
				session.withdrawPrompt(message);
				return false;
			}
			main = message;
			if (tracked) Object.assign(tracked.send, { recorded: message, queued });
			this.#follow(message, queued, taken => {
				recorded = taken;
				tracked?.delivered(taken);
			});
			return true;
		};
		const delivery = {
			streamingBehavior: "steer" as const,
			throwOnDrop: true,
			takeBack: (reason?: string) => {
				reclaimed = true;
				settle(false, reason);
			},
			onPromptStarted: (message: AgentMessage) => void follow(message),
			onPromptQueued: (messages: readonly AgentMessage[]) => {
				queued = true;
				const message = messages.at(-1);
				if (!message || !follow(message) || !inject) return;
				const { span, turnIndex } = inject;
				const prev = span.metaByTurn.get(turnIndex) ?? { autoSteer: true };
				span.metaByTurn.set(turnIndex, { ...prev, injected: message });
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
					},
					{ ...delivery, queueChipText: text, keywordSource },
				);
			}
			// A drop while queueing resolves without admission: nothing was sent.
			if (!admitted && !reclaimed) settle(false);
			else if (main && !queued) this.#deliveries.get(main)?.finish(true);
		} catch (error) {
			if (reclaimed) return;
			const message = toError(error).message;
			// Already in the steer queue or the transcript: it was sent, so keep the mark.
			if (queued || recorded || (main && session.messages.includes(main))) {
				if (main && !queued) this.#deliveries.get(main)?.finish(true);
				this.#error(message);
			} else settle(false, message);
		} finally {
			// Its own turn is over; a queued message is followed until it is taken.
			if (main && !queued) this.#stopFollowing(main);
		}
	}

	handleCancel(target?: BtwRequest): boolean {
		const request = target ?? (this.#answeringBtw() ? this.#activeBtwRequest : this.#activeSpanRequest);
		if (!request || !isRunning(request.record)) return false;
		this.#replays.delete(request.record.id);
		this.#updateRequest(request, { status: "cancelled", updatedAt: Date.now() });
		request.abortController.abort();
		request.panel?.markAborted();
		this.#persist(request);
		this.#publish(request);
		return true;
	}

	/**
	 * Main may leave its session, or omp quits: closes the view and settles its store. The asides stay with the run
	 * until it is certain ({@link leaveSession}, {@link sessionChanged}).
	 */
	async dispose(): Promise<void> {
		await this.#closeView();
	}

	/** Closes the view and its store; the span of main's run stays. */
	async #closeView(): Promise<void> {
		this.#generation++;
		// Only a session move ends delivery watches: a same-session history open disposes too while steers are queued.
		const sessionId = this.ctx.sessionManager.getSessionId();
		// A run that a branch moved along can still record or drop its message.
		const underWay = new Set(Array.from(this.#sends.values(), send => send.recorded));
		for (const [message, delivery] of this.#deliveries) {
			if (delivery.sessionId !== sessionId && !underWay.has(message)) this.#stopFollowing(message);
		}
		this.#transitionCount++;
		try {
			if (this.#activeBtwRequest && isRunning(this.#activeBtwRequest.record)) {
				this.handleCancel(this.#activeBtwRequest);
			}
			if (
				this.#activeSpanRequest &&
				isRunning(this.#activeSpanRequest.record) &&
				this.#activeSpanRequest.sessionId !== this.ctx.sessionManager.getSessionId()
			) {
				this.handleCancel(this.#activeSpanRequest);
			}
			// A timeout must stop the caller before it moves/deletes the old path.
			// Keep the current view/store available until outstanding writes settle.
			await this.flush();
			this.#historyOverlay?.close();
			this.#hideInline();
			this.#focus.set(undefined);
			// Retain the active same-session span's cards; clear other session cards/stores.
			const kept = this.#span?.cards;
			for (const card of new Set([...this.#cards.values(), ...this.#cardOrder.peek()])) {
				if (card.detached || kept?.has(card)) continue;
				if (card.sessionId !== this.#sessionManager.getSessionId()) this.#dropCard(card);
				else {
					card.detached = true;
					this.#cards.delete(card.id);
				}
			}
			this.#activeBtwRequest?.panel?.close();
			this.#activeBtwRequest = undefined;
			if (!this.#span) this.#activeSpanRequest = undefined;
			this.#replays.clear();
			this.#store = undefined;
			this.#storePromise = undefined;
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
		// An aside has no panel to cancel it from: the move stops it and hands its message back.
		if (this.#busy() || this.#answeringBtw())
			return this.#hint("Wait for the current /btw answer to finish or cancel it before moving.");
		this.#transitionCount++;
		try {
			await this.flush();
			const moved = await operation();
			if (moved) {
				this.returnAsides();
				await this.dispose();
			}
			return moved;
		} catch (error) {
			return this.#error(error);
		} finally {
			this.#transitionCount--;
		}
	}

	async #loadHistory(): Promise<BtwHistoryStore> {
		const key = this.#viewStoreKey();
		const artifactsDir = this.#sessionManager.getArtifactsDir() ?? undefined;
		const scope = this.#historyScope;
		if (this.#storeKey !== key) {
			await this.#closeView();
			if (this.#viewStoreKey() !== key) throw new Error("The session changed while opening BTW history.");
			this.#storeKey = key;
		}
		this.#storeSession = this.#viewSession;
		this.#storePromise ??= BtwHistoryStore.open(artifactsDir, scope);
		const pending = this.#storePromise;
		try {
			const store = await pending;
			if (this.#storePromise === pending) this.#store = store;
			return store;
		} catch (error) {
			if (this.#storePromise === pending) this.#storePromise = undefined;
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
		const viewSession = spanTurn ? this.ctx.session : this.#viewSession;
		const sessionManager = spanTurn ? this.ctx.sessionManager : this.#sessionManager;
		const sessionId = sessionManager.getSessionId();
		if (!spanTurn) {
			const activeBtw = this.#activeBtwRequest;
			if (activeBtw && isRunning(activeBtw.record)) {
				if (activeBtw.session !== viewSession) {
					return refuse(
						"A /btw question is still running in another session view. Wait for it or cancel it first.",
					);
				}
				if (trimmedQuestion && activeBtw.sessionId === sessionId) {
					return refuse("A /btw question is still running. Open /btw to view it or cancel it first.");
				}
			}
		}
		if (!spanTurn) this.#startingBtw = true;
		try {
			const store = await this.#loadHistory();
			const generation = this.#generation;
			const stale = (): boolean =>
				signal?.aborted === true ||
				(spanTurn !== undefined && spanTurn.span.starting?.message !== spanTurn.message) ||
				generation !== this.#generation ||
				store !== this.#store ||
				sessionId !== sessionManager.getSessionId();
			if (stale()) return false;
			if (!trimmedQuestion) {
				const panel = this.#showHistory(store);
				const active = this.#activeBtwRequest;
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
			if (!spanTurn) this.#activeBtwRequest?.panel?.close();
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
				store,
				persisted: false,
				// A span's blocks are how its messages reach main: always asked for, whatever `btw.inject` says.
				injectEnabled: spanTurn !== undefined || this.#injectEnabled(),
				span: spanTurn?.span,
				spanMessage: spanTurn?.message,
				spanTurnIndex,
			};
			const native = this.ctx.shell.native();
			if (spanTurn) {
				this.#activeSpanRequest = request;
			} else {
				this.#activeBtwRequest = request;
				// Plain terminal `/btw` docks in its rounded box; Tern uses unified transcript cards.
				this.#visible = !native && (!previous || !this.#historyOverlay);
				if (this.#visible) this.#mountInline(request);
				else this.ctx.shell.dock.slot("btw").clear();
			}
			if (!(await this.#persist(request))) {
				if (spanTurn) {
					if (this.#activeSpanRequest === request) this.#activeSpanRequest = undefined;
				} else if (this.#activeBtwRequest === request) {
					this.#hideInline();
					request.panel?.close();
					this.#activeBtwRequest = undefined;
				}
				this.#store = undefined;
				this.#storePromise = undefined;
				this.#historyPanel?.update(store.getRecords());
				return false;
			}
			if (generation !== this.#generation || !this.#isActiveRequest(request) || !isRunning(request.record))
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
						this.ctx.focusedAgentId,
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
		this.#hideInline();
		// Fixed here: the sheet keeps its names when the view behind it changes.
		const session = this.#storeSession;
		const historySessionId = this.#sessionManager.getSessionId();
		const [injectKey] = this.ctx.keybindings.keysFor("app.btw.inject");
		const isActive = (record: BtwHistoryRecord): boolean =>
			record.id === this.#activeBtwRequest?.record.id || record.id === this.#activeSpanRequest?.record.id;
		const panel = new BtwHistoryModel({
			records: this.#historyRecords(store),
			// The terminal history reader scrolls two columns side by side; graphics need whole rows.
			showImages: this.ctx.shell.native() ? this.#showImages : undefined,
			figures: this.ctx.shell.native() ? this.#figures(this.#sessionManager) : undefined,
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
			canBranch: record => isActive(record) && this.#branchUnavailableReason(record.id) === undefined,
			onBranch: record => {
				if (isActive(record)) void this.handleBranch(record.id);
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

	#historyRecords(store: BtwHistoryStore): readonly BtwHistoryRecord[] {
		const records = store.getRecords();
		const activeBtw = this.#activeBtwRequest?.store === store ? this.#activeBtwRequest : undefined;
		const activeSpan = this.#activeSpanRequest?.store === store ? this.#activeSpanRequest : undefined;
		if (!activeBtw && !activeSpan) return records;
		return records.map(record => {
			if (activeBtw && record.id === activeBtw.record.id) return activeBtw.record;
			if (activeSpan && record.id === activeSpan.record.id) return activeSpan.record;
			return record;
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
		const request = this.#activeBtwRequest;
		if (!request || !this.#isActiveRequest(request) || !isRunning(request.record)) return;
		if (!this.ctx.shell.native()) {
			request.panel?.setAnswer(getBtwLatestTurn(request.record).answer);
			this.#visible = true;
			this.#mountInline(request);
		} else {
			const card = this.#cards.get(request.record.id);
			if (!card || !this.#cardShown(card)) {
				this.#hint("/btw is still answering in the background · /btw to reopen it");
			}
		}
	}

	#mountInline(request: BtwRequest): void {
		const panel = request.panel;
		if (!panel) return;
		this.ctx.shell.dock.slot("btw").set(() =>
			BtwPanel({
				question: btwQuestionText(request),
				images: request.images,
				showImages: this.#showImages,
				figures: this.#figures(request.sessionManager),
				obfuscator: () => localObfuscator(request.session),
				state: panel,
				canFollowUp: () => this.canFollowUp(),
				canBranch: () => this.canBranch(),
				canInject: request.injectEnabled ? () => this.canInject() : undefined,
				onCancel: () => this.handleCancel(request),
				onClose: () => this.#hideInline(),
				onCopy: () => void this.handleCopy(),
				onBranch: () => void this.handleBranch(),
				onInject: () => this.handleInject(),
				onFollowUp: () => this.handleFollowUp(),
			}),
		);
	}

	#hideInline(): void {
		const wasVisible = this.#visible;
		this.#visible = false;
		if (wasVisible) this.ctx.shell.dismissDock("btw");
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
					if (!request.span && this.#visible) request.panel?.appendText(delta);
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
				// Tern: an answer folded away or left only in history says it is ready. An aside shows in its own card.
				if (this.ctx.shell.native() && !this.#historyOverlay && !request.span) {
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
				if (this.#canSend(record)) void this.#inject(record);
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
	 * After a rebuild or a return to main, puts live side cards due there where their messages were sent;
	 * in Tern also restores persisted branch topics folded before the first newer message. Never rejects.
	 */
	async placeNotes(): Promise<void> {
		this.#restoreCards();
		if (!this.ctx.shell.native()) return;
		if (this.#store && this.#storeKey === this.#viewStoreKey()) {
			this.#storeSession = this.#viewSession;
			this.#placeNotes(this.#store);
			return;
		}
		if (this.#answeringBtw() || this.#startingBtw || this.#transitionCount > 0) return;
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
			(this.#activeBtwRequest === request || this.#activeSpanRequest === request) &&
			request.sessionId === request.sessionManager.getSessionId()
		);
	}
}
