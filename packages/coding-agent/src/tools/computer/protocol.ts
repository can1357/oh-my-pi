import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import type { CaptureRegion, DesktopCapabilities, DesktopCapture, DesktopScreenState } from "@oh-my-pi/pi-natives";
import * as prompt from "@oh-my-pi/pi-utils/prompt";
import escapeAfterCallMessage from "../../prompts/tools/computer-escape-after-call.md" with { type: "text" };
import escapeRefusedMessage from "../../prompts/tools/computer-escape-refused.md" with { type: "text" };
import escapeStoppedMessage from "../../prompts/tools/computer-escape-stopped.md" with { type: "text" };
import coveredCaptureNote from "../../prompts/tools/computer-covered-capture.md" with { type: "text" };
import coveredTreeNote from "../../prompts/tools/computer-covered-tree.md" with { type: "text" };
import screenLockedCaptureNote from "../../prompts/tools/computer-screen-locked-capture.md" with { type: "text" };
import secureInputTemplate from "../../prompts/tools/computer-secure-input.md" with { type: "text" };
import secureInputHeldTemplate from "../../prompts/tools/computer-secure-input-held.md" with { type: "text" };
import screenStateTemplate from "../../prompts/tools/computer-screen-state.md" with { type: "text" };
import type { CursorAppearance } from "../cursor-appearance";

export { COMPUTER_WORKER_ARG } from "../../cli/worker-selectors";

/** Frozen run settings transferred from the host session to the worker. */
export interface ComputerSessionSnapshot {
	cwd: string;
	sessionId: string;
	/** Registry id of the agent the run acts for; another session waiting for its input lock names it. */
	agentId?: string;
	captureMaxWidth: number;
	captureMaxHeight: number;
	display: string;
	/** `computer.agentCursor`: show the native agent cursor overlay when the session is created. */
	agentCursor: boolean;
	/** Omitted when the run leaves the cursor alone, as an inspection does. */
	cursorAppearance?: CursorAppearance;
	readOnly: boolean;
	/** `computer.takeover`: when window input takes over rather than running in the background. */
	takeover: ComputerTakeoverMode;
	/**
	 * The agent turn the run belongs to, if any: once it acts, the display stays awake until that turn's
	 * `release-display` rather than for the native grace period after its last request.
	 */
	displayTurn?: number;
}

/**
 * The user's `computer.takeover` setting. `fallback` (the default) reruns a call whose background route is
 * unavailable in takeover, and the model may pass `takeover` on a call; `refuse` never takes over, refusing the
 * model's `takeover: true`. Under `foreground` and `always` omp alone decides, and the model has no `takeover`
 * option: `foreground` takes over a target window already in front, `always` every window and element input
 * call, and both rerun a call whose background route is unavailable in takeover.
 */
export type ComputerTakeoverMode = "fallback" | "foreground" | "always" | "refuse";

/** Whether the model may pass `takeover` on an input call: only in the modes that predate omp deciding. */
export function modelChoosesTakeover(mode: ComputerTakeoverMode): boolean {
	return mode === "fallback" || mode === "refuse";
}

/** Reply envelope for a session tool invoked by desktop JavaScript. */
export type ToolReply = { ok: true; value: unknown } | { ok: false; error: RunErrorPayload };

/**
 * The host's answer to a live confirmation: the user approved or declined, policy denied the request,
 * nobody could be asked because the session has no local interactive UI (a subagent,
 * print mode or another headless run), or nobody answered before the confirmation's `timeoutMs` closed it.
 */
export type ControlVerdict = "approved" | "denied" | "no-ui" | "unanswered";

/** Privileged operations confirmed individually by the local host, never by the evaluated script. */
export type ComputerConsent = "control" | "captureScoped" | "frames" | "gesture" | "paste" | "viewer" | "systemAudio";

/** Where the native session counts the user's Escape stops, and how many the user's latest message acknowledged. */
export interface ComputerEscapeScope {
	key: string;
	acknowledged: number;
}

/** Commands accepted by the persistent computer worker. */
export type ComputerWorkerInbound =
	| { type: "ping"; id: string }
	| {
			type: "run";
			id: string;
			code: string;
			timeoutMs: number;
			session: ComputerSessionSnapshot;
			escape: ComputerEscapeScope;
	  }
	| { type: "capabilities"; id: string; session: ComputerSessionSnapshot; escape: ComputerEscapeScope }
	| { type: "abort"; id: string }
	| { type: "revoke-control"; id: string; preserveCanvas: boolean }
	/** Agent turn `turn` ended: let the display sleep now, keeping every other piece of session state. */
	| { type: "release-display"; turn: number }
	/**
	 * Turn `from` stopped for a dialog and went on as turn `turn`: the run of turn `from` still active holds the display
	 * again, until turn `turn` ends.
	 */
	| { type: "resume-display"; from: number; turn: number }
	| { type: "tool-reply"; id: string; reply: ToolReply }
	| { type: "close" };

/**
 * Tells the model a run ended with macOS secure input on, when the user's
 * Escape and typing never reach omp. While locked, the lock note already says
 * keys fail (the lock screen's own field may be the holder).
 */
