/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Prompt history search: past prompts, newest first, filtered as you type
 * (each word must appear), with query hits marked. Enter (or `insert`, or a
 * second click) puts the prompt in the editor; ⌦ at the end of the query
 * deletes the selected prompt from history.
 *
 * When the host gives a scheduler, query edits search after a quiet period
 * and the search runs in short slices between keys, so typing never waits on
 * it; navigation and picks finish a pending search first so they act on the
 * current query's results.
 */
import { batch, type JSXNode, type KeyEvent, onCleanup, signal } from "@oh-my-pi/pi-tui";
import { shortenHome } from "@oh-my-pi/pi-tui/text/sanitize";
import type { TspPickerAction, TspPickerItem } from "@oh-my-pi/pi-wire";
import "../../styles/pickers/history";
import type { HistoryLookTerm } from "../../styles/pickers/history";
import { tokenHits } from "../../styles/pickers/common";
import { editLine, type LineState } from "../settings/line-edit";
import { pickerAge, pickerDate } from "./format";
import { PICKER_KEY, pickerAction } from "./select-sheet";
import { matchesAppInterrupt, selectKeyId } from "../../../config/keybindings/matchers";
import { cancelKbd, confirmKbd } from "../../keys/hints";

/** A past prompt the search shows. */
export interface HistorySearchEntry {
	readonly id: number;
	readonly prompt: string;
	/** Unix seconds of its latest submission. */
	readonly created_at: number;
	readonly cwd?: string;
}

/** A search run in steps: each `next()` does a bounded slice of it, the last returns the results. */
export type HistorySearchSteps = Iterator<void, readonly HistorySearchEntry[], void>;

/** Searchable prompt history. */
export interface HistorySource {
	/** Search for `query` in steps (`HistoryStorage.searchSteps`); `return()` abandons it. */
	searchSteps(query: string, limit: number): HistorySearchSteps;
	getRecent(limit: number): readonly HistorySearchEntry[];
	/** Results leave the prompt out as soon as this returns; the promise settles once that is saved. */
	delete(id: number): Promise<void> | void;
}

/** Runs `run` after `ms`; returns its cancel. */
type Schedule = (run: () => void, ms: number) => () => void;

export interface HistorySearchProps {
	readonly source: HistorySource;
	onSelect(prompt: string): void;
	onCancel(): void;
	/** The clock ages are measured against (default `Date.now`). */
	now?(): number;
	/** Timers for the quiet period and the slices. Absent: every edit searches at once, to the end. */
	schedule?: Schedule;
}

const RESULT_LIMIT = 100;
/** Quiet time after an edit before its search starts. */
const DEBOUNCE_MS = 100;
/** Longest a search runs before letting keys and frames through. */
const SLICE_MS = 8;
/** Characters of a prompt a row can show: prompts can be megabytes, and the rest never reaches the screen. */
const SHOWN_CHARS = 1024;
const actions = (): TspPickerAction[] => [
	pickerAction("insert", "Insert", confirmKbd(), { primary: true }),
	pickerAction("close", "Close", cancelKbd(), { end: true }),
];

/** Query words as the history store splits them. */
function queryTokens(query: string): string[] {
	return query
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter(token => token.length > 0);
}

/** A result as the list draws it, derived once per search. */
interface ResultRow {
	/** Item id: the entry's id, unique within a result set. */
	readonly key: string;
	readonly entry: HistorySearchEntry;
	/** The first line, whitespace collapsed. */
	readonly label: string;
	/** The prompt on one line. */
	readonly line: string;
}

function resultRow(entry: HistorySearchEntry): ResultRow {
	const head = entry.prompt.slice(0, SHOWN_CHARS);
	return {
		key: String(entry.id),
		entry,
		label: head.trim().split("\n", 1)[0]!.replace(/\s+/g, " ").trim(),
		line: head.replace(/\s+/g, " ").trim(),
	};
}

/** What the list shows. */
interface Results {
	/** The trimmed query the rows answer; empty for recent history. */
	readonly query: string;
	readonly tokens: readonly string[];
	readonly rows: readonly ResultRow[];
	/** Each row's {@link ResultRow.line} by key, as the terminal look reads it. */
	readonly prompts: Readonly<Record<string, string>>;
}

/** A search under way: its query, its steps once started, and the cancel of its next scheduled run. */
interface Search {
	readonly query: string;
	steps?: HistorySearchSteps;
	cancel?: () => void;
}

/** Keys ({@link selectKeyId}) the query field never takes: they move through results. */
const NAVIGATION: Readonly<Record<string, true>> = {
	up: true,
	down: true,
	pageUp: true,
	pageDown: true,
	home: true,
	end: true,
	enter: true,
};

