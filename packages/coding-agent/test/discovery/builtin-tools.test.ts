import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type CustomTool, toolCapability } from "@oh-my-pi/pi-coding-agent/capability/tool";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { discoverCustomToolPaths, loadCustomTools } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/loader";
import { SYMLINKS_USABLE } from "../helpers/symlink-support";
import { useDiscoveryDirs, writeFile } from "../helpers/tcodingagen30-discovery-builtin";

function toolSource(name: string): string {
	return `export default api => ({
		name: ${JSON.stringify(name)},
		description: "Discovery fixture",
		parameters: api.arktype({}),
		async execute() { return { content: [{ type: "text", text: "ok" }] }; },
	});`;
}

describe("native executable custom tool discovery", () => {
	const dirs = useDiscoveryDirs("omp-builtin-tools-");
	const projectTools = (...parts: string[]) => path.join(dirs.project, ".omp", "tools", ...parts);
	const userTools = (...parts: string[]) => path.join(dirs.home, ".omp", "agent", "tools", ...parts);
	const nativeTools = async () =>
		(await loadCapability<CustomTool>(toolCapability.id, { cwd: dirs.project, providers: ["native"] })).items;

	test("loads modules beside metadata without errors or metadata shadowing", async () => {
		writeFile(projectTools("package.json"), JSON.stringify({ name: "user-module", type: "module" }));
		writeFile(projectTools("notes.md"), "---\nname: notes\ndescription: Declarative tool metadata\n---\n# Notes\n");
		writeFile(projectTools("project-module.ts"), toolSource("project_module"));
		writeFile(userTools("user-module.js"), toolSource("user_module"));
		writeFile(projectTools("nested", "index.ts"), toolSource("nested_module"));
		writeFile(projectTools("types.d.ts"), "export declare const tool: unknown;\n");
		writeFile(projectTools("helper.sh"), "#!/bin/sh\necho helper\n");
		writeFile(projectTools("helper.py"), "print('helper')\n");

		const loaded = await loadCustomTools(await discoverCustomToolPaths([], dirs.project), dirs.project, []);
		expect(loaded.errors).toEqual([]);
		expect(loaded.tools.map(tool => tool.tool.name).sort()).toEqual([
			"nested_module",
			"project_module",
			"user_module",
		]);

		// Capability consumers still receive declarative definitions; only executable discovery filters them.
		const definitions = await nativeTools();
		expect(definitions.find(tool => tool.path === projectTools("package.json"))?.name).toBe("user-module");
		expect(definitions.find(tool => tool.path === projectTools("notes.md"))?.description).toBe(
			"Declarative tool metadata",
		);
	});

	test("explicit-only discovery skips ambient tool dirs but keeps explicit extension package tools", async () => {
		const explicitPackage = path.join(dirs.root, "explicit-pkg");
		writeFile(projectTools("project-module.ts"), toolSource("project_module"));
		writeFile(userTools("user-module.ts"), toolSource("user_module"));
		writeFile(path.join(explicitPackage, "tools", "explicit-module.ts"), toolSource("explicit_module"));

		const discovered = await discoverCustomToolPaths([], dirs.project, undefined, {
			ambient: false,
			extensionRoots: {
				explicit: [explicitPackage],
				mode: "explicit-only",
				configured: [],
				configuredLevel: "user",
			},
		});
		const loaded = await loadCustomTools(discovered, dirs.project, []);
		expect(loaded.errors).toEqual([]);
		expect(loaded.tools.map(tool => tool.tool.name)).toEqual(["explicit_module"]);
	});

	test("reports explicitly configured metadata instead of silently skipping it", async () => {
		const packagePath = projectTools("package.json");
		writeFile(packagePath, JSON.stringify({ type: "module" }));

		const loaded = await loadCustomTools(
			await discoverCustomToolPaths([packagePath], dirs.project),
			dirs.project,
			[],
		);
		expect(loaded.tools).toEqual([]);
		expect(loaded.errors).toEqual([
			expect.objectContaining({
				path: packagePath,
				source: expect.objectContaining({ provider: "config" }),
				error: expect.stringMatching(/cannot be loaded as executable modules/),
			}),
		]);
	});

	// A shared tool package is linked into the tools dir; `readdir(withFileTypes)` reports
	// that entry as a link rather than a directory, so the index.ts probe never ran.
	test.skipIf(!SYMLINKS_USABLE)("loads a tool package linked into the tools dir", async () => {
		const shared = path.join(dirs.root, "shared-tool");
		writeFile(path.join(shared, "index.ts"), toolSource("linked_tool"));
		await fs.mkdir(userTools(), { recursive: true });
		await fs.symlink(shared, userTools("linked-tool"), "dir");

		const linked = (await nativeTools()).find(tool => tool.name === "linked-tool");
		expect(linked?.path).toBe(userTools("linked-tool", "index.ts"));
	});
});
