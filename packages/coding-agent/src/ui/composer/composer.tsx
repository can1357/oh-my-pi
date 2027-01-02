/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The composer: the prompt field and its state.
 *
 * One `col` node (role `omp.editor`, `omp.editor.bash|python|btw-ask` in
 * a draft mode, tone `pending` while a turn runs) holding the `focus` row
 * (the viewing header, while a subagent is viewed), the `line` row (mode
 * chip and the `editor` field), the `bar` row (status facts the app slots
 * in, then Send or Stop) and, while completing, the `complete` popup. A Tern
 * terminal draws it natively; the terminal backend paints it with the
 * composer looks (`../styles/composer`): the field inside its shape, the
 * popup under it.
 *
 * The composer owns the draft: text and caret (edits from the field apply
 * here; deleting into a chip deletes all of it), undo, prompt history (Up on
 * an empty draft or the first row of a recalled one, Down on its last row),
 * attachment chips (a large paste collapses into one), completion
 * (`/command`, `@path`), Vim modes and submission.
 *
 * Extension hooks: {@link Composer.addKeyHandler} (consulted before the
 * composer's own bindings), {@link Composer.addPasteHandler} (consulted
 * before a paste is typed or collapsed), {@link Composer.addDecorator}
 * (styled ranges over the draft), {@link Composer.setSubmitTransform}
 * (rewrite or cancel what is sent) and the shape ({@link Composer.setShape};
 * shapes are registered with `registerComposerShape`).
 */
import {
	type Accessor,
	batch,
	computed,
	type JSXNode,
	type KeyEvent,
	type PasteEvent,
	type Signal,
	signal,
	isUiNode,
	nativeRendering,
	type TextEdit,
	type UiNode,
	effect,
	untrack,
} from "@oh-my-pi/pi-tui";
import {
	type EditorTerm,
	type EditorTermRange,
	lastLayout,
	lastWrapWidth,
	layoutText,
	rowOf,
} from "@oh-my-pi/pi-tui/term/painters/editor";
import {
	lineEnd,
	lineStart,
	nextBoundary,
	previousBoundary,
	wordEndAfter,
	wordStartBefore,
} from "@oh-my-pi/pi-tui/term/widgets/editor";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { formatNumber } from "@oh-my-pi/pi-utils";
import { isSingleGrapheme } from "@oh-my-pi/pi-utils/graphemes";
import {
	flattenRichText,
	isRichTextAtom,
	type RichText,
	type RichTextAtom,
	type RichTextPart,
	type TspEditorDecoration,
	type TspEffect,
	type TspHostChip,
	type TspPickerLevel,
	type TspSpan,
	type TspText,
} from "@oh-my-pi/pi-wire";
import type { AudioContent } from "@oh-my-pi/pi-ai";
import {
	type AtomSymbols,
	compactAudioAtoms,
	compactImageAtoms,
	formatAtomChip,
	legacyTextToRichText,
	richTextToLlmText,
	richTextToPlainCopy,
	typedRichTextRanges,
	type ParseTypedRichTextOptions,
} from "../../atoms";
import { terminalIdentity } from "@oh-my-pi/pi-tui/driver/session";
import "../styles/composer";
import { CHIP_BAND_ROWS } from "../styles/composer/chips";
import { mentionInsertText, type UnifiedMentionSnapshot } from "../../autocomplete/mentions/engine";
import { mentionTypedPart } from "../../autocomplete/mentions/parse";
import { mentionScopeToken } from "../../autocomplete/mentions/scopes";
import { MENTION_STYLES } from "../../autocomplete/mentions/style";
import type { MentionItem, MentionPaletteView, MentionScopeId } from "../../autocomplete/mentions/types";
import {
	extractAtFilePrefix,
	isDirectoryCompletionValue,
	MODEL_MENTION_CONTEXT_RE,
	SKILL_NAMESPACE,
	subsequenceMatch,
} from "../../autocomplete/tokens";
import { getKeybindings, type KeybindingsManager } from "../../config/keybindings/keybindings";
import { thinkingDotToken } from "../../modes/view-model/overlays/model-browser";
import { AUTO_THINKING } from "../../thinking/levels";
import { fileUriForTerminal } from "../../utils/file-links";
import type { ComposerTerm } from "../styles/composer/frame";
import type { MentionPopupTerm, PopupTerm } from "../styles/composer/popup";
import { CompletionPopup, plainLine } from "./completion-popup";
import { type ComposerStatus, caretOverflow, composerShape } from "../styles/composer/shapes";
import {
	type AttachmentLoad,
	type AudioAttachmentLoad,
	collapsesPaste,
	type DraftImage,
	type PixelSize,
} from "./attachments";
import { nativeAtomDecoration } from "./atom-decor";
import {
	AtomDocument,
	type ComposerClipboard,
	isAudioAtom,
	isVisionAtom,
	joinClipboard,
	type PositionedAtom,
	type PositionedAttachment,
} from "./atom-doc";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import * as logger from "@oh-my-pi/pi-utils/logger";
import {
	type AutocompleteProvider,
	type AutocompleteResult,
	type AutocompleteSuggestions,
	type Completion,
	inCompletionContext,
	inSubmittedSlashContext,
} from "./autocomplete";
import type { VimMode } from "./vim";
import { type Addressee, type DraftAddress, addressPrefix, draftAddress } from "./address";
import { UndoHistory, type UndoStacks, VimEditor, type VimSnapshot } from "./vim-editor";
import { holdText, SpaceHoldGesture, type SpaceHoldHandler } from "../../config/keybindings/space-hold";
import { MAIN_AGENT_ID } from "../../registry/agent-hub-types";
import type { CompactionMethod, PendingIdleCompactionReason } from "../../session/compaction/types";
import { actionKbd, actionKey, formatTooltipKey } from "../keys/hints";

/**
 * Action prefix of the viewing header's links: `focus:<agent id>` views that agent, the main
 * agent's id ({@link MAIN_AGENT_ID}) goes back to the main session. The app handles them
 * ({@link Composer.addActionHandler}).
 */
export const FOCUS_ACTION = "focus:";

/** Action of the mode chips that lead back to the chat (a `/btw` note's, a tangent's): what the interrupt key does there. */
export const BACK_ACTION = "composer.back";

/** Action that cancels the pending compaction: Backspace at offset 0, or a click on Tern's context-meter mark. */
export const CANCEL_COMPACTION_ACTION = "compaction.cancel";

/** Cold-resume or model-switch compaction queued for the next send: the context line marks its target. */
export interface ComposerPendingCompaction {
	readonly method: CompactionMethod;
	readonly reason?: PendingIdleCompactionReason;
	readonly targetTokens?: number;
}

/** Live state the composer shows (set by the app). */
export interface ComposerState {
	/** A turn runs: Stop replaces Send, the composer reads as pending. */
	readonly running?: boolean;
	/**
	 * The draft's mode: code for a shell (`!` bash, `$` python) or a `/btw` side question (`?`).
	 * Natively a chip stands in for the sigil (hidden: the caret stays after it, ⌫ there deletes it
	 * whole) and the composer's role names the mode
	 * (`omp.editor.<kind>`; btw's is `omp.editor.btw-ask`).
	 */
	readonly shell?: { readonly kind: "bash" | "python" | "btw"; readonly excluded?: boolean };
	/** Drafts go to the `/btw` note the user clicked, as its follow-ups: role `omp.editor.btw`, a `btw` chip that leads back to the chat. */
	readonly btw?: boolean;
	/** Drafts go to this `/tan` tangent, whose card the user clicked: a `tan <id>` chip that leads back to Main. */
	readonly tangent?: string;
	/**
	 * The viewed subagent's lineage, outermost first and the viewed agent last; undefined on the main
	 * session. Natively the viewing header (`omp.composer.focus`) names it over the draft.
	 */
	readonly viewing?: readonly string[];
	/** Sending the draft skips the ask waiting above the composer: natively Send reads Skip & send (`omp.composer.skip`). */
	readonly skipsAsk?: boolean;
	/**
	 * Compaction queued for the next user turn: the context line marks it ({@link Composer.pendingCompaction}).
	 * Backspace at offset 0, or a click on Tern's mark, cancels it.
	 */
	readonly pendingCompaction?: ComposerPendingCompaction;
}

/**
 * The draft's mode, as the mode chip names it: a shell or `/btw` sigil's, a `/btw` follow-up's or a
 * tangent's. The terminal's status line shows it in the brand's place ({@link Composer.draftMode}).
 */
export type ComposerDraftMode =
	| { readonly kind: "bash" | "python" | "btw"; readonly excluded?: boolean }
	| { readonly kind: "tangent"; readonly id: string };

/** The pending compaction's target budget (`<64k`), as Tern's context mark names it. */
export function pendingCompactionBudget(pending: ComposerPendingCompaction): string | undefined {
	return pending.targetTokens !== undefined ? `<${formatNumber(pending.targetTokens).toLowerCase()}` : undefined;
}

/** Whether two composer states draw the same composer (see {@link ComposerState}). */
function sameComposerState(a: ComposerState, b: ComposerState): boolean {
	if (a.running !== b.running || a.btw !== b.btw || a.tangent !== b.tangent || a.skipsAsk !== b.skipsAsk) return false;
	if (a.viewing?.length !== b.viewing?.length || a.viewing?.some((id, i) => id !== b.viewing?.[i])) return false;
	if (a.pendingCompaction !== b.pendingCompaction) {
		if (
			a.pendingCompaction === undefined ||
			b.pendingCompaction === undefined ||
			a.pendingCompaction.method !== b.pendingCompaction.method ||
			a.pendingCompaction.reason !== b.pendingCompaction.reason ||
			a.pendingCompaction.targetTokens !== b.pendingCompaction.targetTokens
		)
			return false;
	}
	if (a.shell === b.shell) return true;
	return (
		a.shell !== undefined &&
		b.shell !== undefined &&
		a.shell.kind === b.shell.kind &&
		a.shell.excluded === b.shell.excluded
	);
}

/** Status facts the app slots into the native composer (Tern draws them in the bar). */
export interface ComposerSlots {
	/** The context meter above the field. */
	readonly context?: JSXNode;
	/** Attachment chips above the field. */
	readonly chips?: JSXNode;
	readonly model?: JSXNode;
	/** The thinking level's own chip (when the model chip does not carry it). */
	readonly effort?: JSXNode;
	readonly rate?: JSXNode;
	/** The flexible status facts (a spacer keeps Send at the end without them). */
	readonly extras?: JSXNode;
	readonly usage?: JSXNode;
	readonly dictation?: JSXNode;
	/** The host's own chips the bar shows (`place`, `git`, `pull`); all of them when unset. */
	readonly hostChips?: () => readonly TspHostChip[];
}

/** A styled range over the draft (an extension's decoration). */
export interface ComposerDecoration {
	readonly from: number;
	readonly to: number;
	/** Span style tokens (native and terminal). */
	readonly s: string;
	/** Terminal-only truecolor foreground (`#rrggbb`). */
	readonly fg?: string;
	/**
	 * Terminal-only gradient over the range's characters: `stops` (`#rrggbb`) swept across them,
	 * cycling once per `periodMs` on the terminal clock (still without it).
	 */
	readonly gradient?: { readonly stops: readonly string[]; readonly periodMs?: number };
	readonly fx?: TspEffect;
	/** Terminal-only text drawn in place of the range (see {@link EditorTermRange.label}); Tern draws the range. */
	readonly label?: string;
}

/** Decorations for the draft `text`. */
export type ComposerDecorator = (text: string) => readonly ComposerDecoration[];

/** A key handler consulted before the composer's bindings; true takes the key. */
export type ComposerKeyHandler = (key: KeyEvent, composer: Composer) => boolean;

/** A paste handler consulted before the composer types or collapses the paste; true takes it. */
export type ComposerPasteHandler = (paste: PasteEvent, composer: Composer) => boolean;

/** An edit typed or pasted into the field: `[from, to)` of the old draft became `insert`. */
export interface ComposerEdit {
	readonly from: number;
	readonly to: number;
	readonly insert: string;
	/** One typed grapheme (not a paste, a deletion or a replacement). */
	readonly typed: boolean;
}

/** Hears every edit made in the field, after it applied. */
export type ComposerEditListener = (edit: ComposerEdit, composer: Composer) => void;

/** A replacement picker over `[from, to)` of the draft (spelling guesses). */
interface ReplacementPicker {
	readonly from: number;
	readonly to: number;
	readonly original: string;
}

/** Rewrites the expanded draft before it is sent; undefined cancels the submission (the draft stays). */
export type SubmitTransform = (text: string) => string | undefined;

/** A native composer action (`interrupt`, `thinking.set` with its value, …); true when handled. */
export type ComposerActionHandler = (act: string, value: string | undefined) => boolean;

/**
 * Whole-message predictions of the next prompt, most likely first: the first one the single-line
 * draft is a strict prefix of shows as ghost text; Tab or Right inserts its rest.
 */
export interface ComposerPredictions {
	/** The alternatives (reactive), undefined while none is ready. */
	choices(): readonly string[] | undefined;
	/** The ghost first painted. */
	shown(): void;
	/** The alternative at `rank` was inserted. */
	accepted(rank: number): void;
}

/**
 * Prose word completion (`WordCompletionProvider`): the rest of the word ending at the caret shows
 * as ghost text when the caret ends its line; Tab inserts it and a space, Right just the word.
 */
export interface ComposerWordCompletion {
	/** Bumped when an answer arrives that changes the last ghost (reactive). */
	revision(): number;
	getWordCompletion(lines: readonly string[], cursorLine: number, cursorCol: number): string | null;
	wordCompletionFeedback(
		lines: readonly string[],
		cursorLine: number,
		cursorCol: number,
		suggestion: string,
		accepted: boolean,
	): void;
}

/**
 * Typed graphemes that take the place of the provisional space a Tab word accept adds, so they
 * attach to the accepted word: closing punctuation, `-` for compounds (`cross-platform`), and a
 * newline (no trailing blank). Quotes are excluded: they may open a quote.
 */
const SPACE_ABSORBERS = /^[-.,;:!?)\]}\n]$/;

function isMentionItem(item: unknown): item is MentionItem {
	return (
		typeof item === "object" && item !== null && "category" in item && "insertText" in item && "pickerItem" in item
	);
}

/**
 * Whether nothing is typed after the `@` of a mention or its scope token: Tab and Shift+Tab then
 * walk the scopes, and the popup stays open over a scope that lists nothing.
 */
function isScopeEntry(palette: MentionPaletteView): boolean {
	return palette.trigger === "@" && palette.typed === "" && palette.scopes.length > 0;
}

export interface ComposerOptions {
	readonly text?: string;
	/** Prompt history, oldest first. */
	readonly history?: readonly string[];
	/** The placeholder the terminal shows on an empty draft (none by default). */
	readonly placeholder?: TspText;
	/** Shape id (`box` default; unknown ids draw as `box`). */
	readonly shape?: string;
	readonly paddingX?: number;
	readonly vim?: boolean;
	readonly disableSubmit?: boolean;
	/** Recording or transcription still owns the draft. Its own submit trigger may send; the user may not. */
	readonly dictating?: Accessor<boolean>;
	/** Something drawn over the composer holds its keys (Tern: a dialog in its place): Tern folds it, as under an ask. */
	readonly held?: Accessor<boolean>;
	/** Ready to accept an atomic `send` (Tern). */
	readonly sendable?: boolean;
	readonly autocomplete?: AutocompleteProvider;
	/** Popup rows (default 10). */
	readonly autocompleteMaxVisible?: number;
	/** `drawn`: the caret is drawn in the text (default); `terminal`: the hardware cursor alone shows it. */
	readonly caret?: "drawn" | "terminal";
	/** `tui.imeSafeCursor`: move the box bottom border to its own row at the end of input. */
	readonly imeSafeCursor?: boolean;
	/** Symbol lookup for chip glyphs (the theme's `symbols.symbol`). */
	readonly symbol?: (key: string) => string;
	readonly onSubmit?: (text: string, richText: readonly RichTextPart[]) => void;
}

const NATIVE_PLACEHOLDER = "What are we cooking?";
/** The keys an open list of predictions handles. */
const PICKER_KEYS = [
	"tui.input.submit",
	"tui.input.tab",
	"tui.editor.cursorRight",
	"tui.select.cancel",
	"tui.select.up",
	"tui.select.down",
	"tui.select.pageUp",
	"tui.select.pageDown",
] as const;
const HISTORY_LIMIT = 100;
/** How long a list of predictions that closed by itself still takes its keys: they were pressed at what it showed. */
const RETIRED_PICKER_MS = 500;
type EditKind = "type" | "edit" | "history" | "vim" | "relabel";
type SecretAtom = Extract<RichTextAtom, { type: "secret" }>;

interface ProjectionEdit {
	readonly from: number;
	readonly to: number;
	readonly insert: string;
}

function projectionEdit(previous: string, text: string, before: number, after: number, start?: number): ProjectionEdit {
	// Built-in completions replace the token immediately before the caret. Anchor there
	// before considering common text: repeated text to the right is not part of the edit.
	if (
		start !== undefined &&
		start <= Math.min(before, after) &&
		text.slice(0, start) === previous.slice(0, start) &&
		text.slice(after) === previous.slice(before)
	) {
		return { from: start, to: before, insert: text.slice(start, after) };
	}
	let from = 0;
	const max = Math.min(previous.length, text.length);
	while (from < max && previous[from] === text[from]) from++;
	let oldEnd = previous.length;
	let newEnd = text.length;
	while (oldEnd > from && newEnd > from && previous[oldEnd - 1] === text[newEnd - 1]) {
		oldEnd--;
		newEnd--;
	}
	return { from, to: oldEnd, insert: text.slice(from, newEnd) };
}
function isVisionAtomPart(
	part: Exclude<RichTextPart, string>,
): part is Extract<RichTextAtom, { type: "image" | "video" }> {
	return part.type !== "md" && isVisionAtom(part);
}

const KILL_RING_LIMIT = 60;
const SHELL_SIGIL = /^(\s*)(!!?|\$\$?|\?)[ \t]?/;
/** Where `text`'s leading shell or `/btw` sigil ends, with the blanks around it (0 without one). */
const sigilEnd = (text: string): number => SHELL_SIGIL.exec(text)?.[0].length ?? 0;
const SHELL_TITLES: Record<"bash" | "python" | "btw", string> = {
	bash: "Runs in your shell",
	python: "Runs in Python",
	btw: "Asks a /btw side question",
};
const SHELL_ICONS: Record<"bash" | "python" | "btw", string> = {
	bash: "bash",
	python: "python",
	btw: "question",
};

/** A draft's structure and the image slots it refers to. */
interface DraftState {
	readonly document: AtomDocument;
	readonly images: readonly DraftImage[];
	readonly links: readonly (string | undefined)[];
}

interface HistoryEntry {
	readonly text: string;
	readonly state?: DraftState;
}

interface StashedDraft {
	readonly cursor: number;
	readonly state: DraftState;
	readonly undo: UndoStacks;
}

export type { ComposerClipboard } from "./atom-doc";

