/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Picker list windows: {@link scrollWindow} centres a list that opens and
 * scrolls at the edge from a previous window.
 */
import { expect, test } from "bun:test";
import { scrollWindow } from "../../src/term/painters/picker";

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
