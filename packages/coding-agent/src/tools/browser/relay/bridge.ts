/**
 * CDP façade over `chrome.debugger`.
 *
 * Puppeteer clients (the omp browser tool: one supervisor connection plus one
 * per tab worker) connect to this bridge as if it were Chrome's browser
 * debugging endpoint. Chrome only allows a single debugger attachment per tab,
 * so the bridge owns ONE `chrome.debugger` attachment per tab (via the
 * extension) and multiplexes every downstream connection over it with minted
 * per-connection session ids.
 *
 * Emulated surface (everything else is forwarded to `chrome.debugger`):
 * - the browser target (`/json/version` handshake, `Browser.getVersion`)
 * - the `Target.*` domain, including puppeteer's tab → page auto-attach
 *   hierarchy (see puppeteer-core `cdp/ExtensionTransport.ts`, the reference
 *   implementation for this emulation)
 *
 * Session id namespaces seen by a downstream connection:
 * - minted tab pseudo-sessions (`ST<tab>.<conn>.<n>`) — Target emulation only
 * - minted page pseudo-sessions (`SP<tab>.<conn>.<n>`) — forwarded to the
 *   tab's root debugger session
 * - real child session ids (OOPIFs, workers) — created by Chrome under the
 *   shared root session and passed through verbatim
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import { VERSION } from "@oh-my-pi/pi-utils/dirs";
import { type CollabHostSnapshot, listCollabHosts, resolveCollabHostLink } from "../../../collab/registry";
import { BROWSER_PAGE_PROTOCOL_TIMEOUT_MS } from "../launch";
import { redactUrlForLog } from "../../../utils/redact-url";
import { DOWNLOAD_ARM_GRACE_MS, DownloadAttributor, type DownloadOwner } from "./download-attribution";
import { readRelayInstalls } from "./installs";
import { listPanelPastSessions } from "./panel-sessions";
import type {
	ExtToRelayMessage,
	HiddenFrame,
	OverlayAction,
	OverlayInput,
	PanelCall,
	PanelCollabHost,
	PanelInstall,
	PanelPastSession,
	RelayDownloadItem,
	RelayExtensionStamp,
	RelayRpcRequest,
	RelayToExtMessage,
	TabEvent,
	TabSnapshot,
	TabWideSwitch,
} from "./protocol";
import {
	CANCELLED_RELEASE_POINT,
	DEBUGGER_ALREADY_ATTACHED,
	DISCARDED_TABS_PROTOCOL_VERSION,
	DOWNLOADS_PROTOCOL_VERSION,
	EXTENSION_RELOAD_PROTOCOL_VERSION,
	FOREIGN_FRAME_REFUSAL,
	isHiddenFrame,
	isOlderOmpVersion,
	isOmpVersion,
	isTabEvent,
	isTabWideSwitch,
	OVERLAY_PROTOCOL_VERSION,
	TAB_WIDE_SWITCHES,
} from "./protocol";

/** Transport-agnostic websocket surface the bridge writes to. */
export interface RelaySocket {
	send(text: string): void;
	close(): void;
	/**
	 * False on a link its host never opens again (a chat port): the bridge then does not close the socket at the bound
	 * of events before its hello ({@link EARLY_EVENTS_MAX}).
	 */
	readonly relinks?: false;
}

interface CdpCommand {
	id: number;
	method: string;
	params?: Record<string, unknown>;
	sessionId?: string;
}

/**
 * Per-pseudo-session Runtime domain state.
 * - `default`: never toggled Runtime — still receives the relay's legacy
 *   root-event fan-out, so omp's own patched-puppeteer client (which
 *   pull-acquires contexts and never sends `Runtime.enable`) keeps getting
 *   `Runtime.executionContextCreated`.
 * - `enabled`: ran `Runtime.enable`; gets the existing-context replay.
 * - `disabled`: explicitly ran `Runtime.disable`; silenced until it re-enables.
 */
type RuntimeState = "default" | "enabled" | "disabled";

/**
 * The serialized transition key of one tab-wide switch, or of a tab's page `Target.setAutoAttach`; a release waits
 * for the switch tails before its detach.
 */
function switchKey(tabKey: string, method: TabWideSwitch | "Target.setAutoAttach"): string {
	return `${tabKey} ${method}`;
}

interface SessionRef {
	kind: "tab" | "page";
	/** Registry key of the owning tab (`<instance code>:<chrome tabId>`). */
	tabKey: string;
	tabId: number;
	runtimeState: RuntimeState;
	/** Context ids already announced to this pseudo-session. */
	readonly runtimeContexts: Set<number>;
	/** In-flight `Runtime.enable` for this session; duplicates await it. */
	runtimeEnabling: Promise<void> | null;
	/** Monotonic ownership token for enable rollback and replay. */
	runtimeEpoch: number;
	/** Sent `Target.setAutoAttach`; only such a session is told about real child targets. */
	autoAttach: boolean;
	/** Tab-wide switches ({@link TAB_WIDE_SWITCHES}) this session turned on. */
	readonly switches: Set<TabWideSwitch>;
}

interface TargetInfo {
	targetId: string;
	type: "tab" | "page" | "browser";
	title: string;
	url: string;
	attached: boolean;
	canAccessOpener: boolean;
}

class CdpConnection {
	discover = false;
	autoAttach = false;
	/** Last URL, title and attachment state delivered in this connection's creation/change pair. */
	readonly announcedTabs = new Map<string, Pick<TargetInfo, "url" | "title" | "attached">>();
	/** Automatic tab offers survive explicit session release, until the target retires. */
	readonly offeredTabs = new Set<string>();
	/** Minted pseudo-sessions owned by this connection. */
	readonly sessions = new Map<string, SessionRef>();
	/** Tabs this connection claimed as drive targets (`/cdp?claim=` / `Target.createTarget`). */
	readonly claims = new Set<string>();
	/** Real child session id → the session it was announced on; its events and detach go there. */
	readonly childParents = new Map<string, string>();
	readonly explicitChildren = new Set<string>();

	constructor(
		readonly id: number,
		readonly socket: RelaySocket,
	) {}

	sessionsForTab(tabKey: string, kind?: "tab" | "page"): string[] {
		const out: string[] = [];
		for (const [sessionId, ref] of this.sessions) {
			if (ref.tabKey === tabKey && (!kind || ref.kind === kind)) out.push(sessionId);
		}
		return out;
	}

	/** A held tab session satisfies enabled auto-attach, even when it came from an explicit attach. */
	needsTabOffer(tabKey: string): boolean {
		if (!this.autoAttach || this.offeredTabs.has(tabKey)) return false;
		if (this.sessionsForTab(tabKey, "tab").length > 0) {
			this.offeredTabs.add(tabKey);
			return false;
		}
		return true;
	}

	/** This tab's first page session that armed auto-attach; one per connection so no child is announced twice. */
	childTargetSessionForTab(tabKey: string): string | undefined {
		for (const [sessionId, ref] of this.sessions) {
			if (ref.tabKey === tabKey && ref.kind === "page" && ref.autoAttach) return sessionId;
		}
		return undefined;
	}
}

/**
 * Local state a side panel's calls read: the collab registry (live omp sessions it can attach to, and their control
 * links), the extension install registry, and the panel's past chats. The bridge reads this machine's unless a test
 * substitutes its own.
 */
export interface RelayBridgePanelSources {
	/** Live local collab hosts, as {@link listCollabHosts} lists them. */
	listHosts(): Promise<CollabHostSnapshot[]>;
	/** A full-control browser link to the collab host with `instanceId`; throws when none can be had. */
	controlLink(instanceId: string): Promise<string>;
	/** Registered extension install folders, as {@link readRelayInstalls} reports them. */
	installs(): Promise<PanelInstall[]>;
	/** The panel's past chats started in any of `cwds`, as {@link listPanelPastSessions} lists them. */
	pastSessions(cwds: readonly string[]): Promise<PanelPastSession[]>;
}

/** This machine's registries. */
const LOCAL_PANEL_SOURCES: RelayBridgePanelSources = {
	listHosts: () => listCollabHosts(),
	controlLink: async instanceId => (await resolveCollabHostLink(instanceId, "control")).url,
	installs: () => readRelayInstalls(),
	pastSessions: cwds => listPanelPastSessions(cwds),
};

/**
 * An RPC still waiting when its extension socket closed or was replaced. The relay makes this error itself, never from
 * an extension's answer, so it is retryable and never taken for Chrome refusing a tab.
 */
class ExtensionSocketLostError extends Error {
	constructor(
		reason: string,
		/** The token of the accepted hello whose new socket replaced the lost one, or 0 when the socket closed. */
		readonly by: number,
	) {
		super(`relay extension socket lost: ${reason}`);
	}
}

/**
 * A request whose frame the extension socket threw on sending: nothing reached the extension, so Chrome assessed
 * nothing. It keeps the thrown error's message, and is never taken for Chrome refusing a tab.
 */
class TransportSendError extends Error {
	constructor(err: unknown) {
		super(err instanceof Error ? err.message : String(err), { cause: err });
	}
}

/** A request whose browser run, removed tab id or tab object is no longer current: the relay never sent it. */
class StaleSendError extends Error {
	constructor(readonly reason: "object" | "run" | "removed") {
		super(
			`relay request dropped: ${reason === "run" ? "the browser restarted" : reason === "removed" ? "the tab closed" : "the tab was replaced"}`,
		);
	}
}

/** A request made while its browser's extension has no socket, or begun offline and so owned by no later socket. */
class NotConnectedError extends Error {
	constructor() {
		super("relay extension is not connected");
	}
}

/**
 * Who may send a physical request: the browser instance, with the run code and socket an operation captured before its
 * first await. `origin` binds the request to that socket; `run` lets a named browser run continue on a later socket.
 * `tab` adds the current-object check and `tabId` the removed-id check. Relay-local, never serialized.
 */
interface SendAuthority {
	readonly inst: ExtInstance;
	readonly code: string;
	readonly socket: RelaySocket | null;
	/** The browser run has a name, so the run outlives a socket; a sessionless peer's run is its socket. */
	readonly named: boolean;
	readonly scope: "origin" | "run";
	readonly tab?: TabState;
	readonly tabId?: number;
}

/**
 * How an attach came out. A failure is exactly one of: the operation's original socket was lost (`cause` is that
 * loss), its authority went stale before the relay sent anything, its attach was a frame that never reached the
 * extension, or got no answer in time, which is no refusal (`sendFailed`; `cause` is that error), or none of these
 * (`cause` is Chrome's refusal, or Chrome ending the attachment while the call was in flight). Every outcome carries
 * `sendFailed`, so a reader can test it unnarrowed.
 */
type AttachOutcome =
	| { readonly attached: true; readonly sendFailed: false }
	| {
			readonly attached: false;
			readonly socketLost: true;
			readonly stale: false;
			readonly sendFailed: false;
			readonly cause: string;
	  }
	| {
			readonly attached: false;
			readonly socketLost: false;
			readonly stale: true;
			readonly sendFailed: false;
			readonly cause: string;
	  }
	| {
			readonly attached: false;
			readonly socketLost: false;
			readonly stale: false;
			readonly sendFailed: true;
			readonly cause: string;
	  }
	| {
			readonly attached: false;
			readonly socketLost: false;
			readonly stale: false;
			readonly sendFailed: false;
			readonly cause?: string;
	  };

const ATTACHED: AttachOutcome = { attached: true, sendFailed: false };
const NOT_ATTACHED: AttachOutcome = { attached: false, socketLost: false, stale: false, sendFailed: false };

/** A relay `detach` RPC committed for a browser-run tab key; releases of the key bind to it until it settles. */
interface CommittedDetach {
	readonly socket: RelaySocket;
	readonly settled: PromiseWithResolvers<void>;
	outcome: "pending" | "ok" | "failed";
}

/** An attach RPC sent for a key; `done` settles once its completion handler ran. */
interface SentAttach {
	readonly socket: RelaySocket;
	readonly done: Promise<void>;
}

/** One object's release of its key's attachment, from the request until its detach settles or is skipped. */
interface LogicalRelease {
	readonly tab: TabState;
	readonly entry: KeyEntry;
	readonly auth: SendAuthority;
	/** The committed detach that covers this release until it commits. */
	bound: CommittedDetach | null;
	/** A request that came after `bound` failed: names that failed detach, which then covers it no longer. */
	mark: CommittedDetach | null;
	committed: boolean;
	done: Promise<void>;
}

/**
 * Physical work on one browser-run tab key, apart from the logical {@link TabState} objects the key named: the sent
 * attach RPCs, one committed detach, pending releases, consumers that joined an acquisition and have not decided, the
 * one object that carries the duty to release the key's attachment, and Chrome's detach revision.
 */
interface KeyEntry {
	readonly key: string;
	readonly attaches: Set<SentAttach>;
	committed: CommittedDetach | null;
	readonly releases: Set<LogicalRelease>;
	undecided: number;
	decided: PromiseWithResolvers<void> | null;
	candidate: TabState | null;
	/** Advances at each detach Chrome reports on its own: an attach answered across one is stale. */
	detachRev: number;
}

/** A physical attach attempt, with what the fence captured when it admitted the RPC. */
interface AttachAttempt {
	readonly entry: KeyEntry;
	readonly rev0: number;
	readonly generation: number;
	readonly socket: RelaySocket;
	readonly auth: SendAuthority;
	readonly waiter: Promise<AttachOutcome>;
	readonly cancel: () => void;
	/** Discard stopped the waiters; the extension RPC stays alive for its late result. */
	cancelled: boolean;
	/** Retry when this canceled attempt finally settles, if its tab revived. */
	retryAfterDiscard: boolean;
	/** Set once, if the user's cancel on Chrome's debugging bar ended this attempt: the cause its success reports. */
	invalidatedCause?: string;
}

/** One attach consumer's join of its key's acquisition; it decides exactly once. */
interface AttachConsumer {
	entry: KeyEntry | null;
	attempt: AttachAttempt | null;
}

/** A consumer that joined no acquisition yet. */
function newAttachConsumer(): AttachConsumer {
	return { entry: null, attempt: null };
}

/** The outcome of an attach the fence refused before anything was sent: its socket's first loss, or stale authority. */
function refusedOutcome(err: unknown): AttachOutcome {
	if (err instanceof ExtensionSocketLostError) {
		return { attached: false, socketLost: true, stale: false, sendFailed: false, cause: err.message };
	}
	return {
		attached: false,
		socketLost: false,
		stale: true,
		sendFailed: false,
		cause: err instanceof Error ? err.message : String(err),
	};
}

/**
 * One tab close, as its operation decided it: the page it meant to close, and its owner, the object the close is for
 * (none when the key showed no object as the close began). A failed close is queued as this record (see `#closeTab`).
 */
type CloseIntent = { url: string; owner: TabState | undefined };

/** A queued group request; the tab's `grouping` names the entry that owns its grouping state. */
interface GroupEntry {
	readonly tab: TabState;
	readonly auth: SendAuthority;
}

/**
 * Extension messages the relay keeps when a socket sends them before its hello (see {@link EARLY_EVENTS_MAX}): tab
 * events, the debugger events of attachments that outlived the extension's previous socket, and its hidden-frame and
 * download reports, which the hello's `tabs` does not carry. A `call`, `busy` or `rpcResult` sent before the hello
 * is dropped: a call or RPC id belongs to one link, and the hello resets busy.
 */
type EarlyEvent = TabEvent | Extract<ExtToRelayMessage, { t: "cdpEvent" | "detached" | "framesHidden" | "download" }>;

function isEarlyEvent(msg: ExtToRelayMessage): msg is EarlyEvent {
	return (
		isTabEvent(msg) ||
		msg.t === "cdpEvent" ||
		msg.t === "detached" ||
		msg.t === "framesHidden" ||
		msg.t === "download"
	);
}

/**
 * Rewrites the files of the extension Chrome knows as `extensionId` to this omp's, when that is the copy this relay
 * may update; resolves whether the files on disk are now this omp's (then the bridge asks the extension to reload).
 */
export type RelayBridgeExtensionUpdater = (extensionId: string) => Promise<boolean>;

/**
 * The stamp of the files in the folder Chrome loads as `extensionId`, or null when that folder is not one omp manages.
 * A connected extension running another stamp is reloaded into these files once it is idle.
 */
export type RelayBridgeInstalledStamp = (extensionId: string) => Promise<RelayExtensionStamp | null>;

/** A connected extension browser instance; one per browser/profile. */
interface ExtInstance {
	instanceId: string;
	/** Short code derived from the instance id and browser run; names target ids (`TAB<code>.<tabId>`). */
	code: string;
	socket: RelaySocket | null;
	info: {
		userAgent: string;
		browserVersion: string;
		discardedTabsProtocol?: number;
		ompVersion?: string;
		ompBuild?: string;
		reloadProtocol?: number;
		downloadsProtocol?: number;
		overlayProtocol?: number;
		panelProtocol?: number;
	} | null;
	/** Chrome extension id from the socket's `Origin`; null when the upgrade carried none. */
	extensionId: string | null;
	/** The relay is rewriting this extension's files to reload it: not ready meanwhile (its socket closes after). */
	updating: boolean;
	/** Counts updater launches: a completion acts only while its own launch is the latest. */
	updateGeneration: number;
	/** The extension reported work a reload would destroy (a panel turn, a recording); false until it says so. */
	busy: boolean;
	/** `Date.now()` when its socket closed; null while connected. */
	goneSince: number | null;
	/** Settles at its next hello; created by the first caller that waits for one. */
	reconnected: PromiseWithResolvers<void> | null;
	/** The browser run its last hello named, or "" for a sessionless peer, whose run is its socket. */
	browserSession: string;
	/**
	 * Tab ids this browser removed in its current run, which Chrome gives no other tab in that run: a later report about
	 * one of them is stale. Forgotten when the browser restarts, and at each new socket of a hello that names no run.
	 */
	removedTabIds: Set<number>;
}

/**
 * Deterministic per-instance code for target ids: stable across relay restarts and service-worker restarts, new
 * after a browser restart (when Chrome reuses tab ids). Older extensions send no browser session.
 */
function instanceCode(instanceId: string, browserSession: string): string {
	const identity = browserSession ? `${instanceId}/${browserSession}` : instanceId;
	return Bun.SHA256.hash(identity, "base64url").slice(0, 8);
}

function tabKeyOf(extCode: string, tabId: number): string {
	return `${extCode}:${tabId}`;
}

function tabTargetIdFromKey(key: string): string {
	return `TAB${key.replace(":", ".")}`;
}

function pageTargetIdFromKey(key: string): string {
	return `PAGE${key.replace(":", ".")}`;
}

function parseTargetId(targetId: string): { key: string; kind: "tab" | "page" } | null {
	const match = /^(TAB|PAGE)([^.]+)\.(\d+)$/.exec(targetId);
	if (!match) return null;
	const kind: "tab" | "page" = match[1] === "TAB" ? "tab" : "page";
	return { key: `${match[2]}:${match[3]}`, kind };
}

class TabState {
	/** Assigned in the constructor body from the owning instance. */
	readonly tabKey: string;
	url: string;
	title: string;
	active: boolean;
	/** Discarded tabs cannot answer debugger calls. */
	discarded: boolean;
	windowId: number;
	pinned: boolean;
	/** Chrome tab group id from the last snapshot; -1 when ungrouped. */
	groupId: number;
	/** Whether `chrome.debugger` is currently attached to this tab. */
	attached = false;
	/**
	 * Why Chrome refused omp this tab (its attach error, or the user cancelling the debugger bar); while set the
	 * tab is not adoptable. Cleared on navigation; a refusal over what the page holds also when its load state
	 * changes or a client claims the tab ({@link refusalByPage}).
	 */
	refusal: string | undefined;
	/**
	 * The refusal is over what the page holds (another extension's frame, Chrome's PDF viewer): the tab may be
	 * attachable again without navigating, so it is retried more eagerly than one the user or another debugger made.
	 */
	refusalByPage = false;
	/** Chrome's load state from the last snapshot; undefined from extensions that do not report it. */
	status: string | undefined;
	/** The attach RPC in flight for this object; joined by its other consumers. */
	attempt: AttachAttempt | null = null;
	/**
	 * Advances at discard, at each URL change and at each other lift of a refusal over what the page holds (a load-state
	 * change, a claim): an older attempt's failure then sets no refusal.
	 */
	attachGeneration = 0;
	/** This object's release of the key's attachment, until it settles; a second request joins it. */
	release: LogicalRelease | null = null;
	/** Relay-initiated detach in flight; reattach serializes behind it. */
	detaching: Promise<void> | null = null;
	/** A successful attach completed after the most recently requested relay detach. */
	reattachedAfterDetach = false;
	/** Admitted `removeTab` calls for this object still in flight. */
	closes = 0;
	/** An admitted `removeTab` for this object succeeded. */
	closed = false;
	/** A hello's tab list omitted this object; a replayed report the hello accepts clears it. */
	omittedClosing = false;
	/** True after the relay put this tab in the omp group; `ompGroupId` holds that group. */
	grouped = false;
	/** The queued or in-flight group request that owns this tab's grouping state; suppresses duplicate requests. */
	grouping: GroupEntry | null = null;
	/** Advances whenever an applied update changes `groupId`; a group answer compares it with its value at the call. */
	groupRevision = 0;
	ompGroupId: number | undefined;
	/** User pulled the tab out of the omp group — never re-group it. */
	groupOptOut = false;
	/** The app in front of the user when omp's input last reached this tab, and when; a window the tab opens uses it once. */
	frontAtInput: { app: FrontApp; at: number } | null = null;
	/**
	 * Real Chrome sessions (OOPIF/worker children) under this tab's attachment: the child session
	 * that reported each (none for the root) and its `Target.attachedToTarget` params.
	 */
	readonly realSessions = new Map<string, { parent: string | undefined; event: Record<string, unknown> }>();
	/** Live execution contexts from the shared root debugger session. */
	readonly runtimeContexts = new Map<number, Record<string, unknown>>();
	/** Whether the shared root Runtime domain has been enabled by the bridge. */
	rootRuntimeEnabled = false;
	rootRuntimeEnabling: Promise<void> | null = null;
	/** Invalidates an in-flight Runtime enable when the debugger detaches. */
	runtimeGeneration = 0;
	/** Settled by the next detach Chrome reports on its own (not one the relay requested). */
	chromeDetach = Promise.withResolvers<void>();
	/**
	 * Other extensions' frames the extension hid in this tab, held until a worker driving it takes them
	 * (`OMP.takeHiddenFrames`): when it adopts the tab, or with the result of the run during which the relay told it
	 * (`OMP.foreignFramesHidden`). Chrome's detach ends a worker's sessions on the tab, so the one that re-adopts it
	 * takes what the last one could not.
	 */
	hiddenFrames: HiddenFrame[] = [];
	/**
	 * The relay asked the extension to mount the page overlay in this tab's document and has not unmounted it since:
	 * a client claims the tab and its extension draws the overlay ({@link OVERLAY_PROTOCOL_VERSION}).
	 */
	overlayMounted = false;
	/** This tab's overlay RPCs, run one at a time in the order sent: the extension starts RPCs concurrently. */
	overlayQueue: Promise<void> = Promise.resolve();
	/** `Page.captureScreenshot` commands in flight while the overlay is mounted; it stays hidden while any is. */
	overlayCaptures = 0;
	/** Sessions (`<conn id> <session id>`) whose screencast runs on this tab; the overlay stays hidden while any does. */
	readonly screencasts = new Set<string>();
	/** Settles once the overlay's latest `hide` took effect or failed; a capture waits on it, briefly. */
	overlayHidden: Promise<void> = Promise.resolve();

	/**
	 * The relay asked the extension to close this tab (`Target.closeTarget`) and that close is pending or succeeded,
	 * or a hello's tab list showed it closed: its coming detach is not Chrome's own.
	 */
	get closing(): boolean {
		return this.closes > 0 || this.closed || this.omittedClosing;
	}

	constructor(
		readonly instanceId: string,
		readonly extCode: string,
		readonly tabId: number,
		snap: TabSnapshot,
		/**
		 * The token of the hello whose tab list or replayed report created this object, or 0 when a live report or a
		 * create answer did. An update keeps it.
		 */
		readonly restoredBy: number,
	) {
		this.tabKey = tabKeyOf(extCode, tabId);
		this.url = snap.url;
		this.title = snap.title;
		this.active = snap.active;
		this.discarded = snap.discarded;
		this.windowId = snap.windowId;
		this.pinned = snap.pinned;
		this.groupId = snap.groupId;
		this.status = snap.status;
	}

	/** Bar the tab from adoption for `refusal`; `byPage` when what the page holds is the cause. */
	refuse(refusal: string, byPage: boolean): void {
		this.refusal = refusal;
		this.refusalByPage = byPage;
	}

	update(snap: TabSnapshot): void {
		this.status = snap.status;
		this.url = snap.url;
		this.title = snap.title;
		this.active = snap.active;
		this.discarded = snap.discarded;
		this.windowId = snap.windowId;
		this.pinned = snap.pinned;
		this.groupId = snap.groupId;
	}
}

