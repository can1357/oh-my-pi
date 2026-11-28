import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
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
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import type { GhToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/github";
import { withRepoLock } from "@oh-my-pi/pi-coding-agent/utils/repo-lock";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { hashPath, normalizePathForComparison, removeWithRetries, spillFileName } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "../helpers/mock-scheduler-clock";

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

// Isolate every `git` invocation in this file from the developer's host
// configuration. The fixture spawns dozens of git subprocesses against tiny
// throwaway repos; any leak from `~/.gitconfig` or system config (LFS filters,
// commit signing, hook paths, credential helpers, custom default branches)
// turns "git add" / "git commit" / "git push" into prompts or hard failures
// that are unrelated to what we're testing.
//
// Set these on `process.env` so they apply to both the local `runGit` helper
// AND the impl's `git.ts::runCommand`, which spreads `process.env` into every
// spawn. `/dev/null` is the documented way to tell git "use no config from
// this scope". `GIT_TERMINAL_PROMPT=0` + `GIT_ASKPASS=true` guarantee git
// never blocks on stdin waiting for credentials or a GPG passphrase.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_TERMINAL_PROMPT = "0";
process.env.GIT_ASKPASS = "true";
// `XDG_CONFIG_HOME`, if set, lets git re-discover a global config under
// `$XDG_CONFIG_HOME/git/config` even after we pin `GIT_CONFIG_GLOBAL`. Clear
// it so the override is absolute.
delete process.env.XDG_CONFIG_HOME;

function createSession(
	cwd: string = "/tmp/test",
	settings: Settings = Settings.isolated({ "github.enabled": true }),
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
					const artifactId = String(nextArtifactId++);
					return {
						id: artifactId,
						path: path.join(artifactsDir, spillFileName(artifactId)),
					};
				}
			: undefined,
		getSessionSpawns: () => null,
		settings,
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
		const stderr = new TextDecoder().decode(result.stderr).trim();
		const stdout = new TextDecoder().decode(result.stdout).trim();
		const detail = stderr || stdout || `exit code ${result.exitCode}`;
		throw new Error(`git ${args.join(" ")} failed: ${detail}`);
	}

	return new TextDecoder().decode(result.stdout).trim();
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

// Building the fixture is the dominant setup cost in this file. Build one
// immutable template in `beforeAll`, using bare clones instead of repeatedly
// pushing each branch, then materialize independent per-test copies via `fs.cp`.
// Each copy is an independent repo tree, so mutating tests cannot contaminate
// one another.
let prFixtureTemplate: PrFixture | null = null;

async function buildPrFixtureTemplate(): Promise<PrFixture> {
	const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-tool-template-"));
	const repoRoot = path.join(baseDir, "repo");
	const originBare = path.join(baseDir, "origin.git");
	const forkBare = path.join(baseDir, "fork.git");
	const headRefName = "feature/contributor-fix";

	await fs.mkdir(repoRoot, { recursive: true });
	runGit(baseDir, ["init", "-b", "main", repoRoot]);
	// createPrFixture copies this tree with fs.cp; a background
	// `git maintenance run --auto` lock would race the copy.
	runGit(repoRoot, ["config", "maintenance.auto", "false"]);
	runGit(repoRoot, ["config", "gc.auto", "0"]);
	await fs.writeFile(path.join(repoRoot, "README.md"), "base\n");
	runGit(repoRoot, ["add", "README.md"]);
	runGit(repoRoot, ["commit", "-m", "base commit"]);

	runGit(repoRoot, ["checkout", "-b", headRefName]);
	await fs.writeFile(path.join(repoRoot, "README.md"), "base\nfeature\n");
	runGit(repoRoot, ["commit", "-am", "feature commit"]);
	const headRefOid = (await fs.readFile(path.join(repoRoot, ".git", "refs", "heads", headRefName), "utf8")).trim();

	const otherRefName = "feature/another";
	runGit(repoRoot, ["checkout", "-b", otherRefName, "main"]);
	await fs.writeFile(path.join(repoRoot, "OTHER.md"), "other\n");
	runGit(repoRoot, ["add", "OTHER.md"]);
	runGit(repoRoot, ["commit", "-m", "another commit"]);
	const otherRefOid = (await fs.readFile(path.join(repoRoot, ".git", "refs", "heads", otherRefName), "utf8")).trim();
	runGit(repoRoot, ["checkout", "main"]);

	// Local bare clones copy every prepared branch in one process each. The old
	// setup initialized both remotes and then paid a separate push for main and
	// every feature branch.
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
	// Remote URLs in the copied repo still point at the template's absolute
	// `origin.git`/`fork.git`. Repoint them at this copy so pushes/fetches stay
	// isolated and `remote get-url` assertions match the returned paths.
	runGit(repoRoot, ["remote", "set-url", "origin", originBare]);
	runGit(repoRoot, ["remote", "set-url", "forksrc", forkBare]);

	const worktreesDir = path.join(baseDir, "worktrees");
	const previousWorktreesDir = process.env.OMP_WORKTREE_DIR;
	const previousCacheDb = process.env.OMP_GITHUB_CACHE_DB;
	process.env.OMP_WORKTREE_DIR = worktreesDir;
	process.env.OMP_GITHUB_CACHE_DB = path.join(baseDir, "github-cache.db");
	resetGithubCache();

	return {
		baseDir,
		repoRoot,
		originBare,
		forkBare,
		headRefName: template.headRefName,
		headRefOid: template.headRefOid,
		otherRefName: template.otherRefName,
		otherRefOid: template.otherRefOid,
		worktreesDir,
		cleanup: async () => {
			// A real pr_push opens the cache singleton to invalidate PR rows.
			// Close its SQLite handle before removing the fixture on Windows.
			resetGithubCache();
			if (previousWorktreesDir === undefined) delete process.env.OMP_WORKTREE_DIR;
			else process.env.OMP_WORKTREE_DIR = previousWorktreesDir;
			if (previousCacheDb === undefined) delete process.env.OMP_GITHUB_CACHE_DB;
			else process.env.OMP_GITHUB_CACHE_DB = previousCacheDb;
			await removeWithRetries(baseDir);
		},
	};
}

/**
 * Compute the auto-derived worktree path for a given primary repo root and
 * local branch name, mirroring the encoding used by `pr_checkout`. Resolves
 * symlinks (matches the production `fs.realpath` step) so assertions match
 * the value rendered into the tool result.
 */
async function expectedWorktreePath(worktreesDir: string, primaryRoot: string, localBranch: string): Promise<string> {
	const prNumber = localBranch.replace(/^pr-/, "");
	const segment = `${prNumber}-${hashPath(primaryRoot)}`;
	return fs.realpath(path.join(worktreesDir, segment));
}

describe("sanitizeRemoteName", () => {
	it("prefixes sanitized fork owners and falls back to a bare fork remote", () => {
		expect(sanitizeRemoteName("Octo_Cat.Org")).toBe("fork-octo-cat-org");
		expect(sanitizeRemoteName("__")).toBe("fork");
	});
});

describe("parsePrUnifiedDiff", () => {
	it("parses quoted diff headers instead of falling back to unknown paths", () => {
		const diff = [
			'diff --git "a/src/file with spaces.ts" "b/src/file with spaces.ts"',
			"index 0000000..1111111 100644",
			'--- "a/src/file with spaces.ts"',
			'+++ "b/src/file with spaces.ts"',
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");

		const parsed = parsePrUnifiedDiff(diff);

		expect(parsed.files).toHaveLength(1);
		expect(parsed.files[0]).toMatchObject({
			path: "src/file with spaces.ts",
			additions: 1,
			deletions: 1,
			changeType: "modified",
		});
		expect(parsed.files[0]?.oldPath).toBeUndefined();
	});

	it("counts hunk lines whose content starts with file-header markers", () => {
		const diff = [
			"diff --git a/src/headings.md b/src/headings.md",
			"index 0000000..1111111 100644",
			"--- a/src/headings.md",
			"+++ b/src/headings.md",
			"@@ -1 +1 @@",
			"---- removed heading marker",
			"++++ added heading marker",
		].join("\n");

		const parsed = parsePrUnifiedDiff(diff);

		expect(parsed.files[0]).toMatchObject({
			path: "src/headings.md",
			additions: 1,
			deletions: 1,
			changeType: "modified",
		});
	});
});

describe("getOrFetchPrDiff diff-too-large fallback", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function http406(): Error {
		return new Error(
			"could not find pull request diff: HTTP 406: Sorry, the diff exceeded the maximum number of lines (20000)",
		);
	}

	it("reassembles a unified diff from the per-file API when gh pr diff returns HTTP 406", async () => {
		vi.spyOn(github, "text").mockRejectedValue(http406());
		const jsonSpy = vi
			.spyOn(github, "json")
			.mockResolvedValueOnce({ changed_files: 2 } as never)
			.mockResolvedValueOnce([
				{
					filename: "src/big.ts",
					status: "modified",
					additions: 2,
					deletions: 1,
					patch: "@@ -1,2 +1,3 @@\n-old\n+new one\n+new two",
				},
				{
					filename: "src/added.ts",
					status: "added",
					additions: 1,
					deletions: 0,
					patch: "@@ -0,0 +1 @@\n+brand new",
				},
			] as unknown as never);

		const result = await getOrFetchPrDiff({
			cwd: "/tmp/test",
			repo: "owner/repo",
			number: 79,
			cacheAuthKey: null,
		});

		expect(result.payload.files.map(f => f.path)).toEqual(["src/big.ts", "src/added.ts"]);
		expect(result.payload.files[0]).toMatchObject({ additions: 2, deletions: 1, changeType: "modified" });
		expect(result.payload.files[1]).toMatchObject({ additions: 1, deletions: 0, changeType: "added" });
		// The reassembled diff parses through parsePrUnifiedDiff identically.
		expect(result.payload.unified).toContain("diff --git a/src/big.ts b/src/big.ts");
		expect(result.payload.unified).toContain("new file mode");
		// The metadata lookup precedes the files endpoint.
		expect(jsonSpy.mock.calls[1]?.[1]).toContain("/repos/owner/repo/pulls/79/files");
	});

	it("keeps files with omitted patches visible instead of dropping them", async () => {
		vi.spyOn(github, "text").mockRejectedValue(http406());
		vi.spyOn(github, "json")
			.mockResolvedValueOnce({ changed_files: 1 } as never)
			.mockResolvedValueOnce([
				{ filename: "assets/logo.png", status: "modified", additions: 0, deletions: 0 },
			] as unknown as never);

		const result = await getOrFetchPrDiff({
			cwd: "/tmp/test",
			repo: "owner/repo",
			number: 80,
			cacheAuthKey: null,
		});

		expect(result.payload.files.map(f => f.path)).toEqual(["assets/logo.png"]);
		expect(result.payload.unified).toContain("patch unavailable");
	});

	it("preserves paths containing a diff-header delimiter", async () => {
		vi.spyOn(github, "text").mockRejectedValue(http406());
		vi.spyOn(github, "json")
			.mockResolvedValueOnce({ changed_files: 1 } as never)
			.mockResolvedValueOnce([
				{
					filename: "dir b/file.ts",
					status: "modified",
					additions: 1,
					deletions: 1,
					patch: "@@ -1 +1 @@\n-old\n+new",
				},
			] as unknown as never);

		const result = await getOrFetchPrDiff({
			cwd: "/tmp/test",
			repo: "owner/repo",
			number: 83,
			cacheAuthKey: null,
		});

		expect(result.payload.files[0]).toMatchObject({ path: "dir b/file.ts", additions: 1, deletions: 1 });
		expect(result.payload.unified).toContain('diff --git "a/dir b/file.ts" "b/dir b/file.ts"');
	});

	it("rejects instead of silently reviewing a PR beyond the files API cap", async () => {
		vi.spyOn(github, "text").mockRejectedValue(http406());
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValueOnce({ changed_files: 3001 } as never);

		await expect(
			getOrFetchPrDiff({ cwd: "/tmp/test", repo: "owner/repo", number: 82, cacheAuthKey: null }),
		).rejects.toThrow("exceeding GitHub's 3000-file limit");
		expect(jsonSpy.mock.calls).toHaveLength(1);
		expect(jsonSpy.mock.calls[0]?.[1]).toContain("/repos/owner/repo/pulls/82");
	});

	it("propagates non-406 errors without hitting the files endpoint", async () => {
		vi.spyOn(github, "text").mockRejectedValue(new Error("authentication required"));
		const jsonSpy = vi.spyOn(github, "json");

		await expect(
			getOrFetchPrDiff({ cwd: "/tmp/test", repo: "owner/repo", number: 81, cacheAuthKey: null }),
		).rejects.toThrow("authentication required");
		expect(jsonSpy).not.toHaveBeenCalled();
	});
});

