/**
 * Streams tab, debugger and download events to the relay, pairs page download reports with Chrome's items, names the
 * downloads a driven tab asked to name, and sets Chrome's automatic-downloads setting for the relay.
 */
import type {
	AutomaticDownloadsSetting,
	RelayDownloadItem,
} from "../../../coding-agent/src/tools/browser/relay/protocol";
import { DownloadPairing } from "../download-pairing";
import { onForeignFramesHidden } from "../foreign-frames";
import { attachmentEnded } from "./attachments";
import { broadcastRelayEvent, nextMoment } from "./relay";
import { snapshot } from "./tabs";

/** Pairs the downloads driven tabs' pages report with Chrome's download items. */
const downloads = new DownloadPairing();

/**
 * How long Chrome's filename choice for a new download may wait for the relay's `nameDownload` while a driven tab
 * names its downloads; past it the download keeps Chrome's own name.
 */
const NAMING_WAIT_MS = 2_000;
/** Item changes the relay hears; byte progress and the file's later removal are not news to it. */
const FORWARDED_CHANGES = ["state", "filename", "error", "danger", "mime", "totalBytes", "fileSize", "finalUrl", "endTime"];

/** Whether the relay names downloads now (`nameDownloads`); while off, Chrome's filename choice is never held. */
let naming = false;
/** Chrome's filename choices waiting for the relay's answer, by download id. */
const heldNames = new Map<number, { suggest: (suggestion?: chrome.downloads.FilenameSuggestion) => void; timer: NodeJS.Timeout }>();
/** The relay's answers that came before Chrome asked for the name, by download id. */
const decidedNames = new Map<number, string | undefined>();
/** Names this extension gave its own downloads (`chrome.downloads.download`), by URL, for the filename listener. */
const ownNames = new Map<string, string>();
/** Downloads the relay asked for (`download`), by URL until Chrome creates the item: the tab they are for. */
const relayRequests = new Map<string, number>();
/** Chrome's items for the relay's `download` requests: forwarded like a page's. */
const relayItems = new Set<number>();
/** The name Chrome suggested for each running download, before any rename, by id. */
const suggestedNames = new Map<number, string>();
/**
 * The moment ({@link nextMoment}) of each open tab's newest event: an activation's report is current only while that
 * event is its own.
 */
const tabRevision = new Map<number, number>();
/** The moment of the newest activation in each window whose activation report still waits on Chrome's answer. */
const windowActivation = new Map<number, number>();

/** The last segment of a path on Chrome's machine, which may use either separator. */
function basename(file: string): string {
	return file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
}

/** Download `url` with the user's session for tab `tabId` (relay `download`); its items name that tab. */
export async function downloadForTab(tabId: number, url: string): Promise<{ downloadId: number }> {
	if (chrome.downloads === undefined) throw new Error("this browser exposes no downloads API to the omp extension");
	relayRequests.set(url, tabId);
	try {
		return { downloadId: await chrome.downloads.download({ url }) };
	} finally {
		relayRequests.delete(url);
	}
}

/** Whether the relay hears about item `item`: a page's download, or one it asked for; not the extension's own exports. */
function forwarded(item: chrome.downloads.DownloadItem): boolean {
	return item.byExtensionId !== chrome.runtime.id || relayItems.has(item.id);
}

function suggestion(filename: string | undefined): chrome.downloads.FilenameSuggestion | undefined {
	return filename === undefined ? undefined : { filename, conflictAction: "overwrite" };
}

/** Turn the relay's download naming on or off; off hands every held download Chrome's own name. */
export function setDownloadNaming(active: boolean): void {
	naming = active;
	if (active) return;
	for (const id of [...heldNames.keys()]) nameDownload(id, undefined);
	decidedNames.clear();
}

/** Give download `id` the relay's `filename` (relative to Chrome's download folder), or Chrome's own when absent. */
export function nameDownload(id: number, filename: string | undefined): void {
	const held = heldNames.get(id);
	if (held) {
		heldNames.delete(id);
		clearTimeout(held.timer);
		held.suggest(suggestion(filename));
		return;
	}
	// Chrome asks for the name after announcing the item, so the answer may come first; it is asked once, soon.
	decidedNames.set(id, filename);
	setTimeout(() => decidedNames.delete(id), NAMING_WAIT_MS * 5);
}

