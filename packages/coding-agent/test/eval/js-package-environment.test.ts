import { afterEach, describe, expect, it } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import type { JsExecutorOptions } from "../../src/eval/js/executor";
import { resolveJsPackageEnvironment } from "../../src/eval/js/package-installer";
import type { ToolSession } from "../../src/tools";
import { beginSettingsTest, restoreSettingsTestState } from "../helpers/settings-test-state";

/** Executor options for a fresh eval session rooted at `cwd`. */
function evalOptions(cwd: string, prefix: string, autoProvision = true): JsExecutorOptions {
	const sessionId = `${prefix}:${crypto.randomUUID()}`;
	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings: Settings.isolated({
			"eval.autoProvision": autoProvision,
			"task.isolation.enabled": false,
			"task.enableLsp": true,
		}),
		taskDepth: 0,
		enableLsp: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModelString: () => "p/active",
		getModelString: () => "p/fallback",
		getArtifactsDir: () => null,
		getSessionId: () => sessionId,
		getEvalSessionId: () => sessionId,
	};
	return { cwd, sessionId, session };
}

function canResolve(specifier: string, fromDir: string): boolean {
	try {
		Bun.resolveSync(specifier, fromDir);
		return true;
	} catch {
		return false;
	}
}

/**
 * Picks a package OMP itself resolves but none of `roots` can. Prefers `@babel/parser`; a stray
 * `node_modules` above a root (e.g. `npm i` run in the Windows profile dir) legitimately puts
 * it in that root's ancestry, so fall back to any other package installed for OMP.
 */
function ompOnlyPackage(...roots: string[]): string {
	const ompDir = path.resolve(import.meta.dir, "../..");
	const repoModules = path.resolve(ompDir, "../../node_modules");
	const candidates = [
		"@babel/parser",
		...fsSync.readdirSync(repoModules).filter(name => !name.startsWith(".") && !name.startsWith("@")),
	];
	const picked = candidates.find(name => canResolve(name, ompDir) && !roots.some(root => canResolve(name, root)));
	if (!picked) throw new Error(`Every OMP dependency is also resolvable from ${roots.join(" or ")}`);
	return picked;
}

