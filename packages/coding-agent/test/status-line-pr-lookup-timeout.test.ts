/**
 * Regression (#4234): the status line's PR lookup called `gh pr view`
 * through Bun's raw `$` with no signal or non-interactive env. A stalled `gh`
 * (keychain prompt, network hang, auth deadlock) wedged the child forever and
 * the PR segment never refreshed again.
 *
 * Contract: the lookup MUST go through `github.run(cwd, args, signal)` with an
 * `AbortSignal`, and a failed lookup must not freeze the segment: the branch is
 * looked up again once its lookup expires.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { disposeStatusLines, lineText, statusLine, statusSession } from "./helpers/session-status-line";
import { bar, gitRepo, mockRepos, paint, refHead, useInMemorySettings } from "./helpers/ucodingagen13";

useInMemorySettings();

beforeEach(() => {
	mockRepos(gitRepo("/fake", () => refHead("feature/x")));
	// No repository to read a default branch from: it stays `main`.
	vi.spyOn(vcs, "git").mockReturnValue(null);
});

afterEach(() => {
	disposeStatusLines();
	setSystemTime();
	vi.restoreAllMocks();
});

describe("status line PR lookup timeout guard", () => {
	it("routes gh pr view through github.run with a bounded abort signal", async () => {
		const ghCalled = Promise.withResolvers<{ args: readonly string[]; signal: AbortSignal | undefined }>();
		const ghUnblock = Promise.withResolvers<void>();
		vi.spyOn(github, "run").mockImplementation(async (_cwd, args, signal) => {
			ghCalled.resolve({ args, signal });
			await ghUnblock.promise;
			return { exitCode: 1, stdout: "", stderr: "" };
		});
		// Painting the bar starts the PR lookup.
		lineText(statusLine(statusSession(), bar(["pr"])));
		const call = await ghCalled.promise;
		ghUnblock.resolve();
		expect(call.args).toEqual(["pr", "view", "--json", "number,url,state"]);
		// A raw `$` would drop the signal entirely; the bounded one has not fired yet.
		expect(call.signal).toBeInstanceOf(AbortSignal);
		expect(call.signal?.aborted).toBe(false);
	});

	it("looks the branch up again after a rejected lookup expires", async () => {
		const start = Date.now();
		setSystemTime(start);
		const run = vi.spyOn(github, "run").mockRejectedValue(new Error("simulated timeout"));
		const line = statusLine(statusSession(), bar(["pr"]));
		await paint(line);
		expect(run).toHaveBeenCalledTimes(1);

		run.mockResolvedValue({
			exitCode: 0,
			stdout: '{"number":42,"url":"https://github.com/x/y/pull/42"}',
			stderr: "",
		});
		setSystemTime(start + 61_000);
		line.refreshVcs();
		expect(await paint(line)).toContain("#42");
		expect(run).toHaveBeenCalledTimes(2);
	});
});
