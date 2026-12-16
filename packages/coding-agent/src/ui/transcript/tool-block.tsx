/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The transcript's tool block: one `tool` node per tool call.
 *
 * A {@link ToolCall} holds what the event stream reports about a call (args
 * as they stream, execution start, partial and final results, the user's
 * expand state, seal) and asks the call's presenter for a {@link ToolView}.
 * {@link ToolBlock} wraps that view in the `tool` node: head facts become the
 * node's props, the body its children, the call state its status/age/took.
 * A Tern terminal draws the node natively; the terminal backend paints it
 * with the `omp.tool.*` looks (`src/ui/styles/tools`).
 *
 * Merged presenters (`merge`) show the result view in place of the call's;
 * others stack the result body under the call body.
 *
 * Natively a card shown in full may also draw what would otherwise stand in a
 * block of its own between cards: the thinking of the reply its call opens, at
 * its top, and its request's usage, at its end.
 */
import {
	type Accessor,
	batch,
	computed,
	effect,
	getOwner,
	isUiNode,
	type JSXNode,
	nativeRendering,
	Owner,
	onCleanup,
	runWithOwner,
	type Signal,
	signal,
	structural,
	type UiEvent,
	untrack,
} from "@oh-my-pi/pi-tui";
import type { RunTrace } from "@oh-my-pi/pi-natives";
import {
	INTENT_FIELD,
	isShellTrace,
	type ShellTrace,
	type ShellVizPresentation,
	type TspCardStatus,
	type TspText,
	type TspTone,
	type TspToolProps,
	toolIntentLabel,
} from "@oh-my-pi/pi-wire";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { SecretObfuscator } from "../../secrets/obfuscator";
import { type AgentActivityStatus, toolCallSummary } from "../../modes/view-model/overlays/agent-activity";
import { readImageHeaderDimensions } from "../../utils/image-resize";
import { readMediaPath } from "../../session/transcript/tool-execution";
import { type ShellInspectorSource, shellVizEventAction } from "../apps/shell-visualizer/model";
import { sanitizeDisplaySingleLine } from "../../extensibility/inventory/display-text";
import { recentActivityLine } from "../overlays/pickers/agent-hub-model";
import { UsageRow, type UsageRowProps } from "../overlays/panels/usage-row";
import type { HubRecentLine } from "../styles/pickers/agent-hub";
import type { ToolTerm } from "../styles/tools/look";
import type { ToolActivity, ToolPresenter, ToolResult, ToolView, ToolViewState } from "../tools/contract";
import { defaultPresenter } from "../tools/default";
import { mcpPresenter } from "../tools/mcp";
import { toolPresenter } from "../tools/registry";
import { attachedShellVisualization } from "../../tools/shell-viz";
import { holdSettle, settledRevision } from "../shell/transcript";
import { type ShellFrame, presentShellScript, presentShellTrace } from "../tools/shell-viz";
import { imageBlob, inlineImageTerm } from "./messages/image";
import type { HostedThinking } from "./messages/assistant-message";
import { presenterRows } from "./figures/presented-block";
import { RESULT_IMAGE_ROLE } from "./image-links";
import { providerDisplayData, providerDisplayText } from "./provider-text";
import { ShellVizState } from "./shell-viz-state";
import type { ToolCommandResolver } from "../tools/tool-command";
import type { FileChangeCall } from "../../session/transcript/file-change-calls";
import type { ShellRanIn } from "../tools/bash";
import type { WaitRun } from "../tools/wait";
import { type FleetButton, FleetButtons } from "../fleet/thread";

/** A background job's card unfolded as its thread (`tray.thread`): its actions and reveal counter. */
export interface ToolThread {
	/** Bumped each time the thread is asked for: the host scrolls the card into view. */
	readonly reveal: number;
	/** Cancel or Re-run, then Fold (`omp.job.acts`). */
	readonly buttons: readonly FleetButton[];
}

/** An extension presenter's own compact row: its label and the rows below it (theme-token spans kept). */
export interface CompactRow {
	readonly label?: TspText;
	readonly rows?: readonly TspText[];
}

/**
 * How a call shows: as usual, as an extension presenter's compact line
 * (optionally with its own label and rows), as its recent-activity row
 * (`concise`: `display.toolActivity: concise` when no presenter answered), or
 * not at all.
 */
export type ToolPresentation = "full" | "compact" | "concise" | "hidden" | { readonly compact: CompactRow };

/** A tool result as the transcript receives it (images included). */
export interface ToolCallResult extends ToolResult {
	readonly content: readonly {
		readonly type: string;
		readonly text?: string;
		readonly data?: string;
		readonly mimeType?: string;
	}[];
}

/** Compare the raw result facts, not their obfuscated presentation or a live/persisted message envelope. */
export function sameToolResult(a: ToolCallResult | undefined, b: ToolCallResult | undefined): boolean {
	if (a === b) return true;
	if (!a || !b || (a.isError === true) !== (b.isError === true)) return false;
	return (
		Bun.deepEquals(a.content, b.content, true) &&
		Bun.deepEquals(a.details, b.details, true) &&
		Bun.deepEquals(
			"providerMetadata" in a ? a.providerMetadata : undefined,
			"providerMetadata" in b ? b.providerMetadata : undefined,
			true,
		)
	);
}

export interface ToolCallOptions {
	/** The tool call id (the node's `key`). */
	readonly id: string;
	/** The wire tool name. */
	readonly name: string;
	/** The tool's display label ("Bash", "Custom Tool"); defaults to the name. */
	readonly label?: string;
	/** The call's args as first seen (they may still stream). */
	readonly args?: unknown;
	/** The displayed session's secret identities; remote or archived calls can mask anonymously. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
	/** The presenter; defaults to the registered one for `name`, then the generic card. */
	readonly presenter?: ToolPresenter;
	/** The application clock in ms (call start, age and took are measured on it). */
	readonly now?: () => number;
	/** Host lookup of mounted tools behind a bash run's tool commands. */
	readonly resolveToolCommand?: ToolCommandResolver;
	/** Show bash commands through the shell engine's presentation (default on). */
	readonly shellVisualization?: boolean;
	/** Opens the focused inspector of a bash call's presentation (its `shell` node's `inspect`); the handle closes it. */
	readonly inspectShell?: (source: ShellInspectorSource) => { close(): void };
	/** Draw MCP text results as Markdown (`mcp.renderMarkdownResults`; default off). */
	readonly mcpMarkdown?: boolean;
	/** Wall-clock ms the model made the call (a replayed call's message time); defaults to now. */
	readonly timestamp?: number;
}

/** Wire names of MCP tools (`mcp__<server>_<tool>`). */
const MCP_PREFIX = "mcp__";

