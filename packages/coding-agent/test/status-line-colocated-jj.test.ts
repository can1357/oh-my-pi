/**
 * #11071: a colocated jj-git checkout resolved to Git in `detect()`, so the
 * status line showed the git HEAD ("detached" in practice) instead of the
 * active jj bookmark/change id.
 *
 * Presentation now follows a second detector, `vcs.repoForDisplay()`, whose
 * only policy difference is preferring jj on equal-root ties; automation
 * keeps `vcs.repo()`. The branch label comes from the display repository,
 * while PR lookup keeps resolving the operational git
 * branch — a jj bookmark/change id must never become a GitHub head.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import type { StatusLineSegmentId } from "@oh-my-pi/pi-coding-agent/config/status-line-schema";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import type { VcsGitRepo, VcsHeadState, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, CLEAN, gitRepo, mockRepos, PR_7, paint, refHead, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
});

const root = "/repo/colocated";

/** Paint a line showing `segments` over an operational git checkout on `gitHead` and a display repo. */
function paintCheckout(gitHead: VcsHeadState, display: VcsRepo | undefined, segments: StatusLineSegmentId[] = ["git"]) {
	const operational = gitRepo(root, () => gitHead);
	vi.spyOn(vcs, "gitInfo").mockReturnValue({
		commonDir: `${root}/.git`,
		gitDir: `${root}/.git`,
		gitEntryPath: `${root}/.git`,
		headPath: `${root}/.git/HEAD`,
		repoRoot: root,
		isReftable: false,
	});
	vi.spyOn(vcs, "git").mockReturnValue(
		segments.includes("pr")
			? ({ defaultBranch: async () => "main", linkedWorktree: () => null } as unknown as VcsGitRepo)
			: null,
	);
	mockRepos(operational, display ?? gitRepo(root, () => gitHead));
	return paint(statusLine(statusSession(), bar(segments)));
}

function jj(label: string): VcsRepo {
	return {
		kind: () => "jj",
		asGit: () => null,
		asJj: () => ({}),
		root: () => root,
		label: async () => label,
		statusSummary: async () => CLEAN,
	} as unknown as VcsRepo;
}

describe("status line display detector", () => {
	it("shows the jj bookmark when colocated", async () => {
		expect(await paintCheckout(refHead("main"), jj("my-bookmark"))).toContain("my-bookmark");
	});

	it("keeps the git branch for a nested git checkout and detached for plain git", async () => {
		expect(await paintCheckout(refHead("git-branch-name"), undefined)).toContain("git-branch-name");
		expect(await paintCheckout({ kind: "detached" }, undefined)).toContain("detached");
	});

	it("does not send the jj bookmark to PR lookup when the git branch is default", async () => {
		const run = vi.spyOn(github, "run").mockResolvedValue({ exitCode: 0, stdout: "{}", stderr: "" });
		expect(await paintCheckout(refHead("main"), jj("feature-x"), ["git", "pr"])).toContain("feature-x");
		expect(run).not.toHaveBeenCalled();
	});

	it("still looks up PRs by the operational git branch when it is not default", async () => {
		const run = vi.spyOn(github, "run").mockResolvedValue(PR_7);
		const painted = await paintCheckout(refHead("git-branch-name"), jj("feature-x"), ["git", "pr"]);
		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0]?.[1]).toEqual(["pr", "view", "--json", "number,url,state"]);
		expect(painted).toContain("feature-x");
		expect(painted).toContain("#7");
	});

	it("sanitizes control characters from the jj label", async () => {
		const painted = await paintCheckout(refHead("main"), jj("evil-\x1b[2J-bookmark"));
		expect(painted).toContain("evil-");
		expect(painted).toContain("bookmark");
		expect(painted).not.toContain("[2J");
	});
});
