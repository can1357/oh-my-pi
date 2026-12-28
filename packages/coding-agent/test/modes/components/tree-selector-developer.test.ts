import { afterAll, expect, it } from "bun:test";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { renderTreeSelector } from "../../helpers/tree-selector";
import { messageNode, treeNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

it("renders developer messages with their content, not just [developer]", () => {
	const root = messageNode("user", "/plan");
	const text = "## Plan\n\n1. Fix the tree selector\n2. Update the HTML export";
	treeNode({ type: "message", message: { role: "developer", content: [{ type: "text", text }], timestamp: 2 } }, root);
	const rendered = renderTreeSelector({ roots: [root], currentLeafId: root.entry.id }, { columns: 120, rows: 60 });
	expect(rendered).toContain("developer:");
	expect(rendered).toContain("Fix the tree selector");
	expect(rendered).toContain("Update the HTML export");
	expect(rendered).not.toMatch(/^\s*\[developer\]\s*$/m);
});
