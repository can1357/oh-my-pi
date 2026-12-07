import { afterAll, expect, it } from "bun:test";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { treeListRows } from "../../helpers/tree-selector";
import { messageNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

it("keeps the selected entry text visible when branching exceeds the viewport width", () => {
	// Every parent has two children, simulating heavy rewind branching.
	const root = messageNode("user", "root");
	let leaf = root;
	for (let i = 0; i < 80; i++) {
		messageNode("user", `branch-${i}-a`, leaf);
		leaf = messageNode("user", `branch-${i}-b-this-side-stays-active`, leaf);
	}
	const rendered = treeListRows({ roots: [root], currentLeafId: leaf.entry.id }, { columns: 120, rows: 200 });
	for (const line of rendered) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(120);
	// The selected row (`›`) still shows the entry text instead of spending the viewport on gutters.
	expect(rendered.find(line => line.trimStart().startsWith("›"))).toMatch(/user:.*branch-\d+-b/);
});
