/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { renderBlock } from "@oh-my-pi/pi-tui/term/render";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { capabilitiesFromEnv } from "../../src/driver/caps/env";
import { plainRows } from "../../src/testing/cells";
import { stripEscapes } from "../../src/text/ansi";
import { type MarkdownOptions, renderMarkdown } from "../../src/text/markdown";
import { textSizedRows } from "../../src/text/osc";
import { visibleWidth } from "../../src/text/width";
import { loadThemeSync } from "../../src/theme";

/**
 * Contract: with `textSizing`, a top-level H1 whose text fits at double width
 * draws as OSC 66 scale-2 spans on one row, followed by one blank row its
 * glyphs extend into, then the usual separator. Off (the default), too wide,
 * nested or carrying an extension link, it draws as before.
 */

const theme = loadThemeSync("dark");
const SPAN = "\x1b]66;s=2;Hello World\x1b\\";
const LINKED = "# A **bold** [link](https://e.com)";
const hasSpan = (rows: readonly string[]): boolean => rows.some(row => row.includes("\x1b]66;"));
const sized = (source: string, width: number, options: Partial<MarkdownOptions> = {}): string[] =>
	renderMarkdown(source, width, { theme, textSizing: true, ...options });

describe("sized H1 rows", () => {
	it.each([40, 30, 22])("reserves the scaled height at width %i", width => {
		const rows = sized("# Hello World\n\nBody", width);
		expect(rows).toHaveLength(4);
		expect(rows[0]).toContain(SPAN);
		expect(textSizedRows(rows[0]!)).toBe(2);
		expect(visibleWidth(rows[0]!)).toBe(width);
		expect(rows.slice(1, 3)).toEqual([" ".repeat(width), " ".repeat(width)]);
		expect(plainRows(rows)[3]).toBe("Body");
	});

	it.each([
		// The doubled text does not fit, with or without padding; a linked heading measures by its label.
		["# Hello World\n\nBody", 21, 0],
		["# Hello World", 25, 2],
		[LINKED, 21, 0],
		// Other headings, nested headings and extension links.
		["## Two", 40, 0],
		["- # In a list", 40, 0],
		["> # In a quote", 40, 0],
		["# Open [it](demo:x)", 40, 0],
	])("draws %j at width %i (padding %i) as without text sizing", (source, width, paddingX) => {
		const options = { theme, paddingX, linkSchemes: ["demo"] };
		expect(sized(source, width, options)).toEqual(renderMarkdown(source, width, options));
	});

	it("fits the doubled text inside the horizontal padding, and a linked heading at twice its label", () => {
		const rows = sized("# Hello World", 26, { paddingX: 2 });
		expect(rows).toHaveLength(2);
		expect(rows[0]!.startsWith("  ")).toBe(true);
		expect(rows[0]).toContain(SPAN);
		expect(visibleWidth(rows[0]!)).toBe(26);
		expect(hasSpan(sized(LINKED, 22))).toBe(true);
	});

	it("gives every non-ASCII grapheme its own span with its cell count", () => {
		const [row] = sized("# 日本 ok", 40);
		expect(row).toContain("\x1b]66;s=2:w=2;日\x1b\\\x1b]66;s=2:w=2;本\x1b\\\x1b]66;s=2; ok\x1b\\");
		expect(visibleWidth(row!)).toBe(40);
	});

	it("draws a link's label alone, linked when hyperlinks are on", () => {
		const [linked] = sized(LINKED, 40, { hyperlinks: true });
		expect(linked).toContain("\x1b]66;s=2;A bold \x1b\\\x1b]8;;https://e.com\x07\x1b]66;s=2;link\x1b\\\x1b]8;;\x07");
		expect(linked).not.toContain("(https://e.com)");
		expect(visibleWidth(linked!)).toBe(40);
		const [unlinked] = sized(LINKED, 40);
		expect(unlinked).toContain("\x1b]66;s=2;A bold link\x1b\\");
		expect(unlinked).not.toContain("\x1b]8;");
	});

	it("is off by default and keeps sized and unsized rows apart in the streaming block cache", () => {
		expect(hasSpan(renderMarkdown("# Hello World", 40, { theme }))).toBe(false);
		const plain = renderMarkdown("# Hello World\n\nBody still", 40, { theme, stream: true });
		const big = sized("# Hello World\n\nBody still", 40, { stream: true });
		expect(plain[0]).not.toContain("\x1b]66;");
		expect(big[0]).toContain(SPAN);
		expect(big).toHaveLength(plain.length + 1);
	});
});

describe("sized H1 in the md painter", () => {
	it("follows the paint environment", () => {
		const tree = <md text="# Hello World" />;
		expect(hasSpan(renderBlock(tree as never, 40, { env: staticEnvironment(theme) }).rows)).toBe(false);
		const on = renderBlock(tree as never, 40, { env: staticEnvironment(theme, { textSizing: true }) }).rows;
		expect(on).toEqual(sized("# Hello World", 40));
	});

	it("draws in the terminal renderer only when the terminal supports it and the host allows it, repainting on change", () => {
		const terminal = (supported: boolean, textSizing?: () => boolean) =>
			createTestTerminal(() => ({ main: <md text="# Hello World" /> }), {
				columns: 40,
				capabilities: { textSizing: supported },
				...(textSizing ? { textSizing } : {}),
			});
		const allow = signal(true);
		for (const [supported, permission, expected] of [
			[true, allow, true],
			[false, allow, false],
			[true, undefined, false],
		] as const) {
			const term = terminal(supported, permission);
			expect(hasSpan(term.rows())).toBe(expected);
			term.dispose();
		}
		allow.set(false);
		const term = terminal(true, allow);
		try {
			expect(hasSpan(term.rows())).toBe(false);
			allow.set(true);
			term.render();
			expect(term.rows().some(row => row.includes(SPAN))).toBe(true);
			expect(stripEscapes(term.rows()[1] ?? "").trim()).toBe("");
		} finally {
			term.dispose();
		}
	});
});

it("textSizing is Kitty's capability, and never through a multiplexer", () => {
	const context = { platform: "darwin" as const, wsl: false, tmuxPassthrough: true, id: "kitty" as const };
	expect(capabilitiesFromEnv({ KITTY_WINDOW_ID: "1" }, context).textSizing).toBe(true);
	expect(capabilitiesFromEnv({ KITTY_WINDOW_ID: "1", TMUX: "/tmp/tmux-1/default,1,0" }, context).textSizing).toBe(
		false,
	);
	expect(capabilitiesFromEnv({}, { ...context, id: "ghostty" }).textSizing).toBe(false);
});
