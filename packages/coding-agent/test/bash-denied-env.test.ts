import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const src = path.join(import.meta.dir, "..", "src");
const modules = {
	settings: JSON.stringify(path.join(src, "config", "settings.ts")),
	registry: JSON.stringify(path.join(src, "config", "registry.ts")),
	executor: JSON.stringify(path.join(src, "exec", "bash-executor.ts")),
	bashTool: JSON.stringify(path.join(src, "tools", "bash.ts")),
	keybindings: JSON.stringify(path.join(src, "config", "keybindings", "keybindings.ts")),
	renderOutput: JSON.stringify(path.join(src, "ui", "extensions", "render-output.tsx")),
	themeRuntime: JSON.stringify(path.join(import.meta.dir, "..", "..", "tui", "src", "theme", "runtime.ts")),
};

// The names exist only in the environment the omp process is launched with (its exec environ): the native shell
// and the PTY copy that environment themselves.
const LAUNCH_ENV = {
	OPENAI_API_KEY: "fake-key",
	OMP_DENY_PROBE_EXTRA: "fake-extra",
	OMP_DENY_PROBE_KEPT: "kept",
};
// `.` reads the probe in the shell itself; `sh -c 'sh …'` reads it in a grandchild of that shell.
const COMMAND = ". ./probe.sh; sh -c 'sh ./probe.sh'";
/** Shell, then grandchild, when nothing is listed. */
const NONE_DENIED = ["fake-key|fake-extra|kept", "fake-key|fake-extra|kept"];
/** Shell, then grandchild, with `OPENAI_API_KEY` and `OMP_DENY_PROBE_EXTRA` listed. */
const LISTED_DENIED = ["unset|unset|kept", "unset|unset|kept"];
const LIST = JSON.stringify(["OPENAI_API_KEY", "OMP_DENY_PROBE_EXTRA"]);

/** One `<OPENAI_API_KEY>|<OMP_DENY_PROBE_EXTRA>|<OMP_DENY_PROBE_KEPT>` reading per probe line of `output`. */
function readings(output: string): string[] {
	return output.match(/[\w-]+\|[\w-]+\|[\w-]+/g) ?? [];
}

const run = (options = "{}") =>
	`(await executeBash(${JSON.stringify(COMMAND)}, { cwd: process.cwd(), timeout: 10_000, ...${options} })).output`;
/** The bash tool's `pty: true` run on a headless console, with `settings` as the session's settings. */
const ptyRun = [
	"const ui = {",
	"\tcustom: async factory => {",
	"\t\tconst { promise, resolve } = Promise.withResolvers();",
	"\t\tconst host = { requestRender() {}, size: () => ({ columns: 100, rows: 30 }), suspend: run => run() };",
	"\t\tawait factory(host, extensionTheme(currentTheme()), KeybindingsManager.inMemory(), resolve);",
	"\t\treturn promise;",
	"\t},",
	"};",
	'const session = { cwd: process.cwd(), hasUI: true, getSessionFile: () => null, getSessionSpawns: () => "*", settings, skills: [], getSessionId: () => "denied", getClientBridge: () => undefined };',
	`const ptyResult = await new BashTool(session).execute("pty", { command: ${JSON.stringify(COMMAND)}, pty: true, timeout: 30 }, undefined, undefined, { hasUI: true, ui });`,
	'out.pty = ptyResult.content.map(block => block.text ?? "").join("\\n");',
];
/** Points `shellPath` at the zsh stand-in, then runs the `!` command's PTY path. */
const userRun = [
	'lookup("shellPath").set(settings, process.cwd() + "/zsh");',
	`out.user = ${run("{ useUserShell: true, pty: { cols: 80, rows: 24, onChunk: () => {} } }")};`,
];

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
			`import { BashTool } from ${modules.bashTool};`,
			`import { KeybindingsManager } from ${modules.keybindings};`,
			`import { extensionTheme } from ${modules.renderOutput};`,
			`import { currentTheme } from ${modules.themeRuntime};`,
			"const settings = await Settings.init({ inMemory: true, cwd: process.cwd() });",
			'for (const id of ["async.enabled", "bash.autoBackground.enabled", "bashInterceptor.enabled"]) lookup(id).set(settings, false);',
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

	describe("with the default (nothing listed)", () => {
		let out: Record<string, string>;
		beforeAll(async () => {
			out = await launch([`out.tool = ${run()};`, ...userRun]);
		}, 30_000);

		it("forwards every name to the bash tool shell and its grandchild", () => {
			expect(readings(out.tool)).toEqual(NONE_DENIED);
		});

		it("forwards every name to the `!` command's PTY shell and its grandchild", () => {
			expect(readings(out.user)).toEqual(NONE_DENIED);
		});
	});

	describe("with names listed", () => {
		let out: Record<string, string>;
		beforeAll(async () => {
			out = await launch([
				`lookup("bash.deniedEnvVars").set(settings, ${LIST});`,
				`out.tool = ${run()};`,
				...ptyRun,
				...userRun,
			]);
		}, 60_000);

		it("withholds the listed names from the bash tool shell and its grandchild", () => {
			expect(readings(out.tool)).toEqual(LISTED_DENIED);
		});

		it("withholds the listed names from the bash tool's `pty` shell and its grandchild", () => {
			expect(readings(out.pty)).toEqual(LISTED_DENIED);
		});

		it("withholds the listed names from the `!` command's PTY shell and its grandchild", () => {
			expect(readings(out.user)).toEqual(LISTED_DENIED);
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
				'lookup("bash.deniedEnvVars").set(settings, ["OPENAI_API_KEY"]);',
				`out.before = ${run('{ sessionKey: "denied" }')};`,
				'lookup("bash.deniedEnvVars").set(settings, ["OMP_DENY_PROBE_EXTRA"]);',
				`out.after = ${run('{ sessionKey: "denied" }')};`,
			]);
		}, 30_000);

		it("runs the next command on the same session key in a shell without the newly listed name", () => {
			expect(readings(out.before)).toEqual(["unset|fake-extra|kept", "unset|fake-extra|kept"]);
			expect(readings(out.after)).toEqual(["fake-key|unset|kept", "fake-key|unset|kept"]);
		});
	});
});
