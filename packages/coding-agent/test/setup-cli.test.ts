import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { checkPythonSetup } from "../src/cli/setup-cli";
import { Settings } from "../src/config/settings";
import { restoreEnvValue } from "./helpers/settings-test-state";

const cliEntry = path.join(import.meta.dir, "..", "src", "cli.ts");

// An activated venv/conda env legitimately outranks the project `.venv`
// (docs/environment-variables.md: VIRTUAL_ENV, then CONDA_PREFIX, then
// `<cwd>/.venv`), so probes that assert on the project venv must not see one.
const ACTIVE_PYTHON_ENV_VARS = ["VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV"] as const;

async function runSetup(cwd: string, setupArgs: string[], overrides?: NodeJS.ProcessEnv) {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		...overrides,
		NO_COLOR: "1",
		PI_CODING_AGENT_DIR: path.join(cwd, "agent"),
	};
	for (const name of ACTIVE_PYTHON_ENV_VARS) delete env[name];
	const proc = Bun.spawn([process.execPath, cliEntry, "setup", ...setupArgs], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env,
	});
	const [exitCode, output, error] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, output, error };
}

/** Writes an executable stub interpreter exiting with `code`. */
async function stubPython(file: string, code: number): Promise<string> {
	await Bun.write(file, `#!/bin/sh\nexit ${code}\n`);
	await fs.chmod(file, 0o755);
	return file;
}

/**
 * Hide any activated Python environment from the in-process probe: both the live env and the cached
 * shell env (`Settings#getShellConfig().env`). Returns the env restore; `afterEach` undoes the spy.
 */
function hideActivePythonEnv(): () => void {
	const previous = new Map<string, string | undefined>(ACTIVE_PYTHON_ENV_VARS.map(name => [name, process.env[name]]));
	for (const name of ACTIVE_PYTHON_ENV_VARS) delete process.env[name];
	vi.spyOn(Settings.prototype, "getShellConfig").mockReturnValue({
		shell: "/bin/sh",
		args: ["-c"],
		env: { PATH: Bun.env.PATH ?? "", HOME: Bun.env.HOME ?? "" },
		envRemove: [],
		prefix: undefined,
	});
	return () => {
		for (const [name, value] of previous) restoreEnvValue(name, value);
	};
}

const posixIt = it.skipIf(process.platform === "win32");

describe("omp setup", () => {
	let projectDir: TempDir;
	let cwd: string;

	beforeEach(() => {
		projectDir = TempDir.createSync("omp-setup-python-");
		cwd = projectDir.path();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await projectDir.remove();
	});

	posixIt("python probes the project-configured interpreter instead of the PATH interpreter", async () => {
		const interpreter = await stubPython(path.join(cwd, "configured-python"), 0);
		await Bun.write(path.join(cwd, ".omp", "config.yml"), `python:\n  interpreter: ${interpreter}\n`);
		const result = await runSetup(cwd, ["python", "--json"]);
		expect(result.error).toBe("");
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output)).toMatchObject({
			available: true,
			pythonPath: interpreter,
			usingManagedEnv: false,
		});
	});

	posixIt("discovers a PATH Python shim that needs PROTO_HOME without exposing API keys", async () => {
		const protoHome = path.join(cwd, "proto");
		const shims = path.join(protoHome, "shims");
		const interpreter = path.join(shims, "python3");
		await Bun.write(
			interpreter,
			'#!/bin/sh\n[ -x "$PROTO_HOME/shims/python3" ] && [ -z "$OPENAI_API_KEY" ] || exit 53\n',
		);
		await fs.chmod(interpreter, 0o755);
		const result = await runSetup(cwd, ["python", "--check", "--json"], {
			HOME: cwd,
			XDG_DATA_HOME: path.join(cwd, "data"),
			PATH: shims,
			PROTO_HOME: protoHome,
			OPENAI_API_KEY: "test-key",
		});
		expect(result.exitCode).toBe(0);
		expect(JSON.parse(result.output)).toMatchObject({ available: true, pythonPath: interpreter });
	});

	posixIt("python prefers the project venv over the PATH interpreter", async () => {
		const interpreter = await stubPython(path.join(cwd, ".venv", "bin", "python"), 0);
		const restoreEnv = hideActivePythonEnv();
		try {
			expect(await checkPythonSetup(cwd)).toMatchObject({
				available: true,
				pythonPath: interpreter,
				usingManagedEnv: false,
			});
		} finally {
			restoreEnv();
		}
	});

	posixIt("python does not let the global probe bypass skip setup validation", async () => {
		const interpreter = await stubPython(path.join(cwd, "configured-python"), 23);
		const previousSkipCheck = process.env.PI_PYTHON_SKIP_CHECK;
		process.env.PI_PYTHON_SKIP_CHECK = "1";
		try {
			expect(await checkPythonSetup(cwd, interpreter)).toMatchObject({
				available: false,
				pythonPath: interpreter,
				usingManagedEnv: false,
			});
		} finally {
			restoreEnvValue("PI_PYTHON_SKIP_CHECK", previousSkipCheck);
		}
	});

	// Regression: `setup --check --json` with no COMPONENT printed USAGE to stdout and exited 0,
	// silently passing scripted health checks. It must fail loudly on stderr.
	it.each([["--check"], ["--json"]])("fails on stderr with a non-zero exit for setup %s", async flag => {
		const result = await runSetup(cwd, [flag]);
		expect(result.exitCode).not.toBe(0);
		expect(result.output).toBe("");
		expect(result.error).toContain("requires a COMPONENT");
	});
});