describe("GitHub command runner", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("preserves structured API validation details hidden by generic stderr", async () => {
		vi.spyOn(github, "run").mockResolvedValue({
			exitCode: 1,
			stdout: JSON.stringify({
				message: "Validation Failed",
				errors: [
					{
						message:
							"The search contains only logical operators without search terms. " +
							"Logical operators only apply to text, not to qualifiers.",
					},
				],
			}),
			stderr: "gh: Validation Failed (HTTP 422)",
		});

		await expect(github.json("/tmp", ["api", "-X", "GET", "/search/issues"])).rejects.toThrow(
			"gh: Validation Failed (HTTP 422)\n" +
				"GitHub details:\n" +
				"- The search contains only logical operators without search terms. " +
				"Logical operators only apply to text, not to qualifiers.",
		);
	});

	it("formats structured API field errors that carry no message", async () => {
		vi.spyOn(github, "run").mockResolvedValue({
			exitCode: 1,
			stdout: JSON.stringify({
				message: "Validation Failed",
				errors: [{ resource: "Search", field: "q", code: "missing" }],
			}),
			stderr: "gh: Validation Failed (HTTP 422)",
		});

		await expect(github.json("/tmp", ["api", "-X", "GET", "/search/issues"])).rejects.toThrow(
			"gh: Validation Failed (HTTP 422)\nGitHub details:\n- Search.q: missing",
		);
	});

	it("does not duplicate structured details already rendered by gh", async () => {
		const detail = "Field 'fieldThatDoesNotExist' doesn't exist on type 'Repository'";
		vi.spyOn(github, "run").mockResolvedValue({
			exitCode: 1,
			stdout: JSON.stringify({ errors: [{ message: detail }] }),
			stderr: `gh: ${detail}`,
		});

		await expect(github.json("/tmp", ["api", "graphql"])).rejects.toThrow(new RegExp(`^gh: ${detail}$`));
	});

	it("retains the existing error when stdout is not structured JSON", async () => {
		vi.spyOn(github, "run").mockResolvedValue({
			exitCode: 1,
			stdout: "upstream proxy returned HTML",
			stderr: "gh: request failed (HTTP 502)",
		});

		await expect(github.json("/tmp", ["api", "-X", "GET", "/user"])).rejects.toThrow("gh: request failed (HTTP 502)");
	});

	it("preserves translated authentication failures without extra API details", async () => {
		vi.spyOn(github, "run").mockResolvedValue({
			exitCode: 1,
			stdout: JSON.stringify({ message: "Bad credentials" }),
			stderr: "gh: To authenticate, run gh auth login",
		});

		await expect(github.json("/tmp", ["api", "/user"])).rejects.toThrow(
			/^GitHub CLI is not authenticated\. Run `gh auth login`\.$/,
		);
	});
});

