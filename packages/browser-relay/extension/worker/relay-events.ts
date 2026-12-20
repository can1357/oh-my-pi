/**
 * Streams tab, debugger and download events to the relay, pairs page download reports with Chrome's items, names the
 * downloads a driven tab asked to name, and sets Chrome's automatic-downloads setting for the relay.
 */
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type {
	AutomaticDownloadsSetting,
	RelayDownloadItem,
} from "../../../coding-agent/src/tools/browser/relay/protocol";
import { DOWNLOAD_PAIRING_MS, DownloadPairing } from "../download-pairing";
import { onForeignFramesHidden } from "../foreign-frames";
import { attachmentEnded } from "./attachments";
import { expectDownloadName, releaseDownloadName, suggestDownloadName } from "./download-names";
import { broadcastRelayEvent, onDiscoveryReady, postOwnedDownload } from "./relay";
import { serialize } from "./serialize";
import { SessionValue } from "./session-store";
import { snapshot } from "./tabs";

/** Pairs the downloads driven tabs' pages report with Chrome's download items. */
const downloads = new DownloadPairing();

/** Item changes the relay hears; byte progress and the file's later removal are not news to it. */
const FORWARDED_CHANGES = ["state", "filename", "error", "danger", "mime", "totalBytes", "fileSize", "finalUrl", "endTime"];

/** Names this extension gave its own downloads (`chrome.downloads.download`), by URL, for the filename listener. */
const ownNames = new Map<string, string>();
// The API result and onCreated can arrive in either order. A URL is only
// a reason to defer attribution; only Chrome's returned id identifies a PDF.
interface PdfRequest {
	url: string;
	tabId: number;
	id?: number;
}
const relayRequests = new Set<PdfRequest>();
const pendingPdfs = new Map<number, { url: string; resolve(tabId?: number): void }>();
/** Chrome's items for the relay's `download` requests: forwarded like a page's. */
const relayItems = new Set<number>();
/** Deliver snapshots for one item in Chrome event order, even when search() answers out of order. */
const pendingChanges = new Map<number, Promise<void>>();
interface DownloadSession {
	resumeCount: number;
	relayItem: boolean;
	tabId?: number;
}

// Chrome reuses tab ids across browser runs. Session storage shares exactly that
// lifetime and survives worker suspension; never persist URLs or filenames.
const sessions = new Map<number, SessionValue<DownloadSession>>();
const storageRetries = { readRetries: 1, writeRetries: 1 };

