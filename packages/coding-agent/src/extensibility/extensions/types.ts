/**
 * Extension system types.
 *
 * Extensions are TypeScript modules that can:
 * - Subscribe to agent lifecycle events
 * - Register LLM-callable tools
 * - Register commands, keyboard shortcuts, and CLI flags
 * - Interact with the user via UI primitives
 */

import type {
	AssistantTextRenderer,
	AssistantThinkingRenderer,
	ExtensionRender,
	ExtensionTheme,
	ExtensionUiFactory,
	ExtensionUiHost,
	ExtensionWidgetContent,
	MessageRenderer,
	TranscriptPresenter,
} from "./render-types";
export type {
	AssistantThinkingRenderer,
	ExtensionRender,
	ExtensionRows,
	ExtensionTheme,
	ExtensionUiFactory,
	ExtensionUiHost,
	ExtensionWidgetContent,
	MessageRenderer,
} from "./render-types";
export {
	type MessageRenderOptions,
	type AssistantThinkingRenderContext,
	type AssistantTextRenderContext,
	type AssistantTextRenderer,
	type TranscriptBlock,
	type TranscriptEvent,
	type TranscriptPresentation,
	type TranscriptPresenter,
} from "./render-types";
import type { type as ArkType } from "@oh-my-pi/omptype";
import type * as TypeBox from "@oh-my-pi/omptype/typebox";
import type * as zod from "@oh-my-pi/omptype/zod";
import type {
	AgentMessage,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ThinkingLevel,
	ToolApproval,
	ToolLoadMode,
} from "@oh-my-pi/pi-agent-core";
import type { CompactionResult } from "@oh-my-pi/pi-agent-core/compaction";
import type { ContextUsage } from "../../modes/view-model/status-line/types";
import type { LoopConditionConfig } from "../../modes/view-model/status-line/loop";
import type { LivePhase } from "../../modes/view-model/apps/live-visualizer";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import type { ContextBreakdown } from "../../session/context-usage";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	AssistantMessageEventStream,
	Context,
	ImageContent,
	Model,
	ModelSpec,
	ProviderResponseMetadata,
	ServiceTier,
	ServiceTierByFamily,
	ServiceTierFamily,
	SimpleStreamOptions,
	Static,
	TextContent,
	ToolResultMessage,
	TSchema,
	UsageProvider,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/oauth/types";
import type { KeyEvent } from "@oh-my-pi/pi-tui";
import type { MouseTracking } from "@oh-my-pi/pi-tui/driver/io";
import type { Theme } from "@oh-my-pi/pi-tui/theme/contract";
import type { Keybinding } from "../../config/keybindings/app-keybindings";
import type { AutocompleteItem, AutocompleteProvider } from "../../autocomplete/autocomplete";
import type { KeyId } from "../../config/keybindings/key-id";
import type { logger as PiLogger } from "@oh-my-pi/pi-utils";
import type { KeybindingsManager } from "../../config/keybindings/keybindings";
import type { ComposerDecorator, SubmitTransform } from "../../ui/composer/composer";
import type { VimMode } from "../../ui/composer/vim";
import type { ComposerShape } from "../../ui/styles/composer/shapes";
import type { CodeReviewAnnotation, TextReviewAnnotation } from "../custom-commands/bundled/annotate/annotation-types";
export type { ComposerDecoration, ComposerDecorator, SubmitTransform } from "../../ui/composer/composer";
export type { VimMode } from "../../ui/composer/vim";
export type {
	ComposerChromeContext,
	ComposerRowContext,
	ComposerRowRender,
	ComposerShape,
} from "../../ui/styles/composer/shapes";
import type { ModelRegistry, ProviderConfigInput } from "../../config/model-registry";
import type { PythonResult } from "../../eval/py/executor";
import type { BashResult } from "../../exec/bash-executor";
import type { LiveTranscript } from "../../live/controller";
import type { ExecOptions, ExecResult } from "../../exec/exec";
import type * as PiCodingAgent from "../../index";
import type { LocalProtocolOptions } from "../../internal-urls/local-protocol";
import type { LoopLimitConfig } from "../../modes/loop-limit";
import type { MemoryRuntimeContext } from "../../memory-backend";
import type { AsyncJobManagerApi } from "../../async/job-manager";
import type { AsyncJobSnapshot, SendUserMessageOptions } from "../../session/agent-session";
import type { ExtensionAgentAccess } from "./agent-run";
import type { EphemeralTurnOptions, EphemeralTurnResult } from "../../session/agent-session-types";
import type { CompactMode } from "../../session/compaction";
import type { CustomMessagePayload } from "../../session/messages";
import type { ReadonlySessionManager, SessionManager } from "../../session/session-manager";
import type { BashToolInput, GlobToolInput, GrepToolInput, ReadToolInput, WriteToolInput } from "../../tools";
import type { TodoOperation, TodoPhase } from "../../tools/details/todo";
import type { ApprovalMode, ResolvedApproval } from "../../tools/approval";
import type { FileDeleteFallbackHandler, FileWriteFallbackHandler } from "../../tools/file-write-fallback";
import type { EventBus } from "../../utils/event-bus";
import type {
	AgentEndEvent,
	AgentStartEvent,
	AutoCompactionEndEvent,
	AutoCompactionStartEvent,
	AutoRetryEndEvent,
	AutoRetryStartEvent,
	CacheWarmingDecisionEvent,
	CacheWarmingDecisionEventResult,
	ContextEvent,
	GoalUpdatedEvent,
	RetryFallbackAppliedEvent,
	RetryFallbackSucceededEvent,
	SessionBeforeBranchEvent,
	SessionBeforeBranchResult,
	SessionBeforeCompactEvent,
	SessionBeforeCompactResult,
	SessionBeforeShutdownEvent,
	SessionBeforeShutdownResult,
	SessionBeforeSwitchEvent,
	SessionBeforeSwitchResult,
	SessionBeforeTreeEvent,
	SessionBeforeTreeResult,
	SessionBranchEvent,
	SessionClearEvent,
	SessionCompactEvent,
	SessionCompactingEvent,
	SessionCompactingResult,
	SessionEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	SessionStopEvent,
	SessionStopEventResult,
	SessionSwitchEvent,
	SessionTreeEvent,
	TodoReminderEvent,
	ToolCallEventResult,
	ToolEventIdentity,
	ToolResultEvent,
	ToolResultEventResult,
	TtsrTriggeredEvent,
	TurnEndEvent,
	TurnStartEvent,
} from "../shared-events";
import type { SessionControlContext } from "../session-handler-types";
import type { Skill } from "../skills";
import type { SlashCommandInfo } from "../slash-commands";
import type { TerminalLaunchRequest, TerminalLaunchResult } from "../../subprocess/terminal-launch";

export type { Theme };
export type { KeybindingsManager } from "../../config/keybindings/keybindings";
export type { AppKeybinding, Keybinding } from "../../config/keybindings/app-keybindings";
export type { ExecOptions, ExecResult } from "../../exec/exec";
export type { AgentToolResult, AgentToolUpdateCallback };

// ============================================================================
// UI Context
// ============================================================================

export interface ExtensionUISelectOption {
	label: string;
	description?: string;
	/**
	 * Icon before the label (`file`, `lock`, `eye`): Tern draws its icon of that name, the terminal the
	 * symbol preset's `icon.<name>` glyph. A name either lacks is left out there.
	 */
	icon?: string;
}

export type ExtensionUISelectItem = string | ExtensionUISelectOption;

import type { ExtensionUISearchSource } from "./search-select";

import type {
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResult,
	ExtensionAskDialogSubmitResult,
} from "../../modes/view-model/overlays/ask-dialog";
export type {
	ExtensionAskDialogOption,
	ExtensionAskDialogQuestion,
	ExtensionAskDialogResultItem,
	ExtensionAskDialogSubmitResult,
	ExtensionAskDialogChatResult,
	ExtensionAskDialogResult,
} from "../../modes/view-model/overlays/ask-dialog";

import type { HtmlFormResult, HtmlFormValue } from "../../tools/html-form/data";
import type { HtmlForm } from "../../tools/html-form/parse";
export type { FormImages, HtmlFormData, HtmlFormResult, HtmlFormValue, OptionNote } from "../../tools/html-form/data";

/**
 * A submitted {@link ExtensionUIContext.formDialog}: the form's {@link HtmlFormResult} answers, plus
 * whether its countdown ran out before they were given. Notes, images and `timedOut` come only from
 * the interactive form dialog; ACP elicitation and field-by-field hosts never set them.
 */
export interface ExtensionFormDialogResult extends HtmlFormResult {
	timedOut?: boolean;
}

/** How a {@link ExtensionUIContext.declinableFormDialog} ended without a submit: refused, or closed without a choice. */
export type ExtensionFormDismissal = "decline" | "cancel";

/** A complete answer to an interactive ask, or a request to dismiss it. */
export type ExtensionAskAnswer =
	| "cancel"
	| {
			/** Every named editable control is required. Use null for an unselected single choice or skipped card. */
			data: Record<string, HtmlFormValue | null>;
			/** Optional single-line notes on named cards, including skipped cards. */
			notes?: Record<string, string>;
	  };

export function getExtensionUISelectOptionLabel(option: ExtensionUISelectItem): string {
	return typeof option === "string" ? option : option.label;
}

/** Answers an ask dialog whose timeout elapsed: each question gets its recommended option, else the first. */
export function timedOutAskDialogResult(questions: ExtensionAskDialogQuestion[]): ExtensionAskDialogSubmitResult {
	return {
		kind: "submit",
		results: questions.map(question => {
			const labels = question.options.map(option => option.label);
			const fallbackIndex = Math.min(Math.max(question.recommended ?? 0, 0), Math.max(labels.length - 1, 0));
			const fallback = labels[fallbackIndex];
			return {
				id: question.id,
				question: question.question,
				options: labels,
				multi: question.multi ?? false,
				selectedOptions: fallback === undefined ? [] : [fallback],
				customInput: undefined,
				timedOut: true,
			};
		}),
	};
}

export interface ExtensionFormDialogOptions extends ExtensionUIDialogOptions {
	/** Let session extensions discover and answer this form as an ask. Omit for private dialogs. */
	asAsk?: { toolCallId?: string };
}

/** UI dialog options for extensions. */
export interface ExtensionUIDialogOptions {
	signal?: AbortSignal;
	timeout?: number;
	/** Invoked when the UI times out while waiting for a selection/input */
	onTimeout?: () => void;
	/** Invoked when the UI-managed timeout countdown starts */
	onTimeoutStart?: () => void;
	/** Invoked when user input resets a UI-managed timeout countdown */
	onTimeoutReset?: () => void;
	/**
	 * Form dialogs: invoked when `signal` closes the form before a submit (a message the user sent
	 * instead), with the answers the user changed from the form's defaults and their option notes.
	 */
	onAbandon?: (given: ExtensionFormDialogResult) => void;
	/**
	 * Host hint to mask entered characters in `input` dialogs.
	 * Enforced by the interactive TUI (masked as bullets), forwarded on RPC `input`
	 * requests for hosts that honor it, and rejected (`undefined`) in ACP mode where
	 * form elicitation does not support secret masking.
	 */
	secret?: boolean;
	/** Initial cursor position for select dialogs (0-indexed) */
	initialIndex?: number;
	/** Render an outlined list for select dialogs */
	outline?: boolean;
	/** Invoked when user presses left arrow in select dialogs */
	onLeft?: () => void;
	/** Invoked when user presses right arrow in select dialogs */
	onRight?: () => void;
	/** Invoked when user presses the external editor shortcut in select dialogs */
	onExternalEditor?: () => void;
	/** Optional footer hint text rendered by interactive selector */
	helpText?: string;
	/** Render a leading radio/checkbox marker before each markable option in
	 *  select dialogs (matches the ask transcript). "radio" fills the cursor row
	 *  for single-choice; "checkbox" reflects `checkedIndices` per row for
	 *  multi-select. Options beyond `markableCount` keep the plain cursor. */
	selectionMarker?: "radio" | "checkbox";
	/** For `selectionMarker: "checkbox"`: option indices currently checked. */
	checkedIndices?: readonly number[];
	/** Number of leading options that receive a selection marker; the remaining
	 *  trailing options (e.g. "Other"/"Done" actions) keep the plain cursor.
	 *  Defaults to all options when `selectionMarker` is set. */
	markableCount?: number;
	/** Allow image pastes in rich ask-dialog custom-answer prompts and in `formDialog` notes and free-text answers (text fields, Other). */
	acceptImages?: boolean;
	/**
	 * Select dialogs: the prompt asks for permission (such as a tool approval) rather than a plain
	 * answer, so hosts can render it as one. Forwarded on RPC `select` requests as `approval: true`.
	 */
	approval?: boolean;
	/**
	 * Approval dialogs: the tool call the prompt gates, so hosts can show it on that call.
	 * Forwarded on RPC `select` requests.
	 */
	toolCallId?: string;
	/** Approval dialogs: the eval or `bash` call that dispatched the gated call, when there is one. Forwarded on RPC `select` requests. */
	parentToolCallId?: string;
}

/** Raw terminal input listener for extensions. */
export type TerminalInputHandler = (data: string) => { consume?: boolean; data?: string } | undefined;

export type WidgetPlacement = "aboveEditor" | "belowEditor";

export interface ExtensionWidgetOptions {
	placement?: WidgetPlacement;
}

/** An open `ExtensionUIContext.custom()` overlay. */
export interface ExtensionOverlayHandle {
	readonly closed: boolean;
	/** Close the overlay (idempotent); the `custom()` promise stays pending until `done` is called. */
	close(): void;
	/** Whether keyboard focus is on the overlay or a node inside it (false once closed). */
	isFocused(): boolean;
}

/** Options for `ExtensionUIContext.custom()`. */
export interface ExtensionCustomOptions {
	/** Show the view as an overlay over the transcript instead of in place of the editor. */
	overlay?: boolean;
	/** Take the whole screen (the terminal's alternate screen) while the overlay is open. */
	fullscreen?: boolean;
	/** Terminal mouse reporting while the overlay is open; omitted inherits the underlying mode. */
	mouse?: MouseTracking;
	/** Invoked with the overlay handle once the overlay is open (overlay mode only). */
	onHandle?: (handle: ExtensionOverlayHandle) => void;
	/** Abort the custom UI and reject its promise. */
	signal?: AbortSignal;
}

/** Builds a `ExtensionUIContext.custom()` view; call `done` to close it and resolve `custom()`. */
export type ExtensionCustomFactory<T> = (
	ui: ExtensionUiHost,
	theme: ExtensionTheme,
	keybindings: KeybindingsManager,
	done: (result: T) => void,
) => ExtensionRender | Promise<ExtensionRender>;

/** A key handler on the built-in composer: true takes the key before the composer's own bindings. */
export type ExtensionComposerKeyHandler = (key: KeyEvent) => boolean;

/** The composer's Vim state, the inputs of the built-in `vim` status-line segment. */
export interface ExtensionComposerVimState {
	/** The Vim mode; null when Vim is off (`tui.vimMode`). */
	mode: VimMode | null;
	/** The half-typed Vim command (`2d`, `"a`); empty when none or without Vim. */
	pending: string;
	/** Lines the Visual selection spans; 0 outside Visual modes. */
	selectedLines: number;
}

/**
 * Hooks on the built-in composer (the prompt editor). They replace the old custom editor
 * components: extensions shape, decorate and intercept the one composer instead of replacing it.
 */
export interface ExtensionComposerHooks {
	/** Consult `handler` for every key before the composer's own bindings; returns its removal. */
	addKeyHandler(handler: ExtensionComposerKeyHandler): () => void;
	/** Style ranges of the draft (re-run on every edit); returns its removal. */
	addDecorator(decorator: ComposerDecorator): () => void;
	/** Rewrite what a submission sends, or cancel it (return `undefined`; the draft stays); `undefined` removes it. */
	setSubmitTransform(transform: SubmitTransform | undefined): void;
	/**
	 * Draw the composer with the shape registered as `id` (`registerComposerShape` or a built-in);
	 * `undefined` restores the user's configured shape.
	 */
	setShape(id: string | undefined, paddingX?: number): void;
	/** The current Vim state (mode null when Vim is off). */
	vimState(): ExtensionComposerVimState;
	/**
	 * Call `listener` with the new state whenever the Vim mode, pending command or Visual selection
	 * changes (Vim toggled off reports mode null); not called for the current state. Returns its removal.
	 */
	onVimChange(listener: (state: ExtensionComposerVimState) => void): () => void;
}

