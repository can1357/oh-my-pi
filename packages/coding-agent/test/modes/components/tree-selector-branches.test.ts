import { afterAll, describe, expect, it } from "bun:test";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTopics, TOPICS_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-topics";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { mountTreeSelector, treeListRows } from "../../helpers/tree-selector";
import { messageChain, messageNode, treeNode } from "../../helpers/ucodingagen12";
import { assistantMsg, userMsg } from "../../utilities";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/**
 * `refactor → ok` parts two ways: `add tests` (the current branch, which parts again after its reply into
 * `run them` and `property tests`) and `table-driven`.
 */
function branched() {
	const root = messageNode("user", "refactor");
	const fork = messageNode("assistant", "ok", root);
	const tests = messageNode("user", "add tests", fork);
	const answer = messageNode("assistant", "added tests", tests);
	const runThem = messageChain(answer, ["user", "run them"], ["assistant", "all pass"]);
	const property = messageChain(answer, ["user", "property tests"], ["assistant", "added property tests"]);
	const table = messageChain(fork, ["user", "table-driven"], ["assistant", "rewrote as a table"]);
	return { root, fork, answer, runThem, property, table };
}

/** Sends `prompt <n>` for each of `turns`, each with a reply; returns the prompts' entry ids. */
function chat(session: SessionManager, turns: readonly number[]): string[] {
	return turns.map(turn => {
		const id = session.appendMessage(userMsg(`prompt ${turn}`));
		session.appendMessage(assistantMsg(`reply ${turn}`));
		return id;
	});
}

const branchTab = (session: SessionManager) =>
	({ roots: session.getTree(), currentLeafId: session.getLeafId(), initialFilterMode: "branches" }) as const;

/** The Branches rows over `session`. */
const branchRowsOf = (session: SessionManager): string[] =>
	treeListRows(branchTab(session), { columns: 120, rows: 40 });

/** The rows naming a branch's end by its first prompt. */
const endsOf = (rows: readonly string[], ...turns: number[]): boolean[] =>
	turns.map(turn => rows.some(row => !row.includes("after “") && row.includes(`prompt ${turn}`)));

const saveUsage = (session: SessionManager): void =>
	journalCompletion(session, { purpose: "recap" })?.(assistantMsg("a recap"));

