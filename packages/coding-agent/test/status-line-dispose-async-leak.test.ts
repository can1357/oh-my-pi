/**
 * Regression: the status line's background reads (git status, `gh pr view`)
 * outlive `dispose()`. A late result then reached the host after tests reset
 * the global settings (or after the session's status line was replaced),
 * hitting the settings proxy and throwing "Settings not initialized".
 *
 * Contract: after `dispose()`, a background read that resolves later neither
 * reports to the host (`onPullRequest`) nor publishes new facts.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { flushStatus, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, gitRepo, mockRepos, PR_7, refHead, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

afterEach(() => {
	vi.restoreAllMocks();
});

/** A disposed line on `feature/x` whose PR lookup answers `result` only once `release()` runs. */
async function disposeDuringLookup(
	result: { exitCode: number; stdout: string; stderr: string },
	afterDispose = () => {},
) {
	mockRepos(gitRepo("/repo/dispose", () => refHead("feature/x")));
	const ghStarted = Promise.withResolvers<void>();
	const releaseGh = Promise.withResolvers<void>();
	vi.spyOn(github, "run").mockImplementation(async () => {
		ghStarted.resolve();
		await releaseGh.promise;
		return result;
	});
	const line = statusLine(statusSession(), bar(["git", "pr"]));
	const onPullRequest = vi.fn();
	line.onPullRequest = onPullRequest;
	lineText(line);
	await ghStarted.promise;
	const before = line.facts();
	line.dispose();
	afterDispose();
	releaseGh.resolve();
	await flushStatus();
	return { line, before, onPullRequest };
}

describe("status line dispose guards background reads", () => {
	it("drops a PR lookup that resolves after dispose()", async () => {
		const { line, before, onPullRequest } = await disposeDuringLookup(PR_7);
		expect(onPullRequest).not.toHaveBeenCalled();
		expect(line.facts()).toBe(before);
	});

	it("drops a PR lookup that resolves after the file reset the global settings", async () => {
		try {
			const { onPullRequest } = await disposeDuringLookup(
				{ exitCode: 1, stdout: "", stderr: "" },
				resetSettingsForTest,
			);
			expect(onPullRequest).not.toHaveBeenCalled();
		} finally {
			await Settings.init({ inMemory: true });
		}
	});
});
