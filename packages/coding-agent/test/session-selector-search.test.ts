import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { rankSessionSearchMatches } from "./helpers/session-selector";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { SessionSelector, type SessionSelectorProps } from "../src/ui/overlays/pickers/session-selector";
import { firstOfKind, type LayerTerminal, mountLayer } from "./helpers/layer-terminal";

// Literal matches show per keystroke; fuzzy typo matches and the debounced prompt-history lookup follow a pause.

function makeSession(id: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path: `${id}.jsonl`,
		id,
		cwd: "/repo",
		created: new Date(0),
		modified: new Date(0),
		messageCount: 1,
		size: 100,
		firstMessage: "",
		allMessagesText: "",
		...overrides,
	};
}

/** 400 sessions, newest last; every fifth carries the "zzmarker" token. */
const makeCorpus = (): SessionInfo[] =>
	Array.from({ length: 400 }, (_, i) =>
		makeSession(`s-${i}`, {
			firstMessage: i % 5 === 0 ? `zzmarker topic ${i}` : `unrelated filler text ${i}`,
			modified: new Date(1700000000000 + i * 1000),
		}),
	);

const ids = (sessions: SessionInfo[]): string[] => sessions.map(s => s.id);
const open: LayerTerminal[] = [];

function makeHarness(sessions: SessionInfo[], history?: Record<string, string>, props?: Partial<SessionSelectorProps>) {
	const calls: string[] = [];
	const matches = new Map(Object.entries(history ?? {}));
	const historyMatcher = history
		? (query: string) => {
				calls.push(query);
				return matches;
			}
		: undefined;
	const selector = mountLayer(() =>
		SessionSelector({
			sessions,
			onSelect: () => {},
			onCancel: () => {},
			...(historyMatcher ? { historyMatcher } : {}),
			...props,
		}),
	);
	open.push(selector);
	return {
		selector,
		calls,
		type: (text: string) => {
			for (const ch of text) selector.handleInput(ch);
		},
		/** Session ids in the picker's list, in order. */
		filtered: (): string[] => {
			const layer = selector.term.surface.layer()[0];
			const picker = layer ? firstOfKind(layer, "picker") : null;
			const order = (picker?.props() as { order?: readonly string[] } | undefined)?.order ?? [];
			return order.map(path => path.replace(/\.jsonl$/, ""));
		},
	};
}

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	for (const selector of open.splice(0)) selector.dispose();
	vi.useRealTimers();
});

