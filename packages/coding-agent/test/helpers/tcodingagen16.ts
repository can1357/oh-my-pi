/**
 * Stub `InteractiveModeContext` for `InputController` tests: one composer, an
 * input harness for dispatch, a mutable fake session (also the view session)
 * and `vi.fn` members. `fn` is the same object as `ctx`, typed so mocks can be
 * reprogrammed; `ctx` / `session` overrides merge over the defaults.
 */
import { vi } from "bun:test";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { legacyTextToRichText } from "@oh-my-pi/pi-coding-agent/atoms";
import type { KeybindingsConfig } from "@oh-my-pi/pi-coding-agent/config/keybindings/config-file";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ReturnAsidesOptions } from "@oh-my-pi/pi-coding-agent/modes/controllers/btw-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import type { KeyEvent, UiNode } from "@oh-my-pi/pi-tui";
import type { InputEvent } from "@oh-my-pi/pi-tui/driver/index";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { Composer } from "../../src/ui/composer/composer";
import { createInputHarness } from "./input-harness";

/** A focused node other than the composer; `onKey` stands for the keys it binds itself. */
export function fakeNode(kind = "list", onKey?: (key: KeyEvent) => boolean): UiNode {
	return { kind, handlers: { onKey }, children: () => [] } as unknown as UiNode;
}

/** A hold point: `hold()` marks `entered` and waits for `release()`. */
export interface Gate {
	readonly entered: Promise<void>;
	release(): void;
	hold(): Promise<void>;
}

export function gate(): Gate {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		release: () => released.resolve(),
		hold: async () => {
			entered.resolve();
			await released.promise;
		},
	};
}

/** Resolves on the next call to `mock`; the call still runs its current implementation. */
export function nextCall<Args extends unknown[], R>(mock: {
	getMockImplementation(): ((...args: Args) => R) | undefined;
	mockImplementation(fn: (...args: Args) => R): unknown;
}): Promise<void> {
	const called = Promise.withResolvers<void>();
	const current = mock.getMockImplementation();
	mock.mockImplementation(function (this: unknown, ...args: Args) {
		called.resolve();
		return current?.apply(this, args) as R;
	});
	return called.promise;
}

export const pngImage = (data = "aGk="): ImageContent => ({ type: "image", data, mimeType: "image/png" });

/** Build structured parts for fixtures using readable image-marker strings. */
export function draftParts(editor: Composer, text: string): readonly RichTextPart[] {
	return legacyTextToRichText(text, { imageCount: editor.pendingImages.length, imageLinks: editor.pendingImageLinks });
}

/** Invoke the callback in tests which explicitly model the post-reset editor state. */
export function submitDraft(editor: Composer, text: string) {
	return editor.onSubmit?.(text, draftParts(editor, text));
}

/** The options a stub `session.prompt` records. */
export interface PromptOptionsLike {
	richText?: readonly RichTextPart[];
	streamingBehavior?: "steer" | "followUp";
	images?: ImageContent[];
}

type SubmissionInput = {
	text: string;
	richText?: readonly RichTextPart[];
	images?: ImageContent[];
	imageLinks?: (string | undefined)[];
};

