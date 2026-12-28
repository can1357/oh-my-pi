import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { addWorktree } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { stripGitRepoLocationEnv } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const cloneWarning = "warning: worktree clone fell back to plain checkout:";
const trackedContent = "tracked file\n";

function renderConsoleCalls(calls: readonly unknown[][]): string {
	return calls.map(args => args.map(String).join(" ")).join("\n");
}

describe("worktree add clone warnings", () => {
	let root: string;
	let repo: string;
	let gitEnv: Record<string, string>;
	let settingsSpy: { mockRestore(): void };
	let logSpy: { mock: { calls: unknown[][] }; mockRestore(): void };
	let errorSpy: { mock: { calls: unknown[][] }; mockRestore(): void };

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-quiet-"));
		repo = path.join(root, "repo");
		gitEnv = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (value !== undefined) gitEnv[key] = value;
		}
		stripGitRepoLocationEnv(gitEnv);
		Object.assign(gitEnv, {
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: path.join(root, ".gitconfig"),
		});
		await $`git init -q --template= ${repo}`.env(gitEnv).quiet();
		await $`git -C ${repo} config core.autocrlf false`.env(gitEnv).quiet();
		await Bun.write(path.join(repo, "tracked.txt"), trackedContent);
		await $`git -C ${repo} add tracked.txt`.env(gitEnv).quiet();
		await $`git -C ${repo} -c user.name=Probe -c user.email=probe@example.invalid -c commit.gpgsign=false commit -qm probe`
			.env(gitEnv)
			.quiet();

		settingsSpy = spyOn(Settings, "init").mockResolvedValue(Settings.isolated());
		logSpy = spyOn(console, "log").mockImplementation(() => {});
		errorSpy = spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(async () => {
		settingsSpy.mockRestore();
		logSpy.mockRestore();
		errorSpy.mockRestore();
		process.exitCode = 0;
		await fs.rm(root, { recursive: true, force: true });
	});

	async function add(quiet: boolean): Promise<{ stdout: string; stderr: string }> {
		const worktree = path.join(root, "linked");
		await addWorktree({ cwd: repo, path: worktree, commit: "HEAD", detach: true, quiet });

		expect(process.exitCode ?? 0).toBe(0);
		expect(await Bun.file(path.join(worktree, "tracked.txt")).text()).toBe(trackedContent);
		return {
			stdout: renderConsoleCalls(logSpy.mock.calls),
			stderr: renderConsoleCalls(errorSpy.mock.calls),
		};
	}

	it.each([false, true])("honors quiet mode after a sparse-checkout clone failure (quiet=%p)", async quiet => {
		await $`git -C ${repo} config core.sparseCheckout true`.env(gitEnv).quiet();
		const { stdout, stderr } = await add(quiet);

		if (quiet) {
			expect(stdout).toBe("");
			expect(stderr).not.toContain(cloneWarning);
		} else {
			expect(stderr).toContain(cloneWarning);
		}
	});

	it.each([false, true])("adds a default worktree without a clone fallback warning (quiet=%p)", async quiet => {
		const { stdout, stderr } = await add(quiet);

		expect(stderr).not.toContain(cloneWarning);
		if (quiet) expect(stdout).toBe("");
	});
});
