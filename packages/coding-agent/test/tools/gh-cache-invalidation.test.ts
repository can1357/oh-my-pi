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
type Kind = "issue" | "pr" | "mr" | "mr-diff";
/** A cache row: `[kind, number, repo]`. */
type Row = [Kind, number, string?];

function seed([kind, number, repo = REPO]: Row): void {
	putCached({
		repo,
		kind,
		number,
		includeComments: kind !== "mr-diff",
		payload: { number },
		rendered: `${kind}-${repo}-${number}`,
		fetchedAt: 1_000,
	});
}

const cached = ([kind, number, repo = REPO]: Row) => getCached(repo, kind, number, kind !== "mr-diff");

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
	if (originalEnv === undefined) delete process.env.OMP_GITHUB_CACHE_DB;
	else process.env.OMP_GITHUB_CACHE_DB = originalEnv;
});

const GL_PROJECT = "gitlab.example.com/acme/api";
const mr = (iid: number): Row[] => [
	["mr", iid, GL_PROJECT],
	["mr-diff", iid, GL_PROJECT],
];

describe("invalidateGithubCacheForBashCommand", () => {
	it.each<{ name: string; command: string; drop: Row[]; keep?: Row[] }>([
		{
			name: "`gh pr merge <num>` with extra flags",
			command: "gh pr merge 7 --squash --delete-branch",
			drop: [["pr", 7]],
		},
		{
			name: "the bare row for a mixed-case github.com URL",
			command: "gh pr close https://GitHub.com/other/repo/pull/6",
			drop: [["pr", 6, "other/repo"]],
		},
		{
			// Same slug on github.com is a different repository and keeps its row.
			name: "the host-qualified row for an enterprise PR URL",
			command: "gh pr close https://ghe.example.com/other/repo/pull/5",
			drop: [["pr", 5, "ghe.example.com/other/repo"]],
			keep: [["pr", 5, "other/repo"]],
		},
		{
			name: "combined `--repo=<owner/repo>` form",
			command: "gh issue close 11 --repo=fourth/repo",
			drop: [["issue", 11, "fourth/repo"]],
		},
		{ name: "nothing for read-only `gh issue view`", command: "gh issue view 5", drop: [], keep: [["issue", 5]] },
		{ name: "a command chained after another", command: "git add -A && gh issue close 1", drop: [["issue", 1]] },
		{
			name: "a quoted issue URL",
			command: "gh issue close 'https://github.com/quoted/repo/issues/33'",
			drop: [["issue", 33, "quoted/repo"]],
		},
		{
			name: "every repo when only a bare number is supplied",
			command: "gh issue close 50",
			drop: [
				["issue", 50, "a/one"],
				["issue", 50, "b/two"],
			],
		},
		{
			name: "only the matching repo when --repo is supplied",
			command: "gh issue close 60 --repo a/one",
			drop: [["issue", 60, "a/one"]],
			keep: [["issue", 60, "b/two"]],
		},
		{
			name: "only the selected issue with -R before the subject",
			command: "gh -R owner/example issue close 12",
			drop: [["issue", 12]],
			keep: [
				["issue", 12, "other/repo"],
				["issue", 13],
			],
		},
		{
			name: "only the selected issue with --repo= before the subcommand",
			command: "gh issue --repo=owner/example close 12",
			drop: [["issue", 12]],
			keep: [["issue", 12, "other/repo"]],
		},
		{
			name: "only the selected issue with -R after the number",
			command: "gh issue close 12 -R owner/example",
			drop: [["issue", 12]],
			keep: [["issue", 12, "other/repo"]],
		},
		{
			name: "the PR in the quoted repository, not the milestone",
			command: "gh --repo 'owner/example' pr edit --milestone 3 12",
			drop: [["pr", 12]],
			keep: [
				["pr", 3],
				["pr", 12, "other/repo"],
			],
		},
		{
			name: "only the selected issue with an attached -R value",
			command: "gh -Rowner/example issue close 12",
			drop: [["issue", 12]],
			keep: [["issue", 12, "other/repo"]],
		},
		{
			name: "the selected issue with a short equals flag before the subcommand",
			command: "gh issue -R=owner/example close 12",
			drop: [["issue", 12]],
			keep: [["issue", 12, "other/repo"]],
		},
		{
			name: "the URL's repository instead of the inherited repository",
			command: "gh issue -R owner/example close 'https://github.com/other/repo/issues/12'",
			drop: [["issue", 12, "other/repo"]],
			keep: [["issue", 12]],
		},
		{
			name: "nothing for a read with an inherited repository",
			command: "gh -R owner/example issue view 12",
			drop: [],
			keep: [["issue", 12]],
		},
		{
			name: "the positional number, skipping value-taking flag arguments",
			command: "gh pr edit --milestone 3 14",
			drop: [["pr", 14]],
			keep: [["pr", 3]],
		},
		{
			name: "the positional issue, skipping relationship flag values",
			command: "gh issue edit --parent 100 23",
			drop: [["issue", 23]],
			keep: [["issue", 100]],
		},
		{
			name: "every positional issue number",
			command: "gh issue edit 23 34 --add-label bug",
			drop: [
				["issue", 23],
				["issue", 34],
			],
		},
		{
			name: "the repo for current-branch `gh pr merge`",
			command: "gh pr merge --squash --delete-branch",
			drop: [["pr", 7]],
		},
		{
			name: "only the --repo for the no-positional fallback",
			command: "gh pr close --repo a/one",
			drop: [["pr", 7, "a/one"]],
			keep: [["pr", 8, "b/two"]],
		},
		{ name: "mr/mr-diff rows for glab mr update", command: "glab mr update 7 --ready", drop: mr(7) },
		{
			name: "mr/mr-diff rows for glab mr note by URL",
			command: "glab mr note -m 'LGTM' https://gitlab.example.com/acme/api/-/merge_requests/8",
			drop: mr(8),
		},
		{
			name: "mr/mr-diff rows for glab mr merge -R",
			command: "glab mr merge 9 -R https://gitlab.example.com/acme/api",
			drop: mr(9),
		},
	])("drops $name", ({ command, drop, keep = [] }) => {
		for (const row of [...drop, ...keep]) seed(row);
		invalidateGithubCacheForBashCommand(command);
		for (const row of drop) expect(cached(row)).toBeNull();
		for (const row of keep) expect(cached(row)?.rendered).toBe(`${row[0]}-${row[2] ?? REPO}-${row[1]}`);
	});
});

describe("GitLab bash invalidation", () => {
	it("drops mr/mr-diff rows after git push to a GitLab remote", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gl-push-inv-"));
		try {
			Bun.spawnSync(["git", "init", dir], { stdout: "pipe", stderr: "pipe" });
			Bun.spawnSync(["git", "remote", "add", "origin", "https://gitlab.example.com/acme/api.git"], {
				cwd: dir,
				stdout: "pipe",
				stderr: "pipe",
			});
			for (const row of mr(14)) seed(row);
			await invalidateGithubCacheForBashResult("git push origin HEAD", dir, { exitCode: 0 });
			for (const row of mr(14)) expect(cached(row)).toBeNull();
		} finally {
			await removeWithRetries(dir);
		}
	});
});
