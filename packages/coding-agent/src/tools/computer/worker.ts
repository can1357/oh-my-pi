import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type {
	Application,
	ApplicationQuery,
	ApplicationOpenOptions,
	DesktopMenuItem as MenuItem,
	DesktopObservation as NativeObservation,
	DesktopControlState,
	HoldOptions as NativeHoldOptions,
	AxNode,
	AxQuery,
	AxSelectTextOptions,
	AxSnapshotOptions,
	AxTextSelection,
	CaptureRegion,
	DesktopCapabilities,
	DesktopCapture,
	DesktopDisplay,
	DesktopDragResult,
	DesktopFocusReturn,
	DesktopKeyboardReturn,
	DesktopPoint,
	DesktopScreenState,
	DesktopSessionOptions,
	DesktopTypeResult,
	DesktopWindow,
	OpenedApplication,
	PointerOptions,
} from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { expandTilde } from "@oh-my-pi/pi-utils/path";
import { truncate } from "@oh-my-pi/pi-utils/format";
import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import { sanitizeText } from "@oh-my-pi/pi-utils/sanitize-text";
import backgroundMoveNote from "../../prompts/tools/computer-background-move.md" with { type: "text" };
import openInFrontNote from "../../prompts/tools/computer-open-in-front.md" with { type: "text" };
import { JsRuntime, type RuntimeHooks } from "../../eval/js/shared/runtime";
import { cloneSafe, RunOutput } from "../browser/run-output";
import {
	bindRunFacade,
	markHandled,
	resolvePredicateTimeout,
	type WaitPredicateOptions,
	waitForRun,
} from "../run-scope";
import { ToolAbortError, ToolError, throwIfAborted } from "../tool-errors";
import { unknownOptionsMessage } from "./option-errors";
import {
	type ComputerEscapeScope,
	type ComputerRunOk,
	type ComputerScreenshot,
	type ComputerSessionSnapshot,
	type ComputerWorkerInbound,
	type ComputerWorkerTransport,
	type ControlVerdict,
	COVERED_CAPTURE_NOTICE,
	COVERED_TREE_NOTICE,
	ESCAPE_AFTER_CALL_MESSAGE,
	ESCAPE_STOPPED_MESSAGE,
	modelChoosesTakeover,
	type RunErrorPayload,
	screenLockedCaptureNotice,
	screenStateNotice,
	type ToolReply,
} from "./protocol";
import { describeWindowMiss, matchesWindowApp } from "./window-miss";

/** A native input call; resolves to its takeover focus report when it took over. */
type InputCall = Promise<DesktopFocusReturn | null | void>;
/** A native typing call; resolves to whether its text was confirmed and its takeover focus report. */
type TypeCall = Promise<DesktopTypeResult | null | void>;

/** Native desktop operations consumed by the script runtime. */
export interface NativeDesktopSession {
	readonly capabilities: DesktopCapabilities;
	/** Lock and display-sleep state, read without waiting behind queued native work. */
	readonly screenState: DesktopScreenState;
	/** Physical-Escape stops of takeover input under the session's key; host cancels never count. */
	readonly escapeStops: number;
	listDisplays(): Promise<DesktopDisplay[]>;
	listWindows(): Promise<DesktopWindow[]>;
	capture(target: string, caps?: { maxWidth?: number; maxHeight?: number } | null): Promise<DesktopCapture>;
	captureRegion(
		target: string,
		region: CaptureRegion,
		caps?: { maxWidth?: number; maxHeight?: number } | null,
	): Promise<DesktopCapture>;
	cancel(): void;
	retire(): void;
	/** Keep the display awake from the next activity until `releaseDisplayAwake()`, not just for the grace period. */
	holdDisplayUntilReleased(): void;
	/** Let a turn's hold go now (activity outside a turn keeps its grace); later activity gets the grace again. */
	releaseDisplayAwake(): void;
	/** Sets when the current run ends, `remainingMs` from now; bounds how long input waits for the user to pause (macOS) or for a Wayland permission prompt. */
	setRunDeadline(remainingMs: number): void;
	listApplications(options?: ApplicationQuery): Promise<Application[]>;
	openApplication(id: string, options?: ApplicationOpenOptions): Promise<OpenedApplication>;
	menuItems(target: string, path?: string[]): Promise<MenuItem[]>;
	menuSelect(target: string, path: string[]): Promise<void>;
	observe(
		target: string,
		caps?: { maxWidth?: number; maxHeight?: number },
		options?: AxOptions,
	): Promise<NativeObservation>;
	holdKeys(target: string, keys: string[], options: NativeHoldOptions): InputCall;
	holdMouse(target: string, x: number, y: number, options: NativeHoldOptions): InputCall;
	acquireControl(): Promise<DesktopControlState>;
	releaseControl(): void;
	controlState(): DesktopControlState;
	bringToCurrentSpace(windowId: string): Promise<void>;
	click(target: string, x: number, y: number, opts?: PointerOptions | null): InputCall;
	moveMouse(target: string, x: number, y: number, opts?: PointerOptions | null): InputCall;
	drag(target: string, points: DesktopPoint[], opts?: PointerOptions | null): Promise<DesktopDragResult | null | void>;
	scroll(target: string, x: number, y: number, dx: number, dy: number, opts?: PointerOptions | null): InputCall;
	typeText(target: string, text: string, opts?: PointerOptions | null): TypeCall;
	keyChord(target: string, keys: string[], opts?: PointerOptions | null): InputCall;
	raiseWindow(windowId: string): Promise<void>;
	axSnapshot(target: string, opts?: AxSnapshotOptions | null): Promise<{ text: string; covered?: boolean }>;
	axQuery(target: string, query: AxQuery): Promise<AxNode[]>;
	axElementAt(target: string, x: number, y: number): Promise<AxNode | null | undefined>;
	axFocused(): Promise<AxNode | null | undefined>;
	axNode(ref: string): Promise<AxNode>;
	axAttributes(ref: string): Promise<Array<[string, string]>>;
	axChildren(ref: string): Promise<AxNode[]>;
	axParent(ref: string): Promise<AxNode | null | undefined>;
	axPerform(ref: string, action: string, menu?: string[] | null): Promise<void>;
	axSetValue(ref: string, value: string): Promise<void>;
	axSelectText(ref: string, text: string, opts?: AxSelectTextOptions | null): Promise<AxTextSelection>;
	axFocus(ref: string): Promise<void>;
	axClick(ref: string, opts?: PointerOptions | null): InputCall;
	axType(ref: string, text: string, opts?: PointerOptions | null): TypeCall;
	axKeyChord(ref: string, keys: string[], opts?: PointerOptions | null): InputCall;
	close(): Promise<void>;
}

/** Creates the native session co-located with the computer worker runtime. */
export type NativeDesktopSessionFactory = (
	options: DesktopSessionOptions,
) => NativeDesktopSession | Promise<NativeDesktopSession>;

type WindowFilter = { id?: string | number; app?: string; title?: string; wait?: number };
const MAX_WINDOW_WAIT_MS = 10_000;
const WINDOW_WAIT_INTERVAL_MS = 100;
/** Window listings are session-transcript payload; `window()` lookups search the whole native list. */
const MAX_LISTED_WINDOWS = 48;
/**
 * Run time a `control.acquire` confirmation leaves unspent, so an unanswered prompt closes while the script can
 * still act on `{ active: false, reason: "unanswered" }`. A run shorter than four times this keeps a quarter.
 */
const CONTROL_ANSWER_RESERVE_MS = 5_000;
type InputOptions = { takeover?: boolean };
type ScreenshotOptions = { silent?: boolean };
type ScreenshotResult = Pick<
	ComputerScreenshot,
	"path" | "width" | "height" | "coordinateWidth" | "coordinateHeight" | "region" | "screenLocked" | "covered"
>;
type MenuOptions = { menu?: string[] };
type ClickOptions = InputOptions & MenuOptions & { button?: string; count?: number; modifiers?: string[] };
type DragOptions = InputOptions & { button?: string; modifiers?: string[]; keys?: string[] };
type ScrollOptions = InputOptions & { dx?: number; dy?: number };
type AxOptions = Pick<AxSnapshotOptions, "all" | "maxDepth">;
type HoldOptions = Pick<NativeHoldOptions, "duration" | "takeover">;
type HoldMouseOptions = Pick<NativeHoldOptions, "duration" | "button" | "keys" | "takeover">;
type ControlAcquireOptions = { reason: string };
type ObservationResult = ScreenshotResult & { ax: string; nodeCount: number; truncated: boolean };
type Bounds = { x: number; y: number; width: number; height: number };
type WindowListing = { windows: DesktopWindow[]; matches: DesktopWindow[]; appPids?: ReadonlySet<number> };

// Option names each helper accepts, in the order its unknown-option error lists them.
const inputKeys = ["takeover"] satisfies Array<keyof InputOptions>;
const screenshotKeys = ["silent"] satisfies Array<keyof ScreenshotOptions>;
const menuKeys = ["menu"] satisfies Array<keyof MenuOptions>;
const clickKeys = ["takeover", "menu", "button", "count", "modifiers"] satisfies Array<keyof ClickOptions>;
const doubleClickKeys = ["takeover", "menu", "button", "modifiers"] satisfies Array<keyof ClickOptions>;
const dragKeys = ["takeover", "button", "modifiers", "keys"] satisfies Array<keyof DragOptions>;
const scrollKeys = ["takeover", "dx", "dy"] satisfies Array<keyof ScrollOptions>;
const axKeys = ["all", "maxDepth"] satisfies Array<keyof AxOptions>;
const observeKeys = ["silent", ...axKeys];
const holdKeysKeys = ["duration", "takeover"] satisfies Array<keyof HoldOptions>;
const holdMouseKeys = ["duration", "button", "keys", "takeover"] satisfies Array<keyof HoldMouseOptions>;
const windowListFilterKeys = ["id", "app", "title"] satisfies Array<keyof WindowFilter>;
const windowFilterKeys = [...windowListFilterKeys, "wait"];
const applicationQueryKeys = ["query", "runningOnly"] satisfies Array<keyof ApplicationQuery>;
const applicationOpenKeys = ["activate", "reveal", "app"] satisfies Array<keyof ApplicationOpenOptions>;
const axQueryKeys = ["role", "title", "value", "limit"] satisfies Array<keyof AxQuery>;
const axSelectTextKeys = ["prefix", "suffix", "select"] satisfies Array<keyof AxSelectTextOptions>;
const waitPredicateKeys = ["timeout", "interval"] satisfies Array<keyof WaitPredicateOptions>;
const controlAcquireKeys = ["reason"] satisfies Array<keyof ControlAcquireOptions>;

