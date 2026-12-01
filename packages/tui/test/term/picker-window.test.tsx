/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Picker list windows: {@link scrollWindow} centres a list that opens and
 * scrolls at the edge from a previous window; {@link pickerWindow} keeps
 * that window as the node's terminal state, so a look drawing through it
 * moves its window only when the selection crosses an edge.
 */
import { expect, test } from "bun:test";
import type { UiNode } from "../../src";
import { pickerWindow, scrollWindow } from "../../src/term/painters/picker";

test.each([
	// Centred without a previous window.
	[20, 10, undefined, 8],
	[20, 0, undefined, 0],
	[20, 19, undefined, 15],
	[3, 2, undefined, 0],
	// A previous window holds while the index is inside it and moves to the edge otherwise.
	[20, 4, 0, 0],
	[20, 5, 0, 1],
	[20, 3, 1, 1],
	[20, 0, 1, 0],
	[20, 12, 0, 8],
	// A list that shrank under the window clamps it.
	[8, 7, 6, 3],
])("scrollWindow(%i items, index %i, 5 rows, previous %p) starts at %i", (...[count, index, previous, start]) => {
	expect(scrollWindow(count, index, 5, previous)).toEqual({ start, end: Math.min(count, start + 5) });
});

test("pickerWindow steps to the bottom edge then scrolls by one, keeps the window stepping back, and re-centres on a new key", () => {
	const items = Array.from({ length: 20 }, (_, i) => ({ id: `i${i}`, label: `Item ${i}` }));
	const picker = (<picker items={items} query="" />) as UiNode;
	expect([0, 1, 2, 3, 4, 5, 6, 7].map(index => pickerWindow(picker, 20, index, 5).start)).toEqual([
		0, 0, 0, 0, 0, 1, 2, 3,
	]);
	expect([6, 5, 4, 3, 2].map(index => pickerWindow(picker, 20, index, 5).start)).toEqual([3, 3, 3, 3, 2]);
	const keyed = (<picker items={items} />) as UiNode;
	expect([pickerWindow(keyed, 20, 10, 5, "a").start, pickerWindow(keyed, 20, 11, 5, "a").start]).toEqual([8, 8]);
	expect(pickerWindow(keyed, 20, 11, 5, "ab").start).toBe(9);
});
