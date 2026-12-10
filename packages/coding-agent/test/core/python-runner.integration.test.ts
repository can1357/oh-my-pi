/**
 * End-to-end exercise of the subprocess-backed Python runner.
 *
 * Gated by `PI_PYTHON_INTEGRATION=1` so CI without a real Python interpreter
 * (or sandboxes where subprocess spawning is restricted) does not fail.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	disposeAllKernelSessions,
	executePython,
	executePythonWithKernel,
	type PythonExecutorOptions,
} from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { PythonKernel } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { filterEnv, resolvePythonRuntime } from "@oh-my-pi/pi-coding-agent/eval/py/runtime";
import type { EvalDisplayOutput } from "@oh-my-pi/pi-coding-agent/eval/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const SHOULD_RUN = Bun.env.PI_PYTHON_INTEGRATION === "1";
const PROJECT_CWD = process.cwd();

async function hasModule(module: string): Promise<boolean> {
	if (!SHOULD_RUN) return false;
	try {
		const { env } = (await Settings.init()).getShellConfig();
		const runtime = resolvePythonRuntime(PROJECT_CWD, filterEnv(env));
		const spawnEnv: Record<string, string> = {};
		for (const key in runtime.env) {
			const value = runtime.env[key];
			if (typeof value === "string") spawnEnv[key] = value;
		}
		const result = Bun.spawnSync([runtime.pythonPath, "-c", `import ${module}`], {
			cwd: PROJECT_CWD,
			env: spawnEnv,
			stdout: "ignore",
			stderr: "ignore",
		});
		return result.exitCode === 0;
	} catch {
		return false;
	}
}

const HAS_MATPLOTLIB = await hasModule("matplotlib");
const HAS_PANDAS = await hasModule("pandas");
const HAS_ENSUREPIP = await hasModule("ensurepip");
const SLEEP = Bun.which("sleep") ?? "/bin/sleep";
const lines = (...source: string[]) => source.join("\n");

/** Points the externally-managed marker lookup at the fixture, without modifying system Python. */
async function managedPython(dir: string, sitecustomize = "") {
	const { env: shellEnv } = (await Settings.init()).getShellConfig();
	const runtime = resolvePythonRuntime(dir, filterEnv(shellEnv)).pythonPath;
	// A system interpreter, not a venv: only those can be externally managed.
	const resolved = Bun.spawnSync([runtime, "-c", "import sys; print(sys._base_executable)"]);
	if (resolved.exitCode !== 0) throw new Error(`base interpreter lookup failed: ${resolved.stderr.toString()}`);
	const interpreter = resolved.stdout.toString().trim();
	const fake = path.join(dir, "fake");
	const marker = path.join(dir, "stdlib");
	await Bun.write(path.join(marker, "EXTERNALLY-MANAGED"), "[externally-managed]\nError=test\n");
	await Bun.write(
		path.join(fake, "sitecustomize.py"),
		lines(
			"import sysconfig",
			"_get_path = sysconfig.get_path",
			`sysconfig.get_path = lambda name, *a, **k: ${JSON.stringify(marker)} if name == "stdlib" and not a and not k else _get_path(name, *a, **k)`,
			sitecustomize,
		),
	);
	const envs = path.join(dir, "envs");
	const options = {
		cwd: dir,
		interpreter,
		env: { PATH: path.join(dir, "bin"), PYTHONPATH: fake, PI_PYTHON_PIP_ENVS: envs },
	};
	return { fake, envs, interpreter, start: () => PythonKernel.start(options) };
}

/**
 * Fakes for a kernel on a pip-less venv (like `uv venv` makes). `ensurepipMain` shadows the stdlib
 * `ensurepip`'s `__main__`, `sitecustomize` runs at interpreter startup, and `uvScript` (POSIX sh)
 * becomes `uv`; PATH holds nothing else, so a system uv never runs.
 */
interface PiplessFakes {
	ensurepipMain?: string;
	sitecustomize?: string;
	uvScript?: string;
}

async function startPipless(dir: string, fakes: PiplessFakes) {
	const { env: shellEnv } = (await Settings.init()).getShellConfig();
	const base = resolvePythonRuntime(dir, filterEnv(shellEnv)).pythonPath;
	const venv = path.join(dir, "venv");
	const created = Bun.spawnSync([base, "-m", "venv", "--without-pip", venv], { stdout: "ignore", stderr: "pipe" });
	if (created.exitCode !== 0) throw new Error(`venv creation failed: ${created.stderr.toString()}`);
	const python = path.join(venv, "bin", "python");
	const purelib = Bun.spawnSync([python, "-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"]);
	const binDir = path.join(dir, "bin");
	await fs.mkdir(binDir);
	const env: Record<string, string> = { PATH: binDir };
	if (fakes.uvScript !== undefined) {
		await Bun.write(path.join(binDir, "uv"), `#!/bin/sh\nPATH=/usr/bin:/bin\n${fakes.uvScript}\n`);
		await fs.chmod(path.join(binDir, "uv"), 0o755);
	}
	const fakeRoot = path.join(dir, "fake");
	if (fakes.ensurepipMain !== undefined) {
		await Bun.write(path.join(fakeRoot, "ensurepip", "__init__.py"), "");
		await Bun.write(path.join(fakeRoot, "ensurepip", "__main__.py"), fakes.ensurepipMain);
		env.PYTHONPATH = fakeRoot;
	}
	if (fakes.sitecustomize !== undefined) {
		await Bun.write(path.join(fakeRoot, "sitecustomize.py"), fakes.sitecustomize);
		env.PYTHONPATH = fakeRoot;
	}
	const kernel = await PythonKernel.start({ cwd: dir, interpreter: python, env });
	return { kernel, python, sitePackages: purelib.stdout.toString().trim() };
}