type PendingTool = { resolve(value: unknown): void; reject(reason?: unknown): void };
interface ActiveRun {
	id: string;
	/** Escape stops the user acknowledged; any more stop the run. */
	acknowledgedEscapeStops: number;
	ac: AbortController;
	signal: AbortSignal;
	pendingTools: Map<string, PendingTool>;
	/** The agent turn the run belongs to, if any; a resume while it starts carries it into the turn that went on. */
	displayTurn?: number;
	/** The stop the user's Escape set on this run, reported as its result. */
	escapeStop?: ToolError;
}

interface ComputerRunContext {
	signal: AbortSignal;
	readOnly: boolean;
	snapshot: ComputerSessionSnapshot;
	output: RunOutput;
	/** Whether this run's output holds the background-move note, spent for the session only if the run succeeds. */
	backgroundMoveNote: boolean;
	confirmControl(reason: string): Promise<ControlVerdict>;
	screenshots: ComputerScreenshot[];
}

type RunContextAccessor = () => ComputerRunContext;

function errorPayload(error: unknown): RunErrorPayload {
	if (!(error instanceof Error)) return { name: "Error", message: String(error), isToolError: false, isAbort: false };
	const isAbort = error instanceof ToolAbortError;
	const isToolError = !isAbort && error instanceof ToolError;
	return { name: error.name, message: error.message, stack: error.stack, isToolError, isAbort };
}

function replyError(payload: RunErrorPayload): Error {
	if (payload.isAbort) {
		const error = new ToolAbortError(payload.message || "Tool call aborted");
		if (payload.stack) error.stack = payload.stack;
		return error;
	}
	const error = new (payload.isToolError ? ToolError : Error)(payload.message);
	if (payload.name) error.name = payload.name;
	if (payload.stack) error.stack = payload.stack;
	return error;
}

function nativeError(error: unknown): ToolError {
	return new ToolError(error instanceof Error ? error.message : String(error));
}

async function nativeCall<T>(signal: AbortSignal, call: () => T | Promise<T>): Promise<T> {
	throwIfAborted(signal);
	try {
		const value = await call();
		throwIfAborted(signal);
		return value;
	} catch (error) {
		throwIfAborted(signal);
		if (error instanceof ToolAbortError) throw error;
		throw nativeError(error);
	}
}

/** `nativeCall` under the current run's signal. */
function nativeRead<T>(getContext: RunContextAccessor, call: () => T | Promise<T>): Promise<T> {
	return nativeCall(getContext().signal, call);
}

/** Native pointer options, each read once from the model's object, so the `refuse` check and the native call agree. */
function pointerOptions(options?: ClickOptions | DragOptions | InputOptions): PointerOptions {
	const { button, count, modifiers, keys, menu, takeover }: Partial<ClickOptions & DragOptions> = options ?? {};
	const mapped: PointerOptions = {};
	if (button !== undefined) mapped.button = button;
	if (count !== undefined) mapped.count = count;
	if (modifiers !== undefined) mapped.modifiers = modifiers;
	if (keys !== undefined) mapped.keys = keys;
	if (menu !== undefined) mapped.menu = menuOption({ menu });
	if (takeover !== undefined) mapped.takeover = takeover;
	return mapped;
}

/** The item path of a `menu` option, checked before anything is sent. */
function menuOption(options?: MenuOptions): string[] | undefined {
	if (options?.menu === undefined) return undefined;
	validateKeys(options.menu, "menu path");
	return options.menu;
}

/** Whether `press`'s first argument is its options rather than a chord. */
function isMenuOptions(value: unknown): value is MenuOptions {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function chordKeys(chord: unknown): string[] {
	const keys =
		typeof chord === "string"
			? chord
					.split("+")
					.map(key => key.trim())
					.filter(Boolean)
			: chord;
	if (!isStringList(keys) || keys.length === 0) {
		throw new ToolError(
			`press(chord) requires a key chord such as "cmd+shift+p" or ["cmd", "shift", "p"], got ${describeArgument(chord)}`,
		);
	}
	return keys;
}

/** Keys and menu titles share one rule: an array of strings, none blank. */
function isStringList(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string" && item.trim() !== "");
}

function validateKeys(value: unknown, label: string): asserts value is string[] {
	if (!isStringList(value) || value.length === 0) {
		throw new ToolError(`${label} requires a non-empty array of non-empty strings`);
	}
}

function describeArgument(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "an array";
	return typeof value === "string" ? JSON.stringify(value) : typeof value;
}

/** Names the helper and parameter in place of the native addon's conversion error, which names neither. */
function validateString(value: unknown, call: string, options?: { nonEmpty?: boolean }): asserts value is string {
	if (typeof value === "string" && (!options?.nonEmpty || value.trim())) return;
	throw new ToolError(
		`${call} requires ${options?.nonEmpty ? "a non-empty string" : "a string"}, got ${describeArgument(value)}`,
	);
}

/**
 * A value control (a slider) reads its value as a number, so a finite number is written as its decimal text.
 * A whole number past 2^53 has already lost digits on its way here (a Python int crosses the eval bridge as
 * a JavaScript number), and a number that prints with an exponent is not text a number control takes: both
 * are refused before anything is sent.
 */
function valueText(value: unknown): string {
	if (typeof value === "string") return value;
	if (typeof value === "number" && Number.isFinite(value)) {
		const text = String(value);
		if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
			throw new ToolError(
				`setValue(value) got ${text}, a whole number past 2^53 that a number argument cannot hold exactly; pass it as text in digits, such as "9007199254740993"`,
			);
		}
		if (text.includes("e")) {
			throw new ToolError(
				`setValue(value) got ${text}, a number that prints with an exponent; pass it as text in digits, such as "0.0000001"`,
			);
		}
		return text;
	}
	throw new ToolError(
		`setValue(value) requires a string or a finite number, got ${typeof value === "number" ? String(value) : describeArgument(value)}`,
	);
}

/** A menu path is one title, an array of titles, or the titles as separate arguments. */
function menuPath(method: string, args: unknown[], options?: { allowEmpty?: boolean }): string[] {
	const path: unknown[] = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
	if (isStringList(path) && (options?.allowEmpty || path.length > 0)) return path;
	let got = "no path";
	if (args.length > 0) {
		const shown = args.length === 1 ? args[0] : args;
		try {
			got = JSON.stringify(shown) ?? describeArgument(shown);
		} catch {
			// BigInt and cyclic values do not serialize; the type still tells the caller what it passed.
			got = describeArgument(shown);
		}
	}
	throw new ToolError(
		`${method} requires a menu path of non-empty titles: one title ("File"), an array (["File", "Export…"]), or separate titles ("File", "Export…"); got ${got}`,
	);
}

function validateHold(duration: unknown): void {
	if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0 || duration > 100) {
		throw new ToolError("duration must be seconds in the range 0..100");
	}
}

function strictObject(value: unknown, allowed: string[], label: string): asserts value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new ToolError(`${label} must be an object with only: ${allowed.join(", ")}`);
	}
	const message = unknownOptionsMessage(value, allowed, label);
	if (message) throw new ToolError(message);
}

function strictOptions(value: unknown, keys: string[], label: string): void {
	if (value != null) strictObject(value, keys, label);
}

function windowWait(wait: unknown): number {
	if (wait === undefined) return 0;
	if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0 || wait > MAX_WINDOW_WAIT_MS) {
		const got = typeof wait === "number" ? String(wait) : describeArgument(wait);
		throw new ToolError(`window({ wait }) takes milliseconds from 0 to ${MAX_WINDOW_WAIT_MS}; got ${got}`);
	}
	return wait;
}

function guardRun(context: ComputerRunContext, method: string): void {
	if (context.readOnly) throw new ToolError(`read-only run: '${method}' requires read_only: false`);
	throwIfAborted(context.signal);
}

/**
 * Native options for a takeover the tool decides: its rerun of a refused background call, or, under
 * `computer.takeover` `foreground` or `always`, the call itself.
 */
type Fallback = { takeover: true; returnFocus: true };
const FALLBACK: Fallback = { takeover: true, returnFocus: true };
/**
 * What an input call goes to, for the `foreground` and `always` takeover decision: a window (`id`, its owner's
 * `pid`), an AX element, or the user's own screen (a desktop or display target, whose input is real anyway).
 */
type InputTarget = { window: string; pid?: number } | "element" | "screen";
const BACKGROUND_UNAVAILABLE = "BackgroundUnavailable: ";
/** A refusal's closing "nothing was sent", true of the refused background attempt only. */
const UNSENT_CLAUSE = /(?:;|,? so) (?:nothing|no input) was sent$/;
const RAISE_ROUTE =
	"Background input and screenshots reach a covered window, so no raise is needed (on X11 its screenshot needs a compositing manager; win.ax() reads it either way).";
const OPEN_ROUTE = "Use press() on a button that does the same, or tell the user the step needs their screen.";
/** JSON-escaped characters of a drag's selected text its output line quotes; the returned selection keeps it whole. */
const DRAG_SELECTION_PREVIEW_CHARS = 24;

/**
 * The key the refusals check and the name macOS native is sent, so the two cannot disagree: like native
 * `native_action_name` it trims Unicode White_Space (keeping U+FEFF), folds ASCII case, maps `show_menu`, and
 * prefixes `ax` to a name without one.
 */
function nativeActionKey(action: string): string {
	const name = action
		.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")
		.replace(/[A-Z]/g, letter => letter.toLowerCase());
	if (name === "show_menu") return "axshowmenu";
	return name.startsWith("ax") ? name : `ax${name}`;
}

/**
 * Under `computer.takeover: "refuse"` the user's setting beats the model: a call that would bring an application
 * forward or drive the user's own pointer or keyboard is refused before anything is sent. `effect` says what the
 * call would do; `route` names the background way to the same end.
 */
function refuseForeground(
	context: ComputerRunContext,
	call: string,
	effect: string,
	route: string,
	target?: string,
): void {
	if (context.snapshot.takeover !== "refuse") return;
	const to = target === undefined ? "" : ` to ${target}`;
	throw new ToolError(
		`${BACKGROUND_UNAVAILABLE}${call} would ${effect}, and the user's computer.takeover setting is "refuse", which keeps the agent in the background; nothing was sent${to}. ${route}`,
	);
}

/** A URL (`https:`, `x-apple.systempreferences:`, Windows `shell:`); never a drive letter. */
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;

/**
 * `apps.open`'s target or `app` selector, resolved against the session's `cwd` when written as a relative path or
 * naming an existing entry there; `~`/`~/` expand to home; an exact listed application ID or path wins over a
 * same-named entry; absolute paths, URLs and other names pass through to native resolution.
 */
