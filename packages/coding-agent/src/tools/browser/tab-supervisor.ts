import {
	errorMessage,
	getProjectDir,
	getPuppeteerDir,
	logger,
	postmortem,
	prompt,
	Snowflake,
	untilAborted,
	withTimeout,
	workerHostEntry,
} from "@oh-my-pi/pi-utils";
import type { Model } from "@oh-my-pi/pi-ai";
import { resolveImageMaxEdge, resolveImageTokenization } from "@oh-my-pi/pi-catalog/compat/image-tokenization";
import type { CDPSession, Target, Viewport } from "puppeteer-core";
import { listenWorkerErrors, logWorkerMessage } from "../../subprocess/worker-client";
import { TOOL_TIMEOUTS } from "../tool-timeouts";
import { webpExclusionForModel } from "../../utils/image-input";
import { redactUrlForLog } from "../../utils/redact-url";
import hiddenFramesNotice from "../../prompts/tools/browser-hidden-frames.md" with { type: "text" };
import type { ToolSession } from "../index";
import { expandPath } from "../path-utils";
import { cursorAppearance, cursorSlot } from "../cursor-appearance";
import { cfgAgentCursorStyle } from "../settings";
import { CELL_BUDGET_SLACK_MS } from "../run-scope";
import { ToolAbortError, toWorkerErrorPayload } from "../tool-errors";
import { ToolError } from "../tool-errors";
import { gracefulKillTreeOnce, isChromiumBrowserExecutable, pickElectronTarget } from "./attach";
import type * as Cmux from "./cmux/cmux-tab";
import { CmuxUnavailableError, mapWaitUntil } from "./cmux/rpc";
import { browserConnection, DEFAULT_VIEWPORT, privateTargetId, targetIdForPage, targetIdForTarget } from "./launch";
import type { FrontTabSource, NativeTabWindow, PopupTab } from "./native-windows";
import {
	closeCdpTarget,
	closeRelayTarget,
	forgetSharedTarget,
	forgetSharedTargets,
	recordSharedTarget,
	type SharedTargetScope,
} from "./orphan-registry";
import { stopSharedBrowserIfUnreachable } from "./shared-daemon";
import {
	acquireBrowser,
	type BrowserHandle,
	type BrowserKindTag,
	type CmuxBrowserHandle,
	holdBrowser,
	killParkedSpawnedApps,
	type PuppeteerBrowserHandle,
	type PuppeteerBrowserKind,
	releaseBrowser,
	sharedTargetScopeOf,
	type TernBrowserHandle,
	type WebKitBrowserHandle,
} from "./registry";
import { isLoopbackRelayUrl } from "./relay/kind";
import type { HiddenFrame, TabNavigation } from "./relay/protocol";
import { describeWithheldPage, detachedToPage, PDF_FETCH_HINT, type WithheldPage } from "./relay/withheld";
import {
	type AttachPage,
	isMissingPageGlobal,
	ownsPage,
	type ReadyInfo,
	relayWorkerEndpoint,
	type RunErrorPayload,
	type RunResultOk,
	type ScreenshotLimits,
	type SessionSnapshot,
	type Transferable,
	type Transport,
	type WorkerInbound,
	type WorkerInitPayload,
	type WorkerOutbound,
} from "./tab-protocol";

import { cfgBrowserScreenshotDir } from "./settings";
import { renderTabCall, type TabCallStep } from "./tab-call";
import { listTernBlocks, noTernBlockError, pickTernBlock } from "./tern/blocks";
import type * as Tern from "./tern/tern-tab";
import { TernError, TernPageUnfinishedError } from "./tern/wire";
import { newUploadStagingDir, removeUploadStaging, sweepUploadStaging } from "./upload-files";
import { WebKitUnavailableError } from "./webkit/host";

// Coding-agent binary/bundle workers route through the CLI entrypoint with a
// hidden argv mode, so compiled/npm builds only need one JavaScript entry.

interface WorkerHandle {
	send(msg: WorkerInbound, transferList?: Transferable[]): void;
	onMessage(handler: (msg: WorkerOutbound) => void): () => void;
	onError(handler: (error: Error) => void): () => void;
	/** Fires when the worker exits on its own (crash, `process.exit`); never after `terminate()`. */
	onExit(handler: (exitCode: number) => void): () => void;
	terminate(): Promise<void>;
	readonly mode: "worker" | "inline";
}

export type DialogPolicy = "accept" | "dismiss";

export interface PendingRun {
	resolve(result: RunResultOk): void;
	reject(error: unknown): void;
	session: ToolSession;
	signal?: AbortSignal;
	toolCalls: Map<string, AbortController>;
	/**
	 * Fires when `releaseTab` closes the tab out from under an in-flight run
	 * (sibling `browser close --all`, session-scoped reap, etc.). Composed
	 * into the cmux run's signal so `wait(...)`, cmux socket calls, and the
	 * facade proxies unwind promptly instead of blocking to the run's
	 * timeout. `pending.reject` still fires first so the awaiting caller
	 * sees the tab-close error immediately; `closeAc` propagates the
	 * cancellation into the still-running `runInProcessTab` body (issue #4499).
	 * It also stops an in-process run that outlived its call's bound
	 * (`boundInProcessRun`).
	 */
	closeAc?: AbortController;
	/** A direct `tab.waitForDownload()` call: it holds the tab until a download finishes. */
	waitsForDownload?: boolean;
	/** The worker failed this run and could not restore tab state after it; the tab must be recycled. */
	recoverTab?: boolean;
	/** Shows the caller what the tab raised while this run goes on ({@link RunInTabOptions.onNotice}). */
	onNotice?: (text: string) => void;
}

interface TabSessionBase<TBrowser extends BrowserHandle = BrowserHandle> {
	name: string;
	browser: TBrowser;
	targetId: string;
	state: "alive" | "dead";
	info: ReadyInfo;
	pending: Map<string, PendingRun>;
	dialogPolicy?: DialogPolicy;
	/** Hostname patterns enforced by the worker across navigations and subresources. */
	allowedDomains?: string[];
	kindTag: BrowserKindTag;
	/**
	 * Owner id (the agent's kernel owner id) of the caller that CREATED the tab. Preserved across reuse so
	 * that dispose of the creating session can reap browser resources without
	 * yanking the tab out from under a subagent that only reused it.
	 * Undefined when the acquirer did not identify itself.
	 */
	ownerSessionId?: string;
	/** Registry id of the agent that created the tab, which a refused open names. */
	ownerAgentId?: string;
	/** Live session key (`instanceKey`) of the agent that created the tab; see `claimTabName`. */
	ownerAgentKey?: string;
	/**
	 * Opt out of settle-freeze and idle-close reaping, and keep a page omp
	 * opened in the user's Chrome (relay) open when the session ends. Set at
	 * creation or explicit reuse by the owning session; another session's
	 * reuse cannot change the tab's lifetime. Leaving the conversation (`/new`,
	 * `/delete`, `/resume` of another session, `/clear`) clears it on
	 * omp-launched tabs so the idle sweep can reclaim them; forks and branches
	 * continue the conversation and keep it (see `demotePersistTabsForOwner`).
	 */
	persist?: boolean;
	/** Wall-clock (`Date.now()`) last use: create, reuse, or run start. Drives idle-close. */
	lastActivityAt: number;
	/**
	 * True after a successful settle-freeze (`Page.setWebLifecycleState`
	 * frozen). Cleared on unfreeze/create. Freeze pauses rAF/timers so an
	 * idle animated page stops burning CPU/GPU; the renderer, worker, and
	 * DOM state stay alive for millisecond resume.
	 */
	frozen: boolean;
}

export interface WorkerTabSession extends TabSessionBase<PuppeteerBrowserHandle> {
	backend: "worker";
	worker: WorkerHandle;
	/** omp created this page (headless, or a relay open without a target): closing the tab closes it. */
	ownsPage: boolean;
	/**
	 * omp created this page on a CDP endpoint that keeps pages per connection (Lightpanda): the page closes with its
	 * worker's connection, so a replacement worker opens a new page and loads the last URL instead of re-adopting it.
	 */
	connectionScoped?: boolean;
	/** The URL the page was on before a recycle re-created it (see `connectionScoped`), for the result reporting it. */
	recreatedFrom?: string;
	/** What a re-created connection-scoped page needs before it loads the old URL again: the open's page options. */
	openOptions?: Pick<AcquireTabOptions, "viewport" | "initScripts" | "downloadsPath" | "userAgent">;
	/**
	 * The tab's upload staging folder. It outlives the tab's workers, since Chrome reads a picked file only when the page
	 * does, and goes with the page when omp closes it; a page left open in the user's browser keeps it until the sweep.
	 */
	uploadDir: string;
	/** In flight while a worker that exited on its own is replaced; runs wait for it before driving the tab. */
	workerRecovery?: Promise<boolean>;
	/** `Date.now()` of the last unexpected worker exit; a second one soon after closes the tab instead. */
	workerExitedAt?: number;
	/** Set when a worker exited with no run in flight and the tab was reattached; the next call reports it. */
	workerExitNotice?: string;
	/**
	 * Chrome refused the tab's re-adoption over what it shows (its PDF viewer, another extension's page or frame),
	 * which this names. The tab stays open with no worker driving it, and the next call on it re-adopts it first.
	 */
	heldOut?: WithheldPage;
	/** Other extensions' frames the omp relay hid in the tab that no call has reported yet. */
	hiddenFrames?: HiddenFrame[];
	/** The tab was opened with `insecure`; a replacement worker re-applies it. */
	insecure?: boolean;
	/** The tab was opened with `preserveForeignFrames`; a replacement worker re-applies it. */
	preserveForeignFrames?: boolean;
	/** Where the tab's browser window is on screen, as its worker last located it (macOS, visible browsers). */
	nativeWindow?: NativeTabWindow;
}

export interface CmuxTabSession extends TabSessionBase<CmuxBrowserHandle> {
	backend: "cmux";
	cmuxTab: Cmux.CmuxTab;
	cmuxOwnsSurface: boolean;
	cmuxAttachedSurface?: string;
}

/** A tab shown as a Tern browser picture-in-picture over omp's pane, or the user's browser block it adopted. */
export interface TernTabSession extends TabSessionBase<TernBrowserHandle> {
	backend: "tern";
	/** The PiP's driver. */
	ternTab: Tern.TernTab;
}

/** A tab that is one block (a headless web view) of omp's own WebKit host process. */
export interface WebKitTabSession extends TabSessionBase<WebKitBrowserHandle> {
	backend: "webkit";
	/** The block's driver: the host speaks Tern's browser protocol, so it is the Tern tab driver. */
	ternTab: Tern.TernTab;
}

export type TabSession = WorkerTabSession | CmuxTabSession | TernTabSession | WebKitTabSession;

export interface AcquireTabOptions {
	url?: string;
	waitUntil?: "load" | "domcontentloaded" | "networkidle0" | "networkidle2";
	viewport?: Viewport;
	target?: string;
	signal?: AbortSignal;
	timeoutMs: number;
	/**
	 * `performance.now()` timestamp at which the caller's timeout budget
	 * started. Callers whose deadline began before this acquisition —
	 * `browser.ts` `open` starts its clock before `acquireBrowser` — pass it
	 * through so time spent in earlier phases within the caller's deadline
	 * counts against the worker-init budget instead of restarting it.
	 * Omit for a fresh clock.
	 */
	deadlineStartMs?: number;
	dialogs?: DialogPolicy;
	/** Hostname patterns allowed for every tab request. */
	allowedDomains?: string[];
	/** Document-start JavaScript sources registered before initial navigation. */
	initScripts?: string[];
	/** Absolute directory used for downloads. */
	downloadsPath?: string;
	/** Explicit tab user agent override. */
	userAgent?: string;
	/** Ignore invalid HTTPS certificates for this page. */
	insecure?: boolean;
	/**
	 * Whether the tab should have a window, for a browser that can give or take
	 * one while the tab lives (omp's WebKit host). Omitted leaves a reused tab
	 * as it is; other browsers decide visibility when they launch.
	 */
	visible?: boolean;
	cmuxSurface?: string;
	/**
	 * Owner id (the agent's kernel owner id) of the acquirer. Recorded on the tab when created (never on
	 * reuse) so `releaseTabsForOwner` can walk the shared tabs map on session
	 * dispose. Optional — omitting it opts the tab out of session-scoped reap.
	 */
	ownerSessionId?: string;
	/** Registry id of the acquiring agent, recorded on a tab it creates. */
	ownerAgentId?: string;
	/** Session key (`instanceKey`) of the acquiring agent, recorded on a tab it creates. */
	ownerAgentKey?: string;
	/** Session keys of the acquiring agent's ancestors, parent first; see `claimTabName`. */
	ancestorAgentKeys?: readonly string[];
	/**
	 * Keep the tab live across turn settle and idle close, and open in the
	 * user's Chrome (relay) after the session ends. Set at creation or explicit
	 * reuse by the owning session, never by another session's reuse. The opt-out
	 * lasts for its conversation: `/new`, `/delete`, `/resume` of another session
	 * and `/clear` hand omp-launched persist tabs back to the idle sweep; forks and
	 * branches keep them, and only a relay page outlives them.
	 */
	persist?: boolean;
	/**
	 * The session set `browser.relayPreserveForeignFrames`: a relay tab's worker asks the relay to leave other
	 * extensions' frames (a password manager's inline menu) alone instead of emptying them on a refused call.
	 */
	preserveForeignFrames?: boolean;
}

export interface AcquireTabResult {
	tab: TabSession;
	created: boolean;
	/** What the open recovered from, for its result. */
	note?: string;
}

/** Input for {@link runInTab}: either arbitrary JS `code` or an allowlisted helper `callChain`. */
export type RunInTabOptions = {
	timeoutMs: number;
	signal?: AbortSignal;
	session: ToolSession;
	/** The call is a direct `tab.waitForDownload()`. */
	waitsForDownload?: boolean;
	/**
	 * Hears what the tab raised while the run goes on (a native popup, an in-page dialog, a blocked download), at
	 * once rather than with the run's result, so a run that later fails or hangs still shows it.
	 */
	onNotice?: (text: string) => void;
} & (
	| { code: string; callChain?: undefined; settle?: undefined }
	/** `settle`: on a Chromium tab, let the actions before the call land first, as `tab.observe()` does. */
	| { callChain: readonly TabCallStep[]; code?: undefined; settle?: boolean }
);

export interface ReleaseTabOptions {
	kill?: boolean;
	/** Leave a page omp opened open in its browser and let go of it, instead of closing it. */
	keepPage?: boolean;
	/** Maximum time for each asynchronous cleanup resource before close fails with diagnostics. */
	timeoutMs?: number;
}

const tabs = new Map<string, TabSession>();
// Headless targets a worker created before dying during init (page-created).
// A killed worker can't close its own page; the supervisor closes the
// recorded target instead. A shared browser's other targets must never be
// touched.
const workerPageTargets = new WeakMap<WorkerHandle, string>();
// Tags a worker that exited on its own. A tab keeps its exited worker until the reattach publishes a replacement, and
// a release meanwhile must not wait out a `closed` reply that worker can no longer send.
const kWorkerExited = Symbol("tabWorker.exited");
type ExitTrackedWorker = WorkerHandle & { [kWorkerExited]?: true };
// Per-name acquisition chain: serializes concurrent `acquireTab` calls for the
// same tab name so the existence check and `tabs.set` (separated by several
// awaits) cannot interleave and leak a worker + browser refCount.
const acquireChains = new Map<string, Promise<void>>();
const GRACE_MS = 750;
const WORKER_RECOVERY_TIMEOUT_MS = 5_000;
// Staging folders of closed tabs are swept at most this often (see `sweepUploadStaging`).
const UPLOAD_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let lastUploadSweep = 0;
// Cold-start guard for the worker's `setup` handshake (realm usable: puppeteer
// loaded, browser connected, page acquired). On hosts where the worker's cold
// import stalls (observed: Bun worker inside a full RPC process), an
// unbounded first-attempt init would consume the caller's entire timeout
// before the inline fallback could engage. Budget: min(10s, remaining/3),
// floor 2s, where remaining is what the caller's budget has left at attempt start.
const SETUP_BUDGET_FLOOR_MS = 2_000;
const SETUP_BUDGET_CAP_MS = 10_000;
// Floor for the ready-phase budget: the 2s setup floor can consume more than
// a sub-3s caller's entire init budget, so the remaining-budget math must
// never hand raceWithTimeout a non-positive value.
const READY_BUDGET_FLOOR_MS = 500;
// Share of an open's remaining budget kept back from its navigation so the
// goto's own timeout report reaches the caller before the open's deadline.
const OPEN_NAVIGATION_REPORT_MS = 500;
// Names of tabs the supervisor force-killed (timeout past grace, failed recycle),
// mapped to the kill reason. Lets the next `run` on that name explain WHY the tab
// vanished instead of a bare "not alive". Cleared when the name is opened again.
const killedTabs = new Map<string, string>();
const DEFAULT_TAB_CLOSE_TIMEOUT_MS = 5_000;
// What every worker replacement resets, for results that report one.
const WORKER_RESETS =
	"Tab state set since it was opened was reset (tab.route routes, emulation and user agent, init scripts, element ids, the mapping of positions on a scaled screenshot, the request log, HAR recording, run globals)";
// What a worker recycle (`recycleTimedOutWorkerTab`) resets, for results that report one.
const RECYCLE_RESETS = `${WORKER_RESETS}, any open dialog was dismissed, and any page still loading was stopped.`;
// How to give a call that ran out of time a longer budget; nothing once it had the browser tool's maximum.
function longerBudgetHint(timeoutMs: number): string {
	if (timeoutMs >= TOOL_TIMEOUTS.browser.max * 1000) return "";
	return ` To give long page work more time, raise the Eval cell's \`timeout\` or pass \`timeout\` to \`tab.run\` (seconds, at most ${TOOL_TIMEOUTS.browser.max}); also raise or disable \`tools.maxTimeout\` if it caps that budget.`;
}
/** Reports the recycle after a run whose request interception could not be reset. */
function interceptionResetNote(reattached: boolean | Error): string {
	return reattached === true
		? `Browser request interception could not be reset after this run; the tab was reattached to a new worker. ${RECYCLE_RESETS}`
		: reattached === false
			? "Browser request interception could not be reset after this run; the tab was closed."
			: `Browser request interception could not be reset after this run. ${reattached.message}`;
}
const RENDERER_RELOADED_NOTE = `This tab's renderer had crashed, so the tab was reattached to a new worker and its page reloaded. ${RECYCLE_RESETS}`;
/** What a recycle of a connection-scoped tab (see `WorkerTabSession.connectionScoped`) did to its page. */
function recreatedPageNote(tab: WorkerTabSession): string {
	const from = tab.recreatedFrom;
	const landed =
		!from || from === "about:blank"
			? "which starts on about:blank"
			: tab.info.url === from
				? `and loaded ${from} again`
				: `but could not load ${from} again; it is on ${tab.info.url}`;
	return `This CDP endpoint keeps each page on the connection that opened it, so the tab's page closed with its old worker: omp opened a new page for the tab on a new worker, ${landed}. The old page's JavaScript state, and the cookies and storage its connection held, are gone.`;
}
const DEBUGGER_DETACH_CAUSE =
	"Chrome does this when another extension's frame loads in the tab, such as a password manager's inline autofill menu";
const DEBUGGER_DETACH_REFUSAL =
	"Chrome refuses the attach while another extension's frame, such as a password manager's inline autofill menu, is open in it";

/** Most hidden frames one notice names; the rest are counted. */
const MAX_HIDDEN_FRAMES_NAMED = 5;

/** Record frames the omp relay reports it hid in `tab`, for the next call on it to report. */
function noteHiddenFrames(tab: WorkerTabSession, frames: HiddenFrame[] | undefined): void {
	if (frames && frames.length > 0) (tab.hiddenFrames ??= []).push(...frames);
}

/**
 * What the omp relay hid in `tab` since a call last said so, worded for the agent to pass on to the user, who lost
 * the frame too; `undefined` when nothing was hidden. Clears the record.
 */
