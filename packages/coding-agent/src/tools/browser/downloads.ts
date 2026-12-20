import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { hasFsCode, isEnoent, isRecord, logger, toError, untilAborted } from "@oh-my-pi/pi-utils";
import type { Browser, CDPSession, Connection, HTTPResponse, Page } from "puppeteer-core";
import { ToolError } from "../tool-errors";
import { moveFileAcrossDevices, replaceFileAcrossDevices, replaceFileAtomically } from "../../utils/atomic-file";
import { devtoolsFrameId } from "./frames";
import { browserConnection } from "./launch";
import { blockedDownload, RelayDownloadProgress } from "./relay/download-attribution";
import type { AutomaticDownloadsSetting, RelayDownloadItem } from "./relay/protocol";

/** How a download ended: saved, stopped part way (Chrome's reason in `error`), or refused by Chrome or a policy. */
export type DownloadState = "complete" | "interrupted" | "blocked";

/** A finished download (or a file `tab.fetchFile()` saved), as the tab download helpers return it. */
export interface BrowserDownload {
	/** Where the file is; "" when it was not saved. */
	path: string;
	/** The name the site or Chrome suggested, before any rename or " (1)" suffix. */
	suggestedFilename: string;
	/** The saved file's name (the intended one when it was not saved). */
	filename: string;
	url: string;
	/** The URL after redirects. */
	finalUrl: string;
	/** "" when unknown. */
	mimeType: string;
	bytes: number;
	state: DownloadState;
	/** Chrome's interrupt reason, or why the download was blocked. */
	error?: string;
}

/** Where a caller wants a download: a local folder and file name, each defaulting to where and how it was saved. */
export interface DownloadPlacement {
	/** Absolute folder on this machine. */
	dir?: string;
	/** A plain file name. */
	filename?: string;
}

export interface DownloadWaitOptions extends DownloadPlacement {
	signal?: AbortSignal;
}

export interface DownloadManagerOptions {
	/**
	 * Give each tab its own folder by saving under download GUIDs and moving each tab's own files. Leave it off for a
	 * browser the user drives (connected, relay): there the folder also receives the user's own downloads, which would
	 * otherwise be saved under bare GUIDs nobody renames.
	 */
	perTab: boolean;
	/**
	 * The omp relay: Chrome's own download items (`chrome.downloads`), which the relay attributes to the tab that started
	 * each, are the source of truth; Chrome saves where its settings say.
	 */
	relay: boolean;
	/** Tell the user `text` now; false when no call is running to carry it (the manager keeps it for the next). */
	notice(text: string): boolean;
}

interface PendingDownload {
	guid: string;
	url: string;
	suggestedFilename: string;
	receivedBytes: number;
}

interface DownloadProgress {
	guid: string;
	state: "inProgress" | "completed" | "canceled";
	receivedBytes: number;
	/** Saved location on completion, in whichever folder Chromium was pointed at last. */
	filePath?: string;
}

interface DownloadWaiter {
	placement: DownloadWaitOptions;
	resolve(value: BrowserDownload): void;
	reject(error: unknown): void;
	/** Stop listening for the caller's abort. */
	release(): void;
}

/** Chromium names an `allowAndName` download after its GUID, a lowercase UUID. */
const DOWNLOAD_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Chrome's danger verdicts that let a download finish without the user. */
const SAFE_DANGER: Record<string, true> = { safe: true, accepted: true, allowlistedByPolicy: true, "": true };
/** How long after a PDF opens in the tab a download of it may still show up on its own before omp saves it itself. */
const PDF_DOWNLOAD_GRACE_MS = 1_500;
/** What a wait reports seeing; older notes are of no help. */
const MAX_NOTES = 20;

/** Owns tab-scoped download tracking: Chromium's download events, or the relay's view of Chrome's download items. */
export class DownloadManager {
	readonly #browser: Browser;
	readonly #page: Page;
	readonly #targetId: string;
	readonly #defaultDirectory: string;
	readonly #perTab: boolean;
	readonly #relay: boolean;
	readonly #notice: (text: string) => boolean;
	#directory?: string;
	#arming?: Promise<void | ToolError>;
	/** The named wait sent to Chrome before it can join #waiters. Only its owner may withdraw it. */
	#armingFor?: DownloadPlacement;
	#session?: CDPSession;
	#connection?: Connection;
	readonly #pending = new Map<string, PendingDownload>();
	/** Chrome's items the relay attributed to this tab, by id; `ended` once settled. */
	readonly #relayItems = new Map<
		number,
		{ item: RelayDownloadItem; progress: RelayDownloadProgress; dangerNoticed: boolean }
	>();
	readonly #completed: BrowserDownload[] = [];
	readonly #chromeIds = new WeakMap<BrowserDownload, number>();
	/** Ended downloads no wait has taken yet, and downloads whose saved file could not be found. */
	readonly #unclaimed: Array<BrowserDownload | ToolError> = [];
	readonly #waiters: DownloadWaiter[] = [];
	/** Ended downloads, settled one after another. */
	#settling: Promise<void> = Promise.resolve();
	/** What happened that a timed-out wait should name, with when. */
	readonly #notes: Array<{ at: number; text: string }> = [];
	/** Notices no call was running to carry, for the next. */
	readonly #heldNotices: string[] = [];
	/** Origins whose automatic-downloads setting this tab already told the user about. */
	readonly #toldOrigins = new Set<string>();
	/** Main-frame navigations Chrome turns into downloads (attachments, PDFs omp saves), by URL. */
	readonly #navigationDownloads = new Set<string>();
	#runActive = false;
	readonly #closed = new AbortController();

