/**
 * Which omp tab a Chrome download belongs to. Chrome's download items name no tab; the relay knows which tab's page
 * reported a download (exact), which driven tabs expect one now (armed: a download wait or a run in flight, or one that
 * just ended), the URLs of their documents and frames, and which tabs opened which (popups, `target=_blank`). A
 * download never goes to a tab by guess: one that fits several armed tabs, or none, belongs to no tab.
 */
import type { RelayDownloadItem } from "./protocol";

/** How long a tab stays armed after its last wait or run ended: a download clicked in one call often starts later. */
export const DOWNLOAD_ARM_GRACE_MS = 30_000;
/** How long a closed tab still links a download to the tab that opened it: Chrome closes a tab that became a download. */
export const CLOSED_TAB_MEMORY_MS = 60_000;
/** How long the owner of a finished download is remembered, for Chrome's late changes to its item. */
export const FINISHED_DOWNLOAD_MEMORY_MS = 10 * 60_000;
/** Longest opener chain followed; Chrome's are short, and a cycle must end. */
const MAX_OPENER_DEPTH = 16;

type DownloadUpdate = Pick<RelayDownloadItem, "state" | "error" | "resumeCount" | "canResume">;

export function blockedDownload(error?: string): boolean {
	return error === "FILE_BLOCKED" || error === "FILE_VIRUS_INFECTED" || error === "FILE_SECURITY_CHECK_FAILED";
}

/** One Chrome ID can end more than once. Both the relay and a worker receiving live and replayed events
 * need this guard: a replacement worker has no record of what its predecessor already delivered. */
export class RelayDownloadProgress {
	#end?: "interrupted" | "final";
	#resumeCount = 0;

	get interrupted(): boolean {
		return this.#end === "interrupted";
	}

	get ended(): boolean {
		return this.#end !== undefined;
	}