function stubSession() {
	const listeners: Array<(event: { type: string }) => void> = [];
	return {
		listeners,
		isStreaming: false,
		isCompacting: false,
		isBackgroundCompacting: false,
		state: { isStreaming: false },
		agent: { hasQueuedMessages: () => false },
		isGeneratingHandoff: false,
		isBashRunning: false,
		isEvalRunning: false,
		isRetrying: false,
		isRetryRequestInFlight: false,
		queuedMessageCount: 0,
		messages: [] as unknown[],
		extensionRunner: undefined as unknown,
		customCommands: [] as unknown[],
		promptTemplates: [] as unknown[],
		prompt: vi.fn(async (_text: string, _options?: PromptOptionsLike): Promise<unknown> => undefined),
		followUp: vi.fn(
			async (_text: string, _images?: ImageContent[], _options?: Pick<PromptOptionsLike, "richText">) => {},
		),
		steer: vi.fn(async (_text: string, _images?: ImageContent[]) => {}),
		abort: vi.fn(async (_options?: unknown) => {}),
		retry: vi.fn(async () => true),
		requests: new RequestMonitor(),
		abortBash: vi.fn(),
		abortEval: vi.fn(),
		abortCompaction: vi.fn(),
		abortRetry: vi.fn(),
		clearQueue: vi.fn((_options?: unknown) => ({
			steering: [] as { text: string }[],
			followUp: [] as { text: string }[],
		})),
		getQueuedMessages: vi.fn(() => ({ steering: [] as string[], followUp: [] as string[], liveSteered: 0 })),
		prewarmModelConnection: vi.fn(),
		subscribe: vi.fn((listener: (event: { type: string }) => void) => {
			listeners.push(listener);
			return () => listeners.splice(listeners.indexOf(listener), 1);
		}),
	};
}

/** `B`'s members replace `A`'s. */
type Merge<A, B> = Omit<A, keyof B> & B;

export interface InputContextOptions<C extends object = object, S extends object = object> {
	keys?: KeybindingsConfig;
	ctx?: C;
	session?: S;
}

