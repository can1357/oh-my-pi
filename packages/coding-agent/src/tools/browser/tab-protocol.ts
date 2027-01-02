import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import type { ImageTokenization } from "@oh-my-pi/pi-catalog/compat/image-tokenization";
import type { CursorAppearance } from "../cursor-appearance";
import { ToolError } from "../tool-errors";
import type { Viewport } from "puppeteer-core";
import type { FrontTabSource, NativeTabWindow } from "./native-windows";
import type { HiddenFrame } from "./relay/protocol";
import type { WithheldPage } from "./relay/withheld";

export type Transferable = Bun.Transferable;

/** An old relay ignores unknown query parameters but rejects an unknown upgrade path.
 * Negotiate before a claim, auto-attach or Target.createTarget can trigger a sweep. */
export function relayWorkerEndpoint(endpoint: string, targetId?: string, preserve = false): string {
	const url = new URL(endpoint);
	if (targetId) url.searchParams.set("claim", targetId);
	if (preserve) url.pathname = `${url.pathname.replace(/\/+$/, "")}/preserve-foreign-frames`;
	return url.toString();
}

export function relayUpgradeRequired(): ToolError {
	return new ToolError(
		"Could not confirm browser.relayPreserveForeignFrames support. Update and restart the omp relay or turn the setting off. No sweep fallback was attempted.",
	);
}

export interface ObservationEntry {
	id: number;
	role: string;
	name?: string;
	value?: string | number;
	description?: string;
	keyshortcuts?: string;
	/**
	 * For an element whose name another element shares, or that sits in a menu: the menu items, headings and named
	 * regions above it and its own name, joined by ` › ` (`Kart › Kredi Kartı`).
	 */
	path?: string;
	states: string[];
}

type PageViewport = { width: number; height: number; deviceScaleFactor?: number };

export interface Observation {
	url: string;
	title?: string;
	viewport: PageViewport;
	scroll: { x: number; y: number; width: number; height: number; scrollWidth: number; scrollHeight: number };
	elements: ObservationEntry[];
	/** Summary used by the printed form when elements were filtered. */
	filter?: { label: string; total: number };
}

export interface ScreenshotResult {
	dest: string;
	mimeType: string;
	bytes: number;
	width: number;
	height: number;
}

/**
 * What rescales an image between the tool and the session's model: the vendor's own resize and the edge the
 * host passes. A screenshot is sized to pass both untouched, so positions on it stay positions on the page.
 */
export interface ScreenshotLimits {
	/** The model's resize rule; unset when the catalog names none. */
	tokenization?: ImageTokenization;
	/** Longest edge the host passes to the model; unset when it keeps the image's size. */
	maxEdge?: number;
	/**
	 * Set where the model's wire sends a screenshot's `detail: "original"` tag as it is. Elsewhere the wire
	 * drops it and the provider's default level sizes the image.
	 */
	detail?: "original";
}

export interface SessionSnapshot {
	cwd: string;
	browserScreenshotDir?: string;
	/** Force non-WebP screenshot encoding (e.g. for Ollama). Unset honors `OMP_NO_WEBP`. */
	excludeWebP?: boolean;
	/** Image limits of the session's active model; unset without one. */
	screenshotLimits?: ScreenshotLimits;
	/** The session's eval has the computer prelude: notices may name `computer.window(id)`. */
	computerWindows?: boolean;
	/**
	 * How the omp relay's page overlay draws this call's input: the calling agent's cursor. Unset for other tabs and for
	 * omp's own runs (an open's navigation), which leave the tab's last appearance as it was.
	 */
	cursor?: { slot?: number; appearance: CursorAppearance };
}

/**
 * The page an attach worker drives. `create`: open and own a background tab in a
 * spawned browser, relay or CDP endpoint; `nearTargetId` selects the relay browser when given,
 * and `reload` loads a URL once the page is set up (a recycle re-creating a page that closed with
 * its old worker's connection). `owned`: an omp tab adopted after recycle. `borrowed`: a user's
 * page, never closed, and focus-emulated only in a browser the user drives (see `userDriven`).
 */
export type AttachPage =
	| { kind: "create"; nearTargetId?: string; reload?: { url: string; timeoutMs: number } }
	| { kind: "owned" | "borrowed"; targetId: string };

/** omp created the payload's page: closing the tab closes the page. */
export function ownsPage(payload: WorkerInitPayload): boolean {
	return payload.mode === "headless" || payload.page.kind !== "borrowed";
}