/** Wrap the current autocomplete provider with additional behavior (pi-compatible). */
export type AutocompleteProviderFactory = (current: AutocompleteProvider) => AutocompleteProvider;

/** The renderings of a tool-approval prompt passed to `ExtensionUIContext.approve()`. */
export interface ExtensionApprovalPrompt {
	full: string;
	compact: string;
	/** A `bash` call's command, untruncated (redacted as the prompts are), for a host that draws it as shell. */
	shellCommand?: string;
	/** Label of the "approve for this session" choice; absent when the call must be approved each time. */
	session?: string;
	/**
	 * Grants an `always-ask-cached` prompt can remember, in display order; absent otherwise. A host
	 * that does not render them still answers `once`/`session`/`deny`.
	 */
	grants?: readonly ExtensionApprovalGrant[];
}

/** One remembered-approval choice of an `always-ask-cached` prompt. */
export interface ExtensionApprovalGrant {
	/** `folder`: the directory around the call, its own entries only; `target`: the exact file or URL. */
	scope: "folder" | "target";
	/** Label of the choice remembered for this session, e.g. `Approve Directory: ~/src`. */
	label: string;
	/** Label of the same choice remembered across sessions, e.g. `Always Approve Directory: ~/src`. */
	alwaysLabel: string;
}

/**
 * An answer to `ExtensionUIContext.approve()`: this call only, later like calls this session too,
 * one of the prompt's {@link ExtensionApprovalPrompt.grants} (`always`: across sessions), or no.
 */
export type ExtensionApprovalAnswer =
	| "once"
	| "session"
	| "deny"
	| { grant: ExtensionApprovalGrant["scope"]; always: boolean };

/**
 * UI context for extensions to request interactive UI.
 * Each mode (interactive, RPC, print) provides its own implementation.
 */
