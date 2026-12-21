/** Fixtures shared by the status-line tests: in-memory settings, fake git checkouts, bar settings. */
import { afterAll, beforeAll, vi } from "bun:test";
import type { VcsGitRepo, VcsHeadState, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { resetSettingsForTest, Settings } from "../../src/config/settings";
import type { StatusLineSegmentId } from "../../src/config/status-line-schema";
import type { SessionStatusLine } from "../../src/modes/interactive/status-line";
import type { StatusLineSettings } from "../../src/modes/view-model/status-line/types";
import { flushStatus, lineText } from "./session-status-line";

/** Fresh in-memory settings for the whole file, reset afterwards. */
export function useInMemorySettings(): void {
	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});
	afterAll(() => {
		resetSettingsForTest();
	});
}

/** A custom bar showing exactly these segments. */
export function bar(
	leftSegments: StatusLineSegmentId[],
	rightSegments: StatusLineSegmentId[] = [],
): StatusLineSettings {
	return {
		preset: "custom",
		leftSegments,
		rightSegments,
		separator: "powerline-thin",
		sessionAccent: false,
		transparent: false,
	};
}

export interface GitStatus {
	staged: number;
	unstaged: number;
	untracked: number;
}

export const CLEAN: GitStatus = { staged: 0, unstaged: 0, untracked: 0 };

export const PR_7 = { exitCode: 0, stdout: '{"number":7,"url":"https://example.test/x/7"}', stderr: "" };

export function refHead(branch: string): VcsHeadState {
	return { kind: "ref", branch, refName: `refs/heads/${branch}`, commit: undefined };
}

/** A git checkout at `root` whose HEAD is read from `head` at every read; `git` extends the git handle. */
export function gitRepo(
	root: string,
	head: () => VcsHeadState | null,
	statusSummary: () => Promise<GitStatus | null> = async () => CLEAN,
	git: object = {},
): VcsRepo {
	const handle = { headSync: head, linkedWorktree: () => null, statusSummary, ...git } as unknown as VcsGitRepo;
	return {
		kind: () => "git",
		asGit: () => handle,
		asJj: () => null,
		root: () => root,
		statusSummary,
	} as unknown as VcsRepo;
}

/** Route the operational and display VCS detectors to fixed repositories, or a per-cwd lookup. */
export function mockRepos(operational: VcsRepo | ((cwd: string) => VcsRepo | null), display = operational): void {
	vi.spyOn(vcs, "repo").mockImplementation(typeof operational === "function" ? operational : () => operational);
	vi.spyOn(vcs, "repoForDisplay").mockImplementation(typeof display === "function" ? display : () => display);
}

/** Paint once (a paint starts the due background reads), let them land, and paint again. */
export async function paint(line: SessionStatusLine): Promise<string> {
	lineText(line);
	await flushStatus();
	return lineText(line);
}
