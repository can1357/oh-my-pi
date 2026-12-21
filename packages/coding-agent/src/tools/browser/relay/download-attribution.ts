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

/** Whose a download is: one tab's, several armed tabs' at once (so none's), or no omp tab's, and why. */
export type DownloadOwner =
	| { kind: "tab"; tabKey: string }
	| { kind: "ambiguous"; tabKeys: string[] }
	| { kind: "none"; reason: string };

interface TabView {
	url: string;
	opener?: string;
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
	if (!url) return undefined;
	try {
		const origin = new URL(url).origin;
		return origin === "null" ? undefined : origin;
	} catch {
		return undefined;
	}
}

/** Attributes Chrome's downloads to the omp tabs that started them, and remembers each item's owner. */
export class DownloadAttributor {
	readonly #now: () => number;
	readonly #tabs = new Map<string, TabView>();
	readonly #armed = new Map<string, Arming>();
	readonly #owners = new Map<
		string,
		{ owner: DownloadOwner; urls: string[]; ended?: "interrupted" | "complete"; finishedAt?: number }
	>();

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** A tab's URL or opener changed (or it appeared). */
	tabChanged(tabKey: string, url: string, opener: string | undefined): void {
		this.#tabs.set(tabKey, opener === undefined ? { url } : { url, opener });
	}

	/** A tab closed; it still links downloads to its opener for {@link CLOSED_TAB_MEMORY_MS}. */
	tabClosed(tabKey: string): void {
		const view = this.#tabs.get(tabKey);
		if (view) view.closedAt = this.#now();
		this.#armed.delete(tabKey);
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

	/** Whether `holder` keeps `tabKey` armed now: a wait or a run of its in flight. */
	holds(tabKey: string, holder: number): boolean {
		return this.#armed.get(tabKey)?.holders.has(holder) ?? false;
	}

	/** `holder` went away: it arms nothing any more. */
	release(holder: number): void {
		const now = this.#now();
		for (const arming of this.#armed.values()) {
			if (arming.holders.delete(holder) && arming.holders.size === 0) arming.idleSince = now;
		}
	}

	/** Tabs armed now: held, or let go less than {@link DOWNLOAD_ARM_GRACE_MS} ago. */
	armedTabs(): string[] {
		const now = this.#now();
		const armed: string[] = [];
		for (const [tabKey, arming] of this.#armed) {
			if (
				arming.holders.size > 0 ||
				(arming.idleSince !== undefined && now - arming.idleSince < DOWNLOAD_ARM_GRACE_MS)
			) {
				armed.push(tabKey);
			} else {
				this.#armed.delete(tabKey);
			}
		}
		return armed;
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
		this.#owners.set(itemKey, { owner, urls: [item.url, item.finalUrl] });
		return owner;
	}

	/** Whether a download of `url` was attributed to `tabKey`. */
	downloaded(tabKey: string, url: string): boolean {
		for (const { owner, urls } of this.#owners.values()) {
			if (owner.kind === "tab" && owner.tabKey === tabKey && urls.includes(url)) return true;
		}
		return false;
	}

	/**
	 * Item `itemKey` changed to `state`. False for a change that tells its tab nothing new: any change of a completed
	 * download (Chrome resends its size or end time), or a repeated interruption. Chrome can resume an interrupted
	 * download, and the extension reads the item after Chrome reports the change, so a short resume may first show as
	 * complete. The owner of an ended item is kept a while for Chrome's late changes.
	 */
	changed(itemKey: string, state: RelayDownloadItem["state"]): boolean {
		const entry = this.#owners.get(itemKey);
		if (!entry) return true;
		if (entry.ended === "complete" || entry.ended === state) return false;
		entry.ended = state === "in_progress" ? undefined : state;
		entry.finishedAt = entry.ended === undefined ? undefined : this.#now();
		return true;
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
		const origins = new Set<string>();
		for (const url of [item.referrer, item.url, item.finalUrl]) {
			const origin = originOf(url);
			if (origin) origins.add(origin);
		}
		const matched = this.armedTabs().filter(
			tabKey => driven(tabKey) && this.#relatedOrigins(tabKey).some(origin => origins.has(origin)),
		);
		if (matched.length === 1) return { kind: "tab", tabKey: matched[0]! };
		if (matched.length > 1) return { kind: "ambiguous", tabKeys: matched };
		return { kind: "none", reason: "neither its page nor its URL belongs to a tab omp drives" };
	}

	/** `tabKey`, then the tab that opened it, and so on. */
	#lineage(tabKey: string): string[] {
		const chain: string[] = [];
		for (let key: string | undefined = tabKey; key !== undefined && chain.length < MAX_OPENER_DEPTH;) {
			if (chain.includes(key)) break;
			chain.push(key);
			key = this.#tabs.get(key)?.opener;
		}
		return chain;
	}

	/** Origins of `tabKey`'s document and frames, and of every tab it opened, directly or through others. */
	#relatedOrigins(tabKey: string): string[] {
		const urls = [this.#tabs.get(tabKey)?.url ?? "", ...(this.#armed.get(tabKey)?.frames ?? [])];
		for (const [key, view] of this.#tabs) {
			if (key !== tabKey && this.#lineage(key).includes(tabKey)) urls.push(view.url);
		}
		const origins: string[] = [];
		for (const url of urls) {
			const origin = originOf(url);
			if (origin) origins.push(origin);
		}
		return origins;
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