/** Collapsed output rows of shell and eval results. */
const SHELL_PREVIEW_LINES = 10;
/** Longest shell timeout the transcript shows, in seconds. */
const MAX_TIMEOUT_SECONDS = 3600;

/** A result's text output (text blocks, image placeholders) without trailing blank lines. */
function resultOutput(result: ToolCallResult): string {
	const parts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text" && block.text !== undefined) parts.push(block.text);
	}
	for (const block of result.content) if (block.type === "image") parts.push(imagePlaceholder(block));
	return parts.join("\n").trimEnd();
}

/** A result's text blocks only, verbatim (what a shell run printed, its closing newline included). */
function resultTextOnly(result: ToolCallResult): string {
	const parts: string[] = [];
	for (const block of result.content) {
		if (block.type === "text" && block.text !== undefined) parts.push(block.text);
	}
	return parts.join("\n");
}

/** The shell trace a bash frame or result carries (`details.trace`), when valid. */
/**
 * The trace a bash call presents after `result` arrived: the result's own, else the one `held` from
 * an earlier frame (a stopped run's last result carries none, and keeps showing what ran).
 */
function resultTrace(result: ToolCallResult, held: ShellTrace | undefined): ShellTrace | undefined {
	const details = result.details;
	if (typeof details !== "object" || details === null || !("trace" in details)) return held;
	if (details.trace === undefined) return held;
	return isShellTrace(details.trace) ? details.trace : undefined;
}

/**
 * Where the run behind a held trace ran: the result's own directory, else the one `held` from an
 * earlier frame (an aborted run's error result carries no details).
 */
function resultRanIn(result: ToolCallResult, held: ShellRanIn | undefined): ShellRanIn | undefined {
	const details = result.details;
	if (typeof details !== "object" || details === null || !("cwd" in details)) return held;
	if (typeof details.cwd !== "string") return held;
	const separator = "cdSeparator" in details && details.cdSeparator === ";" ? ";" : undefined;
	return separator ? { cwd: details.cwd, cdSeparator: separator } : { cwd: details.cwd };
}

/** Whether `result` is the frame of a backgrounded job still running. */
function runningJob(result: ToolCallResult | undefined): boolean {
	const details = result?.details;
	if (typeof details !== "object" || details === null || !("async" in details)) return false;
	const job = details.async;
	return typeof job === "object" && job !== null && "state" in job && job.state === "running";
}

/** A tool call's live state and its presenter's view of it. */
export class ToolCall {
	readonly #id: Signal<string>;
	readonly name: string;
	readonly label: string;
	readonly presenter: ToolPresenter;
	/** Wall-clock ms the model made the call (the concise row's clock). */
	readonly #calledAt: Signal<number>;
	readonly #now: () => number;
	readonly #args: Signal<unknown>;
	readonly #displayArgs: Accessor<unknown>;
	readonly #obfuscator: ToolCallOptions["obfuscator"];
	readonly #argsComplete = signal(false);
	readonly #startedAt = signal<number | undefined>(undefined);
	readonly #settledAt = signal<number | undefined>(undefined);
	readonly #result = signal<ToolCallResult | undefined>(undefined);
	#rawResult: ToolCallResult | undefined;
	readonly #partial = signal(false);
	readonly #expanded = signal(false);
	/** A native fold/unfold since the last expand change. */
	readonly #fold = signal<boolean | undefined>(undefined);
	readonly #sealed = signal(false);
	readonly #backgroundParked = signal(false);
	readonly #activityVisible = signal(true);
	readonly #showImages = signal(true);
	readonly #presentation = signal<ToolPresentation>("full");
	readonly #renderContext = signal<Readonly<Record<string, unknown>> | undefined>(undefined);
	readonly #streamPreview = signal<unknown>(undefined);
	/** Unfolded as a job's thread. */
	readonly #thread = signal<ToolThread | undefined>(undefined);
	/** A wait card's job whose output its console shows (its tile clicked). */
	readonly #openJob = signal<string | undefined>(undefined);
	/** The earlier waits and job output a wait card stands for ({@link setRun}). */
	readonly #run = signal<WaitRun | undefined>(undefined);
	readonly #resolveToolCommand: ToolCallOptions["resolveToolCommand"];
	/** A bash call's shell-viz state (undefined: another tool, or visualization off). */
	readonly #shell: ShellVizState | undefined;
	readonly #shellFrame: Accessor<ShellFrame>;
	readonly #shellPresentation: Accessor<ShellVizPresentation | undefined>;
	readonly #inspectShell: ToolCallOptions["inspectShell"];
	#shellInspector: { close(): void } | undefined;
	/** Counts the user's changes to the card's shell view made by hand: a view action on the card, its inspector closing. */
	readonly #shellTouched = signal(0);
	/** The last trace a result carried: a later result without one (an abort) keeps presenting it. */
	readonly #shellTrace = signal<ShellTrace | undefined>(undefined);
	/** The run {@link #shellTrace} is bound to, kept for the card's life: the trace's own binding is weak. */
	#shellRun: RunTrace | undefined;
	/** The last directory a result said the run ran in, held as the trace is. */
	#shellRanIn: ShellRanIn | undefined;
	/** The reply whose thinking the card draws natively (see {@link hostThinking}). */
	readonly #thinking = signal<HostedThinking | undefined>(undefined);
	/** The request's usage the card draws natively, and whether it does now (see {@link attachUsage}). */
	readonly #usage = signal<AttachedUsage | undefined>(undefined);
	#presenterThrew = false;
	/**
	 * Owns the call's computations, and through them the nodes its presenter builds. A call is made
	 * outside its block's scope, so nothing else retires them (see {@link dispose}).
	 */
	readonly #scope = new Owner(getOwner());

	readonly #shellPending = (): boolean => this.#shellFrame() === null;

	/** What presenters see. */
	readonly state: Accessor<ToolViewState>;
	/** The presenter's view of the call (call and result combined). */
	readonly view: Accessor<ToolView | undefined>;

