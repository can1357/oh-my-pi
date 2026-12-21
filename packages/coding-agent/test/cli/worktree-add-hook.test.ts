import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { $ } from "bun";

const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
const RECORD_ARGS = 'printf "%s\\n" "$PWD" "$1" "$2" "$3" > .post-checkout-ran';

describe.skipIf(process.platform === "win32")("worktree add checkout hooks", () => {
	let root: string;
	let repo: string;
	let hooks: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-wt-hook-"));
		repo = path.join(root, "repo");
		await $`git init -q ${repo}`.quiet();
		await $`git -C ${repo} -c user.name=Probe -c user.email=probe@example.invalid -c commit.gpgsign=false commit --allow-empty -qm probe`.quiet();
		hooks = path.join(repo, ".git", "hooks");
		await $`git -C ${repo} config core.hooksPath ${hooks}`.quiet();
		await Bun.write(path.join(repo, "local-probe.txt"), "untracked file to exercise clone fallback\n");
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	async function writeHook(script: string, dir = hooks): Promise<void> {
		const file = path.join(dir, "post-checkout");
		await Bun.write(file, `#!/bin/sh\n${script}\n`);
		await fs.chmod(file, 0o755);
	}

	/** Runs `omp worktree add --detach <root>/<name> HEAD`, optionally with a Git 2.34 shim first on PATH. */
	async function add(name: string, { legacyGit = false, env = {} as Record<string, string> } = {}) {
		const worktree = path.join(root, name);
		let PATH = process.env.PATH ?? "";
		if (legacyGit) {
			// Reports 2.34.1 and rejects `git hook` like real Git < 2.36, forwarding everything else.
			const shimDir = path.join(root, "shim");
			const shim = path.join(shimDir, "git");
			await Bun.write(
				shim,
				[
					"#!/bin/sh",
					'if [ "$1" = "hook" ]; then echo "git: hook is not a git command" >&2; exit 1; fi',
					'if [ "$1" = "--version" ]; then echo "git version 2.34.1"; exit 0; fi',
					`exec "${Bun.which("git")}" "$@"`,
					"",
				].join("\n"),
			);
			await fs.chmod(shim, 0o755);
			PATH = `${shimDir}:${PATH}`;
		}
		const result = await $`${process.execPath} ${cli} worktree add --detach ${worktree} HEAD`
			.cwd(repo)
			.env({ ...process.env, PATH, ...env })
			.quiet()
			.nothrow();
		return { worktree, result };
	}

	/** The hook ran in `worktree` with post-checkout's `<old> <new> 1` arguments. */
	async function expectCheckoutHookRan(worktree: string): Promise<void> {
		const head = (await $`git -C ${repo} rev-parse HEAD`.text()).trim();
		const marker = (await Bun.file(path.join(worktree, ".post-checkout-ran")).text()).trim().split("\n");
		expect(marker).toEqual([worktree, "0".repeat(head.length), head, "1"]);
	}

	// Without `git hook run` (git < 2.36), omp runs the hook itself.
	it.each([false, true])("runs post-checkout in the new worktree (legacy git=%p)", async legacyGit => {
		await writeHook(`${RECORD_ARGS}; echo hook-output`);
		const { worktree, result } = await add("linked", { legacyGit });

		expect(result.exitCode).toBe(0);
		await expectCheckoutHookRan(worktree);
		expect(result.stderr.toString()).toContain("hook-output");
	});

	it("preserves a refusing hook's failure status and stderr", async () => {
		await writeHook("echo checkout-refused >&2; exit 17");
		const { result } = await add("refused");

		expect(result.exitCode).toBe(17);
		expect(result.stderr.toString()).toContain("checkout-refused");
	});

	// `git config core.hooksPath` returns the raw token; git itself expands `~` against HOME.
	it("expands a ~-relative core.hooksPath when git predates `git hook run`", async () => {
		const home = path.join(root, "home");
		await writeHook(RECORD_ARGS, path.join(home, ".githooks"));
		await $`git -C ${repo} config core.hooksPath ${"~/.githooks"}`.quiet();

		const { worktree, result } = await add("legacy-tilde", { legacyGit: true, env: { HOME: home } });

		expect(result.exitCode).toBe(0);
		await expectCheckoutHookRan(worktree);
	});

	it("falls back to the common dir hooks/ with git's hook environment when git predates `git hook run`", async () => {
		await $`git -C ${repo} config --unset core.hooksPath`.quiet();
		// Records the environment `git hook run` provides: GIT_EXEC_PATH set and on PATH, GIT_PREFIX empty.
		await writeHook(
			`${RECORD_ARGS}; ` +
				// oxlint-disable-next-line no-template-curly-in-string -- literal shell/JS text under test
				'printf "%s\\n" "${GIT_EXEC_PATH:-unset}" "${GIT_PREFIX-UNSET}" > .post-checkout-env; ' +
				'if [ -n "$GIT_EXEC_PATH" ]; then case ":$PATH:" in *":$GIT_EXEC_PATH:"*) echo prefixed >> .post-checkout-env;; esac; fi',
		);
		const { worktree, result } = await add("legacy-common", { legacyGit: true });

		expect(result.exitCode).toBe(0);
		await expectCheckoutHookRan(worktree);
		const hookEnv = (await Bun.file(path.join(worktree, ".post-checkout-env")).text()).trim().split("\n");
		expect(hookEnv).toEqual([(await $`git --exec-path`.text()).trim(), "", "prefixed"]);
	});
});
