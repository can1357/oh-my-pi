/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The selector `ctx.ui.searchSelect` opens: a `picker` sheet whose options a
 * source fetches for the typed query (drawn in the terminal with the hook
 * selector's look).
 *
 * The source decides what matches: its results show as returned. Each query
 * is sent once typing pauses, the request before it aborted; results stay
 * cached for the selector's life, so editing back to a query is instant.
 * Until a query's first page arrives, the unfiltered list is fuzzy-filtered
 * by the typed text in its place. Items the text resolves to on its own
 * (`direct`) lead the list.
 *
 * Every item the source returns joins one catalogue under an id that stays
 * its own across queries; a query only reorders it (`order`, `hits`), so the
 * native picker's `items` change only when a fetch brings new ones. Paging:
 * where the terminal windows lists, the list runs one placeholder past the
 * last page and the next page loads once that scrolls into sight; elsewhere a
 * trailing "Load more…" row fetches it.
 */
import { batch, computed, type JSXNode, type KeyEvent, onCleanup, signal } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import {
	type ExtensionUISearchItem,
	type ExtensionUISearchSource,
	SEARCH_SELECT_DEFAULT_DEBOUNCE_MS,
} from "../../../extensibility/extensions/search-select";
import { fuzzyFilter, fuzzyHits } from "../../../utils/fuzzy";
import { confirmKbd } from "../../keys/hints";
import { plainInlineMarkdown } from "../../styles/pickers/common";
import "../../styles/pickers/hook";
import type { HookLookTerm } from "../../styles/pickers/hook";
import { editSearchLine, type LineState } from "../settings/line-edit";
import { menuCoerce, menuMove } from "./menu";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";

export interface SearchSelectorProps<T> {
	readonly title: string;
	readonly source: ExtensionUISearchSource<T>;
	onSelect(value: T): void;
	onCancel(): void;
	/** Visible option rows (at least 3; default 12). */
	readonly maxVisible?: number;
	/** Replaces the key hints. */
	readonly helpText?: string;
	/** Tern raises the sheet from the composer rather than over the pane's top. */
	readonly anchor?: "composer";
	/** The terminal windows picker lists (native host with the `window` feature): pages load on scroll. */
	readonly windowed?: () => boolean;
}

/** An item as listed: its catalogue id and the value picking it resolves. */
interface Entry<T> {
	readonly id: string;
	readonly item: ExtensionUISearchItem<T>;
	/** The label as the native picker shows it (hit ranges index into it). */
	readonly plain: string;
}

/** What one query has fetched so far. */
interface QueryResults<T> {
	readonly items: readonly Entry<T>[];
	readonly next?: string;
	/** A page request is in flight. */
	readonly loading: boolean;
	readonly error?: string;
}

interface Row<T> {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	/** Absent on the "Load more…" row. */
	readonly entry?: Entry<T>;
	readonly disabled?: boolean;
}

/** The rows shown, and the results a further page would extend (absent when there is none). */
interface Listing<T> {
	readonly rows: readonly Row<T>[];
	readonly more?: QueryResults<T>;
}

const MORE_ID = "more";

export function SearchSelector<T>(props: SearchSelectorProps<T>): JSXNode {
	const { source } = props;
	const minLength = Math.max(1, source.minQueryLength ?? 1);
	const debounceMs = Math.max(0, source.debounceMs ?? SEARCH_SELECT_DEFAULT_DEBOUNCE_MS);
	const maxVisible = Math.max(3, props.maxVisible ?? 12);
	const noun = source.noun ?? "results";
	const windowed = (): boolean => props.windowed?.() === true;

	/** Every item seen, in first-seen order; ids by identity (label and description, repeats numbered). */
	const catalogue: TspPickerItem[] = [];
	const ids = new Map<string, { id: string; plain: string }>();
	const catalogueRevision = signal(0);
	/** `items` as listed, appended to `before` (whose repeats they continue numbering). */
	const register = (items: readonly ExtensionUISearchItem<T>[], before: readonly Entry<T>[] = []): Entry<T>[] => {
		const seen = new Map<string, number>();
		const identity = (item: ExtensionUISearchItem<T>): string => {
			const base = `${item.label}\u0000${item.description ?? ""}`;
			const occurrence = seen.get(base) ?? 0;
			seen.set(base, occurrence + 1);
			return occurrence === 0 ? base : `${base}\u0000${occurrence}`;
		};
		for (const entry of before) identity(entry.item);
		const start = catalogue.length;
		const out = items.map(item => {
			const key = identity(item);
			let known = ids.get(key);
			if (!known) {
				known = { id: `i${ids.size}`, plain: plainInlineMarkdown(item.label) };
				ids.set(key, known);
				const detail = item.description ? plainInlineMarkdown(item.description) : undefined;
				catalogue.push({ id: known.id, label: known.plain, ...(detail ? { detail } : {}) });
			}
			return { id: known.id, item, plain: known.plain };
		});
		if (catalogue.length > start) catalogueRevision.set(catalogueRevision.peek() + 1);
		return out;
	};

	const search = signal<LineState>({ text: "", cursor: 0 });
	/** What the typed text resolves to on its own. */
	const direct = signal<readonly Entry<T>[]>([]);
	/** Results by sent query (`""`: the unfiltered list). `revision` repaints on every write. */
	const results = new Map<string, QueryResults<T>>();
	const revision = signal(0);
	const store = (query: string, entry: QueryResults<T> | undefined): void => {
		if (entry) results.set(query, entry);
		else results.delete(query);
		revision.set(revision.peek() + 1);
	};
	/** The query the typed text sends. */
	const sentQuery = (text: string): string => {
		const query = text.trim();
		return query.length >= minLength ? query : "";
	};

	/** The highlighted row's index in `rows`. */
	const highlight = signal(0);
	/** Requests in flight by query; `more` marks a page past the first. */
	const inflight = new Map<string, { controller: AbortController; more: boolean }>();
	let timer: Timer | undefined;
	/** A page past the first keeps the pages before it; a query whose first page never arrived is fetched anew when it comes back. */
	const abort = (query: string): void => {
		const request = inflight.get(query);
		if (!request) return;
		inflight.delete(query);
		request.controller.abort();
		const entry = results.get(query);
		store(query, request.more && entry ? { ...entry, loading: false } : undefined);
	};
	const fetchPage = (query: string, cursor: string | undefined): void => {
		// A newer query supersedes a search; the unfiltered list keeps loading, as it stands in while one is pending.
		for (const other of inflight.keys()) if (other !== "" && other !== query) abort(other);
		inflight.get(query)?.controller.abort();
		const request = { controller: new AbortController(), more: cursor !== undefined };
		inflight.set(query, request);
		const before = results.get(query);
		store(query, { items: before?.items ?? [], next: before?.next, loading: true });
		source.search(query, cursor, request.controller.signal).then(
			page => {
				if (inflight.get(query) !== request) return;
				inflight.delete(query);
				const kept = cursor === undefined ? [] : (results.get(query)?.items ?? []);
				batch(() => {
					const items = [...kept, ...register(page.items, kept)];
					store(query, { items, next: page.next, loading: false });
					// A first page replaces the stand-in list: the old index would highlight another row.
					if (cursor === undefined && sentQuery(search.peek().text) === query) highlight.set(0);
				});
			},
			(error: unknown) => {
				if (inflight.get(query) !== request) return;
				inflight.delete(query);
				const entry = results.get(query);
				// One line: an error message may carry newlines and tabs.
				const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
				store(query, { items: entry?.items ?? [], next: entry?.next, loading: false, error: message });
			},
		);
	};
	/** After an edit: fetch the query its text sends once typing pauses, unless it has results already (a failed one retries). */
	const requestQuery = (text: string): void => {
		clearTimeout(timer);
		const query = sentQuery(text);
		const entry = results.get(query);
		// A failed later page keeps the pages before it; "Load more…" retries that one.
		if (entry && !(entry.error && entry.items.length === 0)) return;
		if (debounceMs === 0) fetchPage(query, undefined);
		else timer = setTimeout(() => fetchPage(query, undefined), debounceMs);
	};
	fetchPage("", undefined);
	onCleanup(() => {
		clearTimeout(timer);
		for (const request of inflight.values()) request.controller.abort();
		inflight.clear();
	});

	/** The typed text, the query it sends, and that query's results (absent until its first fetch starts). */
	const view = computed(() => {
		revision();
		const text = search().text.trim();
		const query = sentQuery(text);
		return { text, query, own: results.get(query) };
	});
	const listing = computed<Listing<T>>(() => {
		const { text, query, own } = view();
		const out: Row<T>[] = [];
		const listed = new Set<string>();
		const add = (entry: Entry<T>): void => {
			// A direct item the results repeat lists once, where it leads.
			if (listed.has(entry.id)) return;
			listed.add(entry.id);
			out.push({ id: entry.id, label: entry.item.label, description: entry.item.description, entry });
		};
		if (text) for (const entry of direct()) add(entry);
		let entries: readonly Entry<T>[];
		// Text too short to send counts as no query to the source.
		const settled = own !== undefined && (own.items.length > 0 || !own.loading || own.error !== undefined);
		if (settled && (query !== "" || !text)) entries = own.items;
		else {
			// Nothing for this text from the source (yet): narrow the unfiltered list by it meanwhile.
			const base = [...(results.get("")?.items ?? [])];
			entries = text
				? fuzzyFilter(base, text, entry => `${entry.item.label} ${entry.item.description ?? ""}`)
				: base;
		}
		for (const entry of entries) add(entry);
		const more = own?.next !== undefined && own.items === entries ? own : undefined;
		if (more && !windowed())
			out.push({ id: MORE_ID, label: more.loading ? "Loading more…" : "Load more…", disabled: more.loading });
		return { rows: out, more };
	});
	const rows = (): readonly Row<T>[] => listing().rows;
	const status = computed<HookLookTerm["status"]>(() => {
		const { query, own } = view();
		if (own?.error) return { text: own.error, tone: "error" };
		const pending = !own || (own.loading && own.items.length === 0);
		if (pending) return { text: query ? `Searching ${noun}…` : `Loading ${noun}…`, tone: "dim" };
		return undefined;
	});
	const emptyText = (): string => {
		const { text } = view();
		return text ? `No ${noun} matching "${text}"` : `No ${noun}`;
	};

	const isDisabled = (position: number): boolean => rows()[position]?.disabled === true;
	const position = (): number => menuCoerce(rows().length, highlight(), 1, isDisabled);

	/** Fetch the page after the shown results, unless there is none or it is loading. */
	const loadMore = (): void => {
		const { more } = listing();
		if (more?.next !== undefined && !more.loading) fetchPage(view().query, more.next);
	};
	const pick = (): void => {
		const row = rows()[position()];
		if (!row || row.disabled) return;
		if (row.entry) props.onSelect(row.entry.item.value);
		else loadMore();
	};
	const focus = (id: string, confirm: boolean): void => {
		const index = rows().findIndex(row => row.id === id);
		if (index < 0 || isDisabled(index)) return;
		highlight.set(index);
		if (confirm) pick();
	};
	const setQuery = (next: LineState): void =>
		batch(() => {
			const changed = next.text !== search().text;
			search.set(next);
			if (!changed) return;
			const text = next.text.trim();
			direct.set(text ? register(source.direct?.(text) ?? []) : []);
			highlight.set(0);
			requestQuery(next.text);
		});

	const onKey = (key: KeyEvent): boolean => {
		if (key.kind === "release") return false;
		if (matchesSelectCancel(key)) {
			props.onCancel();
			return true;
		}
		switch (selectKeyId(key)) {
			case "up":
				highlight.set(menuMove(rows().length, position(), -1, isDisabled));
				return true;
			case "down": {
				const at = menuMove(rows().length, position(), 1, isDisabled);
				highlight.set(at);
				// Windowed, the last row has no "Load more…" below it: reaching it loads the next page.
				if (windowed() && at === rows().length - 1) loadMore();
				return true;
			}
			case "enter":
				pick();
				return true;
		}
		const next = editSearchLine(search(), key);
		if (next) setQuery(next);
		return true;
	};
	const onAction = (act: string): void => {
		if (act === "close" || act === "cancel") props.onCancel();
		else if (act === "clear") setQuery({ text: "", cursor: 0 });
		else if (act === "confirm") pick();
	};

	const term = (): HookLookTerm => ({
		look: "omp.hook",
		title: props.title,
		details: [],
		outline: false,
		options: rows().map(row => ({ label: row.label, description: row.description, disabled: row.disabled === true })),
		cursor: position(),
		total: rows().length,
		maxVisible,
		searchable: true,
		query: search(),
		help: props.helpText,
		placeholder: source.placeholder,
		empty: emptyText(),
		status: status(),
	});
	/** The "Load more…" row while it shows; equal while its look holds, so typing leaves `items` alone. */
	const moreRow = computed(() => rows().find(row => row.id === MORE_ID), {
		equals: (a, b) => a?.label === b?.label && a?.disabled === b?.disabled,
	});
	/** The catalogue, and the "Load more…" row while it shows. */
	const items = computed((): TspPickerItem[] => {
		catalogueRevision();
		const row = moreRow();
		return row
			? [...catalogue, { id: MORE_ID, label: row.label, ...(row.disabled ? { disabled: true as const } : {}) }]
			: catalogue.slice();
	});
	const order = computed((): string[] => rows().map(row => row.id));
	const hits = computed((): Record<string, [number, number][]> | undefined => {
		const { text } = view();
		if (!text) return undefined;
		let out: Record<string, [number, number][]> | undefined;
		for (const row of rows()) {
			const ranges = row.entry && fuzzyHits(row.entry.plain, text);
			if (ranges) (out ??= {})[row.id] = ranges;
		}
		return out;
	});
	return (
		<col onKey={onKey}>
			<picker
				key={PICKER_KEY}
				title={props.title}
				noun={noun}
				size="md"
				anchor={props.anchor}
				layout="rows"
				preview="none"
				query={() => search().text}
				cursor={() => search().cursor}
				placeholder={source.placeholder}
				items={items}
				order={order}
				hits={hits}
				selected={() => rows()[position()]?.id ?? null}
				total={() => rows().filter(row => row.entry).length}
				window={() => (windowed() ? { at: 0, size: rows().length + (listing().more ? 1 : 0) } : undefined)}
				// The windowed list asks for entries past the loaded ones: the placeholder scrolled into sight.
				onRange={(_from, to) => to > rows().length && loadMore()}
				state={() => (status()?.tone === "error" ? "error" : status() ? "loading" : "ready")}
				message={() => status()?.text}
				empty={emptyText}
				actions={[pickerAction("confirm", "Select", confirmKbd(), { primary: true }), closeAction()]}
				term={term}
				onSelect={id => focus(id, false)}
				onActivate={id => focus(id, true)}
				onAction={onAction}
			/>
		</col>
	);
}
