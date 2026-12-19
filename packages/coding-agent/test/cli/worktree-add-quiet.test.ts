import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { stripGitRepoLocationEnv } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
const cloneWarning = "warning: worktree clone fell back to plain checkout:";
const trackedContent = "tracked file\n";

describe("worktree add clone warnings", () => {
	let root: string;
	let repo: string;
	let env: Record<string, string>;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-quiet-"));
		repo = path.join(root, "repo");
		const home = path.join(root, "home");
		await fs.mkdir(home);
		env = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (value !== undefined) env[key] = value;
		}
		stripGitRepoLocationEnv(env);
		Object.assign(env, {
			HOME: home,
			USERPROFILE: home,
			PI_CODING_AGENT_DIR: path.join(home, "agent"),
			PI_CONFIG_DIR: ".omp",
			OMP_PROFILE: "",
			PI_PROFILE: "",
			XDG_CONFIG_HOME: path.join(home, "config"),
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
		});
		await $`git init -q --template= ${repo}`.env(env).quiet();
		await $`git -C ${repo} config core.autocrlf false`.env(env).quiet();
		await Bun.write(path.join(repo, "tracked.txt"), trackedContent);
		await $`git -C ${repo} add tracked.txt`.env(env).quiet();
		await $`git -C ${repo} -c user.name=Probe -c user.email=probe@example.invalid -c commit.gpgsign=false commit -qm probe`
			.env(env)
			.quiet();
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	async function add(quiet: boolean) {
		const worktree = path.join(root, "linked");
		const flags = quiet ? ["-q", "--detach"] : ["--detach"];
		const result = await $`${process.execPath} ${cli} worktree add ${flags} ${worktree} HEAD`
			.cwd(repo)
			.env(env)
			.quiet()
			.nothrow();

		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(await Bun.file(path.join(worktree, "tracked.txt")).text()).toBe(trackedContent);
		return result;
	}

	it.each([false, true])("honors quiet mode after a sparse-checkout clone failure (quiet=%p)", async quiet => {
		await $`git -C ${repo} config core.sparseCheckout true`.env(env).quiet();
		const result = await add(quiet);

		if (quiet) {
			expect(result.text()).toBe("");
			expect(result.stderr.toString()).not.toContain(cloneWarning);
		} else {
			expect(result.stderr.toString()).toContain(cloneWarning);
		}
	});

	it.each([false, true])("adds a default worktree without a clone fallback warning (quiet=%p)", async quiet => {
		const result = await add(quiet);

		expect(result.stderr.toString()).not.toContain(cloneWarning);
		if (quiet) expect(result.text()).toBe("");
	});
});
