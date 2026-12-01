import { describe, expect, it, spyOn } from "bun:test";
import { HighlightStream } from "@oh-my-pi/pi-natives";
import { Highlighter, highlightCode, highlightSpans, renderSpans } from "@oh-my-pi/pi-tui/text/highlight";
import { languageFromPath } from "@oh-my-pi/pi-tui/text/lang";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";

const theme = loadThemeSync("dark");

it.each([
	["DOCKERFILE.dev", "dockerfile"],
	[".env.local", "env"],
	["CMakeLists.txt", "cmake"],
	["config.test.TS", "typescript"],
	["C:\\Users\\dev\\app\\main.rs", "rust"],
	["/a.ts/README", undefined],
	["file.unknownext", undefined],
] as const)("infers the language of %s", (file, expected) => {
	expect(languageFromPath(file)).toBe(expected);
});

describe("highlighting", () => {
	it("produces theme-token spans per line", () => {
		const [first, second] = highlightSpans("function f() {}\nreturn 1;", "typescript");
		expect(first!.map(span => span.t).join("")).toBe("function f() {}");
		expect(first![0]).toEqual({ t: "function", s: "syntaxKeyword" });
		expect(first!.some(span => span.s === "syntaxFunction" && span.t === "f")).toBe(true);
		expect(second!.some(span => span.s === "syntaxNumber" && span.t === "1")).toBe(true);
	});

	it("carries a multi-line comment across lines", () => {
		const lines = highlightSpans("/* start\n   end */ const x = 1;", "typescript");
		expect(lines[1]![0]).toEqual({ t: "   end ", s: "syntaxComment" });
		expect(highlightSpans("   end */ const x = 1;", "typescript")[0]![0]!.s).not.toBe("syntaxComment");
	});

	it("leaves unknown languages unstyled, one span per non-empty line", () => {
		expect(highlightSpans("a = 1\n\nb", "nolang")).toEqual([[{ t: "a = 1" }], [], [{ t: "b" }]]);
		expect(highlightCode("a\nb", undefined, theme)).toEqual(["a", "b"]);
	});

	it("renders spans with the theme's syntax colors", () => {
		const [line] = highlightCode("return x;", "typescript", theme);
		expect(line!.startsWith(theme.fg("syntaxKeyword", "return"))).toBe(true);
		expect(Bun.stripANSI(line!)).toBe("return x;");
	});

	it("colors diff insertions and deletions with the diff colors", () => {
		const lines = highlightSpans("+added\n-removed\n context", "diff");
		expect(lines[0]!.some(span => span.s === "toolDiffAdded")).toBe(true);
		expect(lines[1]!.some(span => span.s === "toolDiffRemoved")).toBe(true);
	});

	it("previews changed tails without consuming their lexical state", () => {
		const prefix = "const x = 1;\n/* open\n";
		for (const code of [
			`${prefix}unfinished`,
			`${prefix}ends */ const y = 2;`,
			`${prefix}still open\nnext */`,
			`${prefix}still open\nnext */\n`,
			"const x = 1;\nconst unrelated = 3;\n",
			prefix,
		]) {
			const fresh = new Highlighter("typescript");
			const expected = [...fresh.push(code), ...fresh.finish()];
			expect(highlightSpans(code, "typescript")).toEqual(expected);
		}
	});

	// Incremental parsing needs the addon's provisional-tail preview.
	it.skipIf(typeof HighlightStream.prototype.preview !== "function")(
		"parses only new lines when alternating previews share a header",
		() => {
			const header = 'import { read } from "./parallel";\n';
			const prefixes = [`${header}/* inside a comment\n`, `${header}const ready = true;\n`];
			const delta = "const next = 1;\n";
			const frames = prefixes.map(prefix => `${prefix}${delta}unfinished`);
			const expected = frames.map(code => {
				const fresh = new Highlighter("typescript");
				return [...fresh.push(code), ...fresh.finish()].map(row => renderSpans(row, theme));
			});

			for (const prefix of prefixes) highlightCode(`${prefix}pending`, "typescript", theme);
			// This shorter preview's committed header also matches both frames.
			highlightCode(`${header}pending`, "typescript", theme);
			const push = spyOn(HighlightStream.prototype, "push");
			try {
				expect(frames.map(code => highlightCode(code, "typescript", theme))).toEqual(expected);
				expect(push.mock.calls.map(([chunk]) => chunk)).toEqual([delta, delta]);
			} finally {
				push.mockRestore();
			}
		},
	);

	it("highlights from scratch when the loaded addon's HighlightStream predates preview", () => {
		const proto = HighlightStream.prototype as { preview?: unknown };
		const original = Object.getOwnPropertyDescriptor(proto, "preview");
		// The previous release's addon: `push` and `supported`, no `preview`.
		Object.defineProperty(proto, "preview", { value: undefined, configurable: true, writable: true });
		try {
			const code = "const x = 1;\n/* open\nstill open";
			const fresh = new Highlighter("typescript");
			const spans = [...fresh.push(code), ...fresh.finish()];
			expect(highlightSpans(code, "typescript")).toEqual(spans);
			expect(highlightCode(code, "typescript", theme)).toEqual(spans.map(row => renderSpans(row, theme)));
		} finally {
			if (original) Object.defineProperty(proto, "preview", original);
			else delete proto.preview;
		}
	});

	it("decodes raw terminal escapes across source lines in one pass", () => {
		const lang = "Plain Text";
		const prefix = "header\n";
		highlightSpans(`${prefix}plain`, lang); // Start with a reusable committed line.
		const link = `${prefix}one\x1b]8;;hidden\nstill hidden\x07two`;
		expect(highlightSpans(link, lang)).toEqual([[{ t: "header" }], [{ t: "onetwo" }]]);
		expect(highlightCode(link, lang, theme)).toEqual(["header", "onetwo"]);
		const styled = `${prefix}\x1b[38;5;1mone\ntwo`;
		expect(highlightSpans(styled, lang).slice(1)).toEqual([
			[{ t: "one", s: "syntaxComment" }],
			[{ t: "two", s: "syntaxComment" }],
		]);
	});

	it.each(["return 1;", "return 1;\n/* open\nstill open"])("keeps cached spans private: %s", code => {
		const rows = highlightSpans(code, "typescript");
		rows[0]![0]!.t = "changed";
		rows[0]!.splice(1);
		rows.pop();
		const fresh = new Highlighter("typescript");
		expect(highlightSpans(code, "typescript")).toEqual([...fresh.push(code), ...fresh.finish()]);
		expect(highlightCode(code, "typescript", theme).map(line => Bun.stripANSI(line))).toEqual(code.split("\n"));
	});

	it("streams chunks to the same result as one call", () => {
		const code = "const a = 1;\n/* multi\nline */\nlet b = `x\ny`;\n";
		const whole = highlightSpans(code, "typescript");
		const stream = new Highlighter("typescript");
		expect(stream.supported).toBe(true);
		const lines = [
			...stream.push("const a = 1;\n/* multi\n"),
			...stream.push("line */\nlet b = `x\n"),
			...stream.push("y`;\n"),
			...stream.finish(),
		];
		expect(lines).toEqual(whole);
		expect(new Highlighter("nolang").supported).toBe(false);
	});
});