/**
 * The refusal a user's Cancel on Chrome's debugging bar sets, and the cause of the attach it ended; nothing but a
 * navigation lifts it.
 */
const USER_CANCEL_REFUSAL = "the user cancelled Chrome's debugging bar";

/** URLs `chrome.debugger` cannot attach to; hidden from downstream discovery entirely. */
const INELIGIBLE_URL = /^(chrome|devtools|edge|view-source|chrome-extension|chrome-untrusted|chrome-search):/i;

const RPC_TIMEOUT_MS = 20_000;
/** How long after its timeout a late RPC result is still undone; a wedged extension must not grow the map forever. */
const LATE_RPC_KEEP_MS = 60_000;
const CDP_ERROR_METHOD_NOT_FOUND = -32601;
const CDP_ERROR_SERVER = -32000;
/**
 * Events one extension socket may hold before its hello: tab events, the debugger events of attachments that outlived
 * the extension's previous socket, and its hidden-frame and download reports. The extension streams them from the
 * moment its socket opens, while it still reads tabs and storage for the hello, which takes milliseconds: a page load
 * is a handful of events, so this holds a burst of a few hundred loads. At the bound, a socket whose host links again
 * is closed; the host then links again, and the extension's hello on the new link lists the tabs as they are. A link
 * its host never opens again (a chat port, {@link RelaySocket.relinks}) is not closed: the events it holds are dropped
 * and counted, the tab ids of its dropped removals are kept, and a new buffer starts with the event that hit the
 * bound. Its hello then records the dropped removals and skips its count minus the dropped tab events, and the relay
 * logs each drop, and at the hello how many of the dropped events `tabs` does not show. The kept removals grow by one
 * tab id per dropped removal, the same per-run growth `removedTabIds` already has, so they add no new bound.
 */
const EARLY_EVENTS_MAX = 1_000;
/**
 * How long a new tab waits for the browser it belongs in (that of `nearTargetId` or of a tab the client drives) to
 * reconnect after its socket closed: the extension's longest reconnect backoff (10 s) plus its hello.
 */
const AFFINE_RECONNECT_WAIT_MS = 12_000;
/** Chrome's answer to a command in flight when it ends the debugger attachment. */
const DETACHED_COMMAND_ERROR = /Detached while handling command/;
/** How long such a failure waits for the extension to report the detach itself. */
const CHROME_DETACH_REPORT_MS = 1_000;
/** {@link RelayBridge.#rpc}'s failure when the extension sent no answer within the deadline. */
class RpcTimeoutError extends Error {}
/**
 * Deadline for a command whose answer waits on the page itself (a promise it settles, a navigation it commits),
 * where {@link RPC_TIMEOUT_MS} is for one Chrome answers at once. omp's own clients give up at
 * `BROWSER_PAGE_PROTOCOL_TIMEOUT_MS`, as on a launched Chrome; the relay waits a little longer so their error, not the
 * relay's, reaches the call.
 */
const PAGE_BOUND_RPC_TIMEOUT_MS = BROWSER_PAGE_PROTOCOL_TIMEOUT_MS + 5_000;
/** A window a tab opens this long after omp's input reached it is still taken to be that input's doing. */
const POPUP_AFTER_INPUT_MS = 1_000;
/** How long the user's app is held in front after omp's input opened a window; Chrome activates within milliseconds. */
const KEEP_FRONT_MS = 500;
/**
 * omp's CDP inputs a page can open a window on, by method and event `type`: those that give the page user activation
 * (a button or key going down, a release, a tap). Moves, wheels, key-ups and inserted text never do, so they read no
 * front app. `true`: every event of that method.
 */
const WINDOW_OPENING_INPUT: Record<string, Record<string, true> | true> = {
	"Input.dispatchMouseEvent": { mousePressed: true, mouseReleased: true },
	"Input.emulateTouchFromMouseEvent": {
		mousePressed: true,
		mouseReleased: true,
	},
	"Input.dispatchKeyEvent": { keyDown: true, rawKeyDown: true },
	"Input.dispatchTouchEvent": { touchStart: true, touchEnd: true },
	"Input.synthesizeTapGesture": true,
};

function canOpenWindow(method: string, params: Record<string, unknown> | undefined): boolean {
	if (!Object.hasOwn(WINDOW_OPENING_INPUT, method)) return false;
	const types = WINDOW_OPENING_INPUT[method];
	const type = params?.type;
	return types === true || (typeof type === "string" && Object.hasOwn(types, type));
}

/** Overlay RPC deadline: drawing must never hold a tab's later overlay RPCs for as long as a CDP command may take. */
const OVERLAY_RPC_TIMEOUT_MS = 5_000;
/** Longest a capture waits for the overlay to hide before it captures anyway. */
const OVERLAY_HIDE_WAIT_MS = 300;
/** Overlay pointer events by `Input.dispatchMouseEvent` type. */
const OVERLAY_MOUSE_KINDS: Record<string, "move" | "press" | "release" | "wheel"> = {
	mouseMoved: "move",
	mousePressed: "press",
	mouseReleased: "release",
	mouseWheel: "wheel",
};
/** A pressed button as the overlay takes it: CDP's `Input.MouseButton` names. */
type OverlayButton = Extract<OverlayInput, { kind: "press" }>["button"];
const OVERLAY_BUTTONS: ReadonlySet<string> = new Set<OverlayButton>([
	"left",
	"middle",
	"right",
	"back",
	"forward",
	"none",
]);

function isOverlayButton(value: unknown): value is OverlayButton {
	return typeof value === "string" && OVERLAY_BUTTONS.has(value);
}

/**
 * What the overlay draws for a root-session CDP input command, or null for one it draws nothing for: a mouse event of
 * another type, one at {@link CANCELLED_RELEASE_POINT}, or any other method. Key events and inserted text are typing.
 */
function overlayInputOf(method: string, params: Record<string, unknown> | undefined): OverlayInput | null {
	if (method === "Input.dispatchKeyEvent" || method === "Input.insertText") return { kind: "key" };
	if (method !== "Input.dispatchMouseEvent") return null;
	const type = params?.type;
	const kind = typeof type === "string" && Object.hasOwn(OVERLAY_MOUSE_KINDS, type) ? OVERLAY_MOUSE_KINDS[type] : null;
	const x = params?.x;
	const y = params?.y;
	if (!kind || typeof x !== "number" || typeof y !== "number") return null;
	if (x === CANCELLED_RELEASE_POINT && y === CANCELLED_RELEASE_POINT) return null;
	if (kind !== "press") return { kind, x, y };
	const button = isOverlayButton(params?.button) ? params.button : "none";
	const clickCount = typeof params?.clickCount === "number" ? params.clickCount : 1;
	return { kind, x, y, button, clickCount };
}

/** How long after a tab's document response says PDF Chrome may still turn it into a download by itself. */
const PDF_DOWNLOAD_GRACE_MS = 1_500;

/** A PDF a tab's document response named, until omp saves or drops it (`#tabPdfs`). */
interface TabPdf {
	url: string;
	shown: boolean;
	graced: boolean;
	/** The tab reported a load since the response; a finished one at another URL means the PDF never showed. */
	loading: boolean;
}
/** How long, and how many, download events wait for the next worker of a tab no worker drives. */
const HELD_TAB_EVENT_MS = 5 * 60_000;
const HELD_TAB_EVENTS = 50;

/** Why the relay cannot track a browser's downloads. */
const DOWNLOADS_OUTDATED =
	"the omp relay extension in this browser predates download tracking; run `omp browser-relay install` and reload the extension in chrome://extensions";

/** Why a download Chrome started is not armed tab `tabKey`'s, for that tab's wait to report. */
function downloadElsewhereReason(owner: DownloadOwner, tabKey: string): string {
	switch (owner.kind) {
		case "tab":
			return "it started in another tab omp drives";
		case "ambiguous":
			return owner.tabKeys.includes(tabKey)
				? `it fits ${owner.tabKeys.length} tabs omp drives (this one included), so omp gave it to none`
				: `it fits ${owner.tabKeys.length} other tabs omp drives, so omp gave it to none`;
		case "none":
			return owner.reason;
	}
}

/** Whether a `Page.frameNavigated` event's `frame` is a child frame: it names a parent. */
function isChildFrame(frame: unknown): boolean {
	return typeof frame === "object" && frame !== null && "parentId" in frame && typeof frame.parentId === "string";
}

/** The side panel's view of a registry host: everything but the relay connection and participant count. */
function panelCollabHost(host: CollabHostSnapshot): PanelCollabHost {
	return {
		instanceId: host.instanceId,
		generation: host.generation,
		pid: host.pid,
		sessionId: host.sessionId,
		sessionName: host.sessionName,
		cwd: host.cwd,
		model: host.model,
		startedAt: host.startedAt,
		busy: host.busy,
		inputRequired: host.inputRequired,
		access: host.access,
	};
}

