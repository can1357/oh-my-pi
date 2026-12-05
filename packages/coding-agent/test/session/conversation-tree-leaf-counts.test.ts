import { expect, it } from "bun:test";
import { indexSessionConversation, sessionLeafCounts } from "../../src/session/conversation-tree";
import { messageChain, messageNode, treeNode } from "../helpers/ucodingagen12";

it("counts the current leaf moved back onto an entry with descendants as a branch end of its own", () => {
	const root = messageNode("user", "refactor");
	const fork = messageNode("assistant", "ok", root);
	messageChain(fork, ["user", "add tests"], ["assistant", "added tests"]);
	messageChain(fork, ["user", "table-driven"], ["assistant", "rewrote as a table"]);
	treeNode({ type: "model_usage", purpose: "composer-prediction" }, fork);
	// Two abandoned branches and the current point on the fork itself: `/rewind` fork heads count three.
	const counts = sessionLeafCounts(indexSessionConversation([root], fork.entry.id));
	expect(counts.get(root.entry.id)).toBe(3);
	expect(sessionLeafCounts(indexSessionConversation([root], null)).get(root.entry.id)).toBe(2);
});
