import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const src = path.join(import.meta.dir, "..", "src");
const modules = {
	settings: JSON.stringify(path.join(src, "config", "settings.ts")),
	registry: JSON.stringify(path.join(src, "config", "registry.ts")),
	executor: JSON.stringify(path.join(src, "exec", "bash-executor.ts")),
};

// The names exist only in the environment the omp process is launched with (its exec environ): the native shell
// and the PTY copy that environment themselves.
const LAUNCH_ENV = {
	OPENAI_API_KEY: "fake-default-denied",
	OMP_DENY_PROBE_EXTRA: "fake-extra",
	OMP_DENY_PROBE_KEPT: "kept",
};
// `.` reads the probe in the shell itself; `sh -c 'sh …'` reads it in a grandchild of that shell.
const COMMAND = ". ./probe.sh; sh -c 'sh ./probe.sh'";
/** Shell, then grandchild, when only the default list applies. */
const DEFAULT_DENIED = ["unset|fake-extra|kept", "unset|fake-extra|kept"];

/** One `<OPENAI_API_KEY>|<OMP_DENY_PROBE_EXTRA>|<OMP_DENY_PROBE_KEPT>` reading per probe line of `output`. */
function readings(output: string): string[] {
	return output.match(/[\w-]+\|[\w-]+\|[\w-]+/g) ?? [];
}

const run = (options = "{}") =>
	`(await executeBash(${JSON.stringify(COMMAND)}, { cwd: process.cwd(), timeout: 10_000, ...${options} })).output`;

describe.skipIf(process.platform === "win32")("bash.deniedEnvVars", () => {
	const tempDirs: string[] = [];

	afterAll(() => {
		for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	/**
	 * Runs `body` in a fresh omp process launched with {@link LAUNCH_ENV} (the launch environment is process-wide
	 * state) and returns the `out` object it fills. The settings are in memory and read by string id, so a checkout
	 * without the setting still reaches every reading.
	 */
	async function launch(body: string[]): Promise<Record<string, string>> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-denied-env-"));
		tempDirs.push(dir);
		fs.writeFileSync(
			path.join(dir, "probe.sh"),
			`printf '%s|%s|%s\\n' "\${OPENAI_API_KEY-unset}" "\${OMP_DENY_PROBE_EXTRA-unset}" "\${OMP_DENY_PROBE_KEPT-unset}"\n`,
		);
		// A zsh stand-in, so the `!` PTY path runs without zsh installed: it runs its `-c` script with /bin/sh.
		fs.writeFileSync(
			path.join(dir, "zsh"),
			'#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n\tif [ "$1" = "-c" ]; then shift; exec /bin/sh -c "$1"; fi\n\tshift\ndone\nexit 64\n',
		);
		fs.chmodSync(path.join(dir, "zsh"), 0o755);
		const script = [
			`import { Settings } from ${modules.settings};`,
			`import { lookup } from ${modules.registry};`,
			`import { executeBash } from ${modules.executor};`,
			"const settings = await Settings.init({ inMemory: true, cwd: process.cwd() });",
			"const out = {};",
			...body,
			"await Bun.write(Bun.stdout, JSON.stringify(out));",
			"process.exit(0);",
		].join("\n");
		// A built environment: HOME and SHELL keep rc files and the bash snapshot out of the probe.
		const env: Record<string, string> = {
			...LAUNCH_ENV,
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: dir,
			SHELL: "/bin/sh",
		};
		if (process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
		const proc = Bun.spawn([process.execPath, "--no-install", "--eval", script], {
			cwd: dir,
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(exitCode, stderr).toBe(0);
		return JSON.parse(stdout);
	}

	describe("with the default list", () => {
		let out: Record<string, string>;
		beforeAll(async () => {
			out = await launch([
				`out.tool = ${run()};`,
				'lookup("shellPath").set(settings, process.cwd() + "/zsh");',
				`out.user = ${run("{ useUserShell: true, pty: { cols: 80, rows: 24, onChunk: () => {} } }")};`,
			]);
		}, 30_000);

		it("withholds a default denied name from the bash tool shell and its grandchild", () => {
			expect(readings(out.tool)).toEqual(DEFAULT_DENIED);
		});

		it("withholds a default denied name from the `!` command's PTY shell and its grandchild", () => {
			expect(readings(out.user)).toEqual(DEFAULT_DENIED);
		});
	});

	describe("after the setting changes", () => {
		let out: Record<string, string>;
		beforeAll(async () => {
			out = await launch([
				// Gone from `process.env` only, so the env handed to the shell is the same under both lists and only
				// the list itself tells the two shell sessions apart.
				"delete process.env.OPENAI_API_KEY;",
				"delete process.env.OMP_DENY_PROBE_EXTRA;",
				`out.before = ${run('{ sessionKey: "denied" }')};`,
				'lookup("bash.deniedEnvVars")?.set(settings, ["OMP_DENY_PROBE_EXTRA"]);',
				`out.after = ${run('{ sessionKey: "denied" }')};`,
			]);
		}, 30_000);

		it("runs the next command on the same session key in a shell without the newly listed name", () => {
			expect(readings(out.before)).toEqual(DEFAULT_DENIED);
			expect(readings(out.after)).toEqual(["fake-default-denied|unset|kept", "fake-default-denied|unset|kept"]);
		});
	});
});
