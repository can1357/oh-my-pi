import { afterAll, describe, expect, it } from "bun:test";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { SessionManager } from "../../../src/session/session-manager";
import { mountTreeSelector, treeListRows } from "../../helpers/tree-selector";
import { assistantMessage, messageChain, messageNode, treeNode } from "../../helpers/ucodingagen12";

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

describe("/tree Branches tab", () => {
	it("lists where the conversation parts and where each branch ends, named by the prompt it went on with", () => {
		const { root, runThem } = branched();
		const rows = treeListRows(
			{ roots: [root], currentLeafId: runThem.entry.id, initialFilterMode: "branches" },
			{ columns: 120, rows: 40 },
		);
		const at = (text: string): number => rows.findIndex(row => row.includes(text));
		// Top to bottom: each split above its branches, the current branch first. A regression lists every entry,
		// or names the branches by the conversation's first prompt.
		const order = ["after “refactor”", "after “add tests”", "run them", "property tests", "table-driven"].map(at);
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

	it("shows one flat conversation when composer predictions journal usage off the active path", () => {
		const manager = SessionManager.inMemory();
		for (let turn = 1; turn <= 4; turn++) {
			const parentId = manager.appendMessage({ role: "user", content: "hi", timestamp: turn });
			const reply = assistantMessage([{ type: "text", text: `hello ${turn}` }]);
			const replyId = manager.appendMessage(reply);
			const { api, provider, model, usage } = reply;
			manager.appendModelUsage(
				{ purpose: "composer-prediction", api, provider, model, usage, stopReason: "stop" },
				{ sessionId: manager.getSessionId(), parentId: turn < 4 ? parentId : replyId },
			);
		}
		const term = mountTreeSelector({ roots: manager.getTree(), currentLeafId: manager.getLeafId() });
		try {
			const defaultScreen = term.screen();
			const columns = new Set(
				defaultScreen.flatMap(row => {
					const match = /(?:user: hi|assistant: hello)/.exec(row);
					return match ? [match.index] : [];
				}),
			);
			term.press("alt+b");
			const branchScreen = term.screen();
			expect({
				entryColumns: columns.size,
				forks: defaultScreen.filter(row => /[├└]─.*(?:user: hi|assistant: hello)/.test(row)),
				branchRows: branchScreen.filter(row => /hello 4|after “hi”|nothing new yet/.test(row)),
			}).toEqual({
				entryColumns: 1,
				forks: [],
				branchRows: [expect.stringContaining("hello 4")],
			});
			term.press("alt+a");
			expect(term.screen().join("\n")).toContain("[model usage: composer-prediction");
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
			// The picker opens on the current branch's end; the last row is `table-driven`, the first the top split.
			term.press("end");
			term.press("enter");
			term.press("home");
			term.press("enter");
			expect(picked).toEqual([table.entry.id, fork.entry.id]);
		} finally {
			term.dispose();
		}
	});

	it("keeps a failed reply and both ask answers as selectable ends of the same turn", () => {
		const root = messageNode("user", "pick an approach");
		const failed = treeNode(
			{ type: "message", message: assistantMessage([], { stopReason: "error", errorMessage: "Timed out" }) },
			root,
		);
		const call = treeNode(
			{
				type: "message",
				message: assistantMessage([{ type: "toolCall", id: "ask", name: "ask", arguments: {} }], {
					stopReason: "toolUse",
				}),
			},
			root,
		);
		const answer = (text: string) =>
			treeNode(
				{
					type: "message",
					message: {
						role: "toolResult",
						toolCallId: "ask",
						toolName: "ask",
						content: [{ type: "text", text }],
						isError: false,
						timestamp: 1,
					},
				},
				call,
			);
		const original = answer("table-driven");
		const current = answer("property tests");
		const picked: string[] = [];
		const term = mountTreeSelector({
			roots: [root],
			currentLeafId: current.entry.id,
			initialFilterMode: "branches",
			onSelect: id => picked.push(id),
		});
		try {
			term.press("enter");
			term.press("down");
			term.press("enter");
			term.press("end");
			term.press("enter");
			expect(picked).toEqual([current.entry.id, original.entry.id, failed.entry.id]);
		} finally {
			term.dispose();
		}
	});

	it("Alt+B swaps the entry list for the graph and back, the selection following into its branch", () => {
		const { root, runThem, table } = branched();
		const tablePrompt = root.children[0]!.children.at(-1)!;
		treeNode({ type: "model_usage", purpose: "composer-prediction" }, tablePrompt);
		tablePrompt.children.reverse();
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
			// The last entry listed is `table-driven`'s prompt; in the graph its branch's end takes the selection.
			term.press("end");
			term.press("up");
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
