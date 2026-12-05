/**
 * `link: "remote"` on the path and git segments: the path points at the
 * repository on GitHub and the branch at its GitHub page, falling back to the
 * local directory (path) or no link (git) without a GitHub `origin`.
 */
import { describe, expect, it } from "bun:test";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import { githubBranchUrl, githubWebUrl } from "@oh-my-pi/pi-coding-agent/ui/status/format";
import { effectiveStatusSettings, segmentView } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import { statusFacts } from "./helpers/session-status-line";
import { useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

const REPO = "https://github.com/owner/repo";

function hrefs(id: "path" | "git", facts: ReturnType<typeof statusFacts>, settings: StatusLineSettings): string[] {
	const view = segmentView(id, facts, effectiveStatusSettings(settings));
	return (view?.look.pieces ?? []).flatMap(piece => ("href" in piece && piece.href ? [piece.href] : []));
}

describe("githubWebUrl", () => {
	it("maps scp, ssh, and https GitHub remotes to the repository page", () => {
		for (const remote of [
			"git@github.com:owner/repo.git",
			"git@github.com:owner/repo",
			"ssh://git@github.com/owner/repo.git",
			"https://github.com/owner/repo.git",
			"https://github.com/owner/repo/",
			"https://token@github.com/owner/repo",
		]) {
			expect(githubWebUrl(remote)).toBe(REPO);
		}
	});

	it("keeps dots in repository names that are not the .git suffix", () => {
		expect(githubWebUrl("git@github.com:owner/repo.js.git")).toBe("https://github.com/owner/repo.js");
	});

	it("returns null for other hosts and malformed remotes", () => {
		expect(githubWebUrl("git@gitlab.com:owner/repo.git")).toBeNull();
		expect(githubWebUrl("https://github.com/owner")).toBeNull();
		expect(githubWebUrl("/srv/git/repo.git")).toBeNull();
	});
});

describe("githubBranchUrl", () => {
	it("keeps slashes in branch names and encodes other reserved characters", () => {
		expect(githubBranchUrl(REPO, "feat/status-links")).toBe(`${REPO}/tree/feat/status-links`);
		expect(githubBranchUrl(REPO, "fix#12")).toBe(`${REPO}/tree/fix%2312`);
	});
});

describe("status line remote links", () => {
	const cwd = "/home/user/projects/repo";
	const remote = statusFacts({
		cwd,
		home: "/home/user",
		repoWebUrl: REPO,
		git: { branch: "main", status: null, pr: null },
	});
	const local = statusFacts({ cwd, home: "/home/user", git: { branch: "main", status: null, pr: null } });
	const linked = (path?: "local" | "remote", git?: "none" | "remote"): StatusLineSettings => ({
		preset: "custom",
		segmentOptions: { path: { link: path }, git: { link: git } },
	});

	it("links the path to the local directory by default", () => {
		expect(hrefs("path", remote, linked())).toEqual(["file:///home/user/projects/repo"]);
	});

	it("links the path to the GitHub repository with link: remote", () => {
		expect(hrefs("path", remote, linked("remote"))).toEqual([REPO]);
	});

	it("falls back to the local directory without a GitHub origin", () => {
		expect(hrefs("path", local, linked("remote"))).toEqual(["file:///home/user/projects/repo"]);
	});

	it("leaves the branch unlinked by default and without a GitHub origin", () => {
		expect(hrefs("git", remote, linked())).toEqual([]);
		expect(hrefs("git", local, linked(undefined, "remote"))).toEqual([]);
	});

	it("links the branch to its GitHub page with link: remote", () => {
		expect(hrefs("git", remote, linked(undefined, "remote"))).toEqual([`${REPO}/tree/main`]);
	});

	it("does not link a detached HEAD", () => {
		const detached = statusFacts({ cwd, repoWebUrl: REPO, git: { branch: "detached", status: null, pr: null } });
		expect(hrefs("git", detached, linked(undefined, "remote"))).toEqual([]);
	});
});
