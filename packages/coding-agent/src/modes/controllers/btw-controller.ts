import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { jsx, type JSXNode, type KeyEvent, type PasteEvent, type Signal, signal, untrack } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "../../utils/text-width";
import type { RichTextPart, TspMenuEntry } from "@oh-my-pi/pi-wire";
import { logger, Snowflake, toError, withTimeout } from "@oh-my-pi/pi-utils";
import {
	type BtwHistoryRecord,
	type BtwHistoryTurn,
	BtwHistoryStore,
	formatBtwConversation,
	getBtwCopyText,
	getBtwInject,
	getBtwLatestTurn,
	getBtwRecordInject,
	getBtwTurnKey,
	getBtwTurns,
} from "../../session/btw-history";
import {
	beginBtwTurn,
	btwPromptMessage,
	type BtwTurnStart,
	patchLatestBtwTurn,
	renderBtwSteerPrompt,
	runBtwTurn,
} from "../../session/btw-turn";
import { BTW_INJECT_MESSAGE_TYPE } from "../../session/messages";
import { restoreDetachedDraft } from "../../slash-commands/helpers/draft";
import { BtwAside, type BtwAsideDelivery, type BtwAsideHandBack, showInAsideCard } from "../../ui/transcript/btw-aside";
import { TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { copyToClipboard } from "../../utils/clipboard";
import { BtwHistoryPanel, btwHistorySheet } from "../../ui/overlays/panels/btw-history-panel";
import { BtwHistoryModel } from "../../ui/overlays/panels/btw-history-panel-model";
import { btwQuestionText } from "../../ui/overlays/panels/btw-question";
import { BtwPanel, BtwPanelState } from "../../ui/overlays/panels/btw-panel";
import { BtwNote } from "../../ui/overlays/panels/btw-note";
import type { OverlayHandle, TranscriptBlock } from "../../ui/shell";
import { actionKey } from "../../ui/keys/hints";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import "../../ui/styles/apps/screen/look";
import { BTW_INJECT_LABEL, type BtwInjectState } from "../view-model/overlays/btw-inject";
import { type BtwNoteAction, type BtwNoteHost } from "../view-model/overlays/btw-note";
import { sanitizeErrorLine } from "../view-model/chrome/error-block";
import {
	type AgentViewSession,
	type AgentViewSessionManager,
	localObfuscator,
} from "../../session/agent-session-handle";
import type { DroppedPrompt } from "../../session/agent-session-types";
import { cfgBtwInject, cfgSteeringTarget } from "../settings";
import type { InteractiveModeContext } from "../types";
import { feedback } from "../view-model/chrome/status-notice";

interface BtwRequest extends BtwTurnStart {
	/** The inline panel's state (also drives copy/branch eligibility). */
	panel: BtwPanelState;
	abortController: AbortController;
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
}

/** A message sent while main works, as the side turn reads it and as the user typed it. */
export interface BtwSpanMessage {
	/** The text the side turn reads (rich text projected for the model). */
	question: string;
	images?: ImageContent[];
	/** The submission as typed: sent to main in its place, or handed back to the composer. */
	draft: { text: string; richText?: readonly RichTextPart[]; imageLinks?: readonly (string | undefined)[] };
	/** Its card in the transcript, once the span took it. */
	aside?: BtwAsideView;
}

/** Completed main turns after an aside settles before it counts as stale in a long run. */
export const ASIDE_STALE_TURNS = 4;

/** Minimum reading grace (ms) after an aside settles before staleness can park it. */
export const ASIDE_STALE_MS = 2 * 60_000;

/** What a span message's card shows of its turn. */
type BtwAsideTurn = Pick<BtwHistoryTurn, "question" | "answer" | "status" | "error">;

/** Shared fold state of a side-answer transcript entry (mid-turn aside or Tern `/btw` note). */
interface FoldableSideEntry {
	/** Minimized to a single line. */
	readonly folded: Signal<boolean>;
	/** The user explicitly reopened this entry: auto-collapse leaves it open. */
	userExpanded?: boolean;
	/** Its transcript block once placed. */
	block?: TranscriptBlock;
}

/** A span message's transcript card: what it shows, read live. */
interface BtwAsideView extends FoldableSideEntry {
	readonly turn: Signal<BtwAsideTurn>;
	readonly delivery: Signal<BtwAsideDelivery | undefined>;
	readonly handBack: Signal<BtwAsideHandBack | undefined>;
	/** Timestamp when the turn settled (left `running`), used for long-run staleness. */
	settledAt?: number;
	/** Completed main turns observed after `settledAt` while this card remained held. */
	mainTurnsSinceSettled: number;
	/** The transcript's last block when the message was sent (none: an empty transcript): placed right after it. */
	readonly anchor: TranscriptBlock | undefined;
	/** The `btw → main` message its request went to main as, once queued. */
	injected?: AgentMessage;
}

/**
 * The side topic answering what the user sends while main works (`steeringTarget: aside`): one per main run, so
 * later answers follow up on earlier ones. Main never sees it; only the `<inject>` blocks it holds reach main, each
 * as a steer the moment it closes.
 */
interface BtwSpan {
	/** Main's session when the span opened: a session move drops the span. */
	readonly sessionId: string;
	/** The topic, as of its latest settled turn; undefined until the first turn started. */
	record: BtwHistoryRecord | undefined;
	/** A turn of the topic is starting or answering; new messages queue. */
	answering: boolean;
	/** `#start` is in flight: a hand-back waits for it, so the message it carries keeps its place. */
	starting: boolean;
	readonly queue: BtwSpanMessage[];
	/**
	 * The topic's settled turns as they ran (prompt, tool rounds, reply), in order: each later turn reads main's
	 * transcript with these at its tail, then its own prompt.
	 */
	readonly replay: Message[];
	/** Every card the span drew, in send order. */
	readonly asides: BtwAsideView[];
	/** Main's run ended: what the span still holds goes to main, or back to the composer when the run was stopped. */
	ended?: "finished" | "stopped";
}

/** A topic's transcript note (Tern): its signals outlive the block, which a rebuild may drop. */
interface BtwNoteView extends FoldableSideEntry {
	readonly record: Signal<BtwHistoryRecord>;
	/** Bumped when the host's answers (menu, inject states) changed. */
	readonly revision: Signal<number>;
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

/** The answer as the panel shows and copies it; empty until there is visible text. */
function visibleAnswer(panel: BtwPanelState): string {
	return replaceTabs(panel.answer.peek()).trim();
}

/** A completed answer with visible text: it can be copied or branched. */
function isCopyable(panel: BtwPanelState): boolean {
	return panel.status.peek() === "complete" && visibleAnswer(panel).length > 0;
}

export class BtwController {
	#activeRequest: BtwRequest | undefined;
	#branchInFlight = false;
	#copyInFlight = false;
	#visible = false;
	#starting = false;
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
	/** Tern's transcript notes of the store's topics on the shown branch, by topic id. */
	#notes = new Map<string, BtwNoteView>();
	/** The topic whose note the composer talks to (Tern): drafts become its follow-ups (reactive: the composer follows). */
	readonly #focus = signal<string | undefined>(undefined);
	readonly #noteHost: BtwNoteHost = {
		menu: (record, folded) => this.#noteMenu(record, folded),
		injectState: (record, turnIndex) => this.#noteInjectState(record, turnIndex),
		canInject: record => this.#canSend(record),
		injectKey: () => actionKey("app.btw.inject", this.ctx.keybindings),
		canSteer: record => this.#canSteer(record),
		run: (record, action) => this.#runNoteAction(record, action),
	};
	readonly #writes = new Set<Promise<boolean>>();
	readonly #failedWrites = new Map<BtwRequest, Error>();
	/**
	 * Inject state per answer turn (`getBtwTurnKey`): only turns answered in this process with the
	 * instruction and a closed block, so older history never sends. Entries outlive session changes.
	 */
	readonly #injects = new Map<string, "ready" | "sending" | "sent">();
	/**
	 * Sends awaiting dispatch, by text (the session reports drops by text alone): a dropped prompt
	 * comes back here instead of the editor. An idle send keeps its entry until its turn settles.
	 */
	readonly #droppedSends = new Map<string, (prompt: DroppedPrompt) => void>();
	/** "Steer with this" per latest turn (`getBtwTurnKey`): absent until sent, so a new follow-up may steer again. */
	readonly #steers = new Map<string, "sending" | "sent">();
	/** Sends waiting for startup-deferred extensions, by key: `dispose()` runs each one's cancel. */
	readonly #awaitingExtensions = new Map<string, () => void>();
	/** The span of main's current run; undefined until a message is sent while it works. */
	#span: BtwSpan | undefined;
	/** Topics drawn as transcript cards (span topics): never also drawn as notes. */
	readonly #asideTopics = new Map<string, BtwAsideView[]>();
	/** The latest span message's card, held at the transcript's end (`btwAside`) until main yields or a newer aside or /btw note comes. */
	#heldAside: BtwAsideView | undefined;
	/** The newest aside card or /btw note: the one the fold key acts on. */
	readonly #latestEntry = signal<BtwAsideView | BtwNoteView | undefined>(undefined);
	/** Placed cards' blocks: a card placed at the same spot later goes after them, keeping send order. */
	readonly #asideBlocks = new WeakSet<TranscriptBlock>();

	constructor(
		private readonly ctx: InteractiveModeContext,
		private readonly now: () => number = Date.now,
	) {}

	readonly #showImages = () => this.ctx.assistantImagesVisible;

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
		return this.#starting || this.#branchInFlight || this.#transitionCount > 0;
	}

	#answering(): boolean {
		return this.#activeRequest !== undefined && isRunning(this.#activeRequest.record);
	}

	/** Whether /btw owns Escape: the inline panel, or a note the composer talks to. */
	hasActiveRequest(): boolean {
		return this.#visible || this.#focus() !== undefined;
	}

	/** Whether the composer talks to a note: its drafts go to {@link submitFollowUp}. */
	isFocused(): boolean {
		return this.#focus() !== undefined;
	}

	/** Sends a composer draft to the focused note's topic; false when no follow-up started. */
	submitFollowUp(question: string, images?: ImageContent[]): Promise<boolean> {
		const id = this.#focus.peek();
		return id === undefined ? Promise.resolve(false) : this.startFollowUp(id, question, undefined, images);
	}

	canBranch(): boolean {
		return this.#branchUnavailableReason() === undefined;
	}

	/** The answer lives in the inline panel, or in Tern's open history sheet. */
	#answerShown(): boolean {
		return this.#visible || (this.ctx.shell.native() && this.#historyOverlay !== undefined);
	}

	/** Whether plain `b` is currently reserved for a completed or pending branch action. */
	handlesBranchKey(): boolean {
		if (this.#branchInFlight) return true;
		const request = this.#activeRequest;
		if (!this.#answerShown() || !request || !isCopyable(request.panel)) return false;
		// Branch promotion rewrites the main session; focused-subagent answers stay side-only.
		return request.session === this.ctx.session && !this.ctx.focusedAgentId && request.completed !== undefined;
	}

	#branchUnavailableReason(): string | undefined {
		if (this.#branchInFlight) return "a branch is already in progress";
		if ([...this.#injects.values(), ...this.#steers.values()].includes("sending"))
			return "a /btw prompt is still sending";
		if (this.#transitionCount > 0) return "a session operation is in progress";
		const request = this.#activeRequest;
		const shown = this.#answerShown() || (request !== undefined && this.#notes.has(request.record.id));
		if (!shown || !request || !isCopyable(request.panel)) return "the answer is not ready";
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
		const request = this.#activeRequest;
		return this.#visible && !this.#copyInFlight && request?.completed !== undefined && isCopyable(request.panel);
	}

	async #copyAnswer(answer: string, historyRecordId?: string, what = "answer"): Promise<boolean> {
		if (this.#copyInFlight || !answer.trim()) return false;
		this.#copyInFlight = true;
		// Clipboard writes settle asynchronously; the user may close this panel or
		// start another /btw before they do. Confirm only the still-active surface.
		const inlineRequest = historyRecordId === undefined ? this.#activeRequest : undefined;
		try {
			await copyToClipboard(replaceTabs(answer).trim());
			this.ctx.showStatus(`Copied /btw ${what} to clipboard`, feedback.receipt);
			if (historyRecordId !== undefined) this.#historyPanel?.markCopied(historyRecordId, answer);
			else if (inlineRequest && this.#visible && this.#activeRequest === inlineRequest)
				inlineRequest.panel.markCopied();
		} catch (error) {
			this.#error(error);
		} finally {
			this.#copyInFlight = false;
		}
		return true;
	}

	async handleCopy(): Promise<boolean> {
		const completed = this.#activeRequest?.completed;
		if (!completed || !this.canCopy()) return false;
		return this.#copyAnswer(completed.copyText);
	}

	async handleBranch(): Promise<boolean> {
		const unavailableReason = this.#branchUnavailableReason();
		if (unavailableReason) return this.#hint(`/btw branch unavailable: ${unavailableReason}`);
		const request = this.#activeRequest;
		const completed = request?.completed;
		const leafId = request?.leafId;
		if (!request || !completed || !leafId) return false;
		this.#branchInFlight = true;
		request.panel.markBranching();
		try {
			await this.flush();
			const { question, sessionId, images } = request;
			await this.ctx.handleBtwBranch(question, completed.assistantMessage, leafId, sessionId, images);
			return true;
		} catch (error) {
			return this.#error(`Cannot branch /btw: ${toError(error).message}`);
		} finally {
			this.#branchInFlight = false;
			if (this.#activeRequest === request) request.panel.markComplete();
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
		if (!this.handleCancel()) this.#hideInline();
		return true;
	}

	canFollowUp(): boolean {
		const request = this.#activeRequest;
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
		const request = this.#activeRequest;
		if (!request || !this.canFollowUp()) return false;
		return this.#showHistory(request.store).openFollowUp(request.record.id);
	}

	canInject(): boolean {
		const request = this.#activeRequest;
		if (!request || !this.#isActiveRequest(request) || !this.#canSend(request.record)) return false;
		return this.#visible || (this.ctx.shell.native() && this.#notes.has(request.record.id));
	}

	handleInject(): boolean {
		const request = this.#activeRequest;
		if (!request || !this.canInject()) return false;
		void this.#inject(request.record);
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

	/** How a turn's `<inject>` block shows in history: sent, pending on the latest turn, or plain text. */
	#injectState(record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined {
		const state = this.#injects.get(getBtwTurnKey(record, turnIndex));
		if (state === "sent") return "sent";
		return state && turnIndex === getBtwTurns(record).length - 1 ? "pending" : undefined;
	}

	/** Inject states of `record`'s turns changed: the panel, history and note show them again. */
	#injectsChanged(record: BtwHistoryRecord): void {
		const request = this.#activeRequest;
		if (request?.record.id === record.id)
			request.panel.setInjected(this.#injects.get(getBtwTurnKey(request.record)) === "sent");
		this.#refreshHistory();
		const note = this.#notes.get(record.id);
		if (note) note.revision.set(note.revision.peek() + 1);
	}

	/**
	 * Answers a message sent while main works (`steeringTarget: aside`) in the run's side topic: opened by the first
	 * message, followed up by later ones, which wait while it answers. False when no turn started and nothing
	 * queued behind it (a /btw question of its own runs, or another view holds the controller): the caller steers
	 * the message instead.
	 */
	async askWhileWorking(message: BtwSpanMessage): Promise<boolean> {
		if (!message.question.trim() || this.ctx.focusedAgentId || this.ctx.collabGuest) return false;
		const sessionId = this.ctx.sessionManager.getSessionId();
		if (this.#span?.sessionId !== sessionId) {
			// A card held for another session's run does not carry into this one.
			if (this.#span && this.#heldAside) this.#dropAside(this.#heldAside);
			this.#span = {
				sessionId,
				record: undefined,
				answering: false,
				starting: false,
				queue: [],
				replay: [],
				asides: [],
			};
		}
		const span = this.#span;
		// A newer message minimizes the answers before it; one still streaming stays open to be read.
		for (const view of span.asides) if (view.turn.peek().status !== "running") this.#autoFoldAside(view);
		message.aside = this.#presentAside(message);
		span.asides.push(message.aside);
		if (span.answering) {
			span.queue.push(message);
			return true;
		}
		if (await this.#askInSpan(span, message)) return true;
		if (span.queue.length === 0) {
			// The caller steers it: the message shows as the agent's own steer, not as a card.
			this.#dropAside(message.aside);
			message.aside = undefined;
			return false;
		}
		// Messages queued while this one tried to start follow it to main, in order: none of them got a turn, so
		// their cards stop waiting and stay live until their own send settles.
		const unanswered = [message, ...span.queue.splice(0)];
		for (const { aside } of unanswered) {
			if (!aside) continue;
			aside.handBack.set("agent");
			aside.delivery.set("sending");
			aside.turn.set({ ...aside.turn.peek(), status: "cancelled" });
		}
		void this.#sendAllToMain(unanswered);
		return true;
	}

	/**
	 * Main's run ended. Finished: nothing is left to protect it from, so a turn still answering without having sent
	 * a block is cancelled and its message sent to main, then every queued message, in order. Stopped (the user
	 * interrupted it): those messages go back to the composer instead, like queued steers. A turn whose block
	 * already went keeps answering. The next run's messages open a new topic.
	 */
	endWorkingSpan(outcome: "finished" | "stopped"): void {
		if (outcome === "finished") this.#autoFoldNotes();
		const span = this.#span;
		if (!span) return;
		this.#span = undefined;
		this.#closeSpan(span, outcome);
	}

	/**
	 * Folds and parks a settled held aside at its query anchor so interactive prompts (`ask`, `approval`) or
	 * main's reply own the bottom of the viewport.
	 */
	retireHeldAside(): void {
		const view = this.#heldAside;
		if (!view || view.turn.peek().status === "running") return;
		this.#autoFoldAside(view);
		this.#placeHeldAside();
	}

	/**
	 * Main finished a turn (`turn_end`). A final reply (no tool calls, with visible text) retires a settled held
	 * aside and folds unfocused settled `/btw` notes right away; a tool turn advances staleness so a long run
	 * parks an old aside once both enough turns and the reading grace window have passed.
	 */
	noteMainTurnEnd(options: {
		readonly hasToolCalls: boolean;
		readonly hasText: boolean;
		readonly aborted?: boolean;
	}): void {
		if (options.aborted) return;
		if (!options.hasToolCalls && options.hasText) {
			this.retireHeldAside();
			this.#autoFoldNotes();
			return;
		}
		const view = this.#heldAside;
		if (!view || view.userExpanded || view.settledAt === undefined) return;
		if (view.turn.peek().status === "running") return;
		view.mainTurnsSinceSettled++;
		if (view.mainTurnsSinceSettled >= ASIDE_STALE_TURNS && this.now() - view.settledAt >= ASIDE_STALE_MS) {
			this.retireHeldAside();
		}
	}

	/**
	 * Ends `span`: hands back what it has not judged, stops a turn still answering (its request, if any, already
	 * went), marks a request main never took in (withdrawn by a stop) as back in the editor, and places its held
	 * card: where its message was sent, or nowhere when main has moved to another session.
	 */
	#closeSpan(span: BtwSpan, outcome: "finished" | "stopped"): void {
		span.ended = outcome;
		this.#handBack(span);
		const request = this.#activeRequest;
		if (request?.span === span && isRunning(request.record)) {
			// A turn still starting is handed back by `#askInSpan` once its start settles: its card says where the
			// message goes now, and one going to main stays live until that send settles.
			const starting = span.starting ? request.spanMessage?.aside : undefined;
			if (starting) {
				starting.handBack.set(outcome === "stopped" ? "editor" : "agent");
				if (outcome === "finished") starting.delivery.set("sending");
			}
			this.handleCancel();
		}
		if (outcome === "stopped") {
			// Admitted, then withdrawn by the stop: cards that settled as passed on are drawn again.
			const withdrawn = span.asides.filter(view => view.injected && !this.#mainTook(view.injected));
			this.#reviseAsides(withdrawn, view => {
				view.delivery.set("failed");
				view.handBack.set("editor");
			});
		}
		for (const view of span.asides) this.#autoFoldAside(view);
		if (span.sessionId === this.ctx.sessionManager.getSessionId()) this.#placeHeldAside();
		else if (this.#heldAside) this.#dropAside(this.#heldAside);
	}

	/** Main started a run: a span left by a run that ended without `agent_end` (a transition) is handed back as stopped. */
	beginWorkingRun(): void {
		this.endWorkingSpan("stopped");
	}

	#handBack(span: BtwSpan): void {
		// `#askInSpan` hands back once `#start` settles, so the message it carries stays first.
		if (span.starting || !span.ended) return;
		const pending: BtwSpanMessage[] = [];
		const request = this.#activeRequest;
		if (
			request?.span === span &&
			request.spanMessage &&
			isRunning(request.record) &&
			!this.#injects.has(getBtwTurnKey(request.record))
		) {
			const aside = request.spanMessage.aside;
			if (aside) {
				aside.handBack.set(span.ended === "stopped" ? "editor" : "agent");
				if (span.ended !== "stopped") aside.delivery.set("sending");
			}
			pending.push(request.spanMessage);
			this.handleCancel();
		}
		pending.push(...span.queue.splice(0));
		if (pending.length === 0) return;
		for (const message of pending) {
			const aside = message.aside;
			aside?.handBack.set(span.ended === "stopped" ? "editor" : "agent");
			if (aside && span.ended !== "stopped") aside.delivery.set("sending");
			// A queued message never got a turn: its card stops waiting.
			if (aside && aside.turn.peek().status === "running")
				aside.turn.set({ ...aside.turn.peek(), status: "cancelled" });
			// A card sent to main settles from its delivery result, never before that send.
			if (span.ended === "stopped") this.#settleAsideOnceFinal(aside);
		}
		const what = pending.length === 1 ? "your message" : `your ${pending.length} messages`;
		if (span.ended === "stopped") {
			// Restored last-first: each goes in front of the draft, so the first sent ends up first.
			for (const message of pending.toReversed()) this.#restoreDraft(message);
			this.ctx.showStatus(`The agent stopped: ${what} went back to the editor`, feedback.hint);
			return;
		}
		this.ctx.showStatus(`The agent finished: sent it ${what}`, feedback.receipt);
		void this.#sendAllToMain(pending);
	}

	/**
	 * Draws a span message's card held at the transcript's end, under main's live output; the card it replaces
	 * there is placed in the transcript first.
	 */
	#presentAside(message: BtwSpanMessage): BtwAsideView {
		const view: BtwAsideView = {
			turn: signal<BtwAsideTurn>({ question: message.question, answer: "", status: "running" }),
			delivery: signal<BtwAsideDelivery | undefined>(undefined),
			handBack: signal<BtwAsideHandBack | undefined>(undefined),
			folded: signal(false),
			mainTurnsSinceSettled: 0,
			anchor: untrack(this.ctx.shell.transcript.blocks).at(-1),
		};
		this.#placeHeldAside();
		this.#heldAside = view;
		this.#latestEntry.set(view);
		this.ctx.shell.dock.slot("btwAside").set(() => this.#asideCard(view));
		return view;
	}

	#asideCard(view: BtwAsideView): JSXNode {
		return BtwAside({
			// Asides answer main only, whichever view is on screen.
			obfuscator: () => localObfuscator(this.ctx.session),
			turn: view.turn,
			delivery: view.delivery,
			handBack: view.handBack,
			folded: view.folded,
			foldKey: () => {
				if (this.#tabMinimizes(view)) {
					const tab = actionKey("tui.input.tab", this.ctx.keybindings);
					if (tab) return tab;
				}
				return this.#latestEntry() === view ? actionKey("app.btw.fold", this.ctx.keybindings) : "";
			},
			native: () => this.ctx.shell.native(),
			toggle: () => this.#setEntryFolded(view, !view.folded.peek(), true),
		});
	}

	/**
	 * Applies a fold/expand change to either a mid-turn aside or a `/btw` note. A settled card whose rows already
	 * reached terminal scrollback cannot repaint there: the transcript replays history for it.
	 */
	#setEntryFolded(entry: BtwAsideView | BtwNoteView, fold: boolean, userDriven: boolean): void {
		const apply = (): boolean => {
			const changed = entry.folded.peek() !== fold;
			entry.folded.set(fold);
			return changed;
		};
		if (entry.block) this.ctx.shell.transcript.redraw([entry.block], apply);
		else apply();
		if (userDriven) entry.userExpanded = !fold;
		if ("record" in entry) {
			// A folded note no longer takes the composer's drafts.
			if (fold && this.#focus.peek() === entry.record.peek().id) this.#focus.set(undefined);
		} else if (userDriven && fold && entry === this.#heldAside) {
			this.#placeHeldAside();
		}
	}

	/**
	 * Minimizes a side entry unless the user explicitly reopened it. A card whose rows already reached terminal
	 * scrollback stays as it reads there: only the user's own fold key or click replays history.
	 */
	#autoFoldAside(entry: BtwAsideView | BtwNoteView): void {
		if (entry.userExpanded) return;
		if (entry.block && this.ctx.shell.transcript.retired(entry.block)) return;
		this.#setEntryFolded(entry, true, false);
	}

	/** Minimizes settled, unfocused `/btw` notes unless the user explicitly reopened them. */
	#autoFoldNotes(): void {
		const focused = this.#focus.peek();
		for (const [id, note] of this.#notes) {
			if (id === focused || note.folded.peek() || isRunning(note.record.peek())) continue;
			this.#autoFoldAside(note);
		}
	}

	/**
	 * Whether Tab minimizes `view`: only the open card held above the composer, only while `steeringTarget` is
	 * `aside`, and only when the composer has no use for Tab but listing files.
	 */
	#tabMinimizes(view: BtwAsideView): boolean {
		return (
			view === this.#heldAside &&
			!view.folded() &&
			cfgSteeringTarget.get(this.ctx.settings) === "aside" &&
			this.ctx.composer.tabIdle()
		);
	}

	/** Tab in the composer: minimizes the held aside, never opens it; false leaves Tab to the composer. */
	handleTabKey(): boolean {
		const view = this.#heldAside;
		if (!view || !untrack(() => this.#tabMinimizes(view))) return false;
		this.#setEntryFolded(view, true, true);
		return true;
	}

	/** The fold key: minimizes the newest aside or /btw note on screen, or opens it again. */
	handleFoldKey(): boolean {
		const view = this.#latestEntry.peek();
		if (view && "record" in view) {
			if (this.#notes.get(view.record.peek().id) === view) {
				this.#setEntryFolded(view, !view.folded.peek(), true);
				return true;
			}
		} else if (view && this.#cardShown(view)) {
			this.#setEntryFolded(view, !view.folded.peek(), true);
			return true;
		}
		return this.#hint("No aside or /btw answer to minimize");
	}

	/**
	 * Moves the held card into the transcript where its message was sent: right after the block that was last then,
	 * after any card placed there before it. Without that block (removed by a rebuild), at the end. It stays there,
	 * still updating while its answer streams.
	 */
	#placeHeldAside(): void {
		const view = this.#heldAside;
		if (!view) return;
		this.#heldAside = undefined;
		this.ctx.shell.dock.slot("btwAside").clear();
		const blocks = untrack(this.ctx.shell.transcript.blocks);
		let at = view.anchor ? blocks.indexOf(view.anchor) + 1 : 0;
		let before: TranscriptBlock | undefined;
		if (at > 0 || !view.anchor) {
			while (at < blocks.length && this.#asideBlocks.has(blocks[at]!)) at++;
			before = blocks[at];
		}
		view.block = this.ctx.present(() => this.#asideCard(view), { live: true, ...(before ? { before } : {}) });
		this.#asideBlocks.add(view.block);
		this.#settleAsideOnceFinal(view);
	}

	/**
	 * Whether main's transcript holds `message`: the object itself, or the copy a compaction rebuilt from its
	 * session entry, which keeps the message's type and timestamp.
	 */
	#mainTook(message: AgentMessage): boolean {
		return this.ctx.session.messages.some(
			taken =>
				taken === message ||
				(taken.role === "custom" &&
					message.role === "custom" &&
					taken.customType === message.customType &&
					taken.timestamp === message.timestamp),
		);
	}

	/**
	 * Changes what cards show after they may have settled. One still on screen repaints; rows that already reached
	 * terminal scrollback cannot, so the transcript replays history for them, once for the batch. `change` sets only
	 * `delivery` and `handBack`; a card it leaves as it was replays nothing.
	 */
	#reviseAsides(views: readonly BtwAsideView[], change: (view: BtwAsideView) => void): void {
		const placed = new Map<TranscriptBlock, BtwAsideView>();
		for (const view of views) {
			if (view.block && !view.block.node.disposed) placed.set(view.block, view);
			else change(view);
		}
		this.ctx.shell.transcript.redraw(placed.keys(), block => {
			const view = placed.get(block);
			if (!view) return false;
			const delivery = view.delivery.peek();
			const handBack = view.handBack.peek();
			change(view);
			return view.delivery.peek() !== delivery || view.handBack.peek() !== handBack;
		});
		for (const view of views) this.#settleAsideOnceFinal(view);
	}

	/**
	 * Settles a placed card once its answer is final and main admitted or refused its request, so the terminal may
	 * retire it to scrollback. An admitted request can still be withdrawn or dropped: {@link #reviseAsides} redraws
	 * its card then.
	 */
	#settleAsideOnceFinal(view: BtwAsideView | undefined): void {
		const block = view?.block;
		if (!block || block.node.disposed) return;
		if (view.turn.peek().status === "running" || view.delivery.peek() === "sending") return;
		this.ctx.shell.transcript.settle(block);
	}

	/** Whether `view` is on screen: held at the transcript's end, or placed in a block the transcript still shows. */
	#cardShown(view: BtwAsideView, shown?: ReadonlySet<TranscriptBlock>): boolean {
		if (view === this.#heldAside) return true;
		if (!view.block) return false;
		return shown ? shown.has(view.block) : untrack(this.ctx.shell.transcript.blocks).includes(view.block);
	}

	/** Takes a card away, held or placed. */
	#dropAside(view: BtwAsideView): void {
		if (view === this.#heldAside) {
			this.#heldAside = undefined;
			this.ctx.shell.dock.slot("btwAside").clear();
		} else if (view.block) this.ctx.shell.transcript.remove(view.block);
	}

	/** Puts a message back in front of the composer's draft, with its images. */
	#restoreDraft(message: BtwSpanMessage): void {
		const { draft } = message;
		restoreDetachedDraft(this.ctx.composer, draft.richText ?? draft.text, message.images, draft.imageLinks);
	}

	/** Sends messages to main as the user's own, each once the one before was admitted, so they keep their order. */
	async #sendAllToMain(messages: readonly BtwSpanMessage[]): Promise<void> {
		for (const message of messages) await this.#sendVerbatim(message);
	}

	/** Starts a span turn for `message`; true once it is the span's to answer (or hand back), false when no turn started. */
	async #askInSpan(span: BtwSpan, message: BtwSpanMessage): Promise<boolean> {
		span.answering = true;
		span.starting = true;
		let started = false;
		try {
			started = await this.#start(message.question, span.record?.id, undefined, message.images, undefined, {
				span,
				message,
			});
		} finally {
			span.starting = false;
			if (!started) span.answering = false;
		}
		if (!span.ended) return started;
		// Main's run ended while the turn was starting: hand back now, this message first.
		if (!started) span.queue.unshift(message);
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
		if (
			request.spanMessage &&
			getBtwLatestTurn(request.record).status === "error" &&
			!this.#injects.has(getBtwTurnKey(request.record))
		) {
			request.spanMessage.aside?.handBack.set("agent");
			void this.#sendVerbatim(request.spanMessage);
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
			if (await this.#askInSpan(span, next)) return;
			next.aside?.handBack.set("agent");
			if (next.aside) {
				next.aside.delivery.set("sending");
				next.aside.turn.set({ ...next.aside.turn.peek(), status: "cancelled" });
			}
			await this.#sendVerbatim(next);
		}
	}

	/**
	 * Sends the user's own message to main: a steer while it runs, a new turn when idle. Resolves once it was
	 * admitted or refused, not when a turn it started ends; a refused one goes back to the composer.
	 */
	async #sendVerbatim(message: BtwSpanMessage): Promise<void> {
		const aside = message.aside;
		aside?.delivery.set("sending");
		const settled = Promise.withResolvers<void>();
		void this.#sendToMain(
			message.draft.text,
			`verbatim:${Snowflake.next()}`,
			(sent, reason) => {
				if (sent) {
					aside?.delivery.set(undefined);
					this.#settleAsideOnceFinal(aside);
				} else {
					// Main can still drop a send it admitted: a card that settled as sent is drawn again.
					if (aside) {
						this.#reviseAsides([aside], view => {
							view.handBack.set("editor");
							view.delivery.set("failed");
						});
					}
					this.#restoreDraft(message);
					this.#hint(`Message not sent${reason ? `: ${reason}` : ""} · back in the editor`);
				}
				settled.resolve();
			},
			() => {
				aside?.handBack.set("editor");
				aside?.delivery.set("failed");
				this.#restoreDraft(message);
				this.#settleAsideOnceFinal(aside);
				settled.resolve();
			},
			{ images: message.images, richText: message.draft.richText },
		);
		await settled.promise;
	}

	/**
	 * Delivers an `<inject>` steer block to the main session (shared by mid-turn asides and `/btw` notes/panels).
	 * A dropped or refused send rolls back to `"ready"` so the user can retry.
	 */
	async #deliverInject(
		record: BtwHistoryRecord,
		key: string,
		text: string,
		options?: { readonly images?: ImageContent[]; readonly aside?: BtwAsideView; readonly waitKey?: string },
	): Promise<void> {
		const aside = options?.aside;
		this.#injects.set(key, "sending");
		aside?.delivery.set("sending");
		this.#injectsChanged(record);
		await this.#sendToMain(
			text,
			options?.waitKey ?? key,
			(sent, reason) => {
				this.#injects.set(key, sent ? "sent" : "ready");
				if (sent) {
					aside?.delivery.set("sent");
					this.#settleAsideOnceFinal(aside);
				} else if (aside) {
					// Main can still drop a request it admitted: a card that settled as passed on is drawn again.
					this.#reviseAsides([aside], view => view.delivery.set("failed"));
				}
				this.#injectsChanged(record);
				if (sent) return;
				if (aside) {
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
				aside?.delivery.set("failed");
				this.#settleAsideOnceFinal(aside);
			},
			undefined,
			aside ? { images: options?.images, aside } : undefined,
		);
	}

	/** Steers main with the block a span turn holds, as soon as it closes; a failed send stays ready for the inject key. */
	#steerHeld(request: BtwRequest, key: string, text: string): Promise<void> {
		return this.#deliverInject(request.record, key, text, {
			images: request.images,
			aside: request.spanMessage?.aside,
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

	/**
	 * Steers the main session with the topic's prompt. A send dropped or refused turns back to ready
	 * (the inject key retries it).
	 */
	async #inject(record: BtwHistoryRecord): Promise<void> {
		const text = getBtwRecordInject(record);
		if (!text) return;
		await this.#deliverInject(record, getBtwTurnKey(record), text);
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

	/** The topic's questions and answers as its note shows them. */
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
		const refresh = (): void => {
			const note = this.#notes.get(record.id);
			if (note) note.revision.set(note.revision.peek() + 1);
		};
		this.#steers.set(key, "sending");
		refresh();
		await this.#sendToMain(
			renderBtwSteerPrompt(conversation),
			`steer:${key}`,
			(sent, reason) => {
				if (sent) this.#steers.set(key, "sent");
				else this.#steers.delete(key);
				refresh();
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
	 * waits under `key`, and `dispose()` runs `cancel` for it instead.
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
		inject?: { images?: ImageContent[]; aside?: BtwAsideView },
	): Promise<void> {
		const session = this.ctx.session;
		if (session.hasPendingDeferredExtensions) {
			// `prompt()` would wait for deferred extensions before its own session-switch checks, so a
			// `/new` meanwhile could land this prompt in the new session. Wait here instead: `dispose()`
			// cancels the wait (bumping the generation), and a session move in progress drops the send.
			const generation = this.#generation;
			const sessionId = this.ctx.sessionManager.getSessionId();
			this.#awaitingExtensions.set(key, cancel);
			let failure: string | undefined;
			try {
				await session.loadDeferredExtensions();
			} catch (error) {
				failure = toError(error).message;
			}
			if (generation !== this.#generation) return;
			this.#awaitingExtensions.delete(key);
			if (
				failure !== undefined ||
				this.#transitionCount > 0 ||
				sessionId !== this.ctx.sessionManager.getSessionId()
			) {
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
		this.#droppedSends.set(text, reclaim);
		const delivery = {
			streamingBehavior: "steer" as const,
			throwOnDrop: true,
			onPromptQueued: (messages: readonly AgentMessage[]) => {
				queued = true;
				const aside = inject?.aside;
				const message = messages.at(-1);
				if (!aside || !message) return;
				aside.injected = message;
				showInAsideCard(message, () => this.#cardShown(aside));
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
					{ ...delivery, queueChipText: text },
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

	handleCancel(): boolean {
		const request = this.#activeRequest;
		if (!request || !isRunning(request.record)) return false;
		this.#updateRequest(request, { status: "cancelled", updatedAt: Date.now() });
		request.abortController.abort();
		request.panel.markAborted();
		this.#persist(request);
		this.#publish(request);
		return true;
	}

	async dispose(): Promise<void> {
		this.#generation++;
		for (const cancel of this.#awaitingExtensions.values()) cancel();
		this.#awaitingExtensions.clear();
		this.#transitionCount++;
		try {
			// Main moved to another session mid-run (no `agent_end`): its span goes back to the composer, its held
			// card goes away. The first history open disposes too, within the same session: the span stays.
			const span = this.#span;
			if (span && span.sessionId !== this.ctx.sessionManager.getSessionId()) {
				this.#span = undefined;
				this.#closeSpan(span, "stopped");
			}
			this.handleCancel();
			// A timeout must stop the caller before it moves/deletes the old path.
			// Keep the current view/store available until outstanding writes settle.
			await this.flush();
			this.#historyOverlay?.close();
			this.#hideInline();
			this.#focus.set(undefined);
			this.#notes.clear();
			this.#activeRequest?.panel.close();
			this.#activeRequest = undefined;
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
		// Retrying a session operation retries already-failed snapshots without
		// rebasing their disk revisions. Newly failing writes still reject below.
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
		// An aside has no panel to cancel it from: the move stops it and hands its message back (see `dispose`).
		if (this.#busy() || (this.#answering() && !this.#activeRequest?.span))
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
		const key = this.#viewStoreKey();
		const artifactsDir = this.#sessionManager.getArtifactsDir() ?? undefined;
		const scope = this.#historyScope;
		if (this.#storeKey !== key) {
			await this.dispose();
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
		spanTurn?: { span: BtwSpan; message: BtwSpanMessage },
	): Promise<boolean> {
		if (signal?.aborted) return false;
		// A span turn that cannot start says nothing: its message still reaches main the usual way.
		const refuse = (message: string): false => (spanTurn ? false : this.#hint(message));
		const fail = (message: string): false => (spanTurn ? false : this.#error(message));
		const trimmedQuestion = question.trim();
		if (this.#busy()) return refuse("A /btw action is in progress. Please wait.");
		const viewSession = this.#viewSession;
		const sessionId = this.#sessionManager.getSessionId();
		const active = this.#activeRequest;
		if (active && isRunning(active.record)) {
			if (active.session !== viewSession) {
				// Opening this view's store would dispose (cancel) the other view's live question.
				return refuse("A /btw question is still running in another session view. Wait for it or cancel it first.");
			}
			if (trimmedQuestion && active.sessionId === sessionId)
				return refuse("A /btw question is still running. Open /btw to view it or cancel it first.");
		}
		this.#starting = true;
		try {
			const store = await this.#loadHistory();
			const generation = this.#generation;
			const stale = (): boolean =>
				signal?.aborted === true ||
				generation !== this.#generation ||
				store !== this.#store ||
				sessionId !== this.#sessionManager.getSessionId();
			if (stale()) return false;
			if (!trimmedQuestion) {
				const panel = this.#showHistory(store);
				// Tern: reopening lands on the side question put away while it answered.
				const active = this.#activeRequest;
				if (this.ctx.shell.native() && active?.store === store && this.#isActiveRequest(active)) {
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
			await this.#sessionManager.ensureOnDisk();
			if (stale()) return false;
			if (!previous) this.#historyOverlay?.close();
			this.#activeRequest?.panel.close();
			const leafId = this.#sessionManager.getLeafId();
			const request: BtwRequest = {
				...beginBtwTurn(trimmedQuestion, leafId, previous, images, title),
				panel: new BtwPanelState(title),
				abortController: new AbortController(),
				question: trimmedQuestion,
				images,
				leafId,
				sessionId,
				session: viewSession,
				sessionManager: this.#sessionManager,
				store,
				persisted: false,
				// A span's blocks are how its messages reach main: always asked for, whatever `btw.inject` says.
				injectEnabled: spanTurn !== undefined || this.#injectEnabled(),
				span: spanTurn?.span,
				spanMessage: spanTurn?.message,
			};
			this.#activeRequest = request;
			// Tern draws the topic as a note in its transcript; the text renderer keeps the inline panel.
			const native = this.ctx.shell.native();
			// A span turn draws as its own transcript card, never the inline panel or a note.
			this.#visible = !spanTurn && !native && (!previous || !this.#historyOverlay);
			if (this.#visible) this.#mountInline(request);
			else this.ctx.shell.dock.slot("btw").clear();
			if (!(await this.#persist(request))) {
				if (this.#activeRequest === request) {
					this.#activeRequest = undefined;
					request.panel.close();
					this.#hideInline();
					this.#store = undefined;
					this.#storePromise = undefined;
					this.#historyPanel?.update(store.getRecords());
				}
				return false;
			}
			if (generation !== this.#generation || !this.#isActiveRequest(request) || !isRunning(request.record))
				return false;
			if (signal?.aborted) {
				// The initial checkpoint may already own a topic lease. Finish it as
				// cancelled before accepting another turn, without dispatching a model.
				this.handleCancel();
				await this.flush();
				return false;
			}
			this.#refreshHistory();
			const note = native ? this.#notes.get(request.record.id) : undefined;
			if (note) {
				note.record.set(request.record);
				note.folded.set(false);
			} else if (native && !previous && !spanTurn) {
				// The held aside was sent before this question: it takes its place above the note. A focused
				// agent's transcript is not the one it belongs to.
				if (!this.ctx.focusedAgentId) this.#placeHeldAside();
				const created = this.#createNote(request.record, false);
				this.#latestEntry.set(created);
				this.#mountNote(created);
			}
			if (spanTurn) {
				spanTurn.span.record = request.record;
				const views = this.#asideTopics.get(request.record.id) ?? [];
				if (spanTurn.message.aside) views.push(spanTurn.message.aside);
				this.#asideTopics.set(request.record.id, views);
			}
			void this.#runRequest(request);
			return true;
		} catch (error) {
			return fail(`Cannot open /btw history: ${toError(error).message}`);
		} finally {
			this.#starting = false;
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
		const isActive = (record: BtwHistoryRecord): boolean => record.id === this.#activeRequest?.record.id;
		const panel = new BtwHistoryModel({
			records: this.#historyRecords(store),
			// The terminal history reader scrolls two columns side by side; graphics need whole rows.
			showImages: this.ctx.shell.native() ? this.#showImages : undefined,
			obfuscator: () => session && localObfuscator(session),
			onClose: () => this.#historyOverlay?.close(),
			onCopy: record => {
				const answer = getBtwCopyText(record);
				if (answer !== undefined) void this.#copyAnswer(answer, record.id);
			},
			onCancel: record => {
				if (isActive(record)) this.handleCancel();
			},
			canBranch: record => isActive(record) && this.canBranch(),
			onBranch: record => {
				if (isActive(record)) void this.handleBranch();
			},
			canFollowUp: record => !this.#busy() && !isRunning(record) && !this.#answering(),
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
			// Tern has no inline panel: Esc puts the sheet away, `x` cancels.
			escapeHides: this.ctx.shell.native(),
		});
		this.#historyPanel = panel;
		// The sheet rebuilds its node on every change, so the overlay (stable) holds focus and feeds the model.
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
			// The terminal sheet covers the whole screen: a prompt that asks for the keys meanwhile
			// (an ask, an approval) gets them when the sheet closes, not while it hides that prompt.
			{ onClose: () => this.#historyClosed(handle), blockUnderlyingFocus: !this.ctx.shell.native() },
		);
		this.#historyOverlay = handle;
		// Image pastes (Ctrl+V, dropped paths) attach to the follow-up being written.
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
		const request = this.#activeRequest;
		if (!request || request.store !== store) return records;
		return records.map(record => (record.id === request.record.id ? request.record : record));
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
		// to its inline panel; Tern answers in its note, or says how to get back.
		const request = this.#activeRequest;
		if (!request || !this.#isActiveRequest(request) || !isRunning(request.record)) return;
		if (!this.ctx.shell.native()) {
			request.panel.setAnswer(getBtwLatestTurn(request.record).answer);
			this.#visible = true;
			this.#mountInline(request);
		} else if (!this.#notes.has(request.record.id)) {
			this.#hint("/btw is still answering in the background · /btw to reopen it");
		}
	}

	#mountInline(request: BtwRequest): void {
		this.ctx.shell.dock.slot("btw").set(() =>
			BtwPanel({
				question: btwQuestionText(request),
				images: request.images,
				showImages: this.#showImages,
				obfuscator: () => localObfuscator(request.session),
				state: request.panel,
				canFollowUp: () => this.canFollowUp(),
				canBranch: () => this.canBranch(),
				canInject: request.injectEnabled ? () => this.canInject() : undefined,
				onCancel: () => this.handleCancel(),
				onClose: () => this.#hideInline(),
				onCopy: () => void this.handleCopy(),
				onBranch: () => void this.handleBranch(),
				onInject: () => this.handleInject(),
				onFollowUp: () => this.handleFollowUp(),
			}),
		);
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
				// An initial rejection never dispatched a model or owned a disk
				// checkpoint; terminal failures must survive removal from #writes.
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
		const aside = request.spanMessage?.aside;
		if (aside) {
			const { answer, status, error } = getBtwLatestTurn(request.record);
			if (status !== "running" && aside.settledAt === undefined) aside.settledAt = this.now();
			if (status === "error" && request.spanMessage && !this.#injects.has(getBtwTurnKey(request.record))) {
				// The failed turn's message is about to go to main verbatim; keep its card live through that send.
				aside.handBack.set("agent");
				aside.delivery.set("sending");
			}
			aside.turn.set({ question: aside.turn.peek().question, answer, status, ...(error ? { error } : {}) });
			this.#settleAsideOnceFinal(aside);
		}
	}

	#publish(request: BtwRequest): void {
		this.#refreshHistory();
		this.#notes.get(request.record.id)?.record.set(request.record);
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
			const replay = request.span?.replay;
			const { replyText, assistantMessage, messages } = await runBtwTurn(request.session, {
				question: request.question,
				images: request.images,
				history: request.history,
				// A span carries its earlier turns whole, lookups included, not only their saved text.
				...(replay?.length ? { replay: [...replay] } : {}),
				// The same eligibility as the block and the key: no instruction where a block could never be sent.
				inject: request.injectEnabled,
				working: request.span !== undefined,
				conversationKey: request.conversationKey,
				onTextDelta: delta => {
					const latest = getBtwLatestTurn(request.record);
					if (latest.status !== "running") return;
					this.#updateRequest(request, { answer: latest.answer + delta, updatedAt: Date.now() });
					// A span turn's block steers main the moment it closes, while the rest of the answer streams.
					if (request.span) {
						const key = getBtwTurnKey(request.record);
						const held = this.#injects.has(key) ? undefined : getBtwInject(latest.answer + delta);
						if (held !== undefined) void this.#steerHeld(request, key, held);
					}
					if (!this.#isActiveRequest(request)) return;
					if (this.#visible) request.panel.appendText(delta);
					this.#publish(request);
				},
				signal: request.abortController.signal,
			});
			if (!isRunning(request.record)) return;
			replay?.push(
				btwPromptMessage(
					request.question,
					request.images,
					{ inject: request.injectEnabled, working: true },
					startedAt,
				),
				...messages,
			);
			// A span turn's block that never closed mid-stream (the final text differs) still steers main now.
			// Steer before the turn shows complete, so a placed card stays live while its request is on its way.
			// Only an answer asked with the inject instruction can be sent, even if the setting is turned on later;
			// a span turn's block may already be on its way.
			const key = getBtwTurnKey(request.record);
			const held = request.injectEnabled && !this.#injects.has(key) ? getBtwInject(replyText) : undefined;
			if (held !== undefined && request.span) void this.#steerHeld(request, key, held);
			else if (held !== undefined) this.#injects.set(key, "ready");
			this.#updateRequest(request, { answer: replyText, status: "complete", updatedAt: Date.now() });
			if (held !== undefined && !request.span) this.#injectsChanged(request.record);
			if (this.#isActiveRequest(request)) {
				request.panel.setAnswer(replyText);
				request.panel.markComplete();
				// Tern: an answer folded away or left only in history says it is ready. An aside shows in its own card.
				if (this.ctx.shell.native() && !this.#historyOverlay && !request.span) {
					const note = this.#notes.get(request.record.id);
					if (!note) this.ctx.showStatus("/btw answer ready · /btw to read it", feedback.hint);
					else if (note.folded.peek()) this.ctx.showStatus("/btw answer ready", feedback.hint);
				}
				if (isCopyable(request.panel)) {
					request.completed = {
						copyText: visibleAnswer(request.panel),
						assistantMessage: assistantMessageWithReplyText(assistantMessage, replyText),
					};
				}
			}
		} catch (error) {
			if (!isRunning(request.record)) return;
			const cancelled = request.abortController.signal.aborted;
			const message = toError(error).message;
			this.#updateRequest(request, {
				status: cancelled ? "cancelled" : "error",
				updatedAt: Date.now(),
				...(cancelled ? {} : { error: message }),
			});
			if (this.#isActiveRequest(request)) {
				if (cancelled) request.panel.markAborted();
				else request.panel.markError(message);
			}
		}
		this.#persist(request);
		if (this.#isActiveRequest(request)) this.#publish(request);
	}

	#hideInline(): void {
		const wasVisible = this.#visible;
		this.#visible = false;
		if (wasVisible) this.ctx.shell.dismissDock("btw");
		else this.ctx.shell.dock.slot("btw").clear();
	}

	#createNote(record: BtwHistoryRecord, folded: boolean): BtwNoteView {
		const note: BtwNoteView = {
			record: signal(record),
			folded: signal(folded),
			revision: signal(0),
			block: undefined,
		};
		this.#notes.set(record.id, note);
		return note;
	}

	/** Mounts `note` live (it changes as its topic does) before `before`, else at the transcript's end. */
	#mountNote(note: BtwNoteView, before?: TranscriptBlock): void {
		const id = note.record.peek().id;
		// Fixed here: a note still answering keeps its names when the view changes.
		const session = this.#storeSession;
		// The note swaps its face (folded line, open column) inside the block's own stable node.
		note.block = this.ctx.present(
			() =>
				BtwNote({
					record: note.record,
					showImages: this.#showImages,
					folded: note.folded,
					foldKey: () => (this.#latestEntry() === note ? actionKey("app.btw.fold", this.ctx.keybindings) : ""),
					active: () => this.#focus() === id,
					revision: note.revision,
					host: this.#noteHost,
					obfuscator: () => session && localObfuscator(session),
				}),
			{ live: true, ...(before ? { before } : {}) },
		);
	}

	/** A note's right-click entries: what can be done with its topic now; a press re-checks. */
	#noteMenu(record: BtwHistoryRecord, folded: boolean): TspMenuEntry[] {
		const entries: TspMenuEntry[] = [];
		const status = getBtwLatestTurn(record).status;
		if (status !== "running" && this.#focus.peek() !== record.id)
			entries.push({ id: "btw-reply", label: "Follow up", icon: "corner-down-right" });
		if (this.#canSteer(record)) entries.push({ id: "btw-steer", label: "Steer with this", icon: "send" });
		if (this.#canSend(record)) entries.push({ id: "btw-inject", label: BTW_INJECT_LABEL });
		if (getBtwCopyText(record) !== undefined) entries.push({ id: "btw-copy", label: "Copy answer", icon: "copy" });
		if (this.#conversation(record) !== undefined)
			entries.push({ id: "btw-copy-conversation", label: "Copy conversation", icon: "copy" });
		if (this.#activeRequest?.record.id === record.id) {
			if (status === "running") entries.push({ id: "btw-stop", label: "Stop answer", icon: "stop" });
			else if (status === "complete" && !record.followUps?.length) {
				entries.push({ id: "btw-branch", label: "Branch into chat", icon: "branch" });
			}
		}
		entries.push(
			{ id: "btw-history", label: "Open in BTW history", icon: "history" },
			"-",
			folded ? { id: "btw-expand", label: "Expand" } : { id: "btw-fold", label: "Minimize" },
		);
		return entries;
	}

	/** A note's `<inject>` block: pending while a turn asked with the instruction streams, else as history shows it. */
	#noteInjectState(record: BtwHistoryRecord, turnIndex: number): BtwInjectState | undefined {
		if (getBtwTurns(record)[turnIndex]?.status !== "running") return this.#injectState(record, turnIndex);
		const request = this.#activeRequest;
		return request?.record.id === record.id && request.injectEnabled ? "pending" : undefined;
	}

	#runNoteAction(record: BtwHistoryRecord, action: BtwNoteAction): void {
		const focused = this.#focus.peek() === record.id;
		switch (action) {
			case "btw-focus":
				this.#focus.set(focused ? undefined : record.id);
				return;
			case "btw-blur":
				// A press outside the note; Tern sends one per press, so only the note still focused lets go.
				if (focused) this.#focus.set(undefined);
				return;
			case "btw-expand":
			case "btw-reply": {
				const note = this.#notes.get(record.id);
				if (note) this.#setEntryFolded(note, false, true);
				this.#focus.set(record.id);
				return;
			}
			case "btw-fold": {
				const note = this.#notes.get(record.id);
				if (note) this.#setEntryFolded(note, true, true);
				else if (focused) this.#focus.set(undefined);
				return;
			}
			case "btw-copy": {
				const answer = getBtwCopyText(record);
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
				void this.handleBranch();
				return;
			case "btw-stop":
				if (this.#activeRequest?.record.id === record.id) this.handleCancel();
				return;
			case "btw-history":
				if (this.#store) this.#showHistory(this.#store).showRecord(record.id);
				return;
		}
	}

	/**
	 * Tern: after a rebuild, puts the branch's topics back before the first newer message, folded
	 * unless already shown. Opens the view's history if needed, unless that would cancel a question
	 * answering in another view. Never rejects.
	 */
	async placeNotes(): Promise<void> {
		if (!this.ctx.shell.native()) return;
		if (this.#store && this.#storeKey === this.#viewStoreKey()) {
			this.#storeSession = this.#viewSession;
			this.#placeNotes(this.#store);
			return;
		}
		if (this.#answering() || this.#starting || this.#transitionCount > 0) return;
		const sessionId = this.#sessionManager.getSessionId();
		try {
			const store = await this.#loadHistory();
			if (store === this.#store && sessionId === this.#sessionManager.getSessionId()) this.#placeNotes(store);
		} catch (error) {
			logger.warn("BTW notes not restored", { error: toError(error).message });
		}
	}

	#placeNotes(store: BtwHistoryStore): void {
		const shown = new Set(untrack(this.ctx.shell.transcript.blocks));
		const onBranch = new Set<string>();
		// Message blocks in transcript order with when their message was created.
		const anchors: { at: number; block: TranscriptBlock }[] = [];
		for (const entry of this.#sessionManager.getBranch()) {
			onBranch.add(entry.id);
			if (entry.type !== "message") continue;
			const block = this.ctx.transcriptBlocks.get(entry.message);
			if (block && shown.has(block)) anchors.push({ at: entry.message.timestamp, block });
		}
		const notes = new Map<string, BtwNoteView>();
		const inserts: { before: TranscriptBlock | undefined; at: number; note: BtwNoteView }[] = [];
		for (const record of this.#historyRecords(store)) {
			if (record.leafId !== null && !onBranch.has(record.leafId)) continue;
			// A span topic draws as its cards while any is on screen; once a rebuild dropped them, as a note.
			if (this.#asideTopics.get(record.id)?.some(view => this.#cardShown(view, shown))) continue;
			const existing = this.#notes.get(record.id);
			const note = existing ?? this.#createNote(record, true);
			if (existing) note.record.set(record);
			notes.set(record.id, note);
			// Still in the transcript (a rebuild that kept it): it stays where it is.
			if (note.block && shown.has(note.block)) continue;
			const before = anchors.find(anchor => anchor.at > record.createdAt)?.block;
			inserts.push({ before, at: record.createdAt, note });
		}
		// Oldest first: notes before one anchor keep their order, each landing right before it.
		inserts.sort((a, b) => a.at - b.at);
		for (const { before, note } of inserts) this.#mountNote(note, before);
		this.#notes = notes;
		const focus = this.#focus.peek();
		if (focus !== undefined && !notes.has(focus)) this.#focus.set(undefined);
	}

	/** The request is current and its own session is still loaded, whichever view is on screen. */
	#isActiveRequest(request: BtwRequest): boolean {
		return this.#activeRequest === request && request.sessionId === request.sessionManager.getSessionId();
	}
}
