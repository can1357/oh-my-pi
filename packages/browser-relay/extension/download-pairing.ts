/**
 * How long after a page reports a download Chrome's item for it may still appear. Chrome announces the item right after
 * the report, so one unpaired for longer never got an item (Chrome refused the download) and must not take a later
 * download's.
 */
export const DOWNLOAD_PAIRING_MS = 5_000;

/**
 * Pairs a driven page's download reports (`Page.downloadWillBegin`, named by guid, heard on the tab's debugger) with
 * Chrome's download items (`chrome.downloads.onCreated`), so the relay learns which tab started each item. Neither
 * names the other, but Chrome reports a download to the page's debugger right before it announces the item, so an item
 * pairs with the oldest recent report of its URL. A download in a tab omp does not drive has no report and pairs with
 * nothing; the relay then attributes it by what else it knows, or not at all.
 */
export class DownloadPairing {
	readonly #now: () => number;
	/** Reports waiting for Chrome's item, oldest first. */
	readonly #reports: Array<{ guid: string; tabId: number; url: string; at: number; sequence: number }> = [];
	#sequence = 0;

	/** The last report Chrome had made when an item appeared, even within a single millisecond. */
	get sequence(): number {
		return this.#sequence;
	}

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** Tab `tabId`'s page reported download `guid` of `url`; a frame's second session reporting it again is ignored. */
	report(guid: string, tabId: number, url: string): void {
		this.#dropAgedReports();
		if (this.#reports.some(report => report.guid === guid)) return;
		this.#reports.push({ guid, tabId, url, at: this.#now(), sequence: ++this.#sequence });
	}

	/** The tab whose page reported the download Chrome just created for `url`, if one did. */
	created(url: string, through = this.#sequence): number | undefined {
		this.#dropAgedReports();
		const index = this.#reports.findIndex(report => report.sequence <= through && report.url === url);
		if (index < 0) return undefined;
		const [report] = this.#reports.splice(index, 1);
		return report?.tabId;
	}

	/** Reports are bounded by age alone: dropping a recent one would shift every later pairing of its URL. */
	#dropAgedReports(): void {
		const oldest = this.#now() - DOWNLOAD_PAIRING_MS;
		while (this.#reports.length > 0 && this.#reports[0]!.at < oldest) this.#reports.shift();
	}
}