async function sessionPath(value: string, cwd: string, listed: (value: string) => Promise<boolean>): Promise<string> {
	if (value === "~" || value.startsWith("~/") || value.startsWith(`~${path.sep}`))
		return path.resolve(expandTilde(value));
	if (path.isAbsolute(value) || URL_SCHEME.test(value)) return value;
	const local = path.resolve(cwd, value);
	const written = value.startsWith(".") || value.includes("/") || value.includes(path.sep);
	if (!written && !(await entryExists(local))) return value;
	return (await listed(value)) ? value : local;
}

/** Whether `local` names an entry (a link counts as itself), without blocking the worker. */
async function entryExists(local: string): Promise<boolean> {
	try {
		await fs.lstat(local);
		return true;
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

const MENU_ROUTE =
	"Use the window's menu bar with win.menu.select(...), or an element action such as press(), instead.";
const MENU_TREE_LIMIT = 150;
const MENU_TREE_SKIPPABLE = ["AxFailed:", BACKGROUND_UNAVAILABLE, "InvalidTarget:"];
/** AX roles of the controls that open a menu when pressed, as native's `open_menu` reads them. */
const MENU_CONTROL_ROLES = ["AXPopUpButton", "AXMenuButton"];
const MENU_CONTROL_ROUTE =
	"Its options are chosen only through that menu: use the window's menu bar with win.menu.select(...) if it has the same command, or tell the user the step needs their screen.";

/**
 * Sessions already told about macOS background `move` (no hover reaches the target; measured in a macOS 26 guest).
 * Eval sends each window call as its own run, so the note is spent only once a successful run carries it.
 */
const backgroundMoveNoted = new WeakSet<NativeDesktopSession>();

/**
 * Under `refuse`, a macOS call that opens a menu is refused before anything is sent: `WindowServer` sends the
 * user's keys to an open menu, so even one closed at once costs the user about a keystroke.
 */
function refuseMenu(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	call: string,
	menu: string,
	route: string,
	target: string,
): void {
	if (context.snapshot.takeover !== "refuse" || session.capabilities.backend !== "quartz") return;
	refuseForeground(context, call, `open ${menu}, which takes the user's keyboard while it is open`, route, target);
}

/** `refuseMenu` for an element call that opens the menu of a popup button or menu button. */
function refuseControlMenu(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	call: string,
	role: string,
	target: string,
): void {
	if (!MENU_CONTROL_ROLES.includes(role)) return;
	refuseMenu(session, context, `${call} on an ${role}`, "its menu", MENU_CONTROL_ROUTE, target);
}

/**
 * `refuseMenu` for pointer input: a secondary press (the right button, or the left with Control held, as native's
 * `may_open_context_menu` reads it) opens a context menu in most views, a primary click on a popup button or menu
 * button (`role`, for an element click) opens its menu, and a `menu` option names an item of the menu the press
 * opens. Under `refuse` on macOS it also asks native to refuse a background press that lands (or a hold or drag
 * that starts) on a menu control; only native can tell what a pixel lands on.
 */
function refusePointer(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	method: string,
	native: Pick<PointerOptions, "button" | "modifiers" | "keys" | "menu" | "refuseMenu">,
	target: string,
	role?: string,
): void {
	const { button, modifiers, keys, menu } = native;
	const pressed = typeof button === "string" ? button.trim().toLowerCase() : "left";
	const control = [modifiers, keys].some(
		list =>
			Array.isArray(list) &&
			list.some(
				entry =>
					typeof entry === "string" &&
					entry.split("+").some(key => ["ctrl", "control"].includes(key.trim().toLowerCase())),
			),
	);
	if (pressed === "right") {
		refuseMenu(session, context, `${method} with button: "right"`, "a context menu", MENU_ROUTE, target);
	} else if (pressed === "left" && control) {
		refuseMenu(session, context, `${method} with Control held`, "a context menu", MENU_ROUTE, target);
	} else if (pressed === "left" && role !== undefined) {
		refuseControlMenu(session, context, method, role, target);
	}
	if (menu !== undefined) refuseMenu(session, context, `${method} with menu`, "a menu", MENU_ROUTE, target);
	if (context.snapshot.takeover === "refuse" && session.capabilities.backend === "quartz") native.refuseMenu = true;
}

/** Native's `refuseMenu` refusal; its first group is the press, as `refuseMenu`'s `call`. */
const MENU_CONTROL_REFUSAL =
	/^BackgroundUnavailable: (the .+, which (?:lands|starts) on a menu button or popup button,) would open its menu; nothing was sent$/;

/** App names by pid from the window list, empty when the listing fails. */
async function appNames(session: NativeDesktopSession, signal: AbortSignal): Promise<Map<number, string>> {
	try {
		const windows = await nativeCall(signal, () => session.listWindows());
		return new Map(windows.flatMap(window => (window.pid === undefined ? [] : [[window.pid, window.app]])));
	} catch (error) {
		if (error instanceof ToolAbortError) throw error;
		return new Map();
	}
}

/** Says where focus ended after a fallback takeover, from native's window server reading taken when it finished. */
async function focusReport(
	session: NativeDesktopSession,
	signal: AbortSignal,
	report: DesktopFocusReturn | null | void,
	target?: number,
): Promise<string> {
	if (!report || report.frontPid == null) return "focus was not confirmed afterwards";
	const { frontPid, previousPid, handedBack } = report;
	// macOS says what it did with the user's keyboard: nothing outside an app can see which of its windows is key,
	// so it names what was sent. Keep natives type-only so the readiness handshake does not load the addon.
	const keyboard: `${DesktopKeyboardReturn}` | undefined = report.keyboard;
	const names = await appNames(session, signal);
	const name = (pid: number) => names.get(pid) ?? `pid ${pid}`;
	const front = name(frontPid);
	if (previousPid == null) return `focus is on ${front}`;
	if (keyboard === "leftAsChosen") return `focus is on ${front}, left as the user chose`;
	const user = name(previousPid);
	if (frontPid === previousPid) {
		switch (keyboard) {
			case "handedBack":
				return `handed the keyboard back to ${front}'s window`;
			case "notSent":
				return handedBack
					? `handed the front back to ${front} but not its window's keyboard: macOS refused the hand-back or the user's last input was still being read`
					: `focus is on ${front}; macOS refused the hand-back or the user's last input was still being read, so nothing was sent to its window`;
			case "frontOnly":
				return `handed the front back to ${front}, which shows no window`;
			case "kept":
				return `focus is on ${front}`;
		}
		return handedBack ? `focus returned to ${front}` : `focus is on ${front}`;
	}
	if (keyboard === "handedBack") return `handed the keyboard back to ${user}'s window, but ${front} is now front`;
	if (handedBack) return `focus was handed back to ${user}, but ${front} is now front`;
	if (frontPid === target) return `focus stayed on ${front}; it did not return to ${user}`;
	return `focus is on ${front}; it did not return to ${user}`;
}

async function sendType<O extends InputOptions>(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	native: O,
	call: (options: O) => TypeCall,
	target: InputTarget,
): Promise<void> {
	let unconfirmed: string | undefined;
	await sendInput(
		session,
		context,
		"type",
		native,
		async options => {
			const result = await call(options);
			unconfirmed = result?.unconfirmed;
			return result?.focusReturn;
		},
		target,
		() => !unconfirmed,
	);
	if (unconfirmed)
		context.output.push({
			type: "text",
			text: `type sent the text but could not confirm it arrived: ${unconfirmed}`,
		});
}

/**
 * Whether the opt-in `computer.takeover` mode takes a call over from the start: `always` every window and element
 * call, `foreground` a window that holds input focus. Desktop and display input is real input whatever the mode.
 */
async function takesOver(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	target: InputTarget,
): Promise<boolean> {
	const mode = context.snapshot.takeover;
	if (target === "screen" || modelChoosesTakeover(mode) || !session.capabilities.takeover) return false;
	if (mode === "always") return true;
	if (target === "element") return false;
	const windows = await nativeCall(context.signal, () => session.listWindows());
	return windows.some(entry => entry.id === target.window && entry.focused);
}

/**
 * Sends one input call with `native` options. Under `computer.takeover` `foreground` and `always` omp decides
 * takeover, so a model-supplied `takeover` is refused and the mode may take the call over from the start; under
 * `fallback` and `refuse` the model may pass it, though `refuse` refuses `takeover: true`. When the background
 * route throws `BackgroundUnavailable` (raised only before any input was sent; a user who came to the target gets
 * `UserIntervened`, never rerun) and the call did not set `takeover`, `refuse` fails and the other modes rerun it
 * in takeover, handing focus back and reporting it. `confirmed` says whether the target was seen taking the input;
 * one that was not is reported as sent rather than delivered.
 */
async function sendInput<O extends InputOptions>(
	session: NativeDesktopSession,
	context: ComputerRunContext,
	method: string,
	native: O,
	call: (options: O) => InputCall,
	target: InputTarget,
	confirmed: () => boolean = () => true,
): Promise<void> {
	const { takeover } = native;
	const send = (fallback?: Fallback) => call({ ...native, ...fallback });
	const mode = context.snapshot.takeover;
	if (takeover !== undefined && !modelChoosesTakeover(mode)) {
		throw new ToolError(
			`${method} with takeover: ${takeover}: the user's computer.takeover setting is "${mode}", under which omp decides when input takes over; nothing was sent. Call it without takeover.`,
		);
	}
	if (takeover === undefined && (await takesOver(session, context, target))) {
		await nativeCall(context.signal, () => send(FALLBACK));
		return;
	}
	if (takeover === true) {
		refuseForeground(
			context,
			`${method} with takeover: true`,
			"bring its application to the front and take the user's keyboard and pointer",
			"Call it without takeover: window input runs in the background.",
		);
	}
	try {
		await nativeCall(context.signal, () => send());
		return;
	} catch (error) {
		if (!(error instanceof ToolError) || !error.message.startsWith(BACKGROUND_UNAVAILABLE)) throw error;
		const refuse = mode === "refuse";
		// Native refuses a menu control's press only for the setting, so it says so even under `takeover: false`.
		const control = refuse ? MENU_CONTROL_REFUSAL.exec(error.message) : null;
		if (control)
			refuseForeground(
				context,
				control[1],
				"open its menu, which takes the user's keyboard while it is open",
				MENU_CONTROL_ROUTE,
			);
		if (takeover !== undefined) throw error;
		const why = error.message.slice(BACKGROUND_UNAVAILABLE.length).replace(UNSENT_CLAUSE, "");
		if (refuse) {
			throw new ToolError(
				`${error.message}; the user's computer.takeover setting is "refuse", which keeps the agent in the background, so no takeover happened`,
			);
		}
		if (!session.capabilities.takeover) {
			throw new ToolError(`${error.message}; this desktop backend has no takeover, so no takeover happened`);
		}
		let report: DesktopFocusReturn | null | void;
		try {
			report = await nativeCall(context.signal, () => send(FALLBACK));
		} catch (rerun) {
			if (rerun instanceof ToolAbortError) throw rerun;
			const message = rerun instanceof Error ? rerun.message : String(rerun);
			// Keep the rerun's error code in front, as every computer error has it.
			const [, code, detail] = /^(\w+): ([\s\S]*)$/.exec(message) ?? [];
			const failed = code === undefined ? message : detail;
			throw new ToolError(
				`${code === undefined ? "" : `${code}: `}${method} fell back to takeover because ${why}, and the takeover failed: ${failed}`,
			);
		}
		const pid = typeof target === "object" ? target.pid : undefined;
		const focus = await focusReport(session, context.signal, report, pid);
		context.output.push({
			type: "text",
			text: `${method} ran in takeover because ${why}; the input was ${confirmed() ? "delivered" : "sent"}, and ${focus}`,
		});
	}
}

async function captureScreenshot(
	session: NativeDesktopSession,
	getContext: RunContextAccessor,
	target: string,
	options?: ScreenshotOptions,
	region?: CaptureRegion,
): Promise<ScreenshotResult> {
	strictOptions(options, screenshotKeys, "screenshot");
	const context = getContext();
	const caps = { maxWidth: context.snapshot.captureMaxWidth, maxHeight: context.snapshot.captureMaxHeight };
	const frame = await nativeCall(context.signal, () =>
		region === undefined ? session.capture(target, caps) : session.captureRegion(target, region, caps),
	);
	return await emitScreenshot(context, frame, options);
}

/** A tree read's text, closed by the covered note when its window appeared fully covered around the read. */
function treeText(snapshot: { text: string; covered?: boolean }): string {
	if (!snapshot.covered) return snapshot.text;
	return snapshot.text ? `${snapshot.text}\n${COVERED_TREE_NOTICE}` : COVERED_TREE_NOTICE;
}

async function emitScreenshot(
	context: ComputerRunContext,
	frame: DesktopCapture,
	options?: ScreenshotOptions,
): Promise<ScreenshotResult> {
	const destination = path.join(os.tmpdir(), `omp-computer-${Snowflake.next()}.png`);
	await Bun.write(destination, frame.data);
	throwIfAborted(context.signal);
	const result: ScreenshotResult = {
		path: destination,
		width: frame.width,
		height: frame.height,
		coordinateWidth: frame.coordinateWidth,
		coordinateHeight: frame.coordinateHeight,
		...(frame.region ? { region: frame.region } : {}),
	};
	if (frame.screenLocked) result.screenLocked = true;
	if (frame.covered) result.covered = true;
	context.screenshots.push({
		...result,
		sourceWidth: frame.sourceWidth,
		sourceHeight: frame.sourceHeight,
		target: frame.target,
	});
	if (!options?.silent) {
		const scaled = frame.width !== frame.sourceWidth || frame.height !== frame.sourceHeight;
		const dimensions = `${frame.width}×${frame.height}${scaled ? ` (scaled from ${frame.sourceWidth}×${frame.sourceHeight})` : ""}`;
		const coordinates = `coordinateWidth=${frame.coordinateWidth} coordinateHeight=${frame.coordinateHeight}`;
		const captured = frame.region
			? `zoom ${frame.target} ${dimensions}; region=${JSON.stringify(frame.region)}; ${coordinates}; use the base full screenshot coordinates for input, not zoom pixels → ${destination}`
			: `screenshot ${frame.target} ${dimensions}; ${coordinates} → ${destination}`;
		const notes = [
			...(frame.screenLocked ? [screenLockedCaptureNotice()] : []),
			...(frame.covered ? [COVERED_CAPTURE_NOTICE] : []),
		];
		context.output.push({ type: "text", text: [captured, ...notes].join("\n") });
		context.output.push({
			type: "image",
			data: Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength).toString("base64"),
			mimeType: "image/png",
			detail: "original",
		});
	}
	return result;
}

type ElementCheck = (getContext: RunContextAccessor, args: unknown[]) => void;

/** Argument checks an element call runs before anything is sent; an `ElRef` runs them before its lookup too. */
const ELEMENT_CHECKS = {
	setValue: (getContext, [value]) => {
		guardRun(getContext(), "setValue");
		valueText(value);
	},
	selectText: (getContext, [text, options]) => {
		strictOptions(options, axSelectTextKeys, "selectText");
		guardRun(getContext(), "selectText");
		validateString(text, "selectText(text)");
	},
	perform: (getContext, [action, options]) => {
		strictOptions(options, menuKeys, "perform");
		guardRun(getContext(), "perform");
		validateString(action, "perform(action)", { nonEmpty: true });
	},
	press: (getContext, [chord, options]) => {
		// Validate the overload being executed, not the union of its option types.
		const menuForm = chord === undefined || isMenuOptions(chord);
		strictOptions(options, menuForm ? [] : inputKeys, "press");
		if (isMenuOptions(chord)) strictOptions(chord, menuKeys, "press");
		guardRun(getContext(), "press");
		return menuForm ? undefined : chordKeys(chord);
	},
	type: (getContext, [text, options]) => {
		strictOptions(options, inputKeys, "type");
		guardRun(getContext(), "type");
		validateString(text, "type(text)");
	},
	click: (_, [options]) => strictOptions(options, clickKeys, "click"),
	doubleClick: (_, [options]) => strictOptions(options, doubleClickKeys, "doubleClick"),
} satisfies Record<string, ElementCheck>;

class El {
	readonly ref: string;
	readonly role: string;
	readonly nativeRole: string;
	readonly title?: string;
	readonly description?: string;
	readonly enabled: boolean;
	readonly focused: boolean;
	readonly childCount: number;
	readonly #session: NativeDesktopSession;
	readonly #getContext: RunContextAccessor;

	constructor(session: NativeDesktopSession, getContext: RunContextAccessor, node: AxNode) {
		this.#session = session;
		this.#getContext = getContext;
		this.ref = node.ref;
		this.role = node.role;
		this.nativeRole = node.nativeRole;
		this.title = node.title;
		this.description = node.description;
		this.enabled = node.enabled;
		this.focused = node.focused;
		this.childCount = node.childCount;
	}

	#node(): Promise<AxNode> {
		return nativeRead(this.#getContext, () => this.#session.axNode(this.ref));
	}

	#wrap = (node: AxNode): El => new El(this.#session, this.#getContext, node);

	/** Sends one element input call, refusing first a press whose menu would take the user's keyboard. */
	async #input(
		method: string,
		options: ClickOptions | InputOptions | undefined,
		call: (options: PointerOptions) => InputCall,
		count?: number,
	): Promise<void> {
		const context = this.#getContext();
		guardRun(context, method);
		const native = pointerOptions(options);
		if (count !== undefined) native.count = count;
		if (method !== "press")
			refusePointer(this.#session, context, method, native, `element ${this.ref}`, this.nativeRole);
		await sendInput(this.#session, context, method, native, call, "element");
	}

	async value(): Promise<string | undefined> {
		return (await this.#node()).value;
	}

	async setValue(value: string | number): Promise<void> {
		ELEMENT_CHECKS.setValue(this.#getContext, [value]);
		const context = this.#getContext();
		// Native chooses a popup's option by opening its menu and pressing the item.
		if (this.nativeRole === "AXPopUpButton")
			refuseControlMenu(this.#session, context, "setValue()", this.nativeRole, `element ${this.ref}`);
		await nativeCall(context.signal, () => this.#session.axSetValue(this.ref, valueText(value)));
	}

	async selectText(text: string, options?: AxSelectTextOptions): Promise<AxTextSelection> {
		ELEMENT_CHECKS.selectText(this.#getContext, [text, options]);
		return await nativeRead(this.#getContext, () => this.#session.axSelectText(this.ref, text, options));
	}

	async bounds(): Promise<Bounds | null> {
		const { x, y, width, height } = await this.#node();
		if (x === undefined || y === undefined || width === undefined || height === undefined) return null;
		return { x, y, width, height };
	}

	async attributes(): Promise<Record<string, string>> {
		return Object.fromEntries(await nativeRead(this.#getContext, () => this.#session.axAttributes(this.ref)));
	}

	async actions(): Promise<string[]> {
		return (await this.#node()).actions ?? [];
	}

	async perform(action: string, options?: MenuOptions): Promise<void> {
		ELEMENT_CHECKS.perform(this.#getContext, [action, options]);
		const context = this.#getContext();
		const session = this.#session;
		const call = `perform(${JSON.stringify(action)})`;
		const target = `element ${this.ref}`;
		const native = nativeActionKey(action);
		if (native === "axraise") {
			refuseForeground(context, call, "bring the window's application to the front", RAISE_ROUTE, target);
		}
		// On an item in Chrome's Open panel `AXOpen` brings the panel's application to the front, even
		// when the action fails, and it stays there.
		if (session.capabilities.backend === "quartz" && native === "axopen") {
			refuseForeground(
				context,
				call,
				"bring the window's application to the front, as it can on an item in an Open panel even when the action fails",
				OPEN_ROUTE,
				target,
			);
		}
		const menu = menuOption(options);
		// `AXShowMenu` opens the element's context menu.
		if (native === "axshowmenu") refuseMenu(session, context, call, "a context menu", MENU_ROUTE, target);
		if (menu !== undefined) refuseMenu(session, context, "perform with menu", "a menu", MENU_ROUTE, target);
		if (native === "axpress") refuseControlMenu(session, context, call, this.nativeRole, target);
		// macOS runs the key the refusals checked; UIA and AT-SPI match their own action names as given.
		const sent = session.capabilities.backend === "quartz" ? native : action;
		await nativeCall(context.signal, () => session.axPerform(this.ref, sent, menu));
	}

	/**
	 * Without a chord, the element's native press action, choosing `menu`'s item in the menu it opens;
	 * with one, that chord typed into the element.
	 */
	async press(chord?: string | string[] | MenuOptions, options?: InputOptions): Promise<void> {
		const keys = ELEMENT_CHECKS.press(this.#getContext, [chord, options]);
		if (keys) {
			await this.#input("press", options, opts => this.#session.axKeyChord(this.ref, keys, opts));
			return;
		}
		const context = this.#getContext();
		const menu = isMenuOptions(chord) ? menuOption(chord) : undefined;
		if (menu !== undefined)
			refuseMenu(this.#session, context, "press with menu", "a menu", MENU_ROUTE, `element ${this.ref}`);
		refuseControlMenu(this.#session, context, "press()", this.nativeRole, `element ${this.ref}`);
		await nativeCall(context.signal, () => this.#session.axPerform(this.ref, "press", menu));
	}

	async type(text: string, options?: InputOptions): Promise<void> {
		ELEMENT_CHECKS.type(this.#getContext, [text, options]);
		const context = this.#getContext();
		const call = (opts: PointerOptions) => this.#session.axType(this.ref, text, opts);
		await sendType(this.#session, context, pointerOptions(options), call, "element");
	}

	async click(options?: ClickOptions): Promise<void> {
		ELEMENT_CHECKS.click(this.#getContext, [options]);
		await this.#input("click", options, opts => this.#session.axClick(this.ref, opts));
	}

	async doubleClick(options?: Omit<ClickOptions, "count">): Promise<void> {
		ELEMENT_CHECKS.doubleClick(this.#getContext, [options]);
		await this.#input("doubleClick", options, opts => this.#session.axClick(this.ref, opts), 2);
	}

	async focus(): Promise<void> {
		const context = this.#getContext();
		guardRun(context, "focus");
		// macOS sets AXFocused inside the app without activating it; Windows
		// (UIA SetFocus) and Linux (AT-SPI grab_focus) move keyboard focus.
		if (this.#session.capabilities.backend !== "quartz") {
			refuseForeground(
				context,
				"focus()",
				"move the user's keyboard focus to this element",
				"Use setValue(), press() or another AX action, which need no focus.",
				`element ${this.ref}`,
			);
		}
		await nativeCall(context.signal, () => this.#session.axFocus(this.ref));
	}

	async parent(): Promise<El | null> {
		const node = await nativeRead(this.#getContext, () => this.#session.axParent(this.ref));
		return node ? this.#wrap(node) : null;
	}

	async children(): Promise<El[]> {
		return (await nativeRead(this.#getContext, () => this.#session.axChildren(this.ref))).map(this.#wrap);
	}
}

const ELEMENT_FIELDS = ["ref", "role", "nativeRole", "title", "description", "enabled", "focused", "childCount"];
const ELEMENT_METHODS = Object.getOwnPropertyNames(El.prototype).filter(method => method !== "constructor");

/** `find()`'s array answers element field reads and calls with how to pick one, instead of `undefined` or "is not a function". */
function foundElements(elements: El[]): El[] {
	const pickOne = (member: string): TypeError =>
		new TypeError(
			`find() returns an array (length ${elements.length}), not one element, so it has no ${member}; pick one first: const [el] = await win.find(query)`,
		);
	for (const method of ELEMENT_METHODS) {
		Object.defineProperty(elements, method, {
			value: () => {
				throw pickOne(`${method}()`);
			},
		});
	}
	for (const field of ELEMENT_FIELDS) {
		Object.defineProperty(elements, field, {
			get: () => {
				throw pickOne(field);
			},
		});
	}
	return elements;
}

/**
 * `await ref("e5")` resolves the element; every element method chains on the handle, rejecting a read-only run
 * or a bad argument before the lookup reaches the native addon.
 */
class ElRef implements PromiseLike<El> {
	readonly ref: string;
	readonly #getContext: RunContextAccessor;
	readonly #lookup: () => Promise<El>;
	#element?: Promise<El>;

	constructor(ref: string, getContext: RunContextAccessor, lookup: () => Promise<El>) {
		this.ref = ref;
		this.#getContext = getContext;
		this.#lookup = lookup;
	}

	#resolve(): Promise<El> {
		this.#element ??= this.#lookup();
		return this.#element;
	}

	// oxlint-disable-next-line unicorn/no-thenable -- the handle is awaitable by design: `await ref("e5")` resolves the element.
	then<A = El, B = never>(
		onFulfilled?: ((element: El) => A | PromiseLike<A>) | null,
		onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
	): Promise<A | B> {
		return this.#resolve().then(onFulfilled, onRejected);
	}

	catch<B = never>(onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null): Promise<El | B> {
		return this.#resolve().catch(onRejected);
	}

	finally(onFinally?: (() => void) | null): Promise<El> {
		return this.#resolve().finally(onFinally);
	}

	static {
		const checks: Partial<Record<string, ElementCheck>> = ELEMENT_CHECKS;
		for (const method of ELEMENT_METHODS) {
			Object.defineProperty(ElRef.prototype, method, {
				configurable: true,
				writable: true,
				async value(this: ElRef, ...args: unknown[]): Promise<unknown> {
					checks[method]?.(this.#getContext, args);
					const element = await this.#resolve();
					return await Reflect.apply(Reflect.get(element, method), element, args);
				},
			});
		}
	}
}

/** Methods whose native target is the exact window id, not the result of a new visible-window search. */
class WindowAccess {
	readonly id: string;
	readonly #session: NativeDesktopSession;
	readonly #getContext: RunContextAccessor;

	constructor(session: NativeDesktopSession, getContext: RunContextAccessor, id: string) {
		this.#session = session;
		this.#getContext = getContext;
		this.id = id;
	}

	get menu() {
		return {
			items: async (...path: string[] | [path?: string | string[]]): Promise<MenuItem[]> => {
				const context = this.#getContext();
				// On macOS the read makes the window key first, so it is not inspection-only.
				guardRun(context, "menu.items");
				// An omitted path, or one passed on as `undefined`, lists the top-level menus.
				const segments =
					path.length <= 1 && path[0] === undefined
						? undefined
						: menuPath("menu.items", path, { allowEmpty: true });
				const items = await nativeCall(context.signal, () => this.#session.menuItems(this.id, segments));
				return segments?.length ? await this.#menuTree(items, context.signal) : items;
			},
			select: async (...path: [string, ...string[]] | [string[]]): Promise<void> => {
				const context = this.#getContext();
				guardRun(context, "menu.select");
				const segments = menuPath("menu.select", path);
				await nativeCall(context.signal, () => this.#session.menuSelect(this.id, segments));
			},
		};
	}

	async #menuTree(items: MenuItem[], signal: AbortSignal): Promise<MenuItem[]> {
		const listed: MenuItem[] = [];
		let budget = MENU_TREE_LIMIT - items.length;
		const visit = async (level: MenuItem[]): Promise<void> => {
			for (const item of level) {
				listed.push(item);
				if (!item.hasSubmenu || !item.enabled || budget <= 0) continue;
				let children: MenuItem[];
				try {
					children = await nativeCall(signal, () => this.#session.menuItems(this.id, item.path));
				} catch (error) {
					// A refusal or AX timeout stops expansion, but keeps discovered paths available.
					if (error instanceof ToolError && MENU_TREE_SKIPPABLE.some(code => error.message.startsWith(code))) {
						budget = 0;
						continue;
					}
					throw error;
				}
				if (children.length > budget) continue;
				budget -= children.length;
				await visit(children);
			}
		};
		await visit(items);
		return listed;
	}

	async ax(options?: AxOptions): Promise<string> {
		strictOptions(options, axKeys, "ax");
		return treeText(await nativeRead(this.#getContext, () => this.#session.axSnapshot(this.id, options)));
	}

	async find(query: AxQuery): Promise<El[]> {
		strictOptions(query, axQueryKeys, "find");
		const nodes = await nativeRead(this.#getContext, () => this.#session.axQuery(this.id, query));
		return foundElements(nodes.map(node => new El(this.#session, this.#getContext, node)));
	}
}

/** The input and capture helpers a desktop or display target shares with a window handle. */
const SCREEN_METHODS = [
	"screenshot",
	"zoom",
	"click",
	"doubleClick",
	"move",
	"drag",
	"scroll",
	"type",
	"press",
	"holdKeys",
	"holdMouse",
] as const;

class Win extends WindowAccess {
	readonly app: string;
	readonly title: string;
	readonly pid?: number;
	readonly bounds: Bounds;
	readonly focused: boolean;
	readonly #session: NativeDesktopSession;
	readonly #getContext: RunContextAccessor;

	constructor(session: NativeDesktopSession, getContext: RunContextAccessor, window: DesktopWindow) {
		super(session, getContext, window.id);
		this.#session = session;
		this.#getContext = getContext;
		this.app = window.app;
		this.title = window.title;
		this.pid = window.pid;
		this.bounds = { x: window.x, y: window.y, width: window.width, height: window.height };
		this.focused = window.focused;
	}

	/** This handle's screen helpers, bound for a desktop or display facade. */
	screenHelpers(): Record<(typeof SCREEN_METHODS)[number], unknown> {
		return Object.fromEntries(SCREEN_METHODS.map(method => [method, this[method].bind(this)])) as Record<
			(typeof SCREEN_METHODS)[number],
			unknown
		>;
	}

	screenshot(options?: ScreenshotOptions): Promise<ScreenshotResult> {
		return captureScreenshot(this.#session, this.#getContext, this.id, options);
	}

	zoom(region: CaptureRegion, options?: ScreenshotOptions): Promise<ScreenshotResult> {
		strictOptions(options, screenshotKeys, "zoom");
		if (!region || typeof region !== "object" || Array.isArray(region)) {
			throw new ToolError("zoom requires a region { x, y, width, height } in the last full screenshot's pixels");
		}
		return captureScreenshot(this.#session, this.#getContext, this.id, options, region);
	}

	/** Whether this handle is the desktop or a display: input there drives the user's own pointer and keyboard. */
	get #screen(): boolean {
		return this.id === "desktop" || this.id.startsWith("display:");
	}

	/** `guardRun` for an input call; under `refuse`, input to the desktop or a display target is refused. */
	#guardInput(method: string): ComputerRunContext {
		const context = this.#getContext();
		guardRun(context, method);
		if (this.#screen) {
			refuseForeground(
				context,
				`${method} on the ${this.id} target`,
				"drive the user's own pointer and keyboard",
				"Send it to a window handle from computer.window(...), which takes input in the background.",
			);
		}
		return context;
	}

	#send<O extends InputOptions>(
		context: ComputerRunContext,
		method: string,
		native: O,
		call: (options: O) => InputCall,
	): Promise<void> {
		const target: InputTarget = this.#screen ? "screen" : { window: this.id, pid: this.pid };
		return sendInput(this.#session, context, method, native, call, target);
	}

	/** `#send` for a press, refusing first one whose menu would take the user's keyboard. */
	#press<O extends PointerOptions | NativeHoldOptions>(
		context: ComputerRunContext,
		method: string,
		native: O,
		call: (options: O) => InputCall,
	): Promise<void> {
		refusePointer(this.#session, context, method, native, `window ${this.id}`);
		return this.#send(context, method, native, call);
	}

	async click(x: number, y: number, options?: ClickOptions): Promise<void> {
		strictOptions(options, clickKeys, "click");
		const context = this.#guardInput("click");
		await this.#press(context, "click", pointerOptions(options), opts => this.#session.click(this.id, x, y, opts));
	}

	async doubleClick(x: number, y: number, options?: Omit<ClickOptions, "count">): Promise<void> {
		strictOptions(options, doubleClickKeys, "doubleClick");
		const context = this.#guardInput("doubleClick");
		const native = { ...pointerOptions(options), count: 2 };
		await this.#press(context, "doubleClick", native, opts => this.#session.click(this.id, x, y, opts));
	}

	async move(x: number, y: number, options?: InputOptions): Promise<void> {
		strictOptions(options, inputKeys, "move");
		const context = this.#guardInput("move");
		const native = pointerOptions(options);
		// A desktop or display move drives the user's own pointer whatever the options, so it is never background.
		let background = native.takeover !== true && !this.#screen;
		await this.#send(context, "move", native, opts => {
			if (opts.takeover) background = false;
			return this.#session.moveMouse(this.id, x, y, opts);
		});
		if (
			background &&
			this.#session.capabilities.backend === "quartz" &&
			!context.backgroundMoveNote &&
			!backgroundMoveNoted.has(this.#session)
		) {
			context.backgroundMoveNote = true;
			const mode = context.snapshot.takeover;
			const note = prompt.render(backgroundMoveNote, {
				refuse: mode === "refuse",
				foreground: mode === "foreground",
			});
			context.output.push({ type: "text", text: note.trim() });
		}
	}

	async drag(points: Array<[number, number]>, options?: DragOptions): Promise<AxTextSelection | undefined> {
		strictOptions(options, dragKeys, "drag");
		const context = this.#guardInput("drag");
		let selection: AxTextSelection | undefined;
		let note: string | undefined;
		await this.#press(context, "drag", pointerOptions(options), async opts => {
			const result = await this.#session.drag(
				this.id,
				points.map(([x, y]) => ({ x, y })),
				opts,
			);
			selection = result?.selection;
			note = result?.note ?? undefined;
			return result?.focusReturn;
		});
		// What the drag found about its outcome, such as the value a slider was left at.
		if (note) context.output.push({ type: "text", text: note });
		if (!selection) return undefined;
		const quoted = truncate(JSON.stringify(selection.text).slice(1, -1), DRAG_SELECTION_PREVIEW_CHARS);
		context.output.push({
			type: "text",
			text: `drag selected "${quoted}" through accessibility instead of dragging; no mouse input was sent`,
		});
		return selection;
	}

	async scroll(x: number, y: number, options: ScrollOptions = {}): Promise<void> {
		strictOptions(options, scrollKeys, "scroll");
		const context = this.#guardInput("scroll");
		const dx = options.dx ?? 0;
		const dy = options.dy ?? 0;
		const call = (opts: PointerOptions) => this.#session.scroll(this.id, x, y, dx, dy, opts);
		await this.#send(context, "scroll", pointerOptions(options), call);
	}

	async type(text: string, options?: InputOptions): Promise<void> {
		strictOptions(options, inputKeys, "type");
		const context = this.#guardInput("type");
		validateString(text, "type(text)");
		const target: InputTarget = this.#screen ? "screen" : { window: this.id, pid: this.pid };
		const call = (opts: PointerOptions) => this.#session.typeText(this.id, text, opts);
		await sendType(this.#session, context, pointerOptions(options), call, target);
	}

	async press(chord: string | string[], options?: InputOptions): Promise<void> {
		strictOptions(options, inputKeys, "press");
		const context = this.#guardInput("press");
		const keys = chordKeys(chord);
		await this.#send(context, "press", pointerOptions(options), opts => this.#session.keyChord(this.id, keys, opts));
	}

	async holdKeys(keys: string[], options: HoldOptions): Promise<void> {
		strictOptions(options, holdKeysKeys, "holdKeys");
		const context = this.#guardInput("holdKeys");
		// One read of each option, so the `refuse` check and the native call agree.
		const { duration, takeover } = { ...options };
		validateHold(duration);
		validateKeys(keys, "keys");
		await this.#send(context, "holdKeys", { duration, takeover }, opts =>
			this.#session.holdKeys(this.id, keys, opts),
		);
	}

	async holdMouse(x: number, y: number, options: HoldMouseOptions): Promise<void> {
		strictOptions(options, holdMouseKeys, "holdMouse");
		const context = this.#guardInput("holdMouse");
		const { duration, button, keys, takeover } = { ...options };
		validateHold(duration);
		if (keys !== undefined) validateKeys(keys, "keys");
		const native: NativeHoldOptions = { duration, button, keys, takeover };
		await this.#press(context, "holdMouse", native, opts => this.#session.holdMouse(this.id, x, y, opts));
	}

	async observe(options?: ScreenshotOptions & AxOptions): Promise<ObservationResult> {
		strictOptions(options, observeKeys, "observe");
		const context = this.#getContext();
		const { captureMaxWidth: maxWidth, captureMaxHeight: maxHeight } = context.snapshot;
		const result = await nativeCall(context.signal, () =>
			this.#session.observe(
				this.id,
				{ maxWidth, maxHeight },
				options && { all: options.all, maxDepth: options.maxDepth },
			),
		);
		const screenshot = await emitScreenshot(context, result.capture, options);
		const ax = treeText(result.accessibility);
		if (!options?.silent) context.output.push({ type: "text", text: ax });
		const { nodeCount, truncated } = result.accessibility;
		return { ...screenshot, ax, nodeCount, truncated };
	}

	async bringToCurrentSpace(): Promise<void> {
		const context = this.#getContext();
		guardRun(context, "bringToCurrentSpace");
		await nativeCall(context.signal, () => this.#session.bringToCurrentSpace(this.id));
	}

	async raise(): Promise<void> {
		const context = this.#getContext();
		guardRun(context, "raise");
		refuseForeground(
			context,
			"raise()",
			"bring the window's application to the front",
			RAISE_ROUTE,
			`window ${this.id}`,
		);
		await nativeCall(context.signal, () => this.#session.raiseWindow(this.id));
	}

	ref(ref: string): ElRef {
		return elementRef(this.#session, this.#getContext, ref);
	}
}

function elementRef(session: NativeDesktopSession, getContext: RunContextAccessor, ref: string): ElRef {
	validateString(ref, "ref(ref)", { nonEmpty: true });
	return new ElRef(
		ref,
		getContext,
		async () => new El(session, getContext, await nativeRead(getContext, () => session.axNode(ref))),
	);
}

/** Hosts the persistent JavaScript runtime and native desktop session. */
export class ComputerWorkerCore {
	readonly #transport: ComputerWorkerTransport;
	readonly #createSession?: NativeDesktopSessionFactory;
	readonly #unsubscribe: () => void;
	#session?: NativeDesktopSession;
	/** In-flight lazy session creation, shared so concurrent run/capabilities requests never double-create. */
	#sessionInit?: Promise<NativeDesktopSession>;
	#runtime?: JsRuntime;
	#active: ActiveRun | null = null;
	/** `#session` as the desktop scope sees it, checking for the user's Escape on every access. */
	#guarded?: NativeDesktopSession;
	/** Settles when this worker's latest `clipboard.write` finished. */
	#clipboardWrite: Promise<void> = Promise.resolve();
	/**
	 * Per-run context, carried through AsyncLocalStorage so async work leaked from an ended run (timers, dangling
	 * promises) keeps that run's aborted context instead of borrowing the next run's signal and read-only policy.
	 */
	readonly #runContexts = new AsyncLocalStorage<ComputerRunContext>();
	#closed = false;
	/** The latest agent turn whose end was sent here; a run of that turn or earlier, arriving late, holds nothing. */
	#releasedTurn = 0;

	constructor(transport: ComputerWorkerTransport, createSession?: NativeDesktopSessionFactory) {
		this.#transport = transport;
		this.#createSession = createSession;
		this.#unsubscribe = transport.onMessage(message => this.handle(message));
		this.#transport.send({ type: "ready" });
	}

	/** Routes one supervisor command into the persistent worker state. */
	handle(message: ComputerWorkerInbound): void {
		switch (message.type) {
			case "ping":
				this.#transport.send({ type: "pong", id: message.id });
				return;
			case "run":
				void this.#run(message);
				return;
			case "capabilities":
				void this.#capabilities(message);
				return;
			case "abort":
				if (this.#active?.id === message.id) this.#active.ac.abort(new ToolAbortError());
				return;
			case "revoke-control":
				this.#active?.ac.abort(new ToolAbortError("Computer control revoked"));
				this.#session?.cancel();
				this.#transport.send({ type: "control-revoked", id: message.id });
				return;
			case "release-display":
				this.#releasedTurn = Math.max(this.#releasedTurn, message.turn);
				this.#session?.releaseDisplayAwake();
				return;
			case "resume-display":
				if (this.#active?.displayTurn !== message.from) return;
				this.#active.displayTurn = message.turn;
				this.#session?.holdDisplayUntilReleased();
				return;
			case "tool-reply":
				this.#deliverToolReply(message.id, message.reply);
				return;
			case "close":
				void this.#close();
		}
	}

	#sendError(type: "result" | "capabilities", id: string, error: RunErrorPayload, output?: ComputerRunOk): void {
		this.#transport.send(
			type === "result" && output ? { type, id, ok: false, error, output } : { type, id, ok: false, error },
		);
	}

	/** Returns the raw session; the desktop scope gets `#guarded`, which checks for the user's Escape on every access. */
	async #ensureSession(snapshot: ComputerSessionSnapshot, escape: ComputerEscapeScope): Promise<NativeDesktopSession> {
		if (this.#session) return this.#session;
		// Single-flight: share one creation promise so a run and a capabilities
		// request racing on a cold worker cannot each build (and leak) a session.
		this.#sessionInit ??= (async () => {
			try {
				// The worker must answer its readiness handshake without loading the native
				// addon; normal CLI startup and selector pings never execute desktop code.
				const createSession =
					this.#createSession ?? (await import("@oh-my-pi/pi-natives/desktop")).createDesktopSession;
				const session = await createSession({
					display: snapshot.display,
					escapeStopKey: escape.key,
					agentId: snapshot.agentId,
				});
				this.#guarded = this.#guard(session);
				this.#session = session;
				return session;
			} catch (error) {
				throw nativeError(error);
			}
		})();
		try {
			return await this.#sessionInit;
		} catch (error) {
			// A failed attempt must not pin the rejection; let the next request retry.
			this.#sessionInit = undefined;
			throw error;
		}
	}

	async #run(message: Extract<ComputerWorkerInbound, { type: "run" }>): Promise<void> {
		if (this.#closed || this.#active) {
			const error = this.#closed
				? new ToolError("Computer worker is closed")
				: new ToolError(
						"Computer worker is busy: another computer call from this session is still running. Await each call before starting the next instead of running them together (Promise.all, asyncio.gather), or group the steps in one computer.run(...)",
					);
			this.#sendError("result", message.id, errorPayload(error));
			return;
		}
		const timeoutSignal = AbortSignal.timeout(message.timeoutMs);
		const deadline = performance.now() + message.timeoutMs;
		const ac = new AbortController();
		const runAc = new AbortController();
		const signal = AbortSignal.any([timeoutSignal, ac.signal, runAc.signal]);
		const active: ActiveRun = {
			id: message.id,
			acknowledgedEscapeStops: message.escape.acknowledged,
			ac,
			signal,
			pendingTools: new Map(),
			displayTurn: message.session.displayTurn,
		};
		this.#active = active;
		// Cancel synchronously while this run owns the native session, including
		// fire-and-forget operations still pending when the script returns.
		let nativeCancelled = false;
		const onNativeCancel = (): void => {
			if (this.#active === active && this.#session) {
				this.#session.cancel();
				nativeCancelled = true;
			}
		};
		signal.addEventListener("abort", onNativeCancel, { once: true });
		const output = new RunOutput();
		const screenshots: ComputerScreenshot[] = [];
		const runContext: ComputerRunContext = {
			signal,
			readOnly: message.session.readOnly,
			snapshot: message.session,
			output,
			backgroundMoveNote: false,
			screenshots,
			confirmControl: reason =>
				this.#confirmControl(active, reason, deadline - Math.min(CONTROL_ANSWER_RESERVE_MS, message.timeoutMs / 4)),
		};
		let returnValue: unknown;
		let failure: { error: unknown } | undefined;
		let completed = false;
		try {
			throwIfAborted(signal);
			await this.#ensureSession(message.session, message.escape);
			const session = this.#guarded!;
			throwIfAborted(signal);
			// An Escape after the host's check still ends the run before the script starts.
			this.#checkEscape();
			session.setRunDeadline(deadline - performance.now());
			const { displayTurn } = active;
			if (displayTurn !== undefined && displayTurn > this.#releasedTurn) session.holdDisplayUntilReleased();
			// Under `refuse` no foreground control stands, including a grant the
			// model acquired before the user chose `refuse`.
			if (message.session.takeover === "refuse" && session.controlState().active) session.releaseControl();
			this.#runtime ??= new JsRuntime({ initialCwd: message.session.cwd, sessionId: message.session.sessionId });
			const runtime = this.#runtime;
			runtime.setCwd(message.session.cwd);
			runtime.setRunScope({
				desktop: bindRunFacade(this.#createDesktopScope(session), signal),
				assert: (condition: unknown, text?: string): void => {
					if (!condition) throw new ToolError(text ?? "Assertion failed");
				},
				wait: (msOrPredicate: number | (() => unknown), options?: WaitPredicateOptions): Promise<unknown> => {
					const predicate = typeof msOrPredicate !== "number";
					strictOptions(options, predicate ? waitPredicateKeys : [], "wait");
					const resolved = predicate
						? {
								timeout: resolvePredicateTimeout(message.timeoutMs, options?.timeout),
								interval: options?.interval,
							}
						: undefined;
					return markHandled(waitForRun(msOrPredicate, signal, resolved));
				},
			});
			const { promise: cancelRejection, reject: rejectCancel } = Promise.withResolvers<never>();
			const onCancel = (): void => {
				// The user's Escape ends the run with its own message, not as a bare abort, so the host reports it
				// even when the user's next message already lifted the stop.
				const abortError =
					signal.reason === active.escapeStop || signal.reason instanceof ToolAbortError
						? signal.reason
						: new ToolAbortError(undefined, { cause: signal.reason });
				rejectCancel(
					timeoutSignal.aborted
						? new ToolError(`Computer code execution timed out after ${message.timeoutMs}ms`)
						: abortError,
				);
				const toolAbort = timeoutSignal.aborted
					? postmortem.markExpectedCleanupError(new ToolAbortError(undefined, { cause: timeoutSignal.reason }))
					: abortError;
				for (const pending of active.pendingTools.values()) pending.reject(toolAbort);
				active.pendingTools.clear();
			};
			if (signal.aborted) onCancel();
			else signal.addEventListener("abort", onCancel, { once: true });
			try {
				returnValue = await Promise.race([
					this.#runContexts.run(runContext, () =>
						runtime.run(message.code, `computer-run-${message.id}.js`, this.#runtimeHooks(active, output), {
							runId: message.id,
							cwd: message.session.cwd,
						}),
					),
					cancelRejection,
				]);
				completed = true;
			} finally {
				signal.removeEventListener("abort", onCancel);
			}
		} catch (error) {
			failure = { error };
		} finally {
			// Successful helper completion invalidates outstanding native work but
			// preserves an explicitly acquired task grant. Errors revoke it.
			signal.removeEventListener("abort", onNativeCancel);
			if (failure === undefined && !signal.aborted) this.#session?.retire();
			else if (!nativeCancelled) this.#session?.cancel();
			runAc.abort(postmortem.markExpectedCleanupError(new ToolAbortError("Computer run ended")));
			if (this.#active?.id === message.id) this.#active = null;
		}
		const partial = (): ComputerRunOk => ({ displays: output.finish(), screenshots, returnValue: undefined });
		if (failure !== undefined) {
			this.#sendError("result", message.id, this.#withScreenState(errorPayload(failure.error)), partial());
			return;
		}
		if (!completed) return;
		let capabilities: DesktopCapabilities;
		try {
			capabilities = (await this.#ensureSession(message.session, message.escape)).capabilities;
		} catch (error) {
			this.#sendError("result", message.id, errorPayload(nativeError(error)), partial());
			return;
		}
		if (runContext.backgroundMoveNote && this.#guarded) backgroundMoveNoted.add(this.#guarded);
		this.#transport.send({
			type: "result",
			id: message.id,
			ok: true,
			payload: { displays: output.finish(), returnValue: cloneSafe(returnValue), screenshots, capabilities },
		});
	}

	/**
	 * The user's physical Escape ends the active run for good: the run is aborted and this access refused, so a
	 * script that catches the cancelled operation sends nothing more.
	 */
	#checkEscape(cause?: unknown, notice = ESCAPE_STOPPED_MESSAGE): void {
		const active = this.#active;
		if (!active || !this.#session || this.#session.escapeStops <= active.acknowledgedEscapeStops) return;
		if (active.escapeStop) throw active.escapeStop;
		// What the stopped operation reported (a key left held, the user's app not handed back) stays first.
		const stopped = new ToolError(cause === undefined ? notice : `${nativeError(cause).message}\n\n${notice}`);
		active.escapeStop = stopped;
		active.ac.abort(stopped);
		throw stopped;
	}

	/** Checks for the user's Escape before every access to the session and again when each native promise settles. */
	#guard(session: NativeDesktopSession): NativeDesktopSession {
		return new Proxy(session, {
			get: (target, property) => {
				this.#checkEscape();
				const value = Reflect.get(target, property, target);
				if (typeof value !== "function") return value;
				return (...args: unknown[]): unknown => {
					this.#checkEscape();
					const result = Reflect.apply(value, target, args);
					if (!(result instanceof Promise)) return result;
					return result.then(
						settled => {
							// The call finished and its input went out; the stop ends the run after it.
							this.#checkEscape(undefined, ESCAPE_AFTER_CALL_MESSAGE);
							return settled;
						},
						error => {
							this.#checkEscape(error);
							throw error;
						},
					);
				};
			},
		});
	}

	/**
	 * A run that fails while the macOS screen is locked or the display asleep says so after its own message, which
	 * stays first and intact. Aborts and sessions that never started are returned unchanged. The state is read
	 * without queuing, since the failure may be a native request that hangs.
	 */
	#withScreenState(payload: RunErrorPayload): RunErrorPayload {
		if (payload.isAbort || !this.#session) return payload;
		const notice = screenStateNotice(this.#session.screenState);
		if (!notice) return payload;
		const message = payload.message ? `${payload.message}\n${notice}` : notice;
		const stack =
			payload.stack && payload.message ? payload.stack.replace(payload.message, () => message) : payload.stack;
		return { ...payload, message, stack };
	}

	/**
	 * Answers a direct capabilities request without executing a script. Unlike a run, this never touches `#active`,
	 * so it resolves even while a run is in flight and always reports the session's current permission/backend state.
	 */
	async #capabilities(message: Extract<ComputerWorkerInbound, { type: "capabilities" }>): Promise<void> {
		if (this.#closed) {
			this.#sendError("capabilities", message.id, errorPayload(new ToolError("Computer worker is closed")));
			return;
		}
		try {
			const session = await this.#ensureSession(message.session, message.escape);
			this.#transport.send({ type: "capabilities", id: message.id, ok: true, capabilities: session.capabilities });
		} catch (error) {
			const payload = errorPayload(error instanceof ToolAbortError ? error : nativeError(error));
			this.#sendError("capabilities", message.id, payload);
		}
	}

	#runtimeHooks(active: ActiveRun, output: RunOutput): RuntimeHooks {
		return {
			onText: chunk => {
				throwIfAborted(active.signal);
				output.pushText(chunk);
			},
			onDisplay: display => {
				throwIfAborted(active.signal);
				output.pushDisplay(display);
			},
			callTool: (name, args) => {
				// A bridged tool acts outside the desktop session, so the user's Escape is checked here too.
				this.#checkEscape();
				throwIfAborted(active.signal);
				return this.#request(active, "computer-tc", id => ({
					type: "tool-call",
					id,
					runId: active.id,
					name,
					args,
				}));
			},
		};
	}

	/** Sends a request the host answers with a `tool-reply`; a cancelled run rejects it. */
	#request(
		active: ActiveRun,
		prefix: string,
		message: (id: string) => Extract<Parameters<ComputerWorkerTransport["send"]>[0], { runId: string }>,
	): Promise<unknown> {
		const id = `${prefix}-${active.id}-${crypto.randomUUID()}`;
		const pending = Promise.withResolvers<unknown>();
		active.pendingTools.set(id, pending);
		this.#transport.send(message(id));
		return pending.promise;
	}

	async #confirmControl(active: ActiveRun, reason: string, answerDeadline: number): Promise<ControlVerdict> {
		throwIfAborted(active.signal);
		const timeoutMs = Math.max(0, Math.floor(answerDeadline - performance.now()));
		const verdict = await this.#request(active, "computer-control", id => ({
			type: "control-request",
			id,
			runId: active.id,
			reason,
			timeoutMs,
		}));
		return verdict === "approved" || verdict === "no-ui" || verdict === "unanswered" ? verdict : "denied";
	}

	#deliverToolReply(id: string, reply: ToolReply): void {
		const pending = this.#active?.pendingTools.get(id);
		if (!pending) return;
		this.#active?.pendingTools.delete(id);
		if (reply.ok) pending.resolve(reply.value);
		else pending.reject(replyError(reply.error));
	}

	/** Every desktop facade operation starts here, so the user's Escape stops clipboard and other non-native work too. */
	#currentRunContext = (): ComputerRunContext => {
		const context = this.#runContexts.getStore();
		if (!context) throw new ToolError("no active computer run");
		this.#checkEscape();
		return context;
	};

	#createDesktopScope(session: NativeDesktopSession): object {
		const getContext = this.#currentRunContext;
		const makeWin = (window: DesktopWindow): Win => new Win(session, getContext, window);
		const el = (node: AxNode | null | undefined): El | null => (node ? new El(session, getContext, node) : null);
		const screen = (id: string, label: string): Win =>
			makeWin({ id, app: label, title: label, x: 0, y: 0, width: 0, height: 0, focused: false });
		const listWindows = async (filter: WindowFilter | undefined, signal: AbortSignal): Promise<WindowListing> => {
			const windows = await nativeCall(signal, () => session.listWindows());
			let appPids: Set<number> | undefined;
			const app = filter?.app?.toLocaleLowerCase();
			// Decide before title/id filtering, so another app cannot substitute for the named app.
			const exactApp = !!app && windows.some(window => window.app.toLocaleLowerCase() === app);
			// An app filter that names no window's app is looked up as an application id or path.
			if (
				app &&
				windows.some(window => window.pid !== undefined) &&
				!windows.some(window => matchesWindowApp(window, app))
			) {
				const applications = await nativeCall(signal, () => session.listApplications({ runningOnly: true }));
				appPids = new Set<number>();
				for (const application of applications) {
					if (
						application.pid !== undefined &&
						(application.id.toLocaleLowerCase() === app || application.path.toLocaleLowerCase() === app)
					) {
						appPids.add(application.pid);
					}
				}
			}
			const title = filter?.title?.toLocaleLowerCase();
			const matches = windows.filter(
				window =>
					!filter ||
					((filter.id === undefined || window.id === String(filter.id)) &&
						(!app ||
							(exactApp ? window.app.toLocaleLowerCase() === app : matchesWindowApp(window, app, appPids))) &&
						(!title || window.title.toLocaleLowerCase().includes(title))),
			);
			return { windows, appPids, matches };
		};
		return {
			// Direct helpers from both preludes already carry the id from a resolved handle.
			windowAccess: (id: string): WindowAccess => {
				validateString(id, "window id", { nonEmpty: true });
				if (id.toLowerCase() === "desktop" || id.startsWith("display:"))
					throw new ToolError("Expected a window id");
				return new WindowAccess(session, getContext, id);
			},
			capabilities: (): DesktopCapabilities => {
				throwIfAborted(getContext().signal);
				try {
					return session.capabilities;
				} catch (error) {
					throw nativeError(error);
				}
			},
			displays: (): Promise<DesktopDisplay[]> => nativeRead(getContext, () => session.listDisplays()),
			display: async (selector: string): Promise<object> => {
				const { signal } = getContext();
				if (typeof selector !== "string" || !selector)
					throw new ToolError("display requires an id, 'active', or 'all'");
				if (selector !== "active" && selector !== "all") {
					const displays = await nativeCall(signal, () => session.listDisplays());
					if (!displays.some(display => display.id === selector))
						throw new ToolError(`Unknown display: ${selector}`);
				}
				return { id: selector, ...screen(`display:${selector}`, "").screenHelpers() };
			},
			apps: {
				list: async (options?: ApplicationQuery): Promise<Application[]> => {
					strictOptions(options, applicationQueryKeys, "apps.list");
					return nativeRead(getContext, () => session.listApplications(options));
				},
				open: async (
					id: string,
					options?: ApplicationOpenOptions,
				): Promise<Omit<OpenedApplication, "window"> & { window: Win | null }> => {
					strictOptions(options, applicationOpenKeys, "apps.open");
					const context = getContext();
					guardRun(context, "apps.open");
					validateString(id, "apps.open(id)", { nonEmpty: true });
					// One read of each option, so the `refuse` check and the native call agree.
					const open = { ...options };
					if (open.activate === true) {
						refuseForeground(
							context,
							"apps.open with activate: true",
							"bring the application to the front",
							"Call apps.open without activate, which opens the application behind the user's.",
						);
					}
					if (open.reveal === true) {
						refuseForeground(
							context,
							"apps.open with reveal: true",
							"bring Finder to the front",
							"Open the containing folder with apps.open(folder) instead, which opens it behind the user's app.",
						);
					}
					// A relative path names an item in the session's folder, not the omp process's.
					const listed = async (value: string): Promise<boolean> =>
						(await nativeCall(context.signal, () => session.listApplications())).some(
							app => app.id === value || app.path === value,
						);
					const cwd = context.snapshot.cwd;
					const target = await sessionPath(id, cwd, listed);
					if (typeof open.app === "string") open.app = await sessionPath(open.app, cwd, listed);
					const { window: shown, ...application } = await nativeCall(context.signal, () =>
						session.openApplication(target, open),
					);
					if (application.inFrontOf !== undefined) {
						const names = await appNames(session, context.signal);
						const [app, user] = [
							application.name,
							names.get(application.inFrontOf) ?? `pid ${application.inFrontOf}`,
						].map(name => sanitizeText(name).replace(/[\t\n]/g, " "));
						context.output.push({ type: "text", text: prompt.render(openInFrontNote, { app, user }).trim() });
					}
					return { ...application, window: shown ? makeWin(shown) : null };
				},
			},
			control: {
				acquire: async (
					options: ControlAcquireOptions,
				): Promise<{ active: boolean; reason?: Exclude<ControlVerdict, "approved"> }> => {
					const context = getContext();
					guardRun(context, "control.acquire");
					refuseForeground(
						context,
						"control.acquire",
						"hand the agent foreground control of the desktop",
						"Window input needs no control; it runs in the background.",
					);
					strictObject(options, controlAcquireKeys, "control.acquire");
					if (typeof options.reason !== "string" || !options.reason.trim())
						throw new ToolError("control.acquire requires a non-empty reason");
					if (session.controlState().active) return { active: true };
					const verdict = await context.confirmControl(options.reason);
					throwIfAborted(context.signal);
					if (verdict !== "approved") return { active: false, reason: verdict };
					return await nativeCall(context.signal, () => session.acquireControl());
				},
				release: async (): Promise<void> => {
					const context = getContext();
					guardRun(context, "control.release");
					await nativeCall(context.signal, () => session.releaseControl());
				},
				state: async (): Promise<{ active: boolean }> => {
					throwIfAborted(getContext().signal);
					return session.controlState();
				},
			},
			windows: async (filter?: Omit<WindowFilter, "wait">): Promise<DesktopWindow[]> => {
				strictOptions(filter, windowListFilterKeys, "windows");
				const { matches } = await listWindows(filter, getContext().signal);
				return matches.slice(0, MAX_LISTED_WINDOWS);
			},
			window: async (selector: string | number | WindowFilter): Promise<Win> => {
				if (typeof selector === "object") strictOptions(selector, windowFilterKeys, "window");
				const { signal } = getContext();
				const id = typeof selector === "string" || typeof selector === "number" ? String(selector) : undefined;
				const wait = typeof selector === "object" && selector !== null ? windowWait(selector.wait) : 0;
				// Monotonic, like the run deadline: a wall-clock step must not end or stretch the wait.
				const deadline = performance.now() + wait;
				let listed: WindowListing;
				for (;;) {
					listed = await listWindows(id === undefined ? (selector as WindowFilter) : { id }, signal);
					// The last interval sleeps only what is left, so the final listing lands at the deadline.
					const remaining = deadline - performance.now();
					if (listed.matches.length > 0 || remaining <= 0) break;
					await waitForRun(Math.min(WINDOW_WAIT_INTERVAL_MS, remaining), signal);
				}
				const { windows, matches, appPids } = listed;
				// Untyped scripts may pass nothing or `null`, which the filter accepts as no filter: a desktop with one
				// window returns it, and otherwise the error names the missing selector.
				const unfiltered =
					selector == null
						? "computer.window() without an id or { app, title } filter matches every open window"
						: "";
				if (matches.length === 0) {
					const app = typeof selector === "object" ? selector?.app : undefined;
					const route = session.capabilities.backend === "quartz" ? "shows-window" : "launches";
					const lead = unfiltered
						? `${unfiltered}, and none is open`
						: `no window matches ${JSON.stringify(selector)}`;
					throw new ToolError(`${lead}\n${describeWindowMiss(windows, app, route, appPids)}`);
				}
				if (matches.length > 1) {
					const candidates = matches
						.slice(0, MAX_LISTED_WINDOWS)
						.map(window => `${window.id} ${window.app} ${JSON.stringify(window.title)}`)
						.join("\n");
					const omitted = matches.length - MAX_LISTED_WINDOWS;
					const more = omitted > 0 ? `\n… ${omitted} more` : "";
					const lead = unfiltered
						? `${unfiltered}; pass a window id or filter to pick one`
						: `multiple windows match ${JSON.stringify(selector)}`;
					throw new ToolError(`${lead}:\n${candidates}${more}`);
				}
				return makeWin(matches[0]!);
			},
			focusedWindow: async (): Promise<Win | null> => {
				const window = (await nativeRead(getContext, () => session.listWindows())).find(entry => entry.focused);
				return window ? makeWin(window) : null;
			},
			...screen("desktop", "desktop").screenHelpers(),
			elementAt: async (x: number, y: number): Promise<El | null> =>
				el(await nativeRead(getContext, () => session.axElementAt("desktop", x, y))),
			focusedElement: async (): Promise<El | null> => el(await nativeRead(getContext, () => session.axFocused())),
			ref: (ref: string): ElRef => elementRef(session, getContext, ref),
			clipboard: {
				read: async (): Promise<string> => {
					const { signal } = getContext();
					throwIfAborted(signal);
					// Clipboard access is part of the native desktop surface and remains
					// outside the worker's readiness-only import graph.
					const { readTextFromClipboard } = await import("../../utils/clipboard");
					const text = await readTextFromClipboard();
					throwIfAborted(signal);
					return text;
				},
				write: async (text: string): Promise<void> => {
					const context = getContext();
					guardRun(context, "clipboard.write");
					validateString(text, "clipboard.write(text)");
					// Kept off the worker's readiness-only import graph, like `read`.
					const { copyToClipboard } = await import("../../utils/clipboard");
					// `copyToClipboard` queues behind the previous write; wait out this worker's own writes
					// first, so the Escape check below is the last step before this one starts.
					const previous = this.#clipboardWrite;
					const { promise, resolve } = Promise.withResolvers<void>();
					this.#clipboardWrite = promise;
					try {
						await previous;
						guardRun(getContext(), "clipboard.write");
						await copyToClipboard(text);
					} finally {
						resolve();
					}
					throwIfAborted(context.signal);
				},
			},
		};
	}

	async #close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.#active?.ac.abort(new ToolAbortError());
		try {
			await this.#session?.close();
		} catch {
			// Closing is best-effort; the worker is exiting and has no request to report this against.
		} finally {
			this.#session = undefined;
			this.#guarded = undefined;
			this.#sessionInit = undefined;
			this.#unsubscribe();
			this.#transport.send({ type: "closed" });
			this.#transport.close();
		}
	}
}
