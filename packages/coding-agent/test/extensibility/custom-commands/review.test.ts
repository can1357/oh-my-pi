import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ReviewCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review";
import { buildReviewPrompt } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/prompt";
import {
	createResolvedReviewTarget,
	resolveBaseBranchTarget,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/target";
import type { CustomCommandAPI } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import type { HookCommandContext } from "@oh-my-pi/pi-coding-agent/extensibility/hooks/types";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { PrDiffPayload, ViewLookupResult } from "@oh-my-pi/pi-coding-agent/tools/gh";
import * as gh from "@oh-my-pi/pi-coding-agent/tools/gh";
import { parsePrUnifiedDiff } from "@oh-my-pi/pi-coding-agent/tools/gh-pr-diff";
import * as glab from "@oh-my-pi/pi-coding-agent/tools/glab-mr";
import { resetForTests as resetCacheForTests } from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { gitlab } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import type { VcsGitRepo, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { resourceText } from "../../helpers/resource-text";

const fileDiff = (file: string, from = "old", to = "new") =>
	`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const SAMPLE_JJ_DIFF = fileDiff("src/workspace.ts", "export const value = 1;", "export const value = 2;");
const SAMPLE_PR_DIFF = fileDiff("src/pr.ts", "export const pr = false;", "export const pr = true;");
const BASE_BRANCH = "1. Review against a base branch (PR Style)";
const UNCOMMITTED = "2. Review uncommitted changes";
const PICK_PR = "4. Review a specific PR/MR";
const SEARCH_PRS = "Search open pull requests…";
const HEADLESS = { hasUI: false } as unknown as HookCommandContext;

const supportsReftable = (await $`git init -h`.quiet().nothrow().text()).includes("--ref-format");

interface SelectCall {
	title: string;
	options: string[];
}
interface NotifyCall {
	message: string;
	type: "info" | "warning" | "error" | undefined;
}
interface EditorCall {
	title: string;
	prefill: string | undefined;
	editorOptions: { promptStyle?: boolean } | undefined;
}

function lookup(unified: string, parsed = false): ViewLookupResult<PrDiffPayload> {
	return {
		rendered: unified,
		sourceUrl: undefined,
		payload: parsed ? parsePrUnifiedDiff(unified) : { unified, files: [] },
		status: "fresh",
		fetchedAt: Date.now(),
	};
}

function userEntry(id: string, content: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId: null,
		timestamp: "2026-06-05T00:00:00.000Z",
		message: { role: "user", content, timestamp: Date.now() },
	};
}

async function initGitFixture(dir: string): Promise<VcsGitRepo> {
	await $`git init -q -b main`.cwd(dir).quiet();
	const repository = vcs.requireGit(dir);
	await repository.configSet("user.email", "test@example.com");
	await repository.configSet("user.name", "Test");
	await repository.configSet("commit.gpgSign", "false");
	await repository.configSet("tag.gpgSign", "false");
	return repository;
}

const command = (cwd: string) => new ReviewCommand({ cwd } as unknown as CustomCommandAPI);
const mockPrDiff = (diff = SAMPLE_PR_DIFF) => spyOn(gh, "getOrFetchPrDiff").mockResolvedValue(lookup(diff));
const mockJj = () => {
	const uncommittedDiff = vi.fn(async () => SAMPLE_JJ_DIFF);
	spyOn(vcs, "require").mockReturnValue({ kind: () => "jj", uncommittedDiff } as unknown as VcsRepo);
	return { uncommittedDiff, requireGit: spyOn(vcs, "requireGit") };
};

async function initRepo(dir: string): Promise<void> {
	await fs.mkdir(dir, { recursive: true });
	await $`git init -q -b main`.cwd(dir).quiet();
	await $`git config user.email test@example.com`.cwd(dir).quiet();
	await $`git config user.name Test`.cwd(dir).quiet();
	await fs.writeFile(path.join(dir, "a.txt"), "one\n");
	await $`git add a.txt`.cwd(dir).quiet();
	await $`git commit -q -m init`.cwd(dir).quiet();
}

/** Points the GitHub cache at a throwaway DB with a token, restoring the environment afterwards. */
async function withGithubCache<T>(token: string, run: () => Promise<T>): Promise<T> {
	const previous = { GH_TOKEN: process.env.GH_TOKEN, OMP_GITHUB_CACHE_DB: process.env.OMP_GITHUB_CACHE_DB };
	const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-review-cache-"));
	process.env.GH_TOKEN = token;
	process.env.OMP_GITHUB_CACHE_DB = path.join(cacheDir, "github-cache.db");
	resetCacheForTests();
	try {
		return await run();
	} finally {
		resetCacheForTests();
		for (const key in previous) {
			const value = previous[key as keyof typeof previous];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await removeWithRetries(cacheDir);
	}
}

describe("ReviewCommand", () => {
	let tmpDir: string;
	let retainGeneration!: Mock<typeof gh.retainPrDiffGeneration>;

	beforeAll(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-review-command-"));
		// Menu targets need a checkout; fixture subdirectories stand in for worktrees.
		await $`git init -q`.cwd(tmpDir).quiet();
	});

	beforeEach(() => {
		// PR review cases call the real generation writer; keep it off the developer cache.
		retainGeneration = spyOn(gh, "retainPrDiffGeneration").mockReturnValue(1);
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	afterAll(async () => {
		await removeWithRetries(tmpDir);
	});

	/** Runs the command against a scripted UI and records every select/notify/editor call. */
	async function review(
		args: string[],
		options: {
			apiCwd?: string;
			cwd?: string;
			selectResults?: string[];
			inputResults?: Array<string | undefined>;
			editorValue?: string;
			sessionEntries?: readonly SessionEntry[];
			branchEntries?: readonly SessionEntry[];
		} = {},
	) {
		const selectResults = [...(options.selectResults ?? [])];
		const inputResults = [...(options.inputResults ?? [])];
		const selects: SelectCall[] = [];
		const notices: NotifyCall[] = [];
		const editors: EditorCall[] = [];
		const ctx = {
			hasUI: true,
			sessionManager: {
				getEntries: () => options.sessionEntries ?? [],
				getBranch: () => options.branchEntries ?? options.sessionEntries ?? [],
				getCwd: () => options.cwd,
			},
			ui: {
				select: async (title: string, choices: string[]) => {
					selects.push({ title, options: choices });
					return selectResults.shift() ?? "5. Custom review instructions";
				},
				input: async () => inputResults.shift(),
				setStatus: () => {},
				editor: async (
					title: string,
					prefill?: string,
					_options?: unknown,
					editorOptions?: { promptStyle?: boolean },
				) => {
					editors.push({ title, prefill, editorOptions });
					return options.editorValue;
				},
				notify: (message: string, type?: NotifyCall["type"]) => notices.push({ message, type }),
			},
		} as unknown as HookCommandContext;
		const result = await command(options.apiCwd ?? tmpDir).execute(args, ctx);
		const menu = selects.find(call => call.title === "Review Mode")?.options ?? [];
		return { result, selects, notices, editors, menu };
	}

	it("uses prompt-style input for custom review instructions and skips blank ones", async () => {
		const { result, editors } = await review([], { editorValue: "Check authentication boundaries" });
		expect(editors).toEqual([
			{
				title: "Enter custom review instructions",
				prefill: "Review the following:\n\n",
				editorOptions: { promptStyle: true },
			},
		]);
		expect(result).toContain("Check authentication boundaries");
		for (const editorValue of [undefined, "", "   \n\t  "]) {
			expect((await review([], { editorValue })).result).toBeUndefined();
		}
	});

	it("uses the JJ diff for uncommitted and custom review prompts", async () => {
		const { uncommittedDiff, requireGit } = mockJj();
		const uncommitted = (await review([], { selectResults: [UNCOMMITTED] })).result!;
		expect(uncommitted).toContain("src/workspace.ts");
		expect(uncommitted).toContain("+1/-1");
		expect(uncommitted).toContain("MAY read full file context as needed via `read`");
		expect(uncommittedDiff).toHaveBeenCalledWith([]);
		const custom = (await review([], { editorValue: "Check workspace state transitions" })).result!;
		expect(custom).toContain("Check workspace state transitions");
		expect(custom).toContain("src/workspace.ts");
		expect(requireGit).not.toHaveBeenCalled();
	});

	it("uses the live session cwd instead of the load-time cwd (issue #12501)", async () => {
		const staleDir = path.join(tmpDir, "stale-checkout");
		const liveDir = path.join(tmpDir, "live-worktree");
		const requireSpy = spyOn(vcs, "require").mockReturnValue({
			kind: () => "git",
			uncommittedDiff: async () => "diff --git a/f.txt b/f.txt",
		} as unknown as VcsRepo);
		const { result } = await review([], { apiCwd: staleDir, cwd: liveDir, selectResults: [UNCOMMITTED] });
		expect(result).toBeDefined();
		expect(requireSpy).toHaveBeenCalledWith(liveDir);
		expect(requireSpy).not.toHaveBeenCalledWith(staleDir);
	});

	it.each([
		"https://github.com/owner/repo/pull/123",
		"https://github.com/owner/repo/pull/123/",
		"https://github.com/owner/repo/pull/123?tab=files",
		"https://github.com/owner/repo/pull/123#discussion_r123",
		"https://github.com/owner/repo/pull/123/files",
		"https://github.com/owner/repo/pull/123/commits",
		"pr://owner/repo/123/diff/all",
		"pr://owner/repo/123/diff/1",
		"pr://owner/repo/123/diff/2?at=1710000000000",
		"owner/repo#123",
	])("parses the explicit PR reference %s", async url => {
		const diffSpy = mockPrDiff();
		expect(await command(tmpDir).execute([url], HEADLESS)).toContain("PR owner/repo#123");
		expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, repo: "owner/repo", number: 123 });
	});

	it("rejects unsupported PR-like URL formats as normal instructions", async () => {
		const diffSpy = mockPrDiff();
		for (const url of [
			"https://github.com/owner/repo/issues/123",
			"https://github.com/owner/repo/commit/abc123",
			"https://example.com/owner/repo/pull/123",
			"pr://123",
			"https://github.com/owner/repo/pull/0",
			"https://github.com/owner/repo/pull/-1",
			"https://github.com/owner/repo/pull/not-a-number",
		]) {
			expect(await command("/tmp").execute([url], HEADLESS)).toContain(url);
		}
		expect(diffSpy).not.toHaveBeenCalled();
	});

	it("does not retain a review snapshot when the GitHub cache is disabled", async () => {
		spyOn(github, "text").mockResolvedValue(SAMPLE_PR_DIFF);
		const settings = Settings.isolated({ "github.cache.enabled": false });
		const result = await withGithubCache("review-cache-disabled", () =>
			withActiveSettings(settings, () =>
				command(tmpDir).execute(["https://github.com/owner/repo/pull/123"], HEADLESS),
			),
		);
		expect(retainGeneration).not.toHaveBeenCalled();
		expect(result).toContain("pr://owner/repo/123/diff/");
		expect(result).not.toContain("?at=");
	});

	it.each([
		{ fileCount: 2, lastIndex: 4 },
		{ fileCount: 21, lastIndex: 23 },
	])(
		"links each PR file to its actual diff slice with $fileCount reviewable files",
		async ({ fileCount, lastIndex }) => {
			retainGeneration.mockRestore();
			await withGithubCache("review-test-token", async () => {
				const paths = [
					"bun.lock",
					"src/first.ts",
					"dist/generated.js",
					...Array.from({ length: fileCount - 2 }, (_, index) => `src/extra-${index}.ts`),
					"src/last.ts",
				];
				const prLookup = lookup(paths.map(file => fileDiff(file)).join("\n"), true);
				spyOn(gh, "getOrFetchPrDiff").mockResolvedValue(prLookup);
				const result = await command(tmpDir).execute(["https://github.com/owner/repo/pull/123"], HEADLESS);
				const rows = result!
					.split("\n")
					.filter(line => line.startsWith("|") && line.includes("pr://"))
					.map(line => {
						const cells = line.split("|").map(cell => cell.trim());
						return { index: Number(cells[1]), path: cells[2], url: cells[5]!.replaceAll("`", "") };
					});
				expect(rows.map(row => row.path)).toEqual(paths.filter(file => file.startsWith("src/")));
				const at = `?at=${prLookup.fetchedAt}`;
				expect(rows[0]).toEqual({ index: 2, path: "src/first.ts", url: `pr://owner/repo/123/diff/2${at}` });
				expect(rows.at(-1)).toEqual({
					index: lastIndex,
					path: "src/last.ts",
					url: `pr://owner/repo/123/diff/${lastIndex}${at}`,
				});
				try {
					for (const row of rows) {
						const resource = await InternalUrlRouter.instance().resolve(row.url);
						expect(resourceText(resource).split("\n")[0]).toBe(`diff --git a/${row.path} b/${row.path}`);
					}
				} finally {
					InternalUrlRouter.resetForTests();
				}
			});
		},
	);

	it("removes only the first valid PR URL from extra instructions and bypasses the menu", async () => {
		const diffSpy = mockPrDiff();
		const { result, selects } = await review([
			"focus",
			"https://github.com/owner/repo/pull/123",
			"on",
			"https://github.com/owner/repo/pull/456",
		]);
		expect(result).toContain("focus on https://github.com/owner/repo/pull/456");
		expect(selects).toEqual([]);
		expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, repo: "owner/repo", number: 123 });
	});

	it("resolves #N and !N against a leading directory argument", async () => {
		const repoDir = path.join(tmpDir, "repo");
		await fs.mkdir(repoDir, { recursive: true });
		const ghRepoSpy = spyOn(gh, "resolveDefaultRepoMemoized").mockResolvedValue("owner/repo");
		const glabProjectSpy = spyOn(glab, "resolveDefaultGitlabProjectMemoized").mockResolvedValue(
			"gitlab.com/group/project",
		);
		const prDiffSpy = mockPrDiff();
		const mrDiffSpy = spyOn(glab, "getOrFetchMrDiff").mockResolvedValue(lookup(SAMPLE_PR_DIFF));
		const pr = await command(tmpDir).execute(["./repo", "#123", "focus", "auth"], HEADLESS);
		expect(pr).toContain("### Additional Instructions\n\nfocus auth");
		expect(ghRepoSpy.mock.calls[0]?.[0]).toBe(repoDir);
		expect(prDiffSpy).toHaveBeenCalledWith({ cwd: repoDir, repo: "owner/repo", number: 123 });
		await command(tmpDir).execute(["./repo", "!7"], HEADLESS);
		expect(glabProjectSpy.mock.calls[0]?.[0]).toBe(repoDir);
		expect(mrDiffSpy).toHaveBeenCalledWith({ cwd: repoDir, project: "gitlab.com/group/project", iid: 7 });
	});

	it("keeps a leading file path and a cited owner/repo#N as instructions", async () => {
		const diffSpy = spyOn(gh, "getOrFetchPrDiff");
		const result = await command(tmpDir).execute(["./src/auth.ts", "regressed", "in", "owner/repo#5"], HEADLESS);
		expect(result).toContain("Focus: ./src/auth.ts regressed in owner/repo#5");
		expect(diffSpy).not.toHaveBeenCalled();
	});

	it.each([
		[
			"fetching fails",
			() => spyOn(gh, "getOrFetchPrDiff").mockRejectedValue(new Error("authentication required")),
			{ message: "Failed to fetch PR diff for owner/repo#123: authentication required", type: "error" },
		],
		[
			"content is empty",
			() => mockPrDiff(" \n"),
			{ message: "PR owner/repo#123 has no diff content available", type: "warning" },
		],
	] as const)("notifies and stops when explicit PR diff %s", async (_label, arrange, notice) => {
		arrange();
		const { result, notices } = await review(["https://github.com/owner/repo/pull/123"]);
		expect(result).toBeUndefined();
		expect(notices).toEqual([notice]);
	});

	it("reviews a detected PR from recent conversation context", async () => {
		const diffSpy = mockPrDiff();
		const { result } = await review([], {
			selectResults: ["Review PR owner/example#77 from conversation"],
			sessionEntries: [userEntry("u1", "Please review https://github.com/owner/example/pull/77.")],
		});
		expect(result).toContain("PR owner/example#77");
		expect(result).toContain("src/pr.ts");
		expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, repo: "owner/example", number: 77 });
	});

	const pr = (n: number) => `Review PR owner/example#${n} from conversation`;
	const url = (n: number) => `https://github.com/owner/example/pull/${n}`;
	it.each([
		{
			label: "only the active branch path",
			sessionEntries: [userEntry("stale", `Stale ${url(77)}`), userEntry("active", `Active ${url(78)}`)],
			branchEntries: [userEntry("active", `Active ${url(78)}`)],
			detected: [pr(78)],
		},
		{
			label: "deduplicated mentions",
			sessionEntries: [userEntry("u1", `Review ${url(77)} and pr://owner/example/77/diff/1`)],
			detected: [pr(77)],
		},
		{
			label: "most recent message first",
			sessionEntries: [userEntry("u1", `Older ${url(77)}`), userEntry("u2", `Newer ${url(78)}`)],
			detected: [pr(78), pr(77)],
		},
		{
			label: "rightmost mention first within one message",
			sessionEntries: [userEntry("u1", `Older ${url(77)} newer ${url(78)}`)],
			detected: [pr(78), pr(77)],
		},
		{
			label: "the plain menu without mentions",
			sessionEntries: [],
			detected: [],
		},
	])("offers detected PRs from $label", async ({ sessionEntries, branchEntries, detected }) => {
		const { menu } = await review([], { editorValue: "Review docs", sessionEntries, branchEntries });
		expect(menu).toEqual([
			...detected,
			BASE_BRANCH,
			UNCOMMITTED,
			"3. Review a specific commit",
			PICK_PR,
			"5. Custom review instructions",
		]);
	});

	describe("open pull request picker", () => {
		beforeEach(() => {
			spyOn(gh, "resolveDefaultRepoMemoized").mockResolvedValue("owner/repo");
		});

		it("reviews a PR picked from the open pull request list", async () => {
			const listSpy = spyOn(github, "json").mockResolvedValue([
				{
					number: 42,
					title: "Fix login",
					user: { login: "octocat" },
					html_url: "https://github.com/owner/repo/pull/42",
				},
				{ number: 43, title: "WIP thing", user: { login: "hubot" }, draft: true },
			]);
			const diffSpy = mockPrDiff();
			const { result } = await review([], { selectResults: [PICK_PR, "#42  Fix login  @octocat"] });
			expect(result).toContain("PR owner/repo#42");
			expect(result).toContain("src/pr.ts");
			expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, repo: "owner/repo", number: 42 });
			expect(listSpy).toHaveBeenCalled();
		});

		it("searches open pull requests and reviews a filtered pick", async () => {
			const listSpy = spyOn(github, "json").mockImplementation(
				async (_cwd: string, args: string[]) =>
					(args.includes("/search/issues")
						? { total_count: 1, items: [{ number: 7, title: "Filtered match", user: { login: "octocat" } }] }
						: [{ number: 42, title: "Fix login", user: { login: "octocat" } }]) as never,
			);
			const diffSpy = mockPrDiff();
			const { result, selects } = await review([], {
				selectResults: [PICK_PR, SEARCH_PRS, "#7  Filtered match  @octocat"],
				inputResults: ["match"],
			});
			expect(result).toContain("PR owner/repo#7");
			expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, repo: "owner/repo", number: 7 });
			expect(listSpy.mock.calls.some(call => call[1].includes("q=repo:owner/repo is:pr is:open match"))).toBe(true);
			expect(
				selects.find(call => call.title === 'Open pull requests in owner/repo matching "match"')?.options,
			).toContain("#7  Filtered match  @octocat");
		});

		it("keeps the picker open when a search request fails", async () => {
			spyOn(github, "json").mockImplementation(async (_cwd: string, args: string[]) => {
				if (args.includes("/search/issues")) throw new Error("gh: rate limited");
				return [{ number: 42, title: "Fix login", user: { login: "octocat" } }] as never;
			});
			const diffSpy = mockPrDiff();
			const { result, notices } = await review([], {
				selectResults: [PICK_PR, SEARCH_PRS, "#42  Fix login  @octocat"],
				inputResults: ["login"],
			});
			expect(notices).toContainEqual({
				message: "Failed to list open pull requests in owner/repo: gh: rate limited",
				type: "error",
			});
			expect(result).toContain("PR owner/repo#42");
			expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, repo: "owner/repo", number: 42 });
		});

		it("resolves a numeric search query directly without a search request", async () => {
			const listSpy = spyOn(github, "json").mockResolvedValue([
				{ number: 42, title: "Fix login", user: { login: "octocat" } },
			]);
			const diffSpy = mockPrDiff();
			const { result } = await review([], { selectResults: [PICK_PR, SEARCH_PRS], inputResults: ["#123"] });
			expect(result).toContain("PR owner/repo#123");
			expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, repo: "owner/repo", number: 123 });
			expect(listSpy).toHaveBeenCalledTimes(1);
			expect(listSpy.mock.calls[0]![1]).not.toContain("/search/issues");
		});

		it("pages past the first batch of open pull requests", async () => {
			const listSpy = spyOn(github, "json").mockImplementation(async (_cwd: string, args: string[]) => {
				const page = Number(args.find(arg => arg.startsWith("page="))!.slice("page=".length));
				const first = (page - 1) * 50 + 1;
				const count = page === 1 ? 50 : 3;
				return Array.from({ length: count }, (_, i) => ({
					number: first + i,
					title: `Change ${first + i}`,
					user: { login: "octocat" },
				})) as never;
			});
			const diffSpy = mockPrDiff();
			const { result, selects } = await review([], {
				selectResults: [PICK_PR, "Load more…", "#53  Change 53  @octocat"],
			});
			expect(result).toContain("PR owner/repo#53");
			expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, repo: "owner/repo", number: 53 });
			expect(listSpy.mock.calls.map(call => call[1].find(arg => arg.startsWith("page=")))).toEqual([
				"page=1",
				"page=2",
			]);
			// The last page offers no further page.
			expect(selects.at(-1)!.options).toHaveLength(53 + 1);
			expect(selects.at(-1)!.options.at(-1)).toBe(SEARCH_PRS);
		});
	});

	describe("GitLab merge requests", () => {
		it("reviews explicit MR URLs, including nested groups and self-managed hosts, and skips project-less ones", async () => {
			const diffSpy = spyOn(glab, "getOrFetchMrDiff").mockResolvedValue(lookup(SAMPLE_PR_DIFF));
			const ghSpy = spyOn(gh, "getOrFetchPrDiff");
			for (const { url, project, iid } of [
				{
					url: "https://gitlab.com/group/sub/proj/-/merge_requests/7",
					project: "gitlab.com/group/sub/proj",
					iid: 7,
				},
				{
					url: "https://git.example.org/team/app/-/merge_requests/12/diffs",
					project: "git.example.org/team/app",
					iid: 12,
				},
				{ url: "mr://gitlab.com/group/proj/9/diff/3", project: "gitlab.com/group/proj", iid: 9 },
			]) {
				expect(await command(tmpDir).execute([url], HEADLESS)).toContain(`MR ${project}!${iid}`);
				expect(diffSpy).toHaveBeenLastCalledWith({ cwd: tmpDir, project, iid });
			}
			const callsBefore = diffSpy.mock.calls.length;
			const plain = "https://gitlab.com/group/-/merge_requests/7";
			expect(await command("/tmp").execute([plain], HEADLESS)).toContain(plain);
			expect(diffSpy).toHaveBeenCalledTimes(callsBefore);
			expect(ghSpy).not.toHaveBeenCalled();
		});

		it("offers an MR mentioned in conversation", async () => {
			const diffSpy = spyOn(glab, "getOrFetchMrDiff").mockResolvedValue(lookup(SAMPLE_PR_DIFF));
			const option = "Review MR gitlab.com/group/proj!7 from conversation";
			const { result, menu } = await review([], {
				selectResults: [option],
				sessionEntries: [userEntry("u1", "Can you look at https://gitlab.com/group/proj/-/merge_requests/7?")],
			});
			expect(menu[0]).toBe(option);
			expect(result).toContain("MR gitlab.com/group/proj!7");
			expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, project: "gitlab.com/group/proj", iid: 7 });
		});

		it("falls back to the open-MR picker when gh cannot resolve a repository", async () => {
			spyOn(gh, "resolveDefaultRepoMemoized").mockRejectedValue(new Error("no GitHub remote"));
			spyOn(gitlab, "available").mockReturnValue(true);
			spyOn(glab, "resolveDefaultGitlabProjectMemoized").mockResolvedValue("gitlab.com/acme/app");
			const listSpy = spyOn(gitlab, "json").mockResolvedValue([
				{
					iid: 5,
					title: "Fix",
					author: { username: "alice" },
					draft: true,
					web_url: "https://gitlab.com/acme/app/-/merge_requests/5",
				},
			]);
			const ghListSpy = spyOn(github, "json");
			const diffSpy = spyOn(glab, "getOrFetchMrDiff").mockResolvedValue(lookup(SAMPLE_PR_DIFF));
			const { result, selects } = await review([], { selectResults: [PICK_PR, "!5  Fix  @alice  [draft]"] });
			expect(result).toContain("MR gitlab.com/acme/app!5");
			expect(diffSpy).toHaveBeenCalledWith({ cwd: tmpDir, project: "gitlab.com/acme/app", iid: 5 });
			const listArgs = listSpy.mock.calls[0]![1] as string[];
			expect(listArgs.slice(listArgs.indexOf("-R"), listArgs.indexOf("-R") + 2)).toEqual([
				"-R",
				"https://gitlab.com/acme/app",
			]);
			expect(selects[1]).toEqual({
				title: "Open merge requests in gitlab.com/acme/app",
				options: ["!5  Fix  @alice  [draft]", "Search open merge requests…"],
			});
			expect(ghListSpy).not.toHaveBeenCalled();
		});

		it("keeps the GitHub-only failure message when glab is not installed", async () => {
			spyOn(gh, "resolveDefaultRepoMemoized").mockRejectedValue(new Error("no GitHub remote"));
			spyOn(gitlab, "available").mockReturnValue(false);
			const glabSpy = spyOn(glab, "resolveDefaultGitlabProjectMemoized");
			const listSpy = spyOn(gitlab, "json");
			const { result, notices } = await review([], { selectResults: [PICK_PR] });
			expect(result).toBeUndefined();
			expect(notices).toEqual([
				{ message: "Failed to resolve repository for PR picker: no GitHub remote", type: "error" },
			]);
			expect(glabSpy).not.toHaveBeenCalled();
			expect(listSpy).not.toHaveBeenCalled();
		});

		it("links large MR files to mr:// diff slices", async () => {
			const diff = Array.from({ length: 21 }, (_, index) => fileDiff(`src/file-${index + 1}.ts`)).join("\n");
			spyOn(glab, "getOrFetchMrDiff").mockResolvedValue(lookup(diff, true));
			const result = await command(tmpDir).execute(["https://gitlab.com/acme/app/-/merge_requests/5"], HEADLESS);
			expect(result).toContain("`mr://gitlab.com/acme/app/5/diff/1`");
			expect(result).toContain("`mr://gitlab.com/acme/app/5/diff/21`");
			expect(result).toContain("mr://gitlab.com/acme/app/5/diff/all");
		});
	});

	it("pins explicit CLI ranges to exact SHAs and the repository root", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-review-range-"));
		try {
			const repository = await initGitFixture(dir);
			await fs.writeFile(path.join(dir, "a.txt"), "one\n");
			await repository.stageFiles(["a.txt"]);
			await repository.commitCreate("init", {});

			await repository.checkoutNewBranch("feature");
			await fs.writeFile(path.join(dir, "a.txt"), "two\n");
			await repository.stageFiles(["a.txt"]);
			await repository.commitCreate("feature-change", {});

			// main advances independently; the CLI range must exclude this
			// base-only commit and review only feature...merge-base.
			await repository.checkout("main");
			await fs.writeFile(path.join(dir, "base-only.txt"), "base\n");
			await repository.stageFiles(["base-only.txt"]);
			await repository.commitCreate("base-advance", {});
			await repository.checkout("feature");

			const subdir = path.join(dir, "sub");
			await fs.mkdir(subdir);
			const target = await resolveBaseBranchTarget(subdir, "main", "feature", { pinRange: true });
			const prompt = buildReviewPrompt(target);
			const featureSha = await repository.resolveRef("feature");
			const mergeBase = await repository.mergeBase("main", "feature");
			if (!mergeBase || !featureSha) throw new Error("fixture must resolve main, feature, and their merge base");

			expect(target.rangeBase).toBe(mergeBase);
			expect(target.rangeHead).toBe(featureSha);
			expect(prompt).toContain(`### Repository\n\n\`${vcs.repo(dir)!.root()}\``);
			expect(prompt).toContain(`git show ${featureSha}:<path>`);
			expect(prompt).toContain(`git show ${target.rangeBase}:<path>`);
			expect(prompt).toContain("a.txt");
			expect(prompt).toContain("+two");
			expect(prompt).not.toContain("base-only.txt");
		} finally {
			await removeWithRetries(dir);
		}
	});

	it("keeps exact range SHAs in delegated large-diff instructions", () => {
		const rawDiff = `diff --git a/big.ts b/big.ts
--- a/big.ts
+++ b/big.ts
@@ -1 +1 @@
-${"a".repeat(30_000)}
+${"b".repeat(30_000)}
`;
		const target = createResolvedReviewTarget(
			"base-branch",
			"Reviewing a large range (PR-style)",
			rawDiff,
			"No changes",
			{ rangeBase: "111111111111", rangeHead: "222222222222" },
		);

		const prompt = buildReviewPrompt(target);

		expect(prompt).toContain("your final response MUST contain the complete consolidated review");
		expect(prompt).toContain("git diff 111111111111..222222222222 -- <assigned paths>");
		expect(prompt).toContain("git show 222222222222:<path>");
		expect(prompt).toContain("for deleted paths use `git show 111111111111:<path>`");
		expect(prompt).not.toContain(rawDiff);
	});

	it("peels annotated tags before resolving a review range", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-review-tag-"));
		try {
			const repository = await initGitFixture(dir);
			await fs.writeFile(path.join(dir, "a.txt"), "one\n");
			await repository.stageFiles(["a.txt"]);
			const baseCommit = await repository.commitCreate("init", {});
			await vcs.tagCreate(dir, "v1", "v1");

			await repository.checkoutNewBranch("feature");
			await fs.writeFile(path.join(dir, "a.txt"), "two\n");
			await repository.stageFiles(["a.txt"]);
			const headCommit = await repository.commitCreate("feature-change", {});

			const target = await resolveBaseBranchTarget(dir, "refs/tags/v1", "feature", { pinRange: true });

			expect(target.rangeBase).toBe(baseCommit);
			expect(target.rangeHead).toBe(headCommit);
			expect(target.rawDiff).toContain("+two");
		} finally {
			await removeWithRetries(dir);
		}
	});

	it.skipIf(!supportsReftable)("peels annotated tags in reftable repositories", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-review-reftable-tag-"));
		try {
			// The in-process VCS backend cannot open a reftable repository, so its
			// fixture plumbing must go through the Git CLI.
			await $`git init -q --ref-format=reftable --initial-branch=main`.cwd(dir).quiet();
			await $`git config user.email test@example.com`.cwd(dir).quiet();
			await $`git config user.name Test`.cwd(dir).quiet();
			await $`git config commit.gpgSign false`.cwd(dir).quiet();
			await $`git config tag.gpgSign false`.cwd(dir).quiet();
			await fs.writeFile(path.join(dir, "a.txt"), "one\n");
			await $`git add a.txt`.cwd(dir).quiet();
			await $`git commit -qm init`.cwd(dir).quiet();
			const baseCommit = (await $`git rev-parse HEAD`.cwd(dir).quiet().text()).trim();
			if (!baseCommit) throw new Error("reftable fixture must have a base commit");
			await vcs.tagCreate(dir, "v1", "v1");

			const repository = vcs.requireGit(dir);
			const tagObject = await repository.resolveRef("refs/tags/v1");
			if (!tagObject) throw new Error("reftable fixture must have an annotated tag");
			const details = await repository.commitDetails(`${tagObject}^{commit}`);

			expect(details.sha).toBe(baseCommit);
		} finally {
			await removeWithRetries(dir);
		}
	});

	it("keeps both sides of renamed paths in delegated large-diff assignments", () => {
		const rename = [
			"diff --git a/src/old.ts b/src/new.ts",
			"similarity index 90%",
			"rename from src/old.ts",
			"rename to src/new.ts",
			"--- a/src/old.ts",
			"+++ b/src/new.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		].join("\n");
		const filler = Array.from({ length: 20 }, (_, index) =>
			[
				`diff --git a/src/file-${index}.ts b/src/file-${index}.ts`,
				`--- a/src/file-${index}.ts`,
				`+++ b/src/file-${index}.ts`,
				"@@ -1 +1 @@",
				"-old",
				"+new",
			].join("\n"),
		).join("\n");
		const target = createResolvedReviewTarget(
			"base-branch",
			"Reviewing a large range (PR-style)",
			`${rename}\n${filler}`,
			"No changes",
			{ rangeBase: "111111111111", rangeHead: "222222222222" },
		);

		const prompt = buildReviewPrompt(target);

		expect(prompt).toContain("src/new.ts (from `src/old.ts`)");
		expect(prompt).toContain(
			"for a renamed or copied file include both its source and destination paths from the Changed Files table",
		);
		expect(prompt).toContain("for a rename's source path use `git show 111111111111:<path>`");
	});

	it("directs submodule paths to tree or submodule diff context", () => {
		const rawDiff = [
			"diff --git a/vendor b/vendor",
			"index 1111111..2222222 160000",
			"--- a/vendor",
			"+++ b/vendor",
			"@@ -1 +1 @@",
			"-Subproject commit 1111111",
			"+Subproject commit 2222222",
		].join("\n");
		const target = createResolvedReviewTarget("base-branch", "Reviewing a range (PR-style)", rawDiff, "No changes", {
			rangeBase: "111111111111",
			rangeHead: "222222222222",
		});

		const prompt = buildReviewPrompt(target);

		expect(prompt).toContain("for submodule/gitlink paths use `git ls-tree` or the submodule diff");
	});

	it("fails an explicit CLI range on an invalid ref", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-review-bad-ref-"));
		try {
			const repository = await initGitFixture(dir);
			await fs.writeFile(path.join(dir, "a.txt"), "one\n");
			await repository.stageFiles(["a.txt"]);
			await repository.commitCreate("init", {});

			await expect(resolveBaseBranchTarget(dir, "missing")).rejects.toThrow("Cannot resolve base ref `missing`");
		} finally {
			await removeWithRetries(dir);
		}
	});

	describe("real repositories", () => {
		let dir: string;
		beforeEach(async () => {
			dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-review-real-"));
		});
		afterEach(async () => {
			await removeWithRetries(dir);
		});
		const baseBranchReview = () => review([], { apiCwd: dir, selectResults: [BASE_BRANCH, "main"] });

		it("resolves base-branch review without a range revspec, against the merge base", async () => {
			await initRepo(dir);
			// Same branch as base: report no changes, not crash on an unresolvable `main...main`.
			const same = await baseBranchReview();
			expect(same.result).toBeUndefined();
			expect(same.notices).toEqual([{ message: "No changes between main and main", type: "warning" }]);

			// main advances with a base-only file; a two-tree diff would show it as a reverse deletion.
			await $`git checkout -q -b feature`.cwd(dir).quiet();
			await fs.writeFile(path.join(dir, "a.txt"), "two\n");
			await $`git commit -q -am feature-change`.cwd(dir).quiet();
			await $`git checkout -q main`.cwd(dir).quiet();
			await fs.writeFile(path.join(dir, "base-only.txt"), "base\n");
			await $`git add base-only.txt`.cwd(dir).quiet();
			await $`git commit -q -m base-advance`.cwd(dir).quiet();
			await $`git checkout -q feature`.cwd(dir).quiet();
			const { result } = await baseBranchReview();
			expect(result).toContain("Reviewing changes between `main` and `feature`");
			expect(result).toContain("a.txt");
			expect(result).not.toContain("base-only.txt");
			expect(result).toContain("MAY read full file context as needed via `read`");
			expect(result).not.toContain("git show ");
		});

		it("rejects base-branch review when histories share no merge base", async () => {
			await initRepo(dir);
			await $`git checkout -q --orphan orphan`.cwd(dir).quiet();
			await $`git rm -q -rf .`.cwd(dir).quiet();
			await fs.writeFile(path.join(dir, "b.txt"), "other\n");
			await $`git add b.txt`.cwd(dir).quiet();
			await $`git commit -q -m orphan`.cwd(dir).quiet();
			const { result, notices } = await baseBranchReview();
			expect(result).toBeUndefined();
			expect(notices).toEqual([{ message: "No common history between main and orphan", type: "error" }]);
		});

		it("picks a child repository when the session cwd is outside any checkout", async () => {
			const repoDir = path.join(dir, "repo");
			await fs.mkdir(path.join(dir, "notes"));
			await initRepo(repoDir);
			await fs.writeFile(path.join(repoDir, "a.txt"), "two\n");
			const { result, selects } = await review([], { apiCwd: dir, selectResults: [UNCOMMITTED, "1. repo"] });
			expect(selects[1]?.options).toEqual(["1. repo"]);
			expect(result).toContain("+two");
			expect(result).toContain(`### Repository\n\n\`${vcs.repo(repoDir)!.root()}\``);
		});
	});

	it("keeps specific commit review mode working", async () => {
		const showCommit = vi.fn(async () => ({ data: Buffer.from(SAMPLE_PR_DIFF), truncated: false }));
		spyOn(vcs, "require").mockReturnValue({
			logOnelines: async () => ["abc1234 Fix review command"],
		} as unknown as VcsRepo);
		spyOn(vcs, "requireGit").mockReturnValue({ showCommit } as unknown as VcsGitRepo);
		const { result } = await review([], {
			selectResults: ["3. Review a specific commit", "abc1234 Fix review command"],
		});
		expect(result).toContain("Reviewing commit `abc1234`");
		expect(result).toContain("src/pr.ts");
		expect(showCommit).toHaveBeenCalledWith("abc1234");
	});
});
