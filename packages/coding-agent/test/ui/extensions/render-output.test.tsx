/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { createRoot, isUiNode, type JSXNode, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { builtinThemes } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { createTheme, type ResolvedTheme } from "@oh-my-pi/pi-tui/theme/theme";
import * as links from "../../../src/extensibility/extensions/link-clicks";
import type { ExtensionRows } from "../../../src/extensibility/extensions/render-types";
import {
	extensionOutput,
	extensionTheme,
	isCompactOutput,
	isExtensionRows,
	renderExtension,
	singleNode,
} from "../../../src/ui/extensions/render-output";

/** The plain screen of `output` drawn in a 20-cell terminal. */
function screenOf(output: JSXNode, columns = 20): string[] {
	const term = createTestTerminal(() => ({ main: output }), { columns, rows: 6 });
	try {
		return term.screen().filter(row => row !== "");
	} finally {
		term.dispose();
	}
}

describe("extension render output", () => {
	// A terminal that draws bare text-default emoji inside one cell (kitty, Ghostty, WezTerm): slots stay bare.
	let previousTheme: ResolvedTheme;
	beforeEach(() => {
		previousTheme = currentTheme();
		setCurrentTheme(createTheme(builtinThemes().dark!, { emoji: { vs16Wide: true, bareFits: true } }));
	});
	afterEach(() => setCurrentTheme(previousTheme));
	it("passes pi-tui nodes through untouched and draws nothing for empty values", () => {
		createRoot(() => {
			const node = <text text="hello" />;
			expect(extensionOutput(node)).toBe(node);
			expect(extensionOutput("plain")).toBe("plain");
		});
		for (const output of [undefined, null, false, true, ""]) expect(extensionOutput(output)).toBeUndefined();
	});

	it("draws a rows object as a canvas, cut to the width", () => {
		const rows: ExtensionRows = { render: width => [`width ${width}`, "x".repeat(40)] };
		createRoot(() => {
			const node = extensionOutput(rows);
			expect(isUiNode(node) && node.kind).toBe("canvas");
		});
		expect(screenOf(extensionOutput(rows))).toEqual(["width 20", "x".repeat(20)]);
	});

	it("adapts arrays element by element", () => {
		const output = [<text text="node" />, { render: () => ["rows"] }];
		expect(screenOf(extensionOutput(output))).toEqual(["node", "rows"]);
	});

	it("reports a throwing renderer, or output that is neither nodes nor rows, and draws nothing", () => {
		const onError = vi.fn();
		const boom = () => {
			throw new Error("boom");
		};
		expect(renderExtension(boom, { onError })).toBeUndefined();
		expect(onError.mock.calls).toEqual([[expect.objectContaining({ message: "boom" })]]);
		expect(extensionOutput({ nope: true }, { onError })).toBeUndefined();
		expect(onError).toHaveBeenCalledTimes(2);
	});

	it("draws one error row when rows throw while painting, reporting once", () => {
		const onError = vi.fn();
		const rows: ExtensionRows = {
			render: () => {
				throw new Error("paint failed");
			},
		};
		expect(screenOf(extensionOutput(rows, { onError }), 60)).toEqual(["⚠ extension render failed: paint failed"]);
		expect(onError).toHaveBeenCalledTimes(1);
	});

	it("repaints rows when the revision changes", () => {
		let label = "first";
		const revision = signal(0);
		const rows: ExtensionRows = { render: () => [label] };
		const term = createTestTerminal(() => ({ main: extensionOutput(rows, { revision }) }), { columns: 20, rows: 4 });
		try {
			expect(term.screen()[0]).toBe("first");
			label = "second";
			revision.set(1);
			term.render();
			expect(term.screen()[0]).toBe("second");
		} finally {
			term.dispose();
		}
	});

	it("routes keys and pastes of an interactive view to handleInput as raw input, then repaints", () => {
		const received: string[] = [];
		const rows: ExtensionRows = {
			render: () => [`got ${received.length}`],
			handleInput: data => void received.push(data),
		};
		const node = singleNode(extensionOutput(rows, { input: true }));
		const term = createTestTerminal(() => ({ layer: node }), { columns: 20, rows: 4 });
		try {
			term.focus(node);
			term.type("a");
			term.paste("pasted");
			expect(received).toEqual(["a", "\x1b[200~pasted\x1b[201~"]);
			expect(term.screen()).toContain("got 2");
		} finally {
			term.dispose();
		}
	});

	it("disposes a rows object when its node goes", () => {
		const dispose = vi.fn();
		createRoot(release => {
			extensionOutput({ render: () => [], dispose });
			release();
		});
		expect(dispose).toHaveBeenCalledTimes(1);
	});

	it("reads compactness from a rows object, guarded", () => {
		const compact = (isTranscriptBlockCompact: () => boolean) =>
			isCompactOutput({ render: () => [], isTranscriptBlockCompact });
		expect(compact(() => true)).toBe(true);
		expect(compact(() => false)).toBe(false);
		expect(
			compact(() => {
				throw new Error("broken");
			}),
		).toBe(false);
		createRoot(() => expect(isCompactOutput(<text text="x" />)).toBe(false));
	});

	it("tells rows objects from nodes", () => {
		createRoot(() => {
			expect(isExtensionRows({ render: () => [] })).toBe(true);
			expect(isExtensionRows(<text text="x" />)).toBe(false);
			expect(isExtensionRows([{ render: () => [] }])).toBe(false);
		});
	});

	it("wraps anything but a single node for mount points that need one", () => {
		createRoot(() => {
			const node = singleNode(<text text="x" />);
			expect(node.kind).toBe("text");
			expect(singleNode(node)).toBe(node);
			const wrapped: UiNode = singleNode([<text text="a" />, <text text="b" />]);
			expect(wrapped.kind).toBe("col");
			expect(wrapped.children()).toHaveLength(2);
		});
	});

	it("hands extensions the theme plus pi-tui's attribute helpers", () => {
		const theme = extensionTheme(currentTheme());
		expect(theme).toBe(extensionTheme(currentTheme()));
		expect(Bun.stripANSI(theme.bold("b"))).toBe("b");
		expect(theme.bold("b")).not.toBe("b");
		expect(theme.fg("accent", "x")).toBe(currentTheme().fg("accent", "x"));
		expect(theme.name).toBe(currentTheme().name);
	});

	it("renders Markdown tables, fences and diagrams as bounded rows without passing through terminal commands", () => {
		const theme = extensionTheme(currentTheme());
		const source = [
			"\x1b]52;c;dGVzdA==\x07**Report**",
			"| Task | State |\n| --- | --- |\n| build | ready |",
			"```ts\nconst done = true;\n```",
			"```mermaid\ngraph TD\nA[Start]-->B[End]\n```",
		].join("\n\n");
		const rows = theme.renderMarkdown!(source, 32);
		const plain = rows.map(row => Bun.stripANSI(row)).join("\n");
		expect(rows.every(row => Bun.stringWidth(row) <= 32)).toBe(true);
		expect(rows.join("")).not.toContain("\x1b]52;");
		expect(plain).toContain("Report");
		expect(plain).not.toContain("**Report**");
		expect(plain).toMatch(/│\s*build\s*│\s*ready\s*│/);
		expect(plain).toContain("const done = true;");
		expect(plain).toContain("Start");
		expect(plain).toContain("End");
		expect(plain).not.toContain("graph TD");
	});

	it("keeps link destinations readable when terminal hyperlinks are disabled", () => {
		const render = extensionTheme(currentTheme()).renderMarkdown!;
		const hyperlinks = vi.spyOn(links, "extensionHyperlinksAvailable").mockReturnValue(true);
		try {
			const source = "[Read](https://example.org)";
			expect(render(source, 40).join("")).toContain("\x1b]8;;https://example.org\x07");
			hyperlinks.mockReturnValue(false);
			const line = render(source, 40).join("");
			expect(line).not.toContain("\x1b]8;");
			expect(Bun.stripANSI(line)).toContain("Read (https://example.org)");
		} finally {
			hyperlinks.mockRestore();
		}
	});

	it("gates extensionTheme.italic on the theme's italics capability", () => {
		const base = currentTheme();
		const noItalics = extensionTheme(createTheme(base.json, { italics: false }));
		expect(noItalics.italic("note")).toBe("note");
		expect(noItalics.italic("note")).not.toContain("\x1b[3m");
		expect("italic" in noItalics).toBe(true);
	});
});
