import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BashEnvPolicy } from "@oh-my-pi/pi-coding-agent/exec/env-policy";
import { getOrCreateSnapshot } from "@oh-my-pi/pi-coding-agent/utils/shell-snapshot";
import { procmgr } from "@oh-my-pi/pi-utils";
import fnEnvHelper from "../src/utils/shell-snapshot-fn-env.sh" with { type: "text" };

// macOS ships bash at `/bin/bash`, not `/usr/bin/bash`; resolve a real bash as
// `bash-executor.test.ts` does. Likewise `echo` (the stand-in for the mise binary a
// captured function invokes): macOS has no `/usr/bin/echo`.
const REAL_BASH = Bun.env.SHELL?.includes("bash") ? Bun.env.SHELL : "/bin/bash";
const REAL_ECHO = Bun.which("echo") ?? "/bin/echo";
// A bare `bash` on Windows usually resolves to the WSL launcher, which runs without the
// spawn env; use the Git Bash the product itself resolves.
const HELPER_BASH = process.platform === "win32" ? procmgr.resolveWindowsShell() : "bash";

/** Mirrors the per-uid snapshot dir name computed in `getOrCreateSnapshot`. */
function snapshotDirIn(tmpRoot: string): string {
	const uid = process.getuid?.();
	return path.join(tmpRoot, uid === undefined ? "omp-shell-snapshots" : `omp-shell-snapshots-${uid}`);
}

