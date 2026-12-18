/**
 * The worker's side of the page overlay (`overlay.js`, a content script injected on demand): relay `overlay` RPCs
 * and `input` pushes, panel activity (edge, tag, group pill), and the overlay's Stop/Open/Dismiss events.
 */
import type { OverlayAction, OverlayInput } from "../../../coding-agent/src/tools/browser/relay/protocol";
import type {
	OverlayCommand,
	OverlayEvent,
	PanelEvent,
	PanelRequestMap,
	RpcSessionInfo,
	TabActivity,
} from "../messages";
import { setBusy } from "./relay";
import { RPC_ABORT_LINE, type RpcSessions } from "./rpc-sessions";
import { SessionValue } from "./session-store";

/** The overlay bundle, relative to the extension root. */
const OVERLAY_SCRIPT = "overlay.js";

/** Give a panel already showing the owner one local round trip to accept Stop. */
const PANEL_STOP_ACK_MS = 300;

/** What a tab's overlay was last told to show. */
interface StoredActivity {
	activity: Exclude<TabActivity, { state: "idle" }>;
	role: "main" | "secondary";
}

/** Tabs the relay mounted the overlay in (its driver's claims). */
const mounted = new SessionValue<number[]>("omp.overlayMounted", () => []);
/** Non-idle activity per tab id. */
const activities = new SessionValue<Record<string, StoredActivity>>("omp.tabActivity", () => ({}));
/** Groups whose secondary-tab pill the user dismissed. */
const dismissedGroups = new SessionValue<number[]>("omp.dismissedGroups", () => []);

/** A reload mid-turn would strand a working tab's tag; tell the relay while any tab is working. */
function reportWorking(stored: Record<string, StoredActivity>): void {
	let working = false;
	for (const tabId in stored) {
		if (stored[tabId]?.activity.state !== "working") continue;
		working = true;
		break;
	}
	setBusy("activity", working);
}

/** Chrome's error for a message to a tab with no overlay listening (never injected, or gone with a navigation). */
function isNoReceiver(error: unknown): boolean {
	return /Receiving end does not exist/.test(String(error));
}

function send<T>(tabId: number, command: OverlayCommand): Promise<T> {
	return chrome.tabs.sendMessage<OverlayCommand, T>(tabId, command, { frameId: 0 });
}

/** Ensure the overlay runs in `tabId`'s top frame and send it `command`; resolves with the overlay's answer. */
export async function overlay<T = unknown>(tabId: number, command: OverlayCommand): Promise<T> {
	try {
		return await send<T>(tabId, command);
	} catch (error) {
		if (!isNoReceiver(error)) throw error;
	}
	// The script is idempotent: a concurrent injection into the same document reuses the first one's host.
	await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: [OVERLAY_SCRIPT] });
	return await send<T>(tabId, command);
}

/** Send `command` only where an overlay already runs; `absent` when none does. */
async function overlayIfPresent<T>(tabId: number, command: OverlayCommand, absent: T): Promise<T> {
	try {
		return await send<T>(tabId, command);
	} catch (error) {
		if (isNoReceiver(error)) return absent;
		throw error;
	}
}

/** Answer a relay `overlay` RPC. `hide` settles only after the overlay is invisible on screen. */
export async function relayOverlay(tabId: number, action: OverlayAction): Promise<{}> {
	const tabs = await mounted.get();
	switch (action) {
		case "mount":
			await overlay(tabId, { omp: "overlay", op: "mount" });
			if (!tabs.includes(tabId)) {
				tabs.push(tabId);
				void mounted.save();
			}
			break;
		case "unmount": {
			const index = tabs.indexOf(tabId);
			if (index >= 0) {
				tabs.splice(index, 1);
				void mounted.save();
			}
			await overlayIfPresent(tabId, { omp: "overlay", op: "unmount" }, true);
			break;
		}
		case "hide":
		case "show":
			// Nothing to hide where no overlay runs.
			await overlayIfPresent(tabId, { omp: "overlay", op: action }, true);
			break;
	}
	return {};
}

/** Forward an acknowledged input to the tab's overlay, if the relay mounted one there. */
export function relayInput(tabId: number, input: OverlayInput): void {
	void mounted.get().then(tabs => {
		if (!tabs.includes(tabId)) return;
		void overlay(tabId, { omp: "overlay", op: "input", input }).catch(() => {
			// Drawing is cosmetic; the input already happened.
		});
	});
}

