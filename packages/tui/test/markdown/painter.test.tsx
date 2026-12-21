/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, test } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { setLinkSchemes } from "@oh-my-pi/pi-tui/term/painters/md";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { plainRows } from "../../src/testing/cells";
import { renderMarkdown } from "../../src/text/markdown";
import { loadThemeSync } from "../../src/theme";

const theme = loadThemeSync("dark");
const env = staticEnvironment(theme);

test("md paints its source at the block width, repaints as it grows, and draws nothing for blank text", () => {
	const text = signal("# Title\n\nSome **bold** text and [a link](https://e.com/x");
	const tree = <md text={text} stream />;
	expect(renderBlock(tree as never, 30, { env }).rows).toEqual(renderMarkdown(text(), 30, { theme, stream: true }));
	text.set(`${text()}).\n\n- item`);
	expect(renderBlock(tree as never, 30, { env }).rows).toEqual(renderMarkdown(text(), 30, { theme, stream: true }));
	expect(renderBlock((<md text="  " />) as never, 30, { env }).rows).toEqual([]);
});

test("md draws registered link schemes as labels whose cells are hits carrying the href", () => {
	const tree = <md text="Open [the demo](demo:x) now" />;
	expect(renderBlock(tree as never, 40, { env }).rows[0]).toContain("(demo:x)");
	setLinkSchemes(["demo"]);
	try {
		const block = renderBlock(tree as never, 40, { env });
		expect(block.rows[0]).not.toContain("\x1b]8;");
		expect(plainRows(block.rows)[0]!.trimEnd()).toBe("Open the demo now");
		expect(block.hits?.map(({ row, col, width, item }) => ({ row, col, width, item }))).toEqual([
			{ row: 0, col: 5, width: 8, item: "demo:x" },
		]);
	} finally {
		setLinkSchemes([]);
	}
});

test("md's own links narrow the routed schemes: a thought's links={[]} draws plain Markdown with no hits", () => {
	const text = "[grow](demo:x) [skip](other:y)";
	const hrefs = (tree: unknown) =>
		renderBlock(tree as never, 60, { env }).hits?.map(({ item }) => item as string) ?? [];
	setLinkSchemes(["demo"]);
	try {
		expect(hrefs(<md text={text} />)).toEqual(["demo:x"]);
		const thought = renderBlock((<md text={text} links={[]} />) as never, 60, { env });
		expect(thought.hits ?? []).toEqual([]);
		expect(thought.rows[0]).toContain("(demo:x)");
		// Naming a scheme the host does not route claims nothing for it.
		expect(hrefs(<md text={text} links={["demo", "other"]} />)).toEqual(["demo:x"]);
		expect(hrefs(<md text={text} links={["other"]} />)).toEqual([]);
	} finally {
		setLinkSchemes([]);
	}
});
