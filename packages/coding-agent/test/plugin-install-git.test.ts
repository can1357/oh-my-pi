/**
 * Install-from-git tests for `PluginManager.install`/`upgrade`: spec
 * normalization forwarded to `bun install`, cache refresh + `bun update` on
 * re-install, and rollback. Real `bun install` runs against a local git remote
 * cover the end-to-end refresh (#5401) and the bun-less standalone binary (#15480).
 */
import { describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import type { Subprocess } from "bun";
import {
	mockSpawn,
	simulateInstall,
	usePluginEnv,
	writeLock,
	writeManifest,
	writePackage,
} from "./helpers/tcodingagen39-plugin-install";

async function runCommand(command: string[], cwd: string): Promise<void> {
	const proc = Bun.spawn(command, { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	if (exitCode !== 0) throw new Error(`${command.join(" ")} failed (${exitCode}): ${stderr}`);
}

const cliEntry = path.join(import.meta.dir, "..", "src", "cli.ts");

/** A `@test/pi-package` git repo served over dumb HTTP from `root`, for real `bun install` runs. */
interface LocalGitRemote {
	/** Install spec pointing at the served repo's `main` branch. */
	readonly spec: string;
	/** Commits `version` into package.json and pushes it to the served remote. */
	publish(version: string): Promise<void>;
	stop(): Promise<void>;
}

async function serveLocalGitPackage(root: string): Promise<LocalGitRemote> {
	const sourceDir = path.join(root, "source");
	const httpRoot = path.join(root, "http");
	const remoteDir = path.join(httpRoot, "testuser", "remote.git");
	await fs.mkdir(sourceDir, { recursive: true });
	await fs.mkdir(path.dirname(remoteDir), { recursive: true });
	await runCommand(["git", "init", "-b", "main"], sourceDir);
	const commit = async (version: string) => {
		await Bun.write(path.join(sourceDir, "package.json"), JSON.stringify({ name: "@test/pi-package", version }));
		await runCommand(["git", "add", "package.json"], sourceDir);
		const identity = ["-c", "user.name=Plugin test", "-c", "user.email=plugin-test@example.com"];
		await runCommand(["git", ...identity, "commit", "-m", `version ${version}`], sourceDir);
	};
	await commit("1.0.0");
	await runCommand(["git", "clone", "--bare", sourceDir, remoteDir], root);
	await runCommand(["git", "update-server-info"], remoteDir);

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const relativePath = decodeURIComponent(new URL(request.url).pathname).replace(/^\/+/, "");
			const filePath = path.resolve(httpRoot, relativePath);
			const file = Bun.file(filePath);
			if (!filePath.startsWith(`${httpRoot}${path.sep}`) || !(await file.exists())) {
				return new Response("Not found", { status: 404 });
			}
			return new Response(await file.arrayBuffer(), { headers: { "Content-Type": "application/octet-stream" } });
		},
	});

	return {
		spec: `git+http://127.0.0.1:${server.port}/testuser/remote.git#main`,
		async publish(version) {
			await commit(version);
			await runCommand(["git", "push", remoteDir, "main"], sourceDir);
			await runCommand(["git", "update-server-info"], remoteDir);
		},
		stop: () => server.stop(true),
	};
}

