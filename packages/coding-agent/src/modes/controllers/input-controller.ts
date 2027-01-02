import { AsyncLocalStorage } from "node:async_hooks";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AudioContent, ImageContent } from "@oh-my-pi/pi-ai";
import { CredentialVaultLockedError } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { createRoot, effect, type KeyEvent, type PasteEvent, type UiNode, untrack } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/index";
import { emergencyTerminalRestore } from "@oh-my-pi/pi-tui/driver/session";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { isEnoent, logger, postmortem, sanitizeText } from "@oh-my-pi/pi-utils";
import { flattenRichText, type RichText, type RichTextAtom, type RichTextPart } from "@oh-my-pi/pi-wire";
import {
	compactAudioAtoms,
	compactImageAtoms,
	decodeRichTextJson,
	encodeRichTextClipboard,
	legacyTextToRichText,
	numberedChipLabel,
	obfuscateRichText,
	richTextToLlmText,
	richTextToPlainCopy,
	shiftAudioAtoms,
	shiftImageAtoms,
} from "../../atoms";
import { type DetectedSecretSpan, detectPastedSecrets, isUnsafeSecretName, secretEnds } from "../../secrets/detect";
import { generateEphemeralSecretId, normalizeSecretId } from "../../secrets/id";
import { cfgSecretsEnabled, isSecretsPasteEnabled } from "../../secrets/settings";
import type { AutocompleteProvider, SlashCommand } from "../../autocomplete/autocomplete";
import { expandEmoticons } from "../../autocomplete/emoji";
import { createModelMentionSource } from "../../autocomplete/model-mention";
import { createPromptActionAutocompleteProvider } from "../../autocomplete/prompt-actions";
import type { Keybinding } from "../../config/keybindings/app-keybindings";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import { resolveModelRoleValue } from "../../config/model-resolver";
import { formatModelRoleAlias, roleCandidatePool } from "../../config/model-roles";
import { cfgCycleOrder } from "../../config/model-settings";
import { isSettingsInitialized, settings } from "../../config/settings";
import type { ComposerSubmitResult } from "../../extensibility/extensions";
import { parseFileSlashInvocation, renderFileSlashCommand } from "../../extensibility/slash-commands";
import { InternalUrlRouter, resolveLocalRoot } from "../../internal-urls";
import { agentMesh } from "../../irc/mesh";
import { invokeSkillCommandFromText, isKnownSkillCommand } from "../../modes/skill-command";
import type { InteractiveModeContext, SubmittedUserInput } from "../../modes/types";
import type { BtwAsideOutcome, BtwSpanMessage } from "./btw-controller";
import { PromptDroppedError } from "../../session/agent-session";
import {
	type AgentViewSession,
	type AgentViewSessionManager,
	localObfuscator,
} from "../../session/agent-session-handle";
import type {
	DequeuedMessage,
	PromptFollowUp,
	PromptOptions,
	RestoredQueuedMessage,
} from "../../session/agent-session-types";
import { USER_INTERRUPT_LABEL } from "../../session/messages";
import { cfgHideThinkingBlock } from "../../session/settings";
import {
	executeBuiltinSlashCommand,
	executeInlineBuiltinSlashCommand,
	lookupBuiltinSlashCommand,
} from "../../slash-commands/builtin-registry";
import { restoreDetachedDraft } from "../../slash-commands/helpers/draft";
import { parseSlashCommand } from "../../slash-commands/helpers/parse";
import { parseConfiguredThinkingLevel } from "../../thinking/levels";
import { isTinyLocalModelKey } from "../../tiny/models";
import { tinyTitleClient } from "../../tiny/title-client";
import { resolveReadPath } from "../../tools/path-utils";
import { vocalizer } from "../../tts/vocalizer";
import { type AttachmentLoad, collapsesPaste } from "../../ui/composer/attachments";
import { enabledMagicKeywords, magicKeywordDecorator } from "../../ui/composer/magic-keywords";
import { attachQueueShorthand } from "../../ui/composer/queue-shorthand";
import { addressPrefix, draftAddress, stripAddress } from "../../ui/composer/address";
import { BACK_ACTION, CANCEL_COMPACTION_ACTION, FOCUS_ACTION } from "../../ui/composer/composer";
import { getSkillSlashCommandName } from "../../extensibility/skills";
import { attachSpelling } from "../../ui/composer/spelling";
import { feedback } from "../view-model/chrome/status-notice";
import { MacOSSpellingProvider } from "../view-model/prompt/macos-spelling";
import { actionKey, formatDoubleTap } from "../../ui/keys/hints";
import {
	copyToClipboard,
	isClipboardTerminalLocal,
	readImageFromClipboard,
	readMacFileUrlsFromClipboard,
	readTextFromClipboard,
} from "../../utils/clipboard";
import { EnhancedPasteController } from "../../utils/enhanced-paste";
import { getEditorCommand, openInEditor } from "../../utils/external-editor";
import { htmlToPaste, withoutBlankImages } from "../../utils/html-paste";
import { blobExtensionForImageMimeType } from "../../utils/image-format";
import { ensureSupportedImageInput, ImageInputTooLargeError } from "../../utils/image-input";
import { loadImageInput } from "../../utils/image-loading";
import { resizeImage } from "../../utils/image-resize";
import { type ImageAttachmentSource, tagImageAttachmentSource } from "../../utils/image-source";
import { previewLine, shortenPath, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { resendProgramStatus } from "../../utils/run-status";
import { resendProgramResume } from "../../utils/program-resume";
import { truncateToWidth } from "../../utils/text-width";
import { commandUsage, hintUsage } from "../../utils/usage-counter";
import { buildVideoContactSheetPng, probeVideo, VideoError } from "../../utils/video";
import { AudioError, prepareAudioContent } from "../../utils/audio";
import { audioMimeForPath, isAudioPath } from "../../utils/audio-preview";
import { persistSessionMediaFile } from "../../utils/media-file";
import { isVideoPath } from "../../utils/video-preview";
import { openLocalFileInEditor } from "../local-file-editor";
import { createModelBrowserSource } from "../model-browser-source";
import {
	cfgBareExitOnEmptySession,
	cfgBareSlashCommands,
	cfgConfirmClear,
	cfgConfirmExit,
	cfgConfirmInterrupt,
	cfgDisplayToolActivity,
	cfgDoubleEscapeAction,
	cfgEmojiAutocomplete,
	cfgImagesNoAutoResize,
	cfgMotionResolved,
	cfgPasteAutoFileThreshold,
	cfgPasteLargeMenuThreshold,
	cfgSpellingAutocorrect,
	cfgSpellingTypoDetection,
	cfgSteeringTarget,
	isContinueShortcut,
	TOOL_ACTIVITY_MODES,
} from "../settings";
import { type ConversationPosition, continuesConversation, conversationPosition } from "../utils/conversation-position";
import { materializeImageChipLinks } from "../utils/ui-helpers";
import {
	extractImagePastePathsFromText,
	extractImagePathFromText,
	extractPastePathsFromText,
} from "../view-model/prompt/custom-editor";
import {
	formatQueuedRichText,
	parseQueueShorthand,
	splitQueuedMessages,
	splitQueuedRichText,
	stripDraftPrefix,
} from "../view-model/prompt/queue-input";

/** Bare words that quit (as `/<word>`) when typed alone into a session with no messages. */
const BARE_EXIT_WORDS: Record<string, true> = { exit: true, quit: true, q: true };

const APPLE_UNIVERSAL_CLIPBOARD_STAGING_ROOT = `${path.join(
	os.homedir(),
	"Library",
	"Group Containers",
	"group.com.apple.coreservices.useractivityd",
)}${path.sep}`;

const REMOTE_CLIPBOARD_STATUS =
	"Clipboard here belongs to the SSH host — use your terminal's paste shortcut to paste from your machine";

/**
 * Slash commands that may carry secrets in their arguments should never be
 * persisted to history.
 *
 * - /login accepts three callback forms (redirect URL, query string, raw auth
 *   code) — all can contain OAuth code=/state= params.
 * - /join <link> carries a 32-byte room key and optional write token.
 * - /mcp add --token <token> carries a bearer token.
 *
 * The command name is extracted the same way as parseSlashCommand() — splitting
 * on the earliest whitespace or colon — so /login:?code=... is correctly matched.
 */
export function shouldSkipHistory(slashText: string): boolean {
	if (!slashText.startsWith("/")) return false;
	const body = slashText.slice(1);
	// Match parseSlashCommand: split on earliest whitespace or colon.
	const firstWs = body.search(/\s/);
	const firstColon = body.indexOf(":");
	const sep = firstWs === -1 ? firstColon : firstColon === -1 ? firstWs : Math.min(firstWs, firstColon);
	const name = sep === -1 ? body : body.slice(0, sep);
	const hasArgs = sep !== -1;
	// /login <anything> — parseCallbackInput() accepts redirect URLs, query
	// strings (?code=...), and raw auth codes, all of which carry secrets.
	if (name === "login" && hasArgs) return true;
	// /join <link> — the link carries the 32-byte room key and write token.
	if (name === "join" && hasArgs) return true;
	if (name === "secrets" && hasArgs) return true;
	if (name === "mcp") {
		const args = body.slice(sep + 1).trim();
		return args.startsWith("add") && /--token\s/.test(args);
	}
	return false;
}

/** An image-accepting prompt in the composer's place (see `InteractiveModeContext.promptPasteTarget`). */
type PromptPasteTarget = NonNullable<InteractiveModeContext["promptPasteTarget"]>;

/** Where a pasted image lands: the main editor's attachments, or a prompt that opted into images. */
interface ImagePasteSink {
	/**
	 * Attach `image`, or the image a read still in progress yields (`null`: none came). Resolves once
	 * it is attached; false when it is not (unsupported, unreadable).
	 */
	attach(
		image: ImageContent | Promise<ImageContent | null>,
		unsupportedMessage: string,
		sourcePath?: string,
	): Promise<boolean>;
	pasteText(text: string): void;
	/** Aborted when the user cancels the paste (Esc or Ctrl+C while it holds input). */
	readonly signal?: AbortSignal;
	/** Main editor only; without it a video path lands as text. */
	attachVideo?(path: string): Promise<void>;
	/** Main editor only; without it an audio path lands as text. */
	attachAudio?(path: string): Promise<void>;
}

/** An image paste's hold on later input, until the paste is in the draft (`InputController#trackImagePaste`). */
interface PasteHold {
	/** Let input through before the paste settles: its chip is in the draft. */
	release(): void;
	/** Aborted when the user cancels the paste; the hold is released then too. */
	readonly signal: AbortSignal;
}

/** A hold kept until the paste settles: loading chips do not release it, cancelling the paste does. */
function holdUntilSettled(hold: PasteHold): PasteHold {
	return { release: () => {}, signal: hold.signal };
}

/** Longest a pasted video's probe and preview may take before its path lands as text instead. */
const VIDEO_PASTE_TIMEOUT_MS = 30_000;

/** One paste into an image-accepting prompt; `finish` delivers what it collected, in order. */
interface PromptImagePaste {
	sink: ImagePasteSink;
	finish(): void;
}

const SHELL_PROMPT_COMMAND_RE =
	/^(?:\.{0,2}\/|~\/|cd(?:\s|$)|sudo(?:\s|$)|git(?:\s|$)|bun(?:\s|$)|npm(?:\s|$)|pnpm(?:\s|$)|yarn(?:\s|$)|node(?:\s|$)|python\d*(?:\s|$)|cargo(?:\s|$)|go(?:\s|$)|make(?:\s|$)|docker(?:\s|$)|kubectl(?:\s|$))/;
const SHELL_PROMPT_OPERATOR_RE = /(?:^|\s)(?:&&|\|\||\||2>&1|[<>]{1,2})(?:\s|$)/;
const OMP_STATUS_LINE_RE = /^\s*in:\s+\d+\s+out:\s+\d+(?:\s+cache\s+\S+)?\s+t:\s+\S+\s+tok\/s:\s+\S+/m;

/** Commands whose handler owns the submitted draft, images included: Enter takes it out of the editor first. */
const DETACHED_DRAFT_COMMANDS = new Set([
	"plan",
	"vibe",
	"precise",
	"goal",
	"guided-goal",
	"tan",
	"btw",
	"omfg",
	"handoff",
	"cleanse",
]);

function looksLikePastedShellPrompt(code: string): boolean {
	const firstLine = code.split("\n", 1)[0]?.trimStart() ?? "";
	return (
		SHELL_PROMPT_COMMAND_RE.test(firstLine) ||
		SHELL_PROMPT_OPERATOR_RE.test(firstLine) ||
		OMP_STATUS_LINE_RE.test(code)
	);
}

/**
 * Length of the `$`/`$$` Python sigil, or 0 when the draft is not Python. The sigil
 * counts only once whitespace follows it: a bare `$` may still become prose such as
 * `$HOME` (#2944), so claiming Python mode before the next key would flip back.
 */
function pythonCommandPrefixLength(trimmedText: string): 0 | 1 | 2 {
	if (trimmedText.charCodeAt(0) !== 36 /* $ */) return 0;
	const prefixLength = trimmedText.charCodeAt(1) === 36 /* $ */ ? 2 : 1;
	const next = trimmedText.charCodeAt(prefixLength);
	return next === 32 || next === 9 || next === 10 || next === 13 ? prefixLength : 0;
}

/** The side question after a single leading `?`, or undefined when the draft has no such sigil. */
function parseBtwShortcutInput(text: string): string | undefined {
	const trimmed = text.trimStart();
	return trimmed[0] === "?" && trimmed[1] !== "?" ? trimmed.slice(1).trim() : undefined;
}

/** Whether the draft leads with `!!` or `$$`: a shell run kept from the model. */
function excludedShellRun(text: string): boolean {
	const trimmed = text.trimStart();
	return trimmed.startsWith("!!") || trimmed.startsWith("$$");
}

function parsePythonCommandInput(text: string): { code: string; isExcluded: boolean } | undefined {
	const trimmed = text.trimStart();
	const prefixLength = pythonCommandPrefixLength(trimmed);
	if (prefixLength === 0) return undefined;
	const code = trimmed.slice(prefixLength).trim();
	if (prefixLength === 1 && looksLikePastedShellPrompt(code)) return undefined;
	return { code, isExcluded: prefixLength === 2 };
}

/**
 * Whether the draft opens with a collapsed paste. Its submitted text then starts with the
 * paste's content, so a leading `!` or `$ ` (Markdown's `![alt](url)`) was pasted, not typed:
 * the composer showed no shell or Python mode for it.
 */
function opensWithPaste(richText: RichText | undefined): boolean {
	if (richText === undefined) return false;
	for (const part of flattenRichText(richText)) {
		if (typeof part === "string" || part.type === "md") {
			if ((typeof part === "string" ? part : part.data).trim()) return false;
			continue;
		}
		return part.type === "paste";
	}
	return false;
}

/** Whether a submitted draft runs as a `!` shell or `$` Python command rather than going out as a message. */
function isCommandDraft(text: string, richText: RichText | undefined): boolean {
	return (text.startsWith("!") || parsePythonCommandInput(text) !== undefined) && !opensWithPaste(richText);
}

/** Run a teardown abort that must never throw (Esc / Ctrl+C path). A thrown
 *  error is logged at debug instead of silently swallowed, so a failing abort
 *  stays diagnosable without disturbing teardown ordering. */
function safeAbort(label: string, fn: () => void): void {
	try {
		fn();
	} catch (err) {
		logger.debug(`Failed to abort ${label}`, { error: err instanceof Error ? err.message : String(err) });
	}
}

// Double-tap ← on an empty editor opens the Agent Hub (and, in a focused
// subagent view, ←← returns to the main session). The second tap must land
// inside this window. The lower bound rejects terminal-synthesized arrow-key
// bursts: "click to move cursor" / pointer features in iTerm2, WezTerm, kitty,
// and tmux emit several arrow keys in a single stdin read (sub-millisecond
// apart) on a stray click, which used to pop the hub with no key ever pressed.
// Three or more rapid taps are likewise treated as a burst, not a gesture. A
// deliberate human double-tap is always tens of milliseconds apart.
const LEFT_DOUBLE_TAP_MIN_GAP_MS = 40;
const LEFT_DOUBLE_TAP_MAX_GAP_MS = 500;
const ESCAPE_GESTURE_MS = 500;
/** A message held as a possible aside: `held` settles when it may go out, `pressed` on a second Enter. */
interface AsideHold {
	readonly held: Promise<unknown>;
	readonly pressed: Promise<void>;
}

// How long Enter holds a message bound for an aside: a second Enter within it steers the agent instead.
const DIRECT_DOUBLE_ENTER_MS = 400;

/** Whether `node` is `root` or lies below it. */
function containsNode(root: UiNode, node: UiNode): boolean {
	if (root === node) return true;
	for (const child of root.children()) if (containsNode(child, node)) return true;
	return false;
}

/** Clipboard reads an {@link InputController} pastes from. */
interface ClipboardReads {
	readImage: typeof readImageFromClipboard;
	readText: typeof readTextFromClipboard;
	readMacFileUrls?: typeof readMacFileUrlsFromClipboard;
	/** False when the readable clipboard is not the terminal's (SSH); omitted means local. */
	isTerminalLocal?: typeof isClipboardTerminalLocal;
}

type ReportSubmission = (result: ComposerSubmitResult) => void;

function refused(reason: Extract<ComposerSubmitResult, { status: "refused" }>["reason"]): ComposerSubmitResult {
	return { status: "refused", reason };
}

function submissionHistory(
	composer: InteractiveModeContext["composer"],
	text: string,
	richText: RichText | undefined,
	options?: { programmatic?: boolean },
): void {
	if (!shouldSkipHistory(text)) composer.addToHistory(text, richText, options);
}

export class InputController {
	constructor(
		private ctx: InteractiveModeContext,
		/** Injectable clipboard reads so tests can drive paste flows without a real clipboard. */
		private clipboard: ClipboardReads = {
			readImage: readImageFromClipboard,
			readText: readTextFromClipboard,
			readMacFileUrls: readMacFileUrlsFromClipboard,
			isTerminalLocal: isClipboardTerminalLocal,
		},
	) {}

	/** Resolve the current tiny role at use time so project/session reloads cannot leave a stale model. */
	#resolveTinyTitleLocalModelKey(): string | undefined {
		const model = resolveModelRoleValue(
			formatModelRoleAlias("tiny"),
			roleCandidatePool("tiny", this.ctx.settings, this.ctx.session.modelRegistry),
			{ settings: this.ctx.settings },
		).model;
		return model?.api === "local-inference" && isTinyLocalModelKey(model.id) ? model.id : undefined;
	}

	/** Prewarm only the local worker selected by the current tiny role. */
	prewarmTinyTitleModel(): void {
		const modelKey = this.#resolveTinyTitleLocalModelKey();
		if (modelKey) tinyTitleClient.prewarm(modelKey);
	}

	#enhancedPaste?: EnhancedPasteController;
	/** Apple's spelling service behind the composer's typo marks, autocorrect and suggestions. */
	#spelling?: MacOSSpellingProvider;
	#draftText: string | undefined;
	/** Removals of the key, input and draft hooks {@link setupKeyHandlers} installed. */
	#keyHooks: (() => void)[] = [];
	/** Extension shortcuts by canonical key id; the composer consults them after the app bindings. */
	#extensionShortcuts = new Map<string, () => void>();
	/**
	 * Settles when the latest submission (Enter or the follow-up key) has passed its input hooks.
	 * Each submission awaits the previous one's, so queue placement follows submission order.
	 */
	#submissionHookOrder: Promise<void> = Promise.resolve();
	/** Submissions (Enter or the follow-up key) the session has not admitted yet and that still dispatch locally. */
	readonly #submissionDispatches = new Set<Promise<void>>();
	// An input hook cannot await another trip through the ordered input hooks. Likewise,
	// a command launched by submit() cannot recursively submit another command, and a handler
	// of the deferred extension load cannot await a submission that waits for that load.
	readonly #submissionScope = new AsyncLocalStorage<{ active: boolean }>();
	#submitInput?: (text: string, richText: readonly RichTextPart[], report?: ReportSubmission) => Promise<void>;

	#withSubmissionScope<T>(run: () => Promise<T>): Promise<T> {
		const scope = { active: true };
		return this.#submissionScope.run(scope, async () => {
			try {
				return await run();
			} finally {
				scope.active = false;
			}
		});
	}

	#submissionBlock(): ComposerSubmitResult | undefined {
		const ctx = this.ctx;
		if (
			!ctx.shell.host ||
			ctx.isShuttingDown ||
			ctx.session.isDisposed ||
			ctx.session.isSessionTransitioning ||
			ctx.composer.isSubmitDisabled()
		)
			return refused("not-interactive");
		if (
			ctx.editorAreaDialogOpen() ||
			ctx.shell.overlays.open() ||
			ctx.linkHintsActive ||
			ctx.isAskWaiting ||
			ctx.approvalOwnsComposer ||
			ctx.composer.completing()
		)
			return refused("dialog-open");
	}

	/** Whether pasted content, or input held behind it, has yet to reach the draft. */
	#pasteInFlight(): boolean {
		return (
			this.#imagePastes > 0 ||
			this.#secretPastes > 0 ||
			this.#heldInput.length > 0 ||
			this.#pendingLargePaste !== undefined
		);
	}

	async submitComposerText(text: string): Promise<ComposerSubmitResult> {
		if (
			this.#submissionScope.getStore()?.active ||
			this.ctx.session.inDeferredExtensionLoad ||
			this.ctx.composer.isApplyingSubmitTransform
		)
			return refused("recursive");
		const submit = this.#submitInput;
		if (!submit) return refused("not-interactive");
		const blocked = this.#submissionBlock();
		if (blocked) return blocked;
		const composer = this.ctx.composer;
		// An attachment in the draft has its chip in the text; the pending lists also keep those of deleted chips.
		if (composer.text() || composer.hasPendingAttachments() || this.#pasteInFlight()) return refused("draft-present");
		const trimmed = text.trim();
		if (!trimmed) return refused("empty");
		if (isCommandDraft(trimmed, undefined)) return refused("unsupported-input");

		const result = Promise.withResolvers<ComposerSubmitResult>();
		const admitted = result.promise.then(() => {
			this.#submissionDispatches.delete(admitted);
		});
		this.#submissionDispatches.add(admitted);
		void this.#withSubmissionScope(async () => {
			try {
				await submit(text, [trimmed], result.resolve);
			} catch (error) {
				logger.error("Extension composer submission failed", { err: error });
				this.ctx.showError(error instanceof Error ? error.message : String(error));
			} finally {
				result.resolve(refused("not-admitted"));
			}
		});
		return result.promise;
	}

	/** Return the last full editor snapshot delivered by its change contract. */
	getDraftText(): string {
		return this.#draftText ?? this.ctx.composer.text();
	}

	// Tap counter for the double-← gesture; reset whenever a quiet gap
	// (>= LEFT_DOUBLE_TAP_MAX_GAP_MS) starts a fresh sequence. See
	// #detectLeftDoubleTap.
	#leftTapCount = 0;
	/** Arms the `input.confirmExit: double` gate; the tap window matches the Ctrl+C double-press. */
	#lastExitTapTime = 0;
	/** Arms the `input.confirmClear: double` gate on a non-empty draft; same window as the exit double-press. */
	#lastClearTapTime = 0;
	// Sequential index for `local://paste-N.md` references created by the large-paste
	// flow. Seeded from 0 and bumped past existing paste files.
	#pasteCounter = 0;
	// Bare command word held for a confirming second Enter (`input.bareSlashCommands`
	// outside an empty session), bound to the session it was armed in. Any other
	// submission disarms it; a session switch invalidates it, so a word armed in
	// one session can never run on a single Enter in another.
	#armedBareCommand: { text: string; sessionId: string } | undefined;
	/** The last Enter, while its message may become an aside: an empty Enter right after it calls `direct` to steer instead. */
	#asideEnter: { readonly at: number; readonly direct: () => void } | undefined;
	/** Settles when the last message held as a possible aside may go out; the next one waits for it, so they keep order. */
	#asideHold: Promise<unknown> = Promise.resolve();
	/** Image pastes not yet in the draft (clipboard reads, path loads); input meanwhile waits in {@link #heldInput}. */
	#imagePastes = 0;
	/** Cancels each image paste still in flight; Esc or Ctrl+C held behind one aborts them all. */
	readonly #imagePasteAborts = new Set<AbortController>();
	#secretPastes = 0;
	#copiedRichText:
		| { text: string; richText: readonly RichTextPart[]; images?: readonly (ImageContent | undefined)[] }
		| undefined;
	#invalidateSecretsAutocomplete: (() => void) | undefined;
	/**
	 * Keys and pastes that arrived while an image paste was not yet in the draft, or while a
	 * submission waits for the draft's attachments, replayed in order once they are. A completed
	 * enhanced (OSC 5522) paste waits here as its handover, in arrival order with the keys.
	 */
	readonly #heldInput: (InputEvent | (() => void))[] = [];
	/** Queued enhanced-paste handovers holding the composer's submissions until they run ({@link #afterHeldInput}). */
	readonly #handoverReservations = new Map<() => void, () => void>();
	/**
	 * A large paste whose menu waits for the rest of its stdin read: a submit key sent with the
	 * paste stages it instead (nobody could answer the menu before that submit).
	 */
	#pendingLargePaste: { readonly text: string; readonly lineCount: number } | undefined;
	/**
	 * Main-editor destination of one paste: a loading chip can release the hold on later input
	 * unless more parts of the same paste still need to take their places in the draft.
	 */
	#editorImageSink(hold?: PasteHold): ImagePasteSink {
		return {
			attach: (image, unsupportedMessage, sourcePath) => {
				const load = this.#beginComposerAttachment("image");
				hold?.release();
				return this.#loadPastedImage(load, image, unsupportedMessage, sourcePath);
			},
			pasteText: text => this.#pasteIntoComposer(text),
			signal: hold?.signal,
			attachVideo: path => this.#attachPastedVideo(path, hold),
			attachAudio: path => this.#attachPastedAudio(path, hold),
		};
	}

	/**
	 * Whether typed input becomes the loop prompt: only while an enabled loop has none (fresh, or
	 * paused, which clears it). Once captured, the prompt belongs to the loop; typed input steers
	 * once and `/loop <prompt>` replaces it (#7348).
	 */
	#capturesLoopPrompt(): boolean {
		return this.ctx.loopModeEnabled && !this.ctx.loopPrompt;
	}

	#abortStreamingTurn(): void {
		void this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL });
	}

	/**
	 * The opt-in `input.confirmInterrupt` gate in front of a main-turn stop: runs `stop` at once
	 * when the setting is off or the press came from the stop control (`confirmed`), else only
	 * after the dialog answers yes. The dialog belongs to the turn that opened it: that turn's
	 * `agent_end` dismisses it, so a late yes can never stop a turn started after it (loop mode).
	 */
	#confirmTurnStop(confirmed: boolean, stop: () => void): void {
		if (confirmed || !cfgConfirmInterrupt.get(this.ctx.settings)) {
			stop();
			return;
		}
		const session = this.ctx.session;
		const turnEnded = new AbortController();
		const unsubscribe = session.subscribe(event => {
			if (event.type === "agent_end") turnEnded.abort();
		});
		this.ctx
			.showHookConfirm(
				"Stop current turn?",
				"This interrupts the agent's running turn.",
				{ signal: turnEnded.signal },
				{ kind: "user" },
			)
			.then(
				yes => {
					if (yes && !turnEnded.signal.aborted && this.ctx.session === session) stop();
				},
				error => logger.warn("Stop confirmation failed; the turn keeps running", { error: String(error) }),
			)
			.finally(unsubscribe);
	}

	/** Paste `text` read from the clipboard into the composer: one big enough to collapse goes through the large-paste flow. */
	#pasteIntoComposer(text: string): void {
		if (!this.#handleComposerTextPaste(text)) this.ctx.composer.insertText(text.replace(/\r\n?/g, "\n"));
	}

	#handleComposerTextPaste(raw: string, inBand = false): boolean {
		const text = raw.replace(/\r\n?/g, "\n");
		const cached = this.#clipboardDocument(text);
		if (cached) {
			void this.#pasteClipboardDocument(cached.richText, cached.images);
			return true;
		}
		const spans = isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings)) ? detectPastedSecrets(text) : [];
		if (spans.length > 0) {
			void this.#duringProtectedPaste(async () => {
				const sessionId = this.ctx.session.sessionId;
				const rich = await this.#namePastedSecrets(text, spans);
				if (this.ctx.session.sessionId !== sessionId) return;
				if (collapsesPaste(text)) {
					const lineCount = text.split("\n").length;
					if (this.#largePasteOpensMenu(lineCount)) await this.presentLargePasteMenu(rich, lineCount);
					else this.ctx.composer.insertTextAttachment(rich);
				} else {
					this.ctx.composer.insertRichText(rich);
				}
			});
			return true;
		}
		if (!collapsesPaste(text)) return false;
		const lineCount = text.split("\n").length;
		if (!inBand) {
			this.handleLargePaste(text, lineCount);
			return true;
		}
		if (!this.#largePasteOpensMenu(lineCount)) return false;
		const pending = { text, lineCount };
		this.#pendingLargePaste = pending;
		queueMicrotask(() => {
			if (this.#pendingLargePaste !== pending) return;
			this.#pendingLargePaste = undefined;
			void this.presentLargePasteMenu(text, lineCount);
		});
		return true;
	}

	async #duringProtectedPaste<T>(operation: () => Promise<T>): Promise<T | undefined> {
		this.#secretPastes++;
		try {
			return await operation();
		} catch (error) {
			const reason = error instanceof CredentialVaultLockedError ? `: ${error.message}` : "";
			this.ctx.showWarning(`The paste could not be protected and was not inserted${reason}`);
			return undefined;
		} finally {
			if (--this.#secretPastes === 0) this.#replayHeldInput();
		}
	}

	async #namePastedSecrets(text: string, spans: readonly DetectedSecretSpan[]): Promise<readonly RichTextPart[]> {
		const session = this.ctx.session;
		const sessionId = session.sessionId;
		const store = await session.userSecretStore.catch(() => undefined);
		const lock = currentTheme().symbols.symbol("chip.secret");
		// Each distinct value's atom, or `undefined` once the user said it is not a secret.
		const decided = new Map<string, Extract<RichTextAtom, { type: "secret" }> | undefined>();
		const activeIds = new Set(session.obfuscator?.getNamedSecrets().map(entry => entry.id));
		const total = new Set(spans.map(span => span.value)).size;
		const parts: RichTextPart[] = [];
		let end = 0;
		for (const span of spans) {
			if (session.sessionId !== sessionId) return [];
			let atom = decided.get(span.value);
			if (!decided.has(span.value)) {
				const activeId = session.obfuscator?.findNamedSecretIdByValue(span.value);
				const existingId = activeId ?? store?.findIdByValue(span.value);
				if (existingId) {
					const info = session.obfuscator?.describeNamedSecret(existingId);
					if (!info) await session.registerNamedSecret(existingId, span.value);
					atom = { type: "secret", id: existingId, n: info?.n, ephemeral: info?.ephemeral };
					this.ctx.showStatus(
						`Reused secret ${numberedChipLabel(lock, info?.ephemeral ? (info.n ?? 1) : existingId)}`,
					);
				} else {
					const progress = total > 1 ? ` (${decided.size + 1}/${total})` : "";
					const answer = await this.ctx.showSecretPastePrompt({
						title: `Secret detected${progress}`,
						secret: { kind: span.label, length: span.value.length, ...secretEnds(span.value) },
						validate: name => {
							if (!store) return "Can't save here; clear the name";
							if (!normalizeSecretId(name)) return "Letters, digits, . - _";
							if (isUnsafeSecretName(name, span.value)) return "Name gives the secret away";
							return undefined;
						},
					});
					if (session.sessionId !== sessionId) return [];
					if (answer?.kind === "plain") {
						decided.set(span.value, undefined);
						continue;
					}
					let id = answer?.name ? normalizeSecretId(answer.name) : undefined;
					if (id && store?.has(id) && store.get(id) !== span.value) {
						const overwrite = await this.ctx.showHookConfirm(
							"Overwrite secret?",
							`Secret "@s:${id}" already exists. Replace its stored value?`,
							undefined,
							{ kind: "user" },
						);
						if (session.sessionId !== sessionId) return [];
						if (!overwrite) id = undefined;
					}
					if (id && store) {
						store.set(id, span.value);
						await session.registerNamedSecret(id, span.value);
						this.invalidateSecretsAutocomplete();
						atom = { type: "secret", id };
						this.ctx.showStatus(`Saved secret @s:${id}`);
					} else {
						let ephemeralId = generateEphemeralSecretId(activeIds);
						while (store?.has(ephemeralId)) {
							activeIds.add(ephemeralId);
							ephemeralId = generateEphemeralSecretId(activeIds);
						}
						const { n } = await session.registerNamedSecret(ephemeralId, span.value, { ephemeral: true });
						activeIds.add(ephemeralId);
						atom = { type: "secret", id: ephemeralId, n, ephemeral: true };
						this.ctx.showStatus(`Protected as ephemeral ${numberedChipLabel(lock, n ?? 1)} (this session only)`);
					}
				}
				decided.set(span.value, atom);
			}
			// Not a secret: the value stays in the plain text sliced before the next span.
			if (!atom) continue;
			if (span.start > end) parts.push(text.slice(end, span.start));
			parts.push(atom);
			end = span.end;
		}
		if (end < text.length) parts.push(text.slice(end));
		return parts;
	}

	/** Clear the composer draft and its attachments, recording `historyText` (the submission) for Up. */
	#clearDraft(historyText?: string, richText?: readonly RichTextPart[]): void {
		if (historyText !== undefined && !shouldSkipHistory(historyText)) {
			this.ctx.composer.addToHistory(historyText, richText);
		}
		this.ctx.composer.setRichText([], []);
	}

	/**
	 * Hands a failed submission back to the editor (images first, then the collapsed text so
	 * chip tokens survive) and reports the error, so the user can retry the draft.
	 */
	#restoreFailedSubmission(
		rich: RichText,
		images: readonly ImageContent[] | undefined,
		imageLinks: readonly (string | undefined)[] | undefined,
		error: unknown,
	): void {
		restoreDetachedDraft(this.ctx.composer, rich, images, imageLinks);
		this.ctx.showError(error instanceof Error ? error.message : String(error));
	}

	/**
	 * Dispatches `text` as a steering prompt (queued behind a running turn, sent directly when idle).
	 * The forwarding callback shares the draft recovery path with dispatch.
	 */
	async #promptSteer(
		text: string,
		richText: readonly RichTextPart[] | undefined,
		images: ImageContent[] | undefined,
		imageLinks: readonly (string | undefined)[] | undefined,
		onForwarded: (forwarded: boolean) => void,
		onError?: () => void,
		audios?: AudioContent[],
		programmatic?: PromptOptions,
	): Promise<void> {
		try {
			const forwarded = await this.ctx.withLocalSubmission(
				text,
				() =>
					this.ctx.session.prompt(text, { streamingBehavior: "steer", images, audios, richText, ...programmatic }),
				{ imageCount: images?.length ?? 0, richText },
			);
			onForwarded(forwarded);
		} catch (error) {
			if (programmatic) this.ctx.showError(error instanceof Error ? error.message : String(error));
			else this.#restoreFailedSubmission(richText ?? text, images, imageLinks, error);
			onError?.();
		}
	}

	/**
	 * Records a handled builtin slash command in history. Returns the prompt text to continue
	 * with (the input itself when unhandled, the remainder a command returned), or `undefined`
	 * when the command consumed the input.
	 */
	#settleSlashCommand(
		text: string,
		result: string | boolean,
		richText?: readonly RichTextPart[],
		options?: { programmatic?: boolean },
	): string | undefined {
		if (result === false) return text;
		submissionHistory(this.ctx.composer, text, richText, options);
		return result === true ? undefined : result;
	}

	/** Whether the composer's field holds keyboard focus. */
	#composerFocused(): boolean {
		return this.ctx.shell.focused() === this.ctx.composer.field;
	}

	/** Whether an extension select, input or editor dialog in the composer's place holds focus. */
	#hookDialogFocused(): boolean {
		const focused = this.ctx.shell.focused();
		if (!focused) return false;
		return [this.ctx.hookEditor, this.ctx.hookSelector, this.ctx.hookInput].some(
			handle => handle !== undefined && !handle.closed && containsNode(handle.node, focused),
		);
	}

	/**
	 * Wire the composer's key bindings and paste handling, the app-wide shortcuts, input
	 * interception (link hints, enhanced paste) and draft tracking. Re-running replaces the
	 * earlier wiring.
	 */
	setupKeyHandlers(): void {
		for (const remove of this.#keyHooks.splice(0)) remove();
		const composer = this.ctx.composer;
		this.#draftText ??= composer.text();
		this.#keyHooks.push(
			composer.addKeyHandler(key => this.#onComposerKey(key)),
			composer.addPasteHandler(paste => this.#onComposerPaste(paste)),
			this.ctx.addGlobalKeyHandler(key => this.#onGlobalKey(key)),
			this.ctx.interceptInput(event => this.#stagePendingPaste(event)),
			// Newest interceptor first: a tag letter typed in link-hint mode reaches nothing else.
			this.ctx.interceptInput(event => this.#handleLinkHintInput(event)),
			// Input arriving while an image paste lands waits for it, ahead of every other hook.
			this.ctx.interceptInput(this.#holdInput),
			composer.addActionHandler(act => this.#onComposerAction(act)),
			createRoot(dispose => {
				effect(() => {
					const text = composer.text();
					untrack(() => this.#onDraftChange(text));
				});
				return dispose;
			}),
		);
		const settingsOf = () => this.ctx.settings;
		this.#keyHooks.push(
			composer.addDecorator(
				magicKeywordDecorator(
					() => enabledMagicKeywords(settingsOf()),
					() => cfgMotionResolved.get(settingsOf()).effects,
				),
			),
			attachSpelling(composer, (this.#spelling ??= new MacOSSpellingProvider()), {
				features: () => ({
					typoDetection: cfgSpellingTypoDetection.get(settingsOf()),
					autocorrect: cfgSpellingAutocorrect.get(settingsOf()),
				}),
				isSuggestionsKey: key => this.ctx.keybindings.matches(key, "tui.editor.spellingSuggestions"),
			}),
			attachQueueShorthand(composer, () => currentTheme().symbols.symbol("nav.selected")),
		);
		// A `/skill:<name>` of a known skill shows as a chip linking to its SKILL.md; a `^provider/id`
		// mention of a taggable model as a model chip; an agent or session URL under its name.
		composer.setRichTextParser({
			mentionHost: this.ctx.session.mentionHost,
			resolveSkill: name => this.ctx.skillCommands.get(getSkillSlashCommandName({ name }))?.filePath,
			resolveModel: selector => this.ctx.session.resolveModelMention(selector),
			resolveSecret: id => {
				if (!isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings))) return false;
				const info = this.ctx.session.obfuscator?.describeNamedSecret(id);
				return info ? { type: "secret", id, n: info.n, ephemeral: info.ephemeral } : true;
			},
		});
		this.#keyHooks.push(() => composer.setRichTextParser(undefined));
		// Images restored without a link (a recalled or returned draft) get their chip link back.
		composer.setImageLinkResolver(images => materializeImageChipLinks(images, this.ctx.sessionManager));
		// Push-to-talk uses its own binding, separate from the STT toggle.
		composer.setSpaceHold(
			this.ctx.keybindings.keysFor("app.stt.pushToTalk").map(canonicalKeyId),
			this.ctx.dictationSpaceHold(composer),
		);
		this.registerExtensionShortcuts();
		this.#setupEnhancedPaste();
	}

	/**
	 * The composer's app bindings, consulted before its own editing keys while it has focus. Order
	 * matters where a user binds one chord to several actions: the first match below wins.
	 */
	#onComposerKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const km = this.ctx.keybindings;
		const empty = this.ctx.composer.text().trim() === "";
		// Left-arrow on an empty editor: the agent-hub double-tap gesture (in a focused subagent
		// view, ←← returns to the main session). Plain "left" only.
		if (key.id === "left" && empty) {
			this.#handleLeftAtStart();
			return true;
		}
		if (empty && key.kind === "press") {
			if (key.id === "f" && this.ctx.canFollowUpBtw()) {
				this.ctx.handleBtwFollowUpKey();
				return true;
			}
			if (key.id === "c" && this.ctx.canCopyBtw()) {
				void this.ctx.handleBtwCopyKey();
				return true;
			}
			if (km.matches(key, "tui.input.tab") && this.ctx.handleBtwTabKey()) return true;
		}
		if (km.matches(key, "app.clipboard.pasteImage")) {
			void this.handleImagePaste();
			return true;
		}
		if (km.matches(key, "app.clipboard.pasteTextRaw")) {
			void this.handleClipboardTextRawPaste();
			return true;
		}
		if (km.matches(key, "app.model.selectTemporary")) {
			this.ctx.showModelSelector({ temporaryOnly: true });
			return true;
		}
		if (km.matches(key, "app.display.reset")) {
			// Explicit user gesture: re-query the terminal background once so a mid-session
			// light/dark switch is picked up even without Mode 2031 notifications (#5352).
			this.ctx.resetDisplayAfterAppearanceRefresh();
			return true;
		}
		if (km.matches(key, "app.suspend")) {
			this.handleCtrlZ();
			return true;
		}
		if (km.matches(key, "app.model.select")) {
			this.ctx.showModelSelector();
			return true;
		}
		// Backward before forward: Shift+Ctrl+P must not read as Ctrl+P.
		if (km.matches(key, "app.model.cycleBackward")) {
			void this.cycleRoleModel("backward");
			return true;
		}
		if (km.matches(key, "app.model.cycleForward")) {
			void this.cycleRoleModel("forward");
			return true;
		}
		if (km.matches(key, "app.thinking.cycle") && !this.ctx.composer.completing()) {
			this.cycleThinkingFromComposer();
			return true;
		}
		// An open completion popup takes Esc first (#1655), and Vim takes it to leave Insert or
		// Visual mode; only then is Esc the interrupt.
		if (km.matches(key, "app.interrupt") && !this.ctx.composer.completing() && !this.#vimHoldsEscape()) {
			// A draft addressed to an agent drops its address first; the next Esc interrupts.
			if (!this.ctx.composer.clearAddress()) this.handleInterrupt();
			return true;
		}
		if (km.matches(key, "app.clear")) {
			this.handleCtrlC();
			return true;
		}
		if (km.matches(key, "app.exit")) {
			// The default exit chord doubles as forward-delete: with text in the draft it deletes.
			if (this.ctx.composer.text() !== "" && km.matches(key, "tui.editor.deleteCharForward")) {
				this.ctx.composer.deleteCharForward();
				return true;
			}
			this.handleCtrlD();
			return true;
		}
		if (km.matches(key, "app.message.dequeue")) {
			this.handleDequeue();
			return true;
		}
		if (km.matches(key, "app.clipboard.copyPrompt")) {
			this.handleCopyPrompt();
			return true;
		}
		// Custom bindings keep precedence over retry so the default Alt+R does not steal them.
		const custom = this.#customKeyHandler(key);
		if (custom) {
			custom();
			return true;
		}
		if (km.matches(key, "app.retry")) {
			void this.handleRetry();
			return true;
		}
		return false;
	}

	/** The app's action shortcuts and the extension shortcuts, in precedence order. */
	#customKeyHandler(key: KeyEvent): (() => void) | undefined {
		const km = this.ctx.keybindings;
		const actions: [Keybinding, () => void][] = [
			["app.plan.toggle", () => void this.ctx.handlePlanModeCommand()],
			["app.session.new", () => void this.ctx.handleNewCommand()],
			["app.session.tree", () => void this.ctx.showTreeSelector()],
			["app.session.fork", () => void this.ctx.showUserMessageSelector()],
			["app.session.resume", () => this.ctx.showSessionSelector()],
			["app.message.followUp", () => void this.handleFollowUp()],
			["app.stt.toggle", () => void this.ctx.handleSTTToggle()],
			["app.live.toggle", () => void this.ctx.handleLiveCommand()],
			["app.clipboard.copyLine", () => this.handleCopyCurrentLine()],
			// A modifier chord, not a bare letter: it sends text into the main session, mid-run if it is working.
			["app.btw.inject", () => this.ctx.handleBtwInjectKey()],
			["app.btw.fold", () => this.ctx.handleBtwFoldKey()],
			["app.agents.hub", () => this.ctx.showAgentHub({ trayFirst: true })],
			["app.session.observe", () => this.ctx.showAgentHub()],
		];
		for (const [action, handler] of actions) if (km.matches(key, action)) return handler;
		return key.kind === "release" ? undefined : this.#extensionShortcuts.get(key.id);
	}

	/** Vim keeps Esc while it means "leave Insert/Visual mode"; a quiet Normal mode gives it back. */
	#vimHoldsEscape(): boolean {
		return this.ctx.composer.vimConsumesEscape();
	}

	/** Shift+Tab, Tab's way back: from the composer to the ask waiting above it, else the effort cycle. */
	cycleThinkingFromComposer(): void {
		if (this.ctx.focusAsk()) return;
		hintUsage.record("effort");
		this.cycleThinkingLevel();
	}

	/** Apply a level picked in Tern's effort menu to the session being viewed. */
	setThinkingFromComposer(value: string | undefined): void {
		const level = value === undefined ? undefined : parseConfiguredThinkingLevel(value);
		const viewed = this.ctx.viewSession;
		if (level === undefined || !viewed.getAvailableEffortSelectors().includes(level)) return;
		viewed.setThinkingLevel(level);
		this.ctx.statusLine.refresh();
		this.ctx.updateEditorBorderColor();
	}

	/** Editor actions outside the status bar. */
	#onComposerAction(act: string): boolean {
		if (act === "interrupt") {
			this.handleStop();
			return true;
		}
		if (act === BACK_ACTION) {
			this.handleInterrupt({ confirmed: true });
			return true;
		}
		if (act === CANCEL_COMPACTION_ACTION) {
			if (!this.ctx.viewSession.cancelPendingColdCompaction?.()) return false;
			this.ctx.syncComposerState();
			return true;
		}
		// The viewing header: an ancestor crumb, or back to main.
		if (act.startsWith(FOCUS_ACTION)) {
			this.#focusResolvedAgent(act.slice(FOCUS_ACTION.length));
			return true;
		}
		return false;
	}

	/**
	 * App-wide shortcuts: keys nothing on the focus path took (the composer's own bindings run
	 * first while it has focus). They act on the main transcript and editor, so an overlay that
	 * covers them defers them.
	 */
	#onGlobalKey(key: KeyEvent): boolean {
		if (key.kind === "release") return false;
		const km = this.ctx.keybindings;
		if (key.id === "ctrl+shift+d") {
			void this.ctx.showDebugSelector();
			return true;
		}
		// A focused text prompt (OAuth key entry, the hook editor, an image-accepting form note) takes a
		// clipboard paste too.
		if (km.matches(key, "app.clipboard.pasteImage")) {
			const focused = this.ctx.shell.focused();
			if (!focused) return false;
			if (focused.kind !== "input" && focused.kind !== "editor" && !this.#focusedPromptPasteTarget()) return false;
			void this.handleImagePaste();
			return true;
		}
		if (this.ctx.shell.overlays.open()) return false;
		if (km.matches(key, "app.thinking.toggle")) {
			this.toggleThinkingBlockVisibility();
			return true;
		}
		if (km.matches(key, "app.history.search")) {
			this.ctx.showHistorySearch();
			return true;
		}
		if (km.matches(key, "app.editor.external")) {
			if (this.#hookDialogFocused()) return false;
			void this.openExternalEditor();
			return true;
		}
		if (km.matches(key, "app.local.open")) {
			if (this.#hookDialogFocused()) return false;
			void this.openLocalFilePicker();
			return true;
		}
		if (km.matches(key, "app.tools.toggleVisibility")) {
			this.cycleToolActivity();
			return true;
		}
		if (km.matches(key, "app.display.reset")) {
			this.ctx.resetDisplayAfterAppearanceRefresh();
			return true;
		}
		// `app.tools.expand` (Ctrl+O) toggles the transcript's tool-output preview from any focus,
		// so a truncated edit stays expandable while an approval prompt or a select dialog holds the
		// keyboard (#7837); a focused view that rebinds it (the tree filter, an ask's question)
		// takes it first.
		if (km.matches(key, "app.tools.expand")) {
			this.toggleToolOutputExpansion();
			return true;
		}
		return false;
	}

	/**
	 * A submit key sent in the same read as a menu-sized paste stages the paste before it
	 * submits: nobody could have answered the menu in between.
	 */
	#stagePendingPaste(event: InputEvent): boolean {
		const pending = this.#pendingLargePaste;
		if (
			pending &&
			event.type === "key" &&
			event.key.afterPaste &&
			event.key.raw !== "\n" &&
			this.ctx.keybindings.matches(event.key, "tui.input.submit")
		) {
			this.#pendingLargePaste = undefined;
			this.ctx.composer.insertTextAttachment(pending.text);
		}
		return false;
	}

	async #recoverStagedRtfdText(pastedPath: string): Promise<string | undefined> {
		try {
			const fileUrls = (await this.clipboard.readMacFileUrls?.()) ?? [];
			if (fileUrls.length !== 1 || fileUrls[0] !== pastedPath) return undefined;
			const text = await this.clipboard.readText();
			if (text.length === 0) return undefined;
			const currentFileUrls = (await this.clipboard.readMacFileUrls?.()) ?? [];
			return currentFileUrls.length === 1 && currentFileUrls[0] === pastedPath ? text : undefined;
		} catch {
			return undefined;
		}
	}

	/**
	 * A paste into the composer, however it got there (the terminal's bracketed paste, an
	 * enhanced paste's text, a dialog or an extension handing one over): an empty one is the
	 * terminal's cue that the clipboard holds an image (#3601), explicit image or video paths
	 * attach (#3506), and a menu-sized one waits for the large-paste menu. Anything else is the
	 * composer's own paste: typed, or collapsed into a text chip.
	 */
	#onComposerPaste(paste: PasteEvent): boolean {
		const content = paste.text;
		if (this.#handleComposerTextPaste(content, true)) return true;
		if (!content) {
			void this.handleImagePaste();
			return true;
		}
		const pastedPaths =
			process.platform === "darwin" && this.#clipboardIsTerminalLocal() && /\.rtfd["']?\s*$/i.test(content)
				? extractPastePathsFromText(content)
				: undefined;
		if (
			pastedPaths?.length === 1 &&
			/\.rtfd$/i.test(pastedPaths[0]) &&
			pastedPaths[0].startsWith(APPLE_UNIVERSAL_CLIPBOARD_STAGING_ROOT)
		) {
			const pastedPath = pastedPaths[0];
			void this.#trackImagePaste(async () => {
				const text = await this.#recoverStagedRtfdText(pastedPath);
				this.#pasteIntoComposer(text ?? content);
			});
			return true;
		}
		const paths = extractImagePastePathsFromText(content);
		if (!paths) return false;
		if (paths.length === 1) void this.handleImagePathPaste(paths[0]!);
		else void this.#pasteImageIntoFocus(sink => this.#pasteImagePaths(paths, sink), { holdUntilSettled: true });
		return true;
	}

	/**
	 * Holds key and paste input while an image paste is not yet in the draft (see
	 * {@link #trackImagePaste}), and while a submission waits for the draft's attachments.
	 */
	readonly #holdInput = (event: InputEvent): boolean => {
		if (event.type !== "key" && event.type !== "paste") return false;
		if (this.#imagePasteAborts.size > 0 && event.type === "key" && event.key.kind === "press") {
			const id = event.key.id;
			if (id === "escape" || id === "ctrl+c") {
				// Cancels the pastes that hold input: unloaded paths land as text, and held input
				// (keys, bracketed and enhanced pastes alike) resumes.
				for (const abort of this.#imagePasteAborts) abort.abort();
				return true;
			}
		}
		return this.#holdIfHeld(event);
	};

	/**
	 * Hand a completed enhanced paste over now, or after the input held before it: it lands in
	 * arrival order with keys, and reaches a protected paste's own dialog at once, as keys do. A
	 * queued handover holds the composer's submissions, so a Send click waits until it is placed.
	 */
	#afterHeldInput(paste: () => void): void {
		const handover = (): void => {
			const reserved = this.#handoverReservations.get(handover);
			this.#handoverReservations.delete(handover);
			try {
				paste();
			} finally {
				reserved?.();
			}
		};
		// Queued ahead of any submission still waiting: a Send click after it waits until it is placed.
		const reserves = !this.ctx.composer.waitingForAttachments();
		if (!this.#holdIfHeld(handover)) {
			paste();
			return;
		}
		if (reserves) this.#handoverReservations.set(handover, this.ctx.composer.reserveAttachments());
	}

	/** Queue `entry` behind the held input when input is held (see {@link #holdInput}). */
	#holdIfHeld(entry: InputEvent | (() => void)): boolean {
		const composer = this.ctx.composer;
		if (this.#secretPastes > 0 && this.#hookDialogFocused()) return false;
		if (
			this.#secretPastes === 0 &&
			this.#imagePastes === 0 &&
			!composer.waitingForAttachments() &&
			this.#heldInput.length === 0
		)
			return false;
		this.#heldInput.push(entry);
		if (this.#secretPastes === 0 && this.#imagePastes === 0 && this.#heldInput.length === 1) {
			void composer.whenAttached().then(() => this.#replayHeldInput());
		}
		return true;
	}

	/**
	 * Track an image paste: keys and pastes arriving before it settles, or before it releases its
	 * hold (its chip is in the draft), are held and replayed in order afterwards, so an Enter typed
	 * right after the paste submits with the image attached. Esc or Ctrl+C while it holds input
	 * cancels it through `hold.signal` and releases the hold.
	 */
	#trackImagePaste<T>(paste: (hold: PasteHold) => Promise<T>): Promise<T> {
		this.#imagePastes++;
		let holding = true;
		const abort = new AbortController();
		this.#imagePasteAborts.add(abort);
		const hold: PasteHold = {
			release: () => {
				if (!holding) return;
				holding = false;
				this.#imagePasteAborts.delete(abort);
				// Replayed after the rest of the paste lands in the draft (an HTML paste's text).
				if (--this.#imagePastes === 0) queueMicrotask(() => this.#replayHeldInput());
			},
			signal: abort.signal,
		};
		abort.signal.addEventListener("abort", hold.release, { once: true });
		const pasted = paste(hold);
		pasted.then(hold.release, hold.release);
		return pasted;
	}

	/**
	 * Replay held input through the hooks after the hold, then the focus path; a new image paste
	 * holds the rest again, as does a submission that waits for the draft's attachments.
	 */
	#replayHeldInput(): void {
		const composer = this.ctx.composer;
		while (this.#secretPastes === 0 && this.#imagePastes === 0 && this.#heldInput.length > 0) {
			// A handover that holds the submission was queued before it, and so was everything ahead of it: that
			// prefix goes first, as the submission waits for the handover. Later input waits for the submission.
			const aheadOfSubmit = this.#handoverReservations.size > 0;
			if (!aheadOfSubmit && composer.waitingForAttachments()) {
				void composer.whenAttached().then(() => this.#replayHeldInput());
				return;
			}
			const held = this.#heldInput.shift()!;
			if (typeof held === "function") {
				held();
				// A large paste opens its menu in a microtask: the input after it goes to that menu.
				if (this.#pendingLargePaste) {
					queueMicrotask(() => this.#replayHeldInput());
					return;
				}
			} else this.ctx.shell.input(held, { after: this.#holdInput });
		}
	}

	/**
	 * The Stop control (the composer's, the working row's). Viewing a subagent, it stops that agent's
	 * turn and nothing else. On the main session it is the interrupt; an explicit stop skips
	 * `input.confirmInterrupt`.
	 */
	handleStop(): void {
		const id = this.ctx.focusedAgentId;
		if (id) void this.stopAgent(id, this.ctx.viewSession);
		else this.handleInterrupt({ confirmed: true });
	}

	/** Stop subagent `id`'s turn. Messages still queued for it come back unsent, ahead of the draft. */
	async stopAgent(id: string, session: AgentViewSession): Promise<void> {
		try {
			await Promise.all([
				session.withdrawQueuedInput().then(unsent => this.#returnUnsent(id, session, unsent)),
				session.abort({ reason: USER_INTERRUPT_LABEL }),
			]);
			if (this.ctx.viewSession === session) this.ctx.clearIdleAgentRow();
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	#returnUnsent(id: string, session: AgentViewSession, unsent: RestoredQueuedMessage[]): void {
		for (const { text, images } of unsent) {
			this.ctx.locallySubmittedUserSignatures.delete(`${text}\u0000${images?.length ?? 0}`);
		}
		if (this.ctx.viewSession === session) {
			this.#restoreEntriesToEditor(unsent);
		} else if (unsent.length > 0) {
			// Not every one was typed in this composer: a collab guest's was not.
			for (const { text, richText } of unsent) this.ctx.composer.addToHistory(text, richText);
			this.#warnUnsent(id);
		}
	}

	/** For a message to agent `id` that comes back while another view is open: that view's editor would send it elsewhere. */
	#warnUnsent(id: string): void {
		this.ctx.showWarning(`A message to ${id} was not sent. Press Up in an empty editor to recall it.`);
	}

	/** The interrupt (Esc in the composer, Stop on the main session): cancels side panels, maintenance, the loop, the turn; twice on an empty draft, the rewind. */
	handleInterrupt(options?: { readonly confirmed?: boolean }): void {
		const confirmed = options?.confirmed === true;
		// `/mcp test` advertises Esc until each owner's post-settlement grace expires.
		// Cancel every overlapping test before any main-turn or side-channel action.
		if (this.ctx.mcpTestEscapeHandlers.size > 0) {
			// One Esc cancels every advertised /mcp test and consumes the ownership;
			// the next Esc must reach the actions below instead of being swallowed
			// by a stale registration or grace timer.
			const handlers = [...this.ctx.mcpTestEscapeHandlers];
			this.ctx.mcpTestEscapeHandlers.clear();
			for (const handler of handlers) handler();
			return;
		}

		// Side-channel panels own Esc for cancellation or closing before
		// loop mode, maintenance, or the underlying main turn.
		// Active context maintenance owns Esc: compaction and retry backoff advertise
		// "(esc to cancel)". Dispatch on live session state instead of
		// swapping Esc handlers — interleaved start/end events used
		// to clobber the single saved-handler slot (auto-compaction start
		// → /compact → auto end → manual finally), leaving Esc wired to a
		// stale no-op closure until restart.
		//
		// While a subagent is focused, Esc honors the advertised view action
		// ("Esc returns to main") instead of cancelling maintenance —
		// accidentally killing a focused subagent's compaction on the way out
		// was #2819. The auto-maintenance loaders relabel their hint to match
		// (see EventController). Main-session maintenance still owns Esc and
		// stays cancellable from the main view (manual compaction is main-only).
		if (this.ctx.hasActiveBtw() && this.ctx.handleBtwEscape()) {
			return;
		}
		if (this.ctx.handleTangentEscape()) {
			return;
		}
		if (this.ctx.hasActiveOmfg() && this.ctx.handleOmfgEscape()) {
			return;
		}
		if (this.ctx.hasActiveCleanse() && this.ctx.handleCleanseEscape()) {
			return;
		}
		if (this.ctx.dismissCommandReport()) {
			return;
		}
		// Command output queued mid-turn is hidden, not dropped: it still enters the transcript at the settle.
		if (this.ctx.dismissDeferredCommandOutput()) {
			return;
		}

		if (!this.ctx.focusedAgentId) {
			const viewSession = this.ctx.viewSession;
			let aborted = false;
			if (viewSession.isCompacting || this.ctx.session.isBackgroundCompacting) {
				safeAbort("compaction", () => viewSession.abortCompaction());
				aborted = true;
			}
			if (viewSession.isRetrying) {
				const cancelRetry = (): void => safeAbort("retry", () => viewSession.abortRetry());
				// A retry whose request already runs is the turn: cancelling it stops the turn, so it asks first.
				if (viewSession.isRetryRequestInFlight) this.#confirmTurnStop(confirmed, cancelRetry);
				else cancelRetry();
				aborted = true;
			}
			if (aborted) return;
		}

		if (vocalizer.isSpeaking()) {
			// Playback from the completed response can overlap the next agent
			// turn. Silence it before interrupting any ongoing main-turn work.
			vocalizer.clear();
			this.ctx.lastEscapeTime = 0;
			return;
		}

		if (this.ctx.loopModeEnabled) {
			// Esc suspends the loop even mid-iteration: abort the live turn,
			// then drop the captured prompt so the 800ms auto-resubmit never
			// fires. Loop stays enabled (paused) — the next manual prompt
			// resumes with a new body.
			const pause = (): void => {
				if (this.ctx.session.isStreaming) {
					this.#abortStreamingTurn();
				}
				this.ctx.pauseLoop();
				this.ctx.cancelPendingSubmission();
				// A setup cancelled before its turn starts emits no `agent_end`: hand the queue back here.
				this.#restoreYieldCompactionOnStop();
			};
			if (this.ctx.session.isStreaming) this.#confirmTurnStop(confirmed, pause);
			else pause();
			return;
		}
		if (this.ctx.focusedAgentId) {
			// Esc never interrupts the focused agent's turn: clear typed text,
			// else return the view to the main session. The Stop control
			// (handleStop) or an empty steer-flush submit interrupts it.
			if (this.ctx.composer.text().trim()) {
				this.ctx.composer.setText("");
			} else {
				void this.ctx.unfocusSession();
			}
			return; // double-escape backtrack (/tree, /branch) stays main-only
		}
		if (this.ctx.collabGuest) {
			// Guest Esc: ask the host to interrupt its agent; the local replica
			// session is never streaming, so the native abort path below would
			// no-op.
			if (this.ctx.collabGuest.state?.isStreaming || this.ctx.working === "turn") {
				this.ctx.collabGuest.sendAbort();
			}
			return;
		}
		if (this.ctx.working === "turn" && this.ctx.cancelPendingSubmission()) {
			this.#restoreYieldCompactionOnStop();
			return;
		}
		// The run is paused and only outside work (background jobs, child agents,
		// peer messages) can resume it; its row stays mounted, so this is checked
		// before the loader's abort.
		const awaitingAsyncWork = this.ctx.eventController.isAwaitingAsyncWork();
		if (this.ctx.working === "turn" && !awaitingAsyncWork) {
			if (this.ctx.session.hasPendingYieldAsk && this.ctx.cancelAsk()) {
				this.ctx.lastEscapeTime = 0;
				return;
			}
			this.#confirmTurnStop(confirmed, () => {
				if (this.ctx.working !== "turn") return;
				// A turn the model has not answered yet — not even its first reasoning token — is
				// withdrawn rather than left as an empty reply: its prompt returns to the editor,
				// as a cancelled submission would. Queued input comes back ahead of the abort, so
				// the rewind's queue clear cannot drop it.
				if (this.ctx.restoreUnstartedTurn(() => this.#withdrawQueuedMessages({ forInterrupt: true }))) return;
				this.restoreQueuedMessagesToEditor({ abort: true });
			});
		} else if (this.ctx.session.isBashRunning) {
			this.ctx.session.abortBash();
		} else if (this.ctx.isBashMode) {
			this.ctx.composer.setText("");
			this.ctx.isBashMode = false;
			this.ctx.updateEditorBorderColor();
		} else if (this.ctx.session.isEvalRunning) {
			this.ctx.session.abortEval();
		} else if (this.ctx.isPythonMode) {
			this.ctx.composer.setText("");
			this.ctx.isPythonMode = false;
			this.ctx.updateEditorBorderColor();
		} else if (this.ctx.isBtwMode) {
			this.ctx.composer.setText("");
			this.ctx.isBtwMode = false;
			this.ctx.updateEditorBorderColor();
		} else if (awaitingAsyncWork) {
			// End the wait: the run ends now. The jobs keep running; their results
			// land in context for the next prompt instead of starting a turn.
			void this.ctx.eventController.stopAwaitingAsyncWork();
		} else if (this.ctx.session.isStreaming) {
			this.#confirmTurnStop(confirmed, () => {
				if (this.ctx.session.isStreaming) this.#abortStreamingTurn();
			});
		} else if (this.ctx.cancelAsk()) {
			// No turn whose interrupt would cancel it (an extension command's or `agent_end` handler's ask).
			this.ctx.lastEscapeTime = 0;
		} else if (this.ctx.composer.text().trim()) {
			// Esc must not destroy an in-progress draft.
			this.ctx.lastEscapeTime = 0;
		} else {
			// Double-interrupt with an empty editor runs the configured action:
			// the transcript rewind selector (default) or the session tree.
			const doubleEscapeAction = cfgDoubleEscapeAction.get(settings);
			if (doubleEscapeAction !== "none") {
				const now = Date.now();
				if (now - this.ctx.lastEscapeTime < ESCAPE_GESTURE_MS) {
					if (doubleEscapeAction === "tree") {
						void this.ctx.showTreeSelector();
					} else {
						void this.ctx.showUserMessageSelector({ ignoreEscapeUntil: now + ESCAPE_GESTURE_MS });
					}
					this.ctx.lastEscapeTime = 0;
				} else {
					this.ctx.lastEscapeTime = now;
				}
			}
		}
	}

	/** The double-← gesture on an empty composer. */
	#handleLeftAtStart(): void {
		if (this.ctx.focusedAgentId) {
			this.#handleFocusedLeftTap();
			return;
		}
		// From the main session the gesture stays inert without subagents (requireContent); the
		// explicit hub key still opens the empty roster. `armCloseTap` hands this gesture's tap state
		// to the hub so the same ←← that opened it also arms its close (#4780).
		if (this.#detectLeftDoubleTap()) {
			hintUsage.record("agents");
			this.ctx.showAgentHub({ requireContent: true, armCloseTap: true, trayFirst: true });
		}
	}

	/** Every draft change (typing, paste, programmatic set): mode flags, connection prewarm, idle maintenance. */
	#onDraftChange(text: string): void {
		if (text === this.#draftText) return;
		const wasComposing = (this.#draftText ?? "").trim() !== "";
		const wasExcluded = excludedShellRun(this.#draftText ?? "");
		this.#draftText = text;
		// Typing signals an imminent turn; refresh the API connection now so
		// the handshake overlaps composition instead of delaying the send.
		if (text) this.ctx.session.prewarmModelConnection();
		if (wasComposing !== (text.trim() !== "")) this.ctx.syncIdleMaintenanceView();
		const wasBashMode = this.ctx.isBashMode;
		const wasPythonMode = this.ctx.isPythonMode;
		const wasBtwMode = this.ctx.isBtwMode;
		const trimmed = text.trimStart();
		this.ctx.isBashMode = trimmed.startsWith("!");
		this.ctx.isPythonMode = parsePythonCommandInput(trimmed) !== undefined;
		this.ctx.isBtwMode = parseBtwShortcutInput(trimmed) !== undefined;
		if (
			wasBashMode !== this.ctx.isBashMode ||
			wasPythonMode !== this.ctx.isPythonMode ||
			wasBtwMode !== this.ctx.isBtwMode
		) {
			this.ctx.updateEditorBorderColor();
		} else if ((this.ctx.isBashMode || this.ctx.isPythonMode) && wasExcluded !== excludedShellRun(text)) {
			// `!` ↔ `!!` (or `$` ↔ `$$`) keeps the mode but flips whether its run reaches the model.
			this.ctx.syncComposerState();
		}
	}

	#handleFocusedLeftTap(): void {
		if (this.#detectLeftDoubleTap()) {
			void this.ctx.unfocusSession();
		}
	}

	/**
	 * Keyboard link picking. `app.links.hint` enters link-hint mode, which then owns the keyboard
	 * while the composer has focus: a lowercase letter narrows the tags, the hint key again or Page Up
	 * opens the fullscreen link browser (for links scrolled into terminal scrollback), and any other
	 * key cancels and is swallowed so a stray Esc or Enter does nothing else. Ctrl+C and a paste
	 * cancel and still do what they always do. Key releases and repeats (the hint key's own) are
	 * ignored; mouse reports pass through untouched.
	 */
	#handleLinkHintInput(event: InputEvent): boolean {
		// Overlays and editor-area dialogs (ask, selectors, hook input) own the keyboard.
		const composerFocused = () => !this.ctx.shell.overlays.open() && this.#composerFocused();
		if (!this.ctx.linkHintsActive) {
			if (event.type !== "key" || !this.ctx.keybindings.matches(event.key, "app.links.hint")) return false;
			if (!composerFocused()) return false;
			return this.ctx.startLinkHints();
		}
		if (!composerFocused()) {
			this.ctx.cancelLinkHints();
			return false;
		}
		if (event.type === "paste") {
			this.ctx.cancelLinkHints();
			return false;
		}
		if (event.type !== "key") return false;
		const key = event.key;
		if (key.kind !== "press") return true;
		if (key.id === "ctrl+c") {
			this.ctx.cancelLinkHints();
			return false;
		}
		if (this.ctx.keybindings.matches(key, "app.links.hint") || key.id === "pageUp") {
			// Leaves link-hint mode whether or not the browser opens.
			if (!this.ctx.openLinkBrowser()) this.ctx.showStatus("No extension links in the transcript");
			return true;
		}
		if (/^[a-z]$/.test(key.id)) this.ctx.typeLinkHint(key.id);
		else this.ctx.cancelLinkHints();
		return true;
	}

	/** Focus a resolved agent id, ignoring already-viewing and surfacing errors as status. */
	#focusResolvedAgent(nextId: string): void {
		if (nextId === this.ctx.focusedAgentId) {
			// Reaffirming the current view is still the user's latest click: a
			// parked agent reviving from an older click must not land over it.
			this.ctx.invalidatePendingFocus();
			return;
		}
		void this.ctx.focusAgentSession(nextId).catch((error: unknown) => {
			this.ctx.showStatus(error instanceof Error ? error.message : String(error));
		});
	}

	/**
	 * Detect a deliberate double-← gesture, rejecting terminal-synthesized arrow
	 * bursts. Returns true only on the *second* tap of a fresh sequence when it
	 * lands a human-plausible interval after the first
	 * (`[LEFT_DOUBLE_TAP_MIN_GAP_MS, LEFT_DOUBLE_TAP_MAX_GAP_MS)`). Taps closer
	 * than the lower bound, or any third-and-later tap before a quiet gap, are a
	 * burst and never fire — so a stray click that makes the terminal emit a run
	 * of ← keys can no longer pop the Agent Hub.
	 */
	#detectLeftDoubleTap(): boolean {
		const now = Date.now();
		const sinceLast = now - this.ctx.lastLeftTapTime;
		this.ctx.lastLeftTapTime = now;
		if (sinceLast >= LEFT_DOUBLE_TAP_MAX_GAP_MS) {
			// Quiet gap: this tap starts a fresh sequence.
			this.#leftTapCount = 1;
			return false;
		}
		this.#leftTapCount += 1;
		if (this.#leftTapCount === 2 && sinceLast >= LEFT_DOUBLE_TAP_MIN_GAP_MS) {
			// Exactly two taps, the second a human-plausible interval after the first.
			this.#leftTapCount = 0;
			this.ctx.lastLeftTapTime = 0;
			return true;
		}
		return false;
	}

	#setupEnhancedPaste(): void {
		if (!this.#enhancedPaste) {
			// A completed paste is handed over in arrival order with held keys (see {@link #afterHeldInput}).
			this.#enhancedPaste = new EnhancedPasteController({
				write: data => this.ctx.shell.host?.driver.writeRaw(data),
				pasteText: text => this.#afterHeldInput(() => this.#pasteTextIntoFocus(text)),
				pasteImage: (image, mimeType) =>
					this.#afterHeldInput(
						() =>
							void this.#pasteImageIntoFocus(sink =>
								sink.attach(image, `Unsupported pasted image format: ${mimeType}`),
							),
					),
				// Styled text goes where images do: the composer, or a prompt that takes them.
				acceptsHtml: () => this.#composerTakesPaste() || this.#focusedPromptPasteTarget() !== undefined,
				pasteHtml: html => this.#afterHeldInput(() => void this.#pasteHtml(html)),
				acceptsRichText: () => this.#composerTakesPaste(),
				pasteRichText: json =>
					this.#afterHeldInput(() => {
						if (!this.#composerTakesPaste()) return;
						const rich = decodeRichTextJson(json);
						if (rich !== undefined) void this.#pasteClipboardDocument(rich);
					}),
				showStatus: message => this.ctx.showStatus(message),
				pasteNative: () => {
					if (!this.#clipboardIsTerminalLocal()) return false;
					// Read the clipboard now: a copy made before the queued placement runs must not replace it.
					const clipboard = this.#snapshotClipboard();
					// A Send click waits until the read content is placed, not only until the handover runs.
					const composer = this.ctx.composer;
					const reserved =
						this.#composerTakesPaste() && !composer.waitingForAttachments()
							? composer.reserveAttachments()
							: undefined;
					this.#afterHeldInput(
						() => void this.#trackImagePaste(hold => this.#pasteClipboard(hold, clipboard)).finally(reserved),
					);
					return true;
				},
			});
		}
		const enhancedPaste = this.#enhancedPaste;
		this.#keyHooks.push(
			this.ctx.interceptInput(event => event.type === "osc" && enhancedPaste.handleInput(event.raw)),
		);
		// A terminal already started (the startup frame) takes the mode now; one started later gets it then.
		enhancedPaste.enable();
	}

	/**
	 * Ask the terminal for enhanced paste (mode 5522: images and styled text arrive as paste
	 * packets). Runs each time the terminal is taken after the keys were wired: when the shell
	 * starts, and back from a suspend or an external program, whose handoff turned the mode off.
	 */
	enableEnhancedPaste(): void {
		this.#enhancedPaste?.enable();
	}

	/** Capture a draft and densely index only the images kept in its document. */
	#captureDraft(text: string, richText?: readonly RichTextPart[], options?: { programmatic?: boolean }) {
		const obfuscator = this.ctx.session.obfuscator;
		if (obfuscator?.obfuscates()) {
			richText = obfuscateRichText(richText ?? text, obfuscator);
			text = richTextToLlmText(richText).trim();
		}
		if (options?.programmatic) return { text, richText, images: undefined, imageLinks: undefined, audios: undefined };
		const { pendingImages, pendingImageLinks, pendingAudios, pendingAudioLinks } = this.ctx.composer;
		const compacted = richText ? compactImageAtoms(richText, pendingImages.length) : null;
		if (compacted) {
			richText = compacted.richText;
			text = richTextToLlmText(richText).trim();
		}
		const compactedAudios = richText ? compactAudioAtoms(richText, pendingAudios.length) : null;
		if (compactedAudios) {
			richText = compactedAudios.richText;
			text = richTextToLlmText(richText).trim();
		}
		const images = compacted ? compacted.keep.map(i => pendingImages[i]!) : [...pendingImages];
		const imageLinks = compacted ? compacted.keep.map(i => pendingImageLinks[i]) : [...pendingImageLinks];
		const audios = compactedAudios ? compactedAudios.keep.map(i => pendingAudios[i]!) : [...pendingAudios];
		const audioLinks = compactedAudios ? compactedAudios.keep.map(i => pendingAudioLinks[i]) : [...pendingAudioLinks];
		return {
			text,
			richText,
			images: images.length ? images : undefined,
			imageLinks: imageLinks.length ? imageLinks : undefined,
			audios: audios.length ? audios : undefined,
			audioLinks: audioLinks.length ? audioLinks : undefined,
		};
	}

	#dropSubmittedPending(images: ImageContent[] | undefined, audios?: AudioContent[]): void {
		const composer = this.ctx.composer;
		if (images?.length && images.every((image, index) => composer.pendingImages[index] === image)) {
			composer.setRichText(
				shiftImageAtoms(composer.richText(), -images.length),
				composer.pendingImages.slice(images.length),
				composer.pendingImageLinks.slice(images.length),
			);
		}
		if (audios?.length && audios.every((audio, index) => composer.pendingAudios[index] === audio)) {
			composer.pendingAudios.splice(0, audios.length);
			composer.pendingAudioLinks.splice(0, audios.length);
			const shifted = shiftAudioAtoms(composer.richText(), -audios.length);
			composer.setRichText(shifted);
		}
	}

	async #runInputHandlers(
		text: string,
		images?: ImageContent[],
		imageLinks?: (string | undefined)[],
		richText?: readonly RichTextPart[],
	): Promise<
		| {
				text: string;
				images?: ImageContent[];
				imageLinks?: (string | undefined)[];
				richText?: readonly RichTextPart[];
		  }
		| undefined
	> {
		const masked = this.ctx.session.obfuscator?.obfuscate(text) ?? text;
		const result = await this.#withSubmissionScope(
			async () => await this.ctx.session.extensionRunner?.emitInput(masked, images, "interactive"),
		);
		if (result?.handled) return undefined;
		if (result?.text !== undefined && result.text !== masked) {
			text = result.text.trim();
			// Extension input hooks still exchange provider-style media references.
			richText = images?.length ? flattenRichText(legacyTextToRichText(text)) : undefined;
		}
		if (result?.images !== undefined) {
			images = result.images;
			imageLinks = await materializeImageChipLinks(images, this.ctx.sessionManager);
		}
		if (!text && !images?.length && !richText?.length) return undefined;
		return { text, images, imageLinks, richText };
	}

	setupEditorSubmitHandler(): void {
		const submit = async (raw: string, document: readonly RichTextPart[], report?: ReportSubmission) => {
			const programmatic = report !== undefined;
			// Where a programmatic submission was sent: it must not land in another session, branch or agent.
			const view = this.ctx.viewSession;
			const origin = programmatic ? conversationPosition(this.ctx.sessionManager) : undefined;
			const destinationMoved = () =>
				origin !== undefined &&
				(this.ctx.viewSession !== view || !continuesConversation(this.ctx.sessionManager, origin));
			const submittedText = raw;
			const submittedImages = programmatic ? [] : [...this.ctx.composer.pendingImages];
			const captured = this.#captureDraft(raw.trim(), document, { programmatic });
			let { text, richText, images: inputImages, imageLinks: inputImageLinks } = captured;
			const inputAudios = captured.audios;
			if (!programmatic) this.#dropSubmittedPending(submittedImages, [...this.ctx.composer.pendingAudios]);
			let kind: "message" | "template" = "message";
			const promptOptions: PromptOptions | undefined = report && {
				restoreOnDrop: false,
				onInputRoute: route => {
					if (route === "template") kind = route;
					else report({ status: "accepted", kind: route });
				},
				onPromptAdmitted: () => report({ status: "accepted", kind }),
				onPromptQueued: () => report({ status: "queued" }),
			};
			// The composer resets its text before calling onSubmit, so this is normally empty;
			// different editor text after an await below is a newer draft.
			const draftText = this.ctx.composer.text();
			const armed = programmatic ? undefined : this.#armedBareCommand;
			if (!programmatic) this.#armedBareCommand = undefined;
			const armedBareCommand =
				armed && armed.sessionId === this.ctx.sessionManager.getSessionId() ? armed.text : undefined;
			const hasPendingImages = Boolean(inputImages?.length || inputAudios?.length);
			const asideEnter = programmatic ? undefined : this.#asideEnter;
			if (!programmatic) this.#asideEnter = undefined;
			if (
				asideEnter &&
				!text &&
				!hasPendingImages &&
				!richText?.length &&
				Date.now() - asideEnter.at < DIRECT_DOUBLE_ENTER_MS
			) {
				asideEnter.direct();
				return;
			}
			// The user is at the keyboard: peers this instance is talking to get a fresh wake budget.
			if (!programmatic && (text || hasPendingImages || richText?.length)) agentMesh()?.noteUserInput();
			if (
				(!isSettingsInitialized() || cfgEmojiAutocomplete.get(settings)) &&
				text &&
				!richText?.some(part => typeof part !== "string")
			) {
				text = expandEmoticons(text);
				richText = [text];
			}
			// `? <question>` is the `/btw` shortcut: it runs as the slash command it stands for.
			const btwQuestion = parseBtwShortcutInput(text);
			if (btwQuestion) text = `/btw ${btwQuestion}`;

			// An explicit address takes precedence over the viewed chat, note or tangent.
			const address = draftAddress(text);
			// A text-only submit cannot interact with an alternate composer target
			// that keeps its own draft and follow-up semantics.
			if (
				report &&
				(this.ctx.focusedAgentId ||
					(!text.startsWith("/") && (this.ctx.isBtwFocused || this.ctx.tangentFocus !== undefined)) ||
					(address && (address.ids.length > 1 || this.ctx.isAddressable(address.ids[0]!))))
			) {
				report(refused("unsupported-input"));
				return;
			}
			if (
				address &&
				!this.ctx.approvalOwnsComposer &&
				(address.ids.length > 1 || this.ctx.isAddressable(address.ids[0]!))
			) {
				const body = text.slice(address.bodyFrom).trim();
				if (!body && !hasPendingImages) {
					this.ctx.composer.addressTo(address.ids);
					return;
				}
				this.#clearDraft(text, richText);
				const bodyRichText = richText && stripAddress(richText, address.bodyFrom);
				const deliveries = await Promise.allSettled(
					address.ids.map(async id => {
						if (!this.ctx.isAddressable(id)) throw new Error("Agent is no longer available");
						await this.ctx.sendToAgent(id, body, inputImages, bodyRichText);
					}),
				);
				const failed: string[] = [];
				const errors: string[] = [];
				for (const [index, result] of deliveries.entries()) {
					if (result.status !== "rejected") continue;
					const id = address.ids[index]!;
					failed.push(id);
					errors.push(`${id}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
				}
				if (failed.length) {
					restoreDetachedDraft(
						this.ctx.composer,
						[addressPrefix(failed), bodyRichText ?? body],
						inputImages,
						inputImageLinks,
					);
					this.ctx.showError(errors.join("\n"));
				}
				return;
			}

			// A `/btw` note the composer talks to takes plain drafts as its follow-ups (an empty
			// Enter does nothing); commands and shell drafts run as usual.
			if (this.ctx.isBtwFocused && !text.startsWith("/") && !isCommandDraft(text, richText)) {
				if (text || richText?.length)
					await this.#submitBtwFollowUp(
						richTextToLlmText(richText ?? text, { obfuscator: this.ctx.session.obfuscator }),
						richText,
						inputImages,
						inputImageLinks,
					);
				return;
			}

			// A tangent the composer talks to takes plain drafts as the user's messages to it (an empty
			// Enter does nothing); commands and shell drafts run as usual.
			if (this.ctx.tangentFocus !== undefined && !text.startsWith("/") && !isCommandDraft(text, richText)) {
				if (!text && !hasPendingImages && !richText?.length) return;
				this.#clearDraft(text, richText);
				try {
					await this.ctx.submitTangentMessage(text, inputImages, richText);
				} catch (error) {
					restoreDetachedDraft(this.ctx.composer, richText ?? text, inputImages, inputImageLinks);
					this.ctx.showError(error instanceof Error ? error.message : String(error));
				}
				return;
			}

			// Focused subagent session: the editor is a plain chat box for it.
			// Everything below (slash/bash/python, loop,
			// compaction queueing) is main-session-only. A tool-approval dialog
			// owning the composer is the main session's, so its draft steers main.
			if (this.ctx.focusedAgentId && !this.ctx.approvalOwnsComposer) {
				await this.#submitToAgent(this.ctx.focusedAgentId, text, "steer", richText, inputImages, inputImageLinks);
				return;
			}

			// Empty submit while streaming with queued (or live-steered) messages:
			// abort the active turn and let the post-unwind drain deliver the
			// agent-core queue.
			if (!text && !hasPendingImages && !richText?.length && this.ctx.session.isStreaming) {
				if (this.ctx.session.hasInterruptibleInput) {
					const aborting = this.ctx.session.abort({
						reason: USER_INTERRUPT_LABEL,
						deliverQueuedMessages: true,
						detachTools: true,
					});
					await aborting;
					this.ctx.updatePendingMessagesDisplay();
				}
				return;
			}

			if (!text && !hasPendingImages && !richText?.length) return;

			// Continue shortcuts resume the agent without a visible user message,
			// interrupting a running turn (see AgentSession.resume).
			if (isContinueShortcut(this.ctx.settings, text, this.ctx.isGuidedGoalInterviewActive())) {
				if (report) {
					report({ status: "accepted", kind: "builtin" });
					await this.ctx.session.resume();
				} else if (this.ctx.onInputCallback) {
					this.#clearDraft();
					this.ctx.onInputCallback({ text, cancelled: false, started: true, resume: true });
				} else if (this.ctx.session.isStreaming) {
					// The input loop is parked on the running turn's prompt; resume here.
					this.#clearDraft();
					try {
						await this.ctx.session.resume();
					} catch (error) {
						this.ctx.showError(error instanceof Error ? error.message : String(error));
					}
				}
				return;
			}

			// `steeringTarget: aside`: only a plain message can be an aside. Commands and audio (a side turn
			// cannot hear it) are not, nor is one sent while an approval or a question waits: it answers that.
			// Registered before any await, so a second Enter counts however long input hooks take.
			const canBeAside = () => !inputAudios?.length && this.#canBeAside(text, richText);
			let doubleEnter: AsideHold | undefined;
			if (!programmatic && canBeAside() && parseQueueShorthand(text) === undefined) {
				doubleEnter = this.#holdForAside();
			}

			let hasInputImages = Boolean(inputImages?.length);

			// Input hooks pass in submission order with the follow-up key's (see `#submissionHookOrder`):
			// `/queue` placement behind a queued `/compact` must follow the order the user sent them.
			const earlier = this.#submissionHookOrder;
			const hooksDone = Promise.withResolvers<void>();
			this.#submissionHookOrder = hooksDone.promise;
			try {
				await earlier;
				// A startup-deferred extension's input hook must see the first submission.
				if (this.ctx.session.hasPendingDeferredExtensions) await this.ctx.session.loadDeferredExtensions();
				if (this.ctx.session.extensionRunner?.hasHandlers("input")) {
					const input = await this.#runInputHandlers(text, inputImages, inputImageLinks, richText);
					if (!input) {
						// The handler consumed the submission. The editor text was reset
						// before this callback ran, so anything in it now is a newer draft;
						// only the submitted attachments are dropped, and only while they
						// are still the live prefix.
						report?.({ status: "accepted", kind: "input-hook" });
						return;
					}
					({ text, richText, images: inputImages, imageLinks: inputImageLinks } = input);
					hasInputImages = (inputImages?.length ?? 0) > 0;
				}
			} finally {
				hooksDone.resolve();
			}
			if (report) {
				const blocked = this.#submissionBlock();
				if (blocked || destinationMoved()) {
					report(blocked ?? refused("not-admitted"));
					return;
				}
				if (isCommandDraft(text, richText)) {
					report(refused("unsupported-input"));
					return;
				}
			}
			const submittedMode = parseSlashCommand(text)?.name;
			const draftDetached = submittedMode !== undefined && DETACHED_DRAFT_COMMANDS.has(submittedMode);

			if (!text && !hasInputImages && !richText?.length) return;

			const queueBody = parseQueueShorthand(text);
			if (queueBody !== undefined) {
				await this.#queueForYield(queueBody, {
					historyText: text,
					original: { text, richText },
					richText: stripDraftPrefix(richText, 2),
					images: inputImages,
					imageLinks: inputImageLinks,
					report,
				});
				return;
			}

			const bareSlashCommand = this.#resolveBareSlashCommand(text, submittedText, hasInputImages, armedBareCommand);
			if (bareSlashCommand?.confirm) {
				if (report) {
					report(refused("unsupported-input"));
					return;
				}
				this.#armedBareCommand = { text, sessionId: this.ctx.sessionManager.getSessionId() };
				this.ctx.composer.setText(text);
				this.ctx.showStatus(
					`Press Enter again to run ${bareSlashCommand.command}; add a leading space to send "${text}" as a message`,
					feedback.hint,
				);
				return;
			}
			if (bareSlashCommand) text = bareSlashCommand.command;

			// Handle built-in slash commands
			if (text) {
				this.#recordSlashCommandUsage(text);
				const input = { richText, images: inputImages, imageLinks: inputImageLinks };
				let slashResult: string | boolean;
				try {
					slashResult = await executeBuiltinSlashCommand(text, {
						ctx: this.ctx,
						input,
						draftDetached,
						programmatic: programmatic ? true : undefined,
						onDispatch: report && (() => report({ status: "accepted", kind: "builtin" })),
					});
				} catch (error) {
					// Detached mode commands (plan/vibe/goal/guided-goal) rethrow so
					// this caller — the one that took the draft's images out of the
					// editor before dispatch — restores the submission and reports
					// the error, mirroring `handleFollowUp`'s Ctrl+Enter path.
					if (programmatic || !draftDetached) throw error;
					restoreDetachedDraft(this.ctx.composer, richText ?? text, inputImages, inputImageLinks);
					this.ctx.showError(error instanceof Error ? error.message : String(error));
					return;
				}
				// A returned string is the remaining prompt; history keeps the original
				// slash command so Up Arrow recalls "/loop 10 fix bug", not "fix bug".
				const remaining = this.#settleSlashCommand(text, slashResult, richText, { programmatic });
				if (remaining === undefined) return;
				if (remaining !== text) {
					richText = text.endsWith(remaining)
						? stripDraftPrefix(richText, text.length - remaining.length)
						: undefined;
					text = remaining;
				}
			}

			// Collab guest: prompts execute on the host; local slash/skill/bash/
			// python execution is host-only (builtins are gated inside
			// executeBuiltinSlashCommand, which already consumed allowed ones).
			if (this.ctx.collabGuest) {
				if (report && (text.startsWith("/") || isCommandDraft(text, richText) || this.ctx.collabGuest.readOnly)) {
					report(refused("not-admitted"));
					return;
				}
				if (text.startsWith("/")) {
					this.ctx.showStatus(`${text.split(/\s+/, 1)[0]} is host-only during a collab session`);
					this.ctx.composer.setText("");
					return;
				}
				if (isCommandDraft(text, richText)) {
					this.ctx.showStatus("Local execution is host-only during a collab session");
					this.ctx.composer.setText("");
					return;
				}
				if (this.ctx.collabGuest.readOnly) {
					// Keep the typed text: the prompt was not consumed.
					this.ctx.showStatus("This collab link is read-only — prompting is disabled");
					return;
				}
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				if (!programmatic) this.#clearDraft(text, richText);
				// No local render: the prompt comes back from the host as a
				// collab-prompt event/entry and renders with the author badge.
				this.ctx.collabGuest.sendPrompt(text, images);
				report?.({ status: "accepted", kind: "message" });
				return;
			}

			// `side: true` file commands answer as a /btw side question: off the
			// transcript and runnable mid-turn, so they never steer the running work.
			// The side question carries text only, so the submitted attachments drop.
			if (
				await this.#runSideFileCommand(text, {
					detach: programmatic ? undefined : () => this.#detachSideSubmission(draftText, submittedImages),
					restore: programmatic
						? undefined
						: () =>
								restoreDetachedDraft(
									this.ctx.composer,
									richText ?? submittedText,
									inputImages,
									inputImageLinks,
								),
					report,
				})
			) {
				return;
			}

			// Handle skill commands (/skill:name [args]). Enter ⇒ steer (matches the
			// free-text Enter semantics below); Ctrl+Enter routes through `handleFollowUp`.
			// During compaction, queue immediately so bash/python/loop-mode branches do
			// not consume the skill before the compaction-resume path re-parses it.
			if (isKnownSkillCommand(this.ctx, text, richText)) {
				// Capture here too: this branch's own early returns below would
				// otherwise skip the non-skill capture further down.
				if (this.#capturesLoopPrompt()) {
					this.ctx.setLoopPrompt(text);
				}
				if (this.ctx.session.isCompacting) {
					const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
					this.ctx.queueCompactionMessage(
						text,
						"steer",
						images,
						programmatic ? { richText, programmatic } : { richText },
					);
					report?.({ status: "queued" });
					return;
				}
				if (await this.#invokeSkillCommand(text, "steer", inputImages, inputImageLinks, { richText, report })) {
					// The dispatch above ran the turn inline without resolving the input
					// callback, so nothing re-enters `getUserInput` to arm the next
					// iteration. Arm it here, now that the turn has settled.
					if (this.ctx.loopModeEnabled) {
						this.ctx.armLoopAutoSubmit();
					}
					return;
				}
			}

			// Handle bash command (! for normal, !! for excluded from context)
			const pastedSigil = opensWithPaste(richText);
			if (report && isCommandDraft(text, richText)) {
				report(refused("unsupported-input"));
				return;
			}
			if (text.startsWith("!") && !pastedSigil) {
				const isExcluded = text.startsWith("!!");
				const command = isExcluded ? text.slice(2).trim() : text.slice(1).trim();
				if (command) {
					if (this.ctx.session.isBashRunning) {
						this.ctx.showWarning(
							`A bash command is already running. Press ${actionKey("app.interrupt", this.ctx.keybindings)} to cancel it first.`,
						);
						this.ctx.composer.setText(text);
						return;
					}
					this.ctx.composer.addToHistory(text);
					await this.ctx.handleBashCommand(command, isExcluded);
					this.ctx.isBashMode = false;
					this.ctx.updateEditorBorderColor();
					return;
				}
			}

			// Handle python command (`$ <code>` for normal, `$$ <code>` for excluded from context).
			// Shell-style variables such as `$HOME` are normal prose unless a space follows the sigil.
			const pythonCommand = pastedSigil ? undefined : parsePythonCommandInput(text);
			if (pythonCommand) {
				const { code, isExcluded } = pythonCommand;
				if (code) {
					if (this.ctx.session.isEvalRunning) {
						this.ctx.showWarning(
							`A Python execution is already running. Press ${actionKey("app.interrupt", this.ctx.keybindings)} to cancel it first.`,
						);
						this.ctx.composer.setText(text);
						return;
					}
					this.ctx.composer.addToHistory(text);
					await this.ctx.handlePythonCommand(code, isExcluded);
					this.ctx.isPythonMode = false;
					this.ctx.updateEditorBorderColor();
					return;
				}
			}

			// Queue input during compaction
			if (this.ctx.session.isCompacting) {
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				this.ctx.queueCompactionMessage(
					text,
					"steer",
					images,
					programmatic ? { richText, programmatic } : { richText },
				);
				report?.({ status: "queued" });
				// An inline `/loop` body queued here arms the loop only when it is
				// an actual model prompt. Skill/bash/python bodies never reach this
				// branch, but an extension-command body would otherwise be retained
				// as loopPrompt while the drain executes it locally — and idle
				// submissions never arm commands.
				if (submittedMode === "loop" && !this.#isLocalExtensionCommand(text)) this.ctx.setLoopPrompt(text);
				return;
			}

			// Extension commands are local actions. Execute them before the normal
			// submission path creates an optimistic user message; otherwise a
			// consumed command remains rendered like a prompt sent to the model.
			if (this.#isLocalExtensionCommand(text)) {
				if (programmatic) submissionHistory(this.ctx.composer, text, richText, { programmatic });
				else this.#clearDraft(text, richText);
				try {
					await this.#withSubmissionScope(() =>
						this.ctx.session.prompt(text, {
							images: inputImages,
							audios: inputAudios,
							richText,
							...promptOptions,
						}),
					);
				} catch (error) {
					if (programmatic) throw error;
					this.#restoreFailedSubmission(richText ?? text, inputImages, inputImageLinks, error);
				}
				return;
			}

			// If streaming, use prompt() with steer behavior
			// This handles extension commands (execute immediately), prompt template expansion, and queueing
			if (this.ctx.session.isStreaming) {
				if (programmatic) submissionHistory(this.ctx.composer, text, richText, { programmatic });
				else this.ctx.composer.addToHistory(text, richText);
				// Enter already cleared the editor synchronously. A later clear here
				// can erase the tail of an unbracketed paste arriving after Enter.
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				// `steeringTarget: aside`: a plain message goes to the run's /btw side conversation, which
				// answers without interrupting and steers the agent only with what it must act on. It is held
				// briefly first: a second Enter steers it, as does a message no side turn took.
				if (report && submittedMode !== "loop" && canBeAside()) {
					const delivery = Promise.withResolvers<BtwAsideOutcome>();
					const taken = await this.ctx.askBtwWhileWorking({
						question: richTextToLlmText(richText ?? text, { obfuscator: this.ctx.session.obfuscator }),
						images,
						draft: { text, richText, imageLinks: inputImageLinks },
						onDelivery: delivery.resolve,
					});
					if (taken) {
						const outcome = await delivery.promise;
						if (outcome === "admitted") report({ status: "accepted", kind: "message" });
						else report(outcome === "queued" ? { status: "queued" } : refused("not-admitted"));
						return;
					}
					if (destinationMoved()) {
						report(refused("not-admitted"));
						return;
					}
				}
				if (doubleEnter && submittedMode !== "loop" && canBeAside()) {
					const taken = await this.#offerAside(this.ctx.session, this.ctx.sessionManager, doubleEnter, {
						question: richTextToLlmText(richText ?? text, { obfuscator: this.ctx.session.obfuscator }),
						images,
						draft: { text, richText, imageLinks: inputImageLinks },
					});
					if (taken) return;
					// The hold is long enough for compaction to start.
					if (this.ctx.session.isCompacting) {
						this.ctx.queueCompactionMessage(text, "steer", images, { richText, preserveDraft: true });
						return;
					}
				}
				// Record the signature so the queued message's eventual delivery
				// (a user-role `message_start` event) leaves any draft the user has
				// typed since queuing intact. Same protection as #783, applied to
				// the streaming/queue path.
				await this.#promptSteer(
					text,
					richText,
					images,
					inputImageLinks,
					forwarded => {
						if (submittedMode === "loop" && forwarded) this.ctx.setLoopPrompt(text);
					},
					undefined,
					inputAudios,
					promptOptions,
				);
				this.ctx.updatePendingMessagesDisplay();
				return;
			}
			// Normal message submission
			// While loop mode is on without a captured prompt (fresh or paused), an idle
			// user-typed prompt becomes the loop prompt that auto-resubmits after each yield. This arms synchronously,
			// before any await: arming after a turn-length dispatch would race the
			// reschedule timer and strand the waiter. Non-forward outcomes (local
			// consume, rejection) park the loop at their own dispatch sites, so a
			// failed body degrades to idle instead of looping errors.
			if (this.#capturesLoopPrompt()) {
				this.ctx.setLoopPrompt(text);
			}
			// First, move any pending bash components to chat
			this.ctx.flushPendingExecRuns();

			if (programmatic) submissionHistory(this.ctx.composer, text, richText, { programmatic });
			if (!programmatic && this.ctx.onInputCallback) {
				// Include any pending images from clipboard paste
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				// Render user message immediately, then let session events catch up.
				// Tag the submission as "steer": this is a normal Enter the controller
				// believed was idle, but a background turn can start in the gap before
				// `submitInteractiveInput` dispatches it. Steering matches the
				// streaming-branch Enter (above) and keeps the message from throwing
				// AgentBusyError on that race.
				const submission = this.ctx.startPendingSubmission(
					{ text, richText, images, imageLinks: inputImageLinks, audios: inputAudios, streamingBehavior: "steer" },
					{ clearEditor: false },
				);
				this.ctx.onInputCallback(submission);
			} else {
				// No input waiter: the main loop is between turns (post-turn
				// epilogue, retry backoff, or a scheduled continue) with the agent
				// momentarily idle. The editor already cleared itself on Enter, so
				// falling through here would silently swallow the message. Submit a
				// real prompt directly; if a background turn starts in the gap,
				// `streamingBehavior: "steer"` preserves the typed-message queueing
				// semantics instead of throwing AgentBusyError.
				const images = inputImages && inputImages.length > 0 ? [...inputImages] : undefined;
				const parkLoop = () => {
					if (this.ctx.loopPrompt === text) this.ctx.pauseLoop();
				};
				await this.#promptSteer(
					text,
					richText,
					images,
					inputImageLinks,
					forwarded => {
						if (!forwarded) parkLoop();
					},
					parkLoop,
					inputAudios,
					promptOptions,
				);
				this.ctx.updatePendingMessagesDisplay();
				// A direct submission leaves the main input waiter armed, so there is no
				// new getUserInput call to schedule the next loop iteration.
				if (programmatic && this.ctx.loopModeEnabled) this.ctx.armLoopAutoSubmit();
			}
			if (!programmatic) this.ctx.composer.addToHistory(text, richText);
		};
		this.#submitInput = submit;
		// A queued `/compact` waits for Enter input taken before it to reach the session (skill
		// expansion, `/queue`, mode commands), the same as for the follow-up key. The returned promise
		// settles when this submission's dispatch ends.
		this.ctx.composer.onSubmit = (text, richText) => this.#trackSubmission(text, richText, submit);
	}

	/**
	 * Map a bare command word (no leading `/`) to its slash form, or return
	 * `undefined` to leave the submission as a prompt. The whole submitted input
	 * must be the word — no surrounding whitespace, arguments, attachments, or
	 * extension rewrite — so ordinary prose never changes meaning.
	 *
	 * An "empty session" has no messages and nothing in flight: a first prompt
	 * still pending, in preflight, or streaming has not reached `messages` yet.
	 *
	 * - `input.bareExitOnEmptySession` (default on): `exit`/`quit`/`q` in any
	 *   case run immediately in an empty session. Nobody opens a fresh session
	 *   to send that word to the model.
	 * - `input.bareSlashCommands` (opt-in): any known command name or alias
	 *   (exact spelling first, then case-folded), in any session state. Once a
	 *   conversation exists the word may be a genuine reply, so the first Enter
	 *   returns `confirm` and only a repeat of the same word (`armed`) runs it.
	 *
	 * Collab-guest gating applies unchanged in the slash dispatch that follows.
	 */
	#resolveBareSlashCommand(
		text: string,
		submittedText: string,
		hasImages: boolean,
		armed: string | undefined,
	): { command: string; confirm: boolean } | undefined {
		if (text !== submittedText || hasImages || !text || text.startsWith("/") || /\s/.test(text)) return undefined;
		const emptySession =
			!this.ctx.session.isStreaming &&
			this.ctx.locallySubmittedUserSignatures.size === 0 &&
			this.ctx.session.messages.length === 0;
		const folded = text.toLowerCase();
		if (
			emptySession &&
			Object.hasOwn(BARE_EXIT_WORDS, folded) &&
			(!isSettingsInitialized() || cfgBareExitOnEmptySession.get(settings))
		) {
			return { command: `/${folded}`, confirm: false };
		}
		if (!isSettingsInitialized() || !cfgBareSlashCommands.get(settings)) return undefined;
		for (const token of folded === text ? [text] : [text, folded]) {
			if (lookupBuiltinSlashCommand(token) || this.#isKnownNonBuiltinSlashCommandToken(token)) {
				return {
					command: `/${token}`,
					confirm: !emptySession && armed !== text,
				};
			}
		}
		return undefined;
	}

	/** Whether `token` names a skill, file, extension, custom, or prompt-template command. */
	#isKnownNonBuiltinSlashCommandToken(token: string): boolean {
		const session = this.ctx.session;
		return (
			this.ctx.skillCommands.has(token) ||
			this.ctx.fileSlashCommands.has(token) ||
			session.extensionRunner?.getCommand(token) !== undefined ||
			session.customCommands.some(loaded => loaded.command.name === token) ||
			session.promptTemplates.some(template => template.name === token)
		);
	}

	/**
	 * Answer `text` as a /btw side question when it invokes a `side: true` file command.
	 * Extension, custom and skill commands keep precedence over a file command of the same name.
	 * `draft.detach` releases the submission's remaining editor state before the side question
	 * runs; `draft.restore` hands the submission back when its template fails to render.
	 */
	async #runSideFileCommand(
		text: string,
		draft: { detach?: () => void; restore?: () => void; report?: ReportSubmission },
	): Promise<boolean> {
		const invocation = parseFileSlashInvocation(text);
		if (!invocation || !this.ctx.fileSlashCommands.has(invocation.name)) return false;
		const session = this.ctx.session;
		if (session.extensionRunner?.getCommand(invocation.name) !== undefined) return false;
		if (session.customCommands.some(loaded => loaded.command.name === invocation.name)) return false;
		if (isKnownSkillCommand(this.ctx, text)) return false;
		const command = session.slashCommands.find(cmd => cmd.name === invocation.name);
		if (!command?.side) return false;
		let question: string;
		try {
			question = renderFileSlashCommand(command, invocation.args);
		} catch (error) {
			draft.restore?.();
			this.ctx.showError(error instanceof Error ? error.message : String(error));
			return true;
		}
		submissionHistory(this.ctx.composer, text, undefined, { programmatic: draft.report !== undefined });
		draft.detach?.();
		draft.report?.({ status: "accepted", kind: "template" });
		const args = invocation.args.trim();
		await this.ctx.handleBtwCommand(question, undefined, args ? `/${command.name} ${args}` : `/${command.name}`);
		return true;
	}

	/** Sends a draft (and its attachments) to the focused `/btw` note's topic; gives it back when none started. */
	async #submitBtwFollowUp(
		text: string,
		richText?: readonly RichTextPart[],
		images?: ImageContent[],
		imageLinks?: (string | undefined)[],
	): Promise<void> {
		this.#clearDraft();
		if (await this.ctx.submitBtwFollowUp(text, images)) return;
		restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
	}

	/** Put back a submission the editor reset on Enter, unless a newer draft took its place. */
	#restoreResetSubmission(rich: RichText): void {
		if (!this.ctx.composer.text()) this.ctx.composer.setRichText(rich);
	}

	/**
	 * Detach a side command's submission without erasing input that arrived while it
	 * awaited dispatch: the whole draft clears only while the editor still holds
	 * `draftText`; otherwise only the submitted attachments drop, and only while they
	 * are still the live prefix.
	 */
	#detachSideSubmission(draftText: string, images: ImageContent[] | undefined): void {
		if (this.ctx.composer.text() === draftText) this.#clearDraft();
		else this.#dropSubmittedPending(images);
	}

	/** Whether `text` dispatches to a builtin, matching executeBuiltinSlashCommand(). */
	#matchesBuiltinSlashCommand(text: string): boolean {
		const parsed = parseSlashCommand(text);
		if (!parsed) return false;
		const builtin = lookupBuiltinSlashCommand(parsed.name);
		return builtin !== undefined && (builtin.allowArgs === true || !parsed.args);
	}

	/** Whether `text` invokes a registered extension command, which runs locally instead of prompting the model. */
	#isLocalExtensionCommand(text: string): boolean {
		const extensionCommandSpace = text.indexOf(" ");
		return (
			text.startsWith("/") &&
			this.ctx.session.extensionRunner?.getCommand(
				extensionCommandSpace === -1 ? text.slice(1) : text.slice(1, extensionCommandSpace),
			) !== undefined
		);
	}

	#showMainSessionRequired(): void {
		this.ctx.showStatus(
			`That command runs in the main session — press ${formatDoubleTap("left")} to return first`,
			feedback.hint,
		);
	}

	/** Invoke just the picked command, with no draft ownership or prompt fallback. */
	async runInlineBuiltin(name: string, argument = ""): Promise<void> {
		const focused = this.ctx.focusedAgentId && !this.ctx.approvalOwnsComposer;
		try {
			const result = await executeInlineBuiltinSlashCommand(name, argument, this.ctx, focused ? "focused" : "main");
			if (result === true) commandUsage.record(name);
			else if (focused) this.#showMainSessionRequired();
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	/** Whether a message to a working agent may be answered as an aside: only a plain one, with no prompt waiting on it. */
	#canBeAside(text: string, richText?: readonly RichTextPart[]): boolean {
		return (
			cfgSteeringTarget.get(this.ctx.settings) === "aside" &&
			!this.ctx.approvalOwnsComposer &&
			!this.ctx.isAskWaiting &&
			!text.startsWith("/") &&
			!isCommandDraft(text, richText)
		);
	}

	/** Arms the double-Enter window for a message that may become an aside. */
	#holdForAside(): AsideHold {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#asideHold = Promise.all([Bun.sleep(DIRECT_DOUBLE_ENTER_MS), this.#asideHold]);
		this.#asideEnter = { at: Date.now(), direct: resolve };
		return { held: this.#asideHold, pressed: promise };
	}

	/**
	 * Offers a message sent while `session` works to its run's side conversation once the double-Enter window
	 * passed. True when the message is dealt with (taken, or left unsent); false: steer the agent with it.
	 */
	async #offerAside(
		session: AgentViewSession,
		manager: AgentViewSessionManager,
		hold: AsideHold,
		message: BtwSpanMessage,
	): Promise<boolean> {
		// The view changed since Enter: an aside would go to the agent now on screen, so steer the one it was sent to.
		if (this.ctx.viewSession !== session) return false;
		const sessionId = manager.getSessionId();
		// Optimistically show the aside card immediately (no dead air) while allowing a quick
		// second Enter to cancel it without firing a side turn and steer straight to the agent.
		const stage = this.ctx.stageBtwAside?.(message);
		const racers: Promise<"direct" | "aside" | "finished" | "stopped">[] = [
			hold.pressed.then(() => "direct"),
			hold.held.then(() => "aside"),
		];
		if (stage) racers.push(stage.runEnded);
		const outcome = await Promise.race(racers);
		// The hold is long enough for the session to change or the run to end.
		if (manager.getSessionId() !== sessionId) {
			stage?.cancel();
			this.ctx.showStatus("The session changed: your message not sent", feedback.hint);
			return true;
		}
		// Its card says it was not sent; the composer is the user's alone.
		if (outcome === "stopped") return true;
		if (outcome === "aside" && session.isStreaming && !session.isCompacting) {
			if (stage ? await stage.commit() : await this.ctx.askBtwWhileWorking(message)) return true;
		}
		stage?.cancel();
		return false;
	}

	/** Submit editor text to the focused subagent `id` (chat and continue shortcuts only). */
	async #submitToAgent(
		id: string,
		text: string,
		streamingBehavior: "steer" | "followUp",
		richText?: readonly RichTextPart[],
		images?: ImageContent[],
		imageLinks?: (string | undefined)[],
	): Promise<void> {
		const target = this.ctx.viewSession;
		const draftText = this.ctx.composer.text();
		// Registered before any await, so a second Enter counts.
		const hold =
			(text || richText?.length) &&
			streamingBehavior === "steer" &&
			target.isStreaming &&
			!isContinueShortcut(this.ctx.settings, text, false) &&
			this.#canBeAside(text, richText)
				? this.#holdForAside()
				: undefined;
		if (!text && !images?.length && !richText?.length) {
			if (target.isStreaming && target.hasInterruptibleInput) {
				const aborting = target.abort({
					reason: USER_INTERRUPT_LABEL,
					deliverQueuedMessages: true,
					detachTools: true,
				});
				await aborting;
				this.ctx.updatePendingMessagesDisplay();
			}
			return;
		}
		if (text?.startsWith("/")) {
			const input = { richText, images, imageLinks };
			const result = await executeBuiltinSlashCommand(text, { ctx: this.ctx, input }, "focused");
			if (result !== false) {
				this.#recordSlashCommandUsage(text);
				if (result === true) {
					if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text, richText);
					return;
				}
				// A residual prompt (a command that expands to one) steers the focused agent.
				if (typeof result === "string") {
					richText = text.endsWith(result) ? stripDraftPrefix(richText, text.length - result.length) : undefined;
					text = result;
				}
			}
		}
		// Detach before waiting: a repeated follow-up key must not send this draft again,
		// and whatever is typed meanwhile is the next draft.
		this.#detachSideSubmission(draftText, images);
		const matchesBuiltin = Boolean(text) && this.#matchesBuiltinSlashCommand(text);
		// Startup-deferred extensions may register the command a `/` draft names. Plain
		// messages wait too, so they cannot overtake one.
		if (!matchesBuiltin && this.ctx.session.hasPendingDeferredExtensions) {
			await this.ctx.session.loadDeferredExtensions();
		}
		const fileInvocation = text ? parseFileSlashInvocation(text) : undefined;
		const isKnownSlashDraft =
			fileInvocation !== undefined &&
			(matchesBuiltin ||
				isKnownSkillCommand(this.ctx, text, richText) ||
				this.#isKnownNonBuiltinSlashCommandToken(fileInvocation.name));
		if (text && (isKnownSlashDraft || isCommandDraft(text, richText))) {
			if (this.ctx.viewSession !== target) {
				this.ctx.composer.addToHistory(text, richText);
				this.#warnUnsent(id);
				return;
			}
			const restore = () => restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
			// Builtins keep precedence over side file commands, matching the main dispatch.
			if (!matchesBuiltin && (await this.#runSideFileCommand(text, { restore }))) return;
			this.#showMainSessionRequired();
			// Give the draft back so the user can return to main and send it there.
			restore();
			return;
		}
		const resume = streamingBehavior === "steer" && !images && isContinueShortcut(this.ctx.settings, text, false);
		// The composer may hold a newer draft by now: only record this one.
		if (!shouldSkipHistory(text)) this.ctx.composer.addToHistory(text, richText);
		if (hold) {
			const taken = await this.#offerAside(target, target.sessionManager, hold, {
				question: richTextToLlmText(richText ?? text, { obfuscator: localObfuscator(target) }),
				images,
				draft: { text, richText, imageLinks },
			});
			if (taken) return;
		}
		try {
			if (resume) {
				await target.resume();
			} else {
				await this.ctx.withLocalSubmission(
					text,
					// Drafts reaching this prompt were already classified as chat above; never
					// let the session re-run them as local slash commands or expand them as such.
					() =>
						target.prompt(text, {
							streamingBehavior,
							images,
							richText,
							throwOnDrop: true,
							expandPromptTemplates: false,
						}),
					{
						imageCount: images?.length ?? 0,
						richText,
					},
				);
			}
		} catch (error) {
			const inView = this.ctx.viewSession === target;
			if (inView) restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
			else this.#warnUnsent(id);
			// Stopped before its run started is no failure to report, and a cost-cap refusal has shown its own notice.
			if (!(error instanceof PromptDroppedError)) {
				this.ctx.showError(error instanceof Error ? error.message : String(error));
			} else if (inView) {
				this.ctx.clearIdleAgentRow();
			}
		}
		this.ctx.updatePendingMessagesDisplay();
	}

	handleCtrlC(): void {
		// Sync-flush the session JSONL so in-flight writes survive a hard exit.
		// The terminal driver consumes Ctrl+C as a key event in raw mode, so postmortem's
		// process-level SIGINT handler never fires. shutdown() awaits its own
		// async flush — this sync pass is a superset that also covers the
		// first-press case and the hard-abort path below.
		try {
			this.ctx.sessionManager.flushSync();
		} catch (err) {
			logger.warn("session-manager sync flush on Ctrl+C failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}

		// Hard-abort: a Ctrl+C arriving while shutdown() is already running
		// means the user has waited long enough for whatever teardown step is
		// stuck (typically an extension's session_shutdown handler hanging on
		// IPC). The 2s session_shutdown cap (see runner.ts) already bounds the
		// common case; this is the defense-in-depth ladder for everything
		// else. See issue #2600.
		if (this.ctx.isShuttingDown) {
			// Route through postmortem: this hard-abort can fire while an
			// extension-load guard window is open, where raw process.exit is a
			// throwing ExtensionExitError stub (#11789). exitProcess skips the
			// postmortem cleanups, so hand the terminal back first: shutdown() has
			// not stopped the terminal driver yet, and a kitty keyboard frame left pushed
			// makes the parent shell receive Ctrl+C as `CSI 99;5u` (prints `9;5u`).
			emergencyTerminalRestore();
			postmortem.exitProcess(130); // 128 + SIGINT
		}

		// A graceful close already failed at the memoized dispose stage (#12238),
		// so re-running it can only re-fail. The user was told one more Ctrl+C
		// exits; honour that with a single press — skip the double-tap gate below
		// and let shutdown() take its force-quit escape hatch.
		if (this.ctx.teardownFailed) {
			void this.ctx.shutdown();
			return;
		}

		const now = Date.now();
		if (now - this.ctx.lastSigintTime < 500) {
			void this.ctx.shutdown();
			return;
		}
		if (this.#gateClear(now)) return;
		this.ctx.clearEditor();
		this.ctx.lastSigintTime = now;
	}

	/**
	 * The opt-in `input.confirmClear` gate for clearing a non-empty draft. `double` hints on the
	 * first press and clears on a second inside the 500ms window; `confirm` clears only on an
	 * explicit yes. A gated clear never arms the double-press exit, so a burst of presses on a
	 * full draft cannot clear it and quit in one go. An empty draft keeps the plain
	 * clear-then-exit ladder.
	 */
	#gateClear(now: number): boolean {
		const mode = cfgConfirmClear.get(this.ctx.settings);
		if (mode === "off") return false;
		const composer = this.ctx.composer;
		if (!composer.text().trim() && composer.pendingImages.length === 0) return false;
		if (mode === "double") {
			if (now - this.#lastClearTapTime < 500) {
				this.#lastClearTapTime = 0;
				this.ctx.clearEditor();
			} else {
				this.#lastClearTapTime = now;
				this.ctx.showStatus(
					`Press ${actionKey("app.clear", this.ctx.keybindings)} again to clear the prompt`,
					feedback.hint,
				);
			}
			return true;
		}
		this.ctx
			.showHookConfirm("Clear the prompt?", "This discards the current draft.", undefined, { kind: "user" })
			.then(
				yes => {
					if (yes) this.ctx.clearEditor();
				},
				error => logger.warn("Clear confirmation failed; keeping the draft", { error: String(error) }),
			);
		return true;
	}

	handleCtrlD(): void {
		// Editor text (if any) is snapshotted at the start of shutdown() and
		// persisted as a draft for the next resume. Empty text is also fine —
		// shutdown clears any stale sidecar in that case.
		if (this.#gateExit()) return;
		void this.ctx.shutdown();
	}

	/**
	 * The opt-in `input.confirmExit` gate for the exit chord on an empty editor.
	 * `double` reuses the Ctrl+C double-press pattern (a hint on the first press,
	 * quit on a second one inside the 500ms window); `confirm` asks before
	 * quitting and any answer but an explicit yes keeps the session. Both are
	 * skipped once shutdown is already running or teardown has failed — the same
	 * force-quit ladder as Ctrl+C must stay reachable (#12238).
	 */
	#gateExit(): boolean {
		if (this.ctx.isShuttingDown || this.ctx.teardownFailed) return false;
		const mode = cfgConfirmExit.get(this.ctx.settings);
		if (mode === "off") return false;
		if (mode === "double") {
			const now = Date.now();
			if (now - this.#lastExitTapTime < 500) {
				this.#lastExitTapTime = 0;
				return false;
			}
			this.#lastExitTapTime = now;
			this.ctx.showStatus(`Press ${actionKey("app.exit", this.ctx.keybindings)} again to exit`, feedback.hint);
			return true;
		}
		this.ctx
			.showHookConfirm("Exit omp?", "This ends the session and its running work.", undefined, { kind: "user" })
			.then(
				confirmed => {
					if (confirmed) void this.ctx.shutdown();
				},
				error => logger.warn("Exit confirmation failed; staying in the session", { error: String(error) }),
			);
		return true;
	}

	handleCtrlZ(): void {
		// Job-control suspend is POSIX-only: on Windows `process.kill(_, "SIGSTOP")`
		// throws `TypeError: Unknown signal: SIGSTOP` and takes the whole agent down
		// via an uncaught exception (issue #2036, originally for SIGTSTP — same
		// shape for SIGSTOP). No-op on platforms that cannot suspend.
		if (process.platform === "win32") {
			this.ctx.showStatus(
				`Suspend (${actionKey("app.suspend", this.ctx.keybindings)}) is not supported on this platform`,
			);
			return;
		}

		// Stopping the terminal driver pauses stdin, which leaves Bun with no referenced handles
		// while the session waits on an unresolved Promise. Keep the event loop alive across
		// SIGSTOP so it can deliver SIGCONT; without this handle Bun exits successfully
		// immediately after `fg` instead of resuming (issue #8585).
		const suspendKeepalive = setInterval(() => {}, 2 ** 30);
		// `suspend` hands the terminal back (normal mode) before the signal so the parent shell
		// sees a sane terminal state, and takes it back once the process continues.
		void this.ctx
			.suspend(async () => {
				const resumed = Promise.withResolvers<void>();
				// Detached again if the signal never fires, so a failed suspend leaves no stale
				// SIGCONT handler for the next unrelated continue.
				const onResume = (): void => resumed.resolve();
				process.once("SIGCONT", onResume);
				try {
					// SIGSTOP — not SIGTSTP — to the foreground process group (pid=0).
					//
					// SIGTSTP can be caught: any in-process listener (a tokio
					// `signal(SIGTSTP)` registration permanently replaces the
					// kernel-default handler for the lifetime of the process) swallows
					// it, and the TUI ends up torn down while the process keeps running
					// with no live terminal (issue [#3461], hit when the previous
					// embedded shell registered such a listener on its first command).
					// SIGSTOP cannot be caught, blocked, or ignored, so the kernel stops
					// the process regardless of installed handlers.
					//
					// pid=0 (foreground process group, not just our PID): omp is not
					// always the shell's direct child. Package-manager launchers (`npx`,
					// `pnpm exec`, `bunx`, …) wait on the real CLI from a parent shim
					// that shares omp's process group, and a `omp … | tee log` style
					// pipeline puts a sibling foreground job member in the same group
					// too. The shell sees the job as stopped only when its direct
					// child / pipeline leader is stopped, so suspending only our PID
					// leaves wrappers and pipeline peers running and the terminal
					// hung — exactly the failure shape we're fixing. Stopping the whole
					// group keeps the shell's job-control view consistent. Long-lived
					// children that must survive the suspend (Linux/other POSIX MCP stdio
					// servers via the platform-specific `detached: true` spawn in
					// `mcp/host/stdio-upstream.ts`, every external the embedded bash engine
					// runs via `Sessions::Detach` in `crates/shell/src/host.rs`, which
					// `setsid`s the child in `crates/shell/src/sys/spawn/unix.rs`) are
					// their own sessions, so pgid=0 does not reach them.
					process.kill(0, "SIGSTOP");
				} catch (err) {
					// The runtime refused the signal (e.g. a seccomp filter blocks SIGSTOP delivery
					// to the process group): the terminal comes back so the user is not stranded.
					process.removeListener("SIGCONT", onResume);
					throw err;
				}
				await resumed.promise;
			})
			.then(
				() => {
					resendProgramStatus();
					resendProgramResume();
				},
				(err: unknown) => {
					const reason = err instanceof Error ? err.message : String(err);
					this.ctx.showError(`Failed to suspend: ${reason}`);
				},
			)
			.finally(() => clearInterval(suspendKeepalive));
	}

	handleDequeue(): void {
		const popped = this.#popLastQueuedMessage();
		if (!popped) {
			this.ctx.showStatus("No queued messages to restore");
			return;
		}
		// Drop only the popped message's local-submission signature; the messages
		// left in the queue keep theirs so their delivery echo is still recognized
		// as local and does not blank the editor the dequeue just restored to.
		this.ctx.locallySubmittedUserSignatures.delete(`${popped.text}\u0000${popped.images?.length ?? 0}`);
		this.#restoreEntriesToEditor([popped], { queued: this.#restoresAsQueued(popped) });
		this.ctx.showStatus("Restored last queued message to editor", feedback.state);
	}

	/**
	 * Whether a dequeued entry returns as `=>` queue shorthand, so Enter queues it behind the turn
	 * again instead of steering it in. Only the main composer parses the shorthand, and it queues
	 * text verbatim: a skill invocation or builtin command (a queued `/compact`) returns as typed.
	 */
	#restoresAsQueued(popped: DequeuedMessage): boolean {
		return (
			popped.queue === "followUp" &&
			!this.ctx.focusedAgentId &&
			!this.#matchesBuiltinSlashCommand(popped.text) &&
			!isKnownSkillCommand(
				this.ctx,
				popped.text,
				popped.richText === undefined ? undefined : flattenRichText(popped.richText),
			)
		);
	}

	/**
	 * Pop the last restorable message from the viewed session's agent queues.
	 * Only the main session owns the separate compaction queue; focused views
	 * must not restore its messages into a subagent's composer.
	 */
	#popLastQueuedMessage(): DequeuedMessage | undefined {
		const yieldCompaction = this.ctx.focusedAgentId ? undefined : this.ctx.yieldCompaction;
		// Steering pops first, as in `AgentSession.popLastQueuedMessage`. Behind a yield compaction,
		// the session's follow-ups are older than it: the follow-ups it holds go next, then the request.
		const queued = yieldCompaction ? this.ctx.viewSession.getQueuedMessages() : undefined;
		if (!queued || queued.steering.length > queued.liveSteered) {
			const fromQueue = this.ctx.viewSession.popLastQueuedMessage();
			if (fromQueue) return fromQueue;
			if (this.ctx.focusedAgentId) return undefined;
		}
		const compaction = this.ctx.compactionQueuedMessages;
		if (compaction.length > 0) {
			const last = compaction[compaction.length - 1];
			this.ctx.compactionQueuedMessages = compaction.slice(0, -1);
			return {
				text: last.text,
				richText: last.richText,
				images: last.images,
				queue: last.mode === "steer" ? "steering" : "followUp",
			};
		}
		if (yieldCompaction) {
			this.ctx.yieldCompaction = undefined;
			return {
				text: yieldCompaction.text,
				richText: yieldCompaction.richText,
				images: yieldCompaction.images,
				queue: "followUp",
			};
		}
		return undefined;
	}

	/**
	 * Dispatch a `/skill:<name> [args]` invocation through `promptCustomMessage`
	 * using the supplied `streamingBehavior`. Returns false when the text is not
	 * a registered skill command and leaves the editor state untouched. Registered
	 * skills consume the full composer draft (text plus pending images) before
	 * dispatch; if dispatch rejects, the draft is restored so the user can retry.
	 */
	async #invokeSkillCommand(
		text: string,
		streamingBehavior: "steer" | "followUp",
		images?: ImageContent[],
		imageLinks?: (string | undefined)[],
		options?: { richText?: readonly RichTextPart[]; preserveDraft?: boolean; report?: ReportSubmission },
	): Promise<boolean> {
		const richText = options?.richText;
		const preserveDraft = options?.preserveDraft;
		const report = options?.report;
		if (!isKnownSkillCommand(this.ctx, text, richText)) return false;
		const draftImages = images && images.length > 0 ? [...images] : undefined;
		const draftImageLinks = draftImages && imageLinks && imageLinks.length > 0 ? [...imageLinks] : undefined;
		const restoreDraft = () => {
			if (report) return;
			if (preserveDraft) {
				restoreDetachedDraft(this.ctx.composer, richText ?? text, draftImages, draftImageLinks);
			} else {
				this.ctx.composer.setRichText(richText ?? text, draftImages ?? [], draftImageLinks);
			}
		};

		if (report || preserveDraft)
			submissionHistory(this.ctx.composer, text, richText, { programmatic: report !== undefined });
		else this.#clearDraft(text, richText);
		try {
			const dispatched = await invokeSkillCommandFromText(this.ctx, text, streamingBehavior, {
				images: draftImages,
				imageLinks: draftImageLinks,
				richText,
				optimistic: !report,
				propagateErrors: true,
				onPromptAdmitted: report && (() => report({ status: "accepted", kind: "skill" })),
				onPromptQueued: report && (() => report({ status: "queued" })),
			});
			if (!dispatched) restoreDraft();
			return dispatched;
		} catch (error) {
			restoreDraft();
			this.ctx.showError(error instanceof Error ? error.message : String(error));
			return true;
		} finally {
			if (this.ctx.session.isStreaming) {
				this.ctx.updatePendingMessagesDisplay();
			}
		}
	}

	async handleRetry(): Promise<void> {
		if (this.ctx.collabGuest) {
			this.ctx.showStatus("/retry is host-only during a collab session");
			return;
		}
		// Mid-request there is no failed turn yet: F5 abandons the request in flight instead.
		if (this.ctx.viewSession.requests.live) {
			this.restartRequest();
			return;
		}
		const didRetry = await this.ctx.viewSession.retry();
		// Composer text is an unsent draft, not the request retry() resends.
		if (!didRetry) {
			this.ctx.showStatus("Nothing to retry");
		}
	}

	/**
	 * Fail the viewed session's provider request in flight as a stream stall, so the
	 * session's automatic retry sends it again (F5 mid-request, the connection
	 * line's Abort & retry).
	 */
	restartRequest(): void {
		if (this.ctx.collabGuest) {
			this.ctx.showStatus("Restarting a request is host-only during a collab session");
			return;
		}
		const live = this.ctx.viewSession.requests?.live;
		if (!live) this.ctx.showStatus("No request in flight");
		else if (!live.restart()) this.ctx.showStatus("The request is already being aborted");
	}

	/**
	 * Queue `/queue` input behind an active turn, or start it immediately when idle.
	 * `detached` is a submission whose draft already left the editor: its
	 * attachments are queued and its text is restored if queueing fails. Without
	 * it, the live editor draft is the submission.
	 */
	async handleQueueCommand(
		text: string,
		detached?: Pick<SubmittedUserInput, "text" | "richText" | "images" | "imageLinks">,
		options?: { programmatic?: boolean },
	): Promise<void> {
		const composer = this.ctx.composer;
		const original = detached?.richText ?? (detached ? undefined : composer.richText());
		const source = detached ?? { images: [...composer.pendingImages], imageLinks: [...composer.pendingImageLinks] };
		const textPrefix = detached
			? detached.text.length - text.length
			: composer.expandedText().trim().length - text.length;
		await this.#queueForYield(text, {
			richText: stripDraftPrefix(original, Math.max(0, textPrefix)),
			images: source.images?.length ? source.images : undefined,
			imageLinks: source.imageLinks?.length ? source.imageLinks : undefined,
			original: detached ? { text: detached.text, richText: original } : undefined,
			programmatic: options?.programmatic,
		});
	}

	async #queueForYield(
		text: string,
		options: {
			historyText?: string;
			richText?: readonly RichTextPart[];
			images?: ImageContent[];
			imageLinks?: (string | undefined)[];
			original?: { text: string; richText?: readonly RichTextPart[] };
			programmatic?: boolean;
			report?: ReportSubmission;
		},
	): Promise<void> {
		const composer = this.ctx.composer;
		const report = options.report;
		const programmatic = options.programmatic || report !== undefined;
		const original = options.original ?? { text: options.historyText ?? text, richText: options.richText };
		if (this.ctx.collabGuest) {
			this.ctx.showStatus("/queue is host-only during a collab session");
			if (!programmatic)
				restoreDetachedDraft(composer, original.richText ?? original.text, options.images, options.imageLinks);
			return;
		}

		const messages: { text: string; richText?: readonly RichTextPart[]; images?: ImageContent[] }[] = [];
		const hasAtoms = options.richText?.some(part => typeof part !== "string");
		if (hasAtoms && options.richText) {
			for (const rich of splitQueuedRichText(options.richText)) {
				const compacted = options.images ? compactImageAtoms(rich, options.images) : undefined;
				const richText = compacted?.richText ?? rich;
				const imageList = compacted?.keep.map(index => options.images![index]!) ?? options.images;
				messages.push({
					text: richTextToLlmText(richText),
					richText,
					images: imageList?.length ? imageList : undefined,
				});
			}
		} else {
			const split = splitQueuedMessages(text);
			if (split.length === 0 && options.images?.length) split.push("");
			for (const [index, item] of split.entries())
				messages.push({ text: item, images: index === 0 ? options.images : undefined });
		}
		if (messages.length === 0) {
			if (!options.original) this.#clearDraft();
			this.ctx.showWarning("Usage: /queue <message> (or start a prompt with -> / =>)");
			return;
		}
		if (options.historyText !== undefined)
			submissionHistory(composer, options.historyText, original.richText, { programmatic });
		if (!options.original) this.#clearDraft();

		this.releaseStaleYieldCompaction();
		if (this.ctx.session.isCompacting || this.ctx.yieldCompaction) {
			for (const message of messages)
				this.ctx.compactionQueuedMessages.push({ ...message, mode: "followUp", programmatic });
			report?.({ status: "queued" });
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.showStatus(
				messages.length === 1
					? "Queued message for after compaction"
					: `Queued ${messages.length} messages for after compaction`,
				feedback.state,
			);
			return;
		}

		const startImmediately = !this.ctx.session.isStreaming && this.ctx.session.queuedMessageCount === 0;
		let queuedCount = 0;
		try {
			if (startImmediately) {
				const [first, ...rest] = messages;
				const followUps: PromptFollowUp[] | undefined = rest.length
					? rest.map(item =>
							item.richText ? { text: item.text, richText: item.richText, images: item.images } : item.text,
						)
					: undefined;
				const disposeRest = rest.map(message =>
					this.ctx.recordLocalSubmission(message.text, message.images?.length ?? 0, message.richText),
				);
				const imageLinks = first!.images?.map(image => options.imageLinks?.[options.images?.indexOf(image) ?? -1]);
				if (!programmatic && this.ctx.onInputCallback) {
					this.ctx.onInputCallback(
						this.ctx.startPendingSubmission({
							...first!,
							imageLinks,
							streamingBehavior: "followUp",
							followUps,
						}),
					);
				} else {
					try {
						await this.ctx.withLocalSubmission(
							first!.text,
							() =>
								this.ctx.session.prompt(first!.text, {
									images: first!.images,
									richText: first!.richText,
									streamingBehavior: "followUp",
									followUps,
									restoreOnDrop: programmatic ? false : undefined,
									onPromptAdmitted: report && (() => report({ status: "accepted", kind: "message" })),
									onPromptQueued: report && (() => report({ status: "queued" })),
								}),
							{ imageCount: first!.images?.length ?? 0, richText: first!.richText },
						);
					} catch (error) {
						for (const dispose of disposeRest) dispose();
						if (!followUps) throw error;
						this.ctx.showError(error instanceof Error ? error.message : String(error));
						return;
					}
				}
				queuedCount = messages.length;
			}
			while (queuedCount < messages.length) {
				const item = messages[queuedCount]!;
				await this.ctx.withLocalSubmission(
					item.text,
					() => this.ctx.session.followUp(item.text, item.images, { richText: item.richText }),
					{
						imageCount: item.images?.length ?? 0,
						richText: item.richText,
					},
				);
				queuedCount++;
				report?.({ status: "queued" });
			}
		} catch (error) {
			if (programmatic) throw error;
			if (queuedCount === 0) {
				restoreDetachedDraft(composer, original.richText ?? original.text, options.images, options.imageLinks);
			} else {
				this.#restoreEntriesToEditor(messages.slice(queuedCount), { queued: true, keepQueuePrefix: true });
			}
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}

		this.ctx.updatePendingMessagesDisplay();
		// A message sent right away shows in the transcript; only the ones left waiting need a status.
		const waiting = startImmediately ? queuedCount - 1 : queuedCount;
		if (queuedCount === messages.length && waiting > 0) {
			this.ctx.showStatus(
				startImmediately
					? `Sent first message; queued ${waiting} for later yields`
					: waiting === 1
						? "Queued message for when the agent yields"
						: `Queued ${waiting} messages for when the agent yields`,
				feedback.state,
			);
		}
	}

	/** Send editor text as a follow-up message (queued behind current stream). */
	async handleFollowUp(): Promise<void> {
		// Sent with its attachments: one still loading holds the follow-up until it is in.
		if (this.ctx.composer.afterAttachments(() => void this.handleFollowUp())) return;
		const composer = this.ctx.composer;
		const captured = this.#captureDraft(composer.expandedText().trim(), composer.richText());
		let { text, richText, images, imageLinks } = captured;
		const audios = captured.audios;
		if (!text && !images && !audios && !richText?.length) return;

		// Focused subagent session: follow-ups go to it; non-chat input is gated.
		if (this.ctx.focusedAgentId && !this.ctx.approvalOwnsComposer) {
			await this.#submitToAgent(this.ctx.focusedAgentId, text, "followUp", richText, images, imageLinks);
			return;
		}

		// Detach before the first await: another Ctrl+Enter cannot submit the
		// same draft, and later typing belongs to the next submission.
		this.#clearDraft();
		// The conversation this was sent in; a queued `/compact` must not land in another one.
		const origin = conversationPosition(this.ctx.sessionManager);
		// Until this submission reaches the session (`prompt()` admits it synchronously) or finishes
		// locally, the session cannot see it; a queued `/compact` waits for it (`waitForSubmissionDispatches`).
		const dispatch = Promise.withResolvers<void>();
		this.#submissionDispatches.add(dispatch.promise);
		const admitted = () => {
			if (this.#submissionDispatches.delete(dispatch.promise)) dispatch.resolve();
		};
		try {
			// Input hooks pass in submission order (shared with Enter, see `#submissionHookOrder`), so a
			// slow hook on a queued `/compact` cannot let later input reach the queues first. Dispatch past
			// this point decides queue placement synchronously.
			const earlier = this.#submissionHookOrder;
			const hooksDone = Promise.withResolvers<void>();
			this.#submissionHookOrder = hooksDone.promise;
			try {
				await earlier;
				if (this.ctx.session.hasPendingDeferredExtensions) await this.ctx.session.loadDeferredExtensions();
				if (this.ctx.session.extensionRunner?.hasHandlers("input")) {
					try {
						const input = await this.#runInputHandlers(text, images, imageLinks, richText);
						if (!input) return;
						({ text, richText, images, imageLinks } = input);
					} catch (error) {
						restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
						this.ctx.showError(error instanceof Error ? error.message : String(error));
						return;
					}
				}
			} finally {
				hooksDone.resolve();
			}
			await this.#dispatchFollowUp(text, richText, images, imageLinks, origin, admitted, audios);
		} finally {
			admitted();
		}
	}

	/** Dispatch a follow-up-key submission that passed its input hooks. `admitted` fires once the session holds it. */
	async #dispatchFollowUp(
		text: string,
		richText: readonly RichTextPart[] | undefined,
		images: ImageContent[] | undefined,
		imageLinks: (string | undefined)[] | undefined,
		origin: ConversationPosition,
		admitted: () => void,
		audios?: AudioContent[],
	): Promise<void> {
		// Ctrl+Enter detached the draft before the first await, so a side command
		// has no editor state left to release; a render failure hands it back.
		const restoreSideDraft = {
			restore: () => restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks),
		};

		// Compaction first: while compacting, free text gets queued via
		// `queueCompactionMessage`, and `/skill:*` rides the same queue so a
		// skill typed during compaction is not lost or short-circuited through
		// `promptCustomMessage`. The compaction-resume path re-parses the
		// queued text into a user-attributed skill invocation before delivery.
		// Side commands answer now instead: the queue would deliver them as a
		// main-turn prompt. Builtins keep precedence, as in the dispatch below.
		// A compaction queued for the next yield holds later follow-ups the same
		// way, so they run after it.
		this.releaseStaleYieldCompaction();
		if (
			(this.ctx.session.isCompacting || this.ctx.yieldCompaction) &&
			!shouldSkipHistory(text) &&
			parseSlashCommand(text)?.name !== "secrets"
		) {
			if (
				text &&
				!this.#matchesBuiltinSlashCommand(text) &&
				(await this.#runSideFileCommand(text, restoreSideDraft))
			) {
				return;
			}
			this.ctx.queueCompactionMessage(text, "followUp", images, { preserveDraft: true, richText });
			return;
		}

		if (text) {
			try {
				const input = { richText, images, imageLinks };
				const slashResult = await executeBuiltinSlashCommand(text, {
					ctx: this.ctx,
					input,
					draftDetached: true,
					followUp: origin,
				});
				const remaining = this.#settleSlashCommand(text, slashResult, richText);
				if (remaining === undefined) return;
				if (remaining !== text) {
					richText = text.endsWith(remaining)
						? stripDraftPrefix(richText, text.length - remaining.length)
						: undefined;
					text = remaining;
				}
			} catch (error) {
				restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
				this.ctx.showError(error instanceof Error ? error.message : String(error));
				return;
			}
		}

		if (text && (await this.#runSideFileCommand(text, restoreSideDraft))) return;

		// Skill commands invoke through the custom-message path regardless of
		// which keybinding submitted them. Enter routes them as `steer`;
		// Ctrl+Enter (this handler) routes them as `followUp`.
		if (await this.#invokeSkillCommand(text, "followUp", images, imageLinks, { richText, preserveDraft: true })) {
			return;
		}

		// Hand the message back on dispatch failure (model/API-key validation,
		// queue rejection): restore both text AND pending images so an image-only
		// or text+image draft can be retried, mirroring the main submit error path.
		const restoreOnError = (error: unknown) => {
			restoreDetachedDraft(this.ctx.composer, richText ?? text, images, imageLinks);
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		};

		if (this.ctx.session.isStreaming) {
			this.ctx.composer.addToHistory(text, richText);
			try {
				await this.ctx.withLocalSubmission(
					text,
					() => {
						const pending = this.ctx.session.prompt(text, {
							streamingBehavior: "followUp",
							images,
							audios,
							richText,
						});
						admitted();
						return pending;
					},
					{ imageCount: images?.length ?? 0, richText },
				);
			} catch (error) {
				restoreOnError(error);
			}
			this.ctx.updatePendingMessagesDisplay();
			return;
		}

		// Not streaming — just submit normally
		this.ctx.composer.addToHistory(text, richText);
		try {
			await this.ctx.withLocalSubmission(
				text,
				() => {
					const pending = this.ctx.session.prompt(text, { images, audios, richText });
					admitted();
					return pending;
				},
				{ imageCount: images?.length ?? 0, richText },
			);
		} catch (error) {
			restoreOnError(error);
		}
	}

	restoreQueuedMessagesToEditor(options?: { abort?: boolean; currentText?: string }): number {
		const queued = this.#withdrawQueuedMessages({
			forInterrupt: options?.abort,
			currentText: options?.currentText,
		});
		if (options?.abort) {
			void this.ctx.session.abort({ reason: USER_INTERRUPT_LABEL, detachTools: queued > 0 });
		}
		return queued;
	}

	/**
	 * Hand every queued message back to the editor without stopping the run; the caller decides
	 * whether the run ends. `forInterrupt` records extension/agent messages in the transcript so a
	 * post-abort drain cannot auto-resume on them. Returns the number of restored entries.
	 */
	#withdrawQueuedMessages(options?: { forInterrupt?: boolean; currentText?: string }): number {
		this.ctx.locallySubmittedUserSignatures.clear();
		const { steering, followUp } = this.ctx.session.clearQueue({ forInterrupt: options?.forInterrupt });
		// Messages typed while compacting live in `compactionQueuedMessages`, not the
		// agent queue `clearQueue()` drains — but the pending bar shows the same
		// "Alt+Up to edit" hint for them (ui-helpers `updatePendingMessagesDisplay`).
		// Drain them here too so the restore recovers every message the hint
		// advertises; otherwise a skill/text queued during compaction is stranded.
		const compactionQueued = this.ctx.compactionQueuedMessages;
		this.ctx.compactionQueuedMessages = [];
		const yieldCompaction = this.ctx.yieldCompaction;
		this.ctx.yieldCompaction = undefined;
		const allQueued = [
			...steering,
			...compactionQueued.filter(e => e.mode === "steer"),
			...followUp,
			...(yieldCompaction ? [yieldCompaction] : []),
			...compactionQueued.filter(e => e.mode === "followUp"),
		];
		this.#restoreEntriesToEditor(allQueued, { currentText: options?.currentText });
		return allQueued.length;
	}

	/**
	 * Hand a queued `/compact` and the input waiting in the compaction queue (follow-ups held behind
	 * the request, or input typed while a compaction runs) back to the editor: the conversation it was
	 * queued for is no longer the one that will receive it.
	 */
	restoreCompactionQueueToEditor(status = "Conversation changed: queued input returned to the editor"): void {
		const request = this.ctx.yieldCompaction;
		const held = this.ctx.compactionQueuedMessages;
		this.ctx.compactionQueueOrigin = undefined;
		if (!request && held.length === 0) return;
		this.ctx.yieldCompaction = undefined;
		this.ctx.compactionQueuedMessages = [];
		const drafts = held.filter(message => !message.programmatic);
		if (request || drafts.length) {
			this.#restoreEntriesToEditor(request ? [request, ...drafts] : drafts);
			this.ctx.showStatus(status);
		}
		if (drafts.length < held.length) this.ctx.showStatus("Queued extension input was not sent");
	}

	/** A queued `/compact` whose conversation is gone (switch, tree move) goes back to the editor. */
	releaseStaleYieldCompaction(): void {
		const request = this.ctx.yieldCompaction;
		if (!request || this.ctx.session.isSessionTransitioning) return;
		if (!continuesConversation(this.ctx.sessionManager, request)) this.restoreCompactionQueueToEditor();
	}

	/** Esc stopped the run: a queued `/compact` and the follow-ups behind it go back to the editor. */
	#restoreYieldCompactionOnStop(): void {
		if (this.ctx.yieldCompaction) {
			this.restoreCompactionQueueToEditor("Run stopped: queued compaction returned to the editor");
		}
	}

	/**
	 * Resolves once every submission (Enter or the follow-up key) reached the session (prompt or
	 * custom-message admission, or the pending-submission hand-off) or finished dispatching locally.
	 */
	async waitForSubmissionDispatches(): Promise<void> {
		while (this.#submissionDispatches.size > 0) await Promise.all(this.#submissionDispatches);
	}

	/** Track an Enter submission from the moment it is taken until its dispatch ends. */
	async #trackSubmission(
		text: string,
		richText: readonly RichTextPart[],
		dispatch: (text: string, richText: readonly RichTextPart[]) => Promise<void>,
	): Promise<void> {
		const done = Promise.withResolvers<void>();
		this.#submissionDispatches.add(done.promise);
		try {
			await dispatch(text, richText);
		} catch (error) {
			// Enter has already cleared the field. Keep the session usable, without erasing newer typing.
			logger.error("Interactive submission failed", { err: error });
			this.#restoreResetSubmission(richText ?? text);
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		} finally {
			this.#submissionDispatches.delete(done.promise);
			done.resolve();
		}
	}

	/**
	 * Merge queued entries (oldest→newest) ahead of the current draft, folding
	 * their images back into the pending-image buffer and refreshing the pending
	 * bar. Shared by the Alt+Up dequeue (one entry) and the Esc restore-all path.
	 * `queued` restores the entries as one `=>` queue message: ahead of an empty
	 * draft, or as the first item of a draft already in that form; any other draft
	 * keeps the plain merge. Returns the number of entries restored.
	 */
	#restoreEntriesToEditor(
		entries: RestoredQueuedMessage[],
		options?: { currentText?: string; queued?: boolean; keepQueuePrefix?: boolean },
	): number {
		if (entries.length === 0) {
			this.ctx.updatePendingMessagesDisplay();
			return 0;
		}
		const composer = this.ctx.composer;
		const images = [...composer.pendingImages];
		const links = [...composer.pendingImageLinks];
		const restored: RichText[] = [];
		for (const entry of entries) {
			const rich = entry.richText ?? legacyTextToRichText(entry.text);
			restored.push(shiftImageAtoms(rich, images.length, entry.images?.length ?? 0));
			if (entry.images) {
				images.push(...entry.images);
				links.push(...entry.images.map(() => undefined));
			}
		}
		const current = options?.currentText;
		const draft =
			current === undefined || current === composer.text() ? composer.richText() : legacyTextToRichText(current);
		const queuedDraft = options?.queued && parseQueueShorthand(richTextToLlmText(draft).trim()) !== undefined;
		const combined: RichText =
			options?.queued && (queuedDraft || !flattenRichText(draft).length)
				? formatQueuedRichText(
						queuedDraft
							? [...restored, ...splitQueuedRichText(stripDraftPrefix(flattenRichText(draft), 2) ?? [])]
							: restored,
					)
				: [
						...(options?.keepQueuePrefix
							? [formatQueuedRichText(restored)]
							: restored.flatMap((rich, index) => (index ? ["\n\n", rich] : [rich]))),
						...(flattenRichText(draft).length ? ["\n\n", draft] : []),
					];
		composer.setRichText(combined, images, links);
		this.ctx.updatePendingMessagesDisplay();
		return entries.length;
	}

	/**
	 * Insert the chip of an image or video attachment still loading, numbered after the draft's
	 * images. The buffer holds the compact chip token; the atom table expands it to the bracketed
	 * marker (the wire/transcript format) on submit, its pixel size stated once it lands.
	 */
	#beginComposerAttachment(kind: "image" | "video"): AttachmentLoad {
		return this.ctx.composer.beginAttachment(kind);
	}

	/**
	 * Load a pasted image (or the image a read in progress yields) into chip `load`: normalized,
	 * auto-resized and committed as {@link #preparePastedImage} does, then landed. False, the chip
	 * gone, when there is no supported image.
	 */
	async #loadPastedImage(
		load: AttachmentLoad,
		pending: ImageContent | Promise<ImageContent | null>,
		unsupportedMessage: string,
		sourcePath?: string,
	): Promise<boolean> {
		try {
			const image = await pending;
			if (!image) {
				load.fail();
				return false;
			}
			load.progress(0.1);
			const prepared = await this.#preparePastedImage(image, unsupportedMessage, sourcePath, fraction =>
				load.progress(fraction),
			);
			if (!prepared) {
				load.fail();
				return false;
			}
			await this.#landAttachment(load, prepared.image, prepared.source);
			return true;
		} catch (error) {
			load.fail();
			throw error;
		}
	}

	/** Land `imageData` in chip `load`, tagged with its `source` file, with its chip link and pixel size. */
	async #landAttachment(load: AttachmentLoad, imageData: ImageContent, source?: ImageAttachmentSource): Promise<void> {
		const image: ImageContent = source
			? tagImageAttachmentSource(imageData, source.path, source.kind, {
					keptPath: source.keptPath,
					videoId: source.videoId,
				})
			: { type: "image", data: imageData.data, mimeType: imageData.mimeType };
		// The source URL stays on the image for the model; the chip opens the file itself,
		// or a stable blob copy of the original bytes behind an internal URL (else the payload).
		const [imageLink] = await materializeImageChipLinks([image], this.ctx.sessionManager);
		load.progress(0.95);
		const dims = await this.#imageDimensions(imageData);
		load.land(image, dims && { w: dims.width, h: dims.height }, imageLink);
	}

	/** Probe pixel dimensions for the marker label (`[Image #N, WxH]`). Returns undefined when the
	 *  header can't be decoded, so the caller falls back to a bare `[Image #N]`. */
	async #imageDimensions(image: ImageContent): Promise<{ width: number; height: number } | undefined> {
		try {
			const { width, height } = await new Bun.Image(Buffer.from(image.data, "base64")).metadata();
			if (width && height) return { width, height };
		} catch {
			// Unknown/corrupt header — fall back to a bare label.
		}
		return undefined;
	}

	/**
	 * Attach a pasted image to an image-accepting prompt, prepared like a main-editor attachment.
	 * False when the image is unsupported or focus moved meanwhile.
	 */
	async #attachPromptImage(
		target: PromptPasteTarget,
		image: ImageContent,
		unsupportedMessage: string,
		sourcePath?: string,
	): Promise<boolean> {
		const prepared = await this.#preparePastedImage(image, unsupportedMessage, sourcePath);
		if (!prepared) return false;
		const dims = await this.#imageDimensions(prepared.image);
		if (this.#focusedPromptPasteTarget() !== target) return false;
		target.attachImage(
			prepared.source
				? tagImageAttachmentSource(prepared.image, prepared.source.path, prepared.source.kind)
				: prepared.image,
			dims,
		);
		return true;
	}

	/** Convert `image` to a supported format and auto-resize it; `progress` hears each step done (0–1). */
	async #normalizePastedImage(
		image: ImageContent,
		unsupportedMessage: string,
		progress?: (fraction: number) => void,
	): Promise<ImageContent | null> {
		let imageData = await ensureSupportedImageInput(image);
		if (!imageData) {
			this.ctx.showStatus(unsupportedMessage);
			return null;
		}
		progress?.(0.3);
		if (!cfgImagesNoAutoResize.get(settings)) {
			try {
				const resized = await resizeImage({ type: "image", data: imageData.data, mimeType: imageData.mimeType });
				imageData = { type: "image", data: resized.data, mimeType: resized.mimeType };
			} catch {
				// Keep the normalized image when resize fails.
			}
		}
		progress?.(0.75);
		return imageData;
	}

	/**
	 * Normalize a pasted image. Every attachment gets a file so tools can read, copy, or upload it:
	 * file-pasted images keep their original path; clipboard bitmaps are committed to the session
	 * and referenced by a relocation-safe `local://` URL. The reference reaches the model via the
	 * attachment source notice (see `renderAttachmentSourceNotice`).
	 */
	async #preparePastedImage(
		image: ImageContent,
		unsupportedMessage: string,
		sourcePath?: string,
		progress?: (fraction: number) => void,
	): Promise<{
		image: ImageContent;
		source: ImageAttachmentSource | undefined;
	} | null> {
		const normalized = await this.#normalizePastedImage(image, unsupportedMessage, progress);
		if (!normalized) return null;
		const path = sourcePath ?? (await this.#persistPastedImage(image));
		progress?.(0.85);
		return {
			image: normalized,
			source: path ? { path, kind: "image" } : undefined,
		};
	}

	/**
	 * Commit clipboard image bytes to the session's `local://` root (inside the session
	 * artifact directory), as pasted: full resolution, before model auto-resize. Named by
	 * content hash so re-pasting the same screenshot reuses one file. Returns the
	 * `local://` URL rather than an absolute path: `/move` relocates the artifact
	 * directory, and the URL resolves against the session's current root. Returns
	 * undefined when the write fails; the image still attaches, just without a reference.
	 */
	async #persistPastedImage(image: ImageContent): Promise<string | undefined> {
		const bytes = Buffer.from(image.data, "base64");
		const extension = blobExtensionForImageMimeType(image.mimeType) ?? "png";
		const url = `local://pasted-image-${Bun.hash(bytes).toString(16)}.${extension}`;
		try {
			const filePath = InternalUrlRouter.instance().locateSync(url, {
				localProtocolOptions: {
					getArtifactsDir: () => this.ctx.sessionManager.getArtifactsDir(),
					getSessionId: () => this.ctx.sessionManager.getSessionId(),
				},
			});
			if (filePath === undefined) throw new Error(`No local file backs ${url}`);
			await Bun.write(filePath, bytes);
			return url;
		} catch (error) {
			logger.warn("failed to persist pasted image", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		}
	}

	/**
	 * Win+Shift+S on Windows 11 leaves the screenshot bitmap on the clipboard
	 * while the terminal pastes a transient packaged-app TempState path
	 * (…\MicrosoftWindows.Client.Core_*\TempState\…) that is already gone — or
	 * never materialized — by the time we read it. Whenever a pasted image path
	 * can't be turned into an image locally, those clipboard bytes are the real
	 * payload, so prefer them before degrading to a text paste.
	 *
	 * Skipped over SSH: the clipboard read would hit the remote host, not the
	 * terminal that holds the screenshot. Returns true when the clipboard owned
	 * the outcome (image attached, or an unsupported-format status surfaced), so
	 * the caller stops without emitting its own degraded diagnostic.
	 */
	/**
	 * Attach a pasted video path as a contact-sheet preview grid through the
	 * image pipeline: its chip shows (ending the paste's `hold`) once the path
	 * resolves, loading while the sheet is built. A missing ffmpeg (or probe
	 * failure) degrades to a text paste with an actionable status; ENOENT
	 * propagates to the caller's clipboard-fallback handling.
	 */
	async #attachPastedVideo(pastedPath: string, hold?: PasteHold): Promise<void> {
		const sessionId = this.ctx.sessionManager.getSessionId();
		const absolutePath = await resolveReadPath(pastedPath, this.ctx.sessionManager.getCwd());
		const load = this.#beginComposerAttachment("video");
		hold?.release();
		const timeout = AbortSignal.timeout(VIDEO_PASTE_TIMEOUT_MS);
		const signal = hold ? AbortSignal.any([hold.signal, timeout]) : timeout;
		try {
			const meta = await probeVideo(absolutePath, signal);
			if (!meta.videoCodec && meta.audioCodec) {
				// Audio-only WebM container: drop the video chip and attach through the audio pipeline.
				load.fail();
				await this.#attachPastedAudio(pastedPath, hold, audioMimeForPath(absolutePath), sessionId);
				return;
			}
			load.progress(0.2);
			const [sheet, kept] = await Promise.all([
				buildVideoContactSheetPng(absolutePath, meta, signal),
				persistSessionMediaFile(absolutePath, "video", this.ctx.sessionManager),
			]);
			load.progress(0.6);
			const preview = await this.#normalizePastedImage(
				{ type: "image", data: sheet.png.data, mimeType: sheet.png.mimeType },
				"Unsupported pasted video preview format",
			);
			if (!preview) {
				load.fail();
				return;
			}
			await this.#landAttachment(load, preview, { path: absolutePath, kind: "video", keptPath: kept?.url });
		} catch (error) {
			if (error instanceof VideoError) {
				this.ctx.composer.insertText(pastedPath);
				// Failing the last load can synchronously submit this draft.
				load.fail();
				this.ctx.showStatus(error.message);
				return;
			}
			load.fail();
			throw error;
		}
	}

	async #attachPastedAudio(
		pastedPath: string,
		hold?: PasteHold,
		mimeOverride?: string,
		sessionId = this.ctx.sessionManager.getSessionId(),
	): Promise<void> {
		if (this.ctx.sessionManager.getSessionId() !== sessionId) return;
		const absolutePath = await resolveReadPath(pastedPath, this.ctx.sessionManager.getCwd());
		if (this.ctx.sessionManager.getSessionId() !== sessionId) return;
		const load = this.ctx.composer.beginAudioAttachment();
		hold?.release();
		const timeout = AbortSignal.timeout(VIDEO_PASTE_TIMEOUT_MS);
		const signal = hold ? AbortSignal.any([hold.signal, timeout]) : timeout;
		try {
			load.progress(0.2);
			const prepared = await prepareAudioContent(absolutePath, {
				signal,
				mimeType: mimeOverride,
				waveform: true,
			});
			// Skip persistence and landing if /new or a session switch happened while preparing.
			if (this.ctx.sessionManager.getSessionId() !== sessionId) {
				load.fail();
				return;
			}
			load.progress(0.5);
			const kept = await persistSessionMediaFile(absolutePath, "audio", this.ctx.sessionManager);
			if (this.ctx.sessionManager.getSessionId() !== sessionId) {
				load.fail();
				return;
			}
			const audio = { ...prepared.audio, sourcePath: kept?.url ?? absolutePath };
			load.progress(0.95);
			load.land(audio, prepared.meta.durationSec, absolutePath, prepared.waveform);
		} catch (error) {
			if (error instanceof AudioError) {
				if (this.ctx.sessionManager.getSessionId() !== sessionId) {
					load.fail();
					return;
				}
				this.ctx.composer.insertText(pastedPath);
				load.fail();
				this.ctx.showStatus(error.message);
				return;
			}
			load.fail();
			throw error;
		}
	}

	/**
	 * Route enhanced-paste text to whatever has focus, as the bracketed paste a terminal without
	 * enhanced paste sends: modal prompts (OAuth API-key entry, Perplexity OTP, GitHub Enterprise
	 * URL, manual redirect URL) and dialogs that keep their field inside take it there, never the
	 * hidden composer (#2127). The composer takes it as a paste too, so a pasted or dropped image
	 * path attaches (#3506) instead of landing as text.
	 */
	#pasteTextIntoFocus(text: string): void {
		if (!this.ctx.shell.paste(text)) this.#pasteIntoComposer(text);
	}

	/**
	 * Paste clipboard HTML as Markdown: text alone as a text paste, else its text and images
	 * in order through the focused image destination, each image attached where it stood. A
	 * page's blank placeholder images are left out, and text that reaches the large-paste menu
	 * gets one decision for the whole paste.
	 */
	async #pasteHtml(html: string): Promise<void> {
		const parsed = htmlToPaste(html);
		if (parsed?.richText !== undefined && this.#composerTakesPaste()) {
			await this.#pasteClipboardDocument(parsed.richText, parsed.images);
			return;
		}
		if (!parsed) {
			this.ctx.showStatus("Clipboard paste was empty");
			return;
		}
		if (parsed.every(part => typeof part === "string")) {
			this.#pasteTextIntoFocus(parsed.join(""));
			return;
		}
		// The paste lands where it started, even if a dialog takes focus while its images are checked.
		const destination = this.#composerTakesPaste() ? "composer" : this.#focusedPromptPasteTarget();
		// A Send click (which no input hold sees) waits for the paste's parts, as for its loading chips.
		const reserved = destination === "composer" ? this.ctx.composer.reserveAttachments() : undefined;
		// Later input waits while the images are checked, as it does for their loading chips.
		await this.#trackImagePaste(async hold => {
			// Only a page's own HTML holds placeholders; an omp or Tern copy's images are attachments.
			const { parts, blank } =
				parsed.richText === undefined ? await withoutBlankImages(parsed) : { parts: parsed, blank: 0 };
			// Esc or Ctrl+C while the images were checked cancels the paste before any of it lands.
			if (hold.signal.aborted) {
				this.ctx.showStatus("Paste cancelled");
				return;
			}
			if (blank > 0) this.ctx.showStatus(`Left out ${blank} blank placeholder image${blank === 1 ? "" : "s"}`);
			const images = parts.filter((part): part is ImageContent => typeof part !== "string");
			if (images.length === 0) {
				const text = parts.join("");
				if (!text.trim()) return;
				if (destination === "composer") {
					if (this.#composerTakesPaste()) this.#pasteTextIntoFocus(text);
					else this.#pasteIntoComposer(text);
				} else if (destination) {
					// The prompt it started in, and only while that prompt still holds focus, as an image paste's text.
					if (this.#focusedPromptPasteTarget() === destination) this.#pasteTextIntoFocus(text);
				} else this.#pasteTextIntoFocus(text);
				return;
			}
			if (destination === "composer") {
				// Markers add no lines, so the text alone tells whether the menu is in reach.
				const unmarked = parts.filter(part => typeof part === "string").join("");
				const lineCount = unmarked.split("\n").length;
				if (this.#largePasteOpensMenu(lineCount)) {
					// Numbered as the composer will number their chips, after the images the draft keeps.
					let n = this.ctx.composer.keptImageCount();
					const text = parts.map(part => (typeof part === "string" ? part : `[image ${++n}]`)).join("");
					if (collapsesPaste(text)) {
						await this.#pasteLargeRichText(text, lineCount, images, hold);
						return;
					}
				}
			}
			await this.#routeImagePaste(
				sink => {
					// Every part takes its place at once (an image as its loading chip), in order.
					const attached: Promise<boolean>[] = [];
					for (const part of parts) {
						if (typeof part === "string") sink.pasteText(part);
						else attached.push(sink.attach(part, `Unsupported pasted image format: ${part.mimeType}`));
					}
					return Promise.all(attached);
				},
				hold,
				destination,
			);
		}).finally(reserved);
	}

	/**
	 * A rich paste whose text reaches the large-paste menu: one decision covers all of it, each
	 * image marked `[image N]` where it stood (a saved file keeps the order), and the images follow
	 * in the composer as chips, in that order. Composer input waits until they are in the draft, as
	 * for a protected paste, while the menu (after a pasted secret's prompt) takes keys.
	 */
	async #pasteLargeRichText(
		text: string,
		lineCount: number,
		images: readonly ImageContent[],
		hold: PasteHold,
	): Promise<void> {
		await this.#duringProtectedPaste(async () => {
			hold.release();
			const sessionId = this.ctx.session.sessionId;
			const spans = isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings)) ? detectPastedSecrets(text) : [];
			const content = spans.length > 0 ? await this.#namePastedSecrets(text, spans) : text;
			if (this.ctx.session.sessionId !== sessionId) return;
			await this.presentLargePasteMenu(content, lineCount);
			// The composer that took the text, not whatever holds focus once the menu closes.
			await this.#trackImagePaste(chips => {
				const sink = this.#editorImageSink(chips);
				return Promise.all(
					images.map(image => sink.attach(image, `Unsupported pasted image format: ${image.mimeType}`)),
				);
			});
		});
	}

	/** Whether a paste goes to the main composer: nothing or the composer is focused, or the focused dialog is the composer owner and currently owns input. */
	#composerTakesPaste(): boolean {
		const focused = this.ctx.shell.focused();
		if (!focused || focused === this.ctx.composer.field) return true;
		const owner = this.ctx.composerOwner;
		return owner !== undefined && containsNode(owner.node, focused) && owner.owns();
	}

	/** The image-accepting prompt holding focus, if any. */
	#focusedPromptPasteTarget(): InteractiveModeContext["promptPasteTarget"] {
		const target = this.ctx.promptPasteTarget;
		const focused = this.ctx.shell.focused();
		return target && focused && containsNode(target.node, focused) ? target : undefined;
	}

	/** Route an image paste to the focused destination; a dialog that can't take the image refuses it (#6057). */
	#pasteImageIntoFocus(
		paste: (sink: ImagePasteSink) => Promise<unknown>,
		{ holdUntilSettled: untilSettled = false } = {},
	): Promise<void> {
		return this.#trackImagePaste(hold =>
			this.#routeImagePaste(
				paste,
				untilSettled ? holdUntilSettled(hold) : hold,
				this.#composerTakesPaste() ? "composer" : this.#focusedPromptPasteTarget(),
			),
		);
	}

	/** Paste into `destination`, chosen when the paste began: the composer or an image-accepting prompt. */
	async #routeImagePaste(
		paste: (sink: ImagePasteSink) => Promise<unknown>,
		hold: PasteHold,
		destination: "composer" | PromptPasteTarget | undefined,
	): Promise<void> {
		if (destination === "composer") {
			await paste(this.#editorImageSink(hold));
			return;
		}
		if (!destination) {
			this.ctx.showStatus("Image paste is not supported in this prompt");
			return;
		}
		const promptPaste = this.#beginPromptImagePaste(destination);
		try {
			await paste(promptPaste.sink);
		} finally {
			promptPaste.finish();
		}
	}

	/** Start one paste into an image-accepting prompt; `finish` delivers the collected text once. */
	#beginPromptImagePaste(target: PromptPasteTarget): PromptImagePaste {
		const pasted: string[] = [];
		// Images attach one after another, in the order the paste hands them over.
		let attaching: Promise<unknown> = Promise.resolve();
		return {
			sink: {
				attach: (pending, unsupportedMessage, sourcePath) => {
					const attached = attaching.then(async () => {
						const image = await pending;
						return image ? this.#attachPromptImage(target, image, unsupportedMessage, sourcePath) : false;
					});
					attaching = attached.catch(() => {});
					return attached;
				},
				pasteText: text => {
					pasted.push(text);
				},
			},
			finish: () => {
				const text = pasted.join(" ");
				// Typed, not pasted again: the prompt would take a refused path for a path paste, forever.
				if (text && this.#focusedPromptPasteTarget() === target) target.insertText(text);
			},
		};
	}

	/**
	 * Over SSH the readable clipboard is the remote host's, not the one the user copied into, so a
	 * paste key the terminal forwarded instead of pasting must not read it.
	 */
	#clipboardIsTerminalLocal(): boolean {
		return this.clipboard.isTerminalLocal?.() ?? true;
	}

	async #tryPasteClipboardImage(sink: ImagePasteSink, clipboard: ClipboardReads = this.clipboard): Promise<boolean> {
		if (!this.#clipboardIsTerminalLocal()) return false;
		try {
			const image = await clipboard.readImage();
			if (!image) return false;
			await sink.attach(
				{ type: "image", data: image.data.toBase64(), mimeType: image.mimeType },
				`Unsupported clipboard image format: ${image.mimeType}`,
			);
			return true;
		} catch {
			return false;
		}
	}

	handleImagePathPaste(path: string): Promise<void> {
		return this.#pasteImageIntoFocus(sink => this.#pasteImagePath(path, sink));
	}

	async #pasteImagePaths(
		paths: readonly string[],
		sink: ImagePasteSink,
		clipboard: ClipboardReads = this.clipboard,
	): Promise<void> {
		// The fallback for one path (a clipboard image or literal text) must land before the next path.
		for (const [index, path] of paths.entries()) {
			if (sink.signal?.aborted) {
				// A cancelled paste keeps the paths it has not loaded, as text.
				sink.pasteText(paths.slice(index).join(" "));
				return;
			}
			await this.#pasteImagePath(path, sink, clipboard);
		}
	}

	/** `clipboard`: where an unreadable path falls back to the copied image ({@link #snapshotClipboard}). */
	async #pasteImagePath(
		path: string,
		sink: ImagePasteSink,
		clipboard: ClipboardReads = this.clipboard,
	): Promise<void> {
		try {
			if (isAudioPath(path)) {
				if (sink.attachAudio) {
					await sink.attachAudio(path);
					return;
				}
				sink.pasteText(path);
				this.ctx.showStatus("Audio paste is not supported in this prompt");
				return;
			}
			if (isVideoPath(path)) {
				if (sink.attachVideo) {
					await sink.attachVideo(path);
					return;
				}
				// Image-only prompts keep the path as text, like other unattachable pastes.
				sink.pasteText(path);
				this.ctx.showStatus("Video paste is not supported in this prompt");
				return;
			}
			const image = await loadImageInput({ path, cwd: this.ctx.sessionManager.getCwd(), autoResize: false });
			if (!image) {
				// Path resolved but is not a readable image (e.g. a zero-byte or
				// locked transient screenshot file). Prefer the clipboard bytes.
				if (await this.#tryPasteClipboardImage(sink, clipboard)) return;
				sink.pasteText(path);
				this.ctx.showStatus("Pasted path is not a supported image");
				return;
			}
			await sink.attach(
				{ type: "image", data: image.data, mimeType: image.mimeType },
				`Unsupported pasted image format: ${image.mimeType}`,
				image.resolvedPath,
			);
		} catch (error) {
			if (error instanceof ImageInputTooLargeError) {
				sink.pasteText(path);
				this.ctx.showStatus(error.message);
				return;
			}
			if (isEnoent(error)) {
				// #2375: the bracketed paste forwarded by a local terminal carries a
				// path on the *local* filesystem. The bytes may still be on the
				// clipboard (Win+Shift+S), so try those before giving up.
				if (await this.#tryPasteClipboardImage(sink, clipboard)) return;
				// Over SSH the clipboard lives on the remote host, so the path is
				// genuinely unreachable; pasting it as text would look like the
				// image was attached when nothing was sent. Surface an SSH-aware
				// diagnostic instead. The pasted path is untrusted terminal input —
				// strip control/ANSI/newlines, collapse home to `~`, and bound the
				// displayed length before splicing it into the status string.
				const env = process.env;
				const overSsh = Boolean(env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT);
				const displayPath = truncateToWidth(
					shortenPath(
						sanitizeText(path)
							.replace(/[\r\n\t]+/g, " ")
							.trim(),
					),
					TRUNCATE_LENGTHS.CONTENT,
				);
				this.ctx.showStatus(
					overSsh
						? `Image not found at ${displayPath}. Over SSH this path is local to your terminal — paste the image directly (clipboard image-paste shortcut) to send its bytes.`
						: `Image not found at ${displayPath}`,
				);
				return;
			}
			if (await this.#tryPasteClipboardImage(sink, clipboard)) return;
			sink.pasteText(path);
			this.ctx.showStatus("Failed to read pasted image path");
		}
	}

	/**
	 * Paste the clipboard's image (or its text) into the focused destination; later input waits
	 * for it to be in the draft (an image's chip, loading). Settles once it is attached.
	 */
	handleImagePaste(): Promise<boolean> {
		return this.#trackImagePaste(hold => this.#pasteClipboard(hold));
	}

	/** The clipboard's contents read now, for a paste placed later ({@link #pasteClipboard}). */
	#snapshotClipboard(): ClipboardReads {
		const image = this.clipboard.readImage();
		const text = this.clipboard.readText();
		const fileUrls = this.clipboard.readMacFileUrls?.();
		// The paste may skip a read (a text-only prompt skips the image): none surfaces as an unhandled rejection.
		for (const read of [image, text, fileUrls]) read?.catch(() => {});
		return {
			readImage: () => image,
			readText: () => text,
			readMacFileUrls: fileUrls && (() => fileUrls),
			isTerminalLocal: this.clipboard.isTerminalLocal,
		};
	}

	async #pasteClipboard(hold: PasteHold, clipboard: ClipboardReads = this.clipboard): Promise<boolean> {
		if (!this.#clipboardIsTerminalLocal()) {
			this.ctx.showStatus(REMOTE_CLIPBOARD_STATUS);
			return false;
		}
		let promptPaste: PromptImagePaste | undefined;
		try {
			// When a modal paste-capable prompt (login/API-key input) or another dialog owns focus,
			// only clipboard text may land there. Image payloads must not mutate the hidden main
			// editor — mirror the enhanced-paste `pasteImage` behavior and surface the
			// unsupported-status instead (#6057). A prompt that opted into images gets the main
			// editor's full image flow instead.
			const modalFocus = this.#composerTakesPaste() ? null : this.ctx.shell.focused();
			const promptTarget = modalFocus ? this.#focusedPromptPasteTarget() : undefined;
			if (promptTarget) promptPaste = this.#beginPromptImagePaste(promptTarget);
			const textOnlyFocus = modalFocus !== null && promptPaste === undefined;
			// Finder selections can carry only file URLs or include an icon bitmap.
			// Attach the actual files in selection order, never their icons (#8769, #3506).
			const paths: string[] = [];
			if (!textOnlyFocus) {
				for (const url of (await clipboard.readMacFileUrls?.()) ?? []) {
					const candidate = extractImagePathFromText(url);
					if (candidate) paths.push(candidate);
				}
			}
			const sink = promptPaste?.sink ?? this.#editorImageSink(paths.length > 1 ? holdUntilSettled(hold) : hold);
			if (paths.length > 0) {
				await this.#pasteImagePaths(paths, sink, clipboard);
				return true;
			}
			// No usable image-file URL (pure bitmap pasteboard: screenshots,
			// browser copies, or a non-image Finder selection). Fall to the
			// image representation. The text bridge starts alongside the image
			// bridge: either can shell out (WSL's powershell.exe, wl-paste, xclip),
			// so serial awaits stall an empty clipboard by their sum before
			// "Clipboard is empty" can surface. Image precedence is preserved —
			// a resolved text payload is discarded unused when an image is present.
			const textPromise = clipboard.readText();
			// Settle-mark the shared promise so a later image throw (which skips
			// the text await below) can never surface as an unhandled rejection.
			textPromise.then(
				() => {},
				() => {},
			);
			if (!modalFocus && this.#copiedRichText) {
				const copied = this.#clipboardDocument((await textPromise).replace(/\r\n?/g, "\n"));
				if (copied) {
					hold.release();
					await this.#pasteClipboardDocument(copied.richText, copied.images);
					return true;
				}
			}
			const image = await clipboard.readImage();
			if (image) {
				if (textOnlyFocus) {
					this.ctx.showStatus("Image paste is not supported in this prompt");
					return false;
				}
				return await sink.attach(
					{ type: "image", data: image.data.toBase64(), mimeType: image.mimeType },
					`Unsupported clipboard image format: ${image.mimeType}`,
				);
			}
			// Smart paste (#1628): no image on the clipboard — fall back to
			// pasting its text so the same chord covers both payload kinds.
			// Hosts that pre-empt the terminal's own paste (VS Code's
			// integrated terminal, Win+V clipboard history) deliver only
			// this keypress, so a miss here must not dead-end.
			const text = await textPromise;
			if (!text) {
				this.ctx.showStatus("Clipboard is empty");
				return false;
			}
			// #3506: when the clipboard text is an explicit image file path,
			// route through {@link #pasteImagePath} so the image is
			// loaded and attached instead of pasting the path as literal
			// text. Covers terminals that paste the Finder file path as
			// plain text rather than as a `public.file-url` (most macOS
			// terminals do this for image clipboards).
			const imagePath = textOnlyFocus ? null : extractImagePathFromText(text);
			if (imagePath) {
				await this.#pasteImagePath(imagePath, sink, clipboard);
				return true;
			}
			// Keep the initiating prompt as the only possible modal destination.
			if (modalFocus && this.ctx.shell.focused() !== modalFocus) return false;
			if (textOnlyFocus) return this.ctx.shell.paste(text);
			sink.pasteText(text);
			return true;
		} catch {
			this.ctx.showStatus("Failed to read clipboard");
			return false;
		} finally {
			promptPaste?.finish();
		}
	}

	async handleClipboardTextRawPaste(): Promise<void> {
		if (!this.#clipboardIsTerminalLocal()) {
			this.ctx.showStatus(REMOTE_CLIPBOARD_STATUS);
			return;
		}
		try {
			const text = await this.clipboard.readText();
			if (text) {
				this.ctx.composer.insertText(text);
			} else {
				this.ctx.showStatus("No text in clipboard to paste raw");
			}
		} catch {
			this.ctx.showStatus("Failed to paste raw text from clipboard");
		}
	}

	/**
	 * A paste big enough to collapse, read from the clipboard into the composer: at the configured
	 * `paste.largeMenuThreshold` line count the large-paste menu decides what it becomes (fired and
	 * forgotten); below it, or with the menu off, it is staged as a text chip.
	 */
	handleLargePaste(text: string, lineCount: number): void {
		if (this.#largePasteOpensMenu(lineCount)) void this.presentLargePasteMenu(text, lineCount);
		else this.ctx.composer.insertTextAttachment(text);
	}

	/** Whether a paste of `lineCount` lines reaches the large-paste menu (`paste.largeMenuThreshold`). */
	#largePasteOpensMenu(lineCount: number): boolean {
		const threshold = cfgPasteLargeMenuThreshold.get(this.ctx.settings);
		return threshold > 0 && lineCount >= threshold;
	}

	/** Whether the large-paste menu offers a file first for `lineCount` lines (`paste.autoFileThreshold`; 0 never). */
	#prefersPasteFile(lineCount: number): boolean {
		const threshold = cfgPasteAutoFileThreshold.get(this.ctx.settings);
		return threshold > 0 && lineCount > threshold;
	}

	/**
	 * Present the large-paste menu and apply the chosen action: wrap in `<attachment>` tags (a text
	 * chip that expands to the wrapped block on submit), save the text to a file and reference its
	 * path so the agent can `read` it on demand, paste inline (a text chip), or insert the raw text
	 * into the editor as ordinary editable text (useful when the clipboard lives on a remote client
	 * and the host-clipboard raw-paste shortcut cannot reach it). Cancelling (Esc) falls back to the
	 * inline chip, so the pasted content is never lost.
	 */
	async presentLargePasteMenu(content: RichText, lineCount: number): Promise<void> {
		const WRAPPED_BLOCK = "Attach as a wrapped block";
		const LOCAL_FILE = "Attach as local file";
		const INLINE = "Paste inline";
		const EDITABLE_TEXT = "Insert as editable text";

		const options = [
			{
				label: WRAPPED_BLOCK,
				description: "Wrap the text in <attachment> tags, collapsed to a chip",
				icon: "code",
			},
			{ label: INLINE, description: "Collapse the text to an inline chip", icon: "tag" },
			{ label: EDITABLE_TEXT, description: "Insert the raw text into the editor, uncollapsed", icon: "pen" },
		];
		if (typeof content === "string") {
			// The menu opens on its first option, so leading with the file also makes it the default.
			options.splice(this.#prefersPasteFile(lineCount) ? 0 : 1, 0, {
				label: LOCAL_FILE,
				description: "Save the text to a local://paste file",
				icon: "file",
			});
		}

		let choice: string | undefined;
		try {
			choice = await this.ctx.showHookSelector(
				`Pasted ${lineCount} lines`,
				options,
				{
					helpText: `${actionKey("tui.select.cancel", this.ctx.keybindings)} to paste inline`,
				},
				{ kind: "user" },
			);
		} catch (error) {
			logger.warn("large-paste menu failed", { error: error instanceof Error ? error.message : String(error) });
			choice = undefined;
		}

		switch (choice) {
			case WRAPPED_BLOCK:
				this.ctx.composer.insertTextAttachment(content, { wrapped: true });
				break;
			case LOCAL_FILE:
				if (typeof content === "string") await this.#attachPasteAsFile(content, lineCount);
				break;
			case EDITABLE_TEXT:
				this.ctx.composer.insertRichText(content);
				break;
			case INLINE:
			default:
				this.ctx.composer.insertTextAttachment(content);
				break;
		}
	}

	/**
	 * Save a large paste to the session's `local://` store and insert a clean `local://paste-N.md`
	 * reference into the editor so the agent can `read` it on demand — instead of inlining the text or
	 * leaking a raw temp path. Falls back to an inline text chip when the write fails, so the
	 * content is never lost.
	 */
	async #attachPasteAsFile(text: string, lineCount: number): Promise<void> {
		try {
			// Mirror the exact mapping the read tool's local:// resolver uses so a later
			// `read local://paste-N.md` lands on the file written here.
			const localRoot = resolveLocalRoot({
				getArtifactsDir: () => this.ctx.sessionManager.getArtifactsDir(),
				getSessionId: () => this.ctx.sessionManager.getSessionId(),
			});
			let name: string;
			let filePath: string;
			do {
				this.#pasteCounter++;
				name = `paste-${this.#pasteCounter}.md`;
				filePath = path.join(localRoot, name);
			} while (await Bun.file(filePath).exists());
			await Bun.write(filePath, text);
			this.ctx.composer.insertText(`local://${name} `);
			this.ctx.showStatus(`Saved ${lineCount} pasted lines to local://${name}`);
		} catch (error) {
			logger.warn("failed to save large paste to file", {
				error: error instanceof Error ? error.message : String(error),
			});
			this.ctx.composer.insertTextAttachment(text);
			this.ctx.showError("Failed to save paste to a file — attached as a text chip instead");
		}
	}

	/**
	 * Record a usage hit for a submitted known slash command so autocomplete
	 * can rank frequently and recently used commands first. Builtin aliases canonicalize to the
	 * primary name; skill/custom/file/template commands record their full
	 * first token (which may contain `:`).
	 */
	#recordSlashCommandUsage(text: string): void {
		if (!text.startsWith("/")) return;
		const token = text.slice(1).split(/\s+/, 1)[0] ?? "";
		if (!token) return;
		if (this.#isKnownNonBuiltinSlashCommandToken(token)) {
			commandUsage.record(token);
			return;
		}
		const parsedName = parseSlashCommand(text)?.name;
		const builtin = parsedName ? lookupBuiltinSlashCommand(parsedName) : undefined;
		if (builtin) commandUsage.record(builtin.name);
	}

	createAutocompleteProvider(commands: SlashCommand[], basePath: string): AutocompleteProvider {
		void commandUsage.load();
		const modelHost = {
			source: createModelBrowserSource(this.ctx.settings, model => this.ctx.session.effectiveServiceTier(model)),
			registry: this.ctx.session.modelRegistry,
			scopedModels: () => this.ctx.session.scopedModels.map(s => s.model),
		};
		const provider = createPromptActionAutocompleteProvider({
			commands,
			basePath,
			commandUsage: name => commandUsage.frecency(name),
			emojiAutocomplete: () => cfgEmojiAutocomplete.get(this.ctx.settings),
			modelMentions: createModelMentionSource(modelHost),
			mentionModels: modelHost,
			secrets: {
				isEnabled: () => isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings)),
				listPersisted: async () => (await this.ctx.session.userSecretStore).listMeta(),
				listSessionEphemeral: () =>
					this.ctx.session.obfuscator
						?.getNamedSecrets()
						.flatMap(entry => (entry.ephemeral && entry.n !== undefined ? [{ id: entry.id, n: entry.n }] : [])) ??
					[],
			},
			// The interactive host uses the default registry; the receiving session can change with focus.
			internalUrlCaller: () => {
				const { sessionManager: manager, activeRepoRoot } = this.ctx.viewSession;
				return {
					cwd: manager.getCwd(),
					sessionId: manager.getSessionId(),
					sessionFile: manager.getSessionFile(),
					activeRepoRoot,
				};
			},
			keybindings: this.ctx.keybindings,
			copyCurrentLine: () => this.handleCopyCurrentLine(),
			copyPrompt: () => this.handleCopyPrompt(),
			undo: () => this.ctx.composer.undo(),
			moveCursorToMessageEnd: () => this.ctx.composer.setCursor(this.ctx.composer.text().length),
			moveCursorToMessageStart: () => this.ctx.composer.setCursor(0),
			moveCursorToLineStart: () => this.ctx.composer.setCursor(this.#caretLine().start),
			moveCursorToLineEnd: () => this.ctx.composer.setCursor(this.#caretLine().end),
		});
		this.#invalidateSecretsAutocomplete = () => provider.invalidateSecrets();
		return provider;
	}

	/** Refresh saved IDs after a vault mutation, without resolving any secret value. */
	invalidateSecretsAutocomplete(): void {
		this.#invalidateSecretsAutocomplete?.();
	}

	#clipboardDocument(text: string) {
		const copied = this.#copiedRichText;
		return copied?.text === text ? copied : undefined;
	}

	async #protectClipboardParts(rich: RichText): Promise<readonly RichTextPart[]> {
		const parts: RichTextPart[] = [];
		const session = this.ctx.session;
		const enabled = isSecretsPasteEnabled(cfgSecretsEnabled.get(this.ctx.settings));
		for (const part of flattenRichText(rich)) {
			if (typeof part === "string" || part.type === "md") {
				const text = typeof part === "string" ? part : part.data;
				const spans = enabled ? detectPastedSecrets(text) : [];
				if (spans.length > 0) parts.push(...(await this.#namePastedSecrets(text, spans)));
				else parts.push(part);
			} else if (part.type === "secret" && part.ephemeral) {
				const active =
					enabled && part.id
						? session.obfuscator?.getNamedSecrets().find(entry => entry.ephemeral && entry.id === part.id)
						: undefined;
				if (active) {
					parts.push({ type: "secret", id: active.id, n: active.n ?? part.n, ephemeral: true });
				} else {
					this.ctx.showWarning("Ephemeral secret belongs to another session and was not pasted");
				}
			} else if (part.type === "secret" && part.id && enabled) {
				const atom = await session.activateNamedSecret(part.id);
				parts.push(atom ?? `@s:${part.id}`);
			} else if (part.type === "secret" && !part.id) {
				if (part.ref && session.obfuscator?.describePlaceholder(`$$${part.ref}$$`)) parts.push(part);
			} else if (part.type === "paste") {
				parts.push({ ...part, content: await this.#protectClipboardParts(part.content) });
			} else {
				parts.push(part);
			}
		}
		return session.obfuscator?.obfuscates() ? obfuscateRichText(parts, session.obfuscator) : parts;
	}

	async #pasteClipboardDocument(rich: RichText, images?: readonly (ImageContent | undefined)[]): Promise<void> {
		await this.#duringProtectedPaste(async () => {
			const sessionId = this.ctx.session.sessionId;
			const parts = await this.#protectClipboardParts(rich);
			if (sessionId === this.ctx.session.sessionId) this.ctx.composer.insertRichText(parts, images ?? []);
		});
	}

	/** Read a Vim clipboard paste through the same admission path as a composer paste. */
	async readRichClipboard(): Promise<
		{ richText: readonly RichTextPart[]; images?: readonly (ImageContent | undefined)[] } | undefined
	> {
		if (!this.#clipboardIsTerminalLocal()) return undefined;
		return this.#duringProtectedPaste(async () => {
			const text = (await this.clipboard.readText()).replace(/\r\n?/g, "\n");
			const cached = this.#clipboardDocument(text);
			const richText = await this.#protectClipboardParts(cached?.richText ?? text);
			return { richText, images: cached?.images };
		});
	}

	/** Write a safe external projection and retain the same document for terminal-only round trips. */
	async copyRichText(rich: RichText, images?: readonly (ImageContent | undefined)[]): Promise<void> {
		const obfuscator = this.ctx.session.obfuscator;
		const safe = obfuscator?.obfuscates() ? obfuscateRichText(rich, obfuscator) : flattenRichText(rich);
		if (!safe.some(part => typeof part !== "string")) {
			this.#copiedRichText = undefined;
			await copyToClipboard(richTextToPlainCopy(safe));
			return;
		}
		const compacted = images ? compactImageAtoms(safe, images) : null;
		const richText = compacted?.richText ?? safe;
		const media = images && (compacted ? compacted.keep.map(i => images[i]) : images.slice());
		const encoded = encodeRichTextClipboard(richText, media);
		this.#copiedRichText = { text: encoded.text, richText, images: media };
		await copyToClipboard(encoded.text, { html: encoded.html, richText: encoded.richtextJson });
	}

	/** The composer line holding the caret: its text and its start and end offsets. */
	#caretLine(): { text: string; start: number; end: number } {
		const text = this.ctx.composer.text();
		const cursor = this.ctx.composer.cursor();
		const start = text.lastIndexOf("\n", cursor - 1) + 1;
		const newline = text.indexOf("\n", cursor);
		const end = newline === -1 ? text.length : newline;
		return { text: text.slice(start, end), start, end };
	}

	/** Copy the current editor line to the system clipboard. */
	handleCopyCurrentLine(): void {
		const { start, end } = this.#caretLine();
		void this.#copyWithPreview(this.ctx.composer.sliceRichText(start, end), "Copied line");
	}

	/** Copy current prompt text to system clipboard. */
	handleCopyPrompt(): void {
		void this.#copyWithPreview(this.ctx.composer.richText(), "Copied");
	}

	/** Preview only the plain, masked clipboard projection. */
	async #copyWithPreview(rich: readonly RichTextPart[], label: string): Promise<void> {
		if (rich.length === 0) {
			this.ctx.showStatus("Nothing to copy");
			return;
		}
		try {
			await this.copyRichText(rich, this.ctx.composer.pendingImages);
			const text = sanitizeText(this.#copiedRichText?.text ?? richTextToPlainCopy(rich));
			const preview = text.length > 30 ? `${text.slice(0, 30)}…` : text;
			this.ctx.showStatus(preview ? `${label}: ${preview}` : label, feedback.receipt);
		} catch {
			this.ctx.showWarning("Failed to copy to clipboard");
		}
	}

	cycleThinkingLevel(): void {
		const newLevel = this.ctx.viewSession.cycleThinkingLevel();
		if (newLevel === undefined) {
			this.ctx.showStatus("Current model does not support thinking");
		} else {
			this.ctx.statusLine.refresh();
			this.ctx.updateEditorBorderColor();
		}
	}

	async cycleRoleModel(direction: "forward" | "backward" = "forward"): Promise<void> {
		try {
			const cycleOrder = cfgCycleOrder.get(settings);
			const session = this.ctx.viewSession;
			const result = await session.cycleRoleModels(cycleOrder, direction);
			if (!result) {
				const unset = cycleOrder.filter(role => role !== "default" && !session.settings.getModelRole(role));
				const reason = unset.length
					? `Unset cycle roles: ${previewLine(sanitizeText(unset.join(", ")), TRUNCATE_LENGTHS.SHORT)}.`
					: "Need at least two role models to cycle.";
				const location = this.ctx.focusedAgentId ? " in the main session" : "";
				this.ctx.showStatus(`${reason} Open /model → Roles${location}.`);
				return;
			}

			this.ctx.statusLine.refresh();
			this.ctx.updateEditorBorderColor();
			// The status line already reports the resolved model + thinking level, so
			// the cycle status is just a status-line-style chip track (active role
			// filled), matching the plan-approval model slider. It renders into its
			// own anchored container above the editor (cleared+rebuilt each cycle),
			// so it updates in place instead of stacking duplicates in the scrollback.
			this.ctx.showModelCycleTrack(
				cycleOrder.map(role => ({ label: role })),
				cycleOrder.indexOf(result.role),
			);
		} catch (error) {
			this.ctx.showError(error instanceof Error ? error.message : String(error));
		}
	}

	toggleToolOutputExpansion(): void {
		if (this.ctx.toolActivity === "hidden") {
			const visibilityKey = actionKey("app.tools.toggleVisibility", this.ctx.keybindings);
			const visibilityHint = visibilityKey ? `${visibilityKey} or /settings` : "/settings";
			this.ctx.showStatus(`Tool activity is hidden — show it with ${visibilityHint} before expanding`);
			return;
		}
		this.setToolsExpanded(!this.ctx.toolOutputExpanded);
		this.ctx.showStatus(
			`Tool output expansion: ${this.ctx.toolOutputExpanded ? "enabled" : "disabled"}`,
			feedback.state,
		);
	}

	/** `app.tools.toggleVisibility`: tool activity detailed → concise → hidden → detailed. */
	cycleToolActivity(): void {
		const next =
			TOOL_ACTIVITY_MODES[(TOOL_ACTIVITY_MODES.indexOf(this.ctx.toolActivity) + 1) % TOOL_ACTIVITY_MODES.length]!;
		this.ctx.toolActivity = next;
		cfgDisplayToolActivity.set(this.ctx.settings, next);
		// A new mode starts folded: Ctrl+O left on would draw every concise row as its full card.
		this.ctx.toolOutputExpanded = false;
		// Live blocks follow the mode; tool rows already retired to terminal history change only
		// when the scrollback is rebuilt.
		this.ctx.shell.host?.replayHistory();
		this.ctx.showStatus(`Tool activity: ${next}`, feedback.state);
	}

	setToolsExpanded(expanded: boolean): void {
		// Every live block (and the `!`/`$` runs queued while the agent streams) follows the flag;
		// blocks already committed to terminal history keep their committed presentation.
		this.ctx.toolOutputExpanded = expanded;
	}

	toggleThinkingBlockVisibility(): void {
		// When thinking is "off" and the session has not produced reasoning
		// content, thinking blocks stay auto-hidden; the toggle would only corrupt
		// the persisted preference. OpenAI-compatible servers can stream reasoning
		// without advertising model support, so observed thinking content unlocks
		// the display toggle.
		const thinkingOff =
			((this.ctx.viewSession ?? this.ctx.session)?.thinkingLevel ?? ThinkingLevel.Off) === ThinkingLevel.Off;
		if (thinkingOff && !this.ctx.hasDisplayableThinkingContent) {
			this.ctx.showStatus("Thinking is off — enable thinking to show blocks");
			return;
		}
		this.ctx.hideThinkingBlock = !this.ctx.hideThinkingBlock;
		cfgHideThinkingBlock.set(this.ctx.settings, this.ctx.hideThinkingBlock);
		// An explicit display gesture: rebuild terminal history so the change also applies to rows
		// already retired from the viewport (#10177).
		this.ctx.shell.host?.replayHistory();
		this.ctx.showStatus(`Thinking blocks: ${this.ctx.hideThinkingBlock ? "hidden" : "visible"}`, feedback.state);
	}

	async openExternalEditor(): Promise<void> {
		const editorCmd = getEditorCommand();
		if (!editorCmd) {
			this.ctx.showWarning("No editor configured. Set $VISUAL or $EDITOR environment variable.");
			return;
		}

		const currentText = this.ctx.composer.expandedText();
		try {
			const result = await this.ctx.suspend(() => openInEditor(editorCmd, currentText, { extension: ".omp.md" }));
			if (result !== null) this.ctx.composer.setText(result);
		} catch (error) {
			this.ctx.showWarning(
				`Failed to open external editor: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	/** Alt+G: the `/local` picker. `openLocalFileInEditor` refuses collab guests itself. */
	openLocalFilePicker(): Promise<void> {
		return openLocalFileInEditor(this.ctx);
	}

	/** Bind the extension shortcuts (again after an extension reload), replacing the earlier set. */
	registerExtensionShortcuts(): void {
		this.#extensionShortcuts.clear();
		const runner = this.ctx.session.extensionRunner;
		if (!runner) return;

		for (const [keyId, shortcut] of runner.getShortcuts()) {
			const id = canonicalKeyId(keyId);
			// The first registration of a chord wins.
			if (this.#extensionShortcuts.has(id)) continue;
			this.#extensionShortcuts.set(id, () => {
				// A live `disabledExtensions` edit may have suspended the owner since.
				if (!runner.isExtensionActive(shortcut.extensionPath)) return;
				const ctx = runner.createCommandContext(shortcut.extensionPath);
				void Promise.try(() => runner.runScoped(() => shortcut.handler(ctx))).catch(err => {
					runner.emitError({
						extensionPath: shortcut.extensionPath,
						event: "shortcut",
						error: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
					});
				});
			});
		}
	}
}
