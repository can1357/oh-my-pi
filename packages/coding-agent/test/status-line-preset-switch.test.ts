/**
 * The status line's startup clock and preset-switch checkout refresh: the
 * constructor arms the wall clock for the saved preset (an idle startup never
 * calls previewSettings/reloadSettings), and a checkout snapshot read without
 * `pr` is re-read when a preset switch newly shows the `pr` segment.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import { statusLineHost } from "@oh-my-pi/pi-coding-agent/modes/status-line-host";
import type { VcsGitRepo, VcsRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterAll(() => {
	resetSettingsForTest();
});

afterEach(() => {
	disposeStatusLines();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** A deterministic git checkout on `feature/preset-facts`, default branch `main`. */
function mockCheckout() {
	const git = {
		headSync: () => ({ kind: "ref", branch: "feature/preset-facts" }),
		linkedWorktree: () => null,
		defaultBranch: async () => "main",
	};
	const repository = {
		asGit: () => git,
		statusSummary: async () => ({ staged: 0, unstaged: 0, untracked: 0 }),
	};
	spyOn(vcs, "repoForDisplay").mockReturnValue(repository as unknown as VcsRepo);
	spyOn(vcs, "repo").mockReturnValue(repository as unknown as VcsRepo);
	spyOn(vcs, "git").mockReturnValue(git as unknown as VcsGitRepo);
}

describe("status line startup clock and preset-switch checkout", () => {
	it.each([
		["nerd", 2_000],
		["minimal", 0],
	] as const)("ticks the wall clock from startup only when the saved %s preset shows time", (preset, advanced) => {
		vi.useFakeTimers({ now: 1_000_000_000_000 });
		spyOn(statusLineHost, "getSettings").mockReturnValue({ preset });
		const line = new SessionStatusLine(statusSession());
		try {
			const first = line.facts().now;
			vi.advanceTimersByTime(2_000);
			expect(line.facts().now - first).toBe(advanced);
		} finally {
			line.dispose();
		}
	});

	it.each([
		["minimal", 1],
		["full", 0],
	] as const)("reads the pull request again only when a switch from %s newly shows pr", async (from, extraReads) => {
		mockCheckout();
		const lookup = spyOn(statusLineHost, "lookupPullRequest").mockResolvedValue({
			exitCode: 0,
			stdout: '{"number":7,"url":"https://example.test/x/7"}',
		});
		const line = statusLine(statusSession(), { preset: from });
		lineText(line);
		await flushStatus();
		await flushStatus();
		const reads = lookup.mock.calls.length;
		line.previewSettings({ preset: "nerd" });
		lineText(line);
		await flushStatus();
		await flushStatus();
		expect(lookup.mock.calls.length - reads).toBe(extraReads);
		expect(lineText(line)).toContain("#7");
	});
});
