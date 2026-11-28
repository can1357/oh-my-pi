/**
 * Tests for the bash-side gh-cache invalidation parser. Verifies that the
 * detector drops cache rows for state-mutating `gh issue|pr` ops while
 * leaving unrelated commands and read-only `gh` calls alone.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	invalidateGithubCacheForBashCommand,
	invalidateGithubCacheForBashResult,
} from "@oh-my-pi/pi-coding-agent/tools/gh-cache-invalidation";
import {
	clearAll,
	getCached,
	putCached,
	resetForTests as resetCacheForTests,
} from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const REPO = "owner/example";

function issuePayload(number: number) {
	return {
		number,
		title: `Issue #${number}`,
		state: "OPEN",
		author: { login: "octocat" },
		body: "body",
		createdAt: "2026-04-01T09:00:00Z",
		updatedAt: "2026-04-01T10:00:00Z",
		url: `https://github.com/${REPO}/issues/${number}`,
		labels: [],
		comments: [],
	};
}

function prPayload(number: number) {
	return {
		number,
		title: `PR #${number}`,
		state: "OPEN",
		isDraft: false,
		baseRefName: "main",
		headRefName: "feature/x",
		author: { login: "octocat" },
		body: "body",
		createdAt: "2026-04-01T09:00:00Z",
		updatedAt: "2026-04-01T10:00:00Z",
		url: `https://github.com/${REPO}/pull/${number}`,
		labels: [],
		files: [],
		reviews: [],
		comments: [],
	};
}

function seedIssue(number: number, repo = REPO): void {
	putCached({
		repo,
		kind: "issue",
		number,
		includeComments: true,
		payload: issuePayload(number),
		rendered: `issue-${repo}-${number}`,
		fetchedAt: 1_000,
	});
}

function seedPr(number: number, repo = REPO): void {
	putCached({
		repo,
		kind: "pr",
		number,
		includeComments: true,
		payload: prPayload(number),
		rendered: `pr-${repo}-${number}`,
		fetchedAt: 1_000,
	});
}

let originalEnv: string | undefined;

beforeAll(() => {
	originalEnv = process.env.OMP_GITHUB_CACHE_DB;
	process.env.OMP_GITHUB_CACHE_DB = ":memory:";
	resetCacheForTests();
});

beforeEach(() => {
	clearAll();
});

afterAll(() => {
	resetCacheForTests();
	if (originalEnv === undefined) {
		delete process.env.OMP_GITHUB_CACHE_DB;
	} else {
		process.env.OMP_GITHUB_CACHE_DB = originalEnv;
	}
});

describe("invalidateGithubCacheForBashCommand", () => {
	it("drops cache for `gh pr merge <num>` with extra flags", () => {
		seedPr(7);
		invalidateGithubCacheForBashCommand("gh pr merge 7 --squash --delete-branch");
		expect(getCached(REPO, "pr", 7, true)).toBeNull();
	});

	it("drops the bare row for a mixed-case github.com URL", () => {
		seedPr(6, "other/repo");
		invalidateGithubCacheForBashCommand("gh pr close https://GitHub.com/other/repo/pull/6");
		expect(getCached("other/repo", "pr", 6, true)).toBeNull();
	});

	it("drops the host-qualified row for an enterprise PR URL", () => {
		seedPr(5, "ghe.example.com/other/repo");
		seedPr(5, "other/repo");
		invalidateGithubCacheForBashCommand("gh pr close https://ghe.example.com/other/repo/pull/5");
		expect(getCached("ghe.example.com/other/repo", "pr", 5, true)).toBeNull();
		// Same slug on github.com is a different repository and keeps its row.
		expect(getCached("other/repo", "pr", 5, true)?.rendered).toBe("pr-other/repo-5");
	});

	it("drops cache for combined `--repo=<owner/repo>` form", () => {
		seedIssue(11, "fourth/repo");
		invalidateGithubCacheForBashCommand("gh issue close 11 --repo=fourth/repo");
		expect(getCached("fourth/repo", "issue", 11, true)).toBeNull();
	});

	it("leaves the cache alone for read-only `gh issue view`", () => {
		seedIssue(5);
		invalidateGithubCacheForBashCommand("gh issue view 5");
		expect(getCached(REPO, "issue", 5, true)?.rendered).toBe(`issue-${REPO}-5`);
	});

	it("invalidates the relevant issue when the command is chained after another", () => {
		seedIssue(1);
		invalidateGithubCacheForBashCommand("git add -A && gh issue close 1");
		expect(getCached(REPO, "issue", 1, true)).toBeNull();
	});

	it("handles quoted issue URL", () => {
		seedIssue(33, "quoted/repo");
		invalidateGithubCacheForBashCommand("gh issue close 'https://github.com/quoted/repo/issues/33'");
		expect(getCached("quoted/repo", "issue", 33, true)).toBeNull();
	});

	it("invalidates across all repos when only a bare number is supplied", () => {
		seedIssue(50, "a/one");
		seedIssue(50, "b/two");
		invalidateGithubCacheForBashCommand("gh issue close 50");
		expect(getCached("a/one", "issue", 50, true)).toBeNull();
		expect(getCached("b/two", "issue", 50, true)).toBeNull();
	});

	it("invalidates only the matching repo when --repo is supplied", () => {
		seedIssue(60, "a/one");
		seedIssue(60, "b/two");
		invalidateGithubCacheForBashCommand("gh issue close 60 --repo a/one");
		expect(getCached("a/one", "issue", 60, true)).toBeNull();
		expect(getCached("b/two", "issue", 60, true)?.rendered).toBe("issue-b/two-60");
	});

	it("skips value-taking flag arguments so the positional number wins", () => {
		seedPr(14);
		seedPr(3);
		invalidateGithubCacheForBashCommand("gh pr edit --milestone 3 14");
		expect(getCached(REPO, "pr", 14, true)).toBeNull();
		expect(getCached(REPO, "pr", 3, true)?.rendered).toBe(`pr-${REPO}-3`);
	});

	it("skips relationship flag values before the positional issue number", () => {
		seedIssue(23);
		seedIssue(100);
		invalidateGithubCacheForBashCommand("gh issue edit --parent 100 23");
		expect(getCached(REPO, "issue", 23, true)).toBeNull();
		expect(getCached(REPO, "issue", 100, true)?.rendered).toBe(`issue-${REPO}-100`);
	});

	it("drops cache for every positional issue number", () => {
		seedIssue(23);
		seedIssue(34);
		invalidateGithubCacheForBashCommand("gh issue edit 23 34 --add-label bug");
		expect(getCached(REPO, "issue", 23, true)).toBeNull();
		expect(getCached(REPO, "issue", 34, true)).toBeNull();
	});

	it("skips the values of --attach and gh issue develop --name", () => {
		seedIssue(23);
		seedIssue(2024);
		invalidateGithubCacheForBashCommand("gh issue comment --attach 2024 23");
		expect(getCached(REPO, "issue", 23, true)).toBeNull();
		expect(getCached(REPO, "issue", 2024, true)?.rendered).toBe(`issue-${REPO}-2024`);
		clearAll();
		seedIssue(23);
		seedIssue(7);
		invalidateGithubCacheForBashCommand("gh issue develop --name 7 23");
		expect(getCached(REPO, "issue", 23, true)).toBeNull();
		expect(getCached(REPO, "issue", 7, true)?.rendered).toBe(`issue-${REPO}-7`);
	});

	it("falls back to repo-wide invalidation for current-branch `gh pr merge`", () => {
		seedPr(7);
		invalidateGithubCacheForBashCommand("gh pr merge --squash --delete-branch");
		expect(getCached(REPO, "pr", 7, true)).toBeNull();
	});

	it("scopes the no-positional fallback to --repo when provided", () => {
		seedPr(7, "a/one");
		seedPr(8, "b/two");
		invalidateGithubCacheForBashCommand("gh pr close --repo a/one");
		expect(getCached("a/one", "pr", 7, true)).toBeNull();
		expect(getCached("b/two", "pr", 8, true)?.rendered).toBe("pr-b/two-8");
	});
});

describe("GitLab bash invalidation", () => {
	const GL_PROJECT = "gitlab.example.com/acme/api";

	function seedMr(iid: number, project = GL_PROJECT): void {
		putCached({
			repo: project,
			kind: "mr",
			number: iid,
			includeComments: true,
			payload: { state: "opened", mr: { iid } },
			rendered: `mr-${project}-${iid}`,
			fetchedAt: 1_000,
		});
		putCached({
			repo: project,
			kind: "mr-diff",
			number: iid,
			includeComments: false,
			payload: { unified: "", files: [] },
			rendered: `mr-diff-${project}-${iid}`,
			fetchedAt: 1_000,
		});
	}

	it("drops mr/mr-diff rows for glab mr update, note, and merge commands", () => {
		seedMr(7);
		invalidateGithubCacheForBashCommand("glab mr update 7 --ready");
		expect(getCached(GL_PROJECT, "mr", 7, true)).toBeNull();

		seedMr(8);
		invalidateGithubCacheForBashCommand(
			"glab mr note -m 'LGTM' https://gitlab.example.com/acme/api/-/merge_requests/8",
		);
		expect(getCached(GL_PROJECT, "mr", 8, true)).toBeNull();

		seedMr(9);
		invalidateGithubCacheForBashCommand("glab mr merge 9 -R https://gitlab.example.com/acme/api");
		expect(getCached(GL_PROJECT, "mr", 9, true)).toBeNull();
	});

	it("drops mr/mr-diff rows after git push to a GitLab remote", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gl-push-inv-"));
		try {
			Bun.spawnSync(["git", "init", dir], { stdout: "pipe", stderr: "pipe" });
			Bun.spawnSync(["git", "remote", "add", "origin", "https://gitlab.example.com/acme/api.git"], {
				cwd: dir,
				stdout: "pipe",
				stderr: "pipe",
			});
			seedMr(14);
			await invalidateGithubCacheForBashResult("git push origin HEAD", dir, { exitCode: 0 });
			expect(getCached(GL_PROJECT, "mr", 14, true)).toBeNull();
			expect(getCached(GL_PROJECT, "mr-diff", 14, false)).toBeNull();
		} finally {
			await removeWithRetries(dir);
		}
	});
});
