import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { inspect } from "node:util";
import { createContext, runInContext } from "node:vm";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition, HostEvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import * as actJudge from "@oh-my-pi/pi-coding-agent/tools/act/decide";
import { computerApproval, createComputerPrelude } from "@oh-my-pi/pi-coding-agent/tools/computer";
import { isReadOnlyComputerCall, renderComputerCall } from "@oh-my-pi/pi-coding-agent/tools/computer/call";
import {
	type ComputerSessionSnapshot,
	type ComputerWorkerInbound,
	type ComputerWorkerOutbound,
	type ComputerWorkerTransport,
	COVERED_CAPTURE_NOTICE,
	COVERED_TREE_NOTICE,
	ESCAPE_AFTER_CALL_MESSAGE,
	ESCAPE_REFUSED_MESSAGE,
	ESCAPE_STOPPED_MESSAGE,
	screenLockedCaptureNotice,
	screenStateNotice,
} from "@oh-my-pi/pi-coding-agent/tools/computer/protocol";
import {
	beginComputerTurnForOwner,
	type ComputerController,
	type ComputerEscapeStops,
	ComputerSupervisor,
	type ComputerWorkerHandle,
	endComputerTurnForOwner,
	registerComputerController,
	resumeComputerUseForOwner,
} from "@oh-my-pi/pi-coding-agent/tools/computer/supervisor";
import { ComputerWorkerCore, type NativeDesktopSession } from "@oh-my-pi/pi-coding-agent/tools/computer/worker";
import {
	cfgAgentCursorStyle,
	cfgComputerAgentCursor,
	cfgComputerEnabled,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import * as clipboard from "@oh-my-pi/pi-coding-agent/utils/clipboard";
import { DesktopKeyboardReturn } from "@oh-my-pi/pi-natives";
import type {
	Application,
	ApplicationOpenOptions,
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
	DesktopPoint,
	DesktopScreenState,
	DesktopTypeResult,
	DesktopWindow,
	HoldOptions as NativeHoldOptions,
	PointerOptions,
} from "@oh-my-pi/pi-natives";
import { consumeWorkerInbox, installWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";

type Outbound<K extends ComputerWorkerOutbound["type"]> = Extract<ComputerWorkerOutbound, { type: K }>;
type RunResult = Outbound<"result">;
type Takeover = ComputerSessionSnapshot["takeover"];
type Step = [method: string, ...args: unknown[]];

/** A facade call chain from `[method, ...args]` steps. */
const chain = (...steps: Step[]) => steps.map(([method, ...args]) => ({ method, args }));
/** A `computer` call action from `[method, ...args]` steps. */
const call = (...steps: Step[]) => ({ action: "call", chain: chain(...steps) });

/** Method name of the last step in a facade call chain, or "" when the chain is malformed. */
function terminalMethod(steps: unknown): string {
	if (!Array.isArray(steps) || steps.length === 0) return "";
	const terminal: unknown = steps[steps.length - 1];
	if (terminal === null || typeof terminal !== "object" || !("method" in terminal)) return "";
	return typeof terminal.method === "string" ? terminal.method : "";
}

const capabilities: DesktopCapabilities = {
	backend: "fake",
	displayServer: "memory",
	capture: true,
	input: true,
	ax: true,
	backgroundWindowInput: true,
	takeover: true,
	globalEscape: true,
	capturePermission: "granted",
	inputPermission: "granted",
	axPermission: "granted",
	displayCount: 1,
	applications: true,
	menus: true,
	heldInput: true,
	spaces: true,
	screenLocked: false,
	displayAsleep: false,
	secureInput: false,
};

const display: DesktopDisplay = {
	id: "display-1",
	name: "Primary",
	x: 0,
	y: 0,
	width: 64,
	height: 32,
	scale: 1,
	pixelX: 0,
	pixelY: 0,
	pixelWidth: 64,
	pixelHeight: 32,
	isPrimary: true,
};

const windowFixture: DesktopWindow = {
	id: "42",
	title: "Editor",
	app: "Code",
	pid: 123,
	x: 4,
	y: 5,
	width: 40,
	height: 20,
	focused: true,
};

const axNode: AxNode = {
	ref: "e1",
	role: "button",
	nativeRole: "button",
	title: "Save",
	enabled: true,
	focused: false,
	childCount: 0,
	x: 7,
	y: 8,
	width: 9,
	height: 10,
};

const PNG_BLOCK = { type: "image", data: "iVBORw==", mimeType: "image/png", detail: "original" } as const;

/** Add the optional metadata operation without supplying any observation or control grant. */
function withCanvasBasis<T extends FakeNativeSession>(native: T) {
	let next = 0;
	const canvasBasis = vi.fn<NonNullable<NativeDesktopSession["canvasBasis"]>>(async () => ({
		basisId: `geometry-${++next}`,
		width: 40,
		height: 20,
	}));
	return Object.assign(native, { canvasBasis });
}

/** Escape-stop counts for supervisor tests that exercise no Escape stop, so they never read the native addon. */
const NO_ESCAPE_STOPS: ComputerEscapeStops = { read: () => 0, forget: () => {} };

class FakeNativeSession implements NativeDesktopSession {
	features = {
		canvas: false,
		overlay: false,
		rawWindowFeed: false,
		rawDisplayFeed: false,
		gestures: false,
		axDelta: false,
		richPaste: false,
		pasteFormats: ["text"],
		viewer: false,
		systemAudio: false,
		agentCursor: false,
	};
	async featureCapabilities() {
		return this.features;
	}
	readonly unavailable = (): never => {
		throw new Error("Unexpected native feature invocation");
	};
	captureScoped: NativeDesktopSession["captureScoped"] = async target => ({
		...(await this.capture(target)),
		observationId: "f1",
		windowIsolated: true,
		observationOwner: {
			windowId: windowFixture.id,
			pid: windowFixture.pid!,
			app: windowFixture.app,
			title: windowFixture.title,
		},
	});
	openFrameFeed: NativeDesktopSession["openFrameFeed"] = this.unavailable;
	axSnapshotDelta: NativeDesktopSession["axSnapshotDelta"] = this.unavailable;
	gesture: NativeDesktopSession["gesture"] = this.unavailable;
	paste: NativeDesktopSession["paste"] = this.unavailable;
	canvasScene: NativeDesktopSession["canvasScene"] = this.unavailable;
	presentCanvas: NativeDesktopSession["presentCanvas"] = this.unavailable;
	dismissCanvas: NativeDesktopSession["dismissCanvas"] = this.unavailable;
	bindViewer: NativeDesktopSession["bindViewer"] = this.unavailable;
	captureViewer: NativeDesktopSession["captureViewer"] = this.unavailable;
	revokeViewer: NativeDesktopSession["revokeViewer"] = this.unavailable;
	systemAudioBackend: NativeDesktopSession["systemAudioBackend"] = this.unavailable;
	systemAudioRecord: NativeDesktopSession["systemAudioRecord"] = this.unavailable;
	systemAudioStop: NativeDesktopSession["systemAudioStop"] = this.unavailable;
	/** Lock and sleep state reported by captures, capabilities and screenState, as the native session reads it live. */
	screenLocked = false;
	displayAsleep = false;
	/** Nothing of the captured window showed on screen. */
	covered = false;
	/** The app holding macOS secure input, reported by capabilities; unset while it is off. */
	secureInputApp: string | undefined;
	/** Overrides the reported backend, e.g. "quartz" for macOS. */
	backend: string | undefined;
	get capabilities(): DesktopCapabilities {
		return {
			...capabilities,
			...this.screenState,
			...(this.backend ? { backend: this.backend } : {}),
			secureInput: this.secureInputApp !== undefined,
			secureInputApp: this.secureInputApp,
		};
	}
	get screenState(): DesktopScreenState {
		return { screenLocked: this.screenLocked, displayAsleep: this.displayAsleep };
	}
	escapeStops = 0;
	clickCount = 0;
	closeCount = 0;
	cancelCount = 0;
	retireCount = 0;
	controlActive = false;
	acquireCount = 0;
	readonly operations: string[] = [];
	readonly takeovers: (boolean | undefined)[] = [];
	sourceWidth = 64;
	sourceHeight = 32;
	/** Display-hold calls in order: `turn` for holdDisplayUntilReleased, `release` for releaseDisplayAwake. */
	readonly displayHolds: string[] = [];
	/** The selection a text drag makes, or `null` for a posted drag. */
	dragSelection: AxTextSelection | null = null;
	readonly selections: string[] = [];

	async listDisplays(): Promise<DesktopDisplay[]> {
		return [display];
	}
	async listWindows(): Promise<DesktopWindow[]> {
		return [windowFixture];
	}
	async capture(target: string): Promise<DesktopCapture> {
		return {
			data: Uint8Array.of(137, 80, 78, 71),
			width: 64,
			height: 32,
			coordinateWidth: 64,
			coordinateHeight: 32,
			acquiredMs: 1,
			timestampKind: "read",
			sourceWidth: this.sourceWidth,
			sourceHeight: this.sourceHeight,
			target,
			displays: [display],
			backend: "fake",
			screenLocked: this.screenLocked,
			covered: this.covered,
		};
	}
	async captureRegion(_target: string, _region: CaptureRegion): Promise<DesktopCapture> {
		throw new Error("Unexpected region capture");
	}
	cancel(): void {
		this.cancelCount += 1;
		this.controlActive = false;
	}
	retire(): void {
		this.retireCount += 1;
	}
	holdDisplayUntilReleased(): void {
		this.displayHolds.push("turn");
	}
	releaseDisplayAwake(): void {
		this.displayHolds.push("release");
	}
	setRunDeadline(): void {}
	async listApplications() {
		return [{ id: "test.editor", name: "Editor", path: "/Applications/Editor.app", running: true, pid: 123 }];
	}
	async openApplication(id: string, _options?: ApplicationOpenOptions) {
		this.operations.push(`open:${id}`);
		return { ...(await this.listApplications())[0]!, window: windowFixture };
	}
	async menuItems(_target: string, path: string[] = []) {
		return [{ title: "Save", path: [...path, "Save"], enabled: true, checked: false, hasSubmenu: false }];
	}
	async menuSelect(target: string, path: string[]) {
		this.operations.push(`menu:${target}:${path.join("/")}`);
	}
	async observe(target: string) {
		return {
			capture: await this.capture(target),
			accessibility: { text: "- button [ref=e1]", nodeCount: 1, truncated: false, covered: this.covered },
		};
	}
	async holdKeys(target: string, keys: string[], options: NativeHoldOptions) {
		this.operations.push(`holdKeys:${target}:${keys.join("+")}:${options.duration}`);
	}
	async holdMouse(target: string, x: number, y: number, options: NativeHoldOptions) {
		this.operations.push(`holdMouse:${target}:${x},${y}:${options.duration}`);
	}
	async acquireControl() {
		this.acquireCount += 1;
		this.controlActive = true;
		return { active: true };
	}
	releaseControl(): void {
		this.controlActive = false;
	}
	controlState() {
		return { active: this.controlActive };
	}
	async bringToCurrentSpace(target: string) {
		this.operations.push(`space:${target}`);
	}
	async click(
		_target: string,
		_x: number,
		_y: number,
		opts?: PointerOptions | null,
	): Promise<DesktopFocusReturn | null | void> {
		this.clickCount += 1;
		this.takeovers.push(opts?.takeover);
	}
	async moveMouse(_target: string, _x: number, _y: number, opts?: PointerOptions | null): Promise<void> {
		this.takeovers.push(opts?.takeover);
	}
	/** What a posted drag notes about its outcome. */
	dragNote: string | null = null;
	async drag(
		_target: string,
		_points: DesktopPoint[],
		_opts?: PointerOptions | null,
	): Promise<DesktopDragResult | null | void> {
		if (this.dragSelection) return { selection: this.dragSelection };
		return this.dragNote ? { note: this.dragNote } : null;
	}
	async scroll(
		_target: string,
		_x: number,
		_y: number,
		_dx: number,
		_dy: number,
		_opts?: PointerOptions | null,
	): Promise<void> {}
	async typeText(_target: string, _text: string, _opts?: PointerOptions | null): Promise<DesktopTypeResult | void> {}
	async keyChord(_target: string, _keys: string[], _opts?: PointerOptions | null): Promise<void> {}
	async raiseWindow(_windowId: string): Promise<void> {}
	async axSnapshot(_target: string, _opts?: AxSnapshotOptions | null): Promise<{ text: string; covered?: boolean }> {
		return { text: "- button [ref=e1]", covered: this.covered };
	}
	axFind: NativeDesktopSession["axFind"] = async (_target: string, _query: AxQuery) => ({
		nodes: [axNode],
		complete: true,
		visited: 1,
		truncated: false,
		unread: 0,
	});
	async axElementAt(): Promise<AxNode | null> {
		return axNode;
	}
	async axFocused(): Promise<AxNode | null> {
		return axNode;
	}
	async axNode(_ref: string): Promise<AxNode> {
		return axNode;
	}
	async axAttributes(): Promise<Array<[string, string]>> {
		return [];
	}
	async axChildren(): Promise<AxNode[]> {
		return [];
	}
	async axParent(): Promise<AxNode | null> {
		return null;
	}
	async axPerform(_ref: string, _action: string): Promise<void> {}
	async axSetValue(_ref: string, _value: string): Promise<void> {}
	async axSelectText(_ref: string, text: string, _opts?: AxSelectTextOptions | null): Promise<AxTextSelection> {
		this.selections.push(text);
		return { start: 0, length: text.length, text, focused: true };
	}
	async axFocus(_ref: string): Promise<void> {}
	async axClick(_ref: string, _opts?: PointerOptions | null): Promise<void> {}
	async axType(_ref: string, _text: string, _opts?: PointerOptions | null): Promise<DesktopTypeResult | void> {}
	async axKeyChord(_ref: string, _keys: string[], _opts?: PointerOptions | null): Promise<void> {}
	async close(): Promise<void> {
		this.closeCount += 1;
		this.controlActive = false;
	}
}

/** The user presses physical Escape during the next click, as the native takeover monitor reports it. */
class EscapeNativeSession extends FakeNativeSession {
	escapeOnClick = false;
	capabilityReads = 0;
	/** What the stopped click rejects with, as native reports a cancelled operation. */
	escapeError = "Cancelled: desktop operation cancelled; input may be partial; inspect before retrying";
	/** Runs as the Escape lands, before the click rejects. */
	onEscape?: () => void;

	override get capabilities(): DesktopCapabilities {
		this.capabilityReads += 1;
		return super.capabilities;
	}
	override async axSetValue(ref: string, value: string): Promise<void> {
		this.operations.push(`setValue:${ref}:${value}`);
	}
	override async click(target: string, x: number, y: number, opts?: PointerOptions | null): Promise<void> {
		if (!this.escapeOnClick) {
			await super.click(target, x, y, opts);
			return;
		}
		this.escapeOnClick = false;
		this.escapeStops += 1;
		this.onEscape?.();
		throw new Error(this.escapeError);
	}
}

/** A backend with independent full frames and native-detail crops, not a facade response stub. */
class ZoomNativeSession extends FakeNativeSession {
	readonly fullFrames = new Map<string, DesktopCapture>();
	readonly fullCaptureCounts = new Map<string, number>();
	readonly clicks: Array<{ target: string; x: number; y: number }> = [];

	override async capture(target: string): Promise<DesktopCapture> {
		const frame = await super.capture(target);
		this.fullFrames.set(target, frame);
		this.fullCaptureCounts.set(target, (this.fullCaptureCounts.get(target) ?? 0) + 1);
		return frame;
	}
	override async captureRegion(target: string, region: CaptureRegion): Promise<DesktopCapture> {
		const frame = this.fullFrames.get(target);
		if (!frame) throw new Error(`InvalidCoordinateFrame: screenshot ${target} first`);
		return { ...frame, width: 128, height: 64, sourceWidth: 128, sourceHeight: 64, region };
	}
	override async click(target: string, x: number, y: number): Promise<void> {
		const frame = this.fullFrames.get(target);
		if (!frame || x < 0 || y < 0 || x >= frame.width || y >= frame.height) {
			throw new Error("InvalidCoordinateFrame: click outside the full screenshot");
		}
		this.clicks.push({ target, x, y });
	}
}

class MemoryTransport implements ComputerWorkerTransport {
	readonly outbound: ComputerWorkerOutbound[] = [];
	#handler?: (message: ComputerWorkerInbound) => void;
	readonly listeners = new Set<(message: ComputerWorkerOutbound) => void>();
	#waiters = new Set<{
		predicate: (message: ComputerWorkerOutbound) => boolean;
		resolve: (message: ComputerWorkerOutbound) => void;
	}>();

	send(message: ComputerWorkerOutbound): void {
		this.outbound.push(message);
		for (const listener of this.listeners) listener(message);
		for (const waiter of this.#waiters) {
			if (!waiter.predicate(message)) continue;
			this.#waiters.delete(waiter);
			waiter.resolve(message);
		}
	}
	onMessage(handler: (message: ComputerWorkerInbound) => void): () => void {
		this.#handler = handler;
		return () => {
			if (this.#handler === handler) this.#handler = undefined;
		};
	}
	close(): void {}
	inbound(message: ComputerWorkerInbound): void {
		this.#handler?.(message);
	}
	/** The first message of `type` matching `match`, already sent or still to come. */
	next<K extends ComputerWorkerOutbound["type"]>(
		type: K,
		match: (message: Outbound<K>) => boolean = () => true,
	): Promise<Outbound<K>> {
		const predicate = (message: ComputerWorkerOutbound): message is Outbound<K> =>
			message.type === type && match(message as Outbound<K>);
		const existing = this.outbound.find(predicate);
		if (existing) return Promise.resolve(existing);
		const pending = Promise.withResolvers<Outbound<K>>();
		this.#waiters.add({ predicate, resolve: message => pending.resolve(message as Outbound<K>) });
		return pending.promise;
	}
}

/** No Escape stop acknowledged, under a key no other test shares. */
const escapeScope = () => ({ key: `computer-test-${crypto.randomUUID()}`, acknowledged: 0 });

const snapshot = (
	readOnly = false,
	displayTurn?: number,
	takeover: Takeover = "fallback",
): ComputerSessionSnapshot => ({
	cwd: import.meta.dir,
	sessionId: crypto.randomUUID(),
	captureMaxWidth: 1280,
	captureMaxHeight: 896,
	display: "active",
	agentCursor: true,
	readOnly,
	displayTurn,
	takeover,
});

interface RunOptions {
	id?: string;
	readOnly?: boolean;
	timeoutMs?: number;
	displayTurn?: number;
	takeover?: Takeover;
	/** The whole run snapshot, replacing `readOnly`, `displayTurn` and `takeover`. */
	session?: ComputerSessionSnapshot;
}

function startRun(transport: MemoryTransport, code: string, options: RunOptions = {}): Promise<RunResult> {
	const { id = crypto.randomUUID(), readOnly, timeoutMs = 2_000, displayTurn, takeover } = options;
	const session = options.session ?? snapshot(readOnly, displayTurn, takeover);
	transport.inbound({ type: "run", id, code, timeoutMs, session, escape: escapeScope() });
	return transport.next("result", message => message.id === id);
}

function payloadOf(result: RunResult) {
	if (!result.ok) throw new Error(`run failed: ${result.error.message}`);
	return result.payload;
}

function errorOf(result: RunResult) {
	if (result.ok) throw new Error(`run succeeded with ${inspect(result.payload.returnValue)}`);
	return result.error;
}

const textsOf = (result: RunResult) =>
	payloadOf(result).displays.flatMap(block => (block.type === "text" ? [block.text] : []));

/** A worker over `native` and helpers running code on it, so state it keeps across runs carries over. */
function worker(native: NativeDesktopSession = new FakeNativeSession()) {
	const transport = new MemoryTransport();
	new ComputerWorkerCore(transport, () => native);
	const run = (code: string, options?: RunOptions) => startRun(transport, code, options);
	return {
		transport,
		run,
		value: async (code: string, options?: RunOptions) => payloadOf(await run(code, options)).returnValue,
		error: async (code: string, options?: RunOptions) => errorOf(await run(code, options)),
		texts: async (code: string, options?: RunOptions) => textsOf(await run(code, options)),
	};
}

/** Runs to close after the current test, newest first. */
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	while (cleanups.length > 0) await cleanups.pop()!();
});

afterAll(async () => {
	await disposeAllKernelSessions();
});