/** Starts a kernel in a fresh temp dir (or `cwd`); `await using` shuts it down and removes the dir. */
async function startKernel(options: { cwd?: string; pipless?: PiplessFakes } = {}) {
	const tempDir = TempDir.createSync("python-runner-");
	const dir = tempDir.path();
	const started = options.pipless
		? await startPipless(dir, options.pipless)
		: { kernel: await PythonKernel.start({ cwd: options.cwd ?? dir }), python: "", sitePackages: "" };
	const { kernel } = started;
	return {
		...started,
		dir,
		run: (code: string, runOptions?: PythonExecutorOptions) => executePythonWithKernel(kernel, code, runOptions),
		async [Symbol.asyncDispose]() {
			await kernel.shutdown();
			tempDir.removeSync();
		},
	};
}

/** Runs `code`, calling `onMatch` with the first streamed match of `pattern`. */
function runWatching(
	kernel: PythonKernel,
	code: string,
	pattern: RegExp,
	onMatch: (match: RegExpExecArray) => void,
	options?: PythonExecutorOptions,
) {
	let streamed = "";
	let matched = false;
	return executePythonWithKernel(kernel, code, {
		...options,
		onChunk: chunk => {
			streamed += chunk;
			const match = matched ? null : pattern.exec(streamed);
			if (match) {
				matched = true;
				onMatch(match);
			}
		},
	});
}

const userCancel = () => new DOMException("user cancelled", "AbortError");

/** An `ensurepip` that fails the way Debian's disabled system copy does. */
const DISABLED_ENSUREPIP = 'import sys\nprint("ensurepip is disabled")\nsys.exit(1)\n';

/** Like the real `ensurepip`, runs pip in a child; prints both pids and writes them to `installer-pids`. */
const CHILD_SPAWNING_ENSUREPIP = lines(
	"import os, subprocess",
	`child = subprocess.Popen([${JSON.stringify(SLEEP)}, "30"])`,
	'print(f"installer-pids:{os.getpid()},{child.pid}", flush=True)',
	'with open("installer-pids.tmp", "w") as f: f.write(f"{os.getpid()},{child.pid}")',
	'os.replace("installer-pids.tmp", "installer-pids")',
	"child.wait()",
);
const PIDS = /installer-pids:(\d+),(\d+)/;

// Both poll real processes and files outside the kernel's protocol, which emits no event for them.

/** The pids a fake installer wrote to `file` as `<pid>,<pid>`, once it exists. */
async function readPids(file: string): Promise<number[]> {
	for (let i = 0; i < 200 && !(await Bun.file(file).exists()); i++) await Bun.sleep(50);
	return (await Bun.file(file).text()).split(",").map(Number);
}

/** Which of `pids` still run after a moment: a guard kills its group once it notices the kernel gone. */
async function survivors(pids: number[]): Promise<number[]> {
	for (let i = 0; i < 40 && pids.some(isRunning); i++) await Bun.sleep(50);
	return pids.filter(isRunning);
}

/** Running and not a zombie: a killed process may wait a moment for its reaper. */
function isRunning(pid: number): boolean {
	const ps = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
	const state = ps.stdout.toString().trim();
	return state !== "" && !state.startsWith("Z");
}

/** Runs `%pip install six`, cancels once the installer prints its pids, and returns those pids. */
async function cancelInstall(kernel: PythonKernel): Promise<number[]> {
	const ac = new AbortController();
	let pids: number[] = [];
	const result = await runWatching(
		kernel,
		"%pip install six",
		PIDS,
		match => {
			pids = [Number(match[1]), Number(match[2])];
			ac.abort(userCancel());
		},
		{ signal: ac.signal },
	);
	expect(result.cancelled).toBe(true);
	return pids;
}

