/**
 * Shares this extension's `chrome.debugger` attachment of a tab among the relay links driving it.
 *
 * Chrome gives an extension one attachment per tab and refuses it a second ("Another debugger is already attached"),
 * while the discovery relay and every rpc session's chat relay each run their own bridge through this worker. A link's
 * `attach` joins the tab's holders and its `detach` leaves them: Chrome attaches for the first holder and detaches
 * after the last. The switches Chrome keeps per attachment ({@link TAB_WIDE_SWITCHES} and root auto-attach) stay on
 * while any holder wants them.
 *
 * Attachments outlive links, as they outlive the bridge's socket: a link that ends leaves its tabs, and an attachment
 * no live link holds (its holders ended, or the worker restarted) goes to the next link's hello or `attach`.
 */
import {
	DEBUGGER_ALREADY_ATTACHED,
	TAB_WIDE_SWITCHES,
} from "../../../coding-agent/src/tools/browser/relay/protocol";
import type { RelayLink } from "./relay";

/** Root-session commands that switch something on the shared attachment. */
const SHARED_SWITCHES = [...TAB_WIDE_SWITCHES, "Target.setAutoAttach"] as const;
type SharedSwitch = (typeof SHARED_SWITCHES)[number];

/** One tab this extension debugs for live links. */
interface Shared {
	holders: Set<RelayLink>;
	/** The links that switched each shared switch on. */
	wants: Map<SharedSwitch, Set<RelayLink>>;
}

const shared = new Map<number, Shared>();
/** The attach or detach running per tab, settled either way; the tab's next one waits for it. */
const pending = new Map<number, Promise<void>>();
/** Tabs a holder's `detach` is detaching, so their `detached` event says the relay asked. */
const detaching = new Set<number>();
/** How many times Chrome ended each tab's attachment (`attachmentEnded`). */
const ends = new Map<number, number>();

/**
 * Attach `origin` to tab `tabId`: join its holders, running `attach` (Chrome's `chrome.debugger.attach`) only when no
 * live link holds the tab.
 *
 * @throws Chrome's refusal of `attach`, except the one for an attachment this extension already holds, which `origin`
 * adopts.
 */
export function attachTab(tabId: number, origin: RelayLink, attach: () => Promise<void>): Promise<void> {
	return serialize(tabId, async () => {
		const tab = shared.get(tabId);
		if (tab) {
			if (origin.open) tab.holders.add(origin);
			return;
		}
		const endsBefore = attachmentEnds(tabId);
		try {
			await attach();
		} catch (error) {
			// Chrome refuses a second attach only to the extension already debugging the tab: this one, for links that
			// ended or from before the worker restarted. That attachment is the one to share.
			if (!DEBUGGER_ALREADY_ATTACHED.test(String(error))) throw error;
		}
		// An attach that outlived its link leaves the tab to the next hello, like the tabs it held. One whose attachment
		// Chrome ended while it answered (the user cancelled the debugging bar) leaves nothing to share, or a later
		// attach would join an attachment that is gone; its answer still goes back as Chrome gave it, and the relay
		// learns of the end from the `detached` event. An attachment still live after all is an orphan, which the next
		// hello adopts, or the next attach on Chrome's "already attached".
		if (origin.open && attachmentEnds(tabId) === endsBefore) {
			shared.set(tabId, { holders: new Set([origin]), wants: new Map() });
		}
	});
}

/**
 * Detach `origin` from tab `tabId`: leave its holders, detaching Chrome's debugger after the last one, and at once
 * from an attachment no live link holds.
 *
 * @throws Chrome's refusal of `chrome.debugger.detach`, such as for a tab it no longer debugs.
 */
export function detachTab(tabId: number, origin: RelayLink): Promise<void> {
	return serialize(tabId, async () => {
		const tab = shared.get(tabId);
		if (tab) {
			leave(tabId, tab, origin);
			if (tab.holders.size > 0) return;
			shared.delete(tabId);
		}
		detaching.add(tabId);
		try {
			await chrome.debugger.detach({ tabId });
		} catch (error) {
			detaching.delete(tabId);
			throw error;
		}
	});
}

/**
 * Run `send`, `origin`'s command on tab `tabId`'s root session. A shared switch stays on while another holder wants
 * it: turning it off for `origin` then only records that, and answers `{}`.
 */
export async function sendToTab(
	tabId: number,
	origin: RelayLink,
	method: string,
	params: Record<string, unknown> | undefined,
	send: () => Promise<unknown>,
): Promise<unknown> {
	const tab = shared.get(tabId);
	if (!tab || !isSharedSwitch(method)) return await send();
	let wanting = tab.wants.get(method);
	if (!wanting) {
		wanting = new Set();
		tab.wants.set(method, wanting);
	}
	const on = method === "Target.setAutoAttach" ? params?.autoAttach === true : params?.enabled === true;
	if (on) wanting.add(origin);
	else wanting.delete(origin);
	if (!on && wanting.size > 0) return {};
	return await send();
}

/**
 * Hand `origin` the tabs in `attached`, this extension's attachments, that no live link holds and no attach or detach
 * is settling; the ones handed over, for its hello. It drives and detaches them as if it had attached them.
 */
export function adoptOrphans(attached: readonly number[], origin: RelayLink): number[] {
	const adopted: number[] = [];
	if (!origin.open) return adopted;
	for (const tabId of attached) {
		if (shared.has(tabId) || pending.has(tabId)) continue;
		shared.set(tabId, { holders: new Set([origin]), wants: new Map() });
		adopted.push(tabId);
	}
	return adopted;
}

/** `origin` ended: it leaves every tab it held; attachments it alone held stay for the next link to adopt. */
export function releaseLink(origin: RelayLink): void {
	for (const [tabId, tab] of shared) {
		leave(tabId, tab, origin);
		if (tab.holders.size === 0) shared.delete(tabId);
	}
}

/** Chrome ended tab `tabId`'s attachment (`chrome.debugger.onDetach`): drop its holders; whether a holder's detach did. */
export function attachmentEnded(tabId: number): boolean {
	ends.set(tabId, attachmentEnds(tabId) + 1);
	shared.delete(tabId);
	return detaching.delete(tabId);
}

/**
 * How many times Chrome has ended tab `tabId`'s attachment. Read before an await and again after it, it shows whether
 * an attachment seen before the await ended meanwhile.
 */
export function attachmentEnds(tabId: number): number {
	return ends.get(tabId) ?? 0;
}

function isSharedSwitch(method: string): method is SharedSwitch {
	return SHARED_SWITCHES.some(known => known === method);
}

/** Drop `origin` from `tab`, turning off for the holders left what only `origin` had switched on. */
function leave(tabId: number, tab: Shared, origin: RelayLink): void {
	tab.holders.delete(origin);
	for (const [method, wanting] of tab.wants) {
		if (!wanting.delete(origin) || wanting.size > 0 || tab.holders.size === 0) continue;
		const off =
			method === "Target.setAutoAttach"
				? { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }
				: { enabled: false };
		void chrome.debugger.sendCommand({ tabId }, method, off).catch(() => {});
	}
}

/** Run `op` once the tab's previous attach or detach settled. */
function serialize(tabId: number, op: () => Promise<void>): Promise<void> {
	const run = (pending.get(tabId) ?? Promise.resolve()).then(op);
	const settled = run.catch(() => {});
	pending.set(tabId, settled);
	void settled.then(() => {
		if (pending.get(tabId) === settled) pending.delete(tabId);
	});
	return run;
}
