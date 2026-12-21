/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The live transcript blocks the interactive mode presents: assistant
 * replies, tool calls (cards, read groups) and user `!`/`$`
 * runs, each wired to the view's reactive display flags and to the extension
 * transcript presenters, plus a registry of what each block shows.
 *
 * Settle rules: a reply settles when its view is finalized; a card on its
 * final result (a parked background card keeps taking frames: natively they
 * repaint, a terminal retires it as it was) unless the result gives way to the
 * next call (a `wait` poll whose jobs still run), which the event controller
 * seals; a read group only when sealed; a run once it completes. A live block
 * holds every block after it out of terminal scrollback, so a `todo` snapshot
 * settles too, though a later update may still replace it; a live one that
 * completed tasks stays live while their strike plays.
 */
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import {
	type Accessor,
	batch,
	computed,
	effect,
	getOwner,
	type Host,
	type JSXNode,
	nativeRendering,
	onCleanup,
	Owner,
	runWithOwner,
	type Signal,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { formatCount, isRecord } from "@oh-my-pi/pi-utils";
import type { TspText } from "@oh-my-pi/pi-wire";
import type {
	TranscriptBlock as PresentedTranscriptBlock,
	TranscriptEvent,
	TranscriptPresentation,
	TranscriptPresenter as PresenterFn,
} from "../../extensibility/extensions/render-types";
import { buildWireReferenceResolver, type WireReferenceResolver } from "../../atoms";
import { type AgentViewSession, isLocalAgentSession } from "../../session/agent-session-handle";
import type { RequestTrace } from "../../session/request-trace";
import type { BashExecutionMessage, PythonExecutionMessage } from "../../session/transcript/messages";
import type { ToolActivityMode } from "../settings";
import { canonicalizeMessage } from "../../session/transcript/thinking-display";
import { messageBlock, readTranscriptPresentation } from "../../session/transcript/transcript-presentation";
import { capturePage } from "../../tools/browser/page-shot";
import { type SpotlightDetails, spotlightDetails } from "../../tools/details/spotlight";
import { TODO_STRIKE_FRAME_MS, TODO_STRIKE_TOTAL_FRAMES } from "../../tools/details/todo";
import { isOpenWaitDetails } from "../../tools/details/wait";
import { presentShellInspector } from "../../ui/apps/shell-visualizer";
import "../../ui/tools";
// The terminal looks of what the presenter mounts (tool presenters register their own).
import "../../ui/styles/messages";
import "../../ui/styles/tools";
import "../../ui/styles/transcript/exec-run";
import "../../ui/styles/transcript/fold-group";
import "../../ui/styles/transcript/read-group";
import { defaultPresenter } from "../../ui/tools/default";
import { toolEditMode } from "../../ui/tools/edit";
import { legacyPresenter, type LegacyToolRenderer } from "../../ui/tools/legacy";
import { toolPresenter } from "../../ui/tools/registry";
import type { ToolCommandMounted } from "../../ui/tools/tool-command";
import type { BlockOptions, Shell, TranscriptBlock, ViewList } from "../../ui/shell";
import { holdSettle, mountNode } from "../../ui/shell";
import { type ExecRun, ExecRunBlock } from "../../ui/transcript/exec-run";
import type { FleetView } from "../../ui/fleet/types";
import { type CardExpansion, cardExpansion } from "../../ui/transcript/expansion";
import { foldGroupBlock, type FoldGroupHandle, type FoldMember, workedFor } from "../../ui/transcript/fold-group";
import { olderBlocks } from "./collapse-older";
import { PresentedBlock, presentedMode } from "../../ui/transcript/figures/presented-block";
import { SpotlightNotice } from "../../ui/transcript/figures/spotlight";
import type { FigureCell } from "../../ui/transcript/figures/svg";
import {
	AssistantMessageBlock,
	type AssistantMessageModel,
	thinkingTail,
	type ToolResultMedia,
} from "../../ui/transcript/messages/assistant-message";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import type { CacheInvalidation } from "../../session/transcript/cache-invalidation-marker";
import type { ServedModelMismatch } from "../../session/transcript/served-model-marker";
import type { TurnUsageSummary } from "../view-model/overlays/usage-row";
import { providerDisplayData } from "../../ui/transcript/provider-text";
import { ThinkingRateMeter } from "../../session/transcript/thinking-speed";
import { ReadGroup, ReadGroupBlock, type ReadPresenter } from "../../ui/transcript/read-group";
import {
	sameToolResult,
	ToolBlock,
	ToolCall,
	type ToolCallResult,
	type ToolPresentation,
} from "../../ui/transcript/tool-block";
import { fileChangeCalls } from "../../session/transcript/file-change-calls";
import { TodoReminder, TtsrNotice } from "../../ui/transcript/messages/notices";
import { type MessageFace, type MessageFaceEnv, type MessageFaceOptions, messageFace } from "./messages";
import {
	ircRecipient,
	type ToolRunKind,
	type ToolRunLink,
	toolRunCallSucceeded,
	toolRunKind,
	toolRunRange,
	toolRunRowAbove,
	toolRunTitle,
} from "./tool-runs";
import type {
	AssistantView,
	ExecRunPresentation,
	PendingTool,
	PresentAssistantOptions,
	ToolCallSpec,
	TranscriptEntry,
} from "../types";
import type { UsageItem } from "../view-model/overlays/usage-row";

/** The view's display flags, as signals every block reads. */
export interface DisplayFlags {
	readonly toolOutputExpanded: Signal<boolean>;
	/** `display.toolActivity`. */
	readonly toolActivity: Signal<ToolActivityMode>;
	/** Thinking hidden (the effective state: the setting, or thinking off with nothing to reveal). */
	readonly hideThinking: Signal<boolean>;
	readonly proseOnlyThinking: Signal<boolean>;
	readonly expandThinkingBlocks: Signal<boolean>;
	/** `terminal.showImages`. */
	readonly showImages: Signal<boolean>;
	/** `tui.renderSvg`. */
	readonly renderSvg: Signal<boolean>;
	/** `tui.renderEmbeds`. */
	readonly renderEmbeds: Signal<boolean>;
	/** Cell size when the terminal supports inline pictures. */
	readonly figureCell: Signal<FigureCell | undefined>;
	/** Rows a reply's figure may take (a share of the terminal's); undefined: as tall as it draws. */
	readonly figureRows: Signal<number | undefined>;
	/** Tables get charts (the main session's do, a focused subagent's do not). */
	readonly tableCharts: Accessor<boolean>;
	/** The view shows a focused subagent's session, whose first prompt is its assignment. */
	readonly subagentView: Accessor<boolean>;
	/** Show bash commands through the shell engine's presentation (`display.shellVisualization`). */
	readonly shellVisualization: Signal<boolean>;
	/** `mcp.renderMarkdownResults`. */
	readonly mcpMarkdown: Signal<boolean>;
	/** `read.toolResultPreview`. */
	readonly readPreview: Signal<boolean>;
	/** `display.autoCollapseToolActivity`: a new prompt tucks the activity above it (see {@link TranscriptPresenter.collapseOlder}). */
	readonly autoCollapseOlder: Signal<boolean>;
	/** The usage facts replies show (`display.usage.*`). */
	readonly usageItems: Signal<ReadonlySet<UsageItem>>;
	/**
	 * `display.autoCollapseKeepTurns`: under the automatic rule, how many recent turns keep rows
	 * of their own; the settled turns above them fold into one `Worked for 4m 05s · N turns` row (0: never).
	 */
	readonly autoCollapseKeepTurns: Signal<number>;
	/** Wait (ms) before a reply's connection line shows (`display.requestStatusDelaySeconds`). */
	readonly requestDelayMs: Signal<number>;
}

/** What the presenter needs from the interactive mode. */
export interface PresenterHost {
	/**
	 * Where blocks mount (`transcript`), the host whose scrollback a changed presentation replays
	 * (none: no scrollback), and where a block opens a page of its own (a bash card's inspector).
	 */
	readonly shell: Pick<Shell, "transcript" | "host" | "overlays" | "size">;
	readonly viewSession: AgentViewSession;
	/** Current view's local obfuscator, when available. Not needed to mask unknown placeholders. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
	readonly display: DisplayFlags;
	/** The `pendingShell` slot's runs. */
	readonly pendingShellRuns: ViewList;
	/** Destinations of the viewed session's resolved prose links. */
	linkTargets(): ReadonlyMap<string, string>;
	/** Open the Spotlight sheet of a shaped tool result (its notice's action); `reduced` is the text the model saw. */
	openSpotlight?(spotlight: SpotlightDetails, reduced: string): void;
	/** A reply's transcript action (`retry`, `copy-answer`, …). */
	onAssistantAction?(act: string, message: AssistantMessage | undefined, copyText?: string): void;
	/** The session's fleet: task rows unfold as threads, prose references to its items become chips. */
	readonly fleet?: FleetView;
	/** What message faces read (prompts, custom messages, summaries). */
	readonly messages: MessageFaceEnv;
}

const kToolMatch = Symbol("omp.toolMatch");
const kToolStrike = Symbol("omp.toolStrike");

const kEntry = Symbol("omp.transcriptEntry");
const kTuck = Symbol("omp.transcriptTuck");
const kSpan = Symbol("omp.transcriptSpan");
const kMessageFace = Symbol("omp.messageFace");
const kAssistantReaction = Symbol("omp.assistantReaction");
const kExecRun = Symbol("omp.execRun");

/** A block tagged with what it shows. */
interface EntryTagged extends TranscriptBlock {
	[kEntry]?: TranscriptEntry;
	/** Tucks the block for collapse-older; returns whether its display changed (see {@link TranscriptPresenter.collapseOlder}). */
	[kTuck]?: (force: boolean) => boolean;
	/** Mount and settle wall times of what the block shows; a fold group's span time measures over them. */
	[kSpan]?: { readonly mountedAt: number; readonly settledAt?: number };
	[kToolMatch]?: {
		readonly kind: "tool" | "file-change";
		readonly pending: PendingTool;
		matches(spec: ToolCallSpec, builtIn: boolean): boolean;
	};
	[kToolStrike]?: Accessor<boolean>;
	[kMessageFace]?: MessageFace;
	[kAssistantReaction]?: { target: PromptReaction; emoji: string | undefined };
	[kExecRun]?: PendingRun;
}

function messageKey(message: AgentMessage): string {
	return `message:${message.role}:${message.timestamp}`;
}

function assistantKey(message: AssistantMessage, offset: number | undefined): string {
	return `assistant:${message.timestamp}:${offset ?? 0}`;
}

/** A prompt keeps its last reaction until a complete staged replay establishes its new one. */
interface PromptReaction {
	readonly signal: Signal<string | undefined>;
	consumed: boolean;
}

/** A folded-turns row (`Worked for 4m 05s · N turns`): its group and the settled turns it stands for. */
interface EarlierRow {
	readonly group: FoldGroupHandle;
	readonly turns: number;
	/** The turns' summed work time (each turn's first start to its last settle); undefined when none is timed. */
	readonly workedMs: number | undefined;
}

/** A tool run's row: its group, the run's kind, and the calls the row stows. */
interface ToolRunRow {
	readonly group: FoldGroupHandle;
	readonly kind: ToolRunKind;
	/** The calls' kind label (`Wait`, `Write`), for a span row's breakdown. */
	readonly label: string;
	readonly calls: number;
}

/** A deferred run and the block that shows it until the turn ends. */
interface PendingRun {
	readonly run: ExecRun;
	readonly message: Signal<BashExecutionMessage | PythonExecutionMessage>;
	/** Present for live runs only. A record replaces this provisional message. */
	readonly provisional?: BashExecutionMessage | PythonExecutionMessage;
	/** Immutable record that materialized the run's rows, if history restored it. */
	readonly restoredFrom?: BashExecutionMessage | PythonExecutionMessage;
}

/** See the module docs. */
export class TranscriptPresenter {
	readonly #host: PresenterHost;
	readonly #presenters = signal<readonly PresenterFn[]>([]);
	/** Bumped to ask the presenters again. */
	readonly #presentationRevision = signal(0);
	/** Bumped when the extensions' assistant renderers change. */
	readonly #rendererRevision = signal(0);
	/** Per presented id: bumped when a refresh names it (see {@link refreshPresentation}). */
	readonly #idRevisions = new Map<string, Signal<number>>();
	/** A history replay asked for and not yet drawn (one per frame however many retired blocks changed). */
	#replayOwed = false;
	/** The host whose frames clear {@link #replayOwed}, and how to stop watching them. */
	#frameWatch: { readonly host: Host; readonly unwatch: () => void } | undefined;
	/** The fold groups standing in the transcript, in formation order. */
	readonly #foldGroups: FoldGroupHandle[] = [];
	/** The folded-turns rows among {@link #foldGroups}, by row block. */
	readonly #earlier = new Map<TranscriptBlock, EarlierRow>();
	/** The tool-run rows among {@link #foldGroups} (`Waited for 19m 00s`, `Sent 4 messages`), by row block. */
	readonly #toolRuns = new Map<TranscriptBlock, ToolRunRow>();
	#pendingRuns: PendingRun[] = [];
	/** The last prompt drawn with no reply after it yet: the next reply's opening emoji reacts on it. */
	#pendingReaction: { block: TranscriptBlock; index: number; target: PromptReaction } | undefined;
	#wireRefsCache:
		| {
				messages: readonly AgentMessage[];
				messageCount: number;
				mentionCount: number;
				resolver: WireReferenceResolver;
		  }
		| undefined;

	#wireRefs = (): WireReferenceResolver => {
		const session = this.#host.viewSession;
		const messages = session.messages;
		const mentions = isLocalAgentSession(session) ? session.modelMentions : [];
		const cached = this.#wireRefsCache;
		if (
			cached &&
			cached.messages === messages &&
			cached.messageCount === messages.length &&
			cached.mentionCount === mentions.length
		) {
			return cached.resolver;
		}
		const resolver = buildWireReferenceResolver(messages, mentions);
		this.#wireRefsCache = {
			messages,
			messageCount: messages.length,
			mentionCount: mentions.length,
			resolver,
		};
		return resolver;
	};

	constructor(host: PresenterHost) {
		this.#host = host;
		// Anything about to drop a group row (a rebuild, a rewind, a session clear) first hands
		// its folded members back to the list, so they drop or stay with the transcript instead
		// of leaking; the group ends either way. A block about to go (a displaced todo or wait
		// card, even stowed, or a span row its last member's removal ends inside a folded-turns row)
		// leaves any group stowing it, so the removal disposes it.
		host.shell.transcript.setDropHandler(block => {
			const group = this.#foldGroups.find(candidate => candidate.block === block);
			if (group) this.#dissolveGroup(group);
			for (const candidate of this.#foldGroups.slice()) if (candidate.release(block)) break;
		});
	}

	readonly #obfuscator = (): SecretObfuscator | undefined => {
		const host = this.#host;
		if (host.obfuscator) return host.obfuscator();
		const session = host.viewSession;
		return isLocalAgentSession(session) ? session.obfuscator : undefined;
	};

	/** Install the extension transcript presenters; true when the set changed. */
	setPresenters(presenters: readonly PresenterFn[]): boolean {
		const current = this.#presenters.peek();
		if (current.length === presenters.length && current.every((presenter, i) => presenter === presenters[i]))
			return false;
		this.#presenters.set(presenters);
		return true;
	}

	/**
	 * Hand every reply the extensions' current text and thinking renderers (a suspension, a resume or
	 * the `extensionRenderers.assistantText` toggle changed them); live replies redraw.
	 */
	refreshRenderers(): void {
		this.#rendererRevision.set(this.#rendererRevision.peek() + 1);
	}

	/**
	 * Ask the presenters again for the blocks `ids` names, every block without `ids`. A changed block
	 * on screen repaints; one with rows in scrollback replays history (once per frame).
	 */
	refreshPresentation(ids?: Iterable<string>): void {
		if (!ids) {
			this.#presentationRevision.set(this.#presentationRevision.peek() + 1);
			return;
		}
		batch(() => {
			for (const id of ids) {
				const revision = this.#idRevisions.get(id);
				revision?.set(revision.peek() + 1);
			}
		});
	}

	#revisionOf(id: string): number {
		let revision = this.#idRevisions.get(id);
		if (!revision) {
			revision = signal(0);
			this.#idRevisions.set(id, revision);
		}
		return revision();
	}

	/**
	 * Watch `presentation` for the life of the current owner (a block's mount): when its answer changes
	 * while `block` has rows in scrollback, history replays (coalesced to one per frame).
	 */
	#watchPresentation(block: () => TranscriptBlock | undefined, presentation: Accessor<unknown>): void {
		let last: string | undefined;
		effect(() => {
			const key = JSON.stringify(presentation() ?? null);
			if (last !== undefined && key !== last) {
				const shown = untrack(block);
				if (shown && untrack(() => this.#host.shell.transcript.retired(shown))) this.#oweReplay();
			}
			last = key;
		});
	}

	/** Replay history before the next frame, once however many changes ask for it before then. */
	#oweReplay(): void {
		if (this.#replayOwed) return;
		const host = this.#host.shell.host;
		if (!host) return;
		if (this.#frameWatch?.host !== host) {
			this.#frameWatch?.unwatch();
			this.#frameWatch = {
				host,
				unwatch: host.onFrame(() => {
					this.#replayOwed = false;
				}),
			};
		}
		this.#replayOwed = true;
		host.replayHistory();
	}

	/** The presenters' answer for `block` (the first other than `undefined`); `undefined` draws it in full. */
	presentationOf(block: Parameters<PresenterFn>[0]): TranscriptPresentation {
		this.#presentationRevision();
		this.#revisionOf(block.id);
		for (const presenter of this.#presenters()) {
			let answer: TranscriptPresentation | null;
			try {
				answer = readTranscriptPresentation(presenter(block));
			} catch {
				continue;
			}
			if (answer === null) return "full";
			if (answer !== undefined) return answer;
		}
		return undefined;
	}

	/** What `block` shows, undefined for static blocks. */
	transcriptEntry(block: TranscriptBlock): TranscriptEntry | undefined {
		return (block as EntryTagged)[kEntry];
	}

	/** Record what a block the mode mounted itself shows. */
	register(block: TranscriptBlock, entry: TranscriptEntry): void {
		(block as EntryTagged)[kEntry] = entry;
	}

	/** How collapse-older tucks `block` (a block without one is left as it is). */
	#tuckable(block: TranscriptBlock, tuck: (force: boolean) => boolean): void {
		(block as EntryTagged)[kTuck] = tuck;
	}

	/**
	 * Collapse older activity: every settled tool card, read group, `!`/`$` run, collapsible notice
	 * and reply thinking above the most recent prompt folds into its compact form, and each
	 * inter-prompt span that holds folded activity collapses into one fold-group row in the terminal
	 * (Tern's native surface keeps the blocks and folds them in its own work fold; the prompt
	 * rows, assistant replies and the turn under the latest prompt stay as they are, and nothing
	 * still running hides). `force` (the user's action) also folds blocks the user opened and
	 * groups the user expanded; without it (`display.autoCollapseToolActivity`, run on each new
	 * prompt over the turn that just became older) an opened block or group stays open, and a span
	 * where nothing folded forms no group. Ctrl+O opens everything, groups and tucked blocks
	 * included. Blocks with rows in terminal scrollback rebuild it once. Returns how many display
	 * units changed (folded blocks plus group rows).
	 */
	collapseOlder(force: boolean, options?: { readonly lastTurnOnly?: boolean }): number {
		const transcript = this.#host.shell.transcript;
		const isPrompt = (block: TranscriptBlock): boolean => {
			const entry = this.transcriptEntry(block);
			return entry?.kind === "message" && isUserPrompt(entry.message);
		};
		const older = olderBlocks(transcript.blocks(), isPrompt, options);
		const changed = new Set<TranscriptBlock>();
		transcript.redraw(older, block => {
			const moved = untrack(() => (block as EntryTagged)[kTuck]?.(force) ?? false);
			if (moved) changed.add(block);
			return moved;
		});
		// The user's collapse action also closes groups they expanded; the automatic rule
		// leaves an expanded group open like an opened card. Tool runs close first, so their
		// rows ride into the span's group like the calls they stand for. Only groups above
		// the latest prompt close: the turn under it stays as the user left it.
		const olderSet = new Set<TranscriptBlock>(older);
		let refolded = 0;
		// Copies: a group whose members all dropped while open dissolves in refold, which
		// unregisters it mid-pass.
		if (force)
			for (const group of this.#foldGroups.slice())
				if (olderSet.has(group.block) && this.#toolRuns.has(group.block)) refolded += this.#refold(group);
		// Display units folded: the groups' members and rows, plus anything the tuck pass
		// folded that no group stowed (a reply's thinking in a span with no tool activity).
		const grouped = this.#foldsRuns() ? this.#groupSpans(older, isPrompt) : 0;
		if (force)
			for (const group of this.#foldGroups.slice()) if (olderSet.has(group.block)) refolded += this.#refold(group);
		// Turns past the kept ones fold whole once their spans did (the rows above are final).
		const earlier = this.#foldsRuns() ? this.#foldEarlierTurns(isPrompt) : 0;
		const shown = new Set<TranscriptBlock>(transcript.blocks());
		let loose = 0;
		for (const block of changed) if (shown.has(block)) loose++;
		return grouped + loose + refolded + earlier;
	}

	/**
	 * Under the automatic rule (`display.autoCollapseToolActivity`), fold the settled turns above
	 * the `display.autoCollapseKeepTurns` most recent prompts into one `Worked for … · N turns` row: their
	 * prompts, span rows and replies stow behind it (a subagent's assignment stays drawn and the
	 * row starts under it), and an earlier row the run reaches gives way
	 * to one standing for all of it. A span row the user opened folds again with its turn. A turn
	 * still running work or ended by an error stays drawn and splits the run; a folded-turns
	 * row the user opened leaves the history as it is.
	 * Returns the display units it folded (the loose blocks stowed plus each new row).
	 */
	#foldEarlierTurns(isPrompt: (block: TranscriptBlock) => boolean): number {
		const { display } = this.#host;
		const keep = display.autoCollapseKeepTurns.peek();
		if (keep <= 0 || !display.autoCollapseOlder.peek()) return 0;
		for (const row of this.#earlier.values()) if (row.group.live() && !row.group.folded()) return 0;
		const shown = this.#host.shell.transcript.blocks();
		const prompts: number[] = [];
		for (let i = 0; i < shown.length; i++) if (isPrompt(shown[i]!)) prompts.push(i);
		if (prompts.length <= keep) return 0;
		const boundary = prompts[prompts.length - keep]!;
		// A subagent's assignment (the first prompt its view shows, from the agent that spawned it)
		// stays drawn and the fold starts under it; any other prompt folds with its turn.
		const first = shown[prompts[0]!]!;
		const opener = this.transcriptEntry(first);
		const assignment =
			untrack(display.subagentView) &&
			opener?.kind === "message" &&
			opener.message.role === "user" &&
			opener.message.attribution === "agent"
				? first
				: undefined;
		// Each older turn from its prompt on (startup notices above the first prompt stay), and
		// each folded-turns row standing for turns folded before.
		interface Turn {
			readonly blocks: TranscriptBlock[];
			readonly row?: EarlierRow;
			stays: boolean;
		}
		const turns: Turn[] = [];
		let current: Turn | undefined;
		for (const block of shown.slice(0, boundary)) {
			const row = this.#earlier.get(block);
			if (row !== undefined) {
				current = undefined;
				turns.push({ blocks: [block], row, stays: false });
			} else if (isPrompt(block)) {
				current = { blocks: block === assignment ? [] : [block], stays: false };
				turns.push(current);
			} else if (current !== undefined) {
				current.blocks.push(block);
				// Running work and a turn-ending error never fold away.
				const entry = this.transcriptEntry(block);
				if (
					this.#running(block) ||
					(entry?.kind === "assistant" && untrack(entry.view.message)?.stopReason === "error")
				)
					current.stays = true;
			}
		}
		let units = 0;
		let run: Turn[] = [];
		const finish = (): void => {
			// A run of rows alone has nothing new to fold.
			if (run.some(turn => turn.row === undefined)) units += this.#foldEarlierRun(run);
			run = [];
		};
		for (const turn of turns) {
			if (turn.stays) finish();
			// An assignment whose turn a row below it already stands for adds no turn.
			else if (turn.blocks.length > 0) run.push(turn);
		}
		finish();
		return units;
	}

	/**
	 * Stow one run of whole turns (and earlier rows) behind a single folded-turns row: a run
	 * that starts at a row grows it, any other forms a new one.
	 */
	#foldEarlierRun(run: readonly { readonly blocks: readonly TranscriptBlock[]; readonly row?: EarlierRow }[]): number {
		const transcript = this.#host.shell.transcript;
		const groups = new Map<TranscriptBlock, FoldGroupHandle>();
		for (const group of this.#foldGroups) groups.set(group.block, group);
		// The row the run starts at stays and stows the turns after it: handing back what it stows
		// to fold it all again would cost a list pass per member on every prompt.
		const target = run[0]?.row;
		const blocks: TranscriptBlock[] = [];
		let turns = 0;
		let workedMs: number | undefined;
		let loose = 0;
		for (const turn of run) {
			if (turn.row !== undefined) {
				turns += turn.row.turns;
				if (turn.row.workedMs !== undefined) workedMs = (workedMs ?? 0) + turn.row.workedMs;
				if (turn.row === target) continue;
				// A later row drops (its turns return to the list first) and they join this fold.
				transcript.remove(turn.row.group.block);
				for (const member of turn.row.group.members)
					if (transcript.indexOf(member.block) >= 0) blocks.push(member.block);
				continue;
			}
			turns++;
			const time = turnTime(turn.blocks, groups);
			if (time !== undefined) workedMs = (workedMs ?? 0) + time;
			for (const block of turn.blocks) {
				// A span or tool run row the user opened folds first (a tool run inside a span with it):
				// its members stow behind it instead of joining this row beside it, where opening this
				// row would draw them under it folded.
				const span = groups.get(block);
				if (span !== undefined) loose += this.#refold(span);
				if (transcript.indexOf(block) < 0) continue;
				blocks.push(block);
				loose++;
			}
		}
		if (blocks.length === 0) return 0;
		const members: FoldMember[] = blocks.map(block => ({ block }));
		const summary = { title: workedFor(workedMs), detail: formatCount("turn", turns) };
		if (target !== undefined) {
			target.group.grow(members, workedMs, summary);
			this.#earlier.set(target.group.block, { group: target.group, turns, workedMs });
			return loose;
		}
		const index = transcript.indexOf(blocks[0]!);
		if (index < 0) return 0;
		const replay = (): void => this.#host.shell.host?.replayHistory();
		const group = foldGroupBlock(transcript, index, members, workedMs, replay, summary);
		this.#foldGroups.push(group);
		this.#earlier.set(group.block, { group, turns, workedMs });
		group.display.onToggleRequest = collapsed => {
			if (collapsed) this.#refoldWithin(group);
			else group.expand();
		};
		if (members.some(member => transcript.retired(member.block))) replay();
		return loose + 1;
	}

	/**
	 * Fold `group` again, closing first every group among its members the user opened (a span
	 * row inside a folded-turns row): their own members would otherwise stay drawn under the
	 * folded row.
	 */
	#refoldWithin(group: FoldGroupHandle): void {
		const rows = new Set(group.members.map(member => member.block));
		for (const inner of this.#foldGroups.slice()) {
			if (inner !== group && rows.has(inner.block) && inner.live() && !inner.folded()) this.#refoldWithin(inner);
		}
		group.refold();
	}

	/**
	 * Whether this presenter folds runs of blocks under rows of its own (`omp.fold-group`: a span's work, a
	 * wait or IRC run, older turns).
	 * The terminal does. Tern's native surface folds the raw blocks itself (its work fold), so there every
	 * block stays drawn as it is, carrying what that fold reads.
	 */
	#foldsRuns(): boolean {
		return !nativeRendering();
	}

	/**
	 * Fold every maximal run of `older` (split at prompts and at blocks left visible) that holds
	 * folded activity into one group row. Returns the display units the groups added.
	 */
	#groupSpans(older: readonly TranscriptBlock[], isPrompt: (block: TranscriptBlock) => boolean): number {
		const transcript = this.#host.shell.transcript;
		// Position in the drawn list: runs partition in one pass over it. Prompts, rows already
		// grouped and blocks still visible break a run; everything else of the span joins it.
		// Members of a group still standing never join a new run: expanded ones draw under their
		// row, folded ones are stowed out of this list anyway: the span belongs to its toggle.
		const shown = transcript.blocks();
		const olderSet = new Set<TranscriptBlock>(older);
		const groupedRows = new Set<TranscriptBlock>();
		const groupedMembers = new Set<TranscriptBlock>();
		for (const group of this.#foldGroups) {
			if (!group.live()) continue;
			// A folded tool run's row is the span's activity, like the calls it stands for.
			if (!this.#toolRuns.has(group.block) || !group.folded()) groupedRows.add(group.block);
			for (const member of group.members) groupedMembers.add(member.block);
		}
		let units = 0;
		let run: TranscriptBlock[] = [];
		const finish = (): void => {
			// A run folds only when it holds folded activity: a member the pass tucked (now
			// compact) or one already compact. Pure prose spans stay as they are.
			if (run.some(block => untrack(block.compact))) units += this.#foldRun(run);
			run = [];
		};
		for (const block of shown) {
			if (!olderSet.has(block)) {
				finish();
				continue;
			}
			if (isPrompt(block) || groupedRows.has(block) || groupedMembers.has(block) || this.#staysVisible(block)) {
				finish();
				continue;
			}
			run.push(block);
		}
		finish();
		return units;
	}

	/**
	 * Whether `block` breaks a fold run and keeps its rows: an assistant reply (the prose
	 * the user reads is never hidden; its thinking still folds inside it), a block still
	 * running (the tuck pass left it alone), or a card or reads the automatic rule left
	 * open because the user opened them. Notices, `!`/`$` runs and static blocks ride
	 * into the group with the span's activity.
	 */
	#staysVisible(block: TranscriptBlock): boolean {
		const entry = this.transcriptEntry(block);
		// A finished reply that draws nothing of its own (a tool-only request, or thinking
		// alone, which folds) is no break: one agent run folds into one row, not one per request.
		// The turn's usage line is its own: the reply carrying it stays.
		if (entry?.kind === "assistant") {
			const { finalized, message, turnUsage } = entry.view;
			if (!untrack(finalized) || untrack(turnUsage) !== undefined) return true;
			const reply = untrack(message);
			return (
				reply?.errorMessage !== undefined ||
				(reply?.content ?? []).some(
					part => part.type === "image" || (part.type === "text" && canonicalizeMessage(part.text) !== ""),
				)
			);
		}
		if (entry?.kind === "exec") return entry.run.status() === "running";
		if (entry?.kind !== "tool") return false;
		if (this.#running(block)) return true;
		// Settled but still full-width: the user opened it and the automatic rule kept it open
		// (under `force` every settled card tucks, so nothing but running work lands here).
		return !untrack(block.compact);
	}

	/** Whether `block` shows work still going: a running call or `!`/`$` run, pending reads, a streaming reply. */
	#running(block: TranscriptBlock): boolean {
		const entry = this.transcriptEntry(block);
		if (entry?.kind === "assistant") return !untrack(entry.view.finalized);
		if (entry?.kind === "exec") return entry.run.status() === "running";
		if (entry?.kind !== "tool") return false;
		const tool = entry.tool;
		if (tool.call && untrack(tool.call.facts.running)) return true;
		return (
			tool.group !== undefined &&
			!untrack(tool.group.sealed) &&
			untrack(tool.group.entries).some(read => read.status === "pending")
		);
	}

	/**
	 * Collapse one run of folded blocks into a single group row at the run's position. Returns
	 * the display units it stands for (its members plus the row itself), 0 when the run is empty.
	 */
	#foldRun(run: readonly TranscriptBlock[]): number {
		if (run.length === 0) return 0;
		const transcript = this.#host.shell.transcript;
		const index = transcript.indexOf(run[0]!);
		if (index < 0) return 0;
		const members: FoldMember[] = run.map(block => {
			const time = (block as EntryTagged)[kSpan];
			const summary = this.#foldSummary(block);
			return {
				block,
				...(time?.settledAt !== undefined
					? { time: { mountedAt: time.mountedAt, settledAt: time.settledAt } }
					: {}),
				...(summary?.label !== undefined ? { label: summary.label } : {}),
				...(summary?.count !== undefined ? { count: summary.count } : {}),
			};
		});
		// The span's true wall time: the earliest member start to the latest member settle
		// (the extremes, not the positions: an early untimed member never truncates them).
		const timed = members.flatMap(member => (member.time ? [member.time] : []));
		let elapsed: number | undefined;
		if (timed.length > 0) {
			const start = Math.min(...timed.map(time => time.mountedAt));
			const end = Math.max(...timed.map(time => time.settledAt));
			elapsed = Math.max(0, end - start);
		}
		const group = foldGroupBlock(transcript, index, members, elapsed, () => this.#host.shell.host?.replayHistory());
		this.#foldGroups.push(group);
		// The row's fold toggle expands the span, or folds it again.
		group.display.onToggleRequest = collapsed => {
			if (collapsed) this.#refold(group);
			else group.expand();
		};
		// A group that stowed members with rows in scrollback changes what history shows.
		if (members.some(member => transcript.retired(member.block)) || transcript.retired(group.block))
			this.#host.shell.host?.replayHistory();
		return members.length + 1;
	}

	/**
	 * The row's breakdown fact for one member block: its kind label (the tool's
	 * name, `read`, `eval`, `IRC` for a parent's message) and, for a tool run's row, how many
	 * calls it stands for. Entries without one (notices, custom messages) fold unnamed.
	 */
	#foldSummary(block: TranscriptBlock): { readonly label: string; readonly count?: number } | undefined {
		const run = this.#toolRuns.get(block);
		if (run !== undefined) return { label: run.label, count: run.calls };
		const entry = this.transcriptEntry(block);
		if (entry === undefined) return undefined;
		if (entry.kind === "tool") {
			const { call, group } = entry.tool;
			if (call !== undefined) return { label: call.label };
			if (group !== undefined) return { label: "read" };
			return undefined;
		}
		if (entry.kind === "exec") return { label: entry.run.kind };
		if (entry.kind === "message" && entry.message.role === "user" && entry.message.parentIrc) return { label: "IRC" };
		return undefined;
	}

	/**
	 * Fold `group` again, a tool run's row among its members first: the run's calls stow
	 * with the span instead of staying drawn without their row. Returns the display units
	 * folded.
	 */
	#refold(group: FoldGroupHandle): number {
		let units = 0;
		for (const member of group.members) {
			const run = this.#toolRuns.get(member.block);
			if (run !== undefined) units += this.#refold(run.group);
		}
		if (!group.live() || group.folded()) return units;
		group.refold();
		return group.folded() ? units + group.members.length : units;
	}

	/**
	 * End one group (its row is dropping): folded members return to the list so the
	 * drop takes them too, expanded ones are already in it. A tool run's row among the
	 * members a folded span returns lands after the drop read the list: its run ends
	 * here too, so its own calls return to go with it.
	 */
	#dissolveGroup(group: FoldGroupHandle): void {
		const at = this.#foldGroups.indexOf(group);
		if (at >= 0) this.#foldGroups.splice(at, 1);
		// A folded-turns row hands back the rows it stows as they stand: a span or tool run row
		// among them keeps its own members (a later fold takes it in again, or the drop's walk
		// reaches it under the row).
		const earlier = this.#earlier.delete(group.block);
		this.#toolRuns.delete(group.block);
		const stowed = untrack(group.folded) && !earlier;
		group.dissolve();
		if (!stowed) return;
		for (const member of group.members) {
			const run = this.#toolRuns.get(member.block);
			if (run !== undefined) this.#dissolveGroup(run.group);
		}
	}

	/**
	 * Take down the tool run row `block`: its calls return where it stood, and those before
	 * its newest fold again under a row of their own.
	 */
	#withdrawToolRun(block: TranscriptBlock): void {
		const { group } = this.#toolRuns.get(block)!;
		// The drop handler dissolves the group: its calls return in place.
		this.#host.shell.transcript.remove(block);
		const newest = group.members.findLast(member => this.#toolRunCall(member.block) !== undefined);
		if (newest !== undefined) this.#foldToolRun(newest.block);
	}

	/**
	 * Fold the settled calls of the tool run around `block` (a `wait` poll or an IRC send)
	 * under one row, the run's newest call left drawn under it. A row the run already has
	 * gives way to one standing for all of it, and to its calls alone when the newest call
	 * it counted fails. A call or row already in scrollback ends the run: it stays as
	 * history. Nothing folds while Ctrl+O holds everything open.
	 */
	#foldToolRun(block: TranscriptBlock): void {
		untrack(() => {
			const kind = this.#toolRunCall(block)?.kind;
			if (kind === undefined || this.#host.display.toolOutputExpanded() || !this.#foldsRuns()) return;
			const transcript = this.#host.shell.transcript;
			const shown = transcript.blocks();
			const anchor = shown.indexOf(block);
			if (anchor < 0) return;
			// The calls of a group the user opened draw under its row: they end the run.
			const opened = new Set<TranscriptBlock>();
			for (const group of this.#foldGroups) {
				if (group.live() && !group.folded()) for (const member of group.members) opened.add(member.block);
			}
			const link = (index: number): ToolRunLink => this.#toolRunLink(shown[index]!, kind, opened);
			if (link(anchor) === undefined) {
				// The call failed (or ended without a result) under the row that counted it as
				// the run's newest: the row gives way and the calls it stood for fold without it.
				const above = toolRunRowAbove(anchor, link);
				if (above !== undefined) this.#withdrawToolRun(shown[above]!);
				return;
			}
			const range = toolRunRange(anchor, shown.length, link);
			if (range === undefined) return;
			const latest = shown[range.latest]!;
			// An earlier row of the run drops (its calls return to the list) and they join this fold.
			const blocks: TranscriptBlock[] = [];
			for (const member of shown.slice(range.first, range.last + 1)) {
				const row = this.#toolRuns.get(member);
				if (row === undefined) {
					blocks.push(member);
					continue;
				}
				transcript.remove(member);
				for (const stowed of row.group.members) {
					if (transcript.indexOf(stowed.block) >= 0) blocks.push(stowed.block);
				}
			}
			const index = transcript.indexOf(blocks[0]!);
			if (index < 0) return;
			const calls = blocks.flatMap(member => {
				const call = this.#toolRunCall(member)?.call;
				return call ? [call] : [];
			});
			const latestCall = this.#toolRunCall(latest)?.call;
			const members: FoldMember[] = blocks.map(member => {
				const time = (member as EntryTagged)[kSpan];
				return time?.settledAt !== undefined
					? { block: member, time: { mountedAt: time.mountedAt, settledAt: time.settledAt } }
					: { block: member };
			});
			const start = (blocks[0] as EntryTagged)[kSpan]?.mountedAt;
			const settles = members.flatMap(member => (member.time ? [member.time.settledAt] : []));
			let waitedMs: number | undefined;
			let detail: string | undefined;
			if (kind === "wait") {
				// The loop's wall time so far: the first poll to the newest one's start.
				const end = (latest as EntryTagged)[kSpan]?.mountedAt;
				if (start !== undefined && end !== undefined) waitedMs = Math.max(0, end - start);
				detail = formatCount("call", calls.length + 1);
			} else {
				const recipients = new Set<string>();
				for (const call of latestCall ? [...calls, latestCall] : calls) {
					const to = ircRecipient(call.facts.args(), call.facts.result()?.details);
					if (to !== undefined) recipients.add(to);
				}
				if (recipients.size > 0) detail = [...recipients].join(", ");
			}
			const group = foldGroupBlock(transcript, index, members, undefined, () => this.#oweReplay(), {
				title: toolRunTitle(kind, calls.length + 1, waitedMs),
				...(detail !== undefined ? { detail } : {}),
				// Like the calls it stands for, the row goes with the tool activity setting.
				hidden: () => this.#host.display.toolActivity() === "hidden",
			});
			// The row stands for its calls' time when a span folds it.
			if (start !== undefined)
				(group.block as EntryTagged)[kSpan] =
					settles.length > 0 ? { mountedAt: start, settledAt: Math.max(...settles) } : { mountedAt: start };
			this.#foldGroups.push(group);
			this.#toolRuns.set(group.block, { group, kind, label: calls[0]!.label, calls: calls.length });
			group.display.onToggleRequest = collapsed => {
				if (collapsed) this.#refold(group);
				else group.expand();
			};
		});
	}

	/** The `wait` poll or IRC send `block` shows, with its run's kind. */
	#toolRunCall(block: TranscriptBlock): { readonly call: ToolCall; readonly kind: ToolRunKind } | undefined {
		const entry = this.transcriptEntry(block);
		const call = entry?.kind === "tool" ? entry.tool.call : undefined;
		if (call === undefined) return undefined;
		const kind = toolRunKind(call.name, call.facts.args(), call.facts.result()?.details);
		return kind === undefined ? undefined : { call, kind };
	}

	/** How `block` relates to a tool run of `kind`; see {@link toolRunRange}. */
	#toolRunLink(block: TranscriptBlock, kind: ToolRunKind, opened: ReadonlySet<TranscriptBlock>): ToolRunLink {
		// Rows already in scrollback are immutable history: folding them would rewrite all of it.
		if (opened.has(block) || this.#host.shell.transcript.retired(block)) return undefined;
		const row = this.#toolRuns.get(block);
		if (row !== undefined) return row.kind === kind && row.group.folded() ? { kind: "row" } : undefined;
		if (this.transcriptEntry(block)?.kind === "assistant")
			return this.#staysVisible(block) ? undefined : { kind: "filler" };
		const run = this.#toolRunCall(block);
		if (run?.kind !== kind) return undefined;
		const { call } = run;
		const result = call.facts.result();
		const final = result !== undefined && !call.facts.partial();
		// A call that failed, or ended without a result, ends the run on both sides.
		if (final ? !toolRunCallSucceeded(result) : call.facts.sealed()) return undefined;
		// An IRC send joins once it landed: its result tells whether it did, and whom it reached.
		if (kind === "irc" && !final) return undefined;
		// An open wait (a poll on running jobs, or one the next wait takes over) gives way to the next one (or seals when it stays).
		const waiting = call.name === "wait" && !call.facts.sealed() && isOpenWaitDetails(result?.details);
		return { kind: "call", foldable: final && !call.facts.running() && !waiting };
	}

	/**
	 * Open every fold group (Ctrl+O): the members of each return under its row. Returns
	 * how many groups unfolded.
	 */
	expandFoldGroups(): number {
		const groups = this.#foldGroups.filter(group => group.live() && group.folded());
		// Outer rows first: a folded-turns row's span rows, and a span's tool run row, draw again
		// before their own members return under them.
		const depth = (group: FoldGroupHandle): number =>
			this.#earlier.has(group.block) ? 0 : this.#toolRuns.has(group.block) ? 2 : 1;
		groups.sort((a, b) => depth(a) - depth(b));
		for (const group of groups) group.expand();
		return groups.length;
	}

	// ─── Assistant replies ──────────────────────────────────────────────────

	get #reactionTarget(): PromptReaction | undefined {
		const pending = this.#pendingReaction;
		if (!pending) return undefined;
		const transcript = this.#host.shell.transcript;
		return transcript.at(pending.index) === pending.block || transcript.blocks().includes(pending.block)
			? pending.target
			: undefined;
	}

	#trackPrompt(block: TranscriptBlock, signal: Signal<string | undefined>): PromptReaction {
		const target = { signal, consumed: false };
		this.#pendingReaction = { block, index: this.#host.shell.transcript.length - 1, target };
		return target;
	}

	/** Move the borrowed reply's reaction to the prompt preceding it in the canonical sequence. */
	#reuseAssistantReaction(block: TranscriptBlock): void {
		const target = this.#reactionTarget;
		this.#pendingReaction = undefined;
		const reaction = (block as EntryTagged)[kAssistantReaction];
		if (reaction && target) {
			target.consumed = true;
			reaction.target = target;
			target.signal.set(reaction.emoji);
		}
	}

	presentAssistant(message?: AssistantMessage, options?: PresentAssistantOptions): AssistantView {
		const { display } = this.#host;
		// Spoken replies never take the coding agent's pending prompt reaction.
		const reactionTarget = options?.spoken ? undefined : this.#reactionTarget;
		const transcript = this.#host.shell.transcript;
		const linkTargets = options?.linkTargets ?? this.#host.linkTargets();
		const offset = options?.contentOffset;
		if (transcript.repairing && !options?.before && message) {
			const block = transcript.reuse(assistantKey(message, offset), candidate => {
				const entry = this.transcriptEntry(candidate);
				if (entry?.kind !== "assistant") return false;
				const { view } = entry;
				return (
					view.finalized.peek() &&
					!view.transient.peek() &&
					view.model.contentOffset === options?.contentOffset &&
					view.model.spoken === options?.spoken &&
					view.model.proseOnlyThinking === display.proseOnlyThinking.peek() &&
					!!(candidate as EntryTagged)[kAssistantReaction] === !!reactionTarget &&
					Bun.deepEquals(view.message.peek(), message, true) &&
					Bun.deepEquals(view.linkTargets.peek(), linkTargets)
				);
			});
			if (block) {
				const entry = this.transcriptEntry(block) as Extract<TranscriptEntry, { kind: "assistant" }>;
				const { view } = entry;
				if (!options?.spoken) this.#reuseAssistantReaction(block);
				view.rewound.set(false);
				view.errorPinned.set(false);
				view.request.set(undefined);
				// Canonical results arrive after their reply. Collect them until commit so removed or
				// changed media disappears, without invalidating unchanged Markdown/image subtrees.
				if (!view.toolResultMedia.peek().size) return view;
				let media: Map<string, ToolResultMedia> | undefined = new Map();
				transcript.onRepairCommit(block, () => {
					if (media && !Bun.deepEquals(view.toolResultMedia.peek(), media)) view.toolResultMedia.set(media);
					media = undefined;
				});
				return {
					...view,
					setToolResultMedia: (id, value) => {
						if (media) media.set(id, value);
						else view.setToolResultMedia(id, value);
					},
				};
			}
		}
		if (!options?.spoken) this.#pendingReaction = undefined;
		if (reactionTarget) reactionTarget.consumed = true;
		const reaction: EntryTagged[typeof kAssistantReaction] = reactionTarget
			? { target: reactionTarget, emoji: undefined }
			: undefined;
		const signals = {
			message: signal<AssistantMessage | undefined>(message),
			transient: signal(false),
			finalized: signal(message !== undefined),
			linkTargets: signal<ReadonlyMap<string, string>>(linkTargets),
			toolResultMedia: signal<ReadonlyMap<string, ToolResultMedia>>(new Map()),
			cacheInvalidation: signal<CacheInvalidation | undefined>(undefined, { equals: Bun.deepEquals }),
			servedModelMismatch: signal<ServedModelMismatch | undefined>(undefined, { equals: Bun.deepEquals }),
			turnUsage: signal<TurnUsageSummary | undefined>(undefined, { equals: Bun.deepEquals }),
			rewound: signal(false),
			errorPinned: signal(false),
			errorExpanded: signal(false),
			request: signal<RequestTrace | undefined>(undefined),
		};
		const thinkingRate = signal(0);
		/** Collapse-older folded the reply's finished thinking (see {@link AssistantMessageModel.thinkingFold}). */
		const thinkingFold = signal<{ readonly force: boolean } | undefined>(undefined);
		const sessionManager = this.#host.viewSession.sessionManager;
		const model: AssistantMessageModel = {
			message: signals.message,
			obfuscator: this.#obfuscator,
			wireRefs: this.#wireRefs,
			transient: signals.transient,
			finalized: signals.finalized,
			hideThinking: display.hideThinking,
			expandThinking: display.expandThinkingBlocks,
			thinkingFold,
			proseOnlyThinking: display.proseOnlyThinking.peek(),
			showImages: display.showImages,
			renderSvg: display.renderSvg,
			renderEmbeds: display.renderEmbeds,
			figureCell: display.figureCell,
			figureRows: display.figureRows,
			embedHost: { cwd: () => sessionManager.getCwd(), capturePage },
			showToolResultImages: () => display.toolActivity() !== "hidden",
			tableCharts: display.tableCharts,
			toolResultMedia: signals.toolResultMedia,
			linkTargets: signals.linkTargets,
			spoken: options?.spoken,
			errorExpanded: () => signals.errorExpanded() || display.toolOutputExpanded(),
			errorPinned: signals.errorPinned,
			cacheInvalidation: signals.cacheInvalidation,
			servedModelMismatch: signals.servedModelMismatch,
			turnUsage: signals.turnUsage,
			usageItems: display.usageItems,
			rewound: signals.rewound,
			request: signals.request,
			requestExpanded: display.toolOutputExpanded,
			requestDelayMs: display.requestDelayMs,
			thinkingRate,
			...(this.#host.fleet ? { fleet: this.#host.fleet } : {}),
			actions: this.#host.onAssistantAction !== undefined,
			textRenderers: () => {
				this.#rendererRevision();
				return this.#host.viewSession.extensionRunner?.getAssistantTextRenderers() ?? [];
			},
			thinkingRenderers: () => {
				this.#rendererRevision();
				return this.#host.viewSession.extensionRunner?.getAssistantThinkingRenderers() ?? [];
			},
			...(options?.contentOffset !== undefined ? { contentOffset: options.contentOffset } : {}),
			// A reply reacts only on the prompt right above it; a later one keeps its opening emoji.
			...(reaction
				? {
						onReaction: (emoji: string | undefined) => {
							reaction.emoji = emoji;
							reaction.target.signal.set(emoji);
						},
					}
				: { reacts: false }),
			...(this.#host.onAssistantAction
				? {
						onAction: (act: string, copyText?: string) =>
							this.#host.onAssistantAction?.(act, signals.message.peek(), copyText),
					}
				: {}),
		};
		// Recovery rewrites a recorded error *in place*. Remember the marker the settled face
		// actually saw, not just the message object whose field may change while parked.
		let sawFinal = message !== undefined;
		let finalRecovery = message?.retryRecovery;
		const factory = () => {
			// The reply settles once nothing streams into it any more.
			effect(() => {
				if (!signals.finalized()) return;
				if (!sawFinal) {
					sawFinal = true;
					finalRecovery = signals.message.peek()?.retryRecovery;
				}
				// Lazy like the settle: the block is not assigned while its factory runs.
				queueMicrotask(() => noteSpanSettle(block, () => Date.now()));
				this.#settleSoon(() => view.block);
			});
			// The live thinking speed: sampled from streamed updates while the reply's tail is thinking
			// (a final update's usage jump is no stream sample); back to 0 once the thinking stops.
			const meter = new ThinkingRateMeter();
			let thinking = false;
			effect(() => {
				const current = signals.message();
				const live =
					current !== undefined &&
					signals.transient() &&
					!signals.finalized() &&
					thinkingTail(current) !== undefined;
				untrack(() => {
					if (live) {
						thinking = true;
						thinkingRate.set(meter.sample(current.usage.reasoningTokens ?? current.usage.output));
					} else if (thinking) {
						thinking = false;
						meter.stop();
						thinkingRate.set(0);
					}
				});
			});
			return <AssistantMessageBlock model={model} />;
		};
		const block = this.#mount(factory, { before: options?.before });
		// The reply's span runs from its mount to its final streamed update; a replayed one
		// (drawn whole from its record) runs over the request it records: to its local
		// completion stamp, else its start plus the provider's duration, else its start.
		(block as EntryTagged)[kSpan] =
			message !== undefined && message.timestamp > 0
				? {
						mountedAt: message.timestamp,
						settledAt: message.completedAt ?? message.timestamp + (message.duration ?? 0),
					}
				: { mountedAt: Date.now() };
		const view: AssistantView = {
			block,
			model,
			...signals,
			setToolResultMedia: (toolCallId, media) =>
				signals.toolResultMedia.update(current =>
					Bun.deepEquals(current.get(toolCallId), media) ? current : new Map(current).set(toolCallId, media),
				),
		};
		this.register(block, { kind: "assistant", view });
		this.#tuckable(block, force => {
			// A reply still streaming keeps its thinking as it is.
			if (!signals.finalized.peek()) return false;
			const before = thinkingFold.peek();
			// Without `expandThinkingBlocks` finished thinking is folded already: only a forced fold changes it.
			if (!force && (before !== undefined || !display.expandThinkingBlocks.peek())) return false;
			thinkingFold.set({ force });
			return true;
		});
		if (reaction) (block as EntryTagged)[kAssistantReaction] = reaction;
		// Streaming placeholders have no identity until the final message is known.
		transcript.remember(block, () => {
			const final = view.message.peek();
			if (!final || !view.finalized.peek() || view.transient.peek()) return undefined;
			if (!Bun.deepEquals(finalRecovery, final.retryRecovery) || this.transcriptEntry(block)?.kind !== "assistant")
				return undefined;
			return assistantKey(final, offset);
		});
		return view;
	}

	// ─── Other messages ─────────────────────────────────────────────────────

	/**
	 * Mount `message` (a prompt, summary, file mention or custom message); undefined when it draws
	 * nothing. Settled at once unless `live` (an optimistic prompt that may still be withdrawn).
	 */
	presentMessage(
		message: AgentMessage,
		options?: MessageFaceOptions & { readonly live?: boolean; readonly before?: TranscriptBlock },
	): TranscriptBlock | undefined {
		const transcript = this.#host.shell.transcript;
		if (transcript.repairing && !options?.live && !options?.before) {
			const block = transcript.reuse(messageKey(message), candidate => {
				const entry = this.transcriptEntry(candidate);
				return (
					entry?.kind === "message" &&
					Bun.deepEquals(entry.message, message, true) &&
					((candidate as EntryTagged)[kMessageFace]?.matches?.(options) ?? true)
				);
			});
			if (block) {
				this.register(block, { kind: "message", message });
				const signal = (block as EntryTagged)[kMessageFace]?.reaction;
				if (signal) {
					const target = this.#trackPrompt(block, signal);
					transcript.onRepairCommit(block, () => {
						if (!target.consumed) signal.set(undefined);
					});
				}
				return block;
			}
		}
		const face = messageFace(message, this.#host.messages, options);
		if (!face) return undefined;
		const { display } = this.#host;
		const presented = face.presented;
		let fold: CardExpansion | undefined;
		const packed = signal(false);
		const factory = presented
			? () => {
					fold = cardExpansion(display.toolOutputExpanded);
					const { expanded, toggle } = fold;
					const presentation = computed(() => this.presentationOf(messageBlock(presented)));
					this.#watchPresentation(() => block, presentation);
					return (
						<PresentedBlockNode
							block={() => messageBlock(presented)}
							presentation={presentation}
							expanded={expanded}
							onToggle={toggle}
							activityVisible={() => display.toolActivity() !== "hidden"}
							packed={packed}
						>
							{face.face({ expanded, onToggle: open => toggle(!open) })}
						</PresentedBlockNode>
					);
				}
			: face.face;
		const own = face.compact;
		const compact = presented ? (own ? () => packed() || own() : packed) : own;
		const block = this.#mount(factory, {
			before: options?.before,
			prompt: isUserPrompt(message),
			...(compact ? { compact } : {}),
		});
		this.register(block, { kind: "message", message });
		// A collapsible notice (advisor, skill, diagnostics) the user opened folds when forced.
		if (presented) this.#tuckable(block, force => tuckFold(force, fold));
		if (face.reaction) this.#trackPrompt(block, face.reaction);
		if (!options?.live) {
			(block as EntryTagged)[kMessageFace] = face;
			transcript.remember(block, () => messageKey(message));
			this.#settle(block);
		}
		// The automatic rule: the turn this prompt ends becomes older (a replay folds turn by turn too).
		// A parent's IRC message or a synthetic turn continues the work: no turn ends there.
		if (isUserPrompt(message) && display.autoCollapseOlder.peek()) this.collapseOlder(false, { lastTurnOnly: true });
		return block;
	}

	// ─── Session events ─────────────────────────────────────────────────────

	/**
	 * Mount a session event's notice (a TTSR hit, a todo reminder), drawn as the presenters ask;
	 * settled at once. `event` keeps its `type` but may change while the block is on screen (a TTSR
	 * hit merging more rules): its notice and the presenters' answer follow.
	 */
	presentEvent(event: Accessor<TranscriptEvent>): TranscriptBlock {
		const { display } = this.#host;
		const id = `${untrack(event).type}:${++nextEventId}`;
		const presented = computed((): PresentedTranscriptBlock => ({ type: "event", id, event: event() }));
		const packed = signal(false);
		let fold: CardExpansion | undefined;
		const factory = () => {
			fold = cardExpansion(display.toolOutputExpanded);
			const presentation = computed(() => this.presentationOf(presented()));
			this.#watchPresentation(() => block, presentation);
			const visible = () => display.toolActivity() !== "hidden";
			return (
				<PresentedBlockNode
					block={presented}
					presentation={presentation}
					expanded={fold.expanded}
					onToggle={fold.toggle}
					activityVisible={visible}
					packed={packed}
				>
					{eventFace(event, fold, visible)}
				</PresentedBlockNode>
			);
		};
		const block = this.#mount(factory, { compact: packed });
		this.#settle(block);
		// A notice the user opened folds when forced, like a message notice.
		this.#tuckable(block, force => tuckFold(force, fold));
		return block;
	}

	// ─── Tool calls ─────────────────────────────────────────────────────────

	presentToolCall(spec: ToolCallSpec, options?: { readonly before?: TranscriptBlock }): PendingTool {
		const pending = this.#presentTool(
			spec,
			this.#host.viewSession.hasBuiltInTool(spec.name),
			"tool",
			options?.before,
		);
		const call = pending.call;
		if (call) this.#tuckable(pending.block, force => call.tuck(force));
		return pending;
	}

	#presentTool(
		spec: ToolCallSpec,
		builtIn: boolean,
		kind: "tool" | "file-change",
		before?: TranscriptBlock,
	): PendingTool {
		const {
			shell: { transcript },
			display,
		} = this.#host;
		if (!before && transcript.repairing && spec.replayResult && (kind === "tool" || spec.timestamp !== undefined)) {
			const block = transcript.reuse(`${kind}:${spec.id}`, candidate => {
				const match = (candidate as EntryTagged)[kToolMatch];
				if (!match || match.kind !== kind || !match.matches(spec, builtIn)) return false;
				const call = match.pending.call!;
				if ((candidate as EntryTagged)[kToolStrike]?.()) return false;
				// A sealed live poll/snapshot cannot be displaced, unlike one replayed from its result.
				const result = spec.replayResult!;
				return !(
					call.facts.sealed() &&
					!result.isError &&
					((call.name === "wait" && isOpenWaitDetails(result.details)) ||
						(call.name === "todo" && isRecord(result.details) && Array.isArray(result.details.phases)))
				);
			});
			if (block) {
				const pending = (block as EntryTagged)[kToolMatch]!.pending;
				// Only the promised replay delivery is redundant. Later frames, including a real live
				// update to this handle, go through its original presenter.
				let expected: ToolCallResult | undefined = spec.replayResult;
				let start: number | undefined;
				return {
					...pending,
					setExecutionStarted: (id, at) => {
						if (expected && transcript.repairing) start = at;
						else pending.setExecutionStarted(id, at);
					},
					updateResult: (result, partial, id, at) => {
						if (transcript.repairing && !partial && result === expected) {
							expected = undefined;
							if (pending.call) {
								transcript.onRepairCommit(block, () =>
									pending.call!.reconcileCompletion(spec.timestamp, start, at),
								);
							}
							return;
						}
						expected = undefined;
						pending.updateResult(result, partial, id, at);
					},
				};
			}
		}

		const mounted = this.#presentCard(spec, builtIn, before);
		const call = mounted.call;
		const label = spec.tool?.label;
		const hooks = spec.tool as Partial<LegacyToolRenderer> | undefined;
		const renderCall = hooks?.renderCall;
		const renderResult = hooks?.renderResult;
		const merge = hooks?.mergeCallAndResult;
		const editMode = toolEditMode(spec.name, spec.tool);
		const registered = toolPresenter(spec.name);
		const shellViz = display.shellVisualization.peek();
		const markdown = display.mcpMarkdown.peek();
		const projectionKey = this.#obfuscator()?.projectionKey;
		const { name, cwd, timestamp, tool } = spec;
		(mounted.block as EntryTagged)[kToolMatch] = {
			kind,
			pending: mounted,
			matches: (desired, builtin) => {
				const desiredHooks = desired.tool as Partial<LegacyToolRenderer> | undefined;
				return (
					builtIn === builtin &&
					call.id === desired.id &&
					name === desired.name &&
					cwd === desired.cwd &&
					(timestamp === undefined || desired.timestamp === undefined || timestamp === desired.timestamp) &&
					tool === desired.tool &&
					label === desired.tool?.label &&
					renderCall === desiredHooks?.renderCall &&
					renderResult === desiredHooks?.renderResult &&
					merge === desiredHooks?.mergeCallAndResult &&
					registered === toolPresenter(desired.name) &&
					editMode === toolEditMode(desired.name, desired.tool) &&
					(name !== "bash" || shellViz === display.shellVisualization.peek()) &&
					(!name.startsWith("mcp__") || markdown === display.mcpMarkdown.peek()) &&
					Bun.deepEquals(call.args, desired.args, true) &&
					call.matchesCompletion(desired.replayResult) &&
					(projectionKey === this.#obfuscator()?.projectionKey ||
						(Bun.deepEquals(call.facts.args(), providerDisplayData(desired.args, this.#obfuscator()), true) &&
							sameToolResult(
								call.facts.result(),
								providerDisplayData(desired.replayResult, this.#obfuscator()),
							)))
				);
			},
		};
		this.register(mounted.block, { kind: "tool", tool: mounted });
		transcript.remember(mounted.block, () => `${kind}:${call.id}`);
		return mounted;
	}

	#presentCard(
		spec: ToolCallSpec,
		builtIn: boolean,
		before: TranscriptBlock | undefined,
	): PendingTool & { readonly call: ToolCall } {
		const { display } = this.#host;
		const renderer = builtIn ? undefined : legacyRenderer(spec.tool);
		// A same-named tool that is not the built-in (an extension's) without hooks draws the
		// generic card, never the built-in's presenter.
		const registered = toolPresenter(spec.name);
		const presenter = renderer
			? legacyPresenter(renderer, registered ?? defaultPresenter)
			: !builtIn && registered
				? defaultPresenter
				: undefined;
		const call = new ToolCall({
			id: spec.id,
			name: spec.name,
			...(spec.tool?.label ? { label: spec.tool.label } : {}),
			args: spec.args,
			obfuscator: this.#obfuscator,
			...(presenter ? { presenter } : {}),
			resolveToolCommand: toolCommandResolver(spec.tool),
			shellVisualization: display.shellVisualization.peek(),
			inspectShell: source => presentShellInspector(this.#host.shell, source),
			mcpMarkdown: display.mcpMarkdown.peek(),
			...(spec.timestamp !== undefined ? { timestamp: spec.timestamp } : {}),
		});
		const editMode = toolEditMode(spec.name, spec.tool);
		const fleet =
			(spec.name === "task" || spec.name === "wait" || spec.name === "bash") && builtIn
				? this.#host.fleet
				: undefined;
		if (editMode || fleet) call.setRenderContext({ ...(editMode ? { editMode } : {}), ...(fleet ? { fleet } : {}) });
		// A live `todo` result strikes the tasks it completed through on the spinner clock, which the
		// look plays only while the block is live: the card holds its settle for the strike while it
		// draws its look (not with tool activity hidden or a compact presentation). A replayed one
		// (its result dated by history) does not hold (a rebuild would pin the transcript behind it).
		const striking = spec.name === "todo" ? signal(false) : undefined;
		let strikeEnd: Timer | undefined;
		const factory = () => {
			// The call is made outside the block's scope: it goes when the block does.
			onCleanup(() => call.dispose());
			if (striking) {
				const facts = call.facts;
				holdSettle(() => striking() && facts.activityVisible() && facts.presentation() === "full");
				onCleanup(() => clearTimeout(strikeEnd));
			}
			effect(() => {
				const value = display.toolOutputExpanded();
				untrack(() => call.setExpanded(value));
			});
			effect(() => {
				const value = display.toolActivity() !== "hidden";
				untrack(() => call.setActivityVisible(value));
			});
			effect(() => {
				const value = display.showImages();
				untrack(() => call.setShowImages(value));
			});
			const answer = computed(() => {
				const result = call.facts.result();
				return this.presentationOf({
					type: "toolCall",
					id: call.id,
					toolName: call.name,
					args: call.facts.args(),
					...(result ? { result } : {}),
					isError: result?.isError === true,
					// What omp's own card draws: a viewport-only Bash card shows its job frames as static
					// results, so a presenter sees no partial-to-final flip when its rows reach scrollback.
					isPartial: result === undefined || call.facts.partial(),
				});
			});
			effect(() => {
				const presentation = toolPresentation(answer(), display.toolActivity());
				untrack(() => call.setPresentation(presentation));
			});
			this.#watchPresentation(() => block, answer);
			// The Spotlight notice of a shaped result rides after its card (native only: the terminal draws nothing).
			const notice = (): JSXNode => {
				const result = call.facts.result();
				return result && !call.facts.partial() ? this.#spotlightNotice(call.id, result) : undefined;
			};
			return [<ToolBlock call={call} />, notice];
		};
		const block = this.#mount(factory, { before, compact: () => call.facts.presentation() !== "full" });
		// A live card's elapsed counts from its mount; a replayed one keeps its persisted execution start.
		if (!spec.replayed) call.recordMount();
		// The span time settles with the card's final result (seal without one counts as cancelled then).
		(block as EntryTagged)[kSpan] = { mountedAt: spec.timestamp ?? call.calledAt };
		// A replayed card (stamped with its wire time) that never got a result has no known end:
		// it stays untimed rather than ending at the rebuild.
		const sealedAt = (): number | undefined =>
			untrack(call.facts.settledAt) ?? (spec.timestamp === undefined ? Date.now() : undefined);
		if (striking) (block as EntryTagged)[kToolStrike] = striking.peek;
		const settleIfFinal = (result: ToolCallResult, partial: boolean): void => {
			if (partial) return;
			if (spec.name === "wait" && result.isError !== true && isOpenWaitDetails(result.details)) return;
			noteSpanSettle(block, () => untrack(call.facts.settledAt) ?? Date.now());
			this.#settle(block);
		};
		return {
			block,
			call,
			updateArgs: args => call.updateArgs(args),
			updateStreamPreview: preview => call.updateStreamPreview(preview),
			updateResult: (result, partial, _toolCallId, at) => {
				call.updateResult(result, partial, at);
				if (
					striking &&
					at === undefined &&
					!partial &&
					completesTasks(result) &&
					untrack(call.facts.startedAt) !== undefined
				) {
					clearTimeout(strikeEnd);
					striking.set(true);
					strikeEnd = setTimeout(() => striking.set(false), TODO_STRIKE_HOLD_MS);
				}
				settleIfFinal(result, partial);
				if (!partial) this.#foldToolRun(block);
			},
			setArgsComplete: () => call.setArgsComplete(),
			setExecutionStarted: (_toolCallId, at) => {
				call.setExecutionStarted(at);
				this.#foldToolRun(block);
			},
			// The call returned: the span the card stands for ends here, not when its background job does.
			parkAsBackground: at => {
				call.parkAsBackground();
				noteSpanSettle(block, () => at ?? Date.now());
			},
			seal: () => {
				call.seal();
				noteSpanSettle(block, sealedAt);
				this.#settle(block);
				this.#foldToolRun(block);
			},
			rename: newId => call.rename(newId),
		};
	}

	/**
	 * Mount the files a settled `toolName` call changed outside the edit tools (`details.changes`:
	 * `sed -i` in a bash run, the Python an eval cell ran), each as the settled card of the edit or
	 * write call that would have made the change, after what the transcript holds. `at` dates them
	 * (a replayed result's time; default now). A change whose card the transcript already holds is
	 * not drawn again: a focus rebuild draws a settled job's changes from its recorded frame, then
	 * replays that frame as the job's latest update.
	 */
	presentFileChanges(toolCallId: string, toolName: string, details: unknown, at?: number): void {
		const changes = fileChangeCalls(toolCallId, toolName, details);
		if (changes.length === 0) return;
		const { viewSession, shell } = this.#host;
		const drawn = new Map<string, EntryTagged>();
		for (const block of untrack(shell.transcript.blocks)) {
			const match = (block as EntryTagged)[kToolMatch];
			if (match?.kind === "file-change") drawn.set(match.pending.call!.id, block);
		}
		for (const change of changes) {
			const spec: ToolCallSpec = {
				name: change.name,
				args: change.args,
				// The built-in's card (its label, edit mode) even when an extension tool took the name.
				tool: viewSession.hasBuiltInTool(change.name) ? viewSession.getToolByName(change.name) : undefined,
				id: change.id,
				replayResult: change.result,
				cwd: viewSession.sessionManager.getCwd(),
				...(at !== undefined ? { timestamp: at, replayed: true } : {}),
			};
			// The built-in presenter: the change carries the built-in's details.
			const previous = drawn.get(change.id);
			if (previous?.[kToolMatch]?.matches(spec, true)) continue;
			const pending = this.#presentTool(spec, true, "file-change", previous);
			if (previous) shell.transcript.remove(previous);
			pending.setExecutionStarted(change.id, at);
			pending.updateResult(change.result, false, change.id, at);
			pending.seal();
		}
	}

	/** The Spotlight notice of call `toolCallId`'s final result, when shaping cut or held it back. */
	#spotlightNotice(toolCallId: string, result: ToolCallResult): JSXNode {
		const spotlight = spotlightDetails(result.details);
		if (!spotlight || !(spotlight.original || spotlight.holdout || spotlight.gated)) return undefined;
		const reduced = result.content.map(part => part.text ?? "").join("");
		return (
			<SpotlightNotice
				toolCallId={toolCallId}
				spotlight={spotlight}
				hidden={() => this.#host.display.toolActivity() === "hidden"}
				onOpen={() => this.#host.openSpotlight?.(spotlight, reduced)}
			/>
		);
	}

	presentReadGroup(options?: { readonly before?: TranscriptBlock; readonly firstReadId?: string }): PendingTool {
		const {
			display,
			shell: { transcript },
		} = this.#host;
		const first = options?.firstReadId;
		if (!options?.before && first !== undefined && transcript.repairing) {
			const block = transcript.reuse(`read-group:${first}`, candidate => {
				const entry = this.transcriptEntry(candidate);
				const group = entry?.kind === "tool" ? entry.tool.group : undefined;
				return (
					group !== undefined &&
					group.showContentPreview === display.readPreview.peek() &&
					(group.entries().some(read => read.id === first) || group.unattached()?.has(first) === true)
				);
			});
			if (block) {
				const pending = (this.transcriptEntry(block) as Extract<TranscriptEntry, { kind: "tool" }>).tool;
				const group = pending.group!;
				group.beginRepair();
				transcript.onRepairCommit(
					block,
					() => {
						group.finishRepair();
						if (group.sealed()) this.#settle(block);
					},
					() => group.cancelRepair(),
				);
				return pending;
			}
		}

		const group = new ReadGroup({ showContentPreview: display.readPreview.peek(), obfuscator: this.#obfuscator });
		const factory = () => {
			// A mixed group's rows can change independently. Keep each extension answer subscribed
			// to its own inputs and presentation revisions, not to the whole group's membership.
			type Read = Parameters<ReadPresenter>[0];
			const answers = new Map<string, { scope: Owner; input: Signal<Read>; answer: Accessor<ToolPresentation> }>();
			const owner = getOwner();
			group.setPresenter(read => {
				let memo = answers.get(read.id);
				if (!memo) {
					if (!this.#presenters().length) return toolPresentation(undefined, display.toolActivity());
					const input = signal(read);
					const scope = new Owner(owner);
					let last: string | undefined;
					const answer = runWithOwner(scope, () =>
						computed(() => {
							const value = this.presentationOf(input());
							const key = JSON.stringify(value ?? null);
							if (last !== undefined && key !== last && untrack(() => transcript.retired(block)))
								this.#oweReplay();
							last = key;
							return toolPresentation(value, display.toolActivity());
						}),
					);
					answers.set(read.id, (memo = { scope, input, answer }));
				} else {
					const prior = memo.input.peek();
					if (
						read.args !== prior.args ||
						read.result !== prior.result ||
						read.isPartial !== prior.isPartial ||
						read.isError !== prior.isError
					)
						memo.input.set(read);
				}
				return memo.answer();
			});
			effect(() => {
				const entries = group.entries();
				if (!answers.size) return;
				const ids = new Set(entries.map(entry => entry.id));
				for (const [id, memo] of answers)
					if (!ids.has(id)) {
						memo.scope.dispose();
						answers.delete(id);
					}
			});
			onCleanup(() => {
				for (const memo of answers.values()) memo.scope.dispose();
			});
			effect(() => {
				const value = display.toolOutputExpanded();
				untrack(() => group.setExpanded(value));
			});
			effect(() => {
				const value = display.toolActivity() !== "hidden";
				untrack(() => group.setActivityVisible(value));
			});
			effect(() => {
				this.#presentationRevision();
				this.#presenters();
				untrack(() => group.refreshPresentation());
			});
			const notices = (): JSXNode[] => {
				const nodes = group.entries().map(read => read.result && this.#spotlightNotice(read.id, read.result));
				const unattached = group.unattached();
				if (unattached) for (const [id, result] of unattached) nodes.push(this.#spotlightNotice(id, result));
				return nodes;
			};
			return [ReadGroupBlock({ group }), notices];
		};
		const block = this.#mount(factory, { before: options?.before, compact: group.compact });
		// The group's span runs from its first read's time to the seal (its reads settle
		// through their results); a live group without a stamped read yet measures from now.
		const span = { mountedAt: Date.now() };
		(block as EntryTagged)[kSpan] = span;
		// The group ends at its last read's result: a replayed result carries its wire time, a
		// live one lands now. A replayed group (its reads stamped) without one has no known end.
		let lastResultAt: number | undefined;
		let replayed = false;
		const pending: PendingTool = {
			block,
			group,
			updateArgs: (args, id, timestamp) => {
				// Replay stamps the read with the original wire time: the span's start survives
				// a rebuild instead of collapsing into the replay burst.
				if (timestamp !== undefined) {
					replayed = true;
					if (timestamp < span.mountedAt) span.mountedAt = timestamp;
				}
				group.updateArgs(isRecord(args) ? args : {}, id, timestamp);
			},
			updateStreamPreview: () => {},
			updateResult: (result, partial, id) => {
				group.updateResult(result, partial, id);
				if (!partial) lastResultAt = Math.max(lastResultAt ?? 0, result.timestamp ?? Date.now());
			},
			// A group shows each read's state through its result.
			setArgsComplete: () => {},
			setExecutionStarted: () => {},
			parkAsBackground: () => {},
			seal: () => {
				// A live seal with a read still pending is its abort: that ends the group now.
				const aborted = !replayed && untrack(group.entries).some(read => read.status === "pending");
				noteSpanSettle(block, () => (aborted ? Date.now() : lastResultAt));
				group.seal();
				if (!group.repairing) this.#settle(block);
			},
		};
		this.register(block, { kind: "tool", tool: pending });
		this.#tuckable(block, force => group.tuck(force));
		transcript.remember(block, () => {
			const keys = group.entries().map(read => `read-group:${read.id}`);
			const unattached = group.unattached();
			if (unattached) for (const id of unattached.keys()) keys.push(`read-group:${id}`);
			return keys;
		});
		return pending;
	}

	// ─── `!` / `$` runs ─────────────────────────────────────────────────────

	presentExecRun(
		run: ExecRun,
		options?: { readonly deferred?: boolean; readonly recorded?: BashExecutionMessage | PythonExecutionMessage },
	): ExecRunPresentation {
		const transcript = this.#host.shell.transcript;
		const recorded = options?.recorded;
		const materialize = recorded !== undefined && run.status() === "running";
		if (recorded) {
			const showImages = this.#host.display.showImages.peek();
			if (transcript.repairing && !options?.deferred) {
				const block = transcript.reuse(messageKey(recorded), candidate => {
					const prior = (candidate as EntryTagged)[kExecRun];
					if (
						!prior ||
						prior.run.status() === "running" ||
						prior.message.peek() === prior.provisional ||
						!Bun.deepEquals(prior.message.peek(), recorded, true)
					)
						return false;
					if (
						prior.run.kind !== run.kind ||
						prior.run.source !== run.source ||
						prior.run.language !== run.language ||
						prior.run.excluded !== run.excluded ||
						prior.run.pty()
					)
						return false;
					if (recorded.role === "bashExecution" && prior.run.completion()?.showImages !== showImages) return false;
					// History runs materialized from this exact record already have the canonical rows. A
					// live completion can differ (more lines than the persisted tail, extra notices, etc).
					if (prior.restoredFrom === prior.message.peek() && materialize) return true;
					if (run.status() === "running") restoreExecRun(run, recorded, showImages);
					return sameCompletedRun(prior.run, run);
				});
				if (block) {
					const prior = (block as EntryTagged)[kExecRun]!;
					return { block, record: message => prior.message.set(message) };
				}
			}
			if (run.status() === "running") restoreExecRun(run, recorded, showImages);
		}
		const first = recorded ?? provisionalMessage(run);
		const message = signal(first);
		const pending: PendingRun = {
			run,
			message,
			provisional: recorded ? undefined : first,
			restoredFrom: materialize ? recorded : undefined,
		};
		let block: TranscriptBlock | undefined;
		if (options?.deferred) {
			this.#pendingRuns.push(pending);
			this.#host.pendingShellRuns.push(
				mountNode(
					() => <col role="omp.pending-run">{this.#runFace(run, message, () => undefined)}</col>,
					"A shell run",
				),
			);
		} else {
			block = this.#mountRun(pending);
		}
		return { block, record: recorded => message.set(recorded) };
	}

	/** Move the runs deferred while the agent streamed into the transcript. */
	flushPendingExecRuns(): void {
		const runs = this.#pendingRuns;
		this.#pendingRuns = [];
		this.#host.pendingShellRuns.clear();
		for (const pending of runs) this.#mountRun(pending);
	}

	/** Drop the deferred runs (a session switch). */
	clearPendingExecRuns(): void {
		this.#pendingRuns = [];
		this.#host.pendingShellRuns.clear();
	}

	#mountRun(pending: PendingRun): TranscriptBlock {
		const { run, message } = pending;
		// A history record (no provisional message) is a replayed run.
		const recorded = pending.provisional === undefined;
		const packed = signal(false);
		const factory = () => {
			effect(() => {
				if (run.status() !== "running") {
					// Lazy like the settle: the block is not assigned while its factory runs.
					queueMicrotask(() => noteSpanSettle(block, () => Date.now()));
					this.#settleSoon(() => block);
				}
			});
			return this.#runFace(run, message, () => block, packed);
		};
		const block = this.#mount(factory, { compact: packed });
		this.register(block, { kind: "exec", run });
		// A live run spans its mount to its end. A replayed one is known only by its record,
		// stamped as it finished: a point at that time, not a run ending at the rebuild.
		const at = message.peek().timestamp;
		(block as EntryTagged)[kSpan] = recorded ? { mountedAt: at, settledAt: at } : { mountedAt: at };
		this.#tuckable(block, force => run.tuck(force));
		(block as EntryTagged)[kExecRun] = pending;
		this.#host.shell.transcript.remember(block, () =>
			message.peek() !== pending.provisional && run.status() !== "running" ? messageKey(message.peek()) : undefined,
		);
		return block;
	}

	/**
	 * A `!`/`$` run's face; `block` is its transcript block once mounted (none while deferred), and
	 * `packed` follows whether presenters draw it compact or hidden.
	 */
	#runFace(
		run: ExecRun,
		message: Signal<BashExecutionMessage | PythonExecutionMessage>,
		block: () => TranscriptBlock | undefined,
		packed?: Signal<boolean>,
	): JSXNode {
		const { display } = this.#host;
		effect(() => {
			const value = display.toolOutputExpanded();
			untrack(() => run.setExpanded(value));
		});
		const presented = computed(() => messageBlock(message()));
		const presentation = computed(() => this.presentationOf(presented()));
		this.#watchPresentation(block, presentation);
		return (
			<PresentedBlockNode
				block={presented}
				presentation={presentation}
				expanded={run.expanded}
				onToggle={collapsed => run.toggle(collapsed)}
				activityVisible={() => display.toolActivity() !== "hidden"}
				{...(packed ? { packed } : {})}
			>
				<ExecRunBlock run={run} />
			</PresentedBlockNode>
		);
	}

	/** Mount a transcript block, before `options.before` when given, else at the end. */
	#mount(
		factory: () => JSXNode,
		options: BlockOptions & { readonly before?: TranscriptBlock | undefined },
	): TranscriptBlock {
		const { before, ...rest } = options;
		const transcript = this.#host.shell.transcript;
		return before ? transcript.insertBefore(before, factory, rest) : transcript.append(factory, rest);
	}

	#settle(block: TranscriptBlock): void {
		this.#host.shell.transcript.settle(block);
	}

	/** Settle a block from inside its own factory, where it is not assigned yet. */
	#settleSoon(block: () => TranscriptBlock): void {
		queueMicrotask(() => this.#settle(block()));
	}
}

/** `PresentedBlock` over a block that may change (a run the session records later). */
function PresentedBlockNode(props: {
	readonly block: () => Parameters<typeof PresentedBlock>[0]["block"];
	readonly presentation: () => TranscriptPresentation;
	readonly expanded: () => boolean;
	readonly onToggle: (collapsed: boolean) => void;
	readonly activityVisible: () => boolean;
	/** Set while the block draws compact or hidden: its transcript block then packs against compact neighbours. */
	readonly packed?: Signal<boolean>;
	readonly children: JSXNode;
}): JSXNode {
	const packed = props.packed;
	if (packed)
		effect(() => {
			const value = presentedMode(props.block(), props.presentation(), props.expanded()) !== "full";
			untrack(() => packed.set(value));
		});
	return () => (
		<PresentedBlock
			block={props.block()}
			presentation={props.presentation}
			expanded={props.expanded}
			onToggle={props.onToggle}
			activityVisible={props.activityVisible}
		>
			{props.children}
		</PresentedBlock>
	);
}

/** Event blocks mounted so far: the counter behind their process-unique ids. */
let nextEventId = 0;

/** omp's own notice for `event`, folding with `fold`; a TTSR notice lists the rules `event` has now. */
function eventFace(
	event: Accessor<TranscriptEvent>,
	fold: { readonly expanded: Accessor<boolean>; readonly toggle: (collapsed: boolean) => void },
	visible: Accessor<boolean>,
): JSXNode {
	const first = untrack(event);
	if (first.type === "todo_reminder")
		return (
			<TodoReminder todos={first.todos} attempt={first.attempt} maxAttempts={first.maxAttempts} visible={visible} />
		);
	const rules = () => {
		const current = event();
		return current.type === "ttsr_triggered" ? current.rules : first.rules;
	};
	return (
		<TtsrNotice
			rules={rules}
			expanded={fold.expanded}
			onToggle={expanded => fold.toggle(!expanded)}
			visible={visible}
		/>
	);
}

/**
 * A presenters' answer as a tool card's presentation (a string label or row loses its control
 * sequences); without an answer the call draws as `display.toolActivity` says.
 */
function toolPresentation(answer: TranscriptPresentation, mode: ToolActivityMode): ToolPresentation {
	if (answer === undefined) return mode === "concise" ? "concise" : "full";
	if (answer === "full") return "full";
	if (answer === "hidden" || answer === "compact") return answer;
	const { label, rows } = answer.compact;
	return {
		compact: {
			...(label !== undefined ? { label: plainText(label) } : {}),
			...(rows ? { rows: rows.map(plainText) } : {}),
		},
	};
}

/** `text` without control sequences when a string; spans keep their theme tokens. */
function plainText(text: TspText): TspText {
	return typeof text === "string" ? stripEscapes(text) : text;
}

/** Collapse-older on a notice's own fold: only a forced pass closes one the user opened. */
function tuckFold(force: boolean, fold: CardExpansion | undefined): boolean {
	if (!force || !fold || !untrack(fold.expanded)) return false;
	fold.toggle(true);
	return true;
}

/** A prompt the user sent: a synthetic turn or a parent's IRC message only continues the work. */
function isUserPrompt(message: AgentMessage): boolean {
	return message.role === "user" && !message.synthetic && !message.parentIrc;
}

/**
 * A turn's work time: its earliest start to its latest settle over the blocks it draws and the
 * members its fold rows stow; undefined when nothing in it carries a settled time.
 */
function turnTime(
	blocks: readonly TranscriptBlock[],
	groups: ReadonlyMap<TranscriptBlock, FoldGroupHandle>,
): number | undefined {
	let start = Number.POSITIVE_INFINITY;
	let end = Number.NEGATIVE_INFINITY;
	const visit = (block: TranscriptBlock): void => {
		const time = (block as EntryTagged)[kSpan];
		if (time !== undefined) {
			start = Math.min(start, time.mountedAt);
			if (time.settledAt !== undefined) end = Math.max(end, time.settledAt);
		}
		const group = groups.get(block);
		if (group !== undefined) for (const member of group.members) visit(member.block);
	};
	for (const block of blocks) visit(block);
	return end >= start ? end - start : undefined;
}

/**
 * Close a block's span time once (the first final result, the call's return into the
 * background or the seal wins; a later frame of a parked card does not move it).
 */
function noteSpanSettle(block: TranscriptBlock, settledAt: () => number | undefined): void {
	const time = (block as EntryTagged)[kSpan];
	if (!time || time.settledAt !== undefined) return;
	const at = settledAt();
	if (at !== undefined) (block as EntryTagged)[kSpan] = { mountedAt: time.mountedAt, settledAt: at };
}
/**
 * How long a live `todo` result keeps its card live for its completion strike: at most the strike's
 * frames plus one from the list's first paint, which lands a frame later.
 */
const TODO_STRIKE_HOLD_MS = (TODO_STRIKE_TOTAL_FRAMES + 2) * TODO_STRIKE_FRAME_MS;

/** Whether a final `todo` result completed tasks (its card strikes them through). */
function completesTasks(result: ToolCallResult): boolean {
	const details = result.details;
	return (
		result.isError !== true &&
		isRecord(details) &&
		Array.isArray(details.completedTasks) &&
		details.completedTasks.length > 0
	);
}

/** An extension tool's render hooks, when it has any. */
function legacyRenderer(tool: AgentTool | undefined): LegacyToolRenderer | undefined {
	const hooks = tool as (AgentTool & Partial<LegacyToolRenderer>) | undefined;
	if (!hooks?.renderCall && !hooks?.renderResult) return undefined;
	return {
		...(hooks.renderCall ? { renderCall: hooks.renderCall.bind(hooks) } : {}),
		...(hooks.renderResult ? { renderResult: hooks.renderResult.bind(hooks) } : {}),
		...(hooks.mergeCallAndResult !== undefined ? { mergeCallAndResult: hooks.mergeCallAndResult } : {}),
	};
}

/** Lookup of the tools a bash run's tool commands dispatch to (the tool's session state). */
function toolCommandResolver(
	tool: AgentTool | undefined,
): ((name: string) => ToolCommandMounted | undefined) | undefined {
	const session = (tool as { session?: { toolCommands?: { resolve?: (name: string) => unknown } } } | undefined)
		?.session;
	const resolve = session?.toolCommands?.resolve;
	if (!resolve) return undefined;
	return name => {
		const mounted = resolve(name) as (Partial<LegacyToolRenderer> & { label?: string }) | undefined;
		if (!mounted) return undefined;
		const legacy = mounted.renderCall || mounted.renderResult ? legacyRenderer(mounted as AgentTool) : undefined;
		const presenter = toolPresenter(name);
		return {
			...(mounted.label ? { label: mounted.label } : {}),
			...(presenter ? { presenter } : {}),
			...(legacy ? { legacy } : {}),
		};
	};
}

/** Project exactly the output and completion notes an immutable session record restores. */
function restoreExecRun(
	run: ExecRun,
	message: BashExecutionMessage | PythonExecutionMessage,
	showImages: boolean,
): void {
	if (message.output) run.appendOutput(message.output);
	run.setComplete(message.exitCode, message.cancelled, {
		truncation: message.meta?.truncation,
		artifactError: message.meta?.artifactError,
		...(message.role === "bashExecution"
			? { minimized: message.meta?.minimized, images: message.images, showImages }
			: {}),
	});
}

/** Compare what the settled node draws; expansion and the actual live elapsed time stay local. */
function sameCompletedRun(left: ExecRun, right: ExecRun): boolean {
	const a = left.completion();
	const b = right.completion();
	return (
		left.status() === right.status() &&
		left.exitCode() === right.exitCode() &&
		Bun.deepEquals(left.lines(), right.lines()) &&
		Bun.deepEquals(a?.images, b?.images) &&
		Bun.deepEquals(a?.truncation, b?.truncation) &&
		Bun.deepEquals(a?.minimized, b?.minimized) &&
		Bun.deepEquals(a?.artifactError, b?.artifactError)
	);
}

/** The message a run stands for until the session records it. */
function provisionalMessage(run: ExecRun): BashExecutionMessage | PythonExecutionMessage {
	return run.kind === "bash"
		? {
				role: "bashExecution",
				command: run.source,
				output: "",
				exitCode: undefined,
				cancelled: false,
				truncated: false,
				timestamp: Date.now(),
				excludeFromContext: run.excluded,
			}
		: {
				role: "pythonExecution",
				code: run.source,
				output: "",
				exitCode: undefined,
				cancelled: false,
				truncated: false,
				timestamp: Date.now(),
				excludeFromContext: run.excluded,
			};
}
