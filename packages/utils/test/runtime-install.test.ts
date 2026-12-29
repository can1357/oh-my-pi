import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as Module from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import {
	type BunRunResult,
	type EnsureRuntimeInstalledOptions,
	ensureRuntimeInstalled,
	installRuntimeModuleResolver,
	type RuntimeInstallSpec,
	resolveRuntimeModule,
	runAsBun,
	splitBareSpecifier,
	writeRuntimeManifest,
} from "../src/runtime-install";
import { waitForReadyFile } from "./helpers/Uutils2";

const tempDirs: string[] = [];
const resolverUninstalls: Array<() => void> = [];

afterEach(async () => {
	// Restore the process-wide module resolver first: a leaked patch breaks
	// `createRequire` relative requires for every later test file (Bun invokes
	// a JS `_resolveFilename` override with `parent === undefined`).
	for (const uninstall of resolverUninstalls.splice(0)) uninstall();
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

interface ResolveFilenameModule {
	_resolveFilename(request: string, parent: unknown, isMain: boolean, options?: unknown): string;
}

const moduleWithResolver = Module as unknown as { default?: ResolveFilenameModule } & ResolveFilenameModule;
const resolver = moduleWithResolver.default ?? moduleWithResolver;

async function tempDir() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-install-"));
	tempDirs.push(root);
	return root;
}

/** SIGKILL is synchronous, but the status can still read Running for a moment under load. */
async function runningAfter(pid: number, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	let status = Process.fromPid(pid)?.status();
	while (status === ProcessStatus.Running && Date.now() < deadline) {
		await Bun.sleep(10);
		status = Process.fromPid(pid)?.status();
	}
	return status === ProcessStatus.Running;
}

async function makeNodeModules(packages: Record<string, { manifest: Record<string, unknown>; files: string[] }>) {
	const root = await tempDir();
	const nodeModules = path.join(root, "node_modules");
	for (const name in packages) {
		const pkg = packages[name];
		const pkgDir = path.join(nodeModules, ...name.split("/"));
		await Bun.write(path.join(pkgDir, "package.json"), JSON.stringify({ name, ...pkg.manifest }));
		for (const file of pkg.files) {
			await Bun.write(path.join(pkgDir, file), "");
		}
	}
	return nodeModules;
}

test.each([
	["fastembed", "fastembed", undefined],
	["tar/lib/extract", "tar", "lib/extract"],
	["@anush008/tokenizers", "@anush008/tokenizers", undefined],
	["@huggingface/transformers/types", "@huggingface/transformers", "types"],
] as const)("splits the bare specifier %s", (request, packageName, subpath) => {
	expect(splitBareSpecifier(request)).toEqual({ packageName, subpath });
});

test("resolves runtime-installed entries through require exports, main, or index.js (Bun #1763)", async () => {
	const nodeModules = await makeNodeModules({
		fastembed: {
			manifest: {
				exports: { ".": { import: { default: "./esm.js" }, require: { default: "./cjs.js" } } },
				main: "./fallback.js",
			},
			files: ["esm.js", "cjs.js", "fallback.js"],
		},
		"@anush008/tokenizers": { manifest: { main: "binding.node" }, files: ["binding.node"] },
		"onnxruntime-node": { manifest: { main: "dist/index" }, files: ["dist/index.js"] },
		"onnxruntime-common": { manifest: { main: "dist" }, files: ["dist/index.js"] },
		mapped: { manifest: { exports: { "./util": { require: "./lib/util.cjs" } } }, files: ["lib/util.cjs"] },
		plain: { manifest: {}, files: ["index.js", "lib/helper.js"] },
		"esm-only": { manifest: { exports: { ".": { import: "./index.mjs" } } }, files: ["index.mjs"] },
	});
	for (const [request, result] of [
		["fastembed", "fastembed/cjs.js"],
		["@anush008/tokenizers", "@anush008/tokenizers/binding.node"],
		["onnxruntime-node", "onnxruntime-node/dist/index.js"],
		["onnxruntime-common", "onnxruntime-common/dist/index.js"],
		["mapped/util", "mapped/lib/util.cjs"],
		["plain/lib/helper", "plain/lib/helper.js"],
		["plain", "plain/index.js"],
		["missing", null],
		["esm-only", null],
	] as const) {
		expect(resolveRuntimeModule(nodeModules, request), request).toBe(result && path.join(nodeModules, result));
	}
});

describe("installRuntimeModuleResolver", () => {
	test("keeps runtime-parent bare requests inside the runtime cache", async () => {
		const nodeModules = await makeNodeModules({
			"@huggingface/transformers": {
				manifest: { main: "dist/transformers.node.cjs" },
				files: ["dist/transformers.node.cjs"],
			},
			"kokoro-js": {
				manifest: { main: "dist/kokoro.cjs" },
				files: ["dist/kokoro.cjs"],
			},
		});
		const runtimeDir = path.dirname(nodeModules);
		const sharpStub = path.join(runtimeDir, "sharp-stub.cjs");
		await Bun.write(sharpStub, "module.exports = {};\n");

		resolverUninstalls.push(
			installRuntimeModuleResolver({ runtimeNodeModules: nodeModules, stubs: { sharp: sharpStub } }),
		);

		const runtimeParent = { filename: path.join(nodeModules, "kokoro-js", "dist", "kokoro.cjs") };
		expect(resolver._resolveFilename("@huggingface/transformers", runtimeParent, false)).toBe(
			path.join(nodeModules, "@huggingface", "transformers", "dist", "transformers.node.cjs"),
		);
		expect(resolver._resolveFilename("sharp", runtimeParent, false)).toBe(sharpStub);
	});

	test("corrects a stock hit and a runtime-parent miss when the cache is reached through a symlink", async () => {
		// Reaching the fastembed runtime cache through a link (Windows junction,
		// a home directory redirected onto another volume) used to skip the
		// stock-hit correction, so a compiled binary loaded `@huggingface/hub`'s
		// root `index.ts` instead of its `dist` entry and died on that TS
		// source's transitive `@huggingface/xetchunk-wasm` import (#13034).
		const nodeModules = await makeNodeModules({
			"@huggingface/hub": {
				manifest: { exports: { ".": { require: "./dist/index.js" } }, main: "./dist/index.js" },
				files: ["index.ts", "dist/index.js"],
			},
			fastembed: {
				manifest: { main: "lib/cjs/index.js" },
				files: ["lib/cjs/index.js"],
			},
			"@anush008/tokenizers": {
				manifest: { main: "index.js" },
				files: ["index.js"],
			},
		});
		const linkedRuntimeDir = `${path.dirname(nodeModules)}-link`;
		await fs.symlink(path.dirname(nodeModules), linkedRuntimeDir, "junction");
		tempDirs.push(linkedRuntimeDir);
		const linkedNodeModules = path.join(linkedRuntimeDir, "node_modules");
		const realNodeModules = await fs.realpath(nodeModules);

		const pristine = resolver._resolveFilename;
		// Stand in for the compiled-binary resolver: it ignores `exports`/`main`
		// for real-FS packages (Bun #1763) and reports realpath-resolved paths.
		resolver._resolveFilename = (request: string): string => {
			if (request !== "@huggingface/hub") throw new Error(`Cannot find module '${request}'`);
			return path.join(realNodeModules, "@huggingface", "hub", "index.ts");
		};

		const uninstall = installRuntimeModuleResolver({ runtimeNodeModules: linkedNodeModules });
		try {
			// Bun reports the requesting module realpath-resolved, so the parent
			// lands outside the registered (linked) root as a plain string.
			const fastembedParent = { filename: path.join(realNodeModules, "fastembed", "lib", "cjs", "index.js") };
			expect(resolver._resolveFilename("@huggingface/hub", fastembedParent, false)).toBe(
				path.join(linkedNodeModules, "@huggingface", "hub", "dist", "index.js"),
			);
			expect(resolver._resolveFilename("@anush008/tokenizers", fastembedParent, false)).toBe(
				path.join(linkedNodeModules, "@anush008", "tokenizers", "index.js"),
			);
		} finally {
			uninstall();
			resolver._resolveFilename = pristine;
		}
	});

	test("uninstall restores the stock resolver and createRequire relative requires", async () => {
		const root = await tempDir();
		await Bun.write(path.join(root, "config.cjs"), 'module.exports = { value: "config-ok" };');
		const runtimeNodeModules = path.join(root, "runtime", "node_modules");
		const require = Module.createRequire(path.join(root, "entry.mjs"));

		const pristine = resolver._resolveFilename;

		const uninstall = installRuntimeModuleResolver({ runtimeNodeModules });
		expect(resolver._resolveFilename).not.toBe(pristine);
		uninstall();
		expect(resolver._resolveFilename).toBe(pristine);

		expect(require("./config.cjs")).toEqual({ value: "config-ok" });
	});
});

describe("writeRuntimeManifest", () => {
	async function readManifest(install: RuntimeInstallSpec) {
		const dir = await tempDir();
		await writeRuntimeManifest(dir, install);
		return JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8")) as Record<string, unknown>;
	}

	test("emits overrides so a transitive pin is forced across the runtime tree", async () => {
		const manifest = await readManifest({
			dependencies: { "kokoro-js": "1.2.1" },
			overrides: { "onnxruntime-node": "1.26.0" },
			trustedDependencies: ["onnxruntime-node"],
		});
		expect(manifest.dependencies).toEqual({ "kokoro-js": "1.2.1" });
		expect(manifest.overrides).toEqual({ "onnxruntime-node": "1.26.0" });
		expect(manifest.trustedDependencies).toEqual(["onnxruntime-node"]);
	});

	test("omits overrides when none are provided or the map is empty", async () => {
		const without = await readManifest({ dependencies: { "kokoro-js": "1.2.1" } });
		expect("overrides" in without).toBe(false);
		const empty = await readManifest({ dependencies: { "kokoro-js": "1.2.1" }, overrides: {} });
		expect("overrides" in empty).toBe(false);
	});
});

test("times out an install while the package download is stalled", async () => {
	const cwd = await tempDir();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			await Bun.sleep(1_000);
			return new Response(null, { status: 404 });
		},
	});
	try {
		await writeRuntimeManifest(cwd, { dependencies: { fixture: new URL("fixture.tgz", server.url).href } });
		const result = await runAsBun(["install", "--cwd", cwd, "--production"], { timeoutMs: 150 });
		expect(result.timedOut).toBe(true);
	} finally {
		await server.stop(true);
	}
});