interface ImageAttachmentOptions {
	readonly type?: "image" | "video";
	readonly size?: PixelSize;
	readonly link?: string;
	readonly annotation?: string;
}

const kAttachmentResult = Symbol("composer.attachmentResult");
interface LoadingDraftImage extends DraftImage {
	[kAttachmentResult]?: { dims: PixelSize | undefined; link: string | undefined } | false;
}

/** Resolves links (file paths, URLs) for attached images that have none; `undefined` where there is none. */
export type ImageLinkResolver = (images: readonly DraftImage[]) => Promise<readonly (string | undefined)[]>;

/** See the module docs. */
export class Composer {
	/** The composer node. */
	readonly node: UiNode;
	/** The `editor` field (focus it to type). */
	field!: UiNode;

	readonly #options: ComposerOptions;
	readonly #document: Signal<AtomDocument>;
	readonly #text: Accessor<string>;
	#symbols: AtomSymbols | undefined;
	readonly #cursor: Signal<number>;
	#revision = 0;

	readonly #history = new UndoHistory();
	#typingAt = -1;
	#typedBlank = false;
	/** The space a Tab word accept just added, ending at `at` in draft `revision`; the next typed grapheme settles it ({@link #settleSpace}). */
	#provisionalSpace: { revision: number; at: number } | undefined;
	#jump: "forward" | "backward" | undefined;
	readonly #killRing: ComposerClipboard[] = [];
	#killAction: { revision: number; cursor: number; yank?: { from: number; to: number; index: number } } | undefined;

	/** Newest first. */
	readonly #entries: HistoryEntry[] = [];
	#historyIndex = -1;
	#historyDraft: StashedDraft | null = null;
	/** Vim's `k`/`j` are stepping through history, at this entry (kept across edits to it, unlike {@link #historyIndex}). */
	#vimBrowse: { at: number; document: AtomDocument } | null = null;
	/** Edits made to entries `k` recalled, by index, kept (as zsh keeps them) until the prompt is sent. */
	readonly #vimEdits = new Map<number, DraftState>();
	#persistHistory: ((text: string) => void) | undefined;
	/** The last submission handed to the app's {@link onSubmit}: its recall entry waits for {@link addToHistory}. */
	#submitted: { readonly entry: HistoryEntry; readonly sent: string } | undefined;
	#linkResolver: ImageLinkResolver | undefined;
	/** The draft's atoms and attachments came from a recalled entry: recalling a plain entry clears them. */
	#recalledState = false;
	/** Bumped when {@link pendingImageLinks} change (chip links read it). */
	readonly #linksRevision = signal(0);
	/** The terminal's hint in an empty draft (the app's live composer hint). */
	readonly #placeholder = signal<TspText | undefined>(undefined);
	/** A passing state the terminal shows in the hint's place, over a prediction too (the history loading). */
	readonly #notice = signal<TspText | undefined>(undefined);
	/** What Tern shows in an empty draft (the session's title, who the draft goes to); undefined: the default. */
	readonly #nativePlaceholder = signal<TspText | undefined>(undefined);

	/** Image slots named by draft atoms. Unreferenced slots remain available to undo until submit. */
	readonly pendingImages: DraftImage[] = [];
	/** Each pending image's source link (a file path or URL), parallel to {@link pendingImages}. */
	readonly pendingImageLinks: (string | undefined)[] = [];
	/** Audio slots named by draft audio atoms. Unreferenced slots remain available to undo until submit. */
	readonly pendingAudios: AudioContent[] = [];
	/** Each pending audio's source link (file path), parallel to {@link pendingAudios}. */
	readonly pendingAudioLinks: (string | undefined)[] = [];
	/**
	 * Placeholders of attachments still loading ({@link beginAttachment} / {@link beginAudioAttachment}),
	 * each holding its chip's place among {@link pendingImages} or {@link pendingAudios}, with how far along
	 * it is (0–1, undefined while unknown).
	 */
	readonly #loads = new Map<DraftImage | AudioContent, Signal<number | undefined>>();
	/** Bumped when an attachment starts or stops loading. */
	readonly #loadsRevision = signal(0);
	/** Work held until the draft's attachments are in ({@link afterAttachments}), in order. */
	readonly #afterLoads: (() => void)[] = [];
	/** Settles once nothing waits for the draft's attachments ({@link whenAttached}). */
	#attached: PromiseWithResolvers<void> | undefined;
	/** Pastes holding submissions until their parts are placed ({@link reserveAttachments}). */
	#reservations = 0;
	/**
	 * Receives each submission (after atoms are expanded and the submit transform ran); replaces
	 * the `onSubmit` option. The app's input loop sets it.
	 */
	onSubmit: ((text: string, richText: readonly RichTextPart[]) => void) | undefined;
	/**
	 * Receives every Vim yank, and anything stored into `"+`/`"*` (`register`), for the system
	 * clipboard; linewise text ends in a newline.
	 */
	onYank: ((text: string, register: string | undefined, payload?: ComposerClipboard) => void) | undefined;
	/** Reads the system clipboard for Vim's `"+p`/`"*p`; without it they put the last `"+y`. */
	readClipboard: (() => Promise<string>) | undefined;
	readRichClipboard: (() => Promise<ComposerClipboard | undefined>) | undefined;
	/** Vim's `/` and `?`: open the prompt-history search. */
	onHistorySearch: (() => void) | undefined;
	/** Vim's `k` off the draft's top, not browsing history: true when the app took the keys (an ask waiting above). */
	onUpFromTop: (() => boolean) | undefined;
	#typedRichText: ParseTypedRichTextOptions | undefined;
	#autocomplete: AutocompleteProvider | undefined;
	readonly #actionHandlers: ComposerActionHandler[] = [];
	readonly #spaceHold = signal<SpaceHoldGesture | undefined>(undefined);
	/** What the last key typed as a push-to-talk candidate, while the draft and caret stay as it left them. */
	#holdTyped:
		| { readonly key: string; readonly length: number; readonly revision: number; readonly cursor: number }
		| undefined;
	readonly #predictions = signal<ComposerPredictions | undefined>(undefined);
	readonly #words = signal<ComposerWordCompletion | undefined>(undefined);
	/** The draft a prediction insert produced: equal to one of several, Tab lists them instead. */
	#insertedPrediction: string | undefined;
	/** The open popup lists predictions (accepting replaces the whole draft). */
	#predictionPopup = false;

	readonly #completion: Signal<Completion | null> = signal<Completion | null>(null);
	#completionRequest: AbortController | undefined;
	/** When the keys of a list of predictions that closed by itself reach the draft again ({@link #retirePicker}). */
	#pickerKeysUntil = 0;
	/** How far the highlighted prediction scrolls, set as the terminal paints it (0 while it fits). */
	readonly #predictionOverflow = { max: 0 };
	#forceFiles = false;
	/** Offset of the `@` scoped to Files, the scope without a token: that mention lists files until it ends. */
	#filesAt: number | undefined;