	accept(item: DownloadUpdate): boolean {
		if (this.#end === "final") return false;
		// Neither byte counts nor a repeated progress snapshot prove a new attempt.
		// A delayed snapshot from a previous attempt must not consume another wait.
		const attempt = item.resumeCount ?? this.#resumeCount;
		if (attempt < this.#resumeCount) return false;
		if (attempt > this.#resumeCount) this.#end = undefined;
		this.#resumeCount = attempt;
		if (item.state === "in_progress") return !this.#end;
		if (item.state === "complete") {
			// A short resume can finish before the extension reads its first progress snapshot.
			this.#end = "final";
			return true;
		}
		const first = !this.#end;
		// Chrome can supply a stronger reason later. Latch it without settling a second wait.
		this.#end = item.error === "USER_CANCELED" || blockedDownload(item.error) ? "final" : "interrupted";
		return first;
	}
}

/** Whose a download is: one tab's, several armed tabs' at once (so none's), or no omp tab's, and why. */
export type DownloadOwner =
	| { kind: "tab"; tabKey: string }
	| { kind: "ambiguous"; tabKeys: string[] }
	| { kind: "none"; reason: string };

interface TabView {
	url: string;
	opener?: string;
	cancelled?: boolean;
	closedAt?: number;
}

interface Arming {
	/** Holders (relay connections) keeping the tab armed now. */
	readonly holders: Set<number>;
	/** When the last holder let go; the tab stays armed for {@link DOWNLOAD_ARM_GRACE_MS} after. */
	idleSince?: number;
	/** URLs of the tab's frames, as its driver last reported them. */
	frames: string[];
}

/** The origin of `url`, or undefined for an opaque one (data:, about:) that would match every page. */
function originOf(url: string): string | undefined {
	const origin = URL.parse(url)?.origin;
	return origin === "null" ? undefined : origin;
}

/** Attributes Chrome's downloads to the omp tabs that started them, and remembers each item's owner. */
export class DownloadAttributor {
	readonly #now: () => number;
	readonly #tabs = new Map<string, TabView>();
	readonly #armed = new Map<string, Arming>();
	readonly #owners = new Map<
		string,
		{ owner: DownloadOwner; urls: string[]; progress: RelayDownloadProgress; finishedAt?: number }
	>();

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** A tab's URL or opener changed (or it appeared). */
	tabChanged(tabKey: string, url: string, opener: string | undefined): void {
		this.#tabs.set(tabKey, { url, opener, cancelled: this.cancelled(tabKey) });
	}

	/** A tab closed; it still links downloads to its opener for {@link CLOSED_TAB_MEMORY_MS}. */
	tabClosed(tabKey: string): void {
		const view = this.#tabs.get(tabKey);
		if (view) view.closedAt = this.#now();
		this.#armed.delete(tabKey);
		// A late change for a closed tab cannot belong to a replacement using its key.
		for (const entry of this.#owners.values()) {
			if (entry.owner.kind === "tab" && entry.owner.tabKey === tabKey) {
				entry.owner = { kind: "none", reason: "its tab closed" };
				entry.finishedAt = this.#now();
			}
		}
	}

	/** `holder` arms or disarms `tabKey`; `frames` are the tab's frame URLs now. */
	arm(tabKey: string, holder: number, armed: boolean, frames: readonly string[]): void {
		let arming = this.#armed.get(tabKey);
		if (!arming) {
			if (!armed) return;
			arming = { holders: new Set(), frames: [] };
			this.#armed.set(tabKey, arming);
		}
		if (frames.length > 0) arming.frames = [...frames];
		if (armed) {
			arming.holders.add(holder);
			arming.idleSince = undefined;
		} else if (arming.holders.delete(holder) && arming.holders.size === 0) {
			arming.idleSince = this.#now();
		}
	}

	/** Navigating a cancelled tab does not give it back to its old driver or its opener. */
	cancelled(tabKey: string): boolean {
		return this.#tabs.get(tabKey)?.cancelled === true;
	}

	setCancelled(tabKey: string, cancelled: boolean): void {
		const view = this.#tabs.get(tabKey);
		if (view) view.cancelled = cancelled;
		if (cancelled) this.#armed.delete(tabKey);
	}

	/** `holder` went away: it arms nothing any more. */
	release(holder: number): void {
		for (const tabKey of this.#armed.keys()) this.arm(tabKey, holder, false, []);
	}

	/** Tabs armed now: held, or let go less than {@link DOWNLOAD_ARM_GRACE_MS} ago. */
	armedTabs(): string[] {
		const now = this.#now();
		for (const [tabKey, { idleSince }] of this.#armed) {
			if (idleSince !== undefined && now - idleSince >= DOWNLOAD_ARM_GRACE_MS) this.#armed.delete(tabKey);
		}
		return [...this.#armed.keys()];
	}

	/** The owner recorded for item `itemKey`, if it was attributed. */
	owner(itemKey: string): DownloadOwner | undefined {
		return this.#owners.get(itemKey)?.owner;
	}

	/**
	 * Attribute item `itemKey` Chrome just created and remember its owner. `reportedBy` is the tab whose page reported
	 * it; `driven` tells whether omp drives a tab.
	 */
	created(
		itemKey: string,
		item: Pick<RelayDownloadItem, "url" | "finalUrl" | "referrer">,
		reportedBy: string | undefined,
		driven: (tabKey: string) => boolean,
	): DownloadOwner {
		this.#forgetStale();
		const owner = this.attribute(item, reportedBy, driven);
		this.#owners.set(itemKey, { owner, urls: [item.url, item.finalUrl], progress: new RelayDownloadProgress() });
		return owner;
	}

	/** Whether a download of `url` was attributed to `tabKey`. */
	downloaded(tabKey: string, url: string): boolean {
		for (const { owner, urls } of this.#owners.values()) {
			if (owner.kind === "tab" && owner.tabKey === tabKey && urls.includes(url)) return true;
		}
		return false;
	}

	/** Filter late changes before delivery or buffering. A resumed item still belongs to the original tab. */
	changed(itemKey: string, item: DownloadUpdate): boolean {
		const entry = this.#owners.get(itemKey);
		if (!entry) return false;
		if (entry.owner.kind !== "tab") {
			entry.finishedAt ??= this.#now();
			return false;
		}
		const deliver = entry.progress.accept(item);
		// A resumable pause can outlive the retention window. Keep the original
		// tab until the item finishes or the tab closes.
		if (deliver) {
			entry.finishedAt =
				entry.progress.ended && !(entry.progress.interrupted && item.canResume) ? this.#now() : undefined;
		} else if (entry.progress.ended && !entry.progress.interrupted) {
			entry.finishedAt ??= this.#now();
		}
		return deliver;
	}

	/**
	 * Whose a download is. A page's report names its tab, or the driven tab that opened it. Otherwise the download
	 * must come from an armed driven tab: its referrer or URL on the site of that tab's document, one of its frames,
	 * or a tab it opened (directly or through others). Exactly one such tab owns it.
	 */
	attribute(
		item: Pick<RelayDownloadItem, "url" | "finalUrl" | "referrer">,
		reportedBy: string | undefined,
		driven: (tabKey: string) => boolean,
	): DownloadOwner {
		if (reportedBy !== undefined) {
			for (const tabKey of this.#lineage(reportedBy)) if (driven(tabKey)) return { kind: "tab", tabKey };
			return { kind: "none", reason: "it started in a tab omp does not drive" };
		}
		const origins = new Set([item.referrer, item.url, item.finalUrl].map(originOf));
		origins.delete(undefined);
		const matches = (url: string) => origins.has(originOf(url));
		// Walk each matching document's opener chain once. A frame belongs only to its own tab.
		const documents = new Set<string>();
		for (const [key, view] of this.#tabs) {
			if (matches(view.url)) for (const ancestor of this.#lineage(key)) documents.add(ancestor);
		}
		const matched = this.armedTabs().filter(
			key => driven(key) && (documents.has(key) || this.#armed.get(key)?.frames.some(matches)),
		);
		if (matched.length === 1) return { kind: "tab", tabKey: matched[0]! };
		if (matched.length > 1) return { kind: "ambiguous", tabKeys: matched };
		return { kind: "none", reason: "neither its page nor its URL belongs to a tab omp drives" };
	}

	/** `tabKey`, then the tab that opened it, and so on. */
	#lineage(tabKey: string): string[] {
		const chain: string[] = [];
		for (let key: string | undefined = tabKey; key !== undefined && chain.length < MAX_OPENER_DEPTH;) {
			if (this.cancelled(key) || chain.includes(key)) break;
			chain.push(key);
			key = this.#tabs.get(key)?.opener;
		}
		return chain;
	}

	#forgetStale(): void {
		const now = this.#now();
		for (const [key, view] of this.#tabs) {
			if (view.closedAt !== undefined && now - view.closedAt > CLOSED_TAB_MEMORY_MS) this.#tabs.delete(key);
		}
		for (const [key, entry] of this.#owners) {
			if (entry.finishedAt !== undefined && now - entry.finishedAt > FINISHED_DOWNLOAD_MEMORY_MS)
				this.#owners.delete(key);
		}
	}
}
