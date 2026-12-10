/**
 * The worker's link to the omp relay: one long-lived native messaging port to the omp native host
 * ({@link NATIVE_HOST}), which serves the relay for this browser or joins the one another browser's host serves. Over
 * it run the hello, RPC dispatch, `input` pushes, and extension → relay calls.
 *
 * Each `linked` from the host starts a link epoch, ended by `unlinked` (the relay went away; the host finds or becomes
 * the next one and links again by itself) or by losing the port (the host exited; the worker reconnects with
 * backoff). RPC ids and calls belong to one epoch. An attempt the host never answers is dropped after
 * {@link LINK_DEADLINE_MS} and retried, so a port Chrome kept alive past its host cannot block the relay forever.
 *
 * Service-worker lifetime: the open native port keeps the worker alive; a chrome.alarms tick revives it and
 * reconnects after Chrome reaps it.
 */
import {
	DOWNLOADS_PROTOCOL_VERSION,
	EXTENSION_RELOAD_PROTOCOL_VERSION,
	type ExtToRelayMessage,
	isTabEvent,
	OVERLAY_PROTOCOL_VERSION,
	type OverlayInput,
	PANEL_PROTOCOL_VERSION,
	type PanelCall,
	type RelayRpcRequest,
	type RelayToExtMessage,
	type TabSnapshot,
} from "../../../coding-agent/src/tools/browser/relay/protocol";
import { ownedDebuggerTabs } from "../debugger-ownership";
import { adoptOrphans, attachmentEnds, releaseLink } from "./attachments";
import {
	type FromNativeHost,
	NATIVE_HOST,
	type RelayStatus,
	type ToNativeHost,
} from "../messages";
import { type CallFrame, RelayCalls } from "./calls";
import { ensureBrowserSession, ensureInstanceId } from "./identity";
import { snapshot } from "./tabs";

/**
 * The omp version that installed this script, declared by the line the installer puts above it
 * (`stampRelayExtensionScript`); undeclared in an unstamped build. Read from the script, not the manifest:
 * after the files change, a Chrome restart re-reads manifest.json but keeps running the old service worker.
 */
declare const OMP_INSTALL_VERSION: string | undefined;
/** The extension build this script belongs to, declared beside `OMP_INSTALL_VERSION`; undeclared when unstamped. */
declare const OMP_INSTALL_BUILD: string | undefined;

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 10_000;
/** How long a link attempt may stay unlinked before the worker drops it and retries. */
const LINK_DEADLINE_MS = 15_000;


/** One link epoch, from a `linked` to the next `unlinked` or port loss; open while it lasts. */
export interface RelayLink {
	readonly open: boolean;
}

/** What the relay link hands to the rest of the worker. */
export interface RelayHandlers {
	/** Run one RPC; `origin` is the link epoch it came in on, which alone can carry its answer. */
	rpc(request: RelayRpcRequest, origin: RelayLink): Promise<unknown>;
	/** An acknowledged input for a tab's overlay. */
	input(tabId: number, input: OverlayInput): void;
	/** The link opened or ended. */
	status(status: RelayStatus): void;
	/** The link ended; the relay released everything it drove. */
	disconnected(): void;
}

/**
 * Orders moments that run in different tasks: a tab event or activation firing, and a link's tab read answering. Each
 * takes the next number where it runs, and the worker runs one task or reaction at a time, so the smaller number came
 * first.
 */
let moment = 0;

/** The next {@link moment}: mark one where it runs. */
export function nextMoment(): number {
	return ++moment;
}

/** A link epoch and the extension → relay calls in flight on it. */
class Link implements RelayLink {
	readonly calls = new RelayCalls();
	/** The {@link moment} Chrome answered this link's tab read for its hello; unset until then. */
	tabsReadAt: number | undefined;
	#open = true;
	/** The tab events posted on this link. */
	#tabEvents = 0;
	/** The `call` frames made before this link's hello, which go out right after it; null once it is posted. */
	#heldCalls: CallFrame[] | null = [];

	/**
	 * @param number The number this link's `linked` carried, which tags its frames; undefined from an older host, and
	 * then the link posts untagged frames and an uncounted hello.
	 */
	constructor(readonly number: number | undefined) {}

	get open(): boolean {
		return this.#open;
	}

	/** Post `message` on `port` under this link; a tab event counts toward its hello. Throws when the port is gone. */
	postOn(port: chrome.runtime.Port, message: ExtToRelayMessage): void {
		const line = JSON.stringify(message);
		const frame: ToNativeHost =
			this.number === undefined ? { t: "relay", line } : { t: "relay", line, link: this.number };
		port.postMessage(frame);
		if (isTabEvent(message)) this.#tabEvents++;
	}

