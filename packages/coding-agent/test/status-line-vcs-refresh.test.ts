/**
 * The status line's git facts come from background reads: a cold paint shows
 * nothing until the read lands, repaints reuse the facts until a run starts, a
 * turn ends or a user command finishes (reads at most one interval apart; a
 * skipped one runs once the run yields), a cwd change drops the old
 * repository's facts, and a read the line's disposal aborts reads nothing more.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import type { VcsGitRepo, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import * as utils from "@oh-my-pi/pi-utils";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import {
	bar,
	type GitStatus,
	gitRepo,
	mockRepos,
	PR_7,
	paint,
	refHead,
	useInMemorySettings,
} from "./helpers/ucodingagen13";

/** The status line's least time between two git/jj reads (`VCS_READ_INTERVAL_MS`). */
const READ_INTERVAL_MS = 5_000;
const gitBar = bar(["git"]);

useInMemorySettings();

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

/** A git line at `cwd` on `branch`; the returned `emit` fires session events. */
function gitLine(cwd: string, branch: string | (() => string), statusSummary?: () => Promise<GitStatus | null>) {
	vi.spyOn(utils, "getProjectDir").mockReturnValue(cwd);
	mockRepos(gitRepo(cwd, () => refHead(typeof branch === "string" ? branch : branch()), statusSummary));
	let listener: (event: { type: string }) => void = () => {};
	const session = statusSession({
		subscribe: (next: typeof listener) => {
			listener = next;
			return () => {};
		},
	});
	const line = statusLine(session, gitBar);
	/** Emit `type`, let it settle, then repaint and let the started read land. */
	const emit = async (type: string) => {
		listener({ type });
		await flushStatus();
		return paint(line);
	};
	return { line, emit };
}

function statuses(...results: GitStatus[]) {
	const fn = vi.fn<() => Promise<GitStatus | null>>();
	for (const result of results) fn.mockResolvedValueOnce(result);
	return fn;
}

describe("status line VCS refresh", () => {
	it("shows git facts once the cold paint's background read lands", async () => {
		const status = Promise.withResolvers<GitStatus | null>();
		const { line } = gitLine("/repo/cold", "cold-branch", () => status.promise);
		expect(lineText(line)).not.toContain("cold-branch");
		status.resolve({ staged: 2, unstaged: 0, untracked: 0 });
		await flushStatus();
		const text = lineText(line);
		expect(text).toContain("cold-branch");
		expect(text).toContain("+2");
	});

	it("reads nothing while the terminal shows the checkout itself", async () => {
		const statusSummary = statuses({ staged: 1, unstaged: 0, untracked: 0 });
		const { line } = gitLine("/repo/homed", "homed-branch", statusSummary);
		line.setCheckoutHomed(true);
		expect(await paint(line)).not.toContain("homed-branch");
		expect(statusSummary).not.toHaveBeenCalled();
		// Turning it off reads the checkout here again.
		line.setCheckoutHomed(false);
		expect(await paint(line)).toContain("homed-branch");
		expect(statusSummary).toHaveBeenCalledTimes(1);
	});

	it("re-reads working-tree counts when a run starts and when a turn ends, not on repaints", async () => {
		vi.useFakeTimers();
		const statusSummary = statuses(
			{ staged: 1, unstaged: 0, untracked: 0 },
			{ staged: 0, unstaged: 7, untracked: 0 },
			{ staged: 0, unstaged: 0, untracked: 3 },
		);
		const { line, emit } = gitLine("/repo/turns", "main", statusSummary);
		expect(await paint(line)).toContain("+1");

		// Repaints and other session events reuse the facts.
		line.refresh();
		await emit("message_end");
		expect(statusSummary).toHaveBeenCalledTimes(1);

		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await emit("turn_end")).toContain("*7");
		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await emit("agent_start")).toContain("?3");
		expect(statusSummary).toHaveBeenCalledTimes(3);
	});

	it("reads at most once per interval and runs a skipped read once the run yields", async () => {
		vi.useFakeTimers();
		const statusSummary = statuses(
			{ staged: 1, unstaged: 0, untracked: 0 },
			{ staged: 0, unstaged: 4, untracked: 0 },
		);
		const { line, emit } = gitLine("/repo/busy", "main", statusSummary);
		await paint(line);

		// A turn ending right after the last read does not read again.
		await emit("turn_end");
		expect(statusSummary).toHaveBeenCalledTimes(1);

		// The run yields: the skipped read runs once the interval is up.
		await emit("agent_end");
		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await paint(line)).toContain("*4");
		expect(statusSummary).toHaveBeenCalledTimes(2);
	});

	it("re-reads git facts after a user command", async () => {
		vi.useFakeTimers();
		let branch = "before";
		const { line } = gitLine("/repo/head", () => branch);
		expect(await paint(line)).toContain("before");
		branch = "after";
		line.refreshVcs();
		// Right after the last read: the command's read waits out the interval.
		vi.advanceTimersByTime(READ_INTERVAL_MS);
		expect(await paint(line)).toContain("after");
	});

	it("drops the old repository's facts when the cwd moves", async () => {
		let cwd = "/repo/a";
		vi.spyOn(utils, "getProjectDir").mockImplementation(() => cwd);
		const repos: Record<string, VcsRepo> = {
			"/repo/a": gitRepo("/repo/a", () => refHead("branch-a")),
			"/repo/b": gitRepo("/repo/b", () => refHead("branch-b")),
		};
		mockRepos(dir => repos[dir] ?? null);
		const line = statusLine(statusSession(), gitBar);
		expect(await paint(line)).toContain("branch-a");

		cwd = "/repo/b";
		line.invalidateVcs();
		expect(lineText(line)).not.toContain("branch-a");
		await flushStatus();
		expect(lineText(line)).toContain("branch-b");

		// A cwd without a repository shows no git facts.
		cwd = "/no/repo";
		line.invalidateVcs();
		expect(await paint(line)).not.toContain("branch-");
	});

	it("reads nothing more once disposing the line aborted its git status read", async () => {
		vi.spyOn(utils, "getProjectDir").mockReturnValue("/repo/disposed");
		// Like the native read, this one ends when its signal aborts.
		const statusSummary = vi.fn((signal?: AbortSignal) => {
			const { promise, reject } = Promise.withResolvers<GitStatus | null>();
			signal?.addEventListener("abort", () => reject(new Error("Canceled")), { once: true });
			return promise;
		});
		const defaultBranch = vi.fn(async () => "main");
		mockRepos(gitRepo("/repo/disposed", () => refHead("feature"), statusSummary, { defaultBranch }));
		const discover = vi
			.spyOn(vcs, "git")
			.mockReturnValue({ defaultBranch, headSync: () => refHead("feature") } as unknown as VcsGitRepo);
		const lookup = vi.spyOn(statusLineHost, "lookupPullRequest").mockResolvedValue(PR_7);
		const line = statusLine(statusSession(), bar(["git", "pr"]));
		lineText(line);
		await flushStatus();
		expect(statusSummary).toHaveBeenCalledTimes(1);
		const discoveredBefore = discover.mock.calls.length;

		line.dispose();
		await flushStatus();
		await flushStatus();

		expect({
			statusReads: statusSummary.mock.calls.length,
			gitHandles: discover.mock.calls.length - discoveredBefore,
			defaultBranchReads: defaultBranch.mock.calls.length,
			prLookups: lookup.mock.calls.length,
		}).toEqual({ statusReads: 1, gitHandles: 0, defaultBranchReads: 0, prLookups: 0 });
	});
});