function takeHiddenFramesNotice(tab: TabSession | undefined): string | undefined {
	if (tab?.backend !== "worker" || !tab.hiddenFrames) return undefined;
	const frames = new Map<string, { extensionId: string; path: string; title?: string }>();
	for (const { extensionId, path, title } of tab.hiddenFrames) {
		// Quoted: the path is the page's text and the title the other extension's, which the notice labels as such
		// rather than as a name Chrome vouches for.
		const frame = { extensionId, path: JSON.stringify(path), ...(title ? { title: JSON.stringify(title) } : {}) };
		frames.set(JSON.stringify(frame), frame);
	}
	tab.hiddenFrames = undefined;
	const named = [...frames.values()].slice(0, MAX_HIDDEN_FRAMES_NAMED);
	return prompt
		.render(hiddenFramesNotice, { frames: named, more: frames.size - named.length, several: frames.size > 1 })
		.trim();
}

/** Chrome's `chrome.debugger.onDetach` reason when the user pressed Cancel on its debugging bar. */
const USER_CANCELLED_DEBUGGER = "canceled_by_user";
// Init budget for the worker that replaces one that exited on its own; adopting a live page takes well under a second.
const WORKER_EXIT_REATTACH_TIMEOUT_MS = 10_000;
// A replacement worker that exits on its own this soon after the previous exit closes the tab instead of looping.
const WORKER_EXIT_RETRY_WINDOW_MS = 10_000;
/** A message from a tab worker failed to deserialize; the worker keeps running. */
class WorkerMessageError extends ToolError {}
/** A worker `tab.goto` outlasted its budget; the page stays on what loaded. */
class NavigationTimeoutError extends ToolError {}
/** The relay detach interrupted a call, but the same page is usable on a replacement worker. */
class DebuggerReattachedError extends ToolError {
	constructor(
		message: string,
		readonly when: "during" | "before",
	) {
		super(message);
	}
}
/** The page's renderer crashed; the run that reports it recycles the worker. */
class RendererCrashedError extends ToolError {}
/** Chrome ended the debugger attachment of a relay tab; the worker runs nothing more and the tab is re-adopted. */
class DebuggerDetachedError extends ToolError {
	constructor(
		message: string,
		/** `during`: the run's code had started, so its input may already have landed. */
		readonly when: "during" | "before",
		/** Chrome's reason for the detach (`target_closed`, `canceled_by_user`). */
		readonly reason: string,
		/** Where the tab was going when Chrome detached, as the relay reported it. */
		readonly url: string | undefined,
	) {
		super(message);
	}
}
/** A relay tab's new worker could not adopt it: Chrome keeps omp out of it over what it shows. */
class TabWithheldError extends ToolError {
	constructor(
		message: string,
		readonly page: WithheldPage,
	) {
		super(message);
	}
}
/** The worker's page no longer reached its target (detached main frame, closed session); the tab is re-adopted. */
class PageSessionLostError extends ToolError {
	constructor(
		message: string,
		/** `during`: the run's code had started, so its input may already have landed. */
		readonly when: "during" | "before",
		/** The page itself closed: re-adopting it fails, and a connection-scoped tab must not re-create it. */
		readonly closed: boolean,
	) {
		super(message);
	}
}
/**
 * Chrome refused a relay tab's re-adoption over what it shows (its PDF viewer, another extension's page or frame).
 * The tab is not closed for that: it stays open as it is, and the next call on it re-adopts it.
 */
class TabHeldOutError extends ToolError {
	constructor(
		context: string | undefined,
		readonly page: WithheldPage,
	) {
		super(`${context ? `${context}. ` : ""}${heldOutReport(page)}`);
	}
}
function heldOutReport(page: WithheldPage): string {
	if (page.kind === "frame") {
		return `omp could not reattach to the tab: ${DEBUGGER_DETACH_REFUSAL}, and that frame was still there after omp cleared it. omp kept the tab open as it is, and the next call on it reattaches to it; if that call fails the same way, the frame stays until the user closes it in Chrome (Escape, or a click elsewhere on the page). ${HELD_OUT_RECOVERY}. If the tab shows a PDF, Chrome's PDF viewer is that frame and stays until the tab leaves the PDF; ${PDF_FETCH_HINT}`;
	}
	return `omp could not reattach to the tab: it shows ${describeWithheldPage(page)}, where Chrome lets no other extension debug. omp kept the tab as it is: the relay attaches to it again once the tab leaves that page, and the next call on it then works. ${HELD_OUT_RECOVERY}${page.kind === "pdf" ? `; ${PDF_FETCH_HINT}` : ""}`;
}
/** How the agent gets a held-out tab back without the user. */
const HELD_OUT_RECOVERY =
	"To move it off that page, call tab.back() or tab.goto(url) on it (tab.forward() and tab.reload() too): omp makes those with Chrome's tab API, which needs no debugger, then reattaches";
/** Rethrow a {@link TabHeldOutError} with what the call was doing when the tab was lost, and any other error as is. */
function heldOutWith(context: string): (error: unknown) => never {
	return error => {
		throw error instanceof TabHeldOutError ? new TabHeldOutError(context, error.page) : error;
	};
}
/**
 * What made Chrome detach omp from a relay tab going to `url`: the page it went to when its URL names one no other
 * extension may debug (Chrome's PDF viewer, another extension's page), else the likelier frame of another extension.
 */
function detachCause(url: string | undefined): string {
	const page = detachedToPage(url);
	if (!page) return DEBUGGER_DETACH_CAUSE;
	return `The tab went to ${describeWithheldPage(page)}, where Chrome lets no other extension debug${page.kind === "pdf" ? `; ${PDF_FETCH_HINT}` : ""}`;
}
const REPORTED_INIT_FAILURE = Symbol("reported-init-failure");

type ReportedInitFailure = Error & { [REPORTED_INIT_FAILURE]?: true };

function markReportedInitFailure(error: Error): Error {
	(error as ReportedInitFailure)[REPORTED_INIT_FAILURE] = true;
	return error;
}

function isReportedInitFailure(error: unknown): boolean {
	return error instanceof Error && (error as ReportedInitFailure)[REPORTED_INIT_FAILURE] === true;
}

async function waitForTabCleanup<T>(
	tab: TabSession,
	timeoutMs: number,
	pendingResource: string,
	promise: Promise<T>,
): Promise<T> {
	const message = `Timed out after ${timeoutMs}ms closing ${tab.kindTag} browser tab ${JSON.stringify(tab.name)}; pending resource: ${pendingResource}`;
	try {
		return await withTimeout(promise, timeoutMs, message);
	} catch (error) {
		if (error instanceof Error && error.message === message) throw new ToolError(message);
		throw error;
	}
}

/** The live worker tabs whose browser can raise native popups, for `browser.chromeDialogs()`. */
export function popupTabs(): PopupTab[] {
	const found: PopupTab[] = [];
	for (const [name, tab] of tabs) {
		if (tab.backend !== "worker" || tab.state !== "alive") continue;
		found.push({ name, window: tab.nativeWindow, browserPid: tab.browser.pid });
	}
	return found;
}

export function getTab(name: string): TabSession | undefined {
	return tabs.get(name);
}

/** JSON-safe metadata for one managed browser tab. */
export interface ManagedTabInfo {
	/** Managed tab name. */
	name: string;
	/** Last reported page URL. */
	url: string;
	/** Last reported page title. */
	title: string;
	/** Browser target or cmux surface identifier. */
	targetId: string;
	/** Browser backend kind. */
	kind: BrowserKindTag;
	/** Whether settle and idle-close management are disabled. */
	persist: boolean;
}

/** List the currently alive tabs in the managed-tab registry. */
export function listTabs(): ManagedTabInfo[] {
	const live: TabSession[] = [];
	for (const tab of tabs.values()) {
		if (tab.state !== "alive") continue;
		if (!workerTargetGone(tab)) {
			live.push(tab);
			continue;
		}
		// The browser no longer lists the tab's page: release the name rather than list a tab every call fails on.
		void forceKillTab(tab.name, `Tab ${JSON.stringify(tab.name)}'s page closed outside omp`).catch(() => undefined);
	}
	return live.map(tab => ({
		name: tab.name,
		url: tab.info.url,
		title: tab.info.title ?? "",
		targetId: tab.targetId,
		kind: tab.kindTag,
		persist: tab.persist ?? false,
	}));
}

/**
 * Whether a worker tab's page is gone from its browser's target list. Only a connected browser whose targets
 * Puppeteer discovers itself answers; the relay lists the tabs its extension reports, so its tabs are never judged,
 * and no other connection lists a connection-scoped page.
 */
function workerTargetGone(tab: TabSession): boolean {
	if (tab.backend !== "worker" || tab.kindTag === "relay" || tab.connectionScoped) return false;
	const browser = tab.browser.browser;
	if (!browser.connected) return false;
	return !browser.targets().some(target => privateTargetId(target) === tab.targetId);
}

/** The agent opening a tab, as `acquireTab` records it on a tab it creates and `claimTabName` checks it. */
export type TabOpener = Pick<
	AcquireTabOptions,
	"ownerSessionId" | "ownerAgentId" | "ownerAgentKey" | "ancestorAgentKeys"
>;

/**
 * Refuses an open naming `tab` that would take over another agent's tab. Tab names are one namespace across the agents
 * on a thread, so an open may reuse its own tab, an unowned one, or one an ancestor opened (a parent hands its tab to a
 * subagent by name), and is refused any other: it would drive or close a page that agent is still using. An ancestor's
 * tab is only reused as it is: an open that would close it to reopen it (`"replace"`) is refused, since the reopened
 * tab would belong to the caller and close the page the ancestor may still be using. A tab already being closed holds
 * no claim: the open joins its release and opens its own, as on any dead tab.
 *
 * The tab's creator is an ancestor when its session key is among the caller's ancestors (`ancestorAgentKeys`).
 *
 * Ownerless tabs and ownerless openers (an SDK host that passes no `ownerSessionId`) are not checked: names are then
 * shared as before ownership existed, and the caller keeps them apart.
 */
export function claimTabName(tab: TabSession, opener: TabOpener, use: "reuse" | "replace"): void {
	if (tab.state !== "alive" || !tab.ownerSessionId || !opener.ownerSessionId) return;
	if (tab.ownerSessionId === opener.ownerSessionId) return;
	const owner = tab.ownerAgentId === undefined ? "" : ` (${tab.ownerAgentId})`;
	if (tab.ownerAgentKey !== undefined && opener.ancestorAgentKeys?.includes(tab.ownerAgentKey)) {
		if (use === "reuse") return;
		throw new ToolError(
			`Tab ${JSON.stringify(tab.name)} was opened by an agent this one descends from${owner}; reopen it with the app and options it was opened with to reuse it, or open your own tab under another name.`,
		);
	}
	throw new ToolError(
		`Tab ${JSON.stringify(tab.name)} is open in another agent${owner}; open your own tab under another name.`,
	);
}

export function acquireTab(name: string, browser: BrowserHandle, opts: AcquireTabOptions): Promise<AcquireTabResult> {
	// Keep the supervisor's Puppeteer handle connected until initialization,
	// worker termination, and abandoned-target cleanup have all been scheduled.
	// The tool caller's outer timeout can release its own lease before this
	// promise settles; without an acquisition-owned hold, cleanup would then
	// run through a disconnected handle and leave the worker's page behind.
	holdBrowser(browser);
	const prior = acquireChains.get(name) ?? Promise.resolve();
	const acquisition = prior.then(() => acquireTabImpl(name, browser, opts));
	const result = acquisition.then(
		async value => {
			await releaseBrowser(browser, { kill: false });
			// A worker that exited with no run in flight left the reset unreported; reusing its tab reports it.
			const notes: string[] = [];
			if (!value.created && value.tab.backend === "worker" && value.tab.workerExitNotice) {
				notes.push(value.tab.workerExitNotice);
				value.tab.workerExitNotice = undefined;
			}
			const hidden = takeHiddenFramesNotice(value.tab);
			if (hidden) notes.push(hidden);
			if (notes.length > 0) return { ...value, note: [...notes, value.note].filter(Boolean).join("\n") };
			return value;
		},
		async error => {
			await releaseBrowser(browser, { kill: false }).catch(() => undefined);
			throw error;
		},
	);
	const tail = result.then(
		() => undefined,
		() => undefined,
	);
	acquireChains.set(name, tail);
	void tail.then(() => {
		if (acquireChains.get(name) === tail) acquireChains.delete(name);
	});
	return result;
}

async function acquireTabImpl(
	name: string,
	browser: BrowserHandle,
	opts: AcquireTabOptions,
): Promise<AcquireTabResult> {
	// Worker-init deadline: the inline-fallback retry passes this same start
	// so it can't restart the budget (which would let a cold import that
	// consumed most of it spend the phase floors again for another full
	// budget). Defaults to a fresh clock; callers whose own deadline started
	// earlier (browser acquisition is not part of this budget) pass theirs
	// through `deadlineStartMs` so that earlier time counts against it.
	const startedAt = opts.deadlineStartMs ?? performance.now();
	// Serialized opens can sit behind a slow predecessor in the per-name
	// chain; honor an abort at dequeue instead of spawning a worker and
	// browser hold nobody is waiting for.
	if (opts.signal?.aborted) {
		throw new ToolAbortError("Browser tab open aborted");
	}
	killedTabs.delete(name);
	// Temporary refCount hold so releasing an existing tab on the SAME browser
	// below cannot drop it to refCount 0 and dispose the instance we are about
	// to reuse (e.g. reopening the sole tab with a different dialogs policy).
	let tempHold = false;
	// A tab whose worker exited is being reattached: the open reuses the tab the reattach leaves, or opens a fresh
	// one if the reattach closed it, instead of reporting a tab whose worker is gone.
	const reattaching = awaitWorkerRecovery(name, opts, "Browser tab open aborted");
	if (reattaching) await reattaching;
	const existing = tabs.get(name);
	if (existing) {
		claimTabName(existing, opts, "reuse");
		if (existing.backend === "webkit" && existing.ternTab.rendererFailure) {
			throw existing.ternTab.rendererFailure;
		}
		if (existing.browser === browser && existing.state === "alive") {
			const requestedCmuxSurface = "client" in browser ? (opts.cmuxSurface ?? browser.surface) : undefined;
			if (existing.backend === "cmux" && existing.cmuxAttachedSurface !== requestedCmuxSurface) {
				claimTabName(existing, opts, "replace");
				holdBrowser(browser);
				tempHold = true;
				await releaseTab(name, { kill: false });
			} else if (opts.dialogs !== undefined && opts.dialogs !== existing.dialogPolicy) {
				claimTabName(existing, opts, "replace");
				holdBrowser(browser);
				tempHold = true;
				await releaseTab(name, { kill: false });
			} else if (
				(opts.allowedDomains !== undefined && !sameAllowedDomains(opts.allowedDomains, existing.allowedDomains)) ||
				(existing.backend === "tern" && opts.target !== undefined && !(await adoptsSameBlock(existing, opts)))
			) {
				claimTabName(existing, opts, "replace");
				holdBrowser(browser);
				tempHold = true;
				await releaseTab(name, { kill: false });
			} else {
				// Worker-init options cannot reach a live tab. An open recycles its own tab for them before it is
				// queued; an ancestor's tab that was published while the open waited is not its to recycle.
				if (
					(opts.initScripts?.length ?? 0) > 0 ||
					opts.downloadsPath !== undefined ||
					opts.userAgent !== undefined ||
					opts.insecure === true
				) {
					claimTabName(existing, opts, "replace");
				}
				readoptHeldOutTab(name, opts.timeoutMs);
				const readopting = awaitWorkerRecovery(name, opts, "Browser tab open aborted");
				if (readopting) await readopting;
				// Reuse counts as use: refresh the idle clock and resume a
				// settle-frozen page before driving it again. A refused
				// resume fails the open here with the same actionable
				// error a run would raise, instead of reporting a reuse
				// that can never execute.
				existing.lastActivityAt = Date.now();
				// Resume BEFORE applying `persist` below: flipping the flag
				// first would make `isSettleManaged` reject this very
				// resume, so reopening a frozen tab with `persist: true`
				// would always fail.
				if (!(await unfreezeTabSession(existing))) {
					throw new ToolError(
						`Tab ${JSON.stringify(name)} is frozen and could not be resumed. Close and reopen it.`,
					);
				}
				// The worker may have exited while the resume awaited Chrome: once its reattach settles, start over, so
				// the open reuses the reattached tab or opens a fresh one, as an open arriving during a reattach does.
				const reattachingMeanwhile = awaitWorkerRecovery(name, opts, "Browser tab open aborted");
				if (reattachingMeanwhile) await reattachingMeanwhile;
				if (tabs.get(name) !== existing || existing.state !== "alive") {
					return await acquireTabImpl(name, browser, { ...opts, deadlineStartMs: startedAt });
				}
				// The creator may opt out later: an explicit `persist` on
				// reuse by the owning session updates the tab (omitted
				// leaves it). Reuse by any other session never changes it.
				// Applied after the resume above for the reason stated there.
				if (opts.persist !== undefined && existing.ownerSessionId === opts.ownerSessionId) {
					existing.persist = opts.persist;
				}
				// A re-created connection-scoped page takes the size the tab last asked for.
				if (opts.viewport && existing.backend === "worker" && existing.openOptions) {
					existing.openOptions.viewport = opts.viewport;
				}
				const reuseViewportCall: RunTabOptions | undefined = !opts.viewport
					? undefined
					: existing.backend === "tern" || existing.backend === "webkit"
						? {
								callChain: [
									{
										method: "emulate",
										args: [
											{
												viewport: {
													width: opts.viewport.width,
													height: opts.viewport.height,
													scale: opts.viewport.deviceScaleFactor,
													isMobile: opts.viewport.isMobile,
													hasTouch: opts.viewport.hasTouch,
												},
											},
										],
									},
								],
								timeoutMs: opts.timeoutMs,
								signal: opts.signal,
							}
						: existing.backend === "worker"
							? (() => {
									// Only a hidden headless tab has an emulated scale to fall back on; other windows keep their own (0).
									const ownScale = browser.kind.kind === "headless" && browser.kind.headless ? undefined : 0;
									const dsf = opts.viewport.deviceScaleFactor ?? ownScale;
									return {
										code: `await page.setViewport({ width: ${opts.viewport.width}, height: ${opts.viewport.height}, deviceScaleFactor: ${dsf === undefined ? "undefined" : String(dsf)}, isMobile: ${opts.viewport.isMobile === true}, hasTouch: ${opts.viewport.hasTouch === true} });`,
										timeoutMs: opts.timeoutMs,
										signal: opts.signal,
									};
								})()
							: undefined;
				const reuse = async (): Promise<string | undefined> => {
					if (reuseViewportCall) {
						await runInTabWithSnapshot(name, reuseViewportCall, { cwd: getProjectDir() });
					}
					if (opts.url) return await navigateOpenedTab(name, opts.url, opts, startedAt);
				};
				let note: string | undefined;
				try {
					note = await reuse();
				} catch (error) {
					// The tab's renderer had crashed: the failed step reloaded the page on a new worker, so the
					// open goes on with it once. A tab closed by the crash, or a second crash, fails the open.
					if (
						!(error instanceof RendererCrashedError && tabs.get(name) === existing && existing.state === "alive")
					)
						throw error;
					note = RENDERER_RELOADED_NOTE;
					const navigationNote = await reuse();
					if (navigationNote) note += `\n${navigationNote}`;
				}
				// The user may have navigated or switched tabs since: the result reports where the page is now.
				if (existing.backend === "tern" || existing.backend === "webkit") {
					existing.info = await existing.ternTab.readyInfo();
				} else if (existing.backend === "worker") {
					await refreshWorkerInfo(existing);
				}
				if (existing.backend === "webkit" && opts.visible !== undefined) {
					await setWebKitTabShown(existing, opts.visible);
				}
				return { tab: tabs.get(name)!, created: false, note };
			}
		} else {
			claimTabName(existing, opts, "replace");
			if (existing.browser === browser) {
				holdBrowser(browser);
				tempHold = true;
			}
			await releaseTab(name, { kill: false });
		}
	}

	if ("client" in browser || "tern" in browser || "webkit" in browser) {
		try {
			const result =
				"client" in browser
					? await acquireCmuxTab(name, browser, opts)
					: "tern" in browser
						? await acquireTernTab(name, browser, opts)
						: await acquireWebKitTab(name, browser, opts);
			if (tempHold) await releaseBrowser(browser, { kill: false });
			return result;
		} catch (error) {
			if (tempHold || browser.refCount === 0) await releaseBrowser(browser, { kill: false });
			throw error;
		}
	}
	let initPayload: WorkerInitPayload;
	let worker: WorkerHandle;
	try {
		initPayload = await buildInitPayload(browser, opts);
		worker = await spawnTabWorker();
	} catch (error) {
		// Failing before the worker took its own hold must release the
		// temporary one, or the browser's refCount never reaches 0 again.
		if (tempHold || browser.refCount === 0) await releaseBrowser(browser, { kill: false });
		throw error;
	}
	// Init budget: the caller's timeout plus the supervisor grace — never a
	// fixed floor. A floor larger than the caller's budget would keep a wedged
	// worker (and its orphaned page on a shared browser) alive long after the
	// caller gave up; the phase floors inside initializeTabWorker keep each
	// phase positive for sub-second budgets, and the caller's abort signal is
	// the hard backstop for floor overshoot.
	const initBudgetMs = opts.timeoutMs + GRACE_MS;
	let info: ReadyInfo;
	try {
		info = await initializeTabWorker(worker, initPayload, initBudgetMs, startedAt);
	} catch (error) {
		// `BuildMessage`-class failures arrive asynchronously via the worker's `error` event,
		// after `spawnTabWorker`'s synchronous try/catch has already returned. Fall back to
		// the inline worker here so module-resolution failures don't poison every tab open.
		await worker.terminate().catch(() => undefined);
		// A worker that died mid-init may have created a tab in headless Chromium,
		// the relay, or a spawned Chrome — close exactly the reported target.
		closeAbandonedWorkerPage(browser, worker);
		if (worker.mode === "inline" || isReportedInitFailure(error)) {
			if (tempHold || browser.refCount === 0) await releaseBrowser(browser, { kill: false });
			throw error;
		}
		// Fail fast once the caller's init budget is exhausted: its timeout has already
		// fired, so a retried result would only be discarded by the post-init abort check —
		// don't spend the phase floors' excess on a cold start nobody is waiting for.
		if (initBudgetExhausted(initBudgetMs, startedAt)) {
			if (tempHold || browser.refCount === 0) await releaseBrowser(browser, { kill: false });
			throw error;
		}
		logger.warn("Tab worker init failed; retrying with inline tab worker (no sync-loop guard)", {
			error: error instanceof Error ? error.message : String(error),
		});
		worker = await spawnInlineWorker();
		try {
			info = await initializeTabWorker(worker, initPayload, initBudgetMs, startedAt);
		} catch (inlineError) {
			await worker.terminate().catch(() => undefined);
			closeAbandonedWorkerPage(browser, worker);
			if (tempHold || browser.refCount === 0) await releaseBrowser(browser, { kill: false });
			const finalError = new ToolError(
				`Failed to start browser tab worker (inline fallback also failed): ${inlineError instanceof Error ? inlineError.message : String(inlineError)}`,
			);
			(finalError as { cause?: unknown }).cause = error;
			throw finalError;
		}
	}

	// Probed before the abort check below, so an open cancelled meanwhile still leaves nothing behind. Only a target
	// list that answers without the page marks it connection-scoped; a probe that fails says nothing about scoping.
	const connectionScoped =
		browser.kind.kind === "connected" &&
		ownsPage(initPayload) &&
		(await listedOnSupervisorConnection(browser, info.targetId)) === false;

	// If the caller aborted while we were spawning/initializing the worker, tear
	// the freshly-built worker down before publishing the tab so the browser
	// refCount (which `holdBrowser` below would take) never grows for a tab
	// nobody is waiting for. Mirror the error paths' `refCount === 0` release so
	// a fresh browser held by nothing but this aborted open is not orphaned in
	// the registry; a browser still leased/held elsewhere (refCount > 0) is left
	// for its owner to release.
	if (opts.signal?.aborted) {
		await worker.terminate().catch(() => undefined);
		closeAbandonedWorkerPage(browser, worker);
		if (tempHold || browser.refCount === 0) await releaseBrowser(browser, { kill: false }).catch(() => undefined);
		throw new ToolAbortError("Browser tab open aborted");
	}

	holdBrowser(browser);
	if (tempHold) await releaseBrowser(browser, { kill: false });
	const tab: WorkerTabSession = {
		name,
		browser,
		targetId: info.targetId,
		backend: "worker",
		worker,
		state: "alive",
		info,
		pending: new Map(),
		dialogPolicy: opts.dialogs,
		allowedDomains: opts.allowedDomains ? [...opts.allowedDomains] : undefined,
		kindTag: browser.kind.kind,
		ownsPage: ownsPage(initPayload),
		ownerSessionId: opts.ownerSessionId,
		ownerAgentId: opts.ownerAgentId,
		ownerAgentKey: opts.ownerAgentKey,
		persist: opts.persist ?? false,
		lastActivityAt: Date.now(),
		frozen: false,
		uploadDir: initPayload.uploadDir,
		insecure: opts.insecure,
		preserveForeignFrames: opts.preserveForeignFrames,
		connectionScoped,
		openOptions: connectionScoped
			? {
					viewport: opts.viewport,
					initScripts: opts.initScripts,
					downloadsPath: opts.downloadsPath,
					userAgent: opts.userAgent,
				}
			: undefined,
	};
	attachTabWorker(tab, worker);
	noteHiddenFrames(tab, info.hiddenFrames);
	tabs.set(name, tab);
	sweepClosedTabUploads();
	// Durably record ownership so another live omp process can reap this page if
	// this process dies abnormally before its own teardown closes the tab.
	const scope = sharedTargetScopeOf(browser);
	if (scope) void recordSharedTarget(scope, info.targetId);
	const note = opts.url ? await navigateOpenedTab(name, opts.url, opts, startedAt, tab) : undefined;
	return { tab, created: true, note };
}