describe("/tree Branches tab after a rewind", () => {
	it("adds no branch for the topics saved again when the newest topics entry is left behind", async () => {
		const session = SessionManager.inMemory();
		const topics = new SessionTopics({
			sessionManager: () => session,
			generate: async () => "1-4 Alpha\n5-8 Beta",
			redact: text => text,
		});
		try {
			const ids = chat(session, [1, 2, 3, 4, 5, 6, 7, 8]);
			topics.setWanted(true);
			await topics.update();
			const target = session.getEntry(ids[5]!)!.parentId!;
			session.branch(target);
			const rewound = branchRowsOf(session);
			await topics.update();
			const saved = session.getLeafEntry();
			expect(saved).toMatchObject({ type: "custom", customType: TOPICS_CUSTOM_TYPE, parentId: target });

			// A regression adds a "nothing new yet" end for the current position beside the turns left behind.
			expect(branchRowsOf(session)).toEqual(rewound);
			expect(rewound.some(row => row.includes("nothing new yet"))).toBe(false);

			// A prompt sent from there is a second branch, and rewinding it adds no third.
			const [again] = chat(session, [100]);
			let rows = branchRowsOf(session);
			expect(endsOf(rows, 6, 100)).toEqual([true, true]);
			expect(rows.some(row => row.includes("nothing new yet"))).toBe(false);
			session.branch(session.getEntry(again!)!.parentId!);
			expect(session.getLeafId()).toBe(saved!.id);
			rows = branchRowsOf(session);
			expect(endsOf(rows, 6, 100)).toEqual([true, true]);
			expect(rows.some(row => row.includes("nothing new yet"))).toBe(false);
		} finally {
			topics.dispose();
		}
	});

	it("adds no branch for usage records, keeps real branches and goes to the row picked", () => {
		const session = SessionManager.inMemory();
		chat(session, [1]);
		const fork = session.getLeafId()!;
		chat(session, [2, 3]);
		session.branch(fork);
		chat(session, [4]);
		const second = session.getLeafId()!;
		session.branch(fork);
		const rewound = branchRowsOf(session);
		saveUsage(session);
		saveUsage(session);
		expect(session.getLeafId()).not.toBe(fork);

		const rows = branchRowsOf(session);
		expect(rows).toEqual(rewound);
		expect(endsOf(rows, 2, 4)).toEqual([true, true]);
		expect(rows.some(row => row.includes("nothing new yet"))).toBe(false);

		const pick = (text: string): string | undefined => {
			let picked: string | undefined;
			const term = mountTreeSelector(
				{ ...branchTab(session), onSelect: id => (picked = id) },
				{ columns: 120, rows: 40 },
			);
			try {
				term.press("home");
				for (let at = rows.findIndex(row => row.includes(text)); at > 0; at--) term.press("down");
				term.press("enter");
				return picked;
			} finally {
				term.dispose();
			}
		};
		expect(pick("prompt 4")).toBe(second);
		expect(pick("after “prompt 1”")).toBe(fork);
	});

	it("goes on along the branch sent from the usage record it went back to", () => {
		const session = SessionManager.inMemory();
		chat(session, [1]);
		const fork = session.getLeafId()!;
		saveUsage(session);
		const usage = session.getLeafId()!;
		chat(session, [2]);
		session.branch(fork);
		chat(session, [3]);

		session.branch(usage);
		const rows = branchRowsOf(session);
		const at = (text: string): number => rows.findIndex(row => row.includes(text));
		expect(rows.some(row => row.includes("nothing new yet"))).toBe(false);
		// The current branch comes last, in the leftmost lane. A regression puts the newest branch there.
		expect(at("prompt 3")).toBeGreaterThan(0);
		expect(at("prompt 2")).toBeGreaterThan(at("prompt 3"));

		// A record saved there afterwards has no turns below it and changes nothing.
		saveUsage(session);
		expect(session.getLeafId()).not.toBe(usage);
		expect(branchRowsOf(session)).toEqual(rows);
	});

	it("keeps the end of a branch on the records saved at its tip", () => {
		const session = SessionManager.inMemory();
		chat(session, [1]);
		const fork = session.getLeafId()!;
		chat(session, [2]);
		session.branch(fork);
		chat(session, [3]);
		saveUsage(session);
		const leaf = session.getLeafId()!;
		const picked: string[] = [];
		const term = mountTreeSelector(
			{ ...branchTab(session), onSelect: id => picked.push(id) },
			{ columns: 120, rows: 40 },
		);
		try {
			// The picker opens on the current branch. A regression takes its reply, moving the leaf off the record.
			term.press("enter");
			expect(picked).toEqual([leaf]);
		} finally {
			term.dispose();
		}
	});
});

