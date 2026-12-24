/**
 * Tabs another extension asked omp to stay out of, such as one a password manager opened to sign the user in.
 *
 * The relay attaches to every tab of a browser it drives, and any debugger on a page can read what is typed there. An
 * extension that fills credentials sends `{ omp: "yieldTab", tabId }` with `chrome.runtime.sendMessage`; omp detaches,
 * tells the relay the tab is gone, and refuses it until it closes. The answer is `{ ok: true }` once no omp debugger is
 * left. Any extension may ask: each can already keep omp out of a page by adding a frame to it. Web pages cannot.
 *
 * Kept in memory only, so a worker restart forgets it: an extension must still check `chrome.debugger.getTargets()`.
 */
import { evictTab } from "./attachments";
import { broadcastRelayEvent } from "./relay";

const yielded = new Set<number>();

export function isYielded(tabId: number): boolean {
	return yielded.has(tabId);
}

/** Tab `tabId` closed: forget it; whether it was yielded, so the relay already heard that it is gone. */
export function forgetYielded(tabId: number): boolean {
	return yielded.delete(tabId);
}

async function yieldTab(tabId: number): Promise<void> {
	await chrome.tabs.get(tabId);
	if (!yielded.has(tabId)) {
		broadcastRelayEvent({ t: "tabRemoved", tabId });
		yielded.add(tabId);
	}
	// After an attach already running for the tab; later ones are refused.
	await evictTab(tabId);
}

function requestedTab(message: unknown): number | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	if (!("omp" in message) || message.omp !== "yieldTab" || !("tabId" in message)) return undefined;
	return typeof message.tabId === "number" ? message.tabId : undefined;
}

/** Answer other extensions' `yieldTab` requests. */
export function installTabYielding(): void {
	chrome.runtime.onMessageExternal.addListener((message, _sender, reply) => {
		const tabId = requestedTab(message);
		if (tabId === undefined) return;
		void yieldTab(tabId).then(
			() => reply({ ok: true }),
			(error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
		);
		// The answer comes later.
		return true;
	});
}
