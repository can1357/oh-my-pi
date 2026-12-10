import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { GlobToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/glob";
import { postProcessToolResult } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { FileType } from "@oh-my-pi/pi-natives";
import { Settings } from "../../src/config/settings";
import type { ToolSession } from "../../src/tools";
import { GlobTool, type GlobToolInput } from "../../src/tools/glob";
import { findUniqueWorkspaceSuffixWithGlobForTest } from "../../src/tools/path-utils";
import { ToolAbortError, ToolError } from "../../src/tools/tool-errors";
import * as fs from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";

type GlobOptions = ConstructorParameters<typeof GlobTool>[1];

function globTool(options?: GlobOptions): GlobTool {
	const session: ToolSession = {
		cwd: process.cwd(),
		hasUI: false,
		settings: Settings.isolated({}),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
	};
	return new GlobTool(session, options);
}

function textOf(result: AgentToolResult<GlobToolDetails>): string {
	const first = result.content[0];
	return first?.type === "text" ? (first.text ?? "") : "";
}

/** Tracks whether `promise` has settled, without consuming its rejection. */
function settledFlag(promise: Promise<unknown>): () => boolean {
	let settled = false;
	const mark = () => {
		settled = true;
	};
	void promise.then(mark, mark);
	return () => settled;
}

describe("GlobTool.execute", () => {
	test.each(["/", "//", "/.", "/usr/..", "/usr/../**/*.ts"])("rejects root search path %s", async searchPath => {
		const error = await globTool()
			.execute("glob-root", { path: searchPath })
			.catch((cause: unknown) => cause);
		expect(error).toBeInstanceOf(ToolError);
		expect((error as Error).message).toStartWith("Refusing to search the filesystem root `/`");
	});

	test("rejects an undeclared argument instead of dropping it", async () => {
		await expect(globTool().execute("glob-glob-arg", { path: ".", glob: "*.ts" } as GlobToolInput)).rejects.toThrow(
			"glob has no `glob` argument; put the glob in `path`",
		);
	});

	test("rejects a caller abort during preparation without launching a native scan", async () => {
		const controller = new AbortController();
		const statStarted = Promise.withResolvers<void>();
		const releaseStat = Promise.withResolvers<void>();
		let nativeStarted = false;
		const tool = globTool({
			stat: async () => {
				statStarted.resolve();
				await releaseStat.promise;
				throw new Error("Released blocked stat");
			},
			nativeGlob: async () => {
				nativeStarted = true;
				return { matches: [], totalMatches: 0 };
			},
		});
		const execution = tool.execute("glob-preparation-abort", { path: "." }, controller.signal);
		await statStarted.promise;
		controller.abort();
		await expect(execution).rejects.toThrow("Aborted");
		releaseStat.resolve();
		await Bun.sleep(0);
		expect(nativeStarted).toBe(false);
	});

	test("does not finish a timeout until the native scan has stopped", async () => {
		const timeoutObserved = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let nativeSettled = false;
		const tool = globTool({
			timeoutMs: 100,
			nativeGlob: async options => {
				if (!(options.signal instanceof AbortSignal)) throw new Error("Missing native cancellation signal");
				options.signal.addEventListener("abort", () => timeoutObserved.resolve(), { once: true });
				await timeoutObserved.promise;
				await release.promise;
				nativeSettled = true;
				throw new Error("GenericFailure, Aborted: Timeout");
			},
		});
		const execution = tool.execute("glob-timeout-cleanup", { path: "." });
		const settled = settledFlag(execution);
		await timeoutObserved.promise;
		await Bun.sleep(0);
		expect(settled()).toBe(false);

		release.resolve();
		const result = await execution;
		expect(nativeSettled).toBe(true);
		expect(textOf(result)).toContain("Glob timed out after 0.1s");
	});

	test("waits for every native scan to settle before rejecting an abort", async () => {
		const controller = new AbortController();
		const allStarted = Promise.withResolvers<void>();
		const allAborted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let started = 0;
		let aborted = 0;
		let settledScans = 0;
		const tool = globTool({
			timeoutMs: 5000,
			nativeGlob: async options => {
				if (!(options.signal instanceof AbortSignal)) throw new Error("Missing native cancellation signal");
				const abortObserved = Promise.withResolvers<void>();
				options.signal.addEventListener(
					"abort",
					() => {
						if (++aborted === 2) allAborted.resolve();
						abortObserved.resolve();
					},
					{ once: true },
				);
				if (++started === 2) allStarted.resolve();
				await abortObserved.promise;
				await release.promise;
				settledScans += 1;
				throw new Error("GenericFailure, Aborted: Signal");
			},
		});
		const execution = tool.execute(
			"glob-abort-cleanup",
			{ path: `.; ${path.dirname(process.cwd())}` },
			controller.signal,
		);
		const settled = settledFlag(execution);
		await allStarted.promise;
		controller.abort();
		await allAborted.promise;
		await Bun.sleep(0);
		expect(settled()).toBe(false);

		release.resolve();
		await expect(execution).rejects.toBeInstanceOf(ToolAbortError);
		expect(settledScans).toBe(2);
	});

	test("suffix recovery rejects a caller abort after native completion", async () => {
		const controller = new AbortController();
		const nativeCompleted = Promise.withResolvers<void>();
		const releaseResult = Promise.withResolvers<void>();
		const execution = findUniqueWorkspaceSuffixWithGlobForTest(
			"target.ts",
			"/workspace",
			controller.signal,
			async () => {
				nativeCompleted.resolve();
				await releaseResult.promise;
				return { matches: [{ path: "nested/target.ts", fileType: FileType.File }], totalMatches: 1 };
			},
		);
		await nativeCompleted.promise;
		controller.abort();
		releaseResult.resolve();
		await expect(execution).rejects.toBeInstanceOf(ToolAbortError);
	});
});

describe("GlobTool hard-cap limit notice", () => {
	const files230 = Array.from({ length: 230 }, (_, i) => `file-${String(i).padStart(3, "0")}.txt`);

	/** Native scan that, like the real one, returns at most `maxResults` matches; records each budget it was given. */
	function globToolWith(files: string[], scanBudgets: (number | undefined)[] = []): GlobTool {
		return globTool({
			nativeGlob: async options => {
				scanBudgets.push(options.maxResults);
				return {
					matches: files
						.slice(0, options.maxResults)
						.map(file => ({ path: file, mtime: 0, fileType: FileType.File })),
					totalMatches: files.length,
				};
			},
		});
	}

	const limitNotice = (result: AgentToolResult<GlobToolDetails>) => formatOutputNotice(result.details?.meta);

	/** A clamp report naming the requested 400 and the effective 200, in that order. */
	const CLAMPED_FROM_400 = /\b400\b.*clamp.*\b200\b/i;

	test.each([
		{ name: "the default limit", options: {}, clamped: false },
		{ name: "limit 400", options: { limit: 400 }, clamped: true },
	])("caps a scan with $name at 200 without suggesting a larger limit", async ({ options, clamped }) => {
		const scanBudgets: (number | undefined)[] = [];
		const result = await globToolWith(files230, scanBudgets).execute("glob-cap", { path: ".", ...options });
		expect(scanBudgets).toEqual([200]);
		expect(result.details?.files).toHaveLength(200);
		expect(limitNotice(result)).toContain("200 results limit reached");
		expect(limitNotice(result)).not.toContain("Use limit=");
		expect(CLAMPED_FROM_400.test(limitNotice(result))).toBe(clamped);
	});

	test("does not disclose a clamp the results never reached", async () => {
		const result = await globToolWith(files230.slice(0, 50)).execute("glob-clamp-uncut", { path: ".", limit: 400 });
		expect(result.details?.files).toHaveLength(50);
		expect(limitNotice(result)).not.toMatch(/clamp/i);
	});

	test("keeps the clamp notice in the model-facing text when long paths overflow the output byte cap", async () => {
		const longNames = files230.map(file => `${"x".repeat(300)}-${file}`);
		const result = await globToolWith(longNames).execute("glob-clamp-long", { path: ".", limit: 400 });
		const processed = await postProcessToolResult(result, "glob");
		expect(result.details?.truncation?.truncated).toBe(true);
		expect(textOf(processed).split("\n").at(-1)).toMatch(CLAMPED_FROM_400);
	});

	test("below the cap the doubled suggestion is capped at the hard limit and stays usable", async () => {
		const result = await globToolWith(files230).execute("glob-below-cap", { path: ".", limit: 50, gitignore: false });
		expect(limitNotice(result)).toContain("[50 results limit reached. Use limit=100 for more]");
	});
});

describe("GlobTool custom backend contract", () => {
	test("keeps an explicit path when the pattern has no glob entries", async () => {
		for (const pattern of ["", "   ", "; ;"]) {
			const searchRoots: string[] = [];
			const tool = globTool({
				operations: {
					exists: () => true,
					glob: (_pattern, cwd) => {
						searchRoots.push(cwd);
						return [];
					},
				},
			});

			const args = { path: "src", pattern };
			const result = await tool.execute("glob-empty-pattern-scope", args);

			expect(searchRoots).toEqual([path.join(process.cwd(), "src")]);
			expect(result.details?.scopePath).toBe("src");
		}
	});

	test("rejects a pattern with no glob entries when no path is supplied", async () => {
		const tool = globTool({
			operations: {
				exists: () => true,
				glob: () => [],
			},
		});

		const args = { hidden: true, pattern: "; ;" };
		await expect(tool.execute("glob-empty-pattern-no-path", args)).rejects.toThrow(
			"`path` must contain non-empty globs or paths",
		);
	});

	test.each([
		// A custom backend is third-party code that can hang forever, in glob() or in exists() (a cold SSH round
		// trip): the call must return at the deadline, and an unanswered exists() must not read as a missing root.
		{ name: "glob() never settles", hangExists: false },
		{ name: "exists() never settles", hangExists: true },
	])("reports a timeout, not absence, when $name", async ({ hangExists }) => {
		let receivedSignal: AbortSignal | undefined;
		const tool = globTool({
			timeoutMs: 150,
			operations: {
				exists: () => (hangExists ? Promise.withResolvers<boolean>().promise : true),
				glob: (_pattern, _cwd, options) => {
					receivedSignal = options.signal;
					return hangExists ? ["src/kept.ts"] : Promise.withResolvers<string[]>().promise;
				},
			},
		});
		const started = Date.now();
		const result = await tool.execute("glob-custom-deadline", { path: "src/**/*.ts" });
		expect(Date.now() - started).toBeLessThan(3000);
		if (!hangExists) expect(receivedSignal?.aborted).toBe(true);
		expect(result.details?.timedOut).toBe(true);
		expect(textOf(result)).toContain("timed out");
		// A zero-match scan that died mid-walk is not proof of absence.
		expect(textOf(result)).not.toContain("No files found");
	});

	test("applies the caller's hidden and gitignore policy through the backend options", async () => {
		// The backend reads both flags as decisions: a field that never arrives (undefined) is not the caller's `false`.
		const corpus = ["hidden", "gitignored", "plain"].flatMap(kind =>
			[0, 1, 2].map(i => (kind === "hidden" ? `src/.hidden-${i}.ts` : `src/${kind}-${i}.ts`)),
		);
		const tool = globTool({
			operations: {
				exists: () => true,
				glob: (_pattern, _cwd, options) =>
					corpus.filter(
						p =>
							!(options.hidden === false && p.includes("/.")) &&
							!(options.gitignore !== false && p.includes("gitignored-")),
					),
			},
		});
		const result = await tool.execute("glob-custom-policy-flags", {
			path: "src/**/*.ts",
			hidden: false,
			gitignore: false,
		});
		expect(textOf(result)).not.toContain(".hidden-");
		expect(textOf(result)).toContain("gitignored-");
		expect(result.details?.fileCount).toBe(6);
	});

	test("applies the caller's result limit inside the custom backend", async () => {
		// The tool re-caps the returned array at its own limit (keeping the oldest), so the backend slices from the end:
		// only a backend that honored `options.limit` returns the newest seven.
		const corpus = Array.from({ length: 20 }, (_, i) => `src/file-${String(i).padStart(2, "0")}.ts`);
		const tool = globTool({
			operations: { exists: () => true, glob: (_pattern, _cwd, options) => corpus.slice(-options.limit) },
		});
		const result = await tool.execute("glob-custom-policy-limit", { path: "src/**/*.ts", limit: 7 });
		expect(textOf(result)).toContain("file-19.ts");
		expect(textOf(result)).not.toContain("file-06.ts");
		expect(result.details?.fileCount).toBe(7);
	});
});

describe("GlobTool with rev", () => {
	test("globs files from another branch while absent on disk and rejects invalid rev/URLs", async () => {
		using dir = TempDir.createSync("glob-rev-");
		const repoDir = dir.join("repo");
		await fs.mkdir(repoDir, { recursive: true });
		const runGit = (...args: string[]) => {
			const proc = Bun.spawnSync(["git", ...args], { cwd: repoDir, stdout: "pipe", stderr: "pipe" });
			if (proc.exitCode !== 0) throw new Error(proc.stderr.toString("utf8"));
		};
		runGit("init", "-b", "main");
		runGit("config", "user.name", "Test User");
		runGit("config", "user.email", "test@example.com");
		await Bun.write(path.join(repoDir, "README.md"), "# Main\n");
		runGit("add", "README.md");
		runGit("commit", "-m", "initial");
		runGit("checkout", "-b", "feat/unified-selector");
		await Bun.write(path.join(repoDir, "feature.ts"), "export const feature = 1;\n");
		runGit("add", "feature.ts");
		runGit("commit", "-m", "feature");
		runGit("checkout", "main");

		const session: ToolSession = {
			cwd: repoDir,
			hasUI: false,
			settings: Settings.isolated({}),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		};
		const tool = new GlobTool(session);
		const res = await tool.execute("glob-rev", { path: "*.ts", rev: "feat/unified-selector" });
		expect(textOf(res)).toContain("feature.ts");
		expect(res.details?.rev).toBe("feat/unified-selector");

		await expect(tool.execute("glob-bad-rev", { path: "*.ts", rev: "missing-rev" })).rejects.toThrow(
			"Git revision not found: missing-rev",
		);
		await expect(
			tool.execute("glob-url-rev", { path: "local://*.md", rev: "feat/unified-selector" }),
		).rejects.toThrow("Cannot combine `rev` with internal URL");
	});

	test("globs inside a committed symlink directory and symlink file at rev", async () => {
		using dir = TempDir.createSync("glob-rev-symlink-");
		const repoDir = dir.join("repo");
		await fs.mkdir(repoDir, { recursive: true });
		const runGit = (...args: string[]) => {
			const proc = Bun.spawnSync(["git", ...args], { cwd: repoDir, stdout: "pipe", stderr: "pipe" });
			if (proc.exitCode !== 0) throw new Error(proc.stderr.toString("utf8"));
		};
		runGit("init", "-b", "main");
		runGit("config", "user.name", "Test User");
		runGit("config", "user.email", "test@example.com");
		await Bun.write(path.join(repoDir, "README.md"), "# Main\n");
		runGit("add", "README.md");
		runGit("commit", "-m", "initial");
		runGit("checkout", "-b", "feat/symlinks");
		await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
		await Bun.write(path.join(repoDir, "src/target.ts"), "export const x = 1;\n");
		await fs.symlink("src", path.join(repoDir, "link_dir"));
		await fs.symlink("src/target.ts", path.join(repoDir, "link_file.ts"));
		runGit("add", ".");
		runGit("commit", "-m", "symlinks");
		runGit("checkout", "main");

		const session: ToolSession = {
			cwd: repoDir,
			hasUI: false,
			settings: Settings.isolated({}),
			getSessionFile: () => null,
			getSessionSpawns: () => null,
		};
		const tool = new GlobTool(session);
		const dirRes = await tool.execute("glob-rev-symlink-dir", { path: "link_dir/*.ts", rev: "feat/symlinks" });
		expect(textOf(dirRes)).toContain("# link_dir/");
		expect(textOf(dirRes)).toContain("target.ts");

		const fileRes = await tool.execute("glob-rev-symlink-file", { path: "link_file.ts", rev: "feat/symlinks" });
		expect(textOf(fileRes)).toContain("link_file.ts");
	});
});