describe("persistent JavaScript package environments", () => {
	const managedRoots: string[] = [];

	afterEach(async () => {
		await disposeAllVmContexts();
		await Promise.all(
			managedRoots
				.splice(0)
				.flatMap(root => [
					fs.rm(root, { recursive: true, force: true }),
					fs.rm(`${root}.install.lock`, { force: true }),
				]),
		);
	});

	it("refuses an implicit managed environment bootstrap when auto-provisioning is disabled", async () => {
		using workspace = TempDir.createSync("omp-js-package-policy-");
		const environment = resolveJsPackageEnvironment(workspace.path());
		managedRoots.push(environment.root);

		const result = await executeJs("", {
			...evalOptions(workspace.path(), "js-package-policy", false),
			packages: ["package-that-must-not-be-fetched"],
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("eval.autoProvision is disabled");
		await expect(fs.access(path.join(environment.root, "package.json"))).rejects.toBeDefined();
	});

	it("resolves file imports from the filename while preserving cwd and repeat execution", async () => {
		using workspace = TempDir.createSync("omp-js-file-workspace-");
		using scriptDir = TempDir.createSync("omp-js-file-script-");
		const filename = path.join(scriptDir.path(), "loaded.ts");
		const source = [
			'import { amount } from "./sibling.ts";',
			"globalThis.fileLoadCount = (globalThis.fileLoadCount ?? 0) + 1;",
			"var fileLoadedValue = fileSeed + amount;",
			"function fileAnswer() { return fileLoadedValue; }",
			"var fileObservedCwd = process.cwd();",
		].join("\n");
		await Bun.write(path.join(scriptDir.path(), "sibling.ts"), "export const amount = 2;\n");
		await Bun.write(filename, source);

		const options = evalOptions(workspace.path(), "js-file");
		await executeJs("var fileSeed = 10;", options);
		const first = await executeJs(source, { ...options, filename });
		const second = await executeJs(source, { ...options, filename });
		for (const result of [first, second]) {
			expect(result.exitCode).toBe(0);
			expect(result.output).not.toContain(source);
		}

		const reloadSource = "fileLoadedValue += 1; fileLoadedValue;";
		await Bun.write(filename, reloadSource);
		const reloaded = await executeJs(reloadSource, { ...options, filename });
		expect(reloaded.output.trim()).toBe("13");

		const retained = await executeJs("JSON.stringify([fileAnswer(), fileObservedCwd, fileLoadCount])", options);
		expect(JSON.parse(retained.output.trim())).toEqual([13, await fs.realpath(workspace.path()), 2]);
	});

	it("does not resolve a missing project package from OMP's own dependencies", async () => {
		// Dynamic import is the behavior under test: a static import would be
		// resolved by this test module's own dependency graph.
		using workspace = TempDir.createSync("omp-js-package-missing-");
		// The eval falls back to the managed environment, which lives under the agent cache dir (the agent dir, by
		// default in HOME, unless XDG caching is on), so a `node_modules` beside it would supply the package. Root
		// the agent dir in the workspace instead; a custom agent dir never takes the XDG location.
		const settingsState = beginSettingsTest();
		setAgentDir(workspace.join("agent"));
		try {
			// The package must be missing from both roots the eval resolves from: the project and its fallback.
			const { packageRoot } = resolveJsPackageEnvironment(workspace.path());
			if (packageRoot === undefined) throw new Error("The managed JS package environment has no fallback root");
			const specifier = ompOnlyPackage(workspace.path(), packageRoot);
			const options = evalOptions(workspace.path(), "js-package-missing");
			const result = await executeJs(`await import(${JSON.stringify(specifier)})`, options);
			expect(result.exitCode).toBe(1);
			expect(result.output).toContain("JS package environment fallback");
		} finally {
			restoreSettingsTestState(settingsState);
		}
	});

	it("loads the new version after an already imported package is upgraded, keeping variables", async () => {
		using workspace = TempDir.createSync("omp-js-upgrade-");
		const settingsState = beginSettingsTest();
		setAgentDir(workspace.join("agent"));
		try {
			managedRoots.push(resolveJsPackageEnvironment(workspace.path()).root);
			// Both versions install to the same entry path.
			const requirements: string[] = [];
			for (const version of [1, 2]) {
				const dir = workspace.join("vendor", `upgraded-v${version}`);
				await Bun.write(
					path.join(dir, "package.json"),
					JSON.stringify({ name: "upgraded-pkg", version: `${version}.0.0`, main: "./index.mjs" }),
				);
				await Bun.write(path.join(dir, "index.mjs"), `export const version = ${version};\n`);
				requirements.push(`file:${dir}`);
			}
			// A local module keeps the package it imported, so it has to be rebuilt as well.
			await Bun.write(workspace.join("uses.ts"), 'export { version } from "upgraded-pkg";\n');

			const options = evalOptions(workspace.path(), "js-upgrade");
			const read =
				'JSON.stringify([kept, (await import("upgraded-pkg")).version, (await import("./uses.ts")).version])';
			expect((await executeJs("var kept = 7;", { ...options, packages: [requirements[0]] })).exitCode).toBe(0);
			expect(JSON.parse((await executeJs(read, options)).output.trim())).toEqual([7, 1, 1]);

			expect((await executeJs("", { ...options, packages: [requirements[1]] })).exitCode).toBe(0);
			expect(JSON.parse((await executeJs(read, options)).output.trim())).toEqual([7, 2, 2]);
		} finally {
			restoreSettingsTestState(settingsState);
		}
	});

	it("keeps variables when a package is installed, then loads that package without a reset", async () => {
		using workspace = TempDir.createSync("omp-js-install-keeps-");
		const settingsState = beginSettingsTest();
		setAgentDir(workspace.join("agent"));
		try {
			const environment = resolveJsPackageEnvironment(workspace.path());
			managedRoots.push(environment.root);
			const seedPkgDir = workspace.join("vendor", "seed-pkg");
			await Bun.write(
				path.join(seedPkgDir, "package.json"),
				JSON.stringify({
					name: "seed-pkg",
					type: "module",
					main: "./index.js",
				}),
			);
			await Bun.write(path.join(seedPkgDir, "index.js"), "export const seed = 41;\n");

			const pkgDir = workspace.join("vendor", "kept-pkg");
			await Bun.write(
				path.join(pkgDir, "package.json"),
				JSON.stringify({
					name: "kept-pkg",
					type: "module",
					exports: { ".": { import: "./index.js" } },
				}),
			);
			await Bun.write(path.join(pkgDir, "index.js"), "export const answer = 9;\n");

			const options = evalOptions(workspace.path(), "js-install-keeps");
			expect((await executeJs("", { ...options, packages: [`file:${seedPkgDir}`] })).exitCode).toBe(0);
			expect((await executeJs('var kept = (await import("seed-pkg")).seed;', options)).exitCode).toBe(0);
			expect((await executeJs('await import("kept-pkg")', options)).exitCode).toBe(1);

			const added = await executeJs("", { ...options, packages: [`file:${pkgDir}`] });
			expect(added.exitCode).toBe(0);
			expect(added.output).not.toContain("globals cleared");
			expect(added.output).not.toContain("earlier state gone");

			const after = await executeJs('JSON.stringify([kept, (await import("kept-pkg")).answer])', options);
			expect(after.exitCode).toBe(0);
			expect(after.output).not.toContain("globals cleared");
			expect(JSON.parse(after.output.trim())).toEqual([41, 9]);

			const reset = await executeJs("typeof kept", { ...options, reset: true });
			expect(reset.exitCode).toBe(0);
			expect(reset.output.trim()).toBe("undefined");
		} finally {
			restoreSettingsTestState(settingsState);
		}
	});
});
