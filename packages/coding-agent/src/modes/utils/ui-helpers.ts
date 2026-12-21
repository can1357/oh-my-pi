import * as fs from "node:fs";
import * as path from "node:path";
import { type AgentMessage, isSyntheticToolResultMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { providerActiveNotice } from "@oh-my-pi/pi-catalog/compat/auth";
import { batch, jsx } from "@oh-my-pi/pi-tui";
import { logger } from "@oh-my-pi/pi-utils";
import type { RichText, RichTextPart } from "@oh-my-pi/pi-wire";
import { legacyTextToRichText, richTextToLlmText, richTextToPlainCopy } from "../../atoms";
import { combine } from "../../config/registry";
import { settings } from "../../config/settings";
import { logoIcon } from "../../config/provider-icons";
import { InternalUrlRouter } from "../../internal-urls";
import type { AgentSession } from "../../session/agent-session";
import {
	type AgentViewSession,
	isLocalAgentSession,
	type ToolExecutionUpdateEvent,
} from "../../session/agent-session-handle";
import type { QueueSnapshot } from "../../session/agent-session-types";
import { toolExecutionStartTimes } from "../../session/exit-diagnostics";
import type { SessionContext, StrippedToolCallsMarker } from "../../session/session-context";
import type { SessionEntry } from "../../session/session-entries";
import { listSessionRecaps } from "../../session/session-index";
import { extractSessionInit } from "../../session/session-manager";
import { detectCacheInvalidation } from "../../session/transcript/cache-invalidation-marker";
import {
	assistantMessageLinkTargets,
	getAssistantMessageLinkTargets,
	refreshAssistantMessageLinkTargets,
} from "../../session/transcript/link-targets";
import { isLiveTranscriptMessage } from "../../session/transcript/messages";
import { groupedReadUsageCallIds, readArgsCollapseIntoGroup } from "../../session/transcript/read-tool-group";
import { TranscriptReplayPrefix } from "../../session/transcript/replay-prefix";
import { ServedModelTracker } from "../../session/transcript/served-model-marker";
import {
	asyncJobState,
	branchJobResults,
	branchToolUpdates,
	replayJob,
	canFollowTaskWake,
	canParkAsBackground,
	followsViewportOnly,
	isSettledJobFrame,
	matchingJobResult,
	backgroundJobIds,
	jobResultOf,
	jobResults,
	parksAsBackground,
	readMediaPath,
	settleWithJobFrame,
	sharesBackgroundJob,
	toolRenderName,
} from "../../session/transcript/tool-execution";
import {
	assistantHasVisibleContent,
	assistantUsageIsBilled,
	normalizeToolArgs,
	resolveAssistantErrorPresentation,
	splitAssistantMessageToolTimeline,
	spokenAssistantMessage,
} from "../../session/transcript/transcript-render-helpers";
import { executeBuiltinSlashCommand, lookupBuiltinSlashCommand } from "../../slash-commands/builtin-registry";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import { STEP_SUMMARY_PURPOSE, stepSummariesFromUsage } from "../../step-summary/step-summarizer";
import type { QueuedMessageGroup } from "../../ui/dock/queue";
import type { Shell, TranscriptBlock } from "../../ui/shell";
import { SpokenTurnBlock } from "../../ui/transcript/messages/frame";
import { NoticeLine, StatusBlock, StatusNotice, StrippedToolCalls } from "../../ui/transcript/messages/notices";
import { ToolActivity } from "../../ui/transcript/messages/panel";
import { SharedContextBlock } from "../../ui/transcript/messages/summaries";
import { normalizeBlobExtension } from "../../utils/image-format";
import { imageAttachmentSource } from "../../utils/image-source";
import { previewLine, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import type { IrcExpiryReplay, ParkedAnchors, ParkedIrcExpiry } from "../controllers/event-controller";
import { decodeStreamedToolArgs, streamingStringKeysForTool } from "../controllers/tool-args-reveal";
import {
	hiddenHistoryLabel,
	hiddenHistoryRow,
	presentKeyedRow,
	presentUsageRow,
	recapBlock,
} from "../controllers/event-blocks";
import { usageMetrics } from "../../ui/overlays/panels/usage-row";
import { extractVisibleAssistantText } from "../rpc/rpc-live";
import {
	cfgComposerRecallClearedDrafts,
	cfgDisplayCacheMissMarker,
	cfgDisplayCollapseCompacted,
	cfgDisplayCompactionHistoryLimit,
	cfgDisplayStepSummaries,
	cfgTerminalShowImages,
	usageItems,
} from "../settings";
import { buildSkillCommandPrompt, invokeSkillCommandFromText, isKnownSkillCommand } from "../skill-command";
import type {
	AssistantView,
	CompactionQueuedMessage,
	InteractiveModeContext,
	PendingTool,
	RenderInitialMessagesOptions,
	RenderSessionContextOptions,
} from "../types";
import { type ShowStatusOptions, statusDelivery } from "../view-model/chrome/status-notice";
import type { RewindHistory } from "../view-model/overlays/rewind-selector";
import { type RequestUsage, requestUsage, showsUsage, TurnUsageTally } from "../view-model/overlays/usage-row";
import {
	materializeImageReferenceLinks,
	materializeImageReferenceLinksSync,
} from "../view-model/prompt/image-references";
import { stripDraftPrefix } from "../view-model/prompt/queue-input";
import { ExecRun } from "../../ui/transcript/exec-run";
import { continuesConversation } from "./conversation-position";
import { closeOpenWait, displaceableBy, joinNotify, settleOpenWait } from "./displaceable";
import { UpdateNotice } from "../interactive/update-notice";

/** What a history replay draws into and reads: the live mode, or a replica with a transcript of its own. */
export type ReplayTarget = Pick<
	InteractiveModeContext,
	| "pendingTools"
	| "viewSession"
	| "lastAssistantUsage"
	| "servedModelTracker"
	| "statusLine"
	| "updateEditorBorderColor"
	| "settings"
	| "toolActivity"
	| "transcriptBlocks"
	| "present"
	| "presentAssistant"
	| "presentMessage"
	| "presentToolCall"
	| "presentFileChanges"
	| "presentReadGroup"
	| "presentExecRun"
> & {
	readonly shell: Pick<Shell, "transcript" | "native">;
	/** Takes over the live state a mid-turn rebuild leaves; a replica has none. */
	readonly eventController?: InteractiveModeContext["eventController"];
};

/** What a history replay reads of a session context. */
export type ReplayContext = Pick<
	SessionContext,
	| "messages"
	| "cacheMissExplainedAt"
	| "nextCacheMissExplained"
	| "terminalPinCount"
	| "usageBefore"
	| "hiddenTranscriptMessages"
> & {
	/**
	 * The messages are a later part of the session (a branch's tail, a sibling branch below its
	 * fork): the run they open in may have started above them.
	 */
	readonly clipped?: boolean;
	readonly rewind?: RewindHistory;
};

const NO_BLOCKS: ReadonlySet<TranscriptBlock> = new Set();
const TRANSCRIPT_RENDER_CHUNK_MESSAGES = 32;
const TRANSCRIPT_RENDER_CHUNK_MS = 8;
/**
 * Upper bound on full-transcript replay restarts inside
 * {@link UiHelpers.renderInitialMessages}. Each restart discards the staged
 * tree and replays every message from scratch, so on a large resumed session
 * (issue #7811: ~6k entries) a single pass takes longer than the interval
 * between entries persisted by background sources — the restart condition
 * becomes permanently true and an unbounded loop livelocks at 100% CPU.
 * Entries that land after the final accepted pass are
 * durable in the session file and reach the display on the next rebuild.
 */
const TRANSCRIPT_REPLAY_MAX_ATTEMPTS = 5;

/** The assistant replies of `context` (their prose links resolve before a replay). */
function assistantMessages(context: SessionContext, from = 0): AssistantMessage[] {
	const replies: AssistantMessage[] = [];
	for (let i = from; i < context.messages.length; i++) {
		const message = context.messages[i]!;
		if (message.role === "assistant") replies.push(message);
	}
	return replies;
}

function waitForImmediate(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

function renderInOneBatch(steps: Generator<void, void, void>): void {
	batch(() => {
		while (!steps.next().done) {}
	});
}

type AddMessageOptions = {
	imageLinks?: readonly (string | undefined)[];
	live?: boolean;
};

type ImageChipSessionManager = Pick<
	InteractiveModeContext["sessionManager"],
	"putBlob" | "putBlobSync" | "getArtifactsDir" | "getSessionId"
>;

/** Where an image chip's bytes live: a file the chip opens directly, or the file behind an internal URL. */
type ImageChipSource = { kind: "file"; path: string } | { kind: "internal"; path: string };

/**
 * Internal URLs (`local://`) stay on the image for the model but resolve against the
 * session root, which `/move` relocates, so a chip cannot point at them. Their backing
 * file holds the original pasted bytes (the payload may be auto-resized), so the chip
 * opens a stable blob copy of that file. Undefined when no file backs the image.
 */
function imageChipSource(image: ImageContent, sessionManager: ImageChipSessionManager): ImageChipSource | undefined {
	const sourcePath = imageAttachmentSource(image)?.path;
	if (!sourcePath) return undefined;
	const router = InternalUrlRouter.instance();
	if (!router.canHandle(sourcePath)) return { kind: "file", path: sourcePath };
	try {
		const located = router.locateSync(sourcePath, {
			localProtocolOptions: {
				getArtifactsDir: () => sessionManager.getArtifactsDir(),
				getSessionId: () => sessionManager.getSessionId(),
			},
		});
		return located === undefined ? undefined : { kind: "internal", path: located };
	} catch {
		return undefined;
	}
}

/** Chip targets for attached images: each file on disk, else a blob copy of the original bytes (or the payload). */
export async function materializeImageChipLinks(
	images: readonly ImageContent[],
	sessionManager: ImageChipSessionManager,
): Promise<(string | undefined)[]> {
	const putBlob = sessionManager.putBlob.bind(sessionManager);
	return Promise.all(
		images.map(async image => {
			const source = imageChipSource(image, sessionManager);
			if (source?.kind === "file") return source.path;
			if (source) {
				try {
					const bytes = await fs.promises.readFile(source.path);
					return (await putBlob(bytes, { extension: normalizeBlobExtension(path.extname(source.path)) }))
						.displayPath;
				} catch (error) {
					logger.warn("Failed to copy original image for its chip", {
						path: source.path,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return (await materializeImageReferenceLinks([image], putBlob))?.[0];
		}),
	);
}

const kActiveModelNotice = Symbol("omp.activeModelNotice");

/** Focus preserves each session's last announcement; /new can reuse the handle with a different id. */
interface NoticeSession extends AgentViewSession {
	[kActiveModelNotice]?: { sessionId: string; provider: string; id: string };
}

/** Undefined is the collapsed view. A saved inline limit is dormant until that view is turned off. */
export const cfgInlineHistoryLimit = combine(
	{ collapsed: cfgDisplayCollapseCompacted, limit: cfgDisplayCompactionHistoryLimit },
	({ collapsed, limit }) => (collapsed ? undefined : limit),
);

/** What a replay of a session draws from: a parked view of it still shows the same while this is unchanged. */
interface ViewKey {
	readonly sessionId: string;
	readonly leaf: string | null;
	readonly entries: number;
	readonly revision: number;
	readonly navigation: number;
	readonly streaming: boolean;
	readonly runStartedAt: number | undefined;
	readonly inlineHistoryLimit: number | undefined;
}

function viewKey(session: AgentSession): ViewKey {
	const manager = session.sessionManager;
	return {
		sessionId: manager.getSessionId(),
		leaf: manager.getLeafId(),
		entries: manager.getEntriesView().length,
		revision: manager.bodyRevision,
		navigation: manager.branchNavigationRevision,
		streaming: session.isStreaming,
		runStartedAt: session.runStartedAt,
		inlineHistoryLimit: cfgInlineHistoryLimit.get(settings),
	};
}

/** A rewrite, branch selection or display-mode change invalidates even a coincidentally identical prefix. */
function canExtendView(a: ViewKey, b: ViewKey): boolean {
	return (
		a.sessionId === b.sessionId &&
		a.navigation === b.navigation &&
		a.revision === b.revision &&
		a.inlineHistoryLimit === b.inlineHistoryLimit &&
		(a.entries < b.entries || (a.entries === b.entries && a.leaf === b.leaf))
	);
}

function sameViewKey(a: ViewKey, b: ViewKey): boolean {
	return (
		a.entries === b.entries &&
		a.sessionId === b.sessionId &&
		a.leaf === b.leaf &&
		a.revision === b.revision &&
		a.navigation === b.navigation &&
		a.streaming === b.streaming &&
		a.runStartedAt === b.runStartedAt &&
		a.inlineHistoryLimit === b.inlineHistoryLimit
	);
}

/**
 * Main's view put aside by a focus change (see `RenderInitialMessagesOptions.focus`): its blocks
 * wait parked in the transcript, with the live maps and controller anchors that route into them.
 */
interface ParkedView {
	readonly session: AgentViewSession;
	readonly key: ViewKey;
	readonly irc: ParkedIrcExpiry | undefined;
	/** Absent for an unsafe live boundary: match rows against an authoritative replay instead. */
	cursor?: ParkedCursor;
}

interface ParkedCursor {
	readonly key: ViewKey;
	readonly prefix: TranscriptReplayPrefix;
	readonly transcriptBlocks: WeakMap<AgentMessage, TranscriptBlock>;
	readonly pendingTools: Map<string, PendingTool>;
	readonly lastAssistantUsage: Usage | undefined;
	readonly servedModelTracker: ServedModelTracker;
	readonly anchors: ParkedAnchors;
}

/** State that a replay of new messages must carry across the boundary with already-mounted history. */
interface ReplayContinuation {
	from: number;
	entriesFrom: number;
	end: number;
	addedEntries: readonly SessionEntry[];
	/** The turn's clock and partial totals, carried across passes. */
	readonly turnUsage: TurnUsageTally;
	todo: PendingTool | undefined;
	readonly backgroundCallIds: Set<string>;
	readonly readArgs: Map<string, Record<string, unknown>>;
	readonly readAssistants: Map<string, AssistantView>;
}

/** Synchronous {@link materializeImageChipLinks} for transcript rebuilds. */
export function imageLinksForMessage(
	images: readonly ImageContent[],
	sessionManager: ImageChipSessionManager,
): (string | undefined)[] | undefined {
	if (images.length === 0) return undefined;
	const putBlobSync = sessionManager.putBlobSync.bind(sessionManager);
	return images.map(image => {
		const source = imageChipSource(image, sessionManager);
		if (source?.kind === "file") return source.path;
		if (source) {
			try {
				const bytes = fs.readFileSync(source.path);
				return putBlobSync(bytes, { extension: normalizeBlobExtension(path.extname(source.path)) }).displayPath;
			} catch (error) {
				logger.warn("Failed to copy original image for its chip", {
					path: source.path,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return materializeImageReferenceLinksSync([image], putBlobSync)?.[0];
	});
}

function hasRunningJob(details: unknown, running: ReadonlySet<string>): boolean {
	return running.size > 0 && backgroundJobIds(details).some(id => running.has(id));
}

/** A new foreground call can have the same call ID as a detached job.
 * Its ordinary progress must never replace that job's recorded result. */
function liveJobFrame(message: ToolResultMessage, ids: readonly string[], event: ToolExecutionUpdateEvent | undefined) {
	if (!event || event.toolName !== message.toolName) return;
	if (ids.length && !sharesBackgroundJob(ids, event.partialResult.details)) return;
	return event.partialResult;
}

export class UiHelpers {
	/**
	 * Tail of the transcript-replay chain. A replay stages the transcript and swaps the live block
	 * maps for its whole duration, so two overlapping replays would capture each other's staged
	 * state as "visible" and commit interleaved trees.
	 */
	#replayTail: Promise<void> = Promise.resolve();
	/** Bumped by every replay request; a queued or in-flight replay is stale once it moves on. */
	#replayGeneration = 0;
	/** Requested replays that have not settled yet. */
	#replaysInFlight = 0;
	/** `initialChatRendered` to restore when the latest replay ends without committing. */
	#chatRenderedBeforeReplay = false;
	/** A synchronous redraw requested during a queued replay invalidates the stage, not the caller's onCommit. */
	#rebuildRevision = 0;
	/** The session whose transcript the last commit showed. */
	#shown: AgentViewSession | undefined;
	/** Main's view as {@link parkView} took it, for the next focus commit to park. */
	#parking: ParkedView | undefined;
	/** Main's view, parked in the transcript while the view shows another session. */
	#parked: ParkedView | undefined;
	/** The latest line of each keyed status ({@link ShowStatusOptions.key}). */
	readonly #keyedStatuses = new Map<string, TranscriptBlock>();
	/** Only the live tail can be withdrawn by a subsequent transient status. */
	#lastStatus: TranscriptBlock | undefined;
	/** Status, warning and error lines: a keyed status updates in place only with these below it. */
	readonly #notices = new WeakSet<TranscriptBlock>();

	constructor(private ctx: InteractiveModeContext) {}

	/**
	 * Show a status message in the chat.
	 *
	 * Native results and actions survive unrelated confirmations. State echoes never
	 * enter the native transcript, so they cannot move the composer or retire an Undo.
	 * ANSI lines still coalesce at the live tail, never in terminal scrollback.
	 */
	showStatus(message: string, options?: ShowStatusOptions): void {
		const delivery = statusDelivery(message, options);
		const native = this.ctx.shell.native();
		if (native && delivery === "terminal") return;
		const transcript = this.ctx.shell.transcript;
		const action = options?.action;
		const factory = () =>
			jsx(StatusNotice, {
				message,
				...(options?.dim === false ? {} : { color: "dim" }),
				delivery,
				...(action
					? {
							action: { act: action.act, label: action.label },
							onAction: (act: string) => {
								if (act === action.act) action.run();
							},
						}
					: {}),
			});

		if (options?.until && native) {
			const block = this.#presentNotice(factory);
			const withdraw = () => {
				if (transcript.blocks().includes(block)) transcript.remove(block);
			};
			void options.until.then(withdraw, withdraw);
			return;
		}

		const key = options?.key;
		if (key !== undefined) {
			const keyed = this.#keyedStatuses.get(key);
			const replaceable = keyed !== undefined && transcript.blocks().includes(keyed) && !transcript.retired(keyed);
			const block =
				replaceable && this.#onlyNoticesBelow(keyed) ? this.#replace(keyed, factory) : this.#presentNotice(factory);
			this.#keyedStatuses.set(key, block);
			return;
		}

		const collapse = !action && (options?.collapse ?? (!native || delivery !== "inline"));
		if (collapse) this.#withdrawLastStatus();
		const block = this.#presentNotice(factory);
		this.#lastStatus = collapse ? block : undefined;
	}

	clearKeyedStatus(key: string): "removed" | "retired" | "missing" {
		const keyed = this.#keyedStatuses.get(key);
		if (!keyed) return "missing";
		this.#keyedStatuses.delete(key);
		const transcript = this.ctx.shell.transcript;
		if (!transcript.blocks().includes(keyed)) return "missing";
		if (transcript.retired(keyed)) return "retired";
		transcript.remove(keyed);
		return "removed";
	}

	/** Remove the last collapsible status while nothing came after it in the transcript. */
	#withdrawLastStatus(): void {
		const transcript = this.ctx.shell.transcript;
		const last = this.#lastStatus;
		if (last && transcript.blocks().at(-1) === last && !transcript.retired(last)) {
			transcript.remove(last);
		}
	}

	#presentNotice(factory: () => ReturnType<typeof jsx>): TranscriptBlock {
		const block = this.ctx.present(factory);
		this.#notices.add(block);
		return block;
	}

	/** Put a fresh notice in `block`'s place. */
	#replace(block: TranscriptBlock, factory: () => ReturnType<typeof jsx>): TranscriptBlock {
		const transcript = this.ctx.shell.transcript;
		const blocks = transcript.blocks();
		const next = blocks[blocks.indexOf(block) + 1];
		const fresh = next ? this.ctx.present(factory, { before: next }) : this.ctx.present(factory);
		this.#notices.add(fresh);
		transcript.remove(block);
		return fresh;
	}

	/** Whether nothing but notices follows `block`. */
	#onlyNoticesBelow(block: TranscriptBlock): boolean {
		const blocks = this.ctx.shell.transcript.blocks();
		const index = blocks.indexOf(block);
		if (index === -1) return false;
		return blocks.slice(index + 1).every(below => this.#notices.has(below));
	}

	/**
	 * Mount the blocks drawing `message` and record the message's block in `transcriptBlocks`.
	 * Assistant replies draw their pre-tool text only; tool calls and later segments are the
	 * replay's ({@link renderSessionContext}) or the event controller's.
	 */
	addMessageToChat(
		message: AgentMessage,
		options?: AddMessageOptions,
		ctx: ReplayTarget = this.ctx,
	): TranscriptBlock[] {
		switch (message.role) {
			case "bashExecution":
			case "pythonExecution": {
				const run = new ExecRun({
					kind: message.role === "bashExecution" ? "bash" : "eval",
					source: message.role === "bashExecution" ? message.command : message.code,
					excluded: message.excludeFromContext === true,
				});
				const { block } = ctx.presentExecRun(run, { recorded: message });
				if (block) ctx.transcriptBlocks.set(message, block);
				return block ? [block] : [];
			}
			case "assistant": {
				const view = ctx.presentAssistant(splitAssistantMessageToolTimeline(message).beforeTools);
				ctx.transcriptBlocks.set(message, view.block);
				return [view.block];
			}
			case "toolResult":
				// Drawn with their calls.
				return [];
			default: {
				const block = ctx.presentMessage(message, options);
				if (!block) return [];
				ctx.transcriptBlocks.set(message, block);
				return [block];
			}
		}
	}

	/**
	 * Render session context to chat. Used for initial load and rebuild after compaction.
	 * @param sessionContext Session context to render
	 * @param options.updateFooter Update footer state
	 */
	renderSessionContext(sessionContext: SessionContext, options: RenderSessionContextOptions = {}): void {
		renderInOneBatch(this.#renderSessionContextSteps(sessionContext, options));
	}

	/** Update newly revealed links in place: a prompt or live reply can arrive during resolution. */
	async refreshVisibleLinks(): Promise<void> {
		const ctx = this.ctx;
		const { viewSession, transcriptBlocks } = ctx;
		const replies = new Set<AssistantMessage>();
		for (const block of ctx.shell.transcript.shownBlocks()) {
			const entry = ctx.transcriptEntry(block);
			if (entry?.kind !== "assistant" || entry.view.model.spoken || !entry.view.finalized.peek()) continue;
			const message = entry.view.message.peek();
			if (message) replies.add(message);
		}
		const before = getAssistantMessageLinkTargets(ctx);
		const targets = await refreshAssistantMessageLinkTargets(ctx, [...replies]);
		if (before === targets || viewSession !== ctx.viewSession || transcriptBlocks !== ctx.transcriptBlocks) return;
		batch(() => {
			ctx.redrawTranscriptBlocks(ctx.shell.transcript.shownBlocks(), (_block, entry) => {
				if (entry?.kind !== "assistant") return false;
				const message = entry.view.message.peek();
				if (!message || !replies.has(message)) return false;
				const selected = assistantMessageLinkTargets(message, targets);
				if (Bun.deepEquals(selected, entry.view.linkTargets.peek())) return false;
				entry.view.linkTargets.set(selected);
				return true;
			});
		});
	}

	/** Build a session context in bounded chunks so terminal input runs between event-loop turns. */
	async renderSessionContextIncrementally(
		sessionContext: SessionContext,
		options: RenderSessionContextOptions,
		renderChunk?: () => void,
	): Promise<void> {
		await this.#renderChunks(this.#renderSessionContextSteps(sessionContext, options), renderChunk);
	}

	async #renderChunks(steps: Generator<void, void, void>, renderChunk?: () => void): Promise<void> {
		const session = this.ctx.viewSession;
		const revision = this.#rebuildRevision;
		const buildChunk = (): boolean => {
			const start = performance.now();
			for (let i = 0; i < TRANSCRIPT_RENDER_CHUNK_MESSAGES; i++) {
				if (steps.next().done) return true;
				if (performance.now() - start >= TRANSCRIPT_RENDER_CHUNK_MS) break;
			}
			return false;
		};
		// Publish all blocks and result updates from a chunk before following their fleet routes.
		while (!batch(buildChunk)) {
			renderChunk?.();
			await waitForImmediate();
			if (session !== this.ctx.viewSession || revision !== this.#rebuildRevision) return;
		}
	}

	/** The steps of a history replay into `target`'s own transcript (a replica of the session's). */
	replaySteps(target: ReplayTarget, sessionContext: ReplayContext): Generator<void, void, void> {
		return this.#renderSessionContextSteps(sessionContext, {}, target, true);
	}

	*#renderSessionContextSteps(
		sessionContext: ReplayContext,
		options: RenderSessionContextOptions = {},
		ctx: ReplayTarget = this.ctx,
		replica = false,
		resume?: ReplayContinuation,
		irc?: IrcExpiryReplay,
	): Generator<void, void, void> {
		const transcript = ctx.shell.transcript;
		// Preserved: message_start handler owns this lifecycle (see #783)
		if (!resume) ctx.pendingTools.clear();
		// Each rewind column is a snapshot. Live frames belong to the viewed session, not its siblings.
		const { rewind } = sessionContext;
		let updates = rewind ? [] : (ctx.viewSession.activeToolExecutionUpdates?.() ?? []);
		const runningAsyncJobs = new Set(
			rewind ? [] : ctx.viewSession.getAsyncJobSnapshot?.()?.running.map(job => job.id),
		);
		// Reseed the cache-invalidation baseline: this rebuild re-derives every
		// turn's marker from usage, and the last turn becomes the live baseline.
		if (!resume) {
			ctx.lastAssistantUsage = undefined;
			ctx.servedModelTracker = new ServedModelTracker();
		}

		if (options.updateFooter) {
			ctx.statusLine.refresh();
			ctx.updateEditorBorderColor();
		}

		const linkTargets = getAssistantMessageLinkTargets(ctx);
		// When each replayed call began running: with its result's time it dates the card's run, as live.
		const entries = rewind?.path ?? resume?.addedEntries ?? ctx.viewSession.sessionManager.getEntries();
		// A subagent's view opens with its spawn's shared context; a replica shows history only.
		const sharedContext = replica || resume ? undefined : extractSessionInit(entries)?.context;
		if (sharedContext) {
			presentKeyedRow(ctx, `shared:${sharedContext}`, () =>
				jsx(SharedContextBlock, { context: sharedContext, expanded: () => this.ctx.toolOutputExpanded }),
			);
		}
		const toolStarts = toolExecutionStartTimes(entries);
		// The last frames of jobs that settled after their calls returned: the calls' results predate them.
		const manager = ctx.viewSession.sessionManager;
		const branch = resume || replica ? undefined : (manager.getBranchView?.() ?? manager.getBranch?.());
		let settledJobs = rewind?.jobResults;
		if (!settledJobs) {
			const all = jobResults(entries);
			settledJobs = branch?.length ? branchJobResults(entries, branch, all) : all;
			if (settledJobs !== all) updates = branchToolUpdates(manager, updates, { all, selected: settledJobs });
		}
		const activeFrames = new Map(updates.map(event => [event.toolCallId, event]));
		let readGroup: PendingTool | null = null;
		const sealReadGroup = (): void => {
			readGroup?.seal();
			readGroup = null;
		};
		const ensureReadGroup = (id: string): PendingTool => {
			readGroup ??= ctx.presentReadGroup({ firstReadId: id });
			return readGroup;
		};
		const readToolCallArgs = resume?.readArgs ?? new Map<string, Record<string, unknown>>();
		const readToolCallAssistants = resume?.readAssistants ?? new Map<string, AssistantView>();
		// Calls shown with their turn's error: one that ran inside the stream (Cursor) can still have a real result.
		const erroredCalls = new Map<string, PendingTool>();
		// Defer per-turn metrics until the turn's tool results have materialized.
		// Read-only invisible turns attach the metrics to their shared compact
		// group; every other turn keeps the standalone row below its tool blocks.
		let pendingUsage: RequestUsage | undefined;
		let pendingReadUsageCallIds: string[] | undefined;
		const items = usageItems(ctx.settings);
		// Captions come from the `step-summary` usage entries of the selected branch's steps; one saved for a step
		// a rewind left off the branch stays hidden.
		const { viewSession } = ctx;
		const obfuscator = isLocalAgentSession(viewSession) ? viewSession.obfuscator : undefined;
		const stepSummaries = cfgDisplayStepSummaries.get(ctx.settings)
			? stepSummariesFromUsage(
					rewind?.path ?? branch ?? viewSession.sessionManager.getBranch(),
					entries,
					text => obfuscator?.deobfuscate(text) ?? text,
				)
			: undefined;
		// Rebuild-time mirror of the controller's turn tally: the message that ends
		// a run gets the turn's totals, and with them the native footer under its
		// answer (`⧉ · 12.4s · 19K tok this turn`) whose Copy copies the answer.
		const turnUsage = resume?.turnUsage ?? new TurnUsageTally();
		// A clipped replay can open partway through a run: until a run starts in view, the tally would
		// cover only the replayed part, so that run gets no totals.
		let runStartUnseen = sessionContext.clipped === true;
		const flushPendingUsage = () => {
			if (!pendingUsage) return;
			const request = pendingUsage;
			const usageAttached =
				pendingReadUsageCallIds !== undefined &&
				(readGroup?.group?.attachUsage(pendingReadUsageCallIds, request) ?? false);
			if (!usageAttached) {
				sealReadGroup();
				// A usage row closes the displacement window: the poll above it stays, sealed (#12248).
				resolveWaitingPoll();
				const { timestamp } = request;
				const summary = timestamp === undefined ? undefined : stepSummaries?.get(timestamp);
				presentUsageRow(ctx, { ...request, summary });
			}
			pendingUsage = undefined;
			pendingReadUsageCallIds = undefined;
		};
		// Rebuild-time mirror of the event controller's open-wait bookkeeping
		// (`displaceable.ts`): a `wait` that found every watched job still running
		// is superseded by the next `wait` call, and one the job output woke takes
		// that output in and hands it to the next `wait`, so a rebuilt transcript
		// collapses repeated polls and runs of waits to their final card instead of
		// replaying the spam.
		let waitingPoll: PendingTool | null = null;
		const resolveWaitingPoll = (nextToolName?: string) => {
			const previous = waitingPoll;
			if (!previous) return undefined;
			waitingPoll = null;
			return settleOpenWait(previous, nextToolName, transcript);
		};
		const closeWaitingPoll = () => {
			if (waitingPoll && closeOpenWait(waitingPoll)) waitingPoll = null;
		};
		let todoSnapshot: PendingTool | null = resume?.todo ?? null;
		const resolveTodoSnapshot = (nextToolName?: string) => {
			const previous = todoSnapshot;
			if (!previous) return;
			if (displaceableBy(previous) !== "todo") {
				todoSnapshot = null;
				return;
			}
			if (nextToolName === "todo") {
				todoSnapshot = null;
				previous.seal();
				// One a live update found in scrollback stayed there as history: the rebuild keeps it too.
				const kept =
					previous.call !== undefined && ctx.eventController?.keptTodoSnapshot(previous.call.id) === true;
				if (!kept) transcript.remove(previous.block);
				return;
			}
			if (nextToolName !== undefined) return;
			todoSnapshot = null;
			previous.seal();
		};
		// Background job calls persist their initial `async.state === "running"`
		// result, but the job keeps streaming progress afterwards. Parked here
		// (not finalized) so replayed and live frames still route to the card;
		// the ids are handed back to the controller after the loop (#10447).
		const backgroundCallIds = resume?.backgroundCallIds ?? new Set<string>();
		if (resume) {
			// A returned call's final job frame is a journal entry, not a second tool-result message.
			for (const latest of settledJobs.values()) {
				const card = ctx.pendingTools.get(latest.toolCallId);
				if (!card) continue;
				const frame = matchingJobResult(latest, card.backgroundJobIds);
				if (!frame) continue;
				if (!backgroundCallIds.delete(frame.toolCallId)) continue;
				settleWithJobFrame(card, frame.result, frame.toolCallId);
				ctx.pendingTools.delete(frame.toolCallId);
				ctx.presentFileChanges(frame.toolCallId, frame.toolName, frame.result.details);
			}
		}
		const native = ctx.shell.native();
		const messages = sessionContext.messages;
		const count = resume?.end ?? messages.length;
		const from = resume?.from ?? 0;
		let results: Map<string, ToolResultMessage | undefined> | undefined;
		if (transcript.repairing) {
			// A card may be borrowed only against its final authoritative result. Duplicate ids,
			// unsettled jobs and late job frames require rebuilding/reconciling that call's own row.
			results = new Map();
			const calls = new Map<string, string>();
			for (const message of messages) {
				if (message.role === "assistant") {
					for (const block of message.content) {
						if (block.type !== "toolCall") continue;
						if (calls.has(block.id)) results.set(block.id, undefined);
						else calls.set(block.id, block.name);
					}
				} else if (message.role === "toolResult") {
					const id = message.toolCallId;
					const uncertain =
						calls.get(id) !== message.toolName ||
						results.has(id) ||
						activeFrames.has(id) ||
						settledJobs.has(id) ||
						parksAsBackground(message.toolName, message.details, native);
					results.set(id, uncertain ? undefined : message);
				}
			}
		}
		let hidden = !resume && !replica ? sessionContext.hiddenTranscriptMessages : undefined;
		const beforePins =
			!resume && !replica && sessionContext.terminalPinCount ? new Set(transcript.blocks()) : undefined;
		for (let i = from; i < count; i++) {
			// Yield BEFORE each message (except the first) rather than after: the
			// per-message body has several early `continue` paths (preserved live
			// results, image-only and grouped `read` results), and a trailing yield
			// is skipped by all of them. Yielding at the top of the next iteration
			// is reached no matter how the prior message exited.
			if (i > from) yield;
			const message = messages[i]!;
			if (isLiveTranscriptMessage(message)) {
				// Voice rows are interleaved display only: neither role starts or ends
				// a coding turn, closes a tool group, or participates in usage.
				const block =
					message.details === "user"
						? ctx.present(() => SpokenTurnBlock({ text: message.content }))
						: ctx.presentAssistant(spokenAssistantMessage(message.content, message.timestamp), { spoken: true })
								.block;
				ctx.transcriptBlocks.set(message, block);
				continue;
			}
			if (resume || transcript.repairing) this.ctx.noteDisplayableThinkingContent(message);
			if (message.role !== "toolResult") flushPendingUsage();
			const totals = sessionContext.usageBefore?.get(i);
			if (totals) {
				turnUsage.restore(totals.turn);
				ctx.lastAssistantUsage = totals.previous;
			}
			if (hidden && message.role === "compactionSummary") {
				const label = hiddenHistoryLabel(this.ctx, hidden);
				presentKeyedRow(ctx, `hidden-history:${label}`, () => hiddenHistoryRow(label));
				hidden = undefined;
			}
			if (beforePins && i === sessionContext.terminalPinCount) {
				// Retire the earlier notice with the temporary exchange and refresh its count before the divider.
				const prompts = new Set<TranscriptBlock>();
				let onRequest = sessionContext.hiddenTranscriptMessages ?? 0;
				let onSteer = onRequest;
				for (const pin of messages.slice(0, i)) {
					if (pin.role === "user") onRequest++;
					if (pin.role === "assistant" && pin.stopReason === "stop") {
						onRequest++;
						onSteer++;
					}
					const block = ctx.transcriptBlocks.get(pin);
					if (block && pin.role !== "assistant") prompts.add(block);
				}
				// A temporary exchange can surround a detached job. Its card outlives the prompt.
				for (const id of backgroundCallIds) {
					const card = ctx.pendingTools.get(id);
					if (card) beforePins.add(card.block);
				}
				ctx.eventController?.inheritTerminalPins(
					new Set(transcript.blocks().filter(block => !beforePins.has(block))),
					prompts,
					{ divider: message, onRequest, onSteer },
				);
			}
			if (message.role === "assistant") {
				const timeline = splitAssistantMessageToolTimeline(message);
				const assistant = ctx.presentAssistant(timeline.beforeTools, {
					linkTargets: assistantMessageLinkTargets(message, linkTargets),
				});
				ctx.transcriptBlocks.set(message, assistant.block);
				const usage = message.usage;
				const explained = sessionContext.cacheMissExplainedAt?.[i] ?? false;
				assistant.cacheInvalidation.set(
					cfgDisplayCacheMissMarker.get(ctx.settings) && !explained
						? (detectCacheInvalidation(ctx.lastAssistantUsage, usage) ?? undefined)
						: undefined,
				);
				if (usage.cacheRead + usage.cacheWrite + usage.input > 0) ctx.lastAssistantUsage = usage;
				assistant.servedModelMismatch.set(ctx.servedModelTracker.check(message));
				// Rebuild reconstructs immutable history; seal (not finalize) because
				// a pending entry otherwise keeps the group active indefinitely.
				if (assistantHasVisibleContent(message)) {
					sealReadGroup();
					closeWaitingPoll();
				}
				const errorPresentation = resolveAssistantErrorPresentation(message, ctx.viewSession.retryAttempt);
				const errorMessage = errorPresentation.kind === "full" ? errorPresentation.text : null;
				// The turn's footer goes under the last answer drawn, as live.
				let lastSegment: AssistantView | undefined;
				// Only the final visible segment carries the completed turn's usage.
				const appendAssistantSegment = (toolCallId: string) => {
					const segment = timeline.afterToolCalls.get(toolCallId);
					if (!segment || !assistantHasVisibleContent(segment)) return;
					const offset = timeline.contentOffsets.get(toolCallId);
					lastSegment?.turnUsage.set(undefined);
					lastSegment = ctx.presentAssistant(segment, {
						linkTargets: assistantMessageLinkTargets(segment, linkTargets),
						...(offset !== undefined ? { contentOffset: offset } : {}),
					});
				};

				for (const content of message.content) {
					if (content.type !== "toolCall") continue;
					const afterToolSegment = timeline.afterToolCalls.get(content.id);
					if (options.preservedLiveToolCallIds?.has(content.id)) {
						appendAssistantSegment(content.id);
						continue;
					}
					const tool = ctx.viewSession.getToolByName(content.name);
					const renderToolName = toolRenderName(content.name, tool);
					const run = resolveWaitingPoll(renderToolName);

					if (renderToolName === "read" && readArgsCollapseIntoGroup(content.arguments)) {
						if (errorMessage) {
							const group = ensureReadGroup(content.id);
							group.updateArgs(content.arguments, content.id, message.timestamp);
							group.updateResult(
								{ content: [{ type: "text", text: errorMessage }], isError: true },
								false,
								content.id,
							);
							erroredCalls.set(content.id, group);
						} else {
							if (afterToolSegment) {
								const group = ensureReadGroup(content.id);
								group.updateArgs(content.arguments, content.id, message.timestamp);
								ctx.pendingTools.set(content.id, group);
							}
							const args = normalizeToolArgs(content.arguments);
							readToolCallArgs.set(content.id, args);
							// A live completion can arrive at the next chunk yield. It needs the assistant
							// for inline images now, not a stale re-inheritance at the end of replay.
							if (!resume && ctx.viewSession.isStreaming)
								ctx.eventController?.inheritReadToolCall(content.id, args, assistant);
						}
						readToolCallAssistants.set(content.id, assistant);
						appendAssistantSegment(content.id);
						continue;
					}

					sealReadGroup();
					const partialJson = getStreamingPartialJson(content);
					// Mid-stream rebuild (theme change, settings, focus replay): decode
					// display args from the raw stream exactly like the live reveal path.
					// The provider-parsed `arguments` lag the stream by up to a throttled
					// parse window, so spreading them alone would freeze a long write/edit
					// preview at its last full parse.
					const rawInput = content.customWireName !== undefined;
					const renderArgs = partialJson
						? decodeStreamedToolArgs(partialJson, {
								rawInput,
								fullArgs: content.arguments,
								streamingStringKeys: streamingStringKeysForTool(renderToolName, rawInput),
							})
						: content.arguments;
					const pending = ctx.presentToolCall({
						name: renderToolName,
						args: renderArgs,
						tool,
						id: content.id,
						cwd: ctx.viewSession.sessionManager.getCwd(),
						timestamp: message.timestamp,
						replayResult: errorMessage ? undefined : results?.get(content.id),
					});
					// A card a repair reuses may hold the run it had live: the replay's own run replaces it.
					if (renderToolName === "wait") pending.call?.setRun(run);
					if (errorMessage) {
						pending.updateResult(
							{ content: [{ type: "text", text: errorMessage }], isError: true },
							false,
							content.id,
						);
						erroredCalls.set(content.id, pending);
					} else {
						ctx.pendingTools.set(content.id, pending);
					}
					appendAssistantSegment(content.id);
				}
				// Dangling toolCalls (no result on the resolved path — failed or
				// retried turns, results on sibling branches) were stripped by the
				// context build; a placeholder shows the turn's activity was elided
				// instead of leaving bare thinking lines.
				const strippedToolCalls = (message as AgentMessage & StrippedToolCallsMarker).strippedToolCalls ?? 0;
				if (strippedToolCalls > 0) {
					presentKeyedRow(ctx, `stripped:${message.timestamp}:${strippedToolCalls}`, () =>
						jsx(StrippedToolCalls, { count: strippedToolCalls, visible: () => ctx.toolActivity !== "hidden" }),
					);
				}
				const turnSummary = turnUsage.add(message);
				if (lastSegment) assistant.turnUsage.set(undefined);
				(lastSegment ?? assistant).turnUsage.set(runStartUnseen ? undefined : turnSummary);
				// The tally starts over after a run's last reply, so the next run counts whole even when nothing
				// marks its start (an agent-attributed custom message resets nothing below).
				if (message.stopReason !== "toolUse") runStartUnseen = false;
				const request = assistantUsageIsBilled(message.usage)
					? requestUsage(message, turnUsage.startedAt, items)
					: undefined;
				// Selected items with nothing to show (no cache reads, no ttft) draw no empty row.
				pendingUsage = request && usageMetrics(request).length > 0 ? request : undefined;
				pendingReadUsageCallIds = pendingUsage ? groupedReadUsageCallIds(message) : undefined;
			} else if (message.role === "toolResult") {
				if (options.preservedLiveToolCallIds?.has(message.toolCallId)) continue;
				const errored = erroredCalls.get(message.toolCallId);
				// The placeholder for a call that never ran keeps the turn's error.
				if (errored && isSyntheticToolResultMessage(message)) continue;
				if (errored) ctx.pendingTools.set(message.toolCallId, errored);
				const pendingRead = ctx.pendingTools.get(message.toolCallId);
				// Mirror the call side: resolve the wire toolName through the registry
				// so aliased results route under the canonical name their call used.
				const tool = ctx.viewSession.getToolByName(message.toolName);
				const renderToolName = toolRenderName(message.toolName, tool);
				if (renderToolName === "read" && (!pendingRead || pendingRead.group)) {
					const assistant = readToolCallAssistants.get(message.toolCallId);
					if (!resume && ctx.viewSession.isStreaming) ctx.eventController?.clearReadToolCall(message.toolCallId);
					const images: ImageContent[] = message.content.filter(
						(content): content is ImageContent => content.type === "image",
					);
					const mediaPath = readMediaPath(message.details);
					if (images.length > 0 || mediaPath)
						assistant?.setToolResultMedia(message.toolCallId, { images, mediaPath });
					if (assistant && images.length > 0) {
						const hasText = message.content.some(content => content.type === "text");
						if (!hasText && cfgTerminalShowImages.get(settings)) {
							if (pendingRead) {
								pendingRead.updateResult(message, false, message.toolCallId);
								ctx.pendingTools.delete(message.toolCallId);
							}
							readToolCallArgs.delete(message.toolCallId);
							readToolCallAssistants.delete(message.toolCallId);
							continue;
						}
					}
					let pending = ctx.pendingTools.get(message.toolCallId);
					if (!pending) {
						const group = ensureReadGroup(message.toolCallId);
						const args = readToolCallArgs.get(message.toolCallId);
						// The read joins the group with its result: dated by the result.
						if (args) group.updateArgs(args, message.toolCallId, message.timestamp);
						pending = group;
					}
					pending.updateResult(message, false, message.toolCallId);
					ctx.pendingTools.delete(message.toolCallId);
					readToolCallArgs.delete(message.toolCallId);
					readToolCallAssistants.delete(message.toolCallId);
					continue;
				}

				const ids = backgroundJobIds(message.details);
				// A detached task may have finished by the time its mixed call
				// returned, then woken again without a second tool result.
				const wakeable = canFollowTaskWake(message.toolName, ids, message.details);
				const saved =
					asyncJobState(message.details) === "running" || wakeable
						? settledJobs.get(message.toolCallId)
						: undefined;
				const recorded = matchingJobResult(saved, ids, message.toolName)?.result;
				const pending = ctx.pendingTools.get(message.toolCallId);
				if (pending) {
					// The job's latest frame in this process, else the last one the session recorded (a resume).
					const frame = liveJobFrame(message, ids, activeFrames.get(message.toolCallId)) ?? recorded;
					// A viewport-only card that froze in scrollback is redrawn from the job's latest frame too:
					// the rebuild replays history, so no row of the old card remains to match.
					const isBackground =
						(wakeable && frame !== undefined) ||
						(parksAsBackground(message.toolName, message.details, native) &&
							(frame !== undefined || hasRunningJob(message.details, runningAsyncJobs)));
					const settled = isBackground && isSettledJobFrame(frame?.details);
					const partial = isBackground && !followsViewportOnly(message.toolName, native);
					// A background job call's persisted result is only its "still running"
					// snapshot; the job's latest frame supersedes it. Until that frame
					// settles, keep the card parked and in `pendingTools` so later live
					// progress frames land on it (#10447).
					if (settled) {
						settleWithJobFrame(pending, frame, message.toolCallId);
					} else if (frame && isBackground) {
						pending.updateResult(frame, partial, message.toolCallId);
					} else {
						// History dates the run, from its persisted start to its result (a call shown with its
						// turn's error settled when it was drawn).
						const startedAt = errored ? undefined : toolStarts.get(message.toolCallId);
						if (startedAt !== undefined) pending.setExecutionStarted(message.toolCallId, startedAt);
						pending.updateResult(message, partial, message.toolCallId, message.timestamp);
					}
					if (isBackground && !settled) {
						pending.backgroundJobIds = ids;
						pending.parkAsBackground();
						// The call has returned; only the job is still running.
						transcript.settle(pending.block);
						backgroundCallIds.add(message.toolCallId);
					} else {
						ctx.pendingTools.delete(message.toolCallId);
						backgroundCallIds.delete(message.toolCallId);
						if (renderToolName === "wait" && displaceableBy(pending) === "wait") {
							waitingPoll = pending;
						} else if (renderToolName === "todo" && displaceableBy(pending) === "todo") {
							// A successful todo result supersedes the prior live snapshot; a failed
							// follow-up is no snapshot, so the last good panel stays.
							resolveTodoSnapshot("todo");
							todoSnapshot = pending;
						}
					}
				}
				ctx.presentFileChanges(
					message.toolCallId,
					message.toolName,
					recorded?.details ?? message.details,
					message.timestamp,
				);
			} else {
				sealReadGroup();
				// A user prompt closes the displacement window, same as the live path.
				if (message.role === "user") {
					resolveWaitingPoll();
					resolveTodoSnapshot();
				}
				// A turn's prompt (see TurnUsageTally.observe) starts its clock, as live; a run starting in view
				// is counted whole.
				if (turnUsage.observe(message)) runStartUnseen = false;
				if (!waitingPoll || !joinNotify(waitingPoll, message, transcript)) {
					if ((message.role === "custom" && message.display) || message.role === "hookMessage") closeWaitingPoll();
					if (irc && (message.role === "custom" || message.role === "hookMessage"))
						irc.render(message, () => this.addMessageToChat(message, undefined, ctx));
					else this.addMessageToChat(message, undefined, ctx);
				}
			}
		}
		flushPendingUsage();

		// The trailing read run has no following break to close it; seal so the
		// rebuilt group can retire as history even with a never-persisted result.
		sealReadGroup();
		// A trailing waiting poll is final history on rebuild.
		resolveWaitingPoll();
		// A trailing todo snapshot may still be replaced: when the rebuild runs
		// mid-turn, hand it back to the controller so a follow-up `todo` update
		// keeps displacing instead of stacking. Idle rebuilds (resume /
		// compaction) seal it as final.
		if (resume) {
			resume.todo = todoSnapshot ?? undefined;
		} else if (todoSnapshot && ctx.viewSession.isStreaming) {
			ctx.eventController?.inheritDisplaceableTodo(todoSnapshot);
			todoSnapshot = null;
		} else {
			resolveTodoSnapshot();
		}
		// Same mid-turn handoff for the prompt→yield delta (see inheritDisplaceableTodo).
		// The tally carries the turn's clock; an idle rebuild hands no clock on to the next run.
		if (!resume && !ctx.viewSession.isStreaming) turnUsage.dropStaleStart(Number.POSITIVE_INFINITY);
		if (!resume) ctx.eventController?.inheritTurnUsage(turnUsage);
		// Re-register parked background cards with the controller: focus attach
		// resets its background ids before replaying, and a background job keeps
		// running while the main session sits idle (#10447).
		if (!resume && backgroundCallIds.size > 0) ctx.eventController?.markBackgroundCalls(backgroundCallIds);
		// The idle recap is journaled only in history.db, never in the session file, so a replay
		// (resume, /restart, rebuild) would drop it. Re-show the newest one while the conversation
		// has not moved since it was recorded and the view still stands at that point.
		const sessionManager = ctx.viewSession.sessionManager;
		// A replica shows history only.
		const tip = replica || resume || ctx.viewSession.isStreaming ? undefined : sessionManager.getConversationTip();
		if (tip) {
			const [recap] = listSessionRecaps(
				{ sessionIds: [sessionManager.getSessionId()], limit: 1 },
				sessionManager.getRecapJournalPath?.(),
			);
			// `createdAt` has second precision; a recap lands at least a second after the turn it follows.
			if (recap && recap.createdAt * 1000 > Date.parse(tip.timestamp)) {
				const text = previewLine(recap.recap, TRUNCATE_LENGTHS.RECAP);
				if (text) presentKeyedRow(ctx, `recap:${text}`, () => recapBlock(text));
			}
		}
		// A compaction (or model/plan-mode switch) after the last assistant turn
		// rewrote the prompt prefix: the next live turn's miss is expected.
		if (sessionContext.nextCacheMissExplained) ctx.lastAssistantUsage = undefined;

		// Entries still in `pendingTools` are toolCalls whose result never landed
		// during the replay — with `keepInFlightToolCalls` exactly the turn's
		// in-flight calls. While the viewed session streams, keep them tracked so
		// the live events route into the rebuilt blocks; their args are final.
		// Idle rebuilds have no result coming: seal so the blocks can retire as
		// history, then forget them.
		if (ctx.viewSession.isStreaming) {
			for (const [toolCallId, pending] of ctx.pendingTools) {
				pending.setArgsComplete(toolCallId);
				const startedAt = toolStarts.get(toolCallId);
				if (startedAt !== undefined || ctx.eventController?.hasToolExecutionStarted(toolCallId))
					pending.setExecutionStarted(toolCallId, startedAt);
			}
		} else {
			for (const [toolCallId, pending] of ctx.pendingTools) {
				// A parked background job keeps running while the main session is idle (#10447).
				if (backgroundCallIds.has(toolCallId)) {
					pending.setArgsComplete(toolCallId);
					continue;
				}
				pending.seal();
				ctx.pendingTools.delete(toolCallId);
			}
		}
	}

	/**
	 * Fast-path history rewind (esc-esc branch, /tree rewind to an ancestor): drop the blocks
	 * at/after `message` in place instead of the destructive full replay. Rows already in
	 * terminal scrollback cannot change, so this works only while every dropped block is still on
	 * screen; returns false when the caller must fall back to
	 * `renderInitialMessages({ clearTerminalHistory: true })`.
	 *
	 * Callers must have already rewound the session so that `message` and everything after it
	 * are no longer part of the view session's transcript.
	 */
	truncateTranscriptFromMessage(message: AgentMessage): boolean {
		if (!this.#editableInPlace()) return false;
		// A rewind can expose earlier pinned rows. Truncating the old blocks cannot restore them.
		if (cfgInlineHistoryLimit.get(settings)) return false;
		const context = this.transcriptContext();
		// The cut message still present means the session was not actually rewound past it.
		if (context.messages.includes(message)) return false;
		return this.#truncateAt(message, context);
	}

	/** The view session's transcript messages, as a replay draws them. */
	transcriptMessages(): readonly AgentMessage[] {
		return this.transcriptContext().messages;
	}

	/**
	 * Fast path after a fork onto a prefix of the shown history (a turn's fork action): the new
	 * session's transcript is `shown` cut short, so the blocks past the kept prefix are dropped in
	 * place, as a rewind drops them, instead of replaying the whole history; a fork that kept all of
	 * it leaves the transcript as it is. `shown` is {@link transcriptMessages} from before the fork.
	 * Returns false when the caller must fall back to `renderInitialMessages({ clearTerminalHistory: true })`.
	 */
	keepTranscriptPrefix(shown: readonly AgentMessage[]): boolean {
		if (!this.#editableInPlace()) return false;
		const context = this.transcriptContext();
		// Forking back to a divider can make an unchanged prompt temporary again.
		// A full replay registers the blocks to retire on the next request.
		if (context.terminalPinCount || context.usageBefore) return false;
		const kept = context.messages;
		// Messages a context build derives from entries (custom messages, summaries) are new objects each build.
		let common = 0;
		while (
			common < kept.length &&
			common < shown.length &&
			(kept[common] === shown[common] || Bun.deepEquals(kept[common], shown[common]))
		)
			common++;
		// Past the shared history the fork may only add what draws nothing (a hidden context message).
		for (let i = common; i < kept.length; i++) {
			const message = kept[i]!;
			if (message.role !== "custom" || message.display) return false;
		}
		// The first dropped message that draws is where the cut goes.
		for (let i = common; i < shown.length; i++) {
			const message = shown[i]!;
			if (message.role !== "custom" || message.display) return this.#truncateAt(message, context);
		}
		return true;
	}

	/** Whether the shown transcript may be edited in place of a replay. */
	#editableInPlace(): boolean {
		const ctx = this.ctx;
		if (!ctx.initialChatRendered || ctx.focusedAgentId || ctx.viewSession.isStreaming) return false;
		// A fork before the divider can turn a temporary prompt into permanent history.
		// Replaying replaces the block map that would otherwise retire it on the next request.
		if (ctx.eventController?.hasTerminalPins()) return false;
		// In-flight blocks route future events; a rewind with any of them live takes the full replay.
		return ctx.pendingTools.size === 0;
	}

	/** Use the same live job evidence for a full replay, a parked view and an in-place rebuild. */
	transcriptContext(
		session: AgentViewSession = this.ctx.viewSession,
		keepInFlight = false,
		focus = false,
	): SessionContext {
		const compactionHistoryLimit = cfgInlineHistoryLimit.get(settings);
		const options = {
			collapseCompactedHistory: compactionHistoryLimit === undefined,
			includeLiveTranscript: true,
			compactionHistoryLimit,
			...(focus && { collectReplaySources: true }),
			...(keepInFlight && { keepInFlightToolCalls: true }),
		};
		if (!compactionHistoryLimit) return session.buildTranscriptSessionContext(options);
		const jobs = new Set(session.getAsyncJobSnapshot?.({ recentLimit: 0 })?.running.map(job => job.id));
		const updates = session.activeToolExecutionUpdates?.() ?? [];
		if (!jobs.size && !updates.some(event => asyncJobState(event.partialResult.details) === "running"))
			return session.buildTranscriptSessionContext(options);
		// Once a scan is needed, terminal frames still supersede older running snapshots.
		const frames = new Map(updates.map(event => [event.toolCallId, event]));
		const native = this.ctx.shell.native();
		return session.buildTranscriptSessionContext({
			...options,
			keepBackgroundResult: (message, recorded) => {
				// Accessing details rehydrates stowed results. Most tools can never own a live card.
				if (!canParkAsBackground(message.toolName, native)) return false;
				const { state, ids } = replayJob(message);
				const parked = state === "running";
				if (!parked && !(message.toolName === "task" && isSettledJobFrame(message.details))) return false;
				const live = liveJobFrame(message, ids, frames.get(message.toolCallId));
				if (asyncJobState(live?.details) === "running")
					return (parked && !recorded) || (message.toolName === "task" && ids.length > 0);
				if (isSettledJobFrame(live?.details)) return false;
				return parked && !recorded && ids.some(id => jobs.has(id));
			},
		});
	}

	/** Drop the blocks at/after `message`'s, leaving the transcript `context` draws. */
	#truncateAt(message: AgentMessage, context: SessionContext): boolean {
		const ctx = this.ctx;
		const cut = ctx.transcriptBlocks.get(message);
		if (!cut || !ctx.shell.transcript.blocks().includes(cut)) return false;
		if (!ctx.shell.transcript.truncate(cut, { replay: false })) return false;
		// Reseed the cache-invalidation baseline from the surviving transcript
		// (mirrors the replay path's billed-usage rule).
		let baseline: Usage | undefined;
		for (let i = context.messages.length - 1; i >= 0; i--) {
			const candidate = context.messages[i]!;
			if (candidate.role !== "assistant") continue;
			const usage = candidate.usage;
			if (usage.cacheRead + usage.cacheWrite + usage.input > 0) {
				baseline = usage;
				break;
			}
		}
		ctx.lastAssistantUsage = baseline;
		ctx.statusLine.refresh();
		ctx.updateEditorBorderColor();
		return true;
	}

	/** See {@link InteractiveModeContext.parkView}. */
	parkView(options?: { optimistic?: boolean }): void {
		const ctx = this.ctx;
		const session = ctx.session;
		if (this.#parking || this.#parked || (this.#shown !== session && this.#shown !== undefined)) return;
		if (this.#shown === undefined && !ctx.shell.transcript.shownBlocks().some(block => !block.head)) return;
		const key = viewKey(session);
		const irc = ctx.eventController.parkIrcExpiry();
		const view: ParkedView = { session, key, irc };
		this.#parking = view;
		if (options?.optimistic || irc || !ctx.initialChatRendered || this.#replaysInFlight > 0) return;
		const anchors = ctx.eventController.parkAnchors();
		if (!anchors) return;
		const pendingTools = new Map(ctx.pendingTools);
		for (const [id, tool] of pendingTools) if (anchors.transientBlocks.has(tool.block)) pendingTools.delete(id);
		view.cursor = {
			key,
			prefix: new TranscriptReplayPrefix(this.transcriptContext(session, session.isStreaming)),
			transcriptBlocks: ctx.transcriptBlocks,
			pendingTools,
			lastAssistantUsage: ctx.lastAssistantUsage,
			servedModelTracker: ctx.servedModelTracker,
			anchors,
		};
	}

	/** Restore the maps that route results to retained cards before drawing any new messages. */
	#restoreMaps(parked: ParkedCursor): void {
		const ctx = this.ctx;
		ctx.transcriptBlocks = parked.transcriptBlocks;
		ctx.pendingTools = parked.pendingTools;
		ctx.lastAssistantUsage = parked.lastAssistantUsage;
		ctx.servedModelTracker = parked.servedModelTracker;
		ctx.clearPendingExecRuns();
		ctx.updatePendingMessagesDisplay();
	}

	/** Uncover the parked prefix and staged suffix together, then restore their live routing. */
	#unpark(anchors: ParkedAnchors, options: RenderInitialMessagesOptions): void {
		const ctx = this.ctx;
		this.#parked = undefined;
		ctx.shell.transcript.unpark({ history: options.clearTerminalHistory === true, renew: options.renew === true });
		// An idle replay seals the calls no result will reach; background jobs' cards stay live.
		if (!ctx.viewSession.isStreaming) {
			const background = new Set(anchors.backgroundCallIds);
			for (const [toolCallId, pending] of ctx.pendingTools) {
				if (background.has(toolCallId)) continue;
				pending.seal();
				ctx.pendingTools.delete(toolCallId);
			}
		}
		ctx.eventController.restoreParkedAnchors(anchors);
		ctx.statusLine.refresh();
		ctx.updateEditorBorderColor();
		this.#shown = ctx.viewSession;
		this.#lastStatus = undefined;
	}

	/**
	 * Stage just the append to a parked projection, keeping the worker visible until commit. Entries added
	 * while a chunk yields extend the same stage. A branch switch, rewrite or changed projected prefix
	 * needs a full replay instead; never stitch a different history onto retained tool cards.
	 */
	async #catchUp(
		parked: ParkedCursor,
		context: SessionContext,
		key: ViewKey,
		buildContext: () => SessionContext,
		superseded: () => boolean,
	): Promise<{ context: SessionContext; anchors: ParkedAnchors } | undefined> {
		const ctx = this.ctx;
		const anchors = parked.anchors;
		const resume: ReplayContinuation = {
			from: parked.prefix.length,
			entriesFrom: parked.key.entries,
			end: context.messages.length,
			addedEntries: [],
			turnUsage: anchors.turnUsage,
			todo: anchors.todo,
			backgroundCallIds: new Set(anchors.backgroundCallIds),
			readArgs: anchors.readArgs,
			readAssistants: anchors.readAssistants,
		};
		ctx.shell.transcript.stage();
		for (let pass = 1; ; pass++) {
			const addedEntries = ctx.session.sessionManager.getEntriesView().slice(resume.entriesFrom, key.entries);
			resume.addedEntries = addedEntries;
			// A late step caption may annotate a usage row in the retained prefix rather than a new reply.
			const lateCaptions =
				cfgDisplayStepSummaries.get(ctx.settings) &&
				showsUsage(usageItems(ctx.settings), "request") &&
				addedEntries.some(entry => entry.type === "model_usage" && entry.purpose === STEP_SUMMARY_PURPOSE)
					? stepSummariesFromUsage(ctx.session.sessionManager.getBranchView(), addedEntries, text => text)
					: undefined;
			const untrackedJobs = new Set<string>();
			for (const entry of addedEntries) {
				const frame = jobResultOf(entry);
				if (frame && !resume.backgroundCallIds.has(frame.toolCallId)) untrackedJobs.add(frame.toolCallId);
			}
			for (let i = resume.from; i < context.messages.length; i++) {
				const message = context.messages[i]!;
				// Display can precede persistence. Never append a second copy of an already-drawn prompt or reply.
				if (ctx.transcriptBlocks.has(message)) return undefined;
				if (message.role === "assistant") lateCaptions?.delete(message.timestamp);
				if (message.role === "toolResult") untrackedJobs.delete(message.toolCallId);
			}
			// A viewport-only background card may have stopped following the job. Without its handle
			// the final frame belongs to an older row we cannot update in place.
			if (lateCaptions?.size || untrackedJobs.size) return undefined;
			const end = new TranscriptReplayPrefix(context);
			resume.end = end.length;
			await refreshAssistantMessageLinkTargets(ctx, assistantMessages(context, resume.from));
			if (superseded()) return undefined;
			await this.#renderChunks(this.#renderSessionContextSteps(context, {}, ctx, false, resume));
			if (superseded()) return undefined;
			const latest = viewKey(ctx.session);
			if (sameViewKey(key, latest)) break;
			// A rewind must win even on the last allowed pass. Events appended after the final
			// snapshot are delivered by the serialized focus subscription once the replay commits.
			const next = buildContext();
			if (!canExtendView(key, latest) || !end.matches(next)) return undefined;
			if (pass >= TRANSCRIPT_REPLAY_MAX_ATTEMPTS) break;
			resume.from = end.length;
			resume.entriesFrom = key.entries;
			context = next;
			key = latest;
		}
		return {
			context,
			anchors: {
				...anchors,
				todo: resume.todo,
				backgroundCallIds: [...resume.backgroundCallIds],
			},
		};
	}

	/** Invalidate main's cached view when rendering settings change or the mode is torn down. */
	discardParkedView(): void {
		this.#parking = undefined;
		if (!this.#parked) return;
		this.#parked = undefined;
		this.ctx.shell.transcript.dropParked();
	}

	/** A direct rebuild would splice the new transcript into the middle of an unfinished pass. */
	deferTranscriptRebuild(): boolean {
		if (!this.#replaysInFlight || this.ctx.initialChatRendered) return false;
		this.#rebuildRevision++;
		this.discardParkedView();
		return true;
	}

	/**
	 * Rebuild the transcript from the view session. Calls run one at a time; a call
	 * superseded by a newer one before or during its replay rolls back without
	 * committing or clearing terminal history, so only the latest request paints.
	 */
	renderInitialMessages(options: RenderInitialMessagesOptions = {}): Promise<void> {
		const generation = ++this.#replayGeneration;
		// Close the display gate at request time, not when the queued replay starts:
		// a display message persisted in between must reach the chat only through
		// the replay, never also live (issue #1955).
		if (this.#replaysInFlight++ === 0) this.#chatRenderedBeforeReplay = this.ctx.initialChatRendered;
		this.ctx.initialChatRendered = false;
		const run = this.#replayTail
			.then(() => this.#renderInitialMessages(options, generation))
			.catch((error: unknown) => {
				// A replay that throws before its rollback (building the transcript context)
				// must not leave live display closed until some later replay.
				if (generation === this.#replayGeneration) this.ctx.initialChatRendered = this.#chatRenderedBeforeReplay;
				throw error;
			})
			.finally(() => {
				this.#replaysInFlight--;
			});
		this.#replayTail = run.catch(() => {});
		return run;
	}

	async #renderInitialMessages(options: RenderInitialMessagesOptions, generation: number): Promise<void> {
		if (generation !== this.#replayGeneration) return;
		const ctx = this.ctx;
		const transcript = ctx.shell.transcript;
		const session = ctx.viewSession;
		const superseded = () => generation !== this.#replayGeneration || ctx.viewSession !== session;
		const initialRevision = this.#rebuildRevision;
		let revision = initialRevision;
		let limit = cfgInlineHistoryLimit.get(settings);
		const stale = () => revision !== this.#rebuildRevision || limit !== cfgInlineHistoryLimit.get(settings);
		// Collapsed replay keeps in-flight calls so pending tools remain routable during mid-turn rebuilds.
		const buildContext = (): SessionContext =>
			this.transcriptContext(ctx.viewSession, ctx.viewSession.isStreaming, options.focus);
		const parked = options.focus && this.#parked?.session === session ? this.#parked : undefined;
		let context = buildContext();

		// Build off-screen: incremental construction still yields to terminal input, while the
		// shown transcript keeps drawing until the replacement is ready to swap in.
		const previousTranscriptBlocks = ctx.transcriptBlocks;
		const previousPendingTools = ctx.pendingTools;
		const previousLastAssistantUsage = ctx.lastAssistantUsage;
		const previousServedModelTracker = ctx.servedModelTracker;
		const renderOptions = { updateFooter: true };
		let committed = false;
		let replayAttempts = 0;
		let resumed = false;
		try {
			if (parked?.cursor) {
				const cursor = parked.cursor;
				const key = viewKey(ctx.session);
				// A wake can change a settled card without appending a message. Rebuild
				// its routing instead of reusing a prefix with no live card or
				// applying an earlier completion from the appended journal entries.
				const revived = session
					.activeToolExecutionUpdates?.()
					.some(
						event =>
							event.toolName === "task" &&
							asyncJobState(event.partialResult.details) === "running" &&
							(!cursor.pendingTools.has(event.toolCallId) || cursor.key.entries !== key.entries),
					);
				if (!revived && canExtendView(cursor.key, key) && cursor.prefix.matches(context)) {
					this.#restoreMaps(cursor);
					resumed = !sameViewKey(cursor.key, key) || cursor.prefix.length !== context.messages.length;
					const ready = resumed
						? await this.#catchUp(cursor, context, key, buildContext, () => superseded() || stale())
						: { context, anchors: cursor.anchors };
					if (superseded()) return;
					if (ready && !stale()) {
						this.#unpark(ready.anchors, options);
						committed = true;
						options.onCommit?.(ready.context);
						return;
					}
					transcript.abort();
					context = buildContext();
				}
			}
			let irc: IrcExpiryReplay | undefined;
			let started = false;
			while (true) {
				revision = this.#rebuildRevision;
				limit = cfgInlineHistoryLimit.get(settings);
				const replayEntryCount = session.sessionManager.getEntriesView().length;
				// Resolve before replacing live block maps: streaming events may arrive during filesystem I/O.
				// Under continuous setting changes, finish one fresh pass synchronously with cached links.
				const atomic = replayAttempts >= TRANSCRIPT_REPLAY_MAX_ATTEMPTS;
				if (!atomic) {
					await refreshAssistantMessageLinkTargets(ctx, assistantMessages(context));
					if (superseded()) return;
					if (stale()) {
						replayAttempts++;
						context = buildContext();
						continue;
					}
				}
				// Only borrow within one session and presentation configuration. Branch edits still
				// match by actual display inputs, never by position in a possibly replaced transcript.
				if (
					parked &&
					this.#parked === parked &&
					parked.key.sessionId === ctx.session.sessionManager.getSessionId() &&
					parked.key.inlineHistoryLimit === limit
				) {
					parked.cursor = undefined;
					transcript.stageRepair();
				} else transcript.stage();
				ctx.transcriptBlocks = new WeakMap();
				ctx.pendingTools = new Map();
				if (!started) {
					started = true;
					// Drop deferred exec runs once, keeping the live message queue editable across retries.
					ctx.clearPendingExecRuns();
					ctx.updatePendingMessagesDisplay();
				}
				irc =
					parked?.irc && parked.key.sessionId === ctx.session.sessionManager.getSessionId()
						? parked.irc.beginReplay()
						: undefined;
				// Live events mutate the same maps; keep their replay atomic so a delta cannot land
				// halfway through rebuilding its pending tool block. A focus change queues the
				// view's events behind its rebuild, so its replay may yield to input.
				if (transcript.repairing || irc) {
					const steps = this.#renderSessionContextSteps(context, renderOptions, ctx, false, undefined, irc);
					if (atomic) renderInOneBatch(steps);
					else await this.#renderChunks(steps);
				} else if (atomic || (ctx.viewSession.isStreaming && !options.focus)) {
					ctx.renderSessionContext(context, renderOptions);
				} else {
					await ctx.renderSessionContextIncrementally(context, renderOptions);
				}
				if (superseded()) return;
				const currentEntryCount = session.sessionManager.getEntriesView().length;
				const invalidated = stale();
				if (atomic || (!invalidated && currentEntryCount === replayEntryCount)) break;
				replayAttempts++;
				if (!invalidated && replayAttempts >= TRANSCRIPT_REPLAY_MAX_ATTEMPTS) {
					// A source keeps persisting entries faster than a full replay pass
					// completes. Accept the transcript just replayed instead of
					// restarting forever (see TRANSCRIPT_REPLAY_MAX_ATTEMPTS).
					logger.warn("renderInitialMessages: transcript replay did not converge; accepting current replay", {
						attempts: replayAttempts,
						replayEntryCount,
						currentEntryCount,
					});
					break;
				}
				// Keep the original focus callback and display gate through the replacement pass.
				transcript.abort();
				context = buildContext();
			}

			const staleRendererRows = initialRevision !== this.#rebuildRevision && this.#chatRenderedBeforeReplay;
			// A focus change away from the view `parkView` took parks its blocks; any other replay
			// but a focus change between other sessions drops the parked view.
			const parking = options.focus && this.#parking?.session !== ctx.viewSession ? this.#parking : undefined;
			this.#parking = undefined;
			batch(() => {
				// Don't uncover a stale inline document until its replacement is ready to paint.
				if (transcript.repairing) this.#parked = undefined;
				else if (!parking && (!options.focus || this.#parked?.session === session)) this.discardParkedView();
				transcript.commit({
					preserve: options.preserveExistingChat === true,
					parkExcept: parking && (parking.cursor?.anchors.transientBlocks ?? NO_BLOCKS),
					history: options.clearTerminalHistory === true || staleRendererRows,
					renew: options.renew === true,
				});
				irc?.commit();
			});
			if (parking) this.#parked = parking;
			this.#shown = ctx.viewSession;
			this.#lastStatus = undefined;
			committed = true;
			options.onCommit?.(context);
		} finally {
			if (!committed) {
				transcript.abort();
				if (resumed && parked) parked.cursor = undefined;
				ctx.transcriptBlocks = previousTranscriptBlocks;
				ctx.pendingTools = previousPendingTools;
				ctx.lastAssistantUsage = previousLastAssistantUsage;
				ctx.servedModelTracker = previousServedModelTracker;
			}
			// A superseded replay leaves the gate closed for the newer one still queued.
			if (committed) this.#chatRenderedBeforeReplay = true;
			ctx.initialChatRendered = generation === this.#replayGeneration && this.#chatRenderedBeforeReplay;
		}
	}

	clearEditor(): void {
		this.ctx.composer.clearDraft({ recall: cfgComposerRecallClearedDrafts.get(this.ctx.settings) });
	}

	showError(errorMessage: string): void {
		this.#presentNotice(() => jsx(NoticeLine, { tone: "error", message: errorMessage }));
	}

	/**
	 * The line a provider declares for its models (`active-notice`), such as "Using your Acme Pro
	 * plan · Acme 2", once per model the viewed session switches to or first runs.
	 */
	showActiveModelNotice(): void {
		const session: NoticeSession = this.ctx.viewSession;
		// Focus replays an open run's agent_start while the outgoing transcript is still on screen.
		if (session !== (this.#shown ?? this.ctx.session)) return;
		const last = session[kActiveModelNotice];
		const model = session.model;
		const notice = model && providerActiveNotice(model.provider);
		if (!model || !notice) {
			if (last) session[kActiveModelNotice] = undefined;
			return;
		}
		const sessionId = session.sessionManager.getSessionId();
		if (last?.sessionId === sessionId && last.provider === model.provider && last.id === model.id) return;
		session[kActiveModelNotice] = { sessionId, provider: model.provider, id: model.id };
		const text = `${notice} · ${model.name}`;
		this.#presentNotice(() =>
			jsx(StatusBlock, {
				rows: [
					{
						parts: [{ text, color: "dim" }],
						native: { tone: "info", icon: logoIcon(model.provider), message: [{ t: text, s: "dim" }] },
					},
				],
			}),
		);
	}

	showWarning(warningMessage: string, options?: { hideWithToolActivity?: boolean }): void {
		const line = () => jsx(NoticeLine, { tone: "warning", message: warningMessage });
		this.#presentNotice(
			options?.hideWithToolActivity
				? () => jsx(ToolActivity, { visible: () => this.ctx.toolActivity !== "hidden", children: line() })
				: line,
		);
	}

	showNewVersionNotification(newVersion: string): void {
		this.ctx.present(() => jsx(UpdateNotice, { version: newVersion }));
	}

	/** Feed the queued-message band: the session's steering and follow-ups, plus the compaction queue. */
	updatePendingMessagesDisplay(): void {
		const queued: QueueSnapshot = this.ctx.viewSession.getQueuedMessages();
		const steering = queued.richText?.steering ?? queued.steering.map(text => legacyTextToRichText(text));
		const followUp = queued.richText?.followUp ?? queued.followUp.map(text => legacyTextToRichText(text));
		let steeringMessages: RichText[] | undefined;
		let followUpMessages: RichText[] | undefined;
		if (!this.ctx.focusedAgentId) {
			if (this.ctx.yieldCompaction) followUpMessages = [...followUp, this.ctx.yieldCompaction.text];
			for (const entry of this.ctx.compactionQueuedMessages) {
				const richText = entry.richText ?? entry.text;
				if (entry.mode === "steer") (steeringMessages ??= [...steering]).push(richText);
				else (followUpMessages ??= [...followUp]).push(richText);
			}
		}
		const queue = this.ctx.hud.queue;
		queue.dequeueKey.set(this.ctx.keybindings.keysFor("app.message.dequeue")[0] ?? "alt+up");
		queue.onEdit = () => this.ctx.handleDequeue();
		const groups: QueuedMessageGroup[] = [
			{ kind: "steering", messages: steeringMessages ?? steering },
			{ kind: "follow-up", messages: followUpMessages ?? followUp },
		];
		queue.groups.set(groups.filter(group => group.messages.length > 0));
	}

	queueCompactionMessage(
		text: string,
		mode: "steer" | "followUp",
		images?: ImageContent[],
		options?: { preserveDraft?: boolean; richText?: readonly RichTextPart[] },
	): void {
		const queuedImages = images?.length ? images : undefined;
		const richText = options?.richText;
		this.ctx.compactionQueuedMessages.push({
			text: richText === undefined ? text : richTextToPlainCopy(richText),
			mode,
			images: queuedImages,
			...(richText === undefined ? {} : { richText }),
		});
		this.ctx.composer.addToHistory(text, richText);
		if (!options?.preserveDraft) this.ctx.composer.clearDraft({ recall: false });
		this.ctx.updatePendingMessagesDisplay();
		this.ctx.showStatus(
			queuedImages ? "Queued message with image for after compaction" : "Queued message for after compaction",
		);
	}

	/**
	 * Park the loop when drain dispatch consumes the armed body locally (void
	 * custom command) instead of starting a turn. The drain otherwise discards
	 * prompt()'s result, and the next idle tick would resubmit a local action.
	 */
	#parkLoopOnLocalConsume(text: string, forwarded: boolean): void {
		if (!forwarded && this.ctx.loopPrompt === text) this.ctx.pauseLoop();
	}

	/** Deliver one compaction-queued message; `onQueued` receives what it pushes onto the session queues. */
	async #deliverQueuedMessage(
		message: CompactionQueuedMessage,
		onQueued: (queued: readonly AgentMessage[]) => void,
	): Promise<void> {
		const text = message.richText ? richTextToLlmText(message.richText) : message.text;
		const builtin = await executeBuiltinSlashCommand(text, {
			ctx: this.ctx,
			input: message.images || message.richText ? { images: message.images, richText: message.richText } : undefined,
			draftDetached: true,
		});
		if (builtin === true) {
			this.#parkLoopOnLocalConsume(message.text, false);
			return;
		}
		if (typeof builtin === "string") {
			const forwarded = await this.ctx.session.prompt(builtin, {
				streamingBehavior: message.mode,
				images: message.images,
				richText: text.endsWith(builtin)
					? stripDraftPrefix(message.richText, text.length - builtin.length)
					: undefined,
				onPromptQueued: onQueued,
			});
			this.#parkLoopOnLocalConsume(message.text, forwarded);
			return;
		}
		if (
			await invokeSkillCommandFromText(this.ctx, text, message.mode, {
				propagateErrors: true,
				queueOnly: true,
				images: message.images,
				richText: message.richText,
				onPromptQueued: onQueued,
			})
		) {
			return;
		}
		if (this.ctx.isKnownSlashCommand(text)) {
			// No `streamingBehavior`: this prompt never queues (a busy session rejects it).
			const forwarded = await this.ctx.session.prompt(text, { richText: message.richText, images: message.images });
			this.#parkLoopOnLocalConsume(message.text, forwarded);
			return;
		}
		const options = { onPromptQueued: onQueued, richText: message.richText };
		await this.ctx.withLocalSubmission(
			message.text,
			() =>
				message.mode === "followUp"
					? this.ctx.session.followUp(message.text, message.images, options)
					: this.ctx.session.steer(message.text, message.images, options),
			{ imageCount: message.images?.length ?? 0, richText: message.richText },
		);
	}

	isKnownSlashCommand(text: string): boolean {
		if (!text.startsWith("/")) return false;
		const parsed = parseSlashCommand(text);
		const builtin = parsed && lookupBuiltinSlashCommand(parsed.name);
		if (builtin && (builtin.allowArgs || !parsed.args)) return true;
		const spaceIndex = text.indexOf(" ");
		const commandName = spaceIndex === -1 ? text.slice(1) : text.slice(1, spaceIndex);
		if (!commandName) return false;

		if (this.ctx.session.extensionRunner?.getCommand(commandName)) {
			return true;
		}

		for (const command of this.ctx.session.customCommands) {
			if (command.command.name === commandName) {
				return true;
			}
		}

		return this.ctx.fileSlashCommands.has(commandName);
	}

	async flushCompactionQueue(options?: { willRetry?: boolean }): Promise<void> {
		// Follow-ups queued behind a yield compaction wait for it, not for a pass that lands first.
		if (this.ctx.yieldCompaction) return;
		const origin = this.ctx.compactionQueueOrigin;
		this.ctx.compactionQueueOrigin = undefined;
		if (this.ctx.compactionQueuedMessages.length === 0) return;
		// Held behind the queued compaction that just ran: a switch or tree move while it summarized
		// means they belong to a conversation that is no longer live, so they go back to the editor.
		if (origin && !continuesConversation(this.ctx.sessionManager, origin)) {
			this.ctx.restoreCompactionQueueToEditor();
			return;
		}

		const queuedMessages = [...(this.ctx.compactionQueuedMessages as CompactionQueuedMessage[])];
		this.ctx.compactionQueuedMessages = [] as CompactionQueuedMessage[];
		this.ctx.updatePendingMessagesDisplay();
		// On failure the batch goes back to the compaction queue, so the messages this flush pushed
		// onto the session queues must leave them. Only those: what other sources queue (an
		// extension's message, input sent through other paths), before, during or after the flush,
		// stays queued.
		const deliveredByFlush: AgentMessage[] = [];
		const onDelivered = (queued: readonly AgentMessage[]) => {
			deliveredByFlush.push(...queued);
		};
		let restored = false;
		// The fire-and-forget first prompt belongs to the session once admitted (queued, or its turn
		// started): a restore then leaves it out of the batch, and keeps its queued messages, instead
		// of sending it again on the next flush — unless the prompt itself fails.
		let firstPrompt: CompactionQueuedMessage | undefined;
		/** Set once the first prompt is admitted: the messages it queued, or none if its turn started. */
		let firstAdmitted: readonly AgentMessage[] | undefined;
		let firstQueued: readonly AgentMessage[] = [];
		let firstFailed = false;
		let firstLeftOut = false;

		const reportFailure = (count: number, error: unknown) => {
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.showError(
				`Failed to send queued message${count > 1 ? "s" : ""}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		};

		const restoreQueue = (error: unknown) => {
			// A `rest` delivery and the fire-and-forget first prompt can both fail; restore once.
			if (restored) return;
			restored = true;
			firstLeftOut = firstAdmitted !== undefined && !firstFailed;
			this.ctx.session.dropQueuedMessages(firstLeftOut ? deliveredByFlush : [...deliveredByFlush, ...firstQueued]);
			const batch = firstLeftOut ? queuedMessages.filter(message => message !== firstPrompt) : queuedMessages;
			this.ctx.compactionQueuedMessages = batch;
			reportFailure(batch.length, error);
		};

		try {
			if (options?.willRetry) {
				for (const message of queuedMessages) {
					await this.#deliverQueuedMessage(message, onDelivered);
				}
				this.ctx.updatePendingMessagesDisplay();
				return;
			}

			let firstPromptIndex = -1;
			for (let i = 0; i < queuedMessages.length; i++) {
				const message = queuedMessages[i];
				if (!this.ctx.isKnownSlashCommand(message.richText ? richTextToLlmText(message.richText) : message.text)) {
					firstPromptIndex = i;
					break;
				}
			}
			if (firstPromptIndex === -1) {
				for (const message of queuedMessages) {
					await this.#deliverQueuedMessage(message, onDelivered);
				}
				return;
			}

			const preCommands = queuedMessages.slice(0, firstPromptIndex);
			const first = queuedMessages[firstPromptIndex];
			firstPrompt = first;
			const rest = queuedMessages.slice(firstPromptIndex + 1);

			for (const message of preCommands) {
				// preCommands are all slash commands; #deliverQueuedMessage handles
				// that branch (no local-submission marking needed since slash
				// commands don't generate a matching user message_start).
				await this.#deliverQueuedMessage(message, onDelivered);
			}

			const onFirstQueued = (queued: readonly AgentMessage[]) => {
				firstQueued = queued;
			};
			const onFirstAdmitted = () => {
				firstAdmitted = firstQueued;
				// Admitted after the batch was already restored with it: the session must not send
				// it as well. Take a queued prompt back out (the batch keeps it); a prompt whose turn
				// already started leaves the batch instead.
				if (!restored || firstLeftOut) return;
				if (firstAdmitted.length > 0) {
					this.ctx.session.dropQueuedMessages(firstAdmitted);
				} else {
					firstLeftOut = true;
					this.ctx.compactionQueuedMessages = this.ctx.compactionQueuedMessages.filter(m => m !== first);
					this.ctx.updatePendingMessagesDisplay();
				}
			};
			/** Put the first prompt back into the batch, after the slash commands that preceded it. */
			const putFirstBack = () => {
				firstLeftOut = false;
				const current = this.ctx.compactionQueuedMessages;
				let at = 0;
				for (let i = 0; i < current.length; i++) if (preCommands.includes(current[i])) at = i + 1;
				this.ctx.compactionQueuedMessages = [...current.slice(0, at), first, ...current.slice(at)];
			};
			const onFirstFailed = (error: unknown) => {
				firstFailed = true;
				if (!firstLeftOut) {
					restoreQueue(error);
					return;
				}
				// A restore left the admitted first prompt out of the batch, but it failed after all.
				putFirstBack();
				reportFailure(1, error);
			};
			// A skill prompt the session dropped before sending it (usage preflight, cost cap, an
			// interrupt) resolves `false` even after admission, and nothing hands a custom prompt
			// back to the editor: the session does not own it after all, so a restore keeps it in
			// the batch, or puts it back if one already left it out.
			const onFirstDropped = () => {
				firstAdmitted = undefined;
				if (!firstLeftOut) return;
				putFirstBack();
				this.ctx.updatePendingMessagesDisplay();
			};

			// First prompt is fire-and-forget — its rejection is funneled through
			// `onFirstFailed` rather than rethrown. Plain prompts use primitive
			// recordLocalSubmission and dispose manually in the catch. Skill prompts
			// are rebuilt as user-attributed custom messages so queued `/skill:` text
			// is not sent as a literal prompt after compaction.
			if (isKnownSkillCommand(this.ctx, first.text, first.richText)) {
				const built = await buildSkillCommandPrompt(
					this.ctx,
					first.text,
					first.mode,
					first.images,
					undefined,
					first.richText,
				);
				if (built) {
					this.ctx.session
						.promptCustomMessage(built.message, {
							...built.options,
							onPromptQueued: onFirstQueued,
							onPromptAdmitted: onFirstAdmitted,
						})
						.then(sent => {
							if (sent === false) onFirstDropped();
						}, onFirstFailed);
				}
			} else {
				const disposeFirstPrompt = this.ctx.recordLocalSubmission(
					first.text,
					first.images?.length ?? 0,
					first.richText,
				);
				this.ctx.session
					.prompt(first.text, {
						streamingBehavior: first.mode === "followUp" ? "followUp" : "steer",
						images: first.images,
						richText: first.richText,
						onPromptQueued: onFirstQueued,
						onPromptAdmitted: onFirstAdmitted,
					})
					.catch((error: unknown) => {
						disposeFirstPrompt();
						onFirstFailed(error);
					});
			}

			for (const message of rest) {
				await this.#deliverQueuedMessage(message, onDelivered);
				// The first prompt failed while the rest was still being delivered: the whole batch is
				// back in the compaction queue, so take back what was delivered since and stop.
				if (restored) {
					this.ctx.session.dropQueuedMessages(deliveredByFlush);
					return;
				}
			}
			this.ctx.updatePendingMessagesDisplay();
			// The dispatch above bypasses `getUserInput`, so nothing would schedule
			// the next loop iteration for a prompt queued during compaction.
			if (this.ctx.loopModeEnabled) this.ctx.armLoopAutoSubmit();
		} catch (error) {
			restoreQueue(error);
		}
	}

	findLastAssistantMessage(): AssistantMessage | undefined {
		for (let i = this.ctx.viewSession.messages.length - 1; i >= 0; i--) {
			const message = this.ctx.viewSession.messages[i];
			if (message?.role === "assistant") {
				return message as AssistantMessage;
			}
		}
		return undefined;
	}

	extractAssistantText(message: AssistantMessage): string {
		return extractVisibleAssistantText(message);
	}
}
