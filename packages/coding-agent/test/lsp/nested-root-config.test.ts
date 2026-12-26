// A server whose root marker sits below the session cwd (a monorepo package)
// serves files under that marker instead of reporting "no language server".
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { describeMissingServers, getServersForFile, loadConfig } from "@oh-my-pi/pi-coding-agent/lsp/config";
import type { ServerConfig } from "@oh-my-pi/pi-coding-agent/lsp/types";
import { TempDir } from "@oh-my-pi/pi-utils";

const SERVER = {
	command: process.execPath,
	fileTypes: [".xyz"],
	rootMarkers: ["xyz.project"],
};

describe("nested project roots", () => {
	let tempDir: TempDir | undefined;
	afterEach(() => {
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function project(): Promise<string> {
		tempDir = TempDir.createSync("omp-lsp-nested-root-");
		const root = tempDir.path();
		await Bun.write(path.join(root, ".omp", "lsp.json"), JSON.stringify({ servers: { "xyz-ls": SERVER } }));
		await Bun.write(path.join(root, "apps", "web", "xyz.project"), "");
		await Bun.write(path.join(root, "apps", "web", "src", "main.xyz"), "");
		await Bun.write(path.join(root, "scripts", "loose.xyz"), "");
		return root;
	}

	test("enables a server for files under a marker below the cwd", async () => {
		const root = await project();
		const config = loadConfig(root);
		expect(config.servers["xyz-ls"]).toBeUndefined();

		const servers = getServersForFile(config, path.join(root, "apps", "web", "src", "main.xyz"));
		expect(servers.map(([name]) => name)).toEqual(["xyz-ls"]);
		expect(config.servers["xyz-ls"]?.resolvedCommand).toBe(process.execPath);
	});

	test("names the missing marker when no ancestor has one", async () => {
		const root = await project();
		const config = loadConfig(root);
		const loose = path.join(root, "scripts", "loose.xyz");

		expect(getServersForFile(config, loose)).toEqual([]);
		expect(describeMissingServers(config, loose)).toContain("xyz-ls: no xyz.project");
	});

	test("finds a marker created in the cwd after the config loaded, for a relative path", async () => {
		const root = await project();
		const config = loadConfig(root);
		const loose = path.join("scripts", "loose.xyz");
		expect(getServersForFile(config, loose)).toEqual([]);

		await Bun.write(path.join(root, "xyz.project"), "");
		expect(getServersForFile(config, loose).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("finds a marker above a cwd that is a project subdirectory", async () => {
		const root = await project();
		await Bun.write(path.join(root, "xyz.project"), "");
		const cwd = path.join(root, "scripts");
		await Bun.write(path.join(cwd, ".omp", "lsp.json"), JSON.stringify({ servers: { "xyz-ls": SERVER } }));
		const config = loadConfig(cwd);

		expect(getServersForFile(config, path.join(cwd, "loose.xyz")).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("serves a file outside the cwd once its project gains the server's marker", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-later-");
		const root = tempDir.path();
		const other = { command: process.execPath, fileTypes: [".abc"], rootMarkers: ["abc.project"] };
		await Bun.write(
			path.join(root, "session", ".omp", "lsp.json"),
			JSON.stringify({ servers: { "xyz-ls": SERVER, "abc-ls": other } }),
		);
		await Bun.write(path.join(root, "checkout", "abc.project"), "");
		const config = loadConfig(path.join(root, "session"));
		expect(getServersForFile(config, path.join(root, "checkout", "a.abc")).map(([name]) => name)).toEqual(["abc-ls"]);

		const external = path.join(root, "checkout", "src", "main.xyz");
		expect(describeMissingServers(config, external)).toContain("xyz-ls: no xyz.project");
		await Bun.write(path.join(root, "checkout", "xyz.project"), "");
		expect(getServersForFile(config, external).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("finds the marker above a file outside the cwd but never runs that project's local binary", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-root-");
		const root = tempDir.path();
		const server = { command: "xyz-ls", fileTypes: [".xyz"], rootMarkers: ["pyproject.toml"] };
		await Bun.write(
			path.join(root, "session", ".omp", "lsp.json"),
			JSON.stringify({ servers: { "xyz-ls": server } }),
		);
		await Bun.write(path.join(root, "a", "pyproject.toml"), "");
		await Bun.write(path.join(root, "a", ".venv", "bin", "xyz-ls"), "");
		const config = loadConfig(path.join(root, "session"));
		const external = path.join(root, "a", "src", "main.xyz");
		const loose = path.join(root, "loose", "main.xyz");

		// The marker is found (the reason is the binary, not the marker), and the project's `.venv` is not used.
		expect(getServersForFile(config, external)).toEqual([]);
		expect(describeMissingServers(config, external)).toContain("xyz-ls: `xyz-ls` not found on PATH");
		expect(describeMissingServers(config, loose)).toContain("xyz-ls: no pyproject.toml");
	});
});

describe("rust-analyzer runtime defaults", () => {
	let tempDir: TempDir | undefined;
	let originalToolchain: string | undefined;
	beforeEach(() => {
		originalToolchain = process.env.RUSTUP_TOOLCHAIN;
		delete process.env.RUSTUP_TOOLCHAIN;
	});
	afterEach(() => {
		if (originalToolchain === undefined) delete process.env.RUSTUP_TOOLCHAIN;
		else process.env.RUSTUP_TOOLCHAIN = originalToolchain;
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function loadRustAnalyzer(
		options: Pick<ServerConfig, "initOptions" | "settings"> = {},
	): Promise<ServerConfig> {
		tempDir = TempDir.createSync("omp-lsp-rust-config-");
		const root = tempDir.path();
		await Bun.write(path.join(root, "Cargo.toml"), "");
		await Bun.write(
			path.join(root, "lsp.json"),
			JSON.stringify({ servers: { "rust-analyzer": { command: process.execPath, ...options } } }),
		);
		return loadConfig(root).servers["rust-analyzer"];
	}

	test("clears the proxy's Cargo toolchain pin at initialize and when settings are requested", async () => {
		const server = await loadRustAnalyzer();
		const cargo = { extraEnv: { RUSTUP_TOOLCHAIN: null } };
		expect(server.initOptions).toMatchObject({ cargo });
		expect(server.settings?.["rust-analyzer"]).toMatchObject({ cargo });
	});

	test("clears the pin without losing configured Cargo options or other environment variables", async () => {
		const extraEnv = { CARGO_TERM_COLOR: "never" };
		const server = await loadRustAnalyzer({
			initOptions: { cargo: { features: ["tracing"] } },
			settings: { "rust-analyzer": { cargo: { allTargets: false, extraEnv } } },
		});
		expect(server.initOptions?.cargo).toEqual({ features: ["tracing"], extraEnv: { RUSTUP_TOOLCHAIN: null } });
		expect(server.settings?.["rust-analyzer"]).toEqual({
			cargo: { allTargets: false, extraEnv: { ...extraEnv, RUSTUP_TOOLCHAIN: null } },
		});
	});

	test("does not let the settings reply override a toolchain explicitly set at initialize", async () => {
		const initOptions = { cargo: { extraEnv: { RUSTUP_TOOLCHAIN: "nightly" } } };
		const settings = { "rust-analyzer": { cargo: { allTargets: false } } };
		const server = await loadRustAnalyzer({ initOptions, settings });
		expect(server.initOptions).toEqual(initOptions);
		expect(server.settings).toEqual(settings);
	});

	test("does not clear a toolchain exported into OMP's environment", async () => {
		process.env.RUSTUP_TOOLCHAIN = "stable";
		const server = await loadRustAnalyzer();
		expect(server.initOptions?.cargo).toBeUndefined();
		expect(server.settings?.["rust-analyzer"]).not.toHaveProperty("cargo");
	});
});