	/** `targetId` names the tab to the relay and its default folder. */
	constructor(browser: Browser, page: Page, targetId: string, options: DownloadManagerOptions) {
		this.#browser = browser;
		this.#page = page;
		this.#targetId = targetId;
		this.#defaultDirectory = path.join(os.tmpdir(), `omp-downloads-${targetId}`);
		this.#perTab = options.perTab;
		this.#relay = options.relay;
		this.#notice = options.notice;
	}

	/**
	 * Start a new tab's downloads: point them at `directory` when the tab was opened with one. The relay hears
	 * Chrome's downloads from here, so a download clicked before any wait is listed.
	 */
	async start(directory?: string): Promise<void> {
		this.#page.on("response", this.#onResponse);
		if (this.#relay) {
			const connection = browserConnection(this.#browser);
			this.#connection = connection;
			connection.on("OMP.download", this.#onRelayDownload);
			connection.on("OMP.downloadSeen", this.#onRelaySeen);
			// Listening now: the relay hands over what came for the tab while no worker drove it (a PDF it saved).
			this.#rearm();
		} else if (directory) {
			await this.enable(directory);
		}
	}

	/**
	 * Point the browser's one download folder at this tab's folder. Per tab, files are saved under their download GUID
	 * so tabs never overwrite each other's, and each tab moves its own into its folder under the suggested name. The
	 * relay cannot point Chrome anywhere (the tab supervisor refuses a folder for it).
	 */
	async enable(directory?: string): Promise<void> {
		if (this.#relay) return;
		const resolved = path.resolve(directory ?? this.#defaultDirectory);
		await fs.mkdir(resolved, { recursive: true });
		this.#closed.signal.throwIfAborted();
		if (!this.#session) {
			const session = await this.#browser.target().createCDPSession();
			if (this.#closed.signal.aborted) {
				await session.detach().catch(() => undefined);
				throw this.#closed.signal.reason;
			}
			this.#session = session;
			this.#session.on("Browser.downloadWillBegin", this.#willBegin);
			this.#session.on("Browser.downloadProgress", this.#progress);
		}
		const context = this.#page.browserContext() as { id?: string };
		await this.#session.send("Browser.setDownloadBehavior", {
			behavior: this.#perTab ? "allowAndName" : "allow",
			downloadPath: resolved,
			eventsEnabled: true,
			...(context.id ? { browserContextId: context.id } : {}),
		});
		this.#closed.signal.throwIfAborted();
		this.#directory = resolved;
	}

	/** Enabling started by a `wait()` that has not yet applied; settles once downloads are tracked. */
	get arming(): Promise<void> | undefined {
		return this.#arming && untilAborted(this.#closed.signal, this.#arming).then(() => undefined);
	}

	/** Share one permission check for buffered files, or one activation for the next download. */
	#arm(placement?: DownloadPlacement): Promise<void | ToolError> {
		if (this.#arming) return this.#arming;
		if (this.#relay) this.#armingFor = placement;
		const task = this.#relay ? this.#armRelayWait(placement) : this.enable(this.#directory);
		this.#arming = task.finally(() => {
			this.#arming = undefined;
			if (!placement) this.#rearm();
		});
		return this.#arming;
	}

	/**
	 * The folder `tab.fetchFile()` saves to by default: the tab's download folder; for the relay, where Chrome last
	 * saved one of this tab's downloads on this machine, else a folder of the tab's own.
	 */
	folder(): string {
		if (this.#relay) {
			const saved = this.#completed.findLast(download => download.state === "complete" && download.path);
			return saved ? path.dirname(saved.path) : this.#defaultDirectory;
		}
		return this.#directory ?? this.#defaultDirectory;
	}

	/**
	 * Wait for the next ended download of this tab no wait took yet, then put it where `options` say. A relay wait first
	 * lets the tab's site download without Chrome's "download multiple files" prompt, and fails at once when Chrome's
	 * setting blocks the site.
	 */
	async wait(options: DownloadWaitOptions = {}): Promise<BrowserDownload> {
		const signal = options.signal ? AbortSignal.any([options.signal, this.#closed.signal]) : this.#closed.signal;
		signal.throwIfAborted();
		const placement: DownloadWaitOptions = {
			signal,
			...(options.dir === undefined ? {} : { dir: options.dir }),
			...(options.filename === undefined ? {} : { filename: plainFilename(options.filename) }),
		};
		let sharedArm = false;
		try {
			if (this.#relay && this.#unclaimed.length) {
				// A file already in hand needs no name, but the site may still need permission.
				await untilAborted(signal, this.#arm());
				signal.throwIfAborted();
			}
			// A concurrent wait may have taken the last buffered file. Arm the new head only once.
			if (!this.#unclaimed.length && (!this.#relay || !this.#waiters.length)) {
				sharedArm = this.#relay && this.#arming !== undefined;
				const blocked = await untilAborted(signal, this.#arm(placement));
				signal.throwIfAborted();
				if (blocked) throw blocked;
			}
		} catch (error) {
			if (this.#armingFor === placement && (placement.filename !== undefined || signal.aborted)) this.#rearm();
			throw signal.aborted ? signal.reason : error;
		} finally {
			if (this.#armingFor === placement) this.#armingFor = undefined;
		}
		const ready = this.#unclaimed.shift();
		if (ready instanceof ToolError) throw ready;
		if (ready) return { ...(await this.#place(ready, placement)) };
		const { promise, resolve, reject } = Promise.withResolvers<BrowserDownload>();
		const onAbort = () => {
			const index = this.#waiters.indexOf(waiter);
			if (index >= 0) this.#waiters.splice(index, 1);
			if (index === 0) this.#rearm();
			reject(signal.reason);
		};
		const waiter: DownloadWaiter = {
			placement,
			resolve,
			reject,
			release: () => signal.removeEventListener("abort", onAbort),
		};
		signal.addEventListener("abort", onAbort, { once: true });
		this.#waiters.push(waiter);
		if (sharedArm && this.#waiters.length === 1) this.#rearm();
		return await promise;
	}

	/** Every ended download of this tab, interrupted and blocked ones too, and the files `tab.fetchFile()` saved. */
	list(): BrowserDownload[] {
		return this.#completed.map(download => ({ ...download }));
	}

	/** Record a file saved for this tab (`tab.fetchFile()`); `claimable` also hands it to the next wait. */
	record(download: BrowserDownload, claimable: boolean): void {
		this.#completed.push(download);
		if (claimable) this.#settle(download);
	}

	/**
	 * What a wait started at `since` saw, for its timeout error: downloads that started elsewhere, a block, one still
	 * running, or none at all.
	 */
	timeoutNote(since: number): string {
		const seen = this.#notes.filter(note => note.at >= since).map(note => note.text);
		for (const { item, progress } of this.#relayItems.values()) {
			if (progress.ended) continue;
			const total = item.totalBytes > 0 ? ` of ${item.totalBytes}` : "";
			seen.push(`a download of ${item.finalUrl || item.url} is still running (${item.bytesReceived}${total} bytes)`);
		}
		for (const pending of this.#pending.values()) {
			seen.push(`a download of ${pending.url} is still running (${pending.receivedBytes} bytes)`);
		}
		if (seen.length > 0) return seen.join("; ");
		return this.#relay
			? "no download started in this tab; if Chrome shows a download prompt or bubble, it waits for an answer there"
			: "no download started in this tab";
	}

	/**
	 * A run started or ended in this tab. Downloads Chrome starts while a run is in flight (and shortly after) are
	 * this tab's when they fit it, so the relay is told; notices held for lack of a call go out with the run.
	 */
	setRunActive(active: boolean): void {
		this.#runActive = active;
		if (active) {
			for (const text of this.#heldNotices.splice(0)) if (!this.#notice(text)) this.#heldNotices.push(text);
		}
		if (!this.#armingFor && !this.#waiters.length) this.#rearm();
	}

	/** Detach event listeners and reject outstanding waits. */
	async close(): Promise<void> {
		this.#closed.abort(new ToolError("Tab closed while waiting for a download"));
		this.#arming = undefined;
		this.#page.off("response", this.#onResponse);
		const connection = this.#connection;
		if (connection) {
			this.#runActive = false;
			void this.#sendArm().catch(() => undefined);
			connection.off("OMP.download", this.#onRelayDownload);
			connection.off("OMP.downloadSeen", this.#onRelaySeen);
			this.#connection = undefined;
		}
		const session = this.#session;
		if (!session) return;
		this.#session = undefined;
		session.off("Browser.downloadWillBegin", this.#willBegin);
		session.off("Browser.downloadProgress", this.#progress);
		await session.detach().catch(() => undefined);
	}

	#note(text: string): void {
		this.#notes.push({ at: Date.now(), text });
		if (this.#notes.length > MAX_NOTES) this.#notes.shift();
	}

	#tell(text: string): void {
		if (!this.#notice(text)) this.#heldNotices.push(text);
	}

	/** Send a relay-private command naming this tab: Puppeteer's protocol map cannot express it. */
	async #downloadCommand(method: string, params: Record<string, unknown>): Promise<unknown> {
		const connection = this.#connection;
		if (!connection) throw new ToolError("the relay connection is closed");
		const send = connection.send as unknown as (
			this: Connection,
			method: string,
			params: Record<string, unknown>,
		) => Promise<unknown>;
		return await send.call(connection, method, { targetId: this.#targetId, ...params });
	}

	#sendArm(wait?: DownloadPlacement): Promise<unknown> {
		return this.#downloadCommand("OMP.armDownloads", {
			armed: !!wait || this.#runActive,
			frames: this.#frameUrls(),
			...(wait && { wait: true }),
			// A legacy relay interprets "filename" as permission to overwrite. Let it use Chrome's default.
			...(wait?.filename && { uniqueFilename: wait.filename }),
		});
	}

	/** Chrome may reserve a name before any file appears. Only a clear answer permits a move. */
	async downloadReserved(filename: string, signal: AbortSignal, downloadId?: number): Promise<boolean> {
		const reply = await untilAborted(signal, () =>
			this.#downloadCommand("OMP.downloadReserved", { downloadId, filename }),
		);
		signal.throwIfAborted();
		if (!isRecord(reply) || typeof reply.reserved !== "boolean")
			throw new ToolError("Chrome could not verify the download path");
		return reply.reserved;
	}

	/** The tab's frame URLs, which a download from the tab may name as its referrer. */
	#frameUrls(): string[] {
		try {
			return this.#page.frames().map(frame => frame.url());
		} catch {
			return [];
		}
	}

	/**
	 * Arm the tab for a relay wait: the relay lets its site download freely and names the next download, and Chrome's
	 * setting for the site is checked. A block stops a wait for a new file, but cannot take back an existing one.
	 */
	async #armRelayWait(placement?: DownloadPlacement): Promise<void | ToolError> {
		const reply = await this.#sendArm(placement ?? {});
		if (this.#closed.signal.aborted) return;
		const setting = isRecord(reply) && isAutomaticDownloadsSetting(reply.setting) ? reply.setting : undefined;
		if (!setting) return;
		if (setting.setting === "block") {
			const error = `blocked by the multiple-downloads setting for ${setting.origin}`;
			this.#note(error);
			return new ToolError(
				`Download ${error} (state: blocked): Chrome lets this site start no download after its first. A policy holds the setting, or the user blocked the site at chrome://settings/content/automaticDownloads.`,
			);
		}
		if (setting.changed && !this.#toldOrigins.has(setting.origin)) {
			this.#toldOrigins.add(setting.origin);
			this.#tell(
				`omp let ${setting.origin} download several files without Chrome's "download multiple files" prompt (Chrome's automatic-downloads setting for the site is now Allow).`,
			);
		}
	}

	/** Tell the relay whether this tab expects downloads now: a wait pending (with its name) or a run in flight. */
	#rearm(): void {
		if (!this.#relay || this.#closed.signal.aborted) return;
		void this.#sendArm(this.#waiters[0]?.placement).catch(() => {
			// The relay is gone or the tab with it; a later wait reports that.
		});
	}

	readonly #onRelaySeen = (event: unknown): void => {
		if (!isRecord(event) || event.targetId !== this.#targetId) return;
		if (typeof event.url !== "string" || typeof event.reason !== "string") return;
		this.#note(`a download of ${event.url} started but is not this tab's: ${event.reason}`);
	};

	readonly #onRelayDownload = (event: unknown): void => {
		if (!isRecord(event) || event.targetId !== this.#targetId) return;
		const item = relayDownloadItem(event.download);
		if (!item) return;
		const known = this.#relayItems.get(item.id);
		const progress = known?.progress ?? new RelayDownloadProgress();
		if (!progress.accept(item)) return;
		const entry = { item, progress, dangerNoticed: known?.dangerNoticed ?? false };
		this.#relayItems.set(item.id, entry);
		if (!progress.ended) {
			if (!Object.hasOwn(SAFE_DANGER, item.danger) && !entry.dangerNoticed) {
				entry.dangerNoticed = true;
				const text = `Chrome holds the download of ${item.finalUrl || item.url} as dangerous (${item.danger}): it finishes only once the user keeps it in Chrome's download bubble.`;
				this.#note(text);
				this.#tell(text);
			}
			return;
		}
		// Settle downloads in the order they ended: a later one must not take the waiter of one still being placed.
		this.#settling = this.#settling.then(() => this.#endRelay(item));
	};

	async #endRelay(item: RelayDownloadItem): Promise<void> {
		const filename = item.filename ? chromeBasename(item.filename) : "";
		const state: DownloadState =
			item.state === "complete" ? "complete" : blockedDownload(item.error) ? "blocked" : "interrupted";
		const download: BrowserDownload = {
			path: state === "complete" ? item.filename : "",
			suggestedFilename: item.suggestedFilename || filename,
			filename,
			url: item.url,
			finalUrl: item.finalUrl || item.url,
			mimeType: item.mime,
			bytes: state === "complete" && item.fileSize >= 0 ? item.fileSize : item.bytesReceived,
			state,
			...(item.error === undefined ? {} : { error: item.error }),
		};
		if (state !== "complete")
			this.#note(`the download of ${download.finalUrl} ended ${state}: ${item.error ?? "no reason given"}`);
		this.#chromeIds.set(download, item.id);
		this.#completed.push(download);
		this.#settle(download);
	}

	readonly #willBegin = (event: Omit<PendingDownload, "receivedBytes"> & { frameId: string }): void => {
		// Every browser session hears every download in the browser; keep the ones this tab's frames started.
		if (!this.#page.frames().some(frame => devtoolsFrameId(frame) === event.frameId)) {
			this.#note(`a download of ${event.url} started in another tab`);
			return;
		}
		this.#pending.set(event.guid, { ...event, receivedBytes: 0 });
	};

	readonly #progress = (event: DownloadProgress): void => {
		const pending = this.#pending.get(event.guid);
		if (!pending) return;
		pending.receivedBytes = event.receivedBytes;
		if (event.state === "inProgress") return;
		this.#pending.delete(event.guid);
		// Settle downloads in the order they ended: a later cancellation must not take the waiter of a completion
		// still being moved.
		this.#settling = this.#settling.then(async () => {
			if (event.state === "canceled") {
				const name = path.basename(pending.suggestedFilename);
				const download: BrowserDownload = {
					path: "",
					suggestedFilename: pending.suggestedFilename,
					filename: name,
					url: pending.url,
					finalUrl: pending.url,
					mimeType: "",
					bytes: pending.receivedBytes,
					state: "interrupted",
					error: "canceled",
				};
				this.#completed.push(download);
				this.#settle(download);
				return;
			}
			await this.#complete(pending, event.filePath).catch(error => {
				this.#settle(new ToolError(`Download failed: ${pending.url}: ${toError(error).message}`));
			});
		});
	};

	async #complete(pending: PendingDownload, filePath: string | undefined): Promise<void> {
		const directory = this.#directory ?? this.#defaultDirectory;
		const source = filePath ?? path.join(directory, this.#perTab ? pending.guid : pending.suggestedFilename);
		// Chromium saves on its own machine: a browser reached through an `app` CDP URL may run on another one.
		if (!(await savedFileAppears(source))) {
			this.#settle(
				new ToolError(
					`Download failed: ${pending.url}: the browser finished it, but no file is at ${source} on this machine`,
				),
			);
			return;
		}
		const name = typeof pending.suggestedFilename === "string" ? path.basename(pending.suggestedFilename) : "";
		const target = path.join(directory, name);
		// Only the last segment of the suggested name is used; anything else, or a download that cannot be moved, is
		// reported where Chromium saved it.
		const movable =
			this.#perTab && !["", ".", ".."].includes(name) && (await canMoveDownload(source, pending.guid, target));
		const downloadPath = movable
			? await moveDownload(source, target).then(
					() => target,
					() => source,
				)
			: source;
		const download: BrowserDownload = {
			path: downloadPath,
			suggestedFilename: pending.suggestedFilename,
			filename: path.basename(downloadPath),
			url: pending.url,
			finalUrl: pending.url,
			mimeType: "",
			bytes: pending.receivedBytes,
			state: "complete",
		};
		this.#completed.push(download);
		this.#settle(download);
	}

	/** Hand `result` to the next wait; with none waiting, keep it for the next one and tell the user it ended. */
	#settle(result: BrowserDownload | ToolError): void {
		const waiter = this.#waiters.shift();
		if (!waiter) {
			this.#unclaimed.push(result);
			// The relay can deliver a replay or resumed file before answering OMP.armDownloads.
			if (this.#armingFor) {
				this.#armingFor = undefined;
				this.#rearm();
			}
			if (!(result instanceof ToolError))
				this.#tell(describeEnded(result, this.#navigationDownloads.has(result.finalUrl)));
			return;
		}
		waiter.release();
		this.#rearm();
		if (result instanceof ToolError) {
			waiter.reject(result);
			return;
		}
		this.#place(result, waiter.placement).then(download => waiter.resolve({ ...download }), waiter.reject);
	}

	/** A later Chrome ID can already own the requested name while an earlier file resumes.
	 * Until Chrome reports its path, even a currently empty destination can be reserved. */
	#reservedPath(download: BrowserDownload, target: string): boolean {
		const overlaps = (file: string) =>
			path.relative(file, target) === "" || path.relative(file, download.path) === "";
		for (const { item, progress } of this.#relayItems.values()) {
			if (progress.ended && !(progress.interrupted && item.canResume)) continue;
			if (!item.filename || overlaps(item.filename)) return true;
		}
		// A finished file may already have moved away from its original Chrome path.
		return this.#completed.some(file => file !== download && file.path && overlaps(file.path));
	}

	/**
	 * Move a saved download where a wait asked for it. A file Chrome saved on another machine (WSL, a remote browser)
	 * stays where Chrome put it, and the user is told so.
	 */
	async #place(download: BrowserDownload, placement: DownloadWaitOptions): Promise<BrowserDownload> {
		if (download.state !== "complete" || (placement.dir === undefined && placement.filename === undefined)) {
			return download;
		}
		const name = placement.filename ?? download.filename;
		const target = path.join(placement.dir ?? chromeDirname(download.path), name);
		if (target === download.path) return download;
		const signal = placement.signal ?? this.#closed.signal;
		if (!(await untilAborted(signal, () => savedFileAppears(download.path)))) {
			this.#tell(
				`Chrome saved ${download.filename} at ${download.path}, which is not on this machine, so omp could not move it to ${target}.`,
			);
			return download;
		}
		try {
			// Chrome reserves its final path before it exists on disk. A temporary file may even
			// have an unrelated name. Never undo that browser-wide reservation on a local rename.
			if (
				this.#relay &&
				((await this.downloadReserved(name, signal, this.#chromeIds.get(download))) ||
					this.#reservedPath(download, target))
			) {
				this.#tell(`Kept ${download.path} because another download may use it or ${target}.`);
				return download;
			}
			await moveDownload(download.path, target, this.#relay ? { signal } : undefined);
		} catch (error) {
			signal.throwIfAborted();
			this.#tell(`omp could not move ${download.path} to ${target}: ${toError(error).message}`);
			return download;
		}
		// The listed entry is the same object: `downloads()` shows where the file is now.
		download.path = target;
		download.filename = name;
		return download;
	}

	/**
	 * The tab's main frame got a document response. An attachment becomes Chrome's own download, which this manager
	 * already follows; a PDF opens in Chrome's viewer, which omp cannot drive, so omp saves it as this tab's download.
	 */
	readonly #onResponse = (response: HTTPResponse): void => {
		const request = response.request();
		if (!request.isNavigationRequest() || response.frame() !== this.#page.mainFrame()) return;
		const headers = response.headers();
		const url = response.url();
		if (/^\s*attachment\b/i.test(headers["content-disposition"] ?? "")) {
			this.#navigationDownloads.add(url);
			return;
		}
		if (mimeTypeOf(headers["content-type"]) !== "application/pdf") return;
		this.#navigationDownloads.add(url);
		if (request.method() !== "GET") {
			this.#tell(
				`The page opened a PDF from a ${request.method()} request to ${url}; omp did not save it, since requesting it again could repeat what the request did.`,
			);
			return;
		}
		if (this.#relay) {
			// Chrome detaches omp from its PDF viewer; the relay has Chrome download the file as this tab's.
			this.#tell(
				`The page opened a PDF at ${url}; omp saves it as this tab's download (tab.waitForDownload() and tab.downloads() have it).`,
			);
			return;
		}
		setTimeout(() => void this.#savePdf(url), PDF_DOWNLOAD_GRACE_MS);
	};

	/** Save the PDF the tab shows at `url` from the page, unless Chromium downloaded it by itself meanwhile. */
	async #savePdf(url: string): Promise<void> {
		if (this.#closed.signal.aborted) return;
		const downloaded =
			this.#completed.some(download => download.url === url || download.finalUrl === url) ||
			[...this.#pending.values()].some(pending => pending.url === url);
		// Only the document the tab now shows; a PDF that became a download never committed.
		if (downloaded || this.#page.url() !== url) return;
		try {
			const download = await fetchFileFromPage(this.#page, url, { directory: this.folder() });
			this.record(download, true);
		} catch (error) {
			this.#tell(`The page opened a PDF at ${url}, but omp could not save it: ${toError(error).message}`);
		}
	}
}

/** What the user is told of a download nobody waited for. */
function describeEnded(download: BrowserDownload, navigation: boolean): string {
	const what = navigation
		? `The page's ${download.mimeType === "application/pdf" ? "PDF" : "attachment"} at ${download.finalUrl}`
		: `A download of ${download.finalUrl}`;
	if (download.state === "complete") return `${what} was saved to ${download.path} (tab.downloads() lists it).`;
	return `${what} ended ${download.state}: ${download.error ?? "no reason given"}.`;
}

function isAutomaticDownloadsSetting(value: unknown): value is AutomaticDownloadsSetting {
	return (
		isRecord(value) &&
		typeof value.origin === "string" &&
		typeof value.changed === "boolean" &&
		(value.setting === null || value.setting === "allow" || value.setting === "block" || value.setting === "ask")
	);
}

/** A relay `OMP.download` item, checked field by field: it comes off a socket. */
function relayDownloadItem(value: unknown): RelayDownloadItem | undefined {
	if (!isRecord(value)) return undefined;
	const { id, url, finalUrl, referrer, filename, suggestedFilename, mime, totalBytes, fileSize, bytesReceived } =
		value;
	const { state, error, danger, startTime, endTime } = value;
	if (
		typeof id !== "number" ||
		typeof url !== "string" ||
		typeof finalUrl !== "string" ||
		typeof filename !== "string" ||
		typeof mime !== "string" ||
		typeof totalBytes !== "number" ||
		typeof fileSize !== "number" ||
		typeof bytesReceived !== "number" ||
		(state !== "in_progress" && state !== "interrupted" && state !== "complete")
	) {
		return undefined;
	}
	return {
		id,
		url,
		finalUrl,
		referrer: typeof referrer === "string" ? referrer : "",
		filename,
		...(typeof suggestedFilename === "string" ? { suggestedFilename } : {}),
		mime,
		totalBytes,
		fileSize,
		bytesReceived,
		state,
		...(typeof value.canResume === "boolean" ? { canResume: value.canResume } : {}),
		...(typeof value.resumeCount === "number" && Number.isSafeInteger(value.resumeCount) && value.resumeCount >= 0
			? { resumeCount: value.resumeCount }
			: {}),
		...(typeof error === "string" ? { error } : {}),
		danger: typeof danger === "string" ? danger : "",
		startTime: typeof startTime === "string" ? startTime : "",
		...(typeof endTime === "string" ? { endTime } : {}),
	};
}

/** The last segment of a path on Chrome's machine, which may use either separator. */
function chromeBasename(file: string): string {
	return file.slice(Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\")) + 1);
}

/** The folder of a path on Chrome's machine, which may use either separator. */
function chromeDirname(file: string): string {
	return file.slice(0, Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"), 0));
}

/** `filename` when it is a plain file name; a caller's folder goes in `dir`. */
function plainFilename(filename: string): string {
	if (!filename || filename === "." || filename === ".." || /[/\\]/.test(filename) || /[\p{Cc}]/u.test(filename)) {
		throw new ToolError(`filename must be a plain file name without folders, got ${JSON.stringify(filename)}`);
	}
	return filename;
}

/** The media type of a `Content-Type` header, lowercased, without parameters. */
function mimeTypeOf(contentType: string | undefined | null): string {
	return (contentType ?? "").split(";", 1)[0]!.trim().toLowerCase();
}

/**
 * The file name a response suggests: its `Content-Disposition` name (RFC 6266 `filename*` first), else the last
 * segment of its URL, else `download`; reduced to a plain file name.
 */
export function responseFilename(contentDisposition: string | undefined | null, url: string): string {
	let name = "";
	const disposition = contentDisposition ?? "";
	const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(disposition);
	if (extended) {
		try {
			name = decodeURIComponent(extended[2]!.trim().replace(/^"|"$/g, ""));
		} catch {
			name = "";
		}
	}
	if (!name) {
		const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(disposition);
		if (plain) name = (plain[1]?.replace(/\\(.)/g, "$1") ?? plain[2] ?? "").trim();
	}
	if (!name) {
		try {
			const segment = new URL(url).pathname.split("/").at(-1) ?? "";
			name = decodeURIComponent(segment);
		} catch {
			name = "";
		}
	}
	name = chromeBasename(name)
		.replace(/[\p{Cc}]/gu, "")
		.trim();
	return !name || name === "." || name === ".." ? "download" : name;
}

/** A response body reader `fetchFileFromPage` keeps in the page between chunks. */
interface PageBodyReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
	cancel(): Promise<void>;
}

/** Bytes of a response body moved per page round trip by `fetchFileFromPage`. */
const FETCH_CHUNK_BYTES = 2 * 1024 * 1024;
/** Page global holding `fetchFileFromPage`'s open response readers, by fetch id. */
const FETCH_READERS = "omp.fetchFile";

/**
 * Request `url` from `page` with the user's session (cookies included) and save the body under `directory`, named
 * `filename` or as the response suggests. The body comes over in chunks, so a large file never travels as one string.
 */
export async function fetchFileFromPage(
	page: Page,
	url: string,
	options: {
		directory: string;
		filename?: string;
		signal?: AbortSignal;
		reserved?: (filename: string) => Promise<boolean>;
	},
): Promise<BrowserDownload> {
	const { signal } = options;
	// A page that stops answering must not outlast the caller's deadline.
	const head = await untilAborted(signal, () =>
		page.evaluate(
			async (url: string, key: string) => {
				const readers = ((globalThis as unknown as Record<symbol, Map<string, PageBodyReader> | undefined>)[
					Symbol.for(key)
				] ??= new Map());
				const response = await fetch(url, { credentials: "include" });
				const id = crypto.randomUUID();
				if (response.body) readers.set(id, response.body.getReader());
				return {
					id,
					empty: response.body === null,
					ok: response.ok,
					status: response.status,
					statusText: response.statusText,
					url: response.url,
					contentType: response.headers.get("content-type"),
					disposition: response.headers.get("content-disposition"),
				};
			},
			url,
			FETCH_READERS,
		),
	);
	const release = () =>
		page
			.evaluate(
				async (id: string, key: string) => {
					const readers = (globalThis as unknown as Record<symbol, Map<string, PageBodyReader> | undefined>)[
						Symbol.for(key)
					];
					const reader = readers?.get(id);
					readers?.delete(id);
					await reader?.cancel().catch(() => undefined);
				},
				head.id,
				FETCH_READERS,
			)
			.catch(() => undefined);
	if (!head.ok) {
		void release();
		throw new ToolError(`tab.fetchFile(): ${head.url || url} answered ${head.status} ${head.statusText}`.trim());
	}
	const suggestedFilename = responseFilename(head.disposition, head.url || url);
	const requested = options.filename === undefined ? suggestedFilename : plainFilename(options.filename);
	await fs.mkdir(options.directory, { recursive: true });
	let filename = requested;
	let target = path.join(options.directory, filename);
	const partial = path.join(options.directory, `.omp-${crypto.randomUUID()}.part`);
	const file = await fs.open(partial, "wx");
	let bytes = 0;
	let saved = false;
	try {
		for (;;) {
			signal?.throwIfAborted();
			if (head.empty) break;
			const chunk = await untilAborted(signal, () =>
				page.evaluate(
					async (id: string, key: string, max: number) => {
						const reader = (globalThis as unknown as Record<symbol, Map<string, PageBodyReader> | undefined>)[
							Symbol.for(key)
						]?.get(id);
						if (!reader) throw new Error("tab.fetchFile(): the page lost its response stream");
						const parts: Uint8Array[] = [];
						let size = 0;
						let done = false;
						while (size < max) {
							const next = await reader.read();
							if (next.done) {
								done = true;
								break;
							}
							if (!next.value) continue;
							parts.push(next.value);
							size += next.value.byteLength;
						}
						const bytes = new Uint8Array(size);
						let offset = 0;
						for (const part of parts) {
							bytes.set(part, offset);
							offset += part.byteLength;
						}
						// `btoa` takes a binary string; build it in slices a call's arguments can hold.
						let binary = "";
						for (let at = 0; at < bytes.length; at += 0x8000) {
							binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
						}
						return { data: btoa(binary), done };
					},
					head.id,
					FETCH_READERS,
					FETCH_CHUNK_BYTES,
				),
			);
			if (chunk.data) {
				const buffer = Buffer.from(chunk.data, "base64");
				for (let offset = 0; offset < buffer.length;) {
					signal?.throwIfAborted();
					const { bytesWritten } = await file.write(buffer.subarray(offset));
					if (!bytesWritten) throw new ToolError("tab.fetchFile(): no bytes written");
					offset += bytesWritten;
					bytes += bytesWritten;
				}
			}
			if (chunk.done) break;
		}
		await file.close();
		// In the relay this can be the user's Downloads folder. Two fetches can finish together.
		const { name, ext } = path.parse(requested);
		for (let suffix = 0; ; suffix++) {
			signal?.throwIfAborted();
			if (suffix) filename = `${name} (${suffix})${ext}`;
			target = path.join(options.directory, filename);
			if (options.reserved && ((await entryKind(target)) === "file" || (await options.reserved(filename)))) continue;
			signal?.throwIfAborted();
			try {
				// The temporary file is already a sibling. Once linked, its name is only cleanup.
				if (options.reserved) await fs.link(partial, target);
				else await moveDownload(partial, target);
				break;
			} catch (error) {
				if (!options.reserved || !hasFsCode(error, "EEXIST")) throw error;
			}
		}
		saved = true;
	} finally {
		if (!saved) await file.close().catch(() => undefined);
		if (!saved || options.reserved) {
			await fs.rm(partial, { force: true }).catch(error => {
				logger.warn("Failed to remove a temporary browser download", { error: toError(error).message });
			});
		}
		// Not awaited: a page that stopped answering must not hold the caller.
		void release();
	}
	return {
		path: target,
		suggestedFilename,
		filename,
		url,
		finalUrl: head.url || url,
		mimeType: mimeTypeOf(head.contentType),
		bytes,
		state: "complete",
	};
}

/**
 * Whether a regular file shows at `file` within about a second, the time Chromium's rename into place can take.
 * Anything else already there, such as a directory, is no download.
 */
async function savedFileAppears(file: string): Promise<boolean> {
	if (!file) return false;
	for (let attempt = 0; attempt < 100; attempt++) {
		try {
			return (await fs.stat(file)).isFile();
		} catch (error) {
			if (!isEnoent(error)) return false;
		}
		await Bun.sleep(10);
	}
	return false;
}

/**
 * Whether `source` is a regular file saved under a UUID-shaped download GUID, and `target` is free or a file it may
 * replace. The peer names the GUID, the saved path and the suggested name, so a symlink or directory stays where it is.
 */
async function canMoveDownload(source: string, guid: string, target: string): Promise<boolean> {
	if (!DOWNLOAD_GUID.test(guid) || path.basename(source) !== guid) return false;
	return (await entryKind(source)) === "file" && (await entryKind(target)) !== "other";
}

/** What a path names, without following a symlink there. */
async function entryKind(file: string): Promise<"file" | "missing" | "other"> {
	try {
		return (await fs.lstat(file)).isFile() ? "file" : "other";
	} catch (error) {
		return isEnoent(error) ? "missing" : "other";
	}
}

/** Relay downloads share Chrome's folder with the user. Publish them without replacing even a racing file. */
async function moveDownload(source: string, target: string, relay?: { signal: AbortSignal }): Promise<void> {
	await fs.mkdir(path.dirname(target), { recursive: true });
	try {
		if (!relay) return await replaceFileAtomically(source, target);
		if ((await entryKind(source)) !== "file") throw new ToolError("The source is not a regular file");
		relay.signal.throwIfAborted();
		await fs.link(source, target);
	} catch (error) {
		if (!hasFsCode(error, "EXDEV")) throw error;
		relay?.signal.throwIfAborted();
		return relay ? moveFileAcrossDevices(source, target) : replaceFileAcrossDevices(source, target);
	}
	try {
		await fs.unlink(source);
	} catch (error) {
		if (isEnoent(error)) return;
		throw new ToolError(
			`The link was created but the original could not be removed. Both names may refer to the same file. ${toError(error).message}`,
		);
	}
}
