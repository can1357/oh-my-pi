import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { GhToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/github";
import {
	buildSearchDateQualifier,
	GithubTool,
	getOrFetchPrDiff,
	parsePrUnifiedDiff,
	parseSearchDateBound,
	resolveDefaultRepoMemoized,
} from "@oh-my-pi/pi-coding-agent/tools/gh";
import {
	parseIssueUrl,
	parsePullRequestUrl,
	tryResolveCurrentRepoFresh,
} from "@oh-my-pi/pi-coding-agent/tools/gh-common";
import { sanitizeRemoteName } from "@oh-my-pi/pi-coding-agent/tools/gh-pr-checkout";
import { getCached, putCached, resetForTests as resetGithubCache } from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { withRepoLock } from "@oh-my-pi/pi-coding-agent/utils/repo-lock";
import { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { hashPath, normalizePathForComparison, pathExists, removeWithRetries, spillFileName } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "../helpers/mock-scheduler-clock";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

// Isolate every `git` this file spawns (the local `runGit` and the impl's, which spreads `process.env`) from the
// host's configuration: LFS filters, signing, hooks, credential helpers or a custom default branch turn add/commit/
// push into prompts or failures. `XDG_CONFIG_HOME` would re-discover a global config, so it is cleared too.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_TERMINAL_PROMPT = "0";
process.env.GIT_ASKPASS = "true";
delete process.env.XDG_CONFIG_HOME;

function createSession(
	cwd = "/tmp/test",
	settings = Settings.isolated({ "github.enabled": true }),
	artifactsDir?: string,
): ToolSession {
	let nextArtifactId = 0;
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getArtifactsDir: () => artifactsDir ?? null,
		allocateOutputArtifact: artifactsDir
			? async () => {
					const id = String(nextArtifactId++);
					return { id, path: path.join(artifactsDir, spillFileName(id)) };
				}
			: undefined,
		getSessionSpawns: () => null,
		settings,
	};
}

const ghTool = (cwd?: string) => new GithubTool(createSession(cwd));

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	const first = result.content[0];
	return first?.type === "text" ? (first.text ?? "") : "";
}

/** Runs `params` through the tool's schema validation first, as a model tool call would. */
async function executeValidated(tool: GithubTool, id: string, args: Record<string, unknown>) {
	const request: ToolCall = { type: "toolCall", id, name: tool.name, arguments: args };
	return tool.execute(id, tool.parameters.assert(validateToolArguments(tool, request)));
}

const mockJson = (value: unknown) => vi.spyOn(github, "json").mockResolvedValue(value as never);

/** `gh api` argv of the spy's `index`th call. */
const argsOf = (spy: { mock: { calls: Array<unknown[]> } }, index = 0) =>
	(spy.mock.calls[index]?.[1] ?? []) as string[];

/** A `json` mock whose first call aborts `abort` so a run_watch stops after its first poll. */
function abortAfterFirstPoll(abort: AbortController, response: unknown) {
	return vi.spyOn(github, "json").mockImplementation((async () => {
		abort.abort();
		return response;
	}) as unknown as typeof github.json);
}

const mockCwdGit = () =>
	vi.spyOn(vcs, "git").mockReturnValue({
		currentBranch: async () => "main",
		headSha: async () => "c215f3a91217c215f3a91217c215f3a91217c215",
	} as unknown as VcsGitRepo);

function runSnapshot(repo: string, id: number, overrides: Record<string, unknown> = {}) {
	return {
		id,
		name: "CI",
		display_title: "run",
		status: "completed",
		conclusion: "success",
		head_branch: "main",
		created_at: "2026-06-05T10:00:00Z",
		updated_at: "2026-06-05T10:05:00Z",
		html_url: `https://github.com/${repo}/actions/runs/${id}`,
		...overrides,
	};
}

function runGit(cwd: string, args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test User",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test User",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (result.exitCode !== 0) {
		const detail =
			result.stderr.toString().trim() || result.stdout.toString().trim() || `exit code ${result.exitCode}`;
		throw new Error(`git ${args.join(" ")} failed: ${detail}`);
	}
	return result.stdout.toString().trim();
}

interface PrFixture {
	baseDir: string;
	repoRoot: string;
	originBare: string;
	forkBare: string;
	headRefName: string;
	headRefOid: string;
	otherRefName: string;
	otherRefOid: string;
}

// Building the fixture dominates setup: build one immutable template in `beforeAll` (bare clones instead of a push
// per branch), then copy an independent tree per test group with `fs.cp`.
let prFixtureTemplate: PrFixture | null = null;

async function buildPrFixtureTemplate(): Promise<PrFixture> {
	const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-tool-template-"));
	const repoRoot = path.join(baseDir, "repo");
	const originBare = path.join(baseDir, "origin.git");
	const forkBare = path.join(baseDir, "fork.git");
	const headRefName = "feature/contributor-fix";
	const otherRefName = "feature/another";
	const commitOn = async (branch: string, from: string[], file: string, content: string, message: string) => {
		runGit(repoRoot, ["checkout", "-b", branch, ...from]);
		await fs.writeFile(path.join(repoRoot, file), content);
		runGit(repoRoot, ["add", file]);
		runGit(repoRoot, ["commit", "-m", message]);
		return runGit(repoRoot, ["rev-parse", "HEAD"]);
	};

	await fs.mkdir(repoRoot, { recursive: true });
	runGit(baseDir, ["init", "-b", "main", repoRoot]);
	// A background `git maintenance run --auto` lock would race the fs.cp copies.
	runGit(repoRoot, ["config", "maintenance.auto", "false"]);
	runGit(repoRoot, ["config", "gc.auto", "0"]);
	await fs.writeFile(path.join(repoRoot, "README.md"), "base\n");
	runGit(repoRoot, ["add", "README.md"]);
	runGit(repoRoot, ["commit", "-m", "base commit"]);
	const headRefOid = await commitOn(headRefName, [], "README.md", "base\nfeature\n", "feature commit");
	const otherRefOid = await commitOn(otherRefName, ["main"], "OTHER.md", "other\n", "another commit");
	runGit(repoRoot, ["checkout", "main"]);

	runGit(baseDir, ["clone", "--bare", repoRoot, originBare]);
	runGit(baseDir, ["clone", "--bare", repoRoot, forkBare]);
	runGit(repoRoot, ["remote", "add", "origin", originBare]);
	runGit(repoRoot, ["remote", "add", "forksrc", forkBare]);
	runGit(repoRoot, ["fetch", "origin"]);

	return { baseDir, repoRoot, originBare, forkBare, headRefName, headRefOid, otherRefName, otherRefOid };
}

interface PrCheckoutFixture extends PrFixture {
	worktreesDir: string;
	cleanup: () => Promise<void>;
}

async function createPrFixture(): Promise<PrCheckoutFixture> {
	const template = prFixtureTemplate;
	if (!template) throw new Error("PR fixture template was not built (missing beforeAll)");

	const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-tool-"));
	const repoRoot = path.join(baseDir, "repo");
	const originBare = path.join(baseDir, "origin.git");
	const forkBare = path.join(baseDir, "fork.git");
	await fs.cp(template.baseDir, baseDir, { recursive: true });
	// The copied remotes still point at the template's bare repos.
	runGit(repoRoot, ["remote", "set-url", "origin", originBare]);
	runGit(repoRoot, ["remote", "set-url", "forksrc", forkBare]);

	const worktreesDir = path.join(baseDir, "worktrees");
	const previousWorktreesDir = process.env.OMP_WORKTREE_DIR;
	const previousCacheDb = process.env.OMP_GITHUB_CACHE_DB;
	process.env.OMP_WORKTREE_DIR = worktreesDir;
	process.env.OMP_GITHUB_CACHE_DB = path.join(baseDir, "github-cache.db");
	resetGithubCache();

	return {
		...template,
		baseDir,
		repoRoot,
		originBare,
		forkBare,
		worktreesDir,
		cleanup: async () => {
			// A real pr_push opens the cache singleton; close its SQLite handle before removal on Windows.
			resetGithubCache();
			if (previousWorktreesDir === undefined) delete process.env.OMP_WORKTREE_DIR;
			else process.env.OMP_WORKTREE_DIR = previousWorktreesDir;
			if (previousCacheDb === undefined) delete process.env.OMP_GITHUB_CACHE_DB;
			else process.env.OMP_GITHUB_CACHE_DB = previousCacheDb;
			await removeWithRetries(baseDir);
		},
	};
}

/** `gh pr view` metadata of a pull request from the same repository. */
const samePr = (number: number, headRefName: string, headRefOid: string, isCrossRepository = false) => ({
	number,
	title: `Same-repo PR ${number}`,
	url: `https://github.com/owner/repo/pull/${number}`,
	baseRefName: "main",
	headRefName,
	headRefOid,
	isCrossRepository,
	maintainerCanModify: true,
});

/** The worktree path pr_checkout derives for `prNumber`, symlinks resolved as the tool result renders it. */
function expectedWorktreePath(fixture: PrCheckoutFixture, prNumber: number): Promise<string> {
	const primaryRoot = vcs.requireGit(fixture.repoRoot).primaryRoot() ?? fixture.repoRoot;
	return fs.realpath(path.join(fixture.worktreesDir, `${prNumber}-${hashPath(primaryRoot)}`));
}

describe("sanitizeRemoteName", () => {
	it("prefixes sanitized fork owners and falls back to a bare fork remote", () => {
		expect(sanitizeRemoteName("Octo_Cat.Org")).toBe("fork-octo-cat-org");
		expect(sanitizeRemoteName("__")).toBe("fork");
	});
});

describe("parsePrUnifiedDiff", () => {
	it.each([
		[
			"quoted diff headers",
			['diff --git "a/src/f s.ts" "b/src/f s.ts"', "index 0..1 100644", '--- "a/src/f s.ts"', '+++ "b/src/f s.ts"'],
			["-old", "+new"],
			"src/f s.ts",
		],
		[
			"hunk lines whose content starts with file-header markers",
			["diff --git a/h.md b/h.md", "index 0..1 100644", "--- a/h.md", "+++ b/h.md"],
			["---- removed heading marker", "++++ added heading marker"],
			"h.md",
		],
	])("parses %s", (_label, header, hunk, expectedPath) => {
		const parsed = parsePrUnifiedDiff([...header, "@@ -1 +1 @@", ...hunk].join("\n"));
		expect(parsed.files).toHaveLength(1);
		expect(parsed.files[0]).toMatchObject({ path: expectedPath, additions: 1, deletions: 1, changeType: "modified" });
		expect(parsed.files[0]?.oldPath).toBeUndefined();
	});
});