describe("PluginManager.install with git sources", () => {
	const env = usePluginEnv();

	// [user input, spec forwarded to bun install, spec bun persists (defaults to forwarded)]
	const specCases: [string, string, string?][] = [
		["github:foo/bar", "github:foo/bar"],
		[
			"gitlab:group/sub/project#v1.0.0",
			"git+https://gitlab.com/group/sub/project#v1.0.0",
			"git+https://gitlab.com/group/sub/project.git#v1.0.0",
		],
		// bun only auto-detects git for GitHub URLs; other hosts need an explicit git+ (else ZlibError).
		["https://git.example.com/group/repo.git", "git+https://git.example.com/group/repo.git"],
		// Inline credentials must not be persisted into package.json/bun.lock.
		["https://token@git.example.com/group/repo.git#v1.0.0", "git+https://git.example.com/group/repo.git#v1.0.0"],
		["git+https://token@git.example.com/group/repo.git#v1.0.0", "git+https://git.example.com/group/repo.git#v1.0.0"],
		["https://git.example.com/group/repo.git@v1", "git+https://git.example.com/group/repo.git#v1"],
		["git:github.com/foo/bar", "https://github.com/foo/bar"],
		["git:git@github.com:foo/bar@v1", "git@github.com:foo/bar#v1"],
		// bun resolves GitHub URLs natively, credentials included: forwarded verbatim.
		["https://token@github.com/foo/private-plugin#v1.0.0", "https://token@github.com/foo/private-plugin#v1.0.0"],
	];
	for (const [input, spec, persisted = spec] of specCases) {
		test(`first install of ${input} runs only bun install ${spec} and resolves the name from the deps diff`, async () => {
			await writeManifest(env, {});
			const calls = mockSpawn(env, () => simulateInstall(env, "real-name", persisted, { version: "0.1.0" }));

			const result = await new PluginManager(env.root).install(input);

			expect(calls).toEqual([[process.execPath, "install", spec]]);
			expect(result).toMatchObject({
				name: "real-name",
				version: "0.1.0",
				enabled: true,
				path: path.join(env.nodeModules, "real-name"),
			});
		});
	}

	test("refreshes Bun's git cache and runs bun update when re-installing a github plugin (#3063)", async () => {
		await writeManifest(env, { "stale-plugin": "github:foo/bar" });
		await writePackage(env, "stale-plugin", { version: "0.1.0" });
		// `bun install <same spec>` is a no-op on the lockfile pin; only `bun update` moves it.
		const calls = mockSpawn(env, cmd =>
			cmd[1] === "update" ? writePackage(env, "stale-plugin", { version: "0.1.6" }) : undefined,
		);

		const result = await new PluginManager(env.root).install("github:foo/bar");

		expect(result.version).toBe("0.1.6");
		expect(calls).toEqual([
			[process.execPath, "install", "github:foo/bar"],
			[process.execPath, "pm", "cache"],
			[process.execPath, "update", "stale-plugin"],
		]);
	});

	test("removes an existing pinned git dependency before installing the unpinned source (#4960)", async () => {
		await writeManifest(env, { "replaced-plugin": "github:foo/bar#v1.0.0" });
		await writePackage(env, "replaced-plugin", { version: "1.0.0" });
		const calls = mockSpawn(env, async cmd => {
			if (cmd[1] !== "install") return;
			expect((await Bun.file(env.pkgJson).json()).dependencies?.["replaced-plugin"]).toBeUndefined();
			await simulateInstall(env, "replaced-plugin", "github:foo/bar", { version: "1.1.0" });
		});

		const result = await new PluginManager(env.root).install("github:foo/bar");

		expect(result).toMatchObject({ name: "replaced-plugin", version: "1.1.0" });
		expect(calls[0]).toEqual([process.execPath, "install", "github:foo/bar"]);
		expect((await Bun.file(env.pkgJson).json()).dependencies).toEqual({ "replaced-plugin": "github:foo/bar" });
	});

	test("drains stdout/stderr concurrently with proc.exited (pipe-buffer deadlock, #4230)", async () => {
		// `exited` cannot resolve until both pipes are read; a regression hits the test timeout.
		await writeManifest(env, {});
		const gated = (payload: string) => {
			const { promise: drained, resolve } = Promise.withResolvers<void>();
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(new TextEncoder().encode(payload));
					controller.close();
					resolve();
				},
			});
			return { stream, drained };
		};
		vi.spyOn(Bun, "spawn").mockImplementation((() => {
			const stdout = gated("progress\n");
			const stderr = gated("");
			const exited = Promise.all([stdout.drained, stderr.drained])
				.then(() => simulateInstall(env, "real-name", "github:foo/bar", { version: "0.1.0" }))
				.then(() => 0);
			return { pid: 1, stdout: stdout.stream, stderr: stderr.stream, exited } as Subprocess;
		}) as typeof Bun.spawn);

		expect((await new PluginManager(env.root).install("github:foo/bar")).name).toBe("real-name");
	}, 2000);

	// Two real `bun install` runs against a local git remote: on a loaded machine they take longer
	// than the default 5 s, and a timed-out body runs on after afterEach restored the spies.
	test("refreshes Bun's cached git clone before updating an existing plugin (#5401)", async () => {
		const remote = await serveLocalGitPackage(env.root);
		try {
			await writeManifest(env, {});
			const cacheDir = path.join(env.root, "bun-cache");
			await Bun.write(path.join(env.dir, "bunfig.toml"), `[install.cache]\ndir = ${JSON.stringify(cacheDir)}\n`);
			const mgr = new PluginManager(env.root);
			expect((await mgr.install(remote.spec)).version).toBe("1.0.0");

			await remote.publish("2.0.0");
			expect((await mgr.install(remote.spec)).version).toBe("2.0.0");
		} finally {
			await remote.stop();
		}
	}, 60_000);

	// Runs the real CLI because Bun.spawn resolves bare names against the
	// PATH the process started with, so only a fresh process sees a bun-less PATH.
	test.skipIf(process.platform === "win32")(
		"`omp install`/`uninstall` work without a bun executable on PATH (#15480)",
		async () => {
			const remote = await serveLocalGitPackage(env.root);
			// The standalone binary targets machines without Bun: PATH offers only git (for the clone).
			const home = path.join(env.root, "home");
			const gitOnlyBin = path.join(env.root, "git-only-bin");
			const git = Bun.which("git");
			if (!git) throw new Error("git is required for this test");
			await fs.mkdir(gitOnlyBin, { recursive: true });
			await fs.mkdir(home, { recursive: true });
			await fs.symlink(git, path.join(gitOnlyBin, "git"));
			const omp = async (...args: string[]) => {
				const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
					cwd: home,
					// Test runtime: keeps the child off the OS keychain.
					env: { HOME: home, PATH: gitOnlyBin, NO_COLOR: "1", PI_TEST_RUNTIME: "1" },
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
				});
				const [exitCode, stdout, stderr] = await Promise.all([
					proc.exited,
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
				]);
				expect({ exitCode, output: stdout + stderr }).toMatchObject({ exitCode: 0 });
			};
			const installed = Bun.file(path.join(home, ".omp/plugins/node_modules/@test/pi-package/package.json"));
			try {
				await omp("install", remote.spec);
				expect((await installed.json()).version).toBe("1.0.0");

				// Re-install of an existing git plugin goes through `bun pm cache` + `bun update`.
				await remote.publish("2.0.0");
				await omp("install", remote.spec);
				expect((await installed.json()).version).toBe("2.0.0");

				await omp("plugin", "uninstall", "@test/pi-package");
				expect(await installed.exists()).toBe(false);
			} finally {
				await remote.stop();
			}
		},
		60_000,
	);

	test("rejects shell metacharacters in git specs and keeps the npm name error", async () => {
		const mgr = new PluginManager(env.root);
		await expect(mgr.install("github:foo/bar; rm -rf /")).rejects.toThrow(/Invalid characters in plugin source/);
		await expect(mgr.install("Invalid Name With Spaces")).rejects.toThrow(/Invalid (package name|characters)/);
	});

	test("upgrades a git plugin by bare name from its recorded source, keeping it disabled", async () => {
		await writeManifest(env, { "ida-mcp": "github:HexRaysSA/ida-mcp#latest" });
		await writePackage(env, "ida-mcp", { version: "1.0.0" });
		await writeLock(env, "ida-mcp", "1.0.0", false);
		const calls = mockSpawn(env, cmd =>
			cmd[1] === "update" ? writePackage(env, "ida-mcp", { version: "2.0.0" }) : undefined,
		);

		const { from, plugin, changed } = await new PluginManager(env.root).upgrade("ida-mcp");

		expect({ from, version: plugin.version, changed }).toEqual({ from: "1.0.0", version: "2.0.0", changed: true });
		expect(calls).toEqual([
			[process.execPath, "install", "github:HexRaysSA/ida-mcp#latest"],
			[process.execPath, "pm", "cache"],
			[process.execPath, "update", "ida-mcp"],
		]);
		const lock = await Bun.file(env.lockfile).json();
		expect(lock.plugins["ida-mcp"]).toEqual({ version: "2.0.0", enabledFeatures: null, enabled: false });
	});

	test("rolls a failed upgrade of a linked plugin back to the link, leaving its directory intact (#16844)", async () => {
		await writeManifest(env, { "ida-mcp": "github:HexRaysSA/ida-mcp#latest" });
		const manifestBefore = await Bun.file(env.pkgJson).text();
		const devDir = path.join(env.root, "developer plugin");
		const devManifest = { name: "ida-mcp", version: "1.0.0-dev" };
		await Bun.write(path.join(devDir, "package.json"), JSON.stringify(devManifest));
		await Bun.write(path.join(devDir, "sentinel.txt"), "keep");
		const linkPath = path.join(env.nodeModules, "ida-mcp");
		await new PluginManager(env.root).link(devDir);
		// `bun install` replaces the link with a package whose declared extension is missing.
		mockSpawn(env, async cmd => {
			if (cmd[1] !== "install") return;
			await fs.rm(linkPath, { recursive: true, force: true });
			await writePackage(env, "ida-mcp", { version: "2.0.0", omp: { extensions: ["./missing.ts"] } });
		});

		await expect(new PluginManager(env.root).upgrade("ida-mcp")).rejects.toThrow(/extension validation failed/);

		expect((await fs.lstat(linkPath)).isSymbolicLink()).toBe(true);
		expect(await fs.realpath(linkPath)).toBe(await fs.realpath(devDir));
		expect(await Bun.file(path.join(devDir, "package.json")).json()).toEqual(devManifest);
		expect(await Bun.file(path.join(devDir, "sentinel.txt")).text()).toBe("keep");
		expect(await Bun.file(env.pkgJson).text()).toBe(manifestBefore);
	});

	test("reports a git plugin on a moving ref as changed when only the bun.lock pin moves", async () => {
		await writeManifest(env, { "ida-mcp": "github:foo/ida-mcp#main" });
		await writePackage(env, "ida-mcp", { version: "1.0.0" });
		const bunLock = path.join(env.dir, "bun.lock");
		const lockAt = (commit: string) =>
			`{\n  "lockfileVersion": 1,\n  "packages": {\n    "ida-mcp": ["ida-mcp@github:foo/ida-mcp#${commit}", {}, "foo-ida-mcp-${commit}"],\n  },\n}\n`;
		await Bun.write(bunLock, lockAt("aaaaaaa"));
		mockSpawn(env, cmd => (cmd[1] === "update" ? Bun.write(bunLock, lockAt("bbbbbbb")) : undefined));

		const result = await new PluginManager(env.root).upgrade("ida-mcp");

		expect({ from: result.from, version: result.plugin.version, changed: result.changed }).toEqual({
			from: "1.0.0",
			version: "1.0.0",
			changed: true,
		});
	});

	test("refuses to upgrade a plugin that is not installed", async () => {
		await expect(new PluginManager(env.root).upgrade("ida-mcp")).rejects.toThrow(/ida-mcp is not installed/);
	});
});
