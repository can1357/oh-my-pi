/**
 * `link: "remote"` on the path and git segments: the path points at the
 * repository on GitHub and the branch at its GitHub page, falling back to the
 * local directory (path) or no link (git) without a GitHub `origin`.
 *
 * The live model reads `origin` only while a segment asks for it, links the
 * branch from Git's structured HEAD (never a jj display label), and re-reads a
 * remote once its cached answer expires.
 */
import { afterEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { signal } from "@oh-my-pi/pi-tui";
import { printRows } from "../src/ui/print-rows";
import { StatusLine } from "../src/ui/status/status-line";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import type { StatusFacts } from "@oh-my-pi/pi-coding-agent/ui/status/facts";
import { githubBranchUrl, githubWebUrl } from "@oh-my-pi/pi-coding-agent/ui/status/format";
import { effectiveStatusSettings, segmentView } from "@oh-my-pi/pi-coding-agent/ui/status/segments";
import type { VcsHeadState, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, flushStatus, statusFacts, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, CLEAN, gitRepo, mockRepos, refHead, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
	setSystemTime();
});

const REPO = "https://github.com/owner/repo";

function hrefs(id: "path" | "git", facts: StatusFacts, settings: StatusLineSettings): string[] {
	const view = segmentView(id, facts, effectiveStatusSettings(settings));
	return (view?.look.pieces ?? []).flatMap(piece => ("href" in piece && piece.href ? [piece.href] : []));
}

/** The painted bar with OSC 8 links enabled, escapes kept. */
function linkedRows(settings: StatusLineSettings, facts: StatusFacts): string {
	return printRows(
		() =>
			StatusLine({
				settings: () => settings,
				facts: () => facts,
				placement: signal({ bar: "full", gap: false, autocomplete: false }),
			}),
		160,
		{ hyperlinks: true },
	).join("\n");
}

function nativeHrefs(id: "path" | "git", facts: StatusFacts, settings: StatusLineSettings): string[] {
	const view = segmentView(id, facts, effectiveStatusSettings(settings));
	return [...new Set((view?.spans ?? []).flatMap(span => (span.href ? [span.href] : [])))];
}

describe("githubWebUrl", () => {
	it("maps scp, ssh, and https GitHub remotes to the repository page", () => {
		for (const remote of [
			"git@github.com:owner/repo.git",
			"git@github.com:owner/repo",
			"ssh://git@github.com/owner/repo.git",
			"ssh://git@github.com:22/owner/repo.git",
			"https://github.com/owner/repo.git",
			"https://github.com:443/owner/repo.git",
			"https://github.com/owner/repo/",
			"https://token@github.com/owner/repo",
		]) {
			expect(githubWebUrl(remote)).toBe(REPO);
		}
	});

	it("keeps dots in repository names that are not the .git suffix", () => {
		expect(githubWebUrl("git@github.com:owner/repo.js.git")).toBe("https://github.com/owner/repo.js");
	});

	it("returns null for other hosts, local paths, and malformed remotes", () => {
		expect(githubWebUrl("git@gitlab.com:owner/repo.git")).toBeNull();
		expect(githubWebUrl("https://github.com.evil.test/owner/repo")).toBeNull();
		expect(githubWebUrl("https://github.com/owner")).toBeNull();
		expect(githubWebUrl("https://github.com/owner/repo/tree/main")).toBeNull();
		expect(githubWebUrl("/srv/git/repo.git")).toBeNull();
		// A relative local path that merely starts with the host name is not a GitHub remote.
		expect(githubWebUrl("github.com/owner/repo.git")).toBeNull();
		expect(githubWebUrl("./github.com:owner/repo")).toBeNull();
	});

	it("rejects names carrying terminal control bytes or characters GitHub does not allow", () => {
		expect(githubWebUrl("git@github.com:owner/repo\x07evil.git")).toBeNull();
		expect(githubWebUrl("git@github.com:owner/repo\x1b]8;;x\x1b\\.git")).toBeNull();
		expect(githubWebUrl("https://github.com/own%1Ber/repo")).toBeNull();
		expect(githubWebUrl("git@github.com:-owner/repo")).toBeNull();
		expect(githubWebUrl("git@github.com:owner/..")).toBeNull();
	});
});

describe("githubBranchUrl", () => {
	it("keeps slashes in branch names and encodes other reserved characters", () => {
		expect(githubBranchUrl(REPO, "feat/status-links")).toBe(`${REPO}/tree/feat/status-links`);
		expect(githubBranchUrl(REPO, "fix#12")).toBe(`${REPO}/tree/fix%2312`);
	});
});

describe("status line remote link segments", () => {
	const cwd = "/home/user/projects/repo";
	const git = { branch: "main", status: null, pr: null };
	const remote = statusFacts({ cwd, home: "/home/user", repoWebUrl: REPO, repoBranchUrl: `${REPO}/tree/main`, git });
	const local = statusFacts({ cwd, home: "/home/user", git });
	const linked = (path?: "local" | "remote", gitLink?: "none" | "remote"): StatusLineSettings => ({
		preset: "custom",
		segmentOptions: { path: { link: path }, git: { link: gitLink } },
	});

	it("links the path to the local directory by default", () => {
		expect(hrefs("path", remote, linked())).toEqual(["file:///home/user/projects/repo"]);
		expect(nativeHrefs("path", remote, linked())).toEqual([]);
	});

	it("links the path to the GitHub repository with link: remote, on the ANSI and native paths", () => {
		expect(hrefs("path", remote, linked("remote"))).toEqual([REPO]);
		expect(nativeHrefs("path", remote, linked("remote"))).toEqual([REPO]);
	});

	it("falls back to the local directory without a GitHub origin", () => {
		expect(hrefs("path", local, linked("remote"))).toEqual(["file:///home/user/projects/repo"]);
		expect(nativeHrefs("path", local, linked("remote"))).toEqual([]);
	});

	it("leaves the branch unlinked by default and without a branch page", () => {
		expect(hrefs("git", remote, linked())).toEqual([]);
		expect(hrefs("git", local, linked(undefined, "remote"))).toEqual([]);
	});

	it("links the branch to its GitHub page with link: remote, on the ANSI and native paths", () => {
		expect(hrefs("git", remote, linked(undefined, "remote"))).toEqual([`${REPO}/tree/main`]);
		expect(nativeHrefs("git", remote, linked(undefined, "remote"))).toEqual([`${REPO}/tree/main`]);
	});

	it("paints the link as an ST-terminated OSC 8 hyperlink", () => {
		const rows = linkedRows({ ...bar(["path"]), segmentOptions: { path: { link: "remote" } } }, remote);
		expect(rows).toContain(`\x1b]8;;${REPO}\x1b\\`);
		expect(rows).not.toContain("\x07");
	});
});