export function secureInputNotice(capabilities: DesktopCapabilities | undefined): string | undefined {
	if (!capabilities?.secureInput || capabilities.screenLocked) return undefined;
	return prompt.render(secureInputTemplate, { secureInputApp: capabilities.secureInputApp });
}

/** The one line a run carries instead of the full note while secure input stays on with the same holder. */
export function secureInputReminder(capabilities: DesktopCapabilities): string {
	return prompt.render(secureInputHeldTemplate, { secureInputApp: capabilities.secureInputApp });
}

/** Successful computer run output returned to the host supervisor. */
export interface ComputerRunOk {
	displays: Array<TextContent | ImageContent>;
	returnValue: unknown;
	screenshots: ComputerScreenshot[];
	capabilities?: DesktopCapabilities;
}

/** Supervisor result: successful output, or partial output with `error` describing the failed run. */
export type ComputerRunResult = ComputerRunOk & { error?: RunErrorPayload };

/** Result of a computer call the user stopped with physical Escape during takeover input. */
export const ESCAPE_STOPPED_MESSAGE = prompt.render(escapeStoppedMessage);

/** Result of a computer call that finished, its input out, before the user's Escape stopped computer use. */
export const ESCAPE_AFTER_CALL_MESSAGE = prompt.render(escapeAfterCallMessage);

/** Refusal of every later computer call until the user's next message acknowledges their Escape stop. */
export const ESCAPE_REFUSED_MESSAGE = prompt.render(escapeRefusedMessage);

/** Appended to a screenshot taken while the session's desktop is unavailable. */
export function screenLockedCaptureNotice(platform: NodeJS.Platform = process.platform): string {
	return prompt.render(screenLockedCaptureNote, { windows: platform === "win32" });
}

/** Appended to a window screenshot taken while nothing of the window showed on screen. */
export const COVERED_CAPTURE_NOTICE = prompt.render(coveredCaptureNote);

/** Closing line of an `ax()` tree read from a window that appeared fully covered around the read. */
export const COVERED_TREE_NOTICE = prompt.render(coveredTreeNote);

/**
 * Tells the model a run ended with the screen locked or the session's
 * display asleep, so lock-screen pixels and failed captures are not taken
 * for the app's state. Input is never refused because of it.
 */
export function screenStateNotice(
	state: DesktopScreenState | undefined,
	platform: NodeJS.Platform = process.platform,
): string | undefined {
	if (!state?.screenLocked && !state?.displayAsleep) return undefined;
	return prompt.render(screenStateTemplate, {
		screenLocked: state.screenLocked,
		displayAsleep: state.displayAsleep,
		windows: platform === "win32" && state.screenLocked,
	});
}

/**
 * The platform whose desktop semantics describe a session: a Windows helper
 * reports itself as such even though the worker process runs in WSL.
 */
export function effectiveDesktopPlatform(value: object | undefined): NodeJS.Platform {
	if (
		value &&
		(("desktopPlatform" in value && value.desktopPlatform === "win32") ||
			("displayServer" in value && value.displayServer === "windows") ||
			("backend" in value && value.backend === "win32"))
	) {
		return "win32";
	}
	return process.platform;
}

/** Screenshot or zoom emitted during one computer run, with its full input coordinate frame. */
export interface ComputerScreenshot {
	path: string;
	width: number;
	height: number;
	coordinateWidth: number;
	coordinateHeight: number;
	region?: CaptureRegion;
	sourceWidth?: number;
	sourceHeight?: number;
	target: string;
	/** Latest delivered full frame for this exact target; not an input or capture grant. */
	observationId?: string;
	observationOwner?: DesktopCapture["observationOwner"];
	acquiredMs?: number;
	timestampKind?: string;
	windowIsolated?: boolean;
	/** The session was locked, disconnected or on a secure desktop when captured. */
	screenLocked?: true;
	/** The target window appeared fully covered around the capture, and its app can stop drawing while covered. */
	covered?: true;
}

/** Clone-safe error metadata returned across the worker boundary. */
export interface RunErrorPayload {
	name: string;
	message: string;
	stack?: string;
	isToolError: boolean;
	isAbort: boolean;
}

/** Events emitted by the persistent computer worker. */
export type ComputerWorkerOutbound =
	| { type: "ready" }
	| { type: "session-opened"; agentCursor: boolean }
	| { type: "control-revoked"; id: string }
	| { type: "pong"; id: string }
	| { type: "result"; id: string; ok: true; payload: ComputerRunOk }
	| { type: "result"; id: string; ok: false; error: RunErrorPayload; output?: ComputerRunOk }
	| { type: "capabilities"; id: string; ok: true; capabilities: DesktopCapabilities }
	| { type: "capabilities"; id: string; ok: false; error: RunErrorPayload }
	| { type: "tool-call"; id: string; runId: string; name: string; args: unknown }
	| {
			type: "control-request";
			id: string;
			runId: string;
			operation: ComputerConsent;
			reason: string;
			timeoutMs: number;
	  }
	| { type: "escape-stop"; key: string; count: number; epoch: number }
	| { type: "closed" };

/** Transport used by the worker core in Bun workers and tests. */
export interface ComputerWorkerTransport {
	send(message: ComputerWorkerOutbound, transfer?: Bun.Transferable[]): void;
	onMessage(handler: (message: ComputerWorkerInbound) => void): () => void;
	close(): void;
}
