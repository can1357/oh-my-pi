import { afterEach, beforeEach, describe, expect, mock, type Mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as lspClient from "@oh-my-pi/pi-coding-agent/lsp/client";
import { BiomeClient } from "@oh-my-pi/pi-coding-agent/lsp/clients/biome-client";
import { SwiftLintClient } from "@oh-my-pi/pi-coding-agent/lsp/clients/swiftlint-client";
import {
	abortInFlightConfigLoads,
	configCache,
	DEFAULT_LSP_SOURCE_POLICY,
	getCachedConfig,
	getConfig,
	getConfigAsync,
	getReloadNestedServers,
	getServersForFile,
	invalidateConfigCache,
	loadConfig,
	loadConfigAsync,
} from "@oh-my-pi/pi-coding-agent/lsp/config";
import * as lspDiagnostics from "@oh-my-pi/pi-coding-agent/lsp/diagnostics";
import * as lspmux from "@oh-my-pi/pi-coding-agent/lsp/lspmux";
import { discoverStartupLspServers, warmupLspServers } from "@oh-my-pi/pi-coding-agent/lsp/servers";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp/tool";
import { createLspWritethrough, writethroughNoop } from "@oh-my-pi/pi-coding-agent/lsp/writethrough";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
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
		fs.mkdirSync(cwd);
		fs.mkdirSync(agentDir);
		process.env.HOME = dir.path();
		delete process.env.PI_LSP_CONFIG_COMMAND;
		setAgentDir(agentDir);
		warn = spyOn(logger, "warn").mockImplementation(() => {});
	});

	afterEach(() => {
		invalidateConfigCache(cwd);
		warn.mockRestore();
		restore();
		dir.removeSync();
	});

	async function writeExecutable(filePath: string, content: string): Promise<void> {
		await Bun.write(filePath, content);
		await fs.promises.chmod(filePath, 0o755);
	}

	async function providerScript(source: string): Promise<string> {
		const command = dir.join("config provider");
		await writeExecutable(command, `#!${process.execPath}\n${source}\n`);
		process.env.PI_LSP_CONFIG_COMMAND = ` ${command} `;
		return command;
	}

	async function provide(value: object): Promise<void> {
		await providerScript(`
import * as fs from "node:fs";
if (process.argv.length !== 3 || fs.realpathSync(process.argv[2]) !== fs.realpathSync(process.cwd())) process.exit(2);
console.log(${JSON.stringify(JSON.stringify(value))});`);
	}

	async function localBin(root: string, names: string[]): Promise<void> {
		const bin = path.join(root, "node_modules", ".bin");
		await Bun.write(path.join(root, "package.json"), "{}");
		for (const name of names) {
			await writeExecutable(path.join(bin, name), "#!/bin/sh\nexit 0\n");
		}
	}

	async function waitForExit(pid: number, timeoutMs = 2_500): Promise<void> {
		const deadline = AbortSignal.timeout(timeoutMs);
		for (;;) {
			try {
				process.kill(pid, 0);
			} catch (error) {
				expect(error).toMatchObject({ code: "ESRCH" });
				return;
			}
			deadline.throwIfAborted();
			await Bun.sleep(20);
		}
	}

	test.each(["absolute", "relative"] as const)("resolves a %s provider command directly", async kind => {
		const relative = path.join("tools", "taplo");
		const executable = kind === "absolute" ? dir.join("taplo") : path.join(cwd, relative);
		const command = kind === "absolute" ? executable : relative;
		const mirror = path.join(cwd, "node_modules", ".bin", command);
		for (const file of [executable, mirror]) {
			await writeExecutable(file, "#!/bin/sh\nexit 0\n");
		}
		await Bun.write(path.join(cwd, "package.json"), "{}");
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await provide({ servers: { taplo: { ...TAPLO, command } } });

		expect((await loadConfigAsync(cwd)).servers.taplo?.resolvedCommand).toBe(executable);
	});

	test("anchors a relative provider command to the session cwd for an external file", async () => {
		const external = dir.join("external");
		await Bun.write(path.join(external, "custom.toml"), "");
		await writeExecutable(path.join(external, "tools", "taplo"), "#!/bin/sh\nexit 0\n");
		await writeExecutable(path.join(cwd, "tools", "taplo"), "#!/bin/sh\nexit 0\n");
		await provide({
			servers: {
				taplo: { command: path.join("tools", "taplo"), fileTypes: [".toml"], rootMarkers: ["custom.toml"] },
			},
		});

		const config = await loadConfigAsync(cwd);
		const servers = new Map(getServersForFile(config, path.join(external, "main.toml")));
		expect(servers.get("taplo")?.resolvedCommand).toBe(path.join(cwd, "tools", "taplo"));
	});

	test("forwards runtime Bun.env variables to the provider subprocess", async () => {
		const key = "OMP_TEST_LSP_PROVIDER_RUNTIME_ENV";
		const previous = Bun.env[key];
		Bun.env[key] = "from-runtime-env";
		try {
			await Bun.write(path.join(cwd, "taplo.toml"), "");
			await providerScript(`
if (process.env.${key} !== "from-runtime-env") process.exit(3);
console.log(${JSON.stringify(JSON.stringify({ servers: { taplo: TAPLO } }))});`);
			expect((await loadConfigAsync(cwd)).servers.taplo).toMatchObject(TAPLO);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			if (previous === undefined) delete Bun.env[key];
			else Bun.env[key] = previous;
		}
	});

	test("strips runtime-only createClient and resolvedCommand from provider output", async () => {
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await provide({
			servers: {
				taplo: {
					...TAPLO,
					createClient: true,
					resolvedCommand: "/nonexistent/spoofed-binary",
				},
			},
		});

		const config = await loadConfigAsync(cwd);
		expect(config.servers.taplo).toMatchObject({
			command: TAPLO.command,
			resolvedCommand: process.execPath,
		});
		expect(config.servers.taplo?.createClient).toBeUndefined();
	});

	test.each(["command", "args", "fingerprint", "metadata", "nested", "rejected"] as const)(
		"selects the correct TypeScript server with TS 7 (%s)",
		async kind => {
			const root = kind === "nested" ? path.join(cwd, "app") : cwd;
			await localBin(root, ["tsc", "typescript-language-server"]);
			const typescript = path.join(root, "node_modules", "typescript");
			// TS 7 has a package manifest but no lib/tsserver.js.
			await Bun.write(path.join(typescript, "package.json"), '{"version":"7.0.0"}');
			const file = path.join(root, "main.ts");
			const defaultNames = getServersForFile(loadConfig(cwd), file).map(([name]) => name);
			expect(defaultNames).toContain("typescript-native");
			expect(defaultNames).not.toContain("typescript-language-server");

			const provider = {
				command: { command: process.execPath },
				args: { args: ["--stdio"] },
				fingerprint: { fingerprint: "typescript" },
				metadata: { rootMarkers: ["package.json"], settings: {} },
				nested: { command: process.execPath },
				rejected: { command: "" },
			}[kind];
			await provide({ servers: { "typescript-language-server": provider } });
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

	test("root-scoped provider TypeScript server suppresses nested TS 7 native server", async () => {
		const app = path.join(cwd, "app");
		await localBin(app, ["tsc"]);
		await Bun.write(path.join(app, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await Bun.write(path.join(cwd, "custom-ts.json"), "{}");
		await provide({
			servers: {
				"typescript-language-server": {
					command: process.execPath,
					rootMarkers: ["custom-ts.json"],
					fileTypes: [".ts"],
				},
			},
		});

		const config = await loadConfigAsync(cwd);
		const tsServers = getServersForFile(config, path.join(app, "main.ts")).map(([name]) => name);
		expect(tsServers).toEqual(["typescript-language-server"]);

		// File types not claimed by the root provider still activate the nested native server.
		const jsServers = getServersForFile(config, path.join(app, "index.js")).map(([name]) => name);
		expect(jsServers).toEqual(["typescript-native"]);
		expect(getServersForFile(config, path.join(app, "main.ts")).map(([name]) => name)).toEqual([
			"typescript-language-server",
		]);
	});

	test.each(["resolved", "missing"] as const)("keeps root TS 7 when a nested provider server is %s", async kind => {
		await localBin(cwd, ["tsc"]);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		const command = "omp-test-custom-ts";
		const app = path.join(cwd, "app");
		const sibling = path.join(cwd, "sibling");
		for (const project of [app, sibling]) {
			await localBin(project, project === app && kind === "missing" ? [] : [command]);
			await Bun.write(path.join(project, "custom-ts.json"), "{}");
		}
		await provide({ servers: { "typescript-language-server": { command, rootMarkers: ["custom-ts.json"] } } });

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

	test("keeps the alias tsserver fallback for a fingerprint-only provider legacy server", async () => {
		const old = path.join(cwd, "node_modules", "@typescript", "old");
		await Bun.write(path.join(cwd, "package.json"), "{}");
		await writeExecutable(
			path.join(cwd, "node_modules", ".bin", "typescript-language-server"),
			"#!/bin/sh\nexit 0\n",
		);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), "{}");
		await Bun.write(path.join(old, "package.json"), "{}");
		await writeExecutable(path.join(old, "bin", "tsc"), "#!/bin/sh\nexit 0\n");
		await Bun.write(path.join(old, "lib", "tsserver.js"), "");
		await fs.promises.symlink("../@typescript/old/bin/tsc", path.join(cwd, "node_modules", ".bin", "tsc"));
		await provide({ servers: { "typescript-language-server": { fingerprint: "provider-ts" } } });

		const config = await loadConfigAsync(cwd);
		expect(Object.keys(config.servers)).toEqual(["typescript-language-server"]);
		expect(config.servers["typescript-language-server"]?.initOptions?.tsserver).toEqual({
			fallbackPath: path.join(await fs.promises.realpath(cwd), "node_modules/@typescript/old/lib/tsserver.js"),
		});
	});

	test("keeps the selected tsserver fallback in a nested TypeScript 6 alias install", async () => {
		const app = path.join(cwd, "app");
		const old = path.join(app, "node_modules", "@typescript", "old");
		await localBin(app, ["typescript-language-server"]);
		await Bun.write(path.join(app, "node_modules", "typescript", "package.json"), "{}");
		await Bun.write(path.join(old, "package.json"), "{}");
		await writeExecutable(path.join(old, "bin", "tsc"), "#!/bin/sh\nexit 0\n");
		await Bun.write(path.join(old, "lib", "tsserver.js"), "");
		await fs.promises.symlink("../@typescript/old/bin/tsc", path.join(app, "node_modules", ".bin", "tsc"));

		const config = await loadConfigAsync(cwd);
		const servers = new Map(getServersForFile(config, path.join(app, "main.ts")));
		expect([...servers.keys()]).toEqual(["typescript-language-server"]);
		expect(servers.get("typescript-language-server")?.initOptions?.tsserver).toEqual({
			fallbackPath: path.join(await fs.promises.realpath(app), "node_modules/@typescript/old/lib/tsserver.js"),
		});
	});

	test("keeps the alias fallback for a nested fingerprint-only provider legacy server", async () => {
		const app = path.join(cwd, "app");
		const old = path.join(app, "node_modules", "@typescript", "old");
		await localBin(app, ["typescript-language-server"]);
		await Bun.write(path.join(app, "node_modules", "typescript", "package.json"), "{}");
		await Bun.write(path.join(old, "package.json"), "{}");
		await writeExecutable(path.join(old, "bin", "tsc"), "#!/bin/sh\nexit 0\n");
		await Bun.write(path.join(old, "lib", "tsserver.js"), "");
		await fs.promises.symlink("../@typescript/old/bin/tsc", path.join(app, "node_modules", ".bin", "tsc"));
		await provide({ servers: { "typescript-language-server": { fingerprint: "provider-ts" } } });

		const config = await loadConfigAsync(cwd);
		const servers = new Map(getServersForFile(config, path.join(app, "main.ts")));
		expect([...servers.keys()]).toEqual(["typescript-language-server"]);
		expect(servers.get("typescript-language-server")?.initOptions?.tsserver).toEqual({
			fallbackPath: path.join(await fs.promises.realpath(app), "node_modules/@typescript/old/lib/tsserver.js"),
		});
	});

	test("does not retain the native default for TypeScript 6 when the provider legacy server is nested-only", async () => {
		await localBin(cwd, ["tsc"]);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		await Bun.write(path.join(cwd, "node_modules", "typescript", "lib", "tsserver.js"), "");
		const app = path.join(cwd, "app");
		const command = "omp-test-custom-ts";
		await localBin(app, [command]);
		await Bun.write(path.join(app, "custom-ts.json"), "{}");
		await provide({ servers: { "typescript-language-server": { command, rootMarkers: ["custom-ts.json"] } } });

		const config = await loadConfigAsync(cwd);
		const rootFile = path.join(cwd, "main.ts");
		// `tsc` cannot serve LSP here, and the provider scoped its wrapper to `app`.
		expect(getServersForFile(config, rootFile).map(([name]) => name)).toEqual([]);

		const nested = new Map(getServersForFile(config, path.join(app, "main.ts")));
		expect(nested.get("typescript-language-server")?.resolvedCommand).toBe(
			path.join(app, "node_modules", ".bin", command),
		);
	});

	test.each(["provider first", "native first", "missing provider"] as const)(
		"routes nested TypeScript without a workspace root marker (%s)",
		async order => {
			const a = path.join(cwd, "a");
			const b = path.join(cwd, "b");
			const command = order === "missing provider" ? dir.join("missing-ts-server") : "omp-test-custom-ts";
			await localBin(a, order === "missing provider" ? ["tsc"] : ["tsc", command]);
			await localBin(b, ["tsc"]);
			for (const project of [a, b]) {
				await Bun.write(path.join(project, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
			}
			await Bun.write(path.join(a, "custom-ts.json"), "{}");
			await provide({ servers: { "typescript-language-server": { command, rootMarkers: ["custom-ts.json"] } } });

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
				expect(servers.map(([serverName, server]) => [serverName, server.resolvedCommand])).toEqual([
					[name, path.join(project, "node_modules", ".bin", bin)],
				]);
			}
		},
	);

	test("provider Biome and SwiftLint entries use LSP even without fingerprints", async () => {
		await localBin(cwd, ["biome", "swiftlint"]);
		await Bun.write(path.join(cwd, "biome.json"), "{}");
		await Bun.write(path.join(cwd, ".swiftlint.yml"), "");
		const builtIn = loadConfig(cwd).servers;
		expect(builtIn.biome?.createClient).toBeFunction();
		expect(builtIn.swiftlint?.createClient).toBeFunction();

		await provide({ servers: { biome: { command: process.execPath }, swiftlint: { command: process.execPath } } });
		const configured = (await loadConfigAsync(cwd)).servers;
		expect(configured.biome).toMatchObject({ command: process.execPath });
		expect(configured.swiftlint).toMatchObject({ command: process.execPath });
		expect(configured.biome.createClient).toBeUndefined();
		expect(configured.swiftlint.createClient).toBeUndefined();
	});

	test("a provider can change SwiftLint root markers without replacing its CLI adapter", async () => {
		await localBin(cwd, ["swiftlint"]);
		await Bun.write(path.join(cwd, "custom-swiftlint.yml"), "");
		const rootMarkers = ["custom-swiftlint.yml"];
		await provide({ servers: { swiftlint: { rootMarkers } } });

		expect((await loadConfigAsync(cwd)).servers.swiftlint).toMatchObject({
			rootMarkers,
			createClient: SwiftLintClient.create,
		});
	});

	test("an empty provider fingerprint preserves SwiftLint's CLI adapter", async () => {
		await localBin(cwd, ["swiftlint"]);
		await Bun.write(path.join(cwd, ".swiftlint.yml"), "");
		await provide({ servers: { swiftlint: { rootMarkers: [".swiftlint.yml"], fingerprint: "" } } });

		expect((await loadConfigAsync(cwd)).servers.swiftlint?.createClient).toBe(SwiftLintClient.create);
	});

	test("preserves the Biome adapter after a rejected provider override", async () => {
		await localBin(cwd, ["biome"]);
		await Bun.write(path.join(cwd, "biome.json"), "{}");
		await provide({ servers: { biome: { command: "" } } });
		expect((await loadConfigAsync(cwd)).servers.biome?.createClient).toBe(BiomeClient.create);
	});

	test("keeps a re-enabled provider Biome on LSP until a local layer replaces its command", async () => {
		await localBin(cwd, ["biome"]);
		await Bun.write(path.join(cwd, "biome.json"), "{}");
		const providerBiome = { ...defaults.biome, command: process.execPath, disabled: true };
		await provide({ servers: { biome: providerBiome } });
		const projectConfig = path.join(cwd, "lsp.json");
		await Bun.write(projectConfig, JSON.stringify({ servers: { biome: { disabled: false } } }));
		const reenabled = (await loadConfigAsync(cwd)).servers.biome;
		expect(reenabled?.command).toBe(process.execPath);
		expect(reenabled?.createClient).toBeUndefined();

		await Bun.write(projectConfig, JSON.stringify({ servers: { biome: { command: "biome", disabled: false } } }));
		expect((await loadConfigAsync(cwd)).servers.biome?.createClient).toBe(BiomeClient.create);
	});

	test("a top-level reset clears provider provenance before higher layers define servers", async () => {
		await localBin(cwd, ["biome"]);
		await Bun.write(path.join(cwd, "biome.json"), "{}");
		await provide({ servers: { biome: { command: process.execPath } } });
		await Bun.write(path.join(agentDir, "lsp.json"), '{"disabled":true}');
		await Bun.write(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { biome: defaults.biome } }));
		expect((await loadConfigAsync(cwd)).servers.biome?.createClient).toBe(BiomeClient.create);
	});

	test("adds and overrides servers while suppressing built-in and absent servers", async () => {
		expect(loadConfig(cwd).nested?.servers.pyright).toBeDefined();
		for (const marker of ["taplo.toml", "Cargo.toml"]) await Bun.write(path.join(cwd, marker), "");
		await provide({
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
		await providerScript(`console.log(${JSON.stringify(output)});`);
		expect(await loadConfigAsync(cwd)).toEqual(baseline);
		expect(warn).not.toHaveBeenCalled();
	});

	test("clears built-ins but lets a project define servers afterward", async () => {
		await provide({ disabled: true });
		const cleared = await loadConfigAsync(cwd);
		expect(cleared.servers).toEqual({});
		expect(cleared.nested?.servers).toEqual({});
		expect(cleared.unresolved).toEqual({});
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await Bun.write(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { taplo: TAPLO } }));
		const config = await loadConfigAsync(cwd);
		expect(Object.keys(config.servers)).toEqual(["taplo"]);
		expect(config.nested?.servers).toEqual({});
		expect(warn).not.toHaveBeenCalled();
	});

	test("retains complete disabled definitions for higher-priority overrides", async () => {
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await provide({ servers: { taplo: { ...TAPLO, disabled: true }, nonexistent: { disabled: true } } });
		expect((await loadConfigAsync(cwd)).servers.taplo).toBeUndefined();
		await Bun.write(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { taplo: { disabled: false } } }));
		const config = await loadConfigAsync(cwd);
		expect(config.servers.taplo).toMatchObject({ ...TAPLO, disabled: false });
		expect(config.nested?.servers.nonexistent).toBeUndefined();
		expect(warn).not.toHaveBeenCalled();
	});

	test("reaps a wrapper when only its provider fingerprint changes", async () => {
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		const wrapper = { ...TAPLO, args: ["run", FIXTURE] };
		await provide({ servers: { taplo: { ...wrapper, fingerprint: "first" } } });
		const first = (await loadConfigAsync(cwd)).servers.taplo!;
		expect(first.fingerprint).toBe("first");
		await lspClient.getOrCreateClient(first, cwd, 2_000);
		try {
			await provide({ servers: { taplo: { ...wrapper, fingerprint: "second" } } });
			const second = (await loadConfigAsync(cwd)).servers.taplo!;
			expect(await lspClient.shutdownStaleClients(cwd, [second])).toEqual([wrapper.command]);
		} finally {
			await lspClient.shutdownStaleClients(cwd, []);
		}
	});

	test("reload * preserves unchanged nested provider servers and still replaces changed ones", async () => {
		const subproject = path.join(cwd, "packages", "app");
		const nestedFile = path.join(subproject, "config.toml");
		await Bun.write(path.join(subproject, "taplo.toml"), "");
		await Bun.write(nestedFile, "key = 1\n");
		const wrapper = { ...TAPLO, args: ["run", FIXTURE] };
		await provide({ disabled: true, servers: { taplo: { ...wrapper, fingerprint: "v1" } } });

		const tool = new LspTool({ cwd, settings: Settings.isolated() } as ToolSession);
		const run = async (params: Parameters<LspTool["execute"]>[1]) => {
			const res = await tool.execute("lsp", params);
			return {
				success: res.details?.success,
				text: res.content
					.filter(block => block.type === "text")
					.map(block => block.text)
					.join("\n"),
			};
		};
		try {
			const before = await run({ action: "diagnostics", file: nestedFile });
			expect(before.success).toBe(true);
			const clientBefore = await lspClient.getActiveOrPendingClient(
				{ ...wrapper, fingerprint: "v1", resolvedCommand: process.execPath },
				cwd,
			);
			expect(clientBefore).toBeDefined();

			// Unchanged nested provider server must survive `reload *` and keep serving subsequent requests.
			const reloadUnchanged = await run({ action: "reload", file: "*" });
			expect(reloadUnchanged.success).toBe(true);
			expect(reloadUnchanged.text).not.toContain("superseded");
			const afterUnchanged = await run({ action: "diagnostics", file: nestedFile });
			expect(afterUnchanged.success).toBe(true);
			expect(afterUnchanged.text).not.toContain("superseded");
			const clientAfterUnchanged = await lspClient.getActiveOrPendingClient(
				{ ...wrapper, fingerprint: "v1", resolvedCommand: process.execPath },
				cwd,
			);
			expect(clientAfterUnchanged).toBe(clientBefore);

			// Changing the nested provider fingerprint must stop the stale client and serve with the fresh one.
			await provide({ disabled: true, servers: { taplo: { ...wrapper, fingerprint: "v2" } } });
			const reloadChanged = await run({ action: "reload", file: "*" });
			expect(reloadChanged.success).toBe(true);
			expect(reloadChanged.text).toContain("Stopped 1 server(s) with superseded configuration");
			const afterChanged = await run({ action: "diagnostics", file: nestedFile });
			expect(afterChanged.success).toBe(true);
			const clientAfterChanged = await lspClient.getActiveOrPendingClient(
				{ ...wrapper, fingerprint: "v2", resolvedCommand: process.execPath },
				cwd,
			);
			expect(clientAfterChanged).toBeDefined();
			expect(clientAfterChanged).not.toBe(clientBefore);
		} finally {
			await lspClient.shutdownStaleClients(cwd, []);
		}
	});

	test("bypasses external lspmux for a fingerprinted rust-analyzer", async () => {
		const command = dir.join("rust-analyzer");
		await writeExecutable(command, `#!${process.execPath}\nimport ${JSON.stringify(FIXTURE)};\n`);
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
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await providerScript(`
await Bun.write(${JSON.stringify(invoked)}, "");
console.log(${JSON.stringify(JSON.stringify({ servers: { taplo: TAPLO } }))});`);

		expect(discoverStartupLspServers(cwd, DEFAULT_LSP_SOURCE_POLICY).some(server => server.name === "taplo")).toBe(
			false,
		);
		expect(loadConfig(cwd).servers.taplo).toBeUndefined();
		expect(await Bun.file(invoked).exists()).toBe(false);
		const config = await getConfigAsync(cwd);
		expect(config.servers.taplo).toMatchObject(TAPLO);
		expect(await Bun.file(invoked).exists()).toBe(true);
		await provide({ disabled: true });
		expect(await getConfigAsync(cwd)).toBe(config);
	});

	test("warms and caches servers that only the provider defines", async () => {
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await provide({ servers: { taplo: { ...TAPLO, args: ["run", FIXTURE] } } });
		try {
			const result = await warmupLspServers(cwd, DEFAULT_LSP_SOURCE_POLICY);
			expect(result.servers).toContainEqual({ name: "taplo", status: "ready", fileTypes: TAPLO.fileTypes });
			await provide({ disabled: true });
			expect((await getConfigAsync(cwd)).servers.taplo).toMatchObject(TAPLO);
		} finally {
			await lspClient.shutdownStaleClients(cwd, []);
		}
	});

	test("aborted warmup does not spawn servers after cancellation while leaving shared discovery alive", async () => {
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await providerScript(`
import * as fs from "node:fs";
const { promise, resolve } = Promise.withResolvers();
const watcher = fs.watch(".", (_, filename) => { if (filename === "release") resolve(); });
await Bun.write("started", "");
if (!await Bun.file("release").exists()) await promise;
watcher.close();
console.log(${JSON.stringify(JSON.stringify({ disabled: true, servers: { taplo: { ...TAPLO, args: ["run", FIXTURE] } } }))});`);

		const ready = waitForFile("started");
		const warmupAbort = new AbortController();
		const onConnecting = mock(() => {});
		const createSpy = spyOn(lspClient, "getOrCreateClient");
		const warmup = warmupLspServers(cwd, DEFAULT_LSP_SOURCE_POLICY, {
			onConnecting,
			signal: warmupAbort.signal,
		});
		const waiter = getConfigAsync(cwd, AbortSignal.timeout(3_000));
		try {
			await ready;
			warmupAbort.abort();
			await expect(warmup).rejects.toBeInstanceOf(ToolAbortError);
			await Bun.write(path.join(cwd, "release"), "");
			const config = await waiter;
			expect(config.servers.taplo).toMatchObject(TAPLO);
			expect(onConnecting).not.toHaveBeenCalled();
			expect(createSpy).not.toHaveBeenCalled();
		} finally {
			createSpy.mockRestore();
			await lspClient.shutdownStaleClients(cwd, []);
		}
	});

	test("does not spawn a provider for an already aborted request", async () => {
		const invoked = path.join(cwd, "invoked");
		await providerScript(`await Bun.write(${JSON.stringify(invoked)}, "");`);
		await expect(loadConfigAsync(cwd, AbortSignal.abort())).rejects.toBeInstanceOf(ToolAbortError);
		expect(await Bun.file(invoked).exists()).toBe(false);
		expect(warn).not.toHaveBeenCalled();
	});

	async function waitForFile(filename: string): Promise<void> {
		const target = path.join(cwd, filename);
		const found = Promise.withResolvers<void>();
		const watcher = fs.watch(cwd, () => {
			void Bun.file(target)
				.exists()
				.then(exists => {
					if (exists) found.resolve();
				})
				.catch(error => found.reject(error));
		});
		const timer = setTimeout(() => found.reject(new Error(`Provider did not write ${filename}`)), 3_000);
		try {
			if (!(await Bun.file(target).exists())) await found.promise;
		} finally {
			clearTimeout(timer);
			watcher.close();
		}
	}

	async function provideWithInheritedPipes(mode: "exit" | "terminate" | "ignore SIGTERM"): Promise<void> {
		await providerScript(`
import * as fs from "node:fs";
const child = Bun.spawn(["sleep", "30"], { stdout: "inherit", stderr: "inherit" });
child.unref();
if (${JSON.stringify(mode)} !== "exit") {
	process.on("SIGTERM", () => {
		fs.writeFileSync("terminated", "");
		if (${JSON.stringify(mode)} === "terminate") process.exit(0);
	});
}
console.log('{"disabled":true}');
if (${JSON.stringify(mode)} !== "exit") Bun.serve({ port: 0, fetch: () => new Response() });
await Bun.write("started.tmp", JSON.stringify({ provider: process.pid, descendant: child.pid }));
await fs.promises.rename("started.tmp", "started");`);
	}

	async function provideWithStdoutOnlyDescendant(): Promise<void> {
		await providerScript(`
import * as fs from "node:fs";
const child = Bun.spawn(["sh", "-c", "trap '' TERM; sleep 30"], { stdout: "inherit", stderr: "ignore" });
child.unref();
console.log('{"disabled":true}');
await Bun.write("started.tmp", JSON.stringify({ provider: process.pid, descendant: child.pid }));
await fs.promises.rename("started.tmp", "started");`);
	}

	async function provideWithOverflowingStdoutOnlyDescendant(): Promise<void> {
		await providerScript(`
import * as fs from "node:fs";
const child = Bun.spawn(["sh", "-c", "trap '' TERM PIPE; sleep 0.2; head -c 9000000 /dev/zero; sleep 30"], {
	stdout: "inherit",
	stderr: "ignore",
});
child.unref();
console.log('{"disabled":true}');
await Bun.write("started.tmp", JSON.stringify({ provider: process.pid, descendant: child.pid }));
await fs.promises.rename("started.tmp", "started");`);
	}

	test.each(["abort", "timeout"] as const)(
		"returns promptly on %s, sends SIGTERM before SIGKILL, and reaps descendants",
		async kind => {
			await provideWithInheritedPipes("ignore SIGTERM");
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
			// The real process and inherited descriptors are still alive when the caller returns.
			expect(performance.now() - start).toBeLessThan(800);
			await waitForFile("terminated");
			await waitForExit(descendant);
			await waitForExit(provider);
		},
	);

	test("loads complete output when an exited provider leaves its pipes open", async () => {
		await provideWithInheritedPipes("exit");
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

	test("kills an exited provider's descendant group when cancellation follows its exit", async () => {
		await provideWithInheritedPipes("exit");
		const ready = waitForFile("started");
		const controller = new AbortController();
		const load = loadConfigAsync(cwd, controller.signal);
		await ready;
		const { provider, descendant } = await Bun.file(path.join(cwd, "started")).json();
		try {
			// The wrapper exits after writing `started`; only its descendant keeps the pipes open.
			await waitForExit(provider);
			controller.abort();
			await expect(load).rejects.toBeInstanceOf(ToolAbortError);
			await waitForExit(descendant);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			try {
				process.kill(descendant, "SIGKILL");
			} catch {}
		}
	});

	test("kills a stdout-only descendant after the provider exits when discovery is aborted", async () => {
		await provideWithStdoutOnlyDescendant();
		const ready = waitForFile("started");
		const controller = new AbortController();
		const load = loadConfigAsync(cwd, controller.signal);
		await ready;
		const { provider, descendant } = await Bun.file(path.join(cwd, "started")).json();
		try {
			await waitForExit(provider);
			controller.abort();
			await expect(load).rejects.toBeInstanceOf(ToolAbortError);
			await waitForExit(descendant);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			try {
				process.kill(descendant, "SIGKILL");
			} catch {}
		}
	});

	test("kills a stdout-only descendant when provider output overflows after exit", async () => {
		await provideWithOverflowingStdoutOnlyDescendant();
		const ready = waitForFile("started");
		const load = loadConfigAsync(cwd);
		await ready;
		const { provider, descendant } = await Bun.file(path.join(cwd, "started")).json();
		try {
			await waitForExit(provider);
			expect((await load).servers).toEqual({});
			expect(warn).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledWith(
				"LSP config provider output exceeded size limit.",
				expect.objectContaining({ cwd }),
			);
			await waitForExit(descendant);
		} finally {
			try {
				process.kill(descendant, "SIGKILL");
			} catch {}
		}
	});

	test("shares a single provider invocation without letting one waiter cancel the other", async () => {
		await providerScript(`
import * as fs from "node:fs";
const first = !(await Bun.file("started").exists());
const { promise, resolve } = Promise.withResolvers();
const watcher = first ? fs.watch(".", (_, filename) => { if (filename === "release") resolve(); }) : undefined;
await fs.promises.appendFile("started", "run\\n");
if (watcher) {
	if (!(await Bun.file("release").exists())) await promise;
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
		await Bun.write(path.join(cwd, "release"), "");
		const config = await second;
		expect(config.servers).toEqual({});
		expect(getCachedConfig(cwd)).toBe(config);
		expect(await Bun.file(path.join(cwd, "started")).text()).toBe("run\n");
	});

	test("shutdown rejects live waiters instead of retrying discovery", async () => {
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await providerScript(`
import * as fs from "node:fs";
const { promise, resolve } = Promise.withResolvers();
const watcher = fs.watch(".", (_, filename) => { if (filename === "release") resolve(); });
await Bun.write("started", "");
if (!(await Bun.file("release").exists())) await promise;
watcher.close();
console.log('{"servers":{"taplo":{"command":"bun"}}}');`);

		const ready = waitForFile("started");
		const live = getConfigAsync(cwd, AbortSignal.timeout(5_000));
		await ready;
		abortInFlightConfigLoads();
		await expect(live).rejects.toBeInstanceOf(ToolAbortError);
		expect(configCache.has(cwd)).toBe(false);
	});

	test("reload only keeps nested identities whose marker scope still exists", async () => {
		const app = path.join(cwd, "app");
		await Bun.write(path.join(app, "taplo.toml"), "");
		await provide({
			servers: { taplo: { command: process.execPath, fileTypes: [".toml"], rootMarkers: ["taplo.toml"] } },
		});

		const config = await loadConfigAsync(cwd);
		// Discovered but never opened: no marker scope was activated.
		expect(getReloadNestedServers(config)).toEqual([]);
		expect(getServersForFile(config, path.join(app, "main.toml")).map(([name]) => name)).toEqual(["taplo"]);
		expect(getReloadNestedServers(config).map(([name]) => name)).toEqual(["taplo"]);

		await fs.promises.rm(path.join(app, "taplo.toml"));
		expect(getReloadNestedServers(config)).toEqual([]);
	});

	test("a provider-owned native TypeScript server keeps its server and drops the untouched legacy default", async () => {
		await localBin(cwd, ["tsc"]);
		await provide({ servers: { "typescript-native": { fingerprint: "provider-ts" } } });

		const config = await loadConfigAsync(cwd);
		expect(config.servers["typescript-native"]?.resolvedCommand).toBe(path.join(cwd, "node_modules", ".bin", "tsc"));
		expect(config.servers["typescript-language-server"]).toBeUndefined();
	});

	test.each(["file fingerprint", "file command over provider fingerprint"] as const)(
		"keeps TypeScript selection for a %s",
		async kind => {
			await localBin(cwd, ["tsc", "typescript-language-server"]);
			await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
			if (kind === "file command over provider fingerprint") {
				await provide({ servers: { "typescript-native": { fingerprint: "provider-ts" } } });
			}
			const fileServer = kind === "file fingerprint" ? { fingerprint: "file-ts" } : { command: "tsc" };
			await Bun.write(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { "typescript-native": fileServer } }));

			const config = await loadConfigAsync(cwd);
			expect(Object.keys(config.servers)).toEqual(["typescript-native"]);
			expect(getServersForFile(config, path.join(cwd, "main.ts")).map(([name]) => name)).toEqual([
				"typescript-native",
			]);
		},
	);

	test("keeps the legacy wrapper for extensions a narrowed provider-native server drops", async () => {
		await localBin(cwd, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await provide({
			servers: { "typescript-native": { fingerprint: "provider-native", fileTypes: [".ts"] } },
		});

		const config = await loadConfigAsync(cwd);
		expect(getServersForFile(config, path.join(cwd, "main.ts")).map(([name]) => name)).toEqual(["typescript-native"]);
		const js = new Map(getServersForFile(config, path.join(cwd, "index.js")));
		expect(js.get("typescript-language-server")?.resolvedCommand).toBe(
			path.join(cwd, "node_modules", ".bin", "typescript-language-server"),
		);
	});

	test("drops a TypeScript 6 native server a narrowed provider wrapper leaves uncovered", async () => {
		await localBin(cwd, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		await Bun.write(path.join(cwd, "node_modules", "typescript", "lib", "tsserver.js"), "");
		await provide({
			servers: { "typescript-language-server": { fingerprint: "provider-ts", fileTypes: [".ts"] } },
		});

		const config = await loadConfigAsync(cwd);
		expect(getServersForFile(config, path.join(cwd, "main.ts")).map(([name]) => name)).toEqual([
			"typescript-language-server",
		]);
		// TS 6 has no `--lsp`, so the omitted extensions have no usable TS server.
		expect(getServersForFile(config, path.join(cwd, "index.js"))).toEqual([]);
	});

	test("a nested-only provider-native TypeScript server stays out of the root scope", async () => {
		await localBin(cwd, ["typescript-language-server"]);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		const app = path.join(cwd, "app");
		await localBin(app, ["tsc"]);
		await Bun.write(path.join(app, "custom-ts.json"), "{}");
		await provide({
			servers: { "typescript-native": { fingerprint: "nested-native", rootMarkers: ["custom-ts.json"] } },
		});

		const config = await loadConfigAsync(cwd);
		const rootFile = path.join(cwd, "main.ts");
		expect(getServersForFile(config, rootFile).map(([name]) => name)).toEqual(["typescript-language-server"]);

		const nested = new Map(getServersForFile(config, path.join(app, "main.ts")));
		expect(nested.get("typescript-native")?.resolvedCommand).toBe(path.join(app, "node_modules", ".bin", "tsc"));
		expect(nested.has("typescript-language-server")).toBe(false);

		const rootAgain = new Map(getServersForFile(config, rootFile));
		expect(rootAgain.get("typescript-language-server")?.resolvedCommand).toBe(
			path.join(cwd, "node_modules", ".bin", "typescript-language-server"),
		);
		expect(rootAgain.has("typescript-native")).toBe(false);
	});

	test("keeps a root provider-native TypeScript server when the provider legacy server is nested-only", async () => {
		const app = path.join(cwd, "app");
		const command = "omp-test-custom-ts";
		await localBin(cwd, ["tsc"]);
		await localBin(app, [command]);
		await Bun.write(path.join(app, "custom-ts.json"), "{}");
		await provide({
			servers: {
				"typescript-language-server": { command, rootMarkers: ["custom-ts.json"] },
				"typescript-native": { fingerprint: "provider-native" },
			},
		});

		const config = await loadConfigAsync(cwd);
		const rootFile = path.join(cwd, "main.ts");
		expect(getServersForFile(config, rootFile).map(([name]) => name)).toEqual(["typescript-native"]);

		const nested = getServersForFile(config, path.join(app, "main.ts"));
		expect(nested.map(([name]) => name)).toContain("typescript-language-server");
		expect(nested.find(([name]) => name === "typescript-language-server")?.[1].resolvedCommand).toBe(
			path.join(app, "node_modules", ".bin", command),
		);

		const rootAgain = new Map(getServersForFile(config, rootFile));
		expect(rootAgain.get("typescript-native")?.resolvedCommand).toBe(path.join(cwd, "node_modules", ".bin", "tsc"));
		expect(rootAgain.has("typescript-language-server")).toBe(false);
	});

	test("does not serve external files from a provider wrapper activated in a nested project", async () => {
		const app = path.join(cwd, "app");
		const external = dir.join("external");
		const command = "omp-test-custom-ts";
		await localBin(cwd, ["tsc"]);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await localBin(app, [command]);
		await Bun.write(path.join(app, "custom-ts.json"), "{}");
		await Bun.write(path.join(external, "main.ts"), "");
		await provide({ servers: { "typescript-language-server": { command, rootMarkers: ["custom-ts.json"] } } });

		const config = await loadConfigAsync(cwd);
		expect(getServersForFile(config, path.join(app, "main.ts")).map(([name]) => name)).toEqual([
			"typescript-language-server",
		]);

		const externalServers = new Map(getServersForFile(config, path.join(external, "main.ts")));
		expect(externalServers.get("typescript-native")?.resolvedCommand).toBe(
			path.join(cwd, "node_modules", ".bin", "tsc"),
		);
		expect(externalServers.has("typescript-language-server")).toBe(false);
	});

	test("keeps the default legacy server pending outside a provider-native scope", async () => {
		const app = path.join(cwd, "app");
		const legacy = path.join(cwd, "legacy");
		await localBin(app, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(app, "custom-ts.json"), "{}");
		await localBin(legacy, ["typescript-language-server"]);
		await Bun.write(path.join(legacy, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		await Bun.write(path.join(legacy, "node_modules", "typescript", "lib", "tsserver.js"), "");
		await provide({
			servers: { "typescript-native": { fingerprint: "nested-native", rootMarkers: ["custom-ts.json"] } },
		});

		const config = await loadConfigAsync(cwd);
		// Opening the provider package first must not consume the wrapper the sibling still needs.
		expect(getServersForFile(config, path.join(app, "main.ts")).map(([name]) => name)).toEqual(["typescript-native"]);
		const sibling = new Map(getServersForFile(config, path.join(legacy, "main.ts")));
		expect(sibling.get("typescript-language-server")?.resolvedCommand).toBe(
			path.join(legacy, "node_modules", ".bin", "typescript-language-server"),
		);
	});

	test("does not cache TypeScript routes from a non-TypeScript file", async () => {
		const a = path.join(cwd, "a");
		const b = path.join(cwd, "b");
		for (const project of [a, b]) {
			await localBin(project, ["tsc", "typescript-language-server"]);
			await Bun.write(path.join(project, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
			await Bun.write(path.join(project, "node_modules", "typescript", "lib", "tsserver.js"), "");
		}
		await Bun.write(path.join(a, "README.md"), "");

		const config = await loadConfigAsync(cwd);
		expect(getServersForFile(config, path.join(a, "README.md"))).toEqual([]);
		const servers = new Map(getServersForFile(config, path.join(b, "main.ts")));
		expect(servers.get("typescript-language-server")?.resolvedCommand).toBe(
			path.join(b, "node_modules", ".bin", "typescript-language-server"),
		);
	});

	test("does not activate a TypeScript sibling pruned in the same nested scope", async () => {
		const app = path.join(cwd, "app");
		await localBin(app, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(app, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');

		const config = await loadConfigAsync(cwd);
		const file = path.join(app, "main.ts");
		// The first lookup selects the TS 7 native server and leaves the wrapper pending for
		// sibling scopes; a repeat lookup must not resurrect it beside the selected server.
		expect(getServersForFile(config, file).map(([name]) => name)).toEqual(["typescript-native"]);
		expect(getServersForFile(config, file).map(([name]) => name)).toEqual(["typescript-native"]);
	});

	test("keeps TypeScript selections scoped to their nested project", async () => {
		const a = path.join(cwd, "a");
		const b = path.join(cwd, "b");
		for (const project of [a, b]) await localBin(project, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(a, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await Bun.write(path.join(b, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		await Bun.write(path.join(b, "node_modules", "typescript", "lib", "tsserver.js"), "");

		const config = await loadConfigAsync(cwd);
		const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
		expect(forFile(path.join(a, "main.ts"))).toEqual(["typescript-native"]);
		expect(forFile(path.join(b, "main.ts"))).toEqual(["typescript-language-server"]);
		expect(forFile(path.join(a, "main.ts"))).toEqual(["typescript-native"]);
	});

	test("selects TypeScript for a nested project whose names already activated", async () => {
		const a = path.join(cwd, "a");
		const b = path.join(cwd, "b");
		const c = path.join(cwd, "c");
		for (const project of [a, b, c]) await localBin(project, ["tsc", "typescript-language-server"]);
		for (const project of [a, c]) {
			await Bun.write(path.join(project, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		}
		await Bun.write(path.join(b, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		await Bun.write(path.join(b, "node_modules", "typescript", "lib", "tsserver.js"), "");

		const config = await loadConfigAsync(cwd);
		const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
		expect(forFile(path.join(a, "main.ts"))).toEqual(["typescript-native"]);
		expect(forFile(path.join(b, "main.ts"))).toEqual(["typescript-language-server"]);
		expect(forFile(path.join(c, "main.ts"))).toEqual(["typescript-native"]);
		expect(forFile(path.join(a, "main.ts"))).toEqual(["typescript-native"]);
	});

	test("prefers a narrowed native TypeScript server on files it claims", async () => {
		await localBin(cwd, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await Bun.write(
			path.join(cwd, "lsp.json"),
			JSON.stringify({ servers: { "typescript-native": { fileTypes: [".ts"] } } }),
		);

		const config = await loadConfigAsync(cwd);
		const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
		expect(forFile(path.join(cwd, "main.ts"))).toEqual(["typescript-native"]);
		expect(forFile(path.join(cwd, "index.js"))).toEqual(["typescript-language-server"]);
	});

	test("caches an empty TypeScript choice for a nested scope", async () => {
		const app = path.join(cwd, "app");
		await Bun.write(path.join(app, "package.json"), "{}");
		const bin = dir.join("path-bin-ts6");
		await writeExecutable(path.join(bin, "tsc"), "#!/bin/sh\nprintf 'Version 5.9.0\\n'\n");
		const originalPath = process.env.PATH;
		process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
		const spawn = spyOn(Bun, "spawnSync");
		try {
			const config = await loadConfigAsync(cwd);
			const file = path.join(app, "main.ts");
			for (let index = 0; index < 3; index++) {
				expect(getServersForFile(config, file)).toEqual([]);
			}
			const versionProbes = spawn.mock.calls.filter(
				([command]) => Array.isArray(command) && command[1] === "--version",
			);
			expect(versionProbes).toHaveLength(1);
		} finally {
			spawn.mockRestore();
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
		}
	});

	test("probes a PATH TypeScript version once per nested scope", async () => {
		const app = path.join(cwd, "app");
		await localBin(app, ["typescript-language-server"]);
		await writeExecutable(path.join(app, "node_modules", ".bin", "tsc"), "#!/bin/sh\nprintf 'Version 7.0.0\\n'\n");
		const spawn = spyOn(Bun, "spawnSync");
		try {
			const config = await loadConfigAsync(cwd);
			const file = path.join(app, "main.ts");
			for (let index = 0; index < 3; index++) {
				expect(getServersForFile(config, file).map(([name]) => name)).toEqual(["typescript-native"]);
			}
			const versionProbes = spawn.mock.calls.filter(
				([command]) => Array.isArray(command) && command[1] === "--version",
			);
			expect(versionProbes).toHaveLength(1);
		} finally {
			spawn.mockRestore();
		}
	});

	test("keeps a root TypeScript 6 wrapper ahead of a nested native server on root files", async () => {
		await localBin(cwd, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		await Bun.write(path.join(cwd, "node_modules", "typescript", "lib", "tsserver.js"), "");
		const sub = path.join(cwd, "sub");
		await localBin(sub, ["tsc"]);
		await Bun.write(path.join(sub, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await Bun.write(path.join(sub, "native-ts.json"), "{}");
		await Bun.write(
			path.join(cwd, "lsp.json"),
			JSON.stringify({ servers: { "typescript-native": { rootMarkers: ["native-ts.json"] } } }),
		);

		const config = await loadConfigAsync(cwd);
		const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
		expect(forFile(path.join(sub, "main.ts"))[0]).toBe("typescript-native");
		expect(forFile(path.join(cwd, "main.ts"))[0]).toBe("typescript-language-server");
	});

	test("keeps disjoint TypeScript file-type overrides in a nested scope", async () => {
		const app = path.join(cwd, "app");
		await localBin(app, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(app, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await Bun.write(
			path.join(cwd, "lsp.json"),
			JSON.stringify({
				servers: {
					"typescript-language-server": { command: "typescript-language-server", fileTypes: [".ts"] },
					"typescript-native": { command: "tsc", fileTypes: [".js"] },
				},
			}),
		);

		const config = await loadConfigAsync(cwd);
		const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
		expect(forFile(path.join(app, "main.ts"))).toEqual(["typescript-language-server"]);
		expect(forFile(path.join(app, "index.js"))).toEqual(["typescript-native"]);
		expect(forFile(path.join(app, "main.ts"))).toEqual(["typescript-language-server"]);
	});

	test("activates a wrapper selected in a nested project after another project lacked it", async () => {
		const a = path.join(cwd, "a");
		const b = path.join(cwd, "b");
		await localBin(a, ["tsc"]);
		await Bun.write(path.join(a, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await localBin(b, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(b, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		await Bun.write(path.join(b, "node_modules", "typescript", "lib", "tsserver.js"), "");

		const config = await loadConfigAsync(cwd);
		const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
		expect(forFile(path.join(a, "main.ts"))).toEqual(["typescript-native"]);
		expect(forFile(path.join(b, "main.ts"))).toEqual(["typescript-language-server"]);
	});

	test("includes an ancestor TypeScript server when a nested marker overrides the wrapper", async () => {
		const outer = path.join(cwd, "outer");
		await localBin(outer, ["tsc"]);
		await Bun.write(path.join(outer, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		const inner = path.join(outer, "inner");
		const bin = dir.join("path-bin-inner");
		await writeExecutable(path.join(bin, "typescript-language-server"), "#!/bin/sh\nexit 0\n");
		await Bun.write(path.join(inner, "custom-ts.json"), "{}");
		await Bun.write(
			path.join(cwd, "lsp.json"),
			JSON.stringify({ servers: { "typescript-language-server": { rootMarkers: ["custom-ts.json"] } } }),
		);
		const originalPath = process.env.PATH;
		process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
		try {
			const config = await loadConfigAsync(cwd);
			const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
			expect(forFile(path.join(outer, "main.ts"))).toEqual(["typescript-native"]);
			expect(forFile(path.join(inner, "main.ts"))).toEqual(["typescript-native"]);
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
		}
	});

	test("includes a root TypeScript server when selecting a nested wrapper", async () => {
		await localBin(cwd, ["tsc"]);
		await Bun.write(path.join(cwd, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		const app = path.join(cwd, "app");
		await localBin(app, ["typescript-language-server"]);
		await Bun.write(path.join(app, "custom-ts.json"), "{}");
		await Bun.write(
			path.join(cwd, "lsp.json"),
			JSON.stringify({ servers: { "typescript-language-server": { rootMarkers: ["custom-ts.json"] } } }),
		);

		const config = await loadConfigAsync(cwd);
		const servers = new Map(getServersForFile(config, path.join(app, "main.ts")));
		expect([...servers.keys()]).toEqual(["typescript-native"]);
		expect(servers.get("typescript-native")?.resolvedCommand).toBe(path.join(cwd, "node_modules", ".bin", "tsc"));
	});

	test("filters cached TypeScript choices for a markerless external file", async () => {
		const a = path.join(cwd, "a");
		const b = path.join(cwd, "b");
		for (const project of [a, b]) await localBin(project, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(a, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await Bun.write(path.join(b, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		await Bun.write(path.join(b, "node_modules", "typescript", "lib", "tsserver.js"), "");
		const external = dir.join("external-markerless");
		await Bun.write(path.join(external, "main.ts"), "");

		const config = await loadConfigAsync(cwd);
		const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
		expect(forFile(path.join(a, "main.ts"))).toEqual(["typescript-native"]);
		expect(forFile(path.join(b, "main.ts"))).toEqual(["typescript-language-server"]);
		expect(forFile(path.join(external, "main.ts"))).toEqual(["typescript-native"]);
	});

	test("applies an external project's TypeScript choice over cached workspace servers", async () => {
		const a = path.join(cwd, "a");
		const b = path.join(cwd, "b");
		for (const project of [a, b]) await localBin(project, ["tsc", "typescript-language-server"]);
		await Bun.write(path.join(a, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		await Bun.write(path.join(b, "node_modules", "typescript", "package.json"), '{"version":"5.9.0"}');
		await Bun.write(path.join(b, "node_modules", "typescript", "lib", "tsserver.js"), "");
		const external = dir.join("external");
		const bin = dir.join("path-bin");
		await Bun.write(path.join(external, "package.json"), "{}");
		await writeExecutable(path.join(bin, "tsc"), "#!/bin/sh\nprintf 'Version 7.0.0\\n'\n");
		const originalPath = process.env.PATH;
		process.env.PATH = `${bin}${path.delimiter}${originalPath ?? ""}`;
		try {
			const config = await loadConfigAsync(cwd);
			const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
			expect(forFile(path.join(a, "main.ts"))).toEqual(["typescript-native"]);
			expect(forFile(path.join(b, "main.ts"))).toEqual(["typescript-language-server"]);
			expect(forFile(path.join(external, "main.ts"))).toEqual(["typescript-native"]);
		} finally {
			if (originalPath === undefined) delete process.env.PATH;
			else process.env.PATH = originalPath;
		}
	});

	test("selects the native server in each nested TypeScript 7 project", async () => {
		const a = path.join(cwd, "a");
		const b = path.join(cwd, "b");
		for (const project of [a, b]) {
			await localBin(project, ["tsc", "typescript-language-server"]);
			await Bun.write(path.join(project, "node_modules", "typescript", "package.json"), '{"version":"7.0.0"}');
		}

		const config = await loadConfigAsync(cwd);
		const forFile = (file: string) => getServersForFile(config, file).map(([name]) => name);
		expect(forFile(path.join(a, "main.ts"))).toEqual(["typescript-native"]);
		expect(forFile(path.join(b, "main.ts"))).toEqual(["typescript-native"]);
		expect(forFile(path.join(a, "main.ts"))).toEqual(["typescript-native"]);
	});

	test("live waiters join the new epoch while a cancelled waiter still aborts", async () => {
		await provideWithInheritedPipes("terminate");
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		const ready = waitForFile("started");
		const live = getConfigAsync(cwd, AbortSignal.timeout(3_000));
		const controller = new AbortController();
		const cancelled = getConfigAsync(cwd, controller.signal);
		await ready;
		const { descendant } = await Bun.file(path.join(cwd, "started")).json();
		await provide({ servers: { taplo: TAPLO } });
		invalidateConfigCache(cwd);
		const newLoad = getConfigAsync(cwd);
		controller.abort();
		await expect(cancelled).rejects.toBeInstanceOf(ToolAbortError);
		await waitForFile("terminated");
		await waitForExit(descendant);
		const config = await newLoad;
		expect(config.servers.taplo).toMatchObject(TAPLO);
		expect(await live).toBe(config);
		expect(getCachedConfig(cwd)).toBe(config);
	});

	test("keeps slow discovery alive after a writethrough timeout so a later write reuses the cached result", async () => {
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await providerScript(`
import * as fs from "node:fs";
const { promise, resolve } = Promise.withResolvers();
const watcher = fs.watch(".", (_, filename) => { if (filename === "release") resolve(); });
await fs.promises.appendFile("invocations", "run\\n");
await Bun.write("started", "");
if (!(await Bun.file("release").exists())) await promise;
watcher.close();
console.log(${JSON.stringify(JSON.stringify({ disabled: true, servers: { taplo: { ...TAPLO, args: ["run", FIXTURE] } } }))});`);
		const ready = waitForFile("started");
		const dst = path.join(cwd, "edited.toml");
		const write = createLspWritethrough(cwd, { enableDiagnostics: true });
		try {
			const start = performance.now();
			const first = write(dst, "value = 1\n", AbortSignal.timeout(7_000));
			await ready;
			expect(await first).toMatchObject({
				finalContent: "value = 1\n",
				diagnostics: { unreported: ["LSP config discovery (timed out)"] },
			});
			expect(performance.now() - start).toBeLessThan(6_500);
			expect(await Bun.file(dst).text()).toBe("value = 1\n");
			expect(configCache.has(cwd)).toBe(false);

			// Release the still-running provider; the second write must reuse its cached result without respawning.
			await Bun.write(path.join(cwd, "release"), "");
			const config = await getConfigAsync(cwd, AbortSignal.timeout(3_000));
			expect(config.servers.taplo).toMatchObject(TAPLO);
			const second = await write(dst, "value = 2\n", AbortSignal.timeout(7_000));
			expect(second.finalContent).toBe("value = 2\n");
			expect(second.diagnostics?.unreported).toBeUndefined();
			expect(await Bun.file(path.join(cwd, "invocations")).text()).toBe("run\n");
		} finally {
			await lspClient.shutdownStaleClients(cwd, []);
		}
	}, 10_000);

	test("a batch flush attempts uncached discovery just once", async () => {
		// Exercise the real abort signal across a provider subprocess.
		await providerScript(`
import * as fs from "node:fs";
await fs.promises.appendFile("invocations", "run\\n");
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

	test("a batch flush gives each file its own formatting budget", async () => {
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await Bun.write(
			path.join(cwd, "lsp.json"),
			JSON.stringify({ disabled: true, servers: { taplo: { ...TAPLO, args: ["run", FIXTURE] } } }),
		);
		const first = path.join(cwd, "first.toml");
		const second = path.join(cwd, "second.toml");
		const formatSpy = spyOn(lspDiagnostics, "formatContent").mockImplementation(
			async (docPath, content, _cwd, _s, signal) => {
				if (docPath.endsWith("first.toml")) {
					// Exhaust the first entry's 5s operation budget.
					const { promise, reject } = Promise.withResolvers<void>();
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
					await promise;
				}
				return { content: `${content}# formatted\n`, failed: false, unsupported: false };
			},
		);
		const write = createLspWritethrough(cwd, { enableFormat: true });
		const id = "per-file-format-budget";
		try {
			await write(first, "a = 1\n", undefined, undefined, { id, flush: false });
			const result = await write(second, "b = 2\n", AbortSignal.timeout(9_000), undefined, { id, flush: true });
			expect(result.formatted).toBe(true);
			expect(result.finalContent).toBe("b = 2\n# formatted\n");
			expect(await Bun.file(first).text()).toBe("a = 1\n");
			expect(await Bun.file(second).text()).toBe("b = 2\n# formatted\n");
		} finally {
			formatSpy.mockRestore();
			await lspClient.shutdownStaleClients(cwd, []);
		}
	}, 10_000);

	test("slow discovery leaves only the remaining write budget for server initialization", async () => {
		// Both subprocess waits use the platform clock, not the test runner's timers.
		const server = dir.join("slow-server.ts");
		await Bun.write(
			server,
			`await Bun.write("server-started", "");
await Bun.sleep(60_000);`,
		);
		await providerScript(`
await Bun.sleep(3_000);
console.log(${JSON.stringify(JSON.stringify({ disabled: true, servers: { taplo: { ...TAPLO, args: [server] } } }))});`);
		await Bun.write(path.join(cwd, "taplo.toml"), "");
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
			expect(await Bun.file(path.join(cwd, "server-started")).exists()).toBe(true);
		} finally {
			await lspClient.shutdownStaleClients(cwd, []);
		}
	}, 8_000);

	test("does not commit when the writethrough caller aborts during discovery", async () => {
		await provideWithInheritedPipes("terminate");
		const ready = waitForFile("started");
		const dst = path.join(cwd, "edited.toml");
		const write = createLspWritethrough(cwd, { enableDiagnostics: true });
		const controller = new AbortController();
		const onCommitted = mock(async () => {});
		const result = write(dst, "value = 1\n", controller.signal, undefined, undefined, undefined, onCommitted);
		await ready;
		controller.abort();
		await expect(result).rejects.toBeInstanceOf(ToolAbortError);
		expect(await Bun.file(dst).exists()).toBe(false);
		expect(onCommitted).not.toHaveBeenCalled();
	});

	test.each(["notify", "disk write", "commit hook", "batch flush"] as const)(
		"awaits the create hook exactly once when cancelled during %s",
		async phase => {
			await Bun.write(path.join(cwd, "taplo.toml"), "");
			await provide({ disabled: true, servers: { taplo: { ...TAPLO, args: ["run", FIXTURE] } } });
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
				await fs.promises.chmod(dst, 0o755);
			});
			const batch = phase === "batch flush" ? { id: "cancelled-create", flush: true } : undefined;
			try {
				await expect(
					write(dst, content, controller.signal, undefined, batch, undefined, onCommitted),
				).rejects.toBeInstanceOf(ToolAbortError);
				expect(await Bun.file(dst).text()).toBe(content);
				expect((await fs.promises.stat(dst)).mode & 0o111).toBe(0o111);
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
			await fs.promises.chmod(dst, 0o755);
		});
		try {
			await expect(
				write(dst, content, controller.signal, undefined, batch, undefined, onCommitted),
			).rejects.toBeInstanceOf(ToolAbortError);
			expect(await Bun.file(dst).text()).toBe(content);
			expect((await fs.promises.stat(dst)).mode & 0o111).toBe(0o111);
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
		expect(await Bun.file(dst).exists()).toBe(false);
	});

	test("merges home, provider, agent and project sources in order", async () => {
		await Bun.write(dir.join("lsp.json"), JSON.stringify({ servers: { gopls: { command: "home-gopls" } } }));
		await Bun.write(path.join(cwd, "go.mod"), "");
		await Bun.write(path.join(cwd, "taplo.toml"), "");
		await provide({ servers: { gopls: { command: process.execPath }, taplo: TAPLO } });
		expect((await loadConfigAsync(cwd)).servers.gopls?.command).toBe(process.execPath);

		const userCommand = dir.join("user-gopls");
		await writeExecutable(userCommand, `#!${process.execPath}\n`);
		await Bun.write(
			path.join(agentDir, "lsp.json"),
			JSON.stringify({ servers: { gopls: { command: userCommand } } }),
		);
		expect((await loadConfigAsync(cwd)).servers.gopls).toMatchObject({
			command: userCommand,
			args: defaults.gopls.args,
		});

		await Bun.write(path.join(cwd, "lsp.json"), JSON.stringify({ servers: { taplo: { args: ["lsp", "stdio"] } } }));
		expect((await loadConfigAsync(cwd)).servers.taplo).toMatchObject({ ...TAPLO, args: ["lsp", "stdio"] });
	});

	test("warns once on non-zero exit and ignores even valid stdout", async () => {
		const baseline = loadConfig(cwd);
		const command = await providerScript(
			`console.log('{"disabled":true}'); console.error('  failed  '); process.exit(7);`,
		);
		expect(await loadConfigAsync(cwd)).toEqual(baseline);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ command, cwd, exitCode: 7, stderr: "failed" }),
		);
	});

	test("accepts exactly 8 MiB of provider stdout", async () => {
		await providerScript(`await Bun.write(Bun.stdout, '{"disabled":true}'.padEnd(8 * 1024 * 1024));`);
		expect((await loadConfigAsync(cwd)).servers).toEqual({});
		expect(warn).not.toHaveBeenCalled();
	});

	test("terminates a provider whose stdout exceeds 8 MiB in bytes, warning once", async () => {
		const baseline = loadConfig(cwd);
		const command = await providerScript(`
import * as fs from "node:fs";
Bun.serve({ port: 0, fetch: () => new Response() });
process.on("SIGTERM", () => {
	fs.writeFileSync("terminated", "");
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
		const command = await providerScript(`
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
		const command = await providerScript(`console.log(${JSON.stringify(output)});`);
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