/** Resolve once `promise` settles or `ms` pass, whichever is first. */
async function settledWithin(promise: Promise<void>, ms: number): Promise<void> {
	const elapsed = Promise.withResolvers<void>();
	const timer = setTimeout(elapsed.resolve, ms);
	try {
		await Promise.race([promise, elapsed.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** The app in front of the user, as `macOSFrontApp` from `@oh-my-pi/pi-natives` reads it. */
export interface FrontApp {
	/** Puts the app back in front each time the app that took the front takes it again within `durationMs`, until the user picks an app; resolves how many times. */
	keepInFront(durationMs: number): Promise<number>;
}

/**
 * Multiplexing CDP bridge between downstream puppeteer connections and the
 * relay extension. One instance per relay server; all state lives here so an
 * extension service-worker restart only has to re-handshake.
 */
export class RelayBridge {
	/** Tab registries keyed by `<instance code>:<chrome tabId>`; one namespace per browser instance. */
	#tabs = new Map<string, TabState>();
	#conns = new Map<number, CdpConnection>();
	#connSeq = 0;
	#sessionSeq = 0;
	#rpcSeq = 0;
	/** The last accepted hello's token: names the objects that hello creates and a socket loss its new socket causes. */
	#helloSeq = 0;
	/** Connected extension browser instances, keyed by stable instance id. */
	#instances = new Map<string, ExtInstance>();
	#socketInstance = new Map<RelaySocket, string>();
	/**
	 * Events each extension socket sent before its hello, applied right after it, but for the tab events the hello's
	 * `tabs` already shows ({@link EARLY_EVENTS_MAX}). After a drop, only events since that drop remain here, with
	 * {@link #earlyDropped} recording what was discarded. `null` marks a socket closed for sending too many: the relay
	 * ignores all it sends after that, its hello included, until the socket closes.
	 */
	#earlyEvents = new Map<RelaySocket, EarlyEvent[] | null>();
	/**
	 * What the bound dropped of the events a socket whose host never links it again sent before its hello
	 * ({@link EARLY_EVENTS_MAX}): its tab events and other events, counted, and the tab ids of its dropped removals.
	 */
	#earlyDropped = new Map<RelaySocket, { tabEvents: number; otherEvents: number; removedTabIds: Set<number> }>();
	/** Chrome extension id each extension socket's upgrade named in its `Origin`. */
	#socketExtensionId = new Map<RelaySocket, string>();
	/** Rewrites the files of the extension with this id to this omp's; resolves whether it did (see {@link RelayBridgeExtensionUpdater}). */
	#updateExtension: RelayBridgeExtensionUpdater | null;
	#installedStamp: RelayBridgeInstalledStamp | null;
	/** Instances whose installed-files lookup is in flight. */
	#stampChecks = new Set<string>();
	/** Per instance, the extension builds the relay already reloaded it from: never twice from the same one. */
	#updateTried = new Map<string, Set<string>>();
	/** Instance whose hello ran last: answers browser-wide requests and owns created tabs. */
	#lastHelloInstance: string | null = null;
	/**
	 * Tabs omp opened whose close failed (see {@link #closeTab}), by tab key, each with the URL the close meant and its
	 * owner, the object it was for. A failed close is queued only while the key shows no object, its owner, or an
	 * object restored by the hello whose new socket lost the close's socket. The browser's next hello drops the entry,
	 * and closes the tab only if it still shows that URL and is the owner or an object that same hello restored. A
	 * close whose socket a new socket replaced retries its own entry there at once, while the key shows its URL; a
	 * refused retry leaves the entry for the next hello.
	 */
	#closeOnHello = new Map<string, CloseIntent>();
	#pendingRpc = new Map<
		string,
		{
			resolve: (value: unknown) => void;
			reject: (err: Error) => void;
			timer: NodeJS.Timeout;
		}
	>();
	/**
	 * Timed-out RPCs whose late success still needs undoing (a tab Chrome created after omp gave up), by
	 * `instance:id`.
	 */
	#lateRpc = new Map<string, { onResult: (result: unknown) => void; timer: NodeJS.Timeout }>();
	/** Real child session id → owning tab key, learned from `Target.attachedToTarget` events. */
	#realSessionTabs = new Map<string, string>();
	/** Which driven tab each of Chrome's downloads belongs to. */
	readonly #downloadOwners = new DownloadAttributor();
	/** The name (relative to Chrome's download folder) a tab's pending download wait asked for its next download. */
	readonly #downloadNames = new Map<string, string>();
	/** Instances told to hold Chrome's filename choice for a `nameDownload` (some tab of theirs names downloads). */
	readonly #namingInstances = new Set<string>();
	/** When the last connection driving each tab went away: its downloads stay its own a while (a worker swap). */
	readonly #tabsLetGo = new Map<string, number>();
	/** Download events for tabs no connection drives right now, for the next worker that arms the tab. */
	readonly #heldTabEvents = new Map<string, Array<{ method: string; params: Record<string, unknown>; at: number }>>();
	/** HTTP methods of root-session document requests, by request id, until their response. */
	readonly #documentRequests = new Map<string, string>();
	/**
	 * The PDF each tab's document response named and omp has yet to save: whether the tab went to it (not a frame of
	 * it), and whether Chrome's grace to download it by itself is over.
	 */
	readonly #tabPdfs = new Map<string, TabPdf>();
	/** Physical work by browser-run tab key; an entry outlives the logical objects its key named until its work ends. */
	#keys = new Map<string, KeyEntry>();
	/** The first loss error of each adopted extension socket; a later loss callback never replaces it. */
	#socketLoss = new WeakMap<RelaySocket, ExtensionSocketLostError>();
	#log: (message: string, data?: Record<string, unknown>) => void;
	/** Tab-group appearance for driven tabs; null disables grouping. */
	#group: { title: string; color: string } | null;
	/** Group requests awaiting the next group RPC; drained one batch at a time. */
	#groupQueue: GroupEntry[] = [];
	/** True while {@link #drainGroupQueue} runs — group RPCs must never overlap. */
	#groupDraining = false;
	/** Each tab switch's last transition, by `tabKey method`; see {@link #serializeSwitches}. */
	#switchTransitions = new Map<string, Promise<void>>();
	/**
	 * Tab-wide switches whose state on a key's attachment is uncertain, by browser-run tab key: an admitted change that
	 * failed, one no socket or attachment could carry, an attachment this relay first saw, or sessions that retired
	 * with a switch on. Kept by key, not on a logical object, so a target recovered under the key repairs it.
	 */
	#unsettledSwitches = new Map<string, Set<TabWideSwitch>>();
	/** Reads the app in front of the user; set by {@link keepFrontAppWith} where the relay can put it back (macOS). */
	#readFrontApp: (() => FrontApp | null) | undefined;
	/**
	 * When the running hold on the user's app ends (`Date.now()` ms), at its deadline or once it settles, whichever is
	 * first; 0 with none. A window opened meanwhile shares it, and omp's input reads no front app then: the browser may
	 * be in front, and a later hold would keep it there.
	 */
	#keepingFrontUntil = 0;
	/** What side-panel calls read. */
	#panelSources: RelayBridgePanelSources;

	constructor(
		opts: {
			log?: (message: string, data?: Record<string, unknown>) => void;
			/** Group tabs the agent actively drives under one per-window Chrome tab group. */
			group?: { title: string; color: string } | null;
			/** Enables extension self-update; absent, the relay never rewrites or reloads an extension. */
			updateExtension?: RelayBridgeExtensionUpdater;
			/** Enables reloading an extension into newer files another omp wrote to its folder (a rebuilt source checkout). */
			installedStamp?: RelayBridgeInstalledStamp;
			/** What side-panel calls read; this machine's registries when absent. */
			panelSources?: RelayBridgePanelSources;
		} = {},
	) {
		this.#log = opts.log ?? (() => {});
		this.#group = opts.group ?? null;
		this.#updateExtension = opts.updateExtension ?? null;
		this.#installedStamp = opts.installedStamp ?? null;
		this.#panelSources = opts.panelSources ?? LOCAL_PANEL_SOURCES;
	}

	/** True once an extension has completed its hello handshake, and the relay is not rewriting its files. */
	get ready(): boolean {
		for (const inst of this.#instances.values()) {
			if (inst.socket && inst.info && !inst.updating) return true;
		}
		return false;
	}

	/** The instance whose hello ran last (browser-wide requests route there). */
	#lastHello(): ExtInstance | undefined {
		if (this.#lastHelloInstance) {
			const inst = this.#instances.get(this.#lastHelloInstance);
			if (inst?.socket) return inst;
		}
		for (const inst of this.#instances.values()) {
			if (inst.socket) return inst;
		}
		return undefined;
	}

	/**
	 * The browser the caller's tabs live in: the one named by `nearTargetId` (a tab the caller drives on another
	 * connection; omp gives every tab its own), else one holding a tab this connection drives. Offline or not.
	 */
	#affineInstance(conn: CdpConnection, nearTargetId: unknown): ExtInstance | undefined {
		const near = typeof nearTargetId === "string" ? parseTargetId(nearTargetId) : null;
		if (near) {
			// The target id names its browser even after the user closed that tab.
			const code = near.key.slice(0, near.key.indexOf(":"));
			const inst = [...this.#instances.values()].find(inst => inst.code === code);
			if (inst) return inst;
		}
		const own = [...conn.claims].map(key => this.#tabs.get(key)).find(tab => tab !== undefined);
		return own && this.#instances.get(own.instanceId);
	}

	/** Wait for an offline browser's hello, up to {@link AFFINE_RECONNECT_WAIT_MS} after its socket closed. */
	async #awaitReconnect(inst: ExtInstance): Promise<void> {
		if (inst.socket || inst.goneSince === null) return;
		const left = inst.goneSince + AFFINE_RECONNECT_WAIT_MS - Date.now();
		if (left <= 0) return;
		inst.reconnected ??= Promise.withResolvers<void>();
		const timeout = Promise.withResolvers<void>();
		const timer = setTimeout(timeout.resolve, left);
		try {
			await Promise.race([inst.reconnected.promise, timeout.promise]);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * The browser a new tab opens in: the caller's ({@link #affineInstance}), else the one showing the first selected
	 * tab (the tab an open without a target used to adopt), else the last hello, so a reconnecting extension's hello
	 * does not move new tabs to another browser.
	 */
	#instanceForNewTab(affine: ExtInstance | undefined): ExtInstance | undefined {
		if (affine?.socket) return affine;
		for (const tab of this.#tabs.values()) {
			if (!tab.active || tab.discarded || !this.#eligible(tab)) continue;
			const inst = this.#instances.get(tab.instanceId);
			if (inst?.socket) return inst;
		}
		return this.#lastHello();
	}

	/** Downstream CDP clients (omp browser sessions, puppeteer) connected right now. */
	get cdpClientCount(): number {
		return this.#conns.size;
	}

	/** Payload for `GET /json/version`. */
	versionInfo(wsUrl: string): Record<string, string | number> {
		const info = this.#lastHello()?.info;
		let hasCompatibleExtension = false;
		// The oldest connected extension's installing omp, so a current browser cannot hide a stale one.
		// A stamp of unknown age yields to any other, so it cannot hide one either.
		let oldestExtensionOmp: string | undefined;
		for (const instance of this.#instances.values()) {
			if (!instance.socket || instance.info?.discardedTabsProtocol !== DISCARDED_TABS_PROTOCOL_VERSION) continue;
			// Its files are being rewritten; it says which version it runs once it is back.
			if (instance.updating) continue;
			hasCompatibleExtension = true;
			const ompVersion = instance.info.ompVersion ?? "";
			if (
				oldestExtensionOmp === undefined ||
				isOlderOmpVersion(ompVersion, oldestExtensionOmp) ||
				(oldestExtensionOmp !== "" && !isOmpVersion(oldestExtensionOmp))
			) {
				oldestExtensionOmp = ompVersion;
			}
		}
		const ua = info?.userAgent ?? "";
		return {
			Browser: info?.browserVersion ?? "Chrome/unknown",
			"Protocol-Version": "1.3",
			"User-Agent": ua,
			"V8-Version": "",
			"WebKit-Version": "",
			webSocketDebuggerUrl: wsUrl,
			ompRelayVersion: VERSION,
			ompRelayDiscardedTabsProtocol: String(DISCARDED_TABS_PROTOCOL_VERSION),
			ompExtensionDiscardedTabsProtocol: String(hasCompatibleExtension ? DISCARDED_TABS_PROTOCOL_VERSION : 0),
			ompRelayCdpClients: this.#conns.size,
			ompExtensionVersion: oldestExtensionOmp ?? "",
		};
	}

	/** Payload for `GET /json/list` (debugging aid; per-target endpoints are not served). */
	listTargets(): Array<Record<string, string>> {
		const out: Array<Record<string, string>> = [];
		for (const tab of this.#tabs.values()) {
			if (!this.#eligible(tab)) continue;
			out.push({
				id: pageTargetIdFromKey(tab.tabKey),
				type: "page",
				title: tab.title,
				url: tab.url,
				active: String(tab.active),
				discarded: String(tab.discarded),
			});
		}
		return out;
	}

	// ---- extension lifecycle -------------------------------------------------

	/**
	 * `socket`, adopted by `inst`, closed or a new socket replaced it. Its first loss error rejects every RPC still waiting
	 * on it, and answers every later check of an operation that began on it. Synchronously, before a replacement hello
	 * reconciles, the key ledger forgets the socket's sent attaches and committed detaches, unbinds every release bound
	 * to an operation of the socket, settled or not, and drops the duty to release: the next hello's probe reports what
	 * is still attached. Undecided consumers stay counted until they decide.
	 * The loss names `by`, the token of the hello whose new socket replaced `socket`, or 0 when it closed.
	 */
	#loseSocket(inst: ExtInstance, socket: RelaySocket, reason: string, by: number): void {
		let lost = this.#socketLoss.get(socket);
		if (!lost) {
			lost = new ExtensionSocketLostError(reason, by);
			this.#socketLoss.set(socket, lost);
		}
		const prefix = `${inst.instanceId}:`;
		for (const [key, pending] of this.#pendingRpc) {
			if (!key.startsWith(prefix)) continue;
			clearTimeout(pending.timer);
			pending.reject(lost);
			this.#pendingRpc.delete(key);
		}
		const codePrefix = `${inst.code}:`;
		for (const entry of [...this.#keys.values()]) {
			if (!entry.key.startsWith(codePrefix)) continue;
			for (const sent of entry.attaches) if (sent.socket === socket) entry.attaches.delete(sent);
			if (entry.committed?.socket === socket) entry.committed = null;
			for (const release of entry.releases) {
				if (release.bound?.socket !== socket) continue;
				if (release.committed) {
					// Its detach went out or joined on the lost socket: a later request starts a release of its own.
					entry.releases.delete(release);
					if (release.tab.release === release) {
						release.tab.release = null;
						release.tab.detaching = null;
					}
				} else {
					release.bound = null;
					release.mark = null;
				}
			}
			entry.candidate = null;
			this.#dropIfEmpty(entry);
		}
		for (const tab of this.#tabs.values()) {
			if (tab.instanceId === inst.instanceId && tab.attempt?.socket === socket) tab.attempt = null;
		}
	}

	/** The extension dissolves omp groups when its socket goes (or died along with them): nothing is grouped now. */
	#dissolveGroup(tab: TabState): void {
		tab.grouped = false;
		tab.grouping = null;
		tab.ompGroupId = undefined;
	}

	/**
	 * A new extension socket connected; its hello assigns (or reuses) a browser instance.
	 * `extensionId` is the Chrome extension id its upgrade's `Origin` named, if any.
	 */
	extConnected(socket: RelaySocket, extensionId?: string): void {
		if (extensionId) this.#socketExtensionId.set(socket, extensionId);
		this.#log("extension socket connected");
	}

	extClosed(socket: RelaySocket): void {
		this.#earlyEvents.delete(socket);
		this.#earlyDropped.delete(socket);
		this.#socketExtensionId.delete(socket);
		const instanceId = this.#socketInstance.get(socket);
		if (instanceId === undefined) return;
		this.#socketInstance.delete(socket);
		const inst = this.#instances.get(instanceId);
		if (!inst || inst.socket !== socket) return;
		inst.socket = null;
		inst.goneSince = Date.now();
		inst.updating = false;
		inst.busy = false;
		this.#loseSocket(inst, socket, "it closed", 0);
		// Keep the instance's tabs listed (the browser may reconnect), but drop
		// debugger state: the attachment died with the service worker.
		for (const tab of this.#tabs.values()) {
			if (tab.instanceId !== instanceId) continue;
			tab.attached = false;
			this.#resetRuntime(tab);
			// The extension dissolves omp groups on disconnect (or died along
			// with them); grouping state is unknowable until the next hello.
			this.#dissolveGroup(tab);
			// The screencasts ended with the attachment; the overlay is mounted again at the next hello.
			tab.overlayMounted = false;
			tab.screencasts.clear();
		}
		this.#groupQueue = this.#groupQueue.filter(entry => entry.tab.instanceId !== instanceId);
	}

	extMessage(socket: RelaySocket, raw: string): void {
		if (this.#earlyEvents.get(socket) === null) return;
		let msg: ExtToRelayMessage;
		try {
			msg = JSON.parse(raw) as ExtToRelayMessage;
		} catch {
			this.#log("dropping malformed extension message");
			return;
		}
		if (msg.t === "hello") {
			this.#onHello(socket, msg);
			return;
		}
		const instanceId = this.#socketInstance.get(socket);
		if (instanceId === undefined) {
			if (isEarlyEvent(msg)) this.#keepEarlyEvent(socket, msg);
			return;
		}
		this.#onExtMessage(socket, instanceId, msg);
	}

	/**
	 * A message from `socket`, which a hello made the socket of instance `instanceId`. `hello` is the token of the hello
	 * that replays it from before that hello, or 0 for a live message.
	 */
	#onExtMessage(
		socket: RelaySocket,
		instanceId: string,
		msg: Exclude<ExtToRelayMessage, { t: "hello" }>,
		hello = 0,
	): void {
		const inst = this.#instances.get(instanceId);
		if (!inst || inst.socket !== socket) return;
		switch (msg.t) {
			case "rpcResult": {
				const key = `${instanceId}:${msg.id}`;
				const pending = this.#pendingRpc.get(key);
				if (!pending) {
					const late = this.#lateRpc.get(key);
					if (!late) return;
					this.#lateRpc.delete(key);
					clearTimeout(late.timer);
					if (msg.ok) late.onResult(msg.result);
					if (this.#conns.size === 0) void this.#updateIdleExtensions();
					return;
				}
				this.#pendingRpc.delete(key);
				clearTimeout(pending.timer);
				if (msg.ok) pending.resolve(msg.result);
				else pending.reject(new Error(msg.error ?? "extension rpc failed"));
				return;
			}
			case "cdpEvent":
				this.#onCdpEvent(tabKeyOf(inst.code, msg.tabId), msg.sessionId, msg.method, msg.params);
				return;
			case "detached":
				this.#onTabDetached(
					tabKeyOf(inst.code, msg.tabId),
					msg.reason,
					msg.relayInitiated === true,
					typeof msg.url === "string" ? msg.url : undefined,
					hello > 0,
				);
				return;
			case "framesHidden":
				this.#onFramesHidden(tabKeyOf(inst.code, msg.tabId), msg.frames);
				return;
			case "tabCreated":
			case "tabUpdated":
				this.#onTabUpsert(msg.tab, instanceId, { replaying: hello > 0, hello });
				return;
			case "tabRemoved": {
				// Chrome gives no other tab this id in this run: no later cleanup may act for the key.
				inst.removedTabIds.add(msg.tabId);
				const key = tabKeyOf(inst.code, msg.tabId);
				this.#endCleanupAuthority(key);
				this.#onTabRemoved(key);
				return;
			}
			case "download":
				this.#onDownload(inst, msg.download, msg.tabId);
				return;
			case "call":
				void this.#answerCall(socket, msg.id, msg.call);
				return;
			case "busy": {
				const wasBusy = inst.busy;
				inst.busy = msg.busy === true;
				// The update the work deferred may go ahead now, once nothing else holds it back.
				if (wasBusy && !inst.busy && this.#conns.size === 0) void this.#updateIdleExtensions();
				return;
			}
		}
	}

	/**
	 * Keep an event `socket` sent before its hello. At {@link EARLY_EVENTS_MAX} held events, close a socket whose host
	 * links again; on a link its host never opens again, drop the held events into the socket's counts instead.
	 */
	#keepEarlyEvent(socket: RelaySocket, event: EarlyEvent): void {
		let early = this.#earlyEvents.get(socket) ?? [];
		if (early.length >= EARLY_EVENTS_MAX && socket.relinks !== false) {
			this.#earlyEvents.set(socket, null);
			this.#log("closing extension socket", { reason: `${EARLY_EVENTS_MAX} events and no hello` });
			socket.close();
			return;
		}
		if (early.length >= EARLY_EVENTS_MAX) {
			const dropped = this.#earlyDropped.get(socket) ?? {
				tabEvents: 0,
				otherEvents: 0,
				removedTabIds: new Set<number>(),
			};
			let tabEvents = 0;
			for (const held of early) {
				if (!isTabEvent(held)) continue;
				tabEvents++;
				if (held.t === "tabRemoved") dropped.removedTabIds.add(held.tabId);
			}
			const otherEvents = early.length - tabEvents;
			dropped.tabEvents += tabEvents;
			dropped.otherEvents += otherEvents;
			this.#earlyDropped.set(socket, dropped);
			this.#log("dropping early extension events", {
				reason: `${EARLY_EVENTS_MAX} events and no hello on a link its host never opens again`,
				tabEvents,
				otherEvents,
			});
			early = [];
		}
		early.push(event);
		this.#earlyEvents.set(socket, early);
	}

	/**
	 * Apply the events `socket` sent before its hello, in the order they came, except its first `superseded` tab events.
	 * The extension sent those before it read the hello's `tabs`, which already shows them: applied over it, they would
	 * bring back a tab closed since, or an old URL. The later ones describe changes `tabs` may lack, and the debugger
	 * events come from attachments that outlived the extension's previous socket. Hidden-frame and download reports,
	 * which `tabs` never carries, are never skipped: they apply in send order with the debugger events. An older
	 * extension's hello has no count: then every event applies. The tab events the bound dropped
	 * ({@link EARLY_EVENTS_MAX}) came before every held one, so they take the first of the count; a removal among them
	 * is recorded first, and the relay logs the dropped events `tabs` does not show. The hello whose token is `hello`
	 * runs this after its attachment bookkeeping and before it retires anything, so the sessions of the tabs its list
	 * omits or shows discarded, and the children of a tab it shows unattached, still get their events. Each event
	 * replays under that token, so an object a replayed report creates counts as that hello's.
	 */
	#applyEarlyEvents(socket: RelaySocket, superseded = 0, hello: number): void {
		const early = this.#earlyEvents.get(socket);
		const dropped = this.#earlyDropped.get(socket);
		const instanceId = this.#socketInstance.get(socket);
		this.#earlyEvents.delete(socket);
		this.#earlyDropped.delete(socket);
		if (!early || instanceId === undefined) return;
		const inst = this.#instances.get(instanceId);
		if (!inst || inst.socket !== socket) return;
		let skip = superseded;
		if (dropped) {
			// Chrome removed these ids in the adopted lifetime, inside the count or past it, as for a skipped removal.
			for (const tabId of dropped.removedTabIds) {
				inst.removedTabIds.add(tabId);
				this.#endCleanupAuthority(tabKeyOf(inst.code, tabId));
			}
			skip = Math.max(0, superseded - dropped.tabEvents);
			const tabEvents = Math.max(0, dropped.tabEvents - superseded);
			if (tabEvents > 0 || dropped.otherEvents > 0) {
				this.#log("lost early extension events", {
					reason: `dropped at the bound of ${EARLY_EVENTS_MAX} events before the hello, which does not show them; dropped removals are kept`,
					tabEvents,
					otherEvents: dropped.otherEvents,
				});
			}
		}
		for (const event of early) {
			if (skip > 0 && isTabEvent(event)) {
				skip--;
				// Supersession replaces tab state, not the fact that Chrome removed this id in the adopted lifetime.
				// Keep recipients until the remaining debugger events have replayed.
				if (event.t === "tabRemoved") {
					inst.removedTabIds.add(event.tabId);
					this.#endCleanupAuthority(tabKeyOf(inst.code, event.tabId));
				}
				continue;
			}
			this.#onExtMessage(socket, instanceId, event, hello);
		}
	}

	/** Answer a side-panel call on the socket that made it; a failure answers with its message. */
	async #answerCall(socket: RelaySocket, id: number, call: PanelCall): Promise<void> {
		let reply: RelayToExtMessage;
		try {
			reply = {
				t: "callResult",
				id,
				ok: true,
				result: await this.#runCall(call),
			};
		} catch (err) {
			reply = {
				t: "callResult",
				id,
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}
		socket.send(JSON.stringify(reply));
	}

	async #runCall(call: PanelCall): Promise<PanelCollabHost[] | { url: string } | PanelInstall[] | PanelPastSession[]> {
		switch (call?.op) {
			case "collabHosts":
				return (await this.#panelSources.listHosts()).map(panelCollabHost);
			case "collabLink":
				if (typeof call.instanceId !== "string") throw new Error("collabLink requires the host's instanceId");
				return { url: await this.#panelSources.controlLink(call.instanceId) };
			case "installs":
				return await this.#panelSources.installs();
			case "pastSessions":
				if (!Array.isArray(call.cwds) || !call.cwds.every(cwd => typeof cwd === "string"))
					throw new Error("pastSessions requires the cwds to list");
				return await this.#panelSources.pastSessions(call.cwds);
			default:
				throw new Error(`unknown panel call ${JSON.stringify(call)}`);
		}
	}

	#onHello(socket: RelaySocket, msg: Extract<ExtToRelayMessage, { t: "hello" }>): void {
		// Hellos without an instance id (legacy extension builds) share one anon
		// instance and keep the historical latest-wins replacement semantics.
		const instanceId = typeof msg.instanceId === "string" && msg.instanceId.length > 0 ? msg.instanceId : "anon";
		const browserSession = typeof msg.browserSession === "string" ? msg.browserSession : "";
		const code = instanceCode(instanceId, browserSession);
		// This hello's token: it names the objects this hello creates and the loss of a socket it replaces.
		const hello = ++this.#helloSeq;
		let inst = this.#instances.get(instanceId);
		if (!inst) {
			inst = {
				instanceId,
				code,
				socket: null,
				info: null,
				goneSince: null,
				reconnected: null,
				browserSession,
				extensionId: null,
				updating: false,
				updateGeneration: 0,
				busy: false,
				removedTabIds: new Set(),
			};
			this.#instances.set(instanceId, inst);
		} else if (inst.socket && inst.socket !== socket) {
			// Same browser reconnected (service-worker restart): retire the old socket. Debugger-derived state dies with
			// the old attachment; the hello's attachedTabIds reconciliation runs right after. The extension dissolved its
			// omp groups with the old socket, so a dissolved group is no user opt-out: claimed tabs regroup below.
			const old = inst.socket;
			this.#loseSocket(inst, old, "a new socket replaced it", hello);
			for (const tab of this.#tabs.values()) {
				if (tab.instanceId !== instanceId) continue;
				this.#resetRuntime(tab);
				this.#dissolveGroup(tab);
			}
			this.#groupQueue = this.#groupQueue.filter(entry => entry.tab.instanceId !== instanceId);
			this.#socketInstance.delete(old);
			old.close();
		}
		if (inst.code !== code) {
			// The browser restarted, and Chrome reuses tab ids. End the previous run's physical work and its duty to
			// release, and publish the new run before retiring the previous run's targets and queued closes, so no old
			// trigger or callback acts in the new run, also on this same socket; forget its removed ids.
			const previous = inst.code;
			this.#invalidateRun(previous);
			inst.code = code;
			for (const [key, tab] of this.#tabs) {
				if (tab.instanceId === instanceId) this.#onTabRemoved(key);
			}
			for (const key of this.#closeOnHello.keys()) {
				if (key.startsWith(`${previous}:`)) this.#closeOnHello.delete(key);
			}
			inst.removedTabIds.clear();
		}
		inst.browserSession = browserSession;
		// A hello that names no browser run cannot tell a restart from a reconnect: a removal it reported holds for its
		// own socket only, since a later socket's browser may give a new tab the same id.
		if (!browserSession && inst.socket !== socket) inst.removedTabIds.clear();
		inst.socket = socket;
		inst.goneSince = null;
		inst.reconnected?.resolve();
		inst.reconnected = null;
		this.#socketInstance.set(socket, instanceId);
		inst.extensionId = this.#socketExtensionId.get(socket) ?? null;
		inst.updating = false;
		// A new socket starts idle; a busy extension says so right after its hello.
		inst.busy = false;
		inst.info = {
			userAgent: msg.userAgent,
			browserVersion: msg.browserVersion,
			discardedTabsProtocol: msg.discardedTabsProtocol,
			ompVersion: typeof msg.ompVersion === "string" ? msg.ompVersion : undefined,
			ompBuild: typeof msg.ompBuild === "string" ? msg.ompBuild : undefined,
			reloadProtocol: msg.reloadProtocol,
			downloadsProtocol: msg.downloadsProtocol,
			overlayProtocol: msg.overlayProtocol,
			panelProtocol: msg.panelProtocol,
		};
		this.#lastHelloInstance = instanceId;
		// The hello GC is scoped to this instance: another browser's tabs are
		// untouched, which is what lets Chrome and Edge share one relay.
		const seen = new Set<number>();
		const attachedNow = new Set(msg.attachedTabIds);
		const known = new Set<string>();
		for (const tab of this.#tabs.values()) if (tab.instanceId === instanceId) known.add(tab.tabKey);
		for (const snap of msg.tabs) {
			seen.add(snap.tabId);
			this.#onTabUpsert(snap, instanceId, { silent: true, hello });
		}
		// Keep omitted tabs' sessions until the events sent before the hello reach them. Omission retires current state,
		// but only an explicit tabRemoved frame prevents a later live report from restoring the tab.
		const omitted: string[] = [];
		for (const [key, tab] of this.#tabs) {
			if (tab.instanceId !== instanceId || seen.has(tab.tabId)) continue;
			tab.omittedClosing = true;
			omitted.push(key);
		}
		// First the attachment bookkeeping, which retires nothing: a detach the extension sent after its ownership probe,
		// replayed below, then still wins over the hello's `attachedTabIds`. A same-socket hello keeps a still-running
		// attach and its discard cancellation; only a lost socket's attempt is over.
		const listed: TabState[] = [];
		for (const tab of this.#tabs.values()) {
			if (tab.instanceId !== instanceId) continue;
			// The extension took its overlays down with its socket, or this one draws none: a replayed detach unmounts
			// nothing, and claimed tabs mount anew below.
			tab.overlayMounted = false;
			if (!seen.has(tab.tabId)) continue;
			listed.push(tab);
			tab.attached = attachedNow.has(tab.tabId);
			if (tab.attempt && tab.attempt.socket !== socket) tab.attempt = null;
		}
		// Then the events sent before the hello, while every session and child they were sent to is still there.
		this.#applyEarlyEvents(socket, msg.tabEventsBeforeSnapshot, hello);
		// Only then retire listed targets that replay removed or made unavailable, without a debugger-detached notice
		// for a hidden snapshot survivor. Counted removals also override a stale listed snapshot.
		for (const tab of listed) {
			if (this.#tabs.get(tab.tabKey) !== tab) continue;
			if (inst.removedTabIds.has(tab.tabId)) {
				this.#onTabRemoved(tab.tabKey);
				continue;
			}
			if (!tab.attached) this.#forgetChildren(tab);
			if (tab.discarded || !this.#eligible(tab)) {
				// Retire held sessions now; revival will reannounce and attach the tab.
				this.#retractTab(tab);
				this.#detachIfUnheld(tab);
			}
		}
		for (const key of omitted) {
			// A replayed report this hello accepted restored the key; a replayed removal already retired it.
			const retired = this.#tabs.get(key);
			if (!retired?.omittedClosing) continue;
			// Retirement ends its sessions' switch demand without switching anything off: until a repair, an
			// attachment the key still carries may apply what they had on.
			if (retired.attached) {
				for (const conn of this.#conns.values()) {
					for (const ref of conn.sessions.values()) {
						if (ref.tabKey === key) for (const method of ref.switches) this.#markSwitch(key, method);
					}
				}
			}
			this.#onTabRemoved(key);
			// Omission proves no close: release an attachment the key still carries, once nothing else needs it.
			const entry = this.#keys.get(key);
			if (entry?.candidate) this.#cleanupKey(entry);
		}
		// Close the tabs whose close failed while this browser was offline, unless the user closed them meanwhile, the
		// id now names another page, or the key's object is neither the one the close was for nor one this hello
		// restored: another owner's tab. Each retry is this hello's own operation.
		for (const [key, intent] of this.#closeOnHello) {
			if (!key.startsWith(`${inst.code}:`)) continue;
			this.#closeOnHello.delete(key);
			const closed = this.#tabs.get(key);
			if (closed && closed.url === intent.url && (closed === intent.owner || closed.restoredBy === hello)) {
				void this.#closeTab(key, closed.tabId, this.#helloAuthority(inst, socket, closed), intent.url).catch(
					() => undefined,
				);
			}
		}
		// Reconcile every final survivor, not just a globally new tab or an interrupted attach. Discovery knowledge,
		// automatic offers and retained physical holder demand have independent lifetimes.
		for (const tab of this.#tabs.values()) {
			if (tab.instanceId !== instanceId || tab.discarded) continue;
			if (!tab.closing && this.#eligible(tab)) {
				const auth = this.#helloAuthority(inst, socket, tab);
				// A surviving attachment may retain switches a departed client could not turn off. An attachment first
				// seen by this relay may retain switches from clients this relay never knew.
				if (!known.has(tab.tabKey)) for (const method of TAB_WIDE_SWITCHES) this.#markSwitch(tab.tabKey, method);
				if (tab.attached) {
					// Repair behind each switch's tail: a send the lost socket cut off marks itself unsettled only
					// when its rejection runs, after this hello, and an owner's rollback runs before the repair
					// reads the demand.
					for (const method of TAB_WIDE_SWITCHES) {
						if (
							this.#unsettledSwitches.get(tab.tabKey)?.has(method) ||
							this.#switchTransitions.has(switchKey(tab.tabKey, method))
						)
							this.#sendSwitch(tab.tabKey, method, undefined, auth);
					}
				} else {
					// A new attachment starts without the switches; restoring one sends those still wanted.
					this.#unsettledSwitches.delete(tab.tabKey);
				}
				// Socket close clears attached, not the sessions that still demand it. Restore those sessions' physical
				// attachment without replacing their ids or depending on an interrupted-attempt record.
				if (!tab.attached && this.#sessionHolders(tab.tabKey).length > 0) void this.#reattachHeld(tab, auth);
				this.#announceTab(tab);
			}
			if (this.#claimed(tab.tabKey)) this.#mountOverlay(tab);
		}
		this.#syncGrouping();
		this.#log("extension connected", {
			instanceId,
			tabs: msg.tabs.length,
			version: msg.browserVersion,
			omp: inst.info.ompVersion,
		});
		this.#maybeUpdateExtension(inst);
	}

	// ---- extension self-update ------------------------------------------------

	/**
	 * The older omp version this extension runs, when the relay may replace it: the extension reloads on request,
	 * its script carries an omp version older than this relay's, its socket named its Chrome id, and the relay has
	 * not already reloaded it from that version (a reload that brings the same version back must not loop).
	 */
	#outdatedReloadable(inst: ExtInstance): string | null {
		const ompVersion = inst.info?.ompVersion ?? "";
		if (inst.info?.reloadProtocol !== EXTENSION_RELOAD_PROTOCOL_VERSION || !inst.extensionId) return null;
		if (!isOmpVersion(ompVersion) || !isOlderOmpVersion(ompVersion, VERSION)) return null;
		return this.#updateTried.get(inst.instanceId)?.has(ompVersion) ? null : ompVersion;
	}

	/**
	 * Why reloading this extension now would cost someone something, or null. A reload drops the extension's
	 * socket and every debugger attachment it holds, so it waits for no CDP client to be connected (no claimed
	 * tab, no held session) and none of the extension's tabs to be attached, attaching or detaching, a retired tab's
	 * physical attach or release included. It also waits out the extension's calls in flight and the tab closes queued
	 * for its next hello: the reloaded extension reports a new browser session, which retires the target ids they name,
	 * so a tab omp opened would stay open. And it waits while the extension reports itself busy: a reload would end its
	 * panel turn or recording.
	 */
	#reloadBlocker(inst: ExtInstance): string | null {
		if (!inst.socket) return "disconnected";
		if (inst.busy) return "extension busy";
		if (this.#conns.size > 0) return "CDP clients connected";
		for (const tab of this.#tabs.values()) {
			if (tab.instanceId === inst.instanceId && (tab.attached || tab.attempt || tab.detaching)) {
				return "tabs attached";
			}
		}
		for (const entry of this.#keys.values()) {
			if (!entry.key.startsWith(`${inst.code}:`)) continue;
			if (entry.attaches.size > 0 || entry.committed || entry.releases.size > 0) return "tabs attached";
		}
		// A call past its timeout whose late result still closes what it made (a tab created after omp gave up) counts.
		for (const key of [...this.#pendingRpc.keys(), ...this.#lateRpc.keys()]) {
			if (key.startsWith(`${inst.instanceId}:`)) return "extension calls pending";
		}
		for (const key of this.#closeOnHello.keys()) {
			if (key.startsWith(`${inst.code}:`)) return "tab closes queued";
		}
		return null;
	}

	/**
	 * Re-run the update checks for every connected extension, e.g. after `omp browser-relay install` rewrote their
	 * folders: each reloads into its folder's files once idle.
	 */
	recheckExtensions(): void {
		for (const inst of this.#instances.values()) this.#maybeUpdateExtension(inst);
	}

	/**
	 * Rewrite an outdated extension's files to this omp's and ask it to reload, when that costs nothing; otherwise
	 * reload it into its folder when that holds another build ({@link RelayBridgeInstalledStamp}).
	 */
	#maybeUpdateExtension(inst: ExtInstance): void {
		const updateExtension = this.#updateExtension;
		if (inst.updating) return;
		const from = updateExtension ? this.#outdatedReloadable(inst) : null;
		if (!updateExtension || from === null) {
			this.#maybeReloadIntoInstalled(inst);
			return;
		}
		const busy = this.#reloadBlocker(inst);
		if (busy !== null) {
			this.#log("extension update deferred", {
				instanceId: inst.instanceId,
				from,
				reason: busy,
			});
			return;
		}
		const socket = inst.socket!;
		const generation = ++inst.updateGeneration;
		// Not ready while the files change: a client waits for the reloaded extension instead of connecting.
		inst.updating = true;
		void updateExtension(inst.extensionId!)
			.catch(err => {
				this.#log("extension update failed", {
					error: err instanceof Error ? err.message : String(err),
				});
				return false;
			})
			.then(updated => {
				// A hello or socket close since then ended this update, or a later launch replaced it.
				if (inst.socket !== socket || !inst.updating || inst.updateGeneration !== generation) return;
				// A client may have connected or a tab attached while the files were written.
				const busy = updated ? this.#reloadBlocker(inst) : "files not rewritten";
				if (busy !== null) {
					inst.updating = false;
					this.#log("extension update stopped", {
						instanceId: inst.instanceId,
						from,
						reason: busy,
					});
					return;
				}
				this.#reload(inst, socket, from, VERSION);
			});
	}

	/**
	 * Reload an extension whose folder holds other files than it runs, typically a source checkout's rebuild that
	 * `omp browser-relay install` or omp's startup sync wrote at the same omp version. Never writes files itself, so
	 * relays from two checkouts cannot take turns rewriting a folder.
	 */
	#maybeReloadIntoInstalled(inst: ExtInstance): void {
		const lookup = this.#installedStamp;
		const { info, socket, extensionId, instanceId } = inst;
		if (!lookup || !info || !socket || !extensionId || this.#stampChecks.has(instanceId)) return;
		if (info.reloadProtocol !== EXTENSION_RELOAD_PROTOCOL_VERSION) return;
		const running = `${info.ompVersion ?? "unstamped"}+${info.ompBuild ?? "unbuilt"}`;
		if (this.#updateTried.get(instanceId)?.has(running) || this.#reloadBlocker(inst) !== null) return;
		this.#stampChecks.add(instanceId);
		void lookup(extensionId)
			.catch(err => {
				this.#log("installed extension lookup failed", {
					error: err instanceof Error ? err.message : String(err),
				});
				return null;
			})
			.then(installed => {
				this.#stampChecks.delete(instanceId);
				if (!installed || inst.socket !== socket || inst.updating) return;
				if (installed.ompVersion === info.ompVersion && installed.ompBuild === (info.ompBuild ?? null)) return;
				const busy = this.#reloadBlocker(inst);
				if (busy !== null) {
					this.#log("extension reload deferred", {
						instanceId,
						from: running,
						reason: busy,
					});
					return;
				}
				this.#reload(inst, socket, running, `${installed.ompVersion}+${installed.ompBuild ?? "unbuilt"}`);
			});
	}

	/** Ask an idle extension to reload into the files on disk, never twice from the same running build. */
	#reload(inst: ExtInstance, socket: RelaySocket, from: string, to: string): void {
		const tried = this.#updateTried.get(inst.instanceId) ?? new Set<string>();
		tried.add(from);
		this.#updateTried.set(inst.instanceId, tried);
		socket.send(JSON.stringify({ t: "reload" } satisfies RelayToExtMessage));
		this.#log("extension reloading into update", {
			instanceId: inst.instanceId,
			from,
			to,
		});
		// Retire the socket now, as if the reload had closed it: nothing new may reach a browser that is
		// about to drop its socket and attachments. An extension that ignored the request redials.
		socket.close();
		this.extClosed(socket);
	}

	/**
	 * With no CDP client left, once every tab's attach and detach has settled (their cleanup included, which can start
	 * another detach), and the physical attaches and releases of tabs since retired: update the extensions that were
	 * kept busy. Work already awaited is not awaited twice; its own RPC retries the update when it settles.
	 */
	async #updateIdleExtensions(): Promise<void> {
		const awaited = new Set<Promise<unknown>>();
		for (;;) {
			const busy: Array<Promise<unknown>> = [];
			const add = (work: Promise<unknown> | null | undefined): void => {
				if (work && !awaited.has(work)) {
					awaited.add(work);
					busy.push(work);
				}
			};
			for (const tab of this.#tabs.values()) add(tab.attempt?.waiter ?? tab.detaching);
			for (const entry of this.#keys.values()) {
				for (const sent of entry.attaches) add(sent.done);
				add(entry.committed?.settled.promise);
				for (const release of entry.releases) add(release.done);
			}
			if (busy.length === 0) break;
			await Promise.all(busy);
		}
		if (this.#conns.size > 0) return;
		for (const inst of this.#instances.values()) this.#maybeUpdateExtension(inst);
	}

	// ---- downstream (puppeteer) lifecycle -------------------------------------

	/**
	 * Register a downstream CDP websocket; returns the connection id. `claim` is the target the connecting omp tab
	 * worker drives (`/cdp?claim=`), claimed before puppeteer sends anything to it.
	 */
	cdpConnected(socket: RelaySocket, claim?: string): number {
		const conn = new CdpConnection(++this.#connSeq, socket);
		this.#conns.set(conn.id, conn);
		this.#log("cdp client connected", { conn: conn.id });
		const parsed = claim ? parseTargetId(claim) : null;
		const tab = parsed ? this.#tabs.get(parsed.key) : undefined;
		if (tab) {
			// Chrome refused the tab over what its page holds: another extension's frame, which the extension may
			// empty once the tab is claimed, or Chrome's PDF viewer, which the tab may have left meanwhile. The worker
			// claiming it tries again. Cleared before the claim, which groups only an eligible tab.
			const pageRefusal = tab.refusal !== undefined && tab.refusalByPage;
			if (pageRefusal) {
				tab.refusal = undefined;
				// Every lift of a refusal advances the generation, so no answer of an earlier one sets it again. Today no
				// attach answer of the tab is in flight at a claim, because attempts join, so this changes no outcome.
				tab.attachGeneration++;
			}
			this.#claimTab(conn, tab.tabKey);
			if (pageRefusal && this.#eligible(tab) && !tab.discarded) this.#announceTab(tab);
		}
		return conn.id;
	}

	cdpClosed(connId: number): void {
		const conn = this.#conns.get(connId);
		if (!conn) return;
		this.#conns.delete(connId);
		this.#downloadOwners.release(connId);
		const letGoAt = Date.now();
		for (const tabKey of new Set([...conn.claims, ...[...conn.sessions.values()].map(ref => ref.tabKey)])) {
			if (this.#tabDrivers(tabKey).length === 0) this.#tabsLetGo.set(tabKey, letGoAt);
		}
		const touched = new Set<string>();
		for (const ref of conn.sessions.values()) touched.add(ref.tabKey);
		const departed = [...conn.sessions.values()];
		conn.sessions.clear();
		conn.announcedTabs.clear();
		conn.offeredTabs.clear();
		const armedTabs = new Set<string>();
		for (const ref of departed) {
			this.#releaseSwitches(ref);
			if (ref.autoAttach) armedTabs.add(ref.tabKey);
		}
		for (const tabKey of armedTabs) this.#releaseAutoAttach(tabKey);
		// Tabs this client claimed leave the omp group unless another claimant
		// remains — session holders don't count: the long-lived registry
		// connection holds sessions on every tab without driving any of them.
		for (const tabId of conn.claims) {
			const tab = this.#tabs.get(tabId);
			if (tab) this.#syncTabGrouping(tab);
			// The last claim on the tab went: nobody drives it, so nothing draws on it.
			if (tab && !this.#claimed(tab.tabKey)) this.#unmountOverlay(tab);
		}
		conn.claims.clear();
		for (const tab of this.#tabs.values()) this.#endScreencasts(tab, key => key.startsWith(`${conn.id} `));
		// Drop the debugger (and its infobar) from tabs nobody drives anymore: a current decision per touched key.
		for (const tabKey of touched) {
			const tab = this.#tabs.get(tabKey);
			if (tab) this.#detachIfUnheld(tab);
		}
		this.#log("cdp client closed", { conn: connId });
		if (this.#conns.size === 0) void this.#updateIdleExtensions();
	}

	cdpMessage(connId: number, raw: string): void {
		const conn = this.#conns.get(connId);
		if (!conn) return;
		let msg: CdpCommand;
		try {
			msg = JSON.parse(raw) as CdpCommand;
		} catch {
			return;
		}
		if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
		void this.#handleCdpCommand(conn, msg).catch(err => {
			this.#replyError(conn, msg, err instanceof Error ? err.message : String(err));
		});
	}

	// ---- command routing -------------------------------------------------------

	async #handleCdpCommand(conn: CdpConnection, msg: CdpCommand): Promise<void> {
		const sessionId = msg.sessionId;
		if (!sessionId) {
			await this.#handleBrowserCommand(conn, msg);
			return;
		}
		const ref = conn.sessions.get(sessionId);
		if (ref?.kind === "tab") {
			this.#handleTabSessionCommand(conn, msg, ref);
			return;
		}
		if (ref?.kind === "page") {
			await this.#handlePageSessionCommand(conn, msg, sessionId, ref);
			return;
		}
		const realTabKey = this.#realSessionTabs.get(sessionId);
		if (realTabKey !== undefined && conn.childParents.has(sessionId)) {
			// The saved announcement names its connection, its parent child session and the tab it belongs to: each is
			// checked again before the announcement mutates or sends anything.
			const realTab = this.#tabs.get(realTabKey);
			const announce =
				realTab && msg.method === "Target.setAutoAttach" && msg.params?.autoAttach === true
					? () => this.#announceChildren(conn, realTab, sessionId, sessionId)
					: undefined;
			await this.#forwardToTab(conn, msg, realTabKey, sessionId, announce);
			return;
		}
		this.#replyError(conn, msg, `Unknown session id ${sessionId}`);
	}

	async #handlePageSessionCommand(
		conn: CdpConnection,
		msg: CdpCommand,
		sessionId: string,
		ref: SessionRef,
	): Promise<void> {
		if (msg.method === "Runtime.disable") {
			ref.runtimeState = "disabled";
			ref.runtimeEpoch++;
			ref.runtimeContexts.clear();
			// Abandon any in-flight enable's ownership: a later enable starts fresh
			// rather than joining a cycle that predates this disable.
			ref.runtimeEnabling = null;
			this.#reply(conn, msg, {});
			return;
		}
		if (msg.method !== "Runtime.enable") {
			if (msg.method === "Target.setAutoAttach") {
				// The command's authority is its session's tab as it arrives: queued behind another command of the tab,
				// it reaches no object that replaced that tab meanwhile.
				const auth = this.#sessionAuthority(ref);
				await this.#serializeSwitches(ref.tabKey, "Target.setAutoAttach", async () => {
					if (conn.sessions.get(sessionId) !== ref) {
						this.#replyError(conn, msg, `Unknown session id ${sessionId}`);
						return;
					}
					// Arm before sending: Chrome reports existing children before answering.
					const previous = ref.autoAttach;
					ref.autoAttach = msg.params?.autoAttach === true;
					const announce = () => {
						const current = this.#tabs.get(ref.tabKey);
						const parent = conn.childTargetSessionForTab(ref.tabKey);
						if (current && parent) this.#announceChildren(conn, current, undefined, parent);
					};
					if (!ref.autoAttach && this.#autoAttaches(ref.tabKey)) {
						this.#reply(conn, msg, {});
					} else if (
						!(await this.#forwardToTab(
							conn,
							msg,
							ref.tabKey,
							undefined,
							ref.autoAttach ? announce : undefined,
							auth,
						))
					) {
						ref.autoAttach = previous;
						if (previous && conn.sessions.get(sessionId) !== ref) this.#releaseAutoAttach(ref.tabKey);
						return;
					}
					const tab = this.#tabs.get(ref.tabKey);
					if (tab && !conn.childTargetSessionForTab(ref.tabKey)) this.#forgetConnectionChildren(conn, tab, true);
				});
				return;
			}
			if (isTabWideSwitch(msg.method)) {
				// Every session of a tab shares one debugger attachment, so the switch is tab-wide here: one session
				// switching it off must not undo another's (a pending chooser wait, a background tab's input). The
				// command's authority is its session's tab as it arrives; its queued step reads only current demand.
				const method = msg.method;
				const auth = this.#sessionAuthority(ref);
				await this.#serializeSwitches(ref.tabKey, method, async () => {
					const previous = ref.switches.has(method);
					if (msg.params?.enabled === true) ref.switches.add(method);
					else ref.switches.delete(method);
					const params = {
						...msg.params,
						enabled: this.#switchWanted(ref.tabKey, method),
					};
					if (!(await this.#forwardToTab(conn, { ...msg, params }, ref.tabKey, undefined, undefined, auth))) {
						if (previous) ref.switches.add(method);
						else ref.switches.delete(method);
					}
				});
				return;
			}
			await this.#forwardToTab(conn, msg, ref.tabKey, undefined);
			return;
		}
		// A pipelined duplicate must await the in-flight enable, never ack early:
		// the root cycle may still fail, and success must trail the context replay.
		if (ref.runtimeEnabling) {
			await this.#awaitEnable(conn, msg, ref.runtimeEnabling);
			return;
		}
		if (ref.runtimeState === "enabled") {
			this.#reply(conn, msg, {});
			return;
		}
		const enabling = this.#enableSessionRuntime(conn, sessionId, ref);
		ref.runtimeEnabling = enabling;
		try {
			await this.#awaitEnable(conn, msg, enabling);
		} finally {
			if (ref.runtimeEnabling === enabling) ref.runtimeEnabling = null;
		}
	}

	/** Reply to one `Runtime.enable` command with the shared enable's outcome. */
	async #awaitEnable(conn: CdpConnection, msg: CdpCommand, enabling: Promise<void>): Promise<void> {
		try {
			await enabling;
			this.#reply(conn, msg, {});
		} catch (err) {
			this.#replyError(conn, msg, err instanceof Error ? err.message : String(err));
		}
	}

	/**
	 * Drive the shared root `Runtime.enable` for a session and replay the live
	 * contexts to it. Rejects if the root cycle fails so every joined caller
	 * observes the failure instead of a spurious success.
	 */
	async #enableSessionRuntime(conn: CdpConnection, sessionId: string, ref: SessionRef): Promise<void> {
		const prev = ref.runtimeState;
		const epoch = ++ref.runtimeEpoch;
		ref.runtimeState = "enabled";
		const tab = this.#tabs.get(ref.tabKey);
		if (!tab) {
			ref.runtimeState = prev;
			throw new Error(`No tab ${ref.tabKey}`);
		}
		try {
			await this.#ensureRuntimeEnabled(tab);
			// A disable or newer enable may have taken ownership while the root
			// RPC was in flight; only the latest enable may replay or roll back.
			if (conn.sessions.get(sessionId) === ref && ref.runtimeEpoch === epoch && ref.runtimeState === "enabled") {
				this.#replayRuntimeContexts(conn, sessionId, ref, tab);
			}
		} catch (err) {
			if (ref.runtimeEpoch === epoch) {
				ref.runtimeState = prev;
				ref.runtimeContexts.clear();
			}
			throw err;
		}
	}

	async #ensureRuntimeEnabled(tab: TabState): Promise<void> {
		if (tab.rootRuntimeEnabled) return;
		if (tab.rootRuntimeEnabling) return await tab.rootRuntimeEnabling;

		const enabling = this.#cycleRuntime(tab);
		tab.rootRuntimeEnabling = enabling;
		const generation = tab.runtimeGeneration;
		try {
			await enabling;
			if (tab.runtimeGeneration === generation) tab.rootRuntimeEnabled = true;
		} finally {
			if (tab.rootRuntimeEnabling === enabling) tab.rootRuntimeEnabling = null;
		}
	}

	/**
	 * The root `Runtime.disable` / `Runtime.enable` cycle. Both legs use one authority, taken as the cycle starts; the
	 * enable leg goes out only while no detach reset the root Runtime since, so each command joined to an obsolete cycle
	 * gets an error and no old leg reaches a newer attachment, run or object.
	 */
	async #cycleRuntime(tab: TabState): Promise<void> {
		const auth = this.#tabAuthority(tab, "origin");
		const generation = tab.runtimeGeneration;
		await this.#send(auth, tab, "Runtime.disable");
		const leg = { current: false };
		await this.#send(auth, tab, "Runtime.enable", undefined, undefined, () => {
			leg.current = tab.runtimeGeneration === generation;
			return leg.current;
		});
		if (!leg.current) {
			throw new Error(
				`Runtime.enable on tab ${tab.tabId}: the debugger attachment ended while Runtime was enabling`,
			);
		}
	}

	/**
	 * Run one command on the tab's debugger attachment under `auth`, which the command's operation took before its first
	 * await. One whose answer waits on the page itself (a promise it settles, a navigation it commits) gets
	 * {@link PAGE_BOUND_RPC_TIMEOUT_MS}; any other gets {@link RPC_TIMEOUT_MS}.
	 */
	async #send(
		auth: SendAuthority,
		tab: TabState,
		method: string,
		params?: Record<string, unknown>,
		sessionId?: string,
		commit?: (call: Promise<unknown>) => boolean,
	): Promise<unknown> {
		const pageBound =
			params?.awaitPromise === true || method === "Runtime.awaitPromise" || method === "Page.navigate";
		const timeoutMs = pageBound ? PAGE_BOUND_RPC_TIMEOUT_MS : RPC_TIMEOUT_MS;
		try {
			return await this.#rpc(
				auth,
				{ op: "send", tabId: tab.tabId, sessionId, method, params },
				timeoutMs,
				undefined,
				commit,
			);
		} catch (err) {
			if (!(err instanceof RpcTimeoutError)) throw err;
			throw new Error(`${method} on tab ${tab.tabId}: Chrome sent no answer within ${timeoutMs}ms`, { cause: err });
		}
	}

	#replayRuntimeContexts(conn: CdpConnection, sessionId: string, ref: SessionRef, tab: TabState): void {
		for (const [contextId, params] of tab.runtimeContexts) {
			if (ref.runtimeContexts.has(contextId)) continue;
			ref.runtimeContexts.add(contextId);
			conn.socket.send(
				JSON.stringify({
					sessionId,
					method: "Runtime.executionContextCreated",
					params,
				}),
			);
		}
	}

	/**
	 * Chrome reports a child target once, to the first auto-attach armed over it, so a connection
	 * arming later (a tab worker after the registry connection) is told here of the children already
	 * reported under `parent` (the tab's root when undefined) that it has not heard of. It runs after its command's
	 * await: the connection, the tab it was for and the child session it arms under must all still be current.
	 */
	#announceChildren(conn: CdpConnection, tab: TabState, parent: string | undefined, sessionId: string): void {
		if (this.#conns.get(conn.id) !== conn || this.#tabs.get(tab.tabKey) !== tab) return;
		if (parent !== undefined && (!tab.realSessions.has(parent) || !conn.childParents.has(parent))) return;
		for (const [child, known] of tab.realSessions) {
			if (known.parent !== parent || conn.childParents.has(child)) continue;
			conn.childParents.set(child, sessionId);
			conn.socket.send(
				JSON.stringify({
					sessionId,
					method: "Target.attachedToTarget",
					params: known.event,
				}),
			);
		}
	}

	/**
	 * Forward a command to the tab and reply to it; resolves whether the command succeeded.
	 * `beforeReply` runs on success ahead of the reply. Target lifecycle commands are answered by the
	 * relay's browser handlers instead, which reply (or throw to `cdpMessage`) themselves: they resolve `true`.
	 * `auth` is the command's authority when the caller took it before queueing; else it is taken here, at entry. The
	 * keyed lookup reads only which tab the command reaches now. A tab-wide switch the extension may have applied
	 * before its failure, or one that found the extension offline, stays unsettled for the next reconciliation; one
	 * the fence refused before sending leaves no mark.
	 */
	async #forwardToTab(
		conn: CdpConnection,
		msg: CdpCommand,
		tabKey: string,
		realSessionId: string | undefined,
		beforeReply?: () => void,
		auth?: SendAuthority,
	): Promise<boolean> {
		// Guard rail: a page session must never take the whole browser down.
		if (msg.method === "Browser.close") {
			this.#reply(conn, msg, {});
			return true;
		}
		// Relay-private claim the omp tab worker sends on the page it adopted. A worker of this version claims at
		// connect already (`/cdp?claim=`); one of an older version, sharing this relay, claims only here. Never
		// forwarded — real Chrome rejects the unknown method.
		if (msg.method === "OMP.claimTarget") {
			this.#claimTab(conn, tabKey);
			this.#reply(conn, msg, {});
			return true;
		}
		// Relay-private: what the extension hid in this tab, for the worker driving it.
		if (msg.method === "OMP.takeHiddenFrames") {
			this.#reply(conn, msg, {
				frames: this.#tabs.get(tabKey)?.hiddenFrames.splice(0) ?? [],
			});
			return true;
		}
		const tab = this.#tabs.get(tabKey);
		if (!tab) {
			this.#replyError(conn, msg, `No tab with key ${tabKey}`);
			return false;
		}
		const tabWideSwitch = realSessionId === undefined && isTabWideSwitch(msg.method) ? msg.method : undefined;
		const inst = this.#instances.get(tab.instanceId);
		if (!inst || !inst.socket) {
			if (tabWideSwitch) this.#markSwitch(tabKey, tabWideSwitch);
			this.#replyError(conn, msg, "relay extension is not connected");
			return false;
		}
		// Sent raw, createTarget honors `newWindow` and answers with Chrome's id, which no relay command
		// resolves; close and activate are refused ("Not allowed"). Run them in this tab's browser, where a
		// new tab lands like every relay-created tab: in that browser's current window.
		if (
			msg.method === "Target.createTarget" ||
			msg.method === "Target.closeTarget" ||
			msg.method === "Target.activateTarget"
		) {
			await this.#handleBrowserCommand(conn, msg, tab);
			return true;
		}
		if (this.#readFrontApp && canOpenWindow(msg.method, msg.params)) {
			tab.frontAtInput = Date.now() < this.#keepingFrontUntil ? null : this.#readFrontAtInput(this.#readFrontApp);
		}
		// Taken before any wait, an overlay hide's included.
		const sendAuth = auth ?? this.#tabAuthority(tab, "origin");
		const admission = { sent: false };
		try {
			const result = await this.#sendAroundOverlay(conn, msg, tab, sendAuth, realSessionId, () => {
				admission.sent = true;
				return true;
			});
			const response = (result as Record<string, unknown> | undefined) ?? {};
			// An explicit attach grants ownership even when this connection did not arm auto-attach.
			if (msg.method === "Target.attachToTarget" && msg.sessionId && typeof response.sessionId === "string") {
				conn.childParents.set(response.sessionId, msg.sessionId);
				conn.explicitChildren.add(response.sessionId);
			}
			beforeReply?.();
			this.#reply(conn, msg, response);
			// Chrome acknowledged the input, so the overlay may draw it; only the client driving the tab moves omp's
			// pointer, never one that merely holds a session on it (the registry connection, another tool). It goes on
			// the socket the command went out on, while the tab is still that object.
			if (realSessionId === undefined && tab.overlayMounted && conn.claims.has(tabKey)) {
				const input = overlayInputOf(msg.method, msg.params);
				if (input && !this.#refusal(sendAuth))
					sendAuth.socket?.send(
						JSON.stringify({
							t: "input",
							tabId: tab.tabId,
							input,
						} satisfies RelayToExtMessage),
					);
			}
			return true;
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			// Chrome may have applied the switch before the reply was lost with the socket.
			if (tabWideSwitch && admission.sent) this.#markSwitch(tabKey, tabWideSwitch);
			// Chrome fails the root session's command in flight before it reports the detach. Hold the failure
			// until the detach is reported, so the client gets `OMP.debuggerDetached` first and knows why.
			if (realSessionId === undefined && tab.attached && DETACHED_COMMAND_ERROR.test(message)) {
				await Promise.race([tab.chromeDetach.promise, Bun.sleep(CHROME_DETACH_REPORT_MS)]);
			}
			this.#replyError(conn, msg, message);
			return false;
		}
	}

	/**
	 * Send a client's command to the tab, keeping the page overlay out of what Chrome captures: a screenshot is taken
	 * with the overlay hidden, and a screencast keeps it hidden from its start until it stops.
	 */
	async #sendAroundOverlay(
		conn: CdpConnection,
		msg: CdpCommand,
		tab: TabState,
		auth: SendAuthority,
		realSessionId: string | undefined,
		commit: (call: Promise<unknown>) => boolean,
	): Promise<unknown> {
		const send = () => this.#send(auth, tab, msg.method, msg.params, realSessionId, commit);
		const screencast = `${conn.id} ${msg.sessionId}`;
		switch (msg.method) {
			case "Page.captureScreenshot":
				return await this.#whileOverlayHidden(tab, send);
			case "Page.startScreencast":
				return await this.#whileOverlayHidden(tab, async () => {
					const result = await send();
					if (tab.overlayMounted) tab.screencasts.add(screencast);
					return result;
				});
			case "Page.stopScreencast":
				try {
					return await send();
				} finally {
					this.#endScreencasts(tab, key => key === screencast);
				}
			default:
				return await send();
		}
	}

	/**
	 * Read the app in front of the user with `read` as omp's input reaches a tab, to put it back when that input opens a
	 * window and Chrome brings itself forward to show it. Only where the relay can put it back (macOS).
	 */
	keepFrontAppWith(read: () => FrontApp | null): void {
		this.#readFrontApp = read;
	}

	/**
	 * The app in front of the user now, for omp's input to a tab. A read that throws (a stale native addon without
	 * `macOSFrontApp`) turns the reads off for good, so the input itself still goes out.
	 */
	#readFrontAtInput(read: () => FrontApp | null): { app: FrontApp; at: number } | null {
		try {
			const app = read();
			return app && { app, at: Date.now() };
		} catch (err) {
			this.#readFrontApp = undefined;
			this.#log("could not read the app in front; not holding it in front", {
				error: err instanceof Error ? err.message : String(err),
			});
			return null;
		}
	}

	/**
	 * Hold the app that was in front at omp's last input to `tab`, if that input can have opened the window the tab's
	 * page is opening: Chrome makes itself the active app to show it.
	 */
	#keepFrontApp(tab: TabState): void {
		const front = tab.frontAtInput;
		tab.frontAtInput = null;
		if (!front || Date.now() < this.#keepingFrontUntil || Date.now() - front.at > POPUP_AFTER_INPUT_MS) return;
		const until = Date.now() + KEEP_FRONT_MS;
		this.#keepingFrontUntil = until;
		front.app.keepInFront(KEEP_FRONT_MS).then(
			times => {
				if (times > 0) this.#log("put the user's app back in front", { times });
				if (this.#keepingFrontUntil === until) this.#keepingFrontUntil = 0;
			},
			err => {
				this.#log("could not keep the user's app in front", {
					error: err instanceof Error ? err.message : String(err),
				});
			},
		);
	}

	/**
	 * Record `conn` as a driver of the tab and reconcile grouping. Claims are
	 * explicit (worker adoption or tab creation) rather than inferred from
	 * command traffic: target discovery scans every page with the same
	 * commands a driver sends, so inference would sweep all tabs.
	 */
	#claimTab(conn: CdpConnection, tabKey: string): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab) return;
		if (!conn.claims.has(tabKey)) {
			conn.claims.add(tabKey);
			this.#log("tab claimed", { conn: conn.id, tabKey });
		}
		this.#syncTabGrouping(tab);
		if (!tab.overlayMounted) this.#mountOverlay(tab);
	}

	// ---- page overlay ----------------------------------------------------------

	/**
	 * Mount the page overlay in a claimed tab whose extension draws it: at the claim, and again in each new document
	 * the tab commits. Hidden at once while a capture or screencast runs on the tab.
	 */
	#mountOverlay(tab: TabState): void {
		if (this.#instances.get(tab.instanceId)?.info?.overlayProtocol !== OVERLAY_PROTOCOL_VERSION) return;
		tab.overlayMounted = true;
		void this.#overlayRpc(tab, "mount");
		if (tab.overlayCaptures > 0 || tab.screencasts.size > 0) tab.overlayHidden = this.#overlayRpc(tab, "hide");
	}

	/** Take the page overlay out of a tab nobody drives any more, or whose debugger attachment Chrome ended. */
	#unmountOverlay(tab: TabState): void {
		if (!tab.overlayMounted) return;
		tab.overlayMounted = false;
		tab.screencasts.clear();
		void this.#overlayRpc(tab, "unmount");
	}

	/**
	 * Run `capture` with the tab's mounted overlay hidden: it waits up to {@link OVERLAY_HIDE_WAIT_MS} for the hide to
	 * take effect, then captures anyway, and the last of overlapping captures shows the overlay again.
	 */
	async #whileOverlayHidden<T>(tab: TabState, capture: () => Promise<T>): Promise<T> {
		if (!tab.overlayMounted) return await capture();
		if (tab.overlayCaptures++ === 0 && tab.screencasts.size === 0) tab.overlayHidden = this.#overlayRpc(tab, "hide");
		try {
			await settledWithin(tab.overlayHidden, OVERLAY_HIDE_WAIT_MS);
			return await capture();
		} finally {
			tab.overlayCaptures--;
			this.#showOverlayIfUncaptured(tab);
		}
	}

	/** Forget the screencasts on `tab` whose `<conn id> <session id>` key `ended` matches, showing the overlay after the last. */
	#endScreencasts(tab: TabState, ended: (key: string) => boolean): void {
		let any = false;
		for (const key of tab.screencasts) {
			if (!ended(key)) continue;
			tab.screencasts.delete(key);
			any = true;
		}
		if (any) this.#showOverlayIfUncaptured(tab);
	}

	/** Show the mounted overlay again once no capture or screencast runs on the tab. */
	#showOverlayIfUncaptured(tab: TabState): void {
		if (tab.overlayMounted && tab.overlayCaptures === 0 && tab.screencasts.size === 0) {
			void this.#overlayRpc(tab, "show");
		}
	}

	/**
	 * Ask the tab's extension to `action` its overlay, after the tab's earlier overlay RPCs settle. Settles either way:
	 * a failure (a page the extension may not script, a tab that closed) is logged, and never fails a client's command.
	 * The action keeps the authority it was asked under: queued, it reaches neither a later socket nor an object that
	 * replaced this tab, and is then dropped like one asked while the extension is offline.
	 */
	#overlayRpc(tab: TabState, action: OverlayAction): Promise<void> {
		const auth = this.#tabAuthority(tab, "origin");
		const run = async () => {
			if (this.#refusal(auth) || auth.inst.info?.overlayProtocol !== OVERLAY_PROTOCOL_VERSION) return;
			await this.#rpc(auth, { op: "overlay", tabId: tab.tabId, action }, OVERLAY_RPC_TIMEOUT_MS);
		};
		const done = tab.overlayQueue.then(run).catch(err => {
			this.#log("overlay rpc failed", {
				tabKey: tab.tabKey,
				action,
				error: err instanceof Error ? err.message : String(err),
			});
		});
		tab.overlayQueue = done;
		return done;
	}

	/** True while any downstream connection, other than `except` when given, claims the tab as its drive target. */
	#claimed(tabKey: string, except?: CdpConnection): boolean {
		for (const conn of this.#conns.values()) {
			if (conn !== except && conn.claims.has(tabKey)) return true;
		}
		return false;
	}

	/** Tab pseudo-sessions only exist to satisfy puppeteer's Target hierarchy. */
	#handleTabSessionCommand(conn: CdpConnection, msg: CdpCommand, ref: SessionRef): void {
		switch (msg.method) {
			case "Target.setAutoAttach": {
				const tab = this.#tabs.get(ref.tabKey);
				if (!tab) {
					this.#replyError(conn, msg, `Tab ${ref.tabKey} is gone`);
					return;
				}
				// Emit before replying: puppeteer's TargetManager counts page
				// children attached before the setAutoAttach response resolves.
				const pageSession = this.#mintSession(conn, "page", tab);
				this.#emit(
					conn,
					"Target.attachedToTarget",
					{
						sessionId: pageSession,
						targetInfo: this.#pageInfo(tab, true),
						waitingForDebugger: false,
					},
					msg.sessionId,
				);
				this.#reply(conn, msg, {});
				return;
			}
			case "Runtime.runIfWaitingForDebugger":
				this.#reply(conn, msg, {});
				return;
			case "Target.detachFromTarget": {
				const child = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : undefined;
				if (child) this.#releaseSession(conn, child, msg.sessionId);
				this.#reply(conn, msg, {});
				return;
			}
			default:
				this.#replyError(conn, msg, `'${msg.method}' is not supported on a tab target`, CDP_ERROR_METHOD_NOT_FOUND);
		}
	}

	/** `near`: the tab whose session sent the command; a tab it creates opens in that tab's browser. */
	async #handleBrowserCommand(conn: CdpConnection, msg: CdpCommand, near?: TabState): Promise<void> {
		switch (msg.method) {
			case "Browser.getVersion": {
				this.#reply(conn, msg, {
					protocolVersion: "1.3",
					product: this.#lastHello()?.info?.browserVersion ?? "Chrome/unknown",
					revision: "",
					userAgent: this.#lastHello()?.info?.userAgent ?? "",
					jsVersion: "",
				});
				return;
			}
			case "Target.getBrowserContexts":
				this.#reply(conn, msg, { browserContextIds: [] });
				return;
			case "Target.getTargets": {
				const targetInfos: TargetInfo[] = [];
				for (const tab of this.#tabs.values()) {
					if (this.#eligible(tab)) targetInfos.push(this.#pageInfo(tab, tab.attached));
				}
				this.#reply(conn, msg, { targetInfos });
				return;
			}
			case "Target.setDiscoverTargets": {
				conn.discover = true;
				for (const tab of this.#tabs.values()) {
					if (!this.#eligible(tab) || conn.announcedTabs.has(tab.tabKey)) continue;
					this.#emitTargetInfo(conn, tab, "Target.targetCreated");
				}
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.setAutoAttach": {
				conn.autoAttach = true;
				// Discarded tabs can stall debugger calls. Retract targets already
				// announced by Target.setDiscoverTargets so Puppeteer can connect().
				const offers = [...this.#tabs.values()]
					.filter(tab => this.#eligible(tab) && !tab.discarded && !tab.closing && conn.needsTabOffer(tab.tabKey))
					.map(tab => ({ tab, auth: this.#tabAuthority(tab, "origin"), consumer: newAttachConsumer() }));
				try {
					const outcomes = await Promise.all(
						offers.map(({ tab, auth, consumer }) =>
							this.#attach(tab, auth, consumer, { retryAfterDiscard: true }),
						),
					);
					for (const [index, { tab, consumer }] of offers.entries()) {
						const outcome = outcomes[index];
						// Each captured entry decides for itself: an obsolete object, a lost socket, a send that threw,
						// an attach that got no answer in time or a superseded attempt gives no authority to retire
						// or offer the target now at its key.
						if (this.#tabs.get(tab.tabKey) !== tab || !this.#instances.get(tab.instanceId)?.socket) continue;
						if (
							!outcome.attached &&
							(outcome.socketLost ||
								outcome.stale ||
								outcome.sendFailed ||
								this.#superseded(tab, consumer.attempt))
						)
							continue;
						if (tab.discarded || !this.#eligible(tab)) {
							this.#retractTab(tab);
							this.#detachIfUnheld(tab);
							continue;
						}
						if (tab.attached) this.#emitTabAttached(conn, tab);
					}
					// A fresh decision over the current objects, not the captured ones.
					for (const tab of this.#tabs.values()) {
						if (tab.discarded && this.#eligible(tab)) {
							this.#retractTab(tab);
							this.#detachIfUnheld(tab);
						}
					}
					this.#reply(conn, msg, {});
				} finally {
					for (const { consumer } of offers) this.#decide(consumer);
				}
				return;
			}
			case "Target.attachToTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				const tab = parsed ? this.#tabs.get(parsed.key) : undefined;
				if (!parsed || !tab) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				if (tab.discarded) {
					this.#replyError(conn, msg, `Cannot attach to discarded tab ${tab.tabKey}`);
					return;
				}
				const auth = this.#tabAuthority(tab, "origin");
				// The page the command asked for, for its error: a late read could name a page Chrome never assessed.
				const attemptedUrl = tab.url;
				const consumer = newAttachConsumer();
				try {
					const outcome = await this.#attach(tab, auth, consumer);
					if (!outcome.attached) {
						// Chrome's refusal; or the extension's socket lost before Chrome answered, or a frame that never
						// reached the extension, or got no answer in time, which refuse nothing: the caller can call again.
						// Only this current object's own genuine refusal retires it, for the connections that knew it. The
						// cause is this operation's own, never a refusal read afresh.
						const cause = outcome.cause;
						this.#replyError(
							conn,
							msg,
							`Cannot attach to tab ${tab.tabKey} (${attemptedUrl})${cause ? `: ${cause}` : ""}`,
						);
						if (
							!outcome.socketLost &&
							!outcome.stale &&
							!outcome.sendFailed &&
							this.#currentRefusal(tab, consumer.attempt)
						)
							this.#retractTab(tab);
						return;
					}
					// Chrome answered for an object the relay no longer holds; another may now hold its key. Mint no
					// session from the old object's metadata, and leave the replacement and its attachment alone.
					if (this.#tabs.get(tab.tabKey) !== tab) {
						this.#replyError(
							conn,
							msg,
							`Cannot attach to tab ${tab.tabKey}: it was removed or replaced during the attach`,
						);
						return;
					}
					// The target became hidden while Chrome attached: no session, and the late attachment is released
					// once this command has decided.
					if (tab.discarded || !this.#eligible(tab)) {
						this.#replyError(
							conn,
							msg,
							`Cannot attach to tab ${tab.tabKey}: it became unavailable during the attach`,
						);
						this.#detachIfUnheld(tab);
						return;
					}
					// The client left while Chrome attached: nobody takes this session.
					if (this.#conns.get(conn.id) !== conn) return;
					const sessionId = this.#mintSession(conn, parsed.kind, tab);
					const info = parsed.kind === "tab" ? this.#tabInfo(tab, true) : this.#pageInfo(tab, true);
					this.#emit(conn, "Target.attachedToTarget", { sessionId, targetInfo: info, waitingForDebugger: false });
					this.#reply(conn, msg, { sessionId });
				} finally {
					this.#decide(consumer);
				}
				return;
			}
			case "Target.detachFromTarget": {
				const sessionId = typeof msg.params?.sessionId === "string" ? msg.params.sessionId : undefined;
				if (sessionId) this.#releaseSession(conn, sessionId, undefined);
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.createTarget": {
				const url =
					typeof msg.params?.url === "string" && msg.params.url.length > 0 ? msg.params.url : "about:blank";
				// `nearTargetId` is the relay's own parameter: open in the browser of that tab.
				const affine = near ? undefined : this.#affineInstance(conn, msg.params?.nearTargetId);
				// Its extension may be reconnecting: another browser can be another profile, logged in elsewhere.
				if (affine && !affine.socket) {
					await this.#awaitReconnect(affine);
					if (this.#conns.get(conn.id) !== conn) return;
				}
				const inst = near ? this.#instances.get(near.instanceId) : this.#instanceForNewTab(affine);
				if (!inst || !inst.socket) {
					this.#replyError(conn, msg, "relay extension is not connected");
					return;
				}
				// CDP `background: true` creates the tab without selecting it; an extension that predates `active` ignores it.
				const active = msg.params?.background === true ? false : undefined;
				// The create's authority: this browser, its run and its socket, taken after the reconnect wait and before
				// the create RPC. Its late cleanup and every later check use it, never the instance as it is by then.
				const auth = this.#instanceAuthority(inst, "origin");
				// Chrome can still create the tab after the RPC timed out: close it then, since nobody learns its id.
				const result = (await this.#rpc(auth, { op: "createTab", url, active }, RPC_TIMEOUT_MS, late => {
					const { tab: lateTab } = late as { tab: TabSnapshot };
					const tabId = lateTab.tabId;
					this.#closeTab(tabKeyOf(auth.code, tabId), tabId, { ...auth, tabId }, lateTab.url).catch(err => {
						this.#log("late relay tab close did not complete", {
							tabId,
							error: err instanceof Error ? err.message : String(err),
						});
					});
				})) as { tab: TabSnapshot };
				await this.#settleCreatedTab(conn, msg, auth, result.tab);
				return;
			}
			case "OMP.navigateTab": {
				// Relay-private: move a tab Chrome keeps the debugger out of (its PDF viewer, another extension's page)
				// with Chrome's tab API. The extension reports the tab's updates ahead of its answer, so by the reply
				// the tab's refusal is lifted and it is announced again if the navigation took it somewhere adoptable.
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				const navigated = parsed ? this.#tabs.get(parsed.key) : undefined;
				const action = msg.params?.action;
				const url = msg.params?.url;
				if (!navigated) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				if (action !== "goto" && action !== "back" && action !== "forward" && action !== "reload") {
					this.#replyError(conn, msg, `OMP.navigateTab cannot ${String(action)}`);
					return;
				}
				if (action === "goto" && typeof url !== "string") {
					this.#replyError(conn, msg, "OMP.navigateTab goto requires a url");
					return;
				}
				const requested = typeof msg.params?.timeoutMs === "number" ? msg.params.timeoutMs : RPC_TIMEOUT_MS;
				const timeoutMs = Math.min(Math.max(Math.floor(requested), 1), RPC_TIMEOUT_MS * 3);
				const result = await this.#rpc(
					this.#tabAuthority(navigated, "origin"),
					{
						op: "navigateTab",
						tabId: navigated.tabId,
						action,
						...(typeof url === "string" ? { url } : {}),
						timeoutMs,
					},
					timeoutMs + RPC_TIMEOUT_MS,
				);
				this.#reply(conn, msg, isRecord(result) ? result : {});
				return;
			}
			case "Target.closeTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				if (!parsed) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				const removedTab = this.#tabs.get(parsed.key);
				if (!removedTab) {
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				await this.#closeTab(
					parsed.key,
					removedTab.tabId,
					this.#tabAuthority(removedTab, "origin"),
					removedTab.url,
				);
				this.#reply(conn, msg, { success: true });
				return;
			}
			case "Target.activateTarget": {
				const parsed = typeof msg.params?.targetId === "string" ? parseTargetId(msg.params.targetId) : null;
				const activatedTab = parsed ? this.#tabs.get(parsed.key) : undefined;
				if (parsed && activatedTab) {
					await this.#rpc(this.#tabAuthority(activatedTab, "origin"), {
						op: "activateTab",
						tabId: activatedTab.tabId,
					});
				} else if (near) {
					// Raw, a page session's activate failed; don't turn an unknown id into success there.
					this.#replyError(conn, msg, `No target with id ${String(msg.params?.targetId)}`);
					return;
				}
				this.#reply(conn, msg, {});
				return;
			}
			case "Target.getTargetInfo": {
				const raw = typeof msg.params?.targetId === "string" ? msg.params.targetId : undefined;
				const parsed = raw ? parseTargetId(raw) : null;
				const tab = parsed ? this.#tabs.get(parsed.key) : undefined;
				if (parsed && tab) {
					const info =
						parsed.kind === "tab" ? this.#tabInfo(tab, tab.attached) : this.#pageInfo(tab, tab.attached);
					// Relay-private beside the result: why the tab is withheld, so a client that cannot find it can say.
					// `refusedByUser`: the user cancelled Chrome's debugging bar, which no reattach gets past.
					this.#reply(
						conn,
						msg,
						tab.refusal
							? {
									targetInfo: info,
									refusal: tab.refusal,
									...(tab.refusal === USER_CANCEL_REFUSAL ? { refusedByUser: true } : {}),
								}
							: { targetInfo: info },
					);
					return;
				}
				this.#reply(conn, msg, {
					targetInfo: {
						targetId: "relay-browser",
						type: "browser",
						title: "",
						url: "",
						attached: true,
						canAccessOpener: false,
					} satisfies TargetInfo,
				});
				return;
			}
			case "Browser.close":
				// Never close the user's browser; acknowledge and ignore.
				this.#log("refusing Browser.close from downstream client", {
					conn: conn.id,
				});
				this.#reply(conn, msg, {});
				return;
			// Relay-private download commands of the omp tab worker, on the root session so they work while Chrome keeps
			// the tab detached (a PDF viewer): see `#armDownloads`, `#allowDownloads`.
			case "OMP.armDownloads":
				await this.#armDownloads(conn, msg);
				return;
			case "OMP.allowDownloads":
				await this.#allowDownloads(conn, msg);
				return;
			case "Browser.setDownloadBehavior":
				this.#reply(conn, msg, {});
				return;
			case "Target.createBrowserContext":
				this.#replyError(conn, msg, "Browser contexts are not supported by the omp browser relay");
				return;
			default:
				this.#replyError(conn, msg, `'${msg.method}' wasn't found`, CDP_ERROR_METHOD_NOT_FOUND);
		}
	}

	/**
	 * Answer `Target.createTarget` once Chrome created `snap`, under the create's own authority `auth`: an id its run
	 * removed, a changed run or a lost socket gets one error and no id, and is never upserted, claimed or closed in
	 * another run. Puppeteer waits for the new page's auto-attach, so answer once that settled: a tab Chrome refuses (an
	 * extension debugger policy refuses every tab) would otherwise hold the open for its whole timeout. Only a live
	 * target's id is ever returned. An unreturned created tab is closed by its own key, run and URL: its own object, or,
	 * once its socket was lost, the object the replacing hello restored at the created URL while no client holds it and
	 * no other client claims it. Another owner's tab is never closed.
	 */
	async #settleCreatedTab(
		conn: CdpConnection,
		msg: CdpCommand,
		auth: SendAuthority,
		snap: TabSnapshot,
	): Promise<void> {
		const createdKey = tabKeyOf(auth.code, snap.tabId);
		const createdAuth: SendAuthority = { ...auth, tabId: snap.tabId };
		const refused = this.#refusal(createdAuth);
		if (refused) {
			// The tab closed before Chrome's answer about opening it came, or its browser run ended: no target is left
			// to return.
			if (this.#conns.get(conn.id) !== conn) return;
			const reason =
				refused instanceof StaleSendError && refused.reason === "removed"
					? `The new tab ${createdKey} closed before Chrome finished opening it`
					: `The new tab ${createdKey} is not reachable: ${refused.message}`;
			this.#replyError(conn, msg, reason);
			return;
		}
		// The tab's own events may have come first, and they are newer than Chrome's answer about opening it.
		if (!this.#tabs.has(createdKey)) this.#onTabUpsert(snap, auth.inst.instanceId);
		// The client left while Chrome created the tab (omp gave up on a slow open), so nobody
		// can learn its id to close it later: close it now instead of leaving it in the user's browser.
		if (this.#conns.get(conn.id) !== conn) {
			const present = this.#tabs.get(createdKey);
			await this.#closeTab(createdKey, snap.tabId, { ...createdAuth, tab: present }, present?.url ?? snap.url);
			return;
		}
		// Creating a tab is an explicit act of driving it.
		this.#claimTab(conn, createdKey);
		const created = this.#tabs.get(createdKey);
		if (!created) {
			this.#replyError(conn, msg, `The new tab ${createdKey} closed before Chrome finished opening it`);
			return;
		}
		// What the created tab showed, for a close after its object may have retired.
		const createdUrl = created.url;
		const consumer = newAttachConsumer();
		try {
			// Without automatic attach no attach runs: the created target's current eligibility alone decides.
			let outcome: AttachOutcome = conn.autoAttach
				? await this.#attach(created, { ...createdAuth, tab: created }, consumer)
				: ATTACHED;
			let attempt = consumer.attempt;
			// A newer attempt of this object superseded the joined one: its outcome decides.
			while (
				!outcome.attached &&
				!outcome.socketLost &&
				!outcome.stale &&
				this.#tabs.get(createdKey) === created &&
				created.attempt &&
				created.attempt !== attempt
			) {
				attempt = created.attempt;
				outcome = await attempt.waiter;
			}
			const lifetime = this.#refusal(createdAuth);
			const lost =
				!outcome.attached && outcome.socketLost
					? outcome.cause
					: lifetime instanceof ExtensionSocketLostError
						? lifetime.message
						: undefined;
			let reason: string;
			let closeAuth = createdAuth;
			let closeUrl = createdUrl;
			if (lost !== undefined) {
				// The original socket went first: its cause, never an id. The close below keeps that socket's authority,
				// so it runs on a socket that has replaced it or at the next hello, and only for the tab this create
				// opened: its own object, none, or the object the replacing hello restored at the created URL that no
				// client holds and no other client claims. Another owner's object gets one error, and nothing closed or
				// queued.
				reason = `Cannot attach to the new tab ${createdKey}: ${lost}`;
				// The original socket's first loss: `by` names the hello whose new socket replaced it, 0 when it closed.
				const err = lifetime instanceof ExtensionSocketLostError ? lifetime : undefined;
				const current = this.#tabs.get(createdKey);
				if (!current || current === created) {
					closeAuth = { ...createdAuth, tab: created };
				} else if (
					err !== undefined &&
					err.by > 0 &&
					current.restoredBy === err.by &&
					current.url === createdUrl &&
					this.#sessionHolders(createdKey).length === 0 &&
					!this.#claimed(createdKey, conn)
				) {
					closeAuth = { ...createdAuth, tab: current };
				} else {
					this.#replyError(conn, msg, reason);
					return;
				}
			} else {
				if (lifetime) {
					// Removed while attaching, or its browser run changed: one error, and nothing to close in this run.
					this.#replyError(conn, msg, `Cannot attach to the new tab ${createdKey}: ${lifetime.message}`);
					return;
				}
				const current = this.#tabs.get(createdKey);
				const live = current !== undefined && !current.discarded && this.#eligible(current);
				const departed = this.#conns.get(conn.id) !== conn;
				if (outcome.attached && live && !departed) {
					// The created target, or a live same-run replacement that an old successful attach may return.
					this.#reply(conn, msg, { targetId: pageTargetIdFromKey(createdKey) });
					return;
				}
				if (outcome.attached && live) {
					// The client left during the attach, so nobody learns this tab's id.
					if (current !== created) return; // a live replacement owns the key
					// Decide before the awaited close, so the key's cleanup and its detach do not wait for the close.
					this.#decide(consumer);
					reason = `The client that opened the new tab ${createdKey} left during the attach`;
					closeAuth = { ...createdAuth, tab: current };
					closeUrl = current.url;
				} else {
					const cause = outcome.attached ? undefined : outcome.cause;
					if (current && current !== created) {
						// A replacement owns the key: one error, and nothing done on the old object's behalf.
						this.#replyError(
							conn,
							msg,
							`Cannot attach to the new tab ${createdKey}: it was replaced during the attach`,
						);
						return;
					}
					if (current && live && !outcome.sendFailed) {
						// An older attempt's failure after the tab navigated: the target stays eligible, and usable later.
						this.#replyError(
							conn,
							msg,
							`Cannot attach to the new tab ${createdKey}: ${cause ?? "the attach failed"}`,
						);
						return;
					}
					// The created target is refused, hidden, discarded, or gone with no replacement in its run, or its
					// attach was a frame that never reached the extension, or got no answer in time, which is no refusal;
					// its late unheld attachment is released once this command has decided. Without automatic attach
					// (which, once on, stays on) no attach ran: the target was hidden when Chrome answered the create.
					const refusal =
						current && !outcome.sendFailed && this.#currentRefusal(current, attempt)
							? current.refusal
							: undefined;
					if (refusal !== undefined) {
						// Chrome's text for a tab the omp extension already debugs: another omp session's relay attached it
						// first, through an extension build that predates sharing the attachment between relay links.
						const why = DEBUGGER_ALREADY_ATTACHED.test(refusal)
							? `${refusal.replace(/\.+$/, "")}. The omp extension already debugs this tab for another omp session (a side panel chat or scheduled run), and the build Chrome runs predates sharing a tab between sessions. Reload the omp extension at chrome://extensions once those sessions are idle, or, when the user's session is not needed, open the tab in omp's own browser with app: "own"`
							: refusal;
						reason = `Chrome refused to attach to the new tab: ${why}`;
					} else {
						reason = conn.autoAttach
							? `Cannot attach to the new tab ${createdKey}: ${cause ?? "it became unavailable during the attach"}`
							: `The new tab ${createdKey} became unavailable before Chrome finished opening it`;
					}
					if (current) {
						this.#detachIfUnheld(current);
						closeAuth = { ...createdAuth, tab: current };
						closeUrl = current.url;
					}
				}
			}
			// Nobody learns the unreturned tab's id: close it by its own key and URL, before its one error. A client that
			// left gets no reply.
			await this.#closeTab(createdKey, snap.tabId, closeAuth, closeUrl).catch(() => undefined);
			if (this.#conns.get(conn.id) === conn) this.#replyError(conn, msg, reason);
		} finally {
			this.#decide(consumer);
		}
	}

	// ---- extension events -------------------------------------------------------

	#onCdpEvent(
		tabKey: string,
		sourceSessionId: string | undefined,
		method: string,
		params?: Record<string, unknown>,
	): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab) return;
		if (sourceSessionId === undefined) this.#watchPdfNavigation(tab, method, params);
		// The page (or a frame in it, on a child session) is opening a tab or window; Chrome brings itself forward
		// to show it.
		if (method === "Page.windowOpen") this.#keepFrontApp(tab);
		// The tab committed a new top-level document, which has no overlay yet; same-document navigations keep it.
		if (
			method === "Page.frameNavigated" &&
			sourceSessionId === undefined &&
			tab.overlayMounted &&
			!isChildFrame(params?.frame)
		) {
			this.#mountOverlay(tab);
		}
		// Track real child sessions so downstream commands can route back.
		if (method === "Target.attachedToTarget") {
			const child = params?.sessionId;
			if (typeof child === "string" && params) {
				tab.realSessions.set(child, { parent: sourceSessionId, event: params });
				this.#realSessionTabs.set(child, tabKey);
			}
		} else if (method === "Target.detachedFromTarget") {
			const child = params?.sessionId;
			if (typeof child === "string") {
				tab.realSessions.delete(child);
				this.#realSessionTabs.delete(child);
			}
		}
		if (sourceSessionId) {
			// Event from a real child session: pass through verbatim to every
			// connection that was told about the child, tracking nested children.
			const nested = typeof params?.sessionId === "string" ? params.sessionId : undefined;
			const payload = JSON.stringify({
				sessionId: sourceSessionId,
				method,
				params,
			});
			for (const conn of this.#conns.values()) {
				if (!conn.childParents.has(sourceSessionId)) continue;
				conn.socket.send(payload);
				if (nested && method === "Target.attachedToTarget" && !conn.childParents.has(nested))
					conn.childParents.set(nested, sourceSessionId);
				else if (nested && method === "Target.detachedFromTarget") {
					conn.childParents.delete(nested);
					conn.explicitChildren.delete(nested);
				}
			}
			return;
		}
		if (method.startsWith("Runtime.")) {
			const createdContext = method === "Runtime.executionContextCreated" ? params?.context : undefined;
			const createdContextId =
				createdContext &&
				typeof createdContext === "object" &&
				"id" in createdContext &&
				typeof createdContext.id === "number"
					? createdContext.id
					: undefined;
			const destroyedContextId =
				method === "Runtime.executionContextDestroyed" && typeof params?.executionContextId === "number"
					? params.executionContextId
					: undefined;
			if (createdContextId !== undefined && params) tab.runtimeContexts.set(createdContextId, params);
			if (destroyedContextId !== undefined) tab.runtimeContexts.delete(destroyedContextId);
			if (method === "Runtime.executionContextsCleared") tab.runtimeContexts.clear();

			for (const conn of this.#conns.values()) {
				for (const [pageSession, ref] of conn.sessions) {
					if (ref.kind !== "page" || ref.tabKey !== tabKey) continue;
					if (destroyedContextId !== undefined) ref.runtimeContexts.delete(destroyedContextId);
					if (method === "Runtime.executionContextsCleared") ref.runtimeContexts.clear();
					// `default` sessions never enabled Runtime but still get the
					// legacy fan-out; only an explicit `Runtime.disable` silences one.
					if (ref.runtimeState === "disabled") continue;
					if (createdContextId !== undefined) {
						if (ref.runtimeContexts.has(createdContextId)) continue;
						ref.runtimeContexts.add(createdContextId);
					}
					conn.socket.send(JSON.stringify({ sessionId: pageSession, method, params }));
				}
			}
			return;
		}
		// Other root-session events fan out once per minted page session. A real
		// child is announced once per connection, on a session that armed
		// auto-attach, and its detach goes to that same session.
		if (method === "Target.attachedToTarget" || method === "Target.detachedFromTarget") {
			const child = params?.sessionId;
			if (typeof child !== "string") return;
			for (const conn of this.#conns.values()) {
				let parent: string | undefined;
				if (method === "Target.attachedToTarget") {
					parent = conn.childTargetSessionForTab(tabKey);
					if (parent && !conn.childParents.has(child)) conn.childParents.set(child, parent);
				} else {
					parent = conn.childParents.get(child);
					conn.childParents.delete(child);
					conn.explicitChildren.delete(child);
				}
				if (parent) conn.socket.send(JSON.stringify({ sessionId: parent, method, params }));
			}
			return;
		}
		for (const conn of this.#conns.values()) {
			for (const pageSession of conn.sessionsForTab(tabKey, "page")) {
				conn.socket.send(JSON.stringify({ sessionId: pageSession, method, params }));
			}
		}
	}

	/**
	 * The extension emptied and hid other extensions' frames in a tab omp drives. They wait on the tab for a worker to
	 * take them; one driving the attached tab now is told to, and the next one takes them when it adopts the tab.
	 */
	#onFramesHidden(tabKey: string, frames: unknown): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab || !Array.isArray(frames)) return;
		// The report comes off a socket and its title is another extension's text: keep well-formed, single-line
		// entries, once each, and only the latest few while no worker takes them.
		for (const frame of frames) {
			if (!isHiddenFrame(frame)) continue;
			const clean = {
				extensionId: singleLine(frame.extensionId, HIDDEN_FRAME_FIELD_MAX),
				path: singleLine(frame.path, HIDDEN_FRAME_FIELD_MAX),
				...(frame.title ? { title: singleLine(frame.title, HIDDEN_FRAME_FIELD_MAX) } : {}),
			};
			const held = tab.hiddenFrames.findIndex(
				entry => entry.extensionId === clean.extensionId && entry.path === clean.path,
			);
			if (held !== -1) tab.hiddenFrames.splice(held, 1);
			tab.hiddenFrames.push(clean);
		}
		if (tab.hiddenFrames.length > MAX_HIDDEN_FRAMES)
			tab.hiddenFrames.splice(0, tab.hiddenFrames.length - MAX_HIDDEN_FRAMES);
		for (const conn of this.#conns.values()) {
			if (!conn.claims.has(tabKey)) continue;
			for (const pageSession of conn.sessionsForTab(tabKey, "page")) {
				this.#emit(conn, "OMP.foreignFramesHidden", {}, pageSession);
			}
		}
	}

	#onTabDetached(tabKey: string, reason: string, relayInitiated: boolean, url?: string, replaying = false): void {
		// Chrome ended the key's attachment, whichever object the key names now, or none: an attach answered across it
		// stands for nothing, and no object keeps a duty to release it.
		if (!relayInitiated) {
			const entry = this.#keys.get(tabKey);
			if (entry) {
				entry.detachRev++;
				entry.candidate = null;
				this.#dropIfEmpty(entry);
			}
		}
		const tab = this.#tabs.get(tabKey);
		if (!tab) return;
		// Explicit source attribution comes from the extension that executed
		// chrome.debugger.detach, so socket replacement cannot confuse this
		// with a user cancellation or mutate an unrelated attach promise.
		if (relayInitiated) {
			// A replacement hello can observe the old attachment before the
			// pending detach completes. Reconcile that stale snapshot unless a
			// later attach has already superseded this detach.
			if (!tab.reattachedAfterDetach) tab.attached = false;
			return;
		}
		this.#log("tab detached", { tabKey, reason });
		const cancelledByUser = reason === "canceled_by_user";
		// Chrome holds no attachment of this tab now, whatever an attach in flight answers (#attach). One the user's
		// cancel ended answers with that cancel, never with a refusal the tab took since.
		tab.attached = false;
		if (cancelledByUser && tab.attempt) tab.attempt.invalidatedCause ??= USER_CANCEL_REFUSAL;
		tab.attempt = null;
		this.#resetRuntime(tab);
		// Its screencasts ended with the attachment; the overlay comes back when the tab is attached again.
		this.#unmountOverlay(tab);
		// Only the user pressing Cancel on Chrome's debugging bar is a refusal. Chrome also detaches when
		// another extension's frame (a password manager's inline menu) starts loading in the tab: that tab
		// stays adoptable and is announced again at once; an attach Chrome refuses still bans it (#attach).
		if (cancelledByUser) tab.refuse(USER_CANCEL_REFUSAL, false);
		// A user cancel releases the tab's omp-group membership; any other detach keeps it.
		this.#syncTabGrouping(tab);
		// Relay-private event, ahead of the sessions' detach: a client driving the tab learns that Chrome
		// ended the attachment, not the page, and can re-adopt it instead of waiting on a dead session. A tab
		// the relay is closing detaches on its way out (Chrome may report that before the removal): not re-adoptable.
		if (!tab.closing) {
			for (const conn of this.#conns.values()) {
				for (const pageSession of conn.sessionsForTab(tabKey, "page")) {
					// Where the tab went, which says what made Chrome detach (its PDF viewer, another extension's page).
					this.#emit(conn, "OMP.debuggerDetached", { reason, url: url || tab.url }, pageSession);
				}
			}
		}
		// Failures of commands that were in flight are released behind the event (#forwardToTab).
		tab.chromeDetach.resolve();
		tab.chromeDetach = Promise.withResolvers<void>();
		this.#retractTab(tab);
		if (!replaying && !cancelledByUser && !tab.closing && this.#eligible(tab) && !tab.discarded)
			this.#announceTab(tab);
	}

	#onTabRemoved(tabKey: string): void {
		const tab = this.#tabs.get(tabKey);
		if (!tab) return;
		this.#downloadOwners.tabClosed(tabKey);
		this.#tabPdfs.delete(tabKey);
		if (this.#downloadNames.delete(tabKey)) void this.#syncDownloadNaming(tab.instanceId);
		// The overlay went with the tab: a capture still in flight must not try to show it.
		tab.overlayMounted = false;
		this.#retractTab(tab);
		this.#tabs.delete(tabKey);
		for (const conn of this.#conns.values()) conn.claims.delete(tabKey);
	}

	#onTabUpsert(
		snap: TabSnapshot,
		instanceId: string,
		opts: { silent?: boolean; replaying?: boolean; hello?: number } = {},
	): void {
		const inst = this.#instances.get(instanceId);
		if (!inst) return;
		// A report about a tab removed in this browser run, such as Chrome's late answer about its activation or a hello
		// whose list was read before the close, would bring it back.
		if (inst.removedTabIds.has(snap.tabId)) return;
		const key = tabKeyOf(inst.code, snap.tabId);
		const pdf = this.#tabPdfs.get(key);
		if (pdf && pdf.url === snap.url) {
			pdf.shown = true;
			this.#saveShownPdf(key, pdf);
		} else if (pdf && !pdf.shown) {
			// With the debugger detached for the viewer, a finished load elsewhere may be the only sign the PDF's
			// navigation was cancelled or replaced; a stale entry would save a later visit to the same URL.
			if (snap.status === "loading") pdf.loading = true;
			else if (snap.status === "complete" && pdf.loading) this.#tabPdfs.delete(key);
		}
		this.#downloadOwners.tabChanged(
			key,
			snap.url,
			snap.openerTabId === undefined ? undefined : tabKeyOf(inst.code, snap.openerTabId),
		);
		let tab = this.#tabs.get(key);
		const becameActive = snap.active && (!tab || !tab.active || tab.windowId !== snap.windowId);
		if (!tab) {
			tab = new TabState(instanceId, inst.code, snap.tabId, snap, opts.hello ?? 0);
			this.#tabs.set(key, tab);
		} else {
			// A refusal bars the tab until it navigates; one over what the page holds also until its load state
			// changes (the PDF viewer, another extension's frame may be gone by then). A lift, and any new page, also
			// makes an attach answer already in flight about the page before it: that answer sets no refusal again.
			if (tab.url !== snap.url || (tab.refusalByPage && snap.status !== undefined && snap.status !== tab.status)) {
				tab.refusal = undefined;
				tab.attachGeneration++;
			}
			// A replayed report this hello accepted restores a key its tab list omitted.
			if (opts.replaying) tab.omittedClosing = false;
			// The user dragging a tab out of the omp group is an opt-out; the
			// relay never fights the user over grouping.
			if (tab.grouped && tab.ompGroupId !== undefined && snap.groupId !== tab.ompGroupId) {
				tab.grouped = false;
				tab.groupOptOut = true;
			}
			if (snap.groupId !== tab.groupId) tab.groupRevision++;
			tab.update(snap);
			// Discarding dropped the document and its overlay; the tab mounts one again once attached after revival.
			if (tab.discarded) tab.overlayMounted = false;
			const attempt = tab.attempt;
			if (tab.discarded && attempt && !attempt.cancelled) {
				tab.attachGeneration++;
				attempt.cancelled = true;
				attempt.cancel();
			}
		}
		if (becameActive) {
			for (const other of this.#tabs.values()) {
				if (other !== tab && other.instanceId === instanceId && other.windowId === snap.windowId)
					other.active = false;
			}
		}
		if (opts.silent || !inst.socket) return;
		this.#syncTabGrouping(tab);
		if (!this.#eligible(tab) || tab.discarded) {
			// Retirement gates its notices per connection, but physical cleanup must also cover attachments no client held.
			this.#retractTab(tab);
			this.#detachIfUnheld(tab);
			return;
		}
		this.#announceTab(tab, { replaying: opts.replaying, changed: true });
	}

	/** Send one creation/change pair and retain only the metadata this connection actually received. */
	#emitTargetInfo(
		conn: CdpConnection,
		tab: TabState,
		method: "Target.targetCreated" | "Target.targetInfoChanged",
	): void {
		const info = this.#tabInfo(tab, tab.attached);
		this.#emit(conn, method, { targetInfo: info });
		this.#emit(conn, method, { targetInfo: this.#pageInfo(tab, tab.attached) });
		conn.announcedTabs.set(tab.tabKey, { url: info.url, title: info.title, attached: info.attached });
	}

	/**
	 * Reconcile discovery and missing automatic offers; `changed` re-sends the change pair to informed connections. A
	 * replay changes only already-informed targets: the hello announces and offers the rest once its replay is over.
	 */
	#announceTab(tab: TabState, opts: { replaying?: boolean; changed?: boolean } = {}): void {
		if (this.#tabs.get(tab.tabKey) !== tab || tab.discarded || !this.#eligible(tab)) return;
		for (const conn of this.#conns.values()) {
			if (!conn.discover) continue;
			const delivered = conn.announcedTabs.get(tab.tabKey);
			if (!delivered) {
				if (!opts.replaying && !tab.closing) this.#emitTargetInfo(conn, tab, "Target.targetCreated");
			} else if (
				opts.changed ||
				delivered.url !== (tab.url || "about:blank") ||
				delivered.title !== tab.title ||
				delivered.attached !== tab.attached
			) {
				this.#emitTargetInfo(conn, tab, "Target.targetInfoChanged");
			}
		}
		if (!opts.replaying) this.#attachForAutoAttach(tab);
	}

	/**
	 * Attach a tab some auto-attaching connection has not been offered yet, then offer it. `received` is the authority
	 * of a retry an earlier attempt of this object passed on; a fresh offer takes its own here.
	 */
	#attachForAutoAttach(tab: TabState, received?: SendAuthority): void {
		if (this.#tabs.get(tab.tabKey) !== tab || tab.closing || tab.discarded || !this.#eligible(tab)) return;
		let hasAutoAttach = false;
		for (const conn of this.#conns.values()) {
			if (conn.needsTabOffer(tab.tabKey)) hasAutoAttach = true;
		}
		if (!hasAutoAttach) return;
		void this.#offerTab(tab, received ?? this.#tabAuthority(tab, "origin"));
	}

	/** The automatic-offer consumer: attach `tab`, then offer its tab session to each auto-attaching connection. */
	async #offerTab(tab: TabState, auth: SendAuthority): Promise<void> {
		const consumer = newAttachConsumer();
		try {
			const outcome = await this.#attach(tab, auth, consumer, { retryAfterDiscard: true });
			// An obsolete object acts on nothing at its key, and transport loss is no reason to retire anything.
			if (this.#tabs.get(tab.tabKey) !== tab || !this.#instances.get(tab.instanceId)?.socket) return;
			if (!outcome.attached) {
				// Only this current object's own genuine refusal retires the target. A lost socket, a send that threw, an
				// attach that got no answer in time, or an attempt a newer one superseded, cannot turn its failure into
				// authority over its sessions.
				if (
					!outcome.socketLost &&
					!outcome.stale &&
					!outcome.sendFailed &&
					this.#currentRefusal(tab, consumer.attempt)
				)
					this.#retractTab(tab);
				return;
			}
			if (tab.discarded || !this.#eligible(tab)) {
				this.#retractTab(tab);
				this.#detachIfUnheld(tab);
				return;
			}
			for (const conn of this.#conns.values()) {
				if (conn.autoAttach) this.#emitTabAttached(conn, tab);
			}
		} finally {
			this.#decide(consumer);
		}
	}

	/** Restore a held tab's lost attachment under the hello's authority, then the switches its sessions still want. */
	async #reattachHeld(tab: TabState, auth: SendAuthority): Promise<void> {
		const consumer = newAttachConsumer();
		try {
			const outcome = await this.#attach(tab, auth, consumer);
			if (this.#tabs.get(tab.tabKey) !== tab || !this.#instances.get(tab.instanceId)?.socket) return;
			if (!outcome.attached) {
				// A transport loss, a send that threw, an attach that got no answer in time or a superseded attempt is
				// not Chrome refusing this current attachment.
				if (
					!outcome.socketLost &&
					!outcome.stale &&
					!outcome.sendFailed &&
					this.#currentRefusal(tab, consumer.attempt)
				)
					this.#onTabDetached(tab.tabKey, "reattach_failed", false);
				return;
			}
			if (tab.discarded || !this.#eligible(tab)) {
				this.#retractTab(tab);
				this.#detachIfUnheld(tab);
				return;
			}
			if (!tab.attached) return;
			// The lost attachment took its switches with it.
			for (const method of TAB_WIDE_SWITCHES) {
				if (this.#switchWanted(tab.tabKey, method)) this.#sendSwitch(tab.tabKey, method, true, auth);
			}
		} finally {
			this.#decide(consumer);
		}
	}

	// ---- tab grouping -----------------------------------------------------------

	/** A tab belongs in the omp group when claimed by a client, controllable, unpinned, not user-opted-out, and not already in a user group. */
	#groupWorthy(tab: TabState): boolean {
		if (!this.#claimed(tab.tabKey) || !this.#eligible(tab) || tab.pinned || tab.groupOptOut) return false;
		return tab.grouped || tab.groupId === -1;
	}

	/** Re-group every claimed tab (extension hello / reconnect). */
	#syncGrouping(): void {
		if (!this.#group) return;
		const worthy = [...this.#tabs.values()].filter(tab => this.#groupWorthy(tab) && !tab.grouped && !tab.grouping);
		if (worthy.length > 0) this.#requestGroup(worthy);
	}

	/**
	 * Reconcile one tab's group membership after a lifecycle event. `auth` is a finished group request's own
	 * authority, under which its cleanup `ungroup` may go out; a direct lifecycle decision takes the tab's own.
	 */
	#syncTabGrouping(tab: TabState, auth?: SendAuthority): void {
		if (!this.#group) return;
		if (this.#groupWorthy(tab)) {
			if (!tab.grouped && !tab.grouping) this.#requestGroup([tab]);
			return;
		}
		if (tab.grouped) {
			tab.grouped = false;
			tab.ompGroupId = undefined;
			void this.#rpc(auth ?? this.#tabAuthority(tab, "run"), { op: "ungroup", tabIds: [tab.tabId] }).catch(err => {
				this.#log("tab ungroup dropped", {
					tabKey: tab.tabKey,
					error: err instanceof Error ? err.message : String(err),
				});
			});
		}
	}

	/**
	 * Queue tabs for grouping and drain serially. Overlapping group RPCs race
	 * the extension's non-atomic query→create→set-title sequence and mint
	 * duplicate omp groups, so at most one group RPC is ever in flight. Each queued entry keeps the authority it was
	 * requested under, and owns its tab's grouping state while `grouping` names it.
	 */
	#requestGroup(tabs: TabState[]): void {
		if (!this.#group) return;
		for (const tab of tabs) {
			const entry: GroupEntry = { tab, auth: this.#tabAuthority(tab, "run") };
			tab.grouping = entry;
			this.#groupQueue.push(entry);
		}
		if (!this.#groupDraining) void this.#drainGroupQueue();
	}

	async #drainGroupQueue(): Promise<void> {
		const group = this.#group;
		if (!group) return;
		this.#groupDraining = true;
		try {
			while (this.#groupQueue.length > 0) {
				const batch = this.#groupQueue.splice(0);
				// Group RPCs address tabs by chrome tabId within one browser
				// instance, so a mixed batch is split per instance.
				const byInstance = new Map<string, GroupEntry[]>();
				for (const entry of batch) {
					const entries = byInstance.get(entry.tab.instanceId);
					if (entries) entries.push(entry);
					else byInstance.set(entry.tab.instanceId, [entry]);
				}
				for (const [instanceId, entries] of byInstance) {
					// Decide each entry just before its own sub-batch goes out: an earlier sub-batch's await may have
					// retired its object, changed its run or removed its id, a newer request or a socket's dissolve may
					// own its grouping, or the user may have put it in a group of their own.
					const survivors = entries.filter(entry => {
						if (entry.tab.grouping !== entry) return false;
						if (!this.#refusal(entry.auth) && this.#groupWorthy(entry.tab)) return true;
						entry.tab.grouping = null;
						return false;
					});
					if (survivors.length === 0) continue;
					const tabIds = survivors.map(entry => entry.tab.tabId);
					// Each tab's group revision as the call goes out: a later group change is newer than the answer.
					const revisions = survivors.map(entry => entry.tab.groupRevision);
					// One request carries the survivors, under their common run authority.
					const first = survivors[0]!.auth;
					const auth: SendAuthority = {
						inst: first.inst,
						code: first.code,
						socket: first.socket,
						named: first.named,
						scope: first.scope,
					};
					try {
						const result = await this.#rpc(auth, { op: "group", tabIds, title: group.title, color: group.color });
						// Extension replies { grouped: { [tabId]: groupId } }; validate per entry.
						const grouped: Record<string, unknown> =
							result &&
							typeof result === "object" &&
							"grouped" in result &&
							result.grouped &&
							typeof result.grouped === "object"
								? (result.grouped as Record<string, unknown>)
								: {};
						for (const [index, entry] of survivors.entries()) {
							const tab = entry.tab;
							// A newer request, or the dissolve of a lost socket's groups, owns this tab's state now.
							if (tab.grouping !== entry) continue;
							const groupId = grouped[String(tab.tabId)];
							if (typeof groupId !== "number") continue;
							// The tab's group changed since the call went out, and not to the answer's: the user moved it,
							// and their opt-out stands. An answer that comes before the call's own update changed nothing.
							if (tab.groupRevision !== revisions[index] && tab.groupId !== groupId) {
								tab.groupOptOut = true;
								continue;
							}
							tab.grouped = true;
							tab.ompGroupId = groupId;
						}
						this.#log("grouped tabs", { instanceId, tabIds, grouped });
					} catch (err) {
						this.#log("tab grouping failed", {
							error: err instanceof Error ? err.message : String(err),
						});
					} finally {
						for (const entry of survivors) {
							const tab = entry.tab;
							if (tab.grouping !== entry) continue;
							tab.grouping = null;
							// The claim may have gone while the RPC was in flight (its client closed): undo the grouping,
							// under this request's own authority, so it never ungroups an object that replaced this one.
							if (tab.grouped && !this.#groupWorthy(tab)) this.#syncTabGrouping(tab, entry.auth);
						}
					}
				}
			}
		} finally {
			this.#groupDraining = false;
		}
	}

	/** Tear a tab out of every downstream connection (closed, detached, or now ineligible). */
	#retractTab(tab: TabState): void {
		this.#forgetChildren(tab);
		// Every session on the tab ends here, and with them their screencasts.
		this.#endScreencasts(tab, () => true);
		for (const conn of this.#conns.values()) {
			const tabSessions = conn.sessionsForTab(tab.tabKey, "tab");
			for (const pageSession of conn.sessionsForTab(tab.tabKey, "page")) {
				conn.sessions.delete(pageSession);
				this.#emit(
					conn,
					"Target.detachedFromTarget",
					{ sessionId: pageSession, targetId: pageTargetIdFromKey(tab.tabKey) },
					tabSessions[0],
				);
			}
			for (const tabSession of tabSessions) {
				conn.sessions.delete(tabSession);
				this.#emit(conn, "Target.detachedFromTarget", {
					sessionId: tabSession,
					targetId: tabTargetIdFromKey(tab.tabKey),
				});
			}
			if (conn.discover && conn.announcedTabs.has(tab.tabKey)) {
				this.#emit(conn, "Target.targetDestroyed", { targetId: pageTargetIdFromKey(tab.tabKey) });
				this.#emit(conn, "Target.targetDestroyed", { targetId: tabTargetIdFromKey(tab.tabKey) });
			}
			conn.announcedTabs.delete(tab.tabKey);
			conn.offeredTabs.delete(tab.tabKey);
		}
	}

	// ---- session + attach bookkeeping --------------------------------------------

	#mintSession(conn: CdpConnection, kind: "tab" | "page", tab: TabState): string {
		const sessionId = `S${kind === "tab" ? "T" : "P"}${tab.tabId}.${conn.id}.${++this.#sessionSeq}`;
		conn.sessions.set(sessionId, {
			kind,
			tabKey: tab.tabKey,
			tabId: tab.tabId,
			runtimeState: "default",
			runtimeContexts: new Set(),
			runtimeEnabling: null,
			runtimeEpoch: 0,
			autoAttach: false,
			switches: new Set(),
		});
		return sessionId;
	}

	#releaseSession(conn: CdpConnection, sessionId: string, parentSessionId: string | undefined): void {
		const ref = conn.sessions.get(sessionId);
		if (!ref) return;
		conn.sessions.delete(sessionId);
		const tab = this.#tabs.get(ref.tabKey);
		if (tab) this.#endScreencasts(tab, key => key === `${conn.id} ${sessionId}`);
		this.#releaseSwitches(ref);
		if (ref.autoAttach) this.#releaseAutoAttach(ref.tabKey);
		if (ref.kind === "page" && tab && !conn.childTargetSessionForTab(ref.tabKey)) {
			this.#forgetConnectionChildren(conn, tab, true);
		}
		const targetId = ref.kind === "tab" ? tabTargetIdFromKey(ref.tabKey) : pageTargetIdFromKey(ref.tabKey);
		this.#emit(conn, "Target.detachedFromTarget", { sessionId, targetId }, parentSessionId);
		// An explicit release of the last session must drop the attachment too,
		// or it outlives every downstream session: the infobar stays up, and
		// dismissing it bans the tab for the rest of the epoch.
		if (tab) this.#detachIfUnheld(tab);
	}

	// ---- key ledger: physical work by browser-run tab key ---------------------

	#keyEntry(key: string): KeyEntry {
		let entry = this.#keys.get(key);
		if (!entry) {
			entry = {
				key,
				attaches: new Set(),
				committed: null,
				releases: new Set(),
				undecided: 0,
				decided: null,
				candidate: null,
				detachRev: 0,
			};
			this.#keys.set(key, entry);
		}
		return entry;
	}

	/** Forget an entry with no work left; its detach revision matters only while an attach it covers is out. */
	#dropIfEmpty(entry: KeyEntry): void {
		if (this.#keys.get(entry.key) !== entry) return;
		if (entry.attaches.size > 0 || entry.committed || entry.releases.size > 0) return;
		if (entry.undecided > 0 || entry.candidate) return;
		this.#keys.delete(entry.key);
	}

	/**
	 * A browser run ended: its physical work, its duty to release and its switch uncertainty lose all authority, also
	 * on the same socket. Joined consumers still decide once, on entries no longer in the ledger, which recreate nothing.
	 */
	#invalidateRun(code: string): void {
		for (const [key, entry] of this.#keys) {
			if (!key.startsWith(`${code}:`)) continue;
			entry.candidate = null;
			this.#keys.delete(key);
		}
		for (const key of this.#unsettledSwitches.keys()) {
			if (key.startsWith(`${code}:`)) this.#unsettledSwitches.delete(key);
		}
	}

	/**
	 * An explicit removal ends cleanup authority for its run's key, and the key's switch uncertainty with it; joined
	 * consumers still decide once.
	 */
	#endCleanupAuthority(key: string): void {
		this.#unsettledSwitches.delete(key);
		const entry = this.#keys.get(key);
		if (!entry) return;
		entry.candidate = null;
		this.#dropIfEmpty(entry);
	}

	/** `consumer` joins its key's acquisition, at one of {@link #attach}'s three join points. */
	#join(consumer: AttachConsumer, entry: KeyEntry): void {
		if (consumer.entry) return;
		consumer.entry = entry;
		entry.undecided++;
	}

	/**
	 * `consumer` decided: it minted or kept its session, replied, retracted or abandoned. Only an invocation that
	 * joined counts, and once. The last decision on an entry still in the ledger runs the key's cleanup.
	 */
	#decide(consumer: AttachConsumer): void {
		const entry = consumer.entry;
		if (!entry) return;
		consumer.entry = null;
		entry.undecided--;
		if (entry.undecided > 0) return;
		entry.decided?.resolve();
		entry.decided = null;
		if (this.#keys.get(entry.key) === entry) this.#cleanupKey(entry);
	}

	/** Settles once no consumer of the key is undecided. */
	#whenDecided(entry: KeyEntry): Promise<void> {
		entry.decided ??= Promise.withResolvers<void>();
		return entry.decided.promise;
	}

	/**
	 * Release an acquisition whose demand is gone. Nothing happens while a holder or an undecided consumer of the key
	 * exists; otherwise the key's release duty is consumed and at most one release runs: the current object's
	 * attachment, else the one an obsolete object still carries. A replacement is never retracted or changed here.
	 */
	#cleanupKey(entry: KeyEntry): void {
		if (entry.undecided > 0 || this.#keys.get(entry.key) !== entry) return;
		if (this.#sessionHolders(entry.key).length > 0) return;
		const candidate = entry.candidate;
		entry.candidate = null;
		const current = this.#tabs.get(entry.key);
		if (current?.attached) this.#detachIfUnheld(current);
		else if (candidate && candidate !== current && candidate.attached) this.#beginRelease(candidate);
		this.#dropIfEmpty(entry);
	}

	/** The attempt behind a failed outcome was superseded: Chrome detached its key since, or its run ended. */
	#superseded(tab: TabState, attempt: AttachAttempt | null): boolean {
		if (!attempt) return false;
		return this.#keys.get(tab.tabKey) !== attempt.entry || attempt.entry.detachRev !== attempt.rev0;
	}

	/**
	 * Chrome refused `attempt` itself, for this still-current object, and no navigation, refusal lift, Chrome detach or
	 * newer attempt came since it went out. Only such a refusal may retire the target or close a created tab.
	 */
	#currentRefusal(tab: TabState, attempt: AttachAttempt | null): boolean {
		return (
			attempt !== null &&
			!this.#superseded(tab, attempt) &&
			this.#tabs.get(tab.tabKey) === tab &&
			attempt.generation === tab.attachGeneration &&
			tab.refusal !== undefined &&
			!tab.attached &&
			tab.attempt === null
		);
	}

	/**
	 * Release `tab`'s chrome.debugger attachment once no downstream session holds it. Inert while the long-lived
	 * registry connection still holds one, and for an object that is no longer current: a caller passes the object its
	 * trigger was about, never a key resolved afresh. While a consumer that joined the key's acquisition is
	 * undecided, the release waits as the key's duty, and that consumer's decision runs it.
	 */
	#detachIfUnheld(tab: TabState): void {
		if (this.#tabs.get(tab.tabKey) !== tab) return;
		if (this.#sessionHolders(tab.tabKey).length > 0) return;
		if (!tab.attached) return;
		const entry = this.#keys.get(tab.tabKey);
		if (entry && entry.undecided > 0) {
			entry.candidate = tab;
			return;
		}
		this.#beginRelease(tab);
	}

	/**
	 * Start `tab`'s release, or join the one it has. The entry effects happen at once, so readers see the tab
	 * unattached during the wait; the detach itself commits in {@link #runRelease}. A started release is never
	 * canceled: an acquisition of this object waits for it. A request after the release's bound detach failed marks
	 * the release, which then sends one fresh detach.
	 */
	#beginRelease(tab: TabState): void {
		tab.attached = false;
		this.#resetRuntime(tab);
		this.#forgetChildren(tab);
		tab.reattachedAfterDetach = false;
		const existing = tab.release;
		if (existing) {
			if (!existing.committed && existing.bound?.outcome === "failed") existing.mark = existing.bound;
			return;
		}
		const entry = this.#keyEntry(tab.tabKey);
		const release: LogicalRelease = {
			tab,
			entry,
			// Taken before the first wait: this run and its removed ids, and a sessionless peer's socket.
			auth: this.#runAuthority(tab),
			bound: entry.committed,
			mark: null,
			committed: false,
			done: Promise.resolve(),
		};
		entry.releases.add(release);
		tab.release = release;
		release.done = this.#runRelease(release);
		if (tab.release === release) tab.detaching = release.done;
	}

	/**
	 * A release's path to its detach. In a real Chrome CDP session, detaching during a focus-emulation reset can strand
	 * the next session: wait for the key's tab-wide switch tails, and for every attach RPC already sent for the key,
	 * again after each wait until none is left. An obsolete object's release also waits until the replacement's
	 * consumers decided. Then, with no await between, the fence rechecks the release's run and removed id, and the
	 * admission hook decides: a holder takes over the duty to release, a bound release joins its detach, and
	 * otherwise exactly one detach is registered and sent.
	 */
	async #runRelease(release: LogicalRelease): Promise<void> {
		const { tab, entry } = release;
		const key = tab.tabKey;
		try {
			for (;;) {
				const waits: Array<Promise<unknown>> = [];
				for (const method of TAB_WIDE_SWITCHES) {
					const tail = this.#switchTransitions.get(switchKey(key, method));
					if (tail) waits.push(tail);
				}
				for (const sent of entry.attaches) waits.push(sent.done);
				if (waits.length > 0) {
					await Promise.all(waits);
					continue;
				}
				if (this.#tabs.get(key) !== tab && entry.undecided > 0) {
					await this.#whenDecided(entry);
					continue;
				}
				break;
			}
			const joined: { op: CommittedDetach | null } = { op: null };
			const call = this.#rpc(release.auth, { op: "detach", tabId: tab.tabId }, RPC_TIMEOUT_MS, undefined, sent => {
				release.committed = true;
				const socket = release.auth.inst.socket;
				if (!socket || this.#keys.get(key) !== entry) return false;
				if (this.#sessionHolders(key).length > 0) {
					// A replacement's holder carries the attachment, and the duty to release it when it leaves.
					const current = this.#tabs.get(key);
					if (current) entry.candidate = current;
					return false;
				}
				const bound = release.bound;
				if (bound && release.mark !== bound) {
					// A detach committed for the key since this release began covers it, settled or not.
					joined.op = bound;
					if (bound.outcome === "ok") this.#reconcileDetached(entry, bound);
					return false;
				}
				const op: CommittedDetach = { socket, settled: Promise.withResolvers<void>(), outcome: "pending" };
				entry.committed = op;
				// This detach covers the key's attachment, whichever object asked for it.
				entry.candidate = null;
				for (const other of entry.releases) {
					if (other.committed) continue;
					other.bound = op;
					other.mark = null;
				}
				release.bound = op;
				sent.then(
					() => this.#settleDetach(entry, op, true),
					() => this.#settleDetach(entry, op, false),
				);
				return true;
			});
			if (joined.op) await joined.op.settled.promise;
			else await call;
		} catch {
			// A refused, failed or timed-out detach settles the release: nothing retries it automatically.
		} finally {
			entry.releases.delete(release);
			if (tab.release === release) {
				tab.release = null;
				tab.detaching = null;
			}
			this.#dropIfEmpty(entry);
		}
	}

	/** A committed detach settled: it leaves the ledger, and the releases bound to it resume. */
	#settleDetach(entry: KeyEntry, op: CommittedDetach, ok: boolean): void {
		op.outcome = ok ? "ok" : "failed";
		if (entry.committed === op) entry.committed = null;
		if (ok) this.#reconcileDetached(entry, op);
		op.settled.resolve();
		this.#dropIfEmpty(entry);
	}

	/**
	 * A detach the key committed succeeded, so nothing it covered is attached: a hello probe that repeated the old
	 * attachment afterwards leaves the current object stale. Clear it, only under the detach's own run and socket, and
	 * only while no holder, undecided consumer or later attach can stand for a newer attachment.
	 */
	#reconcileDetached(entry: KeyEntry, op: CommittedDetach): void {
		if (this.#keys.get(entry.key) !== entry || entry.undecided > 0 || entry.attaches.size > 0) return;
		const current = this.#tabs.get(entry.key);
		if (!current?.attached || this.#instances.get(current.instanceId)?.socket !== op.socket) return;
		if (this.#sessionHolders(entry.key).length > 0) return;
		current.attached = false;
	}

	#resetRuntime(tab: TabState): void {
		tab.runtimeContexts.clear();
		tab.rootRuntimeEnabled = false;
		tab.rootRuntimeEnabling = null;
		tab.runtimeGeneration++;
	}

	/**
	 * Drop the tab's real child sessions, which end with its debugger attachment, and send each
	 * connection told of one its detach; nested children go first, while their parent is still known.
	 */
	#forgetChildren(tab: TabState): void {
		for (const conn of this.#conns.values()) this.#forgetConnectionChildren(conn, tab);
		for (const child of tab.realSessions.keys()) this.#realSessionTabs.delete(child);
		tab.realSessions.clear();
	}

	/** Connections currently holding any session on a tab. */
	#sessionHolders(tabKey: string): CdpConnection[] {
		const out: CdpConnection[] = [];
		for (const conn of this.#conns.values()) {
			if (conn.sessionsForTab(tabKey).length > 0) out.push(conn);
		}
		return out;
	}
	#autoAttaches(tabKey: string): boolean {
		for (const conn of this.#conns.values()) {
			if (conn.childTargetSessionForTab(tabKey)) return true;
		}
		return false;
	}

	#forgetConnectionChildren(conn: CdpConnection, tab: TabState, automaticOnly = false): void {
		for (const child of [...tab.realSessions.keys()].reverse()) {
			const parent = conn.childParents.get(child);
			if (!parent) continue;
			if (automaticOnly) {
				let ancestor = child;
				while (!conn.explicitChildren.has(ancestor)) {
					const next = conn.childParents.get(ancestor);
					if (!next) break;
					ancestor = next;
				}
				if (conn.explicitChildren.has(ancestor)) continue;
			}
			conn.childParents.delete(child);
			conn.explicitChildren.delete(child);
			this.#emit(conn, "Target.detachedFromTarget", { sessionId: child }, parent);
		}
	}

	/**
	 * A departed holder must not leave auto-attach enabled on a registry-held tab. The release keeps the key's run
	 * authority taken as the holder left, as a switch release does; its queued step reads only current demand and tab.
	 */
	#releaseAutoAttach(tabKey: string): void {
		const held = this.#tabs.get(tabKey);
		const auth = held && this.#runAuthority(held);
		void this.#serializeSwitches(tabKey, "Target.setAutoAttach", async () => {
			if (!auth || this.#autoAttaches(tabKey)) return;
			const tab = this.#tabs.get(tabKey);
			if (!tab?.attached) return;
			await this.#send(auth, tab, "Target.setAutoAttach", {
				autoAttach: false,
				waitForDebuggerOnStart: false,
				flatten: true,
			}).catch(() => {});
		});
	}

	/** Whether any live session on a tab, across connections, has `method` switched on. */
	#switchWanted(tabKey: string, method: TabWideSwitch): boolean {
		for (const conn of this.#conns.values()) {
			for (const ref of conn.sessions.values()) {
				if (ref.tabKey === tabKey && ref.switches.has(method)) return true;
			}
		}
		return false;
	}

	/** `method`'s state on the key's attachment is uncertain until a repair, or until the run or key ends. */
	#markSwitch(tabKey: string, method: TabWideSwitch): void {
		const methods = this.#unsettledSwitches.get(tabKey);
		if (methods) methods.add(method);
		else this.#unsettledSwitches.set(tabKey, new Set([method]));
	}

	/** A repair of `method` went out on the key's attachment. */
	#settleSwitch(tabKey: string, method: TabWideSwitch): void {
		const methods = this.#unsettledSwitches.get(tabKey);
		if (!methods) return;
		methods.delete(method);
		if (methods.size === 0) this.#unsettledSwitches.delete(tabKey);
	}

	/**
	 * Switch off what a departed session left on, unless another live session of the tab still wants it: a session
	 * that went away without turning it off (a killed worker) would otherwise leave it on for as long as the attachment
	 * lasts, swallowing every chooser or keeping a background tab visible.
	 */
	#releaseSwitches(ref: SessionRef): void {
		if (ref.switches.size === 0) return;
		const tab = this.#tabs.get(ref.tabKey);
		if (!tab) return;
		const auth = this.#runAuthority(tab);
		for (const method of ref.switches) this.#sendSwitch(ref.tabKey, method, false, auth);
	}

	/**
	 * Queue a transition of `method` behind the key's earlier ones, under `auth`, the trigger's authority taken before
	 * queueing; the queued step reads only the current demand, tab and attachment. `want` sends that value, unless live
	 * sessions want otherwise by then: a release must not switch off what another session has since asked for. A repair
	 * (`want` undefined) sends the current demand only while the switch is still uncertain on an attachment when its
	 * turn comes, after the earlier transitions and an owner's rollback settled. A send its authority refuses leaves the
	 * mark as it was; an admitted repair clears it, and a send the extension may have applied before it failed marks it.
	 */
	#sendSwitch(tabKey: string, method: TabWideSwitch, want: boolean | undefined, auth: SendAuthority): void {
		void this.#serializeSwitches(tabKey, method, async () => {
			const enabled = this.#switchWanted(tabKey, method);
			if (want !== undefined && enabled !== want) return;
			const tab = this.#tabs.get(tabKey);
			if (!tab) return;
			if (want === undefined) {
				if (!tab.attached || !this.#unsettledSwitches.get(tabKey)?.has(method)) return;
			} else if (!tab.attached || !auth.inst.socket) {
				// No attachment, or no socket, to carry it: settle it once one returns.
				this.#markSwitch(tabKey, method);
				return;
			}
			const admission = { sent: false };
			await this.#rpc(
				auth,
				{ op: "send", tabId: tab.tabId, method, params: { enabled } },
				RPC_TIMEOUT_MS,
				undefined,
				() => {
					admission.sent = true;
					if (want === undefined) this.#settleSwitch(tabKey, method);
					return true;
				},
			).catch(() => {
				if (admission.sent) this.#markSwitch(tabKey, method);
			});
		});
	}

	/**
	 * Run one tab switch's transitions one at a time, each sending the tab-wide state as it stands when it runs.
	 * The extension starts RPCs independently, so overlapping transitions could settle out of order; a failed one's
	 * rollback would then restore a state another transition had already changed on the tab.
	 */
	#serializeSwitches(
		tabKey: string,
		method: TabWideSwitch | "Target.setAutoAttach",
		run: () => Promise<void>,
	): Promise<void> {
		const key = switchKey(tabKey, method);
		const pending = this.#switchTransitions.get(key);
		const result = pending ? pending.then(run) : run();
		const tail = result.catch(() => {});
		this.#switchTransitions.set(key, tail);
		void tail.then(() => {
			if (this.#switchTransitions.get(key) === tail) this.#switchTransitions.delete(key);
		});
		return result;
	}

	#emitTabAttached(conn: CdpConnection, tab: TabState): void {
		if (
			this.#conns.get(conn.id) !== conn ||
			this.#tabs.get(tab.tabKey) !== tab ||
			tab.closing ||
			!tab.attached ||
			tab.discarded ||
			!this.#eligible(tab) ||
			!conn.needsTabOffer(tab.tabKey)
		)
			return;
		const sessionId = this.#mintSession(conn, "tab", tab);
		this.#emit(conn, "Target.attachedToTarget", {
			sessionId,
			targetInfo: this.#tabInfo(tab, true),
			waitingForDebugger: false,
		});
		conn.offeredTabs.add(tab.tabKey);
	}

	/**
	 * Attach `tab` for `consumer` under `auth`, the authority its operation took before its first await: take the
	 * attachment the tab has, join the attempt in flight, or send one attach RPC; each joins the consumer to the key's
	 * acquisition. It first waits out this object's release and the key's committed detach, and after each wait checks
	 * the operation's original socket, run, removal and object before any shortcut, join or RPC. A failure says why:
	 * Chrome refused, the original socket was lost (its first cause), the authority went stale, or the socket threw on
	 * sending the attach frame or the attach got no answer in time, which records no refusal.
	 */
	async #attach(
		tab: TabState,
		auth: SendAuthority,
		consumer: AttachConsumer,
		opts: { retryAfterDiscard?: boolean } = {},
	): Promise<AttachOutcome> {
		if (tab.discarded) return NOT_ATTACHED;
		for (;;) {
			const refused = this.#refusal(auth);
			if (refused) return refusedOutcome(refused);
			// Wait until this object's release and the key's committed detach settle.
			const wait = tab.detaching ?? this.#keys.get(tab.tabKey)?.committed?.settled.promise;
			if (!wait) break;
			await wait;
		}
		if (tab.discarded) return NOT_ATTACHED;
		if (tab.attached) {
			this.#join(consumer, this.#keyEntry(tab.tabKey));
			return ATTACHED;
		}
		if (!this.#eligible(tab)) {
			// Refused before: that refusal, read as this attempt decides, is why it sends nothing.
			return tab.refusal === undefined
				? NOT_ATTACHED
				: { attached: false, socketLost: false, stale: false, sendFailed: false, cause: tab.refusal };
		}
		const inFlight = tab.attempt;
		if (inFlight) {
			if (inFlight.cancelled && opts.retryAfterDiscard) inFlight.retryAfterDiscard = true;
			this.#join(consumer, inFlight.entry);
			consumer.attempt = inFlight;
			return await inFlight.waiter;
		}
		const generation = tab.attachGeneration;
		// The page Chrome is asked to attach, for the log: a later read could name a page Chrome never assessed.
		const attemptedUrl = tab.url;
		const admission: { entry: KeyEntry | null; rev0: number } = { entry: null, rev0: 0 };
		const call = this.#rpc(auth, { op: "attach", tabId: tab.tabId }, RPC_TIMEOUT_MS, undefined, () => {
			const admitted = this.#keyEntry(tab.tabKey);
			admission.entry = admitted;
			admission.rev0 = admitted.detachRev;
			this.#join(consumer, admitted);
			return true;
		});
		const entry = admission.entry;
		const socket = auth.inst.socket;
		if (!entry || !socket) return await call.then(() => NOT_ATTACHED, refusedOutcome);
		const rev0 = admission.rev0;
		const request = call.then(
			(): AttachOutcome => {
				// Chrome reported a detach of this key, the user's cancel among them, after this call went out, or the
				// run ended: the answer stands for no attachment. Its cause is this attempt's own, never a refusal the
				// tab took since.
				if (this.#keys.get(tab.tabKey) !== entry || entry.detachRev !== rev0) {
					return {
						attached: false,
						socketLost: false,
						stale: false,
						sendFailed: false,
						cause: attempt.invalidatedCause ?? "Chrome detached the tab during the attach",
					};
				}
				tab.attached = true;
				tab.reattachedAfterDetach = true;
				// The object that acquired the key's attachment carries the duty to release it, while its run lasts.
				if (auth.inst.code === auth.code && !auth.inst.removedTabIds.has(tab.tabId)) entry.candidate = tab;
				if (tab.discarded) {
					this.#detachIfUnheld(tab);
					return NOT_ATTACHED;
				}
				// A claimed tab whose overlay went with Chrome's detach or a discard gets it back with the attachment.
				if (!tab.overlayMounted && this.#claimed(tab.tabKey)) this.#mountOverlay(tab);
				// A switch left uncertain on the key (a retired owner's, or a lost change) is repaired to the current
				// demand on this attachment, behind the switch's tail, before the uncertainty is forgotten.
				const unsettled = this.#unsettledSwitches.get(tab.tabKey);
				if (unsettled) for (const method of unsettled) this.#sendSwitch(tab.tabKey, method, undefined, auth);
				if (entry.undecided === 0) this.#cleanupKey(entry);
				return ATTACHED;
			},
			(err: unknown): AttachOutcome => {
				const error = err instanceof Error ? err.message : String(err);
				this.#log("attach failed", { tabKey: tab.tabKey, url: attemptedUrl, error });
				if (err instanceof ExtensionSocketLostError) {
					return { attached: false, socketLost: true, stale: false, sendFailed: false, cause: err.message };
				}
				// A frame that never reached the extension, or got no answer in time, is not Chrome's refusal: no
				// refusal is recorded, and the tab stays attachable.
				if (err instanceof TransportSendError || err instanceof RpcTimeoutError) {
					return { attached: false, socketLost: false, stale: false, sendFailed: true, cause: error };
				}
				const cause = error || "Chrome refused the attach";
				// Chrome refused this page: only while no navigation, refusal lift, Chrome detach or run change came since.
				if (generation === tab.attachGeneration && this.#keys.get(tab.tabKey) === entry && entry.detachRev === rev0)
					tab.refuse(cause, FOREIGN_FRAME_REFUSAL.test(error));
				return { attached: false, socketLost: false, stale: false, sendFailed: false, cause };
			},
		);
		const settled = request.then(outcome => {
			this.#finishAttempt(tab, attempt);
			return outcome;
		});
		// Tracked until its completion handler ran, so a release waiting for it resumes only after that.
		const sent: SentAttach = {
			socket,
			done: settled.then(() => {
				entry.attaches.delete(sent);
				this.#dropIfEmpty(entry);
			}),
		};
		entry.attaches.add(sent);
		const cancellation = Promise.withResolvers<AttachOutcome>();
		// Discard stops the waiters without dropping the extension RPC's late result.
		const attempt: AttachAttempt = {
			entry,
			rev0,
			generation,
			socket,
			auth,
			waiter: Promise.race([settled, cancellation.promise]),
			cancel: () => cancellation.resolve(NOT_ATTACHED),
			cancelled: false,
			retryAfterDiscard: false,
		};
		tab.attempt = attempt;
		consumer.attempt = attempt;
		return await attempt.waiter;
	}

	/**
	 * An attempt's RPC settled: clear the object's pointer if it is still this attempt's, then retry a revived tab
	 * whose canceled attempt a revival joined, under the attempt's own authority, checked again here. An obsolete or
	 * old-run object is never retried, and no other attempt's retry demand is consumed.
	 */
	#finishAttempt(tab: TabState, attempt: AttachAttempt): void {
		if (tab.attempt === attempt) tab.attempt = null;
		if (!attempt.retryAfterDiscard || tab.discarded || this.#refusal(attempt.auth)) return;
		this.#attachForAutoAttach(tab, attempt.auth);
	}

	// ---- send authority -----------------------------------------------------------

	/** `tab`'s authority as an operation about it starts: its object, run and removed id, and the current socket. */
	#tabAuthority(tab: TabState, scope: "origin" | "run"): SendAuthority {
		return { ...this.#runAuthority(tab), scope, tab };
	}

	/** Authority for `tab`'s key in its run, without the object check: a release, or a tab-wide switch of the key. */
	#runAuthority(tab: TabState): SendAuthority {
		const inst = this.#instances.get(tab.instanceId);
		if (!inst) throw new NotConnectedError();
		return {
			inst,
			code: tab.extCode,
			socket: inst.socket,
			named: inst.browserSession !== "",
			scope: "run",
			tabId: tab.tabId,
		};
	}

	/** A browser-wide request's authority (a create, a downloads setting or name): this instance's run and socket. */
	#instanceAuthority(inst: ExtInstance, scope: "origin" | "run"): SendAuthority {
		return { inst, code: inst.code, socket: inst.socket, named: inst.browserSession !== "", scope };
	}

	/** A reconciling hello's own authority over one of its survivors. */
	#helloAuthority(inst: ExtInstance, socket: RelaySocket, tab: TabState): SendAuthority {
		return {
			inst,
			code: inst.code,
			socket,
			named: inst.browserSession !== "",
			scope: "origin",
			tab,
			tabId: tab.tabId,
		};
	}

	/** A page session's command authority as the command arrives: its tab's object; none once the tab is gone. */
	#sessionAuthority(ref: SessionRef): SendAuthority | undefined {
		const tab = this.#tabs.get(ref.tabKey);
		return tab && this.#tabAuthority(tab, "origin");
	}

	/**
	 * The one send fence: why `auth` may not send now, or null. In order: the operation's own socket is gone (its
	 * first loss, or not connected for one begun offline), its named run changed, its tab id was removed in the run,
	 * its object was replaced, or no socket is connected at all.
	 */
	#refusal(auth: SendAuthority): Error | null {
		const { inst } = auth;
		if (inst.socket !== auth.socket && (auth.scope === "origin" || !auth.named)) {
			const lost = auth.socket ? this.#socketLoss.get(auth.socket) : undefined;
			return lost ?? new NotConnectedError();
		}
		if (inst.code !== auth.code) return new StaleSendError("run");
		if (auth.tabId !== undefined && inst.removedTabIds.has(auth.tabId)) return new StaleSendError("removed");
		if (auth.tab && this.#tabs.get(auth.tab.tabKey) !== auth.tab) return new StaleSendError("object");
		if (!inst.socket) return new NotConnectedError();
		return null;
	}

	#eligible(tab: TabState): boolean {
		if (tab.refusal) return false;
		const instance = this.#instances.get(tab.instanceId);
		if (!instance?.socket || instance.info?.discardedTabsProtocol !== DISCARDED_TABS_PROTOCOL_VERSION) return false;
		if (!tab.url) return true;
		return !INELIGIBLE_URL.test(tab.url);
	}

	#tabInfo(tab: TabState, attached: boolean): TargetInfo {
		return {
			targetId: tabTargetIdFromKey(tab.tabKey),
			type: "tab",
			title: tab.title,
			url: tab.url || "about:blank",
			attached,
			canAccessOpener: false,
		};
	}

	#pageInfo(tab: TabState, attached: boolean): TargetInfo {
		return {
			targetId: pageTargetIdFromKey(tab.tabKey),
			type: "page",
			title: tab.title,
			url: tab.url || "about:blank",
			attached,
			canAccessOpener: false,
		};
	}

	// ---- plumbing ---------------------------------------------------------------

	#reply(conn: CdpConnection, msg: CdpCommand, result: Record<string, unknown>): void {
		conn.socket.send(JSON.stringify({ id: msg.id, sessionId: msg.sessionId, result }));
	}

	#replyError(conn: CdpConnection, msg: CdpCommand, message: string, code = CDP_ERROR_SERVER): void {
		conn.socket.send(
			JSON.stringify({
				id: msg.id,
				sessionId: msg.sessionId,
				error: { code, message },
			}),
		);
	}

	#emit(conn: CdpConnection, method: string, params: Record<string, unknown>, sessionId?: string): void {
		conn.socket.send(JSON.stringify({ sessionId, method, params }));
	}

	/**
	 * Answer `OMP.armDownloads` (`{ targetId, armed, wait?, frames?, filename? }`) from the worker driving the tab. Arming (a wait
	 * or a run in flight) lets Chrome's downloads that fit the tab be attributed to it. A wait also lets the tab's site
	 * start several downloads without Chrome's prompt, answering the setting (`{ setting }`, an
	 * `AutomaticDownloadsSetting` or null), and names the tab's next download `filename` (relative to Chrome's folder).
	 */
	async #armDownloads(conn: CdpConnection, msg: CdpCommand): Promise<void> {
		const found = this.#downloadTab(conn, msg);
		if (!found) return;
		const { tab, inst } = found;
		// The command's authority as it arrives: the setting it asks for after the naming switch reaches no later socket
		// and no object that replaced the tab.
		const auth = this.#tabAuthority(tab, "origin");
		const params = msg.params ?? {};
		const armed = params.armed === true;
		const wait = armed && params.wait === true;
		const frames = Array.isArray(params.frames)
			? params.frames.filter((frame): frame is string => typeof frame === "string")
			: [];
		this.#downloadOwners.arm(tab.tabKey, conn.id, armed, frames);
		// A worker arming the tab listens: what came while no worker drove it is its now.
		const held = this.#heldTabEvents.get(tab.tabKey);
		if (held) {
			this.#heldTabEvents.delete(tab.tabKey);
			for (const event of held) this.#emit(conn, event.method, event.params);
		}
		const filename = wait && typeof params.filename === "string" && params.filename ? params.filename : undefined;
		const named = filename === undefined ? this.#downloadNames.delete(tab.tabKey) : true;
		if (filename !== undefined) this.#downloadNames.set(tab.tabKey, filename);
		if (named) await this.#syncDownloadNaming(inst.instanceId);
		if (!wait) {
			this.#reply(conn, msg, {});
			return;
		}
		if (inst.info?.downloadsProtocol !== DOWNLOADS_PROTOCOL_VERSION) {
			this.#replyError(conn, msg, DOWNLOADS_OUTDATED);
			return;
		}
		let setting: unknown = null;
		try {
			setting = await this.#rpc(auth, { op: "allowDownloads", url: tab.url });
		} catch (err) {
			// The wait goes on without it; Chrome may still ask the user.
			this.#log("automatic downloads setting failed", {
				tabKey: tab.tabKey,
				error: err instanceof Error ? err.message : String(err),
			});
		}
		this.#reply(conn, msg, { setting });
	}

	/** The tab and browser a download command names by `targetId`; answers the error itself when there is none. */
	#downloadTab(conn: CdpConnection, msg: CdpCommand): { tab: TabState; inst: ExtInstance } | null {
		const raw = msg.params?.targetId;
		const parsed = typeof raw === "string" ? parseTargetId(raw) : null;
		const tab = parsed ? this.#tabs.get(parsed.key) : undefined;
		if (!tab) {
			this.#replyError(conn, msg, `${msg.method} names no tab the relay knows`);
			return null;
		}
		const inst = this.#instances.get(tab.instanceId);
		if (!inst?.socket) {
			this.#replyError(conn, msg, "relay extension is not connected");
			return null;
		}
		return { tab, inst };
	}

	/** Answer `OMP.allowDownloads` (`{ origin }`) on the root session: every connected browser lets the site download freely. */
	async #allowDownloads(conn: CdpConnection, msg: CdpCommand): Promise<void> {
		const origin = msg.params?.origin;
		if (typeof origin !== "string" || !origin) {
			this.#replyError(conn, msg, "OMP.allowDownloads requires an origin");
			return;
		}
		const instances = [...this.#instances.values()].filter(
			inst => inst.socket && inst.info?.downloadsProtocol === DOWNLOADS_PROTOCOL_VERSION,
		);
		if (instances.length === 0) {
			this.#replyError(
				conn,
				msg,
				this.#instances.size === 0 ? "relay extension is not connected" : DOWNLOADS_OUTDATED,
			);
			return;
		}
		try {
			const settings = await Promise.all(
				instances.map(inst =>
					this.#rpc(this.#instanceAuthority(inst, "origin"), { op: "allowDownloads", url: origin }),
				),
			);
			this.#reply(conn, msg, { settings });
		} catch (err) {
			this.#replyError(conn, msg, err instanceof Error ? err.message : String(err));
		}
	}

	/** Tell instance `instanceId` whether to hold Chrome's filename choice for a name, when that changed. */
	async #syncDownloadNaming(instanceId: string): Promise<void> {
		const inst = this.#instances.get(instanceId);
		if (!inst?.socket || inst.info?.downloadsProtocol !== DOWNLOADS_PROTOCOL_VERSION) return;
		let active = false;
		for (const tabKey of this.#downloadNames.keys()) {
			if (this.#tabs.get(tabKey)?.instanceId === instanceId) active = true;
		}
		if (active === this.#namingInstances.has(instanceId)) return;
		if (active) this.#namingInstances.add(instanceId);
		else this.#namingInstances.delete(instanceId);
		try {
			await this.#rpc(this.#instanceAuthority(inst, "origin"), { op: "nameDownloads", active });
		} catch (err) {
			this.#log("download naming switch failed", { error: err instanceof Error ? err.message : String(err) });
		}
	}

	/** Whether `tabKey` is omp's: some connection drives it, or did until a moment ago (a worker swap). */
	#tabDriven(tabKey: string): boolean {
		if (this.#tabDrivers(tabKey).length > 0) return true;
		const letGo = this.#tabsLetGo.get(tabKey);
		return letGo !== undefined && Date.now() - letGo < DOWNLOAD_ARM_GRACE_MS;
	}

	/**
	 * Follow root-session document responses: a GET of a PDF the tab then shows is in Chrome's viewer, which omp
	 * cannot drive (Chrome detaches the debugger), so Chrome downloads it for the tab with the user's session, unless
	 * it downloaded it by itself. The viewer may commit after the grace (a loaded machine); the PDF waits for it until
	 * the tab commits another document instead.
	 */
	#watchPdfNavigation(tab: TabState, method: string, params: Record<string, unknown> | undefined): void {
		if (method === "Page.frameNavigated" && isRecord(params?.frame) && !isChildFrame(params.frame)) {
			const pdf = this.#tabPdfs.get(tab.tabKey);
			if (pdf && !pdf.shown && params.frame.url !== pdf.url) this.#tabPdfs.delete(tab.tabKey);
			return;
		}
		if (params?.type !== "Document" || typeof params.requestId !== "string") return;
		if (method === "Network.requestWillBeSent") {
			const request = params.request;
			if (!isRecord(request) || typeof request.method !== "string") return;
			this.#documentRequests.set(params.requestId, request.method);
			// Responses that never came (cancelled navigations) must not pile up.
			if (this.#documentRequests.size > 256) {
				const oldest = this.#documentRequests.keys().next().value;
				if (oldest !== undefined) this.#documentRequests.delete(oldest);
			}
			return;
		}
		if (method !== "Network.responseReceived") return;
		const requestMethod = this.#documentRequests.get(params.requestId);
		this.#documentRequests.delete(params.requestId);
		const response = params.response;
		if (!isRecord(response) || typeof response.url !== "string" || response.mimeType !== "application/pdf") return;
		if (requestMethod !== "GET" || !this.#tabDriven(tab.tabKey)) return;
		const url = response.url;
		const tabKey = tab.tabKey;
		const pdf: TabPdf = { url, shown: tab.url === url, graced: false, loading: false };
		this.#tabPdfs.set(tabKey, pdf);
		setTimeout(() => {
			pdf.graced = true;
			this.#saveShownPdf(tabKey, pdf);
		}, PDF_DOWNLOAD_GRACE_MS).unref?.();
	}

	/**
	 * Have Chrome download `pdf` for the tab once the tab shows it and the grace is over, unless Chrome downloaded it by
	 * itself. A frame's PDF is no PDF the tab shows: it waits until the tab commits another document.
	 */
	#saveShownPdf(tabKey: string, pdf: TabPdf): void {
		if (!pdf.shown || !pdf.graced) return;
		if (this.#tabPdfs.get(tabKey) === pdf) this.#tabPdfs.delete(tabKey);
		const shown = this.#tabs.get(tabKey);
		if (!shown || this.#downloadOwners.downloaded(tabKey, pdf.url)) return;
		const inst = this.#instances.get(shown.instanceId);
		if (!inst?.socket || inst.info?.downloadsProtocol !== DOWNLOADS_PROTOCOL_VERSION) return;
		this.#log("downloading the PDF a tab shows", { tabKey, url: redactUrlForLog(pdf.url) });
		void this.#rpc(this.#tabAuthority(shown, "origin"), { op: "download", tabId: shown.tabId, url: pdf.url }).catch(
			err => {
				this.#log("PDF download failed", { tabKey, error: err instanceof Error ? err.message : String(err) });
			},
		);
	}

	/** Connections that drive `tabKey`: they claimed it, or hold a page session on it. */
	#tabDrivers(tabKey: string): CdpConnection[] {
		return [...this.#conns.values()].filter(
			conn => conn.claims.has(tabKey) || conn.sessionsForTab(tabKey, "page").length > 0,
		);
	}

	/**
	 * A download Chrome created or changed. A new one is attributed to the tab that started it (`reportedTabId`, the
	 * tab whose page reported it, when one did), named if that tab's wait asked for a name, and every other armed tab
	 * hears why it is not theirs. The owner's page sessions get `OMP.download` with the item on every change.
	 */
	#onDownload(inst: ExtInstance, item: RelayDownloadItem, reportedTabId: number | undefined): void {
		const itemKey = tabKeyOf(inst.code, item.id);
		let owner = this.#downloadOwners.owner(itemKey);
		if (owner === undefined) {
			const reportedBy = reportedTabId === undefined ? undefined : tabKeyOf(inst.code, reportedTabId);
			owner = this.#downloadOwners.created(itemKey, item, reportedBy, tabKey => this.#tabDriven(tabKey));
			this.#log("download attributed", { item: itemKey, owner });
			this.#nameDownload(inst, item.id, owner);
			for (const tabKey of this.#downloadOwners.armedTabs()) {
				if (owner.kind === "tab" && owner.tabKey === tabKey) continue;
				this.#emitToTab(tabKey, "OMP.downloadSeen", {
					url: item.finalUrl || item.url,
					reason: downloadElsewhereReason(owner, tabKey),
				});
			}
		}
		if (item.state !== "in_progress") this.#downloadOwners.finished(itemKey);
		if (owner.kind === "tab") this.#emitToTab(owner.tabKey, "OMP.download", { download: item });
	}

	/** Answer Chrome's filename choice for new download `id`, held while its browser names downloads. */
	#nameDownload(inst: ExtInstance, id: number, owner: DownloadOwner): void {
		if (!this.#namingInstances.has(inst.instanceId)) return;
		const filename = owner.kind === "tab" ? this.#downloadNames.get(owner.tabKey) : undefined;
		// A name is for one download; the wait asks again for the next.
		if (filename !== undefined && owner.kind === "tab") this.#downloadNames.delete(owner.tabKey);
		void this.#rpc(this.#instanceAuthority(inst, "origin"), {
			op: "nameDownload",
			downloadId: id,
			...(filename === undefined ? {} : { filename }),
		})
			.catch(err => {
				this.#log("download naming failed", { id, error: err instanceof Error ? err.message : String(err) });
			})
			.then(() => this.#syncDownloadNaming(inst.instanceId));
	}

	/**
	 * Send a relay-private event about `tabKey` (named by its page `targetId`) on the root session of every connection
	 * driving it: the tab's own sessions end while Chrome keeps it detached.
	 */
	#emitToTab(tabKey: string, method: string, params: Record<string, unknown>): void {
		const event = { targetId: pageTargetIdFromKey(tabKey), ...params };
		const drivers = this.#tabDrivers(tabKey);
		for (const conn of drivers) this.#emit(conn, method, event);
		if (drivers.length > 0 || method !== "OMP.download") return;
		// Between workers (Chrome detached the tab for its PDF viewer): the next one that arms the tab gets it.
		const now = Date.now();
		const held = (this.#heldTabEvents.get(tabKey) ?? []).filter(entry => now - entry.at < HELD_TAB_EVENT_MS);
		held.push({ method, params: event, at: now });
		this.#heldTabEvents.set(tabKey, held.slice(-HELD_TAB_EVENTS));
	}

	/**
	 * Send one physical request under `auth`, the authority its operation took before its first await. Synchronous, so
	 * it adds no promise hop: the fence refuses a request whose socket, run, removed id or object is no longer current
	 * with a rejected promise, never a throw, and nothing else happens. Then `commit`, if given, reads what the request
	 * still needs and publishes its own state in the same synchronous block as the send: it runs only for an admitted
	 * request, and `false` skips it, which resolves `undefined` with nothing sent. Only then are the id, timer and
	 * pending entry registered and the frame sent; a send that throws removes them again and rejects with a
	 * {@link TransportSendError} that keeps the thrown error's message.
	 */
	#rpc(
		auth: SendAuthority,
		req: RelayRpcRequest,
		timeoutMs = RPC_TIMEOUT_MS,
		onLateResult?: (result: unknown) => void,
		commit?: (call: Promise<unknown>) => boolean,
	): Promise<unknown> {
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		const refused = this.#refusal(auth);
		if (refused) {
			reject(refused);
			return promise;
		}
		if (commit && !commit(promise)) {
			resolve(undefined);
			return promise;
		}
		const inst = auth.inst;
		// The fence admitted the request, so the instance has a socket.
		const socket = inst.socket!;
		const id = ++this.#rpcSeq;
		const key = `${inst.instanceId}:${id}`;
		const timer = setTimeout(() => {
			this.#pendingRpc.delete(key);
			if (onLateResult) {
				const expiry = setTimeout(() => {
					this.#lateRpc.delete(key);
					if (this.#conns.size === 0) void this.#updateIdleExtensions();
				}, LATE_RPC_KEEP_MS);
				expiry.unref?.();
				this.#lateRpc.set(key, { onResult: onLateResult, timer: expiry });
			}
			reject(new RpcTimeoutError(`extension rpc '${req.op}' timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		this.#pendingRpc.set(key, { resolve, reject, timer });
		// A pending call defers an extension update (see #reloadBlocker): retry it once the call and its cleanup settle.
		void promise
			.catch(() => undefined)
			.then(() => {
				if (this.#conns.size === 0) void this.#updateIdleExtensions();
			});
		// Only in a tab omp drives may the extension empty another extension's frames to get past Chrome's refusal.
		const sent =
			req.op === "attach" || req.op === "send"
				? { ...req, clearForeignFrames: this.#claimed(tabKeyOf(inst.code, req.tabId)) }
				: req;
		try {
			socket.send(JSON.stringify({ t: "rpc", id, ...sent } satisfies RelayToExtMessage));
		} catch (err) {
			// Nothing reached the extension: no deadline or pending entry may outlive this request, and its failure is
			// the transport's, never an answer from Chrome.
			clearTimeout(timer);
			this.#pendingRpc.delete(key);
			reject(new TransportSendError(err));
		}
		return promise;
	}

	/**
	 * Close a tab omp opened, under `auth`, the authority of the operation that decided to close it, and `closeUrl`, the
	 * page it meant to close, captured as it decided. Its owner is the object the close is for: `auth.tab`, else the
	 * key's object as the close begins, before any await. The extension retries a close Chrome refuses before answering,
	 * so the caller holds its relay lease through the retry. Only an admitted close marks its tab closing, while it is
	 * pending and once it succeeded; another close's failure never clears that. A close that fails (Chrome refusing every
	 * try, a timeout, its socket lost, or begun offline) is queued with its URL and owner for that browser's next hello,
	 * unless the key shows another owner's object by then: one that is not the owner and that the hello whose new
	 * socket lost this close's socket did not restore. A stale one (its object replaced, its id removed, its named run
	 * ended) is not queued. The next hello closes the queued tab only if it still shows that URL and is the owner or an
	 * object that same hello restored. One whose socket a new socket replaced is retried at once on the replacing
	 * socket, while the queue holds this close's own entry and the key shows its URL: as this same close when nothing
	 * was sent, else as that close's own cleanup; a refused retry leaves the entry for the next hello. This checks no
	 * session holder or claim, so an explicit close of a held tab still goes out: a caller that must spare a held tab
	 * checks that before it calls.
	 */
	async #closeTab(key: string, tabId: number, auth: SendAuthority, closeUrl: string): Promise<void> {
		const intent: CloseIntent = { url: closeUrl, owner: auth.tab ?? this.#tabs.get(key) };
		const admission: { sent: boolean; tab: TabState | undefined; socket: RelaySocket | null } = {
			sent: false,
			tab: undefined,
			socket: null,
		};
		try {
			await this.#rpc(auth, { op: "removeTab", tabId }, RPC_TIMEOUT_MS, undefined, () => {
				admission.sent = true;
				admission.socket = auth.inst.socket;
				admission.tab = auth.tab ?? this.#tabs.get(key);
				if (admission.tab) admission.tab.closes++;
				return true;
			});
			if (admission.tab) {
				admission.tab.closed = true;
				admission.tab.closes--;
			}
		} catch (err) {
			// This close no longer holds its tab closing: a later detach is Chrome's own again, unless another close
			// of the tab is pending or succeeded.
			if (admission.tab) admission.tab.closes--;
			const inst = auth.inst;
			if (err instanceof StaleSendError || inst.code !== auth.code || inst.removedTabIds.has(tabId)) throw err;
			// Another owner's object holds the key: a queued close must never reach it. An object the hello whose new
			// socket lost this close's socket restored is this tab, back under that hello.
			const current = this.#tabs.get(key);
			if (
				current &&
				current !== intent.owner &&
				!(err instanceof ExtensionSocketLostError && err.by > 0 && current.restoredBy === err.by)
			)
				throw err;
			this.#closeOnHello.set(key, intent);
			// The socket that failed this close was replaced by another adopted one: drain this close's own queue entry
			// there now, once, if the key still shows the same page in the same run. A failed retry queues again, and
			// retries only after yet another replacement.
			const failed = admission.sent ? admission.socket : auth.socket;
			const replacing = inst.socket;
			if (!(err instanceof ExtensionSocketLostError) || !replacing || replacing === failed) throw err;
			if (this.#closeOnHello.get(key) !== intent || current?.url !== closeUrl) throw err;
			this.#closeOnHello.delete(key);
			const retry = this.#closeTab(
				key,
				tabId,
				{
					inst,
					code: inst.code,
					socket: replacing,
					named: inst.browserSession !== "",
					scope: "run",
					tab: current,
					tabId,
				},
				closeUrl,
			);
			if (!admission.sent) return await retry;
			void retry.catch(() => undefined);
			throw err;
		}
	}
}

/** Most hidden frames a tab holds for its next worker; older reports give way to newer ones. */
const MAX_HIDDEN_FRAMES = 16;
/** Longest extension id, path or title a hidden-frame report keeps. */
const HIDDEN_FRAME_FIELD_MAX = 100;

/** `text` on one line, without control, format or line/paragraph separator characters, at most `max` characters. */
function singleLine(text: string, max: number): string {
	return text
		.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
		.trim()
		.slice(0, max);
}
