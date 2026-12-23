import { afterAll, describe, expect, it } from "bun:test";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { treeListRows } from "../../helpers/tree-selector";
import { messageNode } from "../../helpers/ucodingagen12";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

/** The list rows of a spine of 25 interrupted turns, each fork abandoning an assistant reply. */
function forkedSpineRows(): string[] {
	const root = messageNode("user", "root question");
	let cursor = root;
	for (let fork = 0; fork < 25; fork++) {
		messageNode("assistant", `abandoned ${fork}`, cursor);
		cursor = messageNode("user", `follow-up ${fork}`, cursor);
	}
	return treeListRows({ roots: [root], currentLeafId: cursor.entry.id }, { columns: 120, rows: 200 });
}

/**
 * The same spine, rewound back to its first turn: the current leaf is a new child of the root, so every fork along
 * the spine is off the current path.
 */
function offPathSpine(initialFilterMode?: "branches"): string[] {
	const root = messageNode("user", "root question");
	let cursor = root;
	for (let fork = 0; fork < 12; fork++) {
		messageNode("assistant", `abandoned ${fork}`, cursor);
		cursor = messageNode("user", `follow-up ${fork}`, cursor);
	}
	const leaf = messageNode("assistant", "a fresh start", root);
	return treeListRows(
		{ roots: [root], currentLeafId: leaf.entry.id, ...(initialFilterMode ? { initialFilterMode } : {}) },
		{ columns: 120, rows: 200 },
	);
}

describe("clamped rows share one horizontal frame", () => {
	// Each abandoned reply closes (`└─`) before the spine goes on at its own depth: a regression nests the spine
	// one level per fork, every rewind pushing the conversation further right.
	it("keeps a spine forked at every turn at one depth", () => {
		const rows = forkedSpineRows();
		const closing = rows.filter(row => row.includes("└─")).map(row => row.search(/└─/));
		expect(closing).toHaveLength(25);
		expect(new Set(closing).size).toBe(1);
		const spine = rows.filter(row => row.includes("user: follow-up")).map(row => row.indexOf("user: follow-up"));
		expect(new Set(spine).size).toBe(1);
	});

	// Off the current path the line that went on (the larger branch), not the abandoned stub, keeps the depth: a
	// regression nests the spine one level per fork there, and opens one graph lane per fork.
	it("keeps a spine the session rewound away from at one depth too", () => {
		const rows = offPathSpine();
		const spine = rows.filter(row => row.includes("user: follow-up")).map(row => row.indexOf("user: follow-up"));
		expect(spine).toHaveLength(12);
		expect(new Set(spine).size).toBe(1);
		const graph = offPathSpine("branches").filter(row => row.includes("after “"));
		expect(graph.length).toBeGreaterThan(10);
		for (const row of graph) expect(row.indexOf("after “")).toBeLessThan(16);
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