/** Remove every relay-mounted overlay: the relay that drove them is gone. */
export async function unmountAll(): Promise<void> {
	const tabs = await mounted.get();
	const released = tabs.splice(0);
	void mounted.save();
	await Promise.allSettled(released.map(tabId => overlayIfPresent(tabId, { omp: "overlay", op: "unmount" }, true)));
}

/**
 * Show a panel conversation's activity in `tabId` (edge and tag) and, as the group pill, in the other tabs of
 * its group. Pages no extension may script (chrome://, the Web Store) show nothing: the overlay is decoration.
 */
export async function setActivity(tabId: number, activity: TabActivity): Promise<void> {
	const [stored, dismissed, tab] = await Promise.all([
		activities.get(),
		dismissedGroups.get(),
		chrome.tabs.get(tabId),
	]);
	const peers =
		tab.groupId === -1
			? []
			: (await chrome.tabs.query({ groupId: tab.groupId })).flatMap(peer =>
					peer.id === undefined || peer.id === tabId ? [] : [peer.id],
				);
	const deliveries: Promise<unknown>[] = [];
	if (activity.state === "idle") {
		delete stored[tabId];
		deliveries.push(overlayIfPresent(tabId, { omp: "overlay", op: "activity", activity, role: "main" }, true));
		for (const peer of peers) {
			if (stored[peer]?.role !== "secondary") continue;
			delete stored[peer];
			deliveries.push(overlayIfPresent(peer, { omp: "overlay", op: "activity", activity, role: "secondary" }, true));
		}
		// The next conversation in this group shows its pill again.
		const index = dismissed.indexOf(tab.groupId);
		if (index >= 0) {
			dismissed.splice(index, 1);
			void dismissedGroups.save();
		}
	} else {
		stored[tabId] = { activity, role: "main" };
		deliveries.push(overlay(tabId, { omp: "overlay", op: "activity", activity, role: "main" }));
		for (const peer of peers) {
			if (stored[peer]?.role === "main") continue;
			stored[peer] = { activity, role: "secondary" };
			if (dismissed.includes(tab.groupId)) continue;
			deliveries.push(overlay(peer, { omp: "overlay", op: "activity", activity, role: "secondary" }));
		}
	}
	void activities.save();
	reportWorking(stored);
	await Promise.allSettled(deliveries);
}

/** A tab finished loading a new document, which lost the overlay: restore what it showed. */
export async function restoreAfterNavigation(tabId: number, groupId: number): Promise<void> {
	const [tabs, stored, dismissed] = await Promise.all([mounted.get(), activities.get(), dismissedGroups.get()]);
	const restores: Promise<unknown>[] = [];
	// Mounting now, not at the next input, keeps the host's insertion out of a click's delivery check.
	if (tabs.includes(tabId)) restores.push(overlay(tabId, { omp: "overlay", op: "mount" }));
	const shown = stored[tabId];
	if (shown && !(shown.role === "secondary" && dismissed.includes(groupId))) {
		restores.push(overlay(tabId, { omp: "overlay", op: "activity", activity: shown.activity, role: shown.role }));
	}
	await Promise.allSettled(restores);
}

/** Forget a closed tab's overlay state. */
export async function forgetTab(tabId: number): Promise<void> {
	const [tabs, stored] = await Promise.all([mounted.get(), activities.get()]);
	const index = tabs.indexOf(tabId);
	if (index >= 0) {
		tabs.splice(index, 1);
		void mounted.save();
	}
	if (stored[tabId]) {
		delete stored[tabId];
		void activities.save();
		reportWorking(stored);
	}
}

/** What the overlay's controls reach in the rest of the worker. */
export interface OverlayEventDeps {
	emit(event: PanelEvent): void;
	/** Whether this tab's window has a panel that could stop a collab turn. */
	panelConnected(windowId: number): boolean;
}

function isOverlayEvent(message: unknown): message is OverlayEvent {
	return (
		typeof message === "object" &&
		message !== null &&
		"omp" in message &&
		message.omp === "overlay-event" &&
		"op" in message &&
		(message.op === "stop" || message.op === "open" || message.op === "dismiss")
	);
}

