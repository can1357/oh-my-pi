import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings } from "@oh-my-pi/pi-coding-agent/discovery";
import {
	discoverAndLoadExtensions,
	discoverExtensionPaths,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { discoverSessionExtensionPaths } from "@oh-my-pi/pi-coding-agent/sdk";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { filterUserScoped } from "./utils/filter-user-extensions";

describe("extensions discovery", () => {
	let tempDir: TempDir;
	let extensionsDir: string;
	let agentDir: string;

	beforeEach(() => {
		tempDir = TempDir.createSync("@pi-ext-test-");
		agentDir = getProjectAgentDir(tempDir.path());
		extensionsDir = path.join(agentDir, "extensions");
		fs.mkdirSync(extensionsDir, { recursive: true });
		resetSettingsForTest();
	});
	afterEach(() => {
		resetSettingsForTest();
		tempDir.removeSync();
	});

	const discoverForTest = async (configuredPaths: string[] = [], ambient = false) => {
		const paths = ambient ? configuredPaths : [extensionsDir, ...configuredPaths];
		const result = await discoverAndLoadExtensions(paths, tempDir.path(), undefined, undefined, { ambient });
		return {
			...result,
			extensions: filterUserScoped(result.extensions, [tempDir.path(), ...configuredPaths]),
			errors: filterUserScoped(result.errors, [tempDir.path(), ...configuredPaths]),
		};
	};

	const extensionCode = `
		export default function(pi) {
			pi.registerCommand("test", { handler: async () => {} });
		}
	`;

	const extensionCodeWithTool = (toolName: string) => `
		export default function(pi) {
			const { Type } = pi.typebox;
			pi.registerTool({
				name: "${toolName}",
				label: "${toolName}",
				description: "Test tool",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
			});
		}
	`;

	function write(root: string, file: string, content = extensionCode): string {
		const target = path.join(root, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, content);
		return target;
	}

	function manifest(root: string, field: "pi" | "omp", extensions: string[]): void {
		write(root, "package.json", JSON.stringify({ [field]: { extensions } }));
	}

	function hook(
		file: string,
		body = 'export default pi => pi.on("tool_call", async () => ({ block: true }))',
	): string {
		return write(agentDir, `hooks/pre/${file}`, body);
	}

	async function expectDiscovered(relativePaths: string[], configured: string[] = [], ambient = false) {
		const { errors, extensions } = await discoverForTest(configured, ambient);
		expect(errors).toEqual([]);
		expect(extensions.map(extension => path.relative(extensionsDir, extension.path)).sort()).toEqual(
			relativePaths.sort(),
		);
	}

	it("skips underscore-prefixed direct files so scratch scripts never load as extensions", async () => {
		write(extensionsDir, "real.ts");
		write(extensionsDir, "_probe.ts", "export const notAFactory = 1;");
		await expectDiscovered(["real.ts"]);
	});

	it("discovers direct files and one-level entries, never recursing further", async () => {
		for (const file of [
			"direct.ts",
			"direct.js",
			"javascript/index.js",
			"typescript/index.js",
			"typescript/index.ts",
			"nested/deep/index.ts",
			"library/helper.ts",
		]) {
			write(extensionsDir, file);
		}
		await expectDiscovered(["direct.ts", "direct.js", "javascript/index.js", "typescript/index.ts"]);
	});

	it("honors multiple manifest entries over index.ts, ignores missing entries, and falls back without a pi field", async () => {
		const pkg = path.join(extensionsDir, "package");
		for (const file of ["index.ts", "src/main.ts", "other.ts"]) write(pkg, file);
		manifest(pkg, "pi", ["./src/main.ts", "./missing.ts", "./other.ts"]);
		write(extensionsDir, "plain/package.json", "{}");
		write(extensionsDir, "plain/index.ts");
		await expectDiscovered(["package/src/main.ts", "package/other.ts", "plain/index.ts"]);
	});

	it("SDK explicit-only discovery loads package hooks without ambient package hooks", async () => {
		const ambientPackage = tempDir.join("ambient-package");
		const packageDir = tempDir.join("explicit-package");
		write(ambientPackage, "hooks/pre/ambient.ts", extensionCodeWithTool("ambient-tool"));
		const main = write(packageDir, "src/main.ts", extensionCodeWithTool("explicit-tool"));
		const pre = write(packageDir, "hooks/pre/read.ts", extensionCodeWithTool("explicit-hook-tool"));
		manifest(packageDir, "omp", ["./src/main.ts"]);

		const settings = await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { extensions: [ambientPackage] },
		});
		const paths = await discoverSessionExtensionPaths(
			{ disableExtensionDiscovery: true, additionalExtensionPaths: [packageDir] },
			tempDir.path(),
			settings,
		);
		const result = await loadExtensions(paths, tempDir.path());

		expect(result.errors).toHaveLength(0);
		expect(result.extensions.map(extension => extension.path)).toEqual([pre, main]);
		expect(result.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual([
			"explicit-hook-tool",
			"explicit-tool",
		]);
	});

	it.each(["explicit-only", "merge"] as const)("takes the %s lane from inherited roots", async mode => {
		const explicit = write(tempDir.path(), "explicit.ts", extensionCodeWithTool("inherited-explicit"));
		const configured = write(tempDir.path(), "configured.ts", extensionCodeWithTool("inherited-configured"));
		const unwanted = write(
			mode === "merge" ? tempDir.path() : extensionsDir,
			"unwanted.ts",
			extensionCodeWithTool("unwanted"),
		);
		const settings = Settings.isolated({ extensions: [unwanted] });
		const paths = await discoverSessionExtensionPaths(
			{
				disableExtensionDiscovery: mode === "merge",
				additionalExtensionPaths: [unwanted],
				extensionRoots: () => ({
					explicit: mode === "explicit-only" ? [explicit] : [],
					mode,
					configured: [configured],
					configuredLevel: "project",
				}),
			},
			tempDir.path(),
			settings,
		);
		const result = await loadExtensions(paths, tempDir.path());
		const tools = result.extensions.flatMap(extension => [...extension.tools.keys()]);
		if (mode === "explicit-only") expect(tools).toEqual(["inherited-explicit"]);
		else {
			expect(tools).toContain("inherited-configured");
			expect(tools).not.toContain("unwanted");
		}
	});

	it("explicit-only discovery ignores unreadable optional hook directories", async () => {
		const packageDir = tempDir.join("explicit-package");
		const entry = write(packageDir, "src/main.ts");
		manifest(packageDir, "omp", ["./src/main.ts"]);

		const permissionError = Object.assign(new Error("permission denied"), { code: "EACCES" });
		const readdirSpy = vi.spyOn(fsPromises, "readdir").mockRejectedValueOnce(permissionError);
		try {
			await expect(
				discoverExtensionPaths([packageDir], tempDir.path(), undefined, { ambient: false }),
			).resolves.toEqual([entry]);
		} finally {
			readdirSpy.mockRestore();
		}
	});

	it.each([
		["linked-ts", "index.ts", undefined],
		["linked-js", "index.js", undefined],
		["linked-pi", "src/main.ts", "pi"],
		["linked-omp", "index.ts", "omp"],
		["linked-directory.ts", "index.ts", undefined],
	] as const)("discovers a symlinked directory (%s → %s) exactly once", async (link, file, field) => {
		const realDir = tempDir.join("external");
		write(realDir, file);
		if (field) manifest(realDir, field, [`./${file}`]);
		fs.symlinkSync(realDir, path.join(extensionsDir, link), "dir");
		await expectDiscovered([`${link}/${file}`], [], link.endsWith(".ts"));
	});

	it("discovers a symlinked file, deduplicates its configured target, and ignores dangling links", async () => {
		const realFile = write(tempDir.path(), "external/shared.ts");
		fs.symlinkSync(realFile, path.join(extensionsDir, "linked.ts"), "file");
		fs.symlinkSync(tempDir.join("gone"), path.join(extensionsDir, "broken"), "dir");
		await expectDiscovered(["linked.ts"]);
		await expectDiscovered(["linked.ts"], [realFile]);
	});

	it("does not fall back to index.ts when a configured manifest only declares missing entries", async () => {
		const configuredDir = tempDir.join("configured-package");
		write(configuredDir, "index.ts");
		manifest(configuredDir, "omp", ["./missing.ts"]);
		expect(await discoverExtensionPaths([configuredDir], tempDir.path(), undefined, { ambient: false })).toEqual([]);
	});

	it.each([
		["syntax error", "this is not valid typescript export", undefined],
		[
			"initialization failure",
			'export default () => { throw new Error("Initialization failed!"); }',
			"Initialization failed!",
		],
		["missing default export", "export const notDefault = () => {};", "does not export a valid factory function"],
	] as const)("reports an extension %s", async (_reason, code, message) => {
		const file = write(extensionsDir, "bad.ts", code);
		const result = await discoverForTest();
		expect(result.extensions).toEqual([]);
		expect(result.errors).toHaveLength(1);
		expect(result.errors[0].path).toBe(file);
		if (message) expect(result.errors[0].error).toContain(message);
	});

	it("resolves 3rd party npm dependencies (chalk)", async () => {
		// Load the real chalk-logger extension from examples
		const chalkLoggerPath = path.resolve(import.meta.dirname, "..", "examples", "extensions", "chalk-logger.ts");

		const result = await discoverForTest([chalkLoggerPath]);

		expect(result.errors).toHaveLength(0);
		expect(result.extensions).toHaveLength(1);
		expect(result.extensions[0].path).toContain("chalk-logger.ts");
		// The extension registers event handlers, not commands/tools
		expect(result.extensions[0].handlers.size).toBeGreaterThan(0);
	});

	it("resolves dependencies from the extension's own node_modules", async () => {
		const root = tempDir.join("with-deps");
		manifest(root, "omp", ["./index.ts"]);
		write(root, "node_modules/local-tool/package.json", JSON.stringify({ exports: "./index.js" }));
		write(root, "node_modules/local-tool/index.js", 'export default "local-tool";');
		write(
			root,
			"index.ts",
			'import tool from "local-tool";\n' + extensionCodeWithTool("NAME").replaceAll('"NAME"', "tool"),
		);
		const result = await discoverForTest([root]);
		expect(result.errors).toEqual([]);
		expect(result.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual(["local-tool"]);
	});

	it("loads legacy Pi extensions with relative sibling imports", async () => {
		const root = tempDir.join("legacy");
		manifest(root, "pi", ["./index.ts"]);
		write(root, "helper.ts", 'export const tool = "legacy-multi-file-tool";');
		write(
			root,
			"index.ts",
			'import { tool } from "./helper.ts";\n' + extensionCodeWithTool("NAME").replaceAll('"NAME"', "tool"),
		);
		const result = await discoverForTest([root]);
		expect(result.errors).toEqual([]);
		expect(result.extensions.flatMap(extension => [...extension.tools.keys()])).toEqual(["legacy-multi-file-tool"]);
	});

	it("registers message renderers", async () => {
		const extCode = `
			export default function(pi) {
				pi.registerMessageRenderer("my-custom-type", (message, options, theme) => {
					return null; // Use default rendering
				});
			}
		`;
		fs.writeFileSync(path.join(extensionsDir, "with-renderer.ts"), extCode);

		const result = await discoverForTest();

		expect(result.errors).toHaveLength(0);
		expect(result.extensions).toHaveLength(1);
		expect(result.extensions[0].messageRenderers.has("my-custom-type")).toBe(true);
	});

	it("loads discovered hooks despite disabling the same extension-module id", async () => {
		const extensionPath = write(extensionsDir, "guard.ts");
		const hookPath = hook("guard.ts");
		const settings = await Settings.init({
			inMemory: true,
			cwd: tempDir.path(),
			overrides: { disabledExtensions: ["extension-module:guard"] },
		});
		initializeWithSettings(settings);
		const result = await discoverForTest([], true);
		expect(result.errors).toEqual([]);
		expect(result.extensions.some(extension => extension.path === extensionPath)).toBe(false);
		expect(result.extensions.find(extension => extension.path === hookPath)?.handlers.has("tool_call")).toBe(true);
	});

	it("can exclude ambient hooks without disabling native provider extensions", async () => {
		const hookPath = hook("models-poison.ts");
		const nativeExtensionPath = write(extensionsDir, "provider.ts");
		const paths = await discoverExtensionPaths([], tempDir.path(), undefined, {
			ambient: true,
			includeAmbientHooks: false,
		});
		expect(paths).toContain(nativeExtensionPath);
		expect(paths).not.toContain(hookPath);
	});

	it("loadExtensions only loads explicit paths without discovery", async () => {
		// Create discoverable extensions (would be found by discoverAndLoadExtensions)
		fs.writeFileSync(path.join(extensionsDir, "discovered.ts"), extensionCodeWithTool("discovered"));

		// Create explicit extension outside discovery path
		const explicitPath = path.join(tempDir.path(), "explicit.ts");
		fs.writeFileSync(explicitPath, extensionCodeWithTool("explicit"));

		// Use loadExtensions directly to skip discovery
		const result = await loadExtensions([explicitPath], tempDir.path());

		expect(result.errors).toHaveLength(0);
		expect(result.extensions).toHaveLength(1);
		expect(result.extensions[0].tools.has("explicit")).toBe(true);
		expect(result.extensions[0].tools.has("discovered")).toBe(false);
	});
});
