import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	isValidBinName,
	isValidPackageName,
	parseShebang,
	repairBorrowedWorkspaceNodeModules,
	resolveWorkspaceBinInvocation,
	workspaceBinRuntime,
} from "../../src/task/workspace-dependencies";
import { workspaceMembers } from "../../src/utils/workspace-packages";

async function runProcess(argv: string[], cwd: string): Promise<string> {
	const child = Bun.spawn(argv, {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	const exitCode = await child.exited;
	if (exitCode !== 0) throw new Error(`process failed (${exitCode}): ${stderr}`);
	return stdout.trim();
}

async function readWorkerImports(workerRoot: string): Promise<unknown> {
	const entry = path.join(workerRoot, "packages", "app", "resolve.mjs");
	return JSON.parse(await runProcess([process.execPath, "run", entry], workerRoot));
}

async function makeCheckout(root: string, source: string, options?: { executableBin?: boolean }): Promise<void> {
	await fs.mkdir(path.join(root, "packages", "ai", "bin"), { recursive: true });
	await fs.mkdir(path.join(root, "packages", "app"), { recursive: true });
	await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
	await fs.writeFile(
		path.join(root, "packages", "ai", "package.json"),
		JSON.stringify({
			name: "@oh-my-pi/pi-ai",
			type: "module",
			exports: "./index.js",
			bin: { "pi-ai": "./bin/cli.mjs" },
		}),
	);
	await fs.writeFile(
		path.join(root, "packages", "ai", "index.js"),
		`export const source = ${JSON.stringify(source)};\n`,
	);
	const binPath = path.join(root, "packages", "ai", "bin", "cli.mjs");
	await fs.writeFile(
		binPath,
		`#!/usr/bin/env bun\nconsole.log(JSON.stringify({ source: ${JSON.stringify(source)}, args: process.argv.slice(2) }));\n`,
		{ mode: options?.executableBin ? 0o755 : 0o644 },
	);
	await fs.writeFile(
		path.join(root, "packages", "app", "resolve.mjs"),
		'import { source as local } from "@oh-my-pi/pi-ai";\nimport { source as external } from "safe-cache";\nconsole.log(JSON.stringify({ local, external }));\n',
	);
}

describe("borrowed workspace dependencies", () => {
	it("resolves local packages from the worker checkout and keeps cached external packages", async () => {
		await using temp = await TempDir.create("omp-borrowed-workspace-");
		const oldCheckout = temp.join("checkout-old");
		const currentCheckout = temp.join("checkout-current");
		const workerCheckout = temp.join("worker-current");
		await makeCheckout(oldCheckout, "checkout-old", { executableBin: true });
		await makeCheckout(currentCheckout, "checkout-current", { executableBin: true });

		const oldNodeModules = path.join(oldCheckout, "node_modules");
		await fs.mkdir(path.join(oldNodeModules, "@oh-my-pi"), { recursive: true });
		await fs.symlink(
			path.join(oldCheckout, "packages", "ai"),
			path.join(oldNodeModules, "@oh-my-pi", "pi-ai"),
			"dir",
		);
		await fs.mkdir(path.join(oldNodeModules, "safe-cache"), { recursive: true });
		await fs.writeFile(
			path.join(oldNodeModules, "safe-cache", "package.json"),
			JSON.stringify({ name: "safe-cache", type: "module", exports: "./index.js" }),
		);
		await fs.writeFile(
			path.join(oldNodeModules, "safe-cache", "index.js"),
			'export const source = "external-cache";\n',
		);
		await fs.writeFile(path.join(oldNodeModules, "safe-cache", "cli.mjs"), 'console.log("external-bin");\n');
		await fs.mkdir(path.join(oldNodeModules, ".bin"));
		await fs.symlink("../safe-cache/cli.mjs", path.join(oldNodeModules, ".bin", "safe-command"));
		await fs.symlink("../@oh-my-pi/pi-ai/bin/cli.mjs", path.join(oldNodeModules, ".bin", "pi-ai"));
		await fs.symlink("../missing-package", path.join(oldNodeModules, "dangling-package"), "dir");
		await fs.symlink(oldNodeModules, path.join(currentCheckout, "node_modules"), "dir");
		await fs.cp(currentCheckout, workerCheckout, { recursive: true });
		await fs.mkdir(path.join(workerCheckout, "packages", "new-package"), { recursive: true });
		await fs.writeFile(
			path.join(workerCheckout, "packages", "new-package", "package.json"),
			JSON.stringify({ name: "@oh-my-pi/new-package", type: "module", exports: "./index.js" }),
		);
		await fs.writeFile(
			path.join(workerCheckout, "packages", "new-package", "index.js"),
			'export const source = "new-workspace-package";\n',
		);

		expect(await readWorkerImports(workerCheckout)).toEqual({
			local: "checkout-old",
			external: "external-cache",
		});

		await repairBorrowedWorkspaceNodeModules(workerCheckout);

		expect((await fs.lstat(path.join(workerCheckout, "node_modules"))).isSymbolicLink()).toBe(false);
		expect(await fs.realpath(path.join(workerCheckout, "node_modules", "@oh-my-pi", "pi-ai"))).toBe(
			path.join(workerCheckout, "packages", "ai"),
		);
		expect((await fs.lstat(path.join(workerCheckout, "node_modules", "safe-cache"))).isSymbolicLink()).toBe(false);
		expect(await fs.realpath(path.join(workerCheckout, "node_modules", "@oh-my-pi", "new-package"))).toBe(
			path.join(workerCheckout, "packages", "new-package"),
		);
		expect(await fs.realpath(path.join(workerCheckout, "node_modules", ".bin", "pi-ai"))).toBe(
			path.join(workerCheckout, "packages", "ai", "bin", "cli.mjs"),
		);
		expect(
			JSON.parse(await runProcess([path.join(workerCheckout, "node_modules", ".bin", "pi-ai")], workerCheckout)),
		).toEqual({ source: "checkout-current", args: [] });
		expect(await fs.realpath(path.join(workerCheckout, "node_modules", ".bin", "safe-command"))).toBe(
			path.join(workerCheckout, "node_modules", "safe-cache", "cli.mjs"),
		);
		expect((await fs.lstat(path.join(workerCheckout, "node_modules", "dangling-package"))).isSymbolicLink()).toBe(
			true,
		);
		expect(await readWorkerImports(workerCheckout)).toEqual({
			local: "checkout-current",
			external: "external-cache",
		});
	});

	it("discovers pnpm workspace members declared only in pnpm-workspace.yaml", async () => {
		await using temp = await TempDir.create("omp-pnpm-workspace-");
		const oldCheckout = temp.join("checkout-old");
		const workerCheckout = temp.join("worker-current");
		await fs.mkdir(path.join(oldCheckout, "node_modules"), { recursive: true });
		await fs.mkdir(path.join(workerCheckout, "packages", "local"), { recursive: true });
		await fs.writeFile(path.join(workerCheckout, "package.json"), JSON.stringify({ name: "pnpm-root" }));
		await fs.writeFile(path.join(workerCheckout, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
		await fs.writeFile(
			path.join(workerCheckout, "packages", "local", "package.json"),
			JSON.stringify({ name: "@example/local" }),
		);
		await fs.symlink(path.join(oldCheckout, "node_modules"), path.join(workerCheckout, "node_modules"), "dir");

		await repairBorrowedWorkspaceNodeModules(workerCheckout);

		expect(await fs.realpath(path.join(workerCheckout, "node_modules", "@example", "local"))).toBe(
			path.join(workerCheckout, "packages", "local"),
		);
	});

	it("preserves pnpm isolated-linker topology, private transitive deps, and shared singletons", async () => {
		await using temp = await TempDir.create("omp-pnpm-topology-");
		const borrowed = temp.join("borrowed");
		const worker = temp.join("worker");
		await makeCheckout(borrowed, "old");
		await makeCheckout(worker, "worker");
		for (const checkout of [borrowed, worker]) {
			await fs.appendFile(path.join(checkout, "packages/ai/index.js"), "export const singleton = {};\n");
		}

		const modules = path.join(borrowed, "node_modules");
		const pnpm = path.join(modules, ".pnpm");
		const pluginDir = path.join(pnpm, "plugin@1.0.0/node_modules/plugin");
		const otherPluginDir = path.join(pnpm, "other-plugin@1.0.0/node_modules/other-plugin");
		const privateDepV2Dir = path.join(pnpm, "private-dep@2.0.0/node_modules/private-dep");
		const rootDepV1Dir = path.join(modules, "private-dep");
		await fs.mkdir(pluginDir, { recursive: true });
		await fs.mkdir(otherPluginDir, { recursive: true });
		await fs.mkdir(privateDepV2Dir, { recursive: true });
		await fs.mkdir(rootDepV1Dir, { recursive: true });
		await fs.mkdir(path.join(modules, "@oh-my-pi"), { recursive: true });

		// Conflicting root v1 must never shadow plugin's private v2 in .pnpm.
		await fs.writeFile(
			path.join(rootDepV1Dir, "package.json"),
			JSON.stringify({ name: "private-dep", type: "module", exports: "./index.js" }),
		);
		await fs.writeFile(
			path.join(rootDepV1Dir, "index.js"),
			'export const version = "v1-root"; export const marker = {};\n',
		);

		await fs.writeFile(
			path.join(privateDepV2Dir, "package.json"),
			JSON.stringify({ name: "private-dep", type: "module", exports: "./index.js" }),
		);
		await fs.writeFile(
			path.join(privateDepV2Dir, "index.js"),
			'export const version = "v2-private"; export const marker = {};\n',
		);

		await fs.writeFile(
			path.join(pluginDir, "package.json"),
			JSON.stringify({ name: "plugin", type: "module", exports: "./index.js" }),
		);
		await fs.writeFile(
			path.join(pluginDir, "index.js"),
			'export { version, marker } from "private-dep"; export { singleton } from "@oh-my-pi/pi-ai";\n',
		);
		await fs.writeFile(
			path.join(otherPluginDir, "package.json"),
			JSON.stringify({ name: "other-plugin", type: "module", exports: "./index.js" }),
		);
		await fs.writeFile(
			path.join(otherPluginDir, "index.js"),
			'export { version, marker } from "private-dep"; export { singleton } from "@oh-my-pi/pi-ai";\n',
		);

		// Link pnpm private deps and workspace aliases inside .pnpm.
		await fs.symlink(
			"../../private-dep@2.0.0/node_modules/private-dep",
			path.join(pnpm, "plugin@1.0.0/node_modules/private-dep"),
			"dir",
		);
		await fs.mkdir(path.join(pnpm, "plugin@1.0.0/node_modules/@oh-my-pi"));
		await fs.symlink(
			path.join(borrowed, "packages/ai"),
			path.join(pnpm, "plugin@1.0.0/node_modules/@oh-my-pi/pi-ai"),
			"dir",
		);
		await fs.symlink(
			"../../private-dep@2.0.0/node_modules/private-dep",
			path.join(pnpm, "other-plugin@1.0.0/node_modules/private-dep"),
			"dir",
		);
		await fs.mkdir(path.join(pnpm, "other-plugin@1.0.0/node_modules/@oh-my-pi"));
		await fs.symlink(
			path.join(borrowed, "packages/ai"),
			path.join(pnpm, "other-plugin@1.0.0/node_modules/@oh-my-pi/pi-ai"),
			"dir",
		);

		// Top-level pnpm aliases.
		await fs.symlink(".pnpm/plugin@1.0.0/node_modules/plugin", path.join(modules, "plugin"), "dir");
		await fs.symlink(".pnpm/other-plugin@1.0.0/node_modules/other-plugin", path.join(modules, "other-plugin"), "dir");
		await fs.symlink(path.join(borrowed, "packages/ai"), path.join(modules, "@oh-my-pi/pi-ai"), "dir");
		await fs.symlink(modules, path.join(worker, "node_modules"), "dir");

		const entry = path.join(worker, "check.mjs");
		await fs.writeFile(
			entry,
			[
				'import { source, singleton } from "@oh-my-pi/pi-ai";',
				'import { version as rootVersion } from "private-dep";',
				'import { version as v1, marker as m1, singleton as s1 } from "plugin";',
				'import { version as v2, marker as m2, singleton as s2 } from "other-plugin";',
				"console.log(JSON.stringify({ source, rootVersion, v1, v2, samePrivateSingleton: m1 === m2, sameWorkspaceSingleton: singleton === s1 && singleton === s2 }));",
			].join("\n"),
		);

		expect(JSON.parse(await runProcess([process.execPath, entry], worker))).toEqual({
			source: "old",
			rootVersion: "v1-root",
			v1: "v2-private",
			v2: "v2-private",
			samePrivateSingleton: true,
			sameWorkspaceSingleton: true,
		});

		await repairBorrowedWorkspaceNodeModules(worker);

		// Public alias stays a symlink into the worker-local .pnpm store.
		expect((await fs.lstat(path.join(worker, "node_modules/plugin"))).isSymbolicLink()).toBe(true);
		expect(await fs.realpath(path.join(worker, "node_modules/plugin"))).toBe(
			path.join(worker, "node_modules/.pnpm/plugin@1.0.0/node_modules/plugin"),
		);
		expect(JSON.parse(await runProcess([process.execPath, entry], worker))).toEqual({
			source: "worker",
			rootVersion: "v1-root",
			v1: "v2-private",
			v2: "v2-private",
			samePrivateSingleton: true,
			sameWorkspaceSingleton: true,
		});

		// Mutating the worker's plugin directory must not mutate the borrowed checkout.
		await fs.writeFile(path.join(worker, "node_modules/plugin/index.js"), "worker edit");
		expect(await fs.readFile(path.join(pluginDir, "index.js"), "utf8")).toContain("private-dep");
	});

	it("does not rebind an intentionally installed registry package sharing a workspace package name", async () => {
		await using temp = await TempDir.create("omp-registry-same-name-");
		const borrowed = temp.join("borrowed");
		const worker = temp.join("worker");
		await makeCheckout(borrowed, "borrowed-workspace", { executableBin: true });
		await makeCheckout(worker, "worker-workspace", { executableBin: true });

		const modules = path.join(borrowed, "node_modules");
		const registryCopy = path.join(modules, ".pnpm/@oh-my-pi+pi-ai@9.9.9/node_modules/@oh-my-pi/pi-ai");
		await fs.mkdir(path.join(registryCopy, "bin"), { recursive: true });
		await fs.writeFile(
			path.join(registryCopy, "package.json"),
			JSON.stringify({
				name: "@oh-my-pi/pi-ai",
				type: "module",
				exports: "./index.js",
				bin: { "pi-ai": "./bin/cli.mjs" },
			}),
		);
		await fs.writeFile(path.join(registryCopy, "index.js"), 'export const source = "registry-9.9.9";\n');
		await fs.writeFile(
			path.join(registryCopy, "bin/cli.mjs"),
			'#!/usr/bin/env bun\nconsole.log(JSON.stringify({ source: "registry-9.9.9" }));\n',
			{ mode: 0o755 },
		);

		// Install the registry version at the root (via .pnpm symlink) and in a nested alias.
		await fs.mkdir(path.join(modules, "@oh-my-pi"), { recursive: true });
		await fs.symlink(
			"../.pnpm/@oh-my-pi+pi-ai@9.9.9/node_modules/@oh-my-pi/pi-ai",
			path.join(modules, "@oh-my-pi/pi-ai"),
			"dir",
		);
		await fs.mkdir(path.join(modules, "consumer/node_modules/@oh-my-pi"), { recursive: true });
		await fs.writeFile(
			path.join(modules, "consumer/package.json"),
			JSON.stringify({ name: "consumer", type: "module", exports: "./index.js" }),
		);
		await fs.writeFile(
			path.join(modules, "consumer/index.js"),
			'export { source as nestedSource } from "@oh-my-pi/pi-ai";\n',
		);
		await fs.symlink(
			"../../../.pnpm/@oh-my-pi+pi-ai@9.9.9/node_modules/@oh-my-pi/pi-ai",
			path.join(modules, "consumer/node_modules/@oh-my-pi/pi-ai"),
			"dir",
		);
		await fs.mkdir(path.join(modules, ".bin"));
		await fs.symlink("../@oh-my-pi/pi-ai/bin/cli.mjs", path.join(modules, ".bin/pi-ai"));
		await fs.symlink(modules, path.join(worker, "node_modules"), "dir");

		await repairBorrowedWorkspaceNodeModules(worker);

		const entry = path.join(worker, "check.mjs");
		await fs.writeFile(
			entry,
			'import { source } from "@oh-my-pi/pi-ai"; import { nestedSource } from "consumer"; console.log(JSON.stringify({ source, nestedSource }));\n',
		);
		expect(JSON.parse(await runProcess([process.execPath, entry], worker))).toEqual({
			source: "registry-9.9.9",
			nestedSource: "registry-9.9.9",
		});
		expect(JSON.parse(await runProcess([path.join(worker, "node_modules/.bin/pi-ai")], worker))).toEqual({
			source: "registry-9.9.9",
		});
		expect(await fs.realpath(path.join(worker, "node_modules/@oh-my-pi/pi-ai"))).toBe(
			path.join(worker, "node_modules/.pnpm/@oh-my-pi+pi-ai@9.9.9/node_modules/@oh-my-pi/pi-ai"),
		);
	});

	it("rejects invalid package and bin names so writes stay confined to stagingRoot", async () => {
		expect(isValidPackageName("@oh-my-pi/pi-ai")).toBe(true);
		expect(isValidPackageName("plain-pkg")).toBe(true);
		for (const bad of [
			"../escape",
			"../../escape",
			"@scope/../../escape",
			"@../pkg",
			"/abs",
			"C:\\evil",
			".pnpm",
			".bin",
			"a/b",
		]) {
			expect(isValidPackageName(bad)).toBe(false);
		}
		expect(isValidBinName("pi-ai")).toBe(true);
		expect(isValidBinName("tool.js")).toBe(true);
		for (const bad of [".", "..", "../escape", "../../escape", "a/b", "a\\b", "C:\\evil", ""]) {
			expect(isValidBinName(bad)).toBe(false);
		}

		await using temp = await TempDir.create("omp-traversal-guard-");
		const borrowed = temp.join("borrowed");
		const worker = temp.join("worker");
		await fs.mkdir(path.join(borrowed, "node_modules"), { recursive: true });
		await fs.mkdir(path.join(worker, "packages/evil"), { recursive: true });
		await fs.mkdir(path.join(worker, "packages/good"), { recursive: true });
		await fs.writeFile(path.join(worker, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
		await fs.writeFile(
			path.join(worker, "packages/evil/package.json"),
			JSON.stringify({
				name: "../../escaped-pkg",
				bin: { "../../escaped-bin": "./cli.mjs", "sub/bin": "./cli.mjs", "C:\\evil": "./cli.mjs" },
			}),
		);
		await fs.writeFile(path.join(worker, "packages/evil/cli.mjs"), "#!/usr/bin/env bun\n");
		await fs.writeFile(
			path.join(worker, "packages/good/package.json"),
			JSON.stringify({
				name: "@example/good",
				bin: { "good-bin": "./cli.mjs", "../escaped-good-bin": "./cli.mjs" },
			}),
		);
		await fs.writeFile(path.join(worker, "packages/good/cli.mjs"), "#!/usr/bin/env bun\n", { mode: 0o755 });
		await fs.symlink(path.join(borrowed, "node_modules"), path.join(worker, "node_modules"), "dir");

		await repairBorrowedWorkspaceNodeModules(worker);

		expect(await fs.lstat(temp.join("escaped-pkg")).catch(() => undefined)).toBeUndefined();
		expect(await fs.lstat(temp.join("escaped-bin")).catch(() => undefined)).toBeUndefined();
		expect(await fs.lstat(path.join(worker, "escaped-pkg")).catch(() => undefined)).toBeUndefined();
		expect(await fs.lstat(path.join(worker, "escaped-bin")).catch(() => undefined)).toBeUndefined();
		expect(await fs.lstat(path.join(worker, "node_modules/escaped-good-bin")).catch(() => undefined)).toBeUndefined();
		expect(await fs.realpath(path.join(worker, "node_modules/@example/good"))).toBe(
			path.join(worker, "packages/good"),
		);
		expect(await fs.realpath(path.join(worker, "node_modules/.bin/good-bin"))).toBe(
			path.join(worker, "packages/good/cli.mjs"),
		);
	});

	it("directly executes POSIX workspace bins that are non-executable in the worker checkout", async () => {
		await using temp = await TempDir.create("omp-posix-nonexec-bin-");
		const borrowed = temp.join("borrowed");
		const worker = temp.join("worker");
		await makeCheckout(borrowed, "old", { executableBin: false });
		await makeCheckout(worker, "worker", { executableBin: false });

		const shTarget = path.join(worker, "packages/ai/bin/helper.sh");
		await fs.writeFile(shTarget, '#!/bin/sh\nprintf "sh-ok:%s\\n" "$1"\n', { mode: 0o644 });
		await fs.writeFile(
			path.join(worker, "packages/ai/package.json"),
			JSON.stringify({
				name: "@oh-my-pi/pi-ai",
				type: "module",
				exports: "./index.js",
				bin: { "pi-ai": "./bin/cli.mjs", "pi-sh": "./bin/helper.sh" },
			}),
		);

		const modules = path.join(borrowed, "node_modules");
		await fs.mkdir(path.join(modules, "@oh-my-pi"), { recursive: true });
		await fs.mkdir(path.join(modules, ".bin"), { recursive: true });
		await fs.symlink(path.join(borrowed, "packages/ai"), path.join(modules, "@oh-my-pi/pi-ai"), "dir");
		await fs.symlink("../@oh-my-pi/pi-ai/bin/cli.mjs", path.join(modules, ".bin/pi-ai"));
		await fs.symlink(modules, path.join(worker, "node_modules"), "dir");

		await repairBorrowedWorkspaceNodeModules(worker);

		const bunResult = await runProcess(
			[path.join(worker, "node_modules/.bin/pi-ai"), "arg with spaces", "--next"],
			worker,
		);
		expect(JSON.parse(bunResult)).toEqual({ source: "worker", args: ["arg with spaces", "--next"] });
		expect(await runProcess([path.join(worker, "node_modules/.bin/pi-sh"), "hello world"], worker)).toBe(
			"sh-ok:hello world",
		);
		// Source file modes stay untouched (no spurious git mode diff).
		expect((await fs.stat(path.join(worker, "packages/ai/bin/cli.mjs"))).mode & 0o111).toBe(0);
		expect((await fs.stat(shTarget)).mode & 0o111).toBe(0);
	});

	it("preserves target interpreters for workspace bin shims", async () => {
		expect(parseShebang("#!/usr/bin/env node\n")).toEqual({ command: "node", args: [] });
		expect(parseShebang("#!/usr/bin/env -S node --enable-source-maps\n")).toEqual({
			command: "node",
			args: ["--enable-source-maps"],
		});
		expect(parseShebang("#!/usr/bin/env python3\r\n")).toEqual({ command: "python3", args: [] });
		expect(parseShebang("#!/bin/sh\n")).toEqual({ command: "/bin/sh", args: [] });
		expect(parseShebang("console.log(1)\n")).toBeUndefined();

		await using temp = await TempDir.create("omp-bin-interpreters-");
		const nodeScript = temp.join("node-cli.js");
		const pyScript = temp.join("py-cli.py");
		const bunScript = temp.join("bun-cli.ts");
		const bareScript = temp.join("bare.mjs");
		const nativeExe = temp.join("tool.exe");
		const npmCmdShim = temp.join("bare.cmd");

		await fs.writeFile(nodeScript, "#!/usr/bin/env node\nconsole.log(1);\n");
		await fs.writeFile(pyScript, "#!/usr/bin/env python3\nprint(1)\n");
		await fs.writeFile(bunScript, "#!/usr/bin/env bun\nconsole.log(1);\n");
		await fs.writeFile(bareScript, "console.log(1);\n");
		await fs.writeFile(nativeExe, "binary");
		await fs.writeFile(
			npmCmdShim,
			'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n"%_prog%" "%dp0%\\bare.mjs" %*\r\n',
		);

		expect(await resolveWorkspaceBinInvocation(nodeScript, "C:\\Program Files\\omp\\omp.exe")).toEqual({
			command: "node",
			args: [],
		});
		expect(await resolveWorkspaceBinInvocation(pyScript, "/usr/local/bin/bun")).toEqual({
			command: "python3",
			args: [],
		});
		expect(await resolveWorkspaceBinInvocation(bunScript, "C:\\Program Files\\omp\\omp.exe")).toEqual({
			command: "bun",
			args: [],
		});
		expect(await resolveWorkspaceBinInvocation(bunScript, "C:\\tools\\bun\\bun.exe")).toEqual({
			command: "C:\\tools\\bun\\bun.exe",
			args: [],
		});
		expect(await resolveWorkspaceBinInvocation(nativeExe, "C:\\Program Files\\omp\\omp.exe")).toEqual({
			args: [],
		});
		expect(await resolveWorkspaceBinInvocation(bareScript, "C:\\Program Files\\omp\\omp.exe", npmCmdShim)).toEqual({
			command: "node",
			args: [],
		});
		expect(await resolveWorkspaceBinInvocation(bareScript, "C:\\Program Files\\omp\\omp.exe")).toEqual({
			command: "bun",
			args: [],
		});
	});

	it("never launches Windows workspace bins through a compiled omp executable", () => {
		expect(workspaceBinRuntime("C:\\Program Files\\omp\\omp.exe")).toBe("bun");
		expect(workspaceBinRuntime("/usr/local/bin/omp")).toBe("bun");
		expect(workspaceBinRuntime("C:\\tools\\bun\\bun.exe")).toBe("C:\\tools\\bun\\bun.exe");
		expect(workspaceBinRuntime("/home/user/.bun/bin/bun")).toBe("/home/user/.bun/bin/bun");
	});

	it("preserves registry packages excluded by a negative workspace pattern without rebinding them", async () => {
		await using temp = await TempDir.create("omp-negated-workspace-");
		const oldCheckout = temp.join("checkout-old");
		const workerCheckout = temp.join("worker-current");
		await fs.mkdir(path.join(oldCheckout, "node_modules", "@example"), { recursive: true });
		await fs.mkdir(path.join(oldCheckout, "registry", "legacy"), { recursive: true });
		await fs.writeFile(path.join(oldCheckout, "registry", "legacy", "index.js"), "borrowed registry package");
		await fs.symlink(
			path.join(oldCheckout, "registry", "legacy"),
			path.join(oldCheckout, "node_modules", "@example", "legacy"),
			"dir",
		);
		for (const name of ["local", "legacy"]) {
			await fs.mkdir(path.join(workerCheckout, "packages", name), { recursive: true });
			await fs.writeFile(
				path.join(workerCheckout, "packages", name, "package.json"),
				JSON.stringify({ name: `@example/${name}` }),
			);
		}
		await fs.writeFile(path.join(workerCheckout, "packages", "legacy", "index.js"), "excluded workspace package");
		await fs.writeFile(path.join(workerCheckout, "package.json"), JSON.stringify({ name: "pnpm-root" }));
		await fs.writeFile(
			path.join(workerCheckout, "pnpm-workspace.yaml"),
			"packages:\n  - packages/**\n  - '!packages/legacy'\n",
		);
		await fs.symlink(path.join(oldCheckout, "node_modules"), path.join(workerCheckout, "node_modules"), "dir");

		await repairBorrowedWorkspaceNodeModules(workerCheckout);

		expect(await fs.realpath(path.join(workerCheckout, "node_modules", "@example", "local"))).toBe(
			path.join(workerCheckout, "packages", "local"),
		);
		expect(await fs.realpath(path.join(workerCheckout, "node_modules", "@example", "legacy"))).toBe(
			path.join(oldCheckout, "registry", "legacy"),
		);
		expect(
			await fs.readFile(path.join(workerCheckout, "node_modules", "@example", "legacy", "index.js"), "utf8"),
		).toBe("borrowed registry package");
	});

	it("shares one worker singleton through direct and nested registry imports in a real process", async () => {
		await using temp = await TempDir.create("omp-registry-peers-");
		const borrowed = temp.join("borrowed");
		const worker = temp.join("worker");
		await makeCheckout(borrowed, "old");
		await makeCheckout(worker, "worker");
		for (const checkout of [borrowed, worker]) {
			await fs.appendFile(path.join(checkout, "packages/ai/index.js"), "export const singleton = {};\n");
		}
		const modules = path.join(borrowed, "node_modules");
		await fs.mkdir(path.join(modules, "@oh-my-pi"), { recursive: true });
		await fs.symlink(path.join(borrowed, "packages/ai"), path.join(modules, "@oh-my-pi/pi-ai"), "dir");
		await fs.mkdir(path.join(modules, "external/node_modules/nested"), { recursive: true });
		await fs.mkdir(path.join(modules, "external/node_modules/@oh-my-pi"));
		await fs.symlink(
			path.join(borrowed, "packages/ai"),
			path.join(modules, "external/node_modules/@oh-my-pi/pi-ai"),
			"dir",
		);
		await fs.symlink(path.join(modules, "external"), path.join(modules, "external/node_modules/self"), "dir");
		for (const member of ["external", "external/node_modules/nested"]) {
			await fs.writeFile(
				path.join(modules, member, "package.json"),
				JSON.stringify({ name: path.basename(member), type: "module", exports: "./index.js" }),
			);
		}
		await fs.writeFile(
			path.join(modules, "external/node_modules/nested/index.js"),
			'export { singleton } from "@oh-my-pi/pi-ai";\n',
		);
		await fs.writeFile(
			path.join(modules, "external/index.js"),
			'export { singleton } from "@oh-my-pi/pi-ai"; export { singleton as nested } from "nested";\n',
		);
		await fs.symlink(modules, path.join(worker, "node_modules"), "dir");
		const entry = path.join(worker, "check.mjs");
		await fs.writeFile(
			entry,
			'import { singleton, source } from "@oh-my-pi/pi-ai"; import { singleton as peer, nested } from "external"; console.log(JSON.stringify({source, direct:singleton===peer, nested:singleton===nested}));',
		);
		expect(JSON.parse(await runProcess([process.execPath, entry], worker))).toEqual({
			source: "old",
			direct: true,
			nested: true,
		});
		await repairBorrowedWorkspaceNodeModules(worker);
		expect(JSON.parse(await runProcess([process.execPath, entry], worker))).toEqual({
			source: "worker",
			direct: true,
			nested: true,
		});
		expect(await fs.realpath(path.join(worker, "node_modules/external/node_modules/self"))).toBe(
			path.join(worker, "node_modules/external"),
		);
		await fs.writeFile(path.join(worker, "node_modules/external/index.js"), "worker edit");
		expect(await fs.readFile(path.join(modules, "external/index.js"), "utf8")).toContain("singleton");
	});

	it("does not discover registry packages nested under a broad workspace glob", async () => {
		await using temp = await TempDir.create("omp-nested-registry-");
		const root = temp.path();
		await makeCheckout(root, "worker");
		await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ workspaces: ["packages/**"] }));
		await fs.mkdir(path.join(root, "packages/app/node_modules/dep"), { recursive: true });
		await fs.writeFile(
			path.join(root, "packages/app/node_modules/dep/package.json"),
			JSON.stringify({ name: "registry-dep" }),
		);
		const names: unknown[] = [];
		for await (const member of workspaceMembers(root, ["packages/**"])) names.push(member.manifest.name);
		expect(names).toEqual(["@oh-my-pi/pi-ai"]);
	});
});
