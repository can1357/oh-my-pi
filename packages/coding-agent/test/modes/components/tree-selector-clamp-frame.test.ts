import { afterAll, describe, expect, it } from "bun:test";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { treeListRows } from "../../helpers/tree-selector";
import { messageNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/**
 * The list rows of a spine of 25 interrupted turns, each fork abandoning an assistant reply: searched, since a search
 * lists the nested tree (`s` matches every message, by its role).
 */
function forkedSpineRows(): string[] {
	const root = messageNode("user", "root question");
	let cursor = root;
	for (let fork = 0; fork < 25; fork++) {
		messageNode("assistant", `abandoned ${fork}`, cursor);
		cursor = messageNode("user", `follow-up ${fork}`, cursor);
	}
	return treeListRows({ roots: [root], currentLeafId: cursor.entry.id }, { columns: 120, rows: 200 }, "s");
}

describe("clamped rows share one horizontal frame", () => {
	// The `└─` closing each abandoned turn must step one level outward per fork, never stack unrelated depths.
	it("steps closing connectors outward one level at a time", () => {
		const closing = forkedSpineRows()
			.filter(row => row.includes("└─"))
			.map(row => row.search(/└─/));
		expect(closing.length).toBeGreaterThan(2);
		for (let i = 1; i < closing.length; i++) expect(closing[i]).toBeLessThan(closing[i - 1]!);
	});

	// A `└─` is the last child at its level, so its column stays empty below.
	it("leaves a terminated column empty on every row beneath it", () => {
		const rows = forkedSpineRows();
		for (const [index, row] of rows.entries()) {
			const column = row.search(/[├└]─/);
			if (column < 0 || row[column] !== "└") continue;
			for (const below of rows.slice(index + 1)) expect(below[column] ?? " ").not.toBe("│");
		}
	});
});
