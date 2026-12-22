/**
 * Ending interactive mode, by `stop()` or by a signal's session teardown, ends the `git status`
 * reads it started in the background. Git runs in its own session, so a read still running then
 * would otherwise keep going after the session closed, until the runner's five-minute deadline.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { getProjectDir, postmortem, setProjectDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import { waitFor } from "./fixtures/daemon-harness";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

/**
 * Make `dir` a repository whose `git status` blocks until git is killed: its excludes file is a
 * FIFO nothing writes, which git opens before it walks the worktree. The FIFO sits in `.git`,
 * where the mode's own workspace scans never open it.
 */
async function heldRepo(dir: string): Promise<string> {
	const excludes = path.join(dir, ".git", "held-excludes");
	await $`git init -q ${dir}`.quiet();
	await $`git -C ${dir} config core.excludesFile ${excludes}`.quiet();
	const made = Bun.spawnSync(["mkfifo", excludes]);
	if (made.exitCode !== 0) throw new Error(`mkfifo failed: ${made.stderr.toString()}`);
	return fs.realpathSync(dir);
}

/** Live `git` processes whose working directory is `dir`. */
function gitProcessesIn(dir: string): number[] {
	const pids: number[] = [];
	for (const entry of fs.readdirSync("/proc")) {
		const pid = Number(entry);
		if (!Number.isInteger(pid)) continue;
		try {
			if (fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim() !== "git") continue;
			if (fs.readlinkSync(`/proc/${pid}/cwd`) === dir) pids.push(pid);
		} catch {
			// Exited after the listing, or not readable by this user.
		}
	}
	return pids;
}

/** The git processes still in `dir` after `graceMs` of real time: they are OS processes, so no fake clock ends them. */
async function gitProcessesLeftIn(dir: string, graceMs: number): Promise<number[]> {
	const deadline = Date.now() + graceMs;
	let left = gitProcessesIn(dir);
	while (left.length > 0 && Date.now() < deadline) {
		await Bun.sleep(25);
		left = gitProcessesIn(dir);
	}
	return left;
}

describe.skipIf(process.platform !== "linux")("stopping interactive mode", () => {
	let harness: ModeHarness | undefined;
	let repo: string | undefined;
	let launchDir: string | undefined;

	afterEach(async () => {
		if (repo) for (const pid of gitProcessesIn(repo)) process.kill(pid, "SIGKILL");
		if (launchDir) setProjectDir(launchDir);
		await harness?.dispose();
		harness = undefined;
		repo = undefined;
		launchDir = undefined;
	});

	it("kills the git status the mention warm-up is still running", async () => {
		harness = await createModeHarness({
			setup: async ({ dir }) => {
				repo = await heldRepo(dir);
			},
		});
		const held = repo!;
		await harness.mode.init({ suppressWelcomeIntro: true });
		await waitFor(() => gitProcessesIn(held).length > 0, "the mention warm-up's git status", 10_000);

		harness.mode.stop();

		expect(await gitProcessesLeftIn(held, 3_000)).toEqual([]);
	}, 30_000);

	it("kills the git status the status line is still running", async () => {
		harness = await createModeHarness({
			setup: async ({ dir }) => {
				// The status line reads the project directory; the session's own directory is no
				// repository, so the mention warm-up starts no git here.
				const project = path.join(dir, "project");
				fs.mkdirSync(project);
				repo = await heldRepo(project);
				launchDir = getProjectDir();
				setProjectDir(repo);
			},
		});
		const held = repo!;
		await harness.mode.init({ suppressWelcomeIntro: true });
		await waitFor(() => gitProcessesIn(held).length > 0, "the status line's git status", 10_000);

		harness.mode.stop();

		expect(await gitProcessesLeftIn(held, 3_000)).toEqual([]);
	}, 30_000);

	it("kills the git status the mention warm-up is still running when a signal tears the session down", async () => {
		let teardown: ((reason: postmortem.Reason) => void | Promise<void>) | undefined;
		harness = await createModeHarness({
			setup: async ({ dir }) => {
				repo = await heldRepo(dir);
			},
		});
		vi.spyOn(postmortem, "register").mockImplementation((id, callback) => {
			if (id === "session-teardown") teardown = callback;
			return () => {};
		});
		const held = repo!;
		await harness.mode.init({ suppressWelcomeIntro: true });
		await waitFor(() => gitProcessesIn(held).length > 0, "the mention warm-up's git status", 10_000);

		await teardown!(postmortem.Reason.SIGTERM);

		expect(await gitProcessesLeftIn(held, 3_000)).toEqual([]);
	}, 30_000);

	it("kills the git status an `@git:` draft started before the warm-up", async () => {
		harness = await createModeHarness({
			setup: async ({ dir }) => {
				repo = await heldRepo(dir);
			},
		});
		// Only the draft's query reads git here: the warm-up would join the same refresh.
		vi.spyOn(harness.mode.composer, "warmAutocomplete").mockImplementation(() => {});
		harness.mode.composer.setText("@git:");
		const held = repo!;
		await harness.mode.init({ suppressWelcomeIntro: true });
		await waitFor(() => gitProcessesIn(held).length > 0, "the `@git:` query's git status", 10_000);

		harness.mode.stop();

		expect(await gitProcessesLeftIn(held, 3_000)).toEqual([]);
	}, 30_000);
});
