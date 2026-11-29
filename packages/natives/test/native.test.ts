import { beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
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
	listWorkspace,
	macOSAutocorrectWord,
	macOSCheckSpelling,
	macOSSpellCheckerAvailable,
	MessageCounter,
	matchesKey,
	PowerAssertion,
	PtySession,
	parseKey,
	pdfToMarkdown,
	renderHtml,
	type RenderHtmlOptions,
	summarizeCode,
	supportsLanguage,
	ThinkingReplay,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "../native/index.js";

const addonUrl = new URL("../native/index.js", import.meta.url).href;

describe("macOS spelling", () => {
	it("reports platform capability and uses UTF-16 ranges", async () => {
		const nonsense = "qzxvplmokn";
		if (process.platform !== "darwin") {
			expect(macOSSpellCheckerAvailable()).toBeFalse();
			expect(await macOSCheckSpelling(nonsense)).toEqual([]);
			return;
		}

		expect(macOSSpellCheckerAvailable()).toBeTrue();
		expect(await macOSCheckSpelling(nonsense)).toContainEqual({ start: 0, length: nonsense.length });
	});
	it("returns only word spans, never the whole-string orthography result", async () => {
		if (process.platform !== "darwin") return;
		// With automatic language identification, checkString: also yields an
		// orthography result spanning the entire string; leaking it as a typo
		// range doubled editor text under the undercurl renderer.
		const text = "hello qzxvplmokn world ";
		expect(await macOSCheckSpelling(text)).toEqual([{ start: 6, length: 10 }]);
	});
	it("resolves language per word script for autocorrection", async () => {
		if (process.platform !== "darwin") return;
		// With automatic language identification, autocorrection should consult
		// the language matched by the text's orthography.
		const text = "Bonjour le monde, je suis recu";
		expect(await macOSAutocorrectWord(text, 26, 4)).toBe("reçu");
	});
	it("only corrects a word the spelling pass flags", async () => {
		if (process.platform !== "darwin") return;
		// `artifacts` is accepted by the pass, whose run dictionary is the generic
		// `en`; the word-level lookup used to fall back to the checker's preferred
		// language and propose `artefacts`, so the undercurl and the rewrite
		// contradicted each other on a Mac whose preferred English is British.
		expect(await macOSCheckSpelling("artifacts")).toEqual([]);
		expect(await macOSAutocorrectWord("artifacts", 0, 9)).toBeNull();
		expect(await macOSAutocorrectWord("alpha bravo\nartifacts ", 12, 9)).toBeNull();
		// A flagged word still gets its correction.
		expect(await macOSCheckSpelling("recieved")).not.toEqual([]);
		expect(await macOSAutocorrectWord("recieved ", 0, 8)).toBe("received");
	});
});

let testDir: string;

async function setupFixtures() {
	testDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-test-"));

	await fs.writeFile(
		path.join(testDir, "file1.ts"),
		`export function hello() {
    // TODO: implement
    return "hello";
}
`,
	);

	await fs.writeFile(
		path.join(testDir, "file2.ts"),
		`export function world() {
    // FIXME: fix this
    return "world";
}
`,
	);

	await fs.writeFile(
		path.join(testDir, "readme.md"),
		`# Test README

This is a test file.
`,
	);

	await fs.writeFile(path.join(testDir, "history-search.ts"), "export const historySearch = true;\n");
}

describe("countTokens", () => {
	it("counts native UTF-16 content without its N-API terminator and sums arrays", () => {
		expect(countTokens("hello world", Encoding.O200kBase)).toBe(2);
		expect(countTokens(["hello world", "hello world"], Encoding.O200kBase)).toBe(4);
	});

	it("round-trips every Encoding through the local addon", () => {
		for (const encoding of Object.values(Encoding)) {
			const n = countTokens("hello", encoding);
			expect(typeof n).toBe("number");
			expect(n).toBeGreaterThan(0);
		}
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

async function cleanupFixtures() {
	await fs.rm(testDir, { recursive: true, force: true });
}

function canCreateFifo() {
	return process.platform !== "win32" && Boolean(Bun.which("mkfifo"));
}

async function createFifo(fifoPath: string) {
	const process = Bun.spawn(["mkfifo", fifoPath], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const exitCode = await process.exited;
	if (exitCode === 0) {
		return;
	}

	throw new Error(await new Response(process.stderr).text());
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
	for (const offset of offsets) {
		document += `${offset.toString().padStart(10, "0")} 00000 n \n`;
	}
	document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(document);
}

describe("omp-natives", () => {
	beforeAll(async () => {
		await setupFixtures();
		return async () => {
			await cleanupFixtures();
		};
	});

	describe("summarize", () => {
		it("summarizes TypeScript function bodies", () => {
			const result = summarizeCode({
				path: "fixture.ts",
				code: "export function greet(name: string): string {\n\tconst clean = name.trim();\n\tconst label = clean || 'world';\n\treturn label.toUpperCase();\n}\n",
			});

			expect(result.parsed).toBe(true);
			expect(result.elided).toBe(true);
			expect(result.segments.map(segment => segment.kind)).toEqual(["kept", "elided", "kept"]);
			expect(result.segments[0].text).toBe("export function greet(name: string): string {");
			expect(result.segments[1].startLine).toBe(2);
			expect(result.segments[1].endLine).toBe(4);
			expect(result.segments[2].text).toBe("}");
		});

		it("summarizes Rust and Python bodies while preserving boundary lines", () => {
			const rust = summarizeCode({
				path: "fixture.rs",
				code: 'impl Greeter {\n\tfn greet(&self) -> String {\n\t\tlet name = "world";\n\t\tlet label = name.to_uppercase();\n\t\tformat!("hello {label}")\n\t}\n}\n',
			});
			const python = summarizeCode({
				path: "fixture.py",
				code: "class Greeter:\n    def greet(self, name: str) -> str:\n        clean = name.strip()\n        label = clean or 'world'\n        return f'hello {label}'\n",
			});

			expect(rust.elided).toBe(true);
			expect(rust.segments.map(segment => segment.text ?? "...").join("\n")).toContain("impl Greeter {\n...\n}");
			expect(python.elided).toBe(true);
			expect(python.segments[0].text).toContain("def greet");
			expect(python.segments.at(-1)?.text).toContain("return");
		});

		it("summarizes multiline literals and block comments", () => {
			const result = summarizeCode({
				path: "fixture.ts",
				code: "/*\n * line 1\n * line 2\n * line 3\n * line 4\n */\nexport const config = {\n\ta: 1,\n\tb: 2,\n\tc: 3,\n};\n",
			});

			expect(result.elided).toBe(true);
			expect(result.segments.filter(segment => segment.kind === "elided")).toHaveLength(2);
			expect(result.segments.map(segment => segment.text ?? "...").join("\n")).toContain("...\n */");
			expect(result.segments.map(segment => segment.text ?? "...").join("\n")).toContain(
				"export const config = {\n...\n};",
			);
		});

		it("falls back for unsupported or empty input", () => {
			const unsupported = summarizeCode({ path: "fixture.txt", code: "plain text\nwith lines\n" });
			const empty = summarizeCode({ path: "fixture.ts", code: "" });

			expect(unsupported.parsed).toBe(false);
			expect(unsupported.segments).toHaveLength(1);
			expect(unsupported.segments[0].text).toBe("plain text\nwith lines\n");
			expect(empty.parsed).toBe(false);
			expect(empty.segments).toHaveLength(0);
		});

		it("respects minBodyLines", () => {
			const code = "function small() {\n\treturn 1;\n}\n";
			expect(summarizeCode({ path: "fixture.ts", code }).elided).toBe(false);
			expect(summarizeCode({ path: "fixture.ts", code, minBodyLines: 3 }).elided).toBe(true);
		});
	});

	describe("highlight aliases", () => {
		it("recognizes Emacs Lisp aliases", () => {
			expect(supportsLanguage("emacs-lisp")).toBe(true);
			expect(supportsLanguage("elisp")).toBe(true);
		});

		it("highlights Julia via the vendored syntax", () => {
			// Julia is not in syntect's defaults; its syntax is vendored and folded
			// into the set. Assert it is actually present, not merely aliased — an
			// alias alone would let supportsLanguage report true while highlightCode
			// returns the source unchanged.
			expect(getSupportedLanguages()).toContain("Julia");
			expect(supportsLanguage("julia")).toBe(true);
			expect(supportsLanguage("jl")).toBe(true);

			const colors = {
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
			const out = highlightCode("function f(x)\n  return x + 1  # add\nend\n", "julia", colors);
			// Real highlighting wraps tokens in the supplied color sentinels.
			expect(out).toContain("<k>function");
			expect(out).toContain("<n>1");
			expect(out).toContain("<c> add");
		});

		it("highlights Zig via the vendored syntax", () => {
			expect(getSupportedLanguages()).toContain("Zig");
			expect(supportsLanguage("zig")).toBe(true);
			expect(supportsLanguage("zon")).toBe(true);

			const out = highlightCode('const std = @import("std");\n// greet\n', "zig", {
				comment: "<c>",
				keyword: "<k>",
				function: "<f>",
				variable: "<v>",
				string: "<s>",
				number: "<n>",
				type: "<t>",
				operator: "<o>",
				punctuation: "<p>",
			});
			expect(out).toContain("<k>const");
			expect(out).toContain('<s>"std"');
			expect(out).toContain("<c>// greet");
		});
	});

	describe("HighlightStream", () => {
		const colors = {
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

		it("chunked pushes are byte-identical to one-shot highlighting across multi-line state", () => {
			// The streaming Markdown renderer commits chunk-highlighted rows to
			// native scrollback and later repaints the block via highlightCode;
			// any divergence shows as a visible seam. The docstring spans the
			// chunk boundary, so this fails if parser state is not carried.
			const code = 'def f():\n    """doc\n    string"""\n    return 1\n';
			const whole = highlightCode(code, "python", colors);

			const stream = new HighlightStream("python", colors);
			expect(stream.supported).toBe(true);
			const chunked =
				stream.push("def f():\n") + stream.push('    """doc\n    string"""\n') + stream.push("    return 1\n");
			expect(chunked).toBe(whole);
		});

		it("echoes input unchanged for an unresolved language", () => {
			const stream = new HighlightStream("no-such-lang", colors);
			expect(stream.supported).toBe(false);
			expect(stream.push("plain text\n")).toBe("plain text\n");
		});
	});

	describe("keys", () => {
		it("matches Ghostty's super+alt Backspace Kitty wire", () => {
			const ghosttyOptionBackspace = "\x1b[127;11u";

			expect(matchesKey(ghosttyOptionBackspace, "super+alt+backspace", true)).toBe(true);
			expect(matchesKey(ghosttyOptionBackspace, "alt+super+backspace", true)).toBe(true);
			expect(matchesKey(ghosttyOptionBackspace, "alt+backspace", true)).toBe(false);
			expect(parseKey(ghosttyOptionBackspace, true)).toBe("alt+super+backspace");
		});
	});

	describe("grep", () => {
		it("completes concurrent provider searches without starving pooled filesystem reads", async () => {
			const script = `
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { grep, glob } from ${JSON.stringify(addonUrl)};

const root = await fs.mkdtemp(path.join(os.tmpdir(), "natives-provider-pool-"));
try {
	const fixture = path.join(root, "SKILL.md");
	const temp = path.join(root, "result.md.tmp");
	const artifact = path.join(root, "result.md");
	await fs.writeFile(fixture, "# Heading\\nbody\\n");
	const filesystem = {
		nativeLocalPaths: true,
		handler: async (_error, request) => {
			await fs.stat(fixture);
			return { local: request.path === "skill://stall" ? root : fixture };
		},
	};
	const results = await Promise.all(Array.from({ length: 8 }, () =>
		grep({ pattern: "^# ", path: "skill://stall/SKILL.md", filesystem, timeoutMs: 2_000 })
	));
	if (results.some(result => result.totalMatches !== 1)) throw new Error("provider grep missed heading");
	const listings = await Promise.all(Array.from({ length: 8 }, () =>
		glob({ pattern: "*.md", path: "skill://stall", filesystem, timeoutMs: 2_000 })
	));
	if (listings.some(result => result.totalMatches !== 1)) throw new Error("provider glob missed file");
	await Bun.write(temp, "published");
	const readback = await Bun.file(temp).slice(0, 1).arrayBuffer();
	if (readback.byteLength !== 1) throw new Error("artifact verification read failed");
	await fs.rename(temp, artifact);
	const controller = new AbortController();
	const entered = Promise.withResolvers();
	const stalledFilesystem = {
		nativeLocalPaths: true,
		handler: async () => {
			entered.resolve();
			await Promise.withResolvers().promise;
			return { local: fixture };
		},
	};
	const cancelled = grep({
		pattern: "^# ",
		path: "skill://pending/SKILL.md",
		filesystem: stalledFilesystem,
		signal: controller.signal,
	});
	await entered.promise;
	controller.abort();
	try {
		await cancelled;
		throw new Error("cancelled search fulfilled");
	} catch (error) {
		if (error.name !== "AbortError") throw error;
	}
	// Exercise the native deadline against a provider Promise that cannot settle.
	try {
		await grep({ pattern: "^# ", path: "skill://pending/SKILL.md", filesystem: stalledFilesystem, timeoutMs: 50 });
		throw new Error("timed-out search fulfilled");
	} catch (error) {
		if (!String(error).includes("Aborted: Timeout")) throw error;
	}
	if (await fs.readFile(artifact, "utf8") !== "published") throw new Error("artifact not published");
	console.log("ok");
} finally {
	await fs.rm(root, { recursive: true, force: true });
}
`;
			const child = Bun.spawn([process.execPath, "--eval", script], {
				env: { ...process.env, UV_THREADPOOL_SIZE: "4" },
				stdout: "pipe",
				stderr: "pipe",
			});
			// A stuck native callback never reaches a JS timeout; kill the subprocess on regression.
			const timer = setTimeout(() => child.kill("SIGKILL"), 6_000);
			try {
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				expect({ stdout: stdout.trim(), stderr: stderr.trim(), exitCode }).toEqual({
					stdout: "ok",
					stderr: "",
					exitCode: 0,
				});
			} finally {
				clearTimeout(timer);
				if (child.exitCode === null) child.kill("SIGKILL");
			}
		}, 10_000);

		it("delivers a completed result after the JS thread resumes past its deadline", async () => {
			const pending = grep({
				pattern: "TODO",
				path: testDir,
				timeoutMs: 1_000,
			});
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_200);

			await expect(pending).resolves.toMatchObject({ totalMatches: 1 });
		});

		it("discards a completed result when an AbortSignal fires before settlement", async () => {
			const controller = new AbortController();
			const pending = grep({
				pattern: "TODO",
				path: testDir,
				timeoutMs: 5_000,
				signal: controller.signal,
			});
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
			controller.abort();

			await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		});

		it("should find patterns in files", async () => {
			const result = await grep({
				pattern: "TODO",
				path: testDir,
			});

			expect(result.totalMatches).toBe(1);
			expect(result.matches.length).toBe(1);
			expect(result.matches[0].line).toContain("TODO");
		});

		it("should handle literal function-call text with parentheses", async () => {
			const result = await grep({
				pattern: "hello(",
				path: testDir,
			});

			expect(result.totalMatches).toBe(1);
			expect(result.matches).toHaveLength(1);
			expect(result.matches[0].line).toContain("hello()");
		});

		it("should respect glob patterns", async () => {
			const result = await grep({
				pattern: "test",
				path: testDir,
				glob: "*.md",
				ignoreCase: true,
			});

			expect(result.totalMatches).toBe(2); // "Test" in title + "test" in body
		});

		it("counts files instead of line matches in filesWithMatches mode", async () => {
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-grep-files-"));
			try {
				await fs.writeFile(path.join(scopedDir, "one.ts"), "return 1;\nreturn 2;\n");
				await fs.writeFile(path.join(scopedDir, "two.ts"), "return 3;\n");

				const result = await grep({
					pattern: "return",
					path: scopedDir,
					mode: GrepOutputMode.FilesWithMatches,
				});

				expect(result.totalMatches).toBe(2);
				expect(result.filesWithMatches).toBe(2);
				expect(result.matches.map(match => path.basename(match.path)).sort()).toEqual(["one.ts", "two.ts"]);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("caps matches at maxCountPerFile when the path is a single file", async () => {
			// Regression: the cap reached only the directory walks, so naming one
			// explicit file dropped it and a hot file returned the whole global
			// budget.
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-grep-cap-"));
			try {
				const hot = path.join(scopedDir, "hot.txt");
				await fs.writeFile(hot, Array.from({ length: 50 }, (_, i) => `needle ${i}`).join("\n"));

				const result = await grep({
					pattern: "needle",
					path: hot,
					mode: GrepOutputMode.Content,
					maxCount: 40,
					maxCountPerFile: 5,
				});

				expect(result.matches).toHaveLength(5);
				expect(result.limitReached).toBe(true);
				expect(result.filesWithMatches).toBe(1);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("streams matches through onMatches in bounded batches instead of returning them", async () => {
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-grep-stream-"));
			try {
				const dense = "alpha beta\n".repeat(5_000);
				for (let i = 0; i < 8; i++) await Bun.write(path.join(scopedDir, `dense-${i}.txt`), dense);
				await Bun.write(path.join(scopedDir, "quiet.txt"), "nothing here\n");

				const batchSizes: number[] = [];
				const perFile = new Map<string, number>();
				const result = await grep({
					pattern: "beta",
					path: scopedDir,
					onMatches: matches => {
						batchSizes.push(matches.length);
						for (const match of matches) perFile.set(match.path, (perFile.get(match.path) ?? 0) + 1);
					},
				});

				// Every batch has run by the time the promise settles.
				expect(result).toMatchObject({ totalMatches: 40_000, filesWithMatches: 8, filesSearched: 9 });
				expect(result.matches).toEqual([]);
				expect(Math.max(...batchSizes)).toBeLessThanOrEqual(1_024);
				expect(Object.fromEntries(perFile)).toEqual(
					Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`dense-${i}.txt`, 5_000])),
				);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("rejects the search with the error an onMatches callback throws", async () => {
			const failure = new Error("consumer failed");
			await expect(
				grep({
					pattern: "TODO",
					path: testDir,
					onMatches: () => {
						throw failure;
					},
				}),
			).rejects.toBe(failure);
		});

		it("should treat unknown grep type filter as a strict extension filter", async () => {
			const result = await grep({
				pattern: "return",
				path: testDir,
				type: "definitelynotatype",
			});

			expect(result.totalMatches).toBe(0);
			expect(result.filesWithMatches).toBe(0);
		});

		it("should respect .gitignore by default and allow opting out", async () => {
			const scopedDir = path.join(testDir, "grep-gitignore-case");
			await fs.mkdir(scopedDir, { recursive: true });
			await fs.mkdir(path.join(scopedDir, ".git"), { recursive: true });
			await fs.writeFile(path.join(scopedDir, ".gitignore"), "ignored.ts\n");
			await fs.writeFile(path.join(scopedDir, "ignored.ts"), 'export const ignoredToken = "IGNORE_ME_TOKEN";\n');

			const defaultResult = await grep({
				pattern: "IGNORE_ME_TOKEN",
				path: scopedDir,
			});

			expect(defaultResult.totalMatches).toBe(0);
			expect(defaultResult.filesWithMatches).toBe(0);

			const includeIgnoredResult = await grep({
				pattern: "IGNORE_ME_TOKEN",
				path: scopedDir,
				gitignore: false,
			});

			expect(includeIgnoredResult.totalMatches).toBe(1);
			expect(includeIgnoredResult.matches.some(match => match.path.endsWith("ignored.ts"))).toBe(true);
		});

		it("should keep hidden filtering when gitignore is disabled", async () => {
			const scopedDir = path.join(testDir, "grep-hidden-gitignore-case");
			await fs.mkdir(scopedDir, { recursive: true });
			await fs.mkdir(path.join(scopedDir, ".git"), { recursive: true });
			await fs.writeFile(path.join(scopedDir, ".gitignore"), ".hidden-ignored.ts\n");
			await fs.writeFile(
				path.join(scopedDir, ".hidden-ignored.ts"),
				'export const hiddenIgnoredToken = "HIDDEN_IGNORE_TOKEN";\n',
			);

			const hiddenExcluded = await grep({
				pattern: "HIDDEN_IGNORE_TOKEN",
				path: scopedDir,
				gitignore: false,
				hidden: false,
			});

			expect(hiddenExcluded.totalMatches).toBe(0);

			const hiddenIncluded = await grep({
				pattern: "HIDDEN_IGNORE_TOKEN",
				path: scopedDir,
				gitignore: false,
				hidden: true,
			});

			expect(hiddenIncluded.totalMatches).toBe(1);
			expect(hiddenIncluded.matches.some(match => match.path.endsWith(".hidden-ignored.ts"))).toBe(true);
		});

		it("should skip FIFOs when searching a directory", async () => {
			if (!canCreateFifo()) {
				return;
			}

			const scopedDir = path.join(testDir, "grep-fifo-directory-case");
			const filePath = path.join(scopedDir, "match.txt");
			const fifoPath = path.join(scopedDir, "ignored.fifo");
			await fs.mkdir(scopedDir, { recursive: true });

			try {
				await fs.writeFile(filePath, "FIFO_TOKEN in regular file\n");
				await createFifo(fifoPath);

				const outcome = await Promise.race([
					grep({
						pattern: "FIFO_TOKEN",
						path: scopedDir,
						gitignore: false,
					}).then(result => ({ kind: "done" as const, result })),
					Bun.sleep(2000).then(() => ({ kind: "timeout" as const })),
				]);

				expect(outcome.kind).toBe("done");
				if (outcome.kind !== "done") {
					return;
				}

				expect(outcome.result.totalMatches).toBe(1);
				expect(outcome.result.matches).toHaveLength(1);
				expect(outcome.result.matches[0].path.endsWith("match.txt")).toBe(true);
				expect(outcome.result.matches.some(match => match.path.endsWith("ignored.fifo"))).toBe(false);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});

		it("should return no matches for a FIFO path", async () => {
			if (!canCreateFifo()) {
				return;
			}

			const scopedDir = path.join(testDir, "grep-fifo-direct-path-case");
			const fifoPath = path.join(scopedDir, "direct.fifo");
			await fs.mkdir(scopedDir, { recursive: true });

			try {
				await createFifo(fifoPath);

				const outcome = await Promise.race([
					grep({
						pattern: "FIFO_TOKEN",
						path: fifoPath,
						gitignore: false,
					}).then(result => ({ kind: "done" as const, result })),
					Bun.sleep(2000).then(() => ({ kind: "timeout" as const })),
				]);

				expect(outcome.kind).toBe("done");
				if (outcome.kind !== "done") {
					return;
				}

				expect(outcome.result.totalMatches).toBe(0);
				expect(outcome.result.filesWithMatches).toBe(0);
				expect(outcome.result.matches).toHaveLength(0);
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});
	});
	describe("fuzzyFind", () => {
		it("should match abbreviated fuzzy queries across separators", async () => {
			const result = await fuzzyFind({
				query: "histsr",
				path: testDir,
				hidden: true,
				gitignore: true,
				maxResults: 20,
			});

			expect(result.matches.some(match => match.path === "history-search.ts")).toBe(true);
		});
	});

	describe("find", () => {
		it("should find files matching pattern", async () => {
			const result = await glob({
				pattern: "*.ts",
				path: testDir,
			});

			expect(result.totalMatches).toBe(3);
			expect(result.matches.every((m: GlobMatch) => m.path.endsWith(".ts"))).toBe(true);
		});

		it("should filter by file type", async () => {
			const result = await glob({
				pattern: "*",
				path: testDir,
				fileType: FileType.File,
			});

			expect(result.totalMatches).toBe(4);
		});

		it("should avoid scan work when maxResults is zero", async () => {
			const result = await glob({
				pattern: "**/*",
				path: testDir,
				maxResults: 0,
			});

			expect(result.totalMatches).toBe(0);
			expect(result.matches).toHaveLength(0);
		});

		it("should stream sorted callbacks for entries admitted to the bounded top-n heap", async () => {
			const scopedDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-glob-limit-"));
			try {
				const fileCount = 40;
				const maxResults = 5;
				const baseMs = Date.now() - fileCount * 2_000;
				for (let i = 0; i < fileCount; i++) {
					const filePath = path.join(scopedDir, `file-${String(i).padStart(2, "0")}.txt`);
					await fs.writeFile(filePath, `${i}\n`);
					const mtime = new Date(baseMs + i * 1_000);
					await fs.utimes(filePath, mtime, mtime);
				}

				const streamed: GlobMatch[] = [];
				const result = await glob(
					{
						pattern: "**/*",
						path: scopedDir,
						hidden: true,
						gitignore: false,
						sortByMtime: true,
						maxResults,
					},
					(error, match) => {
						if (error) throw error;
						if (match?.path) streamed.push(match);
					},
				);

				await Bun.sleep(10);
				expect(result.matches).toHaveLength(maxResults);
				expect(streamed.length).toBeGreaterThan(0);
				expect(streamed.length).toBeLessThanOrEqual(fileCount);

				const latestByPath = new Map<string, number>();
				for (const match of streamed) {
					const previous = latestByPath.get(match.path) ?? -Infinity;
					latestByPath.set(match.path, Math.max(previous, match.mtime ?? 0));
				}
				const reconstructed = [...latestByPath.entries()]
					.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
					.slice(0, maxResults)
					.map(([entryPath]) => entryPath)
					.sort();
				expect(reconstructed).toEqual(result.matches.map(match => match.path).sort());
			} finally {
				await fs.rm(scopedDir, { recursive: true, force: true });
			}
		});
	});

	describe("listWorkspace", () => {
		it("returns tree entries and gitignored AGENTS.md files outside ignored directories", async () => {
			const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "natives-workspace-"));
			try {
				await fs.writeFile(path.join(workspaceDir, ".gitignore"), "ignored.txt\nsrc/AGENTS.md\nignored-dir/\n");
				await fs.writeFile(path.join(workspaceDir, "kept.ts"), "export const kept = true;\n");
				await fs.writeFile(path.join(workspaceDir, "ignored.txt"), "ignored\n");
				await fs.mkdir(path.join(workspaceDir, "src"), { recursive: true });
				await fs.writeFile(path.join(workspaceDir, "src", "AGENTS.md"), "src rules\n");
				await fs.writeFile(path.join(workspaceDir, "src", "main.ts"), "export const main = true;\n");
				await fs.mkdir(path.join(workspaceDir, "ignored-dir"), { recursive: true });
				await fs.writeFile(path.join(workspaceDir, "ignored-dir", "AGENTS.md"), "ignored rules\n");

				const result = await listWorkspace({
					path: workspaceDir,
					maxDepth: 3,
					gitignore: true,
					hidden: false,
					collectAgentsMd: true,
				});
				const entryPaths = result.entries.map(entry => entry.path);

				expect(result.truncated).toBe(false);
				expect(entryPaths).toContain("kept.ts");
				expect(entryPaths).toContain("src");
				expect(entryPaths).toContain("src/AGENTS.md");
				expect(entryPaths).toContain("src/main.ts");
				expect(entryPaths).not.toContain("ignored.txt");
				expect(entryPaths).not.toContain("ignored-dir");
				expect(entryPaths).not.toContain("ignored-dir/AGENTS.md");
				expect(result.agentsMdFiles).toEqual(["src/AGENTS.md"]);
			} finally {
				await fs.rm(workspaceDir, { recursive: true, force: true });
			}
		});
	});

	describe("text tab width", () => {
		it("uses default tab width and supports explicit overrides", () => {
			expect(visibleWidth("a\tb", 3)).toBe(5);
			expect(visibleWidth("a\tb", 4)).toBe(6);
			expect(visibleWidth("a\tb", 2)).toBe(4);
		});

		it("applies explicit tab width in truncate and wrap", () => {
			expect(truncateToWidth("\tfoo", 6, undefined, false, 4)).toBe("\tf…");
			expect(wrapTextWithAnsi("\tfoo", 4, 4)).toEqual(["\t", "foo"]);
		});
	});

	describe("pty", () => {
		it("passes executable arguments without shell quoting", async () => {
			const scriptPath = path.join(testDir, "pty-argv.ts");
			const expected = ["argument with spaces", 'quote"inside', "backslash\\end"];
			await Bun.write(scriptPath, 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n');
			const session = new PtySession();
			let output = "";
			let callbackError: Error | null = null;
			const result = await session.startArgv(
				{
					application: process.execPath,
					args: [scriptPath, ...expected],
					cwd: testDir,
					timeoutMs: 5_000,
					cols: 80,
					rows: 24,
				},
				(error, chunk) => {
					callbackError = error;
					output += chunk;
				},
			);

			expect(callbackError).toBeNull();
			expect(result.exitCode).toBe(0);
			expect(result.timedOut).toBeFalse();
			// ConPTY interleaves terminal negotiation with the child's own bytes
			// (`ESC[6n`, SGR reset, an OSC 0 title set, cursor show), so strip the
			// escape sequences before parsing the payload. The OSC body match is
			// non-greedy: `[^\u0007]` also matches ESC, so a greedy run would eat
			// past an ST (`ESC \`) terminator to the last one in the buffer,
			// over-stripping everything between two ST-terminated OSCs.
			const payload = output
				.replace(/\u001b\][^\u0007]*?(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
				.trim();
			expect(JSON.parse(payload)).toEqual(expected);
		});

		it("reports the child PID as soon as the PTY process starts", async () => {
			const session = new PtySession();
			const started = Promise.withResolvers<{ error: Error | null; pid: number }>();
			const run = session.startArgv(
				{
					application: process.execPath,
					args: ["-e", "process.stdin.resume()"],
					cwd: testDir,
					timeoutMs: 5_000,
					cols: 80,
					rows: 24,
				},
				undefined,
				(error, pid) => started.resolve({ error, pid }),
			);

			const spawned = await started.promise;
			let alive = false;
			try {
				process.kill(spawned.pid, 0);
				alive = true;
			} catch {}
			expect(spawned.error).toBeNull();
			expect(spawned.pid).toBeGreaterThan(0);
			expect(alive).toBeTrue();
			session.kill();
			expect((await run).cancelled).toBeTrue();
		});

		// Needs this PR's rust; PR CI loads the published natives leaf.
		it.skipIf(process.env.GITHUB_EVENT_NAME === "pull_request")(
			"keeps a fast PTY child blocked while onChunk is stalled and still delivers every byte",
			async () => {
				if (process.platform === "win32") {
					return;
				}

				const blockBytes = 64 * 1024;
				const blocks = 80;
				const scriptPath = path.join(testDir, "pty-slow-consumer.ts");
				await Bun.write(
					scriptPath,
					`const block = Buffer.alloc(${blockBytes}, 0x78);\n` +
						`for (let i = 0; i < ${blocks}; i++) process.stdout.write(block);\n` +
						`process.stdout.write("END\\n");\n`,
				);

				const session = new PtySession();
				let pid = 0;
				let stalled = false;
				let aliveDuringStall = false;
				let output = "";
				const result = await session.startArgv(
					{
						application: process.execPath,
						args: [scriptPath],
						cwd: testDir,
						timeoutMs: 30_000,
						cols: 400,
						rows: 24,
					},
					(_error, chunk) => {
						output += chunk;
						if (stalled || !output.includes("x")) {
							return;
						}
						stalled = true;
						const until = Date.now() + 400;
						while (Date.now() < until) {}
						if (pid > 0) {
							try {
								process.kill(pid, 0);
								aliveDuringStall = true;
							} catch {}
						}
					},
					(_error, childPid) => {
						pid = childPid;
					},
				);

				expect(result.timedOut).toBe(false);
				expect(result.cancelled).toBe(false);
				expect(result.exitCode).toBe(0);
				expect(aliveDuringStall).toBe(true);
				expect(output.split("x").length - 1).toBe(blockBytes * blocks);
				expect(output.includes("END")).toBe(true);
			},
		);

		it("should time out detached background workloads without hanging", async () => {
			if (process.platform === "win32" || !Bun.which("bash")) {
				return;
			}

			const session = new PtySession();
			const started = Date.now();
			try {
				const outcome = await Promise.race([
					session
						.start(
							{
								command: 'bash -lc "set -m; sleep 30 & disown; sleep 30"',
								cwd: testDir,
								timeoutMs: 150,
								cols: 120,
								rows: 40,
							},
							undefined,
						)
						.then(result => ({ kind: "done" as const, result })),
					Bun.sleep(4000).then(() => ({ kind: "hang" as const })),
				]);

				expect(outcome.kind).toBe("done");
				if (outcome.kind !== "done") {
					return;
				}

				expect(outcome.result.timedOut).toBe(true);
				expect(Date.now() - started).toBeLessThan(4000);
			} finally {
				try {
					session.kill();
				} catch {}
			}
		});
	});

	describe("shell", () => {
		it("should time out background workloads without leaving delayed writers behind", async () => {
			if (process.platform === "win32") {
				return;
			}

			const markerPath = path.join(testDir, "shell-timeout-marker.txt");
			const markerEscaped = markerPath.replace(/'/g, "'\\''");
			await fs.rm(markerPath, { force: true });

			const result = await executeShell({
				command: `{ sleep 0.15; echo done > '${markerEscaped}'; } & sleep 10`,
				cwd: testDir,
				timeoutMs: 50,
			});

			expect(result.timedOut).toBe(true);

			await Bun.sleep(500);
			expect(await Bun.file(markerPath).exists()).toBe(false);
		});

		it("should SIGKILL workloads that ignore SIGTERM on timeout", async () => {
			if (process.platform === "win32") {
				return;
			}

			const markerPath = path.join(testDir, "shell-timeout-sigkill-marker.txt");
			const markerEscaped = markerPath.replace(/'/g, "'\\''");
			await fs.rm(markerPath, { force: true });

			const result = await executeShell({
				command: `trap '' TERM; sleep 0.3; echo done > '${markerEscaped}'`,
				cwd: testDir,
				timeoutMs: 50,
			});

			expect(result.timedOut).toBe(true);

			await Bun.sleep(600);
			expect(await Bun.file(markerPath).exists()).toBe(false);
		});
	});

	describe("pdfToMarkdown", () => {
		it("isolates blocking conversion from later JavaScript buffer mutation", async () => {
			const input = textPdf("Copied PDF bytes");
			const conversion = pdfToMarkdown(input);
			input.fill(0);

			const result = await conversion;

			expect(result.pageCount).toBe(1);
			expect(result.markdown).toContain("Copied PDF bytes");
		});
	});
	describe("renderHtml", () => {
		// Golden stdout from stock Lynx 2.9.3: -stdin -dump -nolist -width 250
		// -assume_charset=utf-8 -display_charset=utf-8. No binary needed in CI.
		// `hidden: "all"` mirrors Lynx, which renders content CSS would hide.
		it("matches Lynx heading alignment, list indentation, links and literal text", async () => {
			const html = `<head><title>Head only</title></head><body><nav><a href="/home">Site home</a></nav><h1>Release notes</h1><p>Visit <a href="https://example.test/">the <em>guide</em></a> for details &amp; examples.</p><ul><li>Linux</li><li>macOS<ul><li>Apple Silicon</li></ul></li></ul><pre>one
    two</pre><script>never visible</script></body>`;
			expect(await renderHtml(html, { format: "text", mode: "full", hidden: "all" })).toBe(
				`   Site home\n\n${" ".repeat(118)}Release notes\n\n   Visit the guide for details & examples.\n     * Linux\n     * macOS\n          + Apple Silicon\n\none\n    two\n`,
			);
		});

		it("matches browser controls, image labels and table column alignment", async () => {
			const html = `<h2>Controls</h2><p><q>Hello</q> x<sub>2</sub> x<sup>3</sup>. See <img src="/images/icon.png"> and <img alt="diagram" src="/d">.</p><form>Name<input size="8" value="Jane"><input type="checkbox" checked><select><option>Red</option><option selected>Blue</option></select></form><table><tr><th>Key</th><th>Value</th></tr><tr><td>Longer</td><td>One</td></tr></table>`;
			expect(await renderHtml(html, { format: "text", mode: "full", hidden: "all" })).toBe(
				'Controls\n\n   "Hello" x₂ x³. See [icon.png] and diagram .\n   Name ________ [X] [Blue]\n\n    Key   Value\n   Longer One\n',
			);
		});

		it.each(["lynx-dump", "lynx-layout"])("renders the %s fixture", async fixture => {
			const [html, dump] = await Promise.all(
				["html", "txt"].map(ext => Bun.file(new URL(`./fixtures/${fixture}.${ext}`, import.meta.url)).text()),
			);
			expect(await renderHtml(html, { format: "text", mode: "full", hidden: "all" })).toBe(dump);
		});

		it("preserves spanned table columns and omits discretionary hyphens", async () => {
			const html =
				'<table><tr><td rowspan="2">AB</td><td>One</td></tr><tr><td>Two</td></tr><tr><td>B</td><td>Three</td></tr></table><p>soft&shy;hyphen &shy; text.</p>';
			expect(await renderHtml(html, { format: "text", mode: "full", hidden: "all" })).toBe(
				"    AB One\n       Two\n    B  Three\n\n   softhyphen  text.\n",
			);
		});

		it("matches the 250-column dump's paragraph margins and UTF-8 wrapping", async () => {
			// Lynx reserves three leading and six trailing columns in a paragraph.
			const prefix = "界".repeat(239);
			expect(
				await renderHtml(`<p>${prefix} x</p><p>${prefix} xx</p>`, { format: "text", mode: "full", hidden: "all" }),
			).toBe(`   ${prefix} x\n\n   ${prefix}\n   xx\n`);
		});

		it("supports width, reader selection, and hidden-content options", async () => {
			const html = `<nav><a href="/home">Site nav</a></nav><article><h1>Title</h1><p>one two three four five</p><p>Second body paragraph.</p><div class="post-comments"><p>Reader comment</p></div><p style="display:none">Hidden note</p></article>`;
			const extracted = await renderHtml(html, { format: "text", mode: "auto", width: 20, hidden: "drop" });
			expect(extracted.startsWith("       Title\n")).toBe(true);
			expect(extracted).toContain("Second body");
			expect(extracted).not.toContain("Site nav");
			expect(extracted).not.toContain("Hidden note");
			expect(await renderHtml(html, { format: "text", mode: "full", hidden: "drop" })).not.toContain("Hidden note");
			expect(await renderHtml(html, { format: "text", mode: "full", hidden: "reachable" })).toContain("Hidden note");
		});

		it("converts headings, paragraphs, links, lists and code to Markdown", async () => {
			const html =
				'<h1>Hello World</h1><p>This is a paragraph with <a href="https://example.com">a link</a>.</p><ul><li>Item 1</li><li>Item 2</li></ul><pre><code>const x = 42;</code></pre>';
			const markdown = await renderHtml(html, { format: "markdown", mode: "full" });

			expect(markdown).toContain("# Hello World");
			expect(markdown).toContain("This is a paragraph");
			expect(markdown).toContain("[a link](https://example.com)");
			expect(markdown).toContain("- Item 1");
			expect(markdown).toContain("- Item 2");
			expect(markdown).toContain("const x = 42;");
		});

		it("converts a rectangular table to GFM", async () => {
			const html = "<table><tr><th>Key</th><th>Value</th></tr><tr><td>Longer</td><td>One</td></tr></table>";
			const markdown = await renderHtml(html, { format: "markdown", mode: "full" });

			expect(markdown).toContain("| Key | Value |");
			expect(markdown).toContain("| Longer | One |");
		});

		it("omits images only when asked", async () => {
			const html = '<p>Text with <img src="image.jpg" alt="pic"> image</p>';
			const withImages = await renderHtml(html, { format: "markdown", mode: "full" });
			const withoutImages = await renderHtml(html, { format: "markdown", mode: "full", images: false });

			expect(withImages).toContain("pic");
			expect(withoutImages).not.toContain("pic");
		});

		it("selects the marked article body and preserves formatted Markdown with reader mode", async () => {
			const html = `<article><h1>Teaser heading</h1><p>Different story</p></article>
<div itemprop="articleBody"><h1>Actual article</h1>
<p>A <strong>bold phrase</strong> and a <a href="https://example.com/notes">link</a> are preserved.</p>
<p>The next paragraph proves the selected body keeps its structure.</p>
<div class="post-comments"><p>Article comment text</p></div></div>`;

			const markdown = await renderHtml(html, { format: "markdown", mode: "auto" });

			expect(markdown).toContain("# Actual article");
			expect(markdown).toContain("**bold phrase**");
			expect(markdown).toContain("[link](https://example.com/notes)");
			expect(markdown).not.toContain("Different story");
		});

		it("keeps collapsed sections only with hidden reachable, never template content", async () => {
			const html = `<main>
<h2>Product information</h2>
<button aria-expanded="false">Item details</button>
<div style="display:none"><p>Country of Origin: India</p></div>
<template><p>Template-only claim</p></template>
</main>`;

			const dropped = await renderHtml(html, { format: "markdown", mode: "full" });
			const reachable = await renderHtml(html, { format: "markdown", mode: "full", hidden: "reachable" });

			expect(dropped).toContain("Product information");
			expect(dropped).not.toContain("Country of Origin: India");
			expect(reachable).toContain("Country of Origin: India");
			expect(reachable).not.toContain("Template-only claim");
		});

		it("rejects an unknown hidden value", () => {
			const invalid = { hidden: "visible" } as unknown as RenderHtmlOptions;
			expect(() => renderHtml("<p>text</p>", invalid)).toThrow(/hidden/);
		});

		it("should survive pathologically deep HTML", async () => {
			const script = `
import { renderHtml } from ${JSON.stringify(addonUrl)};

const cases = [
	{
		label: "balanced-div",
		input: "<div>".repeat(5_000) + "leaf" + "</div>".repeat(5_000),
	},
	{
		label: "malformed-table",
		input: "<table><tr>" + "<td>leaf".repeat(20_000),
	},
];

for (const { label, input } of cases) {
	console.error("case=" + label + ":start");
	const pending = renderHtml(input, { format: "markdown", mode: "full" });
	if (pending === null || typeof pending.then !== "function") {
		throw new TypeError("renderHtml did not return a Promise for " + label);
	}

	let rejected = false;
	let value;
	try {
		value = await pending;
	} catch {
		rejected = true;
	}
	if (!rejected && typeof value !== "string") {
		throw new TypeError("renderHtml fulfilled with a non-string for " + label);
	}
	console.error("case=" + label + ":done");
}

console.log("ok");
`;
			const child = Bun.spawn([process.execPath, "--eval", script], {
				stdout: "pipe",
				stderr: "pipe",
			});
			const pid = child.pid;
			let watchdogFired = false;
			// A real deadline is required because the child may hang inside native code and never emit an event.
			const timer = setTimeout(() => {
				if (child.exitCode === null) {
					watchdogFired = true;
					child.kill("SIGKILL");
				}
			}, 25_000);
			const exited = child.exited.finally(() => clearTimeout(timer));
			let stdout = "";
			let stderr = "";
			let exitCode: number | null = null;

			try {
				[stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
					exited,
				]);
			} finally {
				clearTimeout(timer);
			}

			if (watchdogFired || exitCode !== 0 || stdout.trim() !== "ok") {
				throw new Error(
					`deep HTML child failed: pid=${pid}, exitCode=${exitCode}, signalCode=${child.signalCode}, watchdogFired=${watchdogFired}, stderr=${stderr}`,
				);
			}
		}, 30_000);
	});

	describe("PowerAssertion", () => {
		it("should create a stoppable power assertion handle, or surface a descriptive bus/service failure where the host cannot provide one", () => {
			let assertion: PowerAssertion | undefined;
			try {
				assertion = PowerAssertion.start({ reason: "omp-natives test" });
			} catch (error) {
				// A host with no bus must fail in the documented bus/service vocabulary,
				// so a wrong export or a no-op stub fails on any other message.
				const message = error instanceof Error ? error.message : String(error);
				expect(message).toMatch(/(system|session) bus|login1|screensaver|inhibit/i);
				return;
			}
			assertion?.stop();
			assertion?.stop();
		});

		it.skipIf(process.platform !== "linux" || !Bun.which("systemd-inhibit"))(
			"registers a login1 inhibitor for the handle's lifetime",
			() => {
				const reason = `omp-natives ${crypto.randomUUID()}`;
				const held = (): boolean =>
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
			const same = await astMatch({
				source: "if (x) clearTimeout(x);",
				lang: "ts",
				patterns: ["if ($X) clearTimeout($X)"],
			});
			const diff = await astMatch({
				source: "if (x) clearTimeout(y);",
				lang: "ts",
				patterns: ["if ($X) clearTimeout($X)"],
			});
			expect(same.totalMatches).toBe(1);
			expect(diff.totalMatches).toBe(0);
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
