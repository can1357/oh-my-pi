import { afterAll, describe, expect, it } from "bun:test";
import type { SessionForkTrigger } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionSelectorEntry } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-selector";
import { foldSessionFamilies } from "@oh-my-pi/pi-coding-agent/modes/view-model/overlays/session-families";
import type { ConversationNode } from "@oh-my-pi/pi-coding-agent/session/conversation-tree";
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

	it("unfolds the selected family under its heading as a lane graph of its sessions until its tree is read", () => {
		const selector = mountSessionSelector({ sessions: ALL });
		try {
			selector.press("down", "alt+e");
			const lines = selector.screen().split("\n");
			// The family's row stays as its heading; the sessions sit indented under it.
			const heading = lines.findIndex(line => line.includes("4 branches · latest"));
			expect(lines[heading - 1]).toContain("base title");
			const tree = rows(selector)
				.filter(row => row.id !== "fresh" && row.id !== "kept")
				.slice(1);
			expect(tree.map(row => row.id)).toEqual(["base", "second", "first", "edited"]);
			// The graph between the cursor's column plus the tree's indent and the title.
			const graph = (id: string): string => {
				const line = tree.find(row => row.id === id)!.line;
				return line.slice(line.indexOf("│") + 6, line.indexOf(`${id} title`));
			};
			// `base` forks twice: `first` continues its lane, `second` opens one to the right and closes it right
			// under `base`, before `first` and `edited` (a fork of `first`) go on down the first lane.
			expect(graph("base")).toBe("•─╮ ");
			expect(graph("second")).toBe("│ • ");
			expect(graph("first")).toBe("• ");
			expect(graph("edited")).toBe("• ");
			for (const id of ["base", "first", "edited", "second"])
				expect(lines.join("\n")).toContain(`${id} ask → ${id} answer`);

			// Folding from another member lands on the family's row.
			selector.press("down", "alt+e");
			expect(rows(selector).map(row => row.id)).toEqual(["fresh", "second", "kept"]);
			expect(selector.enter()?.id).toBe("second");
		} finally {
			selector.term.dispose();
		}
	});

	it("draws an unfolded family as its conversation tree: splits as context, each leaf a session to resume", async () => {
		// `base` went on past the split; `second` asked the same next prompt again, so both go by their reply.
		const tree: ConversationNode = {
			kind: "split",
			prompt: "base ask",
			children: [
				{ kind: "leaf", keys: [base.path], first: "keep going", reply: "base answer", midTurn: false },
				{
					kind: "split",
					prompt: "first ask",
					from: "first branch",
					children: [
						{
							kind: "leaf",
							keys: [first.path],
							lastPrompt: "first ask",
							reply: "first answer",
							midTurn: false,
						},
						{ kind: "leaf", keys: [edited.path], first: "edited ask", reply: "edited answer", midTurn: true },
					],
				},
				{ kind: "leaf", keys: [second.path], first: "keep going", reply: "second answer", midTurn: false },
			],
		};
		let loaded: Promise<ConversationNode | undefined> | undefined;
		const loadFamilyTree = (paths: readonly string[]) => {
			// The family's sessions, root first.
			expect(paths[0]).toBe(base.path);
			loaded = Promise.resolve(tree);
			return loaded;
		};
		const selector = mountSessionSelector({ sessions: ALL, loadFamilyTree });
		try {
			selector.press("down", "alt+e");
			// The picker's own handler on this promise ran first: it subscribed before the test awaits it.
			await loaded;
			const lines = selector.screen().split("\n");
			const at = (text: string): number => lines.findIndex(line => line.includes(text));
			// Top to bottom: heading, each split above the branches leaving it, side branches before the line they
			// left goes on, each leaf named by its branch.
			const order = [
				"base title",
				"4 branches · latest",
				"after “base ask”",
				"after “first ask”",
				"branched with “first branch”",
				"edited ask",
				"nothing new yet",
				"→ second answer",
				"→ base answer",
			];
			const found = order.map(at);
			expect(found.every(index => index >= 0)).toBe(true);
			expect([...found].sort((a, b) => a - b)).toEqual(found);
			// A leaf's detail says where it ended; one that left inside a turn says so.
			expect(lines[at("edited ask") + 1]).toContain("from mid-turn");
			expect(lines[at("nothing new yet") + 1]).toContain("→ first answer");
			// Only leaves take the cursor: from `second`, ↑ lands on `first`'s leaf.
			selector.press("up");
			expect(selector.enter()?.id).toBe("first");
		} finally {
			selector.term.dispose();
		}
	});

	/** A leaf of a hand-built family tree. */
	const leafOf = (
		session: SessionSelectorEntry,
		first: string,
		more: SessionSelectorEntry[] = [],
	): ConversationNode => ({
		kind: "leaf",
		keys: [session.path, ...more.map(other => other.path)],
		first,
		reply: `${first} reply`,
		midTurn: false,
	});

	it("keeps the selected leaf's own line in sight when its splits outgrow the list", async () => {
		// The root's branch leads out of seven splits, one per turn: more lines than a short terminal lists.
		let deep: ConversationNode = leafOf(base, "deep end");
		for (let turn = 6; turn >= 1; turn--) deep = { kind: "split", prompt: `turn ${turn}`, children: [deep] };
		const tree: ConversationNode = {
			kind: "split",
			prompt: "turn 0",
			children: [deep, leafOf(first, "first leaf"), leafOf(second, "second leaf"), leafOf(edited, "edited leaf")],
		};
		const loaded = Promise.resolve(tree);
		const selector = mountSessionSelector({ sessions: ALL, loadFamilyTree: () => loaded }, { rows: 11 });
		try {
			selector.press("down", "alt+e");
			await loaded;
			selector.press("down", "down");
			const cursor = selector
				.screen()
				.split("\n")
				.find(line => line.includes("deep end"));
			// A regression draws the heading and splits and cuts the session's own line, cursor and all.
			expect(cursor).toContain("❯");
		} finally {
			selector.term.dispose();
		}
	});

	it("draws a family wider than half the row as the lanes around the selected session, the rest behind `…`", () => {
		const minute = (at: number): string => new Date(Date.UTC(2024, 0, 1, 10, at)).toISOString();
		const root = session("root", minute(0), minute(0));
		// Forty rewinds of the root: each but the newest takes a lane of its own beside the root's.
		const forks = Array.from({ length: 40 }, (_, at) =>
			session(`r${at}`, minute(at + 1), minute(at + 1), { parent: "root", trigger: "rewind" }),
		);
		const selector = mountSessionSelector(
			{ sessions: [...forks].reverse().concat(root) },
			{ columns: 100, rows: 30 },
		);
		try {
			selector.press("alt+e", "up");
			const line = selector
				.screen()
				.split("\n")
				.find(row => row.includes("❯"))!;
			// A regression draws all 40 lanes, squeezing the selected session's title out of its row.
			expect(line).toContain("r38 title");
			expect(line.indexOf("…")).toBeGreaterThan(-1);
			expect(line.indexOf("…")).toBeLessThan(line.indexOf("•"));
		} finally {
			selector.term.dispose();
		}
	});

	it("folds a family with a pinned member back onto the row it stood on, not the pinned one", () => {
		const selector = mountSessionSelector({ sessions: ALL, pinnedIds: new Set([first.id]) });
		try {
			// Pinned `first` lists on top; the family's row (newest unpinned: `second`) stays in place.
			selector.press("down", "down", "alt+e", "alt+e");
			expect(selector.enter()?.id).toBe("second");
		} finally {
			selector.term.dispose();
		}
	});

	it("keeps the tree of a family's newest members when an older read lands last", async () => {
		const complete = Promise.withResolvers<readonly SessionSelectorEntry[]>();
		const reads: PromiseWithResolvers<ConversationNode | undefined>[] = [];
		const selector = mountSessionSelector({
			sessions: ALL.filter(session => session !== second),
			completeSessions: complete.promise,
			loadFamilyTree: () => {
				reads.push(Promise.withResolvers());
				return reads.at(-1)!.promise;
			},
		});
		try {
			selector.press("down", "alt+e");
			// The full listing adds `second` while the first read is in flight: the family is read again.
			complete.resolve(ALL);
			await complete.promise;
			selector.screen();
			expect(reads).toHaveLength(2);
			const full: ConversationNode = {
				kind: "split",
				prompt: "base ask",
				children: [
					leafOf(base, "base leaf"),
					leafOf(first, "first leaf"),
					leafOf(second, "second leaf"),
					leafOf(edited, "edited leaf"),
				],
			};
			reads[1]!.resolve(full);
			await reads[1]!.promise;
			const stale: ConversationNode = {
				...full,
				children: (full.children as ConversationNode[]).filter((_, i) => i !== 2),
			};
			reads[0]!.resolve(stale);
			await reads[0]!.promise;
			// A regression keeps the stale tree, which misses `second`, and falls back to the session tree.
			expect(selector.screen()).toContain("second leaf");
		} finally {
			selector.term.dispose();
		}
	});

	it("shows the current session for its copies on their shared leaf", async () => {
		// `first` (the current session) and the newer `second` hold the same conversation.
		const tree: ConversationNode = {
			kind: "split",
			prompt: "base ask",
			children: [leafOf(base, "base leaf"), leafOf(second, "shared leaf", [first]), leafOf(edited, "edited leaf")],
		};
		const loaded = Promise.resolve(tree);
		const selector = mountSessionSelector({
			sessions: ALL,
			currentSessionPath: first.path,
			loadFamilyTree: () => loaded,
		});
		try {
			// The picker opens on the current session, which stands for the family.
			selector.press("alt+e");
			await loaded;
			const shared = selector
				.screen()
				.split("\n")
				.find(line => line.includes("shared leaf"));
			// A regression shows the newest copy, so the current session drops out of the list.
			expect(shared).toContain("current");
		} finally {
			selector.term.dispose();
		}
	});

	it("keeps a pinned copy as a row of its own on its shared leaf", async () => {
		const tree: ConversationNode = {
			kind: "split",
			prompt: "base ask",
			children: [leafOf(base, "base leaf"), leafOf(second, "shared leaf", [first]), leafOf(edited, "edited leaf")],
		};
		const loaded = Promise.resolve(tree);
		const selector = mountSessionSelector({
			sessions: ALL,
			pinnedIds: new Set([first.id]),
			loadFamilyTree: () => loaded,
		});
		try {
			// Pinned `first` lists on top; the family's row is the one below `fresh`.
			selector.press("down", "down", "alt+e");
			await loaded;
			const shared = selector
				.screen()
				.split("\n")
				.filter(line => line.includes("shared leaf") && !line.includes("shared leaf reply"));
			// A regression folds the pinned copy into the leaf's row, so it can be neither picked nor unpinned.
			expect(shared).toHaveLength(2);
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