function toolSession(settings: Record<string, unknown> = {}): ToolSession {
	return {
		cwd: import.meta.dir,
		hasUI: false,
		tuiTranscript: true, // local test host; only explicitly supplied confirmation contexts have a UI
		settings: Settings.isolated({ "computer.enabled": true, ...settings }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
}

/** A controller whose runs return nothing, for tests of the host facade alone. */
const IDLE_CONTROLLER: ComputerController = {
	async run() {
		return { displays: [], returnValue: undefined, screenshots: [] };
	},
	async capabilities() {
		return undefined;
	},
	async reset() {},
	async close() {},
};

const idlePrelude = (session = toolSession()) => createComputerPrelude(session, () => IDLE_CONTROLLER);

/** Exercise the shipped host approval/call rendering and worker, with only native OS work substituted. */
function workerPrelude(session: ToolSession, native: NativeDesktopSession): HostEvalPreludeDefinition {
	const transport = new MemoryTransport();
	new ComputerWorkerCore(transport, () => native);
	const closeWorker = async () => {
		transport.inbound({ type: "close" });
		await transport.next("closed");
	};
	cleanups.push(closeWorker);
	return createComputerPrelude(session, () => ({
		async run(code, timeoutMs, runSnapshot) {
			const result = await startRun(transport, code, { timeoutMs, session: runSnapshot });
			if (!result.ok) throw new Error(result.error.message);
			return result.payload;
		},
		async capabilities() {
			return native.capabilities;
		},
		reset: closeWorker,
		close: closeWorker,
	}));
}

interface RealmHooks {
	log?: (text: string) => void;
	onResult?: (result: AgentToolResult<unknown>) => void;
}

/** Evaluates code in a JavaScript realm holding the `computer` facade of `prelude`. */
function jsRealm(prelude: HostEvalPreludeDefinition, session: ToolSession, hooks: RealmHooks = {}) {
	const context = { session, toolCallId: crypto.randomUUID() };
	const realm = createContext({
		__omp_log__: (_level: string, text: string) => hooks.log?.(text),
		// Production eval runs in a Worker: parameters cross postMessage as host-realm plain data.
		__omp_prelude__: async (_name: string, parameters: unknown) => {
			const result = await prelude.invoke(structuredClone(parameters), context);
			hooks.onResult?.(result);
			const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
			return { text, details: result.details };
		},
	});
	runInContext(prelude.javascript, realm);
	return (code: string) => runInContext(code, realm);
}

/** The JavaScript `computer` facade over a real worker on `native`. */
const jsWorker = (native: NativeDesktopSession, hooks?: RealmHooks) => {
	const session = toolSession();
	return jsRealm(workerPrelude(session, native), session, hooks);
};

/** Runs Python cells in a real kernel whose session offers the prelude `define` builds. */
function python(define: (session: ToolSession) => EvalPreludeDefinition) {
	let definitions: readonly EvalPreludeDefinition[] = [];
	const session: ToolSession = { ...toolSession(), getEvalPreludes: () => definitions };
	definitions = [define(session)];
	return (code: string | string[]) =>
		executePython(Array.isArray(code) ? code.join("\n") : code, {
			cwd: process.cwd(),
			sessionId: `computer-py-${crypto.randomUUID()}`,
			toolSession: session,
			kernelMode: "per-call",
		});
}

const pyWorker = (native: NativeDesktopSession) => python(session => workerPrelude(session, native));

function liveWorker(native: NativeDesktopSession): ComputerWorkerHandle {
	const transport = new MemoryTransport();
	new ComputerWorkerCore(transport, () => native);
	return {
		send: message => transport.inbound(message),
		onMessage: handler => {
			transport.listeners.add(handler);
			queueMicrotask(() => handler({ type: "ready" }));
			return () => {
				transport.listeners.delete(handler);
			};
		},
		onError: () => () => {},
		terminate: async () => {
			transport.inbound({ type: "close" });
		},
	};
}

/** A scripted worker: answers runs with `reply` (or "fresh"), capabilities while `respond`, and every close. */
class SupervisorWorker implements ComputerWorkerHandle {
	readonly #respond: boolean;
	readonly #onSend?: (message: ComputerWorkerInbound) => void;
	readonly #reply?: (id: string) => RunResult;
	#messageHandlers = new Set<(message: ComputerWorkerOutbound) => void>();
	terminated = false;

	constructor(respond: boolean, onSend?: (message: ComputerWorkerInbound) => void, reply?: (id: string) => RunResult) {
		this.#respond = respond;
		this.#onSend = onSend;
		this.#reply = reply;
	}
	send(message: ComputerWorkerInbound): void {
		if (message.type === "run" && (this.#respond || this.#reply)) {
			const result: RunResult = this.#reply?.(message.id) ?? {
				type: "result",
				id: message.id,
				ok: true,
				payload: { displays: [], returnValue: "fresh", screenshots: [], capabilities },
			};
			queueMicrotask(() => this.#emit(result));
		} else if (message.type === "capabilities" && this.#respond) {
			queueMicrotask(() => this.#emit({ type: "capabilities", id: message.id, ok: true, capabilities }));
		} else if (message.type === "close") {
			queueMicrotask(() => this.#emit({ type: "closed" }));
		}
		this.#onSend?.(message);
	}
	onMessage(handler: (message: ComputerWorkerOutbound) => void): () => void {
		this.#messageHandlers.add(handler);
		queueMicrotask(() => this.#emit({ type: "ready" }));
		return () => this.#messageHandlers.delete(handler);
	}
	onError(): () => void {
		return () => {};
	}
	async terminate(): Promise<void> {
		this.terminated = true;
	}
	#emit(message: ComputerWorkerOutbound): void {
		if (this.terminated) return;
		for (const handler of this.#messageHandlers) handler(message);
	}
}

const FAST = { startMs: 200, closeMs: 200 };

/** A supervisor closed after the test. */
function supervisor(
	createWorker: () => ComputerWorkerHandle,
	options: { session?: ToolSession; timeouts?: typeof FAST; escape?: ComputerEscapeStops } = {},
): ComputerSupervisor {
	const { session = toolSession(), timeouts, escape = NO_ESCAPE_STOPS } = options;
	const created = new ComputerSupervisor(session, createWorker, timeouts, undefined, escape);
	cleanups.push(() => created.close());
	return created;
}

/** Escape stops counted by the test. */
function stopCounter() {
	const counter = { stops: 0, read: () => counter.stops, forget: () => {} };
	return counter;
}

describe("computer prelude", () => {
	it("returns the failure name and message in direct computer tool content after partial output", async () => {
		const session = toolSession();
		const host = supervisor(() => liveWorker(new FakeNativeSession()), { session });
		const result = await createComputerPrelude(session, () => host).invoke(
			{
				action: "run",
				code: `console.log("MARK"); await desktop.screenshot(); const error = new Error("the user changed the target"); error.name = "UserIntervened"; throw error;`,
			},
			{ session, toolCallId: "direct-failure" },
		);
		expect(result.isError).toBe(true);
		expect(result.content).toContainEqual({ type: "text", text: expect.stringContaining("MARK") });
		expect(result.content).toContainEqual(expect.objectContaining({ type: "image" }));
		expect(result.content).toContainEqual({ type: "text", text: "UserIntervened: the user changed the target" });
	});

	it("updates the open cursor through visibility changes and forwards Main's palette reset", async () => {
		let agent: string | null = "CursorScout";
		const session = { ...toolSession(), getAgentId: () => agent };
		const setAgentCursorAppearance = vi.fn();
		const host = supervisor(() => liveWorker(Object.assign(new FakeNativeSession(), { setAgentCursorAppearance })), {
			session,
		});
		const tool = createComputerPrelude(session, () => host);
		const call = (params: Record<string, unknown>) => tool.invoke(params, { session, toolCallId: "cursor" });
		const run = { action: "run", code: "1" };
		await call(run);
		cfgAgentCursorStyle.override(session.settings, "umbra");
		await call({ ...run, read_only: true });
		await call({ action: "capabilities" });
		await call(run);
		agent = null;
		await call(run);
		// Hiding the next session's cursor must not freeze the current one.
		cfgComputerAgentCursor.override(session.settings, false);
		cfgAgentCursorStyle.override(session.settings, "raster");
		await call(run);
		expect(setAgentCursorAppearance).toHaveBeenCalledTimes(4);
		await call({ action: "close" });
		await call({ action: "capabilities" });
		cfgComputerAgentCursor.override(session.settings, true);
		await call(run);
		const palette = setAgentCursorAppearance.mock.calls[0]?.[1];
		expect(palette).toBeGreaterThan(0);
		// Main's turn names Pass, palette 0, rather than leaving the subagent's colors in place.
		expect(setAgentCursorAppearance.mock.calls).toEqual([
			[false, palette],
			[true, palette],
			[true, 0],
			[false, 0],
		]);
	});

	it("keeps partial failure evidence through JavaScript and Python Eval", async () => {
		let definitions: readonly EvalPreludeDefinition[] = [];
		const session: ToolSession = { ...toolSession(), getEvalPreludes: () => definitions };
		const host = supervisor(() => liveWorker(new FakeNativeSession()), { session });
		definitions = [createComputerPrelude(session, () => host)];
		const code = `computer.run("console.log('MARK'); await desktop.screenshot(); throw new TypeError('stop after act')")`;
		const statuses: unknown[] = [];
		const js = await executeJs(`await ${code};`, {
			session,
			sessionId: crypto.randomUUID(),
			cwd: process.cwd(),
			onStatus: event => {
				statuses.push(event);
			},
		});
		const py = await executePython(`await ${code}`, {
			toolSession: session,
			sessionId: crypto.randomUUID(),
			cwd: process.cwd(),
			kernelMode: "per-call",
		});
		// The partial output is logged without the failure line the direct result appends; only the thrown error shows it.
		for (const [result, error] of [
			[js, "TypeError: stop after act"],
			[py, "RuntimeError: stop after act"],
		] as const) {
			expect(result.exitCode).not.toBe(0);
			expect(result.output).toContain("MARK");
			expect(result.output.split(error)).toHaveLength(2);
			expect(result.displayOutputs).toContainEqual(expect.objectContaining({ type: "image" }));
		}
		expect(py.output).not.toContain("TypeError: stop after act");
		expect(statuses).toContainEqual(expect.objectContaining({ op: "computer", error: "stop after act" }));
	});

	it("validates action shapes and maps explicitly read-only runs to read approval", async () => {
		const prelude = idlePrelude();
		const context = { session: toolSession(), toolCallId: "computer-validation" };
		const invalid = "computer received invalid arguments";
		const oneOf = "Action 'run' requires exactly one of 'code' or 'fn'.";
		for (const [parameters, message] of [
			[{}, invalid],
			[{ action: "run", code: "1", unexpected: true }, invalid],
			[{ action: "capabilities", code: "1" }, invalid],
			[{ action: "call" }, invalid],
			[{ action: "call", chain: [], read_only: true }, invalid],
			[{ action: "run" }, oneOf],
			[{ action: "run", code: "1", fn: "() => 1" }, oneOf],
			[call(["launch"]), 'Unknown desktop method "launch"'],
		] as Array<[unknown, string]>) {
			await expect(prelude.invoke(parameters, context)).rejects.toThrow(message);
		}
		for (const [parameters, approval] of [
			[{ action: "run", code: "1", read_only: true }, "read"],
			[{ action: "run", code: "1", read_only: false }, "exec"],
			[call(["windows"]), "read"],
			[call(["window", "42"], ["ax"]), "read"],
			[call(["ref", "e1"], ["press"]), "exec"],
			[call(["launch"]), "exec"],
			[{ action: "call", chain: [null] }, "exec"],
			[{ action: "call" }, "exec"],
			[{ action: "capabilities" }, "read"],
			[{ action: "close" }, "exec"],
			["garbage", "exec"],
		] as Array<[unknown, "read" | "exec"]>) {
			expect(computerApproval(parameters)).toBe(approval);
		}
		await prelude.invoke({ action: "close" }, context);
	});

	it("keeps text it types, sets or copies out of status lines", () => {
		const prelude = idlePrelude();
		const status = (...steps: Step[]) => prelude.status?.(call(...steps), { content: [] });
		const secret = "sentinel-password-4f9Q";
		const lines = [
			status(["ref", "e5"], ["setValue", secret]),
			status(["window", 42], ["type", secret, { delayMs: 5 }]),
			status(["clipboard.write", secret]),
		];
		expect(lines.join("\n")).not.toContain(secret);
		expect(lines[0]).toBe('desktop.ref("e5").setValue(<hidden>)');
		expect(status(["press", "cmd+s"])).toBe('desktop.press("cmd+s")');
	});

	it("routes run, images, and cancellation inputs through one host controller", async () => {
		const calls: Array<{ code: string; timeoutMs: number; snapshot: ComputerSessionSnapshot; signal?: AbortSignal }> =
			[];
		const session = toolSession();
		const prelude = createComputerPrelude(session, () => ({
			...IDLE_CONTROLLER,
			async run(code, timeoutMs, runSnapshot, signal) {
				calls.push({ code, timeoutMs, snapshot: runSnapshot, signal });
				return {
					displays: [
						{ type: "text", text: "captured" },
						{ type: "image", data: "iVBORw==", mimeType: "image/png" },
					],
					returnValue: { windows: 1 },
					screenshots: [],
					capabilities,
				};
			},
		}));
		const abort = new AbortController();
		const context = { session, toolCallId: "computer-run", signal: abort.signal };

		const result = await prelude.invoke(
			{ action: "run", code: "await desktop.windows()", read_only: true, timeout: 7 },
			context,
		);
		expect(calls[0]).toMatchObject({
			code: "await desktop.windows()",
			timeoutMs: 7_000,
			snapshot: { readOnly: true, display: "active" },
			signal: abort.signal,
		});
		expect(result.content).toEqual([{ type: "text", text: "captured" }, PNG_BLOCK]);
		expect(result.details).toMatchObject({
			code: "await desktop.windows()",
			readOnly: true,
			backend: "fake",
			value: { windows: 1 },
		});

		const functionResult = await prelude.invoke(
			{ action: "run", fn: "(_scope, count) => count", args: [7] },
			context,
		);
		expect(calls[1]?.code).toBe("return await ((_scope, count) => count)({ desktop, computer, wait, assert }, 7);");
		expect(functionResult.details).toMatchObject({ value: { windows: 1 } });

		await prelude.invoke(call(["window", "42"], ["ax", { maxDepth: 3 }]), context);
		await prelude.invoke({ ...call(["press", "cmd+s"]), timeout: 9 }, context);
		expect(calls[2]).toMatchObject({
			code: 'return await desktop.windowAccess("42").ax({"maxDepth":3});',
			snapshot: { readOnly: true },
		});
		expect(calls[3]).toMatchObject({
			code: 'return await desktop.press("cmd+s");',
			timeoutMs: 9_000,
			snapshot: { readOnly: false },
		});

		const cancelled = new AbortController();
		cancelled.abort();
		await expect(
			prelude.invoke({ action: "run", code: "await desktop.windows()" }, { ...context, signal: cancelled.signal }),
		).rejects.toMatchObject({ name: "ToolAbortError" });
		expect(calls).toHaveLength(4);
	});

	it("returns capabilities without displaying a second copy", async () => {
		const session = toolSession();
		const prelude = createComputerPrelude(session, () => ({
			...IDLE_CONTROLLER,
			async capabilities() {
				return capabilities;
			},
		}));
		const output: unknown[] = [];
		const run = jsRealm(prelude, session, {
			log: text => output.push(text),
			onResult: result => output.push(...result.content),
		});
		expect(await run("computer.capabilities()")).toEqual(capabilities);
		expect(output).toEqual([]);
	});

	it("installs a frozen JavaScript facade with handle proxies, runs, direct values, and display text", async () => {
		const prelude = idlePrelude();
		const calls: unknown[] = [];
		const displays: unknown[] = [];
		const windowSnapshot = {
			id: "42",
			app: "Code",
			title: "main.ts",
			pid: 7,
			bounds: { x: 1, y: 2, width: 3, height: 4 },
			focused: true,
		};
		const elementSnapshot = {
			ref: "e1",
			role: "button",
			nativeRole: "AXButton",
			title: "Save",
			enabled: true,
			focused: false,
			childCount: 0,
		};
		const callValues: Record<string, unknown> = {
			window: windowSnapshot,
			focusedWindow: null,
			ax: "- button [ref=e1]",
			find: [elementSnapshot],
			ref: elementSnapshot,
			children: [elementSnapshot, elementSnapshot],
			"clipboard.read": "copied",
		};
		const realm = createContext({
			__omp_log__: (_level: string, value: unknown) => displays.push(value),
			__omp_prelude__: async (name: unknown, parameters: unknown) => {
				expect(name).toBe("computer");
				calls.push(parameters);
				if (parameters === null || typeof parameters !== "object" || !("action" in parameters)) return undefined;
				if (parameters.action === "run") return { text: "inner display", details: { value: 42 } };
				if (parameters.action === "capabilities") return { text: "", details: capabilities };
				if (parameters.action === "call" && "chain" in parameters) {
					return { text: "", details: { value: callValues[terminalMethod(parameters.chain)] } };
				}
				return undefined;
			},
		});
		runInContext(prelude.javascript, realm);
		const run = (code: string) => runInContext(code, realm);

		const fn = (_scope: unknown, count: number): number => count;
		const argFn = (value: number): number => value;
		Reflect.set(realm, "fn", fn);
		Reflect.set(realm, "argFn", argFn);
		expect(await run("computer.run(fn, { args: [7, /save/gi, argFn], read_only: true, timeout: 5 })")).toBe(42);
		expect(await run('computer.run("41 + 1", { timeout: 2 })')).toBe(42);
		expect(await run("computer.capabilities()")).toEqual(capabilities);
		expect(
			await run('(async () => { globalThis.win = await computer.window({ app: "Code" }); return { ...win }; })()'),
		).toEqual(windowSnapshot);
		expect(await run("computer.focusedWindow()")).toBeNull();
		expect(await run("win.ax({ maxDepth: 3 })")).toBe("- button [ref=e1]");
		expect(await run("win.press('cmd+s', undefined)")).toBeUndefined();
		expect(
			await run('(async () => { globalThis.el = await win.ref("e1"); return [el.ref, el.role, el.title]; })()'),
		).toEqual(["e1", "button", "Save"]);
		expect(await run("el.children().then(kids => kids.map(kid => kid.ref))")).toEqual(["e1", "e1"]);
		expect(await run('win.find({ role: "button" }).then(found => found[0].role)')).toBe("button");
		expect(await run("computer.clipboard.read()")).toBe("copied");
		await run("computer.close()");

		expect(calls).toEqual([
			{
				action: "run",
				fn: String(fn),
				args: [7, { __omp_re: { source: "save", flags: "gi" } }, { __omp_fn: String(argFn) }],
				read_only: true,
				timeout: 5,
			},
			{ action: "run", code: "41 + 1", timeout: 2 },
			{ action: "capabilities" },
			call(["window", { app: "Code" }]),
			call(["focusedWindow"]),
			call(["window", "42"], ["ax", { maxDepth: 3 }]),
			call(["window", "42"], ["press", "cmd+s"]),
			call(["ref", "e1"]),
			call(["ref", "e1"], ["children"]),
			call(["window", "42"], ["find", { role: "button" }]),
			call(["clipboard.read"]),
			{ action: "close" },
		]);
		expect(displays).toEqual(["inner display", "inner display"]);
		expect(
			run(
				"Object.isFrozen(computer) && Object.isFrozen(computer.clipboard) && Object.isFrozen(win) && Object.isFrozen(el)",
			),
		).toBe(true);
		await expect(run("computer.run({ code: '1 + 1' })")).rejects.toThrow(
			"computer.run() expects a function or code string",
		);
		await expect(run('computer.run("1", null)')).rejects.toThrow("computer.run() expects an options object");
		await expect(run("computer.run(Math.max)")).rejects.toThrow(
			"computer.run() cannot serialize a native or bound function",
		);
	});

	it("refuses run args it would drop before anything runs, and still runs empty or null args", async () => {
		const calls: unknown[] = [];
		const realm = createContext({
			__omp_log__: () => {},
			__omp_prelude__: async (_name: unknown, parameters: unknown) => {
				calls.push(parameters);
				return { text: "", details: { value: "ran" } };
			},
		});
		runInContext(idlePrelude().javascript, realm);
		const run = (code: string) => runInContext(code, realm);

		await expect(run('computer.run("return 1;", { timeouts: 3, readOnly: true })')).rejects.toMatchObject({
			name: "ToolError",
			message: expect.stringContaining("readOnly: did you mean read_only"),
		});
		for (const key of ["a", "read", "out", ""]) {
			await expect(run(`computer.run("return 1;", { ${JSON.stringify(key)}: true })`)).rejects.toMatchObject({
				name: "ToolError",
				message: expect.not.stringContaining("did you mean"),
			});
		}
		await expect(run('computer.run(async (_scope, path) => path, { args: { path: "/tmp" } })')).rejects.toThrow(
			"computer.run() args must be an array of the function's arguments after its scope",
		);
		await expect(run('computer.run("return 1;", { args: ["/tmp"] })')).rejects.toThrow(
			"computer.run() passes args only to a function; a code string receives none",
		);
		expect(calls).toEqual([]);
		expect(await run('computer.run("return 1;", { args: [] })')).toBe("ran");
		expect(await run("computer.run(async () => 1, { args: null })")).toBe("ran");
		expect(calls).toEqual([
			{ code: "return 1;", action: "run" },
			{ fn: "async () => 1", args: [], action: "run" },
		]);
	});

	it("tells a caller running direct helpers together to await each one or use one run", async () => {
		const gate = Promise.withResolvers<void>();
		class GatedSession extends FakeNativeSession {
			override async listWindows(): Promise<DesktopWindow[]> {
				await gate.promise;
				return super.listWindows();
			}
		}
		const run = jsWorker(new GatedSession());
		cleanups.push(() => gate.resolve());
		const calls: Promise<unknown>[] = run("[computer.window(42), computer.window(42)]");
		// The first lookup holds the worker in native code until the gate opens, so the other one is refused.
		const refused = await Promise.any(
			calls.map(pending =>
				pending.then(
					() => {
						throw new Error("not refused");
					},
					error => error,
				),
			),
		);
		gate.resolve();
		const results = await Promise.allSettled(calls);
		expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		const error = String(refused);
		expect(error).toContain("Computer worker is busy");
		expect(error).toContain("Await each call before starting the next");
		expect(error).toContain("computer.run(");
	});

	it("returns direct values and prints inner display text from the Python facade in a real kernel", async () => {
		const calls: unknown[] = [];
		const callValues: Record<string, unknown> = {
			window: {
				id: "42",
				app: "Code",
				title: "main.ts",
				bounds: { x: 1, y: 2, width: 3, height: 4 },
				focused: true,
			},
			ax: "- button [ref=e1]",
			ref: { ref: "e1", role: "button", nativeRole: "AXButton", enabled: true, focused: false, childCount: 0 },
			selectText: { start: 7, length: 0, text: "", focused: true },
		};
		const run = python(session => ({
			...idlePrelude(session),
			async invoke(parameters: unknown) {
				calls.push(parameters);
				if (parameters !== null && typeof parameters === "object" && "chain" in parameters) {
					return { content: [], details: { value: callValues[terminalMethod(parameters.chain)] } };
				}
				return { content: [{ type: "text", text: "computer inner display" }], details: { value: { answer: 42 } } };
			},
		}));

		const result = await run([
			'value = await computer.run("return 6 * 7;", read_only=True, timeout=3)',
			'print(value["answer"])',
			"try:",
			"    await computer.run(lambda: 42)",
			"except TypeError as error:",
			"    print(str(error))",
			'win = await computer.window(app="Code")',
			"print(repr(win), win.bounds)",
			"print(await win.ax(maxDepth=3))",
			'el = await win.ref("e1")',
			"print(repr(el))",
			"await el.press()",
			'print((await el.selectText("cat", prefix="red ", select="end"))["start"])',
			"await win.raise_()",
			"await win.click(10, 20, button='right', takeover=None)",
		]);

		expect(result.exitCode).toBe(0);
		expect(result.output.trim().split("\n")).toEqual([
			"computer inner display",
			"42",
			"computer.run() expects a JavaScript code string",
			"<computer.Window id='42' app='Code'> {'x': 1, 'y': 2, 'width': 3, 'height': 4}",
			"- button [ref=e1]",
			"<computer.Element ref='e1' role='button'>",
			"7",
		]);
		expect(calls).toEqual([
			{ action: "run", code: "return 6 * 7;", read_only: true, timeout: 3 },
			call(["window", { app: "Code" }]),
			call(["window", "42"], ["ax", { maxDepth: 3 }]),
			call(["ref", "e1"]),
			call(["ref", "e1"], ["press"]),
			call(["ref", "e1"], ["selectText", "cat", { prefix: "red ", select: "end" }]),
			call(["window", "42"], ["raise"]),
			call(["window", "42"], ["click", 10, 20, { button: "right" }]),
		]);
	});

	const zoomed = {
		width: 128,
		height: 64,
		coordinateWidth: 64,
		coordinateHeight: 32,
		region: { x: 8, y: 4, width: 16, height: 8 },
	};

	it("keeps full target click frames across direct JavaScript and run zooms", async () => {
		const native = new ZoomNativeSession();
		const emitted: unknown[] = [];
		const run = jsWorker(native, { onResult: result => emitted.push(...result.content) });
		const zooms = await run(`(async () => {
			await computer.screenshot({ silent: true });
			const win = await computer.window(42);
			await win.screenshot({ silent: true });
			const region = { x: 8, y: 4, width: 16, height: 8 };
			const desktopZoom = await computer.zoom(region);
			const windowZoom = await win.zoom(region, { silent: true });
			await computer.click(60, 30);
			await win.click(60, 30);
			const runZoom = await computer.run(async ({ desktop }) => {
				const win = await desktop.window(42);
				const zoom = await win.zoom({ x: 8, y: 4, width: 16, height: 8 }, { silent: true });
				await win.click(60, 30);
				return zoom;
			});
			return [desktopZoom, windowZoom, runZoom];
		})()`);
		for (const zoom of zooms) {
			expect(zoom.path).toMatch(/omp-computer-.*\.png$/);
			expect(zoom).toMatchObject(zoomed);
		}
		expect(native.fullCaptureCounts).toEqual(
			new Map([
				["desktop", 1],
				["42", 1],
			]),
		);
		expect(native.clicks).toEqual([
			{ target: "desktop", x: 60, y: 30 },
			{ target: "42", x: 60, y: 30 },
			{ target: "42", x: 60, y: 30 },
		]);
		expect(emitted).toContainEqual(PNG_BLOCK);
		expect(emitted).toContainEqual({
			type: "text",
			text: expect.stringContaining(
				'region={"x":8,"y":4,"width":16,"height":8}; coordinateWidth=64 coordinateHeight=32; use the base full screenshot coordinates for input, not zoom pixels',
			),
		});
	});

	class RefCallSession extends FakeNativeSession {
		readonly axCalls: unknown[][] = [];
		override async axNode(ref: string): Promise<AxNode> {
			this.axCalls.push(["axNode", ref]);
			return axNode;
		}
		override async axPerform(ref: string, action: string): Promise<void> {
			this.axCalls.push(["axPerform", ref, action]);
		}
		override async axClick(ref: string, opts?: PointerOptions | null): Promise<void> {
			this.axCalls.push(["axClick", ref, opts]);
		}
		override async axKeyChord(ref: string, keys: string[], opts?: PointerOptions | null): Promise<void> {
			this.axCalls.push(["axKeyChord", ref, keys, opts]);
		}
		/** The recorded calls of `kind`. */
		of(kind: string): unknown[][] {
			return this.axCalls.filter(entry => entry[0] === kind);
		}
	}

	it("chains element calls on JavaScript ref() handles, direct and in runs, and presses chords into elements", async () => {
		const native = new RefCallSession();
		const run = jsWorker(native);
		const role = await run(`(async () => {
			const win = await computer.window(42);
			await win.ref("e1").click({ count: 2 });
			await computer.ref("e1").press();
			const el = await win.ref("e1");
			await el.click({ count: 2, button: "right" });
			await computer.run(async ({ desktop }) => {
				const win = await desktop.window(42);
				await win.ref("e1").click({ count: 2 });
				await desktop.ref("e1").press();
			});
			return el.role;
		})()`);
		expect(role).toBe("button");
		expect(native.axCalls.filter(entry => entry[0] !== "axNode")).toEqual([
			["axClick", "e1", { count: 2 }],
			["axPerform", "e1", "press"],
			["axClick", "e1", { button: "right", count: 2 }],
			["axClick", "e1", { count: 2 }],
			["axPerform", "e1", "press"],
		]);

		native.axCalls.length = 0;
		await run(`(async () => {
			const win = await computer.window(42);
			await win.ref("e1").press("cmd+a");
			await win.ref("e1").press();
			await computer.run(async ({ desktop }) => {
				const el = await desktop.ref("e1");
				await el.press(["shift", "tab"]);
				await el.press();
			});
		})()`);
		// press() without a chord stays the native press.
		expect(native.axCalls.filter(entry => entry[0] !== "axNode")).toEqual([
			["axKeyChord", "e1", ["cmd", "a"], {}],
			["axPerform", "e1", "press"],
			["axKeyChord", "e1", ["shift", "tab"], {}],
			["axPerform", "e1", "press"],
		]);
	});

	it("uses the chosen window's metadata and AX tree to act on a control", async () => {
		const native = new FakeNativeSession();
		native.axSnapshot = async () => ({ text: '- button "Continue" [ref=e1]' });
		let pressed = false;
		native.axPerform = async (ref, action) => {
			pressed = ref === "e1" && action === "press";
		};
		vi.spyOn(actJudge, "pickTarget").mockImplementation(async (_session, { page, candidates }) => {
			const button = candidates.find(({ label }) => label === "Continue");
			if (!button || page.app !== windowFixture.app || page.title !== windowFixture.title)
				throw new Error("Cannot pick without the intended window and its button");
			return {
				...button,
				probability: 1,
				margin: 1,
				acted: null,
				alternatives: [],
				candidates: candidates.length,
			};
		});
		const session = toolSession({ "act.enabled": "on" });
		const prelude = workerPrelude(session, native);
		const result = await prelude.invoke(
			{ action: "act", window: windowFixture.id, intent: "Continue" },
			{ session, toolCallId: "computer-act" },
		);
		expect(result.details).toMatchObject({ value: { ref: "e1", acted: "press" } });
		expect(pressed).toBe(true);
	});

	it("lets a chain use a live ref for input without waiting for a separate properties read", async () => {
		const native = new FakeNativeSession();
		let text = "";
		native.axSelectText = async (_ref, selected) => ({
			start: 5,
			length: selected.length,
			text: selected,
			focused: true,
		});
		native.axType = async (_ref, typed) => {
			text = typed;
		};
		native.axPerform = async () => {
			text += "!";
		};
		native.axNode = async () => {
			if (!text.endsWith("!")) throw new Error("element properties are still updating");
			return { ...axNode, value: text };
		};
		const result = await worker(native).value(`
			const el = desktop.ref("e1");
			const selected = await el.selectText("before");
			await el.type("after");
			await el.press();
			return { selected: selected.text, value: await el.value() };
		`);
		expect(result).toEqual({ selected: "before", value: "after!" });
	});

	it("double-clicks JavaScript elements and names the element call made on find()'s array", async () => {
		const native = new RefCallSession();
		const run = jsWorker(native);
		const shape = await run(`(async () => {
			const win = await computer.window(42);
			await win.ref("e1").doubleClick({ button: "right" });
			await (await win.ref("e1")).doubleClick();
			const found = await win.find({ role: "button" });
			await found[0].doubleClick();
			await computer.run(async ({ desktop }) => {
				await desktop.ref("e1").doubleClick();
				const [el] = await (await desktop.window(42)).find({ role: "button" });
				await el.doubleClick();
			});
			return { json: JSON.stringify(found), keys: Object.keys(found), spread: [...found].length };
		})()`);
		expect({ ...shape, json: JSON.parse(shape.json) }).toEqual({
			json: [expect.objectContaining({ ref: "e1", role: "button" })],
			keys: ["0"],
			spread: 1,
		});
		expect(native.of("axClick")).toEqual([
			["axClick", "e1", { button: "right", count: 2 }],
			...Array.from({ length: 4 }, () => ["axClick", "e1", { count: 2 }]),
		]);
		const misuse = await run(`(async () => {
			const win = await computer.window(42);
			const found = await win.find({ role: "button", title: "Run" });
			const messages = [];
			for (const misuse of [() => found.press(), () => win.ref(found.ref)]) {
				try {
					await misuse();
				} catch (error) {
					messages.push(error.message);
				}
			}
			return messages;
		})()`);
		expect(misuse).toHaveLength(2);
		expect(misuse[0]).toContain("find() returns an array (length 1), not one element, so it has no press()");
		expect(misuse[0]).toContain("const [el] = await win.find(");
		expect(misuse[1]).toContain("find() returns an array (length 1), not one element, so it has no ref;");
	});

	it("chains and double-clicks Python ref() handles and names the element attribute read on find()'s list", async () => {
		const native = new RefCallSession();
		const result = await pyWorker(native)([
			"import copy",
			"win = await computer.window(42)",
			'await win.ref("e1").click(count=2)',
			'await computer.ref("e1").press()',
			'el = await win.ref("e1")',
			"print(repr(el))",
			'await win.ref("e1").doubleClick(button="right")',
			'found = await win.find({"role": "button"})',
			"await found[0].doubleClick()",
			"try:",
			"    await found.press()",
			"except AttributeError as error:",
			"    print(error)",
			"print(hasattr(found, 'click'), hasattr(found, 'nope'))",
			"print([element.ref for element in found], found)",
			"print(type(copy.copy(found)).__name__, type(copy.deepcopy(found)).__name__)",
		]);
		expect(result.exitCode).toBe(0);
		const lines = result.output.trim().split("\n");
		expect(lines[0]).toBe("<computer.Element ref='e1' role='button'>");
		expect(lines[1]).toContain("find() returns a list (length 1), not one element, so it has no press");
		expect(lines[1]).toContain("el = (await win.find(query))[0]");
		expect(lines[2]).toBe("False False");
		expect(lines[3]).toStartWith("['e1'] [<");
		expect(lines[4]).toBe("list list");
		expect(native.of("axPerform")).toEqual([["axPerform", "e1", "press"]]);
		expect(native.of("axClick")).toEqual([
			["axClick", "e1", { count: 2 }],
			["axClick", "e1", { button: "right", count: 2 }],
			["axClick", "e1", { count: 2 }],
		]);
	});

	it("treats text-only Python host responses as unavailable capabilities", async () => {
		const calls: unknown[] = [];
		const result = await python(session => ({
			...idlePrelude(session),
			async invoke(parameters: unknown) {
				calls.push(parameters);
				return { content: [{ type: "text", text: "Computer capabilities unavailable" }] };
			},
		}))("print(await computer.capabilities())");
		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("None");
		expect(calls).toEqual([{ action: "capabilities" }]);
	});

	it("reflects the live enabled setting", () => {
		const session = toolSession();
		const prelude = idlePrelude(session);
		expect(prelude.enabled?.()).toBe(true);
		cfgComputerEnabled.override(session.settings, false);
		expect(prelude.enabled?.()).toBe(false);
	});
});

describe("computer worker round trips", () => {
	it("rejects unknown computer options and forwards drag buttons", async () => {
		class OptionsSession extends FakeNativeSession {
			readonly draggedButtons: Array<string | undefined> = [];
			override async axNode(ref: string): Promise<AxNode> {
				if (ref === "e9") throw new Error("stale ref");
				return super.axNode(ref);
			}
			override async drag(target: string, points: DesktopPoint[], options?: PointerOptions | null) {
				this.draggedButtons.push(options?.button);
				return super.drag(target, points, options);
			}
		}
		const native = new OptionsSession();
		await worker(native).value(`
			const win = await desktop.window("42");
			const el = await win.ref("e1");
			const screen = await desktop.display("active");
			const failures = [];
			const check = async (name, call, invalid = { unexpected: true }) => {
				let error;
				try { await call(invalid); } catch (caught) { error = caught; }
				if (!error) {
					failures.push(name + " accepted " + Object.keys(invalid).join(", "));
				} else if (error.name !== "ToolError" || !error.message.includes(name) || !error.message.includes("Valid names:")) {
					failures.push(name + ": " + error.message);
				} else {
					for (const key of Object.keys(invalid)) assert(error.message.includes(key), error.message);
					if (!invalid.max_depth) assert(!error.message.includes("did you mean"), error.message);
					if (invalid.max_depth && !error.message.includes("max_depth: did you mean maxDepth")) failures.push("ax missing max_depth spelling hint");
				}
			};
			await check("ax", o => win.ax(o), { depth: 3, max_depth: 3 });
			await check("wait", o => wait(() => true, o), { timeoutMs: 10 });
			await check("wait", o => wait(0, o), { timeout: 10, interval: 10 });
			await check("observe", o => win.observe(o));
			await check("find", o => win.find(o));
			await check("windows", o => desktop.windows(o), { includeOffscreen: true });
			await check("windows", o => desktop.windows(o), { wait: 5000 });
			await check("windows", o => desktop.windows(o), { d: true });
			await check("click", o => win.click(1, 2, o), { on: true });
			await check("control.acquire", o => desktop.control.acquire(o), { "": true });
			await check("window", o => desktop.window(o));
			await check("apps.list", o => desktop.apps.list(o));
			await check("apps.open", o => desktop.apps.open("test.editor", o));
			await check("selectText", o => el.selectText("Save", o));
			await check("perform", o => el.perform("press", o));
			await check("press", o => el.press(o));
			await check("press", o => el.press("enter", o));
			await check("press", o => el.press(undefined, o), { takeover: true });
			await check("press", o => el.press({ menu: ["Save"] }, o), { takeover: true });
			await check("press", o => desktop.ref("e9").press(undefined, o), { takeover: true });
			await check("press", o => desktop.ref("e9").press({ menu: ["Save"] }, o), { takeover: true });
			await check("type", o => el.type("Save", o));
			await check("click", o => el.click(o));
			await check("doubleClick", o => el.doubleClick(o), { count: 3 });
			await check("screenshot", o => win.screenshot(o));
			await check("zoom", o => win.zoom({ x: 0, y: 0, width: 1, height: 1 }, o));
			await check("doubleClick", o => win.doubleClick(1, 2, o));
			await check("move", o => win.move(1, 2, o));
			await check("drag", o => win.drag([[1, 2], [3, 4]], o));
			await check("scroll", o => win.scroll(1, 2, o), { x: 1, y: 2, dx: 3 });
			await check("type", o => win.type("Save", o));
			await check("press", o => win.press("enter", o));
			await check("holdKeys", o => win.holdKeys(["shift"], o));
			await check("holdMouse", o => win.holdMouse(1, 2, o));
			for (const target of [win, screen, desktop]) {
				await target.drag([[1, 2], [3, 4]], { button: "middle" });
			}
			assert(failures.length === 0, failures.join("; "));
		`);
		expect(native.draggedButtons).toEqual(["middle", "middle", "middle"]);
	});

	it.each([
		[64, "screenshot desktop 64×32;"],
		[128, "screenshot desktop 64×32 \\(scaled from 128×64\\);"],
	])("lists windows and captions a screenshot of source width %d", async (sourceWidth, caption) => {
		const native = new FakeNativeSession();
		native.sourceWidth = sourceWidth;
		native.sourceHeight = sourceWidth / 2;
		const transport = new MemoryTransport();
		new ComputerWorkerCore(transport, options => {
			expect(options).toEqual({
				display: "active",
				agentCursor: true,
				escapeStopKey: expect.stringMatching(/^computer-test-/),
			});
			return native;
		});
		const payload = payloadOf(
			await startRun(
				transport,
				"const windows = await desktop.windows(); await desktop.screenshot(); ({ count: windows.length })",
			),
		);
		expect(payload.returnValue).toEqual({ count: 1 });
		expect(payload.displays).toEqual([
			{
				type: "text",
				text: expect.stringMatching(
					new RegExp(`^${caption} coordinateWidth=64 coordinateHeight=32 → .*omp-computer-.*\\.png$`),
				),
			},
			PNG_BLOCK,
		]);
		expect(payload.screenshots).toEqual([
			expect.objectContaining({
				width: 64,
				height: 32,
				sourceWidth,
				sourceHeight: sourceWidth / 2,
				target: "desktop",
				path: expect.stringMatching(/omp-computer-.*\.png$/),
			}),
		]);
	});

	it("words Windows and macOS unavailable desktops for their platform", () => {
		const state = { screenLocked: true, displayAsleep: false };
		for (const notice of [screenLockedCaptureNotice("win32"), screenStateNotice(state, "win32")]) {
			expect(notice).toContain("Windows reports a locked or disconnected session");
			expect(notice).not.toContain("macOS");
			expect(notice).not.toContain("unlocks the Mac");
		}
		expect(screenStateNotice({ screenLocked: false, displayAsleep: false }, "win32")).toBeUndefined();
		expect(screenLockedCaptureNotice("darwin")).toContain("macOS is showing its lock screen");
		expect(screenStateNotice({ screenLocked: false, displayAsleep: true }, "darwin")).toContain(
			"Nothing on that display can be captured or clicked until it wakes.",
		);
	});

	it.each([true, false])("marks a screenshot taken behind the lock screen only then (locked: %s)", async locked => {
		const native = new FakeNativeSession();
		native.screenLocked = locked;
		const result = await worker(native).run("return await desktop.screenshot()");
		const { screenshots, returnValue } = payloadOf(result);
		if (locked) {
			expect(textsOf(result)[0]?.split("\n")).toEqual([expect.any(String), screenLockedCaptureNotice()]);
			expect(screenshots[0]?.screenLocked).toBe(true);
			expect(returnValue).toMatchObject({ screenLocked: true });
		} else {
			expect(textsOf(result)[0]?.split("\n")).toHaveLength(1);
			expect(screenshots[0]).not.toHaveProperty("screenLocked");
			expect(returnValue).not.toHaveProperty("screenLocked");
		}
	});

	it.each([true, false])(
		"marks the screenshot and tree of a window nothing of which showed only then (covered: %s)",
		async covered => {
			const native = new FakeNativeSession();
			native.covered = covered;
			const { run, value } = worker(native);
			const result = await run('return await (await desktop.window("42")).screenshot()');
			const { screenshots, returnValue } = payloadOf(result);
			if (covered) {
				expect(textsOf(result).join("\n").split("\n")).toEqual([
					expect.stringMatching(/^screenshot 42 /),
					COVERED_CAPTURE_NOTICE,
				]);
				expect(returnValue).toMatchObject({ covered: true });
				expect(screenshots[0]?.covered).toBe(true);
			} else {
				expect(textsOf(result).join("\n")).not.toContain(COVERED_CAPTURE_NOTICE);
				expect(returnValue).not.toHaveProperty("covered");
				expect(screenshots[0]).not.toHaveProperty("covered");
			}
			const tree = covered ? `- button [ref=e1]\n${COVERED_TREE_NOTICE}` : "- button [ref=e1]";
			expect(
				await value(
					'const win = await desktop.window("42"); return [await win.ax(), (await win.observe({ silent: true })).ax]',
				),
			).toEqual([tree, tree]);
		},
	);

	it.each([true, false])(
		"notes a run that ended on a locked screen without refusing its input (locked: %s)",
		async locked => {
			const native = new FakeNativeSession();
			native.screenLocked = locked;
			const session = toolSession();
			const result = await workerPrelude(session, native).invoke(
				{ action: "run", code: "await desktop.screenshot({ silent: true }); await desktop.click(1, 2)" },
				{ session, toolCallId: "locked-run", signal: new AbortController().signal },
			);
			expect(native.clickCount).toBe(1);
			if (locked) {
				expect(result.content[0]).toMatchObject({
					type: "text",
					text: expect.stringMatching(/^Note: when this run ended the screen is locked\.\s/),
				});
			} else {
				expect(result.content.filter(block => block.type === "text" && block.text.startsWith("Note: "))).toEqual(
					[],
				);
			}

			// A failed run keeps its own error first and adds the lock state after it.
			const failed = await worker(native).error(
				'await desktop.screenshot({ silent: true }); await desktop.click(1, 2); assert(false, "verification failed")',
			);
			expect(native.clickCount).toBe(2);
			const [first, ...rest] = failed.message.split("\n");
			expect(first).toBe("verification failed");
			if (locked) expect(rest.join("\n")).toMatch(/^Note: when this run ended the screen is locked\.\s/);
			else expect(rest).toEqual([]);
		},
	);

	it("scopes a display-sleep notice to the session's display, and names the app holding secure input unless locked, in full once per holder", async () => {
		const native = new FakeNativeSession();
		const session = toolSession();
		const prelude = workerPrelude(session, native);
		const run = async () => {
			const result = await prelude.invoke(
				{ action: "run", code: "await desktop.click(1, 2)" },
				{ session, toolCallId: "notice-run", signal: new AbortController().signal },
			);
			return result.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
		};

		native.displayAsleep = true;
		const asleep = await run();
		expect(asleep).toMatch(/^Note: when this run ended the session's display is asleep\.\s/);
		expect(asleep).toContain("Nothing on that display can be captured or clicked until it wakes.");
		expect(asleep).toContain("`computer.display`");
		native.displayAsleep = false;

		native.secureInputApp = "SecurityAgent";
		const held = await run();
		expect(held).toContain("secure input");
		expect(held).toContain("held by `SecurityAgent`");
		// The same holder again: one line instead of the full note, still naming the holder and what it stops.
		const reminder = await run();
		expect(reminder).toContain("`SecurityAgent`");
		expect(reminder).toContain("Escape");
		expect(reminder).toContain("`UserIntervened`");
		expect(reminder).not.toContain("\n");
		native.secureInputApp = "Terminal";
		expect(await run()).toContain("held by `Terminal`: a password field");

		// The lock screen's own password field holds it: the lock note already says keys fail.
		native.screenLocked = true;
		native.secureInputApp = "loginwindow";
		const locked = await run();
		expect(locked).toContain("the screen is locked");
		expect(locked).not.toContain("secure input");

		native.screenLocked = false;
		native.secureInputApp = undefined;
		expect(await run()).not.toContain("secure input");
		// On again after it ended: the full note, though the holder is the one named before.
		native.secureInputApp = "Terminal";
		expect(await run()).toContain("held by `Terminal`: a password field");
	});

	it("adds the lock state to a run timed out by a hung native call without reading capabilities", async () => {
		const started = Promise.withResolvers<void>();
		const hung = Promise.withResolvers<DesktopCapture>();
		class HungSession extends FakeNativeSession {
			/** Native capabilities reads queue behind the hung call when no snapshot exists. */
			blockingReads = 0;
			override get capabilities(): DesktopCapabilities {
				this.blockingReads += 1;
				return super.capabilities;
			}
			override async capture(): Promise<DesktopCapture> {
				started.resolve();
				// Stuck in the OS: cancellation does not settle it.
				return hung.promise;
			}
		}
		const native = new HungSession();
		native.screenLocked = true;
		const pending = worker(native).run("await desktop.screenshot({ silent: true })", { timeoutMs: 50 });
		await started.promise;
		const result = await pending;
		// Let the script's runtime finish so later tests can start theirs.
		hung.reject(new Error("released"));
		const [first, ...rest] = errorOf(result).message.split("\n");
		expect(first).toBe("Computer code execution timed out after 50ms");
		expect(rest.join("\n")).toMatch(/^Note: when this run ended the screen is locked\.\s/);
		expect(native.blockingReads).toBe(0);
	});

	it("refuses mutations in read-only runs before invoking the native session, even on retained handles", async () => {
		const native = new FakeNativeSession();
		const { value, error } = worker(native);
		await value('globalThis.retainedWin = await desktop.window("42")');
		for (const [code, method] of [
			["await desktop.screenshot({ silent: true }); await desktop.click(1, 2)", "click"],
			["await globalThis.retainedWin.click(1, 1)", "click"],
			['await (await desktop.window("42")).ref("e1").selectText("cat")', "selectText"],
			// A read-only run reports the refusal before checking arguments.
			['await desktop.ref("e1").setValue()', "setValue"],
			// A menu read makes its macOS window key, so a read-only run refuses it too.
			["await (await desktop.window(42)).menu.items()", "menu.items"],
		]) {
			expect(await error(code, { readOnly: true })).toMatchObject({
				isToolError: true,
				message: `read-only run: '${method}' requires read_only: false`,
			});
		}
		expect(native.clickCount).toBe(0);
		expect(native.selections).toEqual([]);
	});

	it.each(["abort", "timeout"] as const)("cancels native work on %s and reuses the same session", async reason => {
		const started = Promise.withResolvers<void>();
		const pendingCapture = Promise.withResolvers<DesktopCapture>();
		class CancellableSession extends FakeNativeSession {
			#block = true;
			override async capture(target: string): Promise<DesktopCapture> {
				if (!this.#block) return super.capture(target);
				this.#block = false;
				started.resolve();
				return pendingCapture.promise;
			}
			override cancel(): void {
				super.cancel();
				pendingCapture.reject(new Error("Cancelled: native capture stopped"));
			}
		}
		const native = new CancellableSession();
		const transport = new MemoryTransport();
		let creations = 0;
		new ComputerWorkerCore(transport, () => {
			creations += 1;
			return native;
		});
		const code = "await desktop.screenshot({ silent: true }); await desktop.click(1, 2)";
		const pending = startRun(transport, code, { id: "cancel-native", timeoutMs: reason === "timeout" ? 100 : 2_000 });
		await started.promise;
		if (reason === "abort") {
			transport.inbound({ type: "abort", id: "cancel-native" });
			// The native signal is synchronous, not deferred until Promise.race settles.
			expect(native.cancelCount).toBe(1);
		}
		const error = errorOf(await pending);
		if (reason === "abort") expect(error).toMatchObject({ isAbort: true, name: "ToolAbortError" });
		expect(error.message).toContain(reason === "timeout" ? "timed out after 100ms" : "aborted");
		expect(native.cancelCount).toBe(1);
		expect(native.clickCount).toBe(0);
		payloadOf(await startRun(transport, code));
		expect(native.clickCount).toBe(1);
		expect(native.cancelCount).toBe(1);
		expect(native.retireCount).toBe(1);
		expect(native.closeCount).toBe(0);
		expect(creations).toBe(1);
	});

	it("does not let a finished run's watchdog or stale abort cancel the next native operation", async () => {
		const native = new FakeNativeSession();
		const { transport, value } = worker(native);
		await value("42", { id: "finished", timeoutMs: 100 });
		expect(native.retireCount).toBe(1);
		expect(native.cancelCount).toBe(0);
		const second = value("await wait(150); await desktop.screenshot({ silent: true }); await desktop.click(1, 2)");
		transport.inbound({ type: "abort", id: "finished" });
		await second;
		expect(native.retireCount).toBe(2);
		expect(native.cancelCount).toBe(0);
		expect(native.clickCount).toBe(1);
	});

	it("cancels unawaited native mutations before the next run without cancelling that run", async () => {
		const releaseOld = Promise.withResolvers<void>();
		const oldSettled = Promise.withResolvers<void>();
		class QueuedInputSession extends FakeNativeSession {
			#generation = 0;
			readonly delivered: number[] = [];
			override async click(_target: string, x: number): Promise<void> {
				const generation = this.#generation;
				if (x !== 1) {
					this.delivered.push(x);
					return;
				}
				try {
					await releaseOld.promise;
					if (generation !== this.#generation) throw new Error("Cancelled: old input generation");
					this.delivered.push(x);
				} finally {
					oldSettled.resolve();
				}
			}
			override cancel(): void {
				super.cancel();
				this.#generation += 1;
			}
			override retire(): void {
				super.retire();
				this.#generation += 1;
			}
		}
		const native = new QueuedInputSession();
		const { transport, value } = worker(native);
		expect(await value('void desktop.click(1, 1); "returned"')).toBe("returned");

		const second = value('await tool.inputBarrier(); await desktop.click(2, 2); "fresh"', { id: "next-input" });
		const barrier = await transport.next("tool-call", message => message.runId === "next-input");
		// Let the old queued input reach its event-delivery check while the next
		// run is active. It must observe the retired generation and deliver nothing.
		releaseOld.resolve();
		await oldSettled.promise;
		expect(native.delivered).toEqual([]);
		expect(native.retireCount).toBe(1);
		transport.inbound({ type: "tool-reply", id: barrier.id, reply: { ok: true, value: null } });
		expect(await second).toBe("fresh");
		expect(native.delivered).toEqual([2]);
		expect(native.retireCount).toBe(2);
	});

	it("requires a full screenshot of the same target before zoom and never replaces it for invalid input", async () => {
		const native = new ZoomNativeSession();
		const { value, error } = worker(native);
		await value("await desktop.screenshot({ silent: true })");
		const zoom = "await (await desktop.window(42)).zoom({ x: 8, y: 4, width: 16, height: 8 })";
		expect((await error(zoom, { readOnly: true })).message).toContain("screenshot 42 first");
		await error("await desktop.zoom(undefined)", { readOnly: true });
		expect(native.fullCaptureCounts).toEqual(new Map([["desktop", 1]]));
		await value("await desktop.click(60, 30)");
	});

	it("round-trips tool calls and resolves the in-script promise", async () => {
		const { transport, value } = worker();
		const result = value("await tool.echo({ value: 7 })", { id: "bridge" });
		const bridged = await transport.next("tool-call", message => message.runId === "bridge");
		expect(bridged).toMatchObject({ name: "echo", args: { value: 7 } });
		transport.inbound({ type: "tool-reply", id: bridged.id, reply: { ok: true, value: { echoed: 7 } } });
		expect(await result).toEqual({ echoed: 7 });
	});

	it("uses retained windows and elements in later runs under each run's own read-only policy", async () => {
		const native = new FakeNativeSession();
		const { run, value } = worker(native);
		await value('globalThis.retainedWin = await desktop.window("42")', { readOnly: true });
		await value('globalThis.retainedEl = (await (await desktop.window("42")).find({ role: "button" }))[0]', {
			readOnly: true,
		});
		const shot = payloadOf(await run("await globalThis.retainedWin.screenshot({ silent: true })"));
		expect(shot.screenshots).toEqual([
			expect.objectContaining({ width: 64, height: 32, sourceWidth: 64, sourceHeight: 32, target: "42" }),
		]);
		// Retained in a read-only run, the window still mutates in a later exec run.
		await value("await globalThis.retainedWin.click(1, 1)");
		expect(native.clickCount).toBe(1);
		expect(await value("await globalThis.retainedEl.bounds()")).toEqual({ x: 7, y: 8, width: 9, height: 10 });
	});

	it("names a predicate wait's condition, polls and elapsed time when it stays false", async () => {
		const message = (
			await worker().error('await wait(() => false, { timeout: 60, interval: 10, label: "Save sheet open" })')
		).message;
		expect(message).toStartWith(
			'wait(predicate) timed out after 60ms waiting for "Save sheet open": the predicate stayed false through ',
		);
		expect(message).toMatch(/through \d+ polls over \d+ms\./);
		expect(message).toContain("does not show earlier input failed");
		expect((await worker().error("await wait(() => false, { label: 3 })")).message).toBe(
			"wait label must be a string naming the awaited condition",
		);
	});

	it("resolves `computer` inside a run to the run's desktop helpers", async () => {
		expect(
			await worker().value('return [computer === desktop, (await computer.window("42")).id]', { readOnly: true }),
		).toEqual([true, "42"]);
		const native = new FakeNativeSession();
		await worker(native).error('await (await computer.window("42")).click(1, 2)', { readOnly: true });
		expect(native.clickCount).toBe(0);
	});

	it("says an empty find on a partial walk does not prove absence, and keeps returning an array", async () => {
		const native = new FakeNativeSession();
		native.axFind = async () => ({ nodes: [], complete: false, visited: 5000, truncated: true, unread: 12 });
		const result = await worker(native).run(
			'const found = await (await desktop.window("42")).find({ title: "Row 9000" }); return [Array.isArray(found), found.length, found.complete, Object.keys(found)]',
		);
		expect(payloadOf(result).returnValue).toEqual([true, 0, false, []]);
		const [note] = textsOf(result);
		expect(note).toContain("search was partial (read 5000 elements, 12 left unread)");
		expect(note).toContain("before concluding it is absent");
		native.axFind = async () => ({ nodes: [], complete: true, visited: 40, truncated: false, unread: 0 });
		expect(await worker(native).texts('await (await desktop.window("42")).find({ title: "Row 9000" })')).toEqual([]);
	});

	describe("window selector misses", () => {
		const desktopWindows: DesktopWindow[] = [
			windowFixture,
			{ ...windowFixture, id: "43", title: "", focused: false },
			{ ...windowFixture, id: "7", app: "Finder", title: "Downloads", pid: 9, focused: false },
			{ ...windowFixture, id: "8", app: "TextEdit", title: "notes.txt", pid: 10, focused: false },
			{ ...windowFixture, id: "9", app: "TextEdit", title: "draft.txt", pid: 10, focused: false },
		];

		async function missMessage(
			windows: DesktopWindow[],
			selector: string,
			options: { native?: FakeNativeSession; readOnly?: boolean } = {},
		): Promise<string> {
			const native = options.native ?? new FakeNativeSession();
			native.listWindows = async () => windows;
			return (await worker(native).error(`await desktop.window(${selector})`, options)).message;
		}

		it("leads with the requested app's windows when its title filter misses", async () => {
			const native = new FakeNativeSession();
			native.listApplications = async () => [
				{ id: "org.example.editor", name: "TextEdit", path: "/Applications/TextEdit.app", running: true, pid: 10 },
			];
			const message = await missMessage(desktopWindows, '{ app: "ORG.EXAMPLE.EDITOR", title: "report" }', {
				native,
			});
			expect(message.split("\n").slice(0, 3)).toEqual([
				'no window matches {"app":"ORG.EXAMPLE.EDITOR","title":"report"}',
				'Open windows by app (id "title"):',
				'- TextEdit: 8 "notes.txt", 9 "draft.txt"',
			]);
			native.listApplications = async () => {
				throw new Error("inventory unavailable");
			};
			const byName = await missMessage(desktopWindows, '{ app: "textedit", title: "report" }', { native });
			expect(byName).not.toContain("No open window belongs");
			expect(byName.split("\n")[2]).toContain("- TextEdit:");
		});

		it("says the app has no window and lists every app's windows, untitled ones included", async () => {
			const lines = (await missMessage(desktopWindows, '{ app: "Calendar" }')).split("\n");
			expect(lines).toContain(
				'No open window belongs to an app matching "Calendar", and no running app matches it.',
			);
			expect(lines).toContain('computer.apps.open("Calendar") launches it by that exact name or ID.');
			expect(lines).toContain('- Code: 42 "Editor", 43 ""');
			expect(lines).toContain('- Finder: 7 "Downloads"');
			expect(lines).toContain('- TextEdit: 8 "notes.txt", 9 "draft.txt"');
		});

		it("says a running app has no listed window instead of calling it absent", async () => {
			const native = new FakeNativeSession();
			native.listApplications = async () => [
				{
					id: "com.apple.iCal",
					name: "Calendar",
					path: "/System/Applications/Calendar.app",
					running: true,
					pid: 77,
				},
			];
			const [note] = (await missMessage(desktopWindows, '{ app: "calendar" }', { native })).split("\n").slice(1);
			expect(note).toStartWith(
				'No open window belongs to an app matching "calendar"; Calendar (pid 77) is running without a listed window',
			);
			expect(note).toContain('computer.window({ app: "calendar", wait: 3000 })');
			expect(note).not.toContain("no running app");
		});

		it("gives retained AX, ref, and screenshot calls the same recovery when their window closes", async () => {
			const native = new FakeNativeSession();
			const run = jsWorker(native);
			await run(
				"(async () => { globalThis.win = await computer.window(42); globalThis.button = win.ref('e1'); })()",
			);
			native.listWindows = async () => desktopWindows.filter(window => window.id !== "42");
			native.axSnapshot = async id => {
				throw new Error(`WindowNotFound: window '${id}' was not found`);
			};
			native.axFind = async id => {
				throw new Error(`WindowNotFound: window id ${JSON.stringify(id)}: target vanished`);
			};
			native.axNode = async () => {
				throw new Error('WindowNotFound: window id "42": the element window is unavailable');
			};

			const message = async (code: string): Promise<string> => {
				try {
					await run(code);
				} catch (error) {
					if (error instanceof Error) return error.message;
					throw error;
				}
				throw new Error(`Expected ${code} to reject`);
			};
			const screenshotMiss = await message("win.screenshot()");
			const [lead, ...rest] = screenshotMiss.split("\n");
			expect(lead).toStartWith("window 42 is not listed: it closed");
			expect(lead).toContain("computer.windows({ app })");
			expect(rest).toContain('- Finder: 7 "Downloads"');
			for (const code of ["win.ax()", "win.find({ role: 'button' })", "button.bounds()"]) {
				expect(await message(code)).toBe(screenshotMiss);
			}
		});

		it("names apps.open on macOS as showing a running app's window, with no window open, and in read-only runs", async () => {
			const mac = new FakeNativeSession();
			mac.backend = "quartz";
			const hint = (await missMessage(desktopWindows, '{ app: "Calendar" }', { native: mac }))
				.split("\n")
				.find(line => line.startsWith('computer.apps.open("Calendar")'));
			expect(hint).toContain("shows a window of it if it runs without one");
			expect(hint).toContain("window: null if none appears");
			expect(await missMessage([], '{ app: "Calendar" }')).toContain('computer.apps.open("Calendar")');
			expect(await missMessage(desktopWindows, '{ app: "Calendar" }', { readOnly: true })).toContain(
				'computer.apps.open("Calendar")',
			);
		});

		it("names the missing selector when called with nothing, and returns the only open window", async () => {
			for (const windows of [desktopWindows, []]) {
				const message = await missMessage(windows, "");
				expect(message.split("\n")[0]).toContain("computer.window() without an id or { app, title } filter");
				expect(message).not.toContain("undefined");
			}
			expect(await worker().value("(await desktop.window()).id")).toBe(windowFixture.id);
		});

		it("lists untitled windows by id after titled ones, as when macOS hides other apps' titles", async () => {
			const blank = (id: string): DesktopWindow => ({
				...windowFixture,
				id,
				app: "Notes",
				title: "",
				focused: false,
			});
			const message = await missMessage(
				[windowFixture, blank("50"), blank("51"), blank("52"), { ...blank("53"), title: "Inbox" }],
				'"404"',
			);
			expect(message.split("\n")).toContain('- Notes: 53 "Inbox", 50 "", 51 "", 1 more');
		});

		it("bounds the listing on a desktop with many apps and long titles", async () => {
			const crowded = Array.from({ length: 40 }, (_, app) =>
				Array.from({ length: 4 }, (_, index) => ({
					...windowFixture,
					id: `${app}-${index}`,
					app: `App ${String(app).padStart(2, "0")}`,
					title: "t".repeat(300),
					focused: false,
				})),
			).flat();
			const message = await missMessage(crowded, '{ app: "Calendar" }');
			expect(message.length).toBeLessThan(5_000);
			expect(message.split("\n").at(-1)).toBe("- 28 more apps with 112 windows");
		});
	});

	it("returns and reports a drag the native side made as a text selection", async () => {
		const native = new FakeNativeSession();
		const { run } = worker(native);
		const drag = () => run('const win = await desktop.window("42"); await win.drag([[1, 2], [30, 2]])');
		native.dragSelection = { start: 7, length: 7, text: "BV-2291", focused: false };
		const selected = await drag();
		expect(payloadOf(selected).returnValue).toEqual(native.dragSelection);
		const [text, ...more] = textsOf(selected);
		expect(more).toEqual([]);
		expect(payloadOf(selected).displays).toHaveLength(1);
		expect(text).toContain(JSON.stringify("BV-2291"));
		expect(text).toContain("accessibility");
		expect(text).toContain("no mouse input");
		expect(text).not.toContain("\n");
		native.dragSelection = null;
		expect(payloadOf(await drag())).toMatchObject({ returnValue: undefined, displays: [] });
		// The notice stays one short line, JSON escaping included; the return value keeps the selection whole.
		for (const [selection, full] of [
			["a".repeat(300), "a".repeat(300)],
			["あ".repeat(150), "あ".repeat(150)],
			['"\\\n\t'.repeat(70), '\\"\\\\\\n\\t'.repeat(70)],
		]) {
			native.dragSelection = { start: 0, length: selection.length, text: selection, focused: false };
			const long = await drag();
			expect(payloadOf(long).returnValue).toEqual(native.dragSelection);
			expect(payloadOf(long).displays[0]?.type).toBe("text");
			const longText = textsOf(long)[0] ?? "";
			expect(longText).not.toContain("\n");
			expect(longText.length).toBeLessThan(full.length);
			expect(longText).toContain(full.slice(0, 4));
			expect(longText).not.toContain(full);
		}
	});

	it("reports what a posted drag noted about its outcome", async () => {
		const native = new FakeNativeSession();
		native.dragNote = "the AXSlider reads 56; the path's end would be 75 on a straight-line scale";
		const result = await worker(native).run(
			'const win = await desktop.window("42"); await win.drag([[1, 2], [30, 2]])',
		);
		expect(payloadOf(result).returnValue).toBeUndefined();
		expect(payloadOf(result).displays).toEqual([{ type: "text", text: native.dragNote }]);
	});

	it("resolves numeric window ids, never as titles", async () => {
		const native = new FakeNativeSession();
		native.listWindows = async () => [
			windowFixture,
			{ ...windowFixture, id: "7", app: "Numbers", title: "99", focused: false },
		];
		const { value, error } = worker(native);
		expect(await value("(await desktop.window(42)).id")).toBe("42");
		expect(await value("(await desktop.window({ id: 42 })).id")).toBe("42");
		for (const id of [404, 99]) {
			expect((await error(`await desktop.window(${id})`)).message.split("\n")[0]).toStartWith(
				`window ${id} is not listed`,
			);
		}
	});

	it("prefers exact app names across all windows and keeps substring ambiguity otherwise", async () => {
		const native = new FakeNativeSession();
		native.listWindows = async () => [
			{ ...windowFixture, app: "Google Chrome", title: "Home" },
			{ ...windowFixture, id: "7", app: "Google Chrome for Testing", title: "Report" },
			{ ...windowFixture, id: "8", app: "Google Chrome Canary", title: "Report" },
		];
		expect(
			await worker(native).value(
				`const listed = await desktop.windows({ app: "gOoGlE cHrOmE" });
				const selected = await desktop.window({ app: "GOOGLE CHROME", wait: 100 });
				const titled = await desktop.windows({ app: "Google Chrome", title: "Report" });
				let miss; try { await desktop.window({ app: "Google Chrome", title: "Report" }); } catch (error) { miss = error.message; }
				const partial = await desktop.windows({ app: "Chrome" });
				let ambiguous; try { await desktop.window({ app: "Chrome" }); } catch (error) { ambiguous = error.message; }
				return { listed: listed.map(w => w.id), selected: selected.id, titled, miss, partial: partial.length, ambiguous };`,
			),
		).toMatchObject({
			listed: ["42"],
			selected: "42",
			titled: [],
			miss: expect.stringContaining("no window matches"),
			partial: 3,
			ambiguous: expect.stringContaining("multiple windows match"),
		});
	});

	it("keeps an app-filter miss without scanning applications when windows have no process identity", async () => {
		const native = new FakeNativeSession();
		native.listWindows = async () => [{ ...windowFixture, pid: undefined }];
		native.listApplications = async () => {
			throw new Error("inventory must not run");
		};
		expect(
			await worker(native).value(
				'const listed = await desktop.windows({ app: "org.example.missing" }); let miss; try { await desktop.window({ app: "org.example.missing" }); } catch (error) { miss = error.message; } return { listed, miss };',
			),
		).toMatchObject({ listed: [], miss: expect.stringContaining("no window matches") });
	});

	it("caps the listing after filtering, finds a window behind the cap by id or app, and bounds ambiguity", async () => {
		class CrowdedSession extends FakeNativeSession {
			applicationListings = 0;
			override async listApplications() {
				this.applicationListings++;
				return [{ id: "org.example.rear", name: "Rear", path: "/Applications/Rear.app", running: true, pid: 999 }];
			}
			override async listWindows(): Promise<DesktopWindow[]> {
				const front = Array.from({ length: 59 }, (_, index) => ({
					...windowFixture,
					id: String(index + 100),
					app: "Front",
					focused: false,
				}));
				return [...front, { ...windowFixture, id: "999", app: "Rear", pid: 999, focused: false }];
			}
		}
		const native = new CrowdedSession();
		const { value, error } = worker(native);
		expect(
			await value(
				'({ listed: (await desktop.windows()).length, filtered: (await desktop.windows({ app: "ORG.EXAMPLE.REAR" })).map(w => w.id), byId: (await desktop.window(999)).app, byApp: (await desktop.window({ app: "org.example.rear" })).id, byPath: (await desktop.window({ app: "/applications/rear.app" })).id, byName: (await desktop.window({ app: "rear" })).id, named: (await desktop.windows({ app: "rear" })).map(w => w.id) })',
			),
		).toEqual({
			listed: 48,
			filtered: ["999"],
			byId: "Rear",
			byApp: "999",
			byPath: "999",
			byName: "999",
			named: ["999"],
		});
		expect(native.applicationListings).toBe(3);
		const { message } = await error('await desktop.window({ app: "front" })');
		expect(message).toContain("147 Front");
		expect(message).not.toContain("148 Front");
		expect(message).toContain("… 11 more");
	});

	it("returns plain identity snapshots for rendered handle calls and enforces the derived read-only tier", async () => {
		const native = new FakeNativeSession();
		const { value, error } = worker(native);
		expect(await value(renderComputerCall(chain(["window", "42"])), { readOnly: true })).toEqual({
			id: "42",
			app: "Code",
			title: "Editor",
			pid: 123,
			bounds: { x: 4, y: 5, width: 40, height: 20 },
			focused: true,
		});
		expect(await value(renderComputerCall(chain(["ref", "e1"])), { readOnly: true })).toEqual({
			ref: "e1",
			role: "button",
			nativeRole: "button",
			title: "Save",
			enabled: true,
			focused: false,
			childCount: 0,
		});
		const click = chain(["window", "42"], ["click", 1, 2]);
		await error(renderComputerCall(click), { readOnly: true });
		expect(native.clickCount).toBe(0);
		await value(renderComputerCall(click), { readOnly: isReadOnlyComputerCall(click) });
		expect(native.clickCount).toBe(1);
	});

	it("returns find() results as plain arrays whose element calls name the pick, and gates element doubleClick as exec", async () => {
		const axClicks: unknown[] = [];
		const native = new FakeNativeSession();
		native.axClick = async (ref, opts) => {
			axClicks.push([ref, opts]);
		};
		const { value, error } = worker(native);
		expect(
			await value(renderComputerCall(chain(["window", "42"], ["find", { role: "button" }])), { readOnly: true }),
		).toEqual([expect.objectContaining({ ref: "e1", role: "button" })]);
		const found = '(await (await desktop.window(42)).find({ role: "button" }))';
		expect((await error(`await ${found}.doubleClick()`)).message).toContain(
			"find() returns an array (length 1), not one element, so it has no doubleClick()",
		);
		expect((await error(`${found}.enabled`)).message).toContain(
			"find() returns an array (length 1), not one element, so it has no enabled;",
		);
		const doubleClick = chain(["ref", "e1"], ["doubleClick"]);
		await error(renderComputerCall(doubleClick), { readOnly: true });
		expect(axClicks).toEqual([]);
		await value(renderComputerCall(doubleClick), { readOnly: isReadOnlyComputerCall(doubleClick) });
		expect(axClicks).toEqual([["e1", { count: 2 }]]);
	});

	it("denies async continuations leaked from an ended run the next run's authority", async () => {
		const native = new FakeNativeSession();
		const { value } = worker(native);
		// Run 1 (exec) leaks a promise continuation that clicks once triggered. The continuation is registered inside
		// run 1's async context, so it must retain run 1's (aborted) context even when it executes during run 2.
		await value(
			[
				'globalThis.leakWin = await desktop.window("42");',
				"globalThis.leakErr = null;",
				"const { promise: trigger, resolve: fireLeak } = Promise.withResolvers(); globalThis.fireLeak = fireLeak;",
				"globalThis.leakDone = trigger.then(() => globalThis.leakWin.click(1, 1)).catch(err => { globalThis.leakErr = String(err); });",
				'"armed"',
			].join("\n"),
		);
		// Run 2 (exec) fires the leaked continuation; the click must fail with run 1's abort, not borrow run 2's policy.
		expect(String(await value("globalThis.fireLeak(); await globalThis.leakDone; globalThis.leakErr"))).toContain(
			"Computer run ended",
		);
		expect(native.clickCount).toBe(0);
	});

	it("refuses an empty menu path before anything is sent", async () => {
		const result = await worker().value(
			'const el = await (await desktop.window("42")).ref("e1"); return await el.press({ menu: [] }).then(() => "sent", error => error.message)',
		);
		expect(result).not.toBe("sent");
		expect(result).toContain("menu path");
	});

	it("answers capabilities without a prior run, creating the native session once when a run races it on a cold worker", async () => {
		const transport = new MemoryTransport();
		let creations = 0;
		const release = Promise.withResolvers<void>();
		// Async factory reproduces the real `import(...)` suspension so both handlers reach session creation before it resolves.
		new ComputerWorkerCore(transport, async () => {
			creations += 1;
			await release.promise;
			return new FakeNativeSession();
		});
		const run = startRun(transport, "42", { readOnly: true });
		transport.inbound({ type: "capabilities", id: "race-caps", session: snapshot(true), escape: escapeScope() });
		release.resolve();
		expect((await run).ok).toBe(true);
		const reply = await transport.next("capabilities", message => message.id === "race-caps");
		expect(reply.ok && reply.capabilities).toEqual(capabilities);
		expect(creations).toBe(1);
	});

	// The CLI host buffers the supervisor's messages until the computer worker module binds its handler, then replays
	// them inside `onMessage`. If a close queued there broke the core, the worker would die of an unhandled rejection
	// and the supervisor would wait out its close timeout for a `closed` that never comes.
	it("answers a close replayed before the constructor returns, and a run queued behind it as closed", async () => {
		const port = new EventEmitter();
		const inbox = installWorkerInbox(port);
		// The core binds this inbox through its transport; leave none pending for a later worker in this process.
		consumeWorkerInbox();
		port.emit("message", { type: "close" } satisfies ComputerWorkerInbound);
		port.emit("message", {
			type: "run",
			id: "after-close",
			code: "1",
			timeoutMs: 1_000,
			session: snapshot(),
			escape: escapeScope(),
		} satisfies ComputerWorkerInbound);

		const outbound: ComputerWorkerOutbound[] = [];
		const events: string[] = [];
		const fatal: unknown[] = [];
		const settled = Promise.withResolvers<void>();
		const onFatal = (reason: unknown): void => {
			fatal.push(reason);
			settled.resolve();
		};
		process.on("unhandledRejection", onFatal);
		process.on("uncaughtException", onFatal);
		try {
			new ComputerWorkerCore(
				{
					send(message) {
						outbound.push(message);
						events.push(message.type);
					},
					onMessage(handler) {
						const unbind = inbox.bind(data => handler(data as ComputerWorkerInbound));
						return () => {
							events.push("unsubscribe");
							unbind();
						};
					},
					close() {
						events.push("close");
						settled.resolve();
					},
				},
				() => new FakeNativeSession(),
			);
			await settled.promise;
			// Nothing marks the end of what a closed core might still send, so wait out several macrotasks.
			await Bun.sleep(100);
		} finally {
			process.off("unhandledRejection", onFatal);
			process.off("uncaughtException", onFatal);
		}

		expect(fatal.map(String)).toEqual([]);
		// The supervisor terminates the worker once `closed` arrives, so it must go out before the transport closes.
		expect(events.filter(event => event === "closed" || event === "close")).toEqual(["closed", "close"]);
		expect(events.filter(event => event === "unsubscribe")).toEqual(["unsubscribe"]);
		expect(outbound.filter(message => message.type === "result")).toMatchObject([
			{ id: "after-close", ok: false, error: { message: "Computer worker is closed" } },
		]);
	});
});

const CLICK = call(["window", "42"], ["click", 1, 2]);

/** A real supervisor, worker and prelude over a native session whose Escape stops the host reads, as it does natively. */
function escapeHarness() {
	const native = new EscapeNativeSession();
	const ownerId = `escape-owner-${crypto.randomUUID()}`;
	const session: ToolSession = { ...toolSession(), getEvalKernelOwnerId: () => ownerId };
	const runListeners = new Set<() => void>();
	const sent = {
		types: [] as string[],
		onRun(listener: () => void) {
			runListeners.add(listener);
			return () => runListeners.delete(listener);
		},
	};
	const host = supervisor(
		() => {
			const live = liveWorker(native);
			return {
				...live,
				send: message => {
					sent.types.push(message.type);
					live.send(message);
					if (message.type === "run") for (const listener of runListeners) listener();
				},
			};
		},
		{ session, escape: { read: () => native.escapeStops, forget: () => {} } },
	);
	cleanups.push(registerComputerController(ownerId, host));
	const prelude = createComputerPrelude(session, () => host);
	return { native, prelude, sent, ownerId, context: { session, toolCallId: "escape-stop" } };
}

function confirmationContext(confirm: NonNullable<AgentToolContext["ui"]>["confirm"]): AgentToolContext {
	return { hasUI: true, ui: { confirm } } as AgentToolContext;
}

const acquire = (reason: string) => `return await desktop.control.acquire({ reason: ${JSON.stringify(reason)} })`;
const controlState = async (host: ComputerSupervisor) =>
	(await host.run("return await desktop.control.state()", 2_000, snapshot(true))).returnValue;

describe("expanded computer APIs", () => {
	it("never substitutes an allow policy, provider refusal or remote dialog for local audio consent", async () => {
		const native = new FakeNativeSession();
		native.features.systemAudio = true;
		const record = vi.fn(async () => Buffer.alloc(48));
		native.systemAudioRecord = record;
		const session = toolSession({ "tools.approval": { "computer.systemAudio": "allow" } });
		const host = supervisor(() => liveWorker(native), { session });
		const code = `return await desktop.systemAudio.record({purpose:"Measure startup chime",durationMs:10,maxBytes:48})`;
		await expect(host.run(code, 2000, snapshot(true))).rejects.toThrow("read-only");
		await expect(host.run(code, 2000, snapshot())).rejects.toThrow("no-ui");
		const deny = vi.fn(async () => false);
		await expect(host.run(code, 2000, snapshot(), undefined, confirmationContext(deny))).rejects.toThrow("denied");
		expect(deny.mock.calls).toHaveLength(1);
		const remote = supervisor(() => liveWorker(native), { session: { ...session, tuiTranscript: false } });
		const remoteYes = vi.fn(async () => true);
		await expect(remote.run(code, 2000, snapshot(), undefined, confirmationContext(remoteYes))).rejects.toThrow(
			"no-ui",
		);
		expect(remoteYes).not.toHaveBeenCalled();
		const unchecked: AgentToolContext = {
			...confirmationContext(remoteYes),
			toolCall: {
				batchId: "unchecked",
				index: 0,
				total: 1,
				toolCalls: [],
				providerMetadata: {
					type: "computer",
					providerItemId: "unchecked",
					actions: [],
					pendingSafetyChecks: [{ id: "pending" }],
				},
			},
		};
		await expect(host.run(code, 2000, snapshot(), undefined, unchecked)).rejects.toThrow("provider safety");
		expect(record).not.toHaveBeenCalled();

		const consent = confirmationContext(async (_title, message) => {
			expect(message).toContain("all system output from all apps");
			expect(message).toContain("10 ms");
			expect(message).toContain("48");
			expect(message).toContain("Measure startup chime");
			return true;
		});
		expect((await host.run(code, 2000, snapshot(), undefined, consent)).returnValue).toEqual({
			scope: "system-output",
			mimeType: "audio/wav",
			byteLength: 48,
		});
		expect(record).toHaveBeenCalledWith("system-output", 10, 48, true);
	});

	it("does not replace a file that appears after the audio save dialog opens", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wav-fixture-"));
		const destination = path.join(dir, "clip.wav");
		cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
		const native = new FakeNativeSession();
		native.features.systemAudio = true;
		const bytes = Buffer.alloc(48, 42);
		native.systemAudioRecord = async () => bytes;
		const host = supervisor(() => liveWorker(native));
		const confirm = confirmationContext(async (_title, message) => {
			expect(message).toContain(path.basename(destination));
			await fs.writeFile(destination, "other file");
			return true;
		});
		const options = { purpose: "Save fixture", durationMs: 1, maxBytes: 48, saveTo: destination };
		await expect(
			host.run(
				`return desktop.systemAudio.record(${JSON.stringify(options)})`,
				2000,
				snapshot(),
				undefined,
				confirm,
			),
		).rejects.toThrow();
		expect(await fs.readFile(destination, "utf8")).toBe("other file");
		expect(await fs.readdir(dir)).toEqual(["clip.wav"]);
		expect(bytes.every(byte => byte === 0)).toBe(true);
	});

	it("creates, edits and renders a window annotation without capture, control or consent", async () => {
		const native = withCanvasBasis(new FakeNativeSession());
		native.capture = vi.fn(native.capture.bind(native));
		native.captureScoped = vi.fn(native.captureScoped);
		const scene = vi.fn(async (_target: string, _basis: string, json: string) => {
			const { op } = JSON.parse(json);
			return {
				ids: op === "create" ? [7] : [],
				canvases: [],
				...(op === "render" ? { pixels: Uint8Array.of(1, 2, 3, 4), format: "rgba" } : {}),
			};
		});
		native.canvasScene = scene;
		const confirm = vi.fn(async () => false);
		const host = supervisor(() => liveWorker(native));
		const { returnValue, screenshots } = await host.run(
			`const w=await desktop.window(42);
			const basis=await w.canvasBasis();
			const {ids:[canvas]}=await w.canvas(basis.basisId,{op:"create"});
			await w.canvas(basis.basisId,{op:"add",canvas,mark:{kind:"line",points:[[0,0],[2,3]]}});
			const {dataBase64}=await w.renderCanvas(basis.basisId,canvas,{format:"rgba",includePixels:true});
			return {basis,dataBase64}`,
			2000,
			snapshot(),
			undefined,
			confirmationContext(confirm),
		);
		expect(returnValue).toEqual({ basis: { basisId: "geometry-1", width: 40, height: 20 }, dataBase64: "AQIDBA==" });
		expect(screenshots).toEqual([]);
		expect(native.canvasBasis).toHaveBeenCalledWith("42", { windowId: "42", pid: 123, app: "Code", title: "Editor" });
		expect(scene.mock.calls.map(([target, basis, json]) => [target, basis, JSON.parse(json)])).toEqual([
			["42", "geometry-1", { op: "create" }],
			[
				"42",
				"geometry-1",
				{
					op: "add",
					canvas: 7,
					mark: {
						kind: "line",
						points: [
							[0, 0],
							[2, 3],
						],
					},
				},
			],
			["42", "geometry-1", { op: "render", canvas: 7, preview: false, format: "rgba" }],
		]);
		expect(confirm).not.toHaveBeenCalled();
		expect(native.capture).not.toHaveBeenCalled();
		expect(native.captureScoped).not.toHaveBeenCalled();
		expect(native.acquireCount).toBe(0);
	});

	it("does not accept geometry on another window, in observation-only helpers, or after replacement", async () => {
		const native = withCanvasBasis(new FakeNativeSession());
		native.listWindows = async () => [windowFixture, { ...windowFixture, id: "43" }];
		const { error } = worker(native);
		const basis = `const w=await desktop.window(42); const {basisId}=await w.canvasBasis();`;
		for (const use of [
			'return (await desktop.window(43)).canvas(basisId,{op:"create"})',
			'return w.gesture(basisId,{purpose:"Move",steps:[{op:"start",x:1,y:2}]})',
			'return w.frames(basisId,{purpose:"Review",count:1})',
			'return w.paste(basisId,{purpose:"Paste",reference:"e3",format:"text",content:"hi"})',
			'return w.viewerScreenshot(basisId,{purpose:"Review"})',
			"await w.canvasBasis(); return w.canvases(basisId)",
		]) {
			expect((await error(`${basis} ${use}`)).message).toContain("StaleObservation");
		}
	});

	it("keeps delivered observations and canvas bases usable side by side", async () => {
		const native = withCanvasBasis(new FakeNativeSession());
		native.features.canvas = true;
		const scene = vi.fn<NativeDesktopSession["canvasScene"]>(async () => ({ canvases: [], ids: [] }));
		native.canvasScene = scene;
		const host = supervisor(() => liveWorker(native));
		await host.run(
			`const w=await desktop.window(42);
			const {basisId}=await w.canvasBasis();
			const {observationId}=await w.captureScoped({purpose:"Review editor",silent:true});
			await w.canvases(basisId); await w.canvasBasis(); await w.canvases(observationId)`,
			2000,
			snapshot(true),
			undefined,
			confirmationContext(async () => true),
		);
		expect(scene).toHaveBeenCalledWith("42", "geometry-1", '{"op":"list"}');
		expect(scene).toHaveBeenCalledWith("42", "f1", '{"op":"list"}');
	});

	it("presents a geometry scene without control or a prompt, while captures still need consent", async () => {
		const native = withCanvasBasis(new FakeNativeSession());
		native.features.overlay = true;
		native.captureScoped = vi.fn(native.captureScoped);
		native.presentCanvas = vi.fn(async () => undefined);
		native.dismissCanvas = async () => undefined;
		const host = supervisor(() => liveWorker(native));
		const deny = vi.fn(async () => false);
		const run = (code: string) =>
			host.run(`const w=await desktop.window(42); ${code}`, 2000, snapshot(), undefined, confirmationContext(deny));
		for (const silent of [true, false]) {
			await expect(
				run(`await w.canvasBasis(); await w.captureScoped({purpose:"Review",silent:${silent}})`),
			).rejects.toThrow("denied");
		}
		expect(native.captureScoped).not.toHaveBeenCalled();
		const { returnValue } = await run(
			`const {basisId}=await w.canvasBasis(); const shown=await w.presentCanvas(basisId,7,{durationMs:1}); return [basisId, shown, await w.presentCanvas(basisId,7)]`,
		);
		const [shownBasis, shown, defaulted] = returnValue as [string, unknown, unknown];
		expect(native.presentCanvas).toHaveBeenCalledWith("42", shownBasis, 7, false, 1);
		expect(shown).toEqual({ canvas: 7, presented: true, durationMs: 1 });
		expect(defaulted).toEqual({ canvas: 7, presented: true, durationMs: 60_000 });
		expect(deny).toHaveBeenCalledTimes(2);
	});

	it("releases task control without cancelling a completed turn's canvas, but honours explicit revocation", async () => {
		const native = withCanvasBasis(new FakeNativeSession());
		native.features.overlay = true;
		native.presentCanvas = async () => undefined;
		native.canvasScene = async () => ({ canvases: [], ids: [] });
		const host = supervisor(() => liveWorker(native));
		native.controlActive = true;
		const { returnValue: basis } = await host.run(
			`const w = await desktop.window(42);
			const {basisId} = await w.canvasBasis();
			await w.presentCanvas(basisId, 7);
			return basisId`,
			2000,
			snapshot(),
		);
		const list = () =>
			host.run(`return await (await desktop.window(42)).canvases(${JSON.stringify(basis)})`, 2000, snapshot());
		await host.revokeControl({ preserveCanvas: true });
		expect(native.controlActive).toBe(false);
		expect(native.cancelCount).toBe(0);
		expect((await list()).returnValue).toEqual({ canvases: [], ids: [] });
		await host.revokeControl();
		expect(native.cancelCount).toBe(1);
		await expect(list()).rejects.toThrow("StaleObservation");
	});

	it("keeps a live presentation editable and dismisses it before any local confirmation", async () => {
		const native = withCanvasBasis(new FakeNativeSession());
		native.features.overlay = true;
		const events: string[] = [];
		native.presentCanvas = vi.fn(async () => {
			events.push("present");
			return undefined;
		});
		native.dismissCanvas = async () => {
			events.push("dismiss");
			return undefined;
		};
		native.canvasScene = vi.fn(async () => {
			events.push("edit");
			return { canvases: [] };
		}) as unknown as NativeDesktopSession["canvasScene"];
		const host = supervisor(() => liveWorker(native));
		const confirm = vi.fn(async () => {
			events.push("confirm");
			return false;
		});
		await expect(
			host.run(
				`const w=await desktop.window(42); const {basisId}=await w.canvasBasis();
				await w.presentCanvas(basisId,7);
				await w.canvas(basisId,{op:"addMany",canvas:7,marks:[{kind:"box",x:1,y:1,width:4,height:4}]});
				await w.captureScoped({purpose:"Review",silent:true})`,
				2000,
				snapshot(),
				undefined,
				confirmationContext(confirm),
			),
		).rejects.toThrow("denied");
		expect(native.presentCanvas).toHaveBeenCalledWith("42", expect.any(String), 7, false, undefined);
		expect(events.slice(0, 4)).toEqual(["present", "edit", "dismiss", "confirm"]);
	});

	it("exposes every scoped window method to Python and forwards live presentation options", async () => {
		const native = withCanvasBasis(new FakeNativeSession());
		native.features.overlay = true;
		native.presentCanvas = vi.fn(async () => undefined);
		native.dismissCanvas = async () => undefined;
		const methods = [
			"canvasBasis",
			"captureScoped",
			"frames",
			"canvas",
			"canvases",
			"renderCanvas",
			"presentCanvas",
			"gesture",
			"startGesture",
			"advanceGesture",
			"refreshGesture",
			"finishGesture",
			"paste",
			"viewerScreenshot",
			"ax_delta",
		];
		const py = await pyWorker(native)([
			"w=await computer.window(42)",
			`print([m for m in ${JSON.stringify(methods)} if not callable(getattr(w, m, None))])`,
			"b=(await w.canvasBasis())['basisId']",
			"print(await w.presentCanvas(b, 7, durationMs=1500, preview=True))",
			"await computer.dismissCanvas()",
		]);
		expect(py.exitCode).toBe(0);
		expect(py.output).toContain("[]");
		expect(py.output).toContain("{'canvas': 7, 'presented': True, 'durationMs': 1500}");
		expect(native.presentCanvas).toHaveBeenCalledWith("42", expect.any(String), 7, true, 1500);
	});

	it("closes a scoped feed on interruption and cannot reopen it with a caller-invented observation", async () => {
		const native = new FakeNativeSession();
		native.features.rawWindowFeed = true;
		const scoped = native.captureScoped;
		native.captureScoped = async (target, caps) => ({
			...(await scoped(target, caps)),
			observationId: "isolated-1",
			acquiredMs: 7,
		});
		const reading = Promise.withResolvers<void>();
		const frame = Promise.withResolvers<never>();
		let closed = false;
		const open = vi.fn(async () => ({
			next: async () => {
				reading.resolve();
				return frame.promise;
			},
			close: () => {
				closed = true;
				frame.reject(new Error("feed closed"));
			},
		}));
		native.openFrameFeed = open;
		const host = supervisor(() => liveWorker(native));
		const consent = confirmationContext(async () => true);
		const prefix = "const w = await desktop.window(42); ";
		const options = '{purpose:"Review movement",count:2}';
		await expect(
			host.run(`${prefix} return w.frames("invented", ${options})`, 2000, snapshot(true), undefined, consent),
		).rejects.toThrow("StaleObservation");
		expect(open).not.toHaveBeenCalled();
		const observe = () =>
			host.run(
				`${prefix} return w.captureScoped({purpose:"Review editor",silent:true})`,
				2000,
				snapshot(true),
				undefined,
				consent,
			);
		await observe();
		await expect(
			host.run(
				`${prefix} return w.frames("isolated-1",{purpose:"Read pixels",count:1,includePixels:true})`,
				2000,
				snapshot(true),
			),
		).rejects.toThrow("no-ui");
		expect(open).not.toHaveBeenCalled();
		await observe();
		const abort = new AbortController();
		const pending = host.run(
			`${prefix} return w.frames("isolated-1", ${options})`,
			2000,
			snapshot(true),
			abort.signal,
			consent,
		);
		await reading.promise;
		abort.abort();
		await expect(pending).rejects.toThrow();
		expect(closed).toBe(true);
		await expect(
			host.run(`${prefix} return w.frames("isolated-1", ${options})`, 2000, snapshot(true), undefined, consent),
		).rejects.toThrow("StaleObservation");
		expect(open).toHaveBeenCalledTimes(1);
	});

	it("supports plain text without richPaste, requires exact paste consent, and sends the reviewed snapshot only", async () => {
		const native = new FakeNativeSession();
		native.features.richPaste = false;
		native.features.pasteFormats = ["text"];
		const scoped = native.captureScoped;
		native.captureScoped = async (target, caps) => ({ ...(await scoped(target, caps)), observationId: "p1" });
		const paste = vi.fn(async () => ({ delivery: "accepted", clipboard: "untouched" }));
		native.paste = paste;
		const host = supervisor(() => liveWorker(native));
		const run = (expression: string, ui: AgentToolContext) =>
			host.run(`const w=await desktop.window(42); ${expression}`, 2000, snapshot(), undefined, ui);
		const yes = confirmationContext(async () => true);
		const establish = async () => {
			await run(acquire("Edit one field"), yes);
			await run('return w.captureScoped({purpose:"Inspect the editor",silent:true})', yes);
		};
		const effect = `const opts={purpose:"Insert greeting",reference:"e3",format:"text",content:"Hello"}; const write=w.paste("p1",opts);return await write;`;
		await establish();
		await expect(
			run('return w.paste("p1",{purpose:"Insert markup",reference:"e3",format:"html",content:"<b>Hello</b>"})', yes),
		).rejects.toThrow("Unsupported: html paste");
		expect(paste).not.toHaveBeenCalled();
		await establish();
		await expect(
			run(
				effect,
				confirmationContext(async (_title, message) => {
					expect(message).toContain('"id":"42"');
					expect(message).toContain('"pid":123');
					expect(message).toContain('"e3"');
					expect(message).toContain('"Hello"');
					return false;
				}),
			),
		).rejects.toThrow("denied");
		expect(paste).not.toHaveBeenCalled();
		await establish();
		const accepted = await run(
			`let reads=0;
			return w.paste("p1",{purpose:"Insert greeting",reference:"e3",format:"text",get content(){return ++reads===1?"Hello":"swapped"}})`,
			confirmationContext(async (_title, message) => {
				expect(message).toContain('"Hello"');
				return true;
			}),
		);
		expect(accepted.returnValue).toEqual({ delivery: "accepted", clipboard: "untouched" });
		expect(paste).toHaveBeenCalledWith("42", "p1", "e3", "text", "Hello");
	});

	it("does not expose another owner's pixels or accept their observation after approval", async () => {
		const native = new FakeNativeSession();
		const captured = native.captureScoped;
		native.captureScoped = async (target, caps, expectedOwner) => {
			expect(expectedOwner).toMatchObject({ pid: 123, title: "Editor", app: "Code" });
			const frame = await captured(target, caps, expectedOwner);
			return { ...frame, observationOwner: { ...frame.observationOwner!, pid: 999, title: "Different window" } };
		};
		const host = supervisor(() => liveWorker(native));
		const yes = confirmationContext(async () => true);
		await expect(
			host.run(
				`return (await desktop.window(42)).captureScoped({purpose:"Review editor"})`,
				2000,
				snapshot(true),
				undefined,
				yes,
			),
		).rejects.toThrow("isolated usable full frame");
		await expect(
			host.run(
				`return (await desktop.window(42)).frames("f1",{count:1,purpose:"Inspect"})`,
				2000,
				snapshot(true),
				undefined,
				yes,
			),
		).rejects.toThrow("StaleObservation");
	});

	it("never opens an unapproved remote viewer and revokes a scoped binding on capture failure", async () => {
		const native = new FakeNativeSession();
		native.features.viewer = true;
		const scoped = native.captureScoped;
		native.captureScoped = async (target, caps) => ({ ...(await scoped(target, caps)), observationId: "viewer-f" });
		const bind = vi.fn(async () => ({
			bindingId: "binding-1",
			target: "42",
			ownerPid: 123,
			viewer: "fixture",
			title: "Editor",
		}));
		const revoke = vi.fn(async () => undefined);
		native.bindViewer = bind;
		native.revokeViewer = revoke;
		native.captureViewer = async () => {
			throw new Error("Viewer disconnected");
		};
		const host = supervisor(() => liveWorker(native));
		const shot = `const w=await desktop.window(42);return w.captureScoped({purpose:"Inspect the displayed remote session",silent:true})`;
		const remote = `const w=await desktop.window(42);return w.viewerScreenshot("viewer-f",{purpose:"Read connection status"})`;
		const yes = confirmationContext(async () => true);
		await host.run(shot, 2000, snapshot(true), undefined, yes);
		await expect(host.run(remote, 2000, snapshot(true))).rejects.toThrow("no-ui");
		expect(bind).not.toHaveBeenCalled();
		await host.run(shot, 2000, snapshot(true), undefined, yes);
		await expect(host.run(remote, 2000, snapshot(true), undefined, yes)).rejects.toThrow("Viewer disconnected");
		expect(bind).toHaveBeenCalledWith("42", "viewer-f", 123, "Editor");
		expect(revoke).toHaveBeenCalledWith("binding-1");
	});

	it("routes AX delta baselines and native results through both shipped preludes", async () => {
		const native = new FakeNativeSession();
		native.features.axDelta = true;
		native.axSnapshotDelta = async (target, baseline, options) => {
			if (target !== "42" || options?.maxNodes !== 12) throw new Error("Wrong window or limits");
			if (baseline != null && baseline !== "g1") throw new Error("StaleRef");
			return {
				windowId: target,
				generation: baseline ? "g2" : "g1",
				baseline: baseline ?? undefined,
				complete: true,
				inserted: [],
				changed: [],
				removed: baseline ? ["e3"] : [],
				moved: [],
			};
		};
		const js = jsWorker(native);
		expect(
			await js(
				`(async () => {const w=await computer.window(42);const a=await w.axDelta(null,{maxNodes:12});return (await w.axDelta(a.generation,{maxNodes:12})).removed})()`,
			),
		).toEqual(["e3"]);
		const py = await pyWorker(native)([
			"w=await computer.window(42)",
			"a=await w.ax_delta(maxNodes=12)",
			"print((await w.ax_delta(a['generation'], maxNodes=12))['removed'])",
		]);
		expect(py.exitCode).toBe(0);
		expect(py.output).toContain("['e3']");
	});

	it("retains only approved gesture steps across observations and releases authority on revoke", async () => {
		const native = new FakeNativeSession();
		native.features.gestures = true;
		native.controlActive = true;
		let generation = 0;
		const scoped = native.captureScoped;
		native.captureScoped = async (target, caps) => ({
			...(await scoped(target, caps)),
			observationId: `f${++generation}`,
			acquiredMs: generation,
		});
		const sent: unknown[] = [];
		native.gesture = async (target, frame, step) => {
			sent.push([target, frame, step.op, step.x, step.y]);
			return { handle: "drag-1", status: step.op === "startDrag" ? "ready" : "submitted" };
		};
		const host = supervisor(() => liveWorker(native));
		const confirm = confirmationContext(async () => true);
		const run = async (expr: string) =>
			(
				await host.run(
					`const w = await desktop.window(42); return await ${expr}`,
					2000,
					snapshot(),
					undefined,
					confirm,
				)
			).returnValue;
		await run('w.captureScoped({purpose:"Move test object",silent:true})');
		await run(
			'w.startGesture("f1",{purpose:"Move test object",steps:[{op:"startDrag",x:2,y:3},{op:"advance",x:4,y:5}]})',
		);
		await run('w.refreshGesture("drag-1",{silent:true})');
		await run('w.advanceGesture("drag-1")');
		expect(sent).toEqual([
			["42", "f1", "startDrag", 2, 3],
			["42", "f2", "rebindObservation", undefined, undefined],
			["42", "f2", "advance", 4, 5],
		]);
		await host.revokeControl();
		await expect(run('w.advanceGesture("drag-1")')).rejects.toThrow("InvalidGesture");
		expect(sent).toHaveLength(3);
	});

	it.each([true, false])(
		"requires an actual live approval answer (%s), retaining only approved mode across helpers",
		async approved => {
			const native = new FakeNativeSession();
			const session = toolSession();
			const host = supervisor(() => liveWorker(native), { session });
			const prelude = createComputerPrelude(session, () => host);
			const answer = Promise.withResolvers<boolean>();
			const shown = Promise.withResolvers<void>();
			const context = confirmationContext(async (_title, reason, options) => {
				expect(reason).toContain("Edit the target");
				expect(reason).toContain("Use the host interrupt");
				expect(options?.signal).toBeInstanceOf(AbortSignal);
				shown.resolve();
				return await answer.promise;
			});
			const acquiring = prelude.invoke(call(["control.acquire", { reason: "Edit the target" }]), {
				session,
				toolCallId: "live-human-approval",
				context,
			});
			await shown.promise;
			expect(native.acquireCount).toBe(0);
			answer.resolve(approved);
			expect((await acquiring).details).toMatchObject({
				value: approved ? { active: true } : { active: false, reason: "denied" },
			});
			expect(await controlState(host)).toEqual({ active: approved });
			expect(native.acquireCount).toBe(approved ? 1 : 0);
			await host.run(
				"const win = await desktop.window(42); await win.click(1, 2); await win.click(1, 2, { takeover: false }); await win.click(1, 2, { takeover: true }); await win.move(1, 2); await win.move(1, 2, { takeover: true });",
				2000,
				snapshot(),
			);
			// The grant never fills in an omitted takeover; only the call decides.
			expect(native.takeovers).toEqual([undefined, false, true, undefined, true]);
			await host.revokeControl();
			expect(native.controlActive).toBe(false);
			expect(await controlState(host)).toEqual({ active: false });
		},
	);

	it("denies headless control and ignores a late yes after cancellation", async () => {
		const native = new FakeNativeSession();
		const host = supervisor(() => liveWorker(native));
		expect((await host.run(acquire("Headless"), 2000, snapshot())).returnValue).toEqual({
			active: false,
			reason: "no-ui",
		});
		expect(native.acquireCount).toBe(0);
		const answer = Promise.withResolvers<boolean>();
		const shown = Promise.withResolvers<void>();
		const abort = new AbortController();
		const pending = host.run(
			acquire("Cancelled"),
			2000,
			snapshot(),
			abort.signal,
			confirmationContext(async () => {
				shown.resolve();
				return await answer.promise;
			}),
		);
		await shown.promise;
		abort.abort();
		answer.resolve(true);
		await expect(pending).rejects.toThrow();
		expect(native.acquireCount).toBe(0);
		expect(native.controlActive).toBe(false);
	});

	const yolo = { "tools.approvalMode": "yolo", "tools.approval": { computer: "allow" } };
	it.each([
		[{ "tools.approval": { "computer.control": "allow" } }, false, undefined, { active: false, reason: "no-ui" }],
		[{ "tools.approval": { "computer.control": "deny" } }, false, undefined, { active: false, reason: "denied" }],
		[{ "tools.approval": { "computer.control": "deny" } }, true, undefined, { active: false, reason: "denied" }],
		// Neither the approval mode nor the computer policy grants foreground control.
		[yolo, false, false, { active: false, reason: "no-ui" }],
		[yolo, false, true, { active: false, reason: "no-ui" }],
	] as const)(
		"answers control.acquire under %j (UI: %s, auto-approve: %s) without asking",
		async (settings, hasUI, autoApprove, expected) => {
			const native = new FakeNativeSession();
			const session = toolSession(settings);
			const host = supervisor(() => liveWorker(native), { session });
			const confirm = vi.fn(async () => true);
			const context = hasUI
				? { ...confirmationContext(confirm), settings: session.settings }
				: ({ hasUI: false, autoApprove, settings: session.settings } as AgentToolContext);
			expect((await host.run(acquire("Policy"), 2_000, snapshot(), undefined, context)).returnValue).toEqual(
				expected,
			);
			expect(confirm).not.toHaveBeenCalled();
			expect(native.controlActive).toBe(expected.active);
			expect(native.acquireCount).toBe(expected.active ? 1 : 0);
		},
	);

	it.each([
		["settles when its dialog closes", true],
		["ignores the close", false],
	])("closes an unanswered control prompt before the run times out, when the UI %s", async (_label, settles) => {
		const native = new FakeNativeSession();
		const host = supervisor(() => liveWorker(native));
		const lateAnswer = Promise.withResolvers<boolean>();
		let closedAfterMs: number | undefined;
		const result = await host.run(
			acquire("Nobody is here"),
			2_000,
			snapshot(),
			undefined,
			confirmationContext(async (_title, _reason, options) => {
				const shown = performance.now();
				options?.signal?.addEventListener("abort", () => {
					closedAfterMs = performance.now() - shown;
					if (settles) lateAnswer.resolve(false);
				});
				return await lateAnswer.promise;
			}),
		);
		expect(result.returnValue).toEqual({ active: false, reason: "unanswered" });
		// The prompt closed before the 2 s run timed out, leaving a quarter of it to the script.
		expect(closedAfterMs).toBeGreaterThan(1_000);
		expect(closedAfterMs).toBeLessThan(2_000);
		// A yes after the prompt closed grants nothing.
		lateAnswer.resolve(true);
		expect(await controlState(host)).toEqual({ active: false });
		expect(native.acquireCount).toBe(0);
	});

	it("answers unanswered without a prompt when the run has no time left to wait", async () => {
		const native = new FakeNativeSession();
		const host = supervisor(() => liveWorker(native));
		const confirm = vi.fn(async () => true);
		// 400 ms remain of the 2 s run, less than the quarter (500 ms) a prompt must leave the script.
		const code = `await wait(1_600); ${acquire("Too late")}`;
		const result = await host.run(code, 2_000, snapshot(), undefined, confirmationContext(confirm));
		expect(result.returnValue).toEqual({ active: false, reason: "unanswered" });
		expect(confirm).not.toHaveBeenCalled();
		expect(native.acquireCount).toBe(0);
	});

	it("revokes an acquired grant on worker error and disposal", async () => {
		const native = new FakeNativeSession();
		const host = supervisor(() => liveWorker(native));
		const context = confirmationContext(async () => true);
		await host.run(acquire("Test task"), 2000, snapshot(), undefined, context);
		await expect(host.run('throw new Error("stop")', 2000, snapshot())).rejects.toThrow("stop");
		expect(native.controlActive).toBe(false);
		await host.run(acquire("New task"), 2000, snapshot(), undefined, context);
		await host.close();
		expect(native.controlActive).toBe(false);
		expect(native.closeCount).toBe(1);
	});

	it("refuses computer use after the user's Escape until their next message, and not after a host abort", async () => {
		const { native, prelude, sent, ownerId, context } = escapeHarness();
		await prelude.invoke(CLICK, context);
		const abort = new AbortController();
		const runSent = Promise.withResolvers<void>();
		const unsubscribe = sent.onRun(runSent.resolve);
		const hung = prelude.invoke({ action: "run", code: "await wait(5_000)" }, { ...context, signal: abort.signal });
		await runSent.promise;
		unsubscribe();
		const cancels = native.cancelCount;
		abort.abort();
		await expect(hung).rejects.toThrow();
		expect(native.cancelCount).toBeGreaterThan(cancels);
		await prelude.invoke(CLICK, context);
		expect(native.clickCount).toBe(2);

		native.escapeOnClick = true;
		await expect(prelude.invoke(CLICK, context)).rejects.toThrow(ESCAPE_STOPPED_MESSAGE);
		const sentAfterStop = sent.types.length;
		for (const parameters of [CLICK, { action: "run", code: "return 1" }, { action: "capabilities" }]) {
			await expect(prelude.invoke(parameters, context)).rejects.toThrow("the user pressed Escape");
		}
		expect(sent.types.length).toBe(sentAfterStop);
		expect(native.clickCount).toBe(2);

		resumeComputerUseForOwner(ownerId);
		await prelude.invoke(CLICK, context);
		expect(native.clickCount).toBe(3);
	});

	it("says a call that finished sent its input when the user's Escape lands as it returns", async () => {
		const native = new FakeNativeSession();
		native.click = async function (this: FakeNativeSession) {
			this.clickCount += 1;
			// Every event went out; the Escape lands in the call's tail, before it returns.
			this.escapeStops = 1;
		};
		const result = await worker(native).run("await (await desktop.window(42)).click(1, 2)");
		expect(native.clickCount).toBe(1);
		expect(result.ok ? result.payload.returnValue : result.error).toMatchObject({
			isAbort: false,
			message: ESCAPE_AFTER_CALL_MESSAGE,
		});
	});

	it("reopens the desktop session after computer.close(), still refusing calls after the user's Escape", async () => {
		const { native, prelude, context } = escapeHarness();
		await prelude.invoke(CLICK, context);
		await prelude.invoke({ action: "close" }, context);
		expect(native.closeCount).toBe(1);
		await prelude.invoke(CLICK, context);
		expect(native.clickCount).toBe(2);
		native.escapeStops += 1;
		await prelude.invoke({ action: "close" }, context);
		await expect(prelude.invoke(CLICK, context)).rejects.toThrow(ESCAPE_REFUSED_MESSAGE);
		expect(native.clickCount).toBe(2);
	});

	it("reports what the stopped operation said, such as a failed restoration, ahead of the stop", async () => {
		const { native, prelude, context } = escapeHarness();
		native.escapeOnClick = true;
		native.escapeError =
			"Cancelled: desktop operation cancelled; input may be partial; restoration also failed: key up for shift was not posted; inspect the desktop before retrying";
		const stopped = prelude.invoke({ action: "run", code: "await (await desktop.window(42)).click(1, 2)" }, context);
		await expect(stopped).rejects.toThrow(`restoration also failed: key up for shift was not posted`);
		await expect(stopped).rejects.toThrow(ESCAPE_STOPPED_MESSAGE);
	});

	it("still words a run as the user's stop when their next message lifted it while the run ended", async () => {
		const { native, prelude, ownerId, context } = escapeHarness();
		native.escapeOnClick = true;
		// The user's message lands while the stopped run is still ending, so the host sees no stop pending.
		native.onEscape = () => resumeComputerUseForOwner(ownerId);
		await expect(
			prelude.invoke({ action: "run", code: "await (await desktop.window(42)).click(1, 2)" }, context),
		).rejects.toThrow(ESCAPE_STOPPED_MESSAGE);
		await prelude.invoke(CLICK, context);
		expect(native.clickCount).toBe(1);
	});

	it("answers a capabilities request while a stopped run is still ending, leaving the refusal to the host", async () => {
		const native = new FakeNativeSession();
		const { transport, run } = worker(native);
		const pending = run("await tool.barrier({})", { id: "stopped-run" });
		const barrier = await transport.next("tool-call", message => message.runId === "stopped-run");
		// The user's Escape lands while the run waits on its tool; the run is not told until its next check.
		native.escapeStops = 1;
		transport.inbound({ type: "capabilities", id: "during-stop", session: snapshot(true), escape: escapeScope() });
		expect((await transport.next("capabilities", message => message.id === "during-stop")).ok).toBe(true);
		transport.inbound({ type: "tool-reply", id: barrier.id, reply: { ok: true, value: null } });
		await pending;
	});

	it("sends nothing more from a run whose script catches the cancelled operation", async () => {
		const { native, prelude, context } = escapeHarness();
		native.escapeOnClick = true;
		const code = `
			const win = await desktop.window(42);
			try { await win.click(1, 2); } catch {}
			for (const next of [() => win.click(1, 2), () => desktop.ref("e1").setValue("x"), () => desktop.capabilities()]) {
				try { await next(); } catch {}
			}
			return 1;`;
		const reads = native.capabilityReads;
		await expect(prelude.invoke({ action: "run", code }, context)).rejects.toThrow(ESCAPE_STOPPED_MESSAGE);
		expect(native.clickCount).toBe(0);
		expect(native.operations).toEqual([]);
		expect(native.capabilityReads).toBe(reads);
	});

	it.each([
		["a clipboard write", 'await desktop.clipboard.write("after");'],
		["a bridged tool call", "await tool.echo({ value: 7 });"],
	])("stops a run before %s after an Escape between native calls", async (_path, effect) => {
		/** The user's Escape lands right after `listWindows` settled and passed its check, while no native call runs. */
		class LateEscapeSession extends FakeNativeSession {
			#readsSinceList: number | undefined;
			constructor() {
				super();
				// The base class declares `escapeStops` as a field, which an accessor override would not shadow.
				Object.defineProperty(this, "escapeStops", {
					get: () => {
						if (this.#readsSinceList === undefined) return 0;
						this.#readsSinceList += 1;
						return this.#readsSinceList > 1 ? 1 : 0;
					},
				});
			}
			override async listWindows(): Promise<DesktopWindow[]> {
				this.#readsSinceList = 0;
				return await super.listWindows();
			}
		}
		const written: string[] = [];
		vi.spyOn(clipboard, "copyToClipboard").mockImplementation(async text => {
			written.push(text);
		});
		const { transport, run } = worker(new LateEscapeSession());
		// Answer a tool call a regression would send, so the run still ends.
		transport.listeners.add(message => {
			if (message.type === "tool-call")
				transport.inbound({ type: "tool-reply", id: message.id, reply: { ok: true, value: null } });
		});
		const result = await run(`await desktop.windows(); ${effect} return 1;`);
		// The worker ends the run with the user's stop, not a bare abort.
		expect(result.ok ? result.payload.returnValue : result.error).toMatchObject({
			isAbort: false,
			message: ESCAPE_STOPPED_MESSAGE,
		});
		expect(written).toEqual([]);
		expect(transport.outbound.filter(message => message.type === "tool-call")).toEqual([]);
	});

	it("starts a clipboard write only once the previous one finished, so its Escape check comes last", async () => {
		// `copyToClipboard` queues a write behind one in flight; an Escape during that wait would follow the check.
		const started: Array<{ text: string; overlapping: boolean }> = [];
		let inFlight = 0;
		vi.spyOn(clipboard, "copyToClipboard").mockImplementation(async text => {
			started.push({ text, overlapping: inFlight > 0 });
			inFlight += 1;
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
			inFlight -= 1;
		});
		await worker().value('await Promise.all([desktop.clipboard.write("first"), desktop.clipboard.write("second")]);');
		expect(started).toEqual([
			{ text: "first", overlapping: false },
			{ text: "second", overlapping: false },
		]);
	});

	it("refuses capabilities and runs after an Escape between calls that no run reported", async () => {
		const { native, prelude, sent, ownerId, context } = escapeHarness();
		await prelude.invoke(CLICK, context);
		const sentBefore = sent.types.length;
		// Held control stopped between calls: no run observes it before the next call.
		native.escapeStops += 1;
		await expect(prelude.invoke({ action: "capabilities" }, context)).rejects.toThrow("the user pressed Escape");
		await expect(prelude.invoke(CLICK, context)).rejects.toThrow("the user pressed Escape");
		expect(sent.types.length).toBe(sentBefore);

		// The user's message acknowledges that stop even though no run saw it.
		resumeComputerUseForOwner(ownerId);
		await prelude.invoke(CLICK, context);
		expect(native.clickCount).toBe(2);
		native.escapeStops += 1;
		await expect(prelude.invoke(CLICK, context)).rejects.toThrow("the user pressed Escape");
	});

	it("keeps an Escape stop that no result reported across a worker restart", async () => {
		const escape = stopCounter();
		let workers = 0;
		const host = supervisor(
			() => {
				workers += 1;
				// The user's Escape lands while the hung run holds the worker.
				return new SupervisorWorker(false, message => {
					if (message.type === "run") escape.stops += 1;
				});
			},
			{ timeouts: FAST, escape },
		);
		await expect(host.run("while (true) {}", 5, snapshot())).rejects.toThrow(ESCAPE_STOPPED_MESSAGE);
		await expect(host.run("1", 1_000, snapshot())).rejects.toThrow("the user pressed Escape");
		await expect(host.capabilities(snapshot(true))).rejects.toThrow("the user pressed Escape");
		expect(workers).toBe(1);
	});

	it("keeps a run's result, led by the stop, when the stop lands after the worker answered", async () => {
		const escape = stopCounter();
		const host = supervisor(
			() =>
				new SupervisorWorker(true, message => {
					if (message.type === "run") queueMicrotask(() => (escape.stops += 1));
				}),
			{ timeouts: FAST, escape },
		);
		const result = await host.run("1", 1_000, snapshot());
		expect(result.returnValue).toBe("fresh");
		expect(result.displays[0]).toEqual({ type: "text", text: ESCAPE_AFTER_CALL_MESSAGE });
		await expect(host.run("1", 1_000, snapshot())).rejects.toThrow("the user pressed Escape");
	});

	it("reports a stop that lands while a capabilities request is in flight", async () => {
		const escape = stopCounter();
		// Held control keeps the monitor armed between runs; the worker's capabilities reply cannot see it.
		const host = supervisor(
			() =>
				new SupervisorWorker(true, message => {
					if (message.type === "capabilities") escape.stops += 1;
				}),
			{ timeouts: FAST, escape },
		);
		await expect(host.capabilities(snapshot(true))).rejects.toThrow("the user pressed Escape");
	});

	it.each(["no output", "partial error", "partial abort", "reported stop"])(
		"keeps the worker's own error ahead of the stop it reports: %s",
		async mode => {
			const escape = stopCounter();
			const partial = "type: 3 of 10 characters were sent before the input was cancelled";
			const output = {
				displays: [{ type: "text" as const, text: "MARK" }],
				screenshots: [],
				returnValue: undefined,
			};
			const isAbort = mode === "partial abort";
			const error = {
				name: isAbort ? "ToolAbortError" : "ToolError",
				message: mode === "reported stop" ? ESCAPE_STOPPED_MESSAGE : partial,
				isToolError: !isAbort,
				isAbort,
			};
			const host = supervisor(
				() =>
					new SupervisorWorker(
						false,
						message => {
							if (message.type === "run") escape.stops += 1;
						},
						id => ({ type: "result", id, ok: false, error, ...(mode === "no output" ? {} : { output }) }),
					),
				{ timeouts: FAST, escape },
			);
			if (mode === "no output") {
				await expect(host.run("1", 1_000, snapshot())).rejects.toThrow(`${partial}\n\n${ESCAPE_STOPPED_MESSAGE}`);
				return;
			}
			const result = await host.run("1", 1_000, snapshot());
			expect(result.displays).toEqual(output.displays);
			if (mode === "partial error") expect(result.error?.message).toStartWith(partial);
			else expect(result.error?.message).toBe(ESCAPE_STOPPED_MESSAGE);
			expect(result.error).toMatchObject({ isAbort: false, name: "ToolError" });
			expect(result.error?.message).toContain(ESCAPE_STOPPED_MESSAGE);
		},
	);

	it("delivers the user's message and keeps the stop when the native count cannot be read", async () => {
		let stops = 0;
		let unreadable = false;
		const ownerId = `escape-owner-${crypto.randomUUID()}`;
		const host = supervisor(() => new SupervisorWorker(true), {
			timeouts: FAST,
			escape: {
				read: () => {
					// The stale-addon stub `desktopEscapeStops` falls back to.
					if (unreadable) throw new Error("@oh-my-pi/pi-natives export `desktopEscapeStops` is missing");
					return stops;
				},
				forget: () => {},
			},
		});
		cleanups.push(registerComputerController(ownerId, host));
		await host.run("1", 1_000, snapshot());
		stops = 1;
		unreadable = true;
		// AgentSession calls this while delivering the user's message; a throw would reject its event handling.
		resumeComputerUseForOwner(ownerId);
		unreadable = false;
		await expect(host.run("1", 1_000, snapshot())).rejects.toThrow("the user pressed Escape");
	});

	it("terminates the worker on close when the native count cannot be dropped", async () => {
		const scripted = new SupervisorWorker(true);
		const host = supervisor(() => scripted, {
			timeouts: FAST,
			escape: {
				read: () => 0,
				forget: () => {
					throw new Error("@oh-my-pi/pi-natives export `forgetDesktopEscapeStops` is missing");
				},
			},
		});
		await host.run("1", 1_000, snapshot());
		await host.close();
		expect(scripted.terminated).toBe(true);
	});

	it("routes nested menus, displays, observation, applications and bounded holds through the JS facade and worker", async () => {
		const native = new ZoomNativeSession();
		const images: unknown[] = [];
		const run = jsWorker(native, {
			onResult: result => images.push(...result.content.filter(block => block.type === "image")),
		});
		const value = await run(`(async () => {
			const win = await computer.window(42);
			const menu = await win.menu.items("File");
			await win.menu.select(menu[0].path);
			const observation = await win.observe();
			await win.click(60, 30);
			const display = await computer.display("display-1");
			await display.screenshot({ silent: true });
			await display.zoom({ x: 2, y: 2, width: 4, height: 4 }, { silent: true });
			await display.click(60, 30);
			await display.holdKeys(["space"], { duration: 0 });
			await win.holdMouse(1, 2, { duration: 0, keys: ["space"] });
			const apps = await computer.apps.list({ runningOnly: true });
			const opened = await computer.apps.open(apps[0].id, { activate: false });
			await opened.window.click(7, 8);
			return { menu, observation, display: { ...display }, apps, opened: { ...opened, window: String(opened.window) } };
		})()`);
		expect(value.menu[0].path).toEqual(["File", "Save"]);
		expect(value.observation).toMatchObject({
			coordinateWidth: 64,
			coordinateHeight: 32,
			nodeCount: 1,
			truncated: false,
			ax: "- button [ref=e1]",
		});
		expect(value.display).toEqual({ id: "display-1" });
		expect(value.opened).toEqual({ ...value.apps[0], window: "<window 42 Code>" });
		expect(native.clicks).toEqual([
			{ target: "42", x: 60, y: 30 },
			{ target: "display:display-1", x: 60, y: 30 },
			{ target: "42", x: 7, y: 8 },
		]);
		expect(native.operations).toEqual([
			"menu:42:File/Save",
			"holdKeys:display:display-1:space:0",
			"holdMouse:42:1,2:0",
			"open:test.editor",
		]);
		expect(images).toEqual([PNG_BLOCK]);
	});

	it("routes Python nested handles and new methods through the actual kernel and worker", async () => {
		const native = withCanvasBasis(new ZoomNativeSession());
		const result = await pyWorker(native)([
			"import re",
			"print('regex window:', (await computer.window({'app': 'Code', 'title': re.compile('^ed', re.I)})).id)",
			"win = await computer.window(42)",
			"items = await win.menu.items('File')",
			"await win.menu.select(items[0]['path'])",
			"await win.menu.select('File', 'Save')",
			"await win.menu.select(path=['File', 'Save'])",
			"print((await win.menu.items(path='File'))[0]['path'])",
			"try:\n    await win.menu.select('File', None)\nexcept Exception as error:\n    print('select-none:', error)",
			"obs = await win.observe(silent=True)",
			"await win.click(60, 30)",
			"monitor = await computer.display('display-1')",
			"print('canvas basis:', (await win.canvasBasis())['width'], hasattr(monitor, 'canvasBasis'))",
			"await monitor.screenshot(silent=True)",
			"await monitor.holdKeys(['space'], duration=0)",
			"await win.holdMouse(1, 2, duration=0)",
			"apps = await computer.apps.list(runningOnly=True)",
			"opened = await computer.apps.open(apps[0]['id'], activate=False)",
			"print(obs['nodeCount'], monitor.id, (await computer.control.state())['active'], opened['name'], opened['window'])",
		]);
		expect(result.exitCode).toBe(0);
		expect(result.output).toContain("1 display-1 False Editor <computer.Window id='42' app='Code'>");
		expect(result.output).toContain("regex window: 42");
		expect(result.output).toContain("canvas basis: 40 False");
		expect(result.output).toContain("['File', 'Save']");
		expect(result.output).toContain("select-none: menu.select requires a menu path");
		expect(result.output).toContain('got ["File",null]');
		expect(native.controlActive).toBe(false);
		expect(native.operations.filter(operation => operation.startsWith("menu:"))).toEqual(
			Array(3).fill("menu:42:File/Save"),
		);
	});

	it("pins the JS canvas basis to the retained window owner and reports an older addon's missing method", async () => {
		const native = withCanvasBasis(new FakeNativeSession());
		const run = jsWorker(native);
		await run("computer.window(42).then(win => { globalThis.w=win; })");
		expect(await run("w.canvasBasis()")).toEqual({ basisId: "geometry-1", width: 40, height: 20 });
		native.listWindows = async () => [{ ...windowFixture, pid: 777 }];
		await expect(run("w.canvasBasis()")).rejects.toThrow("StaleObservation");
		expect(native.canvasBasis).toHaveBeenCalledTimes(1);
		const older = jsWorker(new FakeNativeSession());
		await expect(older("computer.window(42).then(w => w.canvasBasis())")).rejects.toThrow("Unsupported");
	});

	it("keeps a JS canvas basis through a failed edit, a control release and a retitled window", async () => {
		const native = withCanvasBasis(new FakeNativeSession());
		native.features.canvas = true;
		native.canvasScene = vi.fn<NativeDesktopSession["canvasScene"]>(async (_window, _id, command) => {
			if (command.includes('"wave"')) throw new Error("InvalidCoordinateFrame: unknown variant `wave`");
			return { canvases: [], ids: [7] };
		});
		const run = jsWorker(native);
		await run(
			"computer.window({ app: 'Code', title: /^ed/i }).then(async win => { globalThis.w = win; globalThis.basis = (await win.canvasBasis()).basisId; })",
		);
		await expect(run("w.canvas(basis, { op: 'add', canvas: 7, mark: { kind: 'wave' } })")).rejects.toThrow(
			"unknown variant",
		);
		await run("computer.control.release()");
		native.listWindows = async () => [{ ...windowFixture, title: "⠙ Editor" }];
		expect(await run("w.canvas(basis, { op: 'create' })")).toEqual({ canvases: [], ids: [7] });
		expect(native.canvasBasis).toHaveBeenCalledTimes(1);
		await expect(run("computer.window({ title: /^Ed/ })")).rejects.toThrow('no window matches {"title":"/^Ed/"}');
	});

	it("takes a menu path as one title, an array, or separate titles, and names those forms when it is malformed", async () => {
		const native = new FakeNativeSession();
		const run = jsWorker(native);
		const items = await run(`(async () => {
			const win = await computer.window(42);
			await win.menu.select("File", "Save");
			await win.menu.select(["File", "Save"]);
			return [await win.menu.items("File", "Save"), await win.menu.items(["File"]), await win.menu.items()];
		})()`);
		expect(items.map((list: Array<{ path: string[] }>) => list[0]!.path)).toEqual([
			["File", "Save", "Save"],
			["File", "Save"],
			["Save"],
		]);
		expect(native.operations).toEqual(["menu:42:File/Save", "menu:42:File/Save"]);
		const forms =
			'requires a menu path of non-empty titles: one title ("File"), an array (["File", "Export…"]), or separate titles ("File", "Export…")';
		for (const [select, got] of [
			["select()", "no path"],
			['select(["File"], "Save")', '[["File"],"Save"]'],
			['select("File", "")', '["File",""]'],
			['select("File", undefined)', '["File",null]'],
		]) {
			await expect(run(`(async () => (await computer.window(42)).menu.${select})()`)).rejects.toThrow(
				`menu.select ${forms}; got ${got}`,
			);
		}
		expect(native.operations).toHaveLength(2);

		// Worker-side code may pass an optional path on as `undefined`, or a value JSON cannot show.
		const { value, error } = worker(native);
		expect(await value("return (await (await desktop.window(42)).menu.items(undefined))[0].path")).toEqual(["Save"]);
		for (const [code, got] of [
			["menu.select(1n)", "bigint"],
			["menu.select((() => { const path = []; path.push(path); return path; })())", "an array"],
		]) {
			expect(await error(`await (await desktop.window(42)).${code}`)).toMatchObject({
				isToolError: true,
				message: `menu.select ${forms}; got ${got}`,
			});
		}
	});

	it("names the helper and argument for a missing or non-string text argument before any native call", async () => {
		const calls: string[] = [];
		const watched = new Set([
			"axNode",
			"axSetValue",
			"axSelectText",
			"axPerform",
			"typeText",
			"keyChord",
			"axType",
			"axKeyChord",
			"openApplication",
		]);
		// Records every watched native call, so the test sees anything that reached native.
		const native = new Proxy(new FakeNativeSession(), {
			get(target, key, receiver) {
				const value = Reflect.get(target, key, receiver);
				if (typeof key !== "string" || !watched.has(key) || typeof value !== "function") return value;
				return (...args: unknown[]) => {
					calls.push(key);
					return value.apply(target, args);
				};
			},
		});
		const setValue = "setValue(value) requires a string or a finite number, got";
		const chord = 'press(chord) requires a key chord such as "cmd+shift+p" or ["cmd", "shift", "p"], got';
		const { error } = worker(native);
		for (const [code, message] of [
			['await desktop.ref("e1").setValue()', `${setValue} undefined`],
			['await desktop.ref("e1").setValue(NaN)', `${setValue} NaN`],
			['await desktop.ref("e1").setValue(Infinity)', `${setValue} Infinity`],
			['await desktop.ref("e1").setValue(true)', `${setValue} boolean`],
			['await desktop.ref("e1").setValue({})', `${setValue} object`],
			['await desktop.ref("e1").selectText()', "selectText(text) requires a string, got undefined"],
			['await desktop.ref("e1").selectText(["cat"])', "selectText(text) requires a string, got an array"],
			['await desktop.ref("e1").perform("")', 'perform(action) requires a non-empty string, got ""'],
			['await desktop.ref("e1").type()', "type(text) requires a string, got undefined"],
			['await desktop.ref("e1").press([])', `${chord} an array`],
			["desktop.ref()", "ref(ref) requires a non-empty string, got undefined"],
			["(await desktop.window(42)).ref(null)", "ref(ref) requires a non-empty string, got null"],
			["await (await desktop.window(42)).type()", "type(text) requires a string, got undefined"],
			["await desktop.type(['a'])", "type(text) requires a string, got an array"],
			["await desktop.press()", `${chord} undefined`],
			["await desktop.press(['cmd', 1])", `${chord} an array`],
			["await desktop.apps.open()", "apps.open(id) requires a non-empty string, got undefined"],
			// Last: reverting the fix would hand undefined to the real clipboard.
			["await desktop.clipboard.write()", "clipboard.write(text) requires a string, got undefined"],
		]) {
			expect(await error(code)).toMatchObject({ isToolError: true, message });
		}
		expect(calls).toEqual([]);
		// Checked on an element a ref already resolved to, too.
		expect(
			await error('const el = await (await desktop.window("42")).ref("e1"); await el.selectText(7)'),
		).toMatchObject({
			isToolError: true,
			message: "selectText(text) requires a string, got number",
		});
		expect(calls).toEqual(["axNode"]);
		calls.length = 0;
		// The JavaScript facade's direct ref call checks the argument before the ref lookup too.
		const run = jsWorker(native);
		await expect(run('computer.ref("e1").setValue()')).rejects.toThrow(`${setValue} undefined`);
		await expect(run('computer.ref("e1").perform()')).rejects.toThrow(
			"perform(action) requires a non-empty string, got undefined",
		);
		await expect(run('computer.ref("e1").selectText()')).rejects.toThrow(
			"selectText(text) requires a string, got undefined",
		);
		expect(calls).toEqual([]);
	});

	it("writes a finite number given to setValue as its decimal text, and a string unchanged", async () => {
		const values: string[] = [];
		const native = new FakeNativeSession();
		native.axSetValue = async (_ref, value) => {
			values.push(value);
		};
		const { value, error } = worker(native);
		for (const code of [
			'await desktop.ref("e1").setValue(75)',
			'await desktop.ref("e1").setValue(-2.5)',
			'await desktop.ref("e1").setValue(" 007 ")',
			// The element a ref resolves to, as `find()` returns it, converts too.
			'await (await desktop.ref("e1")).setValue(75)',
			// The largest exact whole number, and a small number that prints without an exponent.
			'await desktop.ref("e1").setValue(9007199254740991); await desktop.ref("e1").setValue(0.000001)',
		]) {
			await value(code);
		}
		// A whole number past 2^53 has lost digits already, as a Python int has crossing the eval bridge; a
		// number that prints with an exponent is not text a number control takes. Nothing is sent for either.
		const inexact =
			'a whole number past 2^53 that a number argument cannot hold exactly; pass it as text in digits, such as "9007199254740993"';
		for (const [code, message] of [
			[
				'await (await desktop.ref("e1")).setValue(true)',
				"setValue(value) requires a string or a finite number, got boolean",
			],
			['await desktop.ref("e1").setValue(9007199254740993)', `setValue(value) got 9007199254740992, ${inexact}`],
			['await desktop.ref("e1").setValue(-1e21)', `setValue(value) got -1e+21, ${inexact}`],
			[
				'await (await desktop.ref("e1")).setValue(1e-7)',
				'setValue(value) got 1e-7, a number that prints with an exponent; pass it as text in digits, such as "0.0000001"',
			],
		]) {
			expect(await error(code)).toMatchObject({ isToolError: true, message });
		}
		expect(values).toEqual(["75", "-2.5", " 007 ", "75", "9007199254740991", "0.000001"]);
	});

	it("leaves a printed observe() tree out of the JavaScript value's echo, but keeps ax readable", async () => {
		const printed: string[] = [];
		const run = jsWorker(new ZoomNativeSession(), { log: text => printed.push(text) });
		const [mutated, observation, silent] = await run(`(async () => {
			const win = await computer.window(42);
			const options = { silent: true };
			const pending = win.observe(options);
			options.silent = false;
			const mutated = await pending;
			return [mutated, await win.observe(), await win.observe({ silent: true })];
		})()`);
		expect(printed.join("\n").split("- button [ref=e1]")).toHaveLength(2);
		expect(observation.ax).toBe("- button [ref=e1]");
		// Eval echoes a trailing value the way console.log prints it.
		expect(inspect(observation)).not.toContain("- button [ref=e1]");
		expect(structuredClone(observation)).toMatchObject({ nodeCount: 1, truncated: false });
		expect({ ...observation }).not.toHaveProperty("ax");
		expect(JSON.parse(JSON.stringify(observation))).not.toHaveProperty("ax");
		expect(structuredClone(silent)).toMatchObject({ ax: "- button [ref=e1]", nodeCount: 1 });
		// The call ran silent, so its value keeps the only copy of the tree.
		expect(structuredClone(mutated)).toMatchObject({ ax: "- button [ref=e1]" });
	});

	it("prints a trailing Python observe() tree once and keeps ax readable", async () => {
		const run = pyWorker(new ZoomNativeSession());
		// Everything the model reads from a cell: printed text and non-view outputs (views are user-only).
		const trees = async (observe: string) => {
			const result = await run(`win = await computer.window(42)\n${observe}`);
			expect(result.exitCode).toBe(0);
			const modelOutputs = result.displayOutputs.filter(output => output.type !== "view");
			return `${result.output}${JSON.stringify(modelOutputs)}`.split("- button [ref=e1]").length - 1;
		};
		for (const observe of [
			"await win.observe()",
			"print(await win.observe())",
			"await win.observe(silent=True)",
			"await win.observe({'silent': True})",
			"await win.observe({'silent': True}, silent=None)",
			"await win.observe({'silent': True}, silent=False)",
			"await win.observe({'silent': False}, silent=True)",
		]) {
			expect([observe, await trees(observe)]).toEqual([observe, 1]);
		}
		const read = await run([
			"import pickle",
			"obs = await (await computer.window(42)).observe()",
			"copy = pickle.loads(pickle.dumps(obs))",
			"print(obs['ax'] == '- button [ref=e1]')",
			"print(type(copy) is dict and copy == dict(obs) and 'ax' in copy)",
		]);
		expect(read.output.trim().split("\n").slice(-2)).toEqual(["True", "True"]);
	});

	it("does not emit a failed observation or replace the prior frame before the next click", async () => {
		const native = new ZoomNativeSession();
		native.observe = async () => {
			throw new Error("AccessibilityUnavailable");
		};
		const { value, error } = worker(native);
		await value("await (await desktop.window(42)).screenshot({ silent: true })");
		await error("await (await desktop.window(42)).observe()");
		expect(native.fullCaptureCounts.get("42")).toBe(1);
		await value("await (await desktop.window(42)).click(60, 30)");
		expect(native.clicks).toEqual([{ target: "42", x: 60, y: 30 }]);
	});

	it("classifies all new nested read and exec calls without permitting window methods on display handles", () => {
		const classified = (method: string, window?: boolean) =>
			isReadOnlyComputerCall(window ? chain(["window", 42], [method]) : chain([method]));
		for (const method of ["apps.list", "control.state", "display", "features", "systemAudio.backend"])
			expect(classified(method)).toBe(true);
		for (const method of ["systemAudio.record", "systemAudio.stop", "dismissCanvas"])
			expect(classified(method)).toBe(false);
		for (const method of ["captureScoped", "frames", "axDelta", "viewerScreenshot", "canvases", "renderCanvas"])
			expect(classified(method, true)).toBe(true);
		for (const method of [
			"canvas",
			"paste",
			"gesture",
			"startGesture",
			"advanceGesture",
			"refreshGesture",
			"finishGesture",
			"presentCanvas",
		])
			expect(classified(method, true)).toBe(false);
		for (const method of ["apps.open", "control.acquire", "control.release", "holdKeys", "holdMouse"])
			expect(classified(method)).toBe(false);
		expect(classified("observe", true)).toBe(true);
		for (const method of ["menu.items", "menu.select", "bringToCurrentSpace", "holdKeys", "holdMouse"])
			expect(classified(method, true)).toBe(false);
		expect(() => renderComputerCall(chain(["display", "all"], ["menu.select", ["File"]]))).toThrow(
			"Unknown display method",
		);
	});
});

describe("computer supervisor recovery", () => {
	it("surfaces a timeout ToolError and creates a fresh worker for the next run", async () => {
		let workers = 0;
		const host = supervisor(() => new SupervisorWorker(++workers > 1), { timeouts: FAST });
		await expect(host.run("await new Promise(() => {})", 5, snapshot())).rejects.toEqual(
			expect.objectContaining({
				name: "ToolError",
				message: "computer worker restarted; captures and ax refs were reset",
			}),
		);
		expect((await host.run("41 + 1", 1_000, snapshot())).returnValue).toBe("fresh");
		expect(workers).toBe(2);
	});

	it("resolves direct capabilities before any run instead of a stale cache (#11169)", async () => {
		const host = supervisor(() => new SupervisorWorker(true), { timeouts: FAST });
		expect(await host.capabilities(snapshot(true))).toEqual(capabilities);
	});
});

describe("display hold follows the agent turn", () => {
	it("holds the display for a run inside a turn, and the turn's end releases only the hold", async () => {
		const native = new FakeNativeSession();
		const { transport, value } = worker(native);
		expect(await value("globalThis.kept = (await desktop.windows())[0].id; return kept;", { displayTurn: 1 })).toBe(
			"42",
		);
		expect(native.displayHolds).toEqual(["turn"]);
		await native.acquireControl();
		const counts = () => ({ cancel: native.cancelCount, retire: native.retireCount, close: native.closeCount });
		const before = counts();

		transport.inbound({ type: "release-display", turn: 1 });
		expect(native.displayHolds).toEqual(["turn", "release"]);
		expect(counts()).toEqual(before);
		expect(native.controlState()).toEqual({ active: true });

		// A run of the ended turn that arrives after its end (work outliving the turn) is left to the grace period.
		await value("return kept;", { displayTurn: 1 });
		expect(native.displayHolds).toEqual(["turn", "release"]);

		// The next turn's first run holds it again, in the same native session and runtime.
		expect(await value("return kept;", { displayTurn: 2 })).toBe("42");
		expect(native.displayHolds).toEqual(["turn", "release", "turn"]);
	});

	it("leaves a run outside any turn to the native grace period", async () => {
		const native = new FakeNativeSession();
		await worker(native).value("return (await desktop.windows()).length;");
		expect(native.displayHolds).toEqual([]);
	});

	it("holds the display again for a run whose turn goes on after a dialog", async () => {
		const native = new FakeNativeSession();
		const { transport, run } = worker(native);
		const pending = run('await desktop.control.acquire({ reason: "Edit" }); return 1;', {
			id: "confirming",
			displayTurn: 1,
		});
		const confirm = await transport.next("control-request", message => message.runId === "confirming");
		expect(native.displayHolds).toEqual(["turn"]);
		// The confirmation dialog ends turn 1; the answer resumes it as turn 2.
		transport.inbound({ type: "release-display", turn: 1 });
		transport.inbound({ type: "resume-display", from: 5, turn: 6 });
		expect(native.displayHolds).toEqual(["turn", "release"]);
		transport.inbound({ type: "resume-display", from: 1, turn: 2 });
		expect(native.displayHolds).toEqual(["turn", "release", "turn"]);
		transport.inbound({ type: "tool-reply", id: confirm.id, reply: { ok: true, value: "approved" } });
		await pending;

		// With no run of that turn active, a resume holds nothing.
		transport.inbound({ type: "resume-display", from: 2, turn: 3 });
		expect(native.displayHolds).toEqual(["turn", "release", "turn"]);
	});

	it.each([
		// The old boolean reply is a refusal, not a grant.
		[true, 2_000, "denied"],
		// A confirmation gets the run's time less 5 s, and passes an unanswered verdict on.
		["unanswered", 120_000, "unanswered"],
	] as const)("answers a control confirmation replied %p with %p ms as %p", async (reply, timeoutMs, reason) => {
		const native = new FakeNativeSession();
		const { transport, value } = worker(native);
		const result = value(acquire("Edit"), { timeoutMs });
		const confirm = await transport.next("control-request");
		if (timeoutMs === 120_000) {
			expect(confirm.timeoutMs).toBeGreaterThan(114_000);
			expect(confirm.timeoutMs).toBeLessThanOrEqual(115_000);
		}
		transport.inbound({ type: "tool-reply", id: confirm.id, reply: { ok: true, value: reply } });
		expect(await result).toEqual({ active: false, reason });
		expect(native.acquireCount).toBe(0);
	});

	it("carries a turn resumed while a cold run starts into that run's hold", async () => {
		const native = new FakeNativeSession();
		const transport = new MemoryTransport();
		const created = Promise.withResolvers<void>();
		new ComputerWorkerCore(transport, async () => {
			await created.promise;
			return native;
		});
		const run = startRun(transport, "return 1;", { displayTurn: 1 });
		// A dialog opens and is answered while the native session is still being created.
		transport.inbound({ type: "release-display", turn: 1 });
		transport.inbound({ type: "resume-display", from: 1, turn: 2 });
		created.resolve();
		await run;
		expect(native.displayHolds).toEqual(["turn"]);
	});

	it("numbers runs by the owner's turn and releases the owner's sessions once when it ends", async () => {
		const owner = `computer-turn-${crypto.randomUUID()}`;
		const snapshots: ComputerSessionSnapshot[] = [];
		const releases: number[] = [];
		const session: ToolSession = { ...toolSession(), getEvalKernelOwnerId: () => owner };
		const prelude = createComputerPrelude(session, () => ({
			...IDLE_CONTROLLER,
			async run(_code, _timeoutMs, runSnapshot) {
				snapshots.push(runSnapshot);
				return { displays: [], returnValue: undefined, screenshots: [] };
			},
			releaseDisplay(turn) {
				releases.push(turn);
			},
		}));
		const context = { session, toolCallId: "computer-turn", signal: new AbortController().signal };
		const run = () => prelude.invoke({ action: "run", code: "await desktop.windows()" }, context);

		// No agent turn (SDK or eval use): the run keeps the grace period.
		await run();
		beginComputerTurnForOwner(owner);
		await run();
		await run();
		expect(releases).toEqual([]);
		endComputerTurnForOwner(owner);
		expect(releases).toEqual([1]);
		endComputerTurnForOwner(owner);
		expect(releases).toEqual([1]);
		await run();
		beginComputerTurnForOwner(owner);
		await run();
		endComputerTurnForOwner(owner);
		expect(snapshots.map(entry => entry.displayTurn)).toEqual([undefined, 1, 1, undefined, 2]);
		expect(releases).toEqual([1, 2]);
		await prelude.invoke({ action: "close" }, context);
	});

	it("sends the turn's end to a running worker and starts none for it", async () => {
		const sent: ComputerWorkerInbound[] = [];
		let workers = 0;
		const host = supervisor(
			() => {
				workers += 1;
				return new SupervisorWorker(true, message => sent.push(message));
			},
			{ timeouts: FAST },
		);
		host.releaseDisplay(1);
		expect(workers).toBe(0);
		await host.run("1", 1_000, snapshot(false, 2));
		host.releaseDisplay(2);
		expect(sent).toEqual([expect.objectContaining({ type: "run" }), { type: "release-display", turn: 2 }]);
		expect(workers).toBe(1);
	});

	it("holds the display for a run whose turn goes on while its worker is still starting", async () => {
		const native = new FakeNativeSession();
		const ready = Promise.withResolvers<void>();
		const host = supervisor(
			() => {
				const live = liveWorker(native);
				return {
					...live,
					// The handshake waits for `ready`; every other message still reaches the handler.
					onMessage: handler =>
						live.onMessage(message => {
							if (message.type === "ready") void ready.promise.then(() => handler(message));
							else handler(message);
						}),
				};
			},
			{ timeouts: { startMs: 1_000, closeMs: 200 } },
		);
		const run = host.run("return 1;", 2_000, snapshot(false, 1));
		// A dialog opens and is answered before the cold worker's handshake, so before the run reaches it.
		host.releaseDisplay(1);
		host.resumeDisplay(1, 2);
		ready.resolve();
		await run;
		expect(native.displayHolds).toEqual(["turn"]);
	});
});

describe("retained window menu", () => {
	it.each(["menu.items", "menu.select"])(
		"passes %s the original id after its window leaves the listing",
		async method => {
			const native = new FakeNativeSession();
			const { value, error } = worker(native);
			const { id } = (await value(renderComputerCall(chain(["window", "42"])))) as { id: string };
			native.listWindows = async () => [{ ...windowFixture, id: "43" }];
			const unavailable = (target: string): never => {
				throw new Error(`WindowUnavailable: window '${target}' is minimized`);
			};
			native.menuItems = async target => unavailable(target);
			native.menuSelect = async target => unavailable(target);
			const steps = chain(["window", id], [method, ["Window"]]);
			expect(
				(await error(renderComputerCall(steps), { readOnly: isReadOnlyComputerCall(steps) })).message,
			).toContain("WindowUnavailable: window '42' is minimized");
		},
	);

	it("propagates loss of the window while expanding a submenu", async () => {
		const native = new FakeNativeSession();
		native.menuItems = async (id, path = []) => {
			if (path.length > 1) throw new Error(`WindowUnavailable: window '${id}' is minimized`);
			return [{ title: "Tabs", path: [...path, "Tabs"], enabled: true, checked: false, hasSubmenu: true }];
		};
		const { message } = await worker(native).error(
			renderComputerCall(chain(["window", "42"], ["menu.items", ["Window"]])),
		);
		expect(message).toContain("WindowUnavailable: window '42' is minimized");
	});

	it("keeps the retained window's AX reads working without admitting pointer input", async () => {
		const native = new FakeNativeSession();
		const { value, error } = worker(native);
		const root: Step = ["window", "42"];
		await value(renderComputerCall(chain(root)));
		native.listWindows = async () => [{ ...windowFixture, id: "43" }];
		native.axSnapshot = async id => ({ text: `AX root ${id}` });
		native.axFind = async id => ({
			nodes: [{ ...axNode, title: `AX child ${id}` }],
			complete: true,
			visited: 1,
			truncated: false,
			unread: 0,
		});
		const readOnly = { readOnly: true };
		expect(await value(renderComputerCall(chain(root, ["ax"])), readOnly)).toBe("AX root 42");
		// `computer.window` also takes the id as a number.
		expect(await value(renderComputerCall(chain(["window", 42], ["ax"])), readOnly)).toBe("AX root 42");
		expect(await value(renderComputerCall(chain(root, ["find", {}])), readOnly)).toMatchObject([
			{ title: "AX child 42" },
		]);
		await error(renderComputerCall(chain(root, ["click", 1, 2])));
		expect(native.clickCount).toBe(0);
	});
});

describe("menu.items beneath a named menu", () => {
	const item = (path: string[], title: string, hasSubmenu = false, enabled = true) => ({
		title,
		path: [...path, title],
		enabled,
		checked: false,
		hasSubmenu,
	});

	class MenuSession extends FakeNativeSession {
		readonly read: string[] = [];
		/** A submenu read that fails, and its error. */
		failing?: [path: string, message: string];
		override async menuItems(_target: string, path: string[] = []) {
			const key = path.join("/");
			this.read.push(key || "<bar>");
			if (this.failing?.[0] === key) throw new Error(this.failing[1]);
			switch (key) {
				case "":
					return [item(path, "Edit", true), item(path, "View", true)];
				case "Edit":
					return [
						item(path, "Undo"),
						item(path, "List", true),
						item(path, "Speech", true, false),
						item(path, "Services", true),
						item(path, "Help", true),
					];
				case "Edit/List":
					return [item(path, "Local", true)];
				case "Edit/List/Local":
					return [item(path, "Groceries"), item(path, "Errands")];
				default:
					throw new Error(`AxFailed: menu ${key} has no items until it opens`);
			}
		}
	}

	async function items(native: FakeNativeSession, menu = '"Edit"'): Promise<string[]> {
		const entries = await worker(native).value(`return await (await desktop.window("42")).menu.items(${menu})`);
		return (entries as Array<{ path: string[] }>).map(entry => entry.path.join("/"));
	}

	it("uses the Quartz tree when available and still reads only one level for the bar", async () => {
		class QuartzMenuSession extends MenuSession {
			override backend = "quartz";
			async menuTree(target: string, path: string[], limit: number) {
				if (target !== "42" || path.join("/") !== "Edit" || limit !== 150) {
					throw new Error("unexpected tree request");
				}
				return [item(path, "Insert", true), item([...path, "Insert"], "Date")];
			}
		}

		const native = new QuartzMenuSession();
		expect(await items(native)).toEqual(["Edit/Insert", "Edit/Insert/Date"]);
		expect(await items(native, "")).toEqual(["Edit", "View"]);
	});

	it("lists descendants depth-first, stops expansion after an unreadable submenu retaining siblings, and keeps the bar one level", async () => {
		const native = new MenuSession();
		expect(await items(native)).toEqual([
			"Edit/Undo",
			"Edit/List",
			"Edit/List/Local",
			"Edit/List/Local/Groceries",
			"Edit/List/Local/Errands",
			"Edit/Speech",
			"Edit/Services",
			"Edit/Help",
		]);
		expect(native.read).toEqual(["Edit", "Edit/List", "Edit/List/Local", "Edit/Services"]);
		const bar = new MenuSession();
		expect(await items(bar, "")).toEqual(["Edit", "View"]);
		expect(bar.read).toEqual(["<bar>"]);
	});

	it.each([
		// An oversized submenu stays unexpanded without dropping sibling commands.
		[149, ["Edit/0", "Edit/1", "Edit/2"], 149, "Edit/148"],
		// A submenu that exactly fills the remaining budget expands.
		[148, ["Edit/0", "Edit/0/0", "Edit/0/1"], 150, "Edit/147"],
	])("bounds expansion of a %d-item menu whose first item has a submenu", async (size, first, total, last) => {
		const native = new FakeNativeSession();
		native.menuItems = async (_target, path = []) =>
			Array.from({ length: path.length === 1 ? size : 2 }, (_, index) =>
				item(path, `${index}`, path.length === 1 && index === 0),
			);
		const paths = await items(native);
		expect(paths).toHaveLength(total);
		expect(paths.slice(0, 3)).toEqual(first);
		expect(paths.at(-1)).toBe(last);
	});

	it("keeps an unexposed Windows submenu available for an explicit path read", async () => {
		const native = new MenuSession();
		native.failing = ["Edit/Services", "BackgroundUnavailable: menu is unexposed"];
		expect(await items(native)).toContain("Edit/Services");
	});

	it("propagates UserIntervened during expansion without reading another submenu", async () => {
		const native = new MenuSession();
		native.failing = ["Edit/List", "UserIntervened: submenu read failed"];
		const { message } = await worker(native).error('return await (await desktop.window("42")).menu.items("Edit")');
		expect(message).toContain("UserIntervened:");
		expect(native.read).toEqual(["Edit", "Edit/List"]);
	});
});

describe("apps.open of an app that comes forward by itself", () => {
	it("returns the app it came in front of and names both in the run output", async () => {
		const native = new FakeNativeSession();
		const tern = { id: "dev.tern", name: "Tern", path: "/Applications/Tern.app", running: true, pid: 300 };
		let inFrontOf: Application | undefined = tern;
		native.openApplication = async () => ({
			...(await native.listApplications())[0]!,
			window: windowFixture,
			inFrontOf,
		});
		const code = 'return (await desktop.apps.open("test.editor")).inFrontOf;';
		const forward = await worker(native).run(code);
		expect(payloadOf(forward).returnValue).toEqual(tern);
		expect(textsOf(forward)).toEqual([expect.stringMatching(/`Editor` was in front .*`Tern`/)]);
		inFrontOf = undefined;
		const behind = await worker(native).run(code);
		expect(payloadOf(behind).returnValue).toBeUndefined();
		expect(textsOf(behind)).toEqual([]);
	});
});

describe("computer.takeover opt-in modes, where omp decides", () => {
	/** Records each input call as `method:target:delivery`; window 42 holds input focus while `front` is set. */
	class DecidingSession extends FakeNativeSession {
		readonly sent: string[] = [];
		front = true;
		takeoverSupported = true;
		override get capabilities(): DesktopCapabilities {
			return { ...super.capabilities, takeover: this.takeoverSupported };
		}
		override async listWindows(): Promise<DesktopWindow[]> {
			return [
				{ ...windowFixture, id: "42", focused: this.front },
				{ ...windowFixture, id: "7", app: "Notes", pid: 300, focused: !this.front },
			];
		}
		#record(method: string, target: string, opts?: PointerOptions | null): void {
			const delivery =
				opts?.takeover === true && opts.returnFocus === true
					? "takeover"
					: opts?.takeover === undefined && opts?.returnFocus === undefined
						? "background"
						: JSON.stringify(opts);
			this.sent.push(`${method}:${target}:${delivery}`);
		}
		override async click(target: string, _x: number, _y: number, opts?: PointerOptions | null): Promise<void> {
			this.#record("click", target, opts);
		}
		override async typeText(target: string, _text: string, opts?: PointerOptions | null): Promise<void> {
			this.#record("type", target, opts);
		}
		override async keyChord(target: string, _keys: string[], opts?: PointerOptions | null): Promise<void> {
			this.#record("press", target, opts);
		}
		override async axClick(ref: string, opts?: PointerOptions | null): Promise<void> {
			this.#record("click", ref, opts);
		}
	}

	const deciding = (options: { front?: boolean; takeoverSupported?: boolean } = {}) =>
		Object.assign(new DecidingSession(), options);
	const windowInput =
		'const w = await desktop.window("42"); await w.click(1, 2); await w.type("hi"); await w.press("cmd+s");';
	const elementAndDesktop = 'await desktop.ref("e1").click(); await desktop.click(1, 2);';
	const sentTo = (delivery: string, ...targets: string[]) =>
		targets.flatMap(target =>
			target === "42"
				? [`click:42:${delivery}`, `type:42:${delivery}`, `press:42:${delivery}`]
				: [`click:${target}:${delivery}`],
		);

	/** A prelude over a controller that only answers capabilities, recording the mode each request carried. */
	function preludeFor(settings: Record<string, unknown>): { prelude: HostEvalPreludeDefinition; modes: string[] } {
		const modes: string[] = [];
		const prelude = createComputerPrelude(toolSession(settings), () => ({
			...IDLE_CONTROLLER,
			async run() {
				throw new Error("unexpected run");
			},
			async capabilities(runSnapshot) {
				modes.push(runSnapshot.takeover);
				return capabilities;
			},
		}));
		return { prelude, modes };
	}

	it("leaves users who set nothing on fallback, and carries an opt-in mode into every request", async () => {
		for (const [settings, expected] of [
			[{}, "fallback"],
			[{ "computer.takeover": "foreground" }, "foreground"],
			[{ "computer.takeover": "always" }, "always"],
		] as const) {
			const { prelude, modes } = preludeFor(settings);
			await prelude.invoke({ action: "capabilities" }, { session: toolSession(), toolCallId: "takeover-mode" });
			expect(modes.length, expected).toBeGreaterThan(0);
			expect(
				modes.every(mode => mode === expected),
				expected,
			).toBe(true);
		}
	});

	it.each([
		// Foreground takes over input to the window in front, printing no notice.
		["foreground", {}, windowInput, sentTo("takeover", "42")],
		// It keeps a window behind the user's app, element input and desktop input in the background.
		[
			"foreground",
			{ front: false },
			`${windowInput} ${elementAndDesktop}`,
			sentTo("background", "42", "e1", "desktop"),
		],
		// Always takes over every window and element call, even behind the user's app.
		[
			"always",
			{ front: false },
			`${windowInput} ${elementAndDesktop}`,
			[...sentTo("takeover", "42", "e1"), "click:desktop:background"],
		],
		// The default fallback and refuse stay in the background for a window in front, as before.
		["fallback", {}, windowInput, sentTo("background", "42")],
		["refuse", {}, windowInput, sentTo("background", "42")],
		// A backend without takeover never takes over.
		["foreground", { takeoverSupported: false }, windowInput, sentTo("background", "42")],
		["always", { takeoverSupported: false }, windowInput, sentTo("background", "42")],
	] as const)("delivers input under %s for a session %j", async (mode, options, code, expected) => {
		const native = deciding(options);
		expect(await worker(native).texts(code, { takeover: mode })).toEqual([]);
		expect(native.sent).toEqual([...expected]);
	});

	it("refuses the model's takeover option under foreground and always with nothing sent, and passes it on under fallback", async () => {
		const calls = [
			'await (await desktop.window("42")).click(1, 2, { takeover: true })',
			'await (await desktop.window("42")).click(1, 2, { takeover: false })',
			'await (await desktop.ref("e1")).click({ takeover: true })',
		];
		for (const mode of ["foreground", "always"] as const) {
			for (const code of calls) {
				const native = deciding();
				const { message } = await worker(native).error(code, { takeover: mode });
				expect(message, code).toContain(`computer.takeover setting is "${mode}"`);
				expect(message, code).toContain("omp decides when input takes over; nothing was sent");
				expect(native.sent, code).toEqual([]);
			}
		}
		const native = deciding();
		const { value } = worker(native);
		for (const code of calls) await value(code, { takeover: "fallback" });
		expect(native.sent).toEqual([
			'click:42:{"takeover":true}',
			'click:42:{"takeover":false}',
			'click:e1:{"takeover":true}',
		]);
	});

	it("names the foreground route, not a takeover option, after a macOS background move under foreground", async () => {
		const native = deciding({ front: false });
		native.backend = "quartz";
		const [note] = await worker(native).texts('await (await desktop.window("42")).move(1, 2);', {
			takeover: "foreground",
		});
		expect(note).toStartWith("move ran in the background, which gives the app no hover");
		expect(note).toEndWith("where omp takes over its input so a click reaches the control");
		expect(note).not.toContain("takeover: true");
	});
});

describe("computer background fallback", () => {
	const reason = "window 42 (Wish) reads the hardware pointer for button presses";
	const ran = `click ran in takeover because ${reason}; the input was delivered, and `;
	const clickTarget = 'await (await desktop.window("42")).click(1, 2)';

	/**
	 * Refuses background clicks the way the native backend does; a takeover
	 * click resolves to `report`, native's focus outcome. The window list's
	 * `focused` flag stays on Notes throughout, as a stale listing would.
	 */
	class RefusingSession extends FakeNativeSession {
		readonly sent: Array<PointerOptions | null | undefined> = [];
		refusal = `BackgroundUnavailable: ${reason}; nothing was sent`;
		report: DesktopFocusReturn | null = { handedBack: true, previousPid: 300, frontPid: 300 };

		override async listWindows(): Promise<DesktopWindow[]> {
			return [
				{ ...windowFixture, id: "42", app: "Wish", pid: 200, focused: false },
				{ ...windowFixture, id: "7", app: "Notes", pid: 300, focused: true },
				{ ...windowFixture, id: "9", app: "Mail", pid: 400, focused: false },
			];
		}
		override async click(
			_target: string,
			_x: number,
			_y: number,
			opts?: PointerOptions | null,
		): Promise<DesktopFocusReturn | null | void> {
			this.sent.push(opts);
			if (opts?.takeover !== true) throw new Error(this.refusal);
			return this.report;
		}
	}

	const run = (native: NativeDesktopSession, code: string, takeover: Takeover) =>
		worker(native).run(code, { takeover });
	const texts = async (native: NativeDesktopSession, code: string, takeover: Takeover = "fallback") =>
		textsOf(await run(native, code, takeover));
	const failure = async (native: NativeDesktopSession, code: string, takeover: Takeover = "fallback") =>
		errorOf(await run(native, code, takeover)).message;

	/** The single fallback notice of a successful click on window 42. */
	async function notice(native: NativeDesktopSession): Promise<string> {
		const [text, ...rest] = await texts(native, clickTarget);
		expect(rest).toEqual([]);
		expect(text).toStartWith(ran);
		return text.slice(ran.length);
	}

	it("reruns a refused background call once in takeover and says so, naming the app focus returned to", async () => {
		const native = new RefusingSession();
		expect(await notice(native)).toContain("returned to Notes");
		expect(native.sent).toEqual([{}, { takeover: true, returnFocus: true }]);

		// Negative control: an error other than BackgroundUnavailable is never rerun.
		const failing = new RefusingSession();
		failing.refusal = "InputFailed: window 42 rejected the event";
		expect(await failure(failing, clickTarget)).toStartWith("InputFailed: window 42 rejected the event");
		expect(failing.sent).toHaveLength(1);
	});

	it("reports a rerun as delivered, dropping the refused attempt's 'nothing was sent'", async () => {
		for (const unsent of ["; nothing was sent", ", so nothing was sent", "; no input was sent"]) {
			const native = new RefusingSession();
			native.refusal = `BackgroundUnavailable: ${reason}${unsent}`;
			expect(await texts(native, clickTarget), unsent).toEqual([`${ran}focus returned to Notes`]);
		}
	});

	it("drops the unsent clause of a WPF scroll refused before its first step", async () => {
		/** Refuses the background scroll as Windows' WPF scroll route does before it sends a step. */
		class ScrollSession extends RefusingSession {
			override refusal = "BackgroundUnavailable: UI Automation unavailable (provider gone); nothing was sent";
			override async scroll(
				_target: string,
				_x: number,
				_y: number,
				_dx: number,
				_dy: number,
				opts?: PointerOptions | null,
			): Promise<void> {
				this.sent.push(opts);
				if (opts?.takeover !== true) throw new Error(this.refusal);
			}
		}
		const native = new ScrollSession();
		const result = await run(native, 'await (await desktop.window("42")).scroll(1, 2, { dy: 3 })', "fallback");
		const [text, ...rest] = textsOf(result);
		expect(rest).toEqual([]);
		// One notice: the refusal's reason, the rerun delivered, no unsent claim.
		expect(text).toContain("UI Automation unavailable (provider gone)");
		expect(text).toContain("delivered");
		expect(text).not.toContain("was sent");
		expect(native.sent).toEqual([{}, { takeover: true, returnFocus: true }]);
	});

	it("says when typed text went out but the target was not seen reading it, through the fallback and directly", async () => {
		const unconfirmed =
			"window 42 had not read all the typed text 5 s after it was sent; the rest may reach whichever window is in front next";
		/** Refuses background typing; takeover typing resolves to `result`. */
		class TypingSession extends RefusingSession {
			result: DesktopTypeResult = { unconfirmed, focusReturn: this.report ?? undefined };
			override async typeText(
				_target: string,
				_text: string,
				opts?: PointerOptions | null,
			): Promise<DesktopTypeResult> {
				this.sent.push(opts);
				if (opts?.takeover !== true) throw new Error(this.refusal);
				return this.result;
			}
			override async axType(_ref: string, _text: string, opts?: PointerOptions | null): Promise<DesktopTypeResult> {
				this.sent.push(opts);
				return this.result;
			}
		}
		const said = `type sent the text but could not confirm it arrived: ${unconfirmed}`;
		const typeWindow = 'await (await desktop.window("42")).type("hi")';
		const native = new TypingSession();
		expect(await texts(native, typeWindow)).toEqual([
			`type ran in takeover because ${reason}; the input was sent, and focus returned to Notes`,
			said,
		]);
		expect(await texts(native, 'await (await desktop.ref("e1")).type("hi", { takeover: true })')).toEqual([said]);

		// Negative control: confirmed text adds nothing, and the fallback says it was delivered.
		native.result = { focusReturn: native.report ?? undefined };
		expect(await texts(native, 'await (await desktop.ref("e1")).type("hi")')).toEqual([]);
		expect(await texts(native, typeWindow)).toEqual([
			`type ran in takeover because ${reason}; the input was delivered, and focus returned to Notes`,
		]);
	});

	it("says once per desktop session that a macOS background move gives no hover, and only then", async () => {
		class MoveSession extends RefusingSession {
			refuseMove = false;
			constructor(backend: string) {
				super();
				this.backend = backend;
			}
			override async moveMouse(
				_target: string,
				_x: number,
				_y: number,
				opts?: PointerOptions | null,
			): Promise<void> {
				this.sent.push(opts);
				if (this.refuseMove && opts?.takeover !== true) throw new Error(this.refusal);
			}
		}
		const win = 'const w = await desktop.window("42");';
		const hover = "move ran in the background, which gives the app no hover";
		// Negative controls first, on one worker: runs with no background move (a requested takeover move, a
		// silent screenshot, desktop and display moves, which drive the user's pointer) and a fallback rerun in
		// takeover print no note and do not use it up.
		const mac = new MoveSession("quartz");
		const { texts: runMac, error: failMac } = worker(mac);
		const fallback = { takeover: "fallback" } as const;
		expect(await runMac(`${win} await w.move(1, 2, { takeover: true });`, fallback)).toEqual([]);
		expect(await runMac(`${win} await w.screenshot({ silent: true });`, fallback)).toEqual([]);
		expect(
			await runMac('await desktop.move(1, 2); await (await desktop.display("display-1")).move(1, 2);', fallback),
		).toEqual([]);
		mac.refuseMove = true;
		const fellBack = await runMac(`${win} await w.move(1, 2);`, fallback);
		expect(fellBack).toEqual([expect.stringMatching(/^move ran in takeover because/)]);
		mac.refuseMove = false;
		// A run that fails after a background move delivers only its error, so it leaves the note unspent.
		await failMac(`${win} await w.move(1, 2); assert(false, "stop");`, fallback);
		// Background moves, with and without `takeover: false`, in one run and then as separate runs (as eval
		// sends each window call), print one note for the whole session.
		mac.sent.length = 0;
		const [note, ...rest] = await runMac(
			`${win} await w.move(1, 2); await w.move(3, 4, { takeover: false });`,
			fallback,
		);
		expect(rest).toEqual([]);
		expect(note).toStartWith(hover);
		expect(note).toEndWith("click it with { takeover: true }");
		expect(await runMac(`${win} await w.move(5, 6);`, fallback)).toEqual([]);
		expect(await runMac(`${win} await w.move(7, 8);`, fallback)).toEqual([]);
		expect(mac.sent).toEqual([{}, { takeover: false }, {}, {}]);
		// Under refuse, the note names no takeover, which the setting would refuse.
		const [refused, ...more] = await texts(mac, `${win} await w.move(1, 2); await w.move(3, 4);`, "refuse");
		expect(more).toEqual([]);
		expect(refused).toStartWith(hover);
		expect(refused).not.toContain("takeover: true");
		expect(refused).toContain("the user's setting refuses takeover");
		// Background moves on Linux and Windows print nothing.
		for (const backend of ["x11", "wayland", "win32"]) {
			const other = new MoveSession(backend);
			expect(await texts(other, `${win} await w.move(1, 2); await w.move(3, 4);`), backend).toEqual([]);
			expect(other.sent, backend).toEqual([{}, {}]);
		}
	});

	it("refuses without a takeover under refuse, and tells the model so without suggesting one", async () => {
		const native = new RefusingSession();
		const message = await failure(native, clickTarget, "refuse");
		expect(message).toStartWith(`BackgroundUnavailable: ${reason}`);
		expect(message).toContain('"refuse"');
		expect(message).toContain("no takeover happened");
		expect(message).not.toContain("takeover:");
		expect(native.sent).toEqual([{}]);
	});

	it("passes an explicit takeover through under takeover; false never falls back", async () => {
		const forced = new RefusingSession();
		expect(await texts(forced, 'await (await desktop.window("42")).click(1, 2, { takeover: true })')).toEqual([]);
		expect(forced.sent).toEqual([{ takeover: true }]);
		const background = new RefusingSession();
		expect(
			await failure(background, 'await (await desktop.window("42")).click(1, 2, { takeover: false })'),
		).toStartWith(`BackgroundUnavailable: ${reason}`);
		expect(background.sent).toEqual([{ takeover: false }]);
	});

	it("never reruns a call the user stepped into, and keeps the code of a failed rerun", async () => {
		const stepped = new RefusingSession();
		stepped.refusal =
			"UserIntervened: window 42's application came to the front during background input; no further input was sent; inspect the window";
		expect(await failure(stepped, clickTarget)).toStartWith(
			"UserIntervened: window 42's application came to the front",
		);
		expect(stepped.sent).toEqual([{}]);

		const failing = new RefusingSession();
		failing.click = async (_target, _x, _y, opts) => {
			failing.sent.push(opts);
			throw new Error(opts?.takeover === true ? "InputFailed: window 42 rejected the event" : failing.refusal);
		};
		expect(await failure(failing, clickTarget)).toBe(
			`InputFailed: click failed on both routes and omp does not retry it. Background: ${reason}; nothing was sent. Takeover fallback: window 42 rejected the event. The takeover may have delivered some or all of the input: read the window to see what took effect before sending more.`,
		);
		expect(failing.sent).toEqual([{}, { takeover: true, returnFocus: true }]);
	});

	it("says what a failed takeover fallback sent: nothing, or part of the input", async () => {
		const outcome = async (rerun: string): Promise<string> => {
			const native = new RefusingSession();
			native.click = async (_target, _x, _y, opts) => {
				native.sent.push(opts);
				throw new Error(opts?.takeover === true ? rerun : native.refusal);
			};
			const message = await failure(native, clickTarget);
			expect(native.sent).toEqual([{}, { takeover: true, returnFocus: true }]);
			return message;
		};
		const unsent = await outcome("InputFailed: window 42 could not be made key; no input was sent");
		expect(unsent).toStartWith("InputFailed: click failed on both routes");
		expect(unsent).toContain(`Background: ${reason}; nothing was sent.`);
		expect(unsent).toEndWith("The takeover sent nothing either.");
		const partial = await outcome("InputFailed: focus moved away; part of the text was sent before this error");
		expect(partial).toContain("Part of the input was sent before the takeover failed");
		expect(partial).toContain("never resend the whole input");
	});

	it("tells the model what to do after a background refusal it cannot fall back from", async () => {
		const explicit = await failure(
			new RefusingSession(),
			'await (await desktop.window("42")).click(1, 2, { takeover: false })',
		);
		expect(explicit).toContain("without takeover: false, omp would have rerun it in takeover");
		expect(explicit).toContain("Repeating the call takes the same route");
		const refused = await failure(new RefusingSession(), clickTarget, "refuse");
		expect(refused).toContain("no takeover happened. Repeating the call takes the same route");
		expect(refused).not.toContain("without takeover: false");
	});

	it("tells the model to wait for the user and read again after an intervention, once", async () => {
		const stepped = new RefusingSession();
		stepped.refusal = "UserIntervened: the user was typing in Wish; nothing was sent";
		const message = await failure(stepped, clickTarget);
		expect(message).toStartWith(
			"UserIntervened: the user was typing in Wish; nothing was sent; omp does not retry it",
		);
		expect(message).toContain("wait for the user to pause, take one fresh read of this app");
		expect(stepped.sent).toEqual([{}]);
		const guided = new RefusingSession();
		guided.refusal =
			"UserIntervened: the user was using Wish; nothing was sent; read the window again (win.ax(), win.observe() or win.screenshot()) before acting on it";
		expect(await failure(guided, clickTarget)).toBe(guided.refusal);
	});

	describe("refuse beats the model's own foreground requests", () => {
		/** Records every native call that could take the user's foreground. */
		class ForegroundSession extends FakeNativeSession {
			readonly calls: string[] = [];
			constructor(backend?: string) {
				super();
				this.backend = backend;
			}
			override async click(target: string, _x: number, _y: number, opts?: PointerOptions | null): Promise<void> {
				this.calls.push(`click:${target}:${opts?.takeover ?? "-"}`);
			}
			override async keyChord(target: string, _keys: string[], opts?: PointerOptions | null): Promise<void> {
				this.calls.push(`press:${target}:${opts?.takeover ?? "-"}`);
			}
			override async typeText(target: string, _text: string, opts?: PointerOptions | null): Promise<void> {
				this.calls.push(`type:${target}:${opts?.takeover ?? "-"}`);
			}
			override async raiseWindow(windowId: string): Promise<void> {
				this.calls.push(`raise:${windowId}`);
			}
			override async axPerform(_ref: string, action: string): Promise<void> {
				this.calls.push(`perform:${action}`);
			}
			override async axClick(_ref: string, opts?: PointerOptions | null): Promise<void> {
				this.calls.push(`axClick:${opts?.takeover ?? "-"}`);
			}
			override async axType(_ref: string, _text: string, opts?: PointerOptions | null): Promise<void> {
				this.calls.push(`axType:${opts?.takeover ?? "-"}`);
			}
			override async axKeyChord(_ref: string, _keys: string[], opts?: PointerOptions | null): Promise<void> {
				this.calls.push(`axKeyChord:${opts?.takeover ?? "-"}`);
			}
			override async axFocus(ref: string): Promise<void> {
				this.calls.push(`focus:${ref}`);
			}
			override async holdKeys(target: string, _keys: string[], options: NativeHoldOptions): Promise<void> {
				this.calls.push(`holdKeys:${target}:${options.takeover ?? "-"}`);
			}
			override async openApplication(id: string, options?: ApplicationOpenOptions) {
				this.calls.push(`open:${id}:${options?.activate ?? "-"}`);
				return { ...(await this.listApplications())[0]!, window: windowFixture };
			}
		}

		const win = 'await (await desktop.window("42"))';
		const el = 'await (await desktop.ref("e1"))';
		const withoutTakeover = "Call it without takeover";
		const noRaise = "no raise is needed";
		/** Each call that would bring an app forward or drive the user's own input, its native call, and the route its refusal names. */
		const foreground: Array<[code: string, call: string, route: string]> = [
			[`${win}.press("a", { takeover: true })`, "press:42:true", withoutTakeover],
			[`${el}.click({ takeover: true })`, "axClick:true", withoutTakeover],
			[`${el}.type("a", { takeover: true })`, "axType:true", withoutTakeover],
			[`${el}.press("cmd+a", { takeover: true })`, "axKeyChord:true", withoutTakeover],
			[`${win}.raise()`, "raise:42", noRaise],
			[`${el}.perform("AXRaise")`, "perform:AXRaise", noRaise],
			// Off macOS native is sent the name as given: UIA and AT-SPI match their own names.
			[`${el}.perform(" Raise ")`, "perform: Raise ", noRaise],
			// Native runs any spelling of an element's action, so this one raises too.
			[`${el}.perform("axraise")`, "perform:axraise", noRaise],
			['await desktop.apps.open("test.editor", { activate: true })', "open:test.editor:true", "without activate"],
			[
				'await desktop.apps.open("/tmp/report.pdf", { reveal: true })',
				"open:/tmp/report.pdf:-",
				"apps.open(folder)",
			],
			['await desktop.type("x")', "type:desktop:-", "window handle"],
			['await (await desktop.display("active")).click(1, 2)', "click:display:active:-", "window handle"],
		];

		it("refuses each before anything is sent under refuse, saying the setting keeps the agent in the background, and sends each under takeover", async () => {
			for (const [code, call, route] of foreground) {
				const native = new ForegroundSession();
				const message = await failure(native, code, "refuse");
				expect(message, code).toStartWith("BackgroundUnavailable: ");
				expect(message, code).toContain("keeps the agent in the background; nothing was sent");
				expect(message, code).toContain(route);
				expect(native.calls, code).toEqual([]);
				await worker(native).value(code, { takeover: "fallback" });
				expect(native.calls, code).toEqual([call]);
			}
			// The refusal names the window or element it kept input from.
			expect(await failure(new ForegroundSession(), `${win}.raise()`, "refuse")).toContain(
				"nothing was sent to window 42.",
			);
			expect(await failure(new ForegroundSession(), `${el}.perform("AXRaise")`, "refuse")).toContain(
				"nothing was sent to element e1.",
			);
		});

		it("still sends background requests under refuse", async () => {
			const native = new ForegroundSession();
			const code = [
				`${win}.press("a");`,
				`${win}.press("a", { takeover: false });`,
				`${el}.perform("press");`,
				'await desktop.apps.open("test.editor");',
			].join("\n");
			await worker(native).value(code, { takeover: "refuse" });
			expect(native.calls).toEqual(["press:42:-", "press:42:false", "perform:press", "open:test.editor:-"]);
		});

		it("checks and sends the same option value when a getter changes between reads", async () => {
			// Each getter answers false on its first read and true afterwards.
			const flip = "(() => { let reads = 0; return () => reads++ > 0; })()";
			const code = [
				`const takeover = ${flip}, activate = ${flip}, held = ${flip}, element = ${flip};`,
				`${win}.press("a", { get takeover() { return takeover(); } });`,
				`${el}.click({ get takeover() { return element(); } });`,
				`${win}.holdKeys(["a"], { duration: 0, get takeover() { return held(); } });`,
				'await desktop.apps.open("test.editor", { get activate() { return activate(); } });',
			].join("\n");
			const native = new ForegroundSession();
			await worker(native).value(code, { takeover: "refuse" });
			expect(native.calls).toEqual([
				"press:42:false",
				"axClick:false",
				"holdKeys:42:false",
				"open:test.editor:false",
			]);
		});

		/** Runs `desktop.apps.open(...)` with each argument list under fallback and returns what native was asked to open. */
		async function opened(args: string[], native = new FakeNativeSession()) {
			const calls: Array<{ id: string; options?: ApplicationOpenOptions }> = [];
			native.openApplication = async (id, options) => {
				calls.push({ id, options });
				return { ...(await native.listApplications())[0]!, window: windowFixture };
			};
			const code = args.map(arg => `await desktop.apps.open(${arg});`).join("\n");
			await worker(native).value(code, { takeover: "fallback" });
			return calls;
		}

		it("opens a relative path in the session's folder, even a missing one, or under ~ in the user's home, and passes reveal and app on", async () => {
			const here = (name: string) => path.join(import.meta.dir, name);
			const home = (name = "") => path.join(os.homedir(), name);
			expect(
				await opened([
					'"computer.test.ts", { reveal: true }',
					'"computer.test.ts", { app: "Editor" }',
					'"./missing/report.pdf", { app: "./Editor.app" }',
					'"Editor"',
					'"/tmp/report.pdf"',
					'"https://example.com"',
					'"shell:AppsFolder\\\\Calculator!App"',
					'"~/Desktop/Bench/Inbox"',
					'"~/notes.txt", { app: "~/Applications/Editor.app" }',
					'"~"',
				]),
			).toEqual([
				{ id: here("computer.test.ts"), options: { reveal: true } },
				{ id: here("computer.test.ts"), options: { app: "Editor" } },
				{ id: here("missing/report.pdf"), options: { app: here("Editor.app") } },
				{ id: "Editor", options: {} },
				{ id: "/tmp/report.pdf", options: {} },
				{ id: "https://example.com", options: {} },
				{ id: "shell:AppsFolder\\Calculator!App", options: {} },
				{ id: home("Desktop/Bench/Inbox"), options: {} },
				{ id: home("notes.txt"), options: { app: home("Applications/Editor.app") } },
				{ id: home(), options: {} },
			]);
		});

		it("keeps an exact application ID or ~name over a same-named file in the session's folder or home", async () => {
			const native = new FakeNativeSession();
			native.listApplications = async () => [
				{ id: "computer.test.ts", name: "Editor", path: "/Applications/Editor.app", running: true, pid: 123 },
				{
					id: "~editor.desktop",
					name: "Tilde Editor",
					path: "/usr/share/applications/~editor.desktop",
					running: true,
					pid: 124,
				},
			];
			const args = [
				'"computer.test.ts"',
				'"README.md", { app: "computer.test.ts" }',
				'"~editor.desktop"',
				'"README.md", { app: "~editor.desktop" }',
				'"~Editor"',
			];
			expect(await opened(args, native)).toEqual([
				{ id: "computer.test.ts", options: {} },
				{ id: "README.md", options: { app: "computer.test.ts" } },
				{ id: "~editor.desktop", options: {} },
				{ id: "README.md", options: { app: "~editor.desktop" } },
				{ id: "~Editor", options: {} },
			]);
		});

		it("refuses focus() off macOS, where it moves keyboard focus, and keeps macOS's background focus", async () => {
			const focus = `${el}.focus()`;
			const elsewhere = new ForegroundSession();
			const message = await failure(elsewhere, focus, "refuse");
			expect(message).toStartWith("BackgroundUnavailable: focus() would");
			expect(message).toContain("Use setValue(), press() or another AX action");
			expect(elsewhere.calls).toEqual([]);
			await worker(elsewhere).value(focus, { takeover: "fallback" });
			expect(elsewhere.calls).toEqual(["focus:e1"]);
			const mac = new ForegroundSession("quartz");
			await worker(mac).value(focus, { takeover: "refuse" });
			expect(mac.calls).toEqual(["focus:e1"]);
		});

		it("refuses AXOpen on macOS, which brings an Open panel's application forward even when it fails", async () => {
			// Native runs whichever of the element's actions matches with ASCII case folded, after
			// trimming Unicode White_Space (U+0085 included), so every spelling of AXOpen is refused.
			for (const action of ["AXOpen", "Open", "open", " Open ", "axopen", "AxOpen", "\u0085open", "open\u0085"]) {
				const code = `${el}.perform(${JSON.stringify(action)})`;
				const mac = new ForegroundSession("quartz");
				const message = await failure(mac, code, "refuse");
				expect(message, action).toStartWith(
					`BackgroundUnavailable: perform(${JSON.stringify(action)}) would bring the window's application to the front`,
				);
				expect(message, action).toContain("keeps the agent in the background; nothing was sent");
				expect(message, action).toContain("Use press() on a button that does the same");
				expect(mac.calls, action).toEqual([]);
				// Native is sent the spelling the refusal checked.
				await worker(mac).value(code, { takeover: "fallback" });
				expect(mac.calls, action).toEqual(["perform:axopen"]);
			}
			// Names native runs as other actions still go through ("AX Open" names `AX Open`; U+FEFF is
			// not White_Space, so native keeps it in the name).
			const other = new ForegroundSession("quartz");
			const others = ["AX Open", "opener", "\ufeffopen", "open\ufeff"].map(
				action => `${el}.perform(${JSON.stringify(action)});`,
			);
			await worker(other).value(others.join("\n"), { takeover: "refuse" });
			expect(other.calls).toEqual([
				"perform:ax open",
				"perform:axopener",
				"perform:ax\ufeffopen",
				"perform:axopen\ufeff",
			]);
			const elsewhere = new ForegroundSession();
			await worker(elsewhere).value(`${el}.perform("AXOpen")`, { takeover: "refuse" });
			expect(elsewhere.calls).toEqual(["perform:AXOpen"]);
		});

		describe("macOS calls that open a menu", () => {
			class MacSession extends ForegroundSession {
				constructor() {
					super("quartz");
				}
				override async drag(target: string, _points: DesktopPoint[], opts?: PointerOptions | null): Promise<void> {
					this.calls.push(`drag:${target}:${opts?.takeover ?? "-"}`);
				}
				override async holdMouse(
					target: string,
					_x: number,
					_y: number,
					options: NativeHoldOptions,
				): Promise<void> {
					this.calls.push(`holdMouse:${target}:${options.takeover ?? "-"}`);
				}
			}

			const contextMenu = "would open a context menu";
			/** Each call kind that opens a context menu or names an item of the menu it opens, its native call, and what its refusal names. */
			const menus: Array<[code: string, call: string, named: string]> = [
				[`${el}.perform("AXShowMenu")`, "perform:axshowmenu", `perform("AXShowMenu") ${contextMenu}`],
				[`${el}.perform(" showMenu ")`, "perform:axshowmenu", `perform(" showMenu ") ${contextMenu}`],
				[`${el}.perform("show_menu")`, "perform:axshowmenu", `perform("show_menu") ${contextMenu}`],
				[`${el}.perform("axshowmenu")`, "perform:axshowmenu", `perform("axshowmenu") ${contextMenu}`],
				[`${el}.perform("AxShowMenu")`, "perform:axshowmenu", `perform("AxShowMenu") ${contextMenu}`],
				[`${el}.perform("AXShowMenu", { menu: ["Copy"] })`, "perform:axshowmenu", contextMenu],
				[
					`${el}.perform("press", { menu: ["New Folder"] })`,
					"perform:axpress",
					"perform with menu would open a menu",
				],
				[`${el}.press({ menu: ["New Folder"] })`, "perform:press", "press with menu would open a menu"],
				[
					'await desktop.ref("e1").press({ menu: ["New Folder"] })',
					"perform:press",
					"press with menu would open a menu",
				],
				[`${win}.click(1, 2, { button: "right" })`, "click:42:-", `click with button: "right" ${contextMenu}`],
				[`${win}.click(1, 2, { button: " Right " })`, "click:42:-", contextMenu],
				[`${win}.click(1, 2, { modifiers: ["ctrl"] })`, "click:42:-", `click with Control held ${contextMenu}`],
				[`${win}.click(1, 2, { modifiers: ["cmd+Control"] })`, "click:42:-", "click with Control held"],
				[`${win}.click(1, 2, { menu: ["Fonts"] })`, "click:42:-", "click with menu would open a menu"],
				[`${win}.doubleClick(1, 2, { button: "right" })`, "click:42:-", 'doubleClick with button: "right"'],
				[`${win}.drag([[1, 2], [3, 4]], { keys: ["control"] })`, "drag:42:-", "drag with Control held"],
				[
					`${win}.holdMouse(1, 2, { duration: 0, button: "right" })`,
					"holdMouse:42:-",
					'holdMouse with button: "right"',
				],
				[`${el}.click({ button: "right" })`, "axClick:-", `click with button: "right" ${contextMenu}`],
				[`${el}.click({ modifiers: ["ctrl"] })`, "axClick:-", "click with Control held"],
				[`${el}.doubleClick({ button: "right" })`, "axClick:-", 'doubleClick with button: "right"'],
				['await desktop.ref("e1").click({ button: "right", menu: ["Copy"] })', "axClick:-", contextMenu],
			];

			it("refuses each under refuse before anything is sent, naming the keyboard, the menu bar and the setting, and sends each under takeover", async () => {
				for (const [code, call, named] of menus) {
					const native = new MacSession();
					const message = await failure(native, code, "refuse");
					expect(message, code).toStartWith("BackgroundUnavailable: ");
					expect(message, code).toContain(named);
					expect(message, code).toContain("which takes the user's keyboard while it is open");
					expect(message, code).toContain('computer.takeover setting is "refuse"');
					expect(message, code).toContain("win.menu.select(...)");
					expect(message, code).toContain("an element action such as press()");
					expect(native.calls, code).toEqual([]);
					await worker(native).value(code, { takeover: "fallback" });
					expect(native.calls, code).toEqual([call]);
				}
			});

			it("still sends primary clicks, presses and other AX actions under refuse, and menu calls off macOS", async () => {
				const mac = new MacSession();
				const code = [
					`${win}.click(1, 2);`,
					`${win}.click(1, 2, { button: "middle", modifiers: ["ctrl"] });`,
					`${win}.click(1, 2, { modifiers: ["cmd", "shift"] });`,
					`${win}.drag([[1, 2], [3, 4]], { keys: ["space"] });`,
					`${el}.press();`,
					`${el}.perform("AXIncrement");`,
					`${el}.click();`,
				].join("\n");
				await worker(mac).value(code, { takeover: "refuse" });
				expect(mac.calls).toEqual([
					"click:42:-",
					"click:42:-",
					"click:42:-",
					"drag:42:-",
					"perform:press",
					"perform:axincrement",
					"axClick:-",
				]);
				const elsewhere = new ForegroundSession();
				const menu = [
					`${win}.click(1, 2, { button: "right" });`,
					`${el}.perform("AXShowMenu");`,
					`${el}.press({ menu: ["New Folder"] });`,
				].join("\n");
				await worker(elsewhere).value(menu, { takeover: "refuse" });
				expect(elsewhere.calls).toEqual(["click:42:-", "perform:AXShowMenu", "perform:press"]);
			});

			describe("popup buttons and menu buttons", () => {
				/** A macOS session whose elements are controls of `role`, recording the `refuseMenu` native gets. */
				class ControlSession extends MacSession {
					constructor(readonly role = "AXButton") {
						super();
					}
					override async axNode(ref: string): Promise<AxNode> {
						return { ...axNode, ref, nativeRole: this.role };
					}
					override async axSetValue(_ref: string, value: string): Promise<void> {
						this.calls.push(`setValue:${value}`);
					}
					override async click(
						target: string,
						_x: number,
						_y: number,
						opts?: PointerOptions | null,
					): Promise<void> {
						this.calls.push(`click:${target}:${opts?.refuseMenu ?? "-"}`);
					}
					override async axClick(_ref: string, opts?: PointerOptions | null): Promise<void> {
						this.calls.push(`axClick:${opts?.refuseMenu ?? "-"}`);
					}
					override async drag(
						target: string,
						_points: DesktopPoint[],
						opts?: PointerOptions | null,
					): Promise<void> {
						this.calls.push(`drag:${target}:${opts?.refuseMenu ?? "-"}`);
					}
					override async holdMouse(
						target: string,
						_x: number,
						_y: number,
						options: NativeHoldOptions,
					): Promise<void> {
						this.calls.push(`holdMouse:${target}:${options.refuseMenu ?? "-"}`);
					}
				}

				/** Each element call that opens a popup button's or menu button's menu, as measured on guest B. */
				const controls: Array<[role: string, code: string, call: string, named: string]> = [
					["AXPopUpButton", `${el}.press()`, "perform:press", "press() on an AXPopUpButton"],
					["AXMenuButton", `${el}.press()`, "perform:press", "press() on an AXMenuButton"],
					["AXPopUpButton", 'await desktop.ref("e1").press()', "perform:press", "press() on an AXPopUpButton"],
					[
						"AXPopUpButton",
						`${el}.perform("AXPress")`,
						"perform:axpress",
						'perform("AXPress") on an AXPopUpButton',
					],
					["AXMenuButton", `${el}.perform(" Press ")`, "perform:axpress", 'perform(" Press ") on an AXMenuButton'],
					[
						"AXPopUpButton",
						`${el}.perform("axpress")`,
						"perform:axpress",
						'perform("axpress") on an AXPopUpButton',
					],
					["AXPopUpButton", `${el}.setValue("Large")`, "setValue:Large", "setValue() on an AXPopUpButton"],
					["AXPopUpButton", `${el}.click()`, "axClick:-", "click on an AXPopUpButton"],
					["AXMenuButton", `${el}.doubleClick()`, "axClick:-", "doubleClick on an AXMenuButton"],
				];

				it("refuses each under refuse before anything is sent, naming the keyboard and the menu bar, and sends each under takeover", async () => {
					for (const [role, code, call, named] of controls) {
						const native = new ControlSession(role);
						const message = await failure(native, code, "refuse");
						expect(message, code).toStartWith("BackgroundUnavailable: ");
						expect(message, code).toContain(`${named} would open its menu`);
						expect(message, code).toContain("which takes the user's keyboard while it is open");
						expect(message, code).toContain('computer.takeover setting is "refuse"');
						expect(message, code).toContain("win.menu.select(...)");
						expect(message, code).toContain("tell the user the step needs their screen");
						expect(native.calls, code).toEqual([]);
						await worker(native).value(code, { takeover: "fallback" });
						expect(native.calls, code).toEqual([call]);
					}
				});

				it("still presses, sets and clicks other controls under refuse, and menu buttons off macOS", async () => {
					const button = new ControlSession();
					const code = [`${el}.press();`, `${el}.perform("AXPress");`, `${el}.setValue("x");`, `${el}.click();`];
					await worker(button).value(code.join("\n"), { takeover: "refuse" });
					expect(button.calls).toEqual(["perform:press", "perform:axpress", "setValue:x", "axClick:true"]);

					// A menu button's menu is a pull-down, so setValue and other actions do not open it.
					const menuButton = new ControlSession("AXMenuButton");
					await worker(menuButton).value(`${el}.setValue("x");\n${el}.perform("AXShowDefaultUI");`, {
						takeover: "refuse",
					});
					expect(menuButton.calls).toEqual(["setValue:x", "perform:axshowdefaultui"]);

					const elsewhere = new ForegroundSession();
					elsewhere.axNode = async ref => ({ ...axNode, ref, nativeRole: "AXPopUpButton" });
					await worker(elsewhere).value(`${el}.press();\n${el}.click();`, { takeover: "refuse" });
					expect(elsewhere.calls).toEqual(["perform:press", "axClick:-"]);
				});

				it("asks native to refuse a click landing on one, or a hold or drag starting on one, only under refuse on macOS", async () => {
					const code = [
						`${win}.click(1, 2);`,
						`${win}.doubleClick(1, 2);`,
						`${el}.click();`,
						`${win}.holdMouse(1, 2, { duration: 0 });`,
						`${win}.drag([[1, 2], [3, 4]]);`,
					].join("\n");
					const refusing = new ControlSession();
					await worker(refusing).value(code, { takeover: "refuse" });
					expect(refusing.calls).toEqual([
						"click:42:true",
						"click:42:true",
						"axClick:true",
						"holdMouse:42:true",
						"drag:42:true",
					]);
					const taking = new ControlSession();
					await worker(taking).value(code, { takeover: "fallback" });
					expect(taking.calls).toEqual(["click:42:-", "click:42:-", "axClick:-", "holdMouse:42:-", "drag:42:-"]);
				});

				it("reports native's refusal of such a press with the reason, the setting and the alternatives", async () => {
					const refusals = {
						click: "the click on window 42 (Code), which lands on a menu button or popup button,",
						drag: "the drag on window 42 (Code), which starts on a menu button or popup button,",
					};
					class LandingSession extends ControlSession {
						override async click(
							target: string,
							x: number,
							y: number,
							opts?: PointerOptions | null,
						): Promise<void> {
							await super.click(target, x, y, opts);
							if (opts?.refuseMenu)
								throw new Error(
									`BackgroundUnavailable: ${refusals.click} would open its menu; nothing was sent`,
								);
						}
						override async drag(
							target: string,
							points: DesktopPoint[],
							opts?: PointerOptions | null,
						): Promise<void> {
							await super.drag(target, points, opts);
							if (opts?.refuseMenu)
								throw new Error(
									`BackgroundUnavailable: ${refusals.drag} would open its menu; nothing was sent`,
								);
						}
					}
					for (const [method, code] of [
						["click", `${win}.click(1, 2)`],
						["drag", `${win}.drag([[1, 2], [3, 4]])`],
						// The setting refused the press, not the model's `takeover: false`.
						["click", `${win}.click(1, 2, { takeover: false })`],
					] as const) {
						const native = new LandingSession();
						const message = await failure(native, code, "refuse");
						// The same shape as the worker's own menu refusals: the press and its effect, the setting, the way around.
						expect(message, code).toStartWith(
							`BackgroundUnavailable: ${refusals[method]} would open its menu, which takes the user's keyboard while it is open`,
						);
						expect(message, code).toContain('computer.takeover setting is "refuse"');
						expect(message, code).toContain("win.menu.select(...)");
						expect(message, code).toContain("tell the user the step needs their screen");
						expect(message, code).not.toContain("no takeover happened");
						expect(native.calls, code).toEqual([`${method}:42:true`]);
					}
				});
			});
		});

		it("refuses control.acquire without asking the user", async () => {
			const native = new ForegroundSession();
			const { transport, error } = worker(native);
			const { message } = await error(acquire("Test task"), { takeover: "refuse" });
			expect(message).toStartWith("BackgroundUnavailable: control.acquire would");
			expect(message).toContain("Window input needs no control");
			expect(transport.outbound.some(outbound => outbound.type === "control-request")).toBe(false);
			expect(native.acquireCount).toBe(0);
		});

		it("releases a grant acquired before the user chose refuse, at the next run", async () => {
			const held = new ForegroundSession();
			held.controlActive = true;
			await worker(held).value("return 1", { takeover: "fallback" });
			expect(held.controlActive).toBe(true);
			await worker(held).value("return 1", { takeover: "refuse" });
			expect(held.controlActive).toBe(false);
		});
	});

	it("rejects model-supplied returnFocus on holds; only the host's rerun sets it", async () => {
		const native = new RefusingSession();
		const holds: NativeHoldOptions[] = [];
		native.holdKeys = async (_target, _keys, options) => {
			holds.push(options);
			if (options.takeover !== true) throw new Error(native.refusal);
		};
		native.holdMouse = async (_target, _x, _y, options) => {
			holds.push(options);
		};
		const win = 'const win = await desktop.window("42");';
		expect(await failure(native, `${win} await win.holdMouse(1, 2, { duration: 0, returnFocus: true });`)).toContain(
			"unknown option(s): returnFocus",
		);
		expect(holds).toEqual([]);
		await run(
			native,
			`${win} await win.holdMouse(1, 2, { duration: 0, takeover: true }); await win.holdKeys(['a'], { duration: 0 });`,
			"fallback",
		);
		expect(holds.map(options => options.returnFocus)).toEqual([undefined, undefined, true]);
	});

	it("says what a macOS takeover did with the user's keyboard, never that focus returned", async () => {
		const said = async (keyboard: DesktopKeyboardReturn, frontPid = 300, handedBack = true) => {
			const native = new RefusingSession();
			native.report = { handedBack, previousPid: 300, frontPid, keyboard };
			return notice(native);
		};
		expect(await said(DesktopKeyboardReturn.HandedBack)).toEndWith("handed the keyboard back to Notes's window");
		expect(await said(DesktopKeyboardReturn.HandedBack, 400)).toEndWith(
			"handed the keyboard back to Notes's window, but Mail is now front",
		);
		expect(await said(DesktopKeyboardReturn.LeftAsChosen)).toEndWith("focus is on Notes, left as the user chose");
		expect(await said(DesktopKeyboardReturn.LeftAsChosen, 400)).toEndWith("focus is on Mail, left as the user chose");
		expect(await said(DesktopKeyboardReturn.NotSent)).toContain("not its window's keyboard");
		// WindowServer refused the hand-back: nothing was sent, and the notice does not claim one.
		expect(await said(DesktopKeyboardReturn.NotSent, 300, false)).toEndWith(
			"focus is on Notes; macOS refused the hand-back or the user's last input was still being read, so nothing was sent to its window",
		);
		expect(await said(DesktopKeyboardReturn.FrontOnly)).toEndWith(
			"handed the front back to Notes, which shows no window",
		);
		expect(await said(DesktopKeyboardReturn.Kept)).toEndWith("focus is on Notes");
	});

	it("reports where native saw focus end, not the window list's focused flag", async () => {
		const reported = (report: DesktopFocusReturn | null) => {
			const native = new RefusingSession();
			native.report = report;
			return notice(native);
		};
		const third = await reported({ handedBack: false, previousPid: 300, frontPid: 400 });
		expect(third).toContain("on Mail");
		expect(third).toContain("did not return to Notes");
		expect(third).not.toContain("returned to");
		const stayed = await reported({ handedBack: false, previousPid: 300, frontPid: 200 });
		expect(stayed).toContain("stayed on Wish");
		expect(stayed).toContain("did not return to Notes");
		const unread = await reported(null);
		expect(unread).toContain("not confirmed");
		expect(unread).not.toContain("Notes");
		expect(await reported({ handedBack: true, previousPid: 300 })).toContain("not confirmed");
	});
});

describe("window() waiting for a window to appear", () => {
	class OpeningSession extends FakeNativeSession {
		listings = 0;
		constructor(readonly appearsAt: number) {
			super();
		}
		override async listApplications() {
			if (this.listings < this.appearsAt) return [];
			return [
				{ id: "org.example.preview", name: "Preview", path: "/Applications/Preview.app", running: true, pid: 4 },
			];
		}
		override async listWindows(): Promise<DesktopWindow[]> {
			this.listings += 1;
			return this.listings >= this.appearsAt
				? [windowFixture, { ...windowFixture, id: "151", app: "Preview", title: "report.pdf", pid: 4 }]
				: [windowFixture];
		}
	}

	const run = (native: NativeDesktopSession, code: string, options: RunOptions = {}) =>
		worker(native).run(code, { timeoutMs: 5_000, ...options });

	/** One event-loop turn, which fake timers leave alone: every pending promise of the worker runs first. */
	function turn(): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		return promise;
	}

	/**
	 * Under fake timers, let `native` list `count` times, moving the clock one 100 ms poll interval after each
	 * listing but the last, once the worker is asleep in that interval.
	 */
	async function pollListings(native: OpeningSession, count: number): Promise<void> {
		for (let listed = 1; ; listed++) {
			while (native.listings < listed) await turn();
			if (listed === count) return;
			await turn();
			vi.advanceTimersByTime(100);
		}
	}

	/** Runs `body` under fake timers. */
	async function withFakeTimers(body: () => Promise<void>): Promise<void> {
		vi.useFakeTimers();
		try {
			await body();
		} finally {
			vi.useRealTimers();
		}
	}

	it("polls a filter with wait until the window appears in a read-only run", () =>
		withFakeTimers(async () => {
			const native = new OpeningSession(4);
			const pending = run(
				native,
				'return (await desktop.window({ app: "org.example.preview", title: "report.pdf", wait: 2000 })).id',
				{ readOnly: true },
			);
			await pollListings(native, 4);
			await turn();
			vi.advanceTimersByTime(2000);
			expect(payloadOf(await pending).returnValue).toBe("151");
			expect(native.listings).toBe(4);
		}));

	it("stops polling when the run is cancelled by its deadline", () =>
		withFakeTimers(async () => {
			const native = new OpeningSession(Number.POSITIVE_INFINITY);
			const pending = run(native, 'return await desktop.window({ app: "Preview", wait: 10000 })', {
				timeoutMs: 300,
			});
			// Listings at 0, 100 and 200 ms; the 300 ms deadline cancels the run during the next interval.
			await pollListings(native, 3);
			await turn();
			vi.advanceTimersByTime(100);
			expect(errorOf(await pending).message).toContain("timed out");
			// A loop that outlived its run would list again in each later interval.
			for (let interval = 0; interval < 5; interval++) {
				await turn();
				vi.advanceTimersByTime(100);
			}
			await turn();
			expect(native.listings).toBe(3);
		}));

	it("still fails at once without wait", async () => {
		const native = new OpeningSession(4);
		expect(errorOf(await run(native, 'return await desktop.window({ app: "Preview" })')).message).toStartWith(
			'no window matches {"app":"Preview"}',
		);
		expect(native.listings).toBe(1);
	});

	it("reports the window miss after waiting when nothing appears", () =>
		withFakeTimers(async () => {
			const native = new OpeningSession(Number.POSITIVE_INFINITY);
			const pending = run(native, 'return await desktop.window({ app: "Preview", wait: 300 })');
			// Listings at 0, 100 and 200 ms and the last at the 300 ms deadline.
			await pollListings(native, 4);
			const { message } = errorOf(await pending);
			expect(message).toStartWith('no window matches {"app":"Preview","wait":300}');
			expect(message).toContain("Open windows by app");
			expect(native.listings).toBe(4);
		}));

	it.each(["60000", "NaN", '"soon"'])("refuses an invalid wait of %s", async wait => {
		const native = new OpeningSession(1);
		const result = await run(native, `return await desktop.window({ app: "Preview", wait: ${wait} })`);
		expect(errorOf(result).message).toContain("window({ wait }) takes milliseconds from 0 to 10000");
		expect(native.listings).toBe(0);
	});

	it("resolves a delayed window through Python keyword filters", async () => {
		const native = new OpeningSession(3);
		const result = await pyWorker(native)(
			'win = await computer.window(app="Preview", title="report.pdf", wait=2000)\nprint(win.id)',
		);
		expect(result.exitCode).toBe(0);
		expect(result.output.trim().split("\n").at(-1)).toBe("151");
		expect(native.listings).toBe(3);
	});
});
