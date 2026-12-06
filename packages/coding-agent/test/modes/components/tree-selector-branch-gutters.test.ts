import { afterAll, describe, expect, it } from "bun:test";
import type { SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { treeListRows } from "../../helpers/tree-selector";
import { messageChain, messageNode, rowWith, treeNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const rows = (roots: SessionTreeNode[], leaf: SessionTreeNode) =>
	treeListRows({ roots, currentLeafId: leaf.entry.id }, { columns: 120, rows: 60 });

/** `original → resp` forking into two user heads; the second is the active branch (renders first). */
function forked() {
	const root = messageNode("user", "original");
	const fork = messageNode("assistant", "resp", root);
	const branch1 = messageNode("user", "branch1 head", fork);
	const branch2 = messageNode("user", "branch2 head", fork);
	return { root, branch1, leaf: messageNode("user", "fix it all", branch2) };
}

describe("linear branch continuations stay compact", () => {
	// Linear continuations align with their branch head: indenting them another level
	// disconnects the vertical anchor and makes heavily branched conversations drift right.
	it("aligns descendants of a last sibling with the branch head", () => {
		const { root, branch1, leaf } = forked();
		messageChain(branch1, ["assistant", "chain-asst-1"], ["user", "chain-user-2"]);
		const rendered = rows([root], leaf);

		const branch1Row = rowWith(rendered, "user: branch1 head");
		expect(branch1Row).toMatch(/└─\s+user: branch1 head/);
		const head = branch1Row.indexOf("user: branch1 head");
		for (const needle of ["assistant: chain-asst-1", "user: chain-user-2"]) {
			const row = rowWith(rendered, needle);
			expect(row).not.toContain("│");
			expect(row.indexOf(needle)).toBe(head);
		}
	});

	// Branched grandchildren keep the standard convention so a `│` never floats below an unrelated `└─`.
	it("does not extend the gutter through branched descendants of a last-sibling parent", () => {
		const { root, branch1, leaf } = forked();
		const c = messageNode("user", "grandchild c", branch1);
		const d = messageNode("user", "grandchild d", branch1);
		messageNode("assistant", "c continuation", c);
		messageNode("assistant", "d continuation", d);
		const rendered = rows([root], leaf);

		const branch1Column = rowWith(rendered, "user: branch1 head").search(/└─/);
		for (const needle of ["grandchild c", "grandchild d"]) {
			const row = rowWith(rendered, needle);
			expect(row[branch1Column]).toBe(" ");
			expect(row).toMatch(/[├└]─/);
		}
		// The non-last branch keeps its sibling gutter; the terminal branch needs no synthetic anchor.
		for (const [name, gutter] of [
			["c", true],
			["d", false],
		] as const) {
			const row = rowWith(rendered, `${name} continuation`);
			expect(row.includes("│")).toBe(gutter);
			expect(row.indexOf(`assistant: ${name} continuation`)).toBe(
				rowWith(rendered, `grandchild ${name}`).indexOf(`user: grandchild ${name}`),
			);
		}
	});

	// A terminal branch whose linear chain branches again keeps every row at its logical depth.
	it("aligns chain rows with their branch heads and terminates last-sibling gutters", () => {
		const root = messageNode("user", "proceed with implementation");
		const asst = messageNode("assistant", "resp", root);
		const b1 = messageNode("user", "first review head", asst);
		messageNode("user", "plain review head", asst);
		const b3 = messageNode("user", "second review head", asst);
		const leaf = messageChain(b1, ["assistant", "b1 reply"], ["user", "active leaf"]);
		const revAsst = messageChain(b3, ["assistant", "fix-asst"], ["user", "fix it all"], ["assistant", "rev-asst"]);
		const t1 = messageNode("user", "review the fixes", revAsst);
		messageNode("user", "other thread", revAsst);
		messageChain(t1, ["user", "all findings done"], ["user", "still have findings"]);
		const rendered = rows([root], leaf);

		const headRow = rowWith(rendered, "user: second review head");
		expect(headRow).toMatch(/└─ \S/);
		const head = headRow.indexOf("user: second review head");
		for (const needle of ["assistant: fix-asst", "user: fix it all", "assistant: rev-asst"]) {
			const row = rowWith(rendered, needle);
			expect(row).not.toContain("│");
			expect(row.indexOf(needle)).toBe(head);
		}
		// The deeper branch point advances one level from the compact chain.
		const reviewRow = rowWith(rendered, "user: review the fixes");
		expect(reviewRow).toMatch(/├─ \S/);
		expect(reviewRow.search(/├─/)).toBe(head);
		const otherRow = rowWith(rendered, "user: other thread");
		expect(otherRow).toMatch(/└─ \S/);
		expect(otherRow.search(/└─/)).toBe(head);
		// Continuations of the non-last grandchild align with it while its sibling gutter stays visible.
		for (const needle of ["user: all findings done", "user: still have findings"]) {
			const row = rowWith(rendered, needle);
			expect(row[head]).toBe("│");
			expect(row.indexOf(needle)).toBe(reviewRow.indexOf("user: review the fixes"));
		}
	});
});

// Multiple roots (e.g. orphaned parent chains after `resetLeaf`) render as children of a virtual
// branching root: the roots share column 0 and their own descendants nest one level in.
it("indents linear descendants of a root past the shared column-0 roots", () => {
	const root1 = messageNode("user", "root one head");
	messageChain(root1, ["assistant", "root one reply"], ["user", "root one follow"]);
	const root2 = messageNode("user", "root two head");
	const rendered = rows([root1, root2], messageNode("assistant", "root two reply", root2));

	const rootColumn = rowWith(rendered, "user: root one head").indexOf("user: root one head");
	expect(rowWith(rendered, "user: root two head").search(/\S/)).toBe(rootColumn);
	for (const needle of ["assistant: root one reply", "user: root one follow"]) {
		expect(rowWith(rendered, needle).indexOf(needle)).toBeGreaterThan(rootColumn);
	}
});

// The guide belongs to the fork, not to the head's row: a hidden head (a bookkeeping entry the
// default view drops) still has siblings below it, and the rows under it must say so.
it("keeps the fork's guide on the rows under a branch head the filter hides", () => {
	const root = messageNode("user", "original");
	const fork = messageNode("assistant", "resp", root);
	messageNode("user", "other branch", fork);
	const hiddenHead = treeNode({ type: "custom", customType: "marker" }, fork);
	// The leaf sits under the hidden head: that branch renders first, `other` is the last sibling.
	const rendered = rows(
		[root],
		messageChain(hiddenHead, ["user", "under the hidden head"], ["assistant", "its reply"]),
	);

	expect(rendered.some(line => line.includes("[custom: marker]"))).toBe(false);
	const otherRow = rowWith(rendered, "user: other branch");
	expect(otherRow).toMatch(/└─\s+user: other branch/);
	const corner = otherRow.indexOf("└");
	for (const needle of ["user: under the hidden head", "assistant: its reply"]) {
		expect(rowWith(rendered, needle)[corner]).toBe("│");
	}
});

// Composer predictions journal their usage under the prompt they predicted from, beside the reply: a linear
// conversation must stay one column, in Default (which hides the usage) and in All (which shows it in line).
it("keeps a linear conversation in one column past usage records journaled beside its replies", () => {
	let tail: SessionTreeNode | undefined;
	let root: SessionTreeNode | undefined;
	for (let turn = 1; turn <= 4; turn++) {
		const prompt = messageNode("user", `hi ${turn}`, tail);
		root ??= prompt;
		tail = messageNode("assistant", `hello ${turn}`, prompt);
		treeNode({ type: "model_usage", purpose: "composer-prediction" }, prompt);
	}
	for (const initialFilterMode of ["default", "all"] as const) {
		const rendered = treeListRows(
			{ roots: [root!], currentLeafId: tail!.entry.id, initialFilterMode },
			{ columns: 120, rows: 60 },
		);
		expect(rendered.some(line => /[├└│]/.test(line))).toBe(false);
		const messages = rendered.filter(line => /(user: hi|assistant: hello) \d/.test(line));
		expect(messages).toHaveLength(8);
		const column = messages[0]!.indexOf("•");
		expect(messages.every(line => line.indexOf("•") === column)).toBe(true);
		const usage = rendered.filter(line => line.includes("[model usage"));
		expect(usage).toHaveLength(initialFilterMode === "all" ? 4 : 0);
		expect(usage.every(line => line.indexOf("[model usage") === column)).toBe(true);
	}
});

// A usage record beside a real fork is no third branch: the last real branch closes the fork.
it("forks only on branches that carry the conversation on", () => {
	const { root, leaf } = forked();
	treeNode({ type: "model_usage", purpose: "composer-prediction" }, root.children[0]);
	const rendered = rows([root], leaf);

	expect(rowWith(rendered, "user: branch2 head")).toMatch(/├─\s+(• )?user: branch2 head/);
	expect(rowWith(rendered, "user: branch1 head")).toMatch(/└─\s+user: branch1 head/);
});
