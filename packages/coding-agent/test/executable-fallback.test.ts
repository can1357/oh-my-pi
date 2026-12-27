import * as fs from "node:fs";
import * as path from "node:path";
import * as utils from "@oh-my-pi/pi-utils";
import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	resolveCliEntryCmd,
	resolveExecutablePath,
	resolveRestartCmd,
	resolveWorkerSpawnCmd,
} from "../src/subprocess/worker-client";

describe("executable fallback on unlinked binary", () => {
	const originalExecPathDesc = Object.getOwnPropertyDescriptor(process, "execPath");
	const originalArgv0Desc = Object.getOwnPropertyDescriptor(process, "argv0");

	afterEach(() => {
		vi.restoreAllMocks();
		if (originalExecPathDesc) {
			Object.defineProperty(process, "execPath", originalExecPathDesc);
		}
		if (originalArgv0Desc) {
			Object.defineProperty(process, "argv0", originalArgv0Desc);
		}
	});

	function setProcessProp(prop: "execPath" | "argv0", value: string): void {
		Object.defineProperty(process, prop, {
			value,
			writable: true,
			enumerable: true,
			configurable: true,
		});
	}

	const root = process.platform === "win32" ? "C:" : "";
	const running = `${root}/opt/Cellar/omp/18.1.8/bin/omp`;
	const launcher = `${root}/opt/bin/omp`;
	const fromPath = `${root}/usr/local/bin/omp`;
	const custom = `${root}/usr/local/bin/my-omp`;

	function stubLaunch(argv0: string, executable: string[], commands: Record<string, string> = {}, compiled = true) {
		setProcessProp("execPath", running);
		setProcessProp("argv0", argv0);
		vi.spyOn(utils, "isCompiledBinary").mockReturnValue(compiled);
		vi.spyOn(utils, "isExecutable").mockImplementation(file => executable.includes(file));
		return vi.spyOn(utils, "$which").mockImplementation(name => commands[name] ?? null);
	}

	it.each<[string, string, string[], Record<string, string>, string]>([
		["healthy binary", "omp", [running], {}, running],
		["absolute launcher", launcher, [launcher, fromPath], { omp: fromPath }, launcher],
		["non-executable launcher", launcher, [fromPath], { omp: fromPath }, fromPath],
		["generic PATH fallback", "omp", [fromPath], { omp: fromPath }, fromPath],
		["custom launch name", "my-omp", [custom], { "my-omp": custom }, custom],
		["no fallback candidate", "omp", [], {}, running],
	])("selects the entry point and worker binary for %s", (_case, argv0, executable, commands, expected) => {
		const which = stubLaunch(argv0, executable, commands);
		expect(resolveCliEntryCmd()).toEqual([expected]);
		expect(resolveWorkerSpawnCmd("__omp_worker_test")).toEqual({ cmd: [expected, "__omp_worker_test"] });
		if (executable.includes(running)) expect(which).not.toHaveBeenCalled();
	});

	it("does not resolve a relative argv0 against the current directory", () => {
		stubLaunch("./omp", [path.resolve("./omp")]);
		expect(resolveExecutablePath()).toBe(running);
	});

	it("does not look up a Windows drive-relative argv0 as a bare command", () => {
		const which = stubLaunch("C:omp", []);
		expect(resolveExecutablePath()).toBe(running);
		expect(which.mock.calls.map(([name]) => name)).toEqual(["omp"]);
	});

	it("does not perform fallback lookup for a noncompiled process", () => {
		const which = stubLaunch("omp", [], { omp: fromPath }, false);
		expect(resolveExecutablePath()).toBe(running);
		expect(which).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform !== "linux")(
		"spawns a sameBuild worker from the running build, not the one renamed over the binary",
		() => {
			using dir = utils.TempDir.createSync("omp-worker-running-build-");
			const omp = path.join(dir.path(), "omp");
			const upgrade = path.join(dir.path(), "omp.new");
			// A private copy of this runtime stands in for the running compiled omp.
			fs.copyFileSync(process.execPath, omp);
			fs.writeFileSync(upgrade, "#!/bin/sh\necho installed build\n", { mode: 0o755 });
			const probe = `import { resolveWorkerSpawnCmd } from ${JSON.stringify(path.join(import.meta.dir, "../src/subprocess/worker-client"))};
const [intact] = resolveWorkerSpawnCmd("__omp_worker_probe", { sameBuild: true }).cmd;
console.log("intact:" + (intact === process.execPath));
require("node:fs").renameSync(${JSON.stringify(upgrade)}, ${JSON.stringify(omp)});
const [exe] = resolveWorkerSpawnCmd("__omp_worker_probe", { sameBuild: true }).cmd;
process.stdout.write(Bun.spawnSync([exe, "-e", "console.log('running build')"]).stdout);`;
			const result = Bun.spawnSync([omp, "-e", probe], { env: { ...Bun.env, PI_COMPILED: "1" } });
			expect(result.stdout.toString().trim().split("\n")).toEqual(["intact:true", "running build"]);
		},
		30_000,
	);

	it.skipIf(process.platform === "win32")(
		"restarts through the upgraded launcher when the old keg is still installed",
		() => {
			stubLaunch("omp", [running, launcher], { omp: launcher });
			expect(resolveRestartCmd()).toEqual([launcher]);
			expect(resolveCliEntryCmd()).toEqual([running]);
			expect(resolveWorkerSpawnCmd("__omp_worker_test")).toEqual({ cmd: [running, "__omp_worker_test"] });
		},
	);

	it("restarts a build started by path as itself, not as another omp on PATH", () => {
		stubLaunch(running, [running, launcher], { omp: launcher });
		expect(resolveRestartCmd()).toEqual([running]);
	});

	it.skipIf(process.platform === "win32")(
		"restarts through the stable launcher, not the versioned build it resolves to",
		() => {
			using dir = utils.TempDir.createSync("omp-versioned-launcher-");
			const build = path.join(dir.path(), "installs", "19.4.2", "omp");
			const latest = path.join(dir.path(), "installs", "latest");
			fs.mkdirSync(path.dirname(build), { recursive: true });
			fs.writeFileSync(build, "", { mode: 0o755 });
			fs.symlinkSync("19.4.2", latest);
			const onPath = path.join(latest, "omp");
			setProcessProp("execPath", build);
			setProcessProp("argv0", "omp");
			vi.spyOn(utils, "isCompiledBinary").mockReturnValue(true);
			vi.spyOn(utils, "$which").mockImplementation(name => (name === "omp" ? onPath : null));
			expect(resolveRestartCmd()).toEqual([onPath]);
		},
	);

	it.skipIf(process.platform === "win32")(
		"relaunches a source run on the build its launcher symlink now names, even with a minimal PATH",
		() => {
			using dir = utils.TempDir.createSync("omp-dev-launcher-");
			const home = path.join(dir.path(), "home");
			const devLauncher = path.join(dir.path(), "bin", "omp");
			const bun = path.join(home, ".bun", "bin", "bun");
			for (const parent of [path.dirname(devLauncher), path.dirname(bun)]) fs.mkdirSync(parent, { recursive: true });
			fs.symlinkSync(process.execPath, bun);
			// The launcher must forward the terminal token to the CLI, but not to its shell helpers.
			fs.writeFileSync(
				path.join(path.dirname(bun), "readlink"),
				'#!/bin/sh\n[ -z "$OSC7577_TOKEN" ] || exit 1\nexec /usr/bin/readlink "$@"\n',
				{ mode: 0o755 },
			);
			// Stands in for the CLI: reports what /restart would run and what a program omp starts inherits.
			const probe = `import * as fs from "node:fs";
import { resolveCliEntryCmd, resolveRestartCmd } from ${JSON.stringify(path.join(import.meta.dir, "../src/subprocess/worker-client"))};
import { relayLauncherHeldByAnother, writeRelayNativeHost } from ${JSON.stringify(path.join(import.meta.dir, "../src/tools/browser/relay/native-host-manifest"))};
if (process.env.OSC7577_TOKEN !== "test-resume") throw Error("missing resume token");
const restart = resolveRestartCmd();
const options = { home: process.env.HOME, dir: process.env.HOME + "/relay" };
await writeRelayNativeHost([], options);
const host = await Bun.file(options.dir + "/native-host").text();
if (!host.includes("cli.ts") || await relayLauncherHeldByAnother(options.dir)) throw Error("wrong native host command");
const printEnv = "process.stdout.write(JSON.stringify([process.env.OMP_DEV_LAUNCHER ?? null, process.env.PATH]))";
const child = JSON.parse(Bun.spawnSync([process.execPath, "-e", printEnv], { env: Bun.env }).stdout.toString());
fs.rmSync(${JSON.stringify(devLauncher)});
const withoutLauncher = Bun.deepEquals(resolveRestartCmd(), resolveCliEntryCmd());
console.log(JSON.stringify({ build: import.meta.path.split("/").at(-3), restart, child, withoutLauncher }));`;
			for (const build of ["old", "new"]) {
				for (const script of ["omp", "omp.ts"]) {
					const copy = path.join(dir.path(), build, "scripts", script);
					fs.mkdirSync(path.dirname(copy), { recursive: true });
					fs.copyFileSync(path.join(import.meta.dir, "../scripts", script), copy);
				}
				fs.symlinkSync(
					path.join(import.meta.dir, "../../../node_modules"),
					path.join(dir.path(), build, "node_modules"),
				);
				fs.mkdirSync(path.join(dir.path(), build, "src"));
				fs.writeFileSync(path.join(dir.path(), build, "src", "cli.ts"), probe);
			}
			const launch = (build: string, cmd: string[], PATH: string) => {
				fs.symlinkSync(path.join(dir.path(), build, "scripts", "omp"), devLauncher);
				const run = Bun.spawnSync(cmd, { cwd: home, env: { HOME: home, PATH, OSC7577_TOKEN: "test-resume" } });
				expect(run.exitCode).toBe(0);
				expect(run.stderr.toString()).toBe("");
				return JSON.parse(run.stdout.toString());
			};

			const fullPath = `${path.dirname(bun)}:/usr/bin:/bin`;
			const first = launch("old", [devLauncher], fullPath);
			expect(first).toEqual({
				build: "old",
				restart: [devLauncher],
				child: [null, fullPath],
				withoutLauncher: true,
			});
			expect(launch("new", first.restart, "/usr/bin:/bin")).toEqual({
				build: "new",
				restart: [devLauncher],
				child: [null, "/usr/bin:/bin"],
				withoutLauncher: true,
			});

			// Dropping the first PATH entry would expose an older Bun. The saved
			// direct command must still run on the original Bun with that reduced PATH.
			const otherBun = path.join(dir.path(), "other", "bun");
			fs.mkdirSync(path.dirname(otherBun));
			fs.writeFileSync(otherBun, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
			const reduced = `${path.dirname(otherBun)}:/usr/bin:/bin`;
			const ambiguous = launch("old", [devLauncher], `${path.dirname(bun)}:${reduced}`);
			expect(ambiguous.restart.at(-1)).toBe(resolveCliEntryCmd().at(-1));
			const restored = Bun.spawnSync([...ambiguous.restart, "--version"], {
				cwd: home,
				env: { HOME: home, PATH: reduced },
			});
			expect(restored.exitCode).toBe(0);

			// Inverse case: a PATH with no bun would pick a different fallback.
			fs.renameSync(bun, otherBun);
			fs.writeFileSync(bun, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
			const mixed = launch("old", [devLauncher], `${path.dirname(otherBun)}:/usr/bin:/bin`);
			expect(mixed.restart.at(-1)).toBe(resolveCliEntryCmd().at(-1));
		},
		30_000,
	);

	// cmd.exe runs `omp` from the current directory before PATH and passes argv0 as typed, so on
	// Windows a bare argv0 cannot say which copy is running.
	it.skipIf(process.platform !== "win32")("restarts a bare-named Windows launch as itself", () => {
		stubLaunch("omp", [running, launcher], { omp: launcher });
		expect(resolveRestartCmd()).toEqual([running]);
	});
});
