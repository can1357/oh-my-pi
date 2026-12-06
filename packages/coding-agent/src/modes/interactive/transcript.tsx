/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The live transcript blocks the interactive mode presents: assistant
 * replies, tool calls (cards, read groups, reply writes) and user `!`/`$`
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
	type Host,
	type JSXNode,
	onCleanup,
	type Signal,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { TspCardStatus, TspText } from "@oh-my-pi/pi-wire";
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
import {
	foldedHeads,
	joinsToolRun,
	type RunItem,
	type RunMember,
	runSummary,
	sameRunItem,
	sameRuns,
	type ToolRun,
	toolRuns,
	type UsageMark,
} from "./tool-runs";
import { UsageRow, type UsageRowProps } from "../../ui/overlays/panels/usage-row";
import { isReplyWrite, replyDisplayMessage } from "../../session/transcript/reply-write";
import { messageBlock, readTranscriptPresentation } from "../../session/transcript/transcript-presentation";
import { capturePage } from "../../tools/browser/page-shot";
import { type SpotlightDetails, spotlightDetails } from "../../tools/details/spotlight";
import { TODO_STRIKE_FRAME_MS, TODO_STRIKE_TOTAL_FRAMES } from "../../tools/details/todo";
import { isWaitingPollDetails } from "../../tools/details/wait";
import { presentShellInspector } from "../../ui/apps/shell-visualizer";
import "../../ui/tools";
// The terminal looks of what the presenter mounts (tool presenters register their own).
import "../../ui/styles/messages";
import "../../ui/styles/tools";
import "../../ui/styles/transcript/exec-run";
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
import { actionKey } from "../../ui/keys/hints";
import { cardExpansion } from "../../ui/transcript/expansion";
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
import { providerDisplayData } from "../../ui/transcript/provider-text";
import { ThinkingRateMeter } from "../../session/transcript/thinking-speed";
import { ReadGroup, ReadGroupBlock, readBlock, type ReadResult, type ReadStatus } from "../../ui/transcript/read-group";
import { ToolBlock, ToolCall, type ToolCallResult, type ToolPresentation } from "../../ui/transcript/tool-block";
import { fileChangeCalls } from "../../session/transcript/file-change-calls";
import { TodoReminder, TtsrNotice } from "../../ui/transcript/messages/notices";
import { type MessageFaceEnv, type MessageFaceOptions, messageFace } from "./messages";
import type {
	AssistantView,
	ExecRunPresentation,
	PendingTool,
	PresentAssistantOptions,
	ToolCallSpec,
	TranscriptEntry,
} from "../types";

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
	/** Show bash commands through the shell engine's presentation (`display.shellVisualization`). */
	readonly shellVisualization: Signal<boolean>;
	/** `mcp.renderMarkdownResults`. */
	readonly mcpMarkdown: Signal<boolean>;
	/** `read.toolResultPreview`. */
	readonly readPreview: Signal<boolean>;
}

/** What the presenter needs from the interactive mode. */
export interface PresenterHost {
	/**
	 * Where blocks mount (`transcript`), the host whose scrollback a changed presentation replays
	 * (none: no scrollback), and where a block opens a page of its own (a bash card's inspector).
	 */
	readonly shell: Pick<Shell, "transcript" | "host" | "overlays" | "size" | "native">;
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
	/** The session's fleet: task rows unfold as threads, prose mentions of its items become chips. */
	readonly fleet?: FleetView;
	/** What message faces read (prompts, custom messages, summaries). */
	readonly messages: MessageFaceEnv;
}

const kEntry = Symbol("omp.transcriptEntry");

/** A block tagged with what it shows. */
interface EntryTagged extends TranscriptBlock {
	[kEntry]?: TranscriptEntry;
}

/** A deferred run and the block that shows it until the turn ends. */
interface PendingRun {
	readonly run: ExecRun;
	readonly message: Signal<BashExecutionMessage | PythonExecutionMessage>;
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
	#pendingRuns: PendingRun[] = [];
	/** The last prompt drawn with no reply after it yet: the next reply's opening emoji reacts on it. */
	#reactionTarget: Signal<string | undefined> | undefined;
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

