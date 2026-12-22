import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import * as readSummary from "@oh-my-pi/pi-coding-agent/tools/read-summary";
import * as grammars from "@oh-my-pi/pi-coding-agent/utils/grammars";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fileToolSession } from "./helpers/Ucodingagen24";

const ts = `export function alpha(value: string): string {
	const clean = value.trim();
	const label = clean || 'alpha';
	return label.toUpperCase();
}

export function beta(): number {
	const one = 1;
	const two = 2;
	return one + two;
}
`;
const markdown = `# Heading\n\nIntro.\n\n\`\`\`ts\n${ts}\`\`\`\n\nMore prose.\n`;
const pythonBody = "def build():\n    a = 1\n    b = 2\n    c = a + b\n    return c\n";
const bashBody = "build() {\n  echo one\n  echo two\n  echo three\n  echo four\n}\n";
const nodeBody = "function build() {\n  const a = 1;\n  return a + 2;\n}\n";

describe("read summary", () => {
	let temp: TempDir;
	beforeEach(() => {
		temp = TempDir.createSync("read-summary-test-");
	});
	afterEach(() => {
		temp.removeSync();
	});

	async function read(target: string, overrides: Record<string, unknown> = {}) {
		// Outermost-only collection keeps small fixtures deterministically elided.
		const settings = Settings.isolated({
			"edit.mode": "hashline",
			"read.summarize.minTotalLines": 0,
			"read.summarize.unfoldUntil": 0,
			"read.summarize.unfoldLimit": 0,
			...overrides,
		});
		const { content, details } = await new ReadTool(fileToolSession(temp.path(), settings)).execute("read", {
			path: target,
		});
		return {
			details,
			text: content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join("\n"),
		};
	}

	it.each([
		["9-9", [8, 9, 10, 11]],
		["2-3,10-11", [2, 3, undefined, 10, 11]],
	] as const)(
		"returns plain-display range %s as contiguous verbatim lines, without block-context rows",
		async (selector, shown) => {
			const lines = [
				"export function outer(): number {",
				...Array.from({ length: 8 }, (_, i) => `\tconst v${i} = ${i};`),
				"\treturn v0 + v7;",
				"}",
			];
			await Bun.write(temp.join("block.ts"), `${lines.join("\n")}\n`);
			const plain = await read(`block.ts:${selector}`, { "edit.mode": "replace", readLineNumbers: false });
			expect(plain.text.split("\n\n[")[0]).toBe(
				shown.map(line => (line === undefined ? "…" : lines[line - 1])).join("\n"),
			);
			// Numbered rows of the same read still show the off-window opener of the block the window cuts.
			const numbered = await read(`block.ts:${selector}`, { "edit.mode": "replace", readLineNumbers: true });
			expect(numbered.text).toContain(`1|${lines[0]}`);
		},
	);

	it("compacts brace pairs into numbered summaries and gives resolved recovery ranges after suffix matching (#1046)", async () => {
		const target = "project/src/fixture.ts";
		await Bun.write(temp.join(target), ts);
		const { text, details } = await read("src/fixture.ts");
		expect(text).toMatch(/^\[project\/src\/fixture\.ts#[0-9A-F]{4}\]$/m);
		expect(text).toContain("1-5:export function alpha(value: string): string { … }");
		expect(text).toContain("7-11:export function beta(): number { … }");
		expect(text).not.toContain("const clean = value.trim()");
		expect(text).not.toContain("\n…\n");
		expect(details?.summary?.elidedSpans).toBe(2);
		expect(details?.suffixResolution?.to).toBe(target);
		expect(text.trimEnd()).toEndWith(`with ${target}:1-5,7-11]`);
	});

	it.each([
		["#!/bin/bash", bashBody, "echo three"],
		["#!/usr/bin/env python3", pythonBody, "c = a + b"],
		["#!/usr/bin/env -S node --no-warnings", nodeBody, "const a = 1;"],
		['#!/usr/bin/env -S "node" --no-warnings', nodeBody, "const a = 1;"],
		["#!/usr/bin/env -Snode --no-warnings", nodeBody, "const a = 1;"],
	])("summarizes an extensionless script starting with %s", async (header, body, hidden) => {
		await Bun.write(temp.join("build"), `${header}\n${body}`);
		const { text, details } = await read("build");
		expect(details?.summary?.elidedSpans).toBe(1);
		expect(text).toContain("build()");
		expect(text).not.toContain(hidden);
	});

	it("still returns the elided script body for raw and range reads", async () => {
		const source = `#!/usr/bin/env python3\n${pythonBody}`;
		await Bun.write(temp.join("build"), source);
		expect((await read("build:raw")).text).toBe(source);
		expect((await read("build:5-5")).text).toContain("c = a + b");
	});

	it("keeps an extensionless shell profile's grammar ahead of a conflicting shebang", async () => {
		await Bun.write(temp.join(".bashrc"), `#!/usr/bin/env python3\n${bashBody}`);
		const { text, details } = await read(".bashrc");
		expect(details?.summary?.elidedSpans).toBe(1);
		expect(text).not.toContain("echo three");
	});

	it("keeps Makefile verbatim when its Wasm grammar is unavailable despite a Python shebang", async () => {
		await Bun.write(temp.join("Makefile"), `#!/usr/bin/env python3\n${pythonBody}`);
		const ensure = spyOn(grammars, "ensureGrammar").mockResolvedValue(false);
		try {
			const { text, details } = await read("Makefile");
			expect(details?.summary).toBeUndefined();
			expect(text).toContain("c = a + b");
		} finally {
			ensure.mockRestore();
		}
	});

	it.each([
		["build", "#!/usr/bin/unknown python3"],
		["build", '#!/usr/bin/env -S "/usr/bin/python3'],
		["build", "#!/usr/bin/env -S PYTHON=/usr/bin/python3 other"],
		["build.sh", "#!/usr/bin/env python3"],
		["profile", "#!/usr/bin/env python3"],
	])("leaves %s verbatim when %s is not a fallback", async (file, header) => {
		await Bun.write(temp.join(file), `${header}\n${pythonBody}`);
		const { text, details } = await read(file);
		expect(details?.summary).toBeUndefined();
		expect(text).toContain("c = a + b");
	});

	it("records whether rows have prefixes for snapcompact", async () => {
		await Bun.write(temp.join("fixture.ts"), ts);
		const summarize = spyOn(readSummary, "trySummarize").mockResolvedValue({
			language: "typescript",
			parsed: true,
			elided: true,
			totalLines: 5,
			segments: [
				{ kind: "kept", startLine: 1, endLine: 1, text: "export function alpha() {" },
				{ kind: "elided", startLine: 2, endLine: 4 },
				{ kind: "kept", startLine: 5, endLine: 5, text: "}" },
			],
		});
		try {
			for (const [options, prefixed] of [
				[{}, true],
				[{ "edit.mode": "replace", readLineNumbers: true }, true],
				[{ "edit.mode": "replace", readLineNumbers: false }, false],
			] as const) {
				const { details } = await read("fixture.ts", options);
				expect(details?.summary?.elidedSpans).toBe(1);
				expect(details?.rowPrefixes).toBe(prefixed);
			}
		} finally {
			summarize.mockRestore();
		}
	});

	it.each(["md", "mdx"])("leaves .%s verbatim unless prose summaries are enabled", async ext => {
		const file = `fixture.${ext}`;
		await Bun.write(temp.join(file), markdown);
		const plain = await read(file);
		expect(plain.text).toContain("const clean = value.trim()");
		expect(plain.details?.summary).toBeUndefined();
		const summary = await read(file, { "read.summarize.prose": true });
		expect(summary.text).not.toContain("const clean = value.trim()");
		expect(summary.details?.summary?.elidedSpans).toBeGreaterThan(0);
	});

	it.each(["md", "markdown", "mdx", "mdc", "mkd", "mdown"])("marks .%s as markdown only for previews", async ext => {
		const file = `fixture.${ext}`;
		const source = "# Heading\n\nSome **bold** text.";
		await Bun.write(temp.join(file), `${source}\n`);
		expect((await read(file)).details?.contentType).toBeUndefined();
		const { text, details } = await read(file, { "read.renderMarkdown": true });
		expect(details).toMatchObject({ contentType: "text/markdown", displayContent: { text: source } });
		expect(text.split("\n").slice(0, 2)).toEqual([
			expect.stringMatching(new RegExp(`^\\[fixture\\.${ext}#[0-9A-F]{4}\\]$`)),
			"1:# Heading",
		]);
		expect(text).toContain("3:Some **bold** text.");
	});

	it("does not ratio-truncate a summary even beyond read.defaultLimit", async () => {
		const source = Array.from(
			{ length: 20 },
			(_, i) => `export function fn${i}(): number {\n\tconst one = 1;\n\tconst two = 2;\n\treturn one + two;\n}`,
		).join("\n\n");
		await Bun.write(temp.join("many.ts"), `${source}\n`);
		const { text, details } = await read("many.ts", { "read.defaultLimit": 10 });
		expect(text).toContain("export function fn19(): number {");
		expect(text).not.toContain("[Showing lines");
		expect(details?.truncation).toBeUndefined();
		expect(details?.summary?.elidedSpans).toBe(20);
	});

	it.each([
		["fixture.ts:1-9999", ts, {}, "const clean = value.trim()"],
		["fixture.ts", ts, { "read.summarize.enabled": false }, "const clean = value.trim()"],
		["fixture.ts", "export function broken( {\n", {}, "export function broken( {"],
		["fixture.ts", "export const x = 1;\n", {}, "export const x = 1;"],
	] as const)(
		"returns verbatim anchored content without elision for %s",
		async (target, source, options, expected) => {
			await Bun.write(temp.join("fixture.ts"), source);
			const { text, details } = await read(target, options);
			expect(text).toContain(expected);
			expect(text).not.toContain("…");
			expect(text).not.toContain(":raw");
			expect(details?.summary).toBeUndefined();
		},
	);

	it("returns raw bytes without anchors for plain and compound selectors", async () => {
		const source = "alpha\nbeta\ngamma\ndelta\nepsilon\n";
		await Bun.write(temp.join("fixture.ts"), source);
		expect((await read("fixture.ts:raw")).text).toBe(source);
		const range = (await read("fixture.ts:2-4:raw")).text;
		expect(range).toContain("beta\ngamma\ndelta");
		expect(range).not.toMatch(/^\s*\d+(?:[a-z]{2})?\|/m);
		expect((await read("fixture.ts:raw:2-4")).text).toBe(range);
	});

	it("preserves SQLite colon selectors", async () => {
		const db = new Database(temp.join("data.db"));
		try {
			db.run("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
			db.run("INSERT INTO users VALUES (42, 'Ada')");
		} finally {
			db.close();
		}
		const { text } = await read("data.db:users:42");
		expect(text).toContain("id: 42");
		expect(text).toContain("name: Ada");
	});

	it("preserves trailing punctuation on merged elisions but does not merge non-brace pairs", async () => {
		await Bun.write(
			temp.join("object.ts"),
			"export const config = {\n\talpha: 1,\n\tbeta: 2,\n\tgamma: 3,\n\tdelta: 4,\n};\n",
		);
		const { text: object } = await read("object.ts");
		expect(object).toContain("export const config = { … };");
		expect(object).not.toContain("\n…\n");
		await Bun.write(
			temp.join("fixture.py"),
			"def greet(name: str) -> str:\n    clean = name.strip()\n    label = clean or 'world'\n    upper = label.upper()\n    return f'hello {upper}'\n",
		);
		const { text: python } = await read("fixture.py");
		expect(python).toContain("def greet(name: str) -> str:");
		expect(python).toContain("\n…\n");
		expect(python).not.toContain(" … ");
	});
});
