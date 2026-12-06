import { expect, it } from "bun:test";
import { sessionLeafCounts } from "../src/session/conversation-tree";
import { SessionManager } from "../src/session/session-manager";
import { treeListRows } from "./helpers/tree-selector";
import { assistantMessage } from "./helpers/ucodingagen12";

function labelledTail() {
	const manager = SessionManager.inMemory();
	const promptId = manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
	const replyId = manager.appendMessage({ ...assistantMessage([{ type: "text", text: "ok" }]), timestamp: 2 });
	manager.appendLabelChange(replyId, "keep");
	manager.branch(replyId);
	manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
	manager.appendMessage({ ...assistantMessage([{ type: "text", text: "answer" }]), timestamp: 4 });
	return { manager, promptId };
}

it("does not list a Branches row for a label-only tail", () => {
	const { manager } = labelledTail();
	const roots = manager.getTree();
	const currentLeafId = manager.getLeafId();
	const rows = treeListRows({ roots, currentLeafId, initialFilterMode: "branches" }, { columns: 120, rows: 40 });
	expect(rows.some(row => row.includes("nothing new yet"))).toBe(false);
	const allRows = treeListRows({ roots, currentLeafId, initialFilterMode: "all" }, { columns: 120, rows: 40 });
	expect(allRows.some(row => row.includes("[label: keep]"))).toBe(true);
});

it("does not count a label-only tail as a branch end", () => {
	const { manager, promptId } = labelledTail();
	const counts = sessionLeafCounts(manager.getTree(), manager.getLeafId());
	expect(counts.get(promptId)).toBe(1);
});
