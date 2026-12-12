import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { LocalModuleLoader } from "../../src/eval/js/shared/local-module-loader";

const tempDirs: TempDir[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		tempDirs.pop()?.removeSync();
	}
});

describe("LocalModuleLoader stale-cache diagnostic", () => {
	it("does not suggest reset: true when an installed package has a broken export target", async () => {
		const tmp = TempDir.createSync("local-module-loader-broken-export");
		tempDirs.push(tmp);
		const root = tmp.path();
		fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ private: true, type: "module" }));
		const pkgDir = path.join(root, "node_modules", "broken-export-pkg");
		fs.mkdirSync(pkgDir, { recursive: true });
		fs.writeFileSync(
			path.join(pkgDir, "package.json"),
			JSON.stringify({
				name: "broken-export-pkg",
				version: "1.0.0",
				type: "module",
				exports: { ".": "./dist/missing.js" },
			}),
		);

		const loader = new LocalModuleLoader("test-broken-export");
		let thrown: unknown;
		try {
			await loader.resolveForRun(root, "broken-export-pkg");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeDefined();
		const message = thrown instanceof Error ? thrown.message : String(thrown);
		expect(message).toContain("Cannot find package");
		expect(message).not.toContain("reset: true");
	});

	it("suggests reset: true when a package is installed after Bun cached node_modules", async () => {
		const tmp = TempDir.createSync("local-module-loader-stale-cache");
		tempDirs.push(tmp);
		const root = tmp.path();
		fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ private: true, type: "module" }));
		const initialDir = path.join(root, "node_modules", "initial-pkg");
		fs.mkdirSync(initialDir, { recursive: true });
		fs.writeFileSync(
			path.join(initialDir, "package.json"),
			JSON.stringify({ name: "initial-pkg", version: "1.0.0", main: "index.js" }),
		);
		fs.writeFileSync(path.join(initialDir, "index.js"), "export const ok = true;\n");

		const loader = new LocalModuleLoader("test-stale-cache");
		// Prime Bun's per-process resolver cache with a lookup before the package is installed.
		expect((await loader.resolveForRun(root, "initial-pkg")).mode).toBe("external");
		let beforeInstall: unknown;
		try {
			await loader.resolveForRun(root, "late-installed-pkg");
		} catch (error) {
			beforeInstall = error;
		}
		expect(beforeInstall).toBeDefined();

		// Install the package on disk in the same process after Bun cached the miss.
		const lateDir = path.join(root, "node_modules", "late-installed-pkg");
		fs.mkdirSync(lateDir, { recursive: true });
		fs.writeFileSync(
			path.join(lateDir, "package.json"),
			JSON.stringify({ name: "late-installed-pkg", version: "1.0.0", main: "index.js" }),
		);
		fs.writeFileSync(path.join(lateDir, "index.js"), "export const late = true;\n");

		let thrown: unknown;
		try {
			await loader.resolveForRun(root, "late-installed-pkg");
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		const message = thrown instanceof Error ? thrown.message : String(thrown);
		expect(message).toContain("reset: true");
		expect(message).toContain("late-installed-pkg");
	});
});
