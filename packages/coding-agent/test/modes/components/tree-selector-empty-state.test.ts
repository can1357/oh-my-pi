import { afterAll, describe, expect, it } from "bun:test";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { mountTreeSelector, renderTreeSelector } from "../../helpers/tree-selector";
import { messageNode, treeNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

describe("tree-selector empty-state messaging", () => {
	it("explains that the filter — not missing data — is hiding entries on a fresh session", () => {
		// What `sdk.ts` writes on session start: bookkeeping entries the default filter hides.
		const root = treeNode({ type: "model_change", model: "anthropic/claude-sonnet-4-20250514" });
		const leaf = treeNode({ type: "thinking_level_change", thinkingLevel: "medium" }, root);
		const text = renderTreeSelector({ roots: [root], currentLeafId: leaf.entry.id }, { rows: 60 });
		// The hint and recovery key, and the real total rather than 0/0.
		expect(text).toContain("hidden by the current filter");
		expect(text).toContain("[default]");
		expect(text).toContain("(0/2)");
	});

	it("explains a zero-result search as a search problem, not a filter problem", () => {
		const root = messageNode("user", "hello there");
		const term = mountTreeSelector({ roots: [root], currentLeafId: root.entry.id }, { rows: 60 });
		term.type("z");
		const text = term.screen().join("\n");
		term.dispose();
		expect(text).toContain('No entries match search "z"');
		expect(text).not.toContain("hidden by the current filter");
	});

	it("falls back to the bare 'No entries found' line when the tree is genuinely empty", () => {
		const text = renderTreeSelector({ roots: [], currentLeafId: null }, { rows: 60 });
		expect(text).toContain("No entries found");
		expect(text).toContain("(0/0)");
		expect(text).not.toContain("hidden by the current filter");
	});
});