	constructor(options: ToolCallOptions) {
		this.#id = signal(options.id);
		this.name = options.name;
		this.label = options.label ?? options.name;
		this.presenter =
			options.presenter ??
			toolPresenter(options.name) ??
			(options.name.startsWith(MCP_PREFIX)
				? (mcpPresenter(this.label, {
						markdown: options.mcpMarkdown,
					}) as ToolPresenter)
				: defaultPresenter);
		this.#now = options.now ?? Date.now;
		this.#calledAt = signal(options.timestamp ?? this.#now());
		this.#args = signal(options.args ?? {});
		this.#obfuscator = options.obfuscator;
		// Made under an owner (a screen building its rows), the call goes with it.
		onCleanup(() => this.dispose());
		const scoped = <T,>(build: () => Accessor<T>): Accessor<T> => runWithOwner(this.#scope, build);
		this.#displayArgs = scoped(() =>
			computed(() => providerDisplayData(this.#args(), this.#obfuscator?.(), !this.#argsComplete())),
		);
		this.#resolveToolCommand = options.resolveToolCommand;
		this.#inspectShell = options.inspectShell;
		this.#shell =
			options.name === "bash" && (options.shellVisualization ?? true)
				? new ShellVizState(this.#shellTrace.peek)
				: undefined;
		this.#shellFrame = scoped(() => computed(() => this.#presentShell()));
		// While a frame renders (a newer trace of the run, a replay seek, a view toggle), keep the
		// call's last one: dropping it would flash the plain command in between.
		const nativeFrame = scoped(() =>
			computed<ShellVizPresentation | undefined>(previous => {
				const frame = this.#shellFrame();
				return frame === null ? previous : frame;
			}),
		);
		const shellOutput = scoped(() =>
			computed(() => {
				const result = this.#result();
				return result && resultTextOnly(result);
			}),
		);
		this.#shellPresentation = scoped(() =>
			computed(() => {
				const frame = nativeFrame();
				if (!frame || frame.preferences.cursor !== undefined) return frame;
				const output = shellOutput();
				return output === undefined ? frame : { ...frame, output };
			}),
		);
		const renderContext = scoped(() => computed(() => this.#buildRenderContext()));
		this.state = scoped(() => computed(() => this.#stateOf(renderContext())));
		this.view = scoped(() => structural(() => this.#viewOf()));
	}

	/**
	 * Retire the call: its computations leave their sources and the nodes its presenter built are
	 * disposed, which releases their paint caches. Whoever made the call outside an owner calls this
	 * when its card goes away; `state` and `view` then keep their last values (`view` is undefined when
	 * nothing drew the call).
	 */
	dispose(): void {
		this.closeShellInspector();
		// A block still listed somewhere may be drawn once more: it reads `state` unguarded.
		try {
			untrack(this.state);
		} catch {
			// A state that fails keeps failing for its readers. Disposal runs inside its owner's cleanup
			// loop, where a throw would skip this scope and every cleanup after it.
		}
		// Whatever still holds the call (an unfolded job thread) must not hold its run.
		this.#shellRun = undefined;
		this.#scope.dispose();
	}

	/** When the card's clock starts: the call's start, less the time the earlier waits of its run took. */
	readonly #clockStart = (): number | undefined => {
		const startedAt = this.#startedAt();
		return startedAt === undefined ? undefined : startedAt - (this.#run()?.earlierMs ?? 0);
	};

	#stateOf(renderContext: Readonly<Record<string, unknown>>): ToolViewState {
		const startedAt = this.#clockStart();
		const result = this.#result();
		const elapsedMs =
			startedAt === undefined ? undefined : (this.#settledAt() ?? untrack(() => this.#now())) - startedAt;
		const cancelled = this.#sealed() && (result === undefined || this.#partial());
		return {
			// A native fold wins over the transcript's expand state until it changes.
			expanded: this.#fold() === undefined ? this.#expanded() : !this.#fold(),
			isPartial: result === undefined || this.#partial(),
			argsComplete: this.#argsComplete(),
			executionStarted: startedAt !== undefined,
			...(elapsedMs !== undefined ? { elapsedMs } : {}),
			...(cancelled ? { cancelled } : {}),
			renderContext,
		};
	}

	#viewOf(): ToolView | undefined {
		const state = this.state();
		const args = this.#displayArgs();
		const result = this.#result();
		// A call skipped to service steering input never ran: the generic card says so.
		const presenter = result && !this.#partial() && isInterruptSkip(result) ? defaultPresenter : this.presenter;
		const present = (by: ToolPresenter): ToolView | undefined => {
			const call = by.call?.(args, state);
			let view = call;
			if (result) {
				// The generic card names hidden images in its output; presenters get the result as it is.
				const shown = this.#showImages() || by !== defaultPresenter ? result : withImagesAsText(result);
				const outcome = by.result?.(shown, state, args);
				view = by.merge ? (outcome ?? call) : combineViews(call, outcome);
			}
			if (view && !hasTextHead(view)) throw new TypeError("the view's head holds non-text values");
			// A presenter's frameless default applies to views that do not say.
			return view && view.inline === undefined && by.inline ? { ...view, inline: true } : view;
		};
		if (presenter === defaultPresenter) return present(defaultPresenter);
		try {
			return present(presenter);
		} catch (error) {
			// Args reach presenters before validation: wrong-typed ones get the generic card, not a crash.
			this.#presenterFailed(error);
			return present(defaultPresenter);
		}
	}

	/** A presenter threw on this call's args or result; the first failure is logged. */
	#presenterFailed(error: unknown): void {
		if (this.#presenterThrew) return;
		this.#presenterThrew = true;
		logger.warn("Tool presenter failed; showing the generic card", {
			tool: this.name,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	get id(): string {
		return this.#id();
	}

	rename(id: string): void {
		this.#id.set(id);
	}

	get calledAt(): number {
		return this.#calledAt();
	}

	/** A resumed final card uses journal timings, not the clock that dated its live events. */
	reconcileCompletion(
		calledAt: number | undefined,
		startedAt: number | undefined,
		settledAt: number | undefined,
	): void {
		batch(() => {
			if (calledAt !== undefined) this.#calledAt.set(calledAt);
			this.#startedAt.set(startedAt);
			if (settledAt !== undefined) this.#settledAt.set(settledAt);
			this.#argsComplete.set(startedAt !== undefined);
			this.#streamPreview.set(undefined);
		});
	}

	/** No background frame or sticky shell trace from an earlier progress update may survive a repair. */
	matchesCompletion(expected: ToolCallResult | undefined): boolean {
		const shown = this.#result.peek();
		return (
			shown !== undefined &&
			!this.#partial.peek() &&
			!this.#backgroundParked.peek() &&
			(!this.#shellTrace.peek() || resultTrace(shown, undefined) === this.#shellTrace.peek()) &&
			(!this.#shellRanIn || Bun.deepEquals(resultRanIn(shown, undefined), this.#shellRanIn, true)) &&
			sameToolResult(this.#rawResult, expected)
		);
	}

	/** The args as they are now. */
	get args(): unknown {
		return this.#args.peek();
	}

	/** Streamed (or final) args. */
	updateArgs(args: unknown): void {
		this.#args.set(args);
	}

	/** The args are final (message end). */
	setArgsComplete(): void {
		this.#argsComplete.set(true);
	}

	/** The call began executing, at `at` (wall-clock ms: a replayed call's persisted start; default now). */
	setExecutionStarted(at?: number): void {
		if (this.#startedAt.peek() === undefined) this.#startedAt.set(at ?? this.#now());
		this.#argsComplete.set(true);
	}

	/** A progress frame (`partial`) or the final result, settled at `at` (wall-clock ms: a replayed result's time; default now). */
	updateResult(result: ToolCallResult, partial: boolean, at?: number): void {
		const shown = providerDisplayData(result, this.#obfuscator?.(), partial);
		this.#rawResult = result;
		batch(() => {
			const old = this.#shellTrace.peek();
			if (this.#shell) {
				const trace = resultTrace(shown, old);
				this.#shellTrace.set(trace);
				this.#shellRun = trace && attachedShellVisualization(trace);
				this.#shellRanIn = resultRanIn(shown, this.#shellRanIn);
				if (trace && trace !== old) this.#shell.adopt(old, trace);
			}
			this.#result.set(shown);
			this.#partial.set(partial);
			if (!partial && (shown.details as { async?: { state?: string } } | undefined)?.async?.state !== "running") {
				this.#backgroundParked.set(false);
			}
			if (!partial && this.#settledAt.peek() === undefined) this.#settledAt.set(at ?? this.#now());
		});
	}

	/** The transcript's expand state (ctrl+o); resets any native fold. */
	setExpanded(expanded: boolean): void {
		this.#expanded.set(expanded);
		this.#fold.set(undefined);
	}

	/** A native fold toggle. */
	toggle(collapsed: boolean): void {
		this.#fold.set(collapsed);
	}

	/** Marks this tool call as parked in the background (live viewport-only card). */
	parkAsBackground(): void {
		this.#backgroundParked.set(true);
	}

	/** No more events will arrive (turn over, or aborted while running). */
	seal(): void {
		if (this.#sealed.peek()) return;
		if (this.#settledAt.peek() === undefined && this.#startedAt.peek() !== undefined)
			this.#settledAt.set(this.#now());
		this.#sealed.set(true);
	}

	/** The user's "show tool activity" setting. */
	setActivityVisible(visible: boolean): void {
		this.#activityVisible.set(visible);
	}

	/** The user's "show images" setting. */
	setShowImages(show: boolean): void {
		this.#showImages.set(show);
	}

	/** An extension transcript presenter's answer for this call. */
	setPresentation(presentation: ToolPresentation): void {
		this.#presentation.set(presentation);
	}

	/**
	 * Natively draw the thinking of the reply this call opens at the card's top while the card shows
	 * in full: a column holding only thinking would split the run of cards. The terminal keeps it in
	 * the reply.
	 */
	hostThinking(source: HostedThinking): void {
		this.#thinking.set(source);
	}

	/**
	 * Natively close the card with its request's usage while it shows in full: the request's last
	 * call, with nothing shown after it, where a row of its own would split the run of cards. Returns
	 * whether the card draws it now (reactive): the row stands aside natively only then.
	 */
	attachUsage(usage: UsageRowProps): Accessor<boolean> {
		const drawn = signal(false);
		this.#usage.set({ usage, drawn });
		return drawn;
	}

	/** The edit preview a streaming edit-like call pushes (diffs per file). */
	updateStreamPreview(preview: unknown): void {
		this.#streamPreview.set(providerDisplayData(preview, this.#obfuscator?.(), true));
	}

	/**
	 * The command as the shell engine presents it under the call's view
	 * preferences: what of a traced run ran (loop iterations, bound values),
	 * before its first trace the command itself.
	 */
	#presentShell(): ShellFrame {
		const shell = this.#shell;
		if (!shell) return undefined;
		const args = this.#displayArgs();
		const raw = this.#args();
		// A provider token isn't shell syntax, and the chip isn't a command to parse or replay.
		if (isRecord(raw) && isRecord(args) && raw.command !== args.command) return undefined;
		const trace = this.#shellTrace();
		const preferences = shell.preferences();
		if (trace) {
			// A backgrounded job's frames can arrive settled (a plain terminal) while its executor still polls the run.
			const polled = this.#partial() || runningJob(this.#result());
			return presentShellTrace(trace, preferences, polled, this.#shellRun);
		}
		const command = isRecord(args) ? args.command : undefined;
		return typeof command === "string" && command !== ""
			? presentShellScript(command, preferences, !this.#argsComplete())
			: undefined;
	}

	/**
	 * A shell-viz action on a bash call (`view:raw`, `layer:color`, `split`,
	 * `play`, `step`, `seek:3`, …) from its `shell` node or its inspector;
	 * `inspect` opens the inspector.
	 */
	shellVizAction(action: string): void {
		if (!this.#shell) return;
		if (action === "inspect") this.#openShellInspector();
		else this.#shell.action(action);
	}

	/** An event of the card's `shell` node. Selecting a step there is not a view preference. */
	readonly #shellEvent = (event: UiEvent): void => {
		const shell = this.#shell;
		const action = shell && shellVizEventAction(event, shell.preferences.peek());
		if (!action || action.startsWith("select:")) return;
		this.shellVizAction(action);
		if (action !== "inspect") this.#shellTouched.update(n => n + 1);
	};

	#openShellInspector(): void {
		const shell = this.#shell;
		if (!shell || !this.#inspectShell || this.#shellInspector) return;
		this.#shellInspector = this.#inspectShell({
			presentation: this.#shellPresentation,
			preferences: shell.preferences,
			replayEpoch: shell.replayEpoch,
			liveOrigin: () => this.#startedAt() !== undefined,
			action: action => this.shellVizAction(action),
			close: () => this.closeShellInspector(),
		});
	}

	/** Stop a playing replay and take the inspector down (its Escape or close action; the block going away). */
	closeShellInspector(): void {
		this.#shell?.stop();
		const inspector = this.#shellInspector;
		if (!inspector) return;
		this.#shellInspector = undefined;
		inspector.close();
		this.#shellTouched.update(n => n + 1);
	}

	/**
	 * What the transcript threads to the presenter: the tool's label, the
	 * shell viewport (bash: output, expand state, preview rows, timeout,
	 * tool command lookup; eval: output once a result exists), whether a task
	 * has its result, a wait card's open console, a streaming edit preview,
	 * plus whatever the host set.
	 */
	#buildRenderContext(): Readonly<Record<string, unknown>> {
		const context: Record<string, unknown> = { label: this.label };
		const result = this.#result();
		const args = this.#displayArgs();
		const output = (): string => (result ? resultOutput(result) : "");
		if (this.name === "bash") {
			if (result) context.output = output();
			context.frozen = this.#sealed() || (result !== undefined && !this.#partial() && !this.#backgroundParked());
			context.expanded = this.#expanded();
			context.previewLines = SHELL_PREVIEW_LINES;
			const timeout =
				args !== null && typeof args === "object" ? (args as { timeout?: unknown }).timeout : undefined;
			if (typeof timeout === "number" && Number.isFinite(timeout))
				context.timeout = Math.max(1, Math.min(MAX_TIMEOUT_SECONDS, timeout));
			if (this.#resolveToolCommand) context.resolveToolCommandMounted = this.#resolveToolCommand;
			const presentation = this.#shellPresentation();
			if (presentation && this.#shell) {
				context.shellPresentation = presentation;
				// Mirrors #presentShell: a traced presentation shows the script after any hoisted `cd`.
				if (result && this.#shellTrace()) context.shellRanIn = this.#shellRanIn ?? {};
				context.shellReplayEpoch = this.#shell.replayEpoch();
				context.shellStep = { focus: [] };
				context.shellEvent = this.#shellEvent;
			}
		} else if (this.name === "eval" && result) {
			context.output = output();
			context.expanded = this.#expanded();
			context.previewLines = SHELL_PREVIEW_LINES;
		} else if (this.name === "task") {
			context.hasResult = result !== undefined;
			context.nowMs = untrack(() => this.#now());
			context.frozen = this.#sealed() || (result !== undefined && !this.#partial());
		} else if (this.name === "wait") {
			context.openJob = this.#openJob();
			context.toggleJob = this.#toggleJob;
			context.run = this.#run();
		}
		const preview = this.#streamPreview();
		if (preview !== undefined) context.streamPreview = preview;
		return { ...context, ...this.#renderContext() };
	}

	/** A wait card's tile click: show job `id`'s console, or close it when it shows. */
	readonly #toggleJob = (id: string): void => {
		this.#openJob.update(open => (open === id ? undefined : id));
	};

	/** Tool-specific context threaded to the presenter. */
	setRenderContext(context: Readonly<Record<string, unknown>> | undefined): void {
		this.#renderContext.set(context);
	}

	/** The wait run a `wait` card stands for, if any. */
	get run(): WaitRun | undefined {
		return this.#run.peek();
	}

	/**
	 * Make this `wait` card stand for `run` (`modes/utils/displaceable.ts`): it shows the run's job
	 * output and counts its waits, and its clock counts on from the time the earlier ones took.
	 */
	setRun(run: WaitRun | undefined): void {
		this.#run.set(run);
	}

	/** The job thread the card is unfolded as (reactive). */
	readonly thread = (): ToolThread | undefined => this.#thread();

	/** Unfold the card as a job's thread (and show it), or fold it back (`undefined`). */
	setThread(thread: ToolThread | undefined): void {
		const was = this.#thread.peek();
		this.#thread.set(thread);
		if (thread && thread.reveal !== was?.reveal) this.toggle(false);
		else if (!thread && was) this.toggle(true);
	}

	/**
	 * What the call is doing, for compact rows: the presenter's summary, else
	 * the label with the args' `command`/`path`/`input` (first line); a running
	 * call without a detail reads "running".
	 */
	readonly activity = (): ToolActivity => {
		const running = !this.#sealed() && (this.#result() === undefined || this.#partial());
		const args = this.#displayArgs();
		let summary: ToolActivity | undefined;
		try {
			summary = this.presenter.activity?.(args, this.state());
		} catch (error) {
			this.#presenterFailed(error);
		}
		if (summary) return summary.detail || !running ? summary : { ...summary, detail: "running" };
		if (args !== null && typeof args === "object") {
			for (const key of ["command", "path", "input"] as const) {
				const value = (args as Record<string, unknown>)[key];
				if (typeof value === "string" && value.length > 0)
					return { label: this.label, detail: value.split("\n", 1)[0] };
			}
		}
		return running ? { label: this.label, detail: "running" } : { label: this.label };
	};

	/** The call's status. */
	readonly status = (): TspCardStatus => {
		const result = this.#result();
		const started = this.#startedAt() !== undefined;
		if (result && !this.#partial()) {
			if (isInterruptSkip(result)) return "cancelled";
			return result.isError ? "error" : "done";
		}
		if (this.#sealed()) return "cancelled";
		return started ? "running" : "pending";
	};

	/** @internal Facts the block node reads. */
	get facts(): ToolCallFacts {
		return {
			result: this.#result,
			partial: this.#partial,
			startedAt: this.#clockStart,
			settledAt: this.#settledAt,
			expanded: this.#expanded,
			fold: this.#fold,
			sealed: this.#sealed,
			shellTouched: this.#shellTouched,
			shellPending: this.#shell ? this.#shellPending : undefined,
			activityVisible: this.#activityVisible,
			showImages: this.#showImages,
			presentation: () => {
				const presentation = this.#presentation();
				// A concise row the user unfolds (Ctrl+O, or natively) opens into its full card.
				if (this.#expanded() || (presentation === "concise" && this.#fold() === false)) return "full";
				return presentation;
			},
			activity: () => this.activity(),
			running: () => !this.#sealed() && (this.#result() === undefined || this.#partial()),
			args: this.#displayArgs,
			now: this.#now,
			thinking: this.#thinking,
			usage: this.#usage,
		};
	}
}

/** A request's usage a card draws natively, and whether its block draws it now. */
interface AttachedUsage {
	readonly usage: UsageRowProps;
	readonly drawn: Signal<boolean>;
}

interface ToolCallFacts {
	readonly result: Accessor<ToolCallResult | undefined>;
	readonly partial: Accessor<boolean>;
	readonly startedAt: Accessor<number | undefined>;
	readonly settledAt: Accessor<number | undefined>;
	readonly expanded: Accessor<boolean>;
	readonly fold: Accessor<boolean | undefined>;
	readonly sealed: Accessor<boolean>;
	readonly shellTouched: Accessor<number>;
	readonly shellPending: Accessor<boolean> | undefined;
	readonly activityVisible: Accessor<boolean>;
	readonly showImages: Accessor<boolean>;
	readonly presentation: Accessor<ToolPresentation>;
	readonly activity: Accessor<ToolActivity>;
	readonly running: Accessor<boolean>;
	readonly args: Accessor<unknown>;
	readonly now: () => number;
	readonly thinking: Accessor<HostedThinking | undefined>;
	readonly usage: Accessor<AttachedUsage | undefined>;
}

/**
 * The settled card of a file a bash run or eval cell changed, for views that draw a session's
 * history themselves (the live transcript mounts its own: `TranscriptPresenter.presentFileChanges`).
 * `at` dates it (the result's time).
 */
export function fileChangeToolCall(
	change: FileChangeCall,
	at?: number,
	obfuscator?: ToolCallOptions["obfuscator"],
): ToolCall {
	const call = new ToolCall({
		obfuscator,
		id: change.id,
		name: change.name,
		args: change.args,
		...(at !== undefined ? { timestamp: at } : {}),
	});
	call.setExecutionStarted(at);
	call.updateResult(change.result, false, at);
	call.seal();
	return call;
}

function isInterruptSkip(result: ToolCallResult): boolean {
	const details = result.details as { source?: unknown } | undefined;
	return details?.source === "interrupt_skipped";
}

/** Image blocks as the placeholder text a terminal without images shows. */
function withImagesAsText(result: ToolCallResult): ToolCallResult {
	if (!result.content.some(block => block.type === "image")) return result;
	const content = result.content.map(block =>
		block.type === "image" ? { type: "text", text: imagePlaceholder(block) } : block,
	);
	return { ...result, content };
}

/** `[Image: [image/png] 1x1]`. */
export function imagePlaceholder(block: { readonly data?: string; readonly mimeType?: string }): string {
	const mime = block.mimeType ?? "image";
	const size = block.data ? imageSize(Buffer.from(block.data, "base64")) : undefined;
	return `[Image: [${mime}]${size ? ` ${size.w}x${size.h}` : ""}]`;
}

/** Pixel size of decoded PNG/JPEG/GIF/WebP bytes, when the header says. */
export function imageSize(bytes: Uint8Array): { w: number; h: number } | undefined {
	const size = readImageHeaderDimensions(bytes);
	return size ? { w: size.width, h: size.height } : undefined;
}

/** Call view then result view: the result's head facts win; bodies stack. */
function combineViews(call: ToolView | undefined, result: ToolView | undefined): ToolView | undefined {
	if (!call) return result;
	if (!result) return call;
	return {
		...call,
		...result,
		head: call.head || result.head ? { ...call.head, ...result.head } : undefined,
		body: [call.body, result.body],
		term: call.term || result.term ? { ...call.term, ...result.term } : undefined,
	};
}

/** Body clamp of a view, as the `tool` node's `preview` prop. */
type ToolPreviewProp = { lines: number } | { tail: number } | "none" | "children";

/** Lines a collapsed body shows when the view sets no clamp. */
const DEFAULT_PREVIEW_LINES = 10;

/** The `tool` node props a call shows (everything but children). */
export interface ToolNodeProps {
	readonly name: string;
	readonly title: TspText;
	readonly status: TspCardStatus;
	readonly frame: "card" | "inline";
	readonly collapsible: boolean;
	readonly propKey?: string;
	readonly role?: string;
	readonly target?: TspText;
	readonly targetKind?: TspToolProps["targetKind"];
	readonly lang?: string;
	readonly command?: string;
	readonly href?: string;
	readonly meta?: readonly TspText[];
	readonly badges?: NonNullable<ToolView["head"]>["badges"];
	readonly age?: number;
	readonly took?: number;
	readonly exit?: number | null;
	readonly note?: TspText;
	readonly collapsed?: boolean;
	readonly preview?: ToolPreviewProp;
	readonly tone?: TspTone;
	/** The call ran out its time with nothing to show: the head strikes its icon through. */
	readonly expired?: boolean;
	readonly hidden?: boolean;
	readonly tools?: ToolView["tools"];
	/** The model's intent line (the call's `i` arg): Tern shows it while running and as the head's tooltip. */
	readonly intent?: string;
	/** What a shell call did through its filesystem; absent when it touched nothing. */
	readonly access?: TspToolProps["access"];
	readonly term: ToolTerm;
}

/** Inputs of {@link toolNodeProps}: one call's state at one moment. */
export interface ToolNodeInput {
	readonly id?: string;
	readonly name: string;
	readonly label: string;
	readonly view: ToolView | undefined;
	readonly status: TspCardStatus;
	readonly expanded: boolean;
	/** A native fold override. */
	readonly fold?: boolean;
	readonly startedAt?: number;
	/** Ms the call has been running (running) or ran (settled); undefined before it started. */
	readonly elapsedMs?: number;
	readonly sealedWithoutResult?: boolean;
	readonly interruptSkip?: boolean;
	readonly hidden?: boolean;
	readonly presentation?: ToolPresentation;
	/** The compact row's summary. */
	readonly activity?: ToolActivity;
	/** The concise row (presentation `concise`). */
	readonly activityLine?: HubRecentLine;
	/** Still executing (no settled result, not sealed). */
	readonly running?: boolean;
	readonly hasBody: boolean;
	/** The presenter streams its body while live: the block stays open while pending/running. */
	readonly streamsBody?: boolean;
	readonly args?: unknown;
	/** Whether the terminal draws inline result pictures. */
	readonly showImages?: boolean;
	/** The result's image placeholders and the images they link to. */
	readonly imageLinks?: readonly ImagePlaceholderLink[];
}

/** An image placeholder (`[Image: [image/png] 1x1]`) a look may draw, and the image it opens. */
export interface ImagePlaceholderLink {
	readonly text: string;
	/** The image's blob. */
	readonly blob: string;
	/** The file the image was read from. */
	readonly source?: string;
}

/** A result image the transcript shows. */
interface ResultImage {
	readonly data: string;
	readonly mimeType?: string;
}

/**
 * A result's images in order: its image blocks, then those a progress frame
 * keeps in `details.images` (an eval run's, before its result carries them).
 */
function resultImages(result: ToolCallResult | undefined): ResultImage[] {
	if (!result) return [];
	const images: ResultImage[] = [];
	for (const block of result.content) {
		if (block.type === "image" && block.data) images.push({ data: block.data, mimeType: block.mimeType });
	}
	const details = result.details;
	if (typeof details !== "object" || details === null || !("images" in details) || !Array.isArray(details.images))
		return images;
	for (const image of details.images as unknown[]) {
		if (typeof image !== "object" || image === null || !("data" in image)) continue;
		if (typeof image.data !== "string" || !image.data) continue;
		const mimeType = "mimeType" in image && typeof image.mimeType === "string" ? image.mimeType : undefined;
		images.push({ data: image.data, mimeType });
	}
	return images;
}

/** The placeholders of a result's images, in order, with the images they link to. */
function imagePlaceholderLinks(result: ToolCallResult | undefined): readonly ImagePlaceholderLink[] | undefined {
	if (!result) return undefined;
	const source = readMediaPath(result.details);
	const links = resultImages(result).map(image => ({
		text: imagePlaceholder(image),
		blob: imageBlob({ data: image.data, mimeType: image.mimeType ?? "image/png" }),
		...(source ? { source } : {}),
	}));
	return links.length > 0 ? links : undefined;
}

/** The `tool` node props for one call state (pure; the block and the tool tests share it). */
export function toolNodeProps(input: ToolNodeInput): ToolNodeProps {
	const { view, status } = input;
	const head = view?.head;
	const presentation = input.presentation ?? "full";
	const compact = presentation !== "full" && presentation !== "hidden";
	const compactSpec = typeof presentation === "object" ? presentation.compact : undefined;
	const hasBody = compactSpec ? (compactSpec.rows?.length ?? 0) > 0 : input.hasBody;
	const preview: ToolPreviewProp | undefined = compact
		? compactSpec
			? { lines: compactSpec.rows?.length ?? 0 }
			: "none"
		: hasBody
			? view?.preview === undefined || view.preview === "auto"
				? view?.inline
					? "none"
					: { lines: DEFAULT_PREVIEW_LINES }
				: view.preview
			: undefined;
	const collapsible = hasBody || compact;
	const live = status === "pending" || status === "running";
	const collapsed = collapsible
		? view?.open === true && !compact
			? false
			: (input.fold ??
				(view?.folded === true ? true : !(input.expanded || (live && input.streamsBody === true && !compact))))
		: undefined;
	const settled = status !== "pending" && status !== "running";
	const tone: TspTone | undefined = input.interruptSkip ? "info" : view?.tone;
	const inline = compact || view?.inline === true;
	const concise = presentation === "concise" ? input.activityLine : undefined;
	return {
		name: input.name,
		title: head?.title ?? view?.label ?? input.label,
		status,
		frame: inline ? "inline" : "card",
		collapsible,
		...(input.id !== undefined ? { propKey: input.id } : {}),
		role: `omp.tool.${input.name}`,
		// A concise row heads with its summary alone: the command, links and facts stay in the card.
		...(compactSpec?.label !== undefined
			? { target: compactSpec.label, targetKind: "text" as const }
			: concise
				? { target: concise.summary, targetKind: "text" as const }
				: {
						target: head?.target,
						targetKind: head?.targetKind,
					}),
		...(concise
			? {}
			: {
					lang: head?.lang,
					command: head?.command,
					href: head?.href,
					meta: head?.meta,
					badges: head?.badges,
				}),
		age: status === "running" ? (input.elapsedMs ?? 0) : undefined,
		took: settled && input.elapsedMs !== undefined ? input.elapsedMs : undefined,
		exit: head?.exit,
		note: input.sealedWithoutResult ? "cancelled" : head?.note,
		collapsed,
		preview,
		tone,
		expired: view?.expired === true ? true : undefined,
		hidden: input.hidden || presentation === "hidden" ? true : undefined,
		tools: view?.tools,
		intent: callIntent(input.args),
		access: view?.access,
		term: {
			args: input.args,
			...view?.term,
			label: input.label,
			expanded: input.expanded,
			...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
			...(compact ? { compact: compactSpec ? "label" : presentation === "concise" ? "concise" : "bare" } : {}),
			...(input.activity ? { activity: input.activity } : {}),
			...(input.activityLine ? { activityLine: input.activityLine } : {}),
			...(input.running ? { running: true } : {}),
			...(view?.inline ? { inline: true } : {}),
			...(input.showImages === false ? { showImages: false } : {}),
			...(input.imageLinks ? { imageLinks: input.imageLinks } : {}),
		},
	};
}

/** A result's images as `image` nodes (shown under the body while images are on). */
function imageNodes(result: ToolCallResult | undefined): JSXNode {
	return resultImages(result).map((image, index) => {
		const bytes = Buffer.from(image.data, "base64");
		const size = imageSize(bytes);
		return (
			<image
				key={`img${index}`}
				term={inlineImageTerm({ role: RESULT_IMAGE_ROLE })}
				blob={registerBlob(bytes, image.mimeType ?? "image/png")}
				alt={image.mimeType}
				w={size?.w}
				h={size?.h}
			/>
		);
	});
}

/** Compact rows of an extension presenter, as the body text. */
function compactBody(presentation: ToolPresentation): JSXNode {
	if (typeof presentation !== "object") return undefined;
	const rows = presentation.compact.rows ?? [];
	if (rows.length === 0) return undefined;
	return <text spans={presenterRows(rows)} wrap="none" />;
}

/** Text a view may carry: a string or spans of strings (presenters pass model args through unchecked). */
function isText(value: unknown): boolean {
	return (
		typeof value === "string" ||
		(Array.isArray(value) && value.every(span => isRecord(span) && typeof span.t === "string"))
	);
}

/** Whether `view`'s head text is text (absent fields count), as every look paints it. */
function hasTextHead(view: ToolView): boolean {
	const head = view.head;
	const optional = (value: unknown) => value === undefined || isText(value);
	if (!optional(view.label)) return false;
	if (!head) return true;
	if (!optional(head.title) || !optional(head.target) || !optional(head.note)) return false;
	if (head.command !== undefined && typeof head.command !== "string") return false;
	return head.meta === undefined || (Array.isArray(head.meta) && head.meta.every(isText));
}
/** The transcript tool block of `call`. */
export function ToolBlock(props: { readonly call: ToolCall }): JSXNode {
	const call = props.call;
	const facts = call.facts;
	const body = structural((): JSXNode => {
		const presentation = facts.presentation();
		if (typeof presentation === "object") return compactBody(presentation);
		// A concise row carries no body: unfolding it presents the full card, which builds its own.
		if (presentation === "concise") return undefined;
		const view = call.view();
		// Result images show under the body unless the view draws them itself.
		const drawsImages = flattenNodes(view?.body).some(node => {
			if (!isUiNode(node)) return false;
			if (node.kind === "image") return true;
			if (node.kind !== "media") return false;
			const props = untrack(node.props);
			return "path" in props && props.path === readMediaPath(facts.result()?.details);
		});
		const images = facts.showImages() && !drawsImages ? imageNodes(facts.result()) : undefined;
		return [view?.body, images];
	});
	const bodyNodes = structural(() => flattenNodes(body()));
	const imageLinks = computed(() => imagePlaceholderLinks(facts.result()));
	const activityLine = computed(() => (facts.presentation() === "concise" ? conciseLine(call) : undefined));
	const nodeProps = computed(() => {
		const state = call.state();
		const result = facts.result();
		return toolNodeProps({
			id: call.id,
			name: call.name,
			label: call.label,
			view: call.view(),
			status: call.status(),
			expanded: state.expanded,
			fold: facts.fold(),
			startedAt: facts.startedAt(),
			elapsedMs: state.elapsedMs,
			sealedWithoutResult: facts.sealed() && (result === undefined || facts.partial()),
			interruptSkip: result !== undefined && !facts.partial() && isInterruptSkip(result),
			// A `wait` skipped for steering input waited for nothing: it leaves no card.
			hidden:
				!facts.activityVisible() ||
				(call.name === "wait" && result !== undefined && !facts.partial() && isInterruptSkip(result)),
			presentation: facts.presentation(),
			activity: facts.activity(),
			activityLine: activityLine(),
			running: facts.running(),
			hasBody: bodyNodes().length > 0,
			streamsBody: call.presenter.streamsBody,
			args: facts.args(),
			showImages: facts.showImages(),
			imageLinks: imageLinks(),
		});
	});
	// The block going away takes its inspector with it and ends a playing replay.
	onCleanup(() => call.closeShellInspector());
	const shellPending = facts.shellPending;
	if (shellPending) {
		// Paint the plain command immediately, but settle with the semantic frame.
		holdSettle(shellPending);
		// Tern dropped a settled card's description: a shell view changed by hand describes it again.
		const revise = settledRevision();
		effect(() => {
			if (facts.shellTouched() > 0 && !shellPending()) untrack(revise);
		});
	}
	// Natively, while the card shows in full, it draws the reply's thinking at its top and the request's usage at
	// its end, as long as a folded card's preview keeps that end of its body (`lines`: the top, `tail`: the end,
	// `children`: all of it). Otherwise they go back to their own blocks, as once the card goes away (retracted).
	const keeps = (end: "lines" | "tail"): boolean => {
		const { hidden, collapsed, preview } = nodeProps();
		if (!nativeRendering() || facts.presentation() !== "full" || hidden) return false;
		return !collapsed || preview === "children" || (typeof preview === "object" && end in preview);
	};
	const hostsThinking = computed(() => keeps("lines"));
	const drawsUsage = computed(() => keeps("tail"));
	effect(() => {
		const thinking = facts.thinking();
		if (!thinking) return;
		const hosted = hostsThinking();
		untrack(() => thinking.setHosted(hosted));
		onCleanup(() => thinking.setHosted(false));
	});
	effect(() => {
		const attached = facts.usage();
		if (!attached) return;
		attached.drawn.set(drawsUsage());
		onCleanup(() => attached.drawn.set(false));
	});
	const prop =
		<K extends keyof ToolNodeProps>(name: K): Accessor<ToolNodeProps[K]> =>
		() =>
			nodeProps()[name];
	return (
		<tool
			name={prop("name")}
			// KindAttributes maps TspText's union member-wise; the accessor yields either form.
			title={prop("title") as Accessor<string>}
			status={prop("status")}
			frame={prop("frame")}
			collapsible={prop("collapsible")}
			propKey={prop("propKey")}
			role={prop("role")}
			target={prop("target")}
			targetKind={prop("targetKind")}
			lang={prop("lang")}
			command={prop("command")}
			href={prop("href")}
			meta={prop("meta")}
			badges={prop("badges")}
			age={prop("age")}
			took={prop("took")}
			at={() => call.calledAt}
			exit={prop("exit")}
			note={prop("note")}
			collapsed={prop("collapsed")}
			preview={prop("preview")}
			tone={prop("tone")}
			expired={prop("expired")}
			hidden={prop("hidden")}
			tools={prop("tools")}
			intent={prop("intent")}
			access={prop("access")}
			term={prop("term")}
			reveal={() => {
				const reveal = call.thread()?.reveal ?? 0;
				return reveal > 0 ? { at: "nearest", n: reveal } : undefined;
			}}
			onToggle={collapsed => call.toggle(collapsed)}
		>
			{() => facts.thinking()?.nodes()}
			{() => body()}
			{() => {
				const thread = call.thread();
				return thread && <FleetButtons buttons={thread.buttons} role="omp.job.acts" />;
			}}
			{() => {
				const attached = facts.usage();
				return attached?.drawn() && <UsageRow {...attached.usage} role="omp.usage" />;
			}}
		</tool>
	);
}

/** The recent-activity status a call's state reads as. */
const ACTIVITY_STATUS: Readonly<Record<TspCardStatus, AgentActivityStatus>> = {
	pending: "pending",
	running: "pending",
	done: "success",
	error: "error",
	cancelled: "aborted",
};

/** Summary characters a failed call's row keeps ahead of its error. */
const CONCISE_ERROR_SUMMARY_WIDTH = 48;

/** What a concise row shows of a call. */
export interface ConciseCall {
	readonly name: string;
	readonly args: unknown;
	/** Wall-clock ms the model made the call. */
	readonly timestamp: number;
	readonly status: AgentActivityStatus;
	/** What a failed call reported (its result's text). */
	readonly error?: string;
}

/**
 * A call's concise row, in the Agent Hub's recent-activity format: when it was made, its status,
 * the tool and its intent (else a short summary of its args). A failure appends the last line of
 * what it reported, so the error stays readable without opening the card.
 */
export function conciseActivityLine(call: ConciseCall): HubRecentLine {
	const line = recentActivityLine({
		timestamp: call.timestamp,
		kind: "tool",
		status: call.status,
		title: call.name,
		toolName: call.name,
		...toolCallSummary(call.name, providerDisplayData(call.args)),
	});
	const text = call.status === "error" ? providerDisplayText(call.error?.trimEnd() ?? "") : "";
	const gist = text.slice(text.lastIndexOf("\n") + 1).trim();
	// Args and tool output reach Tern's head as they are: one plain line, no control sequences.
	return {
		...line,
		summary: sanitizeDisplaySingleLine(
			gist ? `${truncate(line.summary, CONCISE_ERROR_SUMMARY_WIDTH)} — ${gist}` : line.summary,
		),
	};
}

/** The concise row of a tool card's call. */
function conciseLine(call: ToolCall): HubRecentLine {
	const status = ACTIVITY_STATUS[call.status()];
	const result = call.facts.result();
	return conciseActivityLine({
		name: call.name,
		args: call.facts.args(),
		timestamp: call.calledAt,
		status,
		...(status === "error" && result ? { error: resultTextOnly(result) } : {}),
	});
}

/** The call's intent line (`i` arg), if it gave one: its brief label (`README` of `README: reflow the intro`). */
function callIntent(args: unknown): string | undefined {
	if (!isRecord(args)) return undefined;
	const intent = args[INTENT_FIELD];
	return typeof intent === "string" ? toolIntentLabel(intent).trim() || undefined : undefined;
}

/** Whether a JSX value holds any node (to tell an empty body from a real one). */
function flattenNodes(value: JSXNode): unknown[] {
	if (value === undefined || value === null || value === false || value === true || value === "") return [];
	if (Array.isArray(value)) return value.flatMap(item => flattenNodes(item as JSXNode));
	if (typeof value === "function") return flattenNodes(value());
	return [value];
}