/** Globals every page has and omp's Bun runtime lacks: run code that cannot find one was written for the page. */
export const PAGE_ONLY_GLOBAL_RE =
	/^(document|window|location|history|localStorage|sessionStorage|customElements|getComputedStyle|CSS|HTML\w*Element|Element|Node) is not defined$/;

/**
 * Whether run code itself, in omp's runtime, reached for a page-only global. An exception thrown in the page arrives
 * as a plain `Error` that Puppeteer names after it, so it never counts. A floating rejection arrives wrapped: one
 * reason as the wrapper's `cause`, or, once an in-process run returned, all of them in its `rejections`.
 */
export function isMissingPageGlobal(error: unknown): boolean {
	if (error instanceof ReferenceError) return PAGE_ONLY_GLOBAL_RE.test(error.message);
	if (!(error instanceof Error)) return false;
	if (error.cause instanceof ReferenceError) return isMissingPageGlobal(error.cause);
	const rejections = error instanceof ToolError ? error.context?.rejections : undefined;
	return Array.isArray(rejections) && rejections.some(isMissingPageGlobal);
}

/** Init fields every worker mode takes. */
interface WorkerInitCommon {
	browserWSEndpoint: string;
	safeDir: string;
	/** The tab's upload staging folder, which outlives a recycled worker; see `UploadStaging`. */
	uploadDir: string;
	viewport?: Viewport;
	dialogs?: "accept" | "dismiss";
	/** Hostname patterns allowed for every page request. */
	allowedDomains?: string[];
	/** Document-start JavaScript sources registered before navigation. */
	initScripts?: string[];
	/** Absolute directory enabled for completed downloads. */
	downloadsPath?: string;
	/** Explicit tab user agent applied during worker initialization. */
	userAgent?: string;
	/** Ignore invalid HTTPS certificates for this page. */
	insecure?: boolean;
	/**
	 * The tab drives a relay page whose worker asked the relay to leave other extensions' frames alone
	 * (`browser.relayPreserveForeignFrames`): Chrome's debugger refusal reaches the call instead of a sweep.
	 */
	preserveForeignFrames?: boolean;
	/**
	 * The browser draws its windows on the user's screen, so a call can raise native ones, and this tab list says
	 * whether the call's tab is the one in front of its window. Unset for a headless browser (whose recycled tabs
	 * attach too) and for a browser whose tab list cannot say.
	 */
	frontTab?: FrontTabSource;
	/** Known local browser process, used to reject another app at the same screen frame. */
	browserPid?: number;
}

export type WorkerInitPayload =
	| (WorkerInitCommon & {
			mode: "headless";
			/** Keep the page tied to an OMP-owned worker without pinning a visible window's layout viewport. */
			emulateViewport?: boolean;
	  })
	| (WorkerInitCommon & {
			mode: "attach";
			page: AttachPage;
			/**
			 * Post-timeout recycle: before adopting the page, dismiss any open JS dialog and
			 * stop a pending navigation so a blocked target cannot stall worker init (which
			 * previously force-killed the tab). Never set for first-time Electron attach.
			 */
			recover?: boolean;
			/**
			 * The user drives this browser (connected, relay): downloads keep its one browser-wide folder and real file
			 * names, since the user's own downloads land there too. The page, borrowed user tabs included, is also
			 * focus-emulated so a background tab takes trusted input without being selected; the emulation ends with
			 * the CDP session (on the relay, with the bridge's last session of the tab). Unset means an OMP-launched
			 * browser.
			 */
			userDriven?: boolean;
			/** The browser is the omp relay: downloads arrive as page events, and the relay names where Chrome saved them. */
			relay?: boolean;
			/**
			 * The adopted tab was opened in front of its window, so it has been shown: a recycled managed browser tab,
			 * which a headless-mode worker opened that way.
			 */
			openedInFront?: boolean;
	  });

/** Result of one host tool requested by browser-run JavaScript. */
export type ToolReply = { ok: true; value: unknown } | { ok: false; error: RunErrorPayload };

export type WorkerInbound =
	| { type: "init"; payload: WorkerInitPayload }
	| {
			type: "run";
			id: string;
			name: string;
			code: string;
			timeoutMs: number;
			/** When the caller stops waiting for the result (`Date.now()`), if that is not the end of `timeoutMs`. */
			replyBy?: number;
			session: SessionSnapshot;
			/** Let the actions before the run land first, as `tab.observe()` does. */
			settle?: boolean;
	  }
	| { type: "abort"; id: string; expectedCleanup?: boolean }
	| { type: "tool-reply"; id: string; reply: ToolReply }
	/** `keepPage` leaves a page omp created open in its browser; only the worker's hold on it goes. */
	| { type: "close"; keepPage?: boolean }
	/** Read where the page is now; answered with an `info` message of the same `id`. */
	| { type: "info"; id: string };