describe("github tool", () => {
	beforeAll(async () => {
		prFixtureTemplate = await buildPrFixtureTemplate();
	});

	afterAll(async () => {
		if (prFixtureTemplate) {
			await removeWithRetries(prFixtureTemplate.baseDir);
			prFixtureTemplate = null;
		}
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("formats repository metadata into readable text", async () => {
		vi.spyOn(github, "json").mockResolvedValue({
			nameWithOwner: "cli/cli",
			description: "GitHub CLI",
			url: "https://github.com/cli/cli",
			defaultBranchRef: { name: "trunk" },
			homepageUrl: "https://cli.github.com",
			forkCount: 1234,
			isArchived: false,
			isFork: false,
			primaryLanguage: { name: "Go" },
			repositoryTopics: [{ name: "cli" }, { name: "github" }],
			stargazerCount: 4567,
			updatedAt: "2026-04-01T10:00:00Z",
			viewerPermission: "WRITE",
			visibility: "PUBLIC",
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("repo-view", { op: "repo_view", repo: "cli/cli" });
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# cli/cli");
		expect(text).toContain("GitHub CLI");
		expect(text).toContain("Default branch: trunk");
		expect(text).toContain("Stars: 4567");
		expect(text).toContain("Topics: cli, github");
	});

	it("reads repository text through GitHub's JSON contents API", async () => {
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValue({
			type: "file",
			encoding: "base64",
			size: 20,
			content: Buffer.from('{"version":"16.3.11"}\n').toString("base64"),
			html_url: "https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/package.json",
		});
		const tool = new GithubTool(createSession());
		const result = await tool.execute("file-read", {
			op: "file_read",
			repo: "can1357/oh-my-pi",
			branch: "main",
			path: "packages/coding-agent/package.json",
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toBe('{"version":"16.3.11"}\n');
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

	it("adds repository, revision, and path context to file-read failures", async () => {
		vi.spyOn(github, "json").mockRejectedValue(new ToolError("gh: Not Found (HTTP 404)"));
		const tool = new GithubTool(createSession());

		await expect(
			tool.execute("file-read", {
				op: "file_read",
				repo: "openai/codex",
				branch: "main",
				path: "Cargo.toml",
			}),
		).rejects.toThrow("GitHub file read failed for 'openai/codex@main:Cargo.toml': gh: Not Found (HTTP 404)");
	});

	it("returns GitHub images as model image content", async () => {
		vi.spyOn(github, "json").mockResolvedValue({
			type: "file",
			encoding: "base64",
			size: Buffer.byteLength(TINY_PNG_BASE64, "base64"),
			content: TINY_PNG_BASE64,
			html_url: "https://github.com/anomalyco/opencode/blob/main/packages/web/src/assets/lander/screenshot.png",
		});
		const tool = new GithubTool(
			createSession("/tmp/test", Settings.isolated({ "github.enabled": true, "images.autoResize": false })),
		);
		const result = await tool.execute("file-read", {
			op: "file_read",
			repo: "anomalyco/opencode",
			branch: "main",
			path: "packages/web/src/assets/lander/screenshot.png",
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("Image file: packages/web/src/assets/lander/screenshot.png");
		expect(result.content).toContainEqual({
			type: "image",
			data: TINY_PNG_BASE64,
			mimeType: "image/png",
		});
	});

	it("identifies files GitHub returns without inline bytes", async () => {
		const sourceUrl = "https://github.com/anomalyco/opencode/blob/main/packages/web/src/assets/lander/screenshot.png";
		vi.spyOn(github, "json").mockResolvedValue({
			type: "file",
			encoding: "none",
			size: 2 * 1024 * 1024,
			html_url: sourceUrl,
		});
		const tool = new GithubTool(createSession());
		const result = await tool.execute("file-read", {
			op: "file_read",
			repo: "anomalyco/opencode",
			branch: "main",
			path: "packages/web/src/assets/lander/screenshot.png",
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("GitHub did not return file bytes");
		expect(text).toContain("packages/web/src/assets/lander/screenshot.png");
		expect(text).toContain(sourceUrl);
	});

	it("creates a pull request via gh and renders the resulting summary", async () => {
		const textCalls: string[][] = [];
		const textSpy = vi.spyOn(github, "text").mockImplementation(async (_cwd, args) => {
			textCalls.push([...args]);
			return "https://github.com/owner/repo/pull/77\n";
		});
		const jsonCalls: string[][] = [];
		const jsonSpy = vi.spyOn(github, "json").mockImplementation(async (_cwd, args) => {
			jsonCalls.push([...args]);
			return {
				number: 77,
				title: "Add gizmo",
				state: "OPEN",
				isDraft: true,
				baseRefName: "main",
				headRefName: "feature/gizmo",
				author: { login: "octocat" },
				createdAt: "2026-05-01T09:00:00Z",
				labels: [{ name: "enhancement" }],
				body: "Adds a gizmo.",
				url: "https://github.com/owner/repo/pull/77",
			} as never;
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("pr-create", {
			op: "pr_create",
			repo: "owner/repo",
			title: "Add gizmo",
			body: "Adds a gizmo.",
			base: "main",
			head: "feature/gizmo",
			draft: true,
			reviewer: ["reviewer1"],
			label: ["enhancement"],
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		// gh pr create invocation: must pass --repo, --title, --base, --head,
		// --draft, --reviewer, --label, and route the body through --body-file
		// (not --body, to keep multi-KB bodies clear of argv-length limits).
		expect(textSpy).toHaveBeenCalledTimes(1);
		const createArgs = textCalls[0];
		expect(createArgs.slice(0, 2)).toEqual(["pr", "create"]);
		expect(createArgs).toEqual(expect.arrayContaining(["--repo", "owner/repo"]));
		expect(createArgs).toEqual(expect.arrayContaining(["--title", "Add gizmo"]));
		expect(createArgs).toEqual(expect.arrayContaining(["--base", "main"]));
		expect(createArgs).toEqual(expect.arrayContaining(["--head", "feature/gizmo"]));
		expect(createArgs).toContain("--draft");
		expect(createArgs).toEqual(expect.arrayContaining(["--reviewer", "reviewer1"]));
		expect(createArgs).toEqual(expect.arrayContaining(["--label", "enhancement"]));
		const bodyFlagIndex = createArgs.indexOf("--body-file");
		expect(bodyFlagIndex).toBeGreaterThanOrEqual(0);
		const bodyFilePath = createArgs[bodyFlagIndex + 1];
		expect(bodyFilePath).toMatch(/gh-pr-body-/);
		expect(createArgs).not.toContain("--body");

		// Follow-up summary fetch must target the parsed PR number/repo.
		expect(jsonSpy).toHaveBeenCalledTimes(1);
		const viewArgs = jsonCalls[0];
		expect(viewArgs.slice(0, 3)).toEqual(["pr", "view", "77"]);
		expect(viewArgs).toEqual(expect.arrayContaining(["--repo", "owner/repo"]));

		// Output: PR number + summary rendered, URL surfaces, body is not echoed.
		expect(text).toContain("# Created Pull Request #77: Add gizmo");
		expect(text).toContain("URL: https://github.com/owner/repo/pull/77");
		expect(text).toContain("Draft: true");
		expect(text).toContain("Base: main");
		expect(text).toContain("Head: feature/gizmo");
		expect(text).toContain("Labels: enhancement");
		expect(text).not.toContain("Adds a gizmo.");
	});

	it("rejects pr_create when neither title nor fill is supplied", async () => {
		const textSpy = vi.spyOn(github, "text");
		const jsonSpy = vi.spyOn(github, "json");
		const tool = new GithubTool(createSession());

		await expect(tool.execute("pr-create", { op: "pr_create", repo: "owner/repo" })).rejects.toThrow(
			"title is required unless fill is true",
		);
		expect(textSpy).not.toHaveBeenCalled();
		expect(jsonSpy).not.toHaveBeenCalled();
	});

	it("formats pull request search results", async () => {
		vi.spyOn(github, "json").mockResolvedValue({
			items: [
				{
					number: 101,
					title: "Add feature",
					state: "open",
					user: { login: "dev1" },
					repository_url: "https://api.github.com/repos/owner/repo",
					labels: [{ name: "feature" }],
					created_at: "2026-04-01T08:00:00Z",
					updated_at: "2026-04-01T09:00:00Z",
					html_url: "https://github.com/owner/repo/pull/101",
					pull_request: { merged_at: null },
				},
				{
					number: 102,
					title: "Fix regression",
					state: "closed",
					user: { login: "dev2" },
					repository_url: "https://api.github.com/repos/owner/repo",
					labels: [],
					created_at: "2026-03-31T08:00:00Z",
					updated_at: "2026-03-31T09:00:00Z",
					html_url: "https://github.com/owner/repo/pull/102",
					pull_request: { merged_at: "2026-03-31T10:00:00Z" },
				},
			],
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("search-prs", {
			op: "search_prs",
			query: "feature",
			repo: "owner/repo",
			limit: 2,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# GitHub pull requests search");
		expect(text).toContain("Query: feature");
		expect(text).toContain("Repository: owner/repo");
		expect(text).toContain("- #101 Add feature");
		expect(text).toContain("  State: open");
		expect(text).toContain("  Labels: feature");
		expect(text).toContain("- #102 Fix regression");
		// merged_at present → state surfaces as "merged" even though the API says "closed".
		expect(text).toContain("  State: merged");
	});

	it("calls /search/issues via gh api with the full query verbatim (including leading-dash terms)", async () => {
		const runGhJsonSpy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });

		const tool = new GithubTool(createSession());
		await tool.execute("search-issues", {
			op: "search_issues",
			query: "-label:bug",
			repo: "owner/repo",
			limit: 1,
		});
		await tool.execute("search-prs", {
			op: "search_prs",
			query: "-label:bug",
			repo: "owner/repo",
			limit: 1,
		});

		const issueArgs = runGhJsonSpy.mock.calls[0]?.[1];
		const prArgs = runGhJsonSpy.mock.calls[1]?.[1];

		// `gh api` carries each form field separately, so leading dashes inside `q=` are not
		// parsed as flags — replaces the historical `--` positional workaround.
		expect(issueArgs?.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/issues"]);
		expect(issueArgs).toContain("q=-label:bug repo:owner/repo is:issue");
		expect(issueArgs).toContain("per_page=1");
		expect(prArgs?.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/issues"]);
		expect(prArgs).toContain("q=-label:bug repo:owner/repo is:pr");
		expect(prArgs).toContain("per_page=1");
	});

	it("parseSearchDateBound: relative duration walks back from `now` and returns YYYY-MM-DD", () => {
		const now = new Date("2026-05-12T15:00:00Z");
		expect(parseSearchDateBound("3d", now)).toBe("2026-05-09");
		expect(parseSearchDateBound("2w", now)).toBe("2026-04-28");
		expect(parseSearchDateBound("12h", now)).toBe("2026-05-12");
		expect(parseSearchDateBound("1mo", now)).toBe("2026-04-12");
		expect(parseSearchDateBound("1y", now)).toBe("2025-05-12");
	});

	it("parseSearchDateBound: passes ISO dates through and normalizes ISO datetimes", () => {
		expect(parseSearchDateBound("2026-05-01")).toBe("2026-05-01");
		expect(parseSearchDateBound("2026-05-01T08:30:00Z")).toBe("2026-05-01T08:30:00Z");
		expect(parseSearchDateBound("2026-05-01T08:30:00.250Z")).toBe("2026-05-01T08:30:00Z");
	});

	it("parseSearchDateBound: rejects unparseable input", () => {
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

	it("search_issues: appends a created:>= qualifier built from `since` and tags `is:issue`", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await tool.execute("search-issues", {
			op: "search_issues",
			query: "is:open",
			repo: "owner/repo",
			since: "2026-05-01",
			limit: 5,
		});

		const args = spy.mock.calls[0]?.[1];
		expect(args).toContain("q=is:open created:>=2026-05-01 repo:owner/repo is:issue");
	});

	it("search_prs: builds a qualifier-only query when `query` is omitted and tags `is:pr`", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await tool.execute("search-prs", {
			op: "search_prs",
			repo: "owner/repo",
			since: "2026-05-01",
			until: "2026-05-09",
			dateField: "updated",
			limit: 5,
		});

		const args = spy.mock.calls[0]?.[1];
		expect(args).toContain("q=updated:2026-05-01..2026-05-09 repo:owner/repo is:pr");
	});

	it("search_prs: errors when neither `query` nor a date bound is provided", async () => {
		vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await expect(tool.execute("search-prs", { op: "search_prs", repo: "owner/repo" })).rejects.toThrow(
			/query is required/,
		);
	});

	it("search_commits: forces `committer-date` regardless of `dateField`", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await tool.execute("search-commits", {
			op: "search_commits",
			query: "refactor",
			repo: "owner/repo",
			since: "2026-05-01",
			dateField: "updated",
			limit: 5,
		});

		const args = spy.mock.calls[0]?.[1];
		expect(args?.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/commits"]);
		expect(args).toContain("q=refactor committer-date:>=2026-05-01 repo:owner/repo");
	});

	it("search_repos: maps dateField=updated to the `pushed:` qualifier", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		await tool.execute("search-repos", {
			op: "search_repos",
			query: "language:rust",
			since: "2026-05-01",
			dateField: "updated",
			limit: 1,
		});

		const args = spy.mock.calls[0]?.[1];
		expect(args?.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/repositories"]);
		expect(args).toContain("q=language:rust pushed:>=2026-05-01");
	});

	it("search_code: treats validated empty date placeholders as omitted", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		const request: ToolCall = {
			type: "toolCall",
			id: "search-code-empty-dates",
			name: tool.name,
			arguments: {
				op: "search_code",
				query: "transformer_infer.py",
				repo: "ModelTC/LightX2V",
				since: "",
				until: "",
				dateField: "created",
			},
		};

		const result = await tool.execute(request.id, tool.parameters.assert(validateToolArguments(tool, request)));
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("No code matches found.");
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0]?.[1]).toContain("q=transformer_infer.py repo:ModelTC/LightX2V");
	});

	it("search_code: rejects validated non-empty since and until values", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession());
		const requests: ToolCall[] = [
			{
				type: "toolCall",
				id: "search-code-since",
				name: tool.name,
				arguments: { op: "search_code", query: "foo", since: "3d" },
			},
			{
				type: "toolCall",
				id: "search-code-until",
				name: tool.name,
				arguments: { op: "search_code", query: "foo", until: "2026-05-01" },
			},
		];

		for (const request of requests) {
			await expect(
				tool.execute(request.id, tool.parameters.assert(validateToolArguments(tool, request))),
			).rejects.toThrow(/search_code does not support since\/until/);
		}
		expect(spy).not.toHaveBeenCalled();
	});

	it("formats code search results with paths, repo, sha, and match fragment", async () => {
		const spy = vi.spyOn(github, "json").mockResolvedValue({
			items: [
				{
					path: "src/lib.ts",
					repository: { full_name: "owner/repo" },
					sha: "abcdef1234567890",
					html_url: "https://github.com/owner/repo/blob/abcdef1234567890/src/lib.ts",
					text_matches: [{ fragment: "function findThing(): void {\n  ...\n}", property: "content" }],
				},
			],
		});
		const tool = new GithubTool(createSession());

		const request: ToolCall = {
			type: "toolCall",
			id: "search-code-results",
			name: tool.name,
			arguments: {
				op: "search_code",
				query: "findThing",
				repo: "owner/repo",
				limit: 1,
			},
		};
		const result = await tool.execute(request.id, tool.parameters.assert(validateToolArguments(tool, request)));
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# GitHub code search");
		expect(text).toContain("Query: findThing");
		expect(text).toContain("Repository: owner/repo");
		expect(text).toContain("- src/lib.ts");
		expect(text).toContain("  Repo: owner/repo");
		expect(text).toContain("  Commit: abcdef123456");
		expect(text).toContain("  Match: function findThing(): void {");

		// Code search needs the text-match accept header to populate `text_matches`.
		const args = spy.mock.calls[0]?.[1] ?? [];
		const acceptIndex = args.indexOf("Accept: application/vnd.github.text-match+json");
		expect(acceptIndex).toBeGreaterThan(-1);
		expect(args[acceptIndex - 1]).toBe("-H");
		expect(args).toContain("q=findThing repo:owner/repo");
	});

	it("formats commit search results with short sha and message subject", async () => {
		vi.spyOn(github, "json").mockResolvedValue({
			items: [
				{
					sha: "0123456789abcdef",
					author: { login: "octocat" },
					commit: {
						message: "Fix flaky test\n\nMore detail in the body.",
						author: { name: "Mona Lisa", email: "mona@example.com", date: "2026-04-01T12:00:00Z" },
					},
					repository: { full_name: "owner/repo" },
					html_url: "https://github.com/owner/repo/commit/0123456789abcdef",
				},
			],
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("search-commits", {
			op: "search_commits",
			query: "fix flaky",
			repo: "owner/repo",
			limit: 1,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# GitHub commits search");
		expect(text).toContain("- 0123456789ab Fix flaky test");
		expect(text).not.toContain("More detail in the body.");
		expect(text).toContain("  Author: @octocat");
		expect(text).toContain("  Date: 2026-04-01T12:00:00Z");
	});

	it("formats repository search results and never injects the repo qualifier", async () => {
		const runGhJsonSpy = vi.spyOn(github, "json").mockResolvedValue({
			items: [
				{
					full_name: "octocat/hello-world",
					description: "First line.\nSecond line should not surface.",
					language: "TypeScript",
					stargazers_count: 42,
					forks_count: 7,
					open_issues_count: 3,
					visibility: "public",
					archived: false,
					fork: false,
					updated_at: "2026-04-01T09:00:00Z",
					html_url: "https://github.com/octocat/hello-world",
				},
			],
		});

		const tool = new GithubTool(createSession());
		const result = await tool.execute("search-repos", {
			op: "search_repos",
			query: "language:typescript stars:>100",
			repo: "ignored/value",
			limit: 1,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(text).toContain("# GitHub repositories search");
		expect(text).toContain("- octocat/hello-world");
		expect(text).toContain("  Description: First line.");
		expect(text).not.toContain("Second line should not surface.");
		expect(text).toContain("  Language: TypeScript");
		expect(text).toContain("  Stars: 42");

		const reposArgs = runGhJsonSpy.mock.calls[0]?.[1] ?? [];
		expect(reposArgs.slice(0, 4)).toEqual(["api", "-X", "GET", "/search/repositories"]);
		// `repo:` is ignored for repository searches even when supplied — query is forwarded as-is.
		expect(reposArgs).toContain("q=language:typescript stars:>100");
		expect(reposArgs.some(arg => typeof arg === "string" && arg.includes("repo:ignored/value"))).toBe(false);
	});

	it("search_prs: defaults `repo:` to the current checkout when `repo` is omitted", async () => {
		const textSpy = vi.spyOn(github, "text").mockResolvedValue("https://github.com/acme/widgets\n");
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession("/tmp/gh-default-prs"));
		await tool.execute("search-prs", {
			op: "search_prs",
			query: "is:open",
			limit: 1,
		});

		// `gh repo view --json url` runs against the session cwd to fetch the default
		// scope; the resolved owner/repo gets layered onto the API query.
		expect(textSpy).toHaveBeenCalled();
		const repoViewArgs = textSpy.mock.calls[0]?.[1] ?? [];
		expect(repoViewArgs.slice(0, 2)).toEqual(["repo", "view"]);
		expect(repoViewArgs).toContain("url");

		const apiArgs = jsonSpy.mock.calls[0]?.[1] ?? [];
		expect(apiArgs).toContain("q=is:open repo:acme/widgets is:pr");
	});

	it("search_issues: skips the current-repo default when the query already carries a scope qualifier", async () => {
		const textSpy = vi.spyOn(github, "text").mockResolvedValue("https://github.com/acme/widgets\n");
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession("/tmp/gh-default-skip-qualifier"));
		await tool.execute("search-issues", {
			op: "search_issues",
			query: "is:open org:torvalds",
			limit: 1,
		});

		// Explicit `org:` qualifier suppresses the auto-resolved `repo:` injection.
		expect(textSpy).not.toHaveBeenCalled();
		const apiArgs = jsonSpy.mock.calls[0]?.[1] ?? [];
		expect(apiArgs).toContain("q=is:open org:torvalds is:issue");
		expect(apiArgs.some(a => typeof a === "string" && a.startsWith("q=") && a.includes("repo:acme/widgets"))).toBe(
			false,
		);
	});

	it("search_code: falls back to global search when `gh repo view` cannot resolve the current checkout", async () => {
		const textSpy = vi.spyOn(github, "text").mockRejectedValue(new Error("not a git repository"));
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession("/tmp/gh-default-no-remote"));
		await tool.execute("search-code", {
			op: "search_code",
			query: "findThing",
			limit: 1,
		});

		expect(textSpy).toHaveBeenCalled();
		const apiArgs = jsonSpy.mock.calls[0]?.[1] ?? [];
		// No `repo:` should be injected — resolution failed, so the search proceeds globally.
		expect(apiArgs).toContain("q=findThing");
		expect(apiArgs.some(a => typeof a === "string" && a.startsWith("q=") && a.includes("repo:"))).toBe(false);
	});

	it("search_commits: honors an explicit `repo` override over the current-checkout default", async () => {
		const textSpy = vi.spyOn(github, "text").mockResolvedValue("https://github.com/acme/widgets\n");
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession("/tmp/gh-default-explicit-override"));
		await tool.execute("search-commits", {
			op: "search_commits",
			query: "fix",
			repo: "other/project",
			limit: 1,
		});

		// Explicit `repo` short-circuits resolution — no `gh repo view` invocation.
		expect(textSpy).not.toHaveBeenCalled();
		const apiArgs = jsonSpy.mock.calls[0]?.[1] ?? [];
		expect(apiArgs).toContain("q=fix repo:other/project");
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
				.mockResolvedValueOnce({
					nameWithOwner: "contrib/repo",
					sshUrl: fixture.forkBare,
					url: fixture.forkBare,
				});

			const tool = new GithubTool(createSession(fixture.repoRoot));
			const result = await tool.execute("pr-checkout", { op: "pr_checkout", pr: "123" });
			expect(githubSpy.mock.calls[1]?.[1]).toContain("ghe.example.com/contrib/repo");
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const primaryRoot = vcs.requireGit(fixture.repoRoot).primaryRoot() ?? fixture.repoRoot;
			const worktreePath = await expectedWorktreePath(fixture.worktreesDir, primaryRoot, "pr-123");
			expect(text).toContain("Checked Out Pull Request #123");
			expect(text).toContain(`Worktree: ${worktreePath}`);
			// Contributor push metadata persisted to git config (single read).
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

		// These assertions are non-mutating (a no-op add and rejected adds), so
		// reuse the checkout fixture instead of cloning another repository.
		describe("git.remote.add idempotency", () => {
			it("treats git.remote.add as a no-op when the remote already exists with the same URL", async () => {
				await vcs.requireGit(fixture.repoRoot).remoteAdd("forksrc", fixture.forkBare);
				expect(runGit(fixture.repoRoot, ["remote", "get-url", "forksrc"])).toBe(fixture.forkBare);
			});

			it("rejects git.remote.add when the remote already exists with a different URL", async () => {
				await expect(vcs.requireGit(fixture.repoRoot).remoteAdd("forksrc", fixture.originBare)).rejects.toThrow(
					/already exists with URL/,
				);
				// Existing URL is preserved — we never overwrote it.
				expect(runGit(fixture.repoRoot, ["remote", "get-url", "forksrc"])).toBe(fixture.forkBare);
			});
		});
	});

	it("pins gh messages while preserving UTF-8 character locale", async () => {
		if (process.platform === "win32") return;
		const fakeBin = await fs.mkdtemp(path.join(os.tmpdir(), "omp-fake-gh-locale-"));
		const fakeGh = path.join(fakeBin, "gh");
		await fs.writeFile(
			fakeGh,
			`#!/bin/sh
if [ "\${LC_MESSAGES-}" != "C" ]; then
	echo "LC_MESSAGES was \${LC_MESSAGES-<unset>}" >&2
	exit 41
fi
if [ "\${LC_CTYPE-}" != "\${EXPECTED_LC_CTYPE-}" ]; then
	echo "LC_CTYPE was \${LC_CTYPE-<unset>}, expected \${EXPECTED_LC_CTYPE-<unset>}" >&2
	exit 42
fi
if [ "\${LC_ALL+x}" = "x" ]; then
	echo "LC_ALL leaked: \${LC_ALL}" >&2
	exit 43
fi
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
			const gitModulePath = path.join(import.meta.dir, "..", "..", "src", "utils", "github.ts");
			const script =
				`import { github } from ${JSON.stringify(gitModulePath)};` +
				'const result = await github.run(process.cwd(), ["--version"]);' +
				"process.stdout.write(JSON.stringify(result));";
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
		// withRepoLock only needs a real `.git/config` to serialize against, so a
		// bare `git init` repo is enough — no fixture clone, remotes, or commits.
		const repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gh-repo-lock-"));
		runGit(repoRoot, ["init", "-b", "main"]);
		try {
			// Without serialization, concurrent `git config` invocations against the
			// same `.git/config` produce "could not lock config file" failures (the
			// lock is O_EXCL with no waiter). Wrapping each write in `withRepoLock`
			// makes the queue per-repo so all writes succeed. Four concurrent writers
			// reliably contend for the O_EXCL lock — enough to prove serialization.
			const writeCount = 4;
			const writes = Array.from({ length: writeCount }, (_, idx) =>
				withRepoLock(repoRoot, () =>
					vcs.requireGit(repoRoot).configSet(`branch.race-test.key${idx}`, `value-${idx}`),
				),
			);
			await Promise.all(writes);
			// One read returns every key; without the lock some writes would be lost.
			const dump = runGit(repoRoot, ["config", "--get-regexp", "^branch\\.race-test\\.key"]);
			for (let idx = 0; idx < writeCount; idx += 1) {
				expect(dump).toContain(`branch.race-test.key${idx} value-${idx}`);
			}
		} finally {
			await removeWithRetries(repoRoot);
		}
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
				.mockResolvedValueOnce({
					number: 100,
					title: "Same-repo PR 100",
					url: "https://github.com/owner/repo/pull/100",
					baseRefName: "main",
					headRefName: fixture.headRefName,
					headRefOid: fixture.headRefOid,
					isCrossRepository: false,
					maintainerCanModify: true,
				})
				.mockResolvedValueOnce({
					number: 200,
					title: "Same-repo PR 200",
					url: "https://github.com/owner/repo/pull/200",
					baseRefName: "main",
					headRefName: fixture.otherRefName,
					headRefOid: fixture.otherRefOid,
					isCrossRepository: false,
					maintainerCanModify: true,
				});

			const tool = new GithubTool(createSession(fixture.repoRoot));
			const result = await tool.execute("pr-checkout", { op: "pr_checkout", pr: ["100", "200"] });
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const primaryRoot = vcs.requireGit(fixture.repoRoot).primaryRoot() ?? fixture.repoRoot;
			const wt100 = await expectedWorktreePath(fixture.worktreesDir, primaryRoot, "pr-100");
			const wt200 = await expectedWorktreePath(fixture.worktreesDir, primaryRoot, "pr-200");

			expect(text).toContain("# 2 Pull Request Worktrees");
			expect(text).toContain("Checked Out Pull Request #100");
			expect(text).toContain("Checked Out Pull Request #200");
			expect(text).toContain(`Worktree: ${wt100}`);
			expect(text).toContain(`Worktree: ${wt200}`);
			expect(runGit(wt100, ["branch", "--show-current"])).toBe("pr-100");
			expect(runGit(wt200, ["branch", "--show-current"])).toBe("pr-200");
			// Both PR URLs persisted to git config (single read instead of two).
			// `--get-regexp` echoes variable names in git's canonical lowercase.
			const prUrls = runGit(fixture.repoRoot, ["config", "--get-regexp", "^branch\\.pr-.*\\.ompprurl$"]);
			expect(prUrls).toContain("branch.pr-100.ompprurl https://github.com/owner/repo/pull/100");
			expect(prUrls).toContain("branch.pr-200.ompprurl https://github.com/owner/repo/pull/200");

			const summaries = result.details?.checkouts;
			expect(summaries?.length).toBe(2);
			expect(summaries?.map(s => s.prNumber)).toEqual([100, 200]);
			expect(summaries?.every(s => s.reused === false)).toBe(true);
		}, 30_000);

		describe("pr_push without checkout metadata", () => {
			// Arrange a branch carrying an unpushed commit (so a stray push WOULD
			// move origin) but no pr_checkout metadata.
			let originMainBefore: string;
			beforeAll(async () => {
				originMainBefore = runGit(fixture.baseDir, [
					"--git-dir",
					fixture.originBare,
					"rev-parse",
					"refs/heads/main",
				]);
				runGit(fixture.repoRoot, ["checkout", "-b", "manual-branch", "origin/main"]);
				await Bun.write(path.join(fixture.repoRoot, "README.md"), "base\nmanual\n");
				runGit(fixture.repoRoot, ["add", "README.md"]);
				runGit(fixture.repoRoot, ["commit", "-m", "manual branch commit"]);
			});

			it("rejects PR pushes from branches without checkout metadata", async () => {
				const tool = new GithubTool(createSession(fixture.repoRoot));
				await expect(tool.execute("pr-push", { op: "pr_push" })).rejects.toThrow(
					"branch manual-branch has no PR push metadata; check it out via op: pr_checkout first",
				);
				// The rejection happened before any push: origin's main is untouched.
				expect(runGit(fixture.baseDir, ["--git-dir", fixture.originBare, "rev-parse", "refs/heads/main"])).toBe(
					originMainBefore,
				);
			});

			it("pushes the branch pr_checkout made for the named PR, not the current branch", async () => {
				const tool = new GithubTool(createSession(fixture.repoRoot));
				const result = await tool.execute("pr-push-named", { op: "pr_push", pr: "100" });
				expect(result.details).toMatchObject({ branch: "pr-100", remoteBranch: fixture.headRefName });
			});
		});
	});

	it("tails failed job logs inline and saves the full failed-job logs as an artifact", async () => {
		const artifactsDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-run-watch-artifacts-"));
		vi.spyOn(github, "json")
			.mockResolvedValueOnce({
				id: 77,
				name: "CI",
				display_title: "PR checks",
				status: "completed",
				conclusion: "failure",
				head_branch: "feature/bugfix",
				created_at: "2026-04-01T08:00:00Z",
				updated_at: "2026-04-01T08:06:00Z",
				html_url: "https://github.com/owner/repo/actions/runs/77",
			})
			.mockResolvedValueOnce({
				total_count: 2,
				jobs: [
					{
						id: 201,
						name: "build",
						status: "completed",
						conclusion: "success",
						started_at: "2026-04-01T08:00:00Z",
						completed_at: "2026-04-01T08:02:00Z",
						html_url: "https://github.com/owner/repo/actions/runs/77/job/201",
					},
					{
						id: 202,
						name: "test",
						status: "completed",
						conclusion: "failure",
						started_at: "2026-04-01T08:00:00Z",
						completed_at: "2026-04-01T08:06:00Z",
						html_url: "https://github.com/owner/repo/actions/runs/77/job/202",
					},
				],
			});
		vi.spyOn(github, "run").mockResolvedValue({
			exitCode: 0,
			stdout: "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta",
			stderr: "",
		});

		try {
			const tool = new GithubTool(
				createSession("/tmp/test", Settings.isolated({ "github.enabled": true }), artifactsDir),
			);
			const result = await tool.execute("run-watch", {
				op: "run_watch",
				run: "https://github.com/owner/repo/actions/runs/77",
				tail: 3,
			});
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";

			expect(text).toContain("# GitHub Actions Run #77");
			// The run URL named a host, so the repo keeps it.
			expect(text).toContain("Repository: github.com/owner/repo");
			expect(text).toContain("### test [failure]");
			expect(text).toContain("delta");
			expect(text).toContain("epsilon");
			expect(text).toContain("zeta");
			expect(text).not.toContain("alpha");
			expect(text).toContain("Run failed.");
			expect(text).toContain("Full failed-job logs: local://0.log");
			expect(result.details?.artifactId).toBe("0");
			expect(result.details?.watch?.mode).toBe("run");
			expect(result.details?.watch?.state).toBe("completed");
			expect(result.details?.watch?.failedLogs?.[0]?.jobName).toBe("test");
			expect(result.details?.watch?.failedLogs?.[0]?.tail).toContain("zeta");

			const artifactText = await Bun.file(path.join(artifactsDir, spillFileName(0))).text();
			expect(artifactText).toContain("# GitHub Actions Run #77");
			expect(artifactText).toContain("Full log:");
			expect(artifactText).toContain("alpha");
			expect(artifactText).toContain("beta");
			expect(artifactText).toContain("gamma");
			expect(artifactText).toContain("delta");
			expect(artifactText).toContain("epsilon");
			expect(artifactText).toContain("zeta");
		} finally {
			await removeWithRetries(artifactsDir);
		}
	});

	for (const mode of ["run", "commit"] as const) {
		it(`streams normalized GitHub Actions step progress in ${mode} watch details`, async () => {
			mockSchedulerWaitWithClock();
			const observedAt = Date.parse("2026-11-11T12:00:30Z");
			vi.spyOn(Date, "now").mockReturnValue(observedAt);

			const sentinelTimestamp = "0001-01-01T00:00:00Z";
			const liveSteps = [
				{
					number: 1,
					name: "Checkout",
					status: "completed",
					conclusion: "success",
					started_at: "2026-11-11T12:00:20Z",
					completed_at: "2026-11-11T12:00:22Z",
				},
				{
					number: 2,
					name: "Run tests",
					status: "in_progress",
					started_at: "2026-11-11T12:00:25Z",
					completed_at: sentinelTimestamp,
				},
				{
					number: 3,
					name: "Wait for deployment",
					status: "queued",
					started_at: sentinelTimestamp,
					completed_at: sentinelTimestamp,
				},
				{ number: 4, status: "queued", started_at: sentinelTimestamp },
				{ name: "No GitHub step number", status: "completed" },
				{ number: 0, name: "Invalid zero step number", status: "completed" },
				{ number: "5", name: "Invalid string step number", status: "completed" },
			];
			const completedSteps = [
				liveSteps[0],
				{
					number: 2,
					name: "Run tests",
					status: "completed",
					conclusion: "success",
					started_at: "2026-11-11T12:00:25Z",
					completed_at: "2026-11-11T12:00:34Z",
				},
				{
					number: 3,
					name: "Wait for deployment",
					status: "queued",
					started_at: sentinelTimestamp,
					completed_at: sentinelTimestamp,
				},
				{ number: 4, status: "queued", started_at: sentinelTimestamp },
				...liveSteps.slice(4),
			];
			const runSnapshots = [
				{
					id: 77,
					name: "CI",
					display_title: "Step progress",
					status: "in_progress",
					head_branch: "main",
					head_sha: "0123456789abcdef",
					html_url: "https://github.com/owner/repo/actions/runs/77",
				},
				{
					id: 77,
					name: "CI",
					display_title: "Step progress",
					status: "completed",
					conclusion: "success",
					head_branch: "main",
					head_sha: "0123456789abcdef",
					html_url: "https://github.com/owner/repo/actions/runs/77",
				},
			];
			const jobSnapshots = [
				[
					{
						id: 201,
						name: "build",
						status: "in_progress",
						started_at: "2026-11-11T12:00:20Z",
						steps: liveSteps,
					},
					{ id: 202, name: "legacy-job", status: "completed", conclusion: "success" },
					{ id: 203, name: "empty-job", status: "completed", conclusion: "success", steps: [] },
				],
				[
					{
						id: 201,
						name: "build",
						status: "completed",
						conclusion: "success",
						started_at: "2026-11-11T12:00:20Z",
						completed_at: "2026-11-11T12:00:35Z",
						steps: completedSteps,
					},
					{ id: 202, name: "legacy-job", status: "completed", conclusion: "success" },
					{ id: 203, name: "empty-job", status: "completed", conclusion: "success", steps: [] },
				],
			];
			let runPoll = 0;
			let jobsPoll = 0;
			const runSpy = vi.spyOn(github, "run").mockImplementation(async (_cwd, args) => {
				const endpoint = args.find(arg => arg.startsWith("/repos/"));
				if (!endpoint) throw new Error(`Unexpected gh command: ${args.join(" ")}`);

				let response: unknown;
				if (endpoint === "/repos/owner/repo/branches/main") {
					response = { commit: { sha: "0123456789abcdef" } };
				} else if (endpoint === "/repos/owner/repo/actions/runs/77") {
					response = runSnapshots[Math.min(runPoll++, runSnapshots.length - 1)];
				} else if (endpoint === "/repos/owner/repo/actions/runs") {
					response = { workflow_runs: [runSnapshots[Math.min(runPoll++, runSnapshots.length - 1)]] };
				} else if (endpoint === "/repos/owner/repo/actions/runs/77/jobs") {
					response = {
						total_count: jobSnapshots[Math.min(jobsPoll, jobSnapshots.length - 1)].length,
						jobs: jobSnapshots[Math.min(jobsPoll++, jobSnapshots.length - 1)],
					};
				} else {
					throw new Error(`Unexpected gh command: ${args.join(" ")}`);
				}

				return { exitCode: 0, stdout: JSON.stringify(response), stderr: "" };
			});

			const updates: GhToolDetails[] = [];
			const tool = new GithubTool(createSession("/tmp/gh-run-watch-steps"));
			const result = await tool.execute(
				"watch-steps",
				{
					op: "run_watch",
					repo: "owner/repo",
					...(mode === "run" ? { run: "77" } : { branch: "main" }),
				},
				undefined,
				update => {
					if (update.details) updates.push(update.details);
				},
			);
			const getRun = (details: GhToolDetails | undefined) => {
				const watch = details?.watch;
				return watch?.mode === "run" ? watch.run : watch?.runs?.[0];
			};
			const liveDetails = updates.find(update => update.watch?.pollCount === 1);
			expect(liveDetails?.watch?.state).toBe("watching");
			const liveJob = getRun(liveDetails)?.jobs[0];
			expect(liveJob?.steps?.map(step => step.number)).toEqual([1, 2, 3, 4]);
			expect(liveJob?.steps).toMatchObject([
				{ number: 1, name: "Checkout", status: "completed", conclusion: "success", durationSeconds: 2 },
				{ number: 2, name: "Run tests", status: "in_progress", durationSeconds: 5 },
				{ number: 3, name: "Wait for deployment", status: "queued" },
				{ number: 4, name: "step-4", status: "queued" },
			]);
			expect(liveJob?.steps?.[2]?.durationSeconds).toBeUndefined();
			expect(liveJob?.steps?.[3]?.durationSeconds).toBeUndefined();
			expect(getRun(liveDetails)?.jobs[1]?.steps).toBeUndefined();
			expect(getRun(liveDetails)?.jobs[2]?.steps).toEqual([]);
			const finalPollDetails = updates.find(
				update => update.watch?.pollCount === 2 && update.watch.note === undefined,
			);
			expect(finalPollDetails?.watch?.state).toBe("watching");
			expect(getRun(finalPollDetails)?.jobs[0]?.steps?.slice(0, 2)).toMatchObject([
				{ number: 1, name: "Checkout", durationSeconds: 2 },
				{ number: 2, name: "Run tests", status: "completed", conclusion: "success", durationSeconds: 9 },
			]);

			expect(result.details?.watch?.mode).toBe(mode);
			expect(result.details?.watch?.state).toBe("completed");
			const finalJob = getRun(result.details)?.jobs[0];
			expect(finalJob?.steps?.map(step => step.number)).toEqual([1, 2, 3, 4]);
			expect(finalJob?.steps).toMatchObject([
				{ number: 1, name: "Checkout", durationSeconds: 2 },
				{ number: 2, name: "Run tests", status: "completed", conclusion: "success", durationSeconds: 9 },
				{ number: 3, name: "Wait for deployment", status: "queued" },
				{ number: 4, name: "step-4", status: "queued" },
			]);
			expect(finalJob?.steps?.[2]?.durationSeconds).toBeUndefined();
			expect(finalJob?.steps?.[3]?.durationSeconds).toBeUndefined();
			expect(getRun(result.details)?.jobs[1]?.steps).toBeUndefined();
			expect(getRun(result.details)?.jobs[2]?.steps).toEqual([]);
			// Steps are display data: a passing run's text result lists jobs only.
			const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			expect(text).toContain("- [success] build");
			expect(text).not.toContain("Checkout");
			expect(text).not.toContain("0001-01-01");

			const jobsCalls = runSpy.mock.calls.filter(([, args]) =>
				args.includes("/repos/owner/repo/actions/runs/77/jobs"),
			);
			expect(jobsCalls).toHaveLength(2);
		});
	}

	it("honors the explicit `repo` argument and does not fall back to the cwd repo (issue #1949)", async () => {
		// Reporter's scenario: cwd lives in repo A (`cagedbird043/cagedbird-ecosystem`),
		// caller passes `repo: cagedbird043/cxf`. Before the fix, executeRunWatch
		// passed `undefined` for the explicit repo and `resolveGitHubRepo` fell back
		// to `gh repo view` in cwd, silently watching repo A. The fix routes
		// `params.repo` through, so all `/repos/...` API calls must target cxf.
		const targetRepo = "cagedbird043/cxf";
		const runId = 42;

		const jsonSpy = vi
			.spyOn(github, "json")
			.mockResolvedValueOnce({
				// `fetchRunSnapshot` → run details
				id: runId,
				name: "CI",
				display_title: "explicit-repo run",
				status: "completed",
				conclusion: "failure",
				head_branch: "main",
				created_at: "2026-06-05T10:00:00Z",
				updated_at: "2026-06-05T10:05:00Z",
				html_url: `https://github.com/${targetRepo}/actions/runs/${runId}`,
			})
			.mockResolvedValueOnce({
				// `fetchRunJobs` page 1
				total_count: 1,
				jobs: [
					{
						id: 7,
						name: "test",
						status: "completed",
						conclusion: "failure",
						started_at: "2026-06-05T10:00:00Z",
						completed_at: "2026-06-05T10:05:00Z",
						html_url: `https://github.com/${targetRepo}/actions/runs/${runId}/job/7`,
					},
				],
			});
		const runSpy = vi.spyOn(github, "run").mockResolvedValue({ exitCode: 0, stdout: "log line\n", stderr: "" });
		const textSpy = vi
			.spyOn(github, "text")
			.mockRejectedValue(new Error("gh repo view must not be consulted when `repo` is explicit"));

		const tool = new GithubTool(createSession("/tmp/run-watch-explicit-repo-cwd"));
		const result = await tool.execute("run-watch", {
			op: "run_watch",
			repo: targetRepo,
			run: String(runId),
			tail: 1,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		// Repo precedence — every API surface stayed scoped to `cagedbird043/cxf`.
		expect(textSpy).not.toHaveBeenCalled();
		for (const call of jsonSpy.mock.calls) {
			const argv = call[1] as string[];
			const apiPath = argv.find(arg => arg.startsWith("/repos/"));
			expect(apiPath, `every json call must target ${targetRepo}, got ${argv.join(" ")}`).toContain(
				`/repos/${targetRepo}/`,
			);
		}
		const logsCall = runSpy.mock.calls.find(call =>
			(call[1] as string[]).some(arg => typeof arg === "string" && arg.includes("/actions/jobs/")),
		);
		expect(logsCall?.[1] as string[]).toContain(`/repos/${targetRepo}/actions/jobs/7/logs`);

		expect(text).toContain(`Repository: ${targetRepo}`);
		expect(text).not.toContain("cagedbird043/cagedbird-ecosystem");
		expect(result.details?.repo).toBe(targetRepo);
	});

	it("accepts case-only differences between explicit `repo` and a run URL repo (PR #1951)", async () => {
		const targetRepo = "cagedbird043/cxf";
		const runUrlRepo = "CagedBird043/CXF";
		const runId = 123;
		const jsonSpy = vi
			.spyOn(github, "json")
			.mockResolvedValueOnce({
				id: runId,
				name: "CI",
				display_title: "case-only run URL repo match",
				status: "completed",
				conclusion: "success",
				head_branch: "main",
				created_at: "2026-06-05T10:00:00Z",
				updated_at: "2026-06-05T10:05:00Z",
				html_url: `https://github.com/${runUrlRepo}/actions/runs/${runId}`,
			})
			.mockResolvedValueOnce({ total_count: 0, jobs: [] });
		const textSpy = vi
			.spyOn(github, "text")
			.mockRejectedValue(new Error("gh repo view must not be consulted when `repo` is explicit"));

		const tool = new GithubTool(createSession("/tmp/run-watch-run-url-casing"));
		const result = await tool.execute("run-watch", {
			op: "run_watch",
			repo: targetRepo,
			run: `https://github.com/${runUrlRepo}/actions/runs/${runId}`,
		});
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";

		expect(textSpy).not.toHaveBeenCalled();
		for (const call of jsonSpy.mock.calls) {
			const argv = call[1];
			const apiPath = argv.find(arg => arg.startsWith("/repos/"));
			expect(apiPath).toContain(`/repos/${targetRepo}/`);
		}
		expect(text).toContain(`Repository: ${targetRepo}`);
		expect(result.details?.repo).toBe(targetRepo);
	});

	it("fails fast when explicit `repo` differs from the cwd repo and no `branch`/`run` selector is given (issue #1949)", async () => {
		// Without a selector, the legacy code grabbed the cwd's HEAD SHA and
		// queried it against the explicit repo — yielding an unrelated commit
		// that surfaced as `Waiting for workflow runs for this commit`. The fix
		// refuses to silently rebind: callers must scope explicitly.
		const targetRepo = "cagedbird043/cxf";
		const cwdRepo = "cagedbird043/cagedbird-ecosystem";
		// Unique cwd per test — `resolveDefaultRepoMemoized` caches by absolute
		// path for the lifetime of the process.
		const cwd = `/tmp/run-watch-explicit-repo-mismatch-${Date.now()}`;
		const textSpy = vi.spyOn(github, "text").mockResolvedValue(`https://github.com/${cwdRepo}`);
		const jsonSpy = vi.spyOn(github, "json");

		const tool = new GithubTool(createSession(cwd));
		await expect(tool.execute("run-watch", { op: "run_watch", repo: targetRepo })).rejects.toThrow(
			`Cannot infer the watched commit for ${targetRepo}: current checkout is ${cwdRepo}. Pass \`branch\` or \`run\` to scope the watch.`,
		);
		expect(textSpy).toHaveBeenCalled();
		// No API requests fired — we bailed before issuing any /repos/... call.
		expect(jsonSpy).not.toHaveBeenCalled();
	});

	it("revalidates cwd repo without using the process-lifetime default repo cache before trusting HEAD (PR #1951)", async () => {
		const targetRepo = "cagedbird043/cxf";
		const replacedCwdRepo = "cagedbird043/cagedbird-ecosystem";
		const cwd = `/tmp/run-watch-stale-cwd-repo-cache-${Date.now()}`;
		const textSpy = vi
			.spyOn(github, "text")
			.mockResolvedValueOnce(`https://github.com/${targetRepo}`)
			.mockResolvedValueOnce(`https://github.com/${replacedCwdRepo}`);
		const jsonSpy = vi.spyOn(github, "json");

		// Populate `resolveDefaultRepoMemoized` for this exact cwd, simulating a
		// long-lived process that resolved the path before its checkout/remote
		// was replaced.
		await expect(resolveDefaultRepoMemoized(cwd)).resolves.toBe(targetRepo);

		const tool = new GithubTool(createSession(cwd));
		await expect(tool.execute("run-watch", { op: "run_watch", repo: targetRepo })).rejects.toThrow(
			`Cannot infer the watched commit for ${targetRepo}: current checkout is ${replacedCwdRepo}. Pass \`branch\` or \`run\` to scope the watch.`,
		);
		expect(textSpy).toHaveBeenCalledTimes(2);
		expect(jsonSpy).not.toHaveBeenCalled();
	});

	it("fails fast when explicit `repo` is given and cwd has no GitHub repository context (issue #1949)", async () => {
		const targetRepo = "cagedbird043/cxf";
		const cwd = `/tmp/run-watch-explicit-repo-no-git-${Date.now()}`;
		vi.spyOn(github, "text").mockRejectedValue(new Error("not a git repository"));
		const jsonSpy = vi.spyOn(github, "json");

		const tool = new GithubTool(createSession(cwd));
		await expect(tool.execute("run-watch", { op: "run_watch", repo: targetRepo })).rejects.toThrow(
			`Cannot infer the watched commit for ${targetRepo}: current checkout is not a GitHub repository. Pass \`branch\` or \`run\` to scope the watch.`,
		);
		expect(jsonSpy).not.toHaveBeenCalled();
	});

	it("treats explicit `repo` and the cwd repo as matching when only casing differs (PR #1951)", async () => {
		// `gh repo view --json url` returns the canonical GitHub casing.
		// A caller who types `cagedbird043/cxf` while the canonical form is
		// `CagedBird043/cxf` MUST be treated as the same repo — GitHub repository
		// paths are case-insensitive — and run_watch must NOT force them to pass
		// a redundant `branch`/`run` selector.
		const canonicalRepo = "CagedBird043/CXF";
		const userRepo = "cagedbird043/cxf";
		const cwd = `/tmp/run-watch-explicit-repo-casing-${Date.now()}`;
		vi.spyOn(github, "text").mockResolvedValue(`https://github.com/${canonicalRepo}`);
		// Past the case-insensitive guard, run_watch keeps using the caller's
		// `repo` (downstream `/repos/...` paths are case-insensitive on GitHub).
		// Stub the cwd's git HEAD/branch lookups so the watch proceeds to its
		// first poll, then trip an abort to terminate the loop deterministically.
		vi.spyOn(vcs, "git").mockReturnValue({
			currentBranch: async () => "main",
			headSha: async () => "c215f3a91217c215f3a91217c215f3a91217c215",
		} as unknown as VcsGitRepo);
		const abort = new AbortController();
		const jsonSpy = vi.spyOn(github, "json").mockImplementation((async () => {
			abort.abort();
			return { workflow_runs: [] };
		}) as unknown as typeof github.json);

		const tool = new GithubTool(createSession(cwd));
		// We don't care about the outcome — just that the casing guard let us
		// reach the polling loop instead of throwing the mismatch ToolError.
		await tool.execute("run-watch", { op: "run_watch", repo: userRepo }, abort.signal).catch(() => {});

		expect(jsonSpy).toHaveBeenCalled();
		const firstCall = jsonSpy.mock.calls[0]?.[1] as string[];
		expect(firstCall.some(arg => arg === `/repos/${userRepo}/actions/runs`)).toBe(true);
	});
});

describe("github tool on a GitHub Enterprise host", () => {
	const ENTERPRISE_URL = "https://ghe.example.com/acme/widgets";
	const ENTERPRISE_REPO = "ghe.example.com/acme/widgets";

	// A host-less repo belongs to whatever `GH_HOST` names, so these tests pin
	// it themselves instead of inheriting the developer's value. Restored per
	// test to keep later files unaffected.
	let savedGhHost: string | undefined;
	beforeEach(() => {
		savedGhHost = process.env.GH_HOST;
		delete process.env.GH_HOST;
	});

	afterEach(() => {
		if (savedGhHost === undefined) {
			delete process.env.GH_HOST;
		} else {
			process.env.GH_HOST = savedGhHost;
		}
		vi.restoreAllMocks();
	});

	it("resolves the current checkout to a host-qualified repo", async () => {
		// `gh` resolves a host-less `--repo` against GH_HOST (github.com by
		// default), so dropping the host here sends every lookup for an
		// enterprise checkout to github.com.
		vi.spyOn(github, "text").mockResolvedValue(`${ENTERPRISE_URL}\n`);
		await expect(resolveDefaultRepoMemoized(`/tmp/gh-enterprise-resolve-${Date.now()}`)).resolves.toBe(
			ENTERPRISE_REPO,
		);
	});

	it("keeps github.com on the checkout's identity when GH_HOST names another host", async () => {
		process.env.GH_HOST = "ghe.example.com";
		// Stripping the host here would hand `gh` a bare ref and send a
		// github.com checkout's lookups to the enterprise instance.
		vi.spyOn(github, "text").mockResolvedValue("https://github.com/acme/widgets\n");
		await expect(resolveDefaultRepoMemoized(`/tmp/gh-default-host-retained-${Date.now()}`)).resolves.toBe(
			"github.com/acme/widgets",
		);
	});

	it("file_read links a bare repo to the host its request went to", async () => {
		process.env.GH_HOST = "ghe.example.com";
		vi.spyOn(github, "json").mockResolvedValue({
			type: "file",
			encoding: "none",
			size: 2 * 1024 * 1024,
		} as never);
		const tool = new GithubTool(createSession("/tmp/gh-default-host-file-read"));

		const result = await tool.execute("file-read", {
			op: "file_read",
			repo: "acme/widgets",
			path: "docs/readme.md",
		});

		// The request carried no --hostname, so it hit GH_HOST; the fallback link
		// must name the same instance rather than github.com.
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("https://ghe.example.com/acme/widgets/blob/HEAD/docs/readme.md");
	});

	it("file_read passes the host as a flag and keeps it out of the API path", async () => {
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValue({
			type: "file",
			encoding: "none",
			size: 2 * 1024 * 1024,
		} as never);
		const tool = new GithubTool(createSession("/tmp/gh-enterprise-file-read"));

		const result = await tool.execute("file-read", {
			op: "file_read",
			repo: ENTERPRISE_REPO,
			path: "docs/readme.md",
		});

		const args = (jsonSpy.mock.calls[0]?.[1] ?? []) as string[];
		// `gh api` endpoints are host-relative: an embedded host would 404.
		expect(args).toContain("/repos/acme/widgets/contents/docs/readme.md");
		expect(args[args.indexOf("--hostname") + 1]).toBe("ghe.example.com");
		// Without an html_url from the API the fallback link must still point at
		// the enterprise instance, not github.com.
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("https://ghe.example.com/acme/widgets/blob/HEAD/docs/readme.md");
	});

	it("search scopes the query to a bare slug and the request to the host", async () => {
		vi.spyOn(github, "text").mockResolvedValue(`${ENTERPRISE_URL}\n`);
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession("/tmp/gh-enterprise-search"));

		await tool.execute("search-prs", { op: "search_prs", query: "is:open", limit: 1 });

		const args = (jsonSpy.mock.calls[0]?.[1] ?? []) as string[];
		// GitHub rejects `repo:host/owner/name`; the host belongs in --hostname.
		expect(args).toContain("q=is:open repo:acme/widgets is:pr");
		expect(args[args.indexOf("--hostname") + 1]).toBe("ghe.example.com");
	});

	it("run_watch keeps the host out of the run URL's repo path", async () => {
		const abort = new AbortController();
		const jsonSpy = vi.spyOn(github, "json").mockImplementation((async () => {
			abort.abort();
			return { id: 12, status: "queued" };
		}) as unknown as typeof github.json);
		const tool = new GithubTool(createSession("/tmp/gh-enterprise-run-watch"));

		await tool
			.execute(
				"run-watch",
				{ op: "run_watch", run: "https://ghe.example.com/acme/widgets/actions/runs/12" },
				abort.signal,
			)
			.catch(() => {});

		const args = (jsonSpy.mock.calls[0]?.[1] ?? []) as string[];
		expect(args).toContain("/repos/acme/widgets/actions/runs/12");
		expect(args[args.indexOf("--hostname") + 1]).toBe("ghe.example.com");
	});

	it("run_watch refuses to infer a commit for a bare repo that resolves elsewhere", async () => {
		// The bare `repo` goes to github.com (no GH_HOST), so the enterprise
		// checkout's HEAD says nothing about the runs being watched.
		vi.spyOn(github, "text").mockResolvedValue(`${ENTERPRISE_URL}\n`);
		const jsonSpy = vi.spyOn(github, "json");
		const tool = new GithubTool(createSession(`/tmp/gh-enterprise-mismatch-${Date.now()}`));

		await expect(tool.execute("run-watch", { op: "run_watch", repo: "acme/widgets" })).rejects.toThrow(
			"current checkout is ghe.example.com/acme/widgets",
		);
		expect(jsonSpy).not.toHaveBeenCalled();
	});

	it("run_watch accepts a bare repo when GH_HOST names the checkout's host", async () => {
		process.env.GH_HOST = "ghe.example.com";
		vi.spyOn(github, "text").mockResolvedValue(`${ENTERPRISE_URL}\n`);
		vi.spyOn(vcs, "git").mockReturnValue({
			currentBranch: async () => "main",
			headSha: async () => "c215f3a91217c215f3a91217c215f3a91217c215",
		} as unknown as VcsGitRepo);
		const abort = new AbortController();
		const jsonSpy = vi.spyOn(github, "json").mockImplementation((async () => {
			abort.abort();
			return { workflow_runs: [] };
		}) as unknown as typeof github.json);
		const tool = new GithubTool(createSession(`/tmp/gh-enterprise-ghhost-${Date.now()}`));

		await tool.execute("run-watch", { op: "run_watch", repo: "acme/widgets" }, abort.signal).catch(() => {});

		// Guard passed: the watch reached its first poll, and the caller's bare
		// repo is left host-less so `gh` applies the same GH_HOST.
		const args = (jsonSpy.mock.calls[0]?.[1] ?? []) as string[];
		expect(args).toContain("/repos/acme/widgets/actions/runs");
		expect(args).not.toContain("--hostname");
	});
});

describe("GitHub URL parsing", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("keeps the host a full URL names so the request cannot drift to another instance", () => {
		expect(parsePullRequestUrl("https://ghe.example.com/acme/widgets/pull/7")).toEqual({
			repo: "ghe.example.com/acme/widgets",
			prNumber: 7,
		});
		// A host-less repo is resolved by `gh` against GH_HOST, so an explicit
		// github.com must survive parsing too.
		expect(parseIssueUrl("https://github.com/acme/widgets/issues/7")).toEqual({
			repo: "github.com/acme/widgets",
			issueNumber: 7,
		});
	});

	it("leaves the session checkout's github.com identity bare", () => {
		vi.spyOn(github, "text").mockResolvedValue("https://github.com/acme/widgets\n");
		return expect(resolveDefaultRepoMemoized(`/tmp/gh-canonical-identity-${Date.now()}`)).resolves.toBe(
			"acme/widgets",
		);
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

	function mockOriginView(parent: { name: string; owner: { login: string } } | null) {
		return vi.spyOn(github, "json").mockResolvedValue({ url: "https://github.com/acme/product", parent });
	}

	it("resolves to origin when origin is not a fork of the upstream gh picked", async () => {
		mockOriginView(null);
		expect(await tryResolveCurrentRepoFresh(repoDir, undefined)).toBe("acme/product");
	});

	it("keeps the upstream when origin is its fork", async () => {
		mockOriginView({ name: "engine", owner: { login: "vendor" } });
		expect(await tryResolveCurrentRepoFresh(repoDir, undefined)).toBe("vendor/engine");
	});

	it("keeps gh's pick when `gh repo set-default` chose a remote", async () => {
		runGit(repoDir, ["config", "remote.upstream.gh-resolved", "base"]);
		const jsonSpy = mockOriginView(null);
		expect(await tryResolveCurrentRepoFresh(repoDir, undefined)).toBe("vendor/engine");
		expect(jsonSpy).not.toHaveBeenCalled();
	});
});

describe("github tool search_code, file_read, pr_create hint, and pr_update", () => {
	let cacheDir: string | undefined;
	let previousCacheDb: string | undefined;

	beforeEach(async () => {
		previousCacheDb = process.env.OMP_GITHUB_CACHE_DB;
		cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-ergonomics-cache-"));
		process.env.OMP_GITHUB_CACHE_DB = path.join(cacheDir, "github-cache.db");
		resetGithubCache();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		resetGithubCache();
		if (previousCacheDb === undefined) delete process.env.OMP_GITHUB_CACHE_DB;
		else process.env.OMP_GITHUB_CACHE_DB = previousCacheDb;
		if (cacheDir) {
			await removeWithRetries(cacheDir);
			cacheDir = undefined;
		}
	});

	function firstText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
		const block = result.content[0];
		return block && typeof block.text === "string" ? block.text : "";
	}

	it("search_code deduplicates matching positive repo: qualifier but keeps scope for -repo:, quoted, or different repo:", async () => {
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValue({ items: [] });
		const tool = new GithubTool(createSession(`/tmp/gh-search-dedup-${Date.now()}`));

		await tool.execute("search-dedup", {
			op: "search_code",
			repo: "ghe.example.com/oven-sh/bun",
			query: "repo:oven-sh/bun transformSync",
		});
		const exactArgs = (jsonSpy.mock.calls[0]?.[1] ?? []) as string[];
		expect(exactArgs).toContain("--hostname");
		expect(exactArgs).toContain("ghe.example.com");
		expect(exactArgs).toContain("q=repo:oven-sh/bun transformSync");

		await tool.execute("search-negated", {
			op: "search_code",
			repo: "acme/app",
			query: "bug -repo:acme/archive",
		});
		expect((jsonSpy.mock.calls[1]?.[1] ?? []) as string[]).toContain("q=bug -repo:acme/archive repo:acme/app");

		await tool.execute("search-quoted", {
			op: "search_code",
			repo: "acme/app",
			query: '"repo:acme/app" bug',
		});
		expect((jsonSpy.mock.calls[2]?.[1] ?? []) as string[]).toContain('q="repo:acme/app" bug repo:acme/app');

		await tool.execute("search-different", {
			op: "search_code",
			repo: "acme/app",
			query: "repo:acme/other bug",
		});
		expect((jsonSpy.mock.calls[3]?.[1] ?? []) as string[]).toContain("q=repo:acme/other bug repo:acme/app");

		await tool.execute("search-escaped-quote", {
			op: "search_code",
			repo: "acme/app",
			query: '"say \\" repo:acme/app here"',
		});
		expect((jsonSpy.mock.calls[4]?.[1] ?? []) as string[]).toContain('q="say \\" repo:acme/app here" repo:acme/app');
	});

	it("search_code extracts matched line from text_matches indices and hints on 0-result OR or single-quote queries", async () => {
		const fragment = "*/\nexport async function addMarketplace(source: string) {\n\treturn source;\n}";
		const matchOffset = fragment.indexOf("addMarketplace");
		vi.spyOn(github, "json").mockResolvedValueOnce({
			items: [
				{
					path: "src/manager.ts",
					sha: "1a122eb7a4f0",
					html_url: "https://github.com/acme/repo/blob/main/src/manager.ts",
					repository: { full_name: "acme/repo" },
					text_matches: [
						{
							fragment,
							property: "content",
							matches: [{ text: "addMarketplace", indices: [matchOffset, matchOffset + 14] }],
						},
					],
				},
			],
		});
		const tool = new GithubTool(createSession(`/tmp/gh-search-match-${Date.now()}`));

		const hit = await tool.execute("search-hit", {
			op: "search_code",
			repo: "acme/repo",
			query: "addMarketplace",
		});
		const hitText = firstText(hit);
		expect(hitText).toContain("Match: export async function addMarketplace(source: string) {");
		expect(hitText).not.toContain("Match: */");

		vi.spyOn(github, "json").mockResolvedValueOnce({ items: [] });
		const missOr = await tool.execute("search-or", {
			op: "search_code",
			repo: "acme/repo",
			query: "addMarketplace OR cloneMarketplace",
		});
		expect(firstText(missOr)).toContain("treats OR as a literal word");

		vi.spyOn(github, "json").mockResolvedValueOnce({ items: [] });
		const missQuote = await tool.execute("search-quote", {
			op: "search_code",
			repo: "acme/repo",
			query: "'thread_spawn' subagent",
		});
		expect(firstText(missQuote)).toContain("requires double quotes");
	});

	it("file_read lists directories and marks 1000-entry Contents API cap as potentially truncated", async () => {
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValueOnce([
			{ name: "src", path: "src", type: "dir" },
			{ name: "README.md", path: "README.md", type: "file" },
		]);
		const tool = new GithubTool(createSession(`/tmp/gh-dir-list-${Date.now()}`));

		const result = await tool.execute("dir-root", { op: "file_read", repo: "acme/repo" });
		expect((jsonSpy.mock.calls[0]?.[1] ?? []) as string[]).toContain("/repos/acme/repo/contents");
		const text = firstText(result);
		expect(text).toContain("# Directory / in acme/repo");
		expect(text).toContain("- [dir] src/");
		expect(text).toContain("- [file] README.md");

		const cappedEntries = Array.from({ length: 1000 }, (_, i) => ({
			name: `file-${i}.ts`,
			path: `dir/file-${i}.ts`,
			type: "file",
		}));
		jsonSpy.mockResolvedValueOnce(cappedEntries);
		const cappedRes = await tool.execute("dir-capped", { op: "file_read", repo: "acme/repo", path: "dir" });
		const cappedText = firstText(cappedRes);
		expect(cappedText).toContain("Entries: 1000+ (may be truncated)");
		expect(cappedText).toContain("caps directory responses at 1,000 entries");
	});

	it("file_read slices lines accurately with trailing newlines, CRLF, empty files, and preserves literal :N filenames", async () => {
		const content = Buffer.from("line1\r\nline2\r\nline3\r\nline4\r\nline5\r\n", "utf-8").toString("base64");
		const jsonSpy = vi.spyOn(github, "json").mockResolvedValue({
			type: "file",
			encoding: "base64",
			content,
			html_url: "https://github.com/acme/repo/blob/main/src/index.ts",
		});
		const tool = new GithubTool(createSession(`/tmp/gh-file-slice-${Date.now()}`));

		const rangeRes = await tool.execute("slice-1", {
			op: "file_read",
			repo: "acme/repo",
			path: "src/index.ts:2-4",
		});
		expect((jsonSpy.mock.calls[0]?.[1] ?? []) as string[]).toContain("/repos/acme/repo/contents/src/index.ts");
		expect(firstText(rangeRes)).toBe("2|line2\n3|line3\n4|line4\n\n[Showing lines 2-4 of 5]");

		const tailRes = await tool.execute("slice-2", {
			op: "file_read",
			repo: "acme/repo",
			path: "src/index.ts:-2",
		});
		expect(firstText(tailRes)).toBe("4|line4\n5|line5\n\n[Showing lines 4-5 of 5]");

		const openEndRes = await tool.execute("slice-3", {
			op: "file_read",
			repo: "acme/repo",
			path: "src/index.ts:4-",
		});
		expect(firstText(openEndRes)).toBe("4|line4\n5|line5\n\n[Showing lines 4-5 of 5]");

		const beyondRes = await tool.execute("slice-4", {
			op: "file_read",
			repo: "acme/repo",
			path: "src/index.ts:6-10",
		});
		expect(firstText(beyondRes)).toBe("[Line 6 is beyond end of file (5 lines total).]");

		// Literal filename with :2024 (no hyphen) is not stripped as a line range.
		await tool.execute("literal-colon", {
			op: "file_read",
			repo: "acme/repo",
			path: "reports/build:2024",
		});
		expect((jsonSpy.mock.calls[4]?.[1] ?? []) as string[]).toContain(
			"/repos/acme/repo/contents/reports/build%3A2024",
		);

		// Reversed range throws an explicit ToolError.
		await expect(
			tool.execute("bad-range", { op: "file_read", repo: "acme/repo", path: "src/index.ts:5-2" }),
		).rejects.toThrow("Invalid line range ':5-2'");

		// Empty file returns a clean marker instead of a phantom line.
		jsonSpy.mockResolvedValueOnce({
			type: "file",
			encoding: "base64",
			content: "",
			html_url: "https://github.com/acme/repo/blob/main/empty.txt",
		});
		const emptyRes = await tool.execute("empty-slice", {
			op: "file_read",
			repo: "acme/repo",
			path: "empty.txt:-1",
		});
		expect(firstText(emptyRes)).toBe("[File is empty.]");

		// Single-newline LF and CRLF files both have 1 blank line.
		for (const raw of ["\n", "\r\n"]) {
			jsonSpy.mockResolvedValueOnce({
				type: "file",
				encoding: "base64",
				content: Buffer.from(raw, "utf-8").toString("base64"),
				html_url: "https://github.com/acme/repo/blob/main/blank.txt",
			});
			const blankRes = await tool.execute("blank-slice", {
				op: "file_read",
				repo: "acme/repo",
				path: "blank.txt:-1",
			});
			expect(firstText(blankRes)).toBe("1|");
		}

		// Literal filename matching a line-range suffix (e.g. `reports/test:1-2`) falls back when sliced path 404s.
		jsonSpy.mockRejectedValueOnce(new ToolError("HTTP 404: Not Found")).mockResolvedValueOnce({
			type: "file",
			encoding: "base64",
			content: Buffer.from("literal-selector-content\n", "utf-8").toString("base64"),
			html_url: "https://github.com/acme/repo/blob/main/reports/test%3A1-2",
		});
		const literalRangeRes = await tool.execute("literal-range-name", {
			op: "file_read",
			repo: "acme/repo",
			path: "reports/test:1-2",
		});
		expect(firstText(literalRangeRes)).toBe("literal-selector-content\n");
	});

	it("pr_create appends cross-fork head hint only when origin differs from target repo", async () => {
		const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), "gh-pr-create-hint-"));
		try {
			runGit(repoDir, ["init", "-q"]);
			runGit(repoDir, ["remote", "add", "origin", "https://github.com/alice/widgets.git"]);
			vi.spyOn(github, "text").mockRejectedValue(
				new ToolError(
					"pull request create failed: GraphQL: Head sha can't be blank, Head ref must be a branch (createPullRequest)",
				),
			);
			vi.spyOn(github, "json").mockResolvedValue({ url: "https://github.com/alice/widgets" });
			const tool = new GithubTool(createSession(repoDir));

			await expect(
				tool.execute("pr-create-hint", {
					op: "pr_create",
					repo: "upstream-org/widgets",
					base: "main",
					head: "feat/demo",
					title: "Demo",
				}),
			).rejects.toThrow('retry with head="alice:feat/demo"');

			// Same repo as origin: no misleading fork hint.
			await expect(
				tool.execute("pr-create-same-repo", {
					op: "pr_create",
					repo: "alice/widgets",
					base: "main",
					head: "feat/demo",
					title: "Demo",
				}),
			).rejects.not.toThrow("retry with head=");
		} finally {
			await removeWithRetries(repoDir);
		}
	});

	it("pr_update rejects invalid identifiers, empty updates, empty titles, and conflicting repo URLs", async () => {
		const tool = new GithubTool(createSession(`/tmp/gh-pr-update-validate-${Date.now()}`));

		await expect(tool.execute("opt-inject", { op: "pr_update", pr: "--help", title: "X" })).rejects.toThrow(
			"must not start with '-'",
		);
		await expect(tool.execute("arr-pr", { op: "pr_update", pr: ["1", "2"], title: "X" })).rejects.toThrow(
			"single PR identifier",
		);
		await expect(tool.execute("empty-update", { op: "pr_update", pr: "42" })).rejects.toThrow(
			"requires at least one field",
		);
		await expect(tool.execute("empty-title", { op: "pr_update", pr: "42", title: "   " })).rejects.toThrow(
			"title must not be empty",
		);
		await expect(
			tool.execute("conflict-repo", {
				op: "pr_update",
				repo: "other/repo",
				pr: "https://github.com/acme/repo/pull/42",
				title: "X",
			}),
		).rejects.toThrow("does not match the provided repo");
	});

	it("pr_update resolves branch PRs against freshly resolved repo and orders reopen before edit and ready", async () => {
		const tool = new GithubTool(createSession(`/tmp/gh-pr-update-order-${Date.now()}`));
		putCached({
			repo: "acme/repo",
			kind: "pr",
			number: 42,
			includeComments: true,
			payload: { number: 42 },
			rendered: "stale",
		});

		const textSpy = vi.spyOn(github, "text").mockImplementation(async (_cwd, args) => {
			if (args[0] === "repo" && args[1] === "view") return "https://github.com/acme/repo\n";
			return "";
		});
		const jsonSpy = vi
			.spyOn(github, "json")
			.mockResolvedValueOnce({ number: 42, url: "https://github.com/acme/repo/pull/42" })
			.mockResolvedValueOnce({
				number: 42,
				title: "Reopened",
				state: "OPEN",
				isDraft: false,
				baseRefName: "main",
				headRefName: "feat/demo",
				url: "https://github.com/acme/repo/pull/42",
			});

		const res = await tool.execute("pr-update-reopen", {
			op: "pr_update",
			pr: "feat/demo",
			title: "Reopened",
			body: "",
			draft: false,
			state: "open",
		});

		expect(jsonSpy.mock.calls[0]?.[1]).toEqual([
			"pr",
			"view",
			"feat/demo",
			"--repo",
			"acme/repo",
			"--json",
			"number,url",
		]);
		expect(textSpy.mock.calls.filter(call => call[1][0] === "pr").map(call => call[1])).toEqual([
			["pr", "reopen", "https://github.com/acme/repo/pull/42"],
			["pr", "edit", "https://github.com/acme/repo/pull/42", "--title", "Reopened", "--body", ""],
			["pr", "ready", "https://github.com/acme/repo/pull/42"],
		]);
		expect(getCached("acme/repo", "pr", 42, true)).toBeNull();
		expect(firstText(res)).toContain("# Updated Pull Request #42: Reopened");
	});

	it("pr_update reports completed steps and invalidates cache on partial failure", async () => {
		const tool = new GithubTool(createSession(`/tmp/gh-pr-update-partial-${Date.now()}`));
		putCached({
			repo: "acme/repo",
			kind: "pr",
			number: 42,
			includeComments: true,
			payload: { number: 42 },
			rendered: "stale2",
		});
		vi.spyOn(github, "text").mockResolvedValueOnce("").mockRejectedValueOnce(new ToolError("gh pr ready failed"));

		await expect(
			tool.execute("pr-update-partial", {
				op: "pr_update",
				repo: "acme/repo",
				pr: "#42",
				title: "Partial",
				draft: true,
			}),
		).rejects.toThrow("already applied: edit");
		expect(getCached("acme/repo", "pr", 42, true)).toBeNull();
	});

	it("pr_update resolves fresh checkout repo on stale cache and scopes cache invalidation", async () => {
		const cwd = `/tmp/gh-pr-update-scoped-${Date.now()}`;
		const tool = new GithubTool(createSession(cwd));
		putCached({
			repo: "acme/repo",
			kind: "pr",
			number: 42,
			includeComments: true,
			payload: { number: 42 },
			rendered: "target",
		});
		putCached({
			repo: "other/repo",
			kind: "pr",
			number: 42,
			includeComments: true,
			payload: { number: 42 },
			rendered: "unrelated",
		});

		const textSpy = vi.spyOn(github, "text").mockImplementation(async (_cwd, args) => {
			if (args[0] === "repo" && args[1] === "view") return "https://github.com/other/repo\n";
			return "";
		});
		await resolveDefaultRepoMemoized(cwd);
		textSpy.mockReset().mockImplementation(async (_cwd, args) => {
			if (args[0] === "repo" && args[1] === "view") return "https://github.com/acme/repo\n";
			return "";
		});
		vi.spyOn(github, "json").mockResolvedValue({
			number: 42,
			title: "Scoped",
			url: "https://github.com/acme/repo/pull/42",
		});

		await tool.execute("pr-update-scoped", {
			op: "pr_update",
			pr: "42",
			title: "Scoped",
		});
		expect(textSpy.mock.calls.some(call => call[1].includes("--repo") && call[1].includes("acme/repo"))).toBe(true);
		expect(textSpy.mock.calls.some(call => call[1].includes("other/repo"))).toBe(false);
		expect(getCached("acme/repo", "pr", 42, true)).toBeNull();
		expect(getCached("other/repo", "pr", 42, true)).not.toBeNull();
	});
});