export function HistorySearch(props: HistorySearchProps): JSXNode {
	const now = (): number => props.now?.() ?? Date.now();
	const line = signal<LineState>({ text: "", cursor: 0 });
	const results = signal<Results>({ query: "", tokens: [], rows: [], prompts: {} });
	const selected = signal<string | null>(null);
	let running: Search | undefined;

	const show = (query: string, found: readonly HistorySearchEntry[]): void => {
		const rows = found.map(resultRow);
		const prompts: Record<string, string> = {};
		for (const row of rows) prompts[row.key] = row.line;
		batch(() => {
			results.set({ query, tokens: queryTokens(query), rows, prompts });
			selected.set(rows[0]?.key ?? null);
		});
	};
	/** Drops the search under way, releasing the source's scan. */
	const stop = (): void => {
		running?.cancel?.();
		running?.steps?.return?.();
		running = undefined;
	};
	/** Runs `search` to the end, or with `schedule` for one slice whose rest it schedules; done, its results show. */
	const advance = (search: Search, schedule?: Schedule): void => {
		search.cancel?.();
		search.cancel = undefined;
		const steps = (search.steps ??= props.source.searchSteps(search.query, RESULT_LIMIT));
		const deadline = performance.now() + SLICE_MS;
		for (;;) {
			const step = steps.next();
			if (step.done) {
				if (running === search) running = undefined;
				show(search.query, step.value);
				return;
			}
			if (schedule && performance.now() >= deadline) {
				search.cancel = schedule(() => advance(search, schedule), 0);
				return;
			}
		}
	};
	/** Finishes the search under way, so a pick sees the current query's results. */
	const flush = (): void => {
		if (running) advance(running);
	};
	/** Shows the current query's results now. */
	const refresh = (): void => {
		stop();
		const query = line().text.trim();
		if (query) advance({ query });
		else show("", props.source.getRecent(RESULT_LIMIT));
	};
	/** Searches for the edited query once the typing pauses (at once without a scheduler). */
	const edited = (): void => {
		const query = line().text.trim();
		if (query === running?.query) return;
		stop();
		if (query === results().query) return;
		const schedule = props.schedule;
		if (!query || !schedule) {
			refresh();
			return;
		}
		const search: Search = { query };
		running = search;
		search.cancel = schedule(() => advance(search, schedule), DEBOUNCE_MS);
	};
	refresh();
	onCleanup(stop);

	const rowByKey = (key: string | null): ResultRow | undefined => results().rows.find(row => row.key === key);
	const insert = (): void => {
		flush();
		const row = rowByKey(selected());
		if (row) props.onSelect(row.entry.prompt);
	};
	const onKey = (key: KeyEvent): boolean => {
		if (matchesAppInterrupt(key)) {
			stop();
			props.onCancel();
			return true;
		}
		if (NAVIGATION[selectKeyId(key)]) {
			// The widget moves through (or picks from) the current query's results.
			flush();
			return false;
		}
		if (key.id === "delete" && line().cursor === line().text.length) {
			flush();
			const row = rowByKey(selected());
			if (row) {
				void props.source.delete(row.entry.id);
				refresh();
			}
			return true;
		}
		const next = editLine(line(), key);
		if (!next) return false;
		line.set(next);
		edited();
		return true;
	};

	const items = (): TspPickerItem[] => {
		const { rows, tokens } = results();
		const at = now();
		return rows.map(({ key, entry, label }) => {
			const hits = tokenHits(label, tokens);
			return {
				id: key,
				label,
				...(entry.cwd ? { detail: shortenHome(entry.cwd) } : {}),
				facts: { when: pickerAge(entry.created_at * 1000, at) },
				...(hits.length > 0 ? { hits } : {}),
				title: pickerDate(entry.created_at * 1000),
			};
		});
	};
	const term = (): HistoryLookTerm => {
		const { query, tokens, prompts } = results();
		return {
			look: "omp.history",
			title: "History",
			field: line(),
			prompts,
			tokens,
			searched: query.length > 0,
			wrap: false,
		};
	};

	return (
		<col>
			<picker
				key={PICKER_KEY}
				title="History"
				icon="history"
				noun="prompts"
				size="md"
				layout="rows"
				preview="none"
				query={() => line().text}
				cursor={() => line().cursor}
				placeholder="Search prompts…"
				columns={[{ id: "when", format: "time" }]}
				items={items}
				selected={selected}
				empty="No history yet"
				actions={actions}
				term={term}
				onKey={onKey}
				onSelect={id => {
					flush();
					if (rowByKey(id)) selected.set(id);
				}}
				onActivate={id => {
					flush();
					const row = rowByKey(id);
					if (!row) return;
					selected.set(id);
					props.onSelect(row.entry.prompt);
				}}
				onAction={act => {
					if (act === "close") {
						stop();
						props.onCancel();
					} else if (act === "insert") insert();
					else if (act === "clear") {
						line.set({ text: "", cursor: 0 });
						refresh();
					}
				}}
			/>
		</col>
	);
}
