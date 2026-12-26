/**
 * Issue #22750: on a long-lived branch (`dev`, the head of many release PRs)
 * the `pr` segment pointed at the latest PR even after it was merged, so it
 * looked like PR work was pending.
 *
 * Contract: with `git.openPrOnly`, a merged or closed PR is not shown; an open
 * one still is, and turning the setting on hides a cached merged PR without a
 * new `gh` lookup.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgGitOpenPrOnly } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, gitRepo, mockRepos, paint, refHead, useInMemorySettings } from "./helpers/ucodingagen13";

const root = "/repo/open-pr-only";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	cfgGitOpenPrOnly.set(settings, false);
	vi.restoreAllMocks();
});

/** `gh pr view` answering PR #7 in `state`. */
function prReply(state: "OPEN" | "MERGED" | "CLOSED") {
	return {
		exitCode: 0,
		stdout: JSON.stringify({ number: 7, url: "https://example.test/x/7", state }),
		stderr: "",
	};
}

/** A checkout on `dev` (default branch `main`) whose PR lookup answers `state`. */
function mockDevCheckout(state: "OPEN" | "MERGED" | "CLOSED") {
	const repo = gitRepo(root, () => refHead("dev"), undefined, { defaultBranch: async () => "main" });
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
	return vi.spyOn(github, "run").mockResolvedValue(prReply(state));
}

describe("status line PR segment with git.openPrOnly", () => {
	it.each([
		{ state: "MERGED", openOnly: false, shown: true },
		{ state: "MERGED", openOnly: true, shown: false },
		{ state: "CLOSED", openOnly: true, shown: false },
		{ state: "OPEN", openOnly: true, shown: true },
	] as const)("a $state PR with openPrOnly=$openOnly is shown: $shown", async ({ state, openOnly, shown }) => {
		cfgGitOpenPrOnly.set(settings, openOnly);
		mockDevCheckout(state);
		const content = await paint(statusLine(statusSession(), bar(["git", "pr"])));
		expect(content).toContain("dev");
		expect(content.includes("#7")).toBe(shown);
	});

	it("updates the status line and terminal title when the setting toggles without a new lookup", async () => {
		const run = mockDevCheckout("MERGED");
		const line = statusLine(statusSession(), bar(["git", "pr"]));
		const title = vi.fn();
		line.onPullRequest = title;
		expect(await paint(line)).toContain("#7");
		expect(title).toHaveBeenLastCalledWith({ number: 7, url: "https://example.test/x/7" });
		cfgGitOpenPrOnly.set(settings, true);
		const content = await paint(line);
		expect(content).toContain("dev");
		expect(content).not.toContain("#7");
		expect(title).toHaveBeenLastCalledWith(undefined);
		cfgGitOpenPrOnly.set(settings, false);
		expect(await paint(line)).toContain("#7");
		expect(title).toHaveBeenLastCalledWith({ number: 7, url: "https://example.test/x/7" });
		expect(run).toHaveBeenCalledTimes(1);
	});
});