describe("/tree Branches tab", () => {
	it("lists where the conversation parts and where each branch ends, named by the prompt it went on with", () => {
		const { root, runThem } = branched();
		const rows = treeListRows(
			{ roots: [root], currentLeafId: runThem.entry.id, initialFilterMode: "branches" },
			{ columns: 120, rows: 40 },
		);
		const at = (text: string): number => rows.findIndex(row => row.includes(text));
		// Top to bottom: each split above its branches, side branches before the line they left goes on (the current
		// branch last, in the leftmost lane). A regression lists every entry, or names the branches by the
		// conversation's first prompt.
		const order = ["after “refactor”", "table-driven", "after “add tests”", "property tests", "run them"].map(at);
		expect(order.every(index => index >= 0)).toBe(true);
		expect([...order].sort((a, b) => a - b)).toEqual(order);
		expect(rows.some(row => row.includes("user: refactor"))).toBe(false);
		// A branch's row says where it ended.
		expect(rows[at("table-driven")]).toContain("rewrote as a table");
	});

	it("opens a session that never branched on the entry list, not a one-row graph", () => {
		const root = messageNode("user", "refactor");
		const end = messageChain(root, ["assistant", "ok"], ["user", "add tests"], ["assistant", "added tests"]);
		const rows = treeListRows(
			{ roots: [root], currentLeafId: end.entry.id, initialFilterMode: "branches" },
			{ columns: 120, rows: 40 },
		);
		expect(rows.some(row => row.includes("user: add tests"))).toBe(true);
	});

	it("lists no branch for usage records and extension state journaled off the branch", () => {
		const { root, fork, answer, runThem } = branched();
		// A subagent's usage under a mid-conversation entry, a usage record chained to another, a session exit on the
		// last reply, and extension state as a second root: none is a branch the user can tell apart or wants.
		treeNode({ type: "model_usage", purpose: "task" }, fork);
		treeNode({ type: "model_usage", purpose: "task" }, treeNode({ type: "model_usage", purpose: "title" }, answer));
		treeNode({ type: "custom", customType: "session_exit" }, runThem);
		const spotlight = treeNode({ type: "custom", customType: "spotlight:session" });
		const rows = treeListRows(
			{ roots: [spotlight, root], currentLeafId: runThem.entry.id, initialFilterMode: "branches" },
			{ columns: 120, rows: 40 },
		);
		// A regression adds a "nothing new yet" end per record, a lane each, and drops the root split row.
		expect(rows.some(row => row.includes("nothing new yet"))).toBe(false);
		expect(rows.filter(row => row.includes("•"))).toHaveLength(3);
		expect(rows[0]).toContain("after “refactor”");
	});

	it("ends the current branch on the bookkeeping entry the session sits on, not past it", () => {
		const { root, runThem } = branched();
		// Moved back onto a session exit that has an activation after it.
		const exit = treeNode({ type: "custom", customType: "session_exit" }, runThem);
		treeNode({ type: "custom", customType: "session_activation" }, exit);
		const rows = treeListRows(
			{ roots: [root], currentLeafId: exit.entry.id, initialFilterMode: "branches" },
			{ columns: 120, rows: 40 },
		);
		// A regression ends `run them` on the activation and adds the exit as a "nothing new yet" end beside it.
		expect(rows.some(row => row.includes("nothing new yet"))).toBe(false);
		expect(rows.filter(row => row.includes("•"))).toHaveLength(3);
	});

	it("switches to an inactive branch with the extension state it left behind", () => {
		const { root, runThem, table } = branched();
		const hud = treeNode({ type: "custom", customType: "todo_hud_state" }, table);
		// Usage journaled off the branch records the leaf it stayed on: no state to restore.
		treeNode({ type: "model_usage", purpose: "task", activeLeafId: table.entry.id }, hud);
		const picked: string[] = [];
		const term = mountTreeSelector(
			{
				roots: [root],
				currentLeafId: runThem.entry.id,
				initialFilterMode: "branches",
				onSelect: id => picked.push(id),
			},
			{ columns: 120, rows: 40 },
		);
		try {
			term.press("home");
			term.press("down");
			term.press("enter");
			// A regression lands on `table-driven`'s reply, dropping the HUD state off the active path.
			expect(picked).toEqual([hud.entry.id]);
		} finally {
			term.dispose();
		}
	});

	it("Alt+B from an inactive branch takes its row when a usage record is the entry's first child", () => {
		const root = messageNode("user", "refactor");
		const fork = messageNode("assistant", "ok", root);
		const current = messageChain(fork, ["user", "add tests"], ["assistant", "added tests"]);
		const prompt = messageNode("user", "table-driven", fork);
		treeNode({ type: "model_usage", purpose: "task", activeLeafId: current.entry.id }, prompt);
		const reply = messageNode("assistant", "rewrote as a table", prompt);
		const picked: string[] = [];
		const term = mountTreeSelector(
			{
				roots: [root],
				currentLeafId: current.entry.id,
				initialFilterMode: "no-tools",
				onSelect: id => picked.push(id),
			},
			{ columns: 120, rows: 40 },
		);
		try {
			// The side branch's prompt sits right under the fork, before the current branch goes on.
			term.press("home");
			term.press("down");
			term.press("down");
			term.press("alt+b");
			term.press("enter");
			// A regression loses the row under the usage record and selects another branch.
			expect(picked).toEqual([reply.entry.id]);
		} finally {
			term.dispose();
		}
	});

	it("draws a leaf moved back onto a split as that split's row, opening no lane for it", () => {
		const { root, answer } = branched();
		const rows = treeListRows(
			{ roots: [root], currentLeafId: answer.entry.id, initialFilterMode: "branches" },
			{ columns: 120, rows: 40 },
		);
		// A regression adds a "nothing new yet" end for the current position, and a third lane off the split.
		expect(rows.some(row => row.includes("nothing new yet"))).toBe(false);
		expect(rows.find(row => row.includes("after “add tests”"))).not.toContain("┬");
	});

	it("switches to a branch's end, or to where a split parts", () => {
		const { root, fork, runThem, table } = branched();
		const picked: string[] = [];
		const term = mountTreeSelector(
			{
				roots: [root],
				currentLeafId: runThem.entry.id,
				initialFilterMode: "branches",
				onSelect: id => picked.push(id),
			},
			{ columns: 120, rows: 40 },
		);
		try {
			// The first row is the top split, `table-driven` (the side branch leaving it) right under it.
			term.press("home");
			term.press("down");
			term.press("enter");
			term.press("home");
			term.press("enter");
			expect(picked).toEqual([table.entry.id, fork.entry.id]);
		} finally {
			term.dispose();
		}
	});

	it("draws a graph wider than the sheet as the lanes around the selected row, the rest behind `…`", () => {
		const root = messageNode("user", "start");
		const fork = messageNode("assistant", "ok", root);
		const ends = Array.from({ length: 40 }, (_, at) =>
			messageChain(fork, ["user", `alt ${at}`], ["assistant", `reply ${at}`]),
		);
		const term = mountTreeSelector(
			{ roots: [root], currentLeafId: ends[0]!.entry.id, initialFilterMode: "branches" },
			{ columns: 90, rows: 20 },
		);
		try {
			// Above the current branch's end: the last side branch, in the 40th lane.
			term.press("up");
			const line = term.screen().find(row => row.includes("›"))!;
			// A regression draws all 40 lanes, pushing the row's node and name off the sheet.
			expect(line).toContain("alt 39 · → reply 39");
			expect(line.indexOf("…")).toBeGreaterThan(-1);
			expect(line.indexOf("…")).toBeLessThan(line.indexOf("•"));
		} finally {
			term.dispose();
		}
	});

	it("Alt+B swaps the entry list for the graph and back, the selection following into its branch", () => {
		const { root, runThem, table } = branched();
		const picked: string[] = [];
		const term = mountTreeSelector(
			{
				roots: [root],
				currentLeafId: runThem.entry.id,
				initialFilterMode: "no-tools",
				onSelect: id => picked.push(id),
			},
			{ columns: 120, rows: 40 },
		);
		try {
			// `table-driven`'s prompt sits right under the fork; in the graph its branch's end takes the selection.
			term.press("home");
			term.press("down");
			term.press("down");
			term.press("alt+b");
			term.press("enter");
			// Back out, the list keeps its filter (`no-tools`) and the graph row's entry stays selected.
			term.press("alt+b");
			expect(term.screen().some(row => row.includes("[no-tools]"))).toBe(true);
			term.press("enter");
			expect(picked).toEqual([table.entry.id, table.entry.id]);
		} finally {
			term.dispose();
		}
	});
});