describe("getOrFetchPrDiff diff-too-large fallback", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const fetchDiff = (number: number) =>
		getOrFetchPrDiff({ cwd: "/tmp/test", repo: "owner/repo", number, cacheAuthKey: null });
	const mockHttp406 = () =>
		vi
			.spyOn(github, "text")
			.mockRejectedValue(
				new Error(
					"could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000)",
				),
			);

	it("reassembles a unified diff from the per-file API when gh pr diff returns HTTP 406", async () => {
		mockHttp406();
		const files = [
			{
				filename: "src/big.ts",
				status: "modified",
				additions: 2,
				deletions: 1,
				patch: "@@ -1,2 +1,3 @@\n-old\n+one\n+two",
			},
			{ filename: "src/added.ts", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+brand new" },
			// A patch GitHub omitted keeps the file visible; a path with a header delimiter is quoted.
			{ filename: "assets/logo.png", status: "modified", additions: 0, deletions: 0 },
			{
				filename: "dir b/file.ts",
				status: "modified",
				additions: 1,
				deletions: 1,
				patch: "@@ -1 +1 @@\n-old\n+new",
			},
		];
		const jsonSpy = vi
			.spyOn(github, "json")
			.mockResolvedValueOnce({ changed_files: files.length } as never)
			.mockResolvedValueOnce(files as never);

		const { payload } = await fetchDiff(79);

		expect(payload.files).toMatchObject([
			{ path: "src/big.ts", additions: 2, deletions: 1, changeType: "modified" },
			{ path: "src/added.ts", additions: 1, deletions: 0, changeType: "added" },
			{ path: "assets/logo.png" },
			{ path: "dir b/file.ts", additions: 1, deletions: 1 },
		]);
		expect(payload.unified).toContain("diff --git a/src/big.ts b/src/big.ts");
		expect(payload.unified).toContain("new file mode");
		expect(payload.unified).toContain("patch unavailable");
		expect(payload.unified).toContain('diff --git "a/dir b/file.ts" "b/dir b/file.ts"');
		// The metadata lookup precedes the files endpoint.
		expect(argsOf(jsonSpy, 1)).toContain("/repos/owner/repo/pulls/79/files");
	});

	it("rejects instead of silently reviewing a PR beyond the files API cap", async () => {
		mockHttp406();
		const jsonSpy = mockJson({ changed_files: 3001 });

		await expect(fetchDiff(82)).rejects.toThrow("exceeding GitHub's 3000-file limit");
		expect(jsonSpy.mock.calls).toHaveLength(1);
		expect(argsOf(jsonSpy)).toContain("/repos/owner/repo/pulls/82");
	});

	it("propagates non-406 errors without hitting the files endpoint", async () => {
		vi.spyOn(github, "text").mockRejectedValue(new Error("authentication required"));
		const jsonSpy = vi.spyOn(github, "json");

		await expect(fetchDiff(81)).rejects.toThrow("authentication required");
		expect(jsonSpy).not.toHaveBeenCalled();
	});
});

describe("GitHub command runner", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const searchOperatorsOnly =
		"The search contains only logical operators without search terms. Logical operators only apply to text, not to qualifiers.";
	const missingField = "Field 'fieldThatDoesNotExist' doesn't exist on type 'Repository'";
	it.each([
		[
			"preserves structured API validation details hidden by generic stderr",
			{ message: "Validation Failed", errors: [{ message: searchOperatorsOnly }] },
			"gh: Validation Failed (HTTP 422)",
			`gh: Validation Failed (HTTP 422)\nGitHub details:\n- ${searchOperatorsOnly}`,
		],
		[
			"formats structured API field errors that carry no message",
			{ message: "Validation Failed", errors: [{ resource: "Search", field: "q", code: "missing" }] },
			"gh: Validation Failed (HTTP 422)",
			"gh: Validation Failed (HTTP 422)\nGitHub details:\n- Search.q: missing",
		],
		[
			"does not duplicate structured details already rendered by gh",
			{ errors: [{ message: missingField }] },
			`gh: ${missingField}`,
			`gh: ${missingField}`,
		],
		[
			"retains the existing error when stdout is not structured JSON",
			"upstream proxy returned HTML",
			"gh: request failed (HTTP 502)",
			"gh: request failed (HTTP 502)",
		],
		[
			"preserves translated authentication failures without extra API details",
			{ message: "Bad credentials" },
			"gh: To authenticate, run gh auth login",
			"GitHub CLI is not authenticated. Run `gh auth login`.",
		],
	])("%s", async (_label, stdout, stderr, expected) => {
		vi.spyOn(github, "run").mockResolvedValue({
			exitCode: 1,
			stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout),
			stderr,
		});
		const error = await github.json("/tmp", ["api", "/user"]).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(expected);
	});
});

