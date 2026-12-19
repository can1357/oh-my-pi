/**
 * `searchSelect`: a selector over options a source fetches as the user types (open pull requests,
 * issues, remote branches), with paging and items the query resolves to on its own (`#123`, a URL).
 *
 * Hosts that can redraw a list while it is open implement {@link ExtensionUIContext.searchSelect};
 * {@link searchSelect} falls back to `select` and `input` dialogs on the others (RPC, ACP), so a
 * caller has one path on every host.
 */
import type { ExtensionUIContext, ExtensionUIDialogOptions, ExtensionUISelectOption } from "./types";

/** One option of a {@link ExtensionUISearchSource}: what it shows, and the value picking it resolves. */
export interface ExtensionUISearchItem<T> extends ExtensionUISelectOption {
	value: T;
}

/** One page of {@link ExtensionUISearchSource.search} results. */
export interface ExtensionUISearchPage<T> {
	items: ExtensionUISearchItem<T>[];
	/** Passed back to `search` for the following page; absent on the last page. */
	next?: string;
}

/** Options fetched per query. */
export interface ExtensionUISearchSource<T> {
	/**
	 * One page of results for `query` (trimmed; `""` lists without a filter), from `cursor` (a previous page's `next`;
	 * absent for the first page). The selector shows the results as returned and never filters them again. Reject to
	 * report an error (its message is shown). `signal` aborts once the query changes or the selector closes.
	 */
	search(query: string, cursor: string | undefined, signal: AbortSignal): Promise<ExtensionUISearchPage<T>>;
	/** Items the typed text resolves to without a search (an id, a URL), listed above the results. */
	direct?(query: string): ExtensionUISearchItem<T>[];
	/** What is listed, lowercase plural ("open pull requests"): the empty and no-match copy. */
	noun?: string;
	/** Search-field hint; the search prompt where the host falls back to dialogs. */
	placeholder?: string;
	/** Shortest query sent to `search`; shorter ones show the unfiltered list. Default 1. */
	minQueryLength?: number;
	/** Pause after the last keystroke before a query is sent, in milliseconds. Default 250. */
	debounceMs?: number;
}

/** What {@link searchSelect} needs from a UI context (`ctx.ui` of a hook or an extension). */
export interface SearchSelectHost {
	searchSelect?: ExtensionUIContext["searchSelect"];
	select(title: string, options: string[], dialogOptions?: ExtensionUIDialogOptions): Promise<string | undefined>;
	input(title: string, placeholder?: string, dialogOptions?: ExtensionUIDialogOptions): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	setStatus(key: string, text: string | undefined): void;
}

export const SEARCH_SELECT_DEFAULT_DEBOUNCE_MS = 250;
const LOAD_MORE_LABEL = "Load more…";
const STATUS_KEY = "search-select";

/**
 * Pick from `source`: the host's live selector when it has one, else a `select` of the first page with
 * "Load more…" and "Search…" rows, the search asked for in an `input` dialog. In that fallback a query
 * that resolves directly is taken at once, and a failed or empty search keeps the list shown before.
 */
export async function searchSelect<T>(
	ui: SearchSelectHost,
	title: string,
	source: ExtensionUISearchSource<T>,
	dialogOptions?: ExtensionUIDialogOptions,
): Promise<T | undefined> {
	if (ui.searchSelect) return ui.searchSelect(title, source, dialogOptions);

	const noun = source.noun ?? "results";
	const searchLabel = `Search ${noun}…`;
	const minLength = Math.max(1, source.minQueryLength ?? 1);
	// Nothing supersedes a fallback request: only the dialog's own signal aborts it.
	const signal = dialogOptions?.signal ?? new AbortController().signal;
	const fetchPage = async (
		query: string,
		cursor: string | undefined,
	): Promise<ExtensionUISearchPage<T> | undefined> => {
		ui.setStatus(STATUS_KEY, `Loading ${noun}…`);
		try {
			return await source.search(query, cursor, signal);
		} catch (error) {
			if (!signal.aborted) ui.notify(error instanceof Error ? error.message : String(error), "error");
			return undefined;
		} finally {
			ui.setStatus(STATUS_KEY, undefined);
		}
	};

	const first = await fetchPage("", undefined);
	if (!first) return undefined;
	if (first.items.length === 0 && first.next === undefined) ui.notify(`No ${noun}`, "warning");
	const unfiltered = { query: "", items: first.items, next: first.next };
	let shown = unfiltered;
	for (;;) {
		const labels = shown.items.map(item => item.label);
		if (shown.next !== undefined) labels.push(LOAD_MORE_LABEL);
		labels.push(searchLabel);
		const heading = shown.query ? `${title} matching "${shown.query}"` : title;
		const selected = await ui.select(heading, labels, dialogOptions);
		if (selected === undefined) return undefined;
		if (selected === LOAD_MORE_LABEL && shown.next !== undefined) {
			const page = await fetchPage(shown.query, shown.next);
			if (page) shown = { query: shown.query, items: [...shown.items, ...page.items], next: page.next };
			continue;
		}
		if (selected !== searchLabel) {
			const item = shown.items.find(candidate => candidate.label === selected);
			if (item) return item.value;
			return undefined;
		}
		const input = await ui.input(source.placeholder ?? searchLabel, undefined, dialogOptions);
		if (input === undefined) continue;
		const query = input.trim();
		if (query === "") {
			shown = unfiltered;
			continue;
		}
		const direct = source.direct?.(query) ?? [];
		if (direct.length > 0) return direct[0]!.value;
		if (query.length < minLength) {
			ui.notify(`Type at least ${minLength} characters to search ${noun}`, "warning");
			continue;
		}
		const page = await fetchPage(query, undefined);
		if (!page) continue;
		if (page.items.length === 0) {
			ui.notify(`No ${noun} matching "${query}"`, "warning");
			shown = unfiltered;
			continue;
		}
		shown = { query, items: page.items, next: page.next };
	}
}