describe.skipIf(!SHOULD_RUN)("python runner subprocess", () => {
	afterEach(async () => {
		await disposeAllKernelSessions();
	});

	it("does not replay a crashed cell's file write and accepts the next cell in a fresh kernel", async () => {
		using tempDir = TempDir.createSync("python-runner-crash-");
		const effects = Bun.file(path.join(tempDir.path(), "effects.txt"));
		const options = {
			cwd: tempDir.path(),
			sessionId: "crash-recovery",
			kernelMode: "session" as const,
			timeoutMs: 10_000,
		};
		const result = await executePython(
			lines(
				"import os",
				"with open('effects.txt', 'a') as effects:",
				"    effects.write('once\\n')",
				"print('before crash', flush=True)",
				"os._exit(17)",
			),
			options,
		);
		expect(await effects.text()).toBe("once\n");
		expect(result.cancelled).toBe(true);
		expect(result.output).toContain("before crash");
		expect(result.output).toContain("completion uncertain");

		const next = await executePython("print(21 * 2)", options);
		expect(next.exitCode).toBe(0);
		// The crash ended the kernel, so the next cell runs on a new one and says its state is gone.
		expect(next.output.trim().split("\n")).toEqual(["[Python kernel restarted; earlier state gone]", "42"]);
		expect(await effects.text()).toBe("once\n");
	}, 30_000);

	it.skipIf(process.platform === "win32")("runs in its own POSIX session", async () => {
		await using k = await startKernel();
		const result = await k.run("import os; print(os.getsid(0), os.getpid())");
		const [sessionId, processId] = result.output.trim().split(/\s+/).map(Number);
		expect(sessionId).toBe(processId);
	});

	it("cancels a long sleep via SIGINT promptly and keeps the kernel usable", async () => {
		await using k = await startKernel();
		const start = Date.now();
		const ac = new AbortController();
		const pending = k.run("import time\ntime.sleep(30)", { signal: ac.signal });
		setTimeout(() => ac.abort(userCancel()), 50);
		expect((await pending).cancelled).toBe(true);
		expect(Date.now() - start).toBeLessThan(2_000);
		const next = await k.run("print('alive')");
		expect(next.exitCode).toBe(0);
		expect(next.output).toContain("alive");
	});

	it("cancels a cell parked on top-level await via SIGINT and keeps its state", async () => {
		await using k = await startKernel();
		await k.run("seed = 41");
		const ac = new AbortController();
		// Abort once parked, so SIGINT lands while the main thread idles in the event loop.
		const result = await runWatching(
			k.kernel,
			"import asyncio\nprint('parked', flush=True)\nawait asyncio.sleep(30)",
			/parked/,
			() => ac.abort(userCancel()),
			{ signal: ac.signal },
		);
		expect(result.cancelled).toBe(true);
		expect(k.kernel.isAlive()).toBe(true);
		const next = await k.run("print(seed + 1)");
		expect(next.exitCode).toBe(0);
		expect(next.output).toContain("42");
	});

	it("interrupts only the aborted cell when several are parked on await", async () => {
		await using k = await startKernel();
		const siblingParked = Promise.withResolvers<void>();
		const sibling = runWatching(
			k.kernel,
			"import asyncio\ngate = asyncio.Event()\nprint('sibling parked', flush=True)\nawait gate.wait()\nprint('sibling done')",
			/sibling parked/,
			() => siblingParked.resolve(),
		);
		await siblingParked.promise;
		const ac = new AbortController();
		const target = runWatching(
			k.kernel,
			"import asyncio\nprint('target parked', flush=True)\nawait asyncio.sleep(30)",
			/target parked/,
			() => ac.abort(userCancel()),
			{ signal: ac.signal },
		);
		expect((await target).cancelled).toBe(true);
		await k.run("gate.set()");
		const siblingResult = await sibling;
		expect(siblingResult.cancelled).toBe(false);
		expect(siblingResult.output).toContain("sibling done");
	});

	it("executes file-backed cells in the retained namespace with script import semantics", async () => {
		await using k = await startKernel();
		await Bun.write(path.join(k.dir, "scripts", "sibling.py"), "VALUE = 2\n");
		const filename = path.join(k.dir, "scripts", "loaded.py");
		await k.run("seed = 40");
		const loaded = await k.run(
			lines(
				"import asyncio",
				"import sibling",
				"await asyncio.sleep(0)",
				"loaded_value = seed + sibling.VALUE",
				"print(__file__)",
			),
			{ filename },
		);
		expect(loaded.exitCode).toBe(0);
		expect(loaded.output).toContain(filename);
		expect((await k.run("loaded_value")).output).toContain("42");

		const failed = await k.run("raise RuntimeError('from loaded file')", { filename });
		expect(failed.exitCode).toBe(1);
		expect(failed.output).toContain(filename);
		expect(failed.output).toContain("raise RuntimeError('from loaded file')");

		const missing = await k.run("import omp_definitely_missing_module");
		expect(missing.exitCode).toBe(1);
		expect(missing.output).toContain("Distribution names can differ");
		expect(missing.output).toContain("%pip install <distribution-name>");
	});

	it.skipIf(process.platform === "win32" || !HAS_ENSUREPIP)(
		"%pip bootstraps a managed venv and refreshes its .pth files in the running kernel",
		async () => {
			await using scratch = TempDir.createSync("python-pip-env-");
			const dir = scratch.path();
			// Keep the kernel's base packages visible but make pip in the managed venv come from ensurepip.
			const managed = await managedPython(
				dir,
				lines(
					"import site, sys",
					"if sys.prefix != sys.base_prefix:",
					"    inherited = {*site.getsitepackages([sys.base_prefix, sys.base_exec_prefix]), site.getusersitepackages()}",
					"    sys.path[:] = [entry for entry in sys.path if entry not in inherited]",
				),
			);
			const buildWheel = (version: string, value: number) => {
				const wheel = path.join(dir, `omp_pip_probe-${version}-py3-none-any.whl`);
				const built = Bun.spawnSync([
					managed.interpreter,
					"-c",
					lines(
						"import sys, zipfile",
						"wheel, version, value = sys.argv[1:]",
						"dist_info = f'omp_pip_probe-{version}.dist-info'",
						"with zipfile.ZipFile(wheel, 'w') as z:",
						"    z.writestr('omp-probe-path/omp_pip_probe/__init__.py', f'VALUE = {value}\\n')",
						"    z.writestr('omp_pip_probe.pth', 'omp-probe-path\\n' +",
						"        f'import sys; sys._omp_pth_probe = getattr(sys, \"_omp_pth_probe\", 0) + {value}\\n')",
						"    z.writestr(f'{dist_info}/METADATA', f'Metadata-Version: 2.1\\nName: omp-pip-probe\\nVersion: {version}\\n')",
						"    z.writestr(f'{dist_info}/WHEEL', 'Wheel-Version: 1.0\\nGenerator: test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')",
						"    z.writestr(f'{dist_info}/RECORD', '')",
					),
					wheel,
					version,
					String(value),
				]);
				expect(built.exitCode).toBe(0);
				return wheel;
			};
			const wheel = buildWheel("0.1", 42);
			const upgrade = buildWheel("0.2", 530);
			const kernel = await managed.start();
			try {
				const installWheel = async (file: string) => {
					const args = `install --no-index --no-deps ${JSON.stringify(file)}`;
					const install = await executePythonWithKernel(kernel, `%pip ${args}`);
					expect(install.displayOutputs).toContainEqual({
						type: "status",
						event: { op: "pip", args, installed: ["omp-pip-probe"], exit_code: 0 },
					});
				};
				await installWheel(wheel);
				const imported = await executePythonWithKernel(
					kernel,
					"import omp_pip_probe, sys; print(omp_pip_probe.VALUE, sys._omp_pth_probe, omp_pip_probe.__file__)",
				);
				expect(imported.output).toContain("42 42");
				expect(imported.output).toContain(path.join("omp-probe-path", "omp_pip_probe"));
				expect(imported.output).toContain(managed.envs);
				const pipVersion = await executePythonWithKernel(kernel, "%pip --version");
				expect(pipVersion.output).toContain(managed.envs);
				expect((await executePythonWithKernel(kernel, "sys._omp_pth_probe")).output.trim()).toBe("42");

				await installWheel(upgrade);
				const upgraded = await executePythonWithKernel(
					kernel,
					"import omp_pip_probe; print(omp_pip_probe.VALUE, sys._omp_pth_probe)",
				);
				expect(upgraded.output.trim()).toBe("530 572");
			} finally {
				await kernel.shutdown();
			}
			// A later kernel on the same interpreter still imports it.
			const next = await managed.start();
			try {
				const imported = await executePythonWithKernel(
					next,
					"import omp_pip_probe, sys; print(omp_pip_probe.VALUE, sys._omp_pth_probe)",
				);
				expect(imported.output.trim()).toBe("530 530");
			} finally {
				await next.shutdown();
			}
		},
		120_000,
	);

	it.skipIf(process.platform === "win32")(
		"cancelling %pip during managed venv creation cleans the staging directory and lets another kernel retry",
		async () => {
			using scratch = TempDir.createSync("python-pip-env-cancel-");
			const managed = await managedPython(scratch.path());
			const fakeVenv = path.join(managed.fake, "venv");
			await Bun.write(path.join(fakeVenv, "__init__.py"), "");
			await Bun.write(
				path.join(fakeVenv, "__main__.py"),
				lines(
					"import pathlib, sys, time",
					"pathlib.Path(sys.argv[-1]).mkdir()",
					"print('creating managed venv', flush=True)",
					"time.sleep(30)",
				),
			);
			// Retry uses the real venv module, but does not require the system's pip.
			await Bun.write(path.join(managed.fake, "pip", "__init__.py"), "");
			await Bun.write(path.join(managed.fake, "pip", "__main__.py"), "import sys; print(sys.prefix)\n");
			const kernel = await managed.start();
			try {
				const ac = new AbortController();
				const result = await runWatching(
					kernel,
					"%pip --version",
					/creating managed venv/,
					() => ac.abort(userCancel()),
					{ signal: ac.signal },
				);
				expect(result.cancelled).toBe(true);
				const entries = await fs.readdir(managed.envs, { withFileTypes: true });
				expect(entries.filter(entry => entry.isDirectory())).toEqual([]);
			} finally {
				await kernel.shutdown();
			}
			await fs.rm(fakeVenv, { recursive: true });
			const next = await managed.start();
			try {
				const retry = await executePythonWithKernel(next, "%pip --version");
				expect(retry.output).toContain(managed.envs);
				expect(retry.displayOutputs).toContainEqual({
					type: "status",
					event: { op: "pip", args: "--version", installed: [], exit_code: 0 },
				});
			} finally {
				await next.shutdown();
			}
		},
		30_000,
	);

	it.skipIf(process.platform === "win32" || !HAS_ENSUREPIP)(
		"%pip bootstraps pip with ensurepip when the venv has no pip",
		async () => {
			await using k = await startKernel({ pipless: {} });
			const result = await k.run("%pip --version");
			expect(result.output).not.toContain("No module named pip");
			expect(result.output).toContain(path.join("venv", "lib"));
			expect(result.displayOutputs).toContainEqual({
				type: "status",
				event: { op: "pip", args: "--version", installed: [], exit_code: 0 },
			});
		},
		120_000,
	);

	it.skipIf(process.platform === "win32")(
		"%pip has uv install pip into the kernel's interpreter when ensurepip fails, then runs pip with the cell's arguments",
		async () => {
			using logDir = TempDir.createSync("python-runner-uv-log-");
			const uvLog = path.join(logDir.path(), "uv.log");
			await using k = await startKernel({
				pipless: {
					ensurepipMain: DISABLED_ENSUREPIP,
					// Stands in for `uv pip install pip`: a pip that echoes its arguments.
					uvScript: lines(
						`printf '%s\\n' "$*" "$UV_PYTHON" > '${uvLog}'`,
						'SITE="$("$UV_PYTHON" -c "import sysconfig; print(sysconfig.get_paths()[\'purelib\'])")"',
						'mkdir -p "$SITE/pip"',
						': > "$SITE/pip/__init__.py"',
						`printf '%s\\n' 'import sys' 'print("pip-args:", *sys.argv[1:])' 'print("Successfully installed six-1.17.0")' > "$SITE/pip/__main__.py"`,
					),
				},
			});
			const result = await k.run("%pip install --disable-pip-version-check six");
			expect(result.output).toContain("ensurepip is disabled");
			const [uvArgs, uvPython] = (await Bun.file(uvLog).text()).trimEnd().split("\n");
			expect(uvArgs).toBe("pip install pip");
			expect(await fs.realpath(uvPython)).toBe(await fs.realpath(k.python));
			expect(await Bun.file(path.join(k.sitePackages, "pip", "__main__.py")).exists()).toBe(true);
			expect(result.output).toContain("pip-args: install --disable-pip-version-check six");
			expect(result.displayOutputs).toContainEqual({
				type: "status",
				event: { op: "pip", args: "install --disable-pip-version-check six", installed: ["six"], exit_code: 0 },
			});
		},
		60_000,
	);

	it.skipIf(process.platform === "win32")(
		"%pip reports the bootstrap failure when ensurepip fails and uv is not on PATH",
		async () => {
			await using k = await startKernel({ pipless: { ensurepipMain: DISABLED_ENSUREPIP } });
			const result = await k.run("%pip install six");
			expect(result.output).toContain("ensurepip is disabled");
			expect(result.displayOutputs).toContainEqual({
				type: "status",
				event: { op: "pip", args: "install six", installed: [], exit_code: 1 },
			});
		},
		30_000,
	);

	it.skipIf(process.platform === "win32").each([
		[
			"during the ensurepip bootstrap stops ensurepip and the pip it spawned",
			{ ensurepipMain: CHILD_SPAWNING_ENSUREPIP },
		],
		[
			"while uv installs pip stops uv and what it spawned",
			{ ensurepipMain: DISABLED_ENSUREPIP, uvScript: 'sleep 30 &\necho "installer-pids:$$,$!"\nwait' },
		],
	])(
		"cancelling %pip %s",
		async (_, pipless) => {
			await using k = await startKernel({ pipless });
			expect((await cancelInstall(k.kernel)).filter(isRunning)).toEqual([]);
		},
		30_000,
	);

	// A procfs inherited from a parent PID namespace: every pid and parent pid it reports is the outer one.
	const outerNamespaceStat = [
		"import builtins, io, re",
		"_open = builtins.open",
		"def _open_outer(file, mode='r', *args, **kwargs):",
		"    handle = _open(file, mode, *args, **kwargs)",
		"    if isinstance(file, str) and re.fullmatch(r'/proc/(self|\\d+)/stat', file) and 'b' in mode:",
		"        pid, rest = handle.read().split(b' ', 1)",
		"        handle.close()",
		"        name, fields = rest.rsplit(b')', 1)",
		"        fields = fields.split()",
		"        fields[1] = str(int(fields[1]) + 100000).encode()",
		"        return io.BytesIO(str(int(pid) + 100000).encode() + b' ' + name + b') ' + b' '.join(fields))",
		"    return handle",
		"builtins.open = _open_outer",
	];
	for (const [procfs, listing, extra] of [
		["cannot be listed", "raise PermissionError(13, 'Permission denied', '/proc')", []],
		["is an empty, unmounted directory", "return []", []],
		["belongs to a parent PID namespace", "return _listdir(path)", outerNamespaceStat],
	] as const) {
		// What a kernel sees without a procfs of its own (some containers and chroots, nested PID
		// namespaces): /proc lists nothing it can match, and Linux `ps` reads /proc too, so it is hidden.
		const sitecustomize = lines(
			"import os",
			"_listdir = os.listdir",
			"def _listdir_without_procfs(path='.'):",
			"    if os.fspath(path) == '/proc':",
			`        ${listing}`,
			"    return _listdir(path)",
			"os.listdir = _listdir_without_procfs",
			"_exists = os.path.exists",
			"os.path.exists = lambda path: os.fspath(path) != '/bin/ps' and _exists(path)",
			...extra,
		);
		const noProcfsKernel = (fakes: PiplessFakes = {}) =>
			startKernel({ pipless: { ensurepipMain: CHILD_SPAWNING_ENSUREPIP, sitecustomize, ...fakes } });
		const linuxIt = it.skipIf(process.platform !== "linux");

		linuxIt(
			`cancelling %pip stops the installer tree when /proc ${procfs}`,
			async () => {
				await using k = await noProcfsKernel();
				expect((await cancelInstall(k.kernel)).filter(isRunning)).toEqual([]);
			},
			30_000,
		);

		// Every unusable /proc routes to the same guarded installer: exercise the guard under one of them.
		if (procfs !== "cannot be listed") continue;

		// Any `uv` fallback `_bootstrap_pip` starts once ensurepip dies leaves its tree's pids too.
		const uvScript = `${JSON.stringify(SLEEP)} 30 &\necho "$$,$!" > uv-pids.tmp && mv uv-pids.tmp uv-pids\nwait`;
		linuxIt.each([
			["", "%pip install six"],
			[
				// As a `%pip` inside a tool call runs: on another thread, which SIGINT never reaches.
				" started off the main thread",
				lines(
					"import contextvars, threading",
					"worker = threading.Thread(target=contextvars.copy_context().run, args=(__omp_magic, 'pip', 'install six'))",
					"worker.start()",
					"worker.join()",
				),
			],
			[
				" with SIGTERM blocked",
				"import signal\nsignal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})\n%pip install six",
			],
			[" with SIGTERM ignored", "import signal\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\n%pip install six"],
		])(
			`kernel shutdown during %pip%s stops the installer tree when /proc ${procfs}`,
			async (_, code) => {
				await using k = await noProcfsKernel({ uvScript });
				const pending = k.run(code);
				const pids = await readPids(path.join(k.dir, "installer-pids"));
				await k.kernel.shutdown();
				await pending;
				const uvPids = path.join(k.dir, "uv-pids");
				if (await Bun.file(uvPids).exists()) pids.push(...(await readPids(uvPids)));
				expect(await survivors(pids)).toEqual([]);
			},
			30_000,
		);

		linuxIt(
			`a kernel killed during %pip takes the installer tree with it when /proc ${procfs}`,
			async () => {
				await using k = await noProcfsKernel();
				const kernelPid = Promise.withResolvers<number>();
				const pending = runWatching(
					k.kernel,
					'import os\nprint(f"kernel-pid:{os.getpid()}", flush=True)\n%pip install six',
					/kernel-pid:(\d+)/,
					match => kernelPid.resolve(Number(match[1])),
				);
				const pids = await readPids(path.join(k.dir, "installer-pids"));
				// Nothing in the kernel runs: no handler, no finally.
				process.kill(await kernelPid.promise, "SIGKILL");
				await pending;
				expect(await survivors(pids)).toEqual([]);
			},
			30_000,
		);

		linuxIt(
			`a cancel landing as the installer spawns stops its tree when /proc ${procfs}`,
			async () => {
				await using k = await noProcfsKernel();
				// The SIGINT arrives just as the kernel's Popen returns, once the installer runs.
				const result = await k.run(
					lines(
						"import os, subprocess, time",
						"_popen = subprocess.Popen",
						"class _InterruptedPopen(_popen):",
						"    def __init__(self, *args, **kwargs):",
						"        subprocess.Popen = _popen",
						"        super().__init__(*args, **kwargs)",
						"        while not os.path.exists('installer-pids'):",
						"            time.sleep(0.05)",
						"        raise KeyboardInterrupt",
						"subprocess.Popen = _InterruptedPopen",
						"%pip install six",
					),
				);
				expect(result.output).toContain("KeyboardInterrupt");
				expect(await survivors(await readPids(path.join(k.dir, "installer-pids")))).toEqual([]);
			},
			30_000,
		);

		linuxIt(
			`kernel shutdown after %pip stops what the installer left running when /proc ${procfs}`,
			async () => {
				// Leaves a helper running, its output redirected, and exits.
				await using k = await noProcfsKernel({
					ensurepipMain: lines(
						"import os, subprocess",
						`child = subprocess.Popen([${JSON.stringify(SLEEP)}, "30"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)`,
						'print(f"installer-pids:{os.getpid()},{child.pid}", flush=True)',
					),
				});
				let pids: number[] = [];
				await runWatching(k.kernel, "%pip install six", PIDS, match => {
					pids = [Number(match[1]), Number(match[2])];
				});
				expect(pids).toHaveLength(2);
				await k.kernel.shutdown();
				expect(await survivors(pids)).toEqual([]);
			},
			30_000,
		);
	}

	it("loads quoted scripts without source echo, retaining namespace, filename and async execution", async () => {
		await using k = await startKernel();
		await Bun.write(path.join(k.dir, "script folder", "sibling.py"), "VALUE = 2\n");
		const filename = path.join(k.dir, "script folder", "loaded file.py");
		await Bun.write(
			filename,
			lines(
				"import asyncio",
				"import sibling",
				"await asyncio.sleep(0)",
				"loaded_value = seed + sibling.VALUE",
				"load_count = globals().get('load_count', 0) + 1",
				"print('script output', load_count)",
			),
		);
		const canonicalFilename = await fs.realpath(filename);
		await k.run("seed = 40");
		const first = await k.run(`%load "${filename}"`);
		expect(first.exitCode).toBe(0);
		expect(first.output.trim()).toBe("script output 1");
		expect((await k.run("print(loaded_value, load_count, __file__)")).output.trim()).toBe(
			`42 1 ${canonicalFilename}`,
		);
		expect((await k.run(`%load "${filename}"`)).output.trim()).toBe("script output 2");

		await Bun.write(filename, "raise RuntimeError('loaded traceback')\n");
		const failed = await k.run(`%load "${filename}"`);
		expect(failed.exitCode).toBe(1);
		expect(failed.output).toContain(canonicalFilename);
		expect(failed.output).toContain("raise RuntimeError('loaded traceback')");
		expect(failed.output).not.toContain("_exec_source_async");

		const missing = await k.run('%load "missing file.py"');
		expect(missing.exitCode).toBe(1);
		expect(missing.output).toContain("missing file.py");
		const usage = await k.run("%load");
		expect(usage.exitCode).toBe(1);
		expect(usage.output).toContain("Usage: %load <path>");
	});

	it("describes and invokes tools while the retained kernel remains live", async () => {
		await using k = await startKernel();
		const defined = await k.run(
			lines(
				"@tool",
				"async def dbl(n: int) -> int:",
				'    """Double an integer."""',
				"    await asyncio.sleep(0)",
				"    return n * 2",
				"@tool",
				"def boom(n: int) -> int:",
				"    raise ValueError('kaboom')",
			),
		);
		expect(defined.exitCode).toBe(0);
		expect(await k.kernel.invokeTool({ op: "describe", names: ["dbl", "missing"] })).toMatchObject({
			status: "ok",
			reply: {
				ok: true,
				tools: [
					{
						name: "dbl",
						description: "Double an integer.",
						parameters: {
							type: "object",
							properties: { n: { type: "integer" } },
							required: ["n"],
							additionalProperties: false,
						},
					},
				],
				missing: ["missing"],
			},
		});
		expect(await k.kernel.invokeTool({ op: "call", name: "dbl", args: { n: 2 } })).toMatchObject({
			status: "ok",
			reply: { ok: true, value: 4 },
		});
		// A raising tool or bad arguments are reported to the caller, not surfaced as a kernel crash.
		expect(await k.kernel.invokeTool({ op: "call", name: "boom", args: { n: 1 } })).toMatchObject({
			status: "error",
			error: { name: "ValueError", value: "kaboom" },
		});
		expect(await k.kernel.invokeTool({ op: "call", name: "dbl", args: { nope: 1 } })).toMatchObject({
			status: "error",
			error: { name: "TypeError" },
		});
		expect(k.kernel.isAlive()).toBe(true);
		expect((await k.run("print('still here')")).output).toContain("still here");
	});

	// #18644: the Windows runner reads tool requests only between cells, so one behind a cell that waits on it
	// (`await tool.task({... tools ...})`) deadlocked; it now fails at once and works again when the cell settles.
	it("fails a Windows tool request behind a running cell instead of deadlocking", async () => {
		await using k = await startKernel();
		expect((await k.run(lines("@tool", "def echo(text: str) -> str:", "    return text"))).exitCode).toBe(0);
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		if (!platform) throw new Error("process.platform descriptor is unavailable");
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		try {
			const cell = k.kernel.execute("import asyncio\nawait asyncio.sleep(0.5)");
			const busy = await k.kernel.invokeTool({ op: "describe", names: ["echo"] }, { timeoutMs: 200 });
			expect(busy).toMatchObject({ status: "error", timedOut: false, error: { name: "PythonKernelBusyError" } });
			expect((await cell).status).toBe("ok");
			expect(await k.kernel.invokeTool({ op: "call", name: "echo", args: { text: "pong" } })).toMatchObject({
				reply: { ok: true, value: "pong" },
			});
		} finally {
			Object.defineProperty(process, "platform", platform);
		}
	});

	it("measures memory and, above the release threshold, clears only caches of cell-defined functions", async () => {
		await using k = await startKernel();
		const defined = await k.run(
			lines(
				"import fnmatch, functools",
				"@functools.lru_cache(maxsize=None)",
				"def blob(n): return bytearray(n)",
				"class Holder:",
				"    @staticmethod",
				"    @functools.cache",
				"    def make(n): return bytearray(n)",
				"blob(1 << 20); Holder.make(1 << 20); fnmatch.fnmatch('a', '*')",
			),
		);
		expect(defined.exitCode).toBe(0);
		const sizes = async () =>
			(await k.run("print(blob.cache_info().currsize, Holder.make.cache_info().currsize)")).output.trim();

		const measured = await k.kernel.memory({ timeoutMs: 10_000 });
		expect(measured?.footprintBytes).toBeGreaterThan(1 << 20);
		expect(measured?.released).toBeUndefined();
		expect(await sizes()).toBe("1 1");

		const released = await k.kernel.memory({ releaseAboveBytes: 0, timeoutMs: 10_000 });
		expect(released?.released?.caches).toBe(2);
		expect(await sizes()).toBe("0 0");
		// Library caches are not the session's to drop.
		expect((await k.run("print(fnmatch._compile_pattern.cache_info().currsize > 0)")).output.trim()).toBe("True");
	});

	it("coordinates concurrent async tool calls through a kernel-global lock, and cancelling one releases it", async () => {
		await using k = await startKernel();
		const defined = await k.run(
			lines(
				"import threading",
				"GATE = asyncio.Lock()",
				"HELD = threading.Event()",
				"@tool",
				"async def gated(n: int) -> int:",
				"    async with GATE:",
				"        await asyncio.sleep(0.2)",
				"    return n",
				"@tool",
				"async def hold() -> str:",
				"    async with GATE:",
				"        HELD.set()",
				"        await asyncio.sleep(30)",
				"    return 'held'",
				"@tool",
				"def wait_held() -> bool:",
				"    return HELD.wait(5)",
			),
		);
		expect(defined.exitCode).toBe(0);
		const gated = (n: number) =>
			k.kernel.invokeTool({ op: "call", name: "gated", args: { n } }, { timeoutMs: 2_000 });
		// Subagents call tools in parallel: the waiter must be woken when the holder releases GATE.
		expect((await Promise.all([gated(1), gated(2)])).map(call => call.reply)).toEqual([
			{ ok: true, value: 1 },
			{ ok: true, value: 2 },
		]);
		// An interrupted subagent abandons `hold`; its coroutine must not keep GATE for 30s.
		const controller = new AbortController();
		const held = k.kernel.invokeTool({ op: "call", name: "hold", args: {} }, { signal: controller.signal });
		expect((await k.kernel.invokeTool({ op: "call", name: "wait_held", args: {} })).reply).toEqual({
			ok: true,
			value: true,
		});
		controller.abort();
		expect((await held).cancelled).toBe(true);
		expect((await gated(7)).reply).toEqual({ ok: true, value: 7 });
	});

	it("runs cells: rebound helper names, top-level await across cells, tracebacks without runner frames, %pwd", async () => {
		await using k = await startKernel();
		const rebound = await k.run(
			lines(
				"async def resolve_value():",
				"    return 'preserved'",
				"completion = lambda value: value",
				"completion(await resolve_value())",
			),
		);
		expect(rebound.exitCode).toBe(0);
		expect(rebound.output).toContain("preserved");

		const awaited = await k.run(lines("import asyncio", "x = await asyncio.sleep(0, result=21)", "x * 2"));
		expect(awaited.output).toContain("42");
		expect((await k.run("x + 1")).output).toContain("22");

		const raised = await k.run("raise ValueError('boom')");
		expect(raised.exitCode).toBe(1);
		expect(raised.output).toContain("ValueError");
		expect(raised.output).toContain("boom");
		expect(raised.output).toMatch(/File "<cell(-\d+)?>"/);
		expect(raised.output).not.toContain("_exec_source_async");

		const syntax = await k.run('echo "hi"');
		expect(syntax.exitCode).toBe(1);
		expect(syntax.output).toContain("SyntaxError");
		expect(syntax.output).toMatch(/File "<cell(-\d+)?>"/);
		// Caret display only — no stack header, no runner machinery.
		expect(syntax.output).not.toContain("Traceback (most recent call last");
		expect(syntax.output).not.toContain("_compile_source");

		// %pwd returns the cwd; macOS may resolve /var to /private/var, so check by basename.
		expect((await k.run("%pwd")).output).toContain(path.basename(k.dir));
	});

	const longDict =
		"{'seed': 18446744073709551615, 'nested': [9007199254740991, 9007199254740992, -9007199254740992, True]}";
	const jsonValue = { items: Array.from({ length: 30 }, (_, i) => i) };
	const jsonText = JSON.stringify(jsonValue);
	const longJson = `{'items': [${jsonValue.items.join(", ")}]}`;
	const displayCases: [string, string, string, EvalDisplayOutput[]][] = [
		[
			"a long trailing dict echoes as text plus a JSON view with unsafe integers as decimal strings",
			longDict,
			`${longDict}\n`,
			[
				{
					type: "view",
					text: longDict,
					view: {
						kind: "json",
						value: {
							seed: "18446744073709551615",
							nested: [9007199254740991, "9007199254740992", "-9007199254740992", true],
						},
					},
				},
			],
		],
		[
			"a printed short structure is a small view of its print site; an echoed one is text only",
			"print({'a': 1})\n[1, 2]",
			"{'a': 1}\n[1, 2]\n",
			[
				{
					type: "view",
					text: "{'a': 1}",
					view: { kind: "json", value: { a: 1 } },
					site: expect.stringMatching(/:1$/),
					small: true,
				},
			],
		],
		[
			"JSON text prints as text plus a JSON view, other long strings as text only",
			`print(${JSON.stringify(jsonText)})\nprint('{' + 'x' * 100)`,
			`${jsonText}\n{${"x".repeat(100)}\n`,
			[
				{
					type: "view",
					text: jsonText,
					view: { kind: "json", value: jsonValue },
					site: expect.stringMatching(/:1$/),
				},
			],
		],
		[
			"a print keeps only a view ending its line alone, a label before it",
			lines(
				`d = ${JSON.stringify(jsonValue)}`,
				"print('rows:', d)",
				"print(d, 'total')",
				"print(d, d)",
				"print(d, d, sep='\\n')",
			),
			`rows: ${longJson}\n${longJson} total\n${longJson} ${longJson}\n${longJson}\n${longJson}\n`,
			[2, 5, 5].map(line => ({
				type: "view",
				text: longJson,
				view: { kind: "json", value: jsonValue },
				site: expect.stringMatching(new RegExp(`:${line}$`)),
			})),
		],
		[
			"an image dict prints as a placeholder and emits the image with its metadata",
			"print('see', {'type': 'image', 'mimeType': 'image/png', 'data': b'png-bytes', 'detail': 'low'})",
			"see <image image/png>\n",
			[{ type: "image", mimeType: "image/png", data: Buffer.from("png-bytes").toString("base64"), detail: "low" }],
		],
		[
			"Markdown objects print as their source with a markdown view",
			lines("class Note:", "    def _repr_markdown_(self):", "        return '# Title'", "print(Note())"),
			"# Title\n",
			[
				{
					type: "view",
					text: "# Title",
					view: { kind: "markdown", text: "# Title" },
					site: expect.stringMatching(/:4$/),
				},
			],
		],
	];
	it.each(displayCases)("%s", async (_, code, output, displayOutputs) => {
		await using k = await startKernel({ cwd: PROJECT_CWD });
		const result = await k.run(code);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(output);
		expect(result.displayOutputs).toEqual(displayOutputs);
	});

	it.skipIf(!HAS_PANDAS)(
		"prints a DataFrame as its text with a matching table view, eliding truncated rows",
		async () => {
			await using k = await startKernel({ cwd: PROJECT_CWD });
			const result = await k.run(
				lines(
					"import pandas as pd",
					"df = pd.DataFrame({'n': [1, 2], 'name': ['a', 'b']})",
					"print(df)",
					"print(df, file=__import__('sys').stderr)",
				),
			);
			expect(result.exitCode).toBe(0);
			const text = "   n name\n0  1    a\n1  2    b";
			expect(result.output).toBe(`${text}\n${text}\n`);
			expect(result.displayOutputs).toEqual([
				{
					type: "view",
					text,
					view: {
						kind: "table",
						columns: [{ head: "", numeric: true }, { head: "n", numeric: true }, { head: "name" }],
						rows: [
							["0", "1", "a"],
							["1", "2", "b"],
						],
					},
					site: expect.stringMatching(/:3$/),
				},
			]);

			// Truncated frames elide rows like pandas' own repr.
			const long = await k.run("pd.DataFrame({'x': range(100)})");
			const view = long.displayOutputs.find(output => output.type === "view");
			const rows = view?.type === "view" && view.view.kind === "table" ? view.view.rows : [];
			const row = (i: number) => [String(i), String(i)];
			expect(rows).toEqual([0, 1, 2, 3, 4].map(row).concat([["…", "…"]], [95, 96, 97, 98, 99].map(row)));
		},
	);

	it.skipIf(!HAS_MATPLOTLIB)("captures one PNG per figure: printed before close, or echoed while open", async () => {
		await using k = await startKernel({ cwd: PROJECT_CWD });
		const images = (result: { displayOutputs: { type: string }[] }) =>
			result.displayOutputs.filter(output => output.type === "image");
		const printed = await k.run(
			lines(
				"import matplotlib.pyplot as plt",
				"fig, ax = plt.subplots()",
				"ax.plot([0, 1], [0, 1])",
				"print(fig)",
				"plt.close(fig)",
			),
		);
		expect(printed.exitCode).toBe(0);
		expect(images(printed)).toEqual([expect.objectContaining({ mimeType: "image/png" })]);
		expect(printed.output).toContain("Figure(");

		const echoed = await k.run(lines("fig, ax = plt.subplots()", "ax.plot([0, 1], [1, 0])", "fig"));
		expect(echoed.exitCode).toBe(0);
		expect(images(echoed)).toHaveLength(1);
	});
});
