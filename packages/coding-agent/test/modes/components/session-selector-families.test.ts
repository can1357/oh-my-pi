import { afterAll, describe, expect, it } from "bun:test";
import type { SessionForkTrigger } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionSelectorEntry } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-selector";
import { foldSessionFamilies } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-families";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { type MountedSessionSelector, mountSessionSelector, sessionEntry } from "../../helpers/session-selector";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

function session(
	id: string,
	modified: string,
	created: string,
	fork?: { parent: string; trigger: SessionForkTrigger },
): SessionSelectorEntry {
	return sessionEntry(id, `${id} title`, modified, {
		created: new Date(created),
		firstMessage: `${id} prompt`,
		allMessagesText: `${id} prompt`,
		lastPrompt: `${id} ask`,
		lastReply: `${id} answer`,
		...(fork ? { parentSessionPath: `/work/${fork.parent}.jsonl`, forkTrigger: fork.trigger } : {}),
	});
}

// Recency order, as the listing hands it over. `base` was rewound twice (`second`, `first`), `first` was edited
// (`edited`), and `kept` is a deliberate /fork of `base`.
const fresh = session("fresh", "2024-01-01T13:00:00Z", "2024-01-01T12:50:00Z");
const second = session("second", "2024-01-01T12:00:00Z", "2024-01-01T11:30:00Z", { parent: "base", trigger: "rewind" });
const first = session("first", "2024-01-01T11:00:00Z", "2024-01-01T10:30:00Z", { parent: "base", trigger: "rewind" });
const kept = session("kept", "2024-01-01T10:50:00Z", "2024-01-01T10:40:00Z", { parent: "base", trigger: "fork" });
const edited = session("edited", "2024-01-01T10:45:00Z", "2024-01-01T10:44:00Z", { parent: "first", trigger: "edit" });
const base = session("base", "2024-01-01T10:00:00Z", "2024-01-01T09:00:00Z");
const ALL = [fresh, second, first, kept, edited, base];

/** Drawn lines naming a session, with that session's id, top to bottom. */
function rows(selector: MountedSessionSelector): { id: string; line: string }[] {
	const out: { id: string; line: string }[] = [];
	for (const line of selector.screen().split("\n")) {
		const hit = ALL.find(s => line.includes(`${s.id} title`));
		if (hit) out.push({ id: hit.id, line });
	}
	return out;
}

