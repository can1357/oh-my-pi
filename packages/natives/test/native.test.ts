import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { filterChildShellEnv } from "@oh-my-pi/pi-utils";
import {
	AstMatchStrictness,
	astMatch,
	countTokens,
	Encoding,
	executeShell,
	FileType,
	fuzzyFind,
	type GlobMatch,
	GrepOutputMode,
	getSupportedLanguages,
	glob,
	grep,
	HighlightStream,
	highlightCode,
	macOSAutocorrectWord,
	macOSCheckSpelling,
	macOSSpellCheckerAvailable,
	MessageCounter,
	matchesKey,
	PowerAssertion,
	PtySession,
	parseKey,
	pdfToMarkdown,
	type RenderHtmlOptions,
	renderHtml,
	summarizeCode,
	supportsLanguage,
	ThinkingReplay,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../native/index.js";
import { evalScript, spawnText, useTempDirs } from "./helpers/tnatives1";

const addonUrl = new URL("../native/index.js", import.meta.url).href;
const tempDir = useTempDirs();
const notDarwin = process.platform !== "darwin";
const COLORS = {
	comment: "<c>",
	keyword: "<k>",
	function: "<f>",
	variable: "<v>",
	string: "<s>",
	number: "<n>",
	type: "<t>",
	operator: "<o>",
	punctuation: "<p>",
};

/** Blocks the JS thread, so native work completes before JS can observe it. */
function blockJs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function textPdf(text: string): Uint8Array {
	const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
		`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
	];
	let document = "%PDF-1.4\n";
	const offsets: number[] = [];
	for (const [index, object] of objects.entries()) {
		offsets.push(document.length);
		document += `${index + 1} 0 obj\n${object}\nendobj\n`;
	}
	const xrefOffset = document.length;
	document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) document += `${offset.toString().padStart(10, "0")} 00000 n \n`;
	document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(document);
}

describe("macOS spelling", () => {
	it("reports platform capability and uses UTF-16 ranges", async () => {
		const nonsense = "qzxvplmokn";
		expect(macOSSpellCheckerAvailable()).toBe(!notDarwin);
		if (notDarwin) expect(await macOSCheckSpelling(nonsense)).toEqual([]);
		else expect(await macOSCheckSpelling(nonsense)).toContainEqual({ start: 0, length: nonsense.length });
	});

	it.skipIf(notDarwin)("returns only word spans, never the whole-string orthography result", async () => {
		// Automatic language identification also yields an orthography result spanning the whole string.
		expect(await macOSCheckSpelling("hello qzxvplmokn world ")).toEqual([{ start: 6, length: 10 }]);
	});

	it.skipIf(notDarwin)("resolves language per word script for autocorrection", async () => {
		expect(await macOSAutocorrectWord("Bonjour le monde, je suis recu", 26, 4)).toBe("reçu");
	});

	it.skipIf(notDarwin)("only corrects a word the spelling pass flags", async () => {
		// The pass accepts `artifacts` under generic `en`; a British-preferred word lookup used to propose `artefacts`.
		expect(await macOSCheckSpelling("artifacts")).toEqual([]);
		expect(await macOSAutocorrectWord("artifacts", 0, 9)).toBeNull();
		expect(await macOSAutocorrectWord("alpha bravo\nartifacts ", 12, 9)).toBeNull();
		expect(await macOSCheckSpelling("recieved")).not.toEqual([]);
		expect(await macOSAutocorrectWord("recieved ", 0, 8)).toBe("received");
	});

	it.skipIf(notDarwin)(
		"keeps regional spelling after completion starts first",
		async () => {
			// AppKit's shared checker snapshots its settings. Use the argument domain in fresh
			// processes, not changes to the user's preferences or the test runner's singleton.
			const script = `
import { TextPredictor, macOSCheckSpelling, macOSAutocorrectWord } from ${JSON.stringify(addonUrl)};
const predictor = new TextPredictor({ method: "apple", stateDir: process.cwd() });
try {
	await predictor.complete("The code was ", "opti");
} finally {
	await predictor.close();
}
const text = "optimised optimized qzxvplmokn";
const marks = await macOSCheckSpelling(text);
console.log(JSON.stringify({
	words: marks.map(r => text.slice(r.start, r.start + r.length)),
	regional: await macOSAutocorrectWord("qzxvplmokn optimised ", 11, 9),
	typo: await macOSAutocorrectWord("optimised recieved ", 10, 8),
}));`;
			const probe = async (language: string, automatic: boolean) => {
				const { stdout, stderr, exitCode } = await spawnText(
					[
						process.execPath,
						"--eval",
						script,
						"--",
						"-NSPreferredSpellServerLanguage",
						language,
						"-NSSpellCheckerAutomaticallyIdentifiesLanguages",
						automatic ? "YES" : "NO",
					],
					{ cwd: tempDir("natives-spelling-"), killAfterMs: 5000 },
				);
				expect(exitCode, stderr).toBe(0);
				return JSON.parse(stdout);
			};
			expect(await probe("en_AU", false)).toEqual({ words: ["qzxvplmokn"], regional: null, typo: "received" });
			const automatic = await probe("en_AU", true);
			expect(automatic.words).toEqual(["optimised", "qzxvplmokn"]);
			expect((await probe("fr_CA", false)).words).toEqual(automatic.words);
		},
		20_000,
	);
});

describe("countTokens", () => {
	it("counts native UTF-16 content without its N-API terminator and sums arrays", () => {
		expect(countTokens("hello world", Encoding.O200kBase)).toBe(2);
		expect(countTokens(["hello world", "hello world"], Encoding.O200kBase)).toBe(4);
	});

	it("round-trips every Encoding through the local addon", () => {
		for (const encoding of Object.values(Encoding)) expect(countTokens("hello", encoding)).toBeGreaterThan(0);
	});
});

// Contract: an agent message costs what countTokens charges the strings its
// request carries, each counted on its own. Tool-call arguments are the
// `JSON.stringify` text; a writer that drifts from it miscounts every turn.
describe("MessageCounter", () => {
	const plan = {
		thinking: ThinkingReplay.Native,
		signatures: true,
		redacted: true,
		serverTools: true,
		reasoningTokens: 0,
		keepsAbandonedSignatures: false,
	};
	const stringify = (value: unknown) =>
		JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? item.toString() : item)) ?? "null";

	function counter() {
		const exotic: unknown[] = [];
		const instance = new MessageCounter({
			encoding: Encoding.O200kBase,
			image: () => 0,
			frame: () => 0,
			demote: () => undefined,
			keepsThinking: () => false,
			json: value => {
				exotic.push(value);
				return stringify(value);
			},
		});
		const toolCall = (args: unknown) => {
			const message = { role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: args }] };
			return instance.count(message, plan);
		};
		return { instance, exotic, toolCall };
	}

	it("counts plain tool-call arguments as their JSON.stringify text without calling into JS", () => {
		const { exotic, toolCall } = counter();
		const nullPrototype = Object.assign(Object.create(null), { a: 1 });
		const sparse: unknown[] = [1, undefined, () => 0, Symbol("s")];
		sparse[5] = "x";
		const values: unknown[] = [
			{
				path: "src/a.ts",
				edits: [{ old: 'quote " slash \\ newline \n tab \t bell \u0001 del \u007f', new: "é 😀 中文" }],
				ints: [0, -0, 42, -7, 2 ** 53 - 1],
				floats: [0.1, -1.5e-7, 1e21, 2 ** 60, 123456789.125],
				special: [Number.NaN, Infinity, -Infinity, true, false, null],
				skipped: undefined,
				method: () => 1,
			},
			sparse,
			{ lone: "\ud800 high, \udc00 low, \ud83d\ude00 pair" },
			{ b: 1, 2: "two", a: 2, 1: "one" },
			{ nested: { deeper: [{ deepest: [[[]]] }], empty: {} } },
			nullPrototype,
			"a bare string",
			17,
			undefined,
		];
		for (const value of values) {
			expect(toolCall(value)).toBe(countTokens(["edit", stringify(value)], Encoding.O200kBase));
		}
		expect(exotic).toEqual([]);
	});

	it("leaves values plain JSON cannot describe to the json hook", () => {
		const { exotic, toolCall } = counter();
		class Point {
			x = 1;
			y = 2;
		}
		const values: unknown[] = [
			{ when: new Date(0) },
			{ id: 10n },
			{ point: new Point() },
			{ custom: { toJSON: () => "replaced" } },
			[Object(3), Object("s")],
		];
		for (const value of values) {
			expect(toolCall(value)).toBe(countTokens(["edit", stringify(value)], Encoding.O200kBase));
		}
		expect(exotic).toEqual(values);

		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		expect(() => toolCall(cyclic)).toThrow(TypeError);
	});

	it("reads strings past the scratch arena, repeatedly, as countTokens reads them", () => {
		const { instance } = counter();
		const output = "line of build output, 42 warnings\n".repeat(4000);
		const message = { role: "toolResult", content: [{ type: "text", text: output }] };
		const expected = countTokens(output, Encoding.O200kBase);
		expect(instance.count(message)).toBe(expected);
		expect(instance.count(message)).toBe(expected);
		const longer = { role: "user", content: `${output}tail` };
		expect(instance.count(longer)).toBe(countTokens(longer.content, Encoding.O200kBase));
	});
});

describe("omp-natives", () => {
	let testDir: string;
	beforeAll(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-test-"));
		const files: Record<string, string> = {
			"file1.ts": 'export function hello() {\n    // TODO: implement\n    return "hello";\n}\n',
			"file2.ts": 'export function world() {\n    // FIXME: fix this\n    return "world";\n}\n',
			"readme.md": "# Test README\n\nThis is a test file.\n",
			"history-search.ts": "export const historySearch = true;\n",
		};
		for (const name in files) await Bun.write(path.join(testDir, name), files[name]);
	});
	afterAll(() => fs.rm(testDir, { recursive: true, force: true }));

	describe("summarize", () => {
		const shown = (code: string, file: string) =>
			summarizeCode({ path: file, code })
				.segments.map(segment => segment.text ?? "...")
				.join("\n");

		it("summarizes TypeScript function bodies", () => {
			const result = summarizeCode({
				path: "fixture.ts",
				code: "export function greet(name: string): string {\n\tconst clean = name.trim();\n\tconst label = clean || 'world';\n\treturn label.toUpperCase();\n}\n",
			});
			expect(result.parsed).toBe(true);
			expect(result.elided).toBe(true);
			expect(result.segments.map(segment => segment.kind)).toEqual(["kept", "elided", "kept"]);
			expect(result.segments[0].text).toBe("export function greet(name: string): string {");
			expect(result.segments[1]).toMatchObject({ startLine: 2, endLine: 4 });
			expect(result.segments[2].text).toBe("}");
		});

		it("summarizes Rust and Python bodies while preserving boundary lines", () => {
			const rust =
				'impl Greeter {\n\tfn greet(&self) -> String {\n\t\tlet name = "world";\n\t\tlet label = name.to_uppercase();\n\t\tformat!("hello {label}")\n\t}\n}\n';
			expect(shown(rust, "fixture.rs")).toContain("impl Greeter {\n...\n}");
			const python = summarizeCode({
				path: "fixture.py",
				code: "class Greeter:\n    def greet(self, name: str) -> str:\n        clean = name.strip()\n        label = clean or 'world'\n        return f'hello {label}'\n",
			});
			expect(python.elided).toBe(true);
			expect(python.segments[0].text).toContain("def greet");
			expect(python.segments.at(-1)?.text).toContain("return");
		});

		it("summarizes multiline literals and block comments", () => {
			const code =
				"/*\n * line 1\n * line 2\n * line 3\n * line 4\n */\nexport const config = {\n\ta: 1,\n\tb: 2,\n\tc: 3,\n};\n";
			const result = summarizeCode({ path: "fixture.ts", code });
			expect(result.segments.filter(segment => segment.kind === "elided")).toHaveLength(2);
			expect(shown(code, "fixture.ts")).toContain("...\n */");
			expect(shown(code, "fixture.ts")).toContain("export const config = {\n...\n};");
		});

		it("falls back for unsupported or empty input", () => {
			const unsupported = summarizeCode({ path: "fixture.txt", code: "plain text\nwith lines\n" });
			expect(unsupported.parsed).toBe(false);
			expect(unsupported.segments.map(segment => segment.text)).toEqual(["plain text\nwith lines\n"]);
			expect(summarizeCode({ path: "fixture.ts", code: "" })).toMatchObject({ parsed: false, segments: [] });
		});

		it("respects minBodyLines", () => {
			const code = "function small() {\n\treturn 1;\n}\n";
			expect(summarizeCode({ path: "fixture.ts", code }).elided).toBe(false);
			expect(summarizeCode({ path: "fixture.ts", code, minBodyLines: 3 }).elided).toBe(true);
		});
	});

	describe("highlight", () => {
		it("recognizes Emacs Lisp aliases", () => {
			expect(supportsLanguage("emacs-lisp")).toBe(true);
			expect(supportsLanguage("elisp")).toBe(true);
		});

		// Vendored syntaxes: an alias alone would let supportsLanguage pass while highlightCode echoes the source.
		it.each([
			["Julia", ["julia", "jl"], "function f(x)\n  return x + 1  # add\nend\n", ["<k>function", "<n>1", "<c> add"]],
			["Zig", ["zig", "zon"], 'const std = @import("std");\n// greet\n', ["<k>const", '<s>"std"', "<c>// greet"]],
		])("highlights %s via the vendored syntax", (language, aliases, code, tokens) => {
			expect(getSupportedLanguages()).toContain(language);
			for (const alias of aliases) expect(supportsLanguage(alias)).toBe(true);
			const out = highlightCode(code, aliases[0], COLORS);
			for (const token of tokens) expect(out).toContain(token);
		});

		it("chunked HighlightStream pushes are byte-identical to one-shot highlighting across multi-line state", () => {
			// Streamed rows are later repainted via highlightCode; the docstring spans a chunk boundary.
			const code = 'def f():\n    """doc\n    string"""\n    return 1\n';
			const stream = new HighlightStream("python", COLORS);
			expect(stream.supported).toBe(true);
			const chunked =
				stream.push("def f():\n") + stream.push('    """doc\n    string"""\n') + stream.push("    return 1\n");
			expect(chunked).toBe(highlightCode(code, "python", COLORS));
		});

		it("HighlightStream echoes input unchanged for an unresolved language", () => {
			const stream = new HighlightStream("no-such-lang", COLORS);
			expect(stream.supported).toBe(false);
			expect(stream.push("plain text\n")).toBe("plain text\n");
		});
	});

	it("matches Ghostty's super+alt Backspace Kitty wire", () => {
		const wire = "\x1b[127;11u";
		expect(matchesKey(wire, "super+alt+backspace", true)).toBe(true);
		expect(matchesKey(wire, "alt+super+backspace", true)).toBe(true);
		expect(matchesKey(wire, "alt+backspace", true)).toBe(false);
		expect(parseKey(wire, true)).toBe("alt+super+backspace");
	});

	describe("grep", () => {
		it("completes concurrent provider searches without starving pooled filesystem reads", async () => {
			const script = `
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { grep, glob } from ${JSON.stringify(addonUrl)};

const root = await fs.mkdtemp(path.join(os.tmpdir(), "natives-provider-pool-"));
const check = (ok, message) => { if (!ok) throw new Error(message); };
try {
	const fixture = path.join(root, "SKILL.md");
	await fs.writeFile(fixture, "# Heading\\nbody\\n");
	const filesystem = {
		nativeLocalPaths: true,
		handler: async (_error, request) => {
			await fs.stat(fixture);
			return { local: request.path === "skill://stall" ? root : fixture };
		},
	};
	const eight = run => Promise.all(Array.from({ length: 8 }, run));
	const greps = await eight(() => grep({ pattern: "^# ", path: "skill://stall/SKILL.md", filesystem, timeoutMs: 2_000 }));
	check(greps.every(result => result.totalMatches === 1), "provider grep missed heading");
	const globs = await eight(() => glob({ pattern: "*.md", path: "skill://stall", filesystem, timeoutMs: 2_000 }));
	check(globs.every(result => result.totalMatches === 1), "provider glob missed file");
	const temp = path.join(root, "result.md.tmp");
	await Bun.write(temp, "published");
	check((await Bun.file(temp).slice(0, 1).arrayBuffer()).byteLength === 1, "artifact verification read failed");
	await fs.rename(temp, path.join(root, "result.md"));

	const entered = Promise.withResolvers();
	const stalled = {
		nativeLocalPaths: true,
		handler: async () => {
			entered.resolve();
			await Promise.withResolvers().promise;
			return { local: fixture };
		},
	};
	const controller = new AbortController();
	const cancelled = grep({ pattern: "^# ", path: "skill://pending/SKILL.md", filesystem: stalled, signal: controller.signal });
	await entered.promise;
	controller.abort();
	const abortError = await cancelled.then(() => null, error => error);
	check(abortError?.name === "AbortError", "cancelled search: " + abortError);
	// The native deadline against a provider Promise that never settles.
	const timeout = await grep({ pattern: "^# ", path: "skill://pending/SKILL.md", filesystem: stalled, timeoutMs: 50 })
		.then(() => null, error => error);
	check(String(timeout).includes("Aborted: Timeout"), "timed-out search: " + timeout);
	check(await fs.readFile(path.join(root, "result.md"), "utf8") === "published", "artifact not published");
	console.log("ok");
} finally {
	await fs.rm(root, { recursive: true, force: true });
}
`;
			const { stdout, stderr, exitCode } = await evalScript(script, {
				env: { ...process.env, UV_THREADPOOL_SIZE: "4" },
				killAfterMs: 6_000,
			});
			expect({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode }).toEqual({
				stdout: "ok",
				stderr: "",
				exitCode: 0,
			});
		}, 10_000);

		it("delivers a completed result after the JS thread resumes past its deadline", async () => {
			const pending = grep({ pattern: "TODO", path: testDir, timeoutMs: 1_000 });
			blockJs(1_200);
			await expect(pending).resolves.toMatchObject({ totalMatches: 1 });
		});

		it("discards a completed result when an AbortSignal fires before settlement", async () => {
			const controller = new AbortController();
			const pending = grep({ pattern: "TODO", path: testDir, timeoutMs: 5_000, signal: controller.signal });
			blockJs(100);
			controller.abort();
			await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		});

		it("handles literal function-call text with parentheses", async () => {
			const result = await grep({ pattern: "hello(", path: testDir });
			expect(result.totalMatches).toBe(1);
			expect(result.matches.map(match => match.line.trim())).toEqual(["export function hello() {"]);
		});

		it("respects glob patterns and treats an unknown type filter as a strict extension filter", async () => {
			// "Test" in title + "test" in body.
			expect((await grep({ pattern: "test", path: testDir, glob: "*.md", ignoreCase: true })).totalMatches).toBe(2);
			const unknownType = await grep({ pattern: "return", path: testDir, type: "definitelynotatype" });
			expect(unknownType).toMatchObject({ totalMatches: 0, filesWithMatches: 0 });
		});

		it("counts files instead of line matches in filesWithMatches mode", async () => {
			const dir = tempDir("natives-grep-files-");
			await Bun.write(path.join(dir, "one.ts"), "return 1;\nreturn 2;\n");
			await Bun.write(path.join(dir, "two.ts"), "return 3;\n");
			const result = await grep({ pattern: "return", path: dir, mode: GrepOutputMode.FilesWithMatches });
			expect(result).toMatchObject({ totalMatches: 2, filesWithMatches: 2 });
			expect(result.matches.map(match => path.basename(match.path)).sort()).toEqual(["one.ts", "two.ts"]);
		});

		it("caps matches at maxCountPerFile when the path is a single file", async () => {
			// Regression: only directory walks applied the cap, so one hot file returned the whole global budget.
			const hot = path.join(tempDir("natives-grep-cap-"), "hot.txt");
			await Bun.write(hot, Array.from({ length: 50 }, (_, i) => `needle ${i}`).join("\n"));
			const result = await grep({
				pattern: "needle",
				path: hot,
				mode: GrepOutputMode.Content,
				maxCount: 40,
				maxCountPerFile: 5,
			});
			expect(result.matches).toHaveLength(5);
			expect(result).toMatchObject({ limitReached: true, filesWithMatches: 1 });
		});

		it("streams matches through onMatches in bounded batches instead of returning them", async () => {
			const dir = tempDir("natives-grep-stream-");
			for (let i = 0; i < 8; i++) await Bun.write(path.join(dir, `dense-${i}.txt`), "alpha beta\n".repeat(5_000));
			await Bun.write(path.join(dir, "quiet.txt"), "nothing here\n");
			const batchSizes: number[] = [];
			const perFile: Record<string, number> = {};
			const result = await grep({
				pattern: "beta",
				path: dir,
				onMatches: matches => {
					batchSizes.push(matches.length);
					for (const match of matches) perFile[match.path] = (perFile[match.path] ?? 0) + 1;
				},
			});
			// Every batch has run by the time the promise settles.
			expect(result).toMatchObject({ totalMatches: 40_000, filesWithMatches: 8, filesSearched: 9, matches: [] });
			expect(Math.max(...batchSizes)).toBeLessThanOrEqual(1_024);
			expect(perFile).toEqual(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`dense-${i}.txt`, 5_000])));
		});

		it("rejects the search with the error an onMatches callback throws", async () => {
			const failure = new Error("consumer failed");
			const onMatches = () => {
				throw failure;
			};
			await expect(grep({ pattern: "TODO", path: testDir, onMatches })).rejects.toBe(failure);
		});

		it("respects .gitignore by default, allows opting out, and keeps hidden filtering without it", async () => {
			const dir = tempDir("natives-grep-gitignore-");
			await fs.mkdir(path.join(dir, ".git"));
			await Bun.write(path.join(dir, ".gitignore"), "ignored.ts\n.hidden-ignored.ts\n");
			await Bun.write(path.join(dir, "ignored.ts"), "TOKEN\n");
			await Bun.write(path.join(dir, ".hidden-ignored.ts"), "TOKEN\n");
			const found = async (options: { gitignore?: boolean; hidden?: boolean }) =>
				(await grep({ pattern: "TOKEN", path: dir, ...options })).matches.map(match => path.basename(match.path));

			expect(await found({})).toEqual([]);
			expect(await found({ gitignore: false, hidden: false })).toEqual(["ignored.ts"]);
			expect((await found({ gitignore: false, hidden: true })).sort()).toEqual([".hidden-ignored.ts", "ignored.ts"]);
		});

		it.skipIf(process.platform === "win32" || !Bun.which("mkfifo"))(
			"skips FIFOs in a directory walk and finds nothing in a FIFO path, without blocking",
			async () => {
				const dir = tempDir("natives-grep-fifo-");
				await Bun.write(path.join(dir, "match.txt"), "FIFO_TOKEN in regular file\n");
				const fifo = path.join(dir, "ignored.fifo");
				expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
				const search = (target: string) =>
					Promise.race([
						grep({ pattern: "FIFO_TOKEN", path: target, gitignore: false }),
						Bun.sleep(2000).then(() => "hung" as const),
					]);

				const walked = await search(dir);
				if (walked === "hung") throw new Error("grep blocked on a FIFO in a directory walk");
				expect(walked.totalMatches).toBe(1);
				expect(walked.matches.map(match => path.basename(match.path))).toEqual(["match.txt"]);
				expect(await search(fifo)).toMatchObject({ totalMatches: 0, filesWithMatches: 0, matches: [] });
			},
		);
	});

	it("fuzzyFind matches abbreviated queries across separators", async () => {
		const result = await fuzzyFind({ query: "histsr", path: testDir, hidden: true, gitignore: true, maxResults: 20 });
		expect(result.matches.some(match => match.path === "history-search.ts")).toBe(true);
	});

	describe("glob", () => {
		it("finds files matching a pattern or a file type, and skips scan work for maxResults 0", async () => {
			const ts = await glob({ pattern: "*.ts", path: testDir });
			expect(ts.totalMatches).toBe(3);
			expect(ts.matches.every((match: GlobMatch) => match.path.endsWith(".ts"))).toBe(true);
			expect((await glob({ pattern: "*", path: testDir, fileType: FileType.File })).totalMatches).toBe(4);
			expect(await glob({ pattern: "**/*", path: testDir, maxResults: 0 })).toMatchObject({
				totalMatches: 0,
				matches: [],
			});
		});

		it("streams sorted callbacks for entries admitted to the bounded top-n heap", async () => {
			const dir = tempDir("natives-glob-limit-");
			const fileCount = 40;
			const maxResults = 5;
			const baseMs = Date.now() - fileCount * 2_000;
			for (let i = 0; i < fileCount; i++) {
				const file = path.join(dir, `file-${String(i).padStart(2, "0")}.txt`);
				await Bun.write(file, `${i}\n`);
				const mtime = new Date(baseMs + i * 1_000);
				await fs.utimes(file, mtime, mtime);
			}
			const latestByPath = new Map<string, number>();
			const result = await glob(
				{ pattern: "**/*", path: dir, hidden: true, gitignore: false, sortByMtime: true, maxResults },
				(error, match) => {
					if (error) throw error;
					if (!match?.path) return;
					latestByPath.set(match.path, Math.max(latestByPath.get(match.path) ?? -Infinity, match.mtime ?? 0));
				},
			);
			await Bun.sleep(10);
			expect(result.matches).toHaveLength(maxResults);
			expect(latestByPath.size).toBeGreaterThan(0);
			const reconstructed = [...latestByPath]
				.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
				.slice(0, maxResults)
				.map(([entry]) => entry)
				.sort();
			expect(reconstructed).toEqual(result.matches.map(match => match.path).sort());
		});
	});

	it("applies default and explicit tab widths in width, truncate and wrap", () => {
		expect(visibleWidth("a\tb", 3)).toBe(5);
		expect(visibleWidth("a\tb", 4)).toBe(6);
		expect(visibleWidth("a\tb", 2)).toBe(4);
		expect(truncateToWidth("\tfoo", 6, undefined, false, 4)).toBe("\tf…");
		expect(wrapTextWithAnsi("\tfoo", 4, 4)).toEqual(["\t", "foo"]);
	});

	describe("pty", () => {
		const options = (args: string[]) => ({
			application: process.execPath,
			args,
			cwd: testDir,
			timeoutMs: 5_000,
			cols: 80,
			rows: 24,
		});

		it("does not leak inherited IPC markers into shell or argv PTY children", async () => {
			const root = await fs.mkdtemp(path.join(os.tmpdir(), "pty-ipc-env-"));
			try {
				await Bun.write(
					path.join(root, "package.json"),
					JSON.stringify({ scripts: { probe: `${JSON.stringify(process.execPath)} probe.ts` } }),
				);
				await Bun.write(
					path.join(root, "probe.ts"),
					'await Bun.write("observed.json", JSON.stringify({ fd: process.env.NODE_CHANNEL_FD ?? null, mode: process.env.NODE_CHANNEL_SERIALIZATION_MODE ?? null, ordinary: process.env.OMP_PTY_PARENT, overlay: process.env.OMP_PTY_OVERLAY, posixAlias: process.env.node_channel_fd ?? null }));\n',
				);
				// Spawn env seeds native OS inheritance without mutating the test runner.
				// Bun.env writes only its JS map; Bun also hides IPC keys at startup.
				const fdKey = process.platform === "win32" ? "Node_Channel_Fd" : "NODE_CHANNEL_FD";
				const modeKey =
					process.platform === "win32" ? "Node_Channel_Serialization_Mode" : "NODE_CHANNEL_SERIALIZATION_MODE";
				const hostScript = `
					import * as path from "node:path";
					import { PtySession } from ${JSON.stringify(addonUrl)};
					const fdKey = process.platform === "win32" ? "Node_Channel_Fd" : "NODE_CHANNEL_FD";
					const modeKey = process.platform === "win32" ? "Node_Channel_Serialization_Mode" : "NODE_CHANNEL_SERIALIZATION_MODE";
					// Mirror the spawn-seeded IPC values only for the unchanged JS-map assertion.
					// These assignments do not deliver the native inherited environment.
					Bun.env[fdKey] = "3";
					Bun.env[modeKey] = "advanced";
					const options = {
						cwd: ${JSON.stringify(root)}, timeoutMs: 5000, cols: 80, rows: 24,
						env: { PATH: path.dirname(process.execPath) + path.delimiter + Bun.env.PATH, OMP_PTY_OVERLAY: "explicit-value" },
					};
					for (const backend of ["shell", "argv"]) {
						let rawEnv = "";
						const inspect = new PtySession();
						const onChunk = (error, chunk) => { if (error) throw error; rawEnv += chunk; };
						const inspected = backend === "shell"
							? await inspect.start({ ...options, shell: process.platform === "win32" ? "cmd.exe" : "sh", command: process.platform === "win32" ? "set" : "env" }, onChunk)
							: await inspect.startArgv({ ...options, application: process.platform === "win32" ? "cmd.exe" : "env", args: process.platform === "win32" ? ["/c", "set"] : [] }, onChunk);
						if (inspected.exitCode !== 0) throw new Error("PTY environment probe failed");
						const inheritedMarkers = rawEnv.split(String.fromCharCode(10))
							.map(line => line.trim().split("=")[0])
							.map(key => process.platform === "win32" ? key.toUpperCase() : key)
							.filter(key => key === "NODE_CHANNEL_FD" || key === "NODE_CHANNEL_SERIALIZATION_MODE");
						const session = new PtySession();
						const result = backend === "shell"
							? await session.start({ ...options, shell: process.platform === "win32" ? "cmd.exe" : "sh", command: JSON.stringify(process.execPath) + " run --silent probe" })
							: await session.startArgv({ ...options, application: process.execPath, args: ["run", "--silent", "probe"] });
						if (result.exitCode !== 0 || result.timedOut || result.cancelled) throw new Error(JSON.stringify({ backend, result }));
						const observed = await Bun.file(${JSON.stringify(path.join(root, "observed.json"))}).json();
						console.log(JSON.stringify({ backend, observed, inheritedMarkers, hostFd: Bun.env[fdKey], hostMode: Bun.env[modeKey] }));
					}
				`;
				const host = Bun.spawn([process.execPath, "-e", hostScript], {
					cwd: root,
					env: {
						...filterChildShellEnv(Bun.env, root),
						[fdKey]: "3",
						[modeKey]: "advanced",
						OMP_PTY_PARENT: "ordinary-parent-value",
						...(process.platform === "win32" ? {} : { node_channel_fd: "ordinary-posix-alias" }),
					},
					stdout: "pipe",
					stderr: "pipe",
					signal: AbortSignal.timeout(20_000),
				});
				const [stdout, stderr] = await Promise.all([
					new Response(host.stdout).text(),
					new Response(host.stderr).text(),
				]);
				expect({ exitCode: await host.exited, stderr }).toEqual({ exitCode: 0, stderr: "" });
				const observed = {
					fd: null,
					mode: null,
					ordinary: "ordinary-parent-value",
					overlay: "explicit-value",
					posixAlias: process.platform === "win32" ? null : "ordinary-posix-alias",
				};
				expect(Bun.JSONL.parse(stdout.trim())).toEqual([
					{ backend: "shell", observed, inheritedMarkers: [], hostFd: "3", hostMode: "advanced" },
					{ backend: "argv", observed, inheritedMarkers: [], hostFd: "3", hostMode: "advanced" },
				]);
			} finally {
				await fs.rm(root, { recursive: true, force: true });
			}
		});
		it("passes executable arguments without shell quoting", async () => {
			const script = path.join(testDir, "pty-argv.ts");
			const expected = ["argument with spaces", 'quote"inside', "backslash\\end"];
			await Bun.write(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n');
			let output = "";
			const result = await new PtySession().startArgv(options([script, ...expected]), (error, chunk) => {
				if (error) throw error;
				output += chunk;
			});
			expect(result).toMatchObject({ exitCode: 0, timedOut: false });
			// ConPTY interleaves terminal negotiation (CSI, OSC title) with the payload. The OSC body match is
			// non-greedy: `[^\u0007]` also matches ESC, so a greedy run would eat past an `ESC \` terminator.
			const payload = output
				.replace(/\u001b\][^\u0007]*?(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
				.trim();
			expect(JSON.parse(payload)).toEqual(expected);
		});

		it("reports the child PID as soon as the PTY process starts", async () => {
			const session = new PtySession();
			const started = Promise.withResolvers<number>();
			const run = session.startArgv(options(["-e", "process.stdin.resume()"]), undefined, (error, pid) =>
				error ? started.reject(error) : started.resolve(pid),
			);
			const pid = await started.promise;
			expect(pid).toBeGreaterThan(0);
			expect(process.kill(pid, 0)).toBe(true);
			session.kill();
			expect((await run).cancelled).toBeTrue();
		});

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request" || process.platform === "win32")(
			"keeps a fast PTY child blocked while onChunk is stalled and still delivers every byte",
			async () => {
				const blockBytes = 64 * 1024;
				const blocks = 80;
				const script = path.join(testDir, "pty-slow-consumer.ts");
				await Bun.write(
					script,
					`const block = Buffer.alloc(${blockBytes}, 0x78);\nfor (let i = 0; i < ${blocks}; i++) process.stdout.write(block);\nprocess.stdout.write("END\\n");\n`,
				);
				let pid = 0;
				let aliveDuringStall: boolean | undefined;
				let output = "";
				const result = await new PtySession().startArgv(
					{ ...options([script]), timeoutMs: 30_000, cols: 400 },
					(_error, chunk) => {
						output += chunk;
						if (aliveDuringStall !== undefined || !output.includes("x")) return;
						const until = Date.now() + 400;
						while (Date.now() < until) {}
						aliveDuringStall = pid > 0 && process.kill(pid, 0);
					},
					(_error, childPid) => {
						pid = childPid;
					},
				);
				expect(result).toMatchObject({ timedOut: false, cancelled: false, exitCode: 0 });
				expect(aliveDuringStall).toBe(true);
				expect(output.split("x").length - 1).toBe(blockBytes * blocks);
				expect(output).toContain("END");
			},
		);

		it.skipIf(process.platform === "win32" || !Bun.which("bash"))(
			"times out detached background workloads without hanging",
			async () => {
				const session = new PtySession();
				try {
					const outcome = await Promise.race([
						session.start({
							command: 'bash -lc "set -m; sleep 30 & disown; sleep 30"',
							cwd: testDir,
							timeoutMs: 150,
							cols: 120,
							rows: 40,
						}),
						Bun.sleep(4000).then(() => "hang" as const),
					]);
					expect(outcome).toMatchObject({ timedOut: true });
				} finally {
					try {
						session.kill(); // throws once the session already ended
					} catch {}
				}
			},
		);
	});

	describe.skipIf(process.platform === "win32")("shell timeout", () => {
		it.each([
			[
				"background workloads without leaving delayed writers behind",
				"{ sleep 0.15; echo done > M; } & sleep 10",
				500,
			],
			["workloads that ignore SIGTERM by sending SIGKILL", "trap '' TERM; sleep 0.3; echo done > M", 600],
		])("stops %s", async (_label, command, settleMs) => {
			const marker = path.join(tempDir("natives-shell-timeout-"), "marker.txt");
			const result = await executeShell({
				command: command.replace("M", `'${marker.replace(/'/g, "'\\''")}'`),
				cwd: testDir,
				timeoutMs: 50,
			});
			expect(result.timedOut).toBe(true);
			await Bun.sleep(settleMs);
			expect(await Bun.file(marker).exists()).toBe(false);
		});
	});

	it("pdfToMarkdown isolates blocking conversion from later JavaScript buffer mutation", async () => {
		const input = textPdf("Copied PDF bytes");
		const conversion = pdfToMarkdown(input);
		input.fill(0);
		const result = await conversion;
		expect(result.pageCount).toBe(1);
		expect(result.markdown).toContain("Copied PDF bytes");
	});

	describe("renderHtml", () => {
		// Golden stdout from stock Lynx 2.9.3: -stdin -dump -nolist -width 250 -assume_charset=utf-8
		// -display_charset=utf-8. `hidden: "all"` mirrors Lynx, which renders content CSS would hide.
		// One deliberate deviation: `<math>` content is parsed as markup (Lynx prints it raw), so
		// lynx-layout expects `x²` where Lynx shows `x<sup>2</sup>`.
		const lynx = (html: string) => renderHtml(html, { format: "text", mode: "full", hidden: "all" });
		const markdown = (html: string, options: Partial<RenderHtmlOptions> = {}) =>
			renderHtml(html, { format: "markdown", mode: "full", ...options });
		const wide = "界".repeat(239);

		it.each([
			// Headings, lists, links, controls, image labels and plain tables are covered by the fixtures below.
			[
				"spanned table columns and omitted discretionary hyphens",
				'<table><tr><td rowspan="2">AB</td><td>One</td></tr><tr><td>Two</td></tr><tr><td>B</td><td>Three</td></tr></table><p>soft&shy;hyphen &shy; text.</p>',
				"    AB One\n       Two\n    B  Three\n\n   softhyphen  text.\n",
			],
			[
				// Lynx reserves three leading and six trailing columns in a paragraph.
				"the 250-column dump's paragraph margins and UTF-8 wrapping",
				`<p>${wide} x</p><p>${wide} xx</p>`,
				`   ${wide} x\n\n   ${wide}\n   xx\n`,
			],
		])("matches Lynx: %s", async (_label, html, expected) => {
			expect(await lynx(html)).toBe(expected);
		});

		it.each(["lynx-dump", "lynx-layout"])("renders the %s fixture", async fixture => {
			const [html, dump] = await Promise.all(
				["html", "txt"].map(ext => Bun.file(new URL(`./fixtures/${fixture}.${ext}`, import.meta.url)).text()),
			);
			expect(await lynx(html)).toBe(dump);
		});

		it("supports width, reader selection, and hidden-content options", async () => {
			const html = `<nav><a href="/home">Site nav</a></nav><article><h1>Title</h1><p>one two three four five</p><p>Second body paragraph.</p><div class="post-comments"><p>Reader comment</p></div><p style="display:none">Hidden note</p></article>`;
			const extracted = await renderHtml(html, { format: "text", mode: "auto", width: 20, hidden: "drop" });
			expect(extracted).toStartWith("       Title\n");
			expect(extracted).toContain("Second body");
			expect(extracted).not.toContain("Site nav");
			expect(extracted).not.toContain("Hidden note");
			expect(await renderHtml(html, { format: "text", mode: "full", hidden: "drop" })).not.toContain("Hidden note");
			expect(await renderHtml(html, { format: "text", mode: "full", hidden: "reachable" })).toContain("Hidden note");
		});

		it("converts headings, paragraphs, links, lists, code and tables to Markdown, omitting images only when asked", async () => {
			const out = await markdown(
				'<h1>Hello World</h1><p>This is a paragraph with <a href="https://example.com">a link</a>.</p><ul><li>Item 1</li><li>Item 2</li></ul><pre><code>const x = 42;</code></pre><table><tr><th>Key</th><th>Value</th></tr><tr><td>Longer</td><td>One</td></tr></table>',
			);
			for (const part of [
				"# Hello World",
				"This is a paragraph",
				"[a link](https://example.com)",
				"- Item 1",
				"- Item 2",
				"const x = 42;",
				"| Key | Value |",
				"| Longer | One |",
			]) {
				expect(out).toContain(part);
			}
			const image = '<p>Text with <img src="image.jpg" alt="pic"> image</p>';
			expect(await markdown(image)).toContain("pic");
			expect(await markdown(image, { images: false })).not.toContain("pic");
		});

		it("selects the marked article body and preserves formatted Markdown with reader mode", async () => {
			const out = await markdown(
				`<article><h1>Teaser heading</h1><p>Different story</p></article><div itemprop="articleBody"><h1>Actual article</h1><p>A <strong>bold phrase</strong> and a <a href="https://example.com/notes">link</a> are preserved.</p><p>The next paragraph proves the selected body keeps its structure.</p><div class="post-comments"><p>Article comment text</p></div></div>`,
				{ mode: "auto" },
			);
			for (const part of ["# Actual article", "**bold phrase**", "[link](https://example.com/notes)"]) {
				expect(out).toContain(part);
			}
			expect(out).not.toContain("Different story");
		});

		it("keeps collapsed sections only with hidden reachable, never template content", async () => {
			const html = `<main><h2>Product information</h2><button aria-expanded="false">Item details</button><div style="display:none"><p>Country of Origin: India</p></div><template><p>Template-only claim</p></template></main>`;
			const dropped = await markdown(html);
			const reachable = await markdown(html, { hidden: "reachable" });
			expect(dropped).toContain("Product information");
			expect(dropped).not.toContain("Country of Origin: India");
			expect(reachable).toContain("Country of Origin: India");
			expect(reachable).not.toContain("Template-only claim");
		});

		it("rejects an unknown hidden value", () => {
			const invalid = { hidden: "visible" } as unknown as RenderHtmlOptions;
			expect(() => renderHtml("<p>text</p>", invalid)).toThrow(/hidden/);
		});

		it("survives pathologically deep HTML", async () => {
			const script = `
import { renderHtml } from ${JSON.stringify(addonUrl)};
for (const [label, input] of [
	["balanced-div", "<div>".repeat(5_000) + "leaf" + "</div>".repeat(5_000)],
	["malformed-table", "<table><tr>" + "<td>leaf".repeat(20_000)],
]) {
	console.error("case=" + label);
	const pending = renderHtml(input, { format: "markdown", mode: "full" });
	if (typeof pending?.then !== "function") throw new TypeError("no Promise for " + label);
	const value = await pending.catch(() => "rejected");
	if (typeof value !== "string") throw new TypeError("non-string for " + label);
}
console.log("ok");
`;
			// The child may hang inside native code and never emit an event.
			const { stdout, stderr, exitCode } = await evalScript(script, { killAfterMs: 25_000 });
			expect({ exitCode, stdout: stdout.trim(), stderr }).toMatchObject({ exitCode: 0, stdout: "ok" });
		}, 30_000);
	});

	describe("PowerAssertion", () => {
		it("creates a stoppable handle, or fails in the bus/service vocabulary where the host has none", () => {
			let assertion: PowerAssertion;
			try {
				assertion = PowerAssertion.start({ reason: "omp-natives test" });
			} catch (error) {
				// A wrong export or a no-op stub fails with any other message.
				expect(String(error)).toMatch(/(system|session) bus|login1|screensaver|inhibit/i);
				return;
			}
			assertion.stop();
			assertion.stop();
		});

		it.skipIf(process.platform !== "linux" || !Bun.which("systemd-inhibit"))(
			"registers a login1 inhibitor for the handle's lifetime",
			() => {
				const reason = `omp-natives ${crypto.randomUUID()}`;
				const held = () =>
					Bun.spawnSync(["systemd-inhibit", "--list", "--no-pager"]).stdout.toString().includes(reason);
				let assertion: PowerAssertion;
				try {
					assertion = PowerAssertion.start({ reason, idle: true });
				} catch {
					return; // No system bus here; the failure vocabulary is covered above.
				}
				try {
					expect(held()).toBe(true);
				} finally {
					assertion.stop();
				}
				expect(held()).toBe(false);
			},
		);
	});

	describe("astMatch", () => {
		it("matches a pattern against an in-memory source string", async () => {
			const result = await astMatch({
				source: 'function greet() {\n\tconsole.log("hi");\n}',
				lang: "ts",
				patterns: ["console.log($MSG)"],
				strictness: AstMatchStrictness.Smart,
				includeMeta: true,
			});
			expect(result.totalMatches).toBe(1);
			expect(result.matches[0]?.text).toBe('console.log("hi")');
			expect(result.matches[0]?.metaVariables?.MSG).toBe('"hi"');
		});

		it("enforces metavariable equality within a pattern", async () => {
			const count = async (source: string) =>
				(await astMatch({ source, lang: "ts", patterns: ["if ($X) clearTimeout($X)"] })).totalMatches;
			expect(await count("if (x) clearTimeout(x);")).toBe(1);
			expect(await count("if (x) clearTimeout(y);")).toBe(0);
		});

		it("reports parse errors for incomplete source without throwing", async () => {
			const result = await astMatch({ source: "console.log(", lang: "ts", patterns: ["console.log($A)"] });
			expect(result.totalMatches).toBe(0);
			expect(result.parseErrors?.length).toBeGreaterThan(0);
		});

		it("rejects an empty language", async () => {
			await expect(astMatch({ source: "const a = 1;", lang: "  ", patterns: ["const $A = $B"] })).rejects.toThrow();
		});
	});
});