describe("status line remote links in the live model", () => {
	const root = "/repo/remote-links";
	const linkedBar = (link: "local" | "remote" = "remote"): StatusLineSettings => ({
		...bar(["path", "git"]),
		segmentOptions: { path: { link }, git: { link: link === "remote" ? "remote" : "none" } },
	});

	/** A git checkout on `head` whose `origin` is read from `origin()` at every read. */
	function checkout(head: () => VcsHeadState | null, origin: () => Promise<string | null>, display?: VcsRepo) {
		const remoteUrl = vi.fn(async (name: string) => (name === "origin" ? origin() : null));
		const repo = gitRepo(root, head, async () => CLEAN, { remoteUrl });
		vi.spyOn(vcs, "gitInfo").mockReturnValue({
			commonDir: `${root}/.git`,
			gitDir: `${root}/.git`,
			gitEntryPath: `${root}/.git`,
			headPath: `${root}/.git/HEAD`,
			repoRoot: root,
			isReftable: false,
		});
		vi.spyOn(vcs, "git").mockReturnValue(null);
		mockRepos(repo, display ?? repo);
		return remoteUrl;
	}

	async function settle(line: ReturnType<typeof statusLine>): Promise<StatusFacts> {
		line.facts();
		await flushStatus();
		return line.facts();
	}

	it("does not read origin unless a visible segment asks for remote links", async () => {
		const remoteUrl = checkout(
			() => refHead("main"),
			async () => "git@github.com:owner/repo.git",
		);
		const facts = await settle(statusLine(statusSession(), linkedBar("local")));
		expect(remoteUrl).not.toHaveBeenCalled();
		expect(facts.repoWebUrl).toBeUndefined();
	});

	it("reads origin once the setting is enabled after the first paint", async () => {
		const remoteUrl = checkout(
			() => refHead("main"),
			async () => "git@github.com:owner/repo.git",
		);
		const line = statusLine(statusSession(), linkedBar("local"));
		expect((await settle(line)).repoWebUrl).toBeUndefined();
		line.previewSettings(linkedBar("remote"));
		const facts = await settle(line);
		expect(remoteUrl).toHaveBeenCalled();
		expect(facts.repoWebUrl).toBe(REPO);
		expect(facts.repoBranchUrl).toBe(`${REPO}/tree/main`);
	});

	it("links a Git branch literally named detached", async () => {
		checkout(
			() => refHead("detached"),
			async () => "git@github.com:owner/repo.git",
		);
		const facts = await settle(statusLine(statusSession(), linkedBar()));
		expect(facts.repoBranchUrl).toBe(`${REPO}/tree/detached`);
	});

	it("does not link a jj label over a detached Git HEAD", async () => {
		const jj = {
			kind: () => "jj",
			asGit: () => null,
			asJj: () => ({}),
			root: () => root,
			label: async () => "my-bookmark",
			statusSummary: async () => CLEAN,
		} as unknown as VcsRepo;
		checkout(
			() => ({ kind: "detached" }),
			async () => "git@github.com:owner/repo.git",
			jj,
		);
		const facts = await settle(statusLine(statusSession(), linkedBar()));
		expect(facts.git?.branch).toBe("my-bookmark");
		expect(facts.repoWebUrl).toBe(REPO);
		expect(facts.repoBranchUrl).toBeUndefined();
	});

	it("follows an origin change in the same checkout once the cached link expires", async () => {
		setSystemTime(1_000_000);
		let origin = "git@github.com:owner/repo.git";
		const remoteUrl = checkout(
			() => refHead("main"),
			async () => origin,
		);
		const line = statusLine(statusSession(), linkedBar());
		expect((await settle(line)).repoWebUrl).toBe(REPO);
		origin = "git@github.com:other/fork.git";
		setSystemTime(1_000_000 + 61_000);
		line.refreshVcs();
		expect((await settle(line)).repoWebUrl).toBe("https://github.com/other/fork");
		expect(remoteUrl).toHaveBeenCalledTimes(2);
	});

	it("does not cache a failed origin read as a missing remote", async () => {
		setSystemTime(1_000_000);
		let fail = true;
		const remoteUrl = checkout(
			() => refHead("main"),
			async () => {
				if (fail) throw new Error("config locked");
				return "git@github.com:owner/repo.git";
			},
		);
		const line = statusLine(statusSession(), linkedBar());
		expect((await settle(line)).repoWebUrl).toBeUndefined();
		fail = false;
		// Past the VCS read interval, so the refresh reads at once instead of owing a read.
		setSystemTime(1_000_000 + 6_000);
		line.refreshVcs();
		expect((await settle(line)).repoWebUrl).toBe(REPO);
		expect(remoteUrl).toHaveBeenCalledTimes(2);
	});
});