/** Name the download this extension starts for `url`: with a filename listener registered, Chrome ignores the name it was given. */
export function nameOwnDownload(url: string, filename: string): void {
	ownNames.set(url, filename);
}

/** Chrome's item as the relay hears it. */
function relayDownloadItem(item: chrome.downloads.DownloadItem): RelayDownloadItem {
	return {
		id: item.id,
		url: item.url,
		finalUrl: item.finalUrl,
		referrer: item.referrer,
		filename: item.filename,
		mime: item.mime,
		totalBytes: item.totalBytes,
		fileSize: item.fileSize,
		bytesReceived: item.bytesReceived,
		state: item.state,
		...(item.error === undefined ? {} : { error: item.error }),
		...(suggestedNames.has(item.id) ? { suggestedFilename: suggestedNames.get(item.id) } : {}),
		danger: item.danger,
		startTime: item.startTime,
		...(item.endTime === undefined ? {} : { endTime: item.endTime }),
	};
}

/**
 * Let the site of `url` start several downloads without Chrome's "download multiple files" prompt (relay
 * `allowDownloads`). A browser that granted no `contentSettings` exposes no API: the setting is then unknown.
 */
export async function allowAutomaticDownloads(url: string): Promise<AutomaticDownloadsSetting> {
	let site: URL;
	try {
		site = new URL(url);
	} catch {
		throw new Error(`not a URL: ${url}`);
	}
	const origin = site.origin;
	const settings = chrome.contentSettings?.automaticDownloads;
	if (settings === undefined || (site.protocol !== "http:" && site.protocol !== "https:")) {
		return { origin, setting: null, changed: false };
	}
	const primaryUrl = `${origin}/`;
	const before = (await settings.get({ primaryUrl })).setting;
	if (before === "allow") return { origin, setting: before, changed: false };
	await settings.set({ primaryPattern: `${site.protocol}//${site.host}/*`, setting: "allow" });
	// A policy outranks the extension's setting, so read what holds now.
	const after = (await settings.get({ primaryUrl })).setting;
	return { origin, setting: after, changed: after !== before };
}

/** Report an activation from Chrome's answer about its tab, unless a newer event already shows what it would. */
async function reportActivation(tabId: number, windowId: number, activatedAt: number): Promise<void> {
	try {
		const tab = await chrome.tabs.get(tabId);
		// The tab changed or closed, or another tab of the window became active, while Chrome answered: the event that
		// said so is newer than this answer's URL, title and selection. This holds for every link, so it is checked
		// once; each link's own tab read is checked as the report goes out.
		if (tabRevision.get(tabId) !== activatedAt || windowActivation.get(windowId) !== activatedAt) return;
		const snap = snapshot(tab);
		if (snap) broadcastRelayEvent({ t: "tabUpdated", tab: snap }, activatedAt);
	} catch {
		// The tab may have closed before Chrome answered.
	} finally {
		// Any report still waiting in this window is older than this one, so it is stale already.
		if (windowActivation.get(windowId) === activatedAt) windowActivation.delete(windowId);
	}
}