// fallow-ignore-next-line code-duplication
// Parallel to HookUIContext: extensions expose a strictly larger UI surface
// (composer hooks, header/footer, widgets, theming, terminal input)
// and may be invoked from event handlers that have already taken the agent
// loop's lock — hooks intentionally cannot.
export interface ExtensionUIContext {
	/** True when selector timeouts start only after the dialog is presented. */
	timeoutStartsOnPresentation?: boolean;
	/** True when pasteToEditor updates a local or remote composer; absent means unsupported. */
	supportsEditor?: boolean;
	/** Show a selector and return the selected label, even when an option also includes a description. */
	select(
		title: string,
		options: ExtensionUISelectItem[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<string | undefined>;

	/**
	 * Show a selector over options `source` fetches as the user types, with paging, and resolve the picked
	 * item's value. Absent on hosts that cannot redraw an open list; call {@link searchSelect} from
	 * `./search-select`, which falls back to `select` and `input` there. A countdown (`timeout`) is not honored:
	 * the selector waits for the user.
	 */
	searchSelect?<T>(
		title: string,
		source: ExtensionUISearchSource<T>,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<T | undefined>;

	/** Show a confirmation dialog. */
	confirm(title: string, message: string, dialogOptions?: ExtensionUIDialogOptions): Promise<boolean>;
	/** Create a pane or multiplexer group and run an argv command when the TUI host supports it. */
	openTerminal?(request: TerminalLaunchRequest): Promise<TerminalLaunchResult>;

	/** Show a text input dialog. */
	input(title: string, placeholder?: string, dialogOptions?: ExtensionUIDialogOptions): Promise<string | undefined>;

	/** Show the rich ask dialog when the interactive TUI surface is available. */
	askDialog?(
		questions: ExtensionAskDialogQuestion[],
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionAskDialogResult | undefined>;

	/**
	 * Show an HTML `<form>` (see `src/tools/html-form/parse.ts`) as an interactive form and
	 * resolve its data on submit, `undefined` on cancel. With `timeout`, the form's current values
	 * submit when it elapses (`timedOut: true`); input resets the countdown. Absent on hosts that
	 * cannot draw a form; callers then fall back to field-by-field `select`/`input`/`editor`.
	 */
	formDialog?(
		html: string,
		dialogOptions?: ExtensionFormDialogOptions,
	): Promise<ExtensionFormDialogResult | undefined>;

	/**
	 * {@link formDialog} for a caller that tells refusing from not answering (an MCP elicitation): the
	 * form also offers Decline, which resolves `"decline"`; closing it resolves `"cancel"`. Absent on
	 * hosts that only see a form closed; callers then use {@link formDialog} and read `undefined` as `"cancel"`.
	 */
	declinableFormDialog?(
		html: string,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionFormDialogResult | ExtensionFormDismissal>;

	/**
	 * Show a tool-approval prompt; anything but an explicit approval is `deny`, `session` only when
	 * the prompt offers it, and a grant only one the prompt lists. Each prompt is a title line then
	 * details: `compact` summarizes the tool's own details (command, path, content) to one row for a
	 * host with little room, `full` keeps them whole. Absent: callers fall back to a `select`.
	 */
	approve?(
		prompt: ExtensionApprovalPrompt,
		dialogOptions?: ExtensionUIDialogOptions,
	): Promise<ExtensionApprovalAnswer>;

	/** Show a notification to the user. */
	notify(message: string, type?: "info" | "warning" | "error"): void;

	/** Listen to raw terminal input (interactive mode only). Returns an unsubscribe function. */
	onTerminalInput(handler: TerminalInputHandler): () => void;

	/**
	 * Draw the assistant reply sent at `timestamp` (`message.timestamp`) again, re-running the
	 * assistant text renderers, e.g. after a click changed what they return. Interactive mode only,
	 * and only while `extensionRenderers.assistantText` is on; a no-op elsewhere.
	 */
	rerenderMessage(timestamp: number): void;

	/**
	 * Ask the transcript presenters again for the blocks with these ids (`TranscriptBlock.id`)
	 * and redraw those whose display changed. omp re-asks on its own only when a block's data
	 * changes; call this when the presenter's own state changes (an `agent_end` handler marking a
	 * run's calls done, say). A changed block with rows already in terminal scrollback replays the
	 * transcript once. Interactive mode only; a no-op elsewhere.
	 */
	refreshTranscript(ids: readonly string[]): void;

	/**
	 * True while a link whose scheme an extension registered can be picked to raise `link_activate`:
	 * interactive mode with `extensionRenderers.assistantText` on, and either a Tern that routes link
	 * clicks back (its `links` feature; the link-hint key then works there too) or, in a plain
	 * terminal, the link-hint key (`app.links.hint`, Alt+O by default) bound or `tui.mouse` on. Any of
	 * these changing redraws the transcript and re-runs the assistant text renderers, so a renderer
	 * can read this on each call, e.g. to show content inline instead of behind a link nobody can
	 * pick. False everywhere else.
	 */
	getLinkClicksAvailable(): boolean;

	/** Set status text in the footer/status bar. Pass undefined to clear. */
	setStatus(key: string, text: string | undefined): void;

	/** Set the working/loading message shown during streaming. Call with no argument to restore default. */
	setWorkingMessage(message?: string): void;

	/**
	 * Set a widget above or below the editor: lines of text, or a factory returning pi-tui nodes or
	 * a rows object. Setting a key again replaces that widget; `undefined` removes it.
	 */
	setWidget(key: string, content: ExtensionWidgetContent, options?: ExtensionWidgetOptions): void;

	/** Set a custom footer (pi-tui nodes or rows), or undefined to restore the built-in footer. */
	setFooter(factory: ExtensionUiFactory | undefined): void;

	/** Set a custom header (pi-tui nodes or rows), or undefined to restore the built-in header. */
	setHeader(factory: ExtensionUiFactory | undefined): void;

	/** Set the terminal window/tab title. */
	setTitle(title: string): void;

	/**
	 * Show a custom view with keyboard focus until `done` is called: pi-tui nodes (one root node,
	 * which takes focus: handle keys with its `onKey`) or a rows object (keys arrive at its
	 * `handleInput` as raw input).
	 */
	custom<T>(factory: ExtensionCustomFactory<T>, options?: ExtensionCustomOptions): Promise<T>;

	/** Set the text in the core input editor. */
	setEditorText(text: string): void;

	/**
	 * Paste text into the core input editor.
	 *
	 * Interactive mode should route through the editor's paste handling (e.g. large pastes collapse into a chip).
	 * Non-interactive modes may fall back to replacing the editor text.
	 */
	pasteToEditor(text: string): void;

	/** Get the current text from the core input editor. */
	getEditorText(): string;

	/** Show a multi-line editor for text editing. */
	editor(
		title: string,
		prefill?: string,
		dialogOptions?: ExtensionUIDialogOptions,
		editorOptions?: { promptStyle?: boolean },
	): Promise<string | undefined>;

	/**
	 * Stack additional autocomplete behavior on top of the built-in provider
	 * (pi-compatible). Interactive mode rebuilds the editor's provider through
	 * every registered factory, in registration order; headless modes (print,
	 * RPC, ACP, subagents) accept and ignore the factory.
	 */
	addAutocompleteProvider(factory: AutocompleteProviderFactory): void;

	/** Hooks on the built-in composer; absent where there is none (RPC, ACP, print mode). */
	readonly composer?: ExtensionComposerHooks;

	/** Get the current theme for styling. */
	readonly theme: ExtensionTheme;

	/** Get all available themes with names and paths. */
	getAllThemes(): Promise<{ name: string; path: string | undefined }[]>;

	/** Load a theme by name without switching to it. */
	getTheme(name: string): Promise<ExtensionTheme | undefined>;

	/** Set the current theme by name or Theme object. */
	setTheme(theme: string | Theme): Promise<{ success: boolean; error?: string }>;

	/** Get current tool output expansion state. */
	getToolsExpanded(): boolean;

	/** Set tool output expansion state. */
	setToolsExpanded(expanded: boolean): void;
}

// ============================================================================
// Extension Context
// ============================================================================

export type { ContextBreakdown, ContextUsage };

/** One invocation's history-rewrite options and lifecycle callbacks. */
export interface CompactOptions {
	onComplete?: (result: CompactionResult) => void;
	onError?: (error: Error) => void;
	/**
	 * Force a one-off compaction mode for this invocation, replacing the
	 * configured `compaction.methodOrder`. Omitted = configured preference order.
	 */
	mode?: CompactMode;
	/** Cancel the compaction without interrupting any live turn. */
	signal?: AbortSignal;
	/**
	 * Internal summarizer guidance — piped only to native summarization, never
	 * exposed as `customInstructions` on the `session_before_compact` extension
	 * hook. Used by plan-mode "Approve and compact context" so extensions that
	 * treat `customInstructions` as user focus don't mistake plan-mode
	 * boilerplate for the operator's intent (issue #4359).
	 *
	 * When both `customInstructions` and `internalGuidance` are set, the
	 * summarizer uses `internalGuidance`; the hook still sees only the public
	 * `customInstructions`.
	 */
	internalGuidance?: string;
	/**
	 * A foreground compaction aborts any turn in flight and, once the summary is
	 * committed (or at once when there was nothing to compact), resumes it with
	 * the auto-continue nudge. Set this when the caller dispatches its own
	 * follow-up turn after compaction — plan-mode "Approve and compact context" —
	 * so the two don't double-prompt. Compactions that interrupt nothing never
	 * continue. Steer/follow-up messages queued during the compaction are
	 * unaffected: they always drain once compaction ends (issue #5800), before
	 * and independent of this option.
	 */
	suppressContinuation?: boolean;
	/**
	 * The model that will read the compacted context when the caller switches to
	 * it right after (a switch onto a smaller window compacts first). A
	 * provider-native method whose replay payload that model cannot read is
	 * skipped, so the switch does not land on a placeholder summary.
	 */
	readerModel?: Model;
}

/**
 * Context passed to extension event handlers.
 */
// fallow-ignore-next-line code-duplication
// Parallel to HookContext: extensions expose a strictly larger runtime
// surface (model registry, system prompt, shutdown, full session manager
// access). Field overlap is incidental; merging into a base would require
// hooks to widen their public contract.
/**
 * Read-only model query facade exposed at `ctx.models`. Lets an extension select a
 * model the same way core does — list authenticated models, read the session model,
 * resolve a model string or role alias, and compare model families — without reaching
 * into the mutable registry or re-implementing matching/family heuristics.
 */
export interface ExtensionModelQuery {
	/** Authenticated models available this session (the same set `--model` selection sees). */
	list(): Model[];
	/** The current session model, if one is set. */
	current(): Model | undefined;
	/**
	 * Resolve a model string (`provider/id`, bare id) or role alias (`@slow`, a
	 * configured role) to a Model, using the same settings-backed aliases and match
	 * preferences as core selection. Thinking/routing suffixes are accepted and resolved
	 * to the base model (pass effort separately). Returns undefined when nothing matches.
	 */
	resolve(spec: string): Model | undefined;
	/**
	 * Opaque lineage token for "are these the same family?" comparisons — every Claude
	 * point release shares a token, Claude and GPT differ. Backed by catalog canonical
	 * identity. Compare it; do not persist it (the vocabulary tracks new releases).
	 */
	family(model: Model): string;
}

/** Runtime host mode exposed to Pi-compatible extensions. */
export type ExtensionMode = "tui" | "rpc" | "json" | "print";

/**
 * Host wiring for the owning session's async jobs, backing `ctx.getAsyncJobSnapshot`/`ctx.cancelAsyncJob`, and
 * `ctx.startAsyncJob`/`ctx.startAgent` when the session has a job manager.
 */
export interface ExtensionAsyncJobAccess {
	getSnapshot(): AsyncJobSnapshot | null;
	cancel(id: string): boolean;
	/** The session's job manager; without it `ctx.startAsyncJob` and `ctx.startAgent` are absent. */
	manager?: AsyncJobManagerApi;
	/** Agent registry, bus and output naming `ctx.startAgent` uses; without it `ctx.startAgent` is absent. */
	agents?: ExtensionAgentAccess;
}

/** What a job body started by {@link ExtensionContext.startAsyncJob} receives. */
export interface ExtensionAsyncJobRunContext {
	/** Id of the job, as `wait`, `cancel`, and job listings show it. */
	jobId: string;
	/** Aborted when the job is cancelled (`cancel`, the job list, `ctx.cancelAsyncJob`) or the session ends. */
	signal: AbortSignal;
	/** Whether `signal` aborted because the session ended rather than a cancel: work elsewhere may keep running. */
	isShutdown(): boolean;
	/**
	 * Replace the job's progress text, which job views show as its output while it runs. Like a background `bash`
	 * job's output, only its last 50 KB (at most 3000 lines) is kept.
	 */
	reportProgress(text: string): Promise<void>;
}

/** A transcript message an agent started by {@link ExtensionContext.startAgent} records. */
export type ExtensionAgentMessage = UserMessage | AssistantMessage | ToolResultMessage;

/** An agent an extension runs elsewhere, as {@link ExtensionContext.startAgent} takes it. */
export interface ExtensionAgentSpec {
	/** Preferred id; cleaned and made unique like a `task` subagent's name. */
	name?: string;
	/** Agent type the roster and HUD show (default `"external"`). */
	agent?: string;
	/** One line on what it works on, for the roster, HUD and job list. */
	description?: string;
	/** Its assignment, recorded as the transcript's first user message. */
	task?: string;
	/** Model it runs on, for display. */
	model?: string;
	/**
	 * Take a message sent while a turn runs: from another agent (`agent://<id>` writes, peer messaging, a main-agent
	 * broadcast) or the operator (Agent Hub chat, the tray, collab chat, RPC `steer_subagent`). Throwing fails that send
	 * and the sender sees the error. Without it the agent refuses direct messages mid-turn; a broadcast it cannot take
	 * is dropped, never refused. Peer messages are not recorded in the transcript; `append` them if the remote side
	 * does not echo them.
	 */
	onMessage?(message: ExtensionAgentIncomingMessage): void | Promise<void>;
	/**
	 * Run the next turn for a direct or operator message sent once a turn ended. With it, an agent whose turn
	 * completes or fails goes idle instead of finishing, and stays messageable until the extension calls
	 * {@link ExtensionAgentStarted.close}, it is killed, or the session ends. Each turn is a `task` job delivered to
	 * the owner like the first; its string is the result, a rejection its failure. Broadcasts do not start turns.
	 */
	onFollowUp?(message: ExtensionAgentIncomingMessage, turn: ExtensionAgentRunContext): Promise<string>;
	/**
	 * Record what the operator types to it (Agent Hub, tray, collab, RPC `steer_subagent`) as user messages in its
	 * transcript, as a local agent's would be (default `true`). Set `false` when the remote side echoes them into what
	 * `run` appends.
	 */
	recordOperatorMessages?: boolean;
}

/** A message that reached an agent started by {@link ExtensionContext.startAgent}. */
export interface ExtensionAgentIncomingMessage {
	/** Sending agent's id, or `"user"` for the operator. */
	from: string;
	text: string;
	/** Typed by the operator (Agent Hub chat, collab chat, RPC `steer_subagent`). */
	operator?: true;
	/** A broadcast to every agent, not a direct message. */
	broadcast?: true;
}

/** What an agent's run started by {@link ExtensionContext.startAgent} receives. */
export interface ExtensionAgentRunContext {
	/** Its registry id: `agent://<id>`, `history://<id>`, the roster. */
	id: string;
	/** Id of the `task` job that tracks its run. */
	jobId: string;
	/** Aborted when it is cancelled or killed, or the session ends. */
	signal: AbortSignal;
	/** Whether `signal` aborted because the session ended rather than a cancel or kill. */
	isShutdown(): boolean;
	/**
	 * Record transcript messages, in order. `agent://`, `history://` and the Agent Hub read them, and the roster,
	 * HUD and job views show tokens, requests, cost and tools summed from them. Throws a `TypeError` on a message
	 * that is not a user, assistant or tool-result message. Ignored once this turn ended.
	 */
	append(messages: ExtensionAgentMessage | readonly ExtensionAgentMessage[]): void;
	/** Set the one-line gist of what it is doing now. Ignored once this turn ended. */
	setActivity(text: string): void;
}

/** What {@link ExtensionContext.startAgent} returns once the agent is registered. */
export interface ExtensionAgentStarted {
	id: string;
	/** Job id of its first turn. */
	jobId: string;
	/**
	 * End it for good, parked rather than killed: for when its remote side is gone or done. A running turn is
	 * cancelled (its result dropped); an idle agent just stops taking messages. Resolves once it is closed.
	 */
	close(): Promise<void>;
}

/**
 * The agent a session runs. Extension factories are rebound to every subagent session
 * (task tool, eval `agent()`, `/tan` clones), so this tells a handler which agent it is serving.
 * An advisor's own tool calls reach the advising session's `tool_call`/`tool_result` handlers
 * with `{ kind: "sub", id: "advisor", name: "advisor", depth: 0, parentId: <session agent id> }`.
 */
export interface ExtensionAgentIdentity {
	/**
	 * `"main"` for a top-level session, `"sub"` for any spawned session. Check this, not `depth`,
	 * to tell subagents apart: `/tan` clones are subagents at depth 0.
	 */
	kind: "main" | "sub";
	/** Agent registry id, e.g. `"Main"` or `"0-Explore"`. */
	id: string;
	/**
	 * Lowercased agent definition name, e.g. `"main"`, `"task"`, `"explore"`. Subagents spawned
	 * without a definition (such as `/tan` clones) report `"sub"`.
	 */
	name: string;
	/** Task-tool nesting depth: 0 for a top-level session and for subagents not spawned by `task`. */
	depth: number;
	/** Registry id of the spawning agent; absent for a top-level session. */
	parentId?: string;
}

/** Text an annotation run targets; `file` paths resolve against the live session cwd. */
export type AnnotationTextSource =
	| { kind: "text"; text: string; label?: string }
	| { kind: "file"; path: string }
	/** The latest non-empty assistant reply on the active branch. */
	| { kind: "last" };

/** A diff an annotation run targets, frozen once before notes are matched or the overlay opens. */
export type AnnotationDiffSource =
	/** A git-format patch supplied by the caller. */
	| { kind: "diff"; diff: string; label?: string }
	/** Staged + unstaged (or jj working-copy) changes in the live session cwd. */
	| { kind: "uncommitted" }
	/** A GitHub PR or GitLab MR: `https://github.com/owner/repo/pull/N`, `pr://owner/repo/N`, `https://<host>/<group>/<project>/-/merge_requests/N`, or `mr://<host>/<group>/<project>/N/diff`. */
	| { kind: "pr"; ref: string };

export type AnnotationSource = AnnotationTextSource | AnnotationDiffSource;

/**
 * A note on a text source: whole-source when `line` is omitted, else one 1-based source line.
 * `quote` pins the expected line text; when it differs from the current line, the note rejects.
 */
export interface AnnotationTextNote {
	note: string;
	line?: number;
	quote?: string;
}

/**
 * A note on a diff source: whole-file when `line` is omitted. `line` is a line number on
 * `side` (default `"new"`; use `"old"` for removed lines); `occurrence` picks among repeated
 * sections for the same path (default 1). `rawLine` pins the expected diff row including its
 * `+`/`-`/space prefix; when it differs from the matched row, the note rejects.
 */
export interface AnnotationDiffNote {
	path: string;
	note: string;
	line?: number;
	side?: "old" | "new";
	occurrence?: number;
	rawLine?: string;
}

/**
 * Where the built feedback goes. `"auto"` pastes into the composer when the interactive TUI
 * editor is available and the text is not an LLM review request; otherwise it sends.
 * `"paste"` and `"send"` force one channel (`"send"` uses `pi.sendUserMessage` semantics and
 * queues as a follow-up while the agent is streaming); `"none"` only returns the text.
 */
export type AnnotationDelivery = "auto" | "paste" | "send" | "none";

interface AnnotationRequestBase {
	deliver?: AnnotationDelivery;
}

/** Diff-only options: `review` builds the full `/review` request; `focus` adds review focus text. */
interface AnnotationDiffRequestOptions {
	review?: boolean;
	focus?: string;
}

/** Text sources never build an LLM review request, so the diff-only options are rejected. */
interface AnnotationTextRequestOptions {
	review?: never;
	focus?: never;
}

export type AnnotationSubmitRequest =
	| (AnnotationRequestBase &
			AnnotationTextRequestOptions & { source: AnnotationTextSource; notes: AnnotationTextNote[] })
	| (AnnotationRequestBase &
			AnnotationDiffRequestOptions & {
				source: AnnotationDiffSource;
				notes: AnnotationDiffNote[];
			});

export type AnnotationOpenRequest =
	| (AnnotationRequestBase & AnnotationTextRequestOptions & { source: AnnotationTextSource })
	| (AnnotationRequestBase & Pick<AnnotationDiffRequestOptions, "focus"> & { source: AnnotationDiffSource });

interface AnnotationResultBase {
	/** Feedback exactly as `/annotate` renders it; undefined when there was nothing to report. */
	text: string | undefined;
	/** Channel the text went to; `"none"` when it was only returned. */
	delivered: "paste" | "send" | "none";
}

/** Result for a text source (`text`, `file`, `last`). */
export interface AnnotationTextResult extends AnnotationResultBase {
	kind: "text";
	review: false;
	/** Normalized notes: line notes carry the quoted source line. */
	annotations: TextReviewAnnotation[];
	/**
	 * Set only by `open` when the operator replaced the source through the external editor
	 * inside the overlay; `text` and `annotations` refer to this edited text, not the original.
	 */
	editedText?: string;
}

/** Result for a diff source (`diff`, `uncommitted`, `pr`). */
export interface AnnotationDiffResult extends AnnotationResultBase {
	kind: "diff";
	/** Whether `text` is an LLM review request rather than pasteable notes. */
	review: boolean;
	/** Normalized notes: line notes carry the matched diff row. */
	annotations: CodeReviewAnnotation[];
}

/** Discriminated by `kind`, which follows the request source. */
export type AnnotationResult = AnnotationTextResult | AnnotationDiffResult;

/**
 * `/annotate` as an API. `submit` turns caller-supplied notes into the same feedback without UI;
 * `open` mounts the annotation overlay on a caller-chosen source (`mode === "tui"` only) and
 * resolves with the operator's notes, or undefined when dismissed.
 * Both reject when a source cannot be read or a note does not match its source.
 */
export interface ExtensionAnnotationsAPI {
	submit(request: AnnotationSubmitRequest): Promise<AnnotationResult>;
	open(request: AnnotationOpenRequest): Promise<AnnotationResult | undefined>;
}

/**
 * Builds `ctx.annotations` for one context. `getContext` is read per call so the API sees the
 * receiving context's live cwd and UI; the host injects the implementation.
 */
export type ExtensionAnnotationsFactory = (
	getContext: () => ExtensionContext,
	sendUserMessage: (text: string, options?: SendUserMessageOptions) => void,
) => ExtensionAnnotationsAPI;

/** Options for {@link ExtensionContext.startLive}. */
export interface ExtensionLiveStartOptions {
	/**
	 * SDP offer from the extension's own WebRTC peer, e.g. a browser `RTCPeerConnection` with one
	 * sendrecv Opus audio track and an `oai-events` data channel. That peer carries all audio;
	 * the host opens no microphone or speaker.
	 */
	sdpOffer: string;
	/** Realtime voice; defaults to the `live.voice` setting. */
	voice?: string;
	/**
	 * Template replacing the bundled live instructions, rendered with
	 * `{ username, firstName }` like the bundled prompt.
	 */
	instructions?: string;
	/**
	 * Phase changes (`connecting`, `listening`, `working`, `muted`, `error`). `muted` is a request:
	 * the host has no track to mute, so silence the peer's microphone track until the next phase.
	 */
	onPhase?(phase: LivePhase): void;
	/** Streaming and final transcripts of both sides of the conversation. */
	onTranscript?(transcript: LiveTranscript): void;
	/**
	 * Called exactly once when the session ends, with the failure that ended it if any. A start
	 * that fails to connect calls it too, before `startLive` rejects.
	 */
	onEnd?(error?: Error): void;
}

/** A live voice session started by {@link ExtensionContext.startLive}. */
export interface ExtensionLiveSession {
	/** SDP answer to apply to the extension's peer. */
	sdpAnswer: string;
	/** Voice requested (`live.voice` or the start option); absent uses the account's selected voice. */
	voice?: string;
	/**
	 * Ends the session; resolves once it has stopped. Safe to call repeatedly. The host has no media
	 * peer, so it never sees the extension's peer go away: call this when that peer disconnects
	 * (`connectionstatechange` to `failed` or `closed`, or the relay socket closing). Until then the
	 * call stays open and the TUI keeps its live visualizer up.
	 */
	stop(): Promise<void>;
}

export interface ExtensionContext {
	/** Effective session mode (ACP reports `always-ask` for the implicit `yolo` default), not a decision for a particular call; `undefined` without a session. */
	getApprovalMode(): ApprovalMode | undefined;
	/** UI methods for user interaction */
	ui: ExtensionUIContext;
	/** Current run mode. Use `"tui"` to guard terminal-only UI such as custom components. */
	mode: ExtensionMode;
	/** Get current context usage for the active model. */
	getContextUsage(): ContextUsage | undefined;
	/** Get the `/context` breakdown by category, plus free space and auto-compaction buffer. */
	getContextBreakdown(): Promise<ContextBreakdown | undefined>;
	/** Get a read-only snapshot of async jobs owned by this session. */
	getAsyncJobSnapshot(): AsyncJobSnapshot | null;
	/**
	 * Cancel a running async job this session owns (an id from {@link getAsyncJobSnapshot}), as `/jobs kill <id>`
	 * does. Returns false when this session owns no running job by that id, or no session owns the context.
	 */
	cancelAsyncJob(id: string): boolean;
	/** Compact the session context (interactive mode shows UI). */
	compact(instructionsOrOptions?: string | CompactOptions): Promise<void>;
	/** Whether UI is available (false in print/RPC mode) */
	hasUI: boolean;
	/** Current working directory */
	cwd: string;
	/** Session manager (read-only) */
	sessionManager: ReadonlySessionManager;
	/** Model registry for API key resolution */
	modelRegistry: ModelRegistry;
	/** Calling session's `local://` root mapping for external tool bridges. */
	localProtocolOptions?: LocalProtocolOptions;
	/** Current model (may be undefined) */
	model: Model | undefined;
	/** Read-only model query facade: list / current / resolve / family. */
	models: ExtensionModelQuery;
	/** Whether the agent is idle (not streaming) */
	isIdle(): boolean;
	/** Abort the current agent operation */
	abort(): void;
	/** Whether there are queued messages waiting */
	hasPendingMessages(): boolean;
	/** Gracefully shutdown and exit. */
	shutdown(): void;
	/**
	 * Answer the open interactive plan review as if the operator picked `choice` in it.
	 * `refine` needs non-empty `input.feedback`, which is sent as the next planning prompt.
	 * `save` writes the plan under its default file name without the path prompt; the review
	 * stays open and still takes an answer (no `plan_review_resolved`).
	 * Approvals execute the plan as it is when picked (in-overlay edits, else the plan
	 * file), which may differ from the `planContent` that `plan_review_requested` reported.
	 * `input.role` selects an approval's execution tier, matched against `plan_review_requested`'s
	 * `tiers` by role name; without it the approval runs on the tier selected in the
	 * overlay's model slider. `role` applies only to approvals (`execute`, `compact`, `keep`).
	 * False when that review is not open, the choice is disabled (with `input.role`, on that tier) or
	 * missing its feedback, `input.role` names no selectable tier or accompanies a non-approval choice,
	 * or the mode has no plan review.
	 */
	resolvePlanReview(reviewId: string, choice: PlanReviewChoice, input?: { feedback?: string; role?: string }): boolean;
	/**
	 * The open interactive plan review still awaiting an answer, as `plan_review_requested` reported it
	 * with `options` re-measured for the currently selected tier, or `undefined`. Lets an extension that
	 * loaded or reconnected after the event answer the review.
	 */
	getPendingPlanReview(): PlanReviewRequestedEvent | undefined;
	/**
	 * Answer a pending tool approval (see `tool_approval_requested`) as if the user picked `answer` in
	 * its dialog; the host's dialog closes and the user is told an extension answered. `session` and
	 * grant answers apply exactly as from the dialog (session approval, `always-ask-cached` grants).
	 * First answer wins: false when the call is not pending (unknown, already answered, aborted, or not
	 * `answerable`) or the prompt does not offer `answer` (no `session` label, or a grant scope it does not list).
	 * An answer given while the call's turn is being aborted is discarded and the call fails closed, even when
	 * this returned true. Once `tool_approval_resolved` has reported an approval, a later abort does not rewrite
	 * it: `approved` reports the answer, and the call's tool result shows the abort.
	 * `input.reason` says why: `tool_approval_resolved` and the session journal report it, and a denied call
	 * shows it to the model. Named secrets in it are redacted.
	 */
	resolveToolApproval(approvalId: string, answer: ExtensionApprovalAnswer, input?: { reason?: string }): boolean;
	/**
	 * Tool approvals still awaiting an answer, oldest first, as `tool_approval_requested` reported them,
	 * including the live `signal`: an extension that connects mid-prompt can still cancel its remote work.
	 */
	getPendingToolApprovals(): ToolApprovalRequestedEvent[];
	/** Interactive asks still awaiting an answer, oldest first; includes the current idle deadlines. */
	getPendingAsks(): AskRequestedEvent[];
	/** Answer or cancel an open ask. False for an invalid, unknown, or already settled ask. */
	resolveAsk(askId: string, answer: ExtensionAskAnswer): boolean;
	/**
	 * Open the interactive plan review on the newest plan file, like `/plan-review`, while the
	 * session is idle. True once a review is awaiting an answer (an already-open review is kept,
	 * not replaced), without waiting for a choice. False, without aborting anything or showing
	 * warnings, when plan mode is inactive, the agent is streaming or compacting, or no non-empty
	 * plan file exists.
	 */
	openPlanReview(): Promise<boolean>;
	/**
	 * Query and control the built-in plan, vibe, goal, and loop modes. Interactive (TUI) sessions
	 * only: `undefined` in print, JSON, RPC, and ACP modes and in subagents.
	 */
	sessionModes?: ExtensionSessionModes;
	/**
	 * Identity of the agent this session runs: the top-level session or a subagent. Always
	 * populated on every context (`tool_call`/`tool_result` and other handlers, commands, tool
	 * execution) in every session kind, so security gates may rely on `agent.kind`.
	 */
	agent: ExtensionAgentIdentity;
	/**
	 * Whether the current project/workspace is trusted. OMP performs no
	 * project-trust gating — project-level settings and extensions load
	 * unconditionally — so this always returns `true`. Exposed for
	 * compatibility with extensions authored against upstream Pi, whose
	 * `SettingsManager` accepts a `projectTrusted` flag.
	 */
	isProjectTrusted(): boolean;
	/** Get the current effective system prompt. */
	getSystemPrompt(): string[];
	/**
	 * The session's skills, read-only and live: reflects reloads and re-pointing. Skills hidden from
	 * the listing (frontmatter `hide`, `skills.manualSkills`, {@link hideSkill}) are included.
	 */
	readonly skills: readonly Readonly<Skill>[];
	/**
	 * Hide skill `name` (exact name) from the system prompt's `<skills>` listing and the skill notices,
	 * for this session only (not persisted). The skill stays loadable: `/skill:<name>` and
	 * `skill://<name>` still work. Subagents spawned afterwards inherit it as hidden. Before the
	 * first message the system prompt is rebuilt at once; mid-session the prompt stays byte-stable
	 * (cache-safe) and the change shows from its next rebuild.
	 */
	hideSkill(name: string): Promise<void>;
	/** Undo {@link hideSkill}; mid-session the skill notice announces the skill again. */
	unhideSkill(name: string): Promise<void>;

	/** Run a /btw-style side turn without appending to history or executing tool calls.
	 * Pass tools: false to omit tool definitions; existing context/provider hooks still run.
	 * Inherits event-handler and registered-tool cancellation, combined with options.signal.
	 * Hooks reached within a running side turn cannot start another one (bounded recursion).
	 * Optional for compatibility with hosts that do not provide side turns.
	 */
	runEphemeralTurn?(options: EphemeralTurnOptions): Promise<EphemeralTurnResult>;
	/**
	 * Start a live voice session (`live.provider`) bound to this session, like `/live`, but with audio on the
	 * extension's own WebRTC peer (for example a browser on another device). Delegated work runs as
	 * normal turns of this session. Rejects while another live session is active.
	 * Optional: present only in hosts that run live sessions (currently interactive mode).
	 */
	startLive?(options: ExtensionLiveStartOptions): Promise<ExtensionLiveSession>;
	/**
	 * Run `run` as a background job of this session's agent and return its id at once. `wait`, `cancel`,
	 * `proc://` and the job list treat it like a native job: cancelling aborts `signal`, the string `run`
	 * resolves to is delivered to the agent as the job's result, and a rejection fails the job with its message.
	 * A result or message above `tools.artifactSpillThreshold` keeps its head and tail and links the full text
	 * saved as a session artifact. `label` and `options.intent` are cut to one escape-free line of 120 characters.
	 * Throws at the session's running-job limit. Optional: absent when the session has no job manager.
	 */
	startAsyncJob?(
		label: string,
		run: (job: ExtensionAsyncJobRunContext) => Promise<string>,
		options?: { intent?: string },
	): string;
	/**
	 * Show an agent the extension runs elsewhere (a remote host, a job queue) as a subagent of this session's agent:
	 * a `task` job runs it, so `wait`, `cancel` and result delivery work as for a spawned subagent, and core keeps
	 * its transcript from what `run` appends, so `agent://`, `history://`, the Agent Hub and RPC subagent channels
	 * read it. Messages mid-turn reach `spec.onMessage`; with `spec.onFollowUp`, a message after a turn starts the
	 * next one. `run`'s string is its result, a rejection its failure, both capped like {@link startAsyncJob}'s. Once
	 * it finishes (its last turn ends without `onFollowUp`, the extension calls `close()`, or it is killed) it is
	 * parked or aborted and cannot be revived; start a new one to continue. Rejects at the session's running-job
	 * limit. Optional: absent when the session has no job manager.
	 */
	startAgent?(
		spec: ExtensionAgentSpec,
		run: (agent: ExtensionAgentRunContext) => Promise<string>,
	): Promise<ExtensionAgentStarted>;
	/** Structured memory runtime for status/search/save across the configured backend. */
	memory?: MemoryRuntimeContext;
	/** `/annotate` as an API: build or collect annotation feedback on text and diffs. */
	annotations: ExtensionAnnotationsAPI;
	/**
	 * Schedule a repeating callback whose throws are contained. Unlike raw
	 * `setInterval`, a synchronous throw or rejected promise from `callback` is
	 * logged and surfaced through the extension error channel instead of
	 * escaping as a process-fatal `uncaughtException` — one misbehaving timer
	 * can no longer take down the whole session. The handle is `unref`'d and
	 * cleared automatically on `session_shutdown`. Prefer this over raw
	 * `setInterval` for any extension background work.
	 */
	setInterval(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): Timer;
	/**
	 * Schedule a one-shot callback whose throws are contained, mirroring
	 * {@link setInterval}. Cleared automatically on `session_shutdown` if it has
	 * not yet fired.
	 */
	setTimeout(callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]): Timer;
	/** Clear a timer scheduled via {@link setInterval} or {@link setTimeout}. */
	clearTimer(timer: Timer): void;
	/**
	 * Attach trusted, extension-authored instructions to the next provider
	 * request with developer/system priority where supported. Present only while
	 * a registered tool is executing. Raw tool output and other untrusted data
	 * must stay in the ordinary tool result.
	 */
	addAdditionalContext?(context: string): void;
	/**
	 * The user reach of the tool call this context serves, present only while
	 * a registered tool is executing. It can differ from {@link ui}/{@link hasUI}:
	 * plain RPC mode gives extensions a UI but tools none.
	 */
	toolContext?: Pick<AgentToolContext, "ui" | "hasUI" | "toolCall">;
	/**
	 * Run the NATIVE built-in implementation of the tool this handler re-registered, with `params`,
	 * and return its result. Lets a tool that re-registers a built-in (e.g. wrapping `write` to add
	 * logging or a policy check) delegate to the original instead of reimplementing it — the native
	 * tool performs its own side effects and internal bookkeeping.
	 *
	 * Delegation is same-tool only: it invokes the built-in of the SAME name as the registering tool,
	 * never an arbitrary target, so it cannot escalate past the approval already granted for this
	 * call. Present only when a native built-in of that name exists (undefined otherwise, e.g. for a
	 * net-new tool that shadows no built-in). Recursion is depth-guarded per call chain.
	 */
	invokeTool?<TDetails = unknown>(
		params: Record<string, unknown>,
		options?: { signal?: AbortSignal; onUpdate?: AgentToolUpdateCallback<TDetails> },
	): Promise<AgentToolResult<TDetails>>;

	/**
	 * Whether project-local inputs for the current working directory (extensions, settings,
	 * skills, resources) are trusted. Upstream `@earendil-works/pi-coding-agent` (>=0.79) asks the
	 * user once per directory before loading project-local inputs and exposes the saved decision
	 * here; extensions written against that API (e.g. Plannotator) feature-detect this method to
	 * decide whether project-local config is safe to load, and warn when it is absent.
	 *
	 * OMP has no equivalent per-directory trust gate: `.omp/extensions`, `.omp/config.yml`, and
	 * other project-local inputs are already discovered and loaded unconditionally (see
	 * `docs/extension-loading.md`). This method exists for compatibility with that upstream surface
	 * and always returns `true`, truthfully reflecting that OMP already trusts project-local inputs
	 * by default -- it does not narrow or widen OMP's own security model.
	 */
	isProjectTrusted(): boolean;
}

/**
 * Extended context for command handlers.
 * Includes session control methods only safe in user-initiated commands.
 */
// Beyond HookCommandContext, extension commands additionally permit
// `switchSession` and `reload`, which hooks must not call to avoid
// deadlocking the agent loop.
export interface ExtensionCommandContext extends ExtensionContext, SessionControlContext {
	/** Get current context usage for the active model. */
	getContextUsage(): ContextUsage | undefined;

	/** Switch to a different session file. */
	switchSession(sessionPath: string): Promise<{ cancelled: boolean }>;

	/** Reload the current session/runtime state. */
	reload(): Promise<void>;

	/** Compact the session context (interactive mode shows UI). */
	compact(instructionsOrOptions?: string | CompactOptions): Promise<void>;
}

// ============================================================================
// Tool Types
// ============================================================================

/** Rendering options for tool results */
export interface ToolRenderResultOptions {
	/** Whether the result view is expanded */
	expanded: boolean;
	/** Whether this is a partial/streaming result */
	isPartial: boolean;
	/** Whether the tool call was cancelled */
	cancelled?: boolean;
	/** Current spinner frame index for animated elements (optional) */
	spinnerFrame?: number;
}

/** Session event for tool onSession lifecycle */
export interface ToolSessionEvent {
	/** Reason for the session event */
	reason: "start" | "switch" | "branch" | "tree" | "shutdown";
	/** Previous session file path, or undefined for "start" and "shutdown" */
	previousSessionFile: string | undefined;
}

/** Shell invocation details supplied to a registered tool's environment hook. */
export interface ToolShellEnvironmentContext {
	command: string;
	cwd: string;
	env: Record<string, string | undefined>;
}

/** Supplies environment values for a user-initiated shell invocation. */
export type ToolShellEnvironmentHook = (context: ToolShellEnvironmentContext) => Record<string, string> | undefined;

/**
 * Tool definition for registerTool().
 */
export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown> {
	/** Tool name (used in LLM tool calls) */
	name: string;
	/** Human-readable label for UI */
	label: string;
	/** Description for LLM */
	description: string;
	/** Parameter schema (Zod, or TypeBox for legacy/extension compat). */
	parameters: TParams;
	/** If true, tool is excluded unless explicitly listed in --tools or agent's tools field */
	hidden?: boolean;
	/** If true, tool is registered but not auto-included in the initial active set.
	 *  The registering extension is responsible for activating/deactivating it via setActiveTools(). */
	defaultInactive?: boolean;
	/** How this tool is presented when enabled. See {@link ToolLoadMode}. Extension tools default to `"discoverable"`; set `"essential"` to stay top-level. */
	loadMode?: ToolLoadMode;
	/** If true, tool may stage deferred changes that require explicit resolve/discard. */
	deferrable?: boolean;
	/** Whether this tool can read `skill://` instruction content. */
	readsSkillUris?: boolean;
	/** Tool approval tier. Defaults to `"exec"` when omitted.
	 *  `"read"`: read-only operations. `"write"`: mutations. `"exec"`: code execution. */
	approval?: ToolApproval;
	/** Exact targets an approval mode may remember for this call (`always-ask-cached`), one key per
	 *  target, derived from the call's args. Omit it and approvals are never remembered per target. */
	approvalCacheTargets?: (args: unknown) => readonly string[] | undefined;
	/** Structured-output strict grammar opt-in/out. `false` is meaningful: OpenAI-family
	 *  serializers preserve an explicit `strict: false` on the wire (#4336/#4340). */
	strict?: boolean;
	/** MCP server name for discovery/search metadata when this tool fronts an MCP server. */
	mcpServerName?: string;
	/** Original MCP tool name for discovery/search metadata. */
	mcpToolName?: string;
	/** MCP read-only annotation, independent of the approval tier. */
	mcpReadOnlyHint?: boolean;
	/** Previous public name when a rename changed minting. Forwarded through
	 *  RegisteredToolAdapter so approval falls back to legacy `deny`/`prompt`. */
	legacyName?: string;
	/** Optional environment hook applied when the interactive user shell invokes this tool's shell surface. */
	shellEnv?: ToolShellEnvironmentHook;
	/** Authoritative originating file for a discovered custom-tool module. */
	sourcePath?: string;
	/** Execute the tool. */
	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
		ctx: ExtensionContext,
	): Promise<AgentToolResult<TDetails>>;

	/** Called on session lifecycle events - use to reconstruct state or cleanup resources */
	onSession?: (event: ToolSessionEvent, ctx: ExtensionContext) => void | Promise<void>;

	/**
	 * Custom rendering for tool call display: pi-tui nodes (drawn in the terminal and in Tern) or a
	 * rows object (drawn in the terminal; Tern shows the generic tool card). `undefined` draws
	 * nothing for the call; a throw is reported and the generic card shows.
	 *
	 * At runtime `options` also answers the {@link Theme} API, so renderers
	 * ported from upstream pi — declared `renderCall(args, theme, context)` —
	 * keep styling correctly.
	 */
	renderCall?: (
		args: Static<TParams>,
		options: ToolRenderResultOptions,
		theme: ExtensionTheme,
	) => ExtensionRender | undefined;

	/** Custom rendering for tool result display; same contract as {@link renderCall}. */
	renderResult?: (
		result: AgentToolResult<TDetails>,
		options: ToolRenderResultOptions,
		theme: ExtensionTheme,
		args?: Static<TParams>,
	) => ExtensionRender | undefined;
}

/** Whether a tool's source is scoped to the user, the project, or a transient runtime session. */
export type SourceScope = "user" | "project" | "temporary";

/** Whether a tool's source came from an installed package or a top-level (loose) file. */
export type SourceOrigin = "package" | "top-level";

/**
 * Provenance metadata describing where a registered tool came from. Mirrors the
 * `@earendil-works/pi-coding-agent` `SourceInfo` contract so extensions authored
 * against upstream pi (e.g. gentle-pi) can read `sourceInfo.source` unchanged.
 */
export interface SourceInfo {
	/** Synthetic or on-disk identifier for the tool's origin (e.g. `<builtin:read>`). */
	path: string;
	/** Origin class: `"builtin"`, `"sdk"`, `"mcp"`, or `"extension"`. */
	source: string;
	scope: SourceScope;
	origin: SourceOrigin;
	baseDir?: string;
}

/** Tool metadata returned by {@link ExtensionAPI.getAllTools}: identity, schema, and source provenance. */
export interface ToolInfo {
	name: string;
	description: string;
	parameters: TSchema;
	promptGuidelines?: string[];
	sourceInfo: SourceInfo;
	/** MCP server name (as configured) when this tool fronts an MCP server. */
	mcpServerName?: string;
	/** Original MCP tool name, before `mcp__<server>_<tool>` minting. */
	mcpToolName?: string;
	/** The MCP tool's `annotations.readOnlyHint`, when it declared one. Lets an
	 *  extension tell a read-only MCP call from one that changes things (e.g.
	 *  to allow only read-only tools in a restricted turn). */
	mcpReadOnlyHint?: boolean;
}

// ============================================================================
// Resource Events
// ============================================================================

/** Fired after session_start to allow extensions to provide additional resource paths. */
export interface ResourcesDiscoverEvent {
	type: "resources_discover";
	cwd: string;
	reason: "startup" | "reload";
}

/** Result from resources_discover event handler */
export interface ResourcesDiscoverResult {
	skillPaths?: string[];
	promptPaths?: string[];
	themePaths?: string[];
}

// ============================================================================
// Session Events (shared with hooks subsystem)
// ============================================================================

export type {
	SessionBeforeBranchEvent,
	SessionBeforeCompactEvent,
	SessionBeforeShutdownEvent,
	SessionBeforeSwitchEvent,
	SessionBeforeTreeEvent,
	SessionBranchEvent,
	SessionBranchReason,
	SessionClearEvent,
	SessionCompactEvent,
	SessionCompactingEvent,
	SessionEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	SessionSwitchEvent,
	SessionTreeEvent,
	TreePreparation,
} from "../shared-events";

// ============================================================================
// Agent Events
// ============================================================================

export type { ContextEvent } from "../shared-events";

// ============================================================================
// Cache Warming Events
// ============================================================================

export type { CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult } from "../shared-events";
export type {
	CacheWarmingAction,
	CacheWarmingDecision,
	CacheWarmingMode,
	CacheWarmingRentMethod,
	CacheWarmingStatus,
	CacheWarmingStrategy,
} from "../../session/cache-warmer";

/** Fired before a provider request is sent. Can replace the payload. */
export interface BeforeProviderRequestEvent {
	type: "before_provider_request";
	payload: unknown;
}

/** Fired after a provider response is received, before its stream body is consumed. */
export interface AfterProviderResponseEvent extends ProviderResponseMetadata {
	type: "after_provider_response";
}

/**
 * Fired before an ordinary prompt or an actually dequeued user-containing batch reaches the provider
 * (`reason: "prompt"`), and once with an empty `prompt` when a parked subagent is revived
 * (`reason: "revive"`, result discarded).
 */
export interface BeforeAgentStartEvent {
	type: "before_agent_start";
	reason: "prompt" | "revive";
	/** Already-transformed text; queued batches join user messages with two newlines, excluding agent companions. */
	prompt: string;
	/** Already-normalized user images in delivery order. */
	images?: ImageContent[];
	systemPrompt: string[];
}

/** Fired in the parent session before a subagent (task tool or eval `agent()`) resolves its model. */
export interface BeforeSubagentSpawnEvent {
	type: "before_subagent_spawn";
	/** Agent definition name being spawned. */
	agent: string;
	invocationKind: "task" | "eval";
	/** Pre-expansion role alias the patterns came from (`@task` -> "task"); undefined for explicit selectors. */
	modelRole?: string;
	/** Expanded model patterns core would spawn with, in attempt order. */
	patterns: string[];
	/** Stable per-spawn key for deterministic selection, when the caller supplies one. */
	spawnKey?: string;
	/** ID of the `task` tool call that dispatched this child; absent for eval and direct SDK spawns. */
	parentToolCallId?: string;
	/** Position of this child's item in that call's `tasks[]` (0 for the flat shape); set with `parentToolCallId`. */
	itemIndex?: number;
}

export type {
	AgentEndEvent,
	AgentStartEvent,
	SessionStopEvent,
	SessionStopEventResult,
	TurnEndEvent,
	TurnStartEvent,
} from "../shared-events";

/** Fired when a message starts (user, assistant, or toolResult) */
export interface MessageStartEvent {
	type: "message_start";
	message: AgentMessage;
}

/** Fired during assistant message streaming with token-by-token updates */
export interface MessageUpdateEvent {
	type: "message_update";
	message: AgentMessage;
	assistantMessageEvent: AssistantMessageEvent;
}

/**
 * Fired when a message ends. Notification-only: the message is a detached
 * snapshot, so in-place changes do not rewrite agent or provider context.
 * Persistence and subscriber delivery do not wait for this handler to finish.
 * Use `assistant_message` to rewrite a finalized assistant message.
 */
export interface MessageEndEvent {
	type: "message_end";
	message: AgentMessage;
}

/**
 * Fired once per finalized assistant message, after the provider stream settles
 * and before the message reaches agent context, `message_end` listeners (TUI,
 * RPC, exporters), session persistence, or tool dispatch. Return
 * {@link AssistantMessageRewriteResult} to replace its content; the replacement
 * is the single source of truth for history, persistence, `message_end`
 * consumers, and the next provider request. Text already streamed through
 * `message_update` is not retracted, so stream-rendering clients may keep
 * showing the original. Handlers chain: each sees the previous handler's
 * replacement.
 *
 * `message` is a detached copy — in-place mutation has no effect; return
 * `content` instead. If cancellation arrives while handlers are pending,
 * rewrites accepted so far are returned and remaining handlers are skipped.
 * This event is not fired if the provider stream is cut off before finalizing.
 */
export interface AssistantMessageRewriteEvent {
	type: "assistant_message";
	message: AssistantMessage;
}

/** Fired when a tool starts executing */
export interface ToolExecutionStartEvent {
	type: "tool_execution_start";
	toolCallId: string;
	toolName: string;
	args: unknown;
	intent?: string;
}

/** Fired during tool execution with partial/streaming output */
export interface ToolExecutionUpdateEvent {
	type: "tool_execution_update";
	toolCallId: string;
	toolName: string;
	args: unknown;
	partialResult: unknown;
}

/** Fired when a tool finishes executing */
export interface ToolExecutionEndEvent {
	type: "tool_execution_end";
	toolCallId: string;
	toolName: string;
	result: unknown;
	isError: boolean;
}

export type {
	AutoCompactionEndEvent,
	AutoCompactionStartEvent,
	AutoRetryEndEvent,
	AutoRetryStartEvent,
	RetryFallbackAppliedEvent,
	RetryFallbackSucceededEvent,
	TodoReminderEvent,
	TtsrTriggeredEvent,
} from "../shared-events";

/** Fired when AuthStorage automatically soft-disables a credential (e.g. OAuth `invalid_grant`). Not fired for user-initiated `remove()` or duplicate-credential dedup. */
export interface CredentialDisabledEvent {
	type: "credential_disabled";
	/** Provider id whose credential was disabled (e.g. "anthropic"). */
	provider: string;
	/** Verbatim error captured for forensics (truncated upstream). */
	disabledCause: string;
	/** Database row id of the disabled credential. */
	credentialId?: number;
	/** Account identity recorded on the disabled OAuth credential, when the provider supplied one. */
	email?: string;
	accountId?: string;
	/** Organization/workspace the credential was scoped to. */
	orgId?: string;
	orgName?: string;
}

// ============================================================================
// MCP Events
// ============================================================================

/**
 * Fired for every JSON-RPC notification received from a connected MCP server,
 * AFTER the runtime's own handling of known list/update methods. Unknown or
 * server-custom methods are delivered too — extensions can bridge them into
 * session behavior by inspecting `method`/`params` and injecting a follow-up
 * via `pi.sendMessage(..., { deliverAs })` or `pi.sendUserMessage(...)`.
 */
export interface McpNotificationEvent {
	type: "mcp_notification";
	/**
	 * Server name as declared in the MCP config (raw, unsanitized). Note this
	 * differs from the sanitized prefix used in `mcp__<sanitized_server>_<tool>`
	 * tool names — filter by this raw name, not by tool-name prefix matching.
	 */
	server: string;
	/** JSON-RPC method (e.g. `notifications/tools/list_changed`, or server-custom). */
	method: string;
	/** JSON-RPC params, opaque to the runtime. */
	params: unknown;
}

// ============================================================================
// Link Activation Events
// ============================================================================

/**
 * The user picked a link whose scheme this extension registered with `pi.registerLinkScheme()`,
 * by its hint tag or a click. Interactive mode only; delivered to the owning extension only, and
 * run without the event-handler timeout, like a command. The URL is untrusted: the model can write
 * such a link with any URL behind any label, so validate it like user input.
 */
export interface LinkActivateEvent {
	type: "link_activate";
	/** The link's full URL as drawn, e.g. `cc-stretch:open/1792/0/2`. Untrusted. */
	url: string;
	/** The registered scheme the URL uses, lowercase and without `:`. */
	scheme: string;
}

// ============================================================================
// User Bash Events
// ============================================================================

/** Fired when user executes a bash command via ! or !! prefix */
export interface UserBashEvent {
	type: "user_bash";
	/** The command to execute */
	command: string;
	/** True if !! prefix was used (excluded from LLM context) */
	excludeFromContext: boolean;
	/** Current working directory */
	cwd: string;
}

// ============================================================================
// User Python Events
// ============================================================================

/** Fired when user executes Python code via $ or $$ prefix */
export interface UserPythonEvent {
	type: "user_python";
	/** The Python code to execute */
	code: string;
	/** True if $$ prefix was used (excluded from LLM context) */
	excludeFromContext: boolean;
	/** Current working directory */
	cwd: string;
}

// ============================================================================
// Input Events
// ============================================================================

/** Fired when the user submits input (interactive mode only). */
export interface InputEvent {
	type: "input";
	text: string;
	images?: ImageContent[];
	source: "interactive" | "rpc" | "extension";
}

// ============================================================================
// Tool Events
// ============================================================================

/**
 * A tool call is waiting for approval. `prompt` is the approval dialog's own text and choices, so an
 * extension can relay it elsewhere (another device, a chat) and answer with `ctx.resolveToolApproval(event.approvalId, answer)`.
 * The prompt stays open until the first answer: the host's dialog or an extension, whichever comes first.
 * `tool_approval_resolved` and the host dialog wait until every handler of this event returns, so
 * handlers should hand long work (a remote round-trip) off rather than await it; a resolve made inside
 * a handler answers the call before any dialog opens. Only `answerable` calls take an extension's answer.
 */
export interface ToolApprovalRequestedEvent {
	type: "tool_approval_requested";
	sessionId: string;
	/**
	 * Unique to this approval within the runner; pass it to `ctx.resolveToolApproval`. Unlike `toolCallId`
	 * (the provider's), it never repeats across concurrent agent loops sharing the runner.
	 */
	approvalId: string;
	toolCallId: string;
	toolName: string;
	reason?: string;
	approvalMode: ApprovalMode;
	/**
	 * What raised the prompt: the approval `mode`, a `tool` or `user` policy, or a `restriction`
	 * (`tools.restrictedFolders`). Absent when only provider safety checks did, and when only the ACP client can answer.
	 */
	source?: ResolvedApproval["source"];
	/**
	 * The input that will run, in the shape `tool_call_final` reports; an eval prelude's is any JSON value. A copy
	 * shared by this event's handlers: changing it never changes the call. Absent when only the ACP client can answer.
	 */
	input?: unknown;
	/** The call runs with named secrets that `input` shows as placeholders. Present with `input`. */
	masked?: boolean;
	/** The rendered prompt: `session` and `grants` list the answers besides `once`/`deny` that this call accepts. */
	prompt: ExtensionApprovalPrompt;
	/** True when the call carries provider safety checks (listed at the end of `prompt.full`). */
	safetyChecks: boolean;
	/**
	 * Aborts when the call is aborted (Esc, a session switch). The call then stops waiting on handlers and the
	 * approval closes: hand it to remote work so it stops too. Absent when the call has no abort signal.
	 */
	signal?: AbortSignal;
	/**
	 * Whether `ctx.resolveToolApproval` can answer this call. False when only the host can: a host without a
	 * UI (the call fails closed), provider safety checks, or a prompt raised by `tools.restrictedFolders`.
	 */
	answerable: boolean;
}

export interface ToolApprovalResolvedEvent {
	type: "tool_approval_resolved";
	sessionId: string;
	/** The `approvalId` of the `tool_approval_requested` event this resolves. */
	approvalId: string;
	toolCallId: string;
	toolName: string;
	/** The answer: true when approved. A call aborted after an approval still reports `true`; its tool result shows the abort. */
	approved: boolean;
	reason?: string;
	/** `extension` when `ctx.resolveToolApproval` gave the answer; `local` for the host's dialog, an abort or a headless refusal. */
	by: "local" | "extension";
}

/** Stable ids for the interactive plan review's choices; labels may change (keep's label carries a token count). */
export type PlanReviewChoice = "execute" | "compact" | "keep" | "refine" | "save";
/**
 * A choice of the interactive plan review, delivered in order by `plan_review_requested`. The overlay
 * shows `refine` only while the plan has comments; it is always answerable with feedback.
 */
export interface PlanReviewOption {
	id: PlanReviewChoice;
	label: string;
	disabled: boolean;
}
/** An execution tier selectable in the plan review's model slider; pass `role` back as `input.role` to `ctx.resolvePlanReview`. */
export interface PlanReviewTier {
	role: string;
	provider: string;
	model: string;
	/** Thinking level the role's configured model pins (a `provider/model:high` suffix); absent when it inherits. */
	thinkingLevel?: ConfiguredThinkingLevel;
}

/**
 * The interactive plan review opened (interactive mode only). Resolve it with `ctx.resolvePlanReview`.
 * `plan_review_resolved` waits until every handler of this event returns, so handlers should hand
 * long work (a remote round-trip, a dialog) off rather than await it.
 */
export interface PlanReviewRequestedEvent {
	type: "plan_review_requested";
	reviewId: string;
	sessionId: string;
	title: string;
	planFilePath: string;
	planContent: string;
	/** Availability for the tier selected when the review opened: `keep` is measured against that tier's context window. */
	options: PlanReviewOption[];
	/** Execution tiers in slider order (not selection order); omitted when fewer than two resolve. */
	tiers?: PlanReviewTier[];
}
/**
 * The plan review closed: a choice, or `undefined` when it was dismissed or cancelled (session switch,
 * replacement review, shutdown). `by` is `"extension"` only for a choice made via `ctx.resolvePlanReview`.
 */
export interface PlanReviewResolvedEvent {
	type: "plan_review_resolved";
	reviewId: string;
	sessionId: string;
	choice: PlanReviewChoice | undefined;
	by: "local" | "extension";
}

/** An interactive form that session extensions can answer while the terminal stays live. */
export interface AskRequestedEvent {
	type: "ask_requested";
	askId: string;
	sessionId: string;
	/** Absent for an ask that is not a tool call, such as a yield-to-ask follow-up. */
	toolCallId?: string;
	/** Original untrusted HTML. Do not mount it as active HTML in a browser. */
	html: string;
	/** A detached snapshot of the form's renderable content, controls, defaults and cards. */
	form: HtmlForm;
	timeoutMs?: number;
	/** Unix time in milliseconds. Changes on terminal activity; absent until the dialog is displayed. */
	deadline?: number;
}

/** The form closed. It does not disclose the submitted values or any pasted content. */
export interface AskResolvedEvent {
	type: "ask_resolved";
	askId: string;
	sessionId: string;
	toolCallId?: string;
	status: "answered" | "cancelled";
	by: "local" | "extension";
	/** The dialog submitted its draft on expiry, not because someone picked Submit. */
	timedOut?: boolean;
}

/**
 * An explicit, idempotent mode transition. Requesting a state that already holds succeeds with
 * `changed: false`. No transition submits a prompt; send one separately (e.g. `pi.sendUserMessage`).
 * Plan `exit` leaves plan mode fully without approving the plan or deleting its draft. Loop `prompt`
 * sets the text repeated after each turn ends (otherwise the user's next typed prompt); on an active
 * loop it replaces that text, and on a paused loop `enter` resumes it.
 */
export type SessionModeRequest =
	| { mode: "plan" | "vibe" | "precise"; action: "enter" | "exit" }
	| { mode: "goal"; action: "enter"; objective: string; tokenBudget?: number }
	| { mode: "goal"; action: "pause" | "resume" | "drop" }
	| { mode: "loop"; action: "enter"; prompt?: string; limit?: LoopLimitConfig; condition?: LoopConditionConfig }
	| { mode: "loop"; action: "exit" };

/** Detached snapshot of the built-in session modes. */
export interface SessionModeState {
	plan: { status: "inactive" | "active"; planFilePath?: string };
	vibe: { status: "inactive" | "active" };
	precise: { status: "inactive" | "active" };
	goal: { status: "inactive" | "active" | "paused"; objective?: string; tokenBudget?: number };
	loop: { status: "inactive" | "active" | "paused" };
}

/**
 * Outcome of `ctx.sessionModes.set()`. `busy`: a turn, compaction, or another mode transition is
 * running, the session is still restoring its saved modes (startup or a session switch), or a
 * completed goal is still being torn down — retry once idle. `conflict`: another mode blocks this one
 * (exit it first). `disabled`: a setting gates it (`extensionHandlers.modeControl`, `plan.enabled`,
 * `goal.enabled`). `invalid_request`: malformed or not applicable now.
 */
export type SessionModeResult =
	| { ok: true; changed: boolean; state: SessionModeState }
	| {
			ok: false;
			code: "busy" | "conflict" | "disabled" | "invalid_request";
			message: string;
			state: SessionModeState;
	  };

/** Direct built-in mode control, without slash commands or dialogs. */
export interface ExtensionSessionModes {
	getState(): SessionModeState;
	set(request: SessionModeRequest): Promise<SessionModeResult>;
}

/** A built-in session mode changed, from any source: `ctx.sessionModes`, a slash command, a tool, or session restore. */
export interface ModeChangedEvent {
	type: "mode_changed";
	previous: SessionModeState;
	state: SessionModeState;
}

/**
 * The interactive TUI switched the session it shows: focused a subagent, hopped to another one,
 * or returned to the main session. Fires on the main session once the new view is attached.
 */
export interface AgentViewChangedEvent {
	type: "agent_view_changed";
	/** Agent now shown; undefined for the main session. */
	agentId: string | undefined;
	/** Agent shown before; undefined for the main session. */
	previousAgentId: string | undefined;
	/** Session id of the session now shown. */
	sessionId: string;
}

/** Veto only, after rewrites and approval. Each handler gets its own sanitized copy. */
export interface FinalToolCallEvent extends ToolEventIdentity {
	type: "tool_call_final";
	toolName: string;
	/**
	 * The `approvalId` of the approval the tool wrapper requested for this call. Absent when it requested none: no
	 * approval was needed, an earlier grant covered the call, or the ACP permission gate already approved it.
	 */
	approvalId?: string;
	input: Record<string, unknown>;
	/** The tool runs with named secrets that `input` shows as placeholders. */
	masked: boolean;
}

interface ToolCallEventBase extends ToolEventIdentity {
	type: "tool_call";
}

export interface BashToolCallEvent extends ToolCallEventBase {
	toolName: "bash";
	input: BashToolInput;
}

export interface ReadToolCallEvent extends ToolCallEventBase {
	toolName: "read";
	input: ReadToolInput;
}

export interface EditToolCallEvent extends ToolCallEventBase {
	toolName: "edit";
	input: Record<string, unknown>;
}

export interface WriteToolCallEvent extends ToolCallEventBase {
	toolName: "write";
	input: WriteToolInput;
}

export interface GrepToolCallEvent extends ToolCallEventBase {
	toolName: "grep";
	input: GrepToolInput;
}

export interface GlobToolCallEvent extends ToolCallEventBase {
	toolName: "glob";
	input: GlobToolInput;
}

export interface CustomToolCallEvent extends ToolCallEventBase {
	toolName: string;
	input: Record<string, unknown>;
}

/** Fired before a tool executes. Can block. */
export type ToolCallEvent =
	| BashToolCallEvent
	| ReadToolCallEvent
	| EditToolCallEvent
	| WriteToolCallEvent
	| GrepToolCallEvent
	| GlobToolCallEvent
	| CustomToolCallEvent;

export type {
	BashToolResultEvent,
	CustomToolResultEvent,
	EditToolResultEvent,
	GlobToolResultEvent,
	GrepToolResultEvent,
	ReadToolResultEvent,
	ToolResultEvent,
	WriteToolResultEvent,
} from "../shared-events";

/**
 * Type guard for narrowing ToolCallEvent by tool name.
 *
 * Built-in tools narrow automatically (no type params needed):
 * ```ts
 * if (isToolCallEventType("bash", event)) {
 *   event.input.command;  // string
 * }
 * ```
 *
 * Custom tools require explicit type parameters:
 * ```ts
 * if (isToolCallEventType<"my_tool", MyToolInput>("my_tool", event)) {
 *   event.input.action;  // typed
 * }
 * ```
 *
 * Note: Direct narrowing via `event.toolName === "bash"` doesn't work because
 * CustomToolCallEvent.toolName is `string` which overlaps with all literals.
 */
export function isToolCallEventType(toolName: "bash", event: ToolCallEvent): event is BashToolCallEvent;
export function isToolCallEventType(toolName: "read", event: ToolCallEvent): event is ReadToolCallEvent;
export function isToolCallEventType(toolName: "edit", event: ToolCallEvent): event is EditToolCallEvent;
export function isToolCallEventType(toolName: "write", event: ToolCallEvent): event is WriteToolCallEvent;
export function isToolCallEventType(toolName: "grep", event: ToolCallEvent): event is GrepToolCallEvent;
export function isToolCallEventType(toolName: "glob", event: ToolCallEvent): event is GlobToolCallEvent;
export function isToolCallEventType<TName extends string, TInput extends Record<string, unknown>>(
	toolName: TName,
	event: ToolCallEvent,
): event is ToolCallEvent & { toolName: TName; input: TInput };
export function isToolCallEventType(toolName: string, event: ToolCallEvent): boolean {
	return event.toolName === toolName;
}

/** Union of all event types */
export type ExtensionEvent =
	| ResourcesDiscoverEvent
	| SessionEvent
	| ContextEvent
	| CacheWarmingDecisionEvent
	| BeforeProviderRequestEvent
	| AfterProviderResponseEvent
	| BeforeAgentStartEvent
	| BeforeSubagentSpawnEvent
	| AgentStartEvent
	| AgentEndEvent
	| SessionStopEvent
	| TurnStartEvent
	| TurnEndEvent
	| MessageStartEvent
	| MessageUpdateEvent
	| MessageEndEvent
	| AssistantMessageRewriteEvent
	| ToolExecutionStartEvent
	| ToolExecutionUpdateEvent
	| ToolExecutionEndEvent
	| AutoCompactionStartEvent
	| AutoCompactionEndEvent
	| AutoRetryStartEvent
	| AutoRetryEndEvent
	| RetryFallbackAppliedEvent
	| RetryFallbackSucceededEvent
	| TtsrTriggeredEvent
	| TodoReminderEvent
	| GoalUpdatedEvent
	| CredentialDisabledEvent
	| McpNotificationEvent
	| LinkActivateEvent
	| UserBashEvent
	| UserPythonEvent
	| InputEvent
	| ToolCallEvent
	| FinalToolCallEvent
	| ToolResultEvent
	| ToolApprovalRequestedEvent
	| ToolApprovalResolvedEvent
	| PlanReviewRequestedEvent
	| PlanReviewResolvedEvent
	| AskRequestedEvent
	| AskResolvedEvent
	| ModeChangedEvent
	| AgentViewChangedEvent;

// ============================================================================
// Event Results
// ============================================================================

export interface ContextEventResult {
	messages?: AgentMessage[];
}

/**
 * Result from an `assistant_message` handler. Return `undefined` to leave the
 * message unchanged.
 *
 * Text blocks must remain in their original positions: only their `text` may
 * change. Non-text blocks and all other block metadata must remain unchanged.
 * A text block with unchanged text keeps its original `textSignature` even if
 * a handler replaces it; editing text removes its signature because that
 * provider replay state cannot be reused for different text. Invalid
 * replacements are reported as extension errors and skipped.
 */
export interface AssistantMessageRewriteResult {
	content?: AssistantMessage["content"];
}

export type BeforeProviderRequestEventResult = unknown;

export type { ToolCallEventResult } from "../shared-events";

/** Result from input event handler */
export interface InputEventResult {
	/** If true, the input was handled and should not continue through normal flow */
	handled?: boolean;
	/** Replace the input text */
	text?: string;
	/** Replace any pending images */
	images?: ImageContent[];
}

/** Result from user_bash event handler */
export interface UserBashEventResult {
	/** Full replacement: extension handled execution, use this result */
	result?: BashResult;
}

/** Result from user_python event handler */
export interface UserPythonEventResult {
	/** Full replacement: extension handled execution, use this result */
	result?: PythonResult;
}

export type { ToolResultEventResult } from "../shared-events";

export interface BeforeAgentStartEventResult {
	message?: CustomMessagePayload;
	/** Replace policy for the next request and its continuations, until the next preparation. Extensions chain in order. */
	systemPrompt?: string[];
}

export interface BeforeSubagentSpawnEventResult {
	/** Replacement model patterns in attempt order (selectors or role aliases). Role identity is preserved. */
	model?: string | string[];
	/** Refuse the spawn. */
	block?: boolean;
	/** Refusal reason surfaced to the caller. */
	reason?: string;
	/** Human-readable routing explanation surfaced with the resolved model. */
	note?: string;
}

export type {
	SessionBeforeBranchResult,
	SessionBeforeCompactResult,
	SessionBeforeShutdownResult,
	SessionBeforeSwitchResult,
	SessionBeforeTreeResult,
	SessionCompactingResult,
} from "../shared-events";

// ============================================================================
// Message Rendering
// ============================================================================

// ============================================================================
// Command Registration
// ============================================================================

// fallow-ignore-next-line code-duplication
// Parallel to HookAPI's RegisteredCommand: extensions add
// `getArgumentCompletions` and bind handlers to ExtensionCommandContext.
export interface RegisteredCommand {
	name: string;
	/** Path of the extension that registered the command. */
	extensionPath: string;
	description?: string;
	getArgumentCompletions?: (argumentPrefix: string) => AutocompleteItem[] | null;
	handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

/** What a `todo` tool call is about to change, as handed to {@link TodoBackendDefinition.apply}. */
export interface TodoBackendChange {
	op: Exclude<TodoOperation, "view">;
	/** The list omp holds now. */
	previous: TodoPhase[];
	/** The list omp commits if the backend accepts. */
	next: TodoPhase[];
}

/** What {@link TodoBackendDefinition.apply} returns: `{ block: true, reason }` refuses the call, as a `tool_call` handler blocks one. */
export interface TodoBackendApplyResult {
	block?: boolean;
	/** Shown to the model on one line. */
	reason?: string;
}

/**
 * A todo backend registered with `pi.registerTodoBackend()`. omp keeps the todo list; the backend
 * the `todo.backend` setting selects is told about every change to it.
 */
export interface TodoBackendDefinition {
	/** `todo.backend` value that selects this backend: letters, digits, `.`, `_` and `-`. `native` is reserved. */
	id: string;
	/** Name shown for the backend in Settings; the id when omitted. */
	label?: string;
	/** One line shown beside the label in Settings. */
	description?: string;
	/**
	 * Called in the main session with the whole todo list after omp committed a change to it:
	 * a `todo` call, a `/todo` edit, RPC `set_todos`, `/new`, or a resume, rewind, branch, fork or
	 * move to another session file that left another list or session id. An empty list is sent
	 * only once omp has called a todo backend for this session; `/new`, a resume, a branch and a
	 * fork carry that over. Tasks carry `content` and `status` only.
	 * A backend the user picks in Settings is sent the current list then, without a change.
	 * One call runs at a time, and lists that change meanwhile collapse into the newest. A throw,
	 * or no answer within the extension handler timeout, is reported as an extension error and
	 * leaves omp's list as it is; the next change sends the whole list again, even while a call
	 * omp gave up on is still running. A call still running when the session is disposed is given
	 * up after the `session_shutdown` handler timeout, without an error.
	 */
	replace(phases: TodoPhase[], ctx: ExtensionContext): void | Promise<void>;
	/**
	 * Optional veto, asked before the main session's model commits a change with a `todo` call,
	 * eval cells included. Return `{ block: true, reason }` to refuse; a throw is an extension
	 * error and fails the call without refusing it. omp commits `next` only on an accept within
	 * `min(10s, the extension handler timeout)` of an unchanged list. Writes here are tolerated:
	 * omp resyncs through `replace` after every outcome. Full contract: `docs/extensions.md`.
	 */
	apply?(
		change: TodoBackendChange,
		ctx: ExtensionContext,
	): TodoBackendApplyResult | void | Promise<TodoBackendApplyResult | void>;
}

// ============================================================================
// Extension API
// ============================================================================

/** Handler function type for events */
export type ExtensionHandler<E, R = undefined> = (event: E, ctx: ExtensionContext) => Promise<R | void> | R | void;

/** Service tiers accepted by each provider family. */
export type ExtensionServiceTier<Family extends ServiceTierFamily> = Family extends "anthropic" | "devin"
	? "priority"
	: Family extends "google"
		? "flex" | "priority"
		: ServiceTier;

/**
 * What holds a keyboard chord, as reported by {@link ExtensionAPI.getShortcutConflict}.
 *
 * - `reserved`: omp keeps the chord; a shortcut on it is never bound.
 * - `keybinding`: these keymap actions are bound to it in the main editor: `app.*` actions, which
 *   usually take the key first where they apply, and `tui.editor.*` / `tui.input.*` editing keys,
 *   which a shortcut on the chord would take over.
 * - `extension`: another extension's shortcut is on it; only one of them runs.
 */
export type ShortcutConflict =
	| { kind: "reserved" }
	| { kind: "keybinding"; keybindings: Keybinding[] }
	| { kind: "extension"; extensionPath: string };

/**
 * ExtensionAPI passed to extension factory functions.
 *
 * Methods retain their extension binding when destructured or passed as callbacks.
 */
export interface ExtensionAPI {
	/** Feature detection for extensions that must fall back to tool_call on older hosts. */
	readonly supportsFinalToolCall?: true;

	// =========================================================================
	// Module Access
	// =========================================================================

	/** File logger for error/warning/debug messages */
	logger: typeof PiLogger;

	/** Injected TypeBox shim for legacy `Type.Object(...)` parameter authoring. */
	typebox: typeof TypeBox;

	/** Injected omptype schema builder for extension tools. */
	arktype: typeof ArkType;

	/** Injected Zod-compatible omptype builder for extension tools. */
	zod: typeof zod;

	/** Injected pi-coding-agent exports for accessing SDK utilities */
	pi: typeof PiCodingAgent;

	// =========================================================================
	// Event Subscription
	// =========================================================================

	on(event: "resources_discover", handler: ExtensionHandler<ResourcesDiscoverEvent, ResourcesDiscoverResult>): void;
	on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): void;
	on(
		event: "session_before_switch",
		handler: ExtensionHandler<SessionBeforeSwitchEvent, SessionBeforeSwitchResult>,
	): void;
	on(event: "session_switch", handler: ExtensionHandler<SessionSwitchEvent>): void;
	on(event: "session_clear", handler: ExtensionHandler<SessionClearEvent>): void;
	on(
		event: "session_before_branch",
		handler: ExtensionHandler<SessionBeforeBranchEvent, SessionBeforeBranchResult>,
	): void;
	on(event: "session_branch", handler: ExtensionHandler<SessionBranchEvent>): void;
	on(
		event: "session_before_compact",
		handler: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>,
	): void;
	on(event: "session.compacting", handler: ExtensionHandler<SessionCompactingEvent, SessionCompactingResult>): void;
	on(
		event: "cache_warming_decision",
		handler: ExtensionHandler<CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult>,
	): void;
	on(event: "session_compact", handler: ExtensionHandler<SessionCompactEvent>): void;
	on(
		event: "session_before_shutdown",
		handler: ExtensionHandler<SessionBeforeShutdownEvent, SessionBeforeShutdownResult>,
	): void;
	on(event: "session_shutdown", handler: ExtensionHandler<SessionShutdownEvent>): void;
	on(event: "session_before_tree", handler: ExtensionHandler<SessionBeforeTreeEvent, SessionBeforeTreeResult>): void;
	on(event: "session_tree", handler: ExtensionHandler<SessionTreeEvent>): void;
	on(event: "context", handler: ExtensionHandler<ContextEvent, ContextEventResult>): void;
	on(
		event: "before_provider_request",
		handler: ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>,
	): void;
	on(event: "after_provider_response", handler: ExtensionHandler<AfterProviderResponseEvent>): void;
	on(event: "before_agent_start", handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>): void;
	on(
		event: "before_subagent_spawn",
		handler: ExtensionHandler<BeforeSubagentSpawnEvent, BeforeSubagentSpawnEventResult>,
	): void;
	on(event: "agent_start", handler: ExtensionHandler<AgentStartEvent>): void;
	on(event: "agent_end", handler: ExtensionHandler<AgentEndEvent>): void;
	on(event: "session_stop", handler: ExtensionHandler<SessionStopEvent, SessionStopEventResult>): void;
	on(event: "turn_start", handler: ExtensionHandler<TurnStartEvent>): void;
	on(event: "turn_end", handler: ExtensionHandler<TurnEndEvent>): void;
	on(event: "message_start", handler: ExtensionHandler<MessageStartEvent>): void;
	on(event: "message_update", handler: ExtensionHandler<MessageUpdateEvent>): void;
	on(event: "message_end", handler: ExtensionHandler<MessageEndEvent>): void;
	on(
		event: "assistant_message",
		handler: ExtensionHandler<AssistantMessageRewriteEvent, AssistantMessageRewriteResult>,
	): void;
	on(event: "tool_execution_start", handler: ExtensionHandler<ToolExecutionStartEvent>): void;
	on(event: "tool_execution_update", handler: ExtensionHandler<ToolExecutionUpdateEvent>): void;
	on(event: "tool_execution_end", handler: ExtensionHandler<ToolExecutionEndEvent>): void;
	on(event: "auto_compaction_start", handler: ExtensionHandler<AutoCompactionStartEvent>): void;
	on(event: "auto_compaction_end", handler: ExtensionHandler<AutoCompactionEndEvent>): void;
	on(event: "auto_retry_start", handler: ExtensionHandler<AutoRetryStartEvent>): void;
	on(event: "auto_retry_end", handler: ExtensionHandler<AutoRetryEndEvent>): void;
	on(event: "retry_fallback_applied", handler: ExtensionHandler<RetryFallbackAppliedEvent>): void;
	on(event: "retry_fallback_succeeded", handler: ExtensionHandler<RetryFallbackSucceededEvent>): void;
	on(event: "ttsr_triggered", handler: ExtensionHandler<TtsrTriggeredEvent>): void;
	on(event: "todo_reminder", handler: ExtensionHandler<TodoReminderEvent>): void;
	on(event: "goal_updated", handler: ExtensionHandler<GoalUpdatedEvent>): void;
	on(event: "credential_disabled", handler: ExtensionHandler<CredentialDisabledEvent>): void;
	on(event: "input", handler: ExtensionHandler<InputEvent, InputEventResult>): void;
	on(event: "tool_approval_requested", handler: ExtensionHandler<ToolApprovalRequestedEvent>): void;
	on(event: "tool_approval_resolved", handler: ExtensionHandler<ToolApprovalResolvedEvent>): void;
	on(event: "plan_review_requested", handler: ExtensionHandler<PlanReviewRequestedEvent>): void;
	on(event: "plan_review_resolved", handler: ExtensionHandler<PlanReviewResolvedEvent>): void;
	on(event: "ask_requested", handler: ExtensionHandler<AskRequestedEvent>): void;
	on(event: "ask_resolved", handler: ExtensionHandler<AskResolvedEvent>): void;
	on(event: "mode_changed", handler: ExtensionHandler<ModeChangedEvent>): void;
	on(event: "agent_view_changed", handler: ExtensionHandler<AgentViewChangedEvent>): void;
	on(event: "tool_call", handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>): void;
	on(event: "tool_call_final", handler: ExtensionHandler<FinalToolCallEvent, { block: true; reason: string }>): void;
	on(event: "tool_result", handler: ExtensionHandler<ToolResultEvent, ToolResultEventResult>): void;
	on(event: "user_bash", handler: ExtensionHandler<UserBashEvent, UserBashEventResult>): void;
	on(event: "user_python", handler: ExtensionHandler<UserPythonEvent, UserPythonEventResult>): void;
	on(event: "mcp_notification", handler: ExtensionHandler<McpNotificationEvent>): void;
	on(event: "link_activate", handler: ExtensionHandler<LinkActivateEvent>): void;

	// =========================================================================
	// Tool Registration
	// =========================================================================

	/** Register a tool that the LLM can call. */
	registerTool<TParams extends TSchema = TSchema, TDetails = unknown>(tool: ToolDefinition<TParams, TDetails>): void;

	/**
	 * Register a fallback writer consulted when a native `write`/`edit` byte-write is
	 * denied with a permission error (`EPERM`/`EACCES`/`EROFS`). Every other write
	 * error is unaffected. Handlers run in registration order; the first one to
	 * resolve `true` counts as the bytes being durably on disk, and the native tool
	 * continues as if its own write had succeeded — including recording its file
	 * snapshot under the real destination path, so a later hashline `edit` on that
	 * path keeps working. Intended for a host embedding the agent inside a sandbox
	 * that denies direct filesystem writes but exposes a privileged write channel.
	 *
	 * A denial that `Bun.write` masks as `ENOENT` — a write into a directory the host
	 * may not create — also diverts here, with `req.dst`'s parent absent and the
	 * handler responsible for creating it.
	 *
	 * `req.dst` is symlink-RESOLVED: the path the failed write itself acted on, not
	 * the one the tool was given. A link anywhere in a lexical path redirects the
	 * bytes while still passing a prefix allowlist, so treat `req.dst` as
	 * authoritative. A destination that cannot be resolved is never brokered.
	 *
	 * Call this during extension load, like the other `register*` methods: handlers
	 * are installed when the runner initializes, so an extension that has registered
	 * none by then is skipped and a first registration made later never takes effect.
	 *
	 * The underlying registry is process-wide, so a handler may be consulted for a
	 * denied write from any session in the process, not only its own.
	 * `req.sessionId` names the session that issued the write and
	 * `ctx.sessionManager.getSessionId()` names the handler's own; compare them
	 * before prompting, because `ctx.ui` belongs to the latter. See
	 * `docs/extensions.md`.
	 */
	registerFileWriteFallback(handler: FileWriteFallbackHandler): void;

	/**
	 * Register a fallback deleter consulted when a native `edit`/`apply_patch` unlink is
	 * denied with a permission error (`EPERM`/`EACCES`/`EROFS`). Covers `edit`'s `REM`,
	 * the source side of a hashline `MV`, and `apply_patch`'s delete op. Return `true`
	 * once `dst` is gone from disk.
	 *
	 * A handler MUST remove `dst` with a plain unlink and MUST NOT fall back to a
	 * recursive removal. `unlink` on a directory reports `EPERM` on Darwin, so the seam
	 * checks the target before diverting — but when the target's own metadata is behind
	 * the same boundary that denied the unlink, which is the common sandbox case, that
	 * check cannot be resolved and `dst` may be a directory. `req.confirmedFile` says
	 * which situation the handler is in.
	 *
	 * `req.dst` resolves every component ABOVE the last, for the same reason the
	 * write seam resolves all of them; the last is left alone because `unlink`
	 * removes a link rather than its target, so `req.dst` may name a link.
	 *
	 * Separate from {@link registerFileWriteFallback} on purpose. A write handler
	 * brokers `req.content` to `req.dst`, so a delete request reaching it with no
	 * content invites brokering an empty write and truncating the file instead of
	 * removing it. Registering for deletes is therefore an explicit opt-in, and the
	 * same load-time and process-wide notes above apply.
	 */
	registerFileDeleteFallback(handler: FileDeleteFallbackHandler): void;

	// =========================================================================
	// Command, Shortcut, Flag Registration
	// =========================================================================

	/** Register a custom command. */
	registerCommand(
		name: string,
		options: {
			description?: string;
			getArgumentCompletions?: RegisteredCommand["getArgumentCompletions"];
			handler: RegisteredCommand["handler"];
		},
	): void;

	/** Register a keyboard shortcut. */
	registerShortcut(
		shortcut: KeyId,
		options: {
			description?: string;
			handler: (ctx: ExtensionContext) => Promise<void> | void;
		},
	): void;

	/**
	 * What already holds `shortcut`, or `undefined` when it is free. Chords compare as the TUI matches
	 * them (`alt+ctrl+x` is `ctrl+alt+x`; `?` also covers `shift+?`); this extension's own
	 * registrations don't count. The first of `reserved`, `keybinding`, `extension` is reported.
	 * Keybindings come from this session's TUI keymap (user remaps included), or omp's defaults
	 * without a TUI.
	 *
	 * Throws while extensions are loading, so call it from a handler, not the factory. Shortcuts are
	 * bound before `session_start`, so a chord validated there applies once the factory registers it
	 * on the next start.
	 */
	getShortcutConflict(shortcut: KeyId): ShortcutConflict | undefined;

	/** Register a CLI flag. */
	registerFlag(
		name: string,
		options: {
			description?: string;
			type: "boolean" | "string";
			default?: boolean | string;
		},
	): void;

	/** Set the display label for this extension, or set a label on a specific entry. */
	setLabel(entryIdOrLabel: string, label?: string | undefined): void;

	/** Get the value of a registered CLI flag. */
	getFlag(name: string): boolean | string | undefined;

	// =========================================================================
	// Message Rendering
	// =========================================================================

	/** Register a custom renderer for CustomMessageEntry. */
	registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void;

	/** Register a renderer for assistant thinking blocks. Rendered after the original thinking text. */
	registerAssistantThinkingRenderer(renderer: AssistantThinkingRenderer): void;

	/**
	 * Register a display-only transform for assistant text blocks: it returns the markdown to draw.
	 * Called with the full text so far each time a streaming update is drawn (replies skip the
	 * smooth-streaming reveal while renderers are active) and once more when the text is final.
	 * The session, exports and model context keep the original text. Interactive mode only, and
	 * only while the `extensionRenderers.assistantText` setting is on.
	 */
	registerAssistantTextRenderer(renderer: AssistantTextRenderer): void;

	/**
	 * Choose how the main session's transcript blocks are drawn (see {@link TranscriptBlock}).
	 * Presenters are asked in extension load order, the first answer other than `undefined` wins;
	 * a suspended extension's presenter is skipped. One that throws or answers anything but a
	 * {@link TranscriptPresentation} (a Promise included) is reported once and draws the block in
	 * full. Never mutate the block's `args` or `result`: they are omp's live objects. omp may ask
	 * again at any time (a transcript rebuild, a data change) and keeps no earlier answer: answer
	 * from the block and the extension's own state only, keyed by block id rather than by run. A
	 * block the user expanded is always drawn in full, and `display.toolActivity: hidden` still hides
	 * tool activity; a tool call no presenter answers for draws as `display.toolActivity` says (one
	 * activity row under `concise`). A focused subagent, a collab guest and the transcript overlays draw stock
	 * cards. Display only: the session, exports and model context are unchanged. Returns a
	 * disposer that removes the presenter. Presenters run synchronously while the transcript draws,
	 * so keep them cheap. Interactive mode only, and only while the
	 * `extensionRenderers.transcriptPresenters` setting is on; elsewhere the presenter is registered
	 * but never asked.
	 */
	registerTranscriptPresenter(presenter: TranscriptPresenter): () => void;

	/**
	 * Claim a link scheme (e.g. `"cc-stretch"` for `cc-stretch:…` links). In a plain terminal,
	 * Markdown links using it draw without the ` (url)` suffix and are never handed to the terminal
	 * or browser to open; picking one (its `app.links.hint` tag, or a click with `tui.mouse` on)
	 * raises `link_activate` for this extension. In Tern (with its `links` feature) a click on one
	 * does the same. Interactive mode only, and only while the
	 * `extensionRenderers.assistantText` setting is on. Throws for an invalid scheme (fewer than two
	 * characters, or not URL scheme syntax) or a reserved one (`http`, `https`, `file`, `mailto`, …).
	 */
	registerLinkScheme(scheme: string): void;

	/**
	 * Register a composer shape for the interactive editor: the chrome drawn around the
	 * composer's text rows (see {@link ComposerShape}). It joins the shape picker under its
	 * `label` and can be selected with `ctx.ui.composer.setShape(id)`.
	 *
	 * Registration happens during extension load. Built-in ids cannot be
	 * replaced; when extensions reuse an id, the later extension wins.
	 */
	registerComposerShape(shape: ComposerShape & { readonly label: string }): void;

	/**
	 * Register a todo backend the user can select with the `todo.backend` setting. Throws for a
	 * malformed id, for `native` and for a missing `replace`; an id this extension registered
	 * before gets the new definition. When several extensions register an id, the first one loaded
	 * keeps it; once that id is selected, the others are reported as extension errors.
	 */
	registerTodoBackend(definition: TodoBackendDefinition): void;

	// =========================================================================
	// Actions
	// =========================================================================

	/**
	 * Send a custom message to the session.
	 *
	 * With the default delivery (no `deliverAs`), an idle `display: true` message renders in the
	 * transcript immediately, even with `triggerTurn: false`, without starting a turn. This does
	 * not apply to `deliverAs: "nextTurn"` or `deliverAs: "aside"`, which keep the semantics
	 * described below (`nextTurn` stays hidden until consumed; `aside` starts a turn when idle).
	 *
	 * `deliverAs: "nextTurn"` keeps the message hidden from the editable pending-message UI.
	 * If `triggerTurn` is also true while the current turn is still unwinding, the session schedules
	 * an internal continuation that consumes the message on the next turn.
	 *
	 * `deliverAs: "aside"` injects the message at the next agent step boundary without interrupting
	 * the in-flight tool batch; when the session is idle it starts a turn regardless of `triggerTurn`
	 * (plan mode folds it into context instead).
	 */
	sendMessage<T = unknown>(
		message: CustomMessagePayload<T>,
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" },
	): void;

	/** Send a user prompt: idle starts a turn; streaming queues as steer unless deliverAs is set.
	 *  `deliverAs: "aside"` injects at the next step boundary without interrupting the in-flight tool
	 *  batch while streaming, except that it ends a running interruptible `wait`; idle still starts a turn.
	 *  Rejects with `PromptDroppedError` if the message was not admitted (e.g. abort or cost cap). */
	sendUserMessage(content: string | (TextContent | ImageContent)[], options?: SendUserMessageOptions): Promise<void>;

	/** Append a custom entry to the session for state persistence (not sent to LLM). */
	appendEntry<T = unknown>(customType: string, data?: T): void;

	/** Execute a shell command. */
	exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;

	/** Get the list of currently active tool names. */
	getActiveTools(): string[];

	/** Get all configured tools (built-in + extension tools) with schema and source metadata. */
	getAllTools(): ToolInfo[];

	/**
	 * Set the active tools by name; names absent from the session's registry are ignored.
	 * Available from `session_start` on (every session, subagents included, activates its
	 * initial tools first), so a `session_start` handler can shape the first turn's tools.
	 */
	setActiveTools(toolNames: string[]): Promise<void>;

	/** Get available slash commands in the current session. */
	getCommands(): SlashCommandInfo[];

	/** Set the current model. Returns false if no API key available. */
	setModel(model: Model): Promise<boolean>;

	/**
	 * Get current thinking level.
	 * Returns `undefined` when the active model has no concrete effort to report
	 * (e.g. a model limited to off/auto with `auto` selected), or before a session model is initialized.
	 */
	getThinkingLevel(): ThinkingLevel | undefined;

	/** Set thinking level for the current session. */
	setThinkingLevel(level: ThinkingLevel): void;

	/** Get a snapshot of the current session's per-family service tiers. */
	getServiceTiers(): Readonly<ServiceTierByFamily>;

	/**
	 * Set one provider family's service tier for subsequent requests, or clear
	 * its session override with `undefined`.
	 */
	setServiceTier<Family extends ServiceTierFamily>(
		family: Family,
		tier: ExtensionServiceTier<Family> | undefined,
	): void;

	/** Get the current session name. */
	getSessionName(): string | undefined;

	/** Set the session name. Persists to the session file. */
	setSessionName(name: string): Promise<void>;

	// =========================================================================
	// Provider Registration
	// =========================================================================

	/**
	 * Register or override a model provider.
	 *
	 * If `models` is provided: replaces all existing models for this provider.
	 * If only `baseUrl` is provided: overrides the URL for existing models.
	 * If `streamSimple` is provided: registers a custom API stream handler.
	 * If `stream`/`generateImage`/`webSearch`/`rules` are provided: takes over those parts of the provider.
	 *
	 * @example
	 * // Own an existing provider's wire requests and flip a KDL rule for its models
	 * pi.registerProvider("google-generative-ai", {
	 *   stream: myGeminiStream,
	 *   rules: { "requires-native-tools": true },
	 * });
	 *
	 * @example
	 * // Register a new provider with custom models and streaming
	 * pi.registerProvider("google-vertex-claude", {
	 *   baseUrl: "https://us-east5-aiplatform.googleapis.com",
	 *   apiKey: "GOOGLE_CLOUD_PROJECT",
	 *   api: "vertex-claude-api",
	 *   streamSimple: myStreamFunction,
	 *   models: [
	 *     {
	 *       id: "claude-sonnet-4@20250514",
	 *       name: "Claude Sonnet 4 (Vertex)",
	 *       reasoning: true,
	 *       thinking: { mode: "anthropic-adaptive", efforts: ["minimal", "low", "medium", "high"] },
	 *       input: ["text", "image"],
	 *       cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
	 *       contextWindow: 200000,
	 *       maxTokens: 64000,
	 *   ]
	 * });
	 *
	 * @example
	 * // Override baseUrl for an existing provider
	 * pi.registerProvider("anthropic", {
	 *   baseUrl: "https://proxy.example.com"
	 * });
	 */
	registerProvider(name: string, config: ProviderConfig): void;

	/**
	 * Unregister a provider previously registered by an extension.
	 *
	 * Removes extension-provided models and restores overridden built-in models.
	 * Has no effect when the provider is not registered.
	 */
	unregisterProvider(name: string): void;

	/**
	 * Whether this omp knows the rule directive `name`, for {@link ProviderConfig.rules}. Absent on
	 * versions before it: call it as `pi.supportsCatalogRule?.(name)`.
	 */
	supportsCatalogRule(name: string): boolean;

	/** Shared event bus for extension communication. */
	events: EventBus;
}

// ============================================================================
// Provider Registration Types
// ============================================================================

/**
 * Configuration for registering a provider via pi.registerProvider().
 *
 * `stream`, `generateImage`, `webSearch`, `discoverModels`, and the rule fields
 * (`rules`, `optionalRules`) take over a built-in provider
 * without redefining its models: they replace its request adapter, image
 * generation, grounded web search request, and roster fetch, and set KDL rule
 * directives for its models. `credentials` lends its
 * pool OAuth logins kept fresh elsewhere, beside the stored ones. Removed again
 * when the extension unloads.
 */
export interface ProviderConfig extends Pick<
	ProviderConfigInput,
	"stream" | "generateImage" | "webSearch" | "discoverModels" | "rules" | "optionalRules" | "credentials"
> {
	/** Base URL for the API endpoint. Required when defining models. */
	baseUrl?: string;
	/**
	 * API key or environment variable name. Required when defining models unless oauth is provided.
	 *
	 * Without `oauth`, this overrides stored OAuth and `/login` credentials for the provider. With
	 * `oauth`, it is a fallback: a key saved by `/login` wins, and this value is used only when no
	 * stored login credential exists.
	 */
	apiKey?: string;
	/** API type identifier. Required when registering streamSimple or when models don't specify one. */
	api?: Api;
	/** Custom streaming function for non-built-in APIs. */
	streamSimple?: (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => AssistantMessageEventStream;
	/** Custom headers to include in requests. */
	headers?: Record<string, string>;
	/** If true, adds Authorization: Bearer header with the resolved API key. */
	authHeader?: boolean;
	/** Models to register. If provided, replaces all existing models for this provider. */
	models?: ProviderModelConfig[];
	/** Optional normalized usage fetcher used by AuthStorage for this provider. */
	usage?: UsageProvider;
	/** OAuth provider for /login support. */
	oauth?: {
		/** Display name in login UI. */
		name: string;
		/** Run the provider login flow and return credentials (or a plain API key) to persist. */
		login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
		/** Refresh expired credentials. */
		refreshToken?(credentials: OAuthCredentials): Promise<OAuthCredentials>;
		/** Convert credentials to an API key string for requests. */
		getApiKey?(credentials: OAuthCredentials): string;
		/** Optional model rewrite hook for credential-aware routing (e.g., enterprise URLs). */
		modifyModels?(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[];
	};
	/**
	 * Async factory that fetches the live model list from the provider endpoint.
	 * Runs through the same SQLite model-cache as built-in providers (keyed by
	 * provider name): a successful roster is reused for two hours, a failed or partial
	 * one is retried after five minutes. Receives the resolved API key (undefined
	 * when unauthenticated). When combined with `models`, the static models remain as fallbacks
	 * alongside the live catalog.
	 */
	fetchDynamicModels?: (apiKey: string | undefined) => Promise<readonly ProviderModelConfig[]>;
}

/** Configuration for a model within a provider. */
export interface ProviderModelConfig {
	/** Model ID (e.g., "claude-sonnet-4@20250514"). */
	id: string;
	/** Display name (e.g., "Claude Sonnet 4 (Vertex)"). */
	name: string;
	/** API type override for this model. */
	api?: Api;
	/**
	 * Catalog kind; omitted means the api's kind (`image` for `openai-images`, …) or `chat`.
	 * Must be a kind the api serves, as in `models.yml`.
	 */
	kind?: Model["kind"];
	/** Reviewed thinking capability; omitted when request-time discovery should determine support. */
	reasoning?: boolean;
	/** Optional canonical thinking capability metadata for per-model effort support. */
	thinking?: Model["thinking"];
	/** Supported input types. */
	input: Model["input"];
	/** Snapcompact frame shape for this model, replacing the model line's default (see `Model.snapcompactShape`). */
	snapcompactShape?: Model["snapcompactShape"];
	/** Cost per million tokens. */
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	/** Premium Copilot requests charged per user-initiated request. */
	premiumMultiplier?: number;
	/** Maximum context window size in tokens. */
	contextWindow: number;
	/** Optional larger window selected by the extended-context policy. */
	maxContextWindow?: number;
	/** Maximum output tokens. */
	maxTokens: number;
	/** Never send an output cap for this model; overrides an `omit-max-output-tokens` rule either way. */
	omitMaxOutputTokens?: boolean;
	/** When forked side turns share this model's prompt cache; overrides a `side-turn-cache` rule. */
	sideTurnCache?: Model["sideTurnCache"];
	/** WebSocket preference within catalog policy; explicit false disables transport selection. */
	preferWebsockets?: boolean;
	/** Custom headers for this model. */
	headers?: Record<string, string>;
	/** OpenAI compatibility settings. */
	compat?: ModelSpec<Api>["compat"];
}

/** Extension factory function type. Supports both sync and async initialization. */
export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;

// ============================================================================
// Loaded Extension Types
// ============================================================================

export interface RegisteredTool<TParams extends TSchema = TSchema, TDetails = unknown> {
	definition: ToolDefinition<TParams, TDetails>;
	extensionPath: string;
	/**
	 * Upstream-shaped provenance mirroring {@link SourceInfo}. Extensions authored
	 * against `@earendil-works/pi-coding-agent` — whose registered tools expose
	 * `sourceInfo` — read `sourceInfo.path` off `getAllRegisteredTools()` entries,
	 * so it carries the same value `SessionTools.getAllToolInfos()` synthesizes.
	 */
	sourceInfo: SourceInfo;
}

/** Internal observer invoked when an already-loaded extension registers or replaces a tool. */
export type ToolRegistrationListener = (toolName: string) => void;

export interface ExtensionFlag {
	name: string;
	description?: string;
	type: "boolean" | "string";
	default?: boolean | string;
	extensionPath: string;
}

export interface ExtensionShortcut {
	shortcut: KeyId;
	description?: string;
	handler: (ctx: ExtensionContext) => Promise<void> | void;
	extensionPath: string;
}

type HandlerFn = (...args: unknown[]) => Promise<unknown>;

export type SendMessageHandler = <T = unknown>(
	message: CustomMessagePayload<T>,
	/**
	 * `deliverAs: "nextTurn"` queues hidden custom context for the next turn.
	 * When paired with `triggerTurn: true` during prompt teardown, the session schedules
	 * an internal continuation without surfacing the message in the editable pending queue.
	 * `deliverAs: "aside"` injects at the next step boundary without interrupting the in-flight
	 * tool batch, except that it ends a running interruptible `wait`; idle starts a turn regardless of `triggerTurn` (plan mode folds into context).
	 */
	options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" },
) => void;

/** `deliverAs: "aside"` injects at the next step boundary without interrupting the in-flight tool
 *  batch while streaming, except that it ends a running interruptible `wait`; idle still starts a turn. */
export type SendUserMessageHandler = (
	content: string | (TextContent | ImageContent)[],
	options?: SendUserMessageOptions,
) => Promise<void>;

export type AppendEntryHandler = <T = unknown>(customType: string, data?: T) => void;

export type GetActiveToolsHandler = () => string[];

export type GetAllToolsHandler = () => ToolInfo[];

export type GetCommandsHandler = () => SlashCommandInfo[];

export type SetActiveToolsHandler = (toolNames: string[]) => Promise<void>;

export type SetModelHandler = (model: Model) => Promise<boolean>;

export type GetThinkingLevelHandler = () => ThinkingLevel | undefined;

export type SetThinkingLevelHandler = (level: ThinkingLevel, persist?: boolean) => void;

export type GetServiceTiersHandler = () => ServiceTierByFamily;

export type SetServiceTierHandler = (family: ServiceTierFamily, tier: ServiceTier | undefined) => void;

/** Shared state created by loader, used during registration and runtime. */
export interface ExtensionRuntimeState {
	flagValues: Map<string, boolean | string>;
	/** Provider registrations queued during extension loading, processed during session initialization */
	pendingProviderRegistrations: Array<{ name: string; config: ProviderConfig; sourceId: string }>;
	/** Queue a provider registration until initialization, then apply it immediately. */
	registerProvider(name: string, config: ProviderConfig, sourceId: string): void;
	/** Remove a queued or initialized provider registration. */
	unregisterProvider(name: string, sourceId: string): void;
	/** What holds `shortcut` for the extension at `extensionPath`; answered by the runner once it exists. */
	getShortcutConflict(shortcut: KeyId, extensionPath: string): ShortcutConflict | undefined;
}

/** Action implementations for ExtensionAPI methods. */
export interface ExtensionActions {
	sendMessage: SendMessageHandler;
	sendUserMessage: SendUserMessageHandler;
	appendEntry: AppendEntryHandler;
	setLabel: (targetId: string, label: string | undefined) => void;
	getActiveTools: GetActiveToolsHandler;
	getAllTools: GetAllToolsHandler;
	setActiveTools: SetActiveToolsHandler;
	getCommands: GetCommandsHandler;
	setModel: SetModelHandler;
	getThinkingLevel: GetThinkingLevelHandler;
	setThinkingLevel: SetThinkingLevelHandler;
	getServiceTiers?: GetServiceTiersHandler;
	setServiceTier?: SetServiceTierHandler;
	getSessionName: () => string | undefined;
	setSessionName: (name: string) => Promise<void>;
}

/** Actions for ExtensionContext (ctx.* in event handlers). */
export interface ExtensionContextActions {
	getModel: () => Model | undefined;
	isIdle: () => boolean;
	abort: () => void;
	hasPendingMessages: () => boolean;
	shutdown: () => void;
	resolvePlanReview?: (
		reviewId: string,
		choice: PlanReviewChoice,
		input?: { feedback?: string; role?: string },
	) => boolean;
	getPendingPlanReview?: () => PlanReviewRequestedEvent | undefined;
	openPlanReview?: () => Promise<boolean>;
	sessionModes?: ExtensionSessionModes;
	/** The host's effective keymap, user remaps included; omitted outside the TUI, where omp's default keymap applies. */
	keybindings?: KeybindingsManager;
	getContextUsage: () => ContextUsage | undefined;
	compact: (instructionsOrOptions?: string | CompactOptions) => Promise<void>;
	getSystemPrompt: () => string[];
	getSkills: () => readonly Skill[];
	setSkillHidden: (name: string, hidden: boolean) => Promise<void>;
	getContextBreakdown?: () => Promise<ContextBreakdown | undefined>;
	runEphemeralTurn?: (options: EphemeralTurnOptions) => Promise<EphemeralTurnResult>;
	startLive?: (options: ExtensionLiveStartOptions) => Promise<ExtensionLiveSession>;
}

/** Actions for ExtensionCommandContext (ctx.* in command handlers). */
export interface ExtensionCommandContextActions {
	getContextUsage: () => ContextUsage | undefined;
	waitForIdle: () => Promise<void>;
	newSession: (options?: {
		parentSession?: string;
		setup?: (sessionManager: SessionManager) => Promise<void>;
	}) => Promise<{ cancelled: boolean }>;
	branch: (entryId: string) => Promise<{ cancelled: boolean }>;
	navigateTree: (targetId: string, options?: { summarize?: boolean }) => Promise<{ cancelled: boolean }>;
	compact: (instructionsOrOptions?: string | CompactOptions) => Promise<void>;
	switchSession: (sessionPath: string) => Promise<{ cancelled: boolean }>;
	reload: () => Promise<void>;
}

/** Full runtime = state + actions, including host-compatible service-tier fallbacks. */
export interface ExtensionRuntime extends ExtensionRuntimeState, ExtensionActions {
	getServiceTiers: GetServiceTiersHandler;
	setServiceTier: SetServiceTierHandler;
}

/** Loaded extension with all registered items. */
export interface Extension {
	path: string;
	resolvedPath: string;
	/** Inline factories can be rebound without importing a source file. */
	factory?: ExtensionFactory;
	disposeEvents?: () => void;
	label?: string;
	handlers: Map<string, HandlerFn[]>;
	tools: Map<string, RegisteredTool<any, any>>;
	toolRegistrationListeners?: Set<ToolRegistrationListener>;
	assistantThinkingRenderers: AssistantThinkingRenderer[];
	assistantTextRenderers: AssistantTextRenderer[];
	/** Presenters registered with `registerTranscriptPresenter`, in registration order. */
	transcriptPresenters: TranscriptPresenter[];
	/** Link schemes claimed with `registerLinkScheme`, lowercase. */
	linkSchemes: string[];
	fileWriteFallbackHandlers: FileWriteFallbackHandler[];
	fileDeleteFallbackHandlers: FileDeleteFallbackHandler[];
	messageRenderers: Map<string, MessageRenderer>;
	composerShapes: Map<string, ComposerShape>;
	/** Backends registered with `registerTodoBackend`, by id; absent until the first one. */
	todoBackends?: Map<string, TodoBackendDefinition>;
	commands: Map<string, RegisteredCommand>;
	flags: Map<string, ExtensionFlag>;
	shortcuts: Map<KeyId, ExtensionShortcut>;
	/** Set once the extension calls `registerProvider`; providers feed startup model resolution. */
	registersProviders?: boolean;
}

/**
 * Imported extension factory detached from any session runtime. The same
 * prepared module may be rebound to multiple session-scoped ExtensionAPI
 * instances without evaluating its module graph again.
 */
export interface PreparedExtension {
	path: string;
	resolvedPath: string;
	factory: ExtensionFactory | null;
	error: string | null;
}

/** Result of loading extensions. */
export interface LoadExtensionsResult {
	extensions: Extension[];
	errors: Array<{ path: string; error: string }>;
	runtime: ExtensionRuntime;
	/** Session-independent imported factories safe to rebind in child sessions. */
	preparedExtensions?: PreparedExtension[];
}

// ============================================================================
// Extension Error
// ============================================================================

export interface ExtensionError {
	extensionPath: string;
	event: string;
	error: string;
	stack?: string;
}