test("terminates descendant processes before returning on timeout", async () => {
	const cwd = await tempDir();
	const pidFile = path.join(cwd, "child.pid");
	const script = [
		'const fs = require("node:fs");',
		'const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "inherit", stderr: "inherit" });',
		// The deadline passes as soon as pidFile exists. Publish it only after the PID is fully written.
		`const pidFile = ${JSON.stringify(pidFile)};`,
		'fs.writeFileSync(pidFile + ".tmp", String(child.pid));',
		'fs.renameSync(pidFile + ".tmp", pidFile);',
		"setInterval(() => {}, 1000);",
	].join("\n");
	// Hold only the run's deadline until the descendant exists. Fake timers would also freeze the
	// kill sweep's own sleeps, which start inside the deadline's callback.
	const timeoutMs = 400;
	const deadline = Promise.withResolvers<() => void>();
	const schedule = globalThis.setTimeout;
	const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
		callback: (...args: unknown[]) => void,
		delay?: number,
		...args: unknown[]
	) => {
		if (delay !== timeoutMs) return schedule(callback, delay, ...args);
		deadline.resolve(() => callback(...args));
		return schedule(() => {}, 0);
	}) as typeof globalThis.setTimeout);
	let result: BunRunResult;
	try {
		const run = runAsBun(["-e", script], { cwd, timeoutMs });
		const expire = await deadline.promise;
		while (!(await Bun.file(pidFile).exists())) await Bun.sleep(5);
		expire();
		result = await run;
	} finally {
		setTimeoutSpy.mockRestore();
	}
	expect(result.timedOut).toBe(true);
	const childPid = Number(await Bun.file(pidFile).text());
	expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
	// Under load the kill can still be pending when runAsBun returns. Poll for the exit like the ptree tests.
	expect(await runningAfter(childPid, 2_000)).toBe(false);
});

