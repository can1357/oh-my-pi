import { describe, expect, it } from "bun:test";
import { truncateToWidth } from "@oh-my-pi/pi-coding-agent/utils/text-width";
import { Ellipsis } from "@oh-my-pi/pi-natives";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";

it.each([
	["mixed-width text", "🎉 Celebration! 世界 🚀 Launch"],
	["reported crash", '✔ script to run › dev $ concurrently "vite" "node --import tsx ./server.ts"'],
])("adds an ellipsis while fitting %s into one fewer column", (_case, text) => {
	const width = visibleWidth(text);
	expect(truncateToWidth(text, width)).toBe(text);
	const truncated = truncateToWidth(text, width - 1);
	expect(truncated).toContain("…");
	expect(visibleWidth(truncated)).toBeLessThanOrEqual(width - 1);
});

describe.each([
	["BEL", "\x07"],
	["ST", "\x1b\\"],
])("a cut inside a hyperlink (%s-terminated)", (_name, terminator) => {
	const open = `\x1b]8;;https://example.com/a${terminator}`;
	const close = `\x1b]8;;${terminator}`;
	const wide = "界".repeat(7);
	/** Per cell of `row` and of the column drawn after it: `L` opens the link, `.` does not. */
	const links = (row: string) =>
		cellRow(`${row}|`)
			.map(cell => (cell.link ? "L" : "."))
			.join("");

	// Each width leaves one fill cell where the next wide character does not fit.
	it.each([
		["…", Ellipsis.Unicode, 12, "LLLLLLLLLL..."],
		["...", Ellipsis.Ascii, 12, "LLLLLLLL....."],
		["no ellipsis", Ellipsis.Omit, 11, "LLLLLLLLLL.."],
	])("links the kept text but not %s or the fill, on the row background", (_marker, kind, width, expected) => {
		expect(links(truncateToWidth(`${open}${wide}${close}`, width, kind, true))).toBe(expected);
		const tinted = truncateToWidth(`\x1b[41m${open}${wide}${close}`, width, kind, true);
		expect(links(tinted)).toBe(expected);
		expect(cellRow(`${tinted}|`).map(cell => cell.bg)).toEqual([...Array<string>(width).fill("p1"), ""]);
	});

	it("leaves text without a link, or after a link that closed, unlinked", () => {
		expect(links(truncateToWidth(`\x1b[41m${wide}`, 12, null, true))).toBe(".............");
		expect(links(truncateToWidth(`${open}界${close}${wide}`, 12, null, true))).toBe("LL...........");
	});
});