	/** What each block is to the tool runs around it; a block without one ends a run. */
	readonly #runItems = new WeakMap<TranscriptBlock, Accessor<RunItem>>();
	/** Bumped when a block's item is recorded: the block is listed before its mount returns. */
	readonly #runItemsRevision = signal(0);
	/**
	 * Runs the user opened in Tern, by a member, until the mode or the transcript-wide expand state next
	 * changes. Weak: a block the transcript dropped (`/clear`, a rebuild) is not kept alive by its member.
	 */
	#openedRuns = new WeakSet<RunMember>();
	/** Whether {@link #openedRuns} may name a member (a weak set cannot say). */
	#anyOpened = false;
	/** Bumped when a run opens or the opened runs fold again. */
	readonly #openedRevision = signal(0);
	/** A member's last drawn form: what it keeps while a staged rebuild holds its block out of the list. */
	readonly #lastGrouped = new WeakMap<RunMember, ToolPresentation>();
	readonly #runs: Accessor<ReadonlyMap<RunMember | UsageMark, ToolRun>>;
	/** The heads of the runs that fold into their summary row: decided once per run, not once per member. */
	readonly #foldedHeads: Accessor<ReadonlySet<RunMember>>;
	/** Read call ids currently folded into a grouped run (their assistant-attached media stays hidden until unfolded). */
	readonly #foldedReads: Accessor<ReadonlySet<string>>;
	/** Refcounted read call ids owned by mounted read groups, for O(1) `#hasRead`. */
	readonly #readIdCounts = new Map<string, number>();
	readonly #readGroupsRevision = signal(0);