describe("session selector automatic-fork families", () => {
	it("folds a conversation's rewinds and edits into one row for the family, Enter resuming its newest session", () => {
		const selector = mountSessionSelector({ sessions: ALL });
		try {
			const drawn = rows(selector);
			expect(drawn.map(row => row.id)).toEqual(["fresh", "second", "kept"]);
			// The row stands for the family: its branch count, not the newest fork's trigger or exchange.
			expect(drawn[1]!.line).not.toContain("rewind");
			const screen = selector.screen();
			expect(screen).toContain("4 branches · latest");
			expect(screen).not.toContain("second ask");
			selector.press("down");
			expect(selector.enter()?.id).toBe("second");
		} finally {
			selector.term.dispose();
		}
	});

	it("unfolds the selected family under its heading as a lane graph named by branch, and folds it back", async () => {
		// Each fork goes by the prompt it branched with, read when its family unfolds; `second` sent nothing new
		// yet, so it goes by the turn it carries on after.
		let loaded: Promise<ReadonlyMap<string, { prompt?: string; after?: string }>> | undefined;
		const loadBranchStarts = (pairs: readonly { path: string }[]) => {
			loaded = Promise.resolve(
				new Map(
					pairs.map(pair => {
						const id = pair.path.slice("/work/".length, -".jsonl".length);
						return [pair.path, id === "second" ? { after: "base ask" } : { prompt: `${id} branch` }];
					}),
				),
			);
			return loaded;
		};
		const selector = mountSessionSelector({ sessions: ALL, loadBranchStarts });
		try {
			selector.press("down", "alt+e");
			// The picker's own handler on this promise ran first: it subscribed before the test awaits it.
			await loaded;
			const screen = selector.screen();
			const lines = screen.split("\n");
			// The family's row stays as its heading; the tree sits under it, the root named by its first prompt.
			const heading = lines.findIndex(line => line.includes("base title"));
			expect(lines[heading + 1]).toContain("4 branches · latest");
			const names = {
				base: "base prompt",
				first: "first branch",
				edited: "edited branch",
				second: "continues after “base ask”",
			};
			const at = (id: keyof typeof names): string => lines.find(line => line.includes(names[id]))!;
			expect(Object.values(names).map(name => lines.findIndex(line => line.includes(name)))).toEqual(
				[...Object.values(names)].map((_, index) => heading + 2 + index * 2),
			);
			// The graph between the cursor's column plus the tree's indent and the name.
			const graph = (id: keyof typeof names): string => {
				const line = at(id);
				return line.slice(line.indexOf("│") + 6, line.indexOf(names[id]));
			};
			// `base` forks twice: `first` continues its lane, `second` opens one to the right that runs past
			// `first` and `edited` (a fork of `first`) down to its node.
			expect(graph("base")).toBe("•─╮ ");
			expect(graph("first")).toBe("• │ ");
			expect(graph("edited")).toBe("• │ ");
			expect(graph("second")).toBe("  • ");
			// A branch's last exchange follows on its detail line.
			for (const id of ["base", "first", "edited", "second"]) expect(screen).toContain(`${id} ask → ${id} answer`);
			expect(screen).not.toContain("fresh ask");

			// Folding from another member lands on the family's row.
			selector.press("up", "up", "alt+e");
			expect(rows(selector).map(row => row.id)).toEqual(["fresh", "second", "kept"]);
			expect(selector.enter()?.id).toBe("second");
		} finally {
			selector.term.dispose();
		}
	});

	it("dates a family's row by its newest branch when it stands for the older current session", () => {
		const selector = mountSessionSelector({
			sessions: ALL,
			currentSessionPath: first.path,
			now: () => Date.parse("2024-01-01T13:00:00Z"),
		});
		try {
			const screen = selector.screen();
			// `first` (11:00) stands for the family; `second` (12:00) moved last. A regression dates it by `first`.
			expect(rows(selector).map(row => row.id)).toEqual(["fresh", "first", "kept"]);
			expect(screen).toContain("4 branches · latest 1h ago");
		} finally {
			selector.term.dispose();
		}
	});

	it("tells a retry from its parent by the reply, since both end on the same prompt", () => {
		const retried = sessionEntry("retried", "retried title", "2024-01-01T12:00:00Z", {
			parentSessionPath: base.path,
			forkTrigger: "retry",
			lastPrompt: "base ask",
			lastReply: "a different answer",
		});
		const selector = mountSessionSelector({ sessions: [retried, base] });
		try {
			selector.press("alt+e");
			const screen = selector.screen();
			expect(screen).toContain("base ask → base answer");
			expect(screen).toContain("→ a different answer");
			expect(screen).not.toContain("base ask → a different answer");
		} finally {
			selector.term.dispose();
		}
	});

	it("folds forks without a recorded trigger when they keep their parent's name, however they were made", () => {
		const legacy = (id: string, modified: string, title: string, parentSessionPath?: string): SessionSelectorEntry =>
			sessionEntry(id, title, modified, {
				firstMessage: `${id} prompt`,
				allMessagesText: `${id} prompt`,
				parentSessionPath,
			});
		const sessions = [
			// A rewind from before triggers: branched copies name the parent's file and keep its title.
			legacy("rewound", "2024-01-02T12:00:00Z", "Parser", "/work/origin.jsonl"),
			// A whole-session /fork or fork pane names its parent by id; same name, same conversation.
			legacy("forked", "2024-01-02T11:00:00Z", "Parser", "origin"),
			// A branched copy renamed since: told apart by its name.
			legacy("renamed", "2024-01-02T10:00:00Z", "Parser, take two", "/work/origin.jsonl"),
			legacy("origin", "2024-01-02T09:00:00Z", "Parser"),
		];
		const view = foldSessionFamilies(sessions, new Set(), () => false);
		expect(view.rows.map(session => session.id)).toEqual(["rewound", "renamed"]);
		expect(view.folded.get("/work/rewound.jsonl")).toBe(2);
	});

	it("shows the current session for its family instead of the newest", () => {
		const selector = mountSessionSelector({ sessions: ALL, currentSessionPath: edited.path });
		try {
			expect(rows(selector).map(row => row.id)).toEqual(["fresh", "edited", "kept"]);
			expect(selector.enter()?.id).toBe("edited");
		} finally {
			selector.term.dispose();
		}
	});

	it("keeps a pinned member on its own row and lists every member while searching", () => {
		const selector = mountSessionSelector({ sessions: ALL, pinnedIds: new Set(["base"]) });
		try {
			expect(rows(selector).map(row => row.id)).toEqual(["base", "fresh", "second", "kept"]);
			selector.press(..."first".split(""));
			expect(rows(selector).map(row => row.id)).toContain("first");
		} finally {
			selector.term.dispose();
		}
	});
});
