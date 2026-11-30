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
	it("ticks the wall clock on startup with a saved preset, without a preview or a turn", () => {
		vi.useFakeTimers({ now: 1_000_000_000_000 });
		spyOn(statusLineHost, "getSettings").mockReturnValue({ preset: "nerd" });
		const line = new SessionStatusLine(statusSession());
		try {
			const first = line.facts().now;
			vi.advanceTimersByTime(2_000);
			expect(line.facts().now).toBe(first + 2_000);
		} finally {
			line.dispose();
		}
	});

	it("does not tick the wall clock on startup with a saved preset without time segments", () => {
		vi.useFakeTimers({ now: 1_000_000_000_000 });
		spyOn(statusLineHost, "getSettings").mockReturnValue({ preset: "minimal" });
		const line = new SessionStatusLine(statusSession());
		try {
			const first = line.facts().now;
			vi.advanceTimersByTime(2_000);
			expect(line.facts().now).toBe(first);
		} finally {
			line.dispose();
		}
	});

	it("reads the pull request when a preset switch newly shows pr", async () => {
		mockCheckout();
		const lookup = spyOn(statusLineHost, "lookupPullRequest").mockResolvedValue({
			exitCode: 0,
			stdout: '{"number":7,"url":"https://example.test/x/7"}',
		});
		const line = statusLine(statusSession(), { preset: "minimal" });
		lineText(line);
		await flushStatus();
		expect(line.facts().git?.branch).toBe("feature/preset-facts");
		expect(lookup).not.toHaveBeenCalled();
		line.previewSettings({ preset: "nerd" });
		lineText(line);
		await flushStatus();
		await flushStatus();
		expect(lookup).toHaveBeenCalled();
		expect(lineText(line)).toContain("#7");
	});

	it("does not re-read the checkout when a preset switch keeps pr visible", async () => {
		mockCheckout();
		const lookup = spyOn(statusLineHost, "lookupPullRequest").mockResolvedValue({
			exitCode: 0,
			stdout: '{"number":7,"url":"https://example.test/x/7"}',
		});
		const line = statusLine(statusSession(), { preset: "nerd" });
		lineText(line);
		await flushStatus();
		await flushStatus();
		expect(lineText(line)).toContain("#7");
		const reads = lookup.mock.calls.length;
		line.previewSettings({ preset: "full" });
		lineText(line);
		await flushStatus();
		await flushStatus();
		expect(lookup.mock.calls.length).toBe(reads);
		expect(lineText(line)).toContain("#7");
	});
});
