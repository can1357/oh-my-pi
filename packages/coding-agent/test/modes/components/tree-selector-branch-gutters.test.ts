import { afterAll, describe, expect, it } from "bun:test";
import type { SessionTreeNode } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { treeListRows } from "../../helpers/tree-selector";
import { messageChain, messageNode, rowWith, treeNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

const rows = (roots: SessionTreeNode[], leaf: SessionTreeNode) =>
	treeListRows({ roots, currentLeafId: leaf.entry.id }, { columns: 120, rows: 60 });

/** `original → resp` forking into two user heads; the second is the active branch (renders last, after the side branch closes). */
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

	// A fork inside a side branch follows the same rule: its larger branch (the newer of equals) goes on at the side
	// head's depth, the other closes under it first, and no `│` floats below the side branch's own `└─`.
	it("lays a fork inside a side branch out as the main line is laid out", () => {
		const { root, branch1, leaf } = forked();
		const d = messageNode("user", "grandchild d", branch1);
		const c = messageNode("user", "grandchild c", branch1);
		messageNode("assistant", "c continuation", c);
		messageNode("assistant", "d continuation", d);
		const rendered = rows([root], leaf);

		const headRow = rowWith(rendered, "user: branch1 head");
		const head = headRow.indexOf("user: branch1 head");
		const dRow = rowWith(rendered, "user: grandchild d");
		expect(dRow).toMatch(/└─ user: grandchild d/);
		expect(dRow.search(/└─/)).toBe(head);
		expect(rowWith(rendered, "assistant: d continuation").indexOf("assistant: d continuation")).toBe(
			dRow.indexOf("user: grandchild d"),
		);
		for (const needle of ["user: grandchild c", "assistant: c continuation"]) {
			const row = rowWith(rendered, needle);
			expect(row).not.toMatch(/[│├└]/);
			expect(row.indexOf(needle)).toBe(head);
		}
		// The side branch closes before the line it left goes on.
		expect(rendered.indexOf(dRow)).toBeLessThan(rendered.indexOf(rowWith(rendered, "user: grandchild c")));
		expect(rendered.indexOf(headRow)).toBeLessThan(rendered.indexOf(rowWith(rendered, "user: branch2 head")));
	});

	// A side branch whose linear chain branches again keeps every row at its logical depth.
	it("aligns chain rows with their branch heads and closes each side branch before its line goes on", () => {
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

		expect(rowWith(rendered, "user: plain review head")).toMatch(/├─ \S/);
		const headRow = rowWith(rendered, "user: second review head");
		expect(headRow).toMatch(/└─ \S/);
		const head = headRow.indexOf("user: second review head");
		const otherRow = rowWith(rendered, "user: other thread");
		expect(otherRow).toMatch(/└─ \S/);
		expect(otherRow.search(/└─/)).toBe(head);
		for (const needle of [
			"assistant: fix-asst",
			"user: fix it all",
			"assistant: rev-asst",
			"user: review the fixes",
			"user: all findings done",
			"user: still have findings",
		]) {
			const row = rowWith(rendered, needle);
			expect(row).not.toMatch(/[│├└]/);
			expect(row.indexOf(needle)).toBe(head);
		}
		// The current branch goes on at the top fork's depth, after both side branches.
		const leafRow = rowWith(rendered, "user: active leaf");
		expect(rendered.indexOf(leafRow)).toBe(rendered.length - 1);
		expect(leafRow.indexOf("user: active leaf")).toBe(
			rowWith(rendered, "assistant: resp").indexOf("assistant: resp"),
		);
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

// A fork whose other branches hold only hidden bookkeeping entries reads as a linear chain in the
// filtered view: no connector, no extra indent.
it("does not indent past a fork whose other branches the filter hides entirely", () => {
	const root = messageNode("user", "original");
	const fork = messageNode("user", "hi again", messageNode("assistant", "resp", root));
	treeNode({ type: "custom", customType: "marker" }, fork);
	const rendered = rows([root], messageChain(fork, ["assistant", "still here"], ["user", "more"]));

	const column = rowWith(rendered, "user: original").indexOf("user: original");
	for (const needle of ["user: hi again", "assistant: still here", "user: more"]) {
		const row = rowWith(rendered, needle);
		expect(row).not.toMatch(/[│├└]/);
		expect(row.indexOf(needle)).toBe(column);
	}
});

// The current branch's head is a bookkeeping entry the default view drops: the side branch still closes under the
// fork, and the rows under the hidden head go on at the fork's depth.
it("closes the side branch before the line under a hidden head goes on", () => {
	const root = messageNode("user", "original");
	const fork = messageNode("assistant", "resp", root);
	messageNode("user", "other branch", fork);
	const hiddenHead = treeNode({ type: "custom", customType: "marker" }, fork);
	const rendered = rows(
		[root],
		messageChain(hiddenHead, ["user", "under the hidden head"], ["assistant", "its reply"]),
	);

	expect(rendered.some(line => line.includes("[custom: marker]"))).toBe(false);
	const otherRow = rowWith(rendered, "user: other branch");
	expect(otherRow).toMatch(/└─\s+user: other branch/);
	const column = rowWith(rendered, "assistant: resp").indexOf("assistant: resp");
	for (const needle of ["user: under the hidden head", "assistant: its reply"]) {
		const row = rowWith(rendered, needle);
		expect(rendered.indexOf(row)).toBeGreaterThan(rendered.indexOf(otherRow));
		expect(row).not.toMatch(/[│├└]/);
		expect(row.indexOf(needle)).toBe(column);
	}
});
