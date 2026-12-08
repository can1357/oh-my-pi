import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const src = path.join(import.meta.dir, "..", "src");
const modules = {
	settings: JSON.stringify(path.join(src, "config", "settings.ts")),
	executor: JSON.stringify(path.join(src, "exec", "bash-executor.ts")),
	execSettings: JSON.stringify(path.join(src, "exec", "settings.ts")),
};

// The names exist only in the environment the omp process is launched with (its exec environ), never in
// `process.env` writes: the native shell and the PTY copy that environment themselves.
const LAUNCH_ENV = {
	OPENAI_API_KEY: "fake-default-denied",
	OMP_DENY_PROBE_EXTRA: "fake-extra",
	OMP_DENY_PROBE_KEPT: "kept",
};
// `.` reads the probe in the shell itself; `sh -c 'sh …'` reads it in a grandchild of that shell.
const COMMAND = ". ./probe.sh; sh -c 'sh ./probe.sh'";

/** One `<OPENAI_API_KEY>|<OMP_DENY_PROBE_EXTRA>|<OMP_DENY_PROBE_KEPT>` reading per probe line of `output`. */
function readings(output: string): string[] {
	return output.match(/[\w-]+\|[\w-]+\|[\w-]+/g) ?? [];
}

describe.skipIf(process.platform === "win32")("bash.deniedEnvVars", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	// A fresh omp process per case: the launch environment is process-wide state.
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
			`import { executeBash } from ${modules.executor};`,
			...body,
			"await Bun.write(Bun.stdout, JSON.stringify(out));",
			"process.exit(0);",
		].join("\n");
		const proc = Bun.spawn([process.execPath, "--no-install", "--eval", script], {
			cwd: dir,
			// HOME and SHELL keep rc files and the bash snapshot out of the probe.
			env: { ...process.env, ...LAUNCH_ENV, HOME: dir, SHELL: "/bin/sh", PI_NO_PTY: undefined },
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

	const run = (options = "{}") =>
		`await executeBash(${JSON.stringify(COMMAND)}, { cwd: process.cwd(), timeout: 10_000, ...${options} })`;

	it("keeps a default denied name the agent was launched with from bash tool and ! commands and their grandchildren", async () => {
		const out = await launch([
			`import { cfgShellPath } from ${modules.execSettings};`,
			"const settings = await Settings.init({ inMemory: true, cwd: process.cwd() });",
			"const out = {};",
			`out.tool = (${run()}).output;`,
			'cfgShellPath.set(settings, process.cwd() + "/zsh");',
			`out.user = (${run("{ useUserShell: true, pty: { cols: 80, rows: 24, onChunk: () => {} } }")}).output;`,
		]);
		// Shell, then grandchild; the PTY run of the `!` path goes through the zsh stand-in.
		expect(readings(out.tool)).toEqual(["unset|fake-extra|kept", "unset|fake-extra|kept"]);
		expect(readings(out.user)).toEqual(["unset|fake-extra|kept", "unset|fake-extra|kept"]);
	}, 30_000);

	it("drops the names the setting lists instead of the defaults once the setting changes", async () => {
		const out = await launch([
			`import { cfgBashDeniedEnvVars } from ${modules.execSettings};`,
			"const settings = await Settings.init({ inMemory: true, cwd: process.cwd() });",
			"const out = {};",
			`out.before = (${run('{ sessionKey: "denied" }')}).output;`,
			'cfgBashDeniedEnvVars.set(settings, ["OMP_DENY_PROBE_EXTRA"]);',
			`out.after = (${run('{ sessionKey: "denied" }')}).output;`,
		]);
		expect(readings(out.before)).toEqual(["unset|fake-extra|kept", "unset|fake-extra|kept"]);
		expect(readings(out.after)).toEqual(["fake-default-denied|unset|kept", "fake-default-denied|unset|kept"]);
	}, 30_000);
});
