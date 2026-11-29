/**
 * Regression: after `!git checkout` from a branch with a PR to one without,
 * the `pr` segment kept the previous branch's PR. The default branch and a
 * detached HEAD skip the lookup and returned the stale value forever, and a
 * fresh lookup for another branch showed the old PR until `gh` answered.
 *
 * Contract: a cached PR is only rendered for the branch it was resolved on.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import type { VcsHeadState } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, gitRepo, mockRepos, PR_7, paint, refHead, useInMemorySettings } from "./helpers/ucodingagen13";

const root = "/repo/pr-branch-switch";
const NO_PR = { exitCode: 1, stdout: "", stderr: "no pull requests found" };
/** The status line's least time between two git/jj reads (`VCS_READ_INTERVAL_MS`). */
const READ_INTERVAL_MS = 5_000;

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** A line on `feature/x` showing its PR #7; `checkout` moves HEAD as `!git checkout` would. */
async function startOnPrBranch() {
	vi.useFakeTimers();
	let head = refHead("feature/x");
	const repo = gitRepo(root, () => head, undefined, { defaultBranch: async () => "main" });
	vi.spyOn(vcs, "gitInfo").mockReturnValue({
		commonDir: `${root}/.git`,
		gitDir: `${root}/.git`,
		gitEntryPath: `${root}/.git`,
		headPath: `${root}/.git/HEAD`,
		repoRoot: root,
		isReftable: false,
	});
	vi.spyOn(vcs, "git").mockReturnValue(repo.asGit());
	mockRepos(repo);
	const run = vi.spyOn(github, "run").mockResolvedValue(NO_PR).mockResolvedValueOnce(PR_7);
	const line = statusLine(statusSession(), bar(["git", "pr"]));
	expect(await paint(line)).toContain("#7");
	/** The command's end re-reads the branch once the read interval allows. */
	const checkout = (next: VcsHeadState) => {
		head = next;
		line.refreshVcs();
		vi.advanceTimersByTime(READ_INTERVAL_MS);
	};
	return { checkout, run, line };
}

describe("status line PR segment across branch switches", () => {
	it.each<{ name: string; head: VcsHeadState; shows: string }>([
		{ name: "checking out the default branch", head: refHead("main"), shows: "main" },
		{ name: "detaching HEAD", head: { kind: "detached" }, shows: "detached" },
	])("drops the PR after $name", async ({ head, shows }) => {
		const { checkout, line } = await startOnPrBranch();
		checkout(head);
		const content = await paint(line);
		expect(content).toContain(shows);
		expect(content).not.toContain("#7");
	});

	it("does not show the previous branch's PR while the new branch's lookup is pending", async () => {
		const { checkout, run, line } = await startOnPrBranch();
		const pending = Promise.withResolvers<typeof NO_PR>();
		run.mockReturnValueOnce(pending.promise);
		checkout(refHead("feature/y"));
		// Branch and PR come from one snapshot: never the new branch beside the old PR.
		const during = lineText(line);
		expect(during.includes("feature/y") && during.includes("#7")).toBe(false);
		pending.resolve(NO_PR);
		const content = await paint(line);
		expect(content).toContain("feature/y");
		expect(content).not.toContain("#7");
	});

	it("keeps the PR visible while the same branch refreshes", async () => {
		const { run, line } = await startOnPrBranch();
		const pending = Promise.withResolvers<typeof PR_7>();
		run.mockReturnValueOnce(pending.promise);
		line.refresh();
		expect(lineText(line)).toContain("#7");
		pending.resolve(PR_7);
		await flushStatus();
	});
});