describe("github tool", () => {
	beforeAll(async () => {
		prFixtureTemplate = await buildPrFixtureTemplate();
	});

	afterAll(async () => {
		if (prFixtureTemplate) await removeWithRetries(prFixtureTemplate.baseDir);
		prFixtureTemplate = null;
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("formats repository metadata into readable text", async () => {
		mockJson({
			nameWithOwner: "cli/cli",
			description: "GitHub CLI",
			url: "https://github.com/cli/cli",
			defaultBranchRef: { name: "trunk" },
			repositoryTopics: [{ name: "cli" }, { name: "github" }],
			stargazerCount: 4567,
		});

		const text = textOf(await ghTool().execute("repo-view", { op: "repo_view", repo: "cli/cli" }));

		for (const part of ["# cli/cli", "GitHub CLI", "Default branch: trunk", "Stars: 4567", "Topics: cli, github"]) {
			expect(text).toContain(part);
		}
	});

	describe("file_read", () => {
		const read = (tool: GithubTool, repo: string, filePath: string) =>
			tool.execute("file-read", { op: "file_read", repo, branch: "main", path: filePath });

		it("reads repository text through GitHub's JSON contents API", async () => {
			const jsonSpy = mockJson({
				type: "file",
				encoding: "base64",
				content: Buffer.from('{"version":"16.3.11"}\n').toString("base64"),
			});

			expect(textOf(await read(ghTool(), "can1357/oh-my-pi", "packages/coding-agent/package.json"))).toBe(
				'{"version":"16.3.11"}\n',
			);
			expect(jsonSpy).toHaveBeenCalledWith(
				"/tmp/test",
				[
					"api",
					"/repos/can1357/oh-my-pi/contents/packages/coding-agent/package.json",
					"--method",
					"GET",
					"-H",
					"Accept: application/vnd.github+json",
					"-H",
					"Accept-Encoding: identity",
					"-f",
					"ref=main",
				],
				undefined,
				{ repoProvided: true, trimOutput: false },
			);
		});

		it("adds repository, revision, and path context to failures", async () => {
			vi.spyOn(github, "json").mockRejectedValue(new ToolError("gh: Not Found (HTTP 404)"));
			await expect(read(ghTool(), "openai/codex", "Cargo.toml")).rejects.toThrow(
				"GitHub file read failed for 'openai/codex@main:Cargo.toml': gh: Not Found (HTTP 404)",
			);
		});

		it("returns GitHub images as model image content", async () => {
			mockJson({ type: "file", encoding: "base64", content: TINY_PNG_BASE64 });
			const tool = new GithubTool(
				createSession("/tmp/test", Settings.isolated({ "github.enabled": true, "images.noAutoResize": true })),
			);

			const result = await read(tool, "anomalyco/opencode", "assets/screenshot.png");

			expect(textOf(result)).toContain("Image file: assets/screenshot.png");
			expect(result.content).toContainEqual({ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" });
		});

		it("identifies files GitHub returns without inline bytes", async () => {
			const sourceUrl = "https://github.com/anomalyco/opencode/blob/main/assets/screenshot.png";
			mockJson({ type: "file", encoding: "none", size: 2 * 1024 * 1024, html_url: sourceUrl });

			const text = textOf(await read(ghTool(), "anomalyco/opencode", "assets/screenshot.png"));

			expect(text).toContain("GitHub did not return file bytes");
			expect(text).toContain("assets/screenshot.png");
			expect(text).toContain(sourceUrl);
		});
	});

	it("creates a pull request via gh and renders the resulting summary", async () => {
		const textSpy = vi.spyOn(github, "text").mockResolvedValue("https://github.com/owner/repo/pull/77\n");
		const jsonSpy = mockJson({
			number: 77,
			title: "Add gizmo",
			state: "OPEN",
			isDraft: true,
			baseRefName: "main",
			headRefName: "feature/gizmo",
			labels: [{ name: "enhancement" }],
			body: "Adds a gizmo.",
			url: "https://github.com/owner/repo/pull/77",
		});

		const text = textOf(
			await ghTool().execute("pr-create", {
				op: "pr_create",
				repo: "owner/repo",
				title: "Add gizmo",
				body: "Adds a gizmo.",
				base: "main",
				head: "feature/gizmo",
				draft: true,
				reviewer: ["reviewer1"],
				label: ["enhancement"],
			}),
		);

		// The body goes through --body-file, not --body, keeping multi-KB bodies clear of argv-length limits.
		expect(textSpy).toHaveBeenCalledTimes(1);
		const createArgs = argsOf(textSpy);
		expect(createArgs.slice(0, 2)).toEqual(["pr", "create"]);
		for (const [flag, value] of [
			["--repo", "owner/repo"],
			["--title", "Add gizmo"],
			["--base", "main"],
			["--head", "feature/gizmo"],
			["--reviewer", "reviewer1"],
			["--label", "enhancement"],
		]) {
			expect(createArgs[createArgs.indexOf(flag) + 1]).toBe(value);
		}
		expect(createArgs).toContain("--draft");
		expect(createArgs[createArgs.indexOf("--body-file") + 1]).toMatch(/gh-pr-body-/);
		expect(createArgs).not.toContain("--body");

		// The summary fetch targets the parsed PR number/repo.
		expect(jsonSpy).toHaveBeenCalledTimes(1);
		const viewArgs = argsOf(jsonSpy);
		expect(viewArgs.slice(0, 3)).toEqual(["pr", "view", "77"]);
		expect(viewArgs[viewArgs.indexOf("--repo") + 1]).toBe("owner/repo");

		for (const part of [
			"# Created Pull Request #77: Add gizmo",
			"URL: https://github.com/owner/repo/pull/77",
			"Draft: true",
			"Base: main",
			"Head: feature/gizmo",
			"Labels: enhancement",
		]) {
			expect(text).toContain(part);
		}
		expect(text).not.toContain("Adds a gizmo.");
	});

	it("rejects pr_create when neither title nor fill is supplied", async () => {
		const textSpy = vi.spyOn(github, "text");
		const jsonSpy = vi.spyOn(github, "json");

		await expect(ghTool().execute("pr-create", { op: "pr_create", repo: "owner/repo" })).rejects.toThrow(
			"title is required unless fill is true",
		);
		expect(textSpy).not.toHaveBeenCalled();
		expect(jsonSpy).not.toHaveBeenCalled();
	});

	describe("search result formatting", () => {
		it("formats pull request results, surfacing a merged PR as merged", async () => {
			const pr = (number: number, title: string, state: string, merged_at: string | null, labels: string[]) => ({
				number,
				title,
				state,
				user: { login: "dev" },
				repository_url: "https://api.github.com/repos/owner/repo",
				labels: labels.map(name => ({ name })),
				html_url: `https://github.com/owner/repo/pull/${number}`,
				pull_request: { merged_at },
			});
			mockJson({
				items: [
					pr(101, "Add feature", "open", null, ["feature"]),
					pr(102, "Fix regression", "closed", "2026-03-31T10:00:00Z", []),
				],
			});

			const text = textOf(
				await ghTool().execute("search-prs", { op: "search_prs", query: "feature", repo: "owner/repo", limit: 2 }),
			);

			for (const part of [
				"# GitHub pull requests search",
				"Query: feature",
				"Repository: owner/repo",
				"- #101 Add feature",
				"  State: open",
				"  Labels: feature",
				"- #102 Fix regression",
				"  State: merged",
			]) {
				expect(text).toContain(part);
			}
		});

		it("formats code results with paths, repo, sha, and match fragment, requesting text matches", async () => {
			const spy = mockJson({
				items: [
					{
						path: "src/lib.ts",
						repository: { full_name: "owner/repo" },
						sha: "abcdef1234567890",
						text_matches: [{ fragment: "function findThing(): void {\n  ...\n}", property: "content" }],
					},
				],
			});

			const tool = ghTool();
			const text = textOf(
				await executeValidated(tool, "search-code", {
					op: "search_code",
					query: "findThing",
					repo: "owner/repo",
					limit: 1,
				}),
			);

			for (const part of [
				"# GitHub code search",
				"Query: findThing",
				"Repository: owner/repo",
				"- src/lib.ts",
				"  Repo: owner/repo",
				"  Commit: abcdef123456",
				"  Match: function findThing(): void {",
			]) {
				expect(text).toContain(part);
			}
			const args = argsOf(spy);
			expect(args[args.indexOf("Accept: application/vnd.github.text-match+json") - 1]).toBe("-H");
			expect(args).toContain("q=findThing repo:owner/repo");
		});

		it("formats commit results with short sha and message subject", async () => {
			mockJson({
				items: [
					{
						sha: "0123456789abcdef",
						author: { login: "octocat" },
						commit: {
							message: "Fix flaky test\n\nMore detail in the body.",
							author: { date: "2026-04-01T12:00:00Z" },
						},
						repository: { full_name: "owner/repo" },
					},
				],
			});

			const text = textOf(
				await ghTool().execute("search-commits", {
					op: "search_commits",
					query: "fix",
					repo: "owner/repo",
					limit: 1,
				}),
			);

			for (const part of [
				"# GitHub commits search",
				"- 0123456789ab Fix flaky test",
				"  Author: @octocat",
				"  Date: 2026-04-01T12:00:00Z",
			]) {
				expect(text).toContain(part);
			}
			expect(text).not.toContain("More detail in the body.");
		});

		it("formats repository results and never injects the repo qualifier", async () => {
			const spy = mockJson({
				items: [
					{
						full_name: "octocat/hello-world",
						description: "First line.\nSecond line should not surface.",
						language: "TypeScript",
						stargazers_count: 42,
					},
				],
			});

			const text = textOf(
				await ghTool().execute("search-repos", {
					op: "search_repos",
					query: "language:typescript stars:>100",
					repo: "ignored/value",
					limit: 1,
				}),
			);

			for (const part of [
				"# GitHub repositories search",
				"- octocat/hello-world",
				"  Description: First line.",
				"  Language: TypeScript",
				"  Stars: 42",
			]) {
				expect(text).toContain(part);
			}
			expect(text).not.toContain("Second line should not surface.");
			const args = argsOf(spy);
			expect(args.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/repositories"]);
			expect(args).toContain("q=language:typescript stars:>100");
			expect(args.some(arg => arg.includes("repo:ignored/value"))).toBe(false);
		});
	});

	it("parseSearchDateBound: walks relative durations back from `now`, normalizes ISO input, rejects junk", () => {
		const now = new Date("2026-05-12T15:00:00Z");
		for (const [input, expected] of [
			["3d", "2026-05-09"],
			["2w", "2026-04-28"],
			["12h", "2026-05-12"],
			["1mo", "2026-04-12"],
			["1y", "2025-05-12"],
			["2026-05-01", "2026-05-01"],
			["2026-05-01T08:30:00Z", "2026-05-01T08:30:00Z"],
			["2026-05-01T08:30:00.250Z", "2026-05-01T08:30:00Z"],
		]) {
			expect(parseSearchDateBound(input, now)).toBe(expected);
		}
		expect(() => parseSearchDateBound("yesterday")).toThrow(/invalid date bound/);
		expect(() => parseSearchDateBound(" ")).toThrow(/must not be empty/);
	});

	it("buildSearchDateQualifier: emits >=, <=, or range depending on which bounds are set", () => {
		const now = new Date("2026-05-12T00:00:00Z");
		expect(buildSearchDateQualifier("created", "3d", undefined, now)).toBe("created:>=2026-05-09");
		expect(buildSearchDateQualifier("created", undefined, "2026-05-01", now)).toBe("created:<=2026-05-01");
		expect(buildSearchDateQualifier("committer-date", "7d", "1d", now)).toBe("committer-date:2026-05-05..2026-05-11");
		expect(buildSearchDateQualifier("created", undefined, undefined)).toBeUndefined();
	});

	// `gh api` carries each form field separately, so leading dashes inside `q=` are not parsed as flags.
	it.each([
		[
			"issues, verbatim leading-dash terms",
			{ op: "search_issues", query: "-label:bug", repo: "owner/repo", limit: 1 },
			"issues",
			"q=-label:bug repo:owner/repo is:issue",
		],
		[
			"prs, verbatim leading-dash terms",
			{ op: "search_prs", query: "-label:bug", repo: "owner/repo", limit: 1 },
			"issues",
			"q=-label:bug repo:owner/repo is:pr",
		],
		[
			"issues, `since` as created:>=",
			{ op: "search_issues", query: "is:open", repo: "owner/repo", since: "2026-05-01", limit: 5 },
			"issues",
			"q=is:open created:>=2026-05-01 repo:owner/repo is:issue",
		],
		[
			"prs, qualifier-only without `query`",
			{
				op: "search_prs",
				repo: "owner/repo",
				since: "2026-05-01",
				until: "2026-05-09",
				dateField: "updated",
				limit: 5,
			},
			"issues",
			"q=updated:2026-05-01..2026-05-09 repo:owner/repo is:pr",
		],
		[
			"commits, committer-date regardless of `dateField`",
			{
				op: "search_commits",
				query: "refactor",
				repo: "owner/repo",
				since: "2026-05-01",
				dateField: "updated",
				limit: 5,
			},
			"commits",
			"q=refactor committer-date:>=2026-05-01 repo:owner/repo",
		],
		[
			"repos, dateField=updated as `pushed:`",
			{ op: "search_repos", query: "language:rust", since: "2026-05-01", dateField: "updated", limit: 1 },
			"repositories",
			"q=language:rust pushed:>=2026-05-01",
		],
		[
			"code, empty date placeholders as omitted",
			{
				op: "search_code",
				query: "transformer_infer.py",
				repo: "ModelTC/LightX2V",
				since: "",
				until: "",
				dateField: "created",
			},
			"code",
			"q=transformer_infer.py repo:ModelTC/LightX2V",
		],
	])("search query: %s", async (_label, args, endpoint, query) => {
		const spy = mockJson({ items: [] });
		await executeValidated(ghTool(), "search", args);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(argsOf(spy).slice(0, 4)).toEqual(["api", "-X", "GET", `/search/${endpoint}`]);
		expect(argsOf(spy)).toContain(query);
	});

	it.each([
		[{ op: "search_prs", repo: "owner/repo" }, /query is required/],
		[{ op: "search_code", query: "foo", since: "3d" }, /search_code does not support since\/until/],
		[{ op: "search_code", query: "foo", until: "2026-05-01" }, /search_code does not support since\/until/],
	])("search rejects %o", async (args, message) => {
		const spy = mockJson({ items: [] });
		await expect(executeValidated(ghTool(), "search", args)).rejects.toThrow(message);
		expect(spy).not.toHaveBeenCalled();
	});

	// `gh repo view --json url` in the session cwd supplies the default scope.
	it.each([
		[
			"defaults `repo:` to the current checkout",
			{ op: "search_prs", query: "is:open" },
			true,
			true,
			"q=is:open repo:acme/widgets is:pr",
		],
		[
			"skips the default when the query carries a scope qualifier",
			{ op: "search_issues", query: "is:open org:torvalds" },
			true,
			false,
			"q=is:open org:torvalds is:issue",
		],
		[
			"falls back to global search when the checkout cannot be resolved",
			{ op: "search_code", query: "findThing" },
			false,
			true,
			"q=findThing",
		],
		[
			"honors an explicit `repo` over the default",
			{ op: "search_commits", query: "fix", repo: "other/project" },
			true,
			false,
			"q=fix repo:other/project",
		],
	])("search %s", async (label, args, resolves, consulted, query) => {
		const textSpy = vi.spyOn(github, "text");
		if (resolves) textSpy.mockResolvedValue("https://github.com/acme/widgets\n");
		else textSpy.mockRejectedValue(new Error("not a git repository"));
		const jsonSpy = mockJson({ items: [] });

		await executeValidated(ghTool(`/tmp/gh-default-${label.replaceAll(/\W+/g, "-")}`), "search", {
			...args,
			limit: 1,
		});

		if (consulted) expect(argsOf(textSpy).slice(0, 2)).toEqual(["repo", "view"]);
		else expect(textSpy).not.toHaveBeenCalled();
		const qualifiers = argsOf(jsonSpy).filter(arg => arg.startsWith("q="));
		expect(qualifiers).toEqual([query]);
	});

	describe("pr_checkout (single, cross-repository) and git remote handling", () => {
		let fixture: PrCheckoutFixture;
		beforeAll(async () => {
			fixture = await createPrFixture();
		});
		afterAll(async () => {
			await fixture.cleanup();
		});

		it("checks out a pull request into a worktree and configures contributor push metadata", async () => {
			const githubSpy = vi
				.spyOn(github, "json")
				.mockResolvedValueOnce({
					number: 123,
					title: "Contributor fix",
					url: "https://ghe.example.com/base/repo/pull/123",
					baseRefName: "main",
					headRefName: fixture.headRefName,
					headRefOid: fixture.headRefOid,
					headRepository: { nameWithOwner: "contrib/repo" },
					headRepositoryOwner: { login: "contrib" },
					isCrossRepository: true,
					maintainerCanModify: true,
				})
				.mockResolvedValueOnce({ nameWithOwner: "contrib/repo", sshUrl: fixture.forkBare, url: fixture.forkBare });

			const text = textOf(await ghTool(fixture.repoRoot).execute("pr-checkout", { op: "pr_checkout", pr: "123" }));

			expect(argsOf(githubSpy, 1)).toContain("ghe.example.com/contrib/repo");
			const worktreePath = await expectedWorktreePath(fixture, 123);
			expect(text).toContain("Checked Out Pull Request #123");
			expect(text).toContain(`Worktree: ${worktreePath}`);
			// `--get-regexp` echoes variable names in git's canonical lowercase.
			const cfg = runGit(fixture.repoRoot, ["config", "--get-regexp", "^branch\\.pr-123\\."]);
			expect(cfg).toContain("branch.pr-123.pushremote forksrc");
			expect(cfg).toContain(`branch.pr-123.merge refs/heads/${fixture.headRefName}`);
			const listedWorktrees = runGit(fixture.repoRoot, ["worktree", "list", "--porcelain"])
				.split("\n")
				.filter(line => line.startsWith("worktree "))
				.map(line => normalizePathForComparison(line.slice("worktree ".length)));
			expect(listedWorktrees).toContain(normalizePathForComparison(worktreePath));
			expect(runGit(worktreePath, ["branch", "--show-current"])).toBe("pr-123");
		});

		it("treats git.remote.add as a no-op for the same URL and rejects a different one, keeping the URL", async () => {
			const git = vcs.requireGit(fixture.repoRoot);
			await git.remoteAdd("forksrc", fixture.forkBare);
			await expect(git.remoteAdd("forksrc", fixture.originBare)).rejects.toThrow(/already exists with URL/);
			expect(runGit(fixture.repoRoot, ["remote", "get-url", "forksrc"])).toBe(fixture.forkBare);
		});
	});

	it.skipIf(process.platform === "win32")("pins gh messages while preserving UTF-8 character locale", async () => {
		const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), "omp-fake-gh-locale-"));
		const fakeGh = path.join(fakeBin, "gh");
		await fs.writeFile(
			fakeGh,
			`#!/bin/sh
if [ "\${LC_MESSAGES-}" != "C" ]; then echo "LC_MESSAGES was \${LC_MESSAGES-<unset>}" >&2; exit 41; fi
if [ "\${LC_CTYPE-}" != "\${EXPECTED_LC_CTYPE-}" ]; then echo "LC_CTYPE was \${LC_CTYPE-<unset>}" >&2; exit 42; fi
if [ "\${LC_ALL+x}" = "x" ]; then echo "LC_ALL leaked: \${LC_ALL}" >&2; exit 43; fi
echo ok
`,
		);
		await fs.chmod(fakeGh, 0o755);

		try {
			const env: Record<string, string | undefined> = {
				...process.env,
				EXPECTED_LC_CTYPE: "C.UTF-8",
				LC_ALL: "C.UTF-8",
				LC_CTYPE: "C.UTF-8",
				PATH: fakeBin,
			};
			delete env.LANG;
			delete env.LC_MESSAGES;
			const githubModule = path.join(import.meta.dir, "..", "..", "src", "utils", "github.ts");
			const script = `import { github } from ${JSON.stringify(githubModule)};
process.stdout.write(JSON.stringify(await github.run(process.cwd(), ["--version"])));`;
			const child = Bun.spawn([process.execPath, "--eval", script], {
				cwd: path.join(import.meta.dir, ".."),
				env,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
			expect(JSON.parse(stdout)).toEqual({ exitCode: 0, stderr: "", stdout: "ok", stdoutTruncated: false });
		} finally {
			await removeWithRetries(fakeBin);
		}
	});

	it("serializes concurrent git mutations through withRepoLock so callers don't race git's internal locks", async () => {
		// Concurrent `git config` writes to one `.git/config` fail with "could not lock config file" (an O_EXCL lock
		// with no waiter); four writers reliably contend for it.
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gh-repo-lock-"));
		runGit(repoRoot, ["init", "-b", "main"]);
		try {
			const keys = [0, 1, 2, 3];
			await Promise.all(
				keys.map(idx =>
					withRepoLock(repoRoot, () =>
						vcs.requireGit(repoRoot).configSet(`branch.race-test.key${idx}`, `value-${idx}`),
					),
				),
			);
			const dump = runGit(repoRoot, ["config", "--get-regexp", "^branch\\.race-test\\.key"]);
			for (const idx of keys) expect(dump).toContain(`branch.race-test.key${idx} value-${idx}`);
		} finally {
			await removeWithRetries(repoRoot);
		}
	});

	// Hook scripts are POSIX sh, like the other hook suites.
	describe.skipIf(process.platform === "win32")("pr_checkout post-checkout hook", () => {
		let fixture: PrCheckoutFixture;
		let hookLog: string;
		let restoreEnv: (() => void) | undefined;
		beforeEach(async () => {
			fixture = await createPrFixture();
			hookLog = path.join(fixture.baseDir, "hook.log");
		});
		afterEach(async () => {
			vi.restoreAllMocks();
			restoreEnv?.();
			restoreEnv = undefined;
			await fixture.cleanup();
		});

		async function writeHook(file: string, body: string): Promise<void> {
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
		}

		/** The hook the repository's own `.git/hooks` holds, which `git worktree add` would run. */
		const installGitDirHook = (body: string) =>
			writeHook(path.join(fixture.repoRoot, ".git", "hooks", "post-checkout"), body);

		function mockPr(number: number, headRefName = fixture.headRefName, headRefOid = fixture.headRefOid): void {
			vi.spyOn(github, "json").mockResolvedValueOnce(samePr(number, headRefName, headRefOid));
		}

		/** Mocks the metadata of same-repo PR `number`, then checks it out. */
		function checkout(number: number, branch?: { name: string; oid: string }, signal?: AbortSignal) {
			mockPr(number, branch?.name, branch?.oid);
			return ghTool(fixture.repoRoot).execute("pr-checkout", { op: "pr_checkout", pr: String(number) }, signal);
		}

		function checkoutFork(number: number) {
			vi.spyOn(github, "json")
				.mockResolvedValueOnce({
					...samePr(number, fixture.headRefName, fixture.headRefOid, true),
					headRepository: { nameWithOwner: "contrib/repo" },
					headRepositoryOwner: { login: "contrib" },
				})
				.mockResolvedValueOnce({ nameWithOwner: "contrib/repo", sshUrl: fixture.forkBare, url: fixture.forkBare });
			return ghTool(fixture.repoRoot).execute("pr-checkout", { op: "pr_checkout", pr: String(number) });
		}

		const reusedOf = (result: { details?: GhToolDetails }) => result.details?.checkouts?.[0]?.reused;
		const worktreeOf = (result: { details?: GhToolDetails }) => result.details?.checkouts?.[0]?.worktreePath ?? "";

		/** Hook body that waits until the test creates `release`, so no process outlives the test. */
		function waitForRelease(): { started: string; release: string; body: string } {
			const started = path.join(fixture.baseDir, "hook-started");
			const release = path.join(fixture.baseDir, "hook-release");
			const body = `touch "${started}"\nwhile [ ! -f "${release}" ]; do sleep 0.02; done`;
			return { started, release, body };
		}

		async function waitUntil(condition: () => Promise<boolean>, what: string): Promise<void> {
			// A real child process reports only through the filesystem; there is no event to await.
			for (const deadline = Date.now() + 15_000; !(await condition()); await Bun.sleep(25)) {
				if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
			}
		}

		/** The file `pr_checkout` keeps in the worktree's git dir while its hook has not exited 0. */
		const hookMarkerOf = (worktree: string) =>
			path.join(runGit(worktree, ["rev-parse", "--absolute-git-dir"]), "omp-post-checkout-hook");

		const readHookLines = async (): Promise<string[]> =>
			((await pathExists(hookLog)) ? await Bun.file(hookLog).text() : "").split("\n").filter(Boolean);

		/** A PR branch that carries its own `.githooks/post-checkout`, pushed to origin. */
		async function pushPrBranchWithHook(name: string): Promise<{ name: string; oid: string }> {
			runGit(fixture.repoRoot, ["checkout", "-b", name, fixture.headRefName]);
			await writeHook(
				path.join(fixture.repoRoot, ".githooks", "post-checkout"),
				`echo "pr-controlled" >> "${hookLog}"`,
			);
			runGit(fixture.repoRoot, ["add", ".githooks"]);
			runGit(fixture.repoRoot, ["commit", "-m", "pr hook"]);
			runGit(fixture.repoRoot, ["push", "origin", name]);
			const oid = runGit(fixture.repoRoot, ["rev-parse", "HEAD"]);
			runGit(fixture.repoRoot, ["checkout", "main"]);
			return { name, oid };
		}

		it("runs the hook with git worktree add's arguments in a new worktree, not in a reused one", async () => {
			await installGitDirHook(`echo "$(pwd -P)|$1|$2|$3" >> "${hookLog}"`);
			const first = await checkout(301);
			const zeros = "0".repeat(fixture.headRefOid.length);
			expect(await readHookLines()).toEqual([`${worktreeOf(first)}|${zeros}|${fixture.headRefOid}|1`]);
			expect(textOf(first)).not.toContain("Warning:");

			const second = await checkout(301);
			expect(reusedOf(second)).toBe(true);
			expect(await readHookLines()).toHaveLength(1);
			expect(textOf(second)).not.toContain("Warning:");
		}, 30_000);

		it("runs a hook found through an absolute core.hooksPath outside the worktree", async () => {
			const hooksDir = path.join(fixture.baseDir, "shared-hooks");
			await writeHook(path.join(hooksDir, "post-checkout"), `echo shared >> "${hookLog}"`);
			runGit(fixture.repoRoot, ["config", "core.hooksPath", hooksDir]);
			await checkout(303);

			expect(await readHookLines()).toEqual(["shared"]);
		}, 30_000);

		const skippedForRelativePath = "Warning: post-checkout hook skipped: core.hooksPath is relative or inside";
		it.each([
			{
				name: "core.hooksPath is relative",
				pr: 304,
				setup: async () => runGit(fixture.repoRoot, ["config", "core.hooksPath", ".githooks"]),
			},
			{
				name: "an absolute core.hooksPath lies inside the worktree",
				pr: 308,
				setup: async (pr: number) => {
					// The worktree does not exist yet, and its directory must stay free for git to create it.
					await fs.mkdir(fixture.worktreesDir, { recursive: true });
					const primaryRoot = vcs.requireGit(fixture.repoRoot).primaryRoot() ?? fixture.repoRoot;
					const worktree = path.join(await fs.realpath(fixture.worktreesDir), `${pr}-${hashPath(primaryRoot)}`);
					runGit(fixture.repoRoot, ["config", "core.hooksPath", path.join(worktree, ".githooks")]);
				},
			},
			{
				name: "GIT_CONFIG_GLOBAL makes core.hooksPath relative",
				pr: 318,
				setup: async () => {
					const globalConfig = path.join(fixture.baseDir, "global.gitconfig");
					await Bun.write(globalConfig, "[core]\n\thooksPath = .githooks\n");
					const previous = process.env.GIT_CONFIG_GLOBAL;
					process.env.GIT_CONFIG_GLOBAL = globalConfig;
					restoreEnv = () => {
						if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
						else process.env.GIT_CONFIG_GLOBAL = previous;
					};
				},
			},
			{
				name: "an includeIf for the PR branch makes core.hooksPath relative in the worktree",
				pr: 312,
				setup: async () => {
					const include = path.join(fixture.baseDir, "pr-branch.gitconfig");
					await Bun.write(include, "[core]\n\thooksPath = .githooks\n");
					// The repository root is on `main`, where this include does not apply; the new worktree is on `pr-312`.
					runGit(fixture.repoRoot, ["config", "includeIf.onbranch:pr-**.path", include]);
				},
			},
		])(
			"skips the hook and says so when $name, so the PR's own hook would run",
			async ({ pr, setup }) => {
				const branch = await pushPrBranchWithHook("feature/with-hook");
				await setup(pr);
				const result = await checkout(pr, branch);

				// The PR's hook is really on disk in the worktree, and git would have run it.
				expect(await pathExists(path.join(worktreeOf(result), ".githooks", "post-checkout"))).toBe(true);
				expect(await readHookLines()).toEqual([]);
				expect(textOf(result)).toContain(skippedForRelativePath);
			},
			30_000,
		);

		it("skips the hook for a pull request from a fork, and says nothing when there is no hook", async () => {
			await installGitDirHook(`echo fork >> "${hookLog}"`);
			const withHook = await checkoutFork(309);
			expect(await readHookLines()).toEqual([]);
			expect(textOf(withHook)).toContain("Warning: post-checkout hook skipped: the PR comes from a fork");

			// An empty hooks directory, whatever the host's own git config says about `core.hooksPath`.
			const hooksDir = path.join(fixture.baseDir, "empty-hooks");
			await fs.mkdir(hooksDir, { recursive: true });
			runGit(fixture.repoRoot, ["config", "core.hooksPath", hooksDir]);
			expect(textOf(await checkoutFork(316))).not.toContain("Warning:");
		}, 30_000);

		it("reports a failing hook as a warning and warns again when the worktree is reused, even if its marker is corrupt", async () => {
			await installGitDirHook(`echo "first line" >&2\necho "boom: nope" >&2\nexit 7`);
			const first = await checkout(305);
			expect(reusedOf(first)).toBe(false);
			expect(textOf(first)).toContain("Warning: post-checkout hook exited with 7: boom: nope");

			const second = await checkout(305);
			expect(reusedOf(second)).toBe(true);
			// The whole failure reason fits the display cap.
			expect(textOf(second)).toContain("Warning: earlier post-checkout hook exited with 7: boom: nope\n");
			// Its own line, short enough for the display cap whatever the repository path.
			const clearMarker =
				'\nWarning: run the hook, then rm "$(git rev-parse --git-dir)/omp-post-checkout-hook" in the worktree\n';
			expect(`${textOf(second)}\n`).toContain(clearMarker);

			// A marker that does not parse reads as unfinished, without throwing.
			await Bun.write(hookMarkerOf(worktreeOf(first)), "{not json");
			const third = await checkout(305);
			expect(reusedOf(third)).toBe(true);
			expect(textOf(third)).toContain("Warning: post-checkout hook did not finish");
			expect(`${textOf(third)}\n`).toContain(clearMarker);

			// Following the instruction in the worktree clears the warning.
			const followed = Bun.spawnSync(["sh", "-c", 'rm "$(git rev-parse --git-dir)/omp-post-checkout-hook"'], {
				cwd: worktreeOf(first),
			});
			expect(followed.exitCode).toBe(0);
			expect(textOf(await checkout(305))).not.toContain("Warning:");
		}, 30_000);

		it("makes a concurrent checkout of the same PR wait for the running hook and report how it ended", async () => {
			const gate = waitForRelease();
			await installGitDirHook(`${gate.body}\necho run >> "${hookLog}"\necho "boom: nope" >&2\nexit 7`);
			mockPr(306);
			const first = ghTool(fixture.repoRoot).execute("pr-checkout-a", { op: "pr_checkout", pr: "306" });
			// The second call's last config write comes just before it finds the worktree with its hook running.
			const configured = Promise.withResolvers<void>();
			const configSet = VcsGitRepo.prototype.configSet;
			const second = (async () => {
				await waitUntil(() => pathExists(gate.started), "the hook to start");
				vi.spyOn(VcsGitRepo.prototype, "configSet").mockImplementation(async function (
					this: VcsGitRepo,
					key,
					value,
					signal,
				) {
					const written = await configSet.call(this, key, value, signal);
					if (key.endsWith(".ompPrMaintainerCanModify")) configured.resolve();
					return written;
				});
				return checkout(306);
			})();
			try {
				await Promise.race([configured.promise, second]);
			} finally {
				await Bun.write(gate.release, "");
			}
			vi.restoreAllMocks();
			expect(textOf(await first)).toContain("Warning: post-checkout hook exited with 7: boom: nope");
			const reused = await second;
			expect(reusedOf(reused)).toBe(true);
			expect(textOf(reused)).toContain("Warning: earlier post-checkout hook exited with 7: boom: nope");
			expect(textOf(reused)).not.toContain("did not finish");
			expect(await readHookLines()).toEqual(["run"]);
		}, 30_000);

		it("leaves the marker of a worktree another process added for the PR alone when its own add fails", async () => {
			const first = await checkout(319);
			expect(await pathExists(hookMarkerOf(worktreeOf(first)))).toBe(false);
			// A snapshot taken before the other process added its worktree: the add then fails on the branch in use.
			vi.spyOn(VcsGitRepo.prototype, "worktrees").mockResolvedValueOnce([]);
			await expect(checkout(319)).rejects.toThrow();
			vi.restoreAllMocks();
			expect(await pathExists(hookMarkerOf(worktreeOf(first)))).toBe(false);
		}, 30_000);

		it("rejects with an abort error mid-hook, warns a retry without waiting, then clears the marker when the hook still succeeds", async () => {
			const gate = waitForRelease();
			await installGitDirHook(gate.body);
			const abort = new AbortController();
			const settled = checkout(307, undefined, abort.signal).catch((error: unknown) => error);
			let worktree = "";
			try {
				await waitUntil(() => pathExists(gate.started), "the hook to start");
				abort.abort();
				expect(await settled).toMatchObject({ name: "AbortError" });
				worktree = await expectedWorktreePath(fixture, 307);
				expect(await pathExists(hookMarkerOf(worktree))).toBe(true);
				// The aborted call no longer owns the hook, so a retry reports it unfinished instead of waiting.
				const retry = await checkout(307);
				expect(reusedOf(retry)).toBe(true);
				expect(textOf(retry)).toContain("Warning: post-checkout hook did not finish");
			} finally {
				await Bun.write(gate.release, "");
			}
			await waitUntil(async () => !(await pathExists(hookMarkerOf(worktree))), "the marker to clear");

			const again = await checkout(307);
			expect(reusedOf(again)).toBe(true);
			expect(textOf(again)).not.toContain("Warning:");
		}, 30_000);

		it("warns a retry at once when the call that added the worktree is aborted while finding the hooks directory", async () => {
			await installGitDirHook(`echo ran >> "${hookLog}"`);
			const stuck = Promise.withResolvers<string | null>();
			const entered = Promise.withResolvers<void>();
			vi.spyOn(vcs, "resolveHooksDir").mockImplementationOnce(() => {
				entered.resolve();
				return stuck.promise;
			});
			const abort = new AbortController();
			const first = checkout(320, undefined, abort.signal).catch((error: unknown) => error);
			let worktree = "";
			try {
				await entered.promise;
				abort.abort();
				expect(await first).toMatchObject({ name: "AbortError" });
				const retry = await checkout(320);
				worktree = worktreeOf(retry);
				expect(reusedOf(retry)).toBe(true);
				expect(textOf(retry)).toContain("Warning: post-checkout hook did not finish");
			} finally {
				vi.restoreAllMocks();
				stuck.resolve(null);
			}
			// The abandoned call resumes on the skip path; it finishes once it has removed the marker.
			await waitUntil(async () => !(await pathExists(hookMarkerOf(worktree))), "the abandoned call to finish");
		}, 30_000);

		it("leaves the unfinished marker when the call is aborted after git registered the worktree", async () => {
			await installGitDirHook(`echo ran >> "${hookLog}"`);
			const abort = new AbortController();
			const original = VcsGitRepo.prototype.worktreeAdd;
			vi.spyOn(VcsGitRepo.prototype, "worktreeAdd").mockImplementation(async function (this: VcsGitRepo, ...args) {
				const added = await original.apply(this, args);
				abort.abort();
				abort.signal.throwIfAborted();
				return added;
			});
			await expect(checkout(310, undefined, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
			vi.restoreAllMocks();

			expect(await readHookLines()).toEqual([]);
			const again = await checkout(310);
			expect(reusedOf(again)).toBe(true);
			expect(textOf(again)).toContain("Warning: post-checkout hook did not finish");
		}, 30_000);

		it("drops the marker of an aborted add without warning on reuse when no hook would run", async () => {
			// An empty hooks directory, whatever the host's own git config says about `core.hooksPath`.
			const hooksDir = path.join(fixture.baseDir, "no-hooks");
			await fs.mkdir(hooksDir, { recursive: true });
			runGit(fixture.repoRoot, ["config", "core.hooksPath", hooksDir]);
			const abort = new AbortController();
			const original = VcsGitRepo.prototype.worktreeAdd;
			vi.spyOn(VcsGitRepo.prototype, "worktreeAdd").mockImplementation(async function (this: VcsGitRepo, ...args) {
				const added = await original.apply(this, args);
				abort.abort();
				abort.signal.throwIfAborted();
				return added;
			});
			await expect(checkout(321, undefined, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
			vi.restoreAllMocks();

			const again = await checkout(321);
			expect(reusedOf(again)).toBe(true);
			expect(textOf(again)).not.toContain("Warning:");
			expect(await pathExists(hookMarkerOf(worktreeOf(again)))).toBe(false);
		}, 30_000);

		it("owes no hook on reuse when the call is aborted just before a hook would start and there is none", async () => {
			const hooksDir = path.join(fixture.baseDir, "no-hooks");
			await fs.mkdir(hooksDir, { recursive: true });
			runGit(fixture.repoRoot, ["config", "core.hooksPath", hooksDir]);
			const abort = new AbortController();
			const resolveHooksDir = vcs.resolveHooksDir;
			vi.spyOn(vcs, "resolveHooksDir").mockImplementationOnce(async worktreeRoot => {
				const resolved = await resolveHooksDir(worktreeRoot);
				abort.abort();
				return resolved;
			});
			await expect(checkout(324, undefined, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
			vi.restoreAllMocks();
			// The abandoned call runs on; with no hook to run it leaves no marker.
			const marker = hookMarkerOf(await expectedWorktreePath(fixture, 324));
			await waitUntil(async () => !(await pathExists(marker)), "the abandoned call to drop the marker");

			const again = await checkout(324);
			expect(reusedOf(again)).toBe(true);
			expect(textOf(again)).not.toContain("Warning:");
		}, 30_000);

		it("leaves a hook aborted before it started owed only while a hook would still run", async () => {
			await installGitDirHook(`echo ran >> "${hookLog}"`);
			const abort = new AbortController();
			const resolveHooksDir = vcs.resolveHooksDir;
			vi.spyOn(vcs, "resolveHooksDir").mockImplementationOnce(async worktreeRoot => {
				const resolved = await resolveHooksDir(worktreeRoot);
				abort.abort();
				return resolved;
			});
			await expect(checkout(325, undefined, abort.signal)).rejects.toMatchObject({ name: "AbortError" });
			vi.restoreAllMocks();

			// The hook was found but never started; once none would run, nothing is owed.
			const hooksDir = path.join(fixture.baseDir, "no-hooks");
			await fs.mkdir(hooksDir, { recursive: true });
			runGit(fixture.repoRoot, ["config", "core.hooksPath", hooksDir]);
			const again = await checkout(325);
			expect(reusedOf(again)).toBe(true);
			expect(textOf(again)).not.toContain("Warning:");
			expect(await readHookLines()).toEqual([]);
		}, 30_000);

		it("keeps warning about a hook that failed after pointing core.hooksPath into the worktree", async () => {
			await installGitDirHook("git config core.hooksPath .husky\nexit 3");
			expect(textOf(await checkout(322))).toContain("Warning: post-checkout hook exited with 3");
			const again = await checkout(322);
			expect(reusedOf(again)).toBe(true);
			expect(textOf(again)).toContain("Warning: earlier post-checkout hook exited with 3");
		}, 30_000);

		it("drops the marker of a fork PR's failed add on reuse, even when git cannot locate the hooks directory", async () => {
			const original = VcsGitRepo.prototype.worktreeAdd;
			vi.spyOn(VcsGitRepo.prototype, "worktreeAdd").mockImplementationOnce(async function (
				this: VcsGitRepo,
				...args
			) {
				await original.apply(this, args);
				throw new Error("checkout interrupted");
			});
			await expect(checkoutFork(323)).rejects.toThrow("checkout interrupted");
			vi.spyOn(vcs, "resolveHooksDir").mockResolvedValue(null);
			const again = await checkoutFork(323);
			vi.restoreAllMocks();
			expect(reusedOf(again)).toBe(true);
			expect(textOf(again)).not.toContain("Warning:");
		}, 30_000);

		it("reports the worktree with a warning when the hook phase throws", async () => {
			await installGitDirHook(`echo ran >> "${hookLog}"`);
			vi.spyOn(VcsGitRepo.prototype, "resolveRef").mockRejectedValue(new Error("ref store unavailable"));
			const result = await checkout(317);
			vi.restoreAllMocks();
			expect(worktreeOf(result)).not.toBe("");
			expect(textOf(result)).toContain("Warning: post-checkout hook could not run: ref store unavailable");
			expect(await readHookLines()).toEqual([]);
			expect(textOf(await checkout(317))).toContain(
				"Warning: earlier post-checkout hook could not run: ref store unavailable",
			);
		}, 30_000);

		it("decides from the configuration a hook left behind: the next checkout skips once a hook set a relative core.hooksPath", async () => {
			// Concurrent checkouts in one call may resolve before or after the first hook's config write; either
			// way git runs exactly the directory that was inspected. The sequential order is the deterministic one.
			await installGitDirHook(`echo ran >> "${hookLog}"\ngit config core.hooksPath .husky`);
			await checkout(313);
			expect(reusedOf(await checkout(314))).toBe(false);
			expect(await readHookLines()).toEqual(["ran"]);
		}, 30_000);
	});

	describe("pr_checkout arrays and pr_push metadata", () => {
		// One mutable fixture covers disjoint branches and worktrees for both contracts.
		let fixture: PrCheckoutFixture;
		beforeAll(async () => {
			fixture = await createPrFixture();
		});
		afterAll(async () => {
			await fixture.cleanup();
		});

		it("checks out multiple pull requests in a single call when pr is an array", async () => {
			vi.spyOn(github, "json")
				.mockResolvedValueOnce(samePr(100, fixture.headRefName, fixture.headRefOid))
				.mockResolvedValueOnce(samePr(200, fixture.otherRefName, fixture.otherRefOid));

			const result = await ghTool(fixture.repoRoot).execute("pr-checkout", {
				op: "pr_checkout",
				pr: ["100", "200"],
			});

			const text = textOf(result);
			expect(text).toContain("# 2 Pull Request Worktrees");
			const prUrls = runGit(fixture.repoRoot, ["config", "--get-regexp", "^branch\\.pr-.*\\.ompprurl$"]);
			for (const number of [100, 200]) {
				const worktree = await expectedWorktreePath(fixture, number);
				expect(text).toContain(`Checked Out Pull Request #${number}`);
				expect(text).toContain(`Worktree: ${worktree}`);
				expect(runGit(worktree, ["branch", "--show-current"])).toBe(`pr-${number}`);
				expect(prUrls).toContain(`branch.pr-${number}.ompprurl https://github.com/owner/repo/pull/${number}`);
			}
			expect(result.details?.checkouts?.map(s => [s.prNumber, s.reused])).toEqual([
				[100, false],
				[200, false],
			]);
		}, 30_000);

		describe("pr_push without checkout metadata", () => {
			// A branch with an unpushed commit (so a stray push WOULD move origin) but no pr_checkout metadata.
			const originMain = () =>
				runGit(fixture.baseDir, ["--git-dir", fixture.originBare, "rev-parse", "refs/heads/main"]);
			let originMainBefore: string;
			beforeAll(async () => {
				originMainBefore = originMain();
				runGit(fixture.repoRoot, ["checkout", "-b", "manual-branch", "origin/main"]);
				await Bun.write(path.join(fixture.repoRoot, "README.md"), "base\nmanual\n");
				runGit(fixture.repoRoot, ["commit", "-am", "manual branch commit"]);
			});

			it("rejects PR pushes from branches without checkout metadata", async () => {
				await expect(ghTool(fixture.repoRoot).execute("pr-push", { op: "pr_push" })).rejects.toThrow(
					"branch manual-branch has no PR push metadata; check it out via op: pr_checkout first",
				);
				expect(originMain()).toBe(originMainBefore);
			});

			it("pushes the branch pr_checkout made for the named PR, not the current branch", async () => {
				const result = await ghTool(fixture.repoRoot).execute("pr-push-named", { op: "pr_push", pr: "100" });
				expect(result.details).toMatchObject({ branch: "pr-100", remoteBranch: fixture.headRefName });
			});
		});
	});

	it("tails failed job logs inline and saves the full failed-job logs as an artifact", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-run-watch-artifacts-"));
		const job = (id: number, name: string, conclusion: string) => ({ id, name, status: "completed", conclusion });
		vi.spyOn(github, "json")
			.mockResolvedValueOnce(runSnapshot("owner/repo", 77, { conclusion: "failure" }))
			.mockResolvedValueOnce({ total_count: 2, jobs: [job(201, "build", "success"), job(202, "test", "failure")] });
		vi.spyOn(github, "run").mockResolvedValue({
			exitCode: 0,
			stdout: "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta",
			stderr: "",
		});

		try {
			const tool = new GithubTool(createSession("/tmp/test", undefined, artifactsDir));
			const result = await tool.execute("run-watch", {
				op: "run_watch",
				run: "https://github.com/owner/repo/actions/runs/77",
				tail: 3,
			});
			const text = textOf(result);

			for (const part of [
				"# GitHub Actions Run #77",
				// The run URL named a host, so the repo keeps it.
				"Repository: github.com/owner/repo",
				"### test [failure]",
				"delta\nepsilon\nzeta",
				"Run failed.",
				"Full failed-job logs: local://0.log",
			]) {
				expect(text).toContain(part);
			}
			expect(text).not.toContain("alpha");
			expect(result.details).toMatchObject({
				artifactId: "0",
				watch: { mode: "run", state: "completed", failedLogs: [{ jobName: "test" }] },
			});
			expect(result.details?.watch?.failedLogs?.[0]?.tail).toContain("zeta");

			const artifactText = await Bun.file(path.join(artifactsDir, spillFileName(0))).text();
			for (const part of ["# GitHub Actions Run #77", "Full log:", "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta"]) {
				expect(artifactText).toContain(part);
			}
		} finally {
			await removeWithRetries(artifactsDir);
		}
	});

	it.each(["run", "commit"] as const)(
		"streams normalized GitHub Actions step progress in %s watch details",
		async mode => {
			mockSchedulerWaitWithClock();
			vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-11T12:00:30Z"));

			const unset = "0001-01-01T00:00:00Z";
			const checkout = {
				number: 1,
				name: "Checkout",
				status: "completed",
				conclusion: "success",
				started_at: "2026-11-11T12:00:20Z",
				completed_at: "2026-11-11T12:00:22Z",
			};
			const pendingSteps = [
				{ number: 3, name: "Wait for deployment", status: "queued", started_at: unset, completed_at: unset },
				{ number: 4, status: "queued", started_at: unset },
				// Steps without a positive integer number are dropped.
				{ name: "No GitHub step number", status: "completed" },
				{ number: 0, name: "Invalid zero step number", status: "completed" },
				{ number: "5", name: "Invalid string step number", status: "completed" },
			];
			const tests = { number: 2, name: "Run tests", started_at: "2026-11-11T12:00:25Z" };
			const liveSteps = [checkout, { ...tests, status: "in_progress", completed_at: unset }, ...pendingSteps];
			const doneSteps = [
				checkout,
				{ ...tests, status: "completed", conclusion: "success", completed_at: "2026-11-11T12:00:34Z" },
				...pendingSteps,
			];
			const snapshot = (status: string, conclusion?: string) =>
				runSnapshot("owner/repo", 77, { status, conclusion, head_sha: "0123456789abcdef" });
			const runSnapshots = [snapshot("in_progress"), snapshot("completed", "success")];
			const otherJobs = [
				{ id: 202, name: "legacy-job", status: "completed", conclusion: "success" },
				{ id: 203, name: "empty-job", status: "completed", conclusion: "success", steps: [] },
			];
			const jobSnapshots = [
				[
					{ id: 201, name: "build", status: "in_progress", started_at: "2026-11-11T12:00:20Z", steps: liveSteps },
					...otherJobs,
				],
				[
					{
						id: 201,
						name: "build",
						status: "completed",
						conclusion: "success",
						started_at: "2026-11-11T12:00:20Z",
						completed_at: "2026-11-11T12:00:35Z",
						steps: doneSteps,
					},
					...otherJobs,
				],
			];
			let runPoll = 0;
			let jobsPoll = 0;
			const nextRun = () => runSnapshots[Math.min(runPoll++, runSnapshots.length - 1)];
			const runSpy = vi.spyOn(github, "run").mockImplementation(async (_cwd, args) => {
				const endpoint = args.find(arg => arg.startsWith("/repos/"));
				let response: unknown;
				if (endpoint === "/repos/owner/repo/branches/main") response = { commit: { sha: "0123456789abcdef" } };
				else if (endpoint === "/repos/owner/repo/actions/runs/77") response = nextRun();
				else if (endpoint === "/repos/owner/repo/actions/runs") response = { workflow_runs: [nextRun()] };
				else if (endpoint === "/repos/owner/repo/actions/runs/77/jobs") {
					const jobs = jobSnapshots[Math.min(jobsPoll++, jobSnapshots.length - 1)];
					response = { total_count: jobs.length, jobs };
				} else throw new Error(`Unexpected gh command: ${args.join(" ")}`);
				return { exitCode: 0, stdout: JSON.stringify(response), stderr: "" };
			});

			const updates: GhToolDetails[] = [];
			const result = await ghTool("/tmp/gh-run-watch-steps").execute(
				"watch-steps",
				{ op: "run_watch", repo: "owner/repo", ...(mode === "run" ? { run: "77" } : { branch: "main" }) },
				undefined,
				update => {
					if (update.details) updates.push(update.details);
				},
			);
			const jobsOf = (details: GhToolDetails | undefined) => {
				const watch = details?.watch;
				return (watch?.mode === "run" ? watch.run : watch?.runs?.[0])?.jobs;
			};
			const expectSteps = (details: GhToolDetails | undefined, testsStep: object) => {
				const jobs = jobsOf(details);
				expect(jobs?.[0]?.steps).toMatchObject([
					{ number: 1, name: "Checkout", status: "completed", conclusion: "success", durationSeconds: 2 },
					{ number: 2, name: "Run tests", ...testsStep },
					{ number: 3, name: "Wait for deployment", status: "queued" },
					{ number: 4, name: "step-4", status: "queued" },
				]);
				expect(jobs?.[0]?.steps?.slice(2).map(step => step.durationSeconds)).toEqual([undefined, undefined]);
				expect(jobs?.[1]?.steps).toBeUndefined();
				expect(jobs?.[2]?.steps).toEqual([]);
			};

			const live = updates.find(update => update.watch?.pollCount === 1);
			expect(live?.watch?.state).toBe("watching");
			expectSteps(live, { status: "in_progress", durationSeconds: 5 });
			const finalPoll = updates.find(update => update.watch?.pollCount === 2 && update.watch.note === undefined);
			expect(finalPoll?.watch?.state).toBe("watching");
			expectSteps(finalPoll, { status: "completed", conclusion: "success", durationSeconds: 9 });
			expect(result.details?.watch).toMatchObject({ mode, state: "completed" });
			expectSteps(result.details, { status: "completed", conclusion: "success", durationSeconds: 9 });
			// Steps are display data: a passing run's text result lists jobs only.
			const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			expect(text).toContain("- [success] build");
			expect(text).not.toContain("Checkout");
			expect(text).not.toContain("0001-01-01");
			expect(
				runSpy.mock.calls.filter(([, args]) => args.includes("/repos/owner/repo/actions/runs/77/jobs")),
			).toHaveLength(2);
		},
	);

	describe("run_watch with an explicit `repo`", () => {
		const targetRepo = "cagedbird043/cxf";
		const forbidRepoView = () =>
			vi
				.spyOn(github, "text")
				.mockRejectedValue(new Error("gh repo view must not be consulted when `repo` is explicit"));
		const expectAllCallsTarget = (spy: { mock: { calls: Array<unknown[]> } }) => {
			expect(spy.mock.calls.length).toBeGreaterThan(0);
			for (let i = 0; i < spy.mock.calls.length; i++) {
				expect(argsOf(spy, i).find(arg => arg.startsWith("/repos/"))).toContain(`/repos/${targetRepo}/`);
			}
		};

		it("does not fall back to the cwd repo (issue #1949)", async () => {
			// cwd lives in repo A; every `/repos/...` API call must still target the explicit repo.
			const jsonSpy = vi
				.spyOn(github, "json")
				.mockResolvedValueOnce(runSnapshot(targetRepo, 42, { conclusion: "failure" }))
				.mockResolvedValueOnce({
					total_count: 1,
					jobs: [{ id: 7, name: "test", status: "completed", conclusion: "failure" }],
				});
			const runSpy = vi.spyOn(github, "run").mockResolvedValue({ exitCode: 0, stdout: "log line\n", stderr: "" });
			const textSpy = forbidRepoView();

			const result = await ghTool("/tmp/run-watch-explicit-repo-cwd").execute("run-watch", {
				op: "run_watch",
				repo: targetRepo,
				run: "42",
				tail: 1,
			});

			expect(textSpy).not.toHaveBeenCalled();
			expectAllCallsTarget(jsonSpy);
			const logsCall = runSpy.mock.calls.find(call => call[1].some(arg => arg.includes("/actions/jobs/")));
			expect(logsCall?.[1]).toContain(`/repos/${targetRepo}/actions/jobs/7/logs`);
			expect(textOf(result)).toContain(`Repository: ${targetRepo}`);
			expect(result.details?.repo).toBe(targetRepo);
		});

		it("accepts case-only differences from a run URL repo (PR #1951)", async () => {
			const runUrlRepo = "CagedBird043/CXF";
			const jsonSpy = vi
				.spyOn(github, "json")
				.mockResolvedValueOnce(runSnapshot(runUrlRepo, 123))
				.mockResolvedValueOnce({ total_count: 0, jobs: [] });
			const textSpy = forbidRepoView();

			const result = await ghTool("/tmp/run-watch-run-url-casing").execute("run-watch", {
				op: "run_watch",
				repo: targetRepo,
				run: `https://github.com/${runUrlRepo}/actions/runs/123`,
			});

			expect(textSpy).not.toHaveBeenCalled();
			expectAllCallsTarget(jsonSpy);
			expect(textOf(result)).toContain(`Repository: ${targetRepo}`);
			expect(result.details?.repo).toBe(targetRepo);
		});

		// Without a `branch`/`run` selector the cwd's HEAD says nothing about another repo's runs (issue #1949).
		it.each([
			[
				"differs from the cwd repo",
				"https://github.com/cagedbird043/cagedbird-ecosystem",
				"is cagedbird043/cagedbird-ecosystem",
			],
			[
				"is given and cwd has no GitHub repository context",
				new Error("not a git repository"),
				"is not a GitHub repository",
			],
		])("fails fast when the repo %s and no selector is given", async (_label, repoView, checkout) => {
			// `resolveDefaultRepoMemoized` caches per absolute cwd for the process lifetime, so each cwd is unique.
			const textSpy = vi.spyOn(github, "text");
			if (repoView instanceof Error) textSpy.mockRejectedValue(repoView);
			else textSpy.mockResolvedValue(repoView);
			const jsonSpy = vi.spyOn(github, "json");

			await expect(
				ghTool(`/tmp/run-watch-mismatch-${crypto.randomUUID()}`).execute("run-watch", {
					op: "run_watch",
					repo: targetRepo,
				}),
			).rejects.toThrow(
				`Cannot infer the watched commit for ${targetRepo}: current checkout ${checkout}. Pass \`branch\` or \`run\` to scope the watch.`,
			);
			expect(textSpy).toHaveBeenCalled();
			expect(jsonSpy).not.toHaveBeenCalled();
		});

		it("revalidates the cwd repo past the process-lifetime default repo cache before trusting HEAD (PR #1951)", async () => {
			const replaced = "cagedbird043/cagedbird-ecosystem";
			const cwd = `/tmp/run-watch-stale-cwd-repo-cache-${crypto.randomUUID()}`;
			const textSpy = vi
				.spyOn(github, "text")
				.mockResolvedValueOnce(`https://github.com/${targetRepo}`)
				.mockResolvedValueOnce(`https://github.com/${replaced}`);
			const jsonSpy = vi.spyOn(github, "json");
			// A long-lived process resolved this cwd before its remote was replaced.
			expect(await resolveDefaultRepoMemoized(cwd)).toBe(targetRepo);

			await expect(ghTool(cwd).execute("run-watch", { op: "run_watch", repo: targetRepo })).rejects.toThrow(
				`current checkout is ${replaced}`,
			);
			expect(textSpy).toHaveBeenCalledTimes(2);
			expect(jsonSpy).not.toHaveBeenCalled();
		});

		it("treats the cwd repo as matching when only casing differs (PR #1951)", async () => {
			// GitHub repository paths are case-insensitive, so no redundant selector is demanded.
			vi.spyOn(github, "text").mockResolvedValue("https://github.com/CagedBird043/CXF");
			mockCwdGit();
			const abort = new AbortController();
			const jsonSpy = abortAfterFirstPoll(abort, { workflow_runs: [] });

			await ghTool(`/tmp/run-watch-explicit-repo-casing-${crypto.randomUUID()}`)
				.execute("run-watch", { op: "run_watch", repo: targetRepo }, abort.signal)
				.catch(() => {});

			expect(argsOf(jsonSpy)).toContain(`/repos/${targetRepo}/actions/runs`);
		});
	});
});

describe("github tool on a GitHub Enterprise host", () => {
	const ENTERPRISE_URL = "https://ghe.example.com/acme/widgets";
	const ENTERPRISE_REPO = "ghe.example.com/acme/widgets";
	const expectHostname = (args: string[]) => expect(args[args.indexOf("--hostname") + 1]).toBe("ghe.example.com");

	// A host-less repo belongs to whatever `GH_HOST` names, so these tests pin it themselves.
	let savedGhHost: string | undefined;
	beforeEach(() => {
		savedGhHost = process.env.GH_HOST;
		delete process.env.GH_HOST;
	});

	afterEach(() => {
		if (savedGhHost === undefined) delete process.env.GH_HOST;
		else process.env.GH_HOST = savedGhHost;
		vi.restoreAllMocks();
	});

	it.each([
		// `gh` resolves a host-less `--repo` against GH_HOST, so dropping the host sends enterprise lookups to github.com.
		["resolves an enterprise checkout to a host-qualified repo", undefined, ENTERPRISE_URL, ENTERPRISE_REPO],
		[
			"keeps github.com on the checkout's identity when GH_HOST names another host",
			"ghe.example.com",
			"https://github.com/acme/widgets",
			"github.com/acme/widgets",
		],
		["leaves a github.com checkout bare by default", undefined, "https://github.com/acme/widgets", "acme/widgets"],
	])("%s", async (_label, ghHost, remote, expected) => {
		if (ghHost) process.env.GH_HOST = ghHost;
		vi.spyOn(github, "text").mockResolvedValue(`${remote}\n`);
		expect(await resolveDefaultRepoMemoized(`/tmp/gh-resolve-${crypto.randomUUID()}`)).toBe(expected);
	});

	it.each([
		["links a bare repo to the GH_HOST its request went to", "ghe.example.com", "acme/widgets"],
		["passes an enterprise host as a flag and keeps it out of the API path", undefined, ENTERPRISE_REPO],
	])("file_read %s", async (_label, ghHost, repo) => {
		if (ghHost) process.env.GH_HOST = ghHost;
		const jsonSpy = mockJson({ type: "file", encoding: "none", size: 2 * 1024 * 1024 });

		const result = await ghTool("/tmp/gh-enterprise-file-read").execute("file-read", {
			op: "file_read",
			repo,
			path: "docs/readme.md",
		});

		// `gh api` endpoints are host-relative; without an html_url the fallback link still names the right instance.
		const args = argsOf(jsonSpy);
		expect(args).toContain("/repos/acme/widgets/contents/docs/readme.md");
		if (ghHost) expect(args).not.toContain("--hostname");
		else expectHostname(args);
		expect(textOf(result)).toContain("https://ghe.example.com/acme/widgets/blob/HEAD/docs/readme.md");
	});

	it("search scopes the query to a bare slug and the request to the host", async () => {
		vi.spyOn(github, "text").mockResolvedValue(`${ENTERPRISE_URL}\n`);
		const jsonSpy = mockJson({ items: [] });

		await ghTool("/tmp/gh-enterprise-search").execute("search-prs", { op: "search_prs", query: "is:open", limit: 1 });

		// GitHub rejects `repo:host/owner/name`; the host belongs in --hostname.
		expect(argsOf(jsonSpy)).toContain("q=is:open repo:acme/widgets is:pr");
		expectHostname(argsOf(jsonSpy));
	});

	it("run_watch keeps the host out of the run URL's repo path", async () => {
		const abort = new AbortController();
		const jsonSpy = abortAfterFirstPoll(abort, { id: 12, status: "queued" });

		await ghTool("/tmp/gh-enterprise-run-watch")
			.execute("run-watch", { op: "run_watch", run: `${ENTERPRISE_URL}/actions/runs/12` }, abort.signal)
			.catch(() => {});

		expect(argsOf(jsonSpy)).toContain("/repos/acme/widgets/actions/runs/12");
		expectHostname(argsOf(jsonSpy));
	});

	it("run_watch refuses to infer a commit for a bare repo that resolves elsewhere", async () => {
		// The bare `repo` goes to github.com (no GH_HOST), so the enterprise checkout's HEAD says nothing about it.
		vi.spyOn(github, "text").mockResolvedValue(`${ENTERPRISE_URL}\n`);
		const jsonSpy = vi.spyOn(github, "json");

		await expect(
			ghTool(`/tmp/gh-enterprise-mismatch-${crypto.randomUUID()}`).execute("run-watch", {
				op: "run_watch",
				repo: "acme/widgets",
			}),
		).rejects.toThrow("current checkout is ghe.example.com/acme/widgets");
		expect(jsonSpy).not.toHaveBeenCalled();
	});

	it("run_watch accepts a bare repo when GH_HOST names the checkout's host, leaving it host-less", async () => {
		process.env.GH_HOST = "ghe.example.com";
		vi.spyOn(github, "text").mockResolvedValue(`${ENTERPRISE_URL}\n`);
		mockCwdGit();
		const abort = new AbortController();
		const jsonSpy = abortAfterFirstPoll(abort, { workflow_runs: [] });

		await ghTool(`/tmp/gh-enterprise-ghhost-${crypto.randomUUID()}`)
			.execute("run-watch", { op: "run_watch", repo: "acme/widgets" }, abort.signal)
			.catch(() => {});

		expect(argsOf(jsonSpy)).toContain("/repos/acme/widgets/actions/runs");
		expect(argsOf(jsonSpy)).not.toContain("--hostname");
	});
});

describe("GitHub URL parsing", () => {
	it("keeps the host a full URL names so the request cannot drift to another instance", () => {
		expect(parsePullRequestUrl("https://ghe.example.com/acme/widgets/pull/7")).toEqual({
			repo: "ghe.example.com/acme/widgets",
			prNumber: 7,
		});
		// A host-less repo is resolved by `gh` against GH_HOST, so an explicit github.com must survive parsing too.
		expect(parseIssueUrl("https://github.com/acme/widgets/issues/7")).toEqual({
			repo: "github.com/acme/widgets",
			issueNumber: 7,
		});
	});
});

describe("current checkout repository with an upstream remote", () => {
	let repoDir: string;

	beforeEach(async () => {
		repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-upstream-remote-"));
		runGit(repoDir, ["init", "-q"]);
		runGit(repoDir, ["remote", "add", "origin", "git@github.com:acme/product.git"]);
		runGit(repoDir, ["remote", "add", "upstream", "https://github.com/vendor/engine.git"]);
		// `gh` ranks `upstream` above `origin`, so its unconfigured pick is the upstream.
		vi.spyOn(github, "text").mockResolvedValue("https://github.com/vendor/engine\n");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(repoDir);
	});

	const mockOriginView = (parent: { name: string; owner: { login: string } } | null) =>
		mockJson({ url: "https://github.com/acme/product", parent });

	it.each([
		["resolves to origin when origin is not a fork of the upstream gh picked", null, "acme/product"],
		["keeps the upstream when origin is its fork", { name: "engine", owner: { login: "vendor" } }, "vendor/engine"],
	])("%s", async (_label, parent, expected) => {
		mockOriginView(parent);
		expect(await tryResolveCurrentRepoFresh(repoDir, undefined)).toBe(expected);
	});

	it("keeps gh's pick when `gh repo set-default` chose a remote", async () => {
		runGit(repoDir, ["config", "remote.upstream.gh-resolved", "base"]);
		const jsonSpy = mockOriginView(null);
		expect(await tryResolveCurrentRepoFresh(repoDir, undefined)).toBe("vendor/engine");
		expect(jsonSpy).not.toHaveBeenCalled();
	});
});

describe("github search_code repo scoping", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		[
			"drops the default qualifier when the query already names the repo (case-insensitive), keeping the host",
			"ghe.example.com/Oven-Sh/Bun",
			"repo:oven-sh/bun transformSync",
			["--hostname", "ghe.example.com"],
			"q=repo:oven-sh/bun transformSync",
		],
		[
			"keeps the scope beside a negated repo:",
			"acme/app",
			"bug -repo:acme/app",
			[],
			"q=bug -repo:acme/app repo:acme/app",
		],
		[
			"keeps the scope when repo: sits inside a quoted phrase",
			"acme/app",
			'"repo:acme/app" bug',
			[],
			'q="repo:acme/app" bug repo:acme/app',
		],
		[
			"keeps the scope beside a different repo:",
			"acme/app",
			"repo:acme/other bug",
			[],
			"q=repo:acme/other bug repo:acme/app",
		],
	])("%s", async (_label, repo, query, hostArgs, expectedQuery) => {
		const jsonSpy = mockJson({ items: [] });
		await ghTool().execute("search-scope", { op: "search_code", repo, query });
		const args = argsOf(jsonSpy);
		expect(args).toContain(expectedQuery);
		for (const hostArg of hostArgs) expect(args).toContain(hostArg);
	});

	it("shows the fragment line holding the first match, not the fragment's first line", async () => {
		const fragment = "*/\nexport async function addMarketplace(source: string) {\n\treturn source;\n}";
		const start = fragment.indexOf("addMarketplace");
		mockJson({
			items: [
				{
					path: "src/manager.ts",
					repository: { full_name: "acme/repo" },
					text_matches: [
						{
							fragment,
							property: "content",
							matches: [{ text: "addMarketplace", indices: [start, start + 14] }],
						},
					],
				},
			],
		});
		const text = textOf(
			await ghTool().execute("search-hit", { op: "search_code", repo: "acme/repo", query: "addMarketplace" }),
		);
		expect(text).toContain("  Match: export async function addMarketplace(source: string) {");
		expect(text).not.toContain("Match: */");
	});

	it.each([
		["an OR query", "addMarketplace OR cloneMarketplace", true],
		["a single-quoted phrase", "'thread_spawn' subagent", true],
		["a plain query", "thread_spawn subagent", false],
	])("explains REST code-search syntax on an empty result for %s: %p", async (_label, query, hinted) => {
		mockJson({ items: [] });
		const text = textOf(await ghTool().execute("search-miss", { op: "search_code", repo: "acme/repo", query }));
		expect(text.includes("treats OR as a literal word")).toBe(hinted);
	});
});

describe("github file_read directories and line ranges", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const fileResponse = (content: string) => ({
		type: "file",
		encoding: "base64",
		content: Buffer.from(content).toString("base64"),
		html_url: "https://github.com/acme/repo/blob/main/f.txt",
	});
	const read = (filePath?: string) =>
		ghTool().execute("file-read", { op: "file_read", repo: "acme/repo", path: filePath });

	it("lists the root tree when path is omitted", async () => {
		const jsonSpy = mockJson([
			{ name: "src", path: "src", type: "dir" },
			{ name: "README.md", path: "README.md", type: "file" },
		]);
		const result = await read();
		expect(argsOf(jsonSpy)).toContain("/repos/acme/repo/contents");
		expect(textOf(result)).toBe("# Directory / in acme/repo\n\nEntries: 2\n\n- [dir] src/\n- [file] README.md");
	});

	it("flags a directory at the Contents API's 1,000-entry cap as possibly truncated", async () => {
		mockJson(Array.from({ length: 1000 }, (_, i) => ({ name: `f${i}.ts`, type: "file" })));
		const text = textOf(await read("dir"));
		expect(text).toContain("Entries: 1000+ (may be truncated)");
		expect(text).toContain("caps directory responses at 1,000 entries");
	});

	it("rejects a line range on a directory", async () => {
		mockJson([{ name: "a.ts", type: "file" }]);
		await expect(read("src:1-5")).rejects.toThrow("Line range is not supported for directory 'src'");
	});

	it.each([
		[
			"a closed range",
			"src/f.txt:2-4",
			"l1\r\nl2\r\nl3\r\nl4\r\nl5\r\n",
			"2|l2\n3|l3\n4|l4\n\n[Showing lines 2-4 of 5]",
		],
		["a tail", "src/f.txt:-2", "l1\nl2\nl3\nl4\nl5\n", "4|l4\n5|l5\n\n[Showing lines 4-5 of 5]"],
		["an open-ended range", "src/f.txt:4-", "l1\nl2\nl3\nl4\nl5", "4|l4\n5|l5\n\n[Showing lines 4-5 of 5]"],
		["a range past EOF", "src/f.txt:6-10", "l1\nl2\nl3\nl4\nl5\n", "[Line 6 is beyond end of file (5 lines total).]"],
		["a range covering the whole file", "src/f.txt:1-99", "l1\nl2\n", "1|l1\n2|l2"],
		["an empty file", "src/f.txt:-1", "", "[File is empty.]"],
		["a lone newline", "src/f.txt:-1", "\r\n", "1|"],
	])("numbers the lines of %s", async (_label, filePath, content, expected) => {
		const jsonSpy = mockJson(fileResponse(content));
		expect(textOf(await read(filePath))).toBe(expected);
		expect(argsOf(jsonSpy)).toContain("/repos/acme/repo/contents/src/f.txt");
	});

	it("keeps a bare :N suffix as part of the filename", async () => {
		const jsonSpy = mockJson(fileResponse("x"));
		expect(textOf(await read("reports/build:2024"))).toBe("x");
		expect(argsOf(jsonSpy)).toContain("/repos/acme/repo/contents/reports/build%3A2024");
	});

	it("rejects a reversed range before calling GitHub", async () => {
		const jsonSpy = mockJson(fileResponse("x"));
		await expect(read("src/f.txt:5-2")).rejects.toThrow("Invalid line range ':5-2'");
		expect(jsonSpy).not.toHaveBeenCalled();
	});

	it("reads a range-shaped literal name whole when the split path is missing", async () => {
		const jsonSpy = vi
			.spyOn(github, "json")
			.mockRejectedValueOnce(new ToolError("gh: Not Found (HTTP 404)"))
			.mockResolvedValueOnce(fileResponse("literal\n"));
		expect(textOf(await read("reports/test:1-2"))).toBe("literal\n");
		expect(argsOf(jsonSpy, 1)).toContain("/repos/acme/repo/contents/reports/test%3A1-2");
	});

	it("reports the split path when neither it nor the literal name exists", async () => {
		vi.spyOn(github, "json").mockRejectedValue(new ToolError("gh: Not Found (HTTP 404)"));
		await expect(read("reports/test:1-2")).rejects.toThrow(
			"GitHub file read failed for 'acme/repo@HEAD:reports/test': gh: Not Found (HTTP 404)",
		);
	});
});

describe("github pr_create cross-fork head hint", () => {
	let repoDir: string;

	beforeEach(async () => {
		repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-create-hint-"));
		runGit(repoDir, ["init", "-q"]);
		runGit(repoDir, ["remote", "add", "origin", "git@github.com:alice/widgets.git"]);
		vi.spyOn(github, "text").mockRejectedValue(
			new ToolError("pull request create failed: GraphQL: Head sha can't be blank, Head ref must be a branch"),
		);
		mockJson({ url: "https://github.com/alice/widgets", parent: null });
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(repoDir);
	});

	const create = (repo: string) =>
		new GithubTool(createSession(repoDir)).execute("pr-create", {
			op: "pr_create",
			repo,
			head: "feat/demo",
			title: "Demo",
		});

	it("suggests an owner-qualified head when origin is not the target repository", async () => {
		await expect(create("upstream-org/widgets")).rejects.toThrow(
			"Hint: 'origin' points to 'alice/widgets'; if 'feat/demo' was pushed to a user-owned fork, retry with head=\"alice:feat/demo\".",
		);
	});

	it("adds no hint when origin is the target repository", async () => {
		const error = await create("Alice/Widgets").catch((err: unknown) => err);
		expect(error).toBeInstanceOf(ToolError);
		expect((error as ToolError).message).not.toContain("Hint:");
	});
});

describe("github pr_update", () => {
	let cacheDir: string;
	let previousCacheDb: string | undefined;

	beforeEach(async () => {
		previousCacheDb = process.env.OMP_GITHUB_CACHE_DB;
		cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-update-cache-"));
		process.env.OMP_GITHUB_CACHE_DB = path.join(cacheDir, "github-cache.db");
		resetGithubCache();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		resetGithubCache();
		if (previousCacheDb === undefined) delete process.env.OMP_GITHUB_CACHE_DB;
		else process.env.OMP_GITHUB_CACHE_DB = previousCacheDb;
		await removeWithRetries(cacheDir);
	});

	const cachePr = (repo: string) =>
		putCached({ repo, kind: "pr", number: 42, includeComments: true, payload: { number: 42 }, rendered: repo });
	/** `gh pr …` write argv, in call order. */
	const prWrites = (spy: { mock: { calls: Array<unknown[]> } }) =>
		spy.mock.calls.map(call => call[1] as string[]).filter(args => args[0] === "pr");
	const update = (args: Record<string, unknown>) =>
		ghTool().execute("pr-update", { op: "pr_update", repo: "acme/repo", pr: "42", ...args } as never);

	it("requests exec approval", () => {
		expect(ghTool().approval({ op: "pr_update", pr: "42", title: "X" })).toBe("exec");
	});

	it.each([
		["an option-shaped identifier", { pr: "--help", title: "X" }, "must not start with '-'"],
		["several identifiers", { pr: ["1", "2"], title: "X" }, "single PR identifier"],
		["only blank fields", { title: "  ", body: "" }, "requires at least one field"],
		["a URL from another repo", { pr: "https://github.com/other/repo/pull/42", title: "X" }, "does not match"],
	])("rejects %s before writing", async (_label, args, message) => {
		const textSpy = vi.spyOn(github, "text").mockResolvedValue("");
		await expect(update(args)).rejects.toThrow(message);
		expect(textSpy).not.toHaveBeenCalled();
	});

	it("ignores a blank body instead of clearing the description", async () => {
		const textSpy = vi.spyOn(github, "text").mockResolvedValue("");
		mockJson({ number: 42, title: "Renamed" });
		await update({ title: "Renamed", body: "" });
		expect(prWrites(textSpy)).toEqual([["pr", "edit", "42", "--repo", "acme/repo", "--title", "Renamed"]]);
	});

	it("resolves a branch identifier against the checkout repo before writing to the PR URL", async () => {
		const textSpy = vi
			.spyOn(github, "text")
			.mockImplementation(async (_cwd, args) => (args[0] === "repo" ? "https://github.com/acme/repo\n" : ""));
		const jsonSpy = mockJson({ number: 42, url: "https://github.com/acme/repo/pull/42" });
		await ghTool(`/tmp/gh-pr-update-branch-${Date.now()}`).execute("pr-update", {
			op: "pr_update",
			pr: "feat/demo",
			title: "T",
		});
		expect(argsOf(jsonSpy)).toEqual(["pr", "view", "feat/demo", "--repo", "acme/repo", "--json", "number,url"]);
		expect(prWrites(textSpy)).toEqual([["pr", "edit", "https://github.com/acme/repo/pull/42", "--title", "T"]]);
	});

	it("writes to the checkout's current repo, not a stale memoized one", async () => {
		const cwd = `/tmp/gh-pr-update-fresh-${Date.now()}`;
		const repoView = (repo: string) =>
			vi.spyOn(github, "text").mockImplementation(async (_cwd, args) => (args[0] === "repo" ? `${repo}\n` : ""));
		repoView("https://github.com/other/repo");
		await resolveDefaultRepoMemoized(cwd);
		const textSpy = repoView("https://github.com/acme/repo");
		mockJson({ number: 42 });
		await ghTool(cwd).execute("pr-update", { op: "pr_update", pr: "42", title: "T" });
		expect(prWrites(textSpy)).toEqual([["pr", "edit", "42", "--repo", "acme/repo", "--title", "T"]]);
	});

	it.each([
		["reopens before marking ready", { state: "open", draft: false }, ["reopen", "ready"]],
		["converts to draft before closing", { state: "closed", draft: true }, ["ready", "close"]],
	])("%s", async (_label, args, order) => {
		const textSpy = vi.spyOn(github, "text").mockResolvedValue("");
		mockJson({ number: 42 });
		await update(args);
		const writes = prWrites(textSpy);
		expect(writes.map(argv => argv[1])).toEqual(order);
		expect(writes.some(argv => argv.includes("--undo"))).toBe(args.draft);
	});

	it("names the applied steps and invalidates only the target repo's cache when a later step fails", async () => {
		cachePr("acme/repo");
		cachePr("other/repo");
		vi.spyOn(github, "text").mockResolvedValueOnce("").mockRejectedValueOnce(new ToolError("gh pr ready failed"));
		await expect(update({ pr: "#42", title: "Partial", draft: true })).rejects.toThrow(
			"gh pr ready failed (already applied: edit)",
		);
		expect(getCached("acme/repo", "pr", 42, true)).toBeNull();
		expect(getCached("other/repo", "pr", 42, true)).not.toBeNull();
	});
});
