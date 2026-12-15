// `lsp.projectConfig` / `lsp.localBinaries` (#18204): a project must not be able to
// define servers or supply their binaries once the user opts out.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { configCache, getConfig, loadConfig, resolveCommand } from "@oh-my-pi/pi-coding-agent/lsp/config";
import { TempDir } from "@oh-my-pi/pi-utils";

const LOCAL_COMMAND = "omp-test-source-policy-ls";

describe("LSP source policy", () => {
	let tempDir: TempDir | undefined;
	afterEach(() => {
		if (tempDir) configCache.delete(tempDir.path());
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function project(command: string): Promise<string> {
		tempDir = TempDir.createSync("omp-lsp-source-policy-");
		const root = tempDir.path();
		const server = { command, fileTypes: [".xyz"], rootMarkers: ["package.json"] };
		await Bun.write(path.join(root, "lsp.json"), JSON.stringify({ servers: { "cwd-ls": server } }));
		await Bun.write(path.join(root, ".omp", "lsp.json"), JSON.stringify({ servers: { "dir-ls": server } }));
		await Bun.write(path.join(root, "package.json"), "{}");
		await Bun.write(path.join(root, "node_modules", ".bin", LOCAL_COMMAND), "");
		return root;
	}

	test("projectConfig: false ignores servers defined by project config files", async () => {
		const root = await project(process.execPath);

		const trusted = loadConfig(root, { projectConfig: true, localBinaries: true });
		expect(trusted.servers["cwd-ls"]?.resolvedCommand).toBe(process.execPath);
		expect(trusted.servers["dir-ls"]?.resolvedCommand).toBe(process.execPath);

		const userOnly = loadConfig(root, { projectConfig: false, localBinaries: true });
		expect(userOnly.servers["cwd-ls"]).toBeUndefined();
		expect(userOnly.servers["dir-ls"]).toBeUndefined();
		expect(userOnly.unresolved?.["cwd-ls"]).toBeUndefined();
	});

	test("localBinaries: false never resolves a server from a project bin directory", async () => {
		const root = await project(LOCAL_COMMAND);
		const localBin = path.join(root, "node_modules", ".bin", LOCAL_COMMAND);

		expect(loadConfig(root, { projectConfig: true, localBinaries: true }).servers["cwd-ls"]?.resolvedCommand).toBe(
			localBin,
		);

		const pathOnly = loadConfig(root, { projectConfig: true, localBinaries: false });
		expect(pathOnly.servers["cwd-ls"]).toBeUndefined();
		expect(pathOnly.unresolved?.["cwd-ls"]?.command).toBe(LOCAL_COMMAND);
	});

	test("sessions with different policies on one cwd never share a cached config", async () => {
		const root = await project(process.execPath);

		const userOnly = getConfig(root, { projectConfig: false, localBinaries: false });
		const trusted = getConfig(root, { projectConfig: true, localBinaries: true });

		expect(userOnly.servers["cwd-ls"]).toBeUndefined();
		expect(trusted.servers["cwd-ls"]?.resolvedCommand).toBe(process.execPath);
		expect(getConfig(root, { projectConfig: false, localBinaries: false }).servers["cwd-ls"]).toBeUndefined();
	});

	test("a path-like command is never joined onto a project bin directory", async () => {
		const root = await project(process.execPath);
		const pathLike = path.join("nested", LOCAL_COMMAND);
		await Bun.write(path.join(root, "node_modules", ".bin", pathLike), "");

		expect(resolveCommand(pathLike, root)).toBeNull();
	});

	test.skipIf(process.platform === "win32")(
		"reloading the config finds a server installed on PATH since the last load",
		async () => {
			const command = "omp-test-installed-later-ls";
			const root = await project(command);
			const binDir = path.join(root, "global-bin");
			fs.mkdirSync(binDir);
			const originalPath = process.env.PATH;
			process.env.PATH = [binDir, originalPath].join(path.delimiter);
			try {
				expect(loadConfig(root).unresolved?.["cwd-ls"]).toBeDefined();

				const installed = path.join(binDir, command);
				await Bun.write(installed, "#!/bin/sh\n");
				fs.chmodSync(installed, 0o755);
				expect(loadConfig(root).servers["cwd-ls"]?.resolvedCommand).toBe(installed);
			} finally {
				process.env.PATH = originalPath;
			}
		},
	);
});