test("terminates a running install's tree when the process quits", async () => {
	const cwd = await tempDir();
	const pidFile = path.join(cwd, "child.pid");
	const script = [
		'const fs = require("node:fs");',
		'const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdout: "inherit", stderr: "inherit" });',
		// The host quits as soon as pidFile exists. Publish it only after the PID is fully written.
		`const pidFile = ${JSON.stringify(pidFile)};`,
		'fs.writeFileSync(pidFile + ".tmp", String(child.pid));',
		'fs.renameSync(pidFile + ".tmp", pidFile);',
		"setInterval(() => {}, 1000);",
	].join("\n");
	// The host starts the run, then quits mid-run the way Ctrl-C does once the detached child cannot see it.
	const host = [
		`import * as postmortem from ${JSON.stringify(path.join(import.meta.dir, "../src/postmortem"))};`,
		`import { runAsBun } from ${JSON.stringify(path.join(import.meta.dir, "../src/runtime-install"))};`,
		`void runAsBun(["-e", ${JSON.stringify(script)}], { cwd: ${JSON.stringify(cwd)} });`,
		`while (!(await Bun.file(${JSON.stringify(pidFile)}).exists())) await Bun.sleep(5);`,
		"await postmortem.quit(0);",
	].join("\n");
	const hostFile = path.join(cwd, "host.ts");
	await Bun.write(hostFile, host);
	const child = Bun.spawn([process.execPath, hostFile], { stdout: "ignore", stderr: "pipe" });
	await waitForReadyFile(pidFile, child);
	expect(await child.exited).toBe(0);
	const childPid = Number(await Bun.file(pidFile).text());
	expect(Number.isInteger(childPid) && childPid > 0).toBe(true);
	expect(await runningAfter(childPid, 2_000)).toBe(false);
});

