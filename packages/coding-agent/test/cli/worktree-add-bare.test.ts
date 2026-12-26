import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { addWorktree } from "@oh-my-pi/pi-coding-agent/cli/worktree-cli";
import { $ } from "bun";

let root: string;
let source: string;

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-bare-"));
	source = path.join(root, "source");
	await $`git init -q ${source}`.quiet();
	await $`git -C ${source} -c user.name=Probe -c user.email=probe@example.invalid -c commit.gpgsign=false commit --allow-empty -qm probe`.quiet();
});

afterEach(async () => {
	process.exitCode = 0;
	await fs.rm(root, { recursive: true, force: true });
});

// A bare repository has no work tree to clone, so `omp worktree add` (where the bash tool routes
// `git worktree add`) hands it to git; a bare repository nested in a checkout must not resolve to
// that checkout.
it.each(["bare.git", path.join("source", "mirrors", "bare.git")])(
	"adds a worktree from the bare repository at %s",
	async bare => {
		const bareDir = path.join(root, bare);
		await $`git clone -q --bare ${source} ${bareDir}`.quiet();
		const worktree = path.join(root, "wt");

		await addWorktree({ cwd: bareDir, path: worktree, commit: "HEAD", detach: true, quiet: true });

		expect(process.exitCode ?? 0).toBe(0);
		const head = (await $`git -C ${worktree} rev-parse HEAD`.quiet().text()).trim();
		expect(head).toBe((await $`git -C ${source} rev-parse HEAD`.quiet().text()).trim());
		expect((await $`git -C ${bareDir} worktree list`.quiet().text()).includes(worktree.replaceAll("\\", "/"))).toBe(
			true,
		);
	},
);