	/** Chrome answered this link's tab read: mark the moment, and give the tab events the link posted before it. */
	tabsRead(): number {
		this.tabsReadAt = nextMoment();
		return this.#tabEvents;
	}

	/**
	 * Post `call` through `send` once this link's hello is posted, holding it until then: the relay answers no call a
	 * socket sends before its hello. Whether the link took it.
	 */
	sendCall(call: CallFrame, send: (message: ExtToRelayMessage) => boolean): boolean {
		if (this.#heldCalls === null) return send(call);
		this.#heldCalls.push(call);
		return true;
	}

	/** This link's hello was posted through `send`: post its held calls that still wait for an answer, in order. */
	helloPosted(send: (message: ExtToRelayMessage) => unknown): void {
		const held = this.#heldCalls ?? [];
		this.#heldCalls = null;
		// A held call that timed out has failed already, and nothing waits for its answer.
		for (const call of held) if (this.calls.isPending(call.id)) send(call);
	}

	/** End the epoch; its pending calls fail with `reason`, and it leaves the tabs it attached. */
	close(reason: string): void {
		this.#open = false;
		this.calls.failAll(reason);
		releaseLink(this);
	}
}

let handlers: RelayHandlers | null = null;
/** The port to the native host, while it is connected. */
let hostPort: chrome.runtime.Port | null = null;
/** The current link epoch, while a relay listens for this browser. */
let link: Link | null = null;
/** The browser's reason the last native host port closed; cleared by a link. See {@link RelayStatus.hostError}. */
let hostError: string | undefined;
let reconnectDelay = RECONNECT_MIN_MS;
let reconnectTimer: NodeJS.Timeout | null = null;
let deadlineTimer: NodeJS.Timeout | null = null;
/** Reasons the worker is doing work an extension reload would destroy. */
const busyReasons = new Set<string>();

/** Send `message` to the relay; false while unlinked. */
export function post(message: ExtToRelayMessage): boolean {
	if (!link || !hostPort) return false;
	try {
		link.postOn(hostPort, message);
		return true;
	} catch {
		// The host is gone; its onDisconnect ends the link.
		return false;
	}
}

/**
 * Mark work under `reason` that an extension reload would destroy, or clear it; the relay hears every change of
 * whether any reason holds, so it defers self-update reloads meanwhile.
 */
export function setBusy(reason: string, busy: boolean): void {
	const before = busyReasons.size > 0;
	if (busy) busyReasons.add(reason);
	else busyReasons.delete(reason);
	const after = busyReasons.size > 0;
	if (after !== before) post({ t: "busy", busy: after });
}

/**
 * Ask the relay for something the side panel needs; rejects when the link ends or the relay takes too long. A call
 * made before the link's hello waits for that hello, within its own deadline.
 */
export function callRelay(call: PanelCall): Promise<unknown> {
	if (!link) return Promise.reject(new Error("omp relay is not connected"));
	const origin = link;
	return origin.calls.start(call, frame => origin.sendCall(frame, post));
}

/** The relay link as the panel shows it. */
export function relayStatus(): RelayStatus {
	return {
		connected: link !== null,
		extensionVersion:
			typeof OMP_INSTALL_VERSION === "string" ? OMP_INSTALL_VERSION : undefined,
		hostError,
	};
}

async function setBadge(connected: boolean): Promise<void> {
	try {
		await chrome.action.setBadgeText({ text: connected ? "on" : "" });
		await chrome.action.setTitle({ title: connected ? "omp · Terminal browser relay connected" : "omp · Terminal browser relay disconnected" });
		await chrome.action.setBadgeBackgroundColor({
			color: connected ? "#1a7f37" : "#8b8b8b",
		});
	} catch {
		// Badge is cosmetic; never let it break the relay loop.
	}
}

/** The hello `origin` opens with; it adopts the attachments it reports (`adoptOrphans`). */
async function buildHello(origin: Link): Promise<ExtToRelayMessage> {
	// The tab events the link posted before Chrome answered the query are older than its answer. Count them, and mark
	// the moment, in the answer's own reaction, a microtask: no tab listener can post first, since each runs in a task
	// of its own.
	let tabEventsBeforeSnapshot = 0;
	const [tabs, targets] = await Promise.all([
		chrome.tabs.query({}).then(tabs => {
			tabEventsBeforeSnapshot = origin.tabsRead();
			return tabs;
		}),
		chrome.debugger.getTargets(),
	]);
	const snapshots: TabSnapshot[] = [];
	for (const tab of tabs) {
		const snap = snapshot(tab);
		if (snap) snapshots.push(snap);
	}
	// Chrome can end an attachment while its probe runs; the end count read first shows that it did.
	const endsBefore = new Map<number, number>();
	for (const { tabId } of targets) if (tabId !== undefined) endsBefore.set(tabId, attachmentEnds(tabId));
	// `attached` is true for DevTools or another extension too; only our own attachment answers a command.
	const owned = await ownedDebuggerTabs(targets, (tabId) =>
		chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo"),
	);
	const versionMatch = /Chrome\/[\d.]+/.exec(navigator.userAgent);
	return {
		t: "hello",
		instanceId: await ensureInstanceId(),
		browserSession: await ensureBrowserSession(),
		userAgent: navigator.userAgent,
		browserVersion: versionMatch?.[0] ?? "Chrome/unknown",
		discardedTabsProtocol: 1, // Keep in sync with the relay protocol version.
		ompVersion:
			typeof OMP_INSTALL_VERSION === "string" ? OMP_INSTALL_VERSION : undefined,
		ompBuild:
			typeof OMP_INSTALL_BUILD === "string" ? OMP_INSTALL_BUILD : undefined,
		reloadProtocol: EXTENSION_RELOAD_PROTOCOL_VERSION,
		// A degraded worker (no downloads API) omits the capability, so the relay answers lookups with
		// the actionable "predates download tracking" error instead of a generic not-found.
		downloadsProtocol:
			chrome.downloads === undefined ? undefined : DOWNLOADS_PROTOCOL_VERSION,
		overlayProtocol: OVERLAY_PROTOCOL_VERSION,
		panelProtocol: PANEL_PROTOCOL_VERSION,
		// Only a numbered link counts: an unnumbered one's frames are untagged, so its relay may also get frames an
		// earlier link posted, and an uncounted hello has the relay apply them all.
		...(origin.number === undefined ? {} : { tabEventsBeforeSnapshot }),
		tabs: snapshots,
		// Last, right before the hello goes out: another link may have taken a tab meanwhile. A tab whose attachment
		// Chrome ended since its probe has nothing left to adopt.
		attachedTabIds: adoptOrphans(
			owned.filter(tabId => attachmentEnds(tabId) === endsBefore.get(tabId)),
			origin,
		),
	};
}

function handleRelayLine(raw: string, origin: Link, sendReply: (message: ExtToRelayMessage) => void): void {
	let msg: RelayToExtMessage;
	try {
		msg = JSON.parse(raw);
	} catch {
		return;
	}
	switch (msg.t) {
		case "reload":
			// The relay rewrote this extension's files; reloading re-reads them (a Chrome restart would not).
			chrome.runtime.reload();
			return;
		case "input":
			handlers?.input(msg.tabId, msg.input);
			return;
		case "callResult":
			origin.calls.settle(msg);
			return;
		case "rpc": {
			// Answer only within the epoch the RPC came in on: RPC ids are local to it, and the relay already failed
			// the call when it ended.
			const answer = (reply: ExtToRelayMessage): void => {
				if (origin.open) sendReply(reply);
			};
			const { id } = msg;
			const run = handlers
				? handlers.rpc(msg, origin)
				: Promise.reject(new Error("worker not ready"));
			void run
				.then((result) => answer({ t: "rpcResult", id, ok: true, result }))
				.catch((err: unknown) => {
					answer({
						t: "rpcResult",
						id,
						ok: false,
						error: err instanceof Error ? err.message : String(err),
					});
				});
			return;
		}
	}
}

/** Chat links, each with the function that sends on its port. */
const chatLinks = new Map<Link, (message: ExtToRelayMessage) => void>();

/**
 * Forward browser lifecycle events to each bridge tracking this Chrome profile. An activation's report passes its
 * activation's {@link moment} as `activatedAt`, and skips a link whose hello read the tabs after it: that list already
 * shows the activation, and the report would only bring back what Chrome read when it answered. A link that has not
 * read them yet gets the report, which then counts toward its hello like any tab event.
 */
export function broadcastRelayEvent(message: ExtToRelayMessage, activatedAt = Number.POSITIVE_INFINITY): void {
	// Moments start at 1, so an unread link's 0 is before any activation.
	if ((link?.tabsReadAt ?? 0) < activatedAt) post(message);
	for (const [origin, send] of chatLinks) if ((origin.tabsReadAt ?? 0) < activatedAt) send(message);
}

/**
 * Bind browser traffic to an already-open chat port, independently of the discovery relay. `number` is the one the
 * port's `linked` carried.
 */
export function connectChatRelay(
	port: chrome.runtime.Port,
	number: number | undefined,
): { receive(line: string): void; close(): void } {
	const origin = new Link(number);
	const send = (message: ExtToRelayMessage): void => {
		if (!origin.open) return;
		try {
			origin.postOn(port, message);
		} catch {
			close();
		}
	};
	const close = (): void => {
		origin.close("chat relay disconnected");
		chatLinks.delete(origin);
	};
	// The link hears the browser's events from its start, as the discovery link does: its hello counts the ones posted
	// before its tab read, and its relay applies the rest after the hello.
	chatLinks.set(origin, send);
	void buildHello(origin)
		.then(hello => {
			if (!origin.open) return;
			send(hello);
			origin.helloPosted(send);
		})
		.catch(() => {
			close();
			port.disconnect();
		});
	return { receive: line => handleRelayLine(line, origin, send), close };
}

/** A relay listens for this browser: start a new epoch, numbered `number` when the host gave one, and say hello. */
function linked(number: number | undefined): void {
	if (link) unlinked("omp relay changed");
	clearLinkDeadline();
	reconnectDelay = RECONNECT_MIN_MS;
	hostError = undefined;
	const epoch = new Link(number);
	link = epoch;
	void setBadge(true);
	void buildHello(epoch).then((hello) => {
		if (link !== epoch || !post(hello)) return;
		epoch.helloPosted(post);
		// A new link starts idle; tell the relay right away when it isn't.
		if (busyReasons.size > 0) post({ t: "busy", busy: true });
	});
	handlers?.status(relayStatus());
}

/** The relay went away: end the epoch, failing its calls with `reason`. */
function unlinked(reason: string): void {
	clearLinkDeadline();
	const epoch = link;
	link = null;
	void setBadge(false);
	if (!epoch) return;
	epoch.close(reason);
	handlers?.disconnected();
	handlers?.status(relayStatus());
}

function scheduleReconnect(): void {
	const delay = reconnectDelay;
	reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
	clearTimeout(reconnectTimer ?? undefined);
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		connectRelay();
	}, delay);
}