/** What is left of an open's budget for its navigation, less the share that reports the navigation's own timeout. */
function openNavigationMs(opts: AcquireTabOptions, startedAt: number): number {
	const remainingMs = opts.timeoutMs - (performance.now() - startedAt);
	return Math.max(1, Math.round(remainingMs - Math.min(OPEN_NAVIGATION_REPORT_MS, remainingMs / 2)));
}

/** The error of an open that failed for `reason` while its tab stays usable. */
function tabStaysOpenError(name: string, reason: string): ToolError {
	return new ToolError(
		`${reason}\nTab ${JSON.stringify(name)} stays open on what loaded; reach it with browser.tab(${JSON.stringify(name)}).`,
	);
}

/**
 * Navigate a tab for an open, within what is left of the open's budget. A
 * page that outlasts it fails with goto's own report while the tab stays on
 * what loaded, instead of losing to the open's bare deadline. A tab this open
 * created (`created`) is kept for that timeout, a successfully recovered relay
 * detach, or one Chrome refused over another extension's frame: other
 * navigation failures, or an open cancelled or past its deadline, close it
 * again so the failed open leaves nothing behind.
 */
async function navigateOpenedTab(
	name: string,
	url: string,
	opts: AcquireTabOptions,
	startedAt: number,
	created?: WorkerTabSession,
): Promise<string | undefined> {
	const gotoMs = openNavigationMs(opts, startedAt);
	try {
		await runInTabWithSnapshot(
			name,
			{
				callChain: [{ method: "goto", args: [url, { waitUntil: opts.waitUntil ?? "load" }] }],
				// tab.goto bounds itself to the cell budget less CELL_BUDGET_SLACK_MS.
				timeoutMs: gotoMs + CELL_BUDGET_SLACK_MS,
				replyBy: Date.now() + opts.timeoutMs - (performance.now() - startedAt),
				signal: opts.signal,
			},
			{ cwd: getProjectDir() },
		);
	} catch (error) {
		if (error instanceof DebuggerReattachedError && error.when === "during" && !opts.signal?.aborted) {
			return error.message;
		}
		if (
			created &&
			(opts.signal?.aborted ||
				!(
					error instanceof NavigationTimeoutError ||
					error instanceof DebuggerReattachedError ||
					error instanceof TabHeldOutError
				))
		) {
			await rollBackCreatedTab(name, created);
			throw error;
		}
		if (
			error instanceof ToolAbortError ||
			error instanceof TabHeldOutError ||
			error instanceof RendererCrashedError ||
			!(error instanceof Error) ||
			tabs.get(name)?.state !== "alive"
		)
			throw error;
		throw tabStaysOpenError(name, error.message);
	}
	// An abort that lands as the navigation completes still cancels the open.
	if (created && opts.signal?.aborted) {
		await rollBackCreatedTab(name, created);
		throw new ToolAbortError("Browser tab open aborted");
	}
}

