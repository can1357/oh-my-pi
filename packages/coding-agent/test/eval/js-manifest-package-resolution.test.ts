import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { JsRuntime, type RuntimeHooks } from "../../src/eval/js/shared/runtime";

function hooks(): RuntimeHooks {
	return { onText: () => {}, onDisplay: () => {}, callTool: async () => undefined };
}

function writeJson(file: string, value: unknown): Promise<number> {
	return Bun.write(file, JSON.stringify(value));
}

describe("JS eval late-install and workspace package resolution", () => {
	test("keeps a workspace package's CommonJS entry on Bun's loader", async () => {
		using root = TempDir.createSync("omp-js-workspace-cjs-");
		await writeJson(path.join(root.path(), "package.json"), {
			name: "workspace-root",
			private: true,
			workspaces: ["packages/*"],
		});
		const packageDir = path.join(root.path(), "packages", "legacy-pkg");
		await writeJson(path.join(packageDir, "package.json"), { name: "legacy-pkg", main: "index.js" });
		await Bun.write(path.join(packageDir, "index.js"), "module.exports = { answer: 7 };\n");
		// `bun install` links a workspace package into node_modules; Bun then finds it
		// and returns the real workspace path, which the eval loader must leave on Bun's
		// loader because the entry is CommonJS.
		await fs.promises.mkdir(path.join(root.path(), "node_modules"), { recursive: true });
		await fs.promises.symlink(packageDir, path.join(root.path(), "node_modules", "legacy-pkg"), "junction");
		await Bun.write(
			path.join(root.path(), "entry.ts"),
			'import legacy from "legacy-pkg";\nexport const answer = legacy.answer;\n',
		);

		const runtime = new JsRuntime({ initialCwd: root.path(), sessionId: `workspace-cjs:${crypto.randomUUID()}` });
		try {
			const imported = await runtime.run('(await import("legacy-pkg")).default.answer', undefined, hooks());
			expect(imported).toBe(7);
			// A local TypeScript file reaches the same package through the vm linker.
			const viaModule = await runtime.run('(await import("./entry.ts")).answer', undefined, hooks());
			expect(viaModule).toBe(7);
		} finally {
			runtime.dispose();
		}
	});

	test("finds a package installed after a failed import without restarting the runtime", async () => {
		using project = TempDir.createSync("omp-js-late-package-");
		const initialDir = path.join(project.path(), "node_modules", "initial-pkg");
		await writeJson(path.join(initialDir, "package.json"), {
			name: "initial-pkg",
			type: "module",
			main: "./index.js",
		});
		await Bun.write(path.join(initialDir, "index.js"), "export const seed = 40;\n");

		const runtime = new JsRuntime({ initialCwd: project.path(), sessionId: `late-package:${crypto.randomUUID()}` });
		try {
			// Populates Bun's per-process node_modules directory cache and stores live session state.
			const seed = await runtime.run('const saved = (await import("initial-pkg")).seed;\nsaved', undefined, hooks());
			expect(seed).toBe(40);

			await expect(runtime.run('await import("late-pkg")', undefined, hooks())).rejects.toThrow(
				"Cannot find package",
			);

			const packageDir = path.join(project.path(), "node_modules", "late-pkg");
			await writeJson(path.join(packageDir, "package.json"), {
				name: "late-pkg",
				type: "module",
				exports: { ".": { import: "./index.ts" } },
			});
			await Bun.write(path.join(packageDir, "index.ts"), "export const answer = 3;\n");

			const imported = await runtime.run('saved + (await import("late-pkg")).answer', undefined, hooks());
			expect(imported).toBe(43);
		} finally {
			runtime.dispose();
		}
	});

	test("loads a workspace TypeScript package and its transitive bare imports through the eval loader", async () => {
		using root = TempDir.createSync("omp-js-manifest-workspace-");
		using managed = TempDir.createSync("omp-js-manifest-workspace-managed-");
		await writeJson(path.join(root.path(), "package.json"), {
			name: "workspace-root",
			private: true,
			workspaces: ["packages/*"],
		});
		const workspaceDir = path.join(root.path(), "packages", "workspace-dep");
		await writeJson(path.join(workspaceDir, "package.json"), {
			name: "workspace-dep",
			type: "module",
			exports: { ".": { import: "./src/index.ts" } },
		});
		await Bun.write(
			path.join(workspaceDir, "src", "index.ts"),
			'import { base } from "unlinked-sibling";\nimport { bonus } from "managed-dep";\nexport const value = base + bonus;\n',
		);
		await fs.promises.mkdir(path.join(root.path(), "node_modules"), { recursive: true });
		await fs.promises.symlink(workspaceDir, path.join(root.path(), "node_modules", "workspace-dep"), "junction");

		const siblingDir = path.join(root.path(), "packages", "unlinked-sibling");
		await writeJson(path.join(siblingDir, "package.json"), {
			name: "unlinked-sibling",
			type: "module",
			exports: { ".": { import: "./src/index.ts" }, "./data": "./data.json" },
		});
		await Bun.write(path.join(siblingDir, "src", "index.ts"), "export const base = 40;\n");
		await writeJson(path.join(siblingDir, "data.json"), { answer: 4 });

		const managedDir = path.join(managed.path(), "node_modules", "managed-dep");
		await writeJson(path.join(managedDir, "package.json"), {
			name: "managed-dep",
			type: "module",
			exports: { ".": { import: "./index.js" } },
		});
		await Bun.write(path.join(managedDir, "index.js"), "export const bonus = 2;\n");

		const runtime = new JsRuntime({
			initialCwd: root.path(),
			sessionId: `manifest-workspace:${crypto.randomUUID()}`,
			packageRoot: managed.path(),
		});
		try {
			const imported = await runtime.run('(await import("workspace-dep")).value', undefined, hooks());
			expect(imported).toBe(42);
			// An export that is not a source file loads from the manifest too.
			const data = await runtime.run('(await import("unlinked-sibling/data")).default.answer', undefined, hooks());
			expect(data).toBe(4);
		} finally {
			runtime.dispose();
		}
	});

	test("keeps a CommonJS file's default export when an ES module imports it by path", async () => {
		using root = TempDir.createSync("omp-js-cjs-by-path-");
		await writeJson(path.join(root.path(), "package.json"), {
			name: "workspace-root",
			private: true,
			workspaces: ["packages/*"],
		});
		const packageDir = path.join(root.path(), "packages", "mixed-pkg");
		await writeJson(path.join(packageDir, "package.json"), { name: "mixed-pkg", main: "index.mjs" });
		await Bun.write(path.join(packageDir, "lib.js"), "module.exports = { answer: 7 };\n");
		await Bun.write(
			path.join(packageDir, "index.mjs"),
			'import lib from "./lib.js";\nexport const answer = lib.answer;\n',
		);
		await fs.promises.mkdir(path.join(root.path(), "node_modules"), { recursive: true });
		await fs.promises.symlink(packageDir, path.join(root.path(), "node_modules", "mixed-pkg"), "junction");

		const runtime = new JsRuntime({ initialCwd: root.path(), sessionId: `cjs-by-path:${crypto.randomUUID()}` });
		try {
			const imported = await runtime.run('(await import("mixed-pkg")).answer', undefined, hooks());
			expect(imported).toBe(7);
		} finally {
			runtime.dispose();
		}
	});

	test("keeps a CommonJS default export when the file only calls import() inside a function", async () => {
		using root = TempDir.createSync("omp-js-cjs-dynamic-import-");
		await writeJson(path.join(root.path(), "package.json"), {
			name: "workspace-root",
			private: true,
			workspaces: ["packages/*"],
		});
		const packageDir = path.join(root.path(), "packages", "dynamic-cjs");
		await writeJson(path.join(packageDir, "package.json"), { name: "dynamic-cjs", main: "index.mjs" });
		await Bun.write(path.join(packageDir, "lib.js"), 'module.exports = () => import("node:fs");\n');
		await Bun.write(
			path.join(packageDir, "index.mjs"),
			'import load from "./lib.js";\nexport const kind = typeof load;\n',
		);
		const entryPackageDir = path.join(root.path(), "packages", "dynamic-cjs-entry");
		await writeJson(path.join(entryPackageDir, "package.json"), { name: "dynamic-cjs-entry", main: "index.js" });
		await Bun.write(path.join(entryPackageDir, "index.js"), 'module.exports = () => import("node:fs");\n');
		await fs.promises.mkdir(path.join(root.path(), "node_modules"), { recursive: true });
		await fs.promises.symlink(packageDir, path.join(root.path(), "node_modules", "dynamic-cjs"), "junction");
		await fs.promises.symlink(
			entryPackageDir,
			path.join(root.path(), "node_modules", "dynamic-cjs-entry"),
			"junction",
		);

		const runtime = new JsRuntime({
			initialCwd: root.path(),
			sessionId: `cjs-dynamic:${crypto.randomUUID()}`,
		});
		try {
			const byPath = await runtime.run('(await import("dynamic-cjs")).kind', undefined, hooks());
			expect(byPath).toBe("function");
			const byName = await runtime.run('typeof (await import("dynamic-cjs-entry")).default', undefined, hooks());
			expect(byName).toBe("function");
		} finally {
			runtime.dispose();
		}
	});

	test("keeps an unmarked local JavaScript file on the eval loader so it can import a managed package", async () => {
		using project = TempDir.createSync("omp-js-local-entry-");
		using managed = TempDir.createSync("omp-js-local-managed-");
		await writeJson(path.join(project.path(), "package.json"), { name: "local-project" });
		const managedPkg = path.join(managed.path(), "node_modules", "managed-only");
		await writeJson(path.join(managedPkg, "package.json"), {
			name: "managed-only",
			type: "module",
			exports: { ".": { import: "./index.js" } },
		});
		await Bun.write(path.join(managedPkg, "index.js"), "export const value = 5;\n");
		await Bun.write(path.join(project.path(), "entry.js"), 'export { value } from "managed-only";\n');

		const runtime = new JsRuntime({
			initialCwd: project.path(),
			sessionId: `local-entry:${crypto.randomUUID()}`,
			packageRoot: managed.path(),
		});
		try {
			const imported = await runtime.run('(await import("./entry.js")).value', undefined, hooks());
			expect(imported).toBe(5);
		} finally {
			runtime.dispose();
		}
	});

	test("loads a workspace ES module that declares its own require", async () => {
		using root = TempDir.createSync("omp-js-own-require-");
		await writeJson(path.join(root.path(), "package.json"), {
			name: "workspace-root",
			private: true,
			workspaces: ["packages/*"],
		});
		const packageDir = path.join(root.path(), "packages", "own-require");
		await writeJson(path.join(packageDir, "package.json"), { name: "own-require", main: "index.mjs" });
		await Bun.write(
			path.join(packageDir, "index.mjs"),
			'#!/usr/bin/env bun\nimport { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nexport const separator = require("node:path").posix.sep;\n',
		);
		await fs.promises.mkdir(path.join(root.path(), "node_modules"), { recursive: true });
		await fs.promises.symlink(packageDir, path.join(root.path(), "node_modules", "own-require"), "junction");

		const runtime = new JsRuntime({ initialCwd: root.path(), sessionId: `own-require:${crypto.randomUUID()}` });
		try {
			const byName = await runtime.run('(await import("own-require")).separator', undefined, hooks());
			expect(byName).toBe("/");
			// By path the eval loader runs the file itself.
			const byPath = await runtime.run(
				'(await import("./packages/own-require/index.mjs")).separator',
				undefined,
				hooks(),
			);
			expect(byPath).toBe("/");
		} finally {
			runtime.dispose();
		}
	});

	test("resolves a managed package from a local file that only uses import()", async () => {
		using project = TempDir.createSync("omp-js-dynamic-only-");
		using managed = TempDir.createSync("omp-js-dynamic-only-managed-");
		await writeJson(path.join(project.path(), "package.json"), { name: "local-project" });
		const managedPkg = path.join(managed.path(), "node_modules", "managed-only");
		await writeJson(path.join(managedPkg, "package.json"), {
			name: "managed-only",
			type: "module",
			exports: { ".": { import: "./index.js" } },
		});
		await Bun.write(path.join(managedPkg, "index.js"), "export const value = 8;\n");
		await Bun.write(
			path.join(project.path(), "setup.js"),
			'globalThis.dynamicOnlyValue = (await import("managed-only")).value;\n',
		);

		const runtime = new JsRuntime({
			initialCwd: project.path(),
			sessionId: `dynamic-only:${crypto.randomUUID()}`,
			packageRoot: managed.path(),
		});
		try {
			const value = await runtime.run(
				'await import("./setup.js");\nconst value = globalThis.dynamicOnlyValue;\ndelete globalThis.dynamicOnlyValue;\nvalue',
				undefined,
				hooks(),
			);
			expect(value).toBe(8);
		} finally {
			runtime.dispose();
		}
	});

	test("loads an unmarked workspace JavaScript module that imports a managed package", async () => {
		using root = TempDir.createSync("omp-js-ws-esm-");
		using managed = TempDir.createSync("omp-js-ws-managed-");
		await writeJson(path.join(root.path(), "package.json"), {
			name: "workspace-root",
			private: true,
			workspaces: ["packages/*"],
		});
		const packageDir = path.join(root.path(), "packages", "ws-esm");
		await writeJson(path.join(packageDir, "package.json"), { name: "ws-esm", main: "index.js" });
		await Bun.write(path.join(packageDir, "index.js"), 'export { value } from "managed-only";\n');
		await fs.promises.mkdir(path.join(root.path(), "node_modules"), { recursive: true });
		await fs.promises.symlink(packageDir, path.join(root.path(), "node_modules", "ws-esm"), "junction");
		const managedPkg = path.join(managed.path(), "node_modules", "managed-only");
		await writeJson(path.join(managedPkg, "package.json"), {
			name: "managed-only",
			type: "module",
			exports: { ".": { import: "./index.js" } },
		});
		await Bun.write(path.join(managedPkg, "index.js"), "export const value = 6;\n");

		const runtime = new JsRuntime({
			initialCwd: root.path(),
			sessionId: `ws-esm:${crypto.randomUUID()}`,
			packageRoot: managed.path(),
		});
		try {
			const imported = await runtime.run('(await import("ws-esm")).value', undefined, hooks());
			expect(imported).toBe(6);
		} finally {
			runtime.dispose();
		}
	});
});
