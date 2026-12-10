import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { createTools, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import type { AstGrepToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/ast-grep";
import { astGrepPresenter } from "../../src/ui/tools/ast-grep";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { resultText, toolSession } from "../helpers/Ucodingagen5";

let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ast-grep-")));
});
afterEach(() => removeWithRetries(tempDir));

async function files(names: string[], content: string) {
	return Promise.all(
		names.map(async name => {
			const file = path.join(tempDir, name);
			await Bun.write(file, content);
			return file;
		}),
	);
}

async function createGrep(overrides?: Partial<ToolSession>) {
	const session = toolSession(tempDir, {
		hasUI: true,
		settings: Settings.isolated({ "edit.mode": "hashline", "astGrep.enabled": true, "tools.commands": false }),
		...overrides,
	});
	const tool = (await createTools(session, ["ast_grep"])).find(entry => entry.name === "ast_grep");
	if (!tool) throw new Error("ast_grep unavailable");
	return (params: Parameters<AstGrepTool["execute"]>[1]) =>
		tool.execute("ast-grep", params) as Promise<AgentToolResult<AstGrepToolDetails>>;
}

describe("ast_grep parse errors", () => {
	it.each([1, 21])("reports parse errors without mistaking the pattern for a file (input count %i)", async count => {
		const broken = "export function broken( { return 1; }";
		const names = Array.from({ length: count }, (_, i) => `broken-${i}.ts`);
		const [file] = await files(names, broken);
		const tool = await createGrep();
		const result = await tool({ pat: "someUnlikelyCall($A)", path: count === 1 ? file : tempDir });
		const text = resultText(result);
		expect(result.details?.matchCount).toBe(0);
		expect(result.details?.parseErrors).toHaveLength(Math.min(count, 20));
		if (count === 1) {
			expect(result.details?.parseErrors?.[0]).toContain(
				"broken-0.ts: parse error (syntax tree contains error nodes)",
			);
			expect(result.details?.parseErrors?.[0]).not.toContain("someUnlikelyCall($A):");
			expect(text).toContain("No matches found");
			expect(text).toContain("Parse issues mean the query may be mis-scoped");
			expect(text.match(/parse error \(syntax tree contains error nodes\)/g)).toHaveLength(1);
		} else {
			expect(result.details?.parseErrorsTotal).toBe(count);
			expect(text).toContain(`Parse issues (20 / ${count}):`);
		}
	});
	it("combines globbing from path and glob parameters", async () => {
		await files(
			[
				"packages/pkg-123/src/root.ts",
				"packages/pkg-123/src/nested/child.ts",
				"packages/pkg-123/src/ignore.js",
				"outside.ts",
			],
			"const providerOptions = {};\n",
		);
		const tool = await createGrep();
		const result = await tool({ pat: "providerOptions", path: `${tempDir}/packages/pkg-*/src/**/*.ts` });

		const text = resultText(result);
		const details = result.details;

		// Multi-level tree output: `# packages/pkg-…/src/`, `## root.ts#<hash>`, then a
		// nested `## nested/` directory with `### child.ts#<hash>` under it.
		expect(text).toMatch(/^## root\.ts#[0-9A-F]{4}/m);
		expect(text).toMatch(/^### child\.ts#[0-9A-F]{4}/m);
		expect(text).not.toContain("ignore.js");
		expect(text).not.toContain("outside.ts");
		expect(details?.matchCount).toBe(2);
		expect(details?.fileCount).toBe(2);
	});

	it("keeps multi-target results globally ordered and skip does not truncate match totals", async () => {
		await files(["a/a.ts", "z/z.ts"], "const sharedSymbol = 1;\n".repeat(8));
		const tool = await createGrep();
		const result = await tool({
			pat: "sharedSymbol",
			path: ["a", "z"].map(dir => path.join(tempDir, dir)).join(";"),
			skip: 8,
		});
		const text = resultText(result);
		const details = result.details;

		expect(details?.matchCount).toBe(16);
		expect(details?.limitReached).toBe(false);
		expect(text).toContain("z.ts");
		expect(text).not.toContain("a.ts");
	});

	it("gives the model and TUI the next page offset after normalizing skip", async () => {
		const filePath = path.join(tempDir, "page.ts");
		await Bun.write(filePath, Array.from({ length: 106 }, () => 'console.log("page");').join("\n"));
		const tool = await createGrep();

		const result = await tool({
			pat: 'console.log("page")',
			path: filePath,
			skip: 50.9,
		});
		const details = result.details;
		const modelText = resultText(result);
		expect(details?.limitReached).toBe(true);
		expect(details?.nextSkip).toBe(100);
		expect(modelText).toContain("skip=100");

		const view = astGrepPresenter.result!(
			result,
			{ expanded: true, isPartial: false, argsComplete: true, executionStarted: true },
			{
				pat: 'console.log("page")',
				skip: 50.9,
			},
		);
		// The terminal painter reads the same offset from `term` and shares the hint.
		expect(view?.term).toMatchObject({ nextSkip: 100 });
		const env = staticEnvironment(loadThemeSync("dark"));
		const body = createRoot(dispose => {
			try {
				return resolveChildren(view?.body)().map(node => describeTree(node, env));
			} finally {
				dispose();
			}
		});
		expect(JSON.stringify(body)).toContain("skip=100 for the next page");
	});

	it("parses PlusCal content through the tlaplus language aliases", async () => {
		const filePath = path.join(tempDir, "algo.tla");
		await Bun.write(
			filePath,
			"---- MODULE Algo ----\n(*--algorithm Demo\nvariables x = 0;\nbegin\n  x := x + 1;\nend algorithm;*)\n====\n",
		);
		const tool = await createGrep();

		const result = await tool({
			pat: "x",
			path: filePath,
			lang: "pluscal",
		});
		const details = result.details;
		expect(details?.matchCount).toBeGreaterThan(0);
	});

	it("skips unknown and extensionless files unless a language is explicitly selected", async () => {
		await files(["source.ts", "notes.unsupported", "extensionless"], "console.log(1);\n");
		const tool = await createGrep();

		const inferred = await tool({
			pat: "console.log($X)",
			path: tempDir,
		});
		expect(inferred.details).toMatchObject({ matchCount: 1, files: ["source.ts"] });

		const explicit = await tool({
			pat: "console.log($X)",
			path: tempDir,
			lang: "ts",
		});
		expect(explicit.details).toMatchObject({ matchCount: 3 });
		const details = explicit.details;
		expect([...(details?.files ?? [])].sort()).toEqual(["extensionless", "notes.unsupported", "source.ts"]);
	});

	it("forwards an explicit language to every multi-target branch", async () => {
		// `.h` infers as C, so only the explicit `cpp` override can match the
		// class pattern — and only if `runMultiTargetAstGrep` forwards `lang`
		// to each per-target `astGrep` call behind the `;` scope.
		const [header] = await files(
			["a/buffer.h", "b/buffer.h"],
			"class Buffer { public: int size() const { return 1; } };\n",
		);
		const tool = await createGrep();
		const cpp = { pat: "class Buffer", lang: "cpp" };
		expect((await tool({ ...cpp, path: header })).details?.matchCount).toBe(1);
		const result = await tool({ ...cpp, path: ["a", "b"].map(dir => path.join(tempDir, dir)).join(";") });
		const details = result.details;
		expect(details?.matchCount).toBe(2);
	});

	it("names explicit host and local:// file targets alongside directory targets", async () => {
		const artifactsDir = path.join(tempDir, "artifacts");
		const localOpts = { getArtifactsDir: () => artifactsDir, getSessionId: () => "ast-grep-files" };
		const localNoteUrl = "local://scratch/note.ts";
		const localDirChildUrl = "local://dir/nested.ts";
		const call = "legacyWrap(value, other)\n";
		const names = ["a/example.ts", "b/other.ts", "c/nested/child.ts"];
		const [examplePath, otherPath] = await files(names, call);
		for (const url of [localNoteUrl, localDirChildUrl]) await Bun.write(resolveLocalUrlToPath(url, localOpts), call);
		const tool = await createGrep(localOpts);
		const result = await tool({
			pat: "legacyWrap($A, $B)",
			path: [examplePath, otherPath, localNoteUrl, path.join(tempDir, "c"), "local://dir"].join(";"),
		});
		const details = result.details;
		const expected = [...names, localDirChildUrl, localNoteUrl];
		expect(details?.matchCount).toBe(5);
		expect([...(details?.files ?? [])].sort()).toEqual([...expected].sort());
		expect([...(details?.fileMatches ?? [])].sort((left, right) => left.path.localeCompare(right.path))).toEqual(
			[...expected].sort().map(filePath => ({ path: filePath, count: 1 })),
		);
	});
});

describe("ast_grep display output", () => {
	it("keeps a multi-line capture on one display row while the model reads it as written", async () => {
		const filePath = path.join(tempDir, "calls.ts");
		await Bun.write(filePath, "foo({\n  a: 1,\n\n  b: 2,\n});\nfoo(x);\n");

		const tool = await createGrep();
		const result = await tool({ pat: "foo($A)", path: filePath });

		// One row per code-frame line or capture block: a capture's own newlines (and its blank
		// line) would read as stray rows, or split the match from its file, in the rendered card.
		const display = (result.details?.displayContent ?? "").split("\n");
		expect(display.filter(line => line.startsWith("  meta: "))).toEqual([
			"  meta: A={   a: 1,   b: 2, }",
			"  meta: A=x",
		]);
		expect(display.every(line => /^[* ]\d+│/.test(line) || line.startsWith("  meta: "))).toBe(true);

		const text = resultText(result);
		expect(text).toContain("  meta: A={\n  a: 1,\n\n  b: 2,\n}");
	});
});

describe("ast_grep with rev", () => {
	it("matches AST patterns on another branch and rejects invalid rev or URLs", async () => {
		const runGit = (...args: string[]) => {
			const proc = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
			if (proc.exitCode !== 0) throw new Error(proc.stderr.toString("utf8"));
		};
		runGit("init", "-b", "main");
		runGit("config", "user.name", "Test User");
		runGit("config", "user.email", "test@example.com");
		await Bun.write(path.join(tempDir, "README.md"), "# Main\n");
		runGit("add", "README.md");
		runGit("commit", "-m", "initial");
		runGit("checkout", "-b", "feat/unified-selector");
		await Bun.write(path.join(tempDir, "feature.ts"), "export const feature = 1;\n");
		runGit("add", "feature.ts");
		runGit("commit", "-m", "feature");
		runGit("checkout", "main");

		const tool = await createGrep();
		const res = await tool({ pat: "export const $NAME = $VAL", rev: "feat/unified-selector" });
		expect(resultText(res)).toContain("feature.ts");
		expect(resultText(res)).toContain("NAME=feature, VAL=1");
		expect(res.details?.rev).toBe("feat/unified-selector");

		await expect(tool({ pat: "export const $NAME = $VAL", rev: "missing-rev" })).rejects.toThrow(
			"Git revision not found: missing-rev",
		);
		await expect(
			tool({ pat: "export const $NAME = $VAL", path: "local://*.ts", rev: "feat/unified-selector" }),
		).rejects.toThrow("Cannot combine `rev` with internal URL");
	});

	it("rejects delimited internal URLs like src;local://notes.md when rev is set", async () => {
		const runGit = (...args: string[]) => {
			const proc = Bun.spawnSync(["git", ...args], { cwd: tempDir, stdout: "pipe", stderr: "pipe" });
			if (proc.exitCode !== 0) throw new Error(proc.stderr.toString("utf8"));
		};
		runGit("init", "-b", "main");
		runGit("config", "user.name", "Test User");
		runGit("config", "user.email", "test@example.com");
		await fs.mkdir(path.join(tempDir, "src"), { recursive: true });
		await Bun.write(path.join(tempDir, "src/index.ts"), "export const a = 1;\n");
		runGit("add", ".");
		runGit("commit", "-m", "initial");
		runGit("checkout", "-b", "feat/delimited-url");
		await Bun.write(path.join(tempDir, "src/feat.ts"), "export const b = 2;\n");
		runGit("add", ".");
		runGit("commit", "-m", "feat");
		runGit("checkout", "main");

		const tool = await createGrep();
		await expect(
			tool({ pat: "export const $NAME = $VAL", path: "src;local://notes.md", rev: "feat/delimited-url" }),
		).rejects.toThrow("Cannot combine `rev` with internal URL");
	});
});