/** Register the listeners that forward browser events to the relay. */
export function installRelayEvents(): void {
	// A browser that runs this script without having granted `downloads` exposes no API here (the permission set
	// rides the loaded manifest, the script re-reads from disk); degrade to no download tracking, never to a dead worker.
	// The extension's own downloads (GIF exports) are no page's.
	chrome.downloads?.onCreated.addListener(item => {
		// Chrome may announce the extension's own item before it names the extension as its starter.
		let tabId = relayRequests.get(item.url);
		if (tabId !== undefined) {
			relayRequests.delete(item.url);
			relayItems.add(item.id);
		} else if (item.byExtensionId === chrome.runtime.id) {
			return;
		} else {
			tabId = downloads.created(item.finalUrl || item.url);
		}
		broadcastRelayEvent({ t: "download", download: relayDownloadItem(item), ...(tabId === undefined ? {} : { tabId }) });
	});
	chrome.downloads?.onChanged.addListener(delta => {
		if (!FORWARDED_CHANGES.some(key => key in delta)) return;
		void chrome.downloads.search({ id: delta.id }).then(
			([item]) => {
				if (!item || !forwarded(item)) return;
				broadcastRelayEvent({ t: "download", download: relayDownloadItem(item) });
				if (item.state !== "in_progress") {
					suggestedNames.delete(item.id);
					relayItems.delete(item.id);
				}
			},
			() => {
				// The item was erased before Chrome answered.
			},
		);
	});
	// Registered once at start, as Chrome requires; a download nobody names gets Chrome's own name at once.
	chrome.downloads?.onDeterminingFilename?.addListener((item, suggest) => {
		if (!forwarded(item)) {
			const own = ownNames.get(item.url);
			ownNames.delete(item.url);
			suggest(own === undefined ? undefined : { filename: own });
			return;
		}
		// Chrome's tentative name, before the relay's rename or a " (1)" suffix.
		suggestedNames.set(item.id, basename(item.filename));
		if (decidedNames.has(item.id)) {
			const filename = decidedNames.get(item.id);
			decidedNames.delete(item.id);
			suggest(suggestion(filename));
			return;
		}
		if (!naming) return;
		const timer = setTimeout(() => nameDownload(item.id, undefined), NAMING_WAIT_MS);
		heldNames.set(item.id, { suggest, timer });
		// The answer comes later.
		return true;
	});

	chrome.debugger.onEvent.addListener((source, method, params) => {
		if (source.tabId === undefined) return;
		if (method === "Page.downloadWillBegin" && typeof params?.guid === "string" && typeof params.url === "string") {
			downloads.report(params.guid, source.tabId, params.url);
		}
		broadcastRelayEvent({ t: "cdpEvent", tabId: source.tabId, sessionId: source.sessionId, method, params });
	});

	chrome.debugger.onDetach.addListener((source, reason) => {
		if (source.tabId === undefined) return;
		const tabId = source.tabId;
		const relayInitiated = attachmentEnded(tabId);
		// The relay's own detach is reported at once: it answers its detach RPC only after this event.
		if (relayInitiated) {
			broadcastRelayEvent({ t: "detached", tabId, reason, relayInitiated });
			return;
		}
		// Chrome detaches on its own when the tab goes where no other extension may debug (its PDF viewer, another
		// extension's page): say where, from the navigation still pending if it has not committed yet.
		void chrome.tabs
			.get(tabId)
			.then(
				tab => tab.pendingUrl || tab.url,
				() => undefined,
			)
			.then(url => broadcastRelayEvent({ t: "detached", tabId, reason, relayInitiated, ...(url ? { url } : {}) }));
	});

	onForeignFramesHidden((tabId, frames) => broadcastRelayEvent({ t: "framesHidden", tabId, frames }));

	chrome.tabs.onCreated.addListener(tab => {
		const snap = snapshot(tab);
		if (snap) broadcastRelayEvent({ t: "tabCreated", tab: snap });
	});

	chrome.tabs.onUpdated.addListener((tabId, _changeInfo, tab) => {
		tabRevision.set(tabId, nextMoment());
		const snap = snapshot(tab);
		if (snap) broadcastRelayEvent({ t: "tabUpdated", tab: snap });
	});

	chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
		const activatedAt = nextMoment();
		tabRevision.set(tabId, activatedAt);
		// The activation's own window, which the tab may leave before Chrome answers.
		windowActivation.set(windowId, activatedAt);
		void reportActivation(tabId, windowId, activatedAt);
	});

	chrome.tabs.onRemoved.addListener(tabId => {
		// A waiting report of the tab then finds no moment of its own, and none comes back: moments only grow.
		tabRevision.delete(tabId);
		broadcastRelayEvent({ t: "tabRemoved", tabId });
	});
}
