/**
 * Tabs another extension asked omp to stay out of, such as one a password manager opened to sign the user in.
 *
 * The relay attaches to every tab of a browser it drives, and any debugger on a page can read what is typed there. An
 * extension that fills credentials sends `{ omp: "yieldTab", tabId }` with `chrome.runtime.sendMessage`; omp detaches,
 * tells the relay the tab is gone, and refuses it until it closes. The answer is `{ ok: true }` once the tab is
 * recorded and no omp debugger, frame sweep or overlay is left in it. Web pages cannot ask.
 *
 * Kept in `chrome.storage.session`, so it outlives the worker. An extension reload clears that storage, so a yielded
 * tab counts as busy, which defers omp's own update reloads until it closes.
 */
import { foreignFramesSettled } from "../foreign-frames";
import { evictTab } from "./attachments";
import { releaseOverlay } from "./overlay-host";
import { broadcastRelayEvent, setBusy } from "./relay";

const YIELDED_KEY = "omp.yieldedTabs";

const yielded = new Set<number>();
let loaded = false;
let loading: Promise<void> | null = null;

/** Resolves once the tabs yielded before a worker restart are known; {@link isYielded} may miss them until then. */
export function yieldedTabsLoaded(): Promise<void> {
	loading ??= load();
	return loading;
}

async function load(): Promise<void> {
	try {
		const stored = await chrome.storage.session.get<{ [YIELDED_KEY]: number[] }>({ [YIELDED_KEY]: [] });
		for (const tabId of stored[YIELDED_KEY] ?? []) yielded.add(tabId);
	} catch {
		// Without session storage no request was ever answered with `ok`.
	}
	loaded = true;
	setBusy("yield", yielded.size > 0);
}

function save(): Promise<void> {
	setBusy("yield", yielded.size > 0);
	return chrome.storage.session.set({ [YIELDED_KEY]: [...yielded] });
}

export function isYielded(tabId: number): boolean {
	return yielded.has(tabId);
}

/** Tab `tabId` closed: forget it; whether it was yielded, so the relay already heard that it is gone. */
export function forgetYielded(tabId: number): boolean {
	if (yielded.delete(tabId)) {
		// A closed tab's id is not used again in this browser run, so a stale record is harmless.
		void save().catch(() => {});
		return true;
	}
	// Its close may be what woke the worker.
	if (!loaded) void yieldedTabsLoaded().then(() => forgetYielded(tabId));
	return false;
}

async function yieldTab(tabId: number): Promise<void> {
	await yieldedTabsLoaded();
	await chrome.tabs.get(tabId);
	if (!yielded.has(tabId)) {
		broadcastRelayEvent({ t: "tabRemoved", tabId });
		yielded.add(tabId);
	}
	await save();
	// From here on omp starts nothing new in the tab; wait out what already runs.
	await evictTab(tabId);
	await foreignFramesSettled(tabId);
	await releaseOverlay(tabId);
}

function requestedTab(message: unknown): number | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	if (!("omp" in message) || message.omp !== "yieldTab" || !("tabId" in message)) return undefined;
	return typeof message.tabId === "number" ? message.tabId : undefined;
}

/** Answer other extensions' `yieldTab` requests. */
export function installTabYielding(): void {
	void yieldedTabsLoaded();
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
