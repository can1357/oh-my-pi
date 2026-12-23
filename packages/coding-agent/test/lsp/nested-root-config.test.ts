// A server whose root marker sits below the session cwd (a monorepo package or a
// checkout in a folder of checkouts) serves files under that marker: projects with
// their own server binary get their own server, the rest share the session's.
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { describeMissingServers, getServersForFile, loadConfig } from "@oh-my-pi/pi-coding-agent/lsp/config";
import { TempDir } from "@oh-my-pi/pi-utils";

const SERVER = {
	command: "xyz-ls-bin",
	fileTypes: [".xyz"],
	rootMarkers: ["xyz.project"],
};

describe("nested project roots", () => {
	let tempDir: TempDir | undefined;
	afterEach(() => {
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function withBinary(dir: string): Promise<void> {
		await Bun.write(path.join(dir, "package.json"), "{}");
		await Bun.write(path.join(dir, "node_modules", ".bin", SERVER.command), "");
	}

	async function project(): Promise<string> {
		tempDir = TempDir.createSync("omp-lsp-nested-root-");
		const root = tempDir.path();
		await Bun.write(path.join(root, ".omp", "lsp.json"), JSON.stringify({ servers: { "xyz-ls": SERVER } }));
		await withBinary(root);
		for (const dir of ["apps/web", "apps/api", "repo", "repo/crates/foo", "repo/crates/bar"]) {
			await Bun.write(path.join(root, dir, "xyz.project"), "");
		}
		await withBinary(path.join(root, "apps", "api"));
		await withBinary(path.join(root, "repo"));
		return root;
	}

	const names = (servers: Array<[string, unknown]>) => servers.map(([name]) => name);

	test("shares the session's server among projects without a binary of their own", async () => {
		const root = await project();
		const config = loadConfig(root);
		expect(config.servers["xyz-ls"]).toBeUndefined();

		expect(names(getServersForFile(config, path.join(root, "apps", "web", "src", "main.xyz")))).toEqual(["xyz-ls"]);
		expect(config.servers["xyz-ls"]?.rootDir).toBeUndefined();
		expect(config.servers["xyz-ls"]?.resolvedCommand).toBe(path.join(root, "node_modules", ".bin", SERVER.command));
	});

	test("runs a project's own binary in that project, for that project's files only", async () => {
		const root = await project();
		const config = loadConfig(root);
		const web = path.join(root, "apps", "web", "main.xyz");
		const api = path.join(root, "apps", "api", "main.xyz");
		const apiKey = `xyz-ls@${path.join("apps", "api")}`;

		expect(names(getServersForFile(config, web))).toEqual(["xyz-ls"]);
		expect(names(getServersForFile(config, api))).toEqual([apiKey]);
		expect(names(getServersForFile(config, web))).toEqual(["xyz-ls"]);
		expect(config.servers[apiKey]?.rootDir).toBe(path.join(root, "apps", "api"));
		expect(config.servers[apiKey]?.resolvedCommand).toBe(
			path.join(root, "apps", "api", "node_modules", ".bin", SERVER.command),
		);
	});

	test("serves workspace members from their outermost marker's project", async () => {
		const root = await project();
		const config = loadConfig(root);

		const foo = getServersForFile(config, path.join(root, "repo", "crates", "foo", "src", "lib.xyz"));
		const bar = getServersForFile(config, path.join(root, "repo", "crates", "bar", "src", "lib.xyz"));
		expect(names(foo)).toEqual(["xyz-ls@repo"]);
		expect(names(bar)).toEqual(["xyz-ls@repo"]);
	});

	test("never runs a project's own binary when local binaries are off", async () => {
		const root = await project();
		const config = loadConfig(root, { projectConfig: true, localBinaries: false });
		const api = path.join(root, "apps", "api", "main.xyz");

		expect(getServersForFile(config, api)).toEqual([]);
		expect(describeMissingServers(config, api)).toContain("`xyz-ls-bin` not found on PATH");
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
			JSON.stringify({ servers: { "xyz-ls": { ...SERVER, command: process.execPath }, "abc-ls": other } }),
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