export function createInputContext<C extends object = object, S extends object = object>(
	options: InputContextOptions<C, S> = {},
) {
	const editor = new Composer();
	const addToHistory = vi.spyOn(editor, "addToHistory");
	const input = createInputHarness();
	const keybindings = KeybindingsManager.inMemory(options.keys ? { ...options.keys } : undefined);
	let focused: UiNode | null = editor.field;
	let overlayVisible = false;
	const stub = stubSession();
	const session = Object.assign(stub, options.session) as Merge<typeof stub, S>;
	const fn = {
		composer: editor,
		...input.context,
		shell: {
			focused: () => focused,
			input: (event: InputEvent) => input.dispatch(ctx, event),
			overlays: { open: () => overlayVisible },
			paste: vi.fn((_text: string) => true),
			host: { replayHistory: vi.fn(), driver: { writeRaw: vi.fn((_data: string) => {}) } },
		},
		working: undefined as string | undefined,
		session,
		viewSession: session,
		commandSession() {
			return this.viewSession;
		},
		eventController: {
			isAwaitingAsyncWork: vi.fn(() => false),
			stopAwaitingAsyncWork: vi.fn(async () => {}),
		},
		sessionManager: {
			getSessionName: () => "existing session",
			getSessionId: () => "session",
			getLeafId: () => null,
			getCwd: () => process.cwd(),
			flushSync: vi.fn(),
			putBlob: async () => ({ hash: "h", path: "/tmp/h.png", displayPath: "/tmp/h.png" }),
		} as Record<string, unknown>,
		keybindings,
		settings: Settings.isolated(),
		locallySubmittedUserSignatures: new Set<string>(),
		isKnownSlashCommand: (_text: string) => false,
		recordLocalSubmission(text: string, imageCount = 0) {
			const sig = `${text}\u0000${imageCount}`;
			fn.locallySubmittedUserSignatures.add(sig);
			return () => fn.locallySubmittedUserSignatures.delete(sig);
		},
		async withLocalSubmission<T>(text: string, submit: () => Promise<T>, opts?: { imageCount?: number }) {
			const dispose = fn.recordLocalSubmission(text, opts?.imageCount ?? 0);
			try {
				return await submit();
			} catch (err) {
				dispose();
				throw err;
			}
		},
		startPendingSubmission: vi.fn(
			(submission: SubmissionInput, _options?: { clearEditor?: boolean; preserveDraft?: boolean }) => {
				fn.ensureWorkingRow();
				return { ...submission, cancelled: false, started: false };
			},
		),
		ensureWorkingRow: vi.fn(() => {
			fn.working = "turn";
		}),
		cancelPendingSubmission: vi.fn(() => false),
		restoreUnstartedTurn: vi.fn(() => false),
		finishPendingSubmission: vi.fn(),
		markPendingSubmissionStarted: vi.fn(() => true),
		flushPendingExecRuns: vi.fn(),
		compactionQueuedMessages: [] as { text: string; mode: string; images?: ImageContent[] }[],
		skillCommands: new Map<string, unknown>(),
		fileSlashCommands: new Set<string>(),
		mcpTestEscapeHandlers: new Set<() => void>(),
		isBashMode: false,
		isPythonMode: false,
		isBtwMode: false,
		toolActivity: "detailed",
		toolOutputExpanded: false,
		lastSigintTime: 0,
		addMessageToChat: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		updateEditorBorderColor: vi.fn(),
		syncComposerState: vi.fn(),
		syncIdleMaintenanceView: vi.fn(),
		resetDisplayAfterAppearanceRefresh: vi.fn(),
		clearEditor: vi.fn(),
		shutdown: vi.fn(async () => {}),
		showStatus: vi.fn((_message: string) => {}),
		showCommandReport: vi.fn((_options: { title: string; body: () => unknown }) => {}),
		showError: vi.fn((_message: string) => {}),
		showWarning: vi.fn((_message: string) => {}),
		showModelSelector: vi.fn(),
		showDebugSelector: vi.fn(),
		showHistorySearch: vi.fn(),
		showTreeSelector: vi.fn(),
		showUserMessageSelector: vi.fn(),
		showSessionSelector: vi.fn(),
		showAgentHub: vi.fn(),
		unfocusSession: vi.fn(async () => {}),
		focusParentSession: vi.fn(async () => {}),
		toggleTodoExpansion: vi.fn(),
		toggleThinkingBlockVisibility: vi.fn(),
		handleHotkeysCommand: vi.fn(),
		handlePlanModeCommand: vi.fn(),
		handleNewCommand: vi.fn(),
		handleClearCommand: vi.fn(),
		handleSTTToggle: vi.fn(),
		dictationSpaceHold: vi.fn(),
		hasActiveBtw: vi.fn(() => false),
		handleBtwEscape: vi.fn(() => true),
		handleTangentEscape: vi.fn(() => false),
		handleBtwCommand: vi.fn(async (_text: string, _images?: ImageContent[], _display?: string) => true),
		askBtwWhileWorking: vi.fn(async () => false),
		handlesBtwBranchKey: vi.fn(() => false),
		handleBtwBranchKey: vi.fn(async () => true),
		canBranchBtw: vi.fn(() => false),
		canCopyBtw: vi.fn(() => false),
		handleBtwCopyKey: vi.fn(async () => true),
		handleBtwTabKey: vi.fn(() => false),
		canFollowUpBtw: vi.fn(() => false),
		handleBtwFollowUpKey: vi.fn(() => true),
		hasActiveOmfg: vi.fn(() => false),
		returnAsides: vi.fn((options?: ReturnAsidesOptions) => {
			if (options?.unrecorded) options.behind?.(0, () => {});
			return [];
		}),
		handleOmfgEscape: vi.fn(() => true),
		hasActiveCleanse: vi.fn(() => false),
		handleCleanseEscape: vi.fn(() => true),
		dismissCommandReport: vi.fn(() => false),
		dismissDeferredCommandOutput: vi.fn(() => false),
		isGuidedGoalInterviewActive: vi.fn(() => false),
		focusAsk: () => false,
		cancelAsk: () => false,
	};
	const merged = Object.assign(fn, options.ctx) as Merge<typeof fn, C>;
	const ctx = fn as unknown as InteractiveModeContext;
	return {
		ctx,
		fn: merged,
		editor,
		addToHistory,
		input,
		session,
		/** Press `id` through the shell's dispatch order. */
		press: (id: string, init?: Partial<KeyEvent>) => input.press(ctx, id, init),
		paste: (text: string) => input.paste(ctx, text),
		setFocused(target: UiNode | null) {
			focused = target;
		},
		setOverlayVisible(visible: boolean) {
			overlayVisible = visible;
		},
		setKeys(keys: KeybindingsConfig) {
			keybindings.setUserBindings({ ...options.keys, ...keys });
		},
	};
}
