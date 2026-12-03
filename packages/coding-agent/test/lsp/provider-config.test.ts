import { afterEach, beforeEach, describe, expect, mock, type Mock, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, watch, writeFileSync } from "node:fs";
import { chmod, stat } from "node:fs/promises";
import * as path from "node:path";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import { BiomeClient } from "@oh-my-pi/pi-coding-agent/lsp/clients/biome-client";
import { SwiftLintClient } from "@oh-my-pi/pi-coding-agent/lsp/clients/swiftlint-client";
import {
	configCache,
	getConfig,
	getConfigAsync,
	getServersForFile,
	invalidateConfigCache,
	loadConfig,
	loadConfigAsync,
} from "@oh-my-pi/pi-coding-agent/lsp/config";
import * as lspmux from "@oh-my-pi/pi-coding-agent/lsp/lspmux";
import { discoverStartupLspServers, warmupLspServers } from "@oh-my-pi/pi-coding-agent/lsp/servers";
import { createLspWritethrough, writethroughNoop } from "@oh-my-pi/pi-coding-agent/lsp/writethrough";
import * as fileWriteFallback from "@oh-my-pi/pi-coding-agent/tools/file-write-fallback";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { __saveDirsForTests, logger, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import defaults from "../../src/lsp/defaults.json" with { type: "json" };

const TAPLO = { command: process.execPath, fileTypes: [".toml"], rootMarkers: ["taplo.toml"] };
const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts");

describe.skipIf(process.platform === "win32")("LSP config provider", () => {
	let dir: TempDir;
	let cwd: string;
	let agentDir: string;
	let restore: () => void;
	let warn: Mock<typeof logger.warn>;

	beforeEach(() => {
		const home = process.env.HOME;
		const command = process.env.PI_LSP_CONFIG_COMMAND;
		const restoreDirs = __saveDirsForTests();
		restore = () => {
			if (home === undefined) delete process.env.HOME;
			else process.env.HOME = home;
			if (command === undefined) delete process.env.PI_LSP_CONFIG_COMMAND;
			else process.env.PI_LSP_CONFIG_COMMAND = command;
			restoreDirs();
		};
		dir = TempDir.createSync("@omp-lsp-provider-");
		cwd = dir.join("project with spaces");
		agentDir = dir.join("agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		process.env.HOME = dir.path();
		delete process.env.PI_LSP_CONFIG_COMMAND;
		setAgentDir(agentDir);
		warn = spyOn(logger, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		configCache.delete(cwd);
		warn.mockRestore();
		restore();
		dir.removeSync();
	});

	function providerScript(source: string): string {
		const command = dir.join("config provider");
		writeFileSync(command, `#!${process.execPath}\n${source}\n`, { mode: 0o755 });
		process.env.PI_LSP_CONFIG_COMMAND = ` ${command} `;
		return command;
	}

	function provide(value: object): void {
		providerScript(`
if (process.argv.length !== 3 || process.argv[2] !== process.cwd()) process.exit(2);
console.log(${JSON.stringify(JSON.stringify(value))});`);
	}

	function localBin(root: string, names: string[]): void {
		const bin = path.join(root, "node_modules", ".bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(path.join(root, "package.json"), "{}");
		for (const name of names) {
			writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		}
	}

	test.each(["absolute", "relative"] as const)("resolves a %s provider command directly", async kind => {
		const relative = path.join("tools", "taplo");
		const executable = kind === "absolute" ? dir.join("taplo") : path.join(cwd, relative);
		const command = kind === "absolute" ? executable : relative;
		const mirror = path.join(cwd, "node_modules", ".bin", command);
		for (const file of [executable, mirror]) {
			mkdirSync(path.dirname(file), { recursive: true });
			writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		}
		writeFileSync(path.join(cwd, "package.json"), "{}");
		writeFileSync(path.join(cwd, "taplo.toml"), "");
		provide({ servers: { taplo: { ...TAPLO, command } } });

		expect((await loadConfigAsync(cwd)).servers.taplo?.resolvedCommand).toBe(executable);
	});

	test.each(["command", "args", "fingerprint", "metadata", "nested", "rejected"] as const)(
		"selects the correct TypeScript server with TS 7 (%s)",
		async kind => {
			const root = kind === "nested" ? path.join(cwd, "app") : cwd;
			localBin(root, ["tsc", "typescript-language-server"]);
			const typescript = path.join(root, "node_modules", "typescript");
			mkdirSync(typescript);
			// TS 7 has a package manifest but no lib/tsserver.js.
			writeFileSync(path.join(typescript, "package.json"), '{"version":"7.0.0"}');
			const file = path.join(root, "main.ts");
			const defaults = getServersForFile(loadConfig(cwd), file).map(([name]) => name);
			expect(defaults).toContain("typescript-native");
			expect(defaults).not.toContain("typescript-language-server");

			const provider = {
				command: { command: process.execPath },
				args: { args: ["--stdio"] },
				fingerprint: { fingerprint: "typescript" },
				metadata: { rootMarkers: ["package.json"], settings: {} },
				nested: { command: process.execPath },
				rejected: { command: "" },
			}[kind];
			provide({ servers: { "typescript-language-server": provider } });
			const servers = new Map(getServersForFile(await loadConfigAsync(cwd), file));
			if (kind === "rejected" || kind === "metadata") {
				expect(servers.has("typescript-native")).toBe(true);
				expect(servers.has("typescript-language-server")).toBe(false);
			} else {
				expect(servers.get("typescript-language-server")).toMatchObject(provider);
				expect(servers.has("typescript-native")).toBe(false);
			}
		},
	);

	test.each(["resolved", "missing"] as const)("keeps root TS 7 when a nested provider server is %s", async kind => {
		localBin(cwd, ["tsc"]);
		const typescript = path.join(cwd, "node_modules", "typescript");
		mkdirSync(typescript);
		writeFileSync(path.join(typescript, "package.json"), '{"version":"7.0.0"}');
		const command = "omp-test-custom-ts";
		const app = path.join(cwd, "app");
		const sibling = path.join(cwd, "sibling");
		for (const project of [app, sibling]) {
			localBin(project, project === app && kind === "missing" ? [] : [command]);
			writeFileSync(path.join(project, "custom-ts.json"), "{}");
		}
		provide({ servers: { "typescript-language-server": { command, rootMarkers: ["custom-ts.json"] } } });

		const config = await loadConfigAsync(cwd);
		const forFile = (file: string) => new Map(getServersForFile(config, file));
		const rootFile = path.join(cwd, "main.ts");
		const rootTsc = path.join(cwd, "node_modules", ".bin", "tsc");
		expect(forFile(rootFile).get("typescript-native")?.resolvedCommand).toBe(rootTsc);
		const nested = forFile(path.join(app, "main.ts"));
		if (kind === "resolved") {
			expect(nested.get("typescript-language-server")?.resolvedCommand).toBe(
				path.join(app, "node_modules", ".bin", command),
			);
			expect(nested.has("typescript-native")).toBe(false);
		} else {
			expect(nested.has("typescript-language-server")).toBe(false);
			expect(nested.get("typescript-native")?.resolvedCommand).toBe(rootTsc);
		}
		const siblingServers = forFile(path.join(sibling, "main.ts"));
		expect(siblingServers.get("typescript-language-server")?.resolvedCommand).toBe(
			path.join(sibling, "node_modules", ".bin", command),
		);
		expect(siblingServers.has("typescript-native")).toBe(false);
		const root = forFile(rootFile);
		expect(root.has("typescript-language-server")).toBe(false);
		expect(root.get("typescript-native")?.resolvedCommand).toBe(rootTsc);
	});

	test.each(["provider first", "native first", "missing provider"] as const)(
		"routes nested TypeScript without a workspace root marker (%s)",
		async order => {
			const a = path.join(cwd, "a");
			const b = path.join(cwd, "b");
			const command = order === "missing provider" ? dir.join("missing-ts-server") : "omp-test-custom-ts";
			localBin(a, order === "missing provider" ? ["tsc"] : ["tsc", command]);
			localBin(b, ["tsc"]);
			for (const project of [a, b]) {
				const typescript = path.join(project, "node_modules", "typescript");
				mkdirSync(typescript);
				writeFileSync(path.join(typescript, "package.json"), '{"version":"7.0.0"}');
			}
			writeFileSync(path.join(a, "custom-ts.json"), "{}");
			provide({ servers: { "typescript-language-server": { command, rootMarkers: ["custom-ts.json"] } } });

			const config = await loadConfigAsync(cwd);
			const native = "typescript-native";
			const provider = "typescript-language-server";
			const routes =
				order === "missing provider"
					? [[a, native]]
					: order === "native first"
						? [
								[b, native],
								[a, provider],
								[b, native],
							]
						: [
								[a, provider],
								[a, provider],
								[b, native],
								[a, provider],
								[b, native],
							];
			for (const [project, name] of routes) {
				const bin = name === native ? "tsc" : command;
				const servers = getServersForFile(config, path.join(project, "main.ts"));
				expect(servers.map(([name, server]) => [name, server.resolvedCommand])).toEqual([
					[name, path.join(project, "node_modules", ".bin", bin)],
				]);
			}
		},
	);

	test("provider Biome and SwiftLint entries use LSP even without fingerprints", async () => {
		localBin(cwd, ["biome", "swiftlint"]);
		writeFileSync(path.join(cwd, "biome.json"), "{}");
		writeFileSync(path.join(cwd, ".swiftlint.yml"), "");
		const builtIn = loadConfig(cwd).servers;
		expect(builtIn.biome?.createClient).toBeFunction();
		expect(builtIn.swiftlint?.createClient).toBeFunction();

		provide({ servers: { biome: { command: process.execPath }, swiftlint: { command: process.execPath } } });
		const configured = (await loadConfigAsync(cwd)).servers;
		expect(configured.biome).toMatchObject({ command: process.execPath });
		expect(configured.swiftlint).toMatchObject({ command: process.execPath });
		expect(configured.biome.createClient).toBeUndefined();
		expect(configured.swiftlint.createClient).toBeUndefined();
	});

	test("a provider can change SwiftLint root markers without replacing its CLI adapter", async () => {
		localBin(cwd, ["swiftlint"]);
		writeFileSync(path.join(cwd, "custom-swiftlint.yml"), "");
		const rootMarkers = ["custom-swiftlint.yml"];
		provide({ servers: { swiftlint: { rootMarkers } } });

		expect((await loadConfigAsync(cwd)).servers.swiftlint).toMatchObject({
			rootMarkers,
			createClient: SwiftLintClient.create,
		});
	});

	test("an empty provider fingerprint preserves SwiftLint's CLI adapter", async () => {
		localBin(cwd, ["swiftlint"]);
		writeFileSync(path.join(cwd, ".swiftlint.yml"), "");
		provide({ servers: { swiftlint: { rootMarkers: [".swiftlint.yml"], fingerprint: "" } } });

		expect((await loadConfigAsync(cwd)).servers.swiftlint?.createClient).toBe(SwiftLintClient.create);
	});

	test("preserves the Biome adapter after a rejected provider override", async () => {
		localBin(cwd, ["biome"]);
		writeFileSync(path.join(cwd, "biome.json"), "{}");
		provide({ servers: { biome: { command: "" } } });
		expect((await loadConfigAsync(cwd)).servers.biome?.createClient).toBe(BiomeClient.create);
	});

	test("keeps a re-enabled provider Biome on LSP until a local layer replaces its command", async () => {
		localBin(cwd, ["biome"]);
		writeFileSync(path.join(cwd, "biome.json"), "{}");
		const providerBiome = { ...defaults.biome, command: process.execPath, disabled: true };
		provide({ servers: { biome: providerBiome } });
		const projectConfig = path.join(cwd, "lsp.json");
		writeFileSync(projectConfig, JSON.stringify({ servers: { biome: { disabled: false } } }));
		const reenabled = (await loadConfigAsync(cwd)).servers.biome;
		expect(reenabled?.command).toBe(process.execPath);
		expect(reenabled?.createClient).toBeUndefined();

		writeFileSync(projectConfig, JSON.stringify({ servers: { biome: { command: "biome", disabled: false } } }));
		expect((await loadConfigAsync(cwd)).servers.biome?.createClient).toBe(BiomeClient.create);
	});

	test("a top-level reset clears provider provenance before higher layers define servers", async () => {
		localBin(cwd, ["biome"]);
		writeFileSync(path.join(cwd, "biome.json"), "{}");
		provide({ servers: { biome: { command: process.execPath } } });
		writeFileSync(path.join(agentDir, "lsp.json"), '{"disabled":true}');
		writeFileSync(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { biome: defaults.biome } }));
		expect((await loadConfigAsync(cwd)).servers.biome?.createClient).toBe(BiomeClient.create);
	});

	test("adds and overrides servers while suppressing built-in and absent servers", async () => {
		expect(loadConfig(cwd).nested?.servers.pyright).toBeDefined();
		for (const marker of ["taplo.toml", "Cargo.toml"]) writeFileSync(path.join(cwd, marker), "");
		provide({
			servers: {
				taplo: TAPLO,
				"rust-analyzer": { command: process.execPath },
				pyright: { disabled: true },
				nonexistent: { disabled: true },
			},
			idleTimeoutMs: 42_000,
		});

		const config = await loadConfigAsync(cwd);
		expect(config.servers.taplo).toMatchObject(TAPLO);
		const { args, fileTypes, capabilities } = defaults["rust-analyzer"];
		expect(config.servers["rust-analyzer"]).toMatchObject({
			command: process.execPath,
			args,
			fileTypes,
			capabilities,
		});
		expect(config.nested).toBeDefined();
		if (!config.nested) throw new Error("expected nested LSP config");
		expect(config.nested.servers.pyright).toBeUndefined();
		expect(config.nested.servers.nonexistent).toBeUndefined();
		expect(config.idleTimeoutMs).toBe(42_000);
		expect(warn).not.toHaveBeenCalled();
	});

	test.each(["{}", "  "])("keeps ordinary config for provider output %j", async output => {
		const baseline = loadConfig(cwd);
		providerScript(`console.log(${JSON.stringify(output)});`);
		expect(await loadConfigAsync(cwd)).toEqual(baseline);
		expect(warn).not.toHaveBeenCalled();
	});

	test("clears built-ins but lets a project define servers afterward", async () => {
		provide({ disabled: true });
		const cleared = await loadConfigAsync(cwd);
		expect(cleared.servers).toEqual({});
		expect(cleared.nested?.servers).toEqual({});
		expect(cleared.unresolved).toEqual({});
		writeFileSync(path.join(cwd, "taplo.toml"), "");
		writeFileSync(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { taplo: TAPLO } }));
		const config = await loadConfigAsync(cwd);
		expect(Object.keys(config.servers)).toEqual(["taplo"]);
		expect(config.nested?.servers).toEqual({});
		expect(warn).not.toHaveBeenCalled();
	});

	test("retains complete disabled definitions for higher-priority overrides", async () => {
		writeFileSync(path.join(cwd, "taplo.toml"), "");
		provide({ servers: { taplo: { ...TAPLO, disabled: true }, nonexistent: { disabled: true } } });
		expect((await loadConfigAsync(cwd)).servers.taplo).toBeUndefined();
		writeFileSync(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { taplo: { disabled: false } } }));
		const config = await loadConfigAsync(cwd);
		expect(config.servers.taplo).toMatchObject({ ...TAPLO, disabled: false });
		expect(config.nested?.servers.nonexistent).toBeUndefined();
		expect(warn).not.toHaveBeenCalled();
	});

	test("reaps a wrapper when only its provider fingerprint changes", async () => {
		writeFileSync(path.join(cwd, "taplo.toml"), "");
		const wrapper = { ...TAPLO, args: ["run", FIXTURE] };
		provide({ servers: { taplo: { ...wrapper, fingerprint: "first" } } });
		const first = (await loadConfigAsync(cwd)).servers.taplo!;
		expect(first.fingerprint).toBe("first");
		await lspClient.getOrCreateClient(first, cwd, 2_000);
		try {
			provide({ servers: { taplo: { ...wrapper, fingerprint: "second" } } });
			const second = (await loadConfigAsync(cwd)).servers.taplo!;
			expect(await lspClient.shutdownStaleClients(cwd, [second])).toEqual([wrapper.command]);
		} finally {
			await lspClient.shutdownStaleClients(cwd, []);
		}
	});

	test("bypasses external lspmux for a fingerprinted rust-analyzer", async () => {
		const command = dir.join("rust-analyzer");
		writeFileSync(command, `#!${process.execPath}\nimport ${JSON.stringify(FIXTURE)};\n`, { mode: 0o755 });
		const externalMux = spyOn(lspmux, "getLspmuxCommand").mockResolvedValue({
			command: process.execPath,
			args: ["run", FIXTURE],
		});
		const server = { ...defaults["rust-analyzer"], command };
		try {
			await lspClient.getOrCreateClient(server, cwd, 2_000);
			expect(externalMux).toHaveBeenCalledTimes(1);
			await lspClient.getOrCreateClient({ ...server, fingerprint: "wrapper-v2" }, cwd, 2_000);
			expect(externalMux).toHaveBeenCalledTimes(1);
		} finally {
			externalMux.mockRestore();
			await lspClient.shutdownStaleClients(cwd, []);
		}
	});

	test("skips the provider during startup discovery but loads and caches it on demand", async () => {
		const invoked = path.join(cwd, "invoked");
		writeFileSync(path.join(cwd, "taplo.toml"), "");
		providerScript(`
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(invoked)}, "");
console.log(${JSON.stringify(JSON.stringify({ servers: { taplo: TAPLO } }))});`);

		expect(discoverStartupLspServers(cwd).some(server => server.name === "taplo")).toBe(false);
		expect(loadConfig(cwd).servers.taplo).toBeUndefined();
		expect(existsSync(invoked)).toBe(false);
		const config = await getConfigAsync(cwd);
		expect(config.servers.taplo).toMatchObject(TAPLO);
		expect(existsSync(invoked)).toBe(true);
		provide({ disabled: true });
		expect(await getConfigAsync(cwd)).toBe(config);
	});

	test("warms and caches servers that only the provider defines", async () => {
		writeFileSync(path.join(cwd, "taplo.toml"), "");
		provide({ servers: { taplo: { ...TAPLO, args: ["run", FIXTURE] } } });
		try {
			const result = await warmupLspServers(cwd);
			expect(result.servers).toContainEqual({ name: "taplo", status: "ready", fileTypes: TAPLO.fileTypes });
			provide({ disabled: true });
			expect((await getConfigAsync(cwd)).servers.taplo).toMatchObject(TAPLO);
		} finally {
			await lspClient.shutdownStaleClients(cwd, []);
		}
	});

	test("does not spawn a provider for an already aborted request", async () => {
		const invoked = path.join(cwd, "invoked");
		providerScript(`await Bun.write(${JSON.stringify(invoked)}, "");`);
		await expect(loadConfigAsync(cwd, AbortSignal.abort())).rejects.toBeInstanceOf(ToolAbortError);
		expect(existsSync(invoked)).toBe(false);
		expect(warn).not.toHaveBeenCalled();
	});

	async function waitForFile(filename: string): Promise<void> {
		const target = path.join(cwd, filename);
		const found = Promise.withResolvers<void>();
		const watcher = watch(cwd, () => {
			if (existsSync(target)) found.resolve();
		});
		const timer = setTimeout(() => found.reject(new Error(`Provider did not write ${filename}`)), 3_000);
		try {
			if (!existsSync(target)) await found.promise;
		} finally {
			clearTimeout(timer);
			watcher.close();
		}
	}

	function provideWithInheritedPipes(mode: "exit" | "terminate" | "ignore SIGTERM"): void {
		providerScript(`
import { renameSync, writeFileSync } from "node:fs";
const child = Bun.spawn(["sleep", "30"], { stdout: "inherit", stderr: "inherit" });
child.unref();
if (${JSON.stringify(mode)} !== "exit") {
	process.on("SIGTERM", () => {
		writeFileSync("terminated", "");
		if (${JSON.stringify(mode)} === "terminate") process.exit(0);
	});
}
console.log('{"disabled":true}');
if (${JSON.stringify(mode)} !== "exit") Bun.serve({ port: 0, fetch: () => new Response() });
writeFileSync("started.tmp", JSON.stringify({ provider: process.pid, descendant: child.pid }));
renameSync("started.tmp", "started");`);
	}

	test.each(["abort", "timeout"] as const)("returns promptly on %s and sends SIGTERM before SIGKILL", async kind => {
		provideWithInheritedPipes("ignore SIGTERM");
		const ready = waitForFile("started");
		const controller = new AbortController();
		const setTimer = globalThis.setTimeout;
		let triggerTimeout: (() => void) | undefined;
		const timer = spyOn(globalThis, "setTimeout").mockImplementation(
			Object.assign(
				<Args extends unknown[]>(handler: (...args: Args) => void, delay?: number, ...args: Args) => {
					if (delay === 10 * 60 * 1000) triggerTimeout = () => handler(...args);
					return setTimer(handler, delay, ...args);
				},
				{ __promisify__: setTimer.__promisify__ },
			),
		);
		const load = (() => {
			try {
				return loadConfigAsync(cwd, controller.signal);
			} finally {
				timer.mockRestore();
			}
		})();
		await ready;
		const { provider, descendant } = await Bun.file(path.join(cwd, "started")).json();
		try {
			const start = performance.now();
			if (kind === "abort") {
				controller.abort();
				await expect(load).rejects.toBeInstanceOf(ToolAbortError);
				expect(warn).not.toHaveBeenCalled();
			} else {
				expect(triggerTimeout).toBeDefined();
				triggerTimeout!();
				await load;
				expect(warn).toHaveBeenCalledTimes(1);
				expect(warn).toHaveBeenCalledWith("LSP config provider timed out.", expect.objectContaining({ cwd }));
			}
			// The real process and inherited descriptors are still alive at this point.
			expect(performance.now() - start).toBeLessThan(800);
			await waitForFile("terminated");
			const deadline = AbortSignal.timeout(2_500);
			for (;;) {
				try {
					process.kill(provider, 0);
				} catch (error) {
					expect(error).toMatchObject({ code: "ESRCH" });
					break;
				}
				deadline.throwIfAborted();
				await Bun.sleep(20);
			}
		} finally {
			controller.abort();
			process.kill(descendant, "SIGKILL");
		}
	});

	test("loads complete output when an exited provider leaves its pipes open", async () => {
		provideWithInheritedPipes("exit");
		const ready = waitForFile("started");
		const load = loadConfigAsync(cwd, AbortSignal.timeout(2_500));
		await ready;
		const { descendant } = await Bun.file(path.join(cwd, "started")).json();
		try {
			expect((await load).servers).toEqual({});
			expect(warn).not.toHaveBeenCalled();
		} finally {
			process.kill(descendant, "SIGKILL");
		}
	});

	test("shares a single provider invocation without letting one waiter cancel the other", async () => {
		providerScript(`
import { appendFileSync, existsSync, watch } from "node:fs";
const first = !existsSync("started");
const { promise, resolve } = Promise.withResolvers();
const watcher = first && watch(".", (_, filename) => { if (filename === "release") resolve(); });
appendFileSync("started", "run\\n");
if (watcher) {
	await promise;
	watcher.close();
}
console.log('{"disabled":true}');`);
		const ready = waitForFile("started");
		const controller = new AbortController();
		const first = getConfigAsync(cwd, controller.signal);
		const second = getConfigAsync(cwd, AbortSignal.timeout(3_000));
		await ready;
		getConfig(cwd);
		expect(configCache.has(cwd)).toBe(false);
		controller.abort();
		await expect(first).rejects.toBeInstanceOf(ToolAbortError);
		writeFileSync(path.join(cwd, "release"), "");
		const config = await second;
		expect(config.servers).toEqual({});
		expect(configCache.get(cwd)).toBe(config);
		expect(await Bun.file(path.join(cwd, "started")).text()).toBe("run\n");
	});

	test("live waiters join the new epoch while a cancelled waiter still aborts", async () => {
		provideWithInheritedPipes("terminate");
		writeFileSync(path.join(cwd, "taplo.toml"), "");
		const ready = waitForFile("started");
		const live = getConfigAsync(cwd, AbortSignal.timeout(3_000));
		const controller = new AbortController();
		const cancelled = getConfigAsync(cwd, controller.signal);
		await ready;
		const { descendant } = await Bun.file(path.join(cwd, "started")).json();
		try {
			invalidateConfigCache(cwd);
			provide({ servers: { taplo: TAPLO } });
			const newLoad = getConfigAsync(cwd);
			controller.abort();
			await expect(cancelled).rejects.toBeInstanceOf(ToolAbortError);
			await waitForFile("terminated");
			const config = await newLoad;
			expect(config.servers.taplo).toMatchObject(TAPLO);
			expect(await live).toBe(config);
			expect(configCache.get(cwd)).toBe(config);
		} finally {
			process.kill(descendant, "SIGKILL");
		}
	});

	test("marks diagnostics unreported when provider discovery exceeds the writethrough budget", async () => {
		provideWithInheritedPipes("terminate");
		const ready = waitForFile("started");
		const dst = path.join(cwd, "edited.toml");
		const write = createLspWritethrough(cwd, { enableDiagnostics: true });
		const start = performance.now();
		const result = write(dst, "value = 1\n", AbortSignal.timeout(7_000));
		await ready;
		const { descendant } = await Bun.file(path.join(cwd, "started")).json();
		try {
			expect(await result).toMatchObject({
				finalContent: "value = 1\n",
				diagnostics: { unreported: ["LSP config discovery (timed out)"] },
			});
			expect(performance.now() - start).toBeLessThan(6_500);
			expect(await Bun.file(dst).text()).toBe("value = 1\n");
			expect(configCache.has(cwd)).toBe(false);
			await waitForFile("terminated");
		} finally {
			process.kill(descendant, "SIGKILL");
		}
	}, 8_000);

	test("a batch flush attempts uncached discovery just once", async () => {
		// Exercise the real abort signal across a provider subprocess.
		providerScript(`
import { appendFileSync } from "node:fs";
appendFileSync("invocations", "run\\n");
await Bun.sleep(60_000);`);
		const write = createLspWritethrough(cwd, { enableDiagnostics: true });
		const id = "slow-provider";
		const first = path.join(cwd, "first.toml");
		const second = path.join(cwd, "second.toml");
		await write(first, "value = 1\n", undefined, undefined, { id, flush: false });
		const start = performance.now();
		const result = await write(second, "value = 2\n", AbortSignal.timeout(7_000), undefined, { id, flush: true });
		expect(performance.now() - start).toBeLessThan(6_500);
		expect(result).toMatchObject({
			finalContent: "value = 2\n",
			diagnostics: { unreported: ["LSP config discovery (timed out)"] },
		});
		expect(await Bun.file(first).text()).toBe("value = 1\n");
		expect(await Bun.file(second).text()).toBe("value = 2\n");
		expect(await Bun.file(path.join(cwd, "invocations")).text()).toBe("run\n");
	}, 8_000);

	test("slow discovery leaves only the remaining write budget for server initialization", async () => {
		// Both subprocess waits use the platform clock, not the test runner's timers.
		const server = dir.join("slow-server.ts");
		writeFileSync(
			server,
			`import { writeFileSync } from "node:fs";
writeFileSync("server-started", "");
await Bun.sleep(60_000);`,
		);
		providerScript(`
await Bun.sleep(3_000);
console.log(${JSON.stringify(JSON.stringify({ disabled: true, servers: { taplo: { ...TAPLO, args: [server] } } }))});`);
		writeFileSync(path.join(cwd, "taplo.toml"), "");
		const dst = path.join(cwd, "edited.toml");
		const write = createLspWritethrough(cwd, { enableDiagnostics: true });
		const start = performance.now();
		try {
			const result = await write(dst, "value = 1\n", AbortSignal.timeout(7_000));
			expect(performance.now() - start).toBeLessThan(6_250);
			expect(result).toMatchObject({
				finalContent: "value = 1\n",
				diagnostics: { unreported: ["taplo"], summary: "no diagnostics report yet from taplo" },
			});
			expect(await Bun.file(dst).text()).toBe("value = 1\n");
			expect(existsSync(path.join(cwd, "server-started"))).toBe(true);
		} finally {
			await lspClient.shutdownStaleClients(cwd, []);
		}
	}, 8_000);

	test("does not commit when the writethrough caller aborts during discovery", async () => {
		provideWithInheritedPipes("terminate");
		const ready = waitForFile("started");
		const dst = path.join(cwd, "edited.toml");
		const write = createLspWritethrough(cwd, { enableDiagnostics: true });
		const controller = new AbortController();
		const onCommitted = mock(async () => {});
		const result = write(dst, "value = 1\n", controller.signal, undefined, undefined, undefined, onCommitted);
		await ready;
		const { descendant } = await Bun.file(path.join(cwd, "started")).json();
		try {
			controller.abort();
			await expect(result).rejects.toBeInstanceOf(ToolAbortError);
			expect(existsSync(dst)).toBe(false);
			expect(onCommitted).not.toHaveBeenCalled();
			await waitForFile("terminated");
		} finally {
			process.kill(descendant, "SIGKILL");
		}
	});

	test.each(["notify", "disk write", "commit hook", "batch flush"] as const)(
		"awaits the create hook exactly once when cancelled during %s",
		async phase => {
			writeFileSync(path.join(cwd, "taplo.toml"), "");
			provide({ disabled: true, servers: { taplo: { ...TAPLO, args: ["run", FIXTURE] } } });
			const dst = path.join(cwd, "script.toml");
			const content = "#!/bin/sh\nexit 0\n";
			const controller = new AbortController();
			const write = createLspWritethrough(cwd, { enableFormat: true });
			const realWrite = fileWriteFallback.writeFileWithFallback;
			const diskWrite = spyOn(fileWriteFallback, "writeFileWithFallback").mockImplementation(async (...args) => {
				await realWrite(...args);
				if (phase === "disk write" || phase === "batch flush") controller.abort();
			});
			const notify = spyOn(lspClient, "notifyWorkspaceWatchedFiles").mockImplementation(async () => {
				if (phase === "notify") controller.abort();
			});
			const onCommitted = mock(async (_bytes: string) => {
				if (phase === "commit hook") controller.abort();
				await chmod(dst, 0o755);
			});
			const batch = phase === "batch flush" ? { id: "cancelled-create", flush: true } : undefined;
			try {
				await expect(
					write(dst, content, controller.signal, undefined, batch, undefined, onCommitted),
				).rejects.toBeInstanceOf(ToolAbortError);
				expect(await Bun.file(dst).text()).toBe(content);
				expect((await stat(dst)).mode & 0o111).toBe(0o111);
				expect(onCommitted).toHaveBeenCalledTimes(1);
				expect(onCommitted).toHaveBeenCalledWith(content);
			} finally {
				notify.mockRestore();
				diskWrite.mockRestore();
				await lspClient.shutdownStaleClients(cwd, []);
			}
		},
	);

	test.each([
		["standalone no-op", "disk write"],
		["standalone no-op", "commit hook"],
		["non-flushing batch", "disk write"],
		["non-flushing batch", "commit hook"],
	] as const)("awaits the %s hook when cancelled during the %s", async (kind, phase) => {
		const dst = path.join(cwd, "script.sh");
		const content = "#!/bin/sh\nexit 0\n";
		const controller = new AbortController();
		const writeBatch = createLspWritethrough(cwd);
		const batch = kind === "non-flushing batch" ? { id: cwd, flush: false } : undefined;
		const write = batch ? writeBatch : writethroughNoop;
		const realWrite = fileWriteFallback.writeFileWithFallback;
		const diskWrite = spyOn(fileWriteFallback, "writeFileWithFallback").mockImplementation(async (...args) => {
			await realWrite(...args);
			if (phase === "disk write") controller.abort();
		});
		const onCommitted = mock(async (_bytes: string) => {
			if (phase === "commit hook") controller.abort();
			await chmod(dst, 0o755);
		});
		try {
			await expect(
				write(dst, content, controller.signal, undefined, batch, undefined, onCommitted),
			).rejects.toBeInstanceOf(ToolAbortError);
			expect(await Bun.file(dst).text()).toBe(content);
			expect((await stat(dst)).mode & 0o111).toBe(0o111);
			expect(onCommitted).toHaveBeenCalledTimes(1);
			expect(onCommitted).toHaveBeenCalledWith(content);
		} finally {
			diskWrite.mockRestore();
			if (batch) await writeBatch(dst, content, undefined, undefined, { ...batch, flush: true });
		}
	});

	test("a cancelled flush request does not write its file", async () => {
		const write = createLspWritethrough(cwd, { enableDiagnostics: true });
		const dst = path.join(cwd, "cancelled.toml");
		await expect(
			write(dst, "", AbortSignal.abort(), undefined, { id: "cancelled", flush: true }),
		).rejects.toBeInstanceOf(ToolAbortError);
		expect(existsSync(dst)).toBe(false);
	});

	test("merges home, provider, agent and project sources in order", async () => {
		writeFileSync(dir.join("lsp.json"), JSON.stringify({ servers: { gopls: { command: "home-gopls" } } }));
		writeFileSync(path.join(cwd, "go.mod"), "");
		writeFileSync(path.join(cwd, "taplo.toml"), "");
		provide({ servers: { gopls: { command: process.execPath }, taplo: TAPLO } });
		expect((await loadConfigAsync(cwd)).servers.gopls?.command).toBe(process.execPath);

		const userCommand = dir.join("user-gopls");
		writeFileSync(userCommand, `#!${process.execPath}\n`, { mode: 0o755 });
		writeFileSync(path.join(agentDir, "lsp.json"), JSON.stringify({ servers: { gopls: { command: userCommand } } }));
		expect((await loadConfigAsync(cwd)).servers.gopls).toMatchObject({
			command: userCommand,
			args: defaults.gopls.args,
		});

		writeFileSync(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { taplo: { args: ["lsp", "stdio"] } } }));
		expect((await loadConfigAsync(cwd)).servers.taplo).toMatchObject({ ...TAPLO, args: ["lsp", "stdio"] });
	});

	test("warns once on non-zero exit and ignores even valid stdout", async () => {
		const baseline = loadConfig(cwd);
		const command = providerScript(`console.log('{"disabled":true}'); console.error('  failed  '); process.exit(7);`);
		expect(await loadConfigAsync(cwd)).toEqual(baseline);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ command, cwd, exitCode: 7, stderr: "failed" }),
		);
	});

	test("accepts exactly 8 MiB of provider stdout", async () => {
		providerScript(`await Bun.write(Bun.stdout, '{"disabled":true}'.padEnd(8 * 1024 * 1024));`);
		expect((await loadConfigAsync(cwd)).servers).toEqual({});
		expect(warn).not.toHaveBeenCalled();
	});

	test("terminates a provider whose stdout exceeds 8 MiB in bytes, warning once", async () => {
		const baseline = loadConfig(cwd);
		const command = providerScript(`
import { writeFileSync } from "node:fs";
Bun.serve({ port: 0, fetch: () => new Response() });
process.on("SIGTERM", () => {
	writeFileSync("terminated", "");
	process.exit(0);
});
console.log(JSON.stringify({ disabled: true, padding: "é".repeat(4 * 1024 * 1024) }));`);
		expect(await loadConfigAsync(cwd, AbortSignal.timeout(3_000))).toEqual(baseline);
		await waitForFile("terminated");
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith("LSP config provider output exceeded size limit.", { command, cwd });
	});

	test.each([0, 7])("retains only the last 16 KiB of stderr (exit %i)", async exitCode => {
		const baseline = loadConfig(cwd);
		const tail = "é".repeat(8 * 1024 - 2) + "last";
		const command = providerScript(`
await Bun.write(Bun.stderr, "discarded".repeat(5 * 1024) + ${JSON.stringify(tail)});
await Bun.write(Bun.stdout, '{"disabled":true}');
process.exit(${exitCode});`);
		const config = await loadConfigAsync(cwd);
		if (exitCode === 0) {
			expect(config.servers).toEqual({});
			expect(warn).not.toHaveBeenCalled();
		} else {
			expect(config).toEqual(baseline);
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith(
				"LSP config provider failed.",
				expect.objectContaining({ command, cwd, exitCode, stderr: tail }),
			);
		}
	});

	test.each(["{oops", "null"])("warns once on invalid provider output %j", async output => {
		const baseline = loadConfig(cwd);
		const command = providerScript(`console.log(${JSON.stringify(output)});`);
		expect(await loadConfigAsync(cwd)).toEqual(baseline);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(expect.any(String), { command, cwd });
	});

	test("warns once when the provider cannot be spawned", async () => {
		const baseline = loadConfig(cwd);
		const command = dir.join("missing-provider");
		process.env.PI_LSP_CONFIG_COMMAND = command;
		expect(await loadConfigAsync(cwd)).toEqual(baseline);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ command, cwd }));
	});
});