function nonNegativeInteger(value: unknown): boolean {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validDownloadSession(value: unknown): value is DownloadSession {
	return (
		isRecord(value) &&
		Object.keys(value).every(key => key === "resumeCount" || key === "tabId" || key === "relayItem") &&
		nonNegativeInteger(value.resumeCount) &&
		typeof value.relayItem === "boolean" &&
		(!("tabId" in value) || nonNegativeInteger(value.tabId))
	);
}

function newDownloadSession(id: number): SessionValue<DownloadSession> {
	const value = new SessionValue<DownloadSession>("ompDownload:" + id, () => ({ resumeCount: 0, relayItem: false }), {
		validate: validDownloadSession,
		...storageRetries,
	});
	sessions.set(id, value);
	return value;
}

/** Ignore late acknowledgements after completion or erasure. */
export async function rememberDownloadOwner(id: number, tabId: number): Promise<void> {
	const active = sessions.get(id);
	if (!active) return;
	const session = await active.get().catch(() => undefined);
	if (!session || sessions.get(id) !== active || session.tabId !== undefined) return;
	session.tabId = tabId;
	await active.save();
}

function forgetDownload(id: number): void {
	const value = sessions.get(id) ?? newDownloadSession(id);
	sessions.delete(id);
	void value.remove();
	relayItems.delete(id);
	suggestedNames.delete(id);
	releaseDownloadName(id);
}

// A terminal change may be the only event waking a suspended worker. Keep the
// confirmed owner until hello succeeds, even if Chrome reaps the worker again.
interface WaitingDownload {
	id: number;
	at: number;
	terminal: boolean;
}
const MAX_WAITING_DOWNLOADS = 50;
const DOWNLOAD_RELINK_MS = 5 * 60_000;
const waiting = new SessionValue<WaitingDownload[]>("ompWaitingDownloads", () => [], {
	...storageRetries,
	validate: (value): value is WaitingDownload[] =>
		Array.isArray(value) &&
		value.length <= MAX_WAITING_DOWNLOADS &&
		value.every(entry =>
			isRecord(entry) && Object.keys(entry).length === 3 && nonNegativeInteger(entry.id) &&
			nonNegativeInteger(entry.at) && typeof entry.terminal === "boolean"
		),
});
// Keep names and URLs in memory only. A replacement worker re-reads Chrome's item.
const snapshots = new WeakMap<WaitingDownload, RelayDownloadItem>();

/** Replace a queued change, or retire the previous one when delivered, erased or superseded. */
function updateWaiting(list: WaitingDownload[], id: number, download?: RelayDownloadItem): void {
	const index = list.findIndex(entry => entry.id === id);
	if (index >= 0) list.splice(index, 1);
	if (download) {
		const entry = { id, at: Date.now(), terminal: terminal(download) };
		snapshots.set(entry, download);
		list.push(entry);
		if (list.length > MAX_WAITING_DOWNLOADS) {
			const expired = list.shift()!;
			if (expired.terminal) forgetDownload(expired.id);
		}
	}
	if (index >= 0 || download) void waiting.save();
}

function resetDownload(id: number): void {
	pendingPdfs.get(id)?.resolve();
	pendingPdfs.delete(id);
	pendingChanges.delete(id);
	forgetDownload(id);
	void waiting.get().then(list => updateWaiting(list, id)).catch(() => {});
}

async function findDownload(
	id: number,
	active: SessionValue<DownloadSession>,
	retry: boolean,
): Promise<chrome.downloads.DownloadItem | undefined> {
	// Bound live lookups as well as replays. A lost progress reply must not stall a later completion.
	const search = async () => {
		const timeout = Promise.withResolvers<never[]>();
		const timer = setTimeout(() => timeout.resolve([]), 1_000);
		try {
			return await Promise.race([chrome.downloads.search({ id }).catch(() => []), timeout.promise]);
		} finally {
			clearTimeout(timer);
		}
	};
	let [item] = await search();
	if (!item && retry && sessions.get(id) === active) [item] = await search();
	return item?.id === id ? item : undefined;
}

function terminal(item: chrome.downloads.DownloadItem | RelayDownloadItem): boolean {
	return item.state === "complete" || (item.state === "interrupted" && !item.canResume);
}

async function replayDownload(list: WaitingDownload[], entry: WaitingDownload): Promise<void> {
	const { id, at } = entry;
	const fresh = () => Date.now() >= at && Date.now() - at < DOWNLOAD_RELINK_MS;
	if (!list.includes(entry) || pendingChanges.has(id)) return;
	const active = sessions.get(id) ?? newDownloadSession(id);
	const session = await active.get().catch(() => undefined);
	if (!session || sessions.get(id) !== active) return;
	let download = snapshots.get(entry);
	if (!download && session.tabId !== undefined && fresh()) {
		const item = await findDownload(id, active, true);
		if (!item || (item.byExtensionId === chrome.runtime.id && !session.relayItem)) return;
		if (item.state !== "complete" || item.exists !== false) download = relayDownloadItem(item, session.resumeCount);
	}
	// A fresh event or erasure can supersede both the lookup and a concurrent hello.
	if (sessions.get(id) !== active || !list.includes(entry) || pendingChanges.has(id)) return;
	if (download && session.tabId !== undefined && fresh() && !postOwnedDownload(download, session.tabId)) return;
	updateWaiting(list, id);
	if (download ? terminal(download) : entry.terminal) forgetDownload(id);
}

/** The name Chrome suggested for each running download, before any rename, by id. */
const suggestedNames = new Map<number, string>();

/** The last segment of a path on Chrome's machine, which may use either separator. */
function basename(file: string): string {
	return file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
}

/** Download `url` with the user's session for tab `tabId` (relay `download`); its items name that tab. */
export async function downloadForTab(tabId: number, url: string): Promise<{ downloadId: number }> {
	if (chrome.downloads === undefined) throw new Error("this browser exposes no downloads API to the omp extension");
	const request: PdfRequest = { url, tabId };
	relayRequests.add(request);
	try {
		const downloadId = await chrome.downloads.download({ url });
		request.id = downloadId;
		const pending = pendingPdfs.get(downloadId);
		if (pending) pending.resolve(tabId);
		else setTimeout(() => relayRequests.delete(request), DOWNLOAD_PAIRING_MS);
		return { downloadId };
	} finally {
		if (request.id === undefined || pendingPdfs.has(request.id)) relayRequests.delete(request);
		if (![...relayRequests].some(other => other.url === url && other.id === undefined)) {
			for (const entry of pendingPdfs.values()) if (entry.url === url) entry.resolve();
		}
	}
}

/** Whether the relay hears about item `item`: a page's download, or one it asked for; not the extension's own exports. */
function forwarded(item: chrome.downloads.DownloadItem): boolean {
	return item.byExtensionId !== chrome.runtime.id || relayItems.has(item.id);
}


/** Name the download this extension starts for `url`: with a filename listener registered, Chrome ignores the name it was given. */
export function nameOwnDownload(url: string, filename: string): void {
	ownNames.set(url, filename);
}

/** Chrome's item as the relay hears it. */
function relayDownloadItem(item: chrome.downloads.DownloadItem, resumeCount?: number): RelayDownloadItem {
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
		...(resumeCount === undefined ? {} : { resumeCount, canResume: item.canResume }),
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

/** Register the listeners that forward browser events to the relay. */
export function installRelayEvents(): void {
	// A browser that runs this script without having granted `downloads` exposes no API here (the permission set
	// rides the loaded manifest, the script re-reads from disk); degrade to no download tracking, never to a dead worker.
	if (chrome.downloads) onDiscoveryReady(() => {
		void waiting.get().then(async list => {
			// A tab consumes files in order. Each delivery removes its entry from the live list.
			for (const entry of [...list]) await replayDownload(list, entry);
		}).catch(() => {});
	});
	// The extension's own downloads (GIF exports) are no page's.
	chrome.downloads?.onCreated.addListener(item => {
		// A stale lookup or owner acknowledgement must not apply to a new creation.
		resetDownload(item.id);
		const { id, url } = item;
		const confirmed = [...relayRequests].find(request => request.id === id);
		const pending = !confirmed && [...relayRequests].some(request => request.url === url && request.id === undefined);
		if (!confirmed && !pending && item.byExtensionId === chrome.runtime.id) return;
		// Only consume an earlier page report once Chrome rules out an extension PDF.
		const through = downloads.sequence;
		expectDownloadName(id);
		const session = { resumeCount: 0, relayItem: false };
		const active = newDownloadSession(id);
		active.seed(session);
		const announce = (tabId?: number) => {
			if (sessions.get(id) !== active) return;
			if (tabId !== undefined) {
				session.relayItem = true;
				relayItems.add(id);
				void active.save();
			} else {
				if (item.byExtensionId !== chrome.runtime.id) tabId = downloads.created(item.finalUrl || url, through);
				// Don't let the bridge's same-site fallback claim an unrelated user's download.
				if (pending && tabId === undefined) {
					releaseDownloadName(id);
					return;
				}
			}
			broadcastRelayEvent({ t: "download", download: relayDownloadItem(item), ...(tabId === undefined ? {} : { tabId }) });
		};
		if (confirmed) relayRequests.delete(confirmed);
		if (!pending) return announce(confirmed?.tabId);
		const gate = Promise.withResolvers<number | undefined>();
		pendingPdfs.set(id, { url, resolve: gate.resolve });
		const timer = setTimeout(() => gate.resolve(undefined), DOWNLOAD_PAIRING_MS);
		void serialize(pendingChanges, id, async () => {
			const tabId = await gate.promise;
			clearTimeout(timer);
			if (sessions.get(id) !== active) return;
			pendingPdfs.delete(id);
			announce(tabId);
		});
	});
	chrome.downloads?.onChanged.addListener(delta => {
		if (!FORWARDED_CHANGES.some(key => key in delta)) return;
		const id = delta.id;
		// Record the actual transition, even if a fast retry ends before search resolves.
		const active = sessions.get(id) ?? newDownloadSession(id);
		const restored = active.get().catch(() => {
			// A late owner acknowledgement must not retry a failed lookup.
			if (sessions.get(id) === active) sessions.delete(id);
			return undefined;
		});
		const attempt = restored.then(session => {
			if (!session || sessions.get(id) !== active) return;
			if (delta.state?.previous === "interrupted" && delta.state.current === "in_progress") {
				session.resumeCount++;
				void active.save();
			}
			return { session, resumeCount: session.resumeCount };
		});
		const state = delta.state?.current;
		const snapshot = findDownload(id, active, state === "complete" || state === "interrupted");
		void serialize(pendingChanges, id, async () => {
			const item = await snapshot;
			const frame = await attempt;
			if (!item || !frame) return;
			// A stale search can observe a later attempt's interruption.
			const { session, resumeCount } = frame;
			const list = session.tabId === undefined ? undefined : await waiting.get().catch(() => undefined);
			if (sessions.get(id) !== active || session.resumeCount > resumeCount) return;
			if (session.relayItem) relayItems.add(id);
			if (forwarded(item)) {
				const download = relayDownloadItem(item, resumeCount);
				const sent = broadcastRelayEvent({ t: "download", download }, session.tabId);
				if (list) updateWaiting(list, id, sent ? undefined : download);
				if (!sent && session.tabId !== undefined) return;
			}
			// A viewer PDF was requested by the relay. Losing its ID here would
			// make the resumed item look like the extension's own export.
			if (terminal(item)) forgetDownload(id);
		});
	});
	chrome.downloads?.onErased?.addListener(resetDownload);
	// Registered once at start, as Chrome requires; a download nobody names gets Chrome's own name at once.
	chrome.downloads?.onDeterminingFilename?.addListener((item, suggest) => {
		if (!forwarded(item) && !pendingPdfs.has(item.id)) {
			const own = ownNames.get(item.url);
			ownNames.delete(item.url);
			suggest(own === undefined ? undefined : { filename: own });
			return;
		}
		// Chrome's tentative name, before the relay's rename or a " (1)" suffix.
		suggestedNames.set(item.id, basename(item.filename));
		return suggestDownloadName(item.id, suggest);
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
		// A user cancellation must retire a pending download name before another
		// download can start. It does not need the URL of a new navigation.
		if (relayInitiated || reason === "canceled_by_user") {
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

	chrome.tabs.onUpdated.addListener((_tabId, _changeInfo, tab) => {
		const snap = snapshot(tab);
		if (snap) broadcastRelayEvent({ t: "tabUpdated", tab: snap });
	});

	chrome.tabs.onActivated.addListener(({ tabId }) => {
		void chrome.tabs
			.get(tabId)
			.then(tab => {
				const snap = snapshot(tab);
				if (snap) broadcastRelayEvent({ t: "tabUpdated", tab: snap });
			})
			.catch(() => {
				// The tab may have closed before Chrome answered.
			});
	});

	chrome.tabs.onRemoved.addListener(tabId => {
		broadcastRelayEvent({ t: "tabRemoved", tabId });
	});
}