export interface ReadyInfo {
	url: string;
	title?: string;
	viewport: PageViewport;
	targetId: string;
	/** Other extensions' frames the omp relay hid in the tab before this worker adopted it. */
	hiddenFrames?: HiddenFrame[];
}

export interface RunResultOk {
	displays: Array<TextContent | ImageContent>;
	returnValue: unknown;
	screenshots: ScreenshotResult[];
	/** The run finished but tab-scoped browser state was not restored; the tab must be recycled. */
	recoverTab?: boolean;
}

/**
 * How a run ended, with the other extensions' frames the omp relay hid in the tab while it or an earlier run went on,
 * which the supervisor holds for the tab whether the run succeeded or not.
 */
export type RunOutcome = ({ ok: true; payload: RunResultOk } | { ok: false; error: RunErrorPayload }) & {
	hiddenFrames?: HiddenFrame[];
};

export interface RunErrorPayload {
	name: string;
	message: string;
	stack?: string;
	isToolError: boolean;
	isAbort: boolean;
	/** The worker could not restore tab-scoped browser state and must be recycled. */
	recoverTab?: boolean;
	/** The run's own code reached for a page-only global ({@link isMissingPageGlobal}). */
	missingPageGlobal?: boolean;
	/** `tab.goto` outlasted its budget; the page stays on what loaded. */
	navigationTimeout?: boolean;
	/** The page's renderer crashed; the worker runs nothing more and must be recycled. */
	rendererCrashed?: boolean;
	/**
	 * Chrome ended the debugger attachment the page is driven through (omp browser relay) `during` this run, after
	 * its code started, or `before` it, so nothing ran; the worker runs nothing more. `reason` is Chrome's
	 * (`target_closed`, `canceled_by_user`): after a user cancel the relay hides the tab, otherwise it is re-adopted.
	 */
	debuggerDetached?: { when: "during" | "before"; reason: string; url?: string };
	/**
	 * The page's Puppeteer session went stale (main frame detached, CDP session closed) `during` this run, after its
	 * code started, or `before` it, so nothing ran; the supervisor reattaches the target on a new worker. `closed`:
	 * the page itself closed, which a reattach cannot undo.
	 */
	pageLost?: { when: "during" | "before"; closed: boolean };
	/**
	 * The relay tab could not be adopted: Chrome keeps omp out of it over what it shows (its PDF viewer, another
	 * extension's page or frame). The tab is the user's still; adopting it may work once it leaves that page.
	 */
	withheld?: WithheldPage;
}

export type WorkerOutbound =
	/**
	 * Puppeteer loaded, browser connected. Sent before page acquisition so the supervisor's cold-start budget
	 * bounds only the realm setup (cold import + connect); page creation runs under the ready wait.
	 */
	| { type: "setup" }
	/**
	 * The headless page was created (before the potentially slow post-creation CDP work such as stealth and
	 * viewport). Lets the supervisor close exactly this target if it kills the worker during init — a killed
	 * worker can't clean up after itself.
	 */
	| { type: "page-created"; targetId: string }
	/**
	 * The page closed while omp was not closing it. Not sent once the worker stops; a supervisor that cannot
	 * see the page in the browser's target list (a connection-scoped page) releases the tab on it.
	 */
	| { type: "page-closed" }
	| { type: "ready"; info: ReadyInfo }
	/** Answers an `info` request: where the page is now; null when the page could not be read. */
	| { type: "info"; id: string; info: ReadyInfo | null }
	| { type: "init-failed"; error: RunErrorPayload }
	| ({ type: "result"; id: string } & RunOutcome)
	| { type: "tool-call"; id: string; runId: string; name: string; args: unknown }
	/** Something the tab raised while run `id` goes on, for its caller at once rather than with the run's result. */
	| { type: "notice"; id: string; text: string }
	/** Where the tab's browser window is on screen, whenever its worker locates it anew; for `browser.chromeDialogs()`. */
	| { type: "native-window"; window?: NativeTabWindow }
	| { type: "log"; level: "debug" | "warn" | "error"; msg: string; meta?: Record<string, unknown> }
	| { type: "closed" };

export interface Transport {
	send(msg: WorkerOutbound | WorkerInbound, transferList?: Transferable[]): void;
	onMessage(handler: (msg: WorkerOutbound | WorkerInbound) => void): () => void;
	close(): void;
}