	constructor(host: PresenterHost) {
		this.#host = host;
		this.#runs = computed(
			(): ReadonlyMap<RunMember | UsageMark, ToolRun> => {
				if (host.display.toolActivity() !== "grouped") return new Map();
				this.#runItemsRevision();
				return toolRuns(host.shell.transcript.blocks().map(block => this.#runItems.get(block)?.() ?? "break"));
			},
			{ equals: sameRuns },
		);
		this.#foldedHeads = computed((): ReadonlySet<RunMember> => {
			this.#openedRevision();
			return foldedHeads(this.#runs(), member => this.#openedRuns.has(member));
		});
		this.#foldedReads = computed(
			(): ReadonlySet<string> => {
				const ids = new Set<string>();
				if (host.display.toolActivity() !== "grouped" || host.display.toolOutputExpanded()) return ids;
				const seen = new Set<ToolRun>();
				for (const run of this.#runs().values()) {
					if (seen.has(run)) continue;
					seen.add(run);
					if (!this.#folded(run)) continue;
					for (const member of run) if (member.id !== undefined && member.tool === "read") ids.add(member.id);
				}
				return ids;
			},
			{ equals: sameStringSet },
		);
		// Runs opened in Tern fold again whenever the mode changes, even when the expand state does not.
		effect(() => {
			host.display.toolActivity();
			untrack(() => this.#closeRuns());
		});
	}

	/** How a call no extension presenter answered for draws in the current mode. */
	#stockPresentation(member: RunMember): ToolPresentation {
		const mode = this.#host.display.toolActivity();
		if (mode !== "grouped") return mode === "concise" ? "concise" : "full";
		if (this.#host.display.toolOutputExpanded()) return "concise";
		const run = this.#runs().get(member);
		// A staged rebuild lists only its own blocks: the shown ones keep their rows until it commits.
		if (!run) return (this.#host.shell.transcript.staged ? this.#lastGrouped.get(member) : undefined) ?? "concise";
		const shown = this.#groupedPresentation(member, run);
		this.#lastGrouped.set(member, shown);
		return shown;
	}

	#groupedPresentation(member: RunMember, run: ToolRun): ToolPresentation {
		if (!this.#folded(run)) return "concise";
		if (run[0] !== member) return "hidden";
		const onOpen = (): void => this.#openRun(member);
		return {
			compact: { ...runSummary(run, this.#host.shell.native() ? "" : actionKey("app.tools.expand")), onOpen },
		};
	}

	/**
	 * Whether `run` folds. A run is told apart by its head: `#runs` keeps a value that compares equal under
	 * {@link sameRuns} without keeping its arrays, so nothing may be keyed by the array.
	 */
	#folded(run: ToolRun): boolean {
		return this.#foldedHeads().has(run[0]!);
	}

	/** The user opened the run `member` heads: its calls draw as their own rows until the next fold. */
	#openRun(member: RunMember): void {
		this.#openedRuns.add(member);
		this.#anyOpened = true;
		this.#openedRevision.set(this.#openedRevision.peek() + 1);
	}

	/** Ctrl+O or a mode switch: every run folds again. */
	#closeRuns(): void {
		if (!this.#anyOpened) return;
		this.#openedRuns = new WeakSet();
		this.#anyOpened = false;
		this.#openedRevision.set(this.#openedRevision.peek() + 1);
	}

	/** Whether `member` draws inside its run's one summary row, as the row itself or folded behind it. */
	#inRunRow(member: RunMember): boolean {
		if (this.#host.display.toolOutputExpanded()) return false;
		const stock = this.#stockPresentation(member);
		return stock === "hidden" || typeof stock === "object";
	}

	/** Whether read `id` belongs to a mounted read group. */
	#hasRead(id: string): boolean {
		this.#readGroupsRevision();
		return this.#readIdCounts.has(id);
	}

	/** A request's usage row: it folds with the run of the calls above it. */
	presentUsage(props: UsageRowProps): TranscriptBlock {
		const { display, shell } = this.#host;
		const mark: UsageMark = { usage: true };
		let last = false;
		const block = this.#mount(() => {
			const hidden = computed(() => {
				if (display.toolActivity() !== "grouped" || display.toolOutputExpanded()) return false;
				const run = this.#runs().get(mark);
				// As for a call: a staged rebuild lists only its own blocks.
				last = run ? this.#folded(run) : shell.transcript.staged && last;
				return last;
			});
			this.#watchGrouped(() => block, hidden);
			return (
				<col hidden={() => hidden() || undefined}>
					<UsageRow {...props} />
				</col>
			);
		}, {});
		this.#joinRuns(block, () => mark);
		this.#settle(block);
		return block;
	}

	/** Replay history when a grouped row of `block` changes after it reached scrollback. */
	#watchGrouped(block: () => TranscriptBlock | undefined, shown: Accessor<unknown>): void {
		const { display } = this.#host;
		let last: string | undefined;
		effect(() => {
			const folded = display.toolActivity() === "grouped" && !display.toolOutputExpanded();
			const key = folded ? JSON.stringify(shown()) : undefined;
			if (key !== undefined && last !== undefined && key !== last) {
				const own = untrack(block);
				if (own && untrack(() => this.#host.shell.transcript.retired(own))) this.#oweReplay();
			}
			last = key;
		});
	}

	/** Record what `block` is to the tool runs around it. */
	#joinRuns(block: TranscriptBlock, item: Accessor<RunItem>): void {
		this.#runItems.set(block, item);
		this.#runItemsRevision.set(this.#runItemsRevision.peek() + 1);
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

	// ─── Assistant replies ──────────────────────────────────────────────────

	presentAssistant(message?: AssistantMessage, options?: PresentAssistantOptions): AssistantView {
		const { display } = this.#host;
		// A reply reacts on the prompt right above it; a later reply has another before it.
		const reactionTarget = this.#reactionTarget;
		this.#reactionTarget = undefined;
		const signals = {
			message: signal<AssistantMessage | undefined>(message),
			transient: signal(false),
			finalized: signal(message !== undefined),
			linkTargets: signal<ReadonlyMap<string, string>>(options?.linkTargets ?? this.#host.linkTargets()),
			toolResultMedia: signal<ReadonlyMap<string, ToolResultMedia>>(new Map()),
			cacheInvalidation: signal<AssistantView["cacheInvalidation"] extends Signal<infer T> ? T : never>(undefined),
			servedModelMismatch:
				signal<AssistantView["servedModelMismatch"] extends Signal<infer T> ? T : never>(undefined),
			turnUsage: signal<AssistantView["turnUsage"] extends Signal<infer T> ? T : never>(undefined),
			rewound: signal(false),
			errorPinned: signal(false),
			errorExpanded: signal(false),
			request: signal<RequestTrace | undefined>(undefined),
		};
		const thinkingRate = signal(0);
		const drawn = signal(false);
		let lastFoldedReads: ReadonlySet<string> = new Set();
		const visibleToolMedia = (): ReadonlyMap<string, ToolResultMedia> => {
			const raw = signals.toolResultMedia();
			if (raw.size === 0) return raw;
			const current = this.#foldedReads();
			if (!this.#host.shell.transcript.staged) lastFoldedReads = current;
			const folded = this.#host.shell.transcript.staged && lastFoldedReads.size > 0 ? lastFoldedReads : current;
			if (folded.size === 0) return raw;
			let filtered: Map<string, ToolResultMedia> | undefined;
			for (const id of raw.keys()) {
				if (folded.has(id)) {
					if (!filtered) filtered = new Map(raw);
					filtered.delete(id);
				}
			}
			return filtered ?? raw;
		};
		const sessionManager = this.#host.viewSession.sessionManager;
		const model: AssistantMessageModel = {
			message: signals.message,
			obfuscator: this.#obfuscator,
			wireRefs: this.#wireRefs,
			transient: signals.transient,
			finalized: signals.finalized,
			hideThinking: display.hideThinking,
			expandThinking: display.expandThinkingBlocks,
			proseOnlyThinking: display.proseOnlyThinking.peek(),
			showImages: display.showImages,
			renderSvg: display.renderSvg,
			renderEmbeds: display.renderEmbeds,
			figureCell: display.figureCell,
			figureRows: display.figureRows,
			embedHost: { cwd: () => sessionManager.getCwd(), capturePage },
			showToolResultImages: () => display.toolActivity() !== "hidden",
			onDrawn: value => drawn.set(value),
			tableCharts: display.tableCharts,
			toolResultMedia: visibleToolMedia,
			linkTargets: signals.linkTargets,
			...(options?.tone ? { tone: options.tone } : {}),
			errorExpanded: () => signals.errorExpanded() || display.toolOutputExpanded(),
			errorPinned: signals.errorPinned,
			cacheInvalidation: signals.cacheInvalidation,
			servedModelMismatch: signals.servedModelMismatch,
			turnUsage: signals.turnUsage,
			rewound: signals.rewound,
			request: signals.request,
			requestExpanded: display.toolOutputExpanded,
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
			...(reactionTarget
				? { onReaction: (emoji: string | undefined) => reactionTarget.set(emoji) }
				: { reacts: false }),
			...(this.#host.onAssistantAction
				? {
						onAction: (act: string, copyText?: string) =>
							this.#host.onAssistantAction?.(act, signals.message.peek(), copyText),
					}
				: {}),
		};
		const factory = () => {
			// The reply settles once nothing streams into it any more.
			effect(() => {
				if (signals.finalized()) this.#settleSoon(() => view.block);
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
			this.#watchGrouped(
				() => block,
				() => [...visibleToolMedia().keys()],
			);
			return <AssistantMessageBlock model={model} />;
		};
		const block = this.#mount(factory, { before: options?.before });
		this.#joinRuns(block, () => {
			if (drawn()) return "break";
			// An image-only read replayed without a read group draws its image on the assistant block alone.
			if (display.toolActivity() !== "hidden" && display.showImages()) {
				for (const id of signals.toolResultMedia().keys()) {
					if (!this.#hasRead(id)) return "break";
				}
			}
			return "gap";
		});
		const view: AssistantView = {
			block,
			model,
			...signals,
			setToolResultMedia: (toolCallId, media) =>
				signals.toolResultMedia.update(current => new Map(current).set(toolCallId, media)),
		};
		this.register(block, { kind: "assistant", view });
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
		const face = messageFace(message, this.#host.messages, options);
		if (!face) return undefined;
		const { display } = this.#host;
		if (face.reaction) this.#reactionTarget = face.reaction;
		const presented = face.presented;
		const packed = signal(false);
		let runItem: Accessor<RunItem> | undefined;
		const factory = presented
			? () => {
					const fold = cardExpansion(display.toolOutputExpanded);
					const blockModel = messageBlock(presented);
					const presentation = computed(() => this.presentationOf(blockModel));
					runItem = () => presentedRunItem(blockModel, presentation(), fold.expanded());
					this.#watchPresentation(() => block, presentation);
					return (
						<PresentedBlockNode
							block={() => messageBlock(presented)}
							presentation={presentation}
							expanded={fold.expanded}
							onToggle={fold.toggle}
							activityVisible={() => display.toolActivity() !== "hidden"}
							packed={packed}
						>
							{face.face({ expanded: fold.expanded, onToggle: expanded => fold.toggle(!expanded) })}
						</PresentedBlockNode>
					);
				}
			: face.face;
		const own = face.compact;
		const compact = presented ? (own ? () => packed() || own() : packed) : own;
		const block = this.#mount(factory, {
			before: options?.before,
			prompt: message.role === "user" && !message.synthetic && !message.parentIrc,
			...(compact ? { compact } : {}),
		});
		if (presented) this.#joinRuns(block, () => runItem?.() ?? "break");
		this.register(block, { kind: "message", message });
		if (!options?.live) this.#settle(block);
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
		let runItem: Accessor<RunItem> | undefined;
		const factory = () => {
			const fold = cardExpansion(display.toolOutputExpanded);
			const presentation = computed(() => this.presentationOf(presented()));
			runItem = () => presentedRunItem(presented(), presentation(), fold.expanded());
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
		this.#joinRuns(block, () => runItem?.() ?? "break");
		this.#settle(block);
		return block;
	}

	// ─── Tool calls ─────────────────────────────────────────────────────────

	presentToolCall(spec: ToolCallSpec, options?: { readonly before?: TranscriptBlock }): PendingTool {
		const builtIn = this.#host.viewSession.hasBuiltInTool(spec.name);
		const pending =
			builtIn && isReplyWrite(spec.name, spec.args) === true
				? this.#presentReplyWrite(spec, options?.before)
				: this.#presentCard(spec, builtIn, options?.before);
		this.register(pending.block, { kind: "tool", tool: pending });
		return pending;
	}

	#presentCard(
		spec: ToolCallSpec,
		builtIn: boolean,
		before: TranscriptBlock | undefined,
		derived = false,
	): PendingTool {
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
		const fleet = (spec.name === "task" || spec.name === "wait") && builtIn ? this.#host.fleet : undefined;
		if (editMode || fleet) call.setRenderContext({ ...(editMode ? { editMode } : {}), ...(fleet ? { fleet } : {}) });
		const presentedId = signal(spec.id);
		const member: RunMember = {
			tool: call.name,
			label: call.label,
			args: call.facts.args,
			status: call.status,
			...(derived ? { derived } : {}),
		};
		// Built in the factory, so the block's owner disposes them with it.
		let runItem: Accessor<RunItem> | undefined;
		// A live `todo` result strikes the tasks it completed through on the spinner clock, which the
		// look plays only while the block is live: the card holds its settle for the strike while it
		// draws its look (not with tool activity hidden or a compact presentation). A replayed one
		// (its result dated by history) does not hold (a rebuild would pin the transcript behind it).
		const striking = spec.name === "todo" ? signal(false) : undefined;
		let strikeEnd: Timer | undefined;
		const factory = () => {
			// The call is made outside the block's scope: it goes when the block does.
			onCleanup(() => call.dispose());
			const answer = computed(() => {
				const result = call.facts.result();
				return this.presentationOf({
					type: "toolCall",
					id: presentedId(),
					toolName: call.name,
					args: call.facts.args(),
					...(result ? { result } : {}),
					isError: result?.isError === true,
					// What omp's own card draws: a viewport-only Bash card shows its job frames as static
					// results, so a presenter sees no partial-to-final flip when its rows reach scrollback.
					isPartial: result === undefined || call.facts.partial(),
				});
			});
			// A card opened by itself draws in full, so it ends its run (as an opened read does).
			runItem = computed(() => (call.facts.fold() === false ? "break" : callRunItem(answer(), member)));
			const shown = computed(() => toolPresentation(answer(), () => this.#stockPresentation(member)), {
				equals: samePresentation,
			});
			if (striking) {
				const facts = call.facts;
				holdSettle(() => striking() && facts.activityVisible() && facts.presentation() === "full");
				onCleanup(() => clearTimeout(strikeEnd));
			}
			effect(() => {
				const value = display.toolOutputExpanded();
				display.toolActivity();
				untrack(() => {
					call.setExpanded(value);
					if (value) this.#closeRuns();
				});
			});
			effect(() => {
				const value = display.toolActivity() !== "hidden";
				untrack(() => call.setActivityVisible(value));
			});
			effect(() => {
				const value = display.showImages();
				untrack(() => call.setShowImages(value));
			});
			effect(() => {
				const presentation = shown();
				untrack(() => call.setPresentation(presentation));
			});
			this.#watchPresentation(() => block, answer);
			this.#watchGrouped(() => block, shown);
			// The Spotlight notice of a shaped result rides after its card (native only: the terminal draws nothing)
			// and folds into a run's summary row with it.
			const notice = (): JSXNode => {
				const result = call.facts.result();
				return result && !call.facts.partial() ? this.#spotlightNotice(call.id, result, member) : undefined;
			};
			return [<ToolBlock call={call} />, notice];
		};
		const block = this.#mount(factory, { before, compact: () => call.facts.presentation() !== "full" });
		this.#joinRuns(block, () => runItem?.() ?? "break");
		const settleIfFinal = (result: ToolCallResult, partial: boolean): void => {
			if (partial) return;
			if (spec.name === "wait" && result.isError !== true && isWaitingPollDetails(result.details)) return;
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
			},
			setArgsComplete: () => call.setArgsComplete(),
			setExecutionStarted: (_toolCallId, at) => call.setExecutionStarted(at),
			parkAsBackground: () => call.parkAsBackground(),
			seal: () => {
				call.seal();
				this.#settle(block);
			},
			rename: newId => presentedId.set(newId),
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
		const drawn = new Set<string>();
		for (const block of untrack(shell.transcript.blocks)) {
			const entry = this.transcriptEntry(block);
			if (entry?.kind === "tool" && entry.tool.call) drawn.add(entry.tool.call.id);
		}
		for (const change of changes) {
			if (drawn.has(change.id)) continue;
			const spec: ToolCallSpec = {
				name: change.name,
				args: change.args,
				// The built-in's card (its label, edit mode) even when an extension tool took the name.
				tool: viewSession.hasBuiltInTool(change.name) ? viewSession.getToolByName(change.name) : undefined,
				id: change.id,
				cwd: viewSession.sessionManager.getCwd(),
				...(at !== undefined ? { timestamp: at } : {}),
			};
			// The built-in presenter: the change carries the built-in's details.
			const pending = this.#presentCard(spec, true, undefined, true);
			this.register(pending.block, { kind: "tool", tool: pending });
			pending.setExecutionStarted(change.id, at);
			pending.updateResult(change.result, false, change.id, at);
			pending.seal();
		}
	}

	/** A built-in `write` to a reply URL: its content drawn as assistant prose. */
	#presentReplyWrite(spec: ToolCallSpec, before: TranscriptBlock | undefined): PendingTool {
		const view = this.presentAssistant(undefined, before ? { before } : {});
		const show = (args: unknown) => {
			const content = isRecord(args) && typeof args.content === "string" ? args.content : "";
			view.message.set(replyDisplayMessage(content));
		};
		show(spec.args);
		view.transient.set(true);
		return {
			block: view.block,
			reply: view,
			updateArgs: show,
			updateStreamPreview: () => {},
			updateResult: (result, partial) => {
				if (partial) return;
				view.transient.set(false);
				if (result.isError) {
					const text = result.content.map(part => part.text ?? "").join("");
					const current = view.message.peek();
					view.message.set(replyDisplayMessage(textOf(current), text || "Write failed"));
				}
				view.finalized.set(true);
			},
			setArgsComplete: () => view.transient.set(false),
			setExecutionStarted: () => {},
			parkAsBackground: () => {},
			seal: () => {
				view.transient.set(false);
				view.finalized.set(true);
			},
		};
	}

	/**
	 * The Spotlight notice of call `toolCallId`'s final result, when shaping cut or held it back. It rides
	 * with `member`'s row: a call folded into a run's summary row takes its notice along.
	 */
	#spotlightNotice(toolCallId: string, result: ToolCallResult, member: RunMember): JSXNode {
		const spotlight = spotlightDetails(result.details);
		if (!spotlight || !(spotlight.original || spotlight.holdout || spotlight.gated)) return undefined;
		const reduced = result.content.map(part => part.text ?? "").join("");
		return (
			<SpotlightNotice
				toolCallId={toolCallId}
				spotlight={spotlight}
				hidden={() => this.#host.display.toolActivity() === "hidden" || this.#inRunRow(member)}
				onOpen={() => this.#host.openSpotlight?.(spotlight, reduced)}
			/>
		);
	}

	presentReadGroup(options?: { readonly before?: TranscriptBlock }): PendingTool {
		const { display } = this.#host;
		const group = new ReadGroup({ showContentPreview: display.readPreview.peek(), obfuscator: this.#obfuscator });
		// Final results by read id: their Spotlight notices follow the group.
		const finals = signal<ReadonlyMap<string, ToolCallResult>>(new Map());
		// The last answer per read: one changing while the group has rows in scrollback replays history.
		const answers = new Map<string, string>();
		const members = new Map<string, RunMember>();
		const memberOf = (id: string): RunMember => {
			const existing = members.get(id);
			if (existing) return existing;
			const member: RunMember = {
				id,
				tool: "read",
				label: "Read",
				args: () => group.entryById(id)?.args,
				status: () => readCardStatus(group.entryById(id)?.status, group.sealed()),
			};
			members.set(id, member);
			return member;
		};
		let runItem: Accessor<RunItem> | undefined;
		group.setPresenter(read => {
			const answer = this.presentationOf(read);
			const key = JSON.stringify(answer ?? null);
			const last = answers.get(read.id);
			answers.set(read.id, key);
			if (last !== undefined && last !== key && untrack(() => this.#host.shell.transcript.retired(block)))
				this.#oweReplay();
			return toolPresentation(answer, () => this.#stockPresentation(memberOf(read.id)));
		});
		const factory = () => {
			let owned = new Set<string>();
			const syncOwned = (entries: readonly { readonly id: string }[]): void => {
				let changed = false;
				const next = new Set<string>();
				for (const entry of entries) {
					next.add(entry.id);
					if (!owned.has(entry.id)) {
						this.#readIdCounts.set(entry.id, (this.#readIdCounts.get(entry.id) ?? 0) + 1);
						changed = true;
					}
				}
				for (const id of owned) {
					if (!next.has(id)) {
						const left = (this.#readIdCounts.get(id) ?? 1) - 1;
						if (left <= 0) this.#readIdCounts.delete(id);
						else this.#readIdCounts.set(id, left);
						changed = true;
					}
				}
				owned = next;
				if (changed) this.#readGroupsRevision.set(this.#readGroupsRevision.peek() + 1);
			};
			effect(() => {
				const entries = group.entries();
				untrack(() => syncOwned(entries));
			});
			onCleanup(() => syncOwned([]));
			runItem = computed(
				(): RunItem => {
					// A read opened by itself draws in full, so it cannot head or sit inside a folded run.
					const opened = !display.toolOutputExpanded() && group.entries().some(entry => entry.expanded);
					if (opened) return "break";
					const items = group
						.entries()
						.map(entry => callRunItem(this.presentationOf(readBlock(entry)), memberOf(entry.id)));
					return items.includes("break") ? "break" : items.flatMap(item => (Array.isArray(item) ? item : []));
				},
				{ equals: sameRunItem },
			);
			effect(() => {
				const value = display.toolOutputExpanded();
				display.toolActivity();
				untrack(() => {
					group.setExpanded(value);
					if (value) this.#closeRuns();
				});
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
			this.#watchGrouped(
				() => block,
				() => group.entries().map(entry => group.presentation(entry)),
			);
			const notices = (): JSXNode[] =>
				[...finals().entries()].map(([id, result]) => this.#spotlightNotice(id, result, memberOf(id)));
			return [ReadGroupBlock({ group }), notices];
		};
		const block = this.#mount(factory, { before: options?.before, compact: group.compact });
		this.#joinRuns(block, () => runItem?.() ?? "break");
		const pending: PendingTool = {
			block,
			group,
			updateArgs: (args, id, timestamp) => group.updateArgs(isRecord(args) ? args : {}, id, timestamp),
			updateStreamPreview: () => {},
			updateResult: (result, partial, id) => {
				group.updateResult(result as ReadResult, partial, id);
				if (!partial && id !== undefined) {
					finals.set(new Map(finals.peek()).set(id, providerDisplayData(result, this.#obfuscator())));
				}
			},
			// A group shows each read's state through its result.
			setArgsComplete: () => {},
			setExecutionStarted: () => {},
			parkAsBackground: () => {},
			seal: () => {
				group.seal();
				this.#settle(block);
			},
		};
		this.register(block, { kind: "tool", tool: pending });
		return pending;
	}

	// ─── `!` / `$` runs ─────────────────────────────────────────────────────

	presentExecRun(
		run: ExecRun,
		options?: { readonly deferred?: boolean; readonly recorded?: BashExecutionMessage | PythonExecutionMessage },
	): ExecRunPresentation {
		// A replayed run is drawn as recorded from the start (presenters see its id once).
		const message = signal<BashExecutionMessage | PythonExecutionMessage>(
			options?.recorded ?? provisionalMessage(run),
		);
		let block: TranscriptBlock | undefined;
		if (options?.deferred) {
			this.#pendingRuns.push({ run, message });
			this.#host.pendingShellRuns.push(
				mountNode(
					() => <col role="omp.pending-run">{this.#runFace(run, message, () => undefined)}</col>,
					"A shell run",
				),
			);
		} else {
			block = this.#mountRun(run, message);
		}
		return { block, record: recorded => message.set(recorded) };
	}

	/** Move the runs deferred while the agent streamed into the transcript. */
	flushPendingExecRuns(): void {
		const runs = this.#pendingRuns;
		this.#pendingRuns = [];
		this.#host.pendingShellRuns.clear();
		for (const { run, message } of runs) this.#mountRun(run, message);
	}

	/** Drop the deferred runs (a session switch). */
	clearPendingExecRuns(): void {
		this.#pendingRuns = [];
		this.#host.pendingShellRuns.clear();
	}

	#mountRun(run: ExecRun, message: Signal<BashExecutionMessage | PythonExecutionMessage>): TranscriptBlock {
		const packed = signal(false);
		let runItem: Accessor<RunItem> | undefined;
		const factory = () => {
			effect(() => {
				if (run.status() !== "running") this.#settleSoon(() => block);
			});
			return this.#runFace(
				run,
				message,
				() => block,
				packed,
				(presentedBlock, presentation) => {
					runItem = () => presentedRunItem(presentedBlock(), presentation(), run.expanded());
				},
			);
		};
		const block = this.#mount(factory, { compact: packed });
		this.#joinRuns(block, () => runItem?.() ?? "break");
		this.register(block, { kind: "exec", run });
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
		onPresentation?: (
			presented: Accessor<PresentedTranscriptBlock>,
			presentation: Accessor<TranscriptPresentation>,
		) => void,
	): JSXNode {
		const { display } = this.#host;
		effect(() => {
			const value = display.toolOutputExpanded();
			untrack(() => run.setExpanded(value));
		});
		const presented = computed(() => messageBlock(message()));
		const presentation = computed(() => this.presentationOf(presented()));
		onPresentation?.(presented, presentation);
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

/** Rows compare by what they draw; a run row's `onOpen` does the same for any of its makes. */
function samePresentation(a: ToolPresentation, b: ToolPresentation): boolean {
	return a === b || (typeof a === "object" && JSON.stringify(a) === JSON.stringify(b));
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	if (a.size !== b.size) return false;
	for (const value of a) if (!b.has(value)) return false;
	return true;
}

/** A presented block (a message, an event, a `!` run) between calls: nothing drawn only when its effective mode is hidden. */
function presentedRunItem(block: PresentedTranscriptBlock, answer: TranscriptPresentation, expanded: boolean): RunItem {
	return presentedMode(block, answer, expanded) === "hidden" ? "gap" : "break";
}

/** What a call is to the tool runs around it, given the extension presenters' `answer`. */
function callRunItem(answer: TranscriptPresentation, member: RunMember): RunItem {
	if (answer === "hidden") return "gap";
	return answer === undefined && joinsToolRun(member.tool) ? [member] : "break";
}

function readCardStatus(status: ReadStatus | undefined, sealed: boolean): TspCardStatus {
	if (status === "error") return "error";
	if (status !== "pending") return "done";
	return sealed ? "cancelled" : "running";
}

/**
 * A presenters' answer as a tool card's presentation (a string label or row loses its control
 * sequences); without an answer the call draws as `display.toolActivity` says (`stock`).
 */
function toolPresentation(answer: TranscriptPresentation, stock: () => ToolPresentation): ToolPresentation {
	if (answer === undefined) return stock();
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

function textOf(message: AssistantMessage | undefined): string {
	return (message?.content ?? []).map(part => (part.type === "text" ? part.text : "")).join("");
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
