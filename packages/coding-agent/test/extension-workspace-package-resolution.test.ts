import { afterEach, expect, mock, spyOn, test } from "bun:test";
import * as path from "node:path";
import { clearClaudePluginRootsCache } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import {
	__resetLegacyPiResolutionCache,
	__rewriteLegacyExtensionSourceForTests,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	__resetLegacyPiResolutionCache();
	clearClaudePluginRootsCache();
	mock.restore();
});

const workspace = "@monorepo/contracts";
const writeJson = (path: string, data: object) => Bun.write(path, JSON.stringify(data));

async function source(dir: string, entry: string): Promise<string> {
	const file = path.join(dir, entry);
	await Bun.write(file, "export {};");
	return file;
}

function rewrite(importer: string, dependency: string) {
	return __rewriteLegacyExtensionSourceForTests(`import value from ${JSON.stringify(dependency)};`, importer);
}

function useCompiledFallback(): void {
	spyOn(Bun, "resolveSync").mockImplementation(() => {
		throw new Error("compiled fallback");
	});
}

test.each([false, true])("resolves workspace exports unless an installed copy shadows them (%s)", async installed => {
	await using temp = await TempDir.create("omp-workspace-resolve-");
	const repo = temp.join("plugins", "node_modules", "monorepo-plugin");
	const member = path.join(repo, "packages", "contracts");
	const alternate = path.join(repo, "alternate", "contracts");
	const importer = await source(repo, "packages/extension/extensions/entry.ts");
	await writeJson(path.join(repo, "package.json"), {
		name: "monorepo-plugin",
		workspaces: ["packages/*", "alternate/*"],
	});
	await writeJson(path.join(member, "package.json"), {
		name: workspace,
		main: "dist/index.js",
		exports: { ".": { bun: "./src/index.ts", default: "./dist/index.js" } },
	});
	await source(member, "src/index.ts");
	await writeJson(path.join(alternate, "package.json"), { name: workspace, main: "index.ts" });
	await source(alternate, "index.ts");
	if (installed) {
		const folder = path.join(repo, "node_modules", workspace);
		await writeJson(path.join(folder, "package.json"), { name: workspace, main: "installed.js" });
		await source(folder, "installed.js");
	}
	useCompiledFallback();
	const output = await rewrite(importer, workspace);
	expect(output).toContain(
		installed ? "/node_modules/@monorepo/contracts/installed.js" : "/packages/contracts/src/index.ts",
	);
});

test("workspace members declared only in pnpm-workspace.yaml resolve like package.json workspaces", async () => {
	await using temp = await TempDir.create("omp-workspace-pnpm-");
	const repo = temp.join("monorepo-plugin");
	const member = path.join(repo, "packages", "contracts");
	const importer = await source(repo, "packages/extension/entry.ts");
	await writeJson(path.join(repo, "package.json"), { name: "monorepo-plugin", version: "1.0.0" });
	await Bun.write(path.join(repo, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
	await writeJson(path.join(member, "package.json"), {
		name: workspace,
		version: "1.0.0",
		exports: { ".": "./src/index.ts" },
	});
	await source(member, "src/index.ts");
	useCompiledFallback();

	expect(await rewrite(importer, workspace)).toContain("/packages/contracts/src/index.ts");
});

test("caches fallback entry points until plugin discovery clears its caches", async () => {
	await using root = await TempDir.create("omp-legacy-cache-");
	const importer = await source(root.path(), "extension/src/entry.ts");
	const dep = root.join("extension", "node_modules", "left-pad");
	const update = (main: string) => writeJson(path.join(dep, "package.json"), { name: "left-pad", main });
	await source(dep, "index.js");
	await source(dep, "alt.js");
	await update("index.js");
	useCompiledFallback();

	const first = await rewrite(importer, "left-pad");
	expect(first).toContain("index.js");
	await update("alt.js");
	expect(await rewrite(importer, "left-pad")).toBe(first);
	clearClaudePluginRootsCache();
	expect(await rewrite(importer, "left-pad")).toContain("alt.js");
});