describe("session picker search", () => {
	it("shows literal results immediately and finds typo matches once typing pauses", () => {
		const sessions = makeCorpus();
		const harness = makeHarness(sessions);

		harness.type("zzmarker");
		const literal = ids(rankSessionSearchMatches(sessions, "zzmarker"));
		expect(literal).toHaveLength(80);
		expect(harness.filtered()).toEqual(literal);
		expect(literal[0]).toBe("s-395");

		harness.type("\x7f\x7fr"); // "zzmarkr"
		vi.runAllTimers();
		const fuzzy = ids(rankSessionSearchMatches(sessions, "zzmarkr"));
		expect(fuzzy).toHaveLength(80);
		expect(harness.filtered()).toEqual(fuzzy);
	});

	it("shows each session's model on its row and finds the session by it", () => {
		const sessions = [
			makeSession("a", { firstMessage: "fix the parser", model: "anthropic/claude-sonnet-4-5" }),
			makeSession("b", { firstMessage: "fix the parser again", model: "openai/gpt-5.2" }),
			makeSession("c", { firstMessage: "fix the parser thrice" }),
		];
		const harness = makeHarness(sessions);

		// A regression drops the model from the row, so a session cannot be told apart by it.
		const text = harness.selector.text(120);
		expect(text).toContain("anthropic/claude-sonnet-4-5");
		expect(text).toContain("openai/gpt-5.2");

		harness.type("gpt-5");
		expect(harness.filtered()).toEqual(["b"]);
	});

	it("truncates a long model on its own, keeping the row's size at a narrow width", () => {
		const sessions = [
			makeSession("a", { model: "anthropic/claude-sonnet-4-5-20261015-extended-1955-very-long-name" }),
			makeSession("b", { model: "openai/gpt-5.2" }),
		];
		const harness = makeHarness(sessions);

		// The model joins the trailing metadata but truncates on its own, so a
		// long one never costs the age or size their place on the row.
		const wide = harness.selector.text(120);
		expect(wide).toContain("openai/gpt-5.2");
		expect(wide).toContain("anthropic/claude-sonnet-4-5-20261015-extended-1955-very-long-name");

		const narrow = harness.selector.text(80);
		expect(narrow).toContain("openai/gpt-5.2");
		expect(narrow).toContain("100B");
		expect(narrow).toContain("…");
		expect(narrow).not.toContain("claude-sonnet-4-5-20261015-extended-1955-very-long-name");
	});

	it("keeps a readable title beside the model on a narrow row", () => {
		const harness = makeHarness([
			makeSession("a", { firstMessage: "fix the session parser", model: "anthropic/claude-sonnet-4-5" }),
		]);

		// A regression lets the model take the title's columns, cutting it to a few characters.
		expect(harness.selector.text(50)).toContain("fix the session parser");
		expect(harness.selector.text(40)).toContain("fix the session parser");
	});

	it.each(["folder during fuzzy scan", "all projects after fuzzy scan"])(
		"fuzzy-matches the completed %s listing without another keystroke",
		async phase => {
			const seed = makeSession("old", { title: "zzmarker" });
			const fresh = makeSession("new", { title: "zzmarker new" });
			const listing = Promise.withResolvers<SessionInfo[]>();
			const allProjects = phase.startsWith("all projects");
			const harness = allProjects
				? makeHarness([seed], undefined, {
						loadAllSessions: async () => ({ sessions: [seed], complete: listing.promise }),
					})
				: makeHarness([seed], undefined, { completeSessions: listing.promise });
			harness.type("zzmarkr");
			if (allProjects) {
				harness.selector.press("tab");
				await Promise.resolve();
				vi.runAllTimers();
				expect(harness.filtered()).toEqual(["old"]);
			} else {
				let clock = 0;
				const now = vi.spyOn(performance, "now").mockImplementation(() => (clock += 5));
				try {
					vi.advanceTimersByTime(150);
					expect(harness.filtered()).toEqual([]);
				} finally {
					now.mockRestore();
				}
			}
			listing.resolve([seed, fresh]);
			await listing.promise;
			vi.runAllTimers();

			expect(harness.filtered()).toEqual(ids(rankSessionSearchMatches([seed, fresh], "zzmarkr")));
			expect(harness.filtered()).toContain("new");
		},
	);

	it("does not restart a canceled search when a full listing arrives under a manually selected row", async () => {
		const first = makeSession("first", { title: "zzmarkr" });
		const second = makeSession("second", { title: "zzmarkr notes" });
		const fresh = makeSession("late", { title: "zzmarker" });
		const listing = Promise.withResolvers<readonly SessionInfo[]>();
		const harness = makeHarness([first, second], undefined, { completeSessions: listing.promise });
		harness.type("zzmarkr");
		harness.selector.handleInput("\x1b[B");
		listing.resolve([first, second, fresh]);
		await listing.promise;
		vi.runAllTimers();

		expect(harness.filtered()).toEqual(["first", "second"]);
	});

	it("follows the latest query when it changes mid-typing", () => {
		const sessions = makeCorpus();
		const harness = makeHarness(sessions);
		harness.type("zzmarkr\x7fer"); // "zzmarker"
		vi.runAllTimers();
		expect(harness.filtered()).toEqual(ids(rankSessionSearchMatches(sessions, "zzmarker")));
	});

	it("debounces the prompt-history lookup off the keystroke path and promotes its matches once typing pauses", () => {
		const harness = makeHarness(makeCorpus(), { "s-105": "later zzmarker prompt" });
		harness.type("zzmarker");
		// The SQLite-backed matcher must never run inside a keystroke.
		expect(harness.calls).toEqual([]);
		vi.advanceTimersByTime(149);
		expect(harness.calls).toEqual([]);
		vi.advanceTimersByTime(1);
		expect(harness.calls).toEqual(["zzmarker"]);
		expect(harness.filtered()[0]).toBe("s-105");
	});

	it("keeps title matches in canonical order before and after history arrives", () => {
		const sessions = [
			makeSession("body", { firstMessage: "dashboard", modified: new Date(5) }),
			makeSession("partial-new", { title: "Dashboard notes", modified: new Date(4) }),
			makeSession("partial-old", { title: "Old dashboard", modified: new Date(3) }),
			makeSession("exact-c", { title: "dashboard", modified: new Date(2), created: new Date(2) }),
			makeSession("exact-a", { title: "  DASHBOARD  ", modified: new Date(2), created: new Date(2) }),
			makeSession("exact-b", { title: "dashboard", modified: new Date(2), created: new Date(1) }),
			makeSession("history", { modified: new Date(8) }),
		];
		const prompt = "dashboard request";
		const harness = makeHarness(sessions, { history: prompt, "exact-a": prompt, body: prompt });
		harness.type("dashboard");
		const before = ["exact-c", "exact-a", "exact-b", "partial-new", "partial-old", "body"];
		expect(harness.filtered()).toEqual(before);
		expect(ids(rankSessionSearchMatches(sessions, "dashboard"))).toEqual(before);
		vi.runAllTimers();
		expect(harness.filtered()).toEqual([
			"exact-c",
			"exact-a",
			"exact-b",
			"partial-new",
			"partial-old",
			"history",
			"body",
		]);
	});

	it("preserves imported exact and partial title ties in source order", () => {
		// Codex lists equal-mtime sessions by ID ascending, regardless of creation time.
		const sessions = [
			makeSession("a-partial", { title: "Dashboard notes", created: new Date(1) }),
			makeSession("b-exact", { title: "dashboard", created: new Date(1) }),
			makeSession("c-partial", { title: "Old dashboard", created: new Date(2) }),
			makeSession("d-exact", { title: "dashboard", created: new Date(2) }),
		];
		const harness = makeHarness(sessions);
		harness.type("dashboard");
		const expected = ["b-exact", "d-exact", "a-partial", "c-partial"];
		expect(harness.filtered()).toEqual(expected);
		expect(ids(rankSessionSearchMatches(sessions, "dashboard"))).toEqual(expected);
	});

	// A newer session whose prompt merely mentions the query used to jump over the title match shown a moment earlier.
	it("keeps an old title match above newer prompt matches, which lead other body text", () => {
		const sessions = [
			makeSession("body-new", { firstMessage: "perf trace", modified: new Date(5) }),
			makeSession("history-only", { modified: new Date(4) }),
			makeSession("prompt", { firstMessage: "perf scroll", modified: new Date(3) }),
			makeSession("title", { title: "PERF: report issue", modified: new Date(1) }),
		];
		const harness = makeHarness(sessions, { "history-only": "perf report", prompt: "perf report" });
		harness.type("  PERF ");
		expect(harness.filtered()).toEqual(["title", "body-new", "prompt"]);
		vi.runAllTimers();
		expect(harness.filtered()).toEqual(["title", "history-only", "prompt", "body-new"]);
	});

	it("skips the history merge after the user moves the selection", () => {
		const harness = makeHarness(makeCorpus(), { "s-105": "later zzmarker prompt" });
		harness.type("zzmarker");
		const before = harness.filtered();
		harness.selector.handleInput("\x1b[B"); // arrow down
		vi.runAllTimers();
		expect(harness.calls).toEqual([]);
		expect(harness.filtered()).toEqual(before);
	});

	it("closing the picker cancels the pending history merge", () => {
		const harness = makeHarness(makeCorpus(), { "s-105": "later zzmarker prompt" });
		harness.type("zzmarkr");
		harness.selector.dispose();
		vi.runAllTimers();
		expect(harness.calls).toEqual([]);
	});
});
