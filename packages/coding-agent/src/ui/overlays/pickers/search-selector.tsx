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
 * (`direct`) lead the list; a trailing "Load more…" row fetches the next page.
 */
import { batch, computed, type JSXNode, type KeyEvent, onCleanup, signal } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { matchesSelectCancel, selectKeyId } from "../../../config/keybindings/matchers";
import {
	type ExtensionUISearchItem,
	type ExtensionUISearchSource,
	SEARCH_SELECT_DEFAULT_DEBOUNCE_MS,
} from "../../../extensibility/extensions/search-select";
import { fuzzyFilter } from "../../../utils/fuzzy";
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
}

/** What one query has fetched so far. */
interface QueryResults<T> {
	readonly items: readonly ExtensionUISearchItem<T>[];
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
	readonly item?: ExtensionUISearchItem<T>;
	readonly disabled?: boolean;
}

const MORE_ID = "more";

export function SearchSelector<T>(props: SearchSelectorProps<T>): JSXNode {
	const { source } = props;
	const minLength = Math.max(1, source.minQueryLength ?? 1);
	const debounceMs = Math.max(0, source.debounceMs ?? SEARCH_SELECT_DEFAULT_DEBOUNCE_MS);
	const maxVisible = Math.max(3, props.maxVisible ?? 12);
	const noun = source.noun ?? "results";

	const search = signal<LineState>({ text: "", cursor: 0 });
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
				const items = cursor === undefined ? page.items : [...(results.get(query)?.items ?? []), ...page.items];
				batch(() => {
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
	const rows = computed<readonly Row<T>[]>(() => {
		const { text, query, own } = view();
		const out: Row<T>[] = [];
		if (text) {
			for (const [index, item] of (source.direct?.(text) ?? []).entries())
				out.push({ id: `d${index}`, label: item.label, description: item.description, item });
		}
		let items: readonly ExtensionUISearchItem<T>[];
		// Text too short to send counts as no query to the source.
		const settled = own !== undefined && (own.items.length > 0 || !own.loading || own.error !== undefined);
		if (settled && (query !== "" || !text)) items = own.items;
		else {
			// Nothing for this text from the source (yet): narrow the unfiltered list by it meanwhile.
			const base = [...(results.get("")?.items ?? [])];
			items = text ? fuzzyFilter(base, text, item => `${item.label} ${item.description ?? ""}`) : base;
		}
		for (const [index, item] of items.entries())
			out.push({ id: `r${index}`, label: item.label, description: item.description, item });
		if (own?.next !== undefined && own.items === items)
			out.push({ id: MORE_ID, label: own.loading ? "Loading more…" : "Load more…", disabled: own.loading });
		return out;
	});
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

	const pick = (): void => {
		const row = rows()[position()];
		if (!row || row.disabled) return;
		if (row.item) {
			props.onSelect(row.item.value);
			return;
		}
		const { query, own } = view();
		if (own?.next !== undefined && !own.loading) fetchPage(query, own.next);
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
			case "down":
				highlight.set(menuMove(rows().length, position(), 1, isDisabled));
				return true;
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
	const items = (): TspPickerItem[] =>
		rows().map(row => ({
			id: row.id,
			label: plainInlineMarkdown(row.label),
			...(row.description ? { detail: plainInlineMarkdown(row.description) } : {}),
			...(row.disabled ? { disabled: true as const } : {}),
		}));
	return (
		<col onKey={onKey}>
			<picker
				key={PICKER_KEY}
				title={props.title}
				noun={noun}
				size="md"
				layout="rows"
				preview="none"
				query={() => search().text}
				cursor={() => search().cursor}
				placeholder={source.placeholder}
				items={items}
				selected={() => rows()[position()]?.id ?? null}
				total={() => rows().length}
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