// #10120: process crashes and legacy mkdir locks must not wedge later installs.
describe("ensureRuntimeInstalled install lock", () => {
	const probe = "omp-runtime-fixture";

	async function fixture() {
		const root = await tempDir();
		const src = path.join(root, "dependency");
		const spec = `file:${src}`;
		const runtimeDir = path.join(root, "cache", "runtime");
		await Bun.write(path.join(src, "package.json"), JSON.stringify({ name: probe, version: "1.0.0" }));
		return {
			runtimeDir,
			spec,
			lock: `${runtimeDir}.lock`,
			installed: Bun.file(path.join(runtimeDir, "node_modules", probe, "package.json")),
			install(options: Partial<EnsureRuntimeInstalledOptions> = {}) {
				return ensureRuntimeInstalled({
					runtimeDir,
					install: { dependencies: { [probe]: spec } },
					probePackage: probe,
					lockAttempts: 8,
					lockSleepMs: 50,
					...options,
				});
			},
		};
	}

	test("reclaims a stale legacy .lock directory and reserves it during install", async () => {
		const { install, lock, installed } = await fixture();
		await fs.mkdir(lock, { recursive: true });
		const stale = new Date(Date.now() - 60 * 60_000);
		await fs.utimes(lock, stale, stale);
		let reserved = false;
		await install({
			onPhase: phase => {
				if (phase !== "download") return;
				expect(() => fsSync.mkdirSync(lock)).toThrow();
				reserved = true;
			},
		});
		expect(reserved).toBe(true);
		expect(await installed.exists()).toBe(true);
		await expect(fs.stat(lock)).rejects.toThrow();
	}, 15_000);

	test("waits for a live legacy .lock owner even after exhausting retries", async () => {
		const { install, lock, installed } = await fixture();
		await fs.mkdir(lock, { recursive: true });
		const sleepMs = 40;
		const pending = install({ lockAttempts: 3, lockSleepMs: sleepMs });
		await Bun.sleep(sleepMs * 8);
		expect((await fs.stat(lock)).isDirectory()).toBe(true);
		expect(await installed.exists()).toBe(false);
		await fs.rm(lock, { recursive: true, force: true });
		await pending;
		expect(await installed.exists()).toBe(true);
		await expect(fs.stat(lock)).rejects.toThrow();
	}, 15_000);

	test("a crashed installer does not wedge a later install", async () => {
		const { runtimeDir, spec, lock, installed, install } = await fixture();
		await fs.mkdir(path.dirname(runtimeDir), { recursive: true });
		const readyPath = `${runtimeDir}.holder-ready`;
		// Enter the real ensureRuntimeInstalled critical section, including its
		// legacy namespace reservation, then die before bun install starts.
		const holder = Bun.spawn(
			[
				process.execPath,
				path.join(import.meta.dir, "fixtures/runtime-install-holder.ts"),
				runtimeDir,
				spec,
				readyPath,
			],
			{
				cwd: path.resolve(import.meta.dir, "../../.."),
				env: { HOME: process.env.HOME ?? "", PATH: process.env.PATH ?? "" },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			},
		);

		try {
			await waitForReadyFile(readyPath, holder);
			expect((await fs.stat(lock)).isFile()).toBe(true);

			holder.kill("SIGKILL");
			await holder.exited;

			await install({ lockAttempts: 20 });
			expect(await installed.exists()).toBe(true);
			await expect(fs.stat(lock)).rejects.toThrow();
		} finally {
			if (holder.exitCode === null) {
				holder.kill("SIGKILL");
				await holder.exited;
			}
		}
	}, 20_000);

	// #21740: concurrent callers must not double-install, and the in-lock
	// completeness check must probe freshly rather than reusing the pre-lock
	// (stale) probe result — a waiter that saw an incomplete tree before taking
	// the lock must re-probe after the lock holder finished installing.
	test("two concurrent callers install exactly once", async () => {
		const { install } = await fixture();
		const phases: Array<{ caller: number; phase: string }> = [];
		const [a, b] = await Promise.all([
			install({ onPhase: phase => phases.push({ caller: 1, phase }) }),
			install({ onPhase: phase => phases.push({ caller: 2, phase }) }),
		]);
		expect(a).toBe(b);
		expect(phases.filter(entry => entry.phase === "download")).toHaveLength(1);
		expect(phases.filter(entry => entry.phase === "done")).toHaveLength(1);
	}, 20_000);

	test("probes every listed package before trusting a partial install", async () => {
		const { runtimeDir, spec, install, installed } = await fixture();
		// Simulate an install that got partway: the first probe package is
		// present but the second is missing — the install must rerun and
		// materialize the missing dependency.
		await fs.mkdir(path.join(runtimeDir, "node_modules", probe), { recursive: true });
		await Bun.write(path.join(runtimeDir, "node_modules", probe, "package.json"), "{}");
		const secondProbe = "omp-runtime-second-probe";
		const secondSrc = path.join(path.dirname(runtimeDir), `${secondProbe}-dependency`);
		await Bun.write(path.join(secondSrc, "package.json"), JSON.stringify({ name: secondProbe, version: "1.0.0" }));
		await install({
			install: { dependencies: { [probe]: spec, [secondProbe]: `file:${secondSrc}` } },
			probePackage: [probe, secondProbe],
		});
		expect(await installed.exists()).toBe(true);
		expect(await Bun.file(path.join(runtimeDir, "node_modules", secondProbe, "package.json")).exists()).toBe(true);
	}, 20_000);

	test("invalidates partially extracted node_modules when install times out during postinstall", async () => {
		const root = await tempDir();
		const runtimeDir = path.join(root, "runtime");
		const hangingName = "omp-runtime-hanging-postinstall";
		const hangingSrc = path.join(root, "hanging-pkg");
		await Bun.write(
			path.join(hangingSrc, "package.json"),
			JSON.stringify({
				name: hangingName,
				version: "1.0.0",
				scripts: {
					postinstall: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 1000)"`,
				},
			}),
		);

		await expect(
			ensureRuntimeInstalled({
				runtimeDir,
				install: {
					dependencies: { [hangingName]: `file:${hangingSrc}` },
					trustedDependencies: [hangingName],
				},
				probePackage: hangingName,
				timeoutMs: 1_500,
			}),
		).rejects.toThrow(/Timed out installing runtime/);

		const probeManifest = Bun.file(path.join(runtimeDir, "node_modules", hangingName, "package.json"));
		expect(await probeManifest.exists()).toBe(false);

		// A subsequent install with a healthy package must run download and succeed.
		await Bun.write(path.join(hangingSrc, "package.json"), JSON.stringify({ name: hangingName, version: "1.0.0" }));
		const phases: string[] = [];
		await ensureRuntimeInstalled({
			runtimeDir,
			install: { dependencies: { [hangingName]: `file:${hangingSrc}` } },
			probePackage: hangingName,
			onPhase: phase => phases.push(phase),
		});
		expect(phases).toContain("download");
		expect(await probeManifest.exists()).toBe(true);
	}, 20_000);
});