/** Handle Stop, Open and Dismiss from page overlays. */
export function installOverlayEvents(
	sessions: RpcSessions,
	deps: OverlayEventDeps,
): {
	takeOpen(windowId: number): Promise<RpcSessionInfo | null>;
	acceptStop(request: PanelRequestMap["acceptOverlayStop"][0]): Promise<boolean>;
} {
	// Open is consumed by a listening panel or during boot. Keep the tab, not the potentially stale owner.
	const opened = new Map<number, number>();
	const offers = new Map<string, { tabId: number; sessionKey: string; accept(): void }>();
	const abort = async (tabId: number, windowId: number): Promise<boolean> => {
		const sessionKey = await sessions.withTabOwner(tabId, session => session.sessionKey);
		const panel = deps.panelConnected(windowId);
		if (sessionKey === undefined) {
			// No RPC owner: broadcast so the panel owning a collab chat for this tab
			// acts even if the tab moved to a window with no panel (panels showing
			// other chats ignore it). Delivery can't be confirmed, so report false
			// and let the overlay show the retry hint instead of a false success.
			deps.emit({ event: "overlay", windowId, tabId, action: "stop" });
			return false;
		}
		if (panel) {
			const token = crypto.randomUUID();
			const ack = Promise.withResolvers<boolean>();
			offers.set(token, { tabId, sessionKey, accept: () => ack.resolve(true) });
			const timer = setTimeout(() => {
				offers.delete(token);
				ack.resolve(false);
			}, PANEL_STOP_ACK_MS);
			try {
				deps.emit({ event: "overlay", windowId, tabId, action: "stop", owner: { sessionKey, token } });
				if (await ack.promise) return true;
			} finally {
				clearTimeout(timer);
				offers.delete(token);
			}
		}
		// The owner may have changed while the panel had its chance to stop it.
		// Never abort a replacement chat: the badge the user clicked belonged to
		// the session we offered, not to whoever holds the tab now.
		return (
			(await sessions.withTabOwner(tabId, session => {
				if (session.sessionKey !== sessionKey) return false;
				sessions.send(session.sessionKey, RPC_ABORT_LINE);
				return true;
			})) ?? false
		);
	};
	// Activity stored before a worker restart is still on screen.
	void activities.get().then(reportWorking);
	chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
		if (!isOverlayEvent(message)) return;
		const tab = sender.tab;
		if (tab?.id === undefined || sender.id !== chrome.runtime.id) return;
		const tabId = tab.id;
		switch (message.op) {
			case "open": {
				const { windowId } = tab;
				opened.set(windowId, tabId);
				// Called synchronously so the click in the page still counts as the user gesture `open` requires.
				chrome.sidePanel.open({ windowId }).catch(() => {
					if (!deps.panelConnected(windowId) && opened.get(windowId) === tabId) opened.delete(windowId);
				});
				deps.emit({ event: "overlay", windowId, tabId, action: "open" });
				break;
			}
			case "stop": {
				void abort(tabId, tab.windowId)
					.catch(() => false)
					.then(delivered => overlayIfPresent(tabId, { omp: "overlay", op: "stopAck", delivered }, true))
					.catch(() => {});
				break;
			}
			case "dismiss":
				if (tab.groupId !== -1) {
					const groupId = tab.groupId;
					void dismissedGroups.get().then(groups => {
						if (groups.includes(groupId)) return;
						groups.push(groupId);
						void dismissedGroups.save();
					});
				}
				break;
		}
		sendResponse(true);
	});
	return {
		async takeOpen(windowId) {
			const tabId = opened.get(windowId);
			if (tabId === undefined) return null;
			opened.delete(windowId);
			return (await sessions.withTabOwner(tabId, session => session)) ?? null;
		},
		async acceptStop({ token, sessionKey, commandId }) {
			const offer = offers.get(token);
			if (offer?.sessionKey !== sessionKey) return false;
			return (
				(await sessions.withTabOwner(offer.tabId, owner => {
					if (offers.get(token) !== offer || owner.sessionKey !== sessionKey) return false;
					// Acknowledge only after posting the exact panel RPC to the owner's native port.
					sessions.send(sessionKey, JSON.stringify({ id: commandId, type: "abort_and_restore_queue" }));
					offers.delete(token);
					offer.accept();
					return true;
				})) ?? false
			);
		},
	};
}