/** Close a tab its failed open created, unless something already replaced or closed it. */
async function rollBackCreatedTab(name: string, tab: WorkerTabSession): Promise<void> {
	if (tabs.get(name) !== tab) return;
	try {
		await releaseTab(name, { kill: false });
	} catch (error) {
		logger.warn("Failed to close the tab of a failed browser open", {
			name,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

async function acquireCmuxTab(
	name: string,
	browser: CmuxBrowserHandle,
	opts: AcquireTabOptions,
): Promise<AcquireTabResult> {
	assertNoMobileViewport(opts.viewport);
	if (opts.allowedDomains?.length) {
		throw new ToolError("browser.open allowed_domains is not supported on the cmux backend");
	}
	const attachedSurface = opts.cmuxSurface ?? browser.surface;
	if (attachedSurface?.startsWith("surface:")) {
		throw new ToolError(
			"app.surface must be a surface UUID (e.g. CMUX_SURFACE_ID), not a 'surface:N' ref; omit it to open a new split",
		);
	}

	let surfaceId = attachedSurface;
	let initialUrl = opts.url;
	let ownsSurface = false;
	try {
		if (!surfaceId) {
			const params: Record<string, unknown> = { url: opts.url ?? "about:blank", focus: false };
			if (process.env.CMUX_WORKSPACE_ID) params.workspace_id = process.env.CMUX_WORKSPACE_ID;
			if (process.env.CMUX_SURFACE_ID) params.surface_id = process.env.CMUX_SURFACE_ID;
			const result = await browser.client
				.request("browser.open_split", params, { timeoutMs: opts.timeoutMs })
				.catch((error: unknown) => {
					if (error instanceof ToolError && !(error instanceof ToolAbortError)) {
						throw new CmuxUnavailableError(error.message);
					}
					throw error;
				});
			if (typeof result.surface_id !== "string" || result.surface_id.length === 0) {
				throw new CmuxUnavailableError("cmux browser.open_split did not return a surface_id");
			}
			surfaceId = result.surface_id;
			ownsSurface = true;
			if (typeof result.url === "string" && result.url.length > 0) initialUrl = result.url;
			if (opts.url) {
				await browser.client.request(
					"browser.wait",
					{
						surface_id: surfaceId,
						load_state: mapWaitUntil(opts.waitUntil ?? "load"),
						timeout_ms: opts.timeoutMs,
					},
					{ timeoutMs: opts.timeoutMs },
				);
			}
		}

		// Browser-only evaluators stay out of CLI startup and worker-backed tabs.
		const { CmuxTab } = await import("./cmux/cmux-tab");
		const cmuxTab = new CmuxTab({ client: browser.client, surfaceId, url: initialUrl });
		if (attachedSurface && opts.url) {
			await cmuxTab.goto(opts.url, { waitUntil: opts.waitUntil ?? "load", timeoutMs: opts.timeoutMs });
		}
		const info = await cmuxTab.readyInfo(opts.viewport ?? DEFAULT_VIEWPORT);
		// If the caller aborted while we were opening the cmux surface, close the
		// surface (if we own it) instead of taking a browser hold on it.
		if (opts.signal?.aborted) {
			throw new ToolAbortError("Browser tab open aborted");
		}
		holdBrowser(browser);
		const tab: CmuxTabSession = {
			name,
			browser,
			targetId: surfaceId,
			backend: "cmux",
			cmuxTab,
			cmuxOwnsSurface: ownsSurface,
			state: "alive",
			info,
			pending: new Map(),
			dialogPolicy: opts.dialogs,
			kindTag: browser.kind.kind,
			cmuxAttachedSurface: attachedSurface,
			ownerSessionId: opts.ownerSessionId,
			ownerAgentId: opts.ownerAgentId,
			ownerAgentKey: opts.ownerAgentKey,
			persist: opts.persist ?? false,
			lastActivityAt: Date.now(),
			frozen: false,
		};
		tabs.set(name, tab);
		return { tab, created: true };
	} catch (error) {
		if (ownsSurface && surfaceId) {
			await browser.client.request("surface.close", { surface_id: surfaceId }).catch(() => undefined);
		}
		throw error;
	}
}

/**
 * Browser blocks the live Tern tabs of this process (other than `except`)
 * drive, by block id to tab name: never adopted twice.
 */
export function ternBlocksTaken(except?: string): Map<number, string> {
	const taken = new Map<number, string>();
	for (const [name, tab] of tabs) {
		if (name !== except && tab.backend === "tern" && tab.state === "alive") taken.set(tab.ternTab.block, name);
	}
	return taken;
}

/** Whether reopening Tern tab `existing` with `opts.target` names the block it already adopted. */
async function adoptsSameBlock(existing: TernTabSession, opts: AcquireTabOptions): Promise<boolean> {
	if (!existing.ternTab.adopted || opts.target === undefined) return false;
	const blocks = await listTernBlocks(existing.browser.tern, { timeoutMs: opts.timeoutMs, signal: opts.signal });
	return pickTernBlock(blocks, opts.target, ternBlocksTaken(existing.name))?.block === existing.ternTab.block;
}

/** Session fields of a freshly opened Tern-driver block (a Tern PiP or an omp WebKit block). */
function ternDriverTabFields<TBrowser extends TernBrowserHandle | WebKitBrowserHandle>(
	name: string,
	browser: TBrowser,
	ternTab: Tern.TernTab,
	info: ReadyInfo,
	opts: AcquireTabOptions,
): TabSessionBase<TBrowser> & { ternTab: Tern.TernTab } {
	return {
		name,
		browser,
		targetId: String(ternTab.block),
		ternTab,
		state: "alive",
		info,
		pending: new Map(),
		dialogPolicy: opts.dialogs,
		allowedDomains: opts.allowedDomains ? [...opts.allowedDomains] : undefined,
		kindTag: browser.kind.kind,
		ownerSessionId: opts.ownerSessionId,
		ownerAgentId: opts.ownerAgentId,
		ownerAgentKey: opts.ownerAgentKey,
		persist: opts.persist ?? false,
		lastActivityAt: Date.now(),
		frozen: false,
	};
}

/**
 * The first navigation of a Tern-driver tab opened at `startedAt`. A page that
 * arrived but never finished loading is usable: returns what to say about it
 * instead of throwing, so its tab can stay.
 */
async function openTernPage(
	ternTab: Tern.TernTab,
	url: string,
	opts: AcquireTabOptions,
	startedAt: number,
): Promise<string | undefined> {
	const waitUntil = opts.waitUntil ?? "load";
	try {
		await ternTab.goto(url, { waitUntil, timeoutMs: openNavigationMs(opts, startedAt) });
		return undefined;
	} catch (error) {
		if (!(error instanceof TernPageUnfinishedError)) throw error;
		// A redirect may have added a signed query the caller never saw: name the page as a successful open does.
		return `Browser open timed out: ${redactUrlForLog(error.url, "omit")} arrived, but the wait for "${waitUntil}" did not finish.`;
	}
}

/**
 * Open a Tern browser PiP over omp's pane and configure it before its first
 * real navigation, or with `opts.target` adopt the user's browser block it
 * names. When anything after that fails, the PiP closes again and an adopted
 * block is released (never closed), except for a page that arrived but never
 * finished loading: its tab stays.
 */
async function acquireTernTab(
	name: string,
	browser: TernBrowserHandle,
	opts: AcquireTabOptions,
): Promise<AcquireTabResult> {
	assertNoMobileViewport(opts.viewport);
	const startedAt = opts.deadlineStartMs ?? performance.now();
	// Tern's driver stays out of sessions that never open a Tern tab.
	const { TernTab } = await import("./tern/tern-tab");
	const settings = {
		name,
		timeoutMs: opts.timeoutMs,
		signal: opts.signal,
		dialogs: opts.dialogs,
		allowedDomains: opts.allowedDomains,
		initScripts: opts.initScripts,
		downloadsPath: opts.downloadsPath,
		userAgent: opts.userAgent,
		insecure: opts.insecure,
	};
	let ternTab: Tern.TernTab;
	if (opts.target === undefined) {
		ternTab = await TernTab.open(browser.tern, {
			...settings,
			pane: browser.kind.pane,
			viewport: opts.viewport ?? DEFAULT_VIEWPORT,
		});
	} else {
		const blocks = await listTernBlocks(browser.tern, { timeoutMs: opts.timeoutMs, signal: opts.signal });
		const taken = ternBlocksTaken(name);
		const block = pickTernBlock(blocks, opts.target, taken);
		if (!block) throw noTernBlockError(blocks, opts.target, taken);
		ternTab = await TernTab.adopt(browser.tern, { ...settings, block, viewport: opts.viewport });
	}
	let tab: TernTabSession;
	let unfinished: string | undefined;
	try {
		// A new PiP already shows about:blank, and a Tern web view never reloads an unchanged address.
		if (opts.url && (ternTab.adopted || opts.url !== "about:blank")) {
			unfinished = await openTernPage(ternTab, opts.url, opts, startedAt);
		}
		const info = await ternTab.readyInfo();
		if (opts.signal?.aborted) throw new ToolAbortError("Browser tab open aborted");
		holdBrowser(browser);
		tab = { ...ternDriverTabFields(name, browser, ternTab, info, opts), backend: "tern" };
		tabs.set(name, tab);
	} catch (error) {
		await ternTab.close({ timeoutMs: DEFAULT_TAB_CLOSE_TIMEOUT_MS }).catch(() => undefined);
		throw error;
	}
	if (unfinished) throw tabStaysOpenError(name, unfinished);
	return { tab, created: true };
}

/**
 * Open a block of omp's WebKit host through the Tern tab driver: a blank
 * block configured like a Tern PiP (plus the host's `identity` noise seed,
 * one per session), then the first real navigation. The block closes again
 * when anything after its open fails, except a page that arrived but never
 * finished loading: its tab stays. A host that cannot open and configure
 * even its first blank block is unusable here ({@link WebKitUnavailableError},
 * so the open falls back to Chromium); a failed navigation is the page's
 * failure and stays one. `opts.target` names nothing: the host has no pages
 * of the user's.
 */
async function acquireWebKitTab(
	name: string,
	browser: WebKitBrowserHandle,
	opts: AcquireTabOptions,
): Promise<AcquireTabResult> {
	assertNoMobileViewport(opts.viewport);
	// Loaded on first use, like `acquireTernTab`: the driver stays out of sessions that never open such a tab.
	const { TernTab } = await import("./tern/tern-tab");
	const startedAt = opts.deadlineStartMs ?? performance.now();
	let firstTab = true;
	for (const tab of tabs.values()) {
		if (tab.browser === browser && tab.state === "alive") firstTab = false;
	}
	let ternTab: Tern.TernTab;
	try {
		ternTab = await TernTab.open(browser.webkit.client, {
			name,
			// The host has no panes: it accepts and ignores the owner.
			pane: 0,
			viewport: opts.viewport ?? DEFAULT_VIEWPORT,
			timeoutMs: opts.timeoutMs,
			signal: opts.signal,
			dialogs: opts.dialogs,
			allowedDomains: opts.allowedDomains,
			initScripts: opts.initScripts,
			downloadsPath: opts.downloadsPath,
			userAgent: opts.userAgent,
			insecure: opts.insecure,
			identitySeed: browser.webkit.identitySeed(opts.ownerSessionId),
		});
	} catch (error) {
		// A timeout spent the open's budget: nothing is left for Chromium to open in.
		if (firstTab && error instanceof TernError && error.kind !== "timeout" && !opts.signal?.aborted) {
			throw new WebKitUnavailableError(error.message);
		}
		throw error;
	}
	let tab: WebKitTabSession;
	let unfinished: string | undefined;
	try {
		// Before the navigation below: documents loaded afterwards see it.
		await ternTab.setFileAccess(true);
		if (opts.url && opts.url !== "about:blank") {
			try {
				unfinished = await openTernPage(ternTab, opts.url, opts, startedAt);
			} catch (error) {
				// An engine built without TLS (ABKit on Windows) cannot load any https page: the open goes to Chromium.
				const message = error instanceof Error ? error.message : String(error);
				if (WEBKIT_NO_TLS.test(message))
					throw new WebKitUnavailableError(`its engine has no TLS support: ${message}`);
				throw error;
			}
		}
		const info = await ternTab.readyInfo();
		if (opts.signal?.aborted) throw new ToolAbortError("Browser tab open aborted");
		if (opts.visible) {
			await browser.webkit.show(ternTab.block, webKitWindowTitle(name));
			if (opts.signal?.aborted) throw new ToolAbortError("Browser tab open aborted");
		}
		holdBrowser(browser);
		tab = { ...ternDriverTabFields(name, browser, ternTab, info, opts), backend: "webkit" };
		tabs.set(name, tab);
	} catch (error) {
		await ternTab.close({ timeoutMs: DEFAULT_TAB_CLOSE_TIMEOUT_MS }).catch(() => undefined);
		throw error;
	}
	if (unfinished) throw tabStaysOpenError(name, unfinished);
	return { tab, created: true };
}

/** Tern, WebKit and cmux pages take a size only: a mobile or touch viewport needs Chromium. */
function assertNoMobileViewport(viewport: Viewport | undefined): void {
	if (viewport?.isMobile || viewport?.hasTouch) {
		throw new ToolError('This browser cannot emulate a mobile or touch viewport; open the tab with app: "chromium".');
	}
}

/** The WebKit engine's navigation error when it was built without TLS. */
const WEBKIT_NO_TLS = /TLS support is not available/i;

/** The title of a WebKit tab's window: the tab's name, which is how the user and the agent both know it. */
function webKitWindowTitle(name: string): string {
	return `${name} — omp browser`;
}

/** Give a live WebKit tab its window, or take it away; the page goes on either way. */
async function setWebKitTabShown(tab: WebKitTabSession, shown: boolean): Promise<void> {
	const host = tab.browser.webkit;
	const block = tab.ternTab.block;
	if (shown === host.isShown(block)) return;
	if (shown) await host.show(block, webKitWindowTitle(tab.name));
	else await host.hide(block);
}

/**
 * Apply a browser mode change to the WebKit tabs that are open now: each one
 * whose host can show windows gains its window, or loses it. Tabs of a host
 * that cannot are left as they are. Throws the first failure after trying
 * every tab.
 */
export async function setWebKitTabsShown(shown: boolean): Promise<void> {
	let failure: unknown;
	// oxlint-disable-next-line unicorn/no-useless-spread -- snapshot: the loop body may add or remove tabs
	for (const tab of [...tabs.values()]) {
		if (tab.backend !== "webkit" || tab.state !== "alive" || !tab.browser.webkit.canShow) continue;
		try {
			await setWebKitTabShown(tab, shown);
		} catch (error) {
			failure ??= error;
		}
	}
	if (failure !== undefined) throw failure;
}

function notAliveMessage(name: string): string {
	const quoted = JSON.stringify(name);
	return `Tab ${quoted} is not open (never opened, or closed since). Open it with await browser.open({ name: ${quoted} }) (Python: await browser.open(name=${quoted})), passing the url and app it was opened with.`;
}

export async function runInTab(name: string, opts: RunInTabOptions): Promise<RunResultOk> {
	const model = opts.session.getActiveModel?.();
	const invocation: RunTabOptions = opts.callChain
		? {
				callChain: opts.callChain,
				timeoutMs: opts.timeoutMs,
				signal: opts.signal,
				session: opts.session,
				waitsForDownload: opts.waitsForDownload,
				settle: opts.settle,
				onNotice: opts.onNotice,
			}
		: {
				code: opts.code,
				timeoutMs: opts.timeoutMs,
				signal: opts.signal,
				session: opts.session,
				waitsForDownload: opts.waitsForDownload,
				onNotice: opts.onNotice,
			};
	// Only the relay draws a cursor. Assign a slot to the caller, not the agent who opened the tab.
	let cursor: SessionSnapshot["cursor"];
	if (tabs.get(name)?.kindTag === "relay") {
		const slot = cursorSlot(opts.session.getAgentId?.() ?? undefined);
		cursor = { slot, appearance: cursorAppearance(slot, cfgAgentCursorStyle.get(opts.session.settings) === "umbra") };
	}
	const result = await runInTabWithSnapshot(name, invocation, {
		cwd: opts.session.cwd,
		browserScreenshotDir: expandBrowserScreenshotDir(opts.session),
		excludeWebP: webpExclusionForModel(model),
		screenshotLimits: model && screenshotLimits(model),
		// Only a registered prelude defines the `computer` global the notice names; the setting alone does not.
		computerWindows: opts.session.getEvalPreludes?.().some(prelude => prelude.name === "computer") === true,
		cursor,
	}).catch(error => {
		// A worker's run reports this through its payload; an in-process (cmux, Tern) run throws the original.
		if (isMissingPageGlobal(error)) addPageGlobalHint(error);
		throw error;
	});
	// A worker that exited with no run in flight left the reset unreported; this call reports it. Runs an open
	// makes on the tab leave it for the open to report.
	const tab = tabs.get(name);
	if (tab?.backend === "worker" && tab.workerExitNotice) {
		result.displays.unshift({ type: "text", text: tab.workerExitNotice });
		tab.workerExitNotice = undefined;
	}
	const hidden = takeHiddenFramesNotice(tab);
	if (hidden) result.displays.unshift({ type: "text", text: hidden });
	return result;
}

type RunTabOptions = {
	timeoutMs: number;
	/** When the caller stops waiting for the result (`Date.now()`), if that is not the end of `timeoutMs`. */
	replyBy?: number;
	signal?: AbortSignal;
	session?: ToolSession;
	/** This run follows a re-adoption that a detach before the previous attempt caused; it is not retried again. */
	readopted?: boolean;
	waitsForDownload?: boolean;
	settle?: boolean;
	onNotice?: (text: string) => void;
} & ({ code: string; callChain?: undefined } | { callChain: readonly TabCallStep[]; code?: undefined });

/** A call registered in its tab's `pending`. */
interface RegisteredRun {
	id: string;
	pending: PendingRun;
	/** Settles with the run's outcome, or with `releaseTab`'s close error when the tab closes first. */
	promise: Promise<RunResultOk>;
	closeAc: AbortController;
	/** `performance.now()` when the call registered. */
	startedAt: number;
}

async function runInTabWithSnapshot(
	name: string,
	opts: RunTabOptions,
	snapshot: SessionSnapshot,
): Promise<RunResultOk> {
	// Chrome kept omp out of this tab at its last re-adoption: re-adopt it first, a reattach this call and any beside it
	// wait for as for one after a worker exit. A call that navigates it moves it with Chrome's tab API first, which
	// needs no debugger, and is answered by that navigation.
	const navigation = heldOutNavigation(name, opts);
	readoptHeldOutTab(name, opts.timeoutMs, navigation);
	if (navigation) {
		const result = await runInTabWithSnapshot(
			name,
			{ ...opts, code: undefined, callChain: [{ method: "url", args: [] }] },
			snapshot,
		);
		// `tab.goto` answers nothing; the history moves and the reload answer the URL they land on.
		if (navigation.action === "goto") result.returnValue = undefined;
		return result;
	}
	// A worker that exited on its own is being replaced: wait for that within this call's budget, and run only on the
	// same tab. A tab closed and reopened under this name meanwhile is not the one this call was meant for.
	const waitStartedAt = performance.now();
	const reattaching = awaitWorkerRecovery(name, opts);
	if (reattaching) {
		const recovered = await reattaching;
		const current = tabs.get(name);
		if (current && current !== recovered) {
			throw new ToolError(`Tab ${JSON.stringify(name)} was closed while its worker was being reattached.`);
		}
		opts = { ...opts, timeoutMs: Math.max(1, opts.timeoutMs - Math.round(performance.now() - waitStartedAt)) };
	}
	const tab = tabs.get(name);
	if (!tab || tab.state === "dead") {
		const killed = killedTabs.get(name);
		throw new ToolError(
			killed ? `Tab ${JSON.stringify(name)} was killed: ${killed}. Reopen it.` : notAliveMessage(name),
		);
	}
	if (tab.pending.size > 0) {
		const runs = [...tab.pending.values()];
		const caller = opts.session?.getEvalKernelOwnerId?.() ?? undefined;
		// Tabs are shared by name across agents: a subagent's sequential calls collide with its parent's.
		const otherAgent =
			caller !== undefined &&
			runs.some(run => {
				const owner = run.session.getEvalKernelOwnerId?.() ?? undefined;
				return owner !== undefined && owner !== caller;
			});
		let reason: string;
		if (runs.some(run => run.waitsForDownload)) {
			reason = `tab.waitForDownload() holds the tab until a download finishes, so the step that starts the download cannot run beside it. Start the wait and that step in one run: await tab.run("const download = tab.waitForDownload(); await tab.click('#export'); return await download;")`;
		} else if (otherAgent) {
			reason =
				"another agent is driving it and its call is still running. Tabs are shared by name: wait for that agent to finish, or open a tab of your own under another name.";
		} else {
			reason =
				"another call on this tab is still running. Await each call before starting the next instead of running them together (Promise.all, asyncio.gather), or group the steps in one tab.run(...)";
		}
		throw new ToolError(`Tab ${JSON.stringify(name)} is busy: ${reason}`);
	}
	// An already-aborted call never runs: without this early exit the worker
	// branch below would send `abort` before `run`, which the worker ignores
	// for a not-yet-active run and then execute anyway.
	if (opts.signal?.aborted) throw new ToolAbortError();
	// A run is use: refresh the idle clock for idle-close.
	tab.lastActivityAt = Date.now();
	// A retry after a detach gets only what is left of this call's budget, not a fresh one.
	const startedAt = performance.now();
	const id = Snowflake.next();
	const { promise, resolve, reject } = Promise.withResolvers<RunResultOk>();
	// `releaseTab` calls `pending.reject(closeError)` when the tab dies
	// out from under an in-flight run (sibling `browser close --all`,
	// session-scoped reap, etc.). Both backends below MUST end up awaiting
	// this same `promise` so:
	//   1. The caller sees `Tab ... was closed` immediately instead of
	//      blocking to the run's timeout, and
	//   2. `reject(...)` always has an attached handler — a zero-consumer
	//      rejection would fire `unhandledRejection` and the CLI's
	//      top-level handler would tear the whole session down, killing
	//      every other tab and subagent sharing the process (issue #4499).
	// The in-process (cmux, Tern, WebKit) branch also composes `closeAc.signal` into
	// the run's abort signal so `wait(...)`, backend socket calls, and the
	// facade proxies unwind promptly when the tab is closed — otherwise a
	// `wait(60_000)` with no in-flight socket request would keep
	// `runInProcessTab` blocked until timeout even after the tab is gone.
	const closeAc = new AbortController();
	const pending: PendingRun = {
		resolve,
		reject,
		session: opts.session ?? ({} as ToolSession),
		signal: opts.signal,
		toolCalls: new Map(),
		closeAc,
		waitsForDownload: opts.waitsForDownload,
		onNotice: opts.onNotice,
	};
	// Register BEFORE the unfreeze await below. Settle-freeze guards on
	// `pending` (and undoes a transition already in flight when it observes
	// one at completion), so a turn-end freeze can neither start nor land
	// mid-run. Without this ordering a parent's settle could freeze a tab a
	// subagent is reusing between our unfreeze check and this registration,
	// stalling timer/rAF-dependent code to timeout.
	tab.pending.set(id, pending);
	// Observe the run promise from registration on: every exit below this
	// point (resume failure, teardown race) throws before the backends
	// attach their consumers, and an unobserved `pending.reject` would fire
	// `unhandledRejection` and tear the whole session down (issue #4499).
	promise.catch(() => undefined);
	// A call that returned or threw holds no pending entry, whatever way it ended, so the tab takes the next call.
	try {
		return await dispatchRun(tab, name, opts, snapshot, { id, pending, promise, closeAc, startedAt });
	} finally {
		tab.pending.delete(id);
	}
}

/** Drive registered call `run` on its tab's backend; {@link runInTabWithSnapshot} removes its pending entry. */
async function dispatchRun(
	tab: TabSession,
	name: string,
	opts: RunTabOptions,
	snapshot: SessionSnapshot,
	run: RegisteredRun,
): Promise<RunResultOk> {
	const { id, pending, promise, closeAc, startedAt } = run;
	const dispatchWorker = tab.backend === "worker" ? tab.worker : undefined;
	// Resume a settle-frozen page before driving it — frozen rAF/timers would
	// otherwise hang the execution below. A refused resume fails the run
	// here with an actionable error instead of stalling to timeout.
	if (!(await unfreezeTabSession(tab))) {
		throw new ToolError(`Tab ${JSON.stringify(name)} is frozen and could not be resumed. Close and reopen it.`);
	}
	// An abort that landed during the resume roundtrip must not dispatch:
	// the worker ignores `abort` for a run that was never started.
	if (opts.signal?.aborted) throw new ToolAbortError();
	const current = tabs.get(name);
	if (current !== tab || current.state === "dead") {
		// A teardown won the race with our unfreeze roundtrip. Prefer its
		// close error when one was recorded (`releaseTab` rejects `pending`
		// synchronously, so it is already settled here); otherwise surface
		// the closure. `race` — not a bare `await promise` — so a teardown
		// that never settled the run cannot hang us.
		const notAlive = new ToolError(notAliveMessage(name));
		return await Promise.race([promise, Promise.reject(notAlive)]);
	}
	// A worker that exited during the resume already failed this run (its exit handler rejected it) and is being
	// replaced; dispatching now would run the code on the replacement after the caller was told it failed.
	if (tab.backend === "worker" && (tab.worker !== dispatchWorker || tab.workerRecovery)) {
		const replaced = new ToolError(
			`Tab ${JSON.stringify(name)}'s worker was replaced while the tab was being resumed; retry the call.`,
		);
		return await Promise.race([promise, Promise.reject(replaced)]);
	}
	if (tab.backend === "cmux" || tab.backend === "tern" || tab.backend === "webkit") {
		const runSignal = opts.signal ? AbortSignal.any([opts.signal, closeAc.signal]) : closeAc.signal;
		try {
			// In-process runners stay out of worker-backed tabs. A close during
			// this import aborts `runSignal` and rejects `promise` first.
			const { callInProcessTab, runInProcessTab } = await import("./in-process-run");
			const targetTab = tab.backend === "cmux" ? tab.cmuxTab : tab.ternTab;
			// `.then(resolve, reject)` publishes the call's real outcome to
			// `promise`, but `releaseTab` may have already rejected it —
			// `Promise.withResolvers` settles on the first call and later
			// resolve/reject are no-ops, so the tab-close error still wins the race.
			const execution = opts.callChain
				? callInProcessTab(targetTab, {
						chain: opts.callChain,
						timeoutMs: opts.timeoutMs,
						signal: runSignal,
						snapshot,
					})
				: runInProcessTab(targetTab, {
						code: opts.code,
						timeoutMs: opts.timeoutMs,
						signal: runSignal,
						session: pending.session,
						snapshot,
						tabName: name,
					});
			execution.then(pending.resolve, pending.reject);
			return await boundInProcessRun(promise, closeAc, name, opts.timeoutMs, opts.signal).catch((error: unknown) => {
				// A worker's timed-out run says how to raise the budget; so does an in-process one.
				if (error instanceof ToolError && error.message.startsWith("Browser code execution timed out after ")) {
					const sentence = error.message.endsWith(".") ? error.message : `${error.message}.`;
					throw new ToolError(`${sentence}${longerBudgetHint(opts.timeoutMs)}`);
				}
				throw error;
			});
		} finally {
			// Completion is use too: a run outlasting the idle timeout must
			// not look stale to the sweep right after it finishes.
			tab.lastActivityAt = Date.now();
			// Tern and WebKit pages report url/title through the tab itself (no worker `ready`).
			if (tab.backend === "tern" || tab.backend === "webkit") {
				tab.info = { ...tab.info, url: tab.ternTab.url(), title: tab.ternTab.lastTitle };
				// The backend no longer has the tab's block: drop the stale handle, so later calls say why
				// and a reopen under this name opens afresh instead of reusing it.
				const gone = tab.ternTab.gone;
				if (gone !== undefined && tabs.get(name) === tab && tab.state === "alive") {
					await forceKillTab(name, gone);
				}
			}
		}
	}
	const cancellation = new AbortController();
	let abortTimer: Timer | undefined;
	const abort = (): void => {
		safeSend(tab, { type: "abort", id });
		for (const ctrl of pending.toolCalls.values()) ctrl.abort(opts.signal?.reason);
		abortTimer = setTimeout(() => cancellation.abort(new ToolAbortError()), GRACE_MS);
	};
	if (opts.signal?.aborted) abort();
	else opts.signal?.addEventListener("abort", abort, { once: true });
	const execute = async (): Promise<RunResultOk> => {
		try {
			const code = opts.callChain ? renderTabCall(opts.callChain) : opts.code;
			tab.worker.send({
				type: "run",
				id,
				name,
				code,
				timeoutMs: opts.timeoutMs,
				replyBy: opts.replyBy,
				session: snapshot,
				settle: opts.settle,
			});
		} catch (error) {
			// Bun throws `InvalidStateError` once the worker is gone, which can precede its exit event.
			if (!(error instanceof DOMException && error.name === "InvalidStateError")) throw error;
			throw new ToolError(
				`Tab ${JSON.stringify(name)}'s worker exited before this call reached it; omp reattaches the tab to a new worker, so retry the call.`,
			);
		}
		const hungReason = `Browser code execution hung past its ${opts.timeoutMs}ms budget`;
		try {
			const result = await raceWithTimeout(
				promise,
				opts.timeoutMs + GRACE_MS,
				hungReason,
				async reason => await forceKillTab(name, reason),
			);
			if (result.recoverTab) {
				const reattached = await recoverWorkerTab(
					tab,
					name,
					opts.timeoutMs,
					"Browser request interception cleanup failed; tab killed",
					{ signal: cancellation.signal },
				).catch((error: unknown) => {
					if (error instanceof TabHeldOutError) return error;
					throw error;
				});
				result.displays.push({ type: "text", text: interceptionResetNote(reattached) });
			}
			return result;
		} catch (error) {
			if (error instanceof ToolError && error.message === hungReason) {
				throw new ToolError(
					`${hungReason}, so omp released tab ${JSON.stringify(name)} (closing its page if omp opened it); open it again with browser.open().${longerBudgetHint(opts.timeoutMs)}`,
				);
			}
			if (error instanceof RendererCrashedError) {
				const reattached = await recoverWorkerTab(
					tab,
					name,
					opts.timeoutMs,
					"Browser tab's renderer crashed; tab killed",
					{ signal: cancellation.signal },
				).catch(heldOutWith(error.message));
				throw new RendererCrashedError(
					reattached
						? `${error.message}. The tab was reattached to a new worker and its page reloaded. ${RECYCLE_RESETS}`
						: `${error.message}; the tab could not be reattached and was closed.`,
				);
			}
			if (error instanceof DebuggerDetachedError) {
				const landed =
					error.when === "during" ? "; input this call sent before the detach may already have landed" : "";
				// Host tool calls the detached run started would otherwise keep running, and reply to the new worker.
				for (const ctrl of pending.toolCalls.values()) ctrl.abort(error);
				// Both paths below kill an inline worker's tab. Close its core first: the close finalizes an active
				// recording, which the kill's `terminate()` (it only drops the relay connection) would leave unfinished.
				if (tab.worker.mode === "inline" && tabs.get(name) === tab && tab.state === "alive") {
					const closed = waitForClosed(tab).catch(() => undefined);
					safeSend(tab, { type: "close" });
					await closed;
				}
				if (error.reason === USER_CANCELLED_DEBUGGER) {
					// The relay hides a tab whose debugging bar the user cancelled, so a re-adoption cannot succeed. The kill
					// below attempts to close a tab omp opened; only a borrowed one is deliberately kept open.
					const cancelled = tab.ownsPage
						? `${error.message}. The user cancelled Chrome's debugging bar${landed}. omp tried to close the tab it had opened; open a new one to continue`
						: `${error.message}. The user cancelled Chrome's debugging bar${landed}. omp released the tab; the relay hides it until its URL changes, so navigate it in Chrome, then open it again`;
					if (tabs.get(name) === tab && tab.state === "alive") await forceKillTab(name, cancelled);
					if (opts.signal?.aborted) throw new ToolAbortError();
					throw new ToolError(cancelled);
				}
				// Re-adopt the same Chrome tab on a new worker. No `recover` pass: the page is healthy, and stopping
				// its loading would cancel a navigation the call itself started. Chrome reports the same reason when the
				// tab itself closes, so only a re-adoption that worked, or one Chrome refused over such a frame (the tab
				// is then kept), names another extension's frame as the cause.
				const cause = detachCause(error.url);
				const detached = `${error.message}. ${cause}${landed}`;
				const lost = tab.ownsPage
					? `${error.message}${landed}. omp could not reattach to the tab it had opened, so it tried to close it: either the tab had closed, or ${DEBUGGER_DETACH_REFUSAL}. Open a new tab to continue; if another extension's frame was the cause, it can detach omp there again`
					: `${error.message}${landed}. omp could not reattach to the tab, so it was released: either the tab was closed, or ${DEBUGGER_DETACH_REFUSAL}. If the tab is still open, open it again once that frame is gone; if Chrome refused the attach, the relay hides the tab until its URL changes, so navigate it in Chrome first`;
				const reattached = await recoverWorkerTab(tab, name, opts.timeoutMs, lost, {
					recover: false,
					failedReason: lost,
					signal: cancellation.signal,
				}).catch(heldOutWith(`${error.message}${landed}`));
				// A cancel that landed while the tab was re-adopted wins over the detach report and the retry.
				if (opts.signal?.aborted) throw new ToolAbortError();
				if (!reattached) throw new ToolError(lost);
				if (error.when === "during" || opts.readopted) {
					const hidden = takeHiddenFramesNotice(tab);
					throw new DebuggerReattachedError(
						`${detached}. ${hidden ? `${hidden} ` : ""}omp reattached to the same tab on a new worker without reloading it, so the next call works; check the page before repeating this one. ${WORKER_RESETS}.`,
						error.when,
					);
				}
				// Nothing ran: run the call on the new worker, within what the re-adoption left of its budget.
				const remainingMs = Math.floor(opts.timeoutMs - (performance.now() - startedAt));
				if (remainingMs <= 0) {
					const hidden = takeHiddenFramesNotice(tab);
					throw new DebuggerReattachedError(
						`${detached}. ${hidden ? `${hidden} ` : ""}omp reattached to the same tab on a new worker without reloading it, but that used up this call's ${opts.timeoutMs}ms budget, so the call was not run again; repeat it. ${WORKER_RESETS}.`,
						error.when,
					);
				}
				// Its pending entry must go first, or the tab reads as busy.
				tab.pending.delete(id);
				const result = await runInTabWithSnapshot(
					name,
					{ ...opts, timeoutMs: remainingMs, readopted: true },
					snapshot,
				);
				result.displays.unshift({
					type: "text",
					text: `Chrome had detached omp from this tab since the last call (${cause}); omp reattached to the same tab on a new worker, without reloading it, and then ran this call. ${WORKER_RESETS}.`,
				});
				return result;
			}
			if (error instanceof PageSessionLostError) {
				for (const ctrl of pending.toolCalls.values()) ctrl.abort(error);
				// A connection-scoped page that closed was closed outside omp: release the tab, as `listTabs` does for a
				// page the target list no longer shows, instead of re-creating it.
				if (error.closed && tab.connectionScoped) {
					const closedOutside = `Tab ${JSON.stringify(name)}'s page closed outside omp`;
					if (tabs.get(name) === tab && tab.state === "alive") await forceKillTab(name, closedOutside);
					throw new ToolError(
						`${error.message}. ${closedOutside}, so omp released the tab; open it again with browser.open()`,
					);
				}
				const lost = `${error.message}. omp could not reattach to the tab's page (it may have closed), so it released the tab. Open it again with browser.open()`;
				// A new worker connects afresh and adopts the same target, page untouched (a connection-scoped page is
				// re-created instead); a target that is gone kills the tab.
				const reattached = await recoverWorkerTab(tab, name, opts.timeoutMs, lost, {
					recover: false,
					failedReason: lost,
					signal: cancellation.signal,
				}).catch(heldOutWith(error.message));
				if (opts.signal?.aborted) throw new ToolAbortError();
				if (!reattached) throw new ToolError(lost);
				const remainingMs = Math.floor(opts.timeoutMs - (performance.now() - startedAt));
				if (error.when === "during" || opts.readopted || remainingMs <= 0) {
					throw new ToolError(
						`${error.message}. ${tab.connectionScoped ? `${recreatedPageNote(tab)} The next call works` : "omp reattached to the same page on a new worker without reloading it, so the next call works"}; ${error.when === "during" ? "check the page before repeating this one" : "repeat this call"}. ${WORKER_RESETS}.`,
					);
				}
				// Nothing ran: run the call on the new worker, within what the reattach left of its budget.
				tab.pending.delete(id);
				const result = await runInTabWithSnapshot(
					name,
					{ ...opts, timeoutMs: remainingMs, readopted: true },
					snapshot,
				);
				result.displays.unshift({
					type: "text",
					text: tab.connectionScoped
						? `omp had lost its connection to this tab's page since the last call. ${recreatedPageNote(tab)} It then ran this call. ${WORKER_RESETS}.`
						: `omp had lost its connection to this tab's page since the last call; it reattached to the same page on a new worker, without reloading it, and then ran this call. ${WORKER_RESETS}.`,
				});
				return result;
			}
			const runTimedOut =
				error instanceof ToolError && error.message.startsWith("Browser code execution timed out after ");
			if (runTimedOut || pending.recoverTab) {
				const reason = runTimedOut
					? "Browser code execution timed out; tab killed"
					: "Browser request interception cleanup failed; tab killed";
				const recoveryTimeoutMs = runTimedOut
					? Math.min(opts.timeoutMs, WORKER_RECOVERY_TIMEOUT_MS - GRACE_MS)
					: opts.timeoutMs;
				const reattached = await recoverWorkerTab(tab, name, recoveryTimeoutMs, reason, {
					signal: cancellation.signal,
				}).catch(heldOutWith(errorMessage(error)));
				if (runTimedOut) {
					throw new ToolError(
						reattached
							? `${error.message}. ${tab.connectionScoped ? `${recreatedPageNote(tab)} ${WORKER_RESETS}.` : `omp reattached the tab to a new worker without reloading its page. ${RECYCLE_RESETS}`}${longerBudgetHint(opts.timeoutMs)}`
							: `${error.message}. The tab could not be reattached and was released; open it again with browser.open().${longerBudgetHint(opts.timeoutMs)}`,
					);
				}
				// The run's own error stands; the note says what the recycle did.
				if (error instanceof Error) error.message = `${error.message}\n${interceptionResetNote(reattached)}`;
			}
			throw error;
		}
	};
	try {
		const result = await untilAborted(cancellation.signal, execute);
		if (opts.signal?.aborted) throw new ToolAbortError();
		return result;
	} catch (error) {
		if (cancellation.signal.aborted) {
			if (tabs.get(name) === tab) await forceKillTab(name, "Browser code execution did not stop after cancellation");
			throw new ToolAbortError();
		}
		throw error;
	} finally {
		clearTimeout(abortTimer);
		opts.signal?.removeEventListener("abort", abort);
		// Completion is use too: a run outlasting the idle timeout must
		// not look stale to the sweep right after it finishes.
		tab.lastActivityAt = Date.now();
	}
}

/**
 * Recycle a worker whose tab state is unknown; an inline worker shares this process, so its tab is killed instead.
 * Resolves `true` when the tab was reattached to a new worker, `false` when it was killed or closed meanwhile. Rejects
 * with {@link TabHeldOutError}, the tab kept, when Chrome refused the re-adoption over another extension's frame.
 */
async function recoverWorkerTab(
	tab: WorkerTabSession,
	name: string,
	timeoutMs: number,
	reason: string,
	opts: {
		/** Unblock the page (dismiss a dialog, stop loading) before adopting it; default true. */
		recover?: boolean;
		/** Kill reason when the recycle fails; defaults to a generic recovery failure. */
		failedReason?: string;
		signal?: AbortSignal;
	} = {},
): Promise<boolean> {
	// The kills go by name: a tab closed meanwhile may have been reopened under it, and that one is not ours to kill.
	const killTab = async (killReason: string): Promise<false> => {
		if (tabs.get(name) === tab && tab.state === "alive") await forceKillTab(name, killReason);
		return false;
	};
	try {
		if (tab.worker.mode === "inline") return await killTab(reason);
		const reattached = await recycleTimedOutWorkerTab(tab, timeoutMs + GRACE_MS, {
			recover: opts.recover,
			signal: opts.signal,
		});
		if (reattached) tab.heldOut = undefined;
		return reattached;
	} catch (recycleError) {
		const errors = [recycleError, recycleError instanceof Error ? recycleError.cause : undefined];
		const message = recycleError instanceof Error ? recycleError.message : String(recycleError);
		// Chrome keeps omp out over what the tab shows (its PDF viewer, another extension's page or frame): the tab is
		// still there, and the user's. Keep it, with no worker, for the next call to re-adopt.
		const withheld = errors.find(error => error instanceof TabWithheldError)?.page;
		if (
			tab.kindTag === "relay" &&
			!opts.signal?.aborted &&
			withheld &&
			tabs.get(name) === tab &&
			tab.state === "alive"
		) {
			logger.warn("Chrome refused to reattach a relay tab over what it shows; keeping it", {
				error: message,
				kind: withheld.kind,
			});
			tab.heldOut = withheld;
			throw new TabHeldOutError(undefined, withheld);
		}
		logger.warn("Failed to recycle browser tab worker; killing tab", { error: message });
		return await killTab(opts.failedReason ?? "Browser tab worker recovery failed; tab killed");
	}
}

/**
 * In-flight releases by tab object. A second `releaseTab` for a tab already
 * being torn down joins the first instead of redoubling teardown: without
 * this, a same-name acquire racing a sweep's release would publish a
 * replacement that the first release's unconditional delete then removes
 * (and the shared browser hold would release twice). Joiners share the
 * first release's outcome.
 */
const releaseInflight = new WeakMap<TabSession, { promise: Promise<"released" | "kept">; opts: ReleaseTabOptions }>();

export async function releaseTab(name: string, opts: ReleaseTabOptions = {}): Promise<boolean> {
	const tab = tabs.get(name);
	if (!tab) {
		logger.debug("releaseTab: unknown tab", { name });
		return false;
	}
	const ongoing = releaseInflight.get(tab);
	if (ongoing) {
		// Coalesce cleanup strength: a joining disposal must not lose its
		// kill request to an earlier non-killing close — `releaseBrowser`
		// reads `opts.kill` at teardown time, so the upgrade lands as long
		// as the first release has not finished. (Not directly testable
		// in-process: observing it needs a real spawned application.)
		ongoing.opts.kill = ongoing.opts.kill || opts.kill;
		// A joining close wins over a session end's `keepPage` while the page is still undecided.
		if (!opts.keepPage) ongoing.opts.keepPage = false;
		const joined = await ongoing.promise;
		if (!opts.keepPage && joined === "kept" && tab.backend === "worker") {
			// The first release already decided to keep the page and may have disconnected.
			// Reconnect to its browser, not a same-name tab which could now belong to another caller;
			// a close never restarts the relay that kept the page.
			const browser = await acquireBrowser(tab.browser.kind, { cwd: getProjectDir(), restartRelay: false });
			holdBrowser(browser);
			try {
				const timeoutMs = opts.timeoutMs ?? DEFAULT_TAB_CLOSE_TIMEOUT_MS;
				if (
					!("browser" in browser) ||
					!(await waitForTabCleanup(
						tab,
						timeoutMs,
						`joined CDP target ${JSON.stringify(tab.targetId)} (Page.close)`,
						closeTargetById(browser, tab.targetId, timeoutMs / 2),
					))
				) {
					throw new ToolError(`Could not confirm closure of tab ${JSON.stringify(name)}`);
				}
				await removeUploadStaging(tab.uploadDir);
			} finally {
				await releaseBrowser(browser, { kill: false });
			}
		}
		// The upgrade above lands too late when the first release already
		// passed `releaseBrowser`: verify a still-running spawned app is
		// terminated rather than trusting the joined outcome.
		if (opts.kill) await ensureSpawnedKilled(tab.browser);
		return true;
	}
	const entry = { promise: releaseTabInner(tab, name, opts), opts };
	releaseInflight.set(tab, entry);
	try {
		await entry.promise;
		return true;
	} finally {
		releaseInflight.delete(tab);
	}
}

/**
 * Best-effort termination of a spawned app that outlived a joined teardown.
 * Fires only behind a live subprocess handle (kernel-tracked, so no
 * pid-reuse hazard): anything else already died or was never ours to kill.
 */
async function ensureSpawnedKilled(browser: BrowserHandle): Promise<void> {
	if (browser.kind.kind !== "spawned" || !("subprocess" in browser)) return;
	const { pid, subprocess } = browser;
	if (pid === undefined || !subprocess || subprocess.exitCode !== null) return;
	await gracefulKillTreeOnce(pid).catch(() => undefined);
}

/** Test hook for the kill guards without a live application. */
export function ensureSpawnedKilledForTest(browser: BrowserHandle): Promise<void> {
	return ensureSpawnedKilled(browser);
}

/** Release a closed tab's browser hold and forget the tab; rethrows the first of `closeError` and a release failure. */
async function releaseClosedTab(
	tab: TabSession,
	name: string,
	opts: ReleaseTabOptions,
	timeoutMs: number,
	closeError: unknown,
): Promise<"released"> {
	try {
		await releaseBrowser(tab.browser, {
			kill: opts.kill ?? false,
			ownerId: tab.ownerSessionId,
			timeoutMs,
			resource: `tab ${JSON.stringify(name)}`,
		});
	} catch (error) {
		closeError ??= error;
	} finally {
		tabs.delete(name);
	}
	if (closeError) throw closeError;
	return "released";
}

async function releaseTabInner(tab: TabSession, name: string, opts: ReleaseTabOptions): Promise<"released" | "kept"> {
	const wasAlive = tab.state === "alive";
	tab.state = "dead";
	const closeError = postmortem.markExpectedCleanupError(new ToolError(`Tab ${JSON.stringify(name)} was closed`));
	for (const [id, pending] of tab.pending) {
		if (tab.backend === "worker") {
			try {
				tab.worker.send({ type: "abort", id, expectedCleanup: true });
			} catch {}
		}
		for (const ctrl of pending.toolCalls.values()) ctrl.abort(closeError);
		// Propagate the closure into the in-process run's abort signal so
		// `wait(...)`, in-flight backend socket calls, and the facade proxies
		// unwind promptly. Firing this BEFORE `pending.reject` means
		// `runInProcessTab` finishes with `ToolAbortError` and its `.then(reject)`
		// is a no-op — `promise` still settles with the tab-close error via
		// the `reject` call below. Without it, a run that isn't currently
		// making a socket request (e.g. `await wait(60_000)`) would keep
		// `runCmuxCode` blocked until timeout even after `pending.reject`
		// unblocked the caller (issue #4499 review feedback).
		pending.closeAc?.abort(closeError);
		pending.reject(closeError);
	}
	tab.pending.clear();
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TAB_CLOSE_TIMEOUT_MS;
	if (tab.backend === "tern" || tab.backend === "webkit") {
		// Its runtime would otherwise keep any run ownership of this process's realm a hung run left behind.
		tab.ternTab.discardRuntime();
		let closeError: unknown;
		if (wasAlive) {
			try {
				await waitForTabCleanup(
					tab,
					timeoutMs,
					`${tab.ternTab.product} browser block ${tab.targetId} (close)`,
					tab.ternTab.close({ timeoutMs }),
				);
			} catch (err) {
				closeError = err;
			}
		}
		return await releaseClosedTab(tab, name, opts, timeoutMs, closeError);
	}
	if (tab.backend === "cmux") {
		tab.cmuxTab.discardRuntime();
		let closeError: unknown;
		if (wasAlive && tab.cmuxOwnsSurface) {
			try {
				await waitForTabCleanup(
					tab,
					timeoutMs,
					`cmux surface ${JSON.stringify(tab.targetId)} (surface.close)`,
					tab.browser.client.request("surface.close", { surface_id: tab.targetId }, { timeoutMs }),
				);
			} catch (err) {
				if (isLastSurfaceCloseError(err)) {
					logger.debug("Leaving cmux browser surface open because it is the last surface in the workspace", {
						error: err instanceof Error ? err.message : String(err),
					});
				} else {
					closeError = err;
				}
			}
		}
		return await releaseClosedTab(tab, name, opts, timeoutMs, closeError);
	}
	let cleanupError: unknown;
	let targetCloseFailed = false;
	// A held-out tab's worker was terminated with its failed re-adoption: nothing answers a close.
	if (wasAlive && !tab.heldOut && !(tab.worker as ExitTrackedWorker)[kWorkerExited]) {
		try {
			tab.worker.send({ type: "close", keepPage: opts.keepPage });
			await waitForClosed(tab);
		} catch {
			// The close by id below confirms an owned page is gone either way.
		}
	}
	await tab.worker.terminate().catch(() => undefined);
	// Decided after the worker is gone, so a close that joined meanwhile still closes the page by id below. A page
	// kept open stays the user's: its staged uploads wait for the sweep like a borrowed page's. A connection-scoped
	// page cannot be kept: it closed with its worker's connection.
	const closesPage = tab.ownsPage && (!opts.keepPage || tab.connectionScoped === true);
	// omp closes the pages it owns, and with them goes the last reader of their staged uploads.
	if (closesPage) await removeUploadStaging(tab.uploadDir);
	// Close a live tab's owned page by id as well, which confirms it is gone: a worker's own
	// close can fail and still report `closed` (its CDP socket broke), and the relay retracts a
	// target whose debugger the user dismissed, so the worker cannot close it at all. A dead
	// tab's page was closed by the teardown that killed it. No other connection can see a connection-scoped page,
	// which closed with the worker's connection.
	if (closesPage && wasAlive && !tab.connectionScoped) {
		try {
			// `false` is "not confirmed closed" (the CDP session could not be
			// created, or `Target.getTargets` failed) — the same unconfirmed
			// state the timeout reports as an error, so both mark the tab.
			targetCloseFailed = !(await waitForTabCleanup(
				tab,
				timeoutMs,
				`orphan CDP target ${JSON.stringify(tab.targetId)} (Page.close)`,
				closeOrphanTarget(tab, timeoutMs),
			));
		} catch (error) {
			targetCloseFailed = true;
			cleanupError = error;
		}
	}
	try {
		await releaseBrowser(tab.browser, {
			kill: opts.kill ?? false,
			ownerId: tab.ownerSessionId,
			timeoutMs,
			resource: `tab ${JSON.stringify(name)}`,
		});
	} catch (error) {
		cleanupError ??= error;
	} finally {
		tabs.delete(name);
		const scope = sharedTargetScopeOf(tab.browser);
		if (scope) {
			if (targetCloseFailed) {
				// The target outlived its close, so it is still open in the
				// shared Chromium. Keep its durable ownership record — the only
				// handle a later reap has on it — instead of forgetting a target
				// that was never closed, and re-check the browser itself: a
				// Chromium that stopped answering its CDP endpoint holds every
				// unclosable target and must be replaced, not left to grow until
				// the last omp client in the project exits.
				recheckSharedBrowser(scope);
			} else {
				void forgetSharedTarget(scope, tab.targetId);
			}
		} else if (targetCloseFailed) {
			// Nothing here can retry it; a relay closes a tab of an offline browser once that browser reconnects.
			logger.warn("Could not confirm a browser tab omp opened was closed; it may still be open", {
				name,
				targetId: tab.targetId,
			});
		}
	}
	if (cleanupError) throw cleanupError;
	return wasAlive && tab.ownsPage && !closesPage ? "kept" : "released";
}

export async function releaseAllTabs(opts: ReleaseTabOptions = {}): Promise<number> {
	const names = [...tabs.keys()];
	let count = 0;
	for (const name of names) {
		if (await releaseTab(name, opts)) count++;
	}
	if (opts.kill) await killParkedSpawnedApps();
	return count;
}

export async function dropHeadlessTabs(): Promise<void> {
	const names = [...tabs.values()].filter(tab => tab.kindTag === "headless").map(tab => tab.name);
	for (const name of names) await releaseTab(name);
}

/**
 * Release every tab created by the given owner id. Invoked from
 * `AgentSession.dispose()` so headless/spawned Chromium and workers the
 * session opened do not leak into the long-lived process — the module-global
 * `tabs`/`browsers` maps that back this tool are not otherwise walked by
 * session teardown. (Issue #3963.)
 *
 * Ownership is recorded ONLY on tab creation (`acquireTab` with
 * `ownerSessionId`), never on reuse: a subagent re-driving a tab another
 * session opened will not yank teardown responsibility away from the
 * creator. Tabs opened with no owner (e.g. from an SDK caller that doesn't
 * identify a session) are skipped and must be released explicitly.
 *
 * A `persist` tab omp opened in the user's Chrome through the relay, which
 * outlives omp, is let go instead of closed: the page stays open for the
 * user. Tabs in browsers omp launched stay omp's to close, persist or not.
 */
export async function releaseTabsForOwner(ownerId: string, opts: ReleaseTabOptions = {}): Promise<number> {
	if (!ownerId) return 0;
	const names = [...tabs.values()].filter(tab => tab.ownerSessionId === ownerId).map(tab => tab.name);
	let count = 0;
	for (const name of names) {
		// Read right before `releaseTab` looks the name up, so the choice is made for the tab it releases.
		const tab = tabs.get(name);
		const keepPage = tab?.persist === true && tab.kindTag === "relay";
		if (await releaseTab(name, { ...opts, keepPage })) count++;
	}
	// Apps this owner spawned and left running after their last tab close die with it too (issue #15953).
	if (opts.kill) await killParkedSpawnedApps(ownerId);
	return count;
}

/**
 * Conversation end for `persist` tabs (issue #21359). `/new`, `/delete`, `/resume` of
 * another session and `/clear` leave the conversation that opted a tab out of turn settle
 * and idle close; an omp-launched tab must not then pin its host — and WebKit's renderer
 * and network processes — for the rest of the process. Forks and branches continue the
 * conversation and keep the flag. Clears the flag instead of
 * closing, so the normal idle sweep reaps the tab once it has no run in flight, and a
 * reuse by the same owner can opt back in. A persist page omp opened in the user's
 * Chrome through the relay is the user's: it is left as it is.
 */
export function demotePersistTabsForOwner(ownerId: string): number {
	if (!ownerId) return 0;
	let demoted = 0;
	for (const tab of tabs.values()) {
		if (tab.ownerSessionId !== ownerId || tab.persist !== true) continue;
		if (tab.kindTag !== "headless" && tab.kindTag !== "webkit" && tab.kindTag !== "tern") continue;
		// An adopted Tern block is the user's own PiP: releasing it hands the block back, it is not ours to reap.
		if (tab.backend === "tern" && tab.ternTab.adopted !== undefined) continue;
		tab.persist = false;
		demoted++;
	}
	return demoted;
}

/**
 * Tabs this settle machinery may ever touch: OMP-launched headless puppeteer
 * tabs (`kindTag === "headless"` covers hidden and visible shared-daemon
 * tabs) that are alive and not opted out with `persist`. Connected, relay,
 * and spawned tabs drive the user's own pages/apps, and cmux surfaces are a
 * different backend with no CDP lifecycle — all are never frozen or reaped
 * here. Ownership follows the `releaseTabsForOwner` contract: recorded on
 * creation, never transferred by reuse.
 */
function isSettleManaged(tab: TabSession): boolean {
	return tab.backend === "worker" && tab.kindTag === "headless" && tab.state === "alive" && !tab.persist;
}

/**
 * Tabs idle-close may reap: every settle-managed tab plus Tern tabs (live,
 * visible pages never frozen, but closed when abandoned like headless tabs;
 * an adopted user block is released, not closed) and WebKit tabs (never
 * frozen either: the host protocol has no lifecycle op and the page always
 * sees a visible window, so rAF keeps running while idle — idle-close is
 * their only bound; the host process exits with its last tab), minus
 * `persist` opt-outs.
 */
function isIdleManaged(tab: TabSession): boolean {
	return (
		isSettleManaged(tab) ||
		((tab.backend === "tern" || tab.backend === "webkit") && tab.state === "alive" && !tab.persist)
	);
}

/**
 * Find the live puppeteer target backing a tab. Mirrors the tab worker's
 * attach scan: fast `_targetId` path first, CDP comparison across targets
 * otherwise. Returns undefined when the target is already gone.
 */
async function findTargetForTab(tab: WorkerTabSession): Promise<Target | undefined> {
	for (const target of tab.browser.browser.targets()) {
		if ((await targetIdForTarget(target, { allowEmpty: true }).catch(() => "")) !== tab.targetId) continue;
		return target;
	}
	return undefined;
}

/**
 * Set a tab's web lifecycle state through a supervisor-owned CDP session —
 * no worker-protocol change needed; CDP allows multiple sessions per target.
 * `frozen` pauses rAF/timers (the SwiftShader burn in #8246); `active`
 * resumes. Best-effort in the safe direction: false when the tab is gone or
 * the protocol call fails, leaving `frozen` untouched so the next checkpoint
 * retries and close paths still apply.
 *
 * Race protocol (all flag reads/writes below run atomically between awaits):
 * runs register `pending` before driving the page, so a freeze that starts
 * after a run began stands down at the guard. A freeze already past the
 * guard when a run registers rechecks `pending` after its CDP roundtrip and
 * re-asserts `active` on the same session — a frozen frame already sent
 * cannot be unsent, so the undo guarantees the run never executes on a
 * frozen page. Unfreezing always proceeds: resuming is safe under any
 * pending state.
 */
async function setTabFrozen(tab: TabSession, frozen: boolean): Promise<boolean> {
	if (!isSettleManaged(tab) || tab.backend !== "worker") return false;
	if (tab.frozen === frozen) return false;
	if (frozen && tab.pending.size > 0) return false;
	const target = await findTargetForTab(tab).catch(() => undefined);
	if (!target) return false;
	const session = await target.createCDPSession().catch(() => null);
	if (!session) return false;
	try {
		await session.send("Page.enable").catch(() => undefined);
		await session.send("Page.setWebLifecycleState", { state: frozen ? "frozen" : "active" });
		if (tab.state !== "alive") return false;
		if (frozen) {
			if (tab.frozen) return false;
			if (tab.pending.size > 0 || tab.persist) {
				// A run registered, or the owner opted out with `persist`,
				// while our CDP roundtrip was in flight. Either way the
				// frozen frame may already have landed, so re-assert
				// `active` instead of recording frozen — a persist tab left
				// frozen could never resume (unfreeze is rejected by the
				// same persist eligibility gate).
				if (await sendLifecycleState(session, "active")) return false;
				// One retry for the in-flight run's sake: a brief frozen
				// blip is harmless (rAF just skips frames), but an
				// indefinite freeze stalls it to timeout.
				await Bun.sleep(100);
				if (await sendLifecycleState(session, "active")) return false;
				tab.frozen = true;
				return false;
			}
			tab.frozen = true;
			return true;
		}
		tab.frozen = false;
		return true;
	} catch (error) {
		logger.debug("Browser tab lifecycle transition failed; leaving tab lifecycle state unchanged", {
			name: tab.name,
			frozen,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	} finally {
		await session.detach().catch(() => undefined);
	}
}

/** Best-effort lifecycle write on an owned CDP session; false when the call fails. */
async function sendLifecycleState(session: CDPSession, state: "frozen" | "active"): Promise<boolean> {
	try {
		await session.send("Page.setWebLifecycleState", { state });
		return true;
	} catch {
		return false;
	}
}

/** Test hook for the lifecycle transition without a tabs-map entry. */
export function setTabFrozenForTest(tab: TabSession, frozen: boolean): Promise<boolean> {
	return setTabFrozen(tab, frozen);
}

/**
 * Resume a tab before driving it. Returns false only when the page target
 * exists but refuses the `active` transition even after one retry — the
 * page is most likely still paused, so the caller must not dispatch onto
 * it. A vanished target returns true: the run proceeds and surfaces the
 * real page error immediately instead of hanging to timeout.
 */
async function unfreezeTabSession(tab: TabSession): Promise<boolean> {
	if (!tab.frozen) return true;
	if (tab.backend === "worker") {
		const target = await findTargetForTab(tab).catch(() => undefined);
		// Page target gone: let the run proceed and surface the real page
		// error immediately instead of hanging to timeout.
		if (!target) return true;
		// A crashed renderer answers no lifecycle call. The run goes ahead: its worker refuses it as crashed, and
		// the recycle that follows brings the page back on a new renderer, which is not frozen.
		if (await rendererCrashed(target)) {
			tab.frozen = false;
			return true;
		}
	}
	if (await setTabFrozen(tab, false).catch(() => false)) return true;
	await Bun.sleep(100);
	return await setTabFrozen(tab, false).catch(() => false);
}

/** Whether the target's renderer is dead: Chromium answers `Inspector.enable` itself and reports a crash first. */
async function rendererCrashed(target: Target): Promise<boolean> {
	const session = await target.createCDPSession().catch(() => null);
	if (!session) return false;
	let crashed = false;
	session.once("Inspector.targetCrashed", () => {
		crashed = true;
	});
	try {
		await session.send("Inspector.enable");
		return crashed;
	} catch {
		return false;
	} finally {
		await session.detach().catch(() => undefined);
	}
}

/** Test hook for the pre-run resume without a tabs-map entry. */
export function unfreezeTabSessionForTest(tab: TabSession): Promise<boolean> {
	return unfreezeTabSession(tab);
}

/**
 * Freeze every managed tab owned by `ownerId` (issue #8246). Turn-settle
 * checkpoint: an idle animated page stops burning CPU/GPU while keeping its
 * renderer, worker, and DOM state for millisecond resume on next use. Tabs
 * with in-flight runs are skipped at the guard; a freeze already past the
 * guard when a run registers undoes itself at completion (see
 * `setTabFrozen`), so neither path can stall a run mid-execution.
 */
export async function freezeTabsForOwner(ownerId: string): Promise<number> {
	if (!ownerId) return 0;
	let count = 0;
	for (const tab of tabs.values()) {
		if (tab.ownerSessionId !== ownerId) continue;
		if (await setTabFrozen(tab, true).catch(() => false)) count++;
	}
	return count;
}
/**
 * Idle-close eligibility: owned, settle-managed, no in-flight run, and idle
 * past the deadline. An executing tab is not idle even when its run outlasts
 * the timeout. Exported so the never-touch contract is unit-testable;
 * `releaseIdleTabsForOwner` walks the map with exactly this predicate.
 */
export function isIdleCloseCandidate(tab: TabSession, ownerId: string, nowMs: number, idleMs: number): boolean {
	return (
		tab.ownerSessionId === ownerId &&
		isIdleManaged(tab) &&
		tab.pending.size === 0 &&
		nowMs - tab.lastActivityAt >= idleMs
	);
}
/**
 * Close managed tabs owned by `ownerId` idle longer than `idleMs` — the
 * memory backstop under settle-freeze (frozen tabs still hold their renderer
 * and worker). Never throws: a wedged tab counts as unclosed and the sweep
 * continues, returning the partial count — reapers must not fail callers.
 */
export async function releaseIdleTabsForOwner(
	ownerId: string,
	opts: { idleMs: number } & ReleaseTabOptions = { idleMs: 0 },
): Promise<number> {
	if (!ownerId) return 0;
	const now = Date.now();
	const names = [...tabs.values()]
		.filter(tab => isIdleCloseCandidate(tab, ownerId, now, opts.idleMs))
		.map(tab => tab.name);
	let count = 0;
	// Program-order token: a cancel landing after this increment suppresses
	// the re-arm below, so disabling mid-sweep cannot resurrect the deadline.
	const sweepSeq = ++idleCloseSeq;
	try {
		for (const name of names) {
			// Revalidate immediately before closing: an earlier close in this
			// loop awaits worker cleanup, during which a later candidate may
			// have been reused or started a run.
			const current = tabs.get(name);
			if (!current || !isIdleCloseCandidate(current, ownerId, Date.now(), opts.idleMs)) continue;
			try {
				if (await releaseTab(name, opts)) count++;
			} catch (error) {
				// One tab's wedged cleanup must not abandon the remaining
				// candidates; the tab is already removed from the map, so
				// the next sweep (or close path) retries it.
				logger.debug("Failed to close idle browser tab; continuing sweep", {
					name,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	} finally {
		// Leave the next deadline armed even when a close threw — unless
		// cancelled mid-sweep. Sweeps only fire on turns, opens, and timer
		// callbacks, so without re-arming the survivors would never close.
		if ((idleCloseCancelSeq.get(ownerId) ?? 0) <= sweepSeq) {
			armIdleCloseForOwner(ownerId, opts.idleMs);
		}
	}
	return count;
}

/** Per-owner one-shot timers arming the idle-close backstop. Always unref'd. */
const idleCloseTimers = new Map<string, NodeJS.Timeout>();

/**
 * Monotonic clock ordering sweeps against cancels: each sweep entry and
 * each cancel takes the next value, so a sweep can tell whether a cancel
 * landed mid-flight.
 */
let idleCloseSeq = 0;
/** Last cancel sequence per owner; sweeps re-arm only when uncancelled. */
const idleCloseCancelSeq = new Map<string, number>();

/** Recheck cadence when a firing sweep skips due-but-busy tabs. Overridable in tests. */
const IDLE_DUE_RETRY_MS = 30_000;

/**
 * Milliseconds until the owner's next managed tab goes idle, `0` when one
 * already is, or undefined when no managed tab is tracked. The sweep
 * checkpoints (turn settle, open) handle the due case synchronously; the
 * timer covers abandonment with no further activity.
 */
export function earliestIdleCloseInMs(ownerId: string, idleMs: number, nowMs: number = Date.now()): number | undefined {
	if (!ownerId || !(idleMs > 0)) return undefined;
	let earliest: number | undefined;
	for (const tab of tabs.values()) {
		if (tab.ownerSessionId !== ownerId || !isIdleManaged(tab)) continue;
		const remaining = idleMs - (nowMs - tab.lastActivityAt);
		if (remaining <= 0) return 0;
		earliest = earliest === undefined ? remaining : Math.min(earliest, remaining);
	}
	return earliest;
}

/** Drop a pending idle-close deadline and invalidate a sweep in flight. */
export function cancelIdleCloseForOwner(ownerId: string): void {
	if (!ownerId) return;
	clearIdleCloseTimer(ownerId);
	idleCloseCancelSeq.set(ownerId, ++idleCloseSeq);
}

/** Test probe: whether the owner currently has an armed deadline. */
export function hasIdleCloseTimerForTest(ownerId: string): boolean {
	return idleCloseTimers.has(ownerId);
}

function clearIdleCloseTimer(ownerId: string): void {
	const existing = idleCloseTimers.get(ownerId);
	if (existing === undefined) return;
	idleCloseTimers.delete(ownerId);
	clearTimeout(existing);
}

/**
 * (Re)arm the owner-scoped one-shot that closes idle tabs when the timeout
 * elapses without further activity. Without this, a tab used in the final
 * turn before an idle session would sit until the next turn, open, or
 * dispose despite the advertised timeout. The timer is unref'd so it never
 * holds the process open (print/RPC exits are unaffected), firing
 * re-enters through `releaseIdleTabsForOwner` — which re-arms while
 * survivors remain — and disposal needs no cleanup since a fired sweep
 * over released tabs is a no-op. Due-but-busy survivors re-arm on a short
 * retry cadence instead of losing their deadline until the next sweep.
 * @param retryMs recheck cadence for due-but-busy survivors; keep well above zero.
 */
export function armIdleCloseForOwner(ownerId: string, idleMs: number, retryMs: number = IDLE_DUE_RETRY_MS): void {
	clearIdleCloseTimer(ownerId);
	const delay = earliestIdleCloseInMs(ownerId, idleMs);
	if (delay === undefined) return;
	const wait = delay <= 0 ? retryMs : Math.min(delay, 2_147_483_647);
	const timer = setTimeout(() => {
		idleCloseTimers.delete(ownerId);
		void releaseIdleTabsForOwner(ownerId, { idleMs })
			.then(() => armIdleCloseForOwner(ownerId, idleMs, retryMs))
			.catch(() => undefined);
	}, wait);
	timer.unref();
	idleCloseTimers.set(ownerId, timer);
}

/** Test-only accessor for the module-global tabs map. */
export function getTabsMapForTest(): Map<string, TabSession> {
	return tabs;
}

function isLastSurfaceCloseError(err: unknown): boolean {
	const message = err instanceof Error ? err.message : String(err);
	return /last/i.test(message);
}

export function sameAllowedDomains(left: readonly string[], right: readonly string[] | undefined): boolean {
	if (!right || left.length !== right.length) return false;
	return left.every((domain, index) => domain === right[index]);
}

/** At most hourly, sweep the upload staging folders of closed tabs (see `sweepUploadStaging`). */
function sweepClosedTabUploads(): void {
	const now = Date.now();
	if (now - lastUploadSweep < UPLOAD_SWEEP_INTERVAL_MS) return;
	lastUploadSweep = now;
	const live = new Set<string>();
	for (const tab of tabs.values()) if (tab.backend === "worker") live.add(tab.uploadDir);
	void sweepUploadStaging(live, now).catch(() => undefined);
}

/**
 * The tab list that says whether a call's tab is the one in front of its window, for a browser that draws its windows
 * on the user's screen; undefined names no native window. omp's own Chromium (the managed launch, or a Chromium browser
 * omp spawned) ranks its `/json/list` by when each tab was last shown; the loopback relay's marks the extension's active
 * tab of each window. A headless browser keeps that through a tab's recycle. A connected endpoint may be remote,
 * headless or a build whose list was never measured, and a spawned app's windows are not browser tabs.
 */
export function frontTabSource(kind: PuppeteerBrowserKind): FrontTabSource | undefined {
	switch (kind.kind) {
		case "headless":
			return kind.headless ? undefined : "chrome";
		case "spawned":
			return isChromiumBrowserExecutable(kind.path) ? "chrome" : undefined;
		case "relay":
			return isLoopbackRelayUrl(kind.cdpUrl) ? "relay" : undefined;
		case "connected":
			return undefined;
	}
}
async function buildInitPayload(browser: PuppeteerBrowserHandle, opts: AcquireTabOptions): Promise<WorkerInitPayload> {
	const safeDir = getPuppeteerDir();
	const uploadDir = newUploadStagingDir();
	const browserWSEndpoint = browser.wsEndpoint;
	if (browser.kind.kind === "headless") {
		return {
			mode: "headless",
			browserWSEndpoint,
			safeDir,
			uploadDir,
			// Visible launches still need an OMP-owned page, stealth setup, and
			// independent lifecycle; only their fixed device emulation is disabled.
			emulateViewport: browser.kind.headless,
			frontTab: frontTabSource(browser.kind),
			browserPid: browser.pid,
			viewport: opts.viewport,
			dialogs: opts.dialogs,
			allowedDomains: opts.allowedDomains,
			initScripts: opts.initScripts,
			downloadsPath: opts.downloadsPath,
			userAgent: opts.userAgent,
			insecure: opts.insecure,
		};
	}

	const userDriven = browser.kind.kind === "connected" || browser.kind.kind === "relay";
	let page: AttachPage;
	if (browser.kind.kind === "relay" && !opts.target) {
		// A relay open without a target gets its own background tab, leaving the user's
		// selected tab alone, in the browser of the tab omp used last on this relay.
		page = { kind: "create", nearTargetId: lastUsedTargetOn(browser) };
	} else if (
		!opts.target &&
		(browser.kind.kind === "connected" ||
			(browser.kind.kind === "spawned" && isChromiumBrowserExecutable(browser.kind.path)))
	) {
		// A CDP endpoint is often the user's own browser, and a dedicated Chrome profile can start with no pages:
		// a new name opens its own page there and never navigates one it found (or one another name drives).
		// Only `target` borrows an existing page.
		page = { kind: "create" };
	} else {
		// A spawned app (Electron) without a target adopts its first window; an explicit target is borrowed.
		const picked = await pickElectronTarget(browser.browser, {
			matcher: opts.target,
			relayJson: browser.kind.kind === "relay" ? browser.kind.cdpUrl : undefined,
			signal: opts.signal,
		});
		const targetId = await targetIdForPage(picked);
		// A `target` naming a page another tab drives shares it on purpose; an app window picked for a name
		// that asked for none would silently alias the other tab.
		if (!opts.target) assertTargetUnbound(browser, targetId);
		page = { kind: "borrowed", targetId };
	}
	return {
		mode: "attach",
		browserWSEndpoint: adoptEndpoint(
			browserWSEndpoint,
			browser,
			page.kind === "create" ? undefined : page.targetId,
			opts.preserveForeignFrames,
		),
		safeDir,
		uploadDir,
		page,
		viewport: opts.viewport,
		dialogs: opts.dialogs,
		allowedDomains: opts.allowedDomains,
		initScripts: opts.initScripts,
		downloadsPath: opts.downloadsPath,
		userAgent: opts.userAgent,
		insecure: opts.insecure,
		preserveForeignFrames: opts.preserveForeignFrames,
		userDriven,
		relay: browser.kind.kind === "relay",
		frontTab: frontTabSource(browser.kind),
		browserPid: browser.pid,
	};
}

/**
 * `endpoint` of `browser` for a worker adopting `targetId`. Through the omp relay the worker claims the tab as it
 * connects, before puppeteer sends the tab anything: only in a tab omp drives does the relay's extension empty
 * another extension's frame (a password manager's inline menu) that makes Chrome refuse the debugger.
 */
function adoptEndpoint(
	endpoint: string,
	browser: PuppeteerBrowserHandle,
	targetId?: string,
	preserveForeignFrames?: boolean,
): string {
	if (browser.kind.kind !== "relay") return endpoint;
	return relayWorkerEndpoint(endpoint, targetId, preserveForeignFrames);
}

/**
 * Two names bound to one page alias: navigating either moves the other. A page picked for a name that named no
 * `target`, which another live tab already drives, fails, naming that tab.
 */
function assertTargetUnbound(browser: PuppeteerBrowserHandle, targetId: string): void {
	for (const tab of tabs.values()) {
		if (tab.backend !== "worker" || tab.browser !== browser || tab.state !== "alive" || tab.targetId !== targetId)
			continue;
		throw new ToolError(
			`Tab ${JSON.stringify(tab.name)} already drives that page (${targetId}). Reuse that name, pass target to share or pick a page (browser.targets() lists them), or close ${JSON.stringify(tab.name)} first.`,
		);
	}
}

/** The tab most recently used on `browser`, for a new relay tab to open beside. */
function lastUsedTargetOn(browser: PuppeteerBrowserHandle): string | undefined {
	let last: WorkerTabSession | undefined;
	for (const tab of tabs.values()) {
		if (tab.backend !== "worker" || tab.browser !== browser || tab.state !== "alive") continue;
		if (!last || tab.lastActivityAt > last.lastActivityAt) last = tab;
	}
	return last?.targetId;
}

function handleTabMessage(tab: WorkerTabSession, msg: WorkerOutbound): void {
	if (msg.type === "result") {
		noteHiddenFrames(tab, msg.hiddenFrames);
		const pending = tab.pending.get(msg.id);
		if (!pending) return;
		// The run's own `finally` drops the entry: a recovery after its result still holds the tab busy.
		if (msg.ok) {
			pending.resolve(msg.payload);
			return;
		}
		pending.recoverTab = msg.error.recoverTab;
		pending.reject(errorFromPayload(msg.error));
		return;
	}
	if (msg.type === "ready") {
		tab.info = msg.info;
		return;
	}
	if (msg.type === "tool-call") {
		void dispatchToolCall(tab, msg);
		return;
	}
	if (msg.type === "notice") {
		tab.pending.get(msg.id)?.onNotice?.(msg.text);
		return;
	}
	if (msg.type === "native-window") {
		tab.nativeWindow = msg.window;
		return;
	}
	if (msg.type === "log") logWorkerMessage(msg);
}

async function dispatchToolCall(
	tab: WorkerTabSession,
	msg: Extract<WorkerOutbound, { type: "tool-call" }>,
): Promise<void> {
	const pending = tab.pending.get(msg.runId);
	if (!pending?.session.cwd) {
		safeSend(tab, {
			type: "tool-reply",
			id: msg.id,
			reply: {
				ok: false,
				error: { name: "ToolError", message: "No active run for tool call", isToolError: true, isAbort: false },
			},
		});
		return;
	}
	const ctrl = new AbortController();
	pending.toolCalls.set(msg.id, ctrl);
	const onParentAbort = (): void => ctrl.abort(pending.signal?.reason);
	if (pending.signal?.aborted) onParentAbort();
	else pending.signal?.addEventListener("abort", onParentAbort, { once: true });
	try {
		// Browser navigation and reads do not need the eval tool bridge.
		const { callSessionTool } = await import("../../eval/js/tool-bridge");
		const value = await callSessionTool(msg.name, msg.args, {
			session: pending.session,
			signal: ctrl.signal,
			emitStatus: () => {
				// Status events from tool calls aren't piped back to user code yet; the worker
				// already pushes its own helper status via the display channel.
			},
		});
		safeSend(tab, { type: "tool-reply", id: msg.id, reply: { ok: true, value } });
	} catch (error) {
		safeSend(tab, { type: "tool-reply", id: msg.id, reply: { ok: false, error: toWorkerErrorPayload(error) } });
	} finally {
		pending.toolCalls.delete(msg.id);
		pending.signal?.removeEventListener("abort", onParentAbort);
	}
}

/** A navigation a call on a held-out relay tab asks for, which Chrome's tab API can make without the debugger. */
interface HeldOutNavigation {
	action: TabNavigation;
	url?: string;
	/** How the call read, for the notice. */
	call: string;
}

/**
 * The navigation the call `opts` makes when it is a single `tab.goto(url)`, `tab.back()`, `tab.forward()` or
 * `tab.reload()` on relay tab `name` while Chrome keeps omp out of it, with no re-adoption already under way.
 */
function heldOutNavigation(name: string, opts: RunTabOptions): HeldOutNavigation | undefined {
	const tab = tabs.get(name);
	if (tab?.backend !== "worker" || !tab.heldOut || tab.workerRecovery || opts.callChain?.length !== 1)
		return undefined;
	const [step] = opts.callChain;
	switch (step.method) {
		case "goto": {
			const url = step.args[0];
			return typeof url === "string" ? { action: "goto", url, call: `tab.goto(${JSON.stringify(url)})` } : undefined;
		}
		case "back":
		case "forward":
		case "reload":
			return { action: step.method, call: `tab.${step.method}()` };
		default:
			return undefined;
	}
}

/**
 * Move held-out relay tab `tab` with Chrome's tab API (the relay's `OMP.navigateTab`), within `timeoutMs`; resolves
 * once the tab finished loading there, or the budget ran out.
 */
async function navigateHeldOutTab(
	tab: WorkerTabSession,
	navigation: HeldOutNavigation,
	timeoutMs: number,
): Promise<void> {
	try {
		await browserConnection(tab.browser.browser).send("OMP.navigateTab", {
			targetId: tab.targetId,
			action: navigation.action,
			...(navigation.url === undefined ? {} : { url: navigation.url }),
			timeoutMs,
		});
	} catch (error) {
		throw new ToolError(
			`${navigation.call} could not move the tab with Chrome's tab API: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/**
 * Re-adopt a tab Chrome kept omp out of, published as the tab's `workerRecovery` so the call that started it and any
 * beside it wait for it; `navigation` first moves the tab with Chrome's tab API. A refusal again rejects them with
 * {@link TabHeldOutError}, the tab still kept; a re-adoption that works is reported by the next result.
 */
function readoptHeldOutTab(name: string, timeoutMs: number, navigation?: HeldOutNavigation): void {
	const tab = tabs.get(name);
	if (tab?.backend !== "worker" || !tab.heldOut || tab.workerRecovery) return;
	const heldOut = tab.heldOut;
	// The navigation takes at most half the call's budget: the re-adoption and the call's answer need the rest.
	const navigationMs = Math.max(1_000, Math.floor(timeoutMs / 2));
	const startedAt = performance.now();
	const readoption: Promise<boolean> = (
		navigation ? navigateHeldOutTab(tab, navigation, navigationMs) : Promise.resolve()
	)
		.then(() =>
			recoverWorkerTab(
				tab,
				tab.name,
				Math.max(1, Math.floor(timeoutMs - (performance.now() - startedAt))),
				"Browser tab worker lost; tab killed",
				{
					// The page is as the user left it; stopping its loading would cancel a navigation they started.
					recover: false,
					failedReason: "omp could not reattach to the tab after Chrome had refused it, so the tab was released",
				},
			),
		)
		.then(reattached => {
			if (reattached) {
				const shown = heldOut.kind === "frame" ? undefined : describeWithheldPage(heldOut);
				tab.workerExitNotice = navigation
					? `Chrome had kept omp out of this tab since an earlier call (${shown ? `it showed ${shown}` : DEBUGGER_DETACH_REFUSAL}); omp made ${navigation.call} with Chrome's tab API, which needs no debugger, and reattached to the tab on a new worker once it had loaded. ${WORKER_RESETS}.`
					: `Chrome had kept omp out of this tab since an earlier call (${shown ? `the tab showed ${shown}; omp reattached when it left` : DEBUGGER_DETACH_REFUSAL}); omp reattached to it on a new worker before this call, without reloading it. ${WORKER_RESETS}.`;
			}
			return reattached;
		})
		.catch(heldOutWith(`Chrome still keeps omp out of tab ${JSON.stringify(tab.name)}`))
		.finally(() => {
			if (tab.workerRecovery === readoption) tab.workerRecovery = undefined;
		});
	tab.workerRecovery = readoption;
}

/**
 * The wait, within `opts`' timeout and abort signal, for the reattach of the tab `name` whose worker exited on its
 * own; it resolves to the tab waited on. `undefined` when none is being reattached, so a caller with nothing to wait
 * for goes on in the same tick.
 */
function awaitWorkerRecovery(
	name: string,
	opts: { timeoutMs: number; signal?: AbortSignal },
	abortMessage?: string,
): Promise<WorkerTabSession> | undefined {
	const recovering = tabs.get(name);
	if (recovering?.backend !== "worker" || !recovering.workerRecovery) return undefined;
	recovering.lastActivityAt = Date.now();
	return raceWithTimeout(
		untilAborted(opts.signal, recovering.workerRecovery),
		opts.timeoutMs,
		`Tab ${JSON.stringify(name)}'s worker was still being reattached after ${opts.timeoutMs}ms`,
	).then(
		() => recovering,
		error => {
			if (opts.signal?.aborted) throw new ToolAbortError(abortMessage);
			throw error;
		},
	);
}

function safeSend(tab: WorkerTabSession, msg: WorkerInbound): void {
	if (tab.state !== "alive") return;
	try {
		tab.worker.send(msg);
	} catch (err) {
		logger.debug("tab worker send failed", { error: err instanceof Error ? err.message : String(err) });
	}
}

/**
 * Route a tab worker's messages to the supervisor and recover from its exit on its own (uncaught error,
 * a rejection no run owns, `process.exit`). The runs in flight fail at once with the cause, and a new
 * worker adopts the same page so the next call continues on it; the tab is closed when that fails or
 * when the new worker exits too within {@link WORKER_EXIT_RETRY_WINDOW_MS}.
 */
function attachTabWorker(tab: WorkerTabSession, worker: WorkerHandle): void {
	worker.onMessage(msg => {
		if (msg.type !== "page-closed") {
			handleTabMessage(tab, msg);
			return;
		}
		// The target list `listTabs` checks never shows a connection-scoped page, so its worker reports the close.
		if (tabs.get(tab.name) !== tab || tab.worker !== worker || tab.state !== "alive" || releaseInflight.has(tab))
			return;
		if (!tab.connectionScoped) return;
		void forceKillTab(tab.name, `Tab ${JSON.stringify(tab.name)}'s page closed outside omp`).catch(() => undefined);
	});
	let lastError: Error | undefined;
	worker.onError(error => {
		// A message that failed to deserialize leaves the worker running, so it is no exit's cause.
		if (!(error instanceof WorkerMessageError)) lastError = error;
	});
	worker.onExit(exitCode => {
		(worker as ExitTrackedWorker)[kWorkerExited] = true;
		// A release or recycle owns a worker it replaced or is tearing down.
		if (tabs.get(tab.name) !== tab || tab.worker !== worker || tab.state !== "alive" || releaseInflight.has(tab))
			return;
		// Bun's ErrorEvent message embeds a source excerpt; keep only its `error: …` line.
		const cause = lastError && (/^error: (.+)$/m.exec(lastError.message)?.[1] ?? lastError.message.split("\n", 1)[0]);
		const exited = `Browser tab worker exited unexpectedly (exit code ${exitCode}${cause ? `, ${cause}` : ""})`;
		logger.warn("Browser tab worker exited unexpectedly", { name: tab.name, exitCode, error: lastError?.message });
		const now = Date.now();
		const looping = tab.workerExitedAt !== undefined && now - tab.workerExitedAt < WORKER_EXIT_RETRY_WINDOW_MS;
		tab.workerExitedAt = now;
		const logCleanupFailure = (cleanupError: unknown): false => {
			logger.warn("Failed to recover browser tab after its worker exited", {
				name: tab.name,
				error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
			});
			return false;
		};
		const reason = looping
			? `${exited} again right after being replaced; tab closed`
			: tab.connectionScoped
				? `${exited}; the tab's page closed with it, so omp is opening a new page for the tab on a new worker. ${WORKER_RESETS}.`
				: `${exited}; the tab is being reattached to a new worker on the same page. ${WORKER_RESETS}.`;
		const error = postmortem.markExpectedCleanupError(new ToolError(reason));
		// Host tool calls the dead run started would otherwise keep running, and reply to a replacement worker.
		const idle = tab.pending.size === 0;
		for (const pending of tab.pending.values()) {
			for (const ctrl of pending.toolCalls.values()) ctrl.abort(error);
			pending.reject(error);
		}
		if (looping) {
			forceKillTab(tab.name, reason).catch(logCleanupFailure);
			return;
		}
		const recovery = recoverWorkerTab(tab, tab.name, WORKER_EXIT_REATTACH_TIMEOUT_MS, `${exited}; tab closed`, {
			// Keep the page as the worker left it: stopping its loading would cancel a navigation the agent started.
			recover: false,
			failedReason: `${exited}; it could not be reattached to a new worker, so the tab was closed`,
		})
			.then(reattached => {
				// No run was in flight to report the reset, so the next call on the tab does.
				if (reattached && idle) {
					tab.workerExitNotice = tab.connectionScoped
						? `${exited} since the last call. ${recreatedPageNote(tab)} ${WORKER_RESETS}.`
						: `${exited} since the last call; omp reattached the tab to a new worker on the same page, without reloading it. ${WORKER_RESETS}.`;
				}
				return reattached;
			})
			.catch(logCleanupFailure)
			.finally(() => {
				if (tab.workerRecovery === recovery) tab.workerRecovery = undefined;
			});
		tab.workerRecovery = recovery;
	});
}

/** Resolves `false` when the tab was closed while its new worker started; the new worker is then discarded. */
async function recycleTimedOutWorkerTab(
	tab: WorkerTabSession,
	timeoutMs: number,
	opts: { recover?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
	// Same deadline carry-over as acquireTabImpl: the inline-fallback retry
	// must not restart the recycle's init budget.
	const startedAt = performance.now();
	const oldWorker = tab.worker;
	await oldWorker.terminate().catch(() => undefined);
	const browserWSEndpoint = tab.browser.wsEndpoint;
	// A connection-scoped page closed with the old worker's connection, and no other connection can adopt it: the
	// new worker opens a new page and loads the old one's URL, within half the budget so its report still lands.
	const lastUrl = tab.info.url;
	if (tab.connectionScoped) tab.recreatedFrom = lastUrl;
	const reload =
		lastUrl && lastUrl !== "about:blank" ? { url: lastUrl, timeoutMs: Math.floor(timeoutMs / 2) } : undefined;
	const payload: WorkerInitPayload = {
		mode: "attach",
		browserWSEndpoint: tab.connectionScoped
			? browserWSEndpoint
			: adoptEndpoint(browserWSEndpoint, tab.browser, tab.targetId, tab.preserveForeignFrames),
		safeDir: getPuppeteerDir(),
		uploadDir: tab.uploadDir,
		page: tab.connectionScoped
			? { kind: "create", reload }
			: { kind: tab.ownsPage ? "owned" : "borrowed", targetId: tab.targetId },
		dialogs: tab.dialogPolicy,
		allowedDomains: tab.allowedDomains,
		// The override's CDP session died with the old worker.
		insecure: tab.insecure,
		// A re-created page gets the open's size, document-start scripts, downloads folder and user agent back.
		...(tab.connectionScoped ? tab.openOptions : undefined),
		// Unblock a wedged page (open JS dialog, hung navigation) before adopting it —
		// otherwise init stalls, times out, and the tab gets force-killed.
		recover: opts.recover ?? true,
		preserveForeignFrames: tab.preserveForeignFrames,
		userDriven: tab.kindTag === "connected" || tab.kindTag === "relay",
		relay: tab.kindTag === "relay",
		frontTab: frontTabSource(tab.browser.kind),
		openedInFront: tab.kindTag === "headless",
		browserPid: tab.browser.pid,
	};
	// A release can land while the new worker starts: it tore down the worker it saw, so a
	// replacement published after it would drive a closed tab.
	const publish = async (replacement: WorkerHandle, info: ReadyInfo): Promise<boolean> => {
		if (tab.state === "dead" || tabs.get(tab.name) !== tab) {
			await replacement.terminate().catch(() => undefined);
			return false;
		}
		tab.worker = replacement;
		tab.info = info;
		// A re-created connection-scoped page is a new target.
		tab.targetId = info.targetId;
		noteHiddenFrames(tab, info.hiddenFrames);
		tab.state = "alive";
		attachTabWorker(tab, replacement);
		return true;
	};
	let worker = await spawnTabWorker();
	try {
		return await publish(worker, await initializeTabWorker(worker, payload, timeoutMs, startedAt, opts.signal));
	} catch (error) {
		await worker.terminate().catch(() => undefined);
		if (opts.signal?.aborted) throw error;
		// The page crashed again as this attach brought it back; a second attach would only revive it once more.
		if (error instanceof RendererCrashedError) throw error;
		// The recycle's budget is exhausted: the run caller already timed out, so a
		// retried init can't beat its deadline — fail fast and let the caller
		// force-kill the tab instead of spending the phase floors' excess.
		if (initBudgetExhausted(timeoutMs, startedAt)) {
			throw error;
		}
		worker = await spawnInlineWorker();
		try {
			return await publish(worker, await initializeTabWorker(worker, payload, timeoutMs, startedAt, opts.signal));
		} catch (inlineError) {
			await worker.terminate().catch(() => undefined);
			const finalError = new ToolError(
				`Failed to recycle timed-out browser tab worker (inline fallback also failed): ${inlineError instanceof Error ? inlineError.message : String(inlineError)}`,
			);
			Object.defineProperty(finalError, "cause", { value: error, configurable: true });
			throw finalError;
		}
	}
}

async function forceKillTab(name: string, reason: string): Promise<void> {
	const tab = tabs.get(name);
	if (!tab) return;
	// A release already owns this tab's teardown. Joining it keeps one worker
	// termination, one browser-hold release, and one ownership decision — the
	// racing pair otherwise released the shared browser's hold twice and let the
	// second path forget a target this one is retaining.
	const ongoing = releaseInflight.get(tab);
	if (ongoing) {
		await ongoing.promise.catch(() => undefined);
		return;
	}
	killedTabs.set(name, reason);
	tab.state = "dead";
	const error = postmortem.markExpectedCleanupError(new ToolError(reason));
	for (const pending of tab.pending.values()) pending.reject(error);
	tab.pending.clear();
	// Published before the first await so a release landing during the close
	// below joins instead of tearing the same tab down a second time. The
	// published result is the release contract — the tab is gone either way; a
	// target that could not be closed stays in the ownership registry instead.
	const teardown = tab.backend === "worker" ? forceKillTabTeardown(tab) : forceKillSurfaceTab(tab, name);
	const entry = { promise: teardown.then((): "released" => "released"), opts: { kill: false } };
	releaseInflight.set(tab, entry);
	try {
		await entry.promise;
	} finally {
		if (releaseInflight.get(tab) === entry) releaseInflight.delete(tab);
	}
}

/** Teardown half of {@link forceKillTab} for a cmux or Tern surface or a WebKit block, published through the release single-flight. */
async function forceKillSurfaceTab(
	tab: CmuxTabSession | TernTabSession | WebKitTabSession,
	name: string,
): Promise<void> {
	if (tab.backend === "tern" || tab.backend === "webkit")
		await tab.ternTab.close({ timeoutMs: DEFAULT_TAB_CLOSE_TIMEOUT_MS }).catch(() => undefined);
	await releaseBrowser(tab.browser, { kill: false });
	tabs.delete(name);
}

/**
 * Teardown half of {@link forceKillTab} for a worker tab, published through the
 * release single-flight. Same rule as `releaseTabInner`: a target whose close is
 * unconfirmed (fast failure, or a close that outran its budget) keeps its
 * ownership record and re-checks the shared browser, so a wedged Chromium cannot
 * hold the page past every later reap. The close is bounded exactly as
 * `releaseTabInner` bounds it — a release joining this teardown must not inherit
 * an unbounded CDP wait (Puppeteer's protocol timeout is 60 s). Teardown must
 * still finish: the tab is already dead to its callers.
 */
async function forceKillTabTeardown(tab: WorkerTabSession): Promise<void> {
	await tab.worker.terminate().catch(() => undefined);
	if (tab.ownsPage) await removeUploadStaging(tab.uploadDir);
	let targetClosed = true;
	// A connection-scoped page closed with the worker's connection, and no other connection can see it.
	if (tab.ownsPage && !tab.connectionScoped) {
		targetClosed = await waitForTabCleanup(
			tab,
			DEFAULT_TAB_CLOSE_TIMEOUT_MS,
			`orphan CDP target ${JSON.stringify(tab.targetId)} (Page.close)`,
			closeOrphanTarget(tab, DEFAULT_TAB_CLOSE_TIMEOUT_MS),
		).catch(() => false);
	}
	await releaseBrowser(tab.browser, { kill: false });
	tabs.delete(tab.name);
	const scope = sharedTargetScopeOf(tab.browser);
	if (scope) {
		if (targetClosed) void forgetSharedTarget(scope, tab.targetId);
		else recheckSharedBrowser(scope);
	}
}

/**
 * Whether `browser`'s supervisor connection lists `targetId`, a page a tab worker created on its own connection.
 * Chromium shares targets across CDP connections; engines such as Lightpanda list only the pages a connection created.
 * `undefined` when the endpoint did not answer.
 */
async function listedOnSupervisorConnection(
	browser: PuppeteerBrowserHandle,
	targetId: string,
): Promise<boolean | undefined> {
	try {
		const { targetInfos } = await browserConnection(browser.browser).send("Target.getTargets");
		return targetInfos.some(info => info.targetId === targetId);
	} catch (error) {
		logger.debug("Could not list a CDP endpoint's targets; treating its pages as shared across connections", {
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

/**
 * Best-effort close of a specific page target in the browser. Close through
 * the root CDP connection rather than `page.close()`: a page whose navigation
 * wedged during initialization can make Puppeteer's page close wait for the
 * protocol timeout, retaining the cleanup hold for tens of seconds.
 */
async function closeTargetById(
	browser: PuppeteerBrowserHandle,
	targetId: string,
	confirmTimeoutMs?: number,
): Promise<boolean> {
	if (browser.kind.kind === "relay") return await closeRelayTarget(browserConnection(browser.browser), targetId);
	return await closeCdpTarget(browser.browser, targetId, confirmTimeoutMs);
}

/**
 * Re-check the shared browser after a close it could not confirm, and forget
 * only what the outcome proves. A browser that answers is left alone: the
 * retained record is not retried by this process (`collectOrphanTargets` skips
 * a live pid) but is reaped after it exits, which is the same guarantee the
 * registry gave before. When — and only when — the broker confirms the daemon
 * ended (`stopSharedBrowserIfUnreachable` resolves true on a terminal stop
 * snapshot), every target this process still claims in it went with the
 * browser, so those records go too instead of being rewritten on every later
 * flush. An unconfirmed stop forgets nothing.
 */
function recheckSharedBrowser(scope: SharedTargetScope): void {
	void stopSharedBrowserIfUnreachable(scope).then(stopped => {
		if (stopped) void forgetSharedTargets(scope);
	});
}

/**
 * Best-effort cleanup for a forced-kill path: close the page the tab's worker
 * reported as created. A run caller is never a browser ref holder, so the
 * browser is still in the registry; the tab's browser is the only place that
 * page can be, so no targetId guesswork across multiple sessions.
 *
 * `budgetMs` is the caller's bound on the whole close. The `targetDestroyed`
 * wait gets half of it, leaving the rest for the `Target.getTargets` fallback.
 */
async function closeOrphanTarget(tab: WorkerTabSession, budgetMs: number): Promise<boolean> {
	return await closeTargetById(tab.browser, tab.targetId, budgetMs / 2);
}

/**
 * Close the page a worker created (page-created) before dying during init.
 * Fire-and-forget: the caller has already timed out, so cleanup must not delay
 * error propagation. A killed worker can't clean up after itself; a shared
 * browser's other targets must never be touched.
 */
function closeAbandonedWorkerPage(browser: PuppeteerBrowserHandle, worker: WorkerHandle): void {
	const targetId = workerPageTargets.get(worker);
	workerPageTargets.delete(worker);
	if (!targetId) return;
	// The close outlives its caller, and every caller here may go on to release
	// the last browser reference — `closeTargetById` yields before it looks the
	// target up, so a disconnect in that gap turns the lookup into a caught
	// failure and leaves the page on the instance for good. Hold the browser
	// across the close instead of blocking on it: the hold defers the release
	// (and the dispose behind it) rather than cancelling one, so the refCount
	// ends where it would have, one turn later.
	holdBrowser(browser);
	void closeTargetById(browser, targetId)
		.catch(() => undefined)
		.finally(() => void releaseBrowser(browser, { kill: false }).catch(() => undefined));
}

async function waitForClosed(tab: WorkerTabSession): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const unsubscribe = tab.worker.onMessage(msg => {
		if (msg.type === "closed") resolve();
	});
	try {
		await raceWithTimeout(promise, GRACE_MS, "Timed out closing browser tab worker");
	} finally {
		unsubscribe();
	}
}

/** How long a reuse waits for the worker to say where its page is now before reporting what it last knew. */
const INFO_REFRESH_TIMEOUT_MS = 2_000;

/**
 * Bring `tab.info` to where the page is now: the page may have redirected or been navigated in the user's browser
 * since its worker last reported (at adoption). A worker that cannot say in time leaves the info as it was.
 */
async function refreshWorkerInfo(tab: WorkerTabSession): Promise<void> {
	if (tab.state !== "alive") return;
	const id = Snowflake.next();
	const { promise, resolve } = Promise.withResolvers<ReadyInfo | null>();
	const worker = tab.worker;
	const unsubscribe = worker.onMessage(msg => {
		if (msg.type === "info" && msg.id === id) resolve(msg.info);
	});
	try {
		safeSend(tab, { type: "info", id });
		const info = await raceWithTimeout(promise, INFO_REFRESH_TIMEOUT_MS, "Timed out reading the tab's page").catch(
			() => null,
		);
		// A recycle meanwhile published a newer worker, whose ready info is current.
		if (info && tab.worker === worker && tab.state === "alive") tab.info = info;
	} finally {
		unsubscribe();
	}
}

/** What rescales an image on its way to `model`, for sizing screenshots that reach it untouched. */
function screenshotLimits(model: Model): ScreenshotLimits {
	const compat = model.compat;
	return {
		tokenization: resolveImageTokenization(model),
		maxEdge: resolveImageMaxEdge(model),
		detail:
			compat && "supportsImageDetailOriginal" in compat && compat.supportsImageDetailOriginal
				? "original"
				: undefined,
	};
}

function expandBrowserScreenshotDir(session: ToolSession): string | undefined {
	const value = cfgBrowserScreenshotDir.get(session.settings);
	return value ? expandPath(value) : undefined;
}

/** Say where `tab.run` code runs, after it failed reaching for a page global. */
function addPageGlobalHint(error: Error): void {
	const original = `${error.name}: ${error.message}`;
	error.message += ": tab.run code runs in omp's Bun runtime, not in the page; run page code with tab.evaluate(...)";
	if (error.stack?.startsWith(original))
		error.stack = `${error.name}: ${error.message}${error.stack.slice(original.length)}`;
}

function errorFromPayload(payload: RunErrorPayload): Error {
	if (payload.pageLost) {
		const error = new PageSessionLostError(payload.message, payload.pageLost.when, payload.pageLost.closed);
		if (payload.stack) error.stack = payload.stack;
		return error;
	}
	if (payload.debuggerDetached) {
		const error = new DebuggerDetachedError(
			payload.message,
			payload.debuggerDetached.when,
			payload.debuggerDetached.reason,
			payload.debuggerDetached.url,
		);
		if (payload.stack) error.stack = payload.stack;
		return error;
	}
	if (payload.withheld) {
		const error = new TabWithheldError(payload.message, payload.withheld);
		if (payload.stack) error.stack = payload.stack;
		return error;
	}
	const error = payload.rendererCrashed
		? new RendererCrashedError(payload.message)
		: payload.isAbort
			? new ToolAbortError()
			: payload.navigationTimeout
				? new NavigationTimeoutError(payload.message)
				: payload.isToolError
					? new ToolError(payload.message)
					: new Error(payload.message);
	error.name = payload.name;
	if (payload.stack) error.stack = payload.stack;
	if (payload.missingPageGlobal) addPageGlobalHint(error);
	return error;
}

/**
 * Await in-process run `promise` on the supervisor's own timers. `runInProcessTab` ends at its budget and on abort;
 * should it not (a backend call that never settles and ignores the abort), the call still ends `GRACE_MS` past its
 * budget or its abort, and `cancel` stops the run, so a run that never settles cannot hold the tab busy.
 */
async function boundInProcessRun(
	promise: Promise<RunResultOk>,
	cancel: AbortController,
	name: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<RunResultOk> {
	// Plain timers, as in `raceWithTimeout`: `AbortSignal.timeout` may not fire beside a promise that never settles.
	const { promise: expired, reject } = Promise.withResolvers<never>();
	const expire = (error: Error): void => {
		cancel.abort(error);
		reject(error);
	};
	let timer = setTimeout(() => {
		expire(
			new ToolError(
				`Browser code execution did not stop at its ${timeoutMs}ms budget, so omp ended the call; tab ${JSON.stringify(name)} takes new calls, but what the call started in the page may still be running.${longerBudgetHint(timeoutMs)}`,
			),
		);
	}, timeoutMs + GRACE_MS);
	const onAbort = (): void => {
		clearTimeout(timer);
		timer = setTimeout(() => expire(new ToolAbortError()), GRACE_MS);
	};
	if (signal?.aborted) onAbort();
	else signal?.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([promise, expired]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

async function raceWithTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	reason: string,
	onTimeout?: (reason: string) => Promise<void>,
): Promise<T> {
	// Manual timer rather than `AbortSignal.timeout()`: under the Bun test
	// runner, a `Promise.race` with a never-settling bare member and an
	// `AbortSignal.timeout`-driven member never fires the signal's timer
	// (the timer queue wedges and even the runner's own per-test timeout
	// stops firing), so the timeout path hangs instead of rejecting. A
	// plain `setTimeout` fires reliably under both the runner and plain
	// execution (Bun 1.3.14).
	const { promise: timeoutPromise, reject } = Promise.withResolvers<never>();
	const timer = setTimeout(() => reject(new ToolError(reason)), timeoutMs);
	try {
		return await Promise.race([promise, timeoutPromise]);
	} catch (error) {
		if (error instanceof ToolError && error.message === reason) await onTimeout?.(reason);
		throw error;
	} finally {
		clearTimeout(timer);
	}
}

async function spawnTabWorker(): Promise<WorkerHandle> {
	try {
		const hostEntry = workerHostEntry();
		const worker = hostEntry
			? new Worker(hostEntry, { type: "module", argv: ["__omp_worker_tab"] })
			: new Worker(new URL("./tab-worker-entry.ts", import.meta.url).href, { type: "module" });
		return wrapBunWorker(worker);
	} catch (err) {
		logger.warn("Bun Worker spawn failed; using inline tab worker (no sync-loop guard)", {
			error: err instanceof Error ? err.message : String(err),
		});
		return spawnInlineWorker();
	}
}

function wrapBunWorker(worker: Worker): WorkerHandle {
	let terminated = false;
	return {
		mode: "worker",
		send(msg, transferList) {
			worker.postMessage(msg, { transfer: transferList ?? [] });
		},
		onMessage(handler) {
			const wrap = (event: MessageEvent): void => handler(event.data as WorkerOutbound);
			worker.addEventListener("message", wrap);
			return () => worker.removeEventListener("message", wrap);
		},
		onError(handler) {
			return listenWorkerErrors(worker, handler, {
				event: errorFromWorkerEvent,
				messageError: data => new WorkerMessageError(`Tab worker message error: ${String(data)}`),
			});
		},
		onExit(handler) {
			const onClose = (event: CloseEvent): void => {
				if (!terminated) handler(event.code);
			};
			worker.addEventListener("close", onClose);
			return () => worker.removeEventListener("close", onClose);
		},
		async terminate() {
			terminated = true;
			worker.terminate();
		},
	};
}

/**
 * Inline fallback for environments where Bun cannot compile or spawn the worker
 * entry. This preserves normal browser behavior but cannot interrupt synchronous
 * infinite loops because user code runs on the main thread.
 */
async function spawnInlineWorker(): Promise<WorkerHandle> {
	const hostListeners = new Set<(message: WorkerOutbound) => void>();
	const workerListeners = new Set<(message: WorkerInbound) => void>();
	let terminated = false;
	const workerTransport: Transport = {
		send: msg =>
			queueMicrotask(() => {
				// A terminated worker thread reports nothing more; neither does a terminated core.
				if (terminated) return;
				for (const listener of hostListeners) listener(msg as WorkerOutbound);
			}),
		onMessage: handler => {
			const typed = handler as (message: WorkerInbound) => void;
			workerListeners.add(typed);
			return () => workerListeners.delete(typed);
		},
		close: () => {},
	};
	const { WorkerCore } = await import("./tab-worker");
	const core = new WorkerCore(workerTransport, false);
	return {
		mode: "inline",
		send: msg =>
			queueMicrotask(() => {
				for (const listener of workerListeners) listener(msg);
			}),
		onMessage: handler => {
			hostListeners.add(handler);
			return () => hostListeners.delete(handler);
		},
		onError: () => () => {},
		onExit: () => () => {},
		async terminate() {
			terminated = true;
			core.terminate();
		},
	};
}

/**
 * Init a tab worker under a single listener spanning the whole init: a short
 * `setup` handshake (bounded by the cold-start guard so a stalled cold start
 * triggers the inline fallback early) and the ready wait for page acquisition.
 * Both phases are bounded by the time LEFT of the caller's `timeoutMs`
 * budget, measured from `deadlineStart` (performance.now() when the caller's
 * budget began): a retried attempt — the inline fallback
 * after a failed isolated worker — passes the same start, so total init
 * across attempts stays within the caller's timeout instead of the retry
 * restarting the clock. A headless worker's `page-created` report (the new
 * target, sent before the slow post-creation CDP work) is recorded in
 * `workerPageTargets` so a supervisor that kills the worker during init
 * (budget exhausted, aborted open) can close exactly the page the worker
 * created — a killed worker can't clean up after itself. The listener is
 * never removed between the phases: the inline transport delivers messages
 * on microtasks, so a `ready` or `init-failed` emitted right after `setup`
 * (e.g. a fast page-creation failure) could otherwise reach the
 * already-settled setup listener before a phase switch re-listens and be
 * dropped.
 */
async function initializeTabWorker(
	worker: WorkerHandle,
	payload: WorkerInitPayload,
	timeoutMs: number,
	deadlineStart: number = performance.now(),
	signal?: AbortSignal,
): Promise<ReadyInfo> {
	// Derive both phase budgets from the remaining caller budget so a
	// retried attempt (inline fallback) cannot outlive the caller's timeout.
	// The floors keep the budgets positive when the remaining time is tiny;
	// the caller's abort signal remains the hard backstop for the overshoot.
	const remainingMs = timeoutMs - Math.round(performance.now() - deadlineStart);
	// Cold-start guard: min(10s, remaining/3), floor 2s (see SETUP_BUDGET_*).
	const setupBudgetMs = Math.max(SETUP_BUDGET_FLOOR_MS, Math.min(SETUP_BUDGET_CAP_MS, Math.floor(remainingMs / 3)));
	const setup = Promise.withResolvers<void>();
	const ready = Promise.withResolvers<ReadyInfo>();
	let setupDone = false;
	// Reject only the active phase's promise: the other one may never be
	// awaited (a phase that already failed leaves the rest un-run), so
	// rejecting it would be an unhandled rejection.
	const failStartup = (error: Error) => {
		(setupDone ? ready : setup).reject(error);
	};
	const unlisten = worker.onMessage(msg => {
		if (msg.type === "page-created") {
			// Record the headless target before the (potentially slow)
			// post-creation CDP work: if this init is killed before ready,
			// the supervisor closes exactly this target.
			workerPageTargets.set(worker, msg.targetId);
		} else if (msg.type === "setup") {
			setupDone = true;
			setup.resolve();
		} else if (msg.type === "ready") ready.resolve(msg.info);
		else if (msg.type === "init-failed") failStartup(markReportedInitFailure(errorFromPayload(msg.error)));
		else if (msg.type === "log") logWorkerMessage(msg);
	});
	const unlistenError = worker.onError(error => {
		failStartup(new ToolError(`Tab worker failed during startup: ${error.message}`));
	});
	try {
		worker.send({ type: "init", payload });
		await raceWithTimeout(
			untilAborted(signal, setup.promise),
			setupBudgetMs,
			"Timed out waiting for tab worker setup",
		);
		// The ready wait gets only what is left of the caller's budget at
		// this point; the floor covers sub-3s budgets where the 2s setup
		// floor alone exceeds it.
		const readyBudgetMs = Math.max(READY_BUDGET_FLOOR_MS, timeoutMs - Math.round(performance.now() - deadlineStart));
		return await raceWithTimeout(
			untilAborted(signal, ready.promise),
			readyBudgetMs,
			"Timed out initializing browser tab worker",
		);
	} finally {
		unlisten();
		unlistenError();
	}
}
/**
 * True once the caller's init budget (elapsed since `deadlineStart`) is fully
 * consumed. A retry from this point can't be published — the caller's timeout
 * has already fired, so the post-init abort check would discard the result
 * anyway — so callers fail fast instead of spending the phase floors' excess
 * on a cold start nobody is waiting for.
 */
function initBudgetExhausted(budgetMs: number, deadlineStart: number): boolean {
	return budgetMs - Math.round(performance.now() - deadlineStart) <= 0;
}

export function initializeTabWorkerForTest(
	worker: WorkerHandle,
	payload: WorkerInitPayload,
	timeoutMs: number,
	deadlineStart: number = performance.now(),
): Promise<ReadyInfo> {
	return initializeTabWorker(worker, payload, timeoutMs, deadlineStart);
}

function errorFromWorkerEvent(event: ErrorEvent): Error {
	if (event.error instanceof Error) return event.error;
	if (event.message) return new Error(event.message);
	return new Error("Unknown tab worker error");
}