	readonly #vimLayer: VimEditor;
	readonly #vimOn: Signal<boolean>;
	#vimStartMode: "insert" | "normal" = "insert";
	/** The Vim layer while Vim is on (reactive). */
	get #vim(): VimEditor | null {
		return this.#vimOn() ? this.#vimLayer : null;
	}
	readonly #state: Signal<ComposerState> = signal<ComposerState>({}, { equals: sameComposerState });
	readonly #faint = signal(false);
	readonly #status = signal<ComposerStatus | undefined>(undefined);
	readonly #shape: Signal<string>;
	readonly #paddingX: Signal<number | undefined>;
	readonly #border = signal<string | undefined>(undefined);
	readonly #borderFaint = signal(false);
	readonly #disableSubmit: Signal<boolean>;
	readonly #caret: Signal<"drawn" | "terminal">;
	readonly #caretFocus = signal<UiNode | undefined>(undefined);
	readonly #slots = signal<ComposerSlots>({});
	readonly #imeSafeCursor: Signal<boolean>;

	readonly #keyHandlers: ComposerKeyHandler[] = [];
	readonly #pasteHandlers: ComposerPasteHandler[] = [];
	readonly #editListeners: ComposerEditListener[] = [];
	/** The open popup lists replacements for a range of the draft. */
	#replacing: ReplacementPicker | undefined;
	readonly #decorators = signal<readonly ComposerDecorator[]>([]);
	#submitTransform: SubmitTransform | undefined;

	constructor(options: ComposerOptions = {}) {
		this.#options = options;
		const text = options.text ?? "";
		this.#document = signal(new AtomDocument(text));
		this.#text = computed(() => this.#document().text);
		this.#symbols = options.symbol;
		this.#cursor = signal(text.length);
		this.#shape = signal(options.shape ?? "box");
		this.#paddingX = signal(options.paddingX);
		this.#disableSubmit = signal(options.disableSubmit === true);
		this.#caret = signal(options.caret ?? "drawn");
		this.#autocomplete = options.autocomplete;
		this.#imeSafeCursor = signal(options.imeSafeCursor === true);
		this.#placeholder.set(options.placeholder);
		for (const entry of options.history ?? []) this.addToHistory(entry);
		this.#vimOn = signal(options.vim === true);
		const composer = this;
		this.#vimLayer = new VimEditor({
			text: () => this.#text(),
			cursor: () => this.#cursor(),
			set: (text, cursor) => this.#replaceProjection(text, cursor, "vim"),
			document: () => this.#document.peek(),
			setDocument: (document, cursor) => this.#commitEdit(document, cursor, "vim"),
			restoreDocument: snapshot => this.#restoreSnapshot(snapshot),
			snapshotMedia: document => this.#snapshotNestedMedia(document),
			clipboardDocument: payload => this.#buildClipboardDocument(payload),
			clipboardSlice: (document, from, to) => this.#clipboardRange(document, from, to),
			history: this.#history,
			recordsUndo: true,
			startMode: () => this.#vimStartMode,
			layout: () => lastLayout(this.field),
			historyStep: (older, count) => this.#vimHistoryStep(older, count),
			historySearch: () => this.onHistorySearch?.(),
			// `:` starts a slash command only where there is a completion source to list the commands.
			get commandLine() {
				return composer.#autocomplete ? () => composer.#typeCommandSlash() : undefined;
			},
			onYank: (text, register, payload) => this.onYank?.(text, register, payload),
			get readRichClipboard() {
				return composer.readRichClipboard;
			},
			get readClipboard() {
				const read = composer.readClipboard;
				return read ? () => read() : undefined;
			},
		});
		if (options.vim === true) this.#vimLayer.begin();
		this.#autocompleteMaxVisible.set(options.autocompleteMaxVisible ?? 10);
		this.node = this.#view();
	}

	// ─── Draft ──────────────────────────────────────────────────────────────

	/** The draft text. */
	get text(): Accessor<string> {
		return this.#text;
	}

	/** The caret (UTF-16 offset). */
	get cursor(): Accessor<number> {
		return this.#cursor;
	}

	/** The Vim mode, or null without Vim. */
	vimMode(): VimMode | null {
		return this.#vim?.mode() ?? null;
	}

	/** Whether the completion popup is open. */
	completing(): boolean {
		return this.#completion() !== null;
	}

	/** Replace the draft with literal text (caret at its end; a new undo step). */
	setText(text: string): void {
		this.setRichText(text);
	}

	/** Replace the draft. Supplying image slots starts a new draft rather than editing this one. */
	setRichText(
		rich: RichText,
		images?: readonly (DraftImage | undefined)[],
		links?: readonly (string | undefined)[],
	): void {
		this.#recalledState = false;
		this.#vimBrowse = null;
		this.#vimEdits.clear();
		batch(() => {
			if (images) this.#resetDraft();
			const content = images ? this.#appendImageSlots(rich, images, links) : rich;
			const document = AtomDocument.fromRichText(content, this.#symbols, this.pendingImages);
			this.#commitEdit(document, document.text.length, images ? "history" : "edit");
			if (images) this.relinkImages();
		});
	}

	/** The draft's exact structure, including attachments and inline chips. */
	richText(): readonly RichTextPart[] {
		return this.#document().toRichText();
	}

	sliceRichText(from = 0, to = this.#text().length): readonly RichTextPart[] {
		return this.#document().sliceRichText(from, to);
	}

	/** Copy the selected range (whole atoms), with the image slots that its references name. */
	copySelection(): ComposerClipboard | undefined {
		const cursor = this.#cursor();
		const range = this.field.fieldSelection!.range(cursor) ?? this.#vim?.selection();
		return range && range.from < range.to
			? this.#clipboardRange(this.#document.peek(), range.from, range.to)
			: undefined;
	}

	cutSelection(): ComposerClipboard | undefined {
		const cursor = this.#cursor();
		const selection = this.field.fieldSelection!;
		const range = selection.range(cursor) ?? this.#vim?.selection();
		if (!range || range.from >= range.to) return undefined;
		const copied = this.#clipboardRange(this.#document.peek(), range.from, range.to);
		selection.anchor = null;
		this.#change(range.from, range.to, "", range.from, "edit");
		return copied;
	}

	#clipboardRange(document: AtomDocument, from: number, to: number): ComposerClipboard {
		const richText = document.sliceRichText(from, to);
		const compacted = compactImageAtoms(richText, this.pendingImages);
		return compacted
			? { richText: compacted.richText, images: compacted.keep.map(i => this.pendingImages[i]) }
			: { richText, images: this.pendingImages.slice() };
	}

	/** Redraw atom labels with the new symbol preset, without changing any of their payloads. */
	relabel(symbols = this.#symbols): void {
		this.#symbols = symbols;
		const { document, offset } = this.#document.peek().relabel(symbols);
		const selection = this.field.fieldSelection!;
		batch(() => {
			if (selection.anchor !== null) selection.anchor = offset(selection.anchor);
			this.#commitEdit(document, offset(this.#cursor()), "relabel");
		});
	}

	/** Undo the last change. */
	undo(): void {
		this.#stepHistory("undo");
	}

	#snapshot(): VimSnapshot {
		const document = this.#document.peek();
		return { text: document.text, cursor: this.#cursor(), document, media: this.#snapshotNestedMedia(document) };
	}

	#snapshotNestedMedia(document: AtomDocument): VimSnapshot["media"] {
		// Vision chips own their bytes. Media nested inside a paste owns only a slot reference.
		if (!this.pendingImages.length || !document.atoms.some(atom => atom.data.type === "paste")) return undefined;
		return { images: this.pendingImages.slice(), links: this.pendingImageLinks.slice() };
	}

	#stepHistory(direction: "undo" | "redo"): void {
		// A speech preview must never become an undo or redo snapshot.
		if (this.#volatile.peek()) return;
		const snapshot = this.#history[direction](this.#snapshot());
		if (!snapshot) return;
		this.field.fieldSelection!.anchor = null;
		this.#typingAt = -1;
		this.#closeCompletion();
		const restored = this.#restoreSnapshot(snapshot);
		this.#commitEdit(restored.document, restored.cursor, "history");
	}

	#restoreSnapshot(snapshot: VimSnapshot): { document: AtomDocument; cursor: number } {
		let document = snapshot.document ?? new AtomDocument(snapshot.text);
		let cursor = snapshot.cursor;
		if (snapshot.media) {
			this.pendingImages.splice(0, this.pendingImages.length, ...snapshot.media.images);
			this.pendingImageLinks.splice(0, this.pendingImageLinks.length, ...snapshot.media.links);
		}
		if (!document.atoms.length) return { document, cursor };
		for (let i = document.atoms.length - 1; i >= 0; i--) {
			const atom = document.atoms[i]!;
			const image = atom.image as LoadingDraftImage | undefined;
			if (image?.[kAttachmentResult] !== false) continue;
			const to = atom.to + (document.text[atom.to] === " " ? 1 : 0);
			if (cursor > atom.from) cursor -= Math.min(cursor, to) - atom.from;
			document = document.applyEdit(atom.from, to, "", atom.from).document;
		}
		const sized = document.updateAtom(
			({ data, image }) => {
				const result = (image as LoadingDraftImage | undefined)?.[kAttachmentResult];
				return Boolean(result && isVisionAtom(data) && (data.dims !== result.dims || data.link !== result.link));
			},
			atom => ({
				data: { ...atom.data, ...(atom.image as LoadingDraftImage)[kAttachmentResult] },
				image: atom.image,
			}),
			this.#symbols,
		);
		for (const { data, image } of sized.document.atoms) {
			if (!image || !isVisionAtom(data)) continue;
			const at = data.n - 1;
			if (this.pendingImages[at] !== image) {
				this.pendingImages[at] = image;
				this.pendingImageLinks[at] = data.link;
			} else if (data.link) this.pendingImageLinks[at] ??= data.link;
		}
		const relabeled = sized.document.relabel(this.#symbols);
		return { document: relabeled.document, cursor: relabeled.offset(sized.offset(cursor)) };
	}

	#change(from: number, to: number, insert: string, cursor: number, kind: EditKind): void {
		const before = this.#snapshot();
		const result = this.#document.peek().applyEdit(from, to, insert, cursor);
		this.#commitEdit(result.document, result.cursor, kind, before, insert, from);
	}

	/** Replace only the text the string-based caller changed, leaving unrelated atoms alone. */
	#replaceProjection(text: string, cursor: number, kind: EditKind): void {
		const previous = this.#text();
		if (text === previous) {
			this.#commitEdit(this.#document.peek(), cursor, kind);
			return;
		}
		const { from, to, insert } = projectionEdit(previous, text, this.#cursor(), cursor);
		this.#change(from, to, insert, cursor, kind);
	}

	#commitEdit(
		document: AtomDocument,
		cursor: number,
		kind: EditKind,
		before = this.#snapshot(),
		insert = "",
		from = before.cursor,
	): void {
		const changed = document !== before.document;
		cursor = document.clampCursor(cursor, before.cursor);
		if (kind === "type" || kind === "edit") {
			// Typing is one step per word with the blanks after it.
			const blank = /^\s+$/.test(insert);
			const merges = kind === "type" && from === this.#typingAt && (blank || !this.#typedBlank);
			if (!merges && changed) this.#history.push(before);
			this.#typedBlank = blank;
			this.#typingAt = kind === "type" ? cursor : -1;
		} else if (kind === "vim") this.#typingAt = -1;
		if (changed || cursor !== before.cursor) this.#closeCompletion();
		if (changed) {
			this.#revision++;
			if (kind !== "history" && kind !== "relabel") this.#historyIndex = -1;
		}
		batch(() => {
			this.#document.set(document);
			this.#cursor.set(cursor);
		});
		// Vim follows the field's own edits into its Insert session (`.` replays what it typed).
		if (kind !== "vim" && kind !== "relabel") this.#vim?.edited(before);
	}

	#selectionRange(): { from: number; to: number } {
		const cursor = this.#cursor();
		const selection = this.field.fieldSelection!;
		const range = selection.range(cursor) ?? { from: cursor, to: cursor };
		selection.anchor = null;
		return range;
	}

	#insert(text: string): void {
		const { from, to } = this.#selectionRange();
		this.#change(from, to, text, from + text.length, "edit");
	}

	/** Lines of the draft and the caret's line and column. */
	#position(): { lines: string[]; line: number; col: number; before: string } {
		const lines = this.#text().split("\n");
		let line = 0;
		let col = this.#cursor();
		while (line < lines.length - 1 && col > lines[line]!.length) col -= lines[line++]!.length + 1;
		return { lines, line, col, before: lines[line]!.slice(0, col) };
	}

	// ─── Attachments ────────────────────────────────────────────────────────

	#compactDocumentMedia(document: AtomDocument, cursor: number): { document: AtomDocument; cursor: number } {
		const compacted = compactImageAtoms(document.toRichText(), this.pendingImages);
		if (!compacted) return { document, cursor };
		this.pendingImageLinks.splice(
			0,
			this.pendingImageLinks.length,
			...compacted.keep.map(i => this.pendingImageLinks[i]),
		);
		this.pendingImages.splice(0, this.pendingImages.length, ...compacted.keep.map(i => this.pendingImages[i]!));
		const atoms = compacted.richText.filter(isRichTextAtom);
		let next = 0;
		const updated = document.updateAtom(
			() => true,
			atom => ({ data: atoms[next++]!, image: atom.image }),
			this.#symbols,
		);
		return { document: updated.document, cursor: updated.offset(cursor) };
	}

	/**
	 * How many of {@link pendingImages} stay when the next insertion replaces the selection. A deleted
	 * chip keeps its slot for undo until an attached image compacts the slots.
	 */
	keptImageCount(): number {
		if (this.pendingImages.length === 0) return 0;
		const selection = this.field.fieldSelection!.range(this.#cursor());
		const document = this.#document.peek();
		const kept = selection ? document.applyEdit(selection.from, selection.to, "", selection.from).document : document;
		return compactImageAtoms(kept.toRichText(), this.pendingImages)?.keep.length ?? this.pendingImages.length;
	}

	/** Insert structured text at the caret, replacing the selection. */
	insertRichText(
		rich: RichText,
		images?: readonly (DraftImage | undefined)[],
		links?: readonly (string | undefined)[],
		audios?: readonly (AudioContent | undefined)[],
		audioLinks?: readonly (string | undefined)[],
	): void {
		const { from, to } = this.#selectionRange();
		const before = this.#snapshot();
		const pasteRemapped = this.#remapPasteNumbers(rich, from, to);
		const withImages = images ? this.#appendImageSlots(pasteRemapped, images, links) : pasteRemapped;
		const content = audios ? this.#appendAudioSlots(withImages, audios, audioLinks) : withImages;
		let result = this.#document
			.peek()
			.insertRichText(from, to, content, this.#symbols, this.pendingImages, this.pendingAudios);
		if (images?.length) {
			result = this.#compactDocumentMedia(result.document, result.cursor);
		}
		if (audios?.length) {
			result = this.#compactDocumentAudios(result.document, result.cursor);
		}
		this.#commitEdit(result.document, result.cursor, "edit", before);
		if (images) this.relinkImages();
	}

	#compactDocumentAudios(document: AtomDocument, cursor: number): { document: AtomDocument; cursor: number } {
		const compacted = compactAudioAtoms(document.toRichText(), this.pendingAudios);
		if (!compacted) return { document, cursor };
		this.pendingAudioLinks.splice(
			0,
			this.pendingAudioLinks.length,
			...compacted.keep.map(i => this.pendingAudioLinks[i]),
		);
		this.pendingAudios.splice(0, this.pendingAudios.length, ...compacted.keep.map(i => this.pendingAudios[i]!));
		const atoms = compacted.richText.filter(isRichTextAtom);
		let next = 0;
		const updated = document.updateAtom(
			() => true,
			atom => ({ data: atoms[next++]!, image: atom.image, audio: atom.audio }),
			this.#symbols,
		);
		return { document: updated.document, cursor: updated.offset(cursor) };
	}

	#appendAudioSlots(
		rich: RichText,
		audios: readonly (AudioContent | undefined)[],
		links?: readonly (string | undefined)[],
	): RichText {
		if (audios.length === 0 && typeof rich === "string") return rich;
		const slots = audios.map((audio, i) => {
			if (!audio) return 0;
			this.pendingAudioLinks.push(links?.[i]);
			return this.pendingAudios.push(audio);
		});
		const remap = (input: RichText): RichText =>
			flattenRichText(input).flatMap((part): RichTextPart[] => {
				if (typeof part === "string") return [part];
				if (part.type === "paste") {
					const content = typeof part.content === "string" ? part.content : remap(part.content);
					return [content === part.content ? part : { ...part, content }];
				}
				if (part.type !== "audio") return [part];
				const n = slots[part.n - 1];
				if (!n) return [];
				const link = links?.[part.n - 1] ?? part.link;
				if (link) this.pendingAudioLinks[n - 1] = link;
				return n === part.n && link === part.link ? [part] : [{ ...part, n, ...(link ? { link } : {}) }];
			});
		return remap(rich);
	}

	#buildClipboardDocument(payload: ComposerClipboard): AtomDocument {
		const content = this.#appendImageSlots(payload.richText, payload.images);
		if (payload.images.length) this.relinkImages();
		return AtomDocument.fromRichText(content, this.#symbols, this.pendingImages);
	}

	/** Append nonempty clipboard slots; rewrite only structured references in the incoming content. */
	#appendImageSlots(
		rich: RichText,
		images: readonly (DraftImage | undefined)[],
		links?: readonly (string | undefined)[],
	): RichText {
		if (images.length === 0 && typeof rich === "string") return rich;
		const slots = images.map((image, i) => {
			if (!image) return 0;
			this.pendingImageLinks.push(links?.[i]);
			return this.pendingImages.push(image);
		});
		const remap = (input: RichText): RichText =>
			flattenRichText(input).flatMap((part): RichTextPart[] => {
				if (typeof part === "string") return [part];
				if (part.type === "paste") {
					const content = typeof part.content === "string" ? part.content : remap(part.content);
					return [content === part.content ? part : { ...part, content }];
				}
				if (!isVisionAtomPart(part)) return [part];
				const n = slots[part.n - 1];
				if (!n) return [];
				const link = links?.[part.n - 1] ?? part.link;
				if (link) this.pendingImageLinks[n - 1] = link;
				return n === part.n && link === part.link ? [part] : [{ ...part, n, ...(link ? { link } : {}) }];
			});
		return remap(rich);
	}

	/** Assign fresh paste chip numbers when inserting copied/pasted paste atoms beside existing ones. */
	#remapPasteNumbers(rich: RichText, replaceFrom: number, replaceTo: number): RichText {
		if (typeof rich === "string") return rich;
		const doc = this.#document.peek();
		const snapped = doc.snapRange(replaceFrom, replaceTo);
		let maxN = 0;
		for (const atom of doc.atoms) {
			if (atom.from >= snapped.from && atom.to <= snapped.to) continue;
			if (atom.data.type === "paste" && atom.data.n > maxN) maxN = atom.data.n;
		}
		if (maxN === 0) return rich;
		let changed = false;
		const nextFor = new Map<number, number>();
		const remap = (input: RichText): RichText =>
			flattenRichText(input).map(part => {
				if (typeof part === "string" || part.type !== "paste") return part;
				let assigned = nextFor.get(part.n);
				if (assigned === undefined) {
					assigned = ++maxN;
					nextFor.set(part.n, assigned);
				}
				const content = typeof part.content === "string" ? part.content : remap(part.content);
				if (assigned === part.n && content === part.content) return part;
				changed = true;
				return { ...part, n: assigned, content };
			});
		const out = remap(rich);
		return changed ? out : rich;
	}

	/** Attach `content` as a paste chip at the caret. */
	insertTextAttachment(content: RichText, options?: { wrapped?: boolean }): void {
		let n = 1;
		for (const { data } of this.#document.peek().atoms) if (data.type === "paste") n = Math.max(n, data.n + 1);
		this.insertRichText([{ type: "paste", n, content, ...(options?.wrapped ? { wrapped: true } : {}) }, " "]);
	}

	/** Attach an audio recording chip at the caret. */
	attachAudio(
		audio: AudioContent,
		options: { duration?: number; link?: string; waveform?: readonly number[] } = {},
	): void {
		const atom: RichTextAtom = {
			type: "audio",
			n: 1,
			...(options.duration !== undefined ? { duration: options.duration } : {}),
			...(options.waveform && options.waveform.length > 0 ? { waveform: options.waveform } : {}),
			...(options.link ? { link: options.link } : {}),
		};
		this.insertRichText([atom, " "], undefined, undefined, [audio], [options.link]);
	}

	/** Insert the chip for an audio attachment still preparing; tracks progress until it lands or fails. */
	beginAudioAttachment(): AudioAttachmentLoad {
		const placeholder: AudioContent = { type: "audio", data: "", mimeType: "" };
		const progress = signal<number | undefined>(undefined);
		this.#loads.set(placeholder, progress);
		this.#loadsRevision.set(this.#loadsRevision.peek() + 1);
		this.attachAudio(placeholder);
		return {
			progress: fraction => {
				if (this.#loads.get(placeholder) === progress) progress.set(fraction);
			},
			land: (audio, duration, link, waveform) => {
				if (!this.#loads.delete(placeholder)) return;
				Object.assign(placeholder, audio);
				const at = this.pendingAudios.indexOf(placeholder);
				if (at !== -1) this.pendingAudioLinks[at] = link;
				const { document, offset } = this.#document.peek().updateAtom(
					atom => atom.audio === placeholder,
					atom => ({
						data: {
							...(atom.data as Extract<RichTextAtom, { type: "audio" }>),
							...(duration !== undefined ? { duration } : {}),
							...(waveform && waveform.length > 0 ? { waveform } : {}),
							...(link ? { link } : {}),
						},
						audio: placeholder,
					}),
					this.#symbols,
				);
				this.#commitEdit(document, offset(this.#cursor()), "history");
				this.#linksRevision.set(this.#linksRevision.peek() + 1);
				this.#settled();
			},
			fail: () => {
				if (!this.#loads.delete(placeholder)) return;
				const before = this.#document.peek();
				for (let i = before.atoms.length - 1; i >= 0; i--) {
					const atom = before.atoms[i]!;
					if (atom.audio !== placeholder) continue;
					const to = atom.to + (this.#text()[atom.to] === " " ? 1 : 0);
					const cursor = this.#cursor();
					this.#change(atom.from, to, "", cursor - Math.max(0, Math.min(cursor, to) - atom.from), "history");
				}
				if (this.pendingAudios.at(-1) === placeholder) {
					this.pendingAudios.pop();
					this.pendingAudioLinks.pop();
					this.#linksRevision.set(this.#linksRevision.peek() + 1);
				}
				this.#settled();
			},
		};
	}

	/** Attach an image or a video's preview at the caret. */
	attachImage(image: DraftImage, options: ImageAttachmentOptions = {}): void {
		const atom: RichTextAtom = {
			type: options.type ?? "image",
			n: 1,
			...(options.size ? { dims: options.size } : {}),
			...(options.link ? { link: options.link } : {}),
		};
		this.insertRichText(
			options.annotation ? [atom, " ", options.annotation, " "] : [atom, " "],
			[image],
			[options.link],
		);
	}

	/** Insert the chip for an attachment still loading; its card tracks the returned load until it settles. */
	beginAttachment(kind: "image" | "video"): AttachmentLoad {
		const placeholder: LoadingDraftImage = { type: "image", data: "", mimeType: "" };
		const progress = signal<number | undefined>(undefined);
		this.#loads.set(placeholder, progress);
		this.#loadsRevision.set(this.#loadsRevision.peek() + 1);
		this.attachImage(placeholder, { type: kind });
		return {
			progress: fraction => {
				if (this.#loads.get(placeholder) === progress) progress.set(fraction);
			},
			land: (image, size, link) => {
				if (!this.#loads.delete(placeholder)) return;
				this.#fill(placeholder, image, size, link);
				this.#settled();
			},
			fail: () => {
				if (!this.#loads.delete(placeholder)) return;
				placeholder[kAttachmentResult] = false;
				this.#drop(placeholder);
				this.#settled();
			},
		};
	}

	#fill(
		placeholder: LoadingDraftImage,
		image: DraftImage,
		size: PixelSize | undefined,
		link: string | undefined,
	): void {
		// Undo and recalled drafts may hold the same placeholder; fill its bytes in place.
		Object.assign(placeholder, image);
		placeholder[kAttachmentResult] = { dims: size, link };
		const at = this.pendingImages.indexOf(placeholder);
		if (at !== -1) this.pendingImageLinks[at] = link;
		this.#updateImages(atom => atom.image === placeholder, placeholder, size, link);
	}

	#updateImages(
		matches: (atom: PositionedAtom) => boolean,
		image: DraftImage,
		dims: PixelSize | undefined,
		link: string | undefined,
	): void {
		const { document, offset } = this.#document.peek().updateAtom(
			matches,
			atom => ({
				data: { ...(atom.data as Extract<RichTextAtom, { type: "image" | "video" }>), dims, link },
				image,
			}),
			this.#symbols,
		);
		this.#commitEdit(document, offset(this.#cursor()), "history");
		this.relinkImages();
	}

	#drop(placeholder: DraftImage): void {
		const before = this.#document.peek();
		for (let i = before.atoms.length - 1; i >= 0; i--) {
			const atom = before.atoms[i]!;
			if (atom.image !== placeholder) continue;
			const to = atom.to + (this.#text()[atom.to] === " " ? 1 : 0);
			const cursor = this.#cursor();
			this.#change(atom.from, to, "", cursor - Math.max(0, Math.min(cursor, to) - atom.from), "history");
		}
		// Keep indices of any later images stable; unreferenced slots are compacted on submission.
		if (this.pendingImages.at(-1) === placeholder) {
			this.pendingImages.pop();
			this.pendingImageLinks.pop();
			this.#linksRevision.set(this.#linksRevision.peek() + 1);
		}
	}

	/** Whether the draft has an attachment still loading, or a paste still preparing its parts ({@link reserveAttachments}). */
	#hasPendingLoad(): boolean {
		return (
			this.#reservations > 0 ||
			this.#document
				.peek()
				.atoms.some(
					atom => (atom.image && this.#loads.has(atom.image)) || (atom.audio && this.#loads.has(atom.audio)),
				)
		);
	}

	/** An attachment stopped loading: once none of the draft's loads, the work held for them runs. */
	#settled(): void {
		this.#loadsRevision.set(this.#loadsRevision.peek() + 1);
		if (!this.#hasPendingLoad()) this.#releaseHeld(true);
	}

	/** End the wait for the draft's attachments: the held work runs (`run`) or is dropped (a new draft). */
	#releaseHeld(run: boolean): void {
		const held = this.#afterLoads.splice(0);
		if (run) for (const work of held) work();
		this.#attached?.resolve();
		this.#attached = undefined;
	}

	/**
	 * Hold submissions for a paste that has not placed its parts yet, as for a loading chip, until
	 * the returned release runs (once). Covers the Send action, which no input hold sees.
	 */
	reserveAttachments(): () => void {
		this.#reservations++;
		let reserved = true;
		return () => {
			if (!reserved) return;
			reserved = false;
			this.#reservations--;
			this.#settled();
		};
	}

	/**
	 * Hold `run` (a submission) until the draft's attachments still loading are in or gone. False
	 * when none loads: the caller goes ahead now. A new draft drops what is held.
	 */
	afterAttachments(run: () => void): boolean {
		if (!this.#hasPendingLoad()) return false;
		this.#afterLoads.push(run);
		return true;
	}

	/** Whether work waits for the draft's attachments ({@link afterAttachments}): input typed meanwhile comes after it. */
	waitingForAttachments(): boolean {
		return this.#afterLoads.length > 0;
	}

	/** Settles once no work waits for the draft's attachments: at once when none does. */
	whenAttached(): Promise<void> {
		if (this.#afterLoads.length === 0) return Promise.resolve();
		this.#attached ??= Promise.withResolvers<void>();
		return this.#attached.promise;
	}

	/**
	 * How far along chip `atom`'s attachment is while it loads ({@link beginAttachment}): 0–1, `null`
	 * while unknown (reactive). Undefined once it is in.
	 */
	attachmentProgress(atom: PositionedAtom): number | null | undefined {
		this.#loadsRevision();
		const key = atom.image ?? atom.audio;
		const progress = key && this.#loads.get(key);
		return progress ? (progress() ?? null) : undefined;
	}

	/** Transient routing/provider projection; never use for UI display or prompt history. */
	expandedText(): string {
		return richTextToLlmText(this.richText());
	}

	/** Read a legacy text-only draft from a dialog or older session. */
	setDraft(text: string, images: readonly DraftImage[] = []): void {
		this.setRichText(
			legacyTextToRichText(text, {
				imageCount: images.length,
				mentionHost: this.#typedRichText?.mentionHost,
				skillPath: this.#typedRichText?.resolveSkill,
			}),
			images,
		);
		this.#atomizeTyped(true);
	}

	/** Collapse complete typed references without reinterpreting the displayed labels of existing atoms. */
	#atomizeTyped(complete = false): void {
		const options = this.#typedRichText;
		if (!options) return;
		const before = this.#document.peek();
		const { document, cursor } = this.#collapseTyped(
			before,
			this.#cursor(),
			options,
			0,
			before.text.length,
			complete,
		);
		if (document !== before) {
			if (this.#typingAt === this.#cursor()) this.#typingAt = cursor;
			this.#commitEdit(document, cursor, "history");
		}
	}

	#collapseTyped(
		before: AtomDocument,
		cursor: number,
		options: ParseTypedRichTextOptions,
		start: number,
		end: number,
		complete: boolean,
	): { document: AtomDocument; cursor: number } {
		if (start === end) return { document: before, cursor };
		const text = before.text;
		let syntax = text;
		if (before.atoms.length) {
			// Keep UTF-16 offsets while keeping labels out of the token grammar.
			syntax = "";
			let at = 0;
			for (const { from, to } of before.atoms) {
				syntax += text.slice(at, from) + "\ufffc".repeat(to - from);
				at = to;
			}
			syntax += text.slice(at);
		}
		let document = before;
		let move = 0;
		let existing = 0;
		for (const { from, to, matchEnd, atom } of typedRichTextRanges(syntax, options)) {
			if (from < start || to > end || (!complete && matchEnd === before.text.length)) continue;
			while (before.atoms[existing] && before.atoms[existing]!.to <= from) existing++;
			const position = before.atoms[existing];
			if (position && position.from < to) continue;
			const insert = document.insertRichText(from + move, to + move, atom, this.#symbols);
			const delta = insert.document.text.length - document.text.length;
			if (cursor >= to + move) cursor += delta;
			else if (cursor > from + move) cursor = insert.cursor;
			document = insert.document;
			move += delta;
		}
		return { document, cursor };
	}

	/** Insert `text` literally at the caret (no paste collapse). */
	insertText(text: string): void {
		this.#closeCompletion();
		this.#insert(text);
	}

	/** Move the caret to UTF-16 offset `offset` (clamped). */
	setCursor(offset: number): void {
		this.#closeCompletion();
		this.#typingAt = -1;
		this.#cursor.set(this.#clampCaret(offset, this.#cursor()));
	}

	/** Caret `next` (moving from `prev`) out of chips and the hidden sigil. */
	#clampCaret(next: number, prev: number): number {
		return Math.max(this.#hiddenSigil(), this.#document.peek().clampCursor(next, prev));
	}

	/**
	 * Natively, where the shell or `/btw` sigil the mode chip stands in for ends (0 without one):
	 * the field hides it, so the caret stays after it and deleting into it deletes all of it.
	 */
	#hiddenSigil(): number {
		return nativeRendering() && this.#state.peek().shell ? sigilEnd(this.#document.peek().text) : 0;
	}

	/** The completion source dialog fields share for their `@` paths. */
	autocomplete(): AutocompleteProvider | undefined {
		return this.#autocomplete;
	}

	/** The completion source (extensions stack theirs through the app); `undefined` turns completion off. */
	setAutocomplete(provider: AutocompleteProvider | undefined): void {
		this.#autocomplete = provider;
		this.#closeCompletion();
		// The startup composer can already contain a token when the live providers arrive.
		if (provider && this.#text() && (!this.#vim || this.#vim.mode() === "insert")) this.#afterEdit("", false);
	}

	/** Warm the current completion provider without reopening the command or mention picker. */
	warmAutocomplete(): void {
		this.#autocomplete?.warmMentions?.();
	}

	/**
	 * Handle native composer actions besides Send (`interrupt`, `thinking.cycle`, `thinking.set`
	 * with its value, `focus:<agentId>`, `dictation.toggle`); first handler returning true wins.
	 */
	addActionHandler(handler: ComposerActionHandler): () => void {
		this.#actionHandlers.push(handler);
		return () => {
			const at = this.#actionHandlers.indexOf(handler);
			if (at !== -1) this.#actionHandlers.splice(at, 1);
		};
	}

	/** Who a leading agent mention addresses (the app's fleet); unset: drafts address nobody. */
	readonly #addressee = signal<((id: string) => Addressee | undefined) | undefined>(undefined);

	/** Who the composer sends this draft to (`omp.composer.to`), with activity for a single recipient. */
	readonly address: Accessor<(DraftAddress & Addressee) | undefined> = computed(() => {
		const { text, atoms } = this.#document();
		const address = draftAddress(text, atoms);
		if (!address) return undefined;
		if (address.ids.length > 1) return { ...address, doing: "" };
		const who = this.#addressee()?.(address.ids[0]!);
		return who ? { ...address, ...who } : undefined;
	});

	/** Address one draft to the Steer recipients, keeping its structured message. */
	addressTo(ids: readonly string[]): void {
		const document = this.#document.peek();
		const { text, atoms } = document;
		const body = draftAddress(text, atoms)?.bodyFrom ?? text.length - text.trimStart().length;
		const prefix = addressPrefix(ids, id => this.#typedRichText?.mentionHost?.localAgentLabel?.(id));
		const next = document.insertRichText(0, body, prefix, this.#symbols);
		this.#commitEdit(next.document, next.document.text.length, "edit");
	}

	/** How the app resolves a draft's addressee (reactive: the address part follows its state). */
	setAddressee(resolve: ((id: string) => Addressee | undefined) | undefined): void {
		this.#addressee.set(resolve);
	}

	/** Drop the draft's address (Esc, the part's clear button), keeping the message; false when it had none. */
	clearAddress(): boolean {
		const address = untrack(this.address);
		if (!address) return false;
		const cursor = this.#cursor();
		this.#change(0, address.bodyFrom, "", Math.max(0, cursor - address.bodyFrom), "edit");
		return true;
	}

	readonly #passthrough = signal(false);
	readonly #maxLines = signal<number | undefined>(undefined);
	readonly #autocompleteMaxVisible = signal(10);

	/** Turn the Vim layer on or off (`tui.vimMode`); turning it on starts in the start mode. */
	setVim(on: boolean): void {
		if (this.#vimOn.peek() === on) return;
		// The first key of Vim's opening Insert session is an undo step of its own.
		this.#typingAt = -1;
		if (on) this.#vimLayer.begin();
		this.#vimOn.set(on);
	}

	/** The mode each prompt starts in under Vim (`tui.vimStartMode`): on enabling Vim and after each submit. */
	setVimStartMode(mode: "insert" | "normal"): void {
		if (this.#vimStartMode === mode) return;
		this.#vimStartMode = mode;
		// A prompt not yet begun (startup, a fresh draft) starts over in the new mode.
		if (this.#document.peek().text === "") this.#vim?.begin();
	}

	/** The half-typed Vim command (`2d`, `"a`), empty when none or without Vim (reactive). */
	vimPendingText(): string {
		return this.#vim?.pendingText() ?? "";
	}

	/** Lines the Vim Visual selection spans; 0 outside Visual modes (reactive). */
	vimSelectedLines(): number {
		return this.#vim?.selectedLines() ?? 0;
	}

	/** `:` on an empty prompt: type `/` as the field would, so the command menu opens. */
	#typeCommandSlash(): void {
		this.#change(0, 0, "/", 1, "type");
		this.#afterEdit("/", false);
	}

	/**
	 * Vim's `k`/`j` past the first or last line: `count` prompts older or newer, as zsh's vi mode. An
	 * older prompt opens on its last line and a newer one on its first, so further `k`/`j` walk
	 * through it; stepping newer past the newest brings back the draft the first `k` left, with its
	 * attachments and undo history. `k` off the draft's top first offers the keys to what waits above
	 * ({@link onUpFromTop}). An edit to a recalled prompt is kept for when the steps come back to it.
	 */
	#vimHistoryStep(older: boolean, count: number): void {
		const browse = this.#vimBrowse;
		if (browse === null && older && this.#historyIndex === -1 && this.onUpFromTop?.()) return;
		if (browse !== null) {
			if (browse.document !== this.#document.peek()) this.#vimEdits.set(browse.at, this.#draftState());
			this.#historyIndex = browse.at;
		} else if (this.#historyIndex === -1 && !older) return;
		const from = this.#historyIndex;
		const to = older ? Math.min(from + count, this.#entries.length - 1) : Math.max(from - count, -1);
		if (to === from) return;
		this.#recall(to, older ? "up" : "down");
		if (to === -1) this.#vimBrowse = null;
		else {
			const edited = this.#vimEdits.get(to);
			if (edited) this.#restoreState(edited, edited.document.text.length);
			this.#vimBrowse = { at: to, document: this.#document.peek() };
		}
		const text = this.#text();
		const lineAt = older ? text.lastIndexOf("\n") + 1 : 0;
		const lineEnd = older ? text.length : text.indexOf("\n") === -1 ? text.length : text.indexOf("\n");
		const indent = /^[ \t]*/.exec(text.slice(lineAt, lineEnd))?.[0].length ?? 0;
		this.setCursor(lineAt + indent);
	}

	/** Items the completion popup lists before it scrolls. */
	setAutocompleteMaxVisible(rows: number): void {
		this.#autocompleteMaxVisible.set(rows);
	}

	/** Rows the field grows to before it scrolls (`undefined`: unbounded). */
	setMaxLines(rows: number | undefined): void {
		this.#maxLines.set(rows);
	}

	/**
	 * While a `!` command's PTY owns the keyboard: a native field forwards printable keys as key
	 * events (mode `PTY`) instead of editing the draft, so the app can write them to the PTY.
	 */
	setKeyPassthrough(on: boolean): void {
		this.#passthrough.set(on);
	}

	/** The hint an empty draft shows in the terminal (`undefined`: none). */
	setPlaceholder(placeholder: TspText | undefined): void {
		this.#placeholder.set(placeholder);
	}

	/** Show `notice` in an empty draft's hint place, a prediction's included, until cleared with `undefined`. */
	setNotice(notice: TspText | undefined): void {
		this.#notice.set(notice);
	}

	/** What Tern shows in an empty draft (`undefined`: the default question). */
	setNativePlaceholder(placeholder: TspText | undefined): void {
		this.#nativePlaceholder.set(placeholder);
	}

	/** The prediction source (`undefined`: none). */
	setPredictions(predictions: ComposerPredictions | undefined): void {
		this.#predictions.set(predictions);
	}

	/** A selection can end at the caret too, but inserting a suffix would replace it. */
	#hasSelection(): boolean {
		const range = this.field.fieldSelection!.range(this.#cursor()) ?? this.#vim?.selection();
		return !!range && range.from < range.to;
	}

	/** The prediction shown as ghost text: its index and the part not yet typed. */
	readonly #shownPrediction = computed((): { index: number; suffix: string } | undefined => {
		const choices = this.#predictions()?.choices();
		if (!choices?.length || this.#completion() !== null || this.#hasSelection()) return undefined;
		const typed = this.#text();
		if (typed.includes("\n") || this.#cursor() !== typed.length) return undefined;
		if (choices.length > 1 && typed === this.#insertedPrediction && choices.includes(typed)) return undefined;
		const index = choices.findIndex(choice => typed.length < choice.length && choice.startsWith(typed));
		return index < 0 ? undefined : { index, suffix: choices[index]!.slice(typed.length) };
	});

	/** Whether Tab has nothing to accept here: an empty draft, no completion open and no prediction shown (reactive). */
	tabIdle(): boolean {
		return this.#text() === "" && this.#completion() === null && this.#shownPrediction() === undefined;
	}

	/** Insert the rest of the shown prediction (never submits). */
	#acceptPrediction(shown = this.#shownPrediction()): boolean {
		if (!shown) return false;
		this.#insert(shown.suffix);
		this.#insertedPrediction = this.#text();
		this.#predictions.peek()?.accepted(shown.index);
		return true;
	}

	/** Over a draft equal to one of two or more predictions: list them all, that one selected. */
	#listPredictions(): boolean {
		const choices = this.#predictions.peek()?.choices();
		const typed = this.#text();
		if (!choices || choices.length < 2 || typed.includes("\n") || this.#cursor() !== typed.length) return false;
		const index = choices.indexOf(typed);
		if (index < 0) return false;
		this.#closeCompletion();
		this.#predictionPopup = true;
		this.#completion.set({ items: choices.map(value => ({ value, label: value })), prefix: "", selected: index });
		return true;
	}

	/** The prose word-completion engine (`spelling.autocomplete`); `undefined`: none. */
	setWordCompletion(source: ComposerWordCompletion | undefined): void {
		this.#words.set(source);
	}

	/** The word completion shown as ghost text at the end of the caret's line (never over a prediction). */
	readonly #shownWord = computed((): string | undefined => {
		const source = this.#words();
		if (!source || this.#completion() !== null || this.#shownPrediction() || this.#hasSelection()) return undefined;
		source.revision();
		const at = this.#wordQuery();
		if (!at) return undefined;
		return untrack(() => source.getWordCompletion(at.lines, at.line, at.col)) ?? undefined;
	});

	/** The draft as lines and the caret's line/column, when the caret ends its line. */
	#wordQuery(): { lines: string[]; line: number; col: number } | undefined {
		const text = this.#text();
		const cursor = this.#cursor();
		const end = text.indexOf("\n", cursor);
		if (end !== -1 && end !== cursor) return undefined;
		if (end === -1 && cursor !== text.length) return undefined;
		const before = text.slice(0, cursor).split("\n");
		return { lines: text.split("\n"), line: before.length - 1, col: before.at(-1)!.length };
	}

	/** Insert the shown word completion; Tab adds a space after it. */
	#acceptWord(space: boolean): boolean {
		const word = this.#shownWord();
		const at = word && this.#wordQuery();
		if (!word || !at) return false;
		this.#words.peek()?.wordCompletionFeedback(at.lines, at.line, at.col, word, true);
		this.#insert(space ? `${word} ` : word);
		if (space) this.#provisionalSpace = { revision: this.#revision, at: this.#cursor() };
		return true;
	}

	/**
	 * Settle the provisional space of a Tab word accept against `typed`, typed at `from`: the start
	 * of the range it replaces (`from - 1` takes the space's place, see {@link SPACE_ABSORBERS}), or
	 * `undefined` to drop a typed space (the provisional one stands for it). Anything else keeps it.
	 */
	#settleSpace(typed: string, from: number): number | undefined {
		const space = this.#provisionalSpace;
		this.#provisionalSpace = undefined;
		if (space?.revision !== this.#revision || space.at !== from) return from;
		if (typed === " ") return undefined;
		return SPACE_ABSORBERS.test(typed) ? from - 1 : from;
	}

	/**
	 * The dim ghost at the end of the caret's line, first that applies: the selected completion's
	 * hint; the shown prediction; over a draft equal to one of several predictions, how many more
	 * Tab lists; the provider's argument hint; the word completion.
	 */
	readonly #ghost = computed((): string | undefined => {
		const at = this.#wordQuery();
		if (!at) return undefined;
		const open = this.#completion();
		if (open) return this.#predictionPopup || this.#replacing ? undefined : open.items[open.selected]?.hint;
		const prediction = this.#shownPrediction();
		if (prediction) return prediction.suffix;
		const choices = this.#predictions()?.choices();
		const typed = this.#text();
		if (choices && choices.length > 1 && !this.#hasSelection() && !typed.includes("\n") && choices.includes(typed)) {
			const tab = actionKey("tui.input.tab");
			if (tab) return ` ${tab} ${choices.length - 1} more`;
		}
		const provider = this.#autocomplete;
		const hint = provider?.getInlineHint && untrack(() => provider.getInlineHint!(at.lines, at.line, at.col));
		return hint || this.#shownWord();
	});

	/** Whether Escape is Vim's (leave Insert/Visual mode, cancel a half-typed command) rather than the app's. */
	vimConsumesEscape(): boolean {
		return this.#vim?.consumesEscape() ?? false;
	}

	/**
	 * Push-to-talk on a held key: `keys` (KeyEvent ids) recognized as held start `handler`, by their
	 * auto-repeat cadence or, where the terminal reports holds (Tern), by its `hold` events;
	 * `undefined` turns it off.
	 */
	setSpaceHold(keys: readonly string[], handler: SpaceHoldHandler | undefined): void {
		this.#spaceHold.peek()?.dispose();
		if (!handler) {
			this.#spaceHold.set(undefined);
			return;
		}
		const hold = new SpaceHoldGesture(
			count => this.deleteBeforeCursor(count),
			() => !this.#jump && !this.completing() && (this.vimMode() === null || this.vimMode() === "insert"),
		);
		hold.keys = keys;
		hold.handler = handler;
		this.#spaceHold.set(hold);
	}

	/** A terminal-reported hold of `key` starts: take back what its press typed, if nothing changed since. */
	#untypeHeld(key: string): void {
		const typed = this.#holdTyped;
		this.#holdTyped = undefined;
		if (typed?.key === key && typed.revision === this.#revision && typed.cursor === this.#cursor())
			this.deleteBeforeCursor(typed.length);
	}

	// ─── Dictation target ───────────────────────────────────────────────────

	readonly #volatile = signal<{ from: number; text: string } | undefined>(undefined);
	readonly #caretGlyph = signal<string | undefined>(undefined);

	/** Show not-yet-final dictated `text` at the caret (replacing the previous volatile text). */
	setVolatileText(text: string): void {
		const current = this.#volatile.peek();
		const from = current?.from ?? this.#cursor();
		const to = current ? current.from + current.text.length : from;
		this.#change(from, to, text, from + text.length, "history");
		this.#volatile.set({ from, text });
	}

	/** Drop the volatile text. */
	clearVolatileText(): void {
		const current = this.#volatile.peek();
		if (!current) return;
		this.#change(current.from, current.from + current.text.length, "", current.from, "history");
		this.#volatile.set(undefined);
	}

	/** Replace the volatile text with final `text` (one undo step). */
	commitVolatileText(text: string): void {
		const current = this.#volatile.peek();
		const from = current?.from ?? this.#cursor();
		if (current) this.#change(from, from + current.text.length, "", from, "history");
		this.#volatile.set(undefined);
		this.#change(from, from, text, from + text.length, "edit");
	}

	/** Delete `count` UTF-16 units before the caret. */
	deleteBeforeCursor(count: number): void {
		const at = this.#cursor();
		const from = Math.max(0, at - count);
		if (from < at) this.#change(from, at, "", from, "edit");
	}

	/** Draw `glyph` in place of the caret (push-to-talk's mic); `undefined` restores the caret. */
	setCaretGlyph(glyph: string | undefined): void {
		this.#caretGlyph.set(glyph);
	}

	/** The host resolvers used to recognize complete references typed into the field. */
	setRichTextParser(options: ParseTypedRichTextOptions | undefined): void {
		this.#typedRichText = options && { ...options, resolveSecret: options.resolveSecret ?? (() => undefined) };
	}

	/** The attachments the draft's chips stand for, in insertion order (token chips are not attachments). */
	chips(): readonly PositionedAttachment[] {
		return this.#document().atoms.filter(
			(atom): atom is PositionedAttachment =>
				atom.data.type === "paste" || isVisionAtom(atom.data) || isAudioAtom(atom.data),
		);
	}

	/** The id of the chip whose preview popover is open (Tern only). */
	readonly #chipPreview = signal<number | undefined>(undefined);

	/** The chip whose preview popover is open, while it is still in the draft. */
	previewedChip(): PositionedAttachment | undefined {
		const id = this.#chipPreview();
		return id === undefined ? undefined : this.chips().find(atom => atom.id === id);
	}

	/** Open the preview popover over chip `atom`, replacing any open one; close it when it is `atom`'s. */
	previewChip(atom: PositionedAtom): void {
		this.#chipPreview.set(this.#chipPreview.peek() === atom.id ? undefined : atom.id);
	}

	/** Close the chip preview popover; false when none was open. */
	closeChipPreview(): boolean {
		if (untrack(() => this.previewedChip()) === undefined) return false;
		this.#chipPreview.set(undefined);
		return true;
	}

	/** Ranges of the draft that chips cover (attachments and token chips), in text order. */
	chipRanges(): readonly PositionedAtom[] {
		return this.#document().atoms;
	}

	/**
	 * Rows the terminal's attachment band takes above the editor: one 12×4 chip card plus its
	 * borders while the draft has chips, 0 without (`paintChips` paints a fixed-height band).
	 * Memoized, so readers rerun only when a chip appears or the last one leaves, not per keystroke.
	 */
	readonly chipsBandRows = computed(() => (this.chips().length > 0 ? CHIP_BAND_ROWS : 0));

	/**
	 * A paste into the field: the app's handlers first ({@link addPasteHandler}), then a large
	 * one collapses into a text chip; anything else is left for the field to type.
	 */
	#onPaste(paste: PasteEvent): boolean {
		this.#jump = undefined;
		for (const handler of this.#pasteHandlers) if (handler(paste, this)) return true;
		const text = paste.text.replace(/\r\n?/g, "\n");
		if (!collapsesPaste(text)) return false;
		this.#closeCompletion();
		this.insertTextAttachment(text);
		return true;
	}

	// ─── History ────────────────────────────────────────────────────────────

	/**
	 * Replace the recall history with `entries` (newest first) and persist every later prompt
	 * through `persist` (the prompt history store).
	 */
	setHistory(entries: readonly string[], persist?: (text: string) => void): void {
		this.#entries.length = 0;
		this.#entries.push(...entries.slice(0, HISTORY_LIMIT).map(text => ({ text })));
		this.#historyIndex = -1;
		this.#persistHistory = persist;
	}

	/**
	 * Remember a prompt for Up/Down recall (and in the history store). The text of the last
	 * submission the app received recalls as that draft, chips and attachments included.
	 */
	addToHistory(text: string, richText?: RichText): void {
		const trimmed = text.trim();
		const submitted = this.#submitted;
		if (submitted && submitted.sent.trim() === trimmed) {
			this.#submitted = undefined;
			const safe = richTextToPlainCopy(submitted.entry.state!.document.toRichText()).trim();
			if (safe) this.#persistHistory?.(safe);
			this.#remember(submitted.entry);
			return;
		}
		if (richText !== undefined) {
			const safe = richTextToPlainCopy(richText).trim();
			if (safe) this.#persistHistory?.(safe);
			const document = AtomDocument.fromRichText(richText, this.#symbols);
			if (document.text.trim()) this.#remember({ text: document.text, state: { document, images: [], links: [] } });
			return;
		}
		if (!trimmed) return;
		this.#persistHistory?.(trimmed);
		if (this.#entries[0]?.text === text && !this.#entries[0].state) return;
		this.#remember({ text });
	}

	#remember(entry: HistoryEntry): void {
		this.#entries.unshift(entry);
		if (this.#entries.length > HISTORY_LIMIT) this.#entries.pop();
	}

	#draftState(): DraftState {
		return {
			document: this.#document.peek(),
			images: this.pendingImages.slice(),
			links: this.pendingImageLinks.slice(),
		};
	}

	/**
	 * Clear the draft, keeping it (chips and attachments included) recallable with Up unless
	 * `recall` is false. A cleared draft is never written to the history store.
	 */
	clearDraft(options?: { readonly recall?: boolean }): void {
		const text = this.#text();
		if (options?.recall !== false && text.trim() !== "") this.#remember({ text, state: this.#draftState() });
		this.#resetDraft();
	}

	/**
	 * Resolve links for attached images restored without one (a recalled or restored draft), so
	 * their chips link to the image again; `undefined` turns it off.
	 */
	setImageLinkResolver(resolver: ImageLinkResolver | undefined): void {
		this.#linkResolver = resolver;
		this.relinkImages();
	}

	/** Resolve the links {@link pendingImageLinks} lacks (see {@link setImageLinkResolver}). */
	relinkImages(): void {
		this.#linksRevision.set(this.#linksRevision.peek() + 1);
		const resolver = this.#linkResolver;
		// A loading attachment's placeholder gets its link as it lands.
		const missing = this.pendingImages.filter(
			(image, i) => this.pendingImageLinks[i] === undefined && !this.#loads.has(image),
		);
		if (!resolver || missing.length === 0) return;
		void resolver(missing).then(
			links => {
				let changed = false;
				missing.forEach((image, i) => {
					const at = this.pendingImages.indexOf(image);
					const link = links[i];
					if (at === -1 || link === undefined || this.pendingImageLinks[at] !== undefined) return;
					this.pendingImageLinks[at] = link;
					changed = true;
				});
				if (changed) this.#linksRevision.set(this.#linksRevision.peek() + 1);
			},
			() => {},
		);
	}

	/** The link of an image chip's attachment (reactive), if it has one. */
	imageLink(atom: PositionedAtom): string | undefined {
		this.#linksRevision();
		if (!isVisionAtom(atom.data)) return undefined;
		return this.pendingImageLinks[atom.data.n - 1] ?? atom.data.link;
	}

	/** The link of an audio chip's attachment (reactive), if it has one. */
	audioLink(atom: PositionedAtom): string | undefined {
		this.#linksRevision();
		if (!isAudioAtom(atom.data)) return undefined;
		return this.pendingAudioLinks[atom.data.n - 1] ?? atom.data.link;
	}

	/**
	 * Make `image`, `size` pixels, what image chip `atom` stands for (Tern's annotator handed back
	 * the annotated picture, maybe cropped or grown): it takes the old image's place among
	 * {@link pendingImages}, its link is resolved anew, and the chip keeps its label and number
	 * while its marker states the new size. An atom no longer in the draft, or whose image is no
	 * longer pending, is ignored.
	 */
	replaceImage(atom: PositionedAtom, image: DraftImage, size: PixelSize): void {
		if (!isVisionAtom(atom.data) || !atom.image || !this.#document.peek().atoms.some(a => a.id === atom.id)) return;
		const at = atom.data.n - 1;
		if (this.pendingImages[at] !== atom.image) return;
		this.pendingImages[at] = image;
		this.pendingImageLinks[at] = undefined;
		this.#updateImages(
			candidate => isVisionAtom(candidate.data) && candidate.data.n === at + 1,
			image,
			size,
			undefined,
		);
	}

	/**
	 * Replace pasted-text chip `atom`'s content with `content`, or remove the chip when `content`
	 * is empty. Ignored when `atom` is no longer in the draft.
	 */
	replacePaste(atom: PositionedAtom, content: string): void {
		if (atom.data.type !== "paste") return;
		const prev = this.#document.peek();
		const before = this.#snapshot();
		const current = prev.atoms.find(candidate => candidate.id === atom.id);
		if (!current || current.data.type !== "paste") return;
		if (content === "") {
			const to = current.to + (prev.text[current.to] === " " ? 1 : 0);
			const cursor = before.cursor;
			this.#change(current.from, to, "", cursor - Math.max(0, Math.min(cursor, to) - current.from), "edit");
			return;
		}
		if (typeof current.data.content === "string" && current.data.content === content) return;
		const { document, offset } = prev.updateAtom(
			candidate => candidate.id === atom.id,
			candidate => ({
				data: { ...(candidate.data as Extract<RichTextAtom, { type: "paste" }>), content },
			}),
			this.#symbols,
		);
		this.#commitEdit(document, offset(before.cursor), "edit", before);
	}

	#restoreState(state: DraftState, cursor: number): void {
		this.pendingImages.splice(0, this.pendingImages.length, ...state.images);
		this.pendingImageLinks.splice(0, this.pendingImageLinks.length, ...state.links);
		const current = this.#restoreSnapshot({ document: state.document, cursor, text: state.document.text });
		this.#commitEdit(current.document, current.cursor, "history");
		this.relinkImages();
	}

	#resetDraft(): void {
		this.#jump = undefined;
		this.#history.clear();
		this.#typingAt = -1;
		this.#historyIndex = -1;
		this.#historyDraft = null;
		this.#vimBrowse = null;
		this.#vimEdits.clear();
		this.#closeCompletion();
		this.#revision++;
		this.#recalledState = false;
		this.pendingImages.length = 0;
		this.pendingImageLinks.length = 0;
		this.pendingAudios.length = 0;
		this.pendingAudioLinks.length = 0;
		this.#releaseHeld(false);
		this.#linksRevision.set(this.#linksRevision.peek() + 1);
		batch(() => {
			this.#document.set(new AtomDocument());
			this.#cursor.set(0);
			this.field.fieldSelection!.anchor = null;
		});
		// Every prompt starts in Vim's start mode.
		this.#vim?.begin();
	}

	/** Load history entry `index` (−1: the draft browsing started from). Up opens a tall entry at its top. */
	#recall(index: number, from: "up" | "down"): void {
		if (this.#historyIndex === -1) {
			this.#historyDraft = {
				cursor: this.#cursor(),
				state: this.#draftState(),
				undo: this.#history.save(),
			};
		}
		this.#historyIndex = index;
		const draft = index === -1 ? this.#historyDraft : null;
		const entry = this.#entries[index];
		const state = draft?.state ?? entry?.state;
		const text = state?.document.text ?? entry?.text ?? "";
		const tall =
			text.includes("\n") || layoutText(text, lastWrapWidth(this.field) ?? Number.MAX_SAFE_INTEGER).length > 1;
		const cursor = draft ? draft.cursor : from === "up" && tall ? 0 : text.length;
		this.#history.clear();
		this.#typingAt = -1;
		batch(() => {
			if (state) this.#restoreState(state, cursor);
			else {
				if (this.#recalledState) {
					this.pendingImages.length = 0;
					this.pendingImageLinks.length = 0;
					this.relinkImages();
				}
				this.#commitEdit(new AtomDocument(text), cursor, "history");
				this.#atomizeTyped(true);
			}
			this.#recalledState = !draft && state !== undefined;
		});
		// Back on the draft: its undo history too.
		if (draft) this.#history.restore(draft.undo);
	}

	#caretRow(): { row: number; rows: number } {
		const rows = lastLayout(this.field);
		return { row: rowOf(rows, this.#cursor()), rows: rows.length };
	}

	#historyUp(): boolean {
		// Out to what waits above (an ask) first, as Vim's `k` does.
		if (this.#historyIndex === -1 && this.#caretRow().row === 0 && this.onUpFromTop?.()) return true;
		if (this.#historyIndex === -1 && this.#text() !== "") return false;
		if (this.#historyIndex > -1 && this.#caretRow().row !== 0) return false;
		if (this.#historyIndex + 1 < this.#entries.length) this.#recall(this.#historyIndex + 1, "up");
		return true;
	}

	#previewChoices(): readonly string[] | undefined {
		if (this.#text() || this.#faint() || this.#notice() || !this.#shownPrediction()) return;
		const choices = this.#predictions()?.choices();
		if (choices && choices.length > 1) return choices;
	}

	/** The draft is empty, so each alternative is a complete suffix for the normal ghost insertion path. */
	#browsePredictions(): boolean {
		const choices = this.#previewChoices();
		const shown = this.#shownPrediction();
		if (!choices || !shown) return false;
		this.#closeCompletion();
		this.#completion.set({
			items: choices.map(value => ({ value })),
			prefix: "",
			selected: shown.index,
			acceptPreview: index => this.#acceptPrediction({ ...shown, index, suffix: choices[index]! }),
		});
		return true;
	}

	#historyDown(): boolean {
		if (this.#historyIndex === -1) return this.#browsePredictions();
		const at = this.#caretRow();
		if (at.row !== at.rows - 1) return false;
		this.#recall(this.#historyIndex - 1, "down");
		return true;
	}

	// ─── Completion ─────────────────────────────────────────────────────────

	#closeCompletion(): void {
		this.#predictionPopup = false;
		this.#replacing = undefined;
		this.#completionRequest?.abort();
		this.#completionRequest = undefined;
		this.#forceFiles = false;
		this.#filesAt = undefined;
		this.#predictionOverflow.max = 0;
		if (this.#completion() !== null) this.#completion.set(null);
	}

	/** Close a list whose predictions are gone. Keys already on their way to it must not act on the draft instead. */
	#retirePicker(): void {
		this.#closeCompletion();
		this.#pickerKeysUntil = Date.now() + RETIRED_PICKER_MS;
	}

	/** Whether `key` was meant for a list that just retired. Any other key shows the user moved on. */
	#takesRetiredKey(key: KeyEvent): boolean {
		if (this.#pickerKeysUntil === 0) return false;
		const bindings = getKeybindings();
		if (
			!this.completing() &&
			Date.now() < this.#pickerKeysUntil &&
			(key.raw === "\n" || PICKER_KEYS.some(action => bindings.matches(key, action)))
		)
			return true;
		this.#pickerKeysUntil = 0;
		return false;
	}

	/** Ask the provider about the token before the caret; a request the text moved past is dropped. */
	async #complete(explicitTab = false, at = this.#position(), force = false): Promise<void> {
		const provider = this.#autocomplete;
		if (!provider) return;
		const { lines, line, col, before } = at;
		const revision = this.#revision;
		const cursor = this.#cursor();
		this.#completionRequest?.abort();
		const controller = new AbortController();
		this.#completionRequest = controller;
		const { signal } = controller;
		const current = () =>
			this.#completionRequest === controller &&
			!signal.aborted &&
			revision === this.#revision &&
			cursor === this.#cursor();
		// Providers read the flattened draft, where a chip is only its label: a token reaching into
		// one (the `#1` of `📷 #1`) is the chip's text, not the user's, and could never be replaced.
		const inChip = (prefix: string) => this.#document.peek().overlapsAtom(cursor - prefix.length, cursor);
		const show = (result: AutocompleteSuggestions | null) => {
			if (!current()) return;
			if (!result?.items.length || inChip(result.prefix)) {
				this.#completion.set(null);
				return;
			}
			const open = this.#completion.peek();
			const selected = open?.prefix === result.prefix ? open.items[open.selected]?.value : undefined;
			const kept = selected === undefined ? -1 : result.items.findIndex(item => item.value === selected);
			this.#completion.set({
				items: result.items,
				prefix: result.prefix,
				selected: Math.max(0, kept),
				chosen: kept >= 0 && open?.chosen,
				revision,
			});
		};

		const showMention = (snapshot: UnifiedMentionSnapshot | null, isFinal: boolean) => {
			if (!current()) return;
			if (!snapshot || inChip(snapshot.prefix)) {
				this.#completion.set(null);
				return;
			}
			// A scope that lists nothing stays open while nothing is typed: Tab walks on from it. Drawn
			// natively every mention stays open: its bar is where the query is typed, so it must not
			// come and go with the matches.
			if (snapshot.items.length === 0 && !isScopeEntry(snapshot.mention) && !nativeRendering()) {
				if (isFinal && !snapshot.mention.loading) this.#completion.set(null);
				return;
			}
			const open = this.#completion.peek();
			const sameQuery = open?.mention?.prefix === snapshot.prefix;
			const selectedValue = sameQuery ? open.items[open.selected]?.value : undefined;
			const kept = selectedValue === undefined ? -1 : snapshot.items.findIndex(item => item.value === selectedValue);
			// Anti-thrash focus stability: once the user navigated or >120ms elapsed since the query
			// opened, late async updates never yank the highlight away from the current item.
			const lockFocus =
				sameQuery && (Boolean(open.chosen) || (open.openedAt !== undefined && Date.now() - open.openedAt > 120));
			// Natively the bar completes the query with the highlighted row: a refresh leaves the highlight on the
			// first row until the user moves it, so the bar never shows a row the refresh pushed down.
			const nextSelected = nativeRendering()
				? kept >= 0 && open?.chosen
					? kept
					: 0
				: kept >= 0 && (lockFocus || kept === 0)
					? kept
					: Math.max(0, kept >= 0 && sameQuery ? kept : 0);
			// Model discovery can change a row's levels: drop a stepped one the row no longer offers.
			const stepped = sameQuery && kept === nextSelected ? open.effortOverride : undefined;
			const preservedEffort =
				stepped === undefined ||
				stepped === AUTO_THINKING ||
				snapshot.items[nextSelected]?.modelEffort?.supported.includes(stepped)
					? stepped
					: undefined;
			// Skip redundant reactive updates when the visible palette snapshot is unchanged.
			if (
				open?.mention &&
				open.prefix === snapshot.prefix &&
				open.selected === nextSelected &&
				open.effortOverride === preservedEffort &&
				open.mention.loading === snapshot.mention.loading &&
				open.mention.scope === snapshot.mention.scope &&
				open.mention.scopes.every((scope, i) => scope.count === snapshot.mention.scopes[i]?.count) &&
				open.items.length === snapshot.items.length &&
				open.items.every((prev, i) => {
					const next = snapshot.items[i];
					return (
						prev.value === next?.value &&
						isMentionItem(prev) &&
						Bun.deepEquals(prev.modelEffort?.supported, next.modelEffort?.supported)
					);
				})
			) {
				return;
			}
			this.#completion.set({
				items: snapshot.items,
				prefix: snapshot.prefix,
				selected: nextSelected,
				chosen: kept >= 0 && sameQuery ? open.chosen : false,
				revision,
				mention: snapshot.mention,
				mentionStart: cursor - snapshot.prefix.length,
				effortOverride: preservedEffort,
				openedAt: sameQuery && open.openedAt !== undefined ? open.openedAt : Date.now(),
			});
		};

		try {
			const commandName = inSubmittedSlashContext(before, lines, line) && !before.trimStart().includes(" ");
			// A second Tab on an @ token with no selectable row must be able to start
			// the immediate directory listing even if a slow fuzzy walk is still running.
			const regular =
				!force &&
				(!explicitTab ||
					((commandName || extractAtFilePrefix(before) === null) && inCompletionContext(before, lines, line)));
			this.#forceFiles = !regular;
			if (regular && before.includes("/")) {
				const result = commandName
					? provider.trySyncSlashCompletion?.(before)
					: provider.trySyncMidPromptSlashCompletion?.(lines, line, col);
				if (result) {
					show(result);
					return;
				}
			}

			// Unified `@`, `^`, and `#<N>` mention palette: Tier 0 sync frame + streaming async refinement.
			// An `@` pinned to Files keeps listing files while it is the token at the caret.
			const atPrefix = extractAtFilePrefix(before);
			const pinned = atPrefix !== null && cursor - atPrefix.length === this.#filesAt;
			if (!pinned) this.#filesAt = undefined;
			const lock = pinned ? "files" : undefined;
			if (regular && provider.trySyncMentionCompletion) {
				const syncResult = provider.trySyncMentionCompletion(lines, line, col, lock);
				if (syncResult) {
					// The sync frame carries the last hits that still match (the engine's continuity), so
					// it is shown at once: the rows narrow as you type until the async pass refines them.
					showMention(syncResult, !syncResult.hasAsyncPending || !provider.getMentionSuggestions);
					if (!syncResult.hasAsyncPending || !provider.getMentionSuggestions) return;
					const final = await provider.getMentionSuggestions(
						lines,
						line,
						col,
						signal,
						partial => showMention(partial, false),
						lock,
					);
					if (!current()) return;
					showMention(final, true);
					return;
				}
			}

			if (regular && MODEL_MENTION_CONTEXT_RE.test(before) && provider.trySyncModelMentionCompletion) {
				const mention = provider.trySyncModelMentionCompletion(lines, line, col);
				if (mention.kind !== "unhandled") {
					show(mention.kind === "matched" ? mention.suggestions : null);
					if (mention.pending) {
						await untilAborted(signal, mention.pending);
						if (!current()) return;
						const settled = provider.trySyncModelMentionCompletion(lines, line, col);
						show(settled.kind === "matched" ? settled.suggestions : null);
					}
					return;
				}
			}

			// Coalesce an input batch before starting I/O. A subsequent batch cancels the
			// running lookup; even providers that ignore abort cannot publish old rows.
			await Promise.resolve();
			if (!current()) return;
			const suggest = () =>
				provider.getSuggestions(lines, line, col, signal, partial => {
					if (partial.items.length) show(partial);
				});
			if (regular) {
				const result = await suggest();
				if (!current()) return;
				if (result?.items.length || !explicitTab || commandName || !provider.getForceFileSuggestions) {
					show(result);
					return;
				}
			}
			if (provider.shouldTriggerFileCompletion?.(lines, line, col) === false) {
				show(null);
				return;
			}
			this.#forceFiles = true;
			const files = provider.getForceFileSuggestions
				? await provider.getForceFileSuggestions(lines, line, col, signal)
				: await suggest();
			show(files);
		} catch (error) {
			if (current()) {
				logger.debug("Autocomplete provider failed", { error: String(error) });
				show(null);
			}
		} finally {
			if (this.#completionRequest === controller) {
				this.#completionRequest = undefined;
				if (!this.#completion.peek()) this.#forceFiles = false;
			}
		}
	}

	#applyCompletionResult(result: AutocompleteResult, start: number, pickedSecret?: SecretAtom): boolean {
		const before = this.#document.peek();
		const text = result.lines.join("\n");
		let cursor = result.cursorCol;
		for (let i = 0; i < result.cursorLine; i++) cursor += (result.lines[i]?.length ?? 0) + 1;
		const previousCursor = this.#cursor();
		const { from, to, insert } = projectionEdit(before.text, text, previousCursor, cursor, start);
		// Completing a textual token must not replace any existing atom, even if an old
		// provider's full-text result or a chip-looking prefix reaches into its range.
		if (before.overlapsAtom(from, to)) return false;
		const edited = text === before.text ? { document: before, cursor } : before.applyEdit(from, to, insert, cursor);
		const parse = this.#typedRichText;
		const options: ParseTypedRichTextOptions = {
			...parse,
			resolveSecret: id => (pickedSecret?.id === id ? pickedSecret : parse?.resolveSecret?.(id)),
		};
		const collapsed = this.#collapseTyped(
			edited.document,
			edited.cursor,
			options,
			Math.min(start, from),
			Math.max(cursor, from + insert.length),
			true,
		);
		this.#commitEdit(collapsed.document, collapsed.cursor, "edit");
		result.onApplied?.();
		return true;
	}

	/** Only Enter submits the draft; accepting an inline subcommand runs just the chosen row. */
	#accept(open: Completion, via: "enter" | "complete", index = open.selected): void {
		const item = open.items[index];
		if (this.#completion() !== open || !item) return;
		const value = item.value;
		if ((open.acceptPreview || this.#predictionPopup) && this.#predictions.peek()?.choices()?.[index] !== value) {
			this.#retirePicker();
			return;
		}
		const acceptPreview = open.acceptPreview;
		if (acceptPreview) {
			batch(() => {
				this.#closeCompletion();
				acceptPreview(index);
			});
			return;
		}
		const replacing = this.#replacing;
		if (replacing) {
			this.#closeCompletion();
			if (this.#text().slice(replacing.from, replacing.to) === replacing.original)
				this.replaceRange(replacing.from, replacing.to, value);
			return;
		}
		if (this.#predictionPopup) {
			this.#closeCompletion();
			this.#change(0, this.#text().length, value, value.length, "edit");
			this.#insertedPrediction = value;
			const rank = this.#predictions.peek()?.choices()?.indexOf(value) ?? -1;
			if (rank >= 0) this.#predictions.peek()?.accepted(rank);
			return;
		}
		const provider = this.#autocomplete;
		if (!provider) return;
		const { lines, line, col, before } = this.#position();
		const enter = via === "enter";
		const slash = inSubmittedSlashContext(before, lines, line);
		const name =
			slash &&
			open.prefix.trimStart().startsWith("/") &&
			!/\s/.test(before.trimStart()) &&
			!value.startsWith("/") &&
			!value.startsWith('"');
		const typedArg =
			slash &&
			col === lines[line]!.length &&
			open.prefix.trimEnd() !== "" &&
			value.trimEnd() === open.prefix.trimEnd() &&
			!item.hint?.replace(/\[[^\]]*]/g, "").includes("<");
		// A pending refresh can leave old rows on screen. Never apply one to different text.
		if (open.revision !== this.#revision || (enter && ((!open.chosen && item.descriptionMatch) || typedArg))) {
			this.#closeCompletion();
			if (enter && !item.inlineAction) this.submit();
			return;
		}
		if (item.inlineAction && (enter || item.inlineAction.accept === "pick")) {
			const to = this.#cursor();
			const from = to - open.prefix.length;
			this.#closeCompletion();
			if (!before.endsWith(open.prefix) || this.#document.peek().overlapsAtom(from, to)) return;
			this.#change(from, to, "", from, "edit");
			item.inlineAction.run();
			return;
		}
		const run = enter && name && value !== SKILL_NAMESPACE && this.#cursor() === this.#text().length;
		const mentionItem = open.mention !== undefined && isMentionItem(item) ? item : undefined;
		// The stepped level belongs to the highlighted row, not to another one activated directly.
		const effortOverride = index === open.selected ? open.effortOverride : undefined;
		const result =
			mentionItem && provider.applyMentionCompletion
				? provider.applyMentionCompletion(lines, line, col, mentionItem, open.prefix, effortOverride)
				: provider.applyCompletion(lines, line, col, item, open.prefix);
		this.#closeCompletion();
		const start = Math.max(this.#cursor() - col, open.mentionStart ?? this.#cursor() - open.prefix.length);
		if (!this.#applyCompletionResult(result, start, mentionItem?.secretAtom)) return;
		const isDir = Boolean(mentionItem?.isDirectory) || isDirectoryCompletionValue(value);
		const isNamespace = Boolean(mentionItem?.isNamespaceShortcut);
		if (run) this.submit();
		else if (name || item.inlineAction || isNamespace) void this.#complete();
		else if (isDir) {
			if (open.prefix.startsWith("@")) void this.#complete();
			else if (!enter) void this.#complete(true);
		}
	}

	/**
	 * Put the mention at the caret in `scope` (none: unscoped), keeping what is typed after it: its
	 * token is rewritten in one undo step, and Files, which has no token, pins the `@`. False when
	 * `open` no longer describes the draft.
	 */
	#setMentionScope(open: Completion, scope: MentionScopeId | undefined): boolean {
		const palette = open.mention;
		const cursor = this.#cursor();
		const from = cursor - open.prefix.length;
		if (!palette || open.revision !== this.#revision || this.#text().slice(Math.max(0, from), cursor) !== open.prefix)
			return false;
		const token = mentionScopeToken(scope, palette.typed);
		if (token !== open.prefix) this.#change(from, cursor, token, from + token.length, "edit");
		this.#filesAt = scope === "files" ? from : undefined;
		void this.#complete();
		return true;
	}

	/**
	 * What is typed for the open mention (right after the trigger character up to the caret), read
	 * from the draft as it is now (reactive) so the picker's search follows a keystroke without
	 * waiting for its completion. The snapshot's while the draft from the mention's start to the
	 * caret is no longer one token: the popup is closing then.
	 */
	#mentionQuery(open: Completion, palette: MentionPaletteView): string {
		const cursor = this.#cursor();
		const start = open.mentionStart ?? cursor - open.prefix.length;
		const shown = mentionTypedPart(palette.trigger, palette.prefix);
		const draft = this.#text().slice(start, Math.max(start, cursor));
		const live = mentionTypedPart(palette.trigger, draft);
		const body = draft.slice(live.from);
		// A quoted path (`@"my file`) is one token with its blanks.
		const oneToken = body.startsWith('"') || !/\s/.test(body);
		return oneToken && draft.slice(0, live.from) === palette.prefix.slice(0, shown.from) ? live.typed : shown.typed;
	}

	/**
	 * What accepting `item` adds after the mention as typed now (`@crat` with `@crates/` → `es/`); undefined
	 * when it does not extend it (a fuzzy match, a model for `@opus`).
	 */
	#mentionCompletion(open: Completion, item: MentionItem | undefined): string | undefined {
		if (!item) return undefined;
		const cursor = this.#cursor();
		const start = open.mentionStart ?? cursor - open.prefix.length;
		const typed = this.#text().slice(start, Math.max(start, cursor)).toLowerCase();
		const insert = mentionInsertText(item, open.effortOverride);
		return insert.length > typed.length && insert.slice(0, typed.length).toLowerCase() === typed
			? insert.slice(typed.length)
			: undefined;
	}

	/**
	 * Delete what is typed for the open mention in one undo step, keeping its trigger character and
	 * its scope (the token, or the Files pin). False when nothing is typed or `open` no longer
	 * describes the draft.
	 */
	#clearMentionQuery(open: Completion): boolean {
		const palette = open.mention;
		const cursor = this.#cursor();
		const from = cursor - open.prefix.length;
		if (!palette || open.revision !== this.#revision || this.#text().slice(Math.max(0, from), cursor) !== open.prefix)
			return false;
		const typed = this.#mentionQuery(open, palette);
		if (typed === "") return false;
		const pinned = this.#filesAt === from;
		this.#change(cursor - typed.length, cursor, "", cursor - typed.length, "edit");
		this.#filesAt = pinned ? from : undefined;
		void this.#complete();
		return true;
	}

	/** Tab (`step` 1) or Shift+Tab (-1) on a mention with nothing typed: the next scope, around the ends. */
	#cycleMentionScope(open: Completion, step: 1 | -1): boolean {
		const palette = open.mention;
		if (!palette || !isScopeEntry(palette)) return false;
		const count = palette.scopes.length;
		const at = palette.scopes.findIndex(scope => scope.id === palette.scope);
		// From no scope Tab enters the first and Shift+Tab the last.
		const next = at === -1 ? (step === 1 ? 0 : count - 1) : (at + step + count) % count;
		return this.#setMentionScope(open, palette.scopes[next]!.id);
	}

	/** After an edit from the field: open, refresh or leave the popup. */
	#afterEdit(insert: string, deleted: boolean, force = false, previous?: Completion | null): void {
		const provider = this.#autocomplete;
		if (!provider) return;
		const at = this.#position();
		if (!deleted && insert.length === 1 && provider.trySyncInlineReplace) {
			let replacement: { replaceLen: number; insert: string } | null = null;
			try {
				replacement = provider.trySyncInlineReplace(at.before);
			} catch (error) {
				logger.debug("Autocomplete inline replacement failed", { error: String(error) });
			}
			if (
				replacement &&
				Number.isInteger(replacement.replaceLen) &&
				replacement.replaceLen >= 0 &&
				replacement.replaceLen <= at.col
			) {
				const cursor = this.#cursor();
				const start = cursor - replacement.replaceLen;
				// The user's keystroke already recorded this undo step.
				this.#change(start, cursor, replacement.insert, start + replacement.insert.length, "history");
				this.#typingAt = -1;
				return;
			}
		}
		// While a legacy fuzzy walk refreshes, previously offered files that still match the extended
		// token can be picked immediately. Unified mentions handle prefix narrowing inside the engine.
		if (!deleted && previous?.prefix.startsWith("@") && !previous.mention) {
			const token = extractAtFilePrefix(at.before);
			if (token === previous.prefix + insert) {
				const query = token.toLowerCase();
				const items = previous.items.filter(item => subsequenceMatch(query, item.value.toLowerCase()));
				if (items.length) this.#completion.set({ items, prefix: token, selected: 0, revision: this.#revision });
			}
		}
		if (force && at.before && !/\s$/.test(at.before)) void this.#complete(false, at, true);
		else if (inCompletionContext(at.before, at.lines, at.line)) void this.#complete(false, at);
	}

	// ─── Input ──────────────────────────────────────────────────────────────

	/** Apply an edit from the field; false when the draft did not take it. */
	#onEdit(event: TextEdit): boolean {
		this.#jump = undefined;
		const text = this.#text();
		if (event.len !== text.length) return false;
		if (event.from === event.to && event.text === "") {
			const before = { text, cursor: this.#cursor() };
			if (event.cursor !== before.cursor) this.#closeCompletion();
			this.#typingAt = -1;
			this.#provisionalSpace = undefined;
			this.#cursor.set(this.#clampCaret(event.cursor, before.cursor));
			// A caret move inside a Vim Insert session splits it, as an arrow key does in Vim.
			this.#vim?.edited(before);
			return true;
		}
		// Backspace right after a scope with nothing typed drops the scope, not a character.
		const open = this.#completion.peek();
		if (
			open?.mention?.scope !== undefined &&
			isScopeEntry(open.mention) &&
			event.text === "" &&
			event.to === this.#cursor() &&
			event.from === previousBoundary(text, event.to) &&
			this.#setMentionScope(open, undefined)
		)
			return true;
		const typed =
			!event.paste &&
			event.from === event.to &&
			event.cursor === event.from + event.text.length &&
			isSingleGrapheme(event.text);
		// ⌫ at the start of a shell or `/btw` draft deletes its hidden sigil whole: the mode chip goes.
		const sigil = event.text === "" ? this.#hiddenSigil() : 0;
		const intoSigil = event.from < sigil;
		const from = intoSigil ? 0 : typed ? this.#settleSpace(event.text, event.from) : event.from;
		if (from === undefined) return false;
		const to = intoSigil ? Math.max(event.to, sigil) : event.to;
		const force = this.#forceFiles;
		const previous = event.from === this.#cursor() ? this.#completion.peek() : null;
		this.#change(from, to, event.text, event.cursor - event.from + from, typed ? "type" : "edit");
		this.#atomizeTyped();
		// Pasted text is content, not a request to complete: a trailing `@name` must not turn the
		// next Enter into a file pick (#20681). Tab still completes it explicitly.
		if (event.paste) this.#closeCompletion();
		else this.#afterEdit(event.text, event.from < event.to, force, previous);
		this.#notifyEdit({ from, to, insert: event.text, typed });
		return true;
	}

	#notifyEdit(edit: ComposerEdit): void {
		for (const listener of this.#editListeners.slice()) listener(edit, this);
	}

	/** Ctrl+] / Ctrl+Alt+] reads the next printable key as a target, not an insertion. */
	#finishJump(key: KeyEvent): boolean {
		const direction = this.#jump;
		if (!direction) return false;
		this.#jump = undefined;
		const kb = getKeybindings();
		if (kb.matches(key, "tui.editor.jumpForward") || kb.matches(key, "tui.editor.jumpBackward")) return true;
		if (!key.text) return false; // A control key cancels the pending jump and keeps its usual meaning.
		const cursor = this.#cursor();
		const text = this.#text();
		const target =
			direction === "forward"
				? text.indexOf(key.text, cursor + 1)
				: cursor > 0
					? text.lastIndexOf(key.text, cursor - 1)
					: -1;
		this.#closeCompletion();
		this.#typingAt = -1;
		this.field.fieldSelection!.anchor = null;
		if (target >= 0) this.setCursor(target);
		return true;
	}

	/** With Shift+Enter as submit, backslash + newline-Enter submits even from a legacy terminal. */
	#backslashSubmit(key: KeyEvent): boolean {
		if (key.id !== "enter" || this.completing() || this.#disableSubmit() || this.#options.dictating?.()) return false;
		const kb = getKeybindings();
		const cursor = this.#cursor();
		if (
			cursor === 0 ||
			this.#text()[cursor - 1] !== "\\" ||
			!kb.matchesId("shift+enter", "tui.input.submit") ||
			(key.raw !== "\n" && (kb.matches(key, "tui.input.submit") || !kb.matches(key, "tui.input.newLine")))
		)
			return false;
		this.deleteBeforeCursor(1);
		this.submit();
		return true;
	}

	#onKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (this.#options.dictating?.() && getKeybindings().matches(key, "tui.input.submit")) return true;
		this.#holdTyped = undefined;
		const hold = this.#spaceHold.peek();
		if (hold) {
			const typed = holdText(key);
			const step = hold.process(key.id, typed?.length ?? 0);
			if (step === "swallow") return true;
			if (step === "type" && typed !== undefined) {
				const cursor = this.#cursor();
				const selection = this.field.fieldSelection!;
				const { from, to } = selection.range(cursor) ?? { from: cursor, to: cursor };
				selection.anchor = null;
				const len = this.#text().length;
				const took = this.#onEdit({ from, to, text: typed, cursor: from + typed.length, len });
				hold.recordTyped(took ? typed.length : 0);
				if (took)
					this.#holdTyped = {
						key: key.id,
						length: typed.length,
						revision: this.#revision,
						cursor: this.#cursor(),
					};
				return true;
			}
		}
		// Ahead of the app's handlers too: Escape pressed at a retired list must not interrupt the turn.
		if (this.#takesRetiredKey(key)) return true;
		// An invisible, pending lookup must not reopen a popup after the user cancelled it.
		if (this.#completionRequest && !this.completing() && getKeybindings().matches(key, "tui.select.cancel"))
			this.#closeCompletion();
		// An open chip preview takes Escape before the app does (Tern overlays never take the keyboard).
		if (getKeybindings().matches(key, "tui.select.cancel") && this.closeChipPreview()) return true;
		for (const handler of this.#keyHandlers) if (handler(key, this)) return true;
		return this.handleDraftKey(key);
	}

	/** Editor-local keys, without the app shortcuts that can replace a dialog owning the draft. */
	handleDraftKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		if (this.#takesRetiredKey(key)) return true;
		if (this.#finishJump(key)) return true;
		const bindings = getKeybindings();
		const open = this.#completion();
		// Drawn natively, a mention's list reads up from its bar (`flow: "up"`): up walks away from it.
		const up = open?.mention !== undefined && nativeRendering();
		const completionNav = open?.items.length
			? bindings.matches(key, up ? "tui.select.down" : "tui.select.up")
				? "prev"
				: bindings.matches(key, up ? "tui.select.up" : "tui.select.down")
					? "next"
					: bindings.matches(key, up ? "tui.select.pageDown" : "tui.select.pageUp")
						? "pagePrev"
						: bindings.matches(key, up ? "tui.select.pageUp" : "tui.select.pageDown")
							? "pageNext"
							: undefined
			: undefined;
		const vim = this.#vim;
		if (vim) {
			if (vim.mode() === "insert" && (key.id === "escape" || key.id === "ctrl+[") && open) {
				this.#closeCompletion();
				return true;
			}
			if (vim.mode() !== "insert") {
				this.#typingAt = -1;
				this.#provisionalSpace = undefined;
			}
			// Let the advertised Down key open the list before Vim translates it to j.
			// A pending operator or a step back through history still belongs to Vim.
			if (
				!open &&
				vim.mode() === "normal" &&
				!vim.pendingText() &&
				this.#historyIndex === -1 &&
				bindings.matches(key, "tui.editor.cursorDown") &&
				this.#historyDown()
			)
				return true;
			// An open menu owns its navigation keys before Vim treats them as motions.
			if (!completionNav && vim.handle(key)) {
				if (vim.mode() !== "insert") this.#closeCompletion();
				return true;
			}
		}
		if (this.#backslashSubmit(key)) return true;
		if (this.#dismissPendingCompactionOnKey(key, bindings)) return true;
		if (this.#handleKill(key, bindings)) return true;
		if (!vim && bindings.matches(key, "tui.editor.redo")) {
			this.#stepHistory("redo");
			return true;
		}
		const submit = bindings.matches(key, "tui.input.submit");
		const tab = bindings.matches(key, "tui.input.tab");
		const right = bindings.matches(key, "tui.editor.cursorRight");
		// Tab leaves the selection intact; the field handles Right by collapsing it.
		if ((tab || right) && this.#hasSelection()) return tab;
		if (open) {
			if (bindings.matches(key, "tui.select.cancel")) {
				this.#closeCompletion();
				return true;
			}
			// Nothing typed after a mention's `@` or scope token: Tab and Shift+Tab walk its scopes, until
			// a row is highlighted by hand, which Tab then picks.
			if (((tab && !open.chosen) || key.id === "shift+tab") && this.#cycleMentionScope(open, tab ? 1 : -1))
				return true;
		}
		// A scope that lists nothing has no row to move to or accept: its other keys are the draft's.
		if (open && open.items.length > 0) {
			// Shift+Left/Right steps thinking effort on a highlighted model row.
			if (open.mention && (key.id === "shift+left" || key.id === "shift+right")) {
				const currentItem = open.items[open.selected];
				const effort = isMentionItem(currentItem) ? currentItem.modelEffort : undefined;
				if (effort && effort.supported.length > 0) {
					const ladder: readonly (Effort | "auto")[] = [AUTO_THINKING, ...effort.supported];
					const active = open.effortOverride ?? effort.selected;
					const idx = Math.max(0, ladder.indexOf(active));
					const delta = key.id === "shift+right" ? 1 : -1;
					const nextEffort = ladder[Math.max(0, Math.min(ladder.length - 1, idx + delta))]!;
					this.#completion.set({ ...open, effortOverride: nextEffort, chosen: true });
					return true;
				}
			}
			// A prediction too tall to show whole scrolls to its end before the next one is highlighted.
			const overflow = this.#predictionOverflow;
			if (overflow.max > 0 && (completionNav === "prev" || completionNav === "next")) {
				const scroll = Math.min(open.scroll ?? 0, overflow.max) + (completionNav === "next" ? 1 : -1);
				if (scroll >= 0 && scroll <= overflow.max) {
					this.#completion.set({ ...open, scroll });
					return true;
				}
			}
			const count = open.items.length;
			let selected: number;
			if (completionNav === "prev") selected = (open.selected + count - 1) % count;
			else if (completionNav === "next") selected = (open.selected + 1) % count;
			else if (completionNav === "pagePrev") selected = Math.max(0, open.selected - this.#autocompleteMaxVisible());
			else if (completionNav === "pageNext")
				selected = Math.min(count - 1, open.selected + this.#autocompleteMaxVisible());
			else {
				if (submit || key.raw === "\n") {
					this.#accept(open, "enter");
					return true;
				}
				const atEnd =
					right &&
					open.items[open.selected]?.inlineAction?.accept !== "pick" &&
					(this.#cursor() === this.#text().length || this.#text()[this.#cursor()] === "\n");
				if (tab || atEnd) {
					this.#accept(open, "complete");
					return true;
				}
				return false;
			}
			const effortOverride = selected === open.selected ? open.effortOverride : undefined;
			overflow.max = 0;
			this.#completion.set({ ...open, selected, chosen: true, effortOverride, scroll: 0 });
			return true;
		}
		if (submit && key.raw !== "\n") {
			this.submit();
			return true;
		}
		if (tab) {
			if (this.#acceptPrediction() || this.#listPredictions() || this.#acceptWord(true)) return true;
			void this.#complete(true);
			return true;
		}
		if (right) return this.#acceptPrediction() || this.#acceptWord(false);
		if (bindings.matches(key, "tui.editor.cursorUp")) return this.#historyUp();
		if (bindings.matches(key, "tui.editor.cursorDown")) return this.#historyDown();
		if (bindings.matches(key, "tui.editor.jumpForward")) this.#jump = "forward";
		else if (bindings.matches(key, "tui.editor.jumpBackward")) this.#jump = "backward";
		else return false;
		return true;
	}

	#handleKill(key: KeyEvent, bindings: KeybindingsManager): boolean {
		const action = this.#killAction;
		const cursor = this.#cursor();
		const last = action?.revision === this.#revision && action.cursor === cursor ? action : undefined;
		const vim = this.#vim;
		if (bindings.matches(key, "tui.editor.yank") || bindings.matches(key, "tui.editor.yankPop")) {
			const pop = bindings.matches(key, "tui.editor.yankPop");
			const entries = this.#killRing;
			if (entries.length === 0 || (pop && !last?.yank)) return true;
			const yank = pop ? last!.yank : undefined;
			const index = yank ? (yank.index + entries.length - 1) % entries.length : entries.length - 1;
			const doc = this.#document.peek();
			const selected = yank ?? this.#selectionRange();
			const range = doc.snapRange(selected.from, selected.to);
			const insert = this.#buildClipboardDocument(entries[index]!);
			const result = doc.insertDocument(range.from, range.to, insert);
			this.#commitEdit(result.document, result.cursor, "edit");
			this.#killAction = {
				revision: this.#revision,
				cursor: result.cursor,
				yank: { from: range.from, to: result.cursor, index },
			};
			this.#notifyEdit({ from: range.from, to: range.to, insert: insert.text, typed: false });
			return true;
		}
		const text = this.#text();
		let from = cursor;
		let to = cursor;
		let prepend = false;
		if (bindings.matches(key, "tui.editor.deleteWordBackward")) {
			from = wordStartBefore(text, cursor);
			prepend = true;
		} else if (bindings.matches(key, "tui.editor.deleteWordForward")) {
			to = wordEndAfter(text, cursor);
		} else if (bindings.matches(key, "tui.editor.deleteToLineStart")) {
			const start = lineStart(text, cursor);
			from = start === cursor ? Math.max(0, cursor - 1) : start;
			prepend = true;
		} else if (bindings.matches(key, "tui.editor.deleteToLineEnd")) {
			const end = lineEnd(text, cursor);
			to = end === cursor ? Math.min(text.length, cursor + 1) : end;
		} else {
			this.#killAction = undefined;
			return false;
		}
		const selection = this.field.fieldSelection!;
		const selected = selection.range(cursor) ?? vim?.selection();
		if (selected) ({ from, to } = selected);
		const doc = this.#document.peek();
		({ from, to } = doc.snapRange(from, to));
		if (from === to) return true;
		const entry = this.#clipboardRange(doc, from, to);
		const prior = last && !last.yank ? this.#killRing.at(-1) : undefined;
		if (prior)
			this.#killRing[this.#killRing.length - 1] = prepend
				? joinClipboard(entry, prior)
				: joinClipboard(prior, entry);
		else {
			this.#killRing.push(entry);
			if (this.#killRing.length > KILL_RING_LIMIT) this.#killRing.shift();
		}
		selection.anchor = null;
		this.#onEdit({ from, to, text: "", cursor: from, len: text.length });
		this.#killAction = { revision: this.#revision, cursor: this.#cursor() };
		return true;
	}

	/**
	 * Backspace (or backward word/line kill) at offset 0 with no selection dismisses the leading
	 * pending model-switch compaction atom before it can fire on submit.
	 */
	#dismissPendingCompactionOnKey(key: KeyEvent, bindings: KeybindingsManager): boolean {
		const state = this.#state.peek();
		if (!state.pendingCompaction || state.shell || state.btw || state.tangent !== undefined || state.skipsAsk)
			return false;
		if (this.#cursor() !== 0) return false;
		if (this.field.fieldSelection?.range(0) || this.#vim?.selection()) return false;
		const isBackwardDelete =
			bindings.matches(key, "tui.editor.deleteCharBackward") ||
			key.id === "shift+backspace" ||
			bindings.matches(key, "tui.editor.deleteWordBackward") ||
			bindings.matches(key, "tui.editor.deleteToLineStart");
		if (!isBackwardDelete) return false;
		return this.#actionHandlers.some(handler => handler(CANCEL_COMPACTION_ACTION, undefined));
	}

	/** The app.exit chord also forward-deletes in a non-empty draft, before any lower-priority binding. */
	deleteCharForward(): void {
		const cursor = this.#cursor();
		const text = this.#text();
		const selection = this.field.fieldSelection!;
		const range = selection.range(cursor);
		const from = range?.from ?? cursor;
		const to = range?.to ?? nextBoundary(text, cursor);
		if (from === to) return;
		selection.anchor = null;
		this.#onEdit({ from, to, text: "", cursor: from, len: text.length });
	}

	/** Send the draft: atoms expanded, the submit transform applied, then the draft cleared into history. */
	submit(): void {
		if (this.#disableSubmit()) return;
		// Sent with its attachments: one still loading holds the submission until it is in.
		if (this.afterAttachments(() => this.submit())) return;
		const raw = this.#text();
		if (raw.trim() === "" && !this.onSubmit) return;
		this.#atomizeTyped(true);
		const originalRichText = this.richText();
		const compacted = compactImageAtoms(originalRichText, this.pendingImages);
		const compactedAudios = compactAudioAtoms(compacted?.richText ?? originalRichText, this.pendingAudios);
		const richText = compactedAudios?.richText ?? compacted?.richText ?? originalRichText;
		let text = richTextToLlmText(richText);
		if (this.#submitTransform) {
			const next = this.#submitTransform(text);
			if (next === undefined) return;
			text = next;
		}
		const entry: HistoryEntry = { text: this.#text(), state: this.#draftState() };
		// The app's handler records what it accepted (`addToHistory`); without one the draft is recorded here.
		if (this.onSubmit) this.#submitted = { entry, sent: text };
		else {
			const plain = richTextToPlainCopy(richText).trim();
			if (plain) this.#persistHistory?.(plain);
			this.#remember(entry);
		}
		// The synchronous submission handler reads these slots; unreferenced attachments stay in recall only.
		const images = compacted ? compacted.keep.map(i => this.pendingImages[i]!) : this.pendingImages.splice(0);
		const links = compacted ? compacted.keep.map(i => this.pendingImageLinks[i]) : this.pendingImageLinks.splice(0);
		const audios = compactedAudios
			? compactedAudios.keep.map(i => this.pendingAudios[i]!)
			: this.pendingAudios.splice(0);
		const audioLinks = compactedAudios
			? compactedAudios.keep.map(i => this.pendingAudioLinks[i])
			: this.pendingAudioLinks.splice(0);
		this.#resetDraft();
		this.pendingImages.push(...images);
		this.pendingImageLinks.push(...links);
		this.pendingAudios.push(...audios);
		this.pendingAudioLinks.push(...audioLinks);
		(this.onSubmit ?? this.#options.onSubmit)?.(text, richText);
	}

	#nativeSendable(): boolean {
		return (
			this.#options.sendable !== false &&
			!this.#disableSubmit() &&
			!this.#passthrough() &&
			!this.#options.dictating?.()
		);
	}

	/** A Tern `send`: `text` goes through the submission path; the draft stays for local recall. */
	#send(text: string): void {
		if (!this.#nativeSendable() || text.trim() === "") return;
		if (text !== this.#text()) {
			this.clearDraft();
			this.setText(text);
		}
		this.submit();
	}

	/** The typed part a popup item's label starts with, lowercased (marked natively): the token's last path segment, without its sigil. */
	#completionMark(prefix: string): string {
		let typed = prefix;
		if (typed.startsWith("@")) typed = extractAtFilePrefix(untrack(() => this.#position()).before) ?? typed;
		typed = typed.replace(/^[/@:#$^]"?/, "");
		return typed.slice(typed.lastIndexOf("/") + 1).toLowerCase();
	}

	// ─── Look and state ─────────────────────────────────────────────────────

	setState(state: ComposerState): void {
		this.#state.set(state);
	}

	/** The compaction queued for the next send, if any: the frame draws it on Tern's context meter. */
	pendingCompaction(): ComposerPendingCompaction | undefined {
		return this.#state().pendingCompaction;
	}

	/** The draft's mode, if any: the frame names it in the terminal's status line. */
	draftMode(): ComposerDraftMode | undefined {
		const { shell, btw, tangent } = this.#state();
		if (shell) return shell;
		if (btw) return { kind: "btw" };
		return tangent !== undefined ? { kind: "tangent", id: tangent } : undefined;
	}

	/** Its keys are away at an ask above: the terminal dims the composer, Tern folds it. */
	setFaint(faint: boolean): void {
		this.#faint.set(faint);
	}

	/** Status content for shapes that show one in their top chrome. */
	setStatus(status: ComposerStatus | undefined): void {
		this.#status.set(status);
	}

	/** The shape (a registered id; unknown ids draw as `box`). */
	setShape(id: string, paddingX?: number): void {
		batch(() => {
			this.#shape.set(id);
			this.#paddingX.set(paddingX);
		});
	}

	/**
	 * The border's color (the app colors it by mode): a theme color key or a `#rrggbb` hex;
	 * `faint` dims it (a focused subagent's view).
	 */
	setBorderColor(color: string | undefined, faint = false): void {
		batch(() => {
			this.#border.set(color);
			this.#borderFaint.set(faint);
		});
	}

	/** `drawn`: the caret is drawn in the text; `terminal`: the hardware cursor alone shows it. */
	setCaret(caret: "drawn" | "terminal"): void {
		this.#caret.set(caret);
	}

	/** The caret mode {@link setCaret} chose; reading it tracks changes. */
	caret(): "drawn" | "terminal" {
		return this.#caret();
	}

	/** Show the terminal caret on the draft while `node` holds focus and forwards its input here; returns the release. */
	lendCaretFocus(node: UiNode): () => void {
		this.#caretFocus.set(node);
		return () => {
			if (this.#caretFocus.peek() === node) this.#caretFocus.set(undefined);
		};
	}

	/** `tui.imeSafeCursor`: move the box bottom border to its own row at the end of input. */
	setImeSafeCursor(enabled: boolean): void {
		this.#imeSafeCursor.set(enabled);
	}

	setDisableSubmit(disabled: boolean): void {
		this.#disableSubmit.set(disabled);
	}

	/** The app's status facts in the native composer. */
	setSlots(slots: ComposerSlots): void {
		this.#slots.set(slots);
	}

	// ─── Extension hooks ────────────────────────────────────────────────────

	/** Consult `handler` for every key before the composer's bindings; returns its removal. */
	addKeyHandler(handler: ComposerKeyHandler): () => void {
		this.#keyHandlers.push(handler);
		return () => {
			const at = this.#keyHandlers.indexOf(handler);
			if (at !== -1) this.#keyHandlers.splice(at, 1);
		};
	}

	/** Consult `handler` for every paste into the field before the composer types or collapses it; returns its removal. */
	addPasteHandler(handler: ComposerPasteHandler): () => void {
		this.#pasteHandlers.push(handler);
		return () => {
			const at = this.#pasteHandlers.indexOf(handler);
			if (at !== -1) this.#pasteHandlers.splice(at, 1);
		};
	}

	/** Hear every edit made in the field (typing, pastes, deletions); returns its removal. */
	addEditListener(listener: ComposerEditListener): () => void {
		this.#editListeners.push(listener);
		return () => {
			const at = this.#editListeners.indexOf(listener);
			if (at !== -1) this.#editListeners.splice(at, 1);
		};
	}

	/**
	 * Replace `[from, to)` of the draft with `insert` (one undo step); a caret after the range
	 * moves with it, one inside it goes to the replacement's end.
	 */
	replaceRange(from: number, to: number, insert: string): void {
		const caret = this.#cursor();
		const cursor = caret >= to ? caret + insert.length - (to - from) : caret > from ? from + insert.length : caret;
		this.#closeCompletion();
		this.#change(from, to, insert, cursor, "edit");
	}

	/**
	 * List `items` to replace `[from, to)` with (spelling guesses) in the completion popup;
	 * accepting one replaces the range while it still reads as it does now.
	 */
	showReplacements(from: number, to: number, items: readonly string[]): void {
		if (items.length === 0 || from < 0 || to <= from || to > this.#text().length) return;
		this.#closeCompletion();
		this.#replacing = { from, to, original: this.#text().slice(from, to) };
		this.#completion.set({ items: items.map(value => ({ value, label: value })), prefix: "", selected: 0 });
	}

	/** Decorate the draft with `decorator`'s ranges; returns its removal. */
	addDecorator(decorator: ComposerDecorator): () => void {
		this.#decorators.set([...this.#decorators(), decorator]);
		return () => this.#decorators.set(this.#decorators().filter(d => d !== decorator));
	}

	/** Rewrite (or cancel) what a submission sends. */
	setSubmitTransform(transform: SubmitTransform | undefined): void {
		this.#submitTransform = transform;
	}

	// ─── View ───────────────────────────────────────────────────────────────

	#view(): UiNode {
		// The first frame that shows a prediction counts it as shown.
		effect(() => {
			if (this.#shownPrediction()) untrack(() => this.#predictions.peek()?.shown());
		});
		// Typing or a click in the field (a caret move) closes the chip preview: Tern's `outside` press
		// never fires for the composer, so this is what a press outside the popover there does.
		// A paste's content edited in its popover changes neither the text nor the caret, so it stays open.
		effect(() => {
			this.#text();
			this.#cursor();
			untrack(() => this.#chipPreview.set(undefined));
		});
		// A turn or session change can retire the suggestions without editing the draft.
		effect(() => {
			const open = this.#completion();
			if (!open || !(open.acceptPreview || this.#predictionPopup)) return;
			const choices = this.#predictions()?.choices();
			if (choices?.length !== open.items.length || open.items.some((item, i) => item.value !== choices[i]))
				this.#retirePicker();
		});
		const shell = computed(() => this.#state().shell);
		const shape = computed(() => composerShape(this.#shape()));
		const mode = computed(() => this.#vim?.mode() ?? null);

		const decorations = computed(() => {
			const text = this.#text();
			const extra = this.#decorators().flatMap(decorate => decorate(text));
			return { atoms: this.#document().atoms, extra };
		});
		const nativeDecor = computed((): TspEditorDecoration[] | undefined => {
			const shellDraft = shell();
			const { atoms, extra } = decorations();
			const out = atoms.map(atom =>
				nativeAtomDecoration(atom, this.#symbols, atom.image && this.#loads.has(atom.image)),
			);
			if (shellDraft) {
				const sigil = sigilEnd(this.#text());
				if (sigil > 0) out.push({ from: 0, to: sigil, s: "hide" });
			} else {
				for (const d of extra)
					out.push(d.fx ? { from: d.from, to: d.to, s: d.s, fx: d.fx } : { from: d.from, to: d.to, s: d.s });
			}
			return out.length > 0 ? out.sort((a, b) => a.from - b.from) : undefined;
		});
		const termDecor = computed((): EditorTermRange[] => {
			// A shell draft is code; a btw draft is prose like any other.
			const mode = shell();
			const kind = mode?.kind;
			const text = this.#text();
			const { atoms, extra } = decorations();
			const out: EditorTermRange[] = [];
			// The mode's sigil in the mode's color as the status line shows it, dimmed for a run kept from
			// the model (`!!`, `$$`).
			const sigil = kind ? SHELL_SIGIL.exec(text) : null;
			if (sigil) {
				const from = sigil[1]!.length;
				out.push({ from, to: from + sigil[2]!.length, s: mode?.excluded ? `${kind}Mode faint` : `${kind}Mode` });
			}
			for (const atom of atoms) {
				const { from, to, data } = atom;
				const chip = formatAtomChip(data, this.#symbols);
				const href = isVisionAtom(data)
					? chipHref(this.imageLink(atom))
					: typeof chip.link === "string"
						? chip.link
						: chipHref(chip.link?.path, chip.link?.line);
				out.push({ from, to, s: chip.style, fg: chip.fg, whole: true, ...(href ? { href } : {}) });
			}
			if (kind === "bash" || kind === "python") return out;
			for (const d of extra) {
				if (d.gradient && d.gradient.stops.length > 0) out.push(...gradientRanges(text, d, d.gradient));
				else
					out.push({
						from: d.from,
						to: d.to,
						s: d.s,
						...(d.fg ? { fg: d.fg } : {}),
						...(d.label ? { label: d.label } : {}),
					});
			}
			return out.sort((a, b) => a.from - b.from);
		});
		const visual = computed(() => {
			const m = mode();
			return m === "visual" || m === "visual-line" ? (this.#vim?.selection() ?? null) : null;
		});
		const fieldTerm = computed((): EditorTerm => {
			const m = mode();
			// The mic glyph (push-to-talk) takes the caret's place: the hardware cursor and Vim's block step aside.
			const glyph = this.#caretGlyph();
			const terminal = this.#caret() === "terminal" && glyph === undefined;
			const caretFocus = terminal ? this.#caretFocus() : undefined;
			const sel = visual();
			const paddingX = this.#paddingX() ?? shape().paddingX;
			return {
				decor: termDecor(),
				caret: terminal ? "none" : m === "insert" || m === "replace" ? "underline" : "block",
				caretEnd: terminal
					? "none"
					: glyph !== undefined || m === null || m === "insert" || m === "replace"
						? "bar"
						: "block",
				...(caretFocus ? { caretFocus } : {}),
				// Its keys away under the terminal's own cursor, the field draws no hint; a notice still shows.
				placeholder:
					this.#notice() ??
					(this.#shownPrediction() || this.#completion()?.acceptPreview || (terminal && this.#faint())
						? null
						: (this.#placeholder() ?? null)),
				...(sel ? { selection: { from: sel.from, to: sel.to } } : {}),
				caretOverflow: caretOverflow(shape(), paddingX),
				...(glyph !== undefined ? { caretGlyph: glyph } : {}),
			};
		});
		const composerTerm = computed((): ComposerTerm => ({
			shape: this.#shape(),
			...(this.#paddingX() !== undefined ? { paddingX: this.#paddingX() } : {}),
			...(this.#status() ? { status: this.#status() } : {}),
			...(this.#border() ? { border: this.#border() } : {}),
			...(this.#borderFaint() ? { borderFaint: true } : {}),
			...(this.#imeSafeCursor() && this.#caret() === "terminal" ? { imeSafeCursor: true } : {}),
			...(this.#faint() ? { faint: true } : {}),
		}));

		const modeChip = (): JSXNode => {
			const s = shell();
			if (!s && this.#state().btw) {
				const key = formatTooltipKey(getKeybindings().keysFor("app.interrupt")[0] ?? "escape");
				return (
					<row
						key="mode"
						role="omp.composer.mode"
						tone="accent"
						align="center"
						gap="xs"
						title={`Asking the side question · back to the chat  ${key}`}
						actions={{ click: BACK_ACTION }}
					>
						<icon key="icon" name="question" />
					</row>
				);
			}
			const tangent = this.#state().tangent;
			if (!s && tangent !== undefined) {
				const key = formatTooltipKey(getKeybindings().keysFor("app.interrupt")[0] ?? "escape");
				return (
					<row
						key="mode"
						role="omp.composer.mode"
						tone="accent"
						align="center"
						gap="xs"
						title={`Messaging tangent ${tangent} · back to Main  ${key}`}
						actions={{ click: BACK_ACTION }}
					>
						<icon key="icon" name="branch" />
						<text key="label" spans={[{ s: "accent strong", t: tangent }]} wrap="none" />
					</row>
				);
			}
			if (!s) return null;
			const title = s.excluded ? `${SHELL_TITLES[s.kind]} · not sent to the model` : SHELL_TITLES[s.kind];
			return (
				<row key="mode" role="omp.composer.mode" align="center" gap="xs" title={title}>
					{s.excluded && <icon key="excluded" name="eye-off" title="Not sent to the model" />}
					<icon key="icon" name={SHELL_ICONS[s.kind]} />
				</row>
			);
		};
		// The viewing header while a subagent is focused: an eye, the agent's ancestors as links
		// (`omp.composer.crumb`), the agent itself (`omp.composer.agent`), then the way back to the
		// main session (`omp.composer.exit`, the interrupt key's keycap: Esc on an empty draft). Tern's
		// tray reads it: the named agent's card is marked as viewed, and its MAIN bar runs the exit's click.
		const viewingHeader = (): JSXNode => {
			const viewing = this.#state().viewing;
			const agent = viewing?.at(-1);
			if (viewing === undefined || agent === undefined) return null;
			const back = formatTooltipKey(getKeybindings().keysFor("app.interrupt")[0] ?? "escape");
			return (
				<row
					key="focus"
					role="omp.composer.focus"
					align="center"
					gap="xs"
					title={`Viewing subagent ${agent}: what you send goes to it`}
				>
					<icon key="icon" name="eye" />
					<text key="label" text="Viewing" wrap="none" />
					{viewing.slice(0, -1).map(id => (
						<text
							key={`crumb:${id}`}
							role="omp.composer.crumb"
							text={id}
							wrap="none"
							title={`View ${id}`}
							actions={{ click: `${FOCUS_ACTION}${id}` }}
						/>
					))}
					<text key="agent" role="omp.composer.agent" text={agent} wrap="none" />
					<row
						key="exit"
						role="omp.composer.exit"
						align="center"
						gap="xs"
						title={`Back to the main session  ${back}`}
						actions={{ click: `${FOCUS_ACTION}${MAIN_AGENT_ID}` }}
					>
						<kbd key="key" keys={actionKbd("app.interrupt", "escape")} />
						<text key="label" text="main" wrap="none" />
					</row>
				</row>
			);
		};
		// The addressee of a draft that starts with an agent's mention: sending goes to it, the
		// viewed session stays (`omp.composer.to`; Esc or its clear button drops the address).
		const addressPart = (): JSXNode => {
			const to = this.address();
			if (!to) return null;
			const recipient = to.ids.length === 1 ? to.ids[0] : undefined;
			const name = recipient ?? `${to.ids.length} agents`;
			const back = formatTooltipKey(getKeybindings().keysFor("app.interrupt")[0] ?? "escape");
			return (
				<row
					key="to"
					role="omp.composer.to"
					propRef={recipient}
					status={to.status}
					align="center"
					gap="xs"
					title={`Sending to ${name} without leaving this view  ·  ${back} clears it`}
				>
					<text key="name" role="omp.composer.to.name" text={name} wrap="none" />
					{to.doing !== "" && (
						<text key="doing" role="omp.composer.to.doing" text={to.doing} wrap="none" truncate="end" />
					)}
					<button
						key="clear"
						text="Main"
						size="sm"
						variant="quiet"
						keys={actionKbd("app.interrupt", "escape")}
						title={`Back to the main session: clear the address  ${back}`}
						actions={{ click: "composer.to.clear" }}
					/>
				</row>
			);
		};
		const submitControl = (): JSXNode =>
			this.#state().skipsAsk ? (
				<text
					key="skip"
					actions={{ click: "submit" }}
					role="omp.composer.skip"
					text="Skip & send"
					title="Send this message instead of answering the questions  ⏎"
					tone="warning"
				/>
			) : this.#state().running ? (
				<text
					key="stop"
					actions={{ click: "interrupt" }}
					role="omp.composer.stop"
					text="Stop"
					// Esc leaves a viewed subagent instead of stopping it: there the title names the agent, not the key.
					title={this.#state().viewing ? `Stop ${this.#state().viewing?.at(-1)}` : "Stop  esc"}
					tone="error"
				/>
			) : (
				<kbd
					key="send"
					actions={this.#options.dictating?.() ? undefined : { click: "submit" }}
					keys={["enter"]}
					role="omp.composer.send"
					tone={this.#options.dictating?.() ? "muted" : undefined}
					title={this.#options.dictating?.() ? "Finish dictation before sending" : "Send  ⏎"}
				/>
			);
		const predictionCount = (): JSXNode => {
			const choices = this.#previewChoices();
			if (!choices) return null;
			const down = actionKey("tui.editor.cursorDown");
			return (
				<button
					key="predictions"
					text={`${down ? `${down} ` : ""}${choices.length - 1} more`}
					title="Browse suggested follow-ups"
					variant="quiet"
					size="sm"
					actions={{ click: "composer.predictions" }}
				/>
			);
		};
		const popup = (): JSXNode => {
			const open = this.#completion();
			if (!open) return null;

			if (open.mention) {
				const palette = open.mention;
				const mentionItems = open.items as readonly MentionItem[];
				const selectedItem = mentionItems[open.selected];
				const activeEffort = open.effortOverride ?? selectedItem?.modelEffort?.selected;
				// `^` only picks models, so it always shows the effort slider. Elsewhere a model inherits
				// thinking until the user types a `:level` suffix or steps an override via Shift+←/→.
				const showLevel =
					open.prefix.startsWith("^") ||
					(activeEffort !== undefined && activeEffort !== AUTO_THINKING) ||
					open.prefix.replace(/^@(?:m|model|models):/i, "").includes(":");
				const level: TspPickerLevel | null =
					showLevel && selectedItem?.modelEffort
						? {
								label: "Thinking",
								detail: selectedItem.modelEffort.provider,
								steps: [
									{ id: AUTO_THINKING, label: "default" },
									...selectedItem.modelEffort.supported.map(step => ({ id: step, label: step })),
								],
								value: activeEffort ?? AUTO_THINKING,
								keys: ["shift", "left", "right"],
							}
						: null;

				// Reflect interactive effort override live on the highlighted model row's chips.
				const override = open.effortOverride;
				const renderedPickerItems =
					selectedItem?.modelEffort && override !== undefined
						? palette.pickerItems.map(row => {
								if (row.id !== selectedItem.pickerItem.id) return row;
								const baseChips = (row.chips ?? []).filter(
									chip => !selectedItem.modelEffort!.supported.includes(chip.text as Effort),
								);
								if (override !== AUTO_THINKING) {
									const dot = thinkingDotToken(override);
									baseChips.push({ text: override, on: true, ...(dot ? { dot } : {}) });
								}
								return { ...row, chips: baseChips };
							})
						: palette.pickerItems;

				// A row's status (agent state, dirty file, PR state) colors its glyph, else its category does.
				const glyphs: Record<string, TspSpan> = {};
				for (const item of mentionItems) {
					if (!item.icon) continue;
					const tone = item.pickerItem.dot ?? item.pickerItem.tone;
					glyphs[item.pickerItem.id] = { t: plainLine(item.icon), s: tone ?? MENTION_STYLES[item.category].color };
				}
				const mentionTerm: MentionPopupTerm = { maxLines: this.#autocompleteMaxVisible(), glyphs };
				const scopeLabel = palette.scopes.find(scope => scope.id === palette.scope)?.label;
				const typed = this.#mentionQuery(open, palette);

				const indexOfId = (id: string) => mentionItems.findIndex(item => item.pickerItem.id === id);

				return (
					<picker
						key="complete"
						role="omp.mention-picker"
						modal={false}
						size="md"
						density="snug"
						layout="rows"
						search="bar"
						flow={nativeRendering() ? "up" : undefined}
						query={typed}
						completion={this.#mentionCompletion(open, selectedItem)}
						placeholder={scopeLabel ?? "Search"}
						scopes={palette.scopes}
						scope={palette.scope}
						preview="none"
						anchor={{ caret: "line/input" }}
						columns={palette.columns}
						items={renderedPickerItems}
						order={palette.order}
						selected={selectedItem?.pickerItem.id ?? null}
						level={level}
						state={mentionItems.length === 0 && palette.loading ? "loading" : undefined}
						empty="No matching mentions"
						term={mentionTerm}
						onSelect={id => {
							const idx = indexOfId(id);
							if (idx === -1) return;
							const target = mentionItems[idx]!;
							// Single-clicking an unselected model row highlights it so the effort slider can be dragged;
							// clicking again (activate) or clicking any non-model row inserts immediately.
							if (target.modelEffort && idx !== open.selected) {
								this.#completion.set({ ...open, selected: idx, chosen: true, effortOverride: undefined });
								return;
							}
							this.#accept(open, "complete", idx);
						}}
						onActivate={id => {
							const idx = indexOfId(id);
							if (idx !== -1) this.#accept(open, "complete", idx);
						}}
						onAction={(act, event) => {
							if (act === "close") {
								this.#closeCompletion();
								return;
							}
							// The empty state's Clear search: the query goes, the mention and its scope stay.
							if (act === "clear") {
								this.#clearMentionQuery(open);
								return;
							}
							if (act === "level" && event.value !== undefined) {
								// The event may name a level of a ladder a refresh has since replaced.
								const effortOverride =
									event.value === AUTO_THINKING
										? AUTO_THINKING
										: selectedItem?.modelEffort?.supported.find(step => step === event.value);
								if (effortOverride) this.#completion.set({ ...open, effortOverride, chosen: true });
								return;
							}
							// A click on a scope of the bar enters it; on the active one, leaves it.
							const scope = act === "scope" ? palette.scopes.find(view => view.id === event.value) : undefined;
							if (scope) this.#setMentionScope(open, scope.id === palette.scope ? undefined : scope.id);
						}}
					/>
				);
			}

			const mark =
				open.items[0]?.inlineAction?.accept === "pick"
					? open.prefix.slice(open.prefix.lastIndexOf(" ") + 1).toLowerCase()
					: this.#completionMark(open.prefix);
			const predictions = open.acceptPreview || this.#predictionPopup;
			const popupTerm: PopupTerm = predictions
				? { predictions: { scroll: open.scroll ?? 0, overflow: this.#predictionOverflow } }
				: open.prefix.startsWith("/")
					? { columns: [12, 32], descriptionRows: 2 }
					: { columns: [32, 32] };
			return (
				<CompletionPopup
					items={open.items}
					selected={open.selected}
					mark={mark}
					caret="line/input"
					maxLines={this.#autocompleteMaxVisible()}
					term={popupTerm}
					onPick={index => this.#accept(open, "complete", index)}
					onRun={index => {
						if (predictions) return this.#accept(open, "complete", index);
						// Enter on that row, as if the keys had chosen it: a command runs. Rows left from
						// before an edit run nothing (Enter would send the draft as typed).
						if (open.revision !== this.#revision) return;
						const chosen: Completion = { ...open, selected: index, chosen: true };
						this.#completion.set(chosen);
						this.#accept(chosen, "enter", index);
					}}
				/>
			);
		};

		const field = (
			<editor
				key="input"
				ref={node => {
					this.field = node;
				}}
				text={() => this.#text()}
				cursor={() => this.#cursor()}
				anchor={() => {
					const m = mode();
					const anchor = m === "visual" || m === "visual-line" ? this.#vim?.anchorOffset() : null;
					if (anchor === null || anchor === undefined) return undefined;
					if (m === "visual-line") return lineStart(this.#text(), anchor);
					return anchor;
				}}
				decor={nativeDecor}
				placeholder={() =>
					this.#text() === "" && !this.#shownPrediction() && !this.#completion()?.acceptPreview
						? (this.#nativePlaceholder() ?? NATIVE_PLACEHOLDER)
						: undefined
				}
				ghost={() => this.#ghost()}
				maxLines={() => this.#maxLines()}
				mode={() => {
					if (this.#passthrough()) return "PTY";
					const m = mode();
					if (m === "normal") return "NORMAL";
					if (m === "visual" || m === "visual-line") return "VISUAL";
					return m === "replace" ? "REPLACE" : undefined;
				}}
				lang={() => {
					const kind = shell()?.kind;
					return kind === "btw" ? undefined : kind;
				}}
				sendable={() => this.#nativeSendable()}
				hold={() => this.#spaceHold()?.holdKeys()}
				term={fieldTerm}
				onEdit={event => this.#onEdit(event)}
				onUndo={() => this.undo()}
				onKey={key => this.#onKey(key)}
				onPaste={paste => this.#onPaste(paste)}
				onSend={text => this.#send(text)}
				onHold={event => this.#spaceHold.peek()?.hold(event.held, event.on, key => this.#untypeHeld(key))}
			/>
		);

		const view = (
			// Keyed: a dialog or an approval drawn before it in the dock leaves its wire id (Tern's element) as it is.
			<col
				key="composer"
				role={() => {
					const kind = shell()?.kind;
					if (kind) return `omp.editor.${kind === "btw" ? "btw-ask" : kind}`;
					return this.#state().btw ? "omp.editor.btw" : "omp.editor";
				}}
				tone={() => (this.#state().running ? "pending" : undefined)}
				folded={() => (this.#faint() || this.#options.held?.() ? true : undefined)}
				term={composerTerm}
				onAction={(act, event) => {
					if (act === "submit") {
						if (!this.#options.dictating?.()) this.submit();
					} else if (act === "composer.predictions") {
						this.#browsePredictions();
					} else if (act === "composer.to.clear") {
						this.clearAddress();
					} else if (!this.#actionHandlers.some(handler => handler(act, event.value))) {
						logger.debug("Unhandled composer action", { action: act, key: event.key });
					}
				}}
			>
				{() => this.#slots().context}
				{viewingHeader}
				{addressPart}
				{() => this.#slots().chips}
				<row key="line" role="omp.composer.line" align="start" gap="sm">
					{modeChip}
					{field}
					{predictionCount}
				</row>
				<row
					key="bar"
					role="omp.composer.bar"
					align="center"
					gap="sm"
					hostChips={() => this.#slots().hostChips?.()}
				>
					{() => this.#slots().model}
					{() => this.#slots().effort}
					{() => this.#slots().rate}
					{() => this.#slots().extras ?? <row key="gap" grow={1} />}
					{() => this.#slots().usage}
					{() => this.#slots().dictation}
					{submitControl}
				</row>
				{popup}
			</col>
		);
		if (!isUiNode(view)) throw new Error("composer: the view is not a node");
		return view;
	}
}

/** The terminal link target of a chip's file `link` (a path, opened at `line`), if any. */
export function chipHref(link: string | undefined, line?: number): string | undefined {
	return link ? fileUriForTerminal(link, line === undefined ? undefined : { line }, terminalIdentity().id) : undefined;
}

/**
 * One terminal range per character of `decoration`'s span in `text`, colored by its place in the
 * gradient; with a period the colors cycle on the terminal clock.
 */
function gradientRanges(
	text: string,
	decoration: ComposerDecoration,
	gradient: NonNullable<ComposerDecoration["gradient"]>,
): EditorTermRange[] {
	const { stops, periodMs } = gradient;
	const chars = Array.from(text.slice(decoration.from, decoration.to));
	const out: EditorTermRange[] = [];
	let at = decoration.from;
	chars.forEach((char, i) => {
		const stop = (phase: number): string =>
			stops[Math.floor(((i / chars.length + phase) % 1) * stops.length) % stops.length]!;
		const from = at;
		at += char.length;
		out.push(
			periodMs
				? { from, to: at, s: decoration.s, fg: stop(0), fgAt: now => stop((now % periodMs) / periodMs) }
				: { from, to: at, s: decoration.s, fg: stop(0) },
		);
	});
	return out;
}
