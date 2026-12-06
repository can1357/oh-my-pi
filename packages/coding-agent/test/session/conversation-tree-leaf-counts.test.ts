import { expect, it } from "bun:test";
import { EVAL_STATE_CONTEXT_TYPE } from "../../src/eval/state";
import { sessionLeafCounts } from "../../src/session/conversation-tree";
import { messageChain, messageNode, treeNode } from "../helpers/ucodingagen12";

it("counts the current leaf moved back onto an entry with descendants as a branch end of its own", () => {
	const root = messageNode("user", "refactor");
	const fork = messageNode("assistant", "ok", root);
	messageChain(fork, ["user", "add tests"], ["assistant", "added tests"]);
	messageChain(fork, ["user", "table-driven"], ["assistant", "rewrote as a table"]);
	// Two abandoned branches and the current point on the fork itself: `/rewind` fork heads count three.
	const counts = sessionLeafCounts([root], fork.entry.id);
	expect(counts.get(root.entry.id)).toBe(3);
	expect(sessionLeafCounts([root], null).get(root.entry.id)).toBe(2);
});

it("keeps a reset branch but does not count compaction or eval snapshots as separate ends", () => {
	const root = messageNode("user", "refactor");
	const reply = messageNode("assistant", "ok", root);
	const continued = messageNode("user", "continue", reply);
	const reset = treeNode({ type: "reset_boundary" }, reply);
	treeNode({ type: "compaction" }, reply);
	treeNode({ type: "custom_message", customType: EVAL_STATE_CONTEXT_TYPE }, reply);
	treeNode({ type: "message", message: { role: "custom", customType: EVAL_STATE_CONTEXT_TYPE } }, reply);

	const counts = sessionLeafCounts([root], continued.entry.id);
	expect(counts.get(root.entry.id)).toBe(2);
	expect(counts.get(reset.entry.id)).toBe(1);
});
