import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { TestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import {
	HistorySearch,
	type HistorySearchEntry,
	type HistorySource,
} from "../../../src/ui/overlays/pickers/history-search";
import { mountOverlay } from "../../helpers/overlay-terminal";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const NOW_SECONDS = Math.floor(Date.now() / 1000);

function makeEntry(id: number, prompt: string, ageSeconds = 0): HistorySearchEntry {
	return { id, prompt, created_at: NOW_SECONDS - ageSeconds };
}

/**
 * In-memory history that records every search it runs and every search
 * abandoned before its end; each search takes `steps` steps.
 */
function fakeSource(
	entries: HistorySearchEntry[],
	steps = 0,
): HistorySource & { searches: string[]; abandoned: string[] } {
	const tokenize = (q: string) =>
		q
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter(Boolean);
	const searches: string[] = [];
	const abandoned: string[] = [];
	return {
		searches,
		abandoned,
		getRecent: limit => entries.slice(0, limit),
		delete: id => {
			const index = entries.findIndex(entry => entry.id === id);
			if (index >= 0) entries.splice(index, 1);
		},
		*searchSteps(query, limit) {
			searches.push(query);
			let finished = false;
			try {
				for (let step = 0; step < steps; step++) yield;
				finished = true;
			} finally {
				if (!finished) abandoned.push(query);
			}
			const tokens = tokenize(query);
			return entries.filter(e => tokens.every(t => e.prompt.toLowerCase().includes(t))).slice(0, limit);
		},
	};
}

/** A debounce the test fires by hand. */
function manualSchedule(): { schedule: (run: () => void) => () => void; fire(): void; pending(): boolean } {
	let queued: (() => void) | undefined;
	return {
		schedule: run => {
			queued = run;
			return () => {
				if (queued === run) queued = undefined;
			};
		},
		fire() {
			const run = queued;
			queued = undefined;
			run?.();
		},
		pending: () => queued !== undefined,
	};
}

function mount(
	source: HistorySource,
	options: { onSelect?: (prompt: string) => void; schedule?: (run: () => void) => () => void } = {},
): TestTerminal {
	return mountOverlay(
		() =>
			HistorySearch({
				source,
				onSelect: options.onSelect ?? (() => {}),
				onCancel: () => {},
				...(options.schedule ? { schedule: options.schedule } : {}),
			}),
		{ columns: 80, rows: 30 },
	);
}

const screen = (term: TestTerminal): string => {
	term.render();
	return term.screen().join("\n");
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("history search", () => {
	it("deletes the selected result only when Delete is at the end of the query", () => {
		const source = fakeSource([makeEntry(1, "alpha one"), makeEntry(2, "alpha two")]);
		const term = mount(source);
		try {
			term.type("alpha");
			term.press("left");
			term.press("delete");
			expect(source.getRecent(10).map(entry => entry.prompt)).toEqual(["alpha one", "alpha two"]);
			term.type("a");
			term.press("down");
			term.press("delete");
			expect(source.getRecent(10).map(entry => entry.prompt)).toEqual(["alpha one"]);
			expect(screen(term)).not.toContain("alpha two");
		} finally {
			term.dispose();
		}
	});

	it("distinguishes an empty history from an unmatched query", () => {
		const empty = mount(fakeSource([]));
		expect(screen(empty)).toContain("No history yet");
		empty.dispose();

		const unmatched = mount(fakeSource([makeEntry(1, "deploy the release")]));
		unmatched.type("zzzz");
		expect(screen(unmatched)).toContain("No matching history");
		unmatched.dispose();
	});

	it("keeps the sheet's height when a query narrows the results", () => {
		const term = mount(fakeSource(Array.from({ length: 12 }, (_, i) => makeEntry(i + 1, `prompt number ${i}`))));
		try {
			/** Rows from the query field down to the key hints. */
			const height = (): number => {
				const rows = screen(term).split("\n");
				return rows.findIndex(row => row.includes("navigate")) - rows.findIndex(row => row.includes("> "));
			};
			const full = height();
			term.type("number 3");
			expect(screen(term)).not.toContain("prompt number 4");
			expect(height()).toBe(full);
			term.type("zzzz");
			expect(screen(term)).toContain("No matching history");
			expect(height()).toBe(full);
		} finally {
			term.dispose();
		}
	});
});

describe("history search debounce", () => {
	/** A history picker over `prompts` whose debounce the test fires by hand; each search takes `steps` steps. */
	function debounced(prompts: string[], options: { onSelect?: (prompt: string) => void; steps?: number } = {}) {
		const { onSelect, steps } = options;
		const source = fakeSource(
			prompts.map((prompt, i) => makeEntry(i + 1, prompt)),
			steps,
		);
		const debounce = manualSchedule();
		const term = mount(source, { schedule: debounce.schedule, onSelect });
		return { source, debounce, term, [Symbol.dispose]: () => term.dispose() };
	}

	it("searches once after the quiet period", () => {
		using h = debounced(["deploy the needle rollback", "routine status update"]);
		const recent = h.source.searches.length;
		h.term.type("needle");
		expect(h.source.searches.slice(recent)).toEqual([]);
		expect(screen(h.term)).toContain("routine status update");
		h.debounce.fire();
		expect(h.source.searches.slice(recent)).toEqual(["needle"]);
		expect(screen(h.term)).not.toContain("routine status update");
	});

	it("skips the search when only the cursor moves", () => {
		using h = debounced(["deploy the needle rollback"]);
		h.term.type("needle");
		h.debounce.fire();
		const searched = h.source.searches.length;
		h.term.press("left");
		h.term.press("right");
		h.term.type(" ");
		h.debounce.fire();
		expect(h.source.searches.length).toBe(searched);
	});

	it("uses fresh results when Enter arrives before the debounce fires", () => {
		const selected: string[] = [];
		using h = debounced(["routine status update", "needle in a haystack"], {
			onSelect: prompt => selected.push(prompt),
		});
		h.term.type("needle");
		h.term.press("enter");
		expect(selected).toEqual(["needle in a haystack"]);
		// The pending search was dropped with the pick.
		expect(h.debounce.pending()).toBe(false);
	});

	it("runs a long search in slices and drops it when the query changes", () => {
		// Every clock read is 5ms on: a search outlasting its slice hands the rest back to the scheduler.
		let clock = 0;
		vi.spyOn(performance, "now").mockImplementation(() => (clock += 5));
		using h = debounced(["routine status update", "needle in a haystack"], { steps: 50 });
		h.term.type("needle");
		h.debounce.fire();
		// Sliced, not finished: the old results stay up and typing goes on.
		expect(h.debounce.pending()).toBe(true);
		expect(screen(h.term)).toContain("routine status update");
		h.term.type(" hay");
		expect(h.source.abandoned).toEqual(["needle"]);
		while (h.debounce.pending()) h.debounce.fire();
		expect(h.source.searches).toEqual(["needle", "needle hay"]);
		expect(screen(h.term)).toContain("needle in a haystack");
		expect(screen(h.term)).not.toContain("routine status update");
	});

	it("shows recent history immediately when the query is cleared", () => {
		using h = debounced(["routine status update", "needle in a haystack"]);
		h.term.type("h");
		h.debounce.fire();
		expect(screen(h.term)).not.toContain("routine status update");
		h.term.press("backspace");
		expect(screen(h.term)).toContain("routine status update");
	});
});