function clearLinkDeadline(): void {
	clearTimeout(deadlineTimer ?? undefined);
	deadlineTimer = null;
}

function enforceLinkDeadline(port: chrome.runtime.Port): void {
	clearLinkDeadline();
	deadlineTimer = setTimeout(() => {
		deadlineTimer = null;
		if (link || hostPort !== port) return;
		hostPort = null;
		port.disconnect();
		scheduleReconnect();
	}, LINK_DEADLINE_MS);
}

/** Open the port to the native host and ask it to link this browser, unless the port is open. */
export function connectRelay(): void {
	if (hostPort) return;
	const port = chrome.runtime.connectNative(NATIVE_HOST);
	hostPort = port;
	enforceLinkDeadline(port);
	/** Partial oversized relay lines by chunk id. */
	const chunks = new Map<number, string[]>();
	port.onMessage.addListener((message: FromNativeHost) => {
		if (hostPort !== port) return;
		switch (message.t) {
			case "linked":
				linked(message.link);
				return;
			case "unlinked":
				unlinked(message.reason);
				return;
			case "relay":
				if (link) handleRelayLine(message.line, link, post);
				return;
			case "chunk": {
				const parts = chunks.get(message.id) ?? [];
				parts[message.index] = message.data;
				if (!message.last) {
					chunks.set(message.id, parts);
					return;
				}
				chunks.delete(message.id);
				if (link) handleRelayLine(parts.join(""), link, post);
				return;
			}
		}
	});
	port.onDisconnect.addListener(() => {
		// Reading lastError marks it checked; it says why the host is gone (not installed, crashed).
		const detail = chrome.runtime.lastError?.message;
		if (hostPort !== port) return;
		hostPort = null;
		clearLinkDeadline();
		const hadLink = link !== null;
		unlinked(
			detail
				? `omp native host disconnected: ${detail}`
				: "omp native host disconnected",
		);
		// A port that never linked was refused by the browser (host missing, blocked by policy): `unlinked` reported
		// nothing, so publish the browser's reason. A linked host's exit ("Native host has exited.") is no such refusal.
		if (!hadLink && detail !== hostError) {
			hostError = detail;
			handlers?.status(relayStatus());
		}
		scheduleReconnect();
	});
	const request: ToNativeHost = { t: "link", extensionId: chrome.runtime.id };
	port.postMessage(request);
}

/** Route relay traffic to `relayHandlers`; call before the first connect. */
export function setRelayHandlers(relayHandlers: RelayHandlers): void {
	handlers = relayHandlers;
}
