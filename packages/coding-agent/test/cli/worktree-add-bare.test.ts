import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const cli = path.resolve(import.meta.dir, "../../src/cli.ts");

describe.skipIf(process.platform === "win32")("worktree add from a bare repository", () => {
	let root: string;
	let bare: string;
	let head: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-bare-"));
		bare = path.join(root, "repo.git");
		const seed = path.join(root, "seed");
		await $`git init -q --bare ${bare}`.quiet();
		await $`git init -q ${seed}`.quiet();
		await Bun.write(path.join(seed, "tracked.txt"), "tracked\n");
		await $`git -C ${seed} add tracked.txt`.quiet();
		await $`git -C ${seed} -c user.name=Probe -c user.email=probe@example.invalid -c commit.gpgsign=false commit -qm probe`.quiet();
		await $`git -C ${seed} push -q ${bare} HEAD:refs/heads/main`.quiet();
		head = (await $`git -C ${bare} rev-parse main`.text()).trim();
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	// The bash tool rewrites `git -C <dir> worktree add --detach <path> <ref>` into exactly this form.
	it("adds a detached worktree through -C", async () => {
		const worktree = path.join(root, "detached");
		const result = await $`${process.execPath} ${cli} worktree add -C ${bare} --detach -q -- ${worktree} main`
			.cwd(root)
			.quiet()
			.nothrow();

		expect(result.exitCode).toBe(0);
		expect((await $`git -C ${worktree} rev-parse HEAD`.text()).trim()).toBe(head);
		expect(await Bun.file(path.join(worktree, "tracked.txt")).text()).toBe("tracked\n");
	});

	it("creates the branch in the bare repository for a path relative to it", async () => {
		const result = await $`${process.execPath} ${cli} worktree add -q -b feature ../feature main`
			.cwd(bare)
			.quiet()
			.nothrow();

		expect(result.exitCode).toBe(0);
		expect((await $`git -C ${path.join(root, "feature")} branch --show-current`.text()).trim()).toBe("feature");
		expect((await $`git -C ${bare} rev-parse feature`.text()).trim()).toBe(head);
	});
});