// `__omp_emit_referenced_exports` (shell-snapshot-fn-env.sh) re-exports env vars that
// snapshotted functions reference. mise's `mise()` function expands `$__MISE_EXE`; the
// snapshot used to drop that var, so replay ran `command "" "$@"` (issue #3470).
describe("shell-snapshot fn-env helper", () => {
	/** Feed function definitions to the helper under `env` and return what it printed. */
	async function emitExports(funcs: string[], env: Record<string, string>): Promise<string> {
		const child = Bun.spawn([HELPER_BASH, "-c", `${fnEnvHelper}\n__omp_emit_referenced_exports`], {
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env },
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		child.stdin.write(`${funcs.join("\n")}\n`);
		await child.stdin.end();
		const out = await new Response(child.stdout).text();
		expect(await child.exited).toBe(0);
		return out;
	}

	it("emits export lines for env vars referenced by captured functions, skips unset and shell-internal names", async () => {
		const out = await emitExports(
			[
				`mise () { command "$__MISE_EXE" "$@"; }`,
				// oxlint-disable-next-line no-template-curly-in-string -- literal shell parameter expansion `${FOO_TEST_DIR}`
				'my_fn () { echo "$FOO_TEST_DIR ${FOO_TEST_DIR}"; }',
				`uses_path () { echo "$PATH"; }`,
				`uses_locale () { echo "$LC_ALL"; }`,
				`secret () { : "$NEVER_SET_TEST_VAR"; }`,
			],
			{ __MISE_EXE: "/opt/echo", FOO_TEST_DIR: "/opt/dir", LC_ALL: "C" },
		);
		expect(out).toContain("export __MISE_EXE='/opt/echo'");
		expect(out).toContain("export FOO_TEST_DIR='/opt/dir'");
		expect(out).not.toMatch(/^export (PATH|LC_ALL)=/m);
		expect(out).not.toContain("NEVER_SET_TEST_VAR");
	});

	it("never emits export lines for likely-secret env var names", async () => {
		const secrets: Record<string, string> = {
			GITHUB_TOKEN: "ghp_REDACTED",
			OPENAI_API_KEY: "sk-REDACTED",
			AWS_SECRET_ACCESS_KEY: "REDACTED",
			DB_PASSWORD: "hunter2",
			LDAP_PASSWD: "hunter2",
			VAULT_PRIVATE_KEY: "-----BEGIN-----",
			REDIS_SESSION_KEY: "abc",
			AZURE_CREDENTIAL: "xyz",
		};
		const names = Object.keys(secrets);
		const out = await emitExports(
			[
				...names.map((name, index) => `fn${index} () { echo "$${name}"; }`),
				// Control: a non-secret-shaped var is still emitted.
				`mise () { command "$__MISE_EXE" "$@"; }`,
			],
			{ ...secrets, __MISE_EXE: "/opt/echo" },
		);
		for (const leak of [...names, "ghp_REDACTED", "sk-REDACTED", "hunter2", "-----BEGIN-----"]) {
			expect(out).not.toContain(leak);
		}
		expect(out).toContain("export __MISE_EXE='/opt/echo'");
	});

	it("single-quote-escapes values containing apostrophes and preserves newlines", async () => {
		const out = await emitExports([`shout () { echo "$TRICKY_VAL $NL_VAL"; }`], {
			TRICKY_VAL: "it's 'tricky'",
			NL_VAL: "line1\nline2",
		});
		expect(out).toContain(`export TRICKY_VAL='it'\\''s '\\''tricky'\\'''`);
		expect(out).toContain(`export NL_VAL='line1\nline2'`);

		// The emitted lines round-trip through eval.
		const round = Bun.spawn(
			[HELPER_BASH, "-c", `eval "$1"; printf '%s\\n' "$TRICKY_VAL"; printf '%s\\n' "$NL_VAL"`, "_", out],
			{ stdout: "pipe", stderr: "ignore" },
		);
		expect(await new Response(round.stdout).text()).toBe("it's 'tricky'\nline1\nline2\n");
	});
});

describe("getOrCreateSnapshot", () => {
	// Snapshotting is POSIX-only (null on win32), and the assertions pin POSIX modes / per-uid dirs.
	const posixBash = process.platform === "win32" || !existsSync(REAL_BASH);
	let testRoot: string;
	let originalTmpDir: string | undefined;

	beforeEach(async () => {
		testRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-snap-"));
		originalTmpDir = process.env.TMPDIR;
		process.env.TMPDIR = testRoot;
	});

	afterEach(async () => {
		await fs.chmod(testRoot, 0o700).catch(() => {});
		if (originalTmpDir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = originalTmpDir;
		await fs.rm(testRoot, { recursive: true, force: true });
	});

	const env = () => ({ ...process.env, HOME: testRoot });

	/**
	 * Bash symlinked under the per-test root: a unique path misses the process-wide snapshot
	 * cache (keyed on the shell path), and `HOME` points at `rc` written as its `.bashrc`.
	 */
	async function snapshotOf(rc: string[]): Promise<string> {
		await fs.writeFile(path.join(testRoot, ".bashrc"), `${rc.join("\n")}\n`);
		const shellLink = path.join(testRoot, "bash-omp");
		await fs.symlink(REAL_BASH, shellLink);
		const snapshotPath = await getOrCreateSnapshot(shellLink, env());
		if (!snapshotPath) throw new Error("Expected a snapshot");
		return snapshotPath;
	}

	/** Source the snapshot in a fresh bash, then run `script` (args follow the snapshot as $2…). */
	async function replay(snapshotPath: string, script: string, ...args: string[]) {
		const child = Bun.spawn(
			[REAL_BASH, "--noprofile", "--norc", "-c", `source "$1"; ${script}`, "_", snapshotPath, ...args],
			{
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { stdout, stderr, exitCode };
	}

	/** A shell script standing in for bash. */
	async function fakeShell(body: string): Promise<string> {
		const shell = path.join(testRoot, "fake-shell.sh");
		await fs.writeFile(shell, `#!/bin/sh\n${body}\n`);
		await fs.chmod(shell, 0o755);
		return shell;
	}

	it.skipIf(posixBash)("re-exports env vars referenced by snapshotted functions (issue #3470)", async () => {
		const snapshotPath = await snapshotOf([
			`export __MISE_EXE=${REAL_ECHO}`,
			`export FOO_TEST_DIR=/opt/foo`,
			`mise () { command "$__MISE_EXE" "$@"; }`,
			`shout () { echo "$FOO_TEST_DIR"; }`,
		]);
		const content = await fs.readFile(snapshotPath, "utf8");
		expect(content).toContain(`export __MISE_EXE='${REAL_ECHO}'`);
		expect(content).toContain(`export FOO_TEST_DIR='/opt/foo'`);
		// Under `set -u` the mise() function resolves instead of dying on the empty var.
		expect(await replay(snapshotPath, "set -u; mise hello world; shout")).toEqual({
			stdout: "hello world\n/opt/foo\n",
			stderr: "",
			exitCode: 0,
		});

		// The snapshot inlines env values: file and dir stay private, and the dir is uid-scoped so
		// accounts sharing /tmp cannot collide (a fixed name died with EACCES for the second account).
		expect((await fs.stat(snapshotPath)).mode & 0o077).toBe(0);
		expect((await fs.stat(path.dirname(snapshotPath))).mode & 0o077).toBe(0);
		expect(path.dirname(snapshotPath)).toBe(snapshotDirIn(testRoot));
	});

	it.skipIf(posixBash)(
		"keeps private helpers referenced by snapshotted functions (mise/zoxide cd wrappers)",
		async () => {
			// Regression: `cd() { __zsh_like_cd cd "$@"; }` was kept without its helper, so `cd` exited 127.
			const snapshotPath = await snapshotOf([
				// Stand-ins for `mise activate bash` / `zoxide init bash` output.
				`__zsh_like_cd () { builtin "$@"; }`,
				`__zoxide_cd () { builtin cd -- "$@"; }`,
				`cd () { __zsh_like_cd cd "$@"; }`,
				`z () { __zoxide_cd "$@"; }`,
				`greet () { ls -la; }`,
				`_unrelated_private () { :; }`,
				// Shell-valid name with a hyphen: a split `_hyphen`/`helper` scan would drop it.
				`_hyphen-helper () { echo helper-ok; }`,
				`use_hyphen () { _hyphen-helper; }`,
			]);
			const content = await fs.readFile(snapshotPath, "utf8");
			for (const helper of ["__zsh_like_cd ()", "__zoxide_cd ()", "_hyphen-helper ()"])
				expect(content).toContain(helper);
			expect(content).not.toContain(`_unrelated_private ()`);
			expect(content).not.toMatch(/^ls \(\)$/m);

			expect(
				await replay(
					snapshotPath,
					`cd "$2" && pwd && z "$2" >/dev/null 2>&1; echo "z_rc=$?"; use_hyphen`,
					testRoot,
				),
			).toEqual({ stdout: `${testRoot}\nz_rc=0\nhelper-ok\n`, stderr: "", exitCode: 0 });
		},
	);

	it.skipIf(posixBash)("keeps the snapshot file at 0600 even when the rc file resets umask to 022", async () => {
		// JS pre-creates the file at 0600 (`>|`/`>>` keep the inode mode) and the script re-applies
		// `umask 077` after sourcing, so an rc `umask 022` opens no world-read window.
		const snapshotPath = await snapshotOf([
			`umask 022`,
			`export __MISE_EXE=${REAL_ECHO}`,
			`mise () { command "$__MISE_EXE" "$@"; }`,
		]);
		expect((await fs.stat(snapshotPath)).mode & 0o077).toBe(0);
		expect(await fs.readFile(snapshotPath, "utf8")).toContain(`export __MISE_EXE='${REAL_ECHO}'`);
	});

	it.skipIf(posixBash)("drops core-tool aliases so they resolve to real binaries (issue #17067)", async () => {
		// The anchored `^(ls|...)$` regex was embedded inside `^alias (...)=` and never matched.
		const snapshotPath = await snapshotOf([`alias ls='eza --icons'`, `alias lg='lazygit'`]);
		expect((await replay(snapshotPath, "type -t ls; type -t lg")).stdout).toBe("file\nalias\n");
	});

	it.skipIf(posixBash)("does not re-export rc values the active bash.envPolicy excludes", async () => {
		await fs.writeFile(
			path.join(testRoot, ".bashrc"),
			[
				"export DATABASE_URL=postgres://db.internal/prod",
				"export FOO_TEST_DIR=/opt/foo",
				'db () { echo "$DATABASE_URL" "$FOO_TEST_DIR"; }',
				"",
			].join("\n"),
		);
		const shellLink = path.join(testRoot, "bash-omp-policy");
		await fs.symlink(REAL_BASH, shellLink);
		const snapshotText = async (envPolicy?: BashEnvPolicy): Promise<string> => {
			const snapshotPath = await getOrCreateSnapshot(shellLink, env(), { envPolicy });
			if (!snapshotPath) throw new Error("Expected a snapshot");
			return fs.readFile(snapshotPath, "utf8");
		};
		const databaseExport = "export DATABASE_URL='postgres://db.internal/prod'";

		expect(await snapshotText()).toContain(databaseExport);

		const excluded = await snapshotText({ exclude: ["DATABASE_URL"] });
		expect(excluded).not.toContain("export DATABASE_URL=");
		expect(excluded).toContain("export FOO_TEST_DIR='/opt/foo'");
		expect(excluded).toContain("db ()");

		// Globs match case-insensitively and exclude wins over include, matching filterShellEnv.
		expect(await snapshotText({ exclude: ["database_?rl"] })).not.toContain("export DATABASE_URL=");
		expect(await snapshotText({ exclude: ["database_*"], include: ["DATABASE_URL"] })).not.toContain(
			"export DATABASE_URL=",
		);
	});

	it.each([
		{ label: "exits with a non-zero code", shell: () => fakeShell("exit 1"), timeoutMs: undefined },
		{ label: "fails to spawn", shell: async () => path.join(testRoot, "does-not-exist-shell"), timeoutMs: undefined },
		// A short injected deadline exercises Bun's real process timeout without the 2 s production budget.
		{ label: "execution times out", shell: () => fakeShell("sleep 1"), timeoutMs: 25 },
	])("cleans up the empty snapshot file when the shell $label", async ({ shell, timeoutMs }) => {
		expect(await getOrCreateSnapshot(await shell(), env(), { timeoutMs })).toBeNull();
		if (existsSync(snapshotDirIn(testRoot))) expect(await fs.readdir(snapshotDirIn(testRoot))).toEqual([]);
	});

	it.skipIf(posixBash)(
		"shares one in-flight creation across concurrent callers (no orphaned snapshot files)",
		async () => {
			const shellLink = path.join(testRoot, "bash-omp-inflight");
			await fs.symlink(REAL_BASH, shellLink);
			const [first, second] = await Promise.all([
				getOrCreateSnapshot(shellLink, env()),
				getOrCreateSnapshot(shellLink, env()),
			]);
			expect(first).not.toBeNull();
			expect(second).toBe(first);
			expect(await fs.readdir(snapshotDirIn(testRoot))).toEqual([path.basename(first!)]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"remembers a failed snapshot instead of respawning the shell on every call",
		async () => {
			const runs = path.join(testRoot, "runs");
			const shell = await fakeShell(`printf x >> '${runs}'\nexit 1`);
			expect(await getOrCreateSnapshot(shell, env())).toBeNull();
			expect(await getOrCreateSnapshot(shell, env())).toBeNull();
			expect(await fs.readFile(runs, "utf8")).toBe("x");
		},
	);

	// root ignores mode bits.
	it.skipIf(posixBash || process.getuid?.() === 0)(
		"returns null instead of throwing when the snapshot dir is unusable",
		async () => {
			// Regression: an unusable snapshot dir (in the field, owned by another account) threw EACCES
			// out of `getOrCreateSnapshot` and killed every bash call; an unwritable parent pins the guard.
			const shellLink = path.join(testRoot, "bash-omp-eacces");
			await fs.symlink(REAL_BASH, shellLink);
			await fs.chmod(testRoot, 0o500);
			expect(await getOrCreateSnapshot(shellLink, env())).toBeNull();
			expect(existsSync(snapshotDirIn(testRoot))).toBe(false);
		},
	);
});
