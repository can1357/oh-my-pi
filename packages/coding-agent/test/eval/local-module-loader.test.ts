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

describe("standalone JS eval worker bundle", () => {
	it("boots from an isolated directory under --no-addons without loading pi_natives", async () => {
		const tmp = TempDir.createSync("standalone-js-eval-worker-smoke");
		tempDirs.push(tmp);
		const repoRoot = path.resolve(import.meta.dir, "../../../..");
		const entry = path.resolve(import.meta.dir, "../../src/eval/js/standalone-process-entry.ts");
		const built = await Bun.build({
			entrypoints: [entry],
			root: repoRoot,
			target: "bun",
			format: "esm",
			minify: true,
			throw: false,
		});
		expect(built.success, built.logs.map(log => log.message).join("\n")).toBe(true);
		const workerPath = path.join(tmp.path(), "worker.mjs");
		await Bun.write(workerPath, await built.outputs[0].arrayBuffer());

		const ready = Promise.withResolvers<Record<string, unknown>>();
		const stderrChunks: string[] = [];
		const proc = Bun.spawn({
			cmd: [process.execPath, "--no-addons", workerPath],
			cwd: tmp.path(),
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
			serialization: "advanced",
			env: { ...process.env, BUN_BE_BUN: "1" },
			ipc(message) {
				if (message && typeof message === "object") {
					ready.resolve(message as Record<string, unknown>);
				}
			},
		});
		const drainStderr = (async () => {
			if (!proc.stderr || typeof proc.stderr === "number") return;
			const reader = proc.stderr.getReader();
			const decoder = new TextDecoder();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				stderrChunks.push(decoder.decode(value, { stream: true }));
			}
		})();

		try {
			proc.send({ type: "init", snapshot: { cwd: tmp.path(), sessionId: "smoke-standalone" } });
			const outcome = await Promise.race([
				ready.promise,
				proc.exited.then(code => ({ type: "exited", code })),
				Bun.sleep(10_000).then(() => ({ type: "timeout" })),
			]);
			expect(outcome, `stderr: ${stderrChunks.join("")}`).toMatchObject({ type: "ready" });
		} finally {
			proc.kill();
			await proc.exited;
			await drainStderr;
		}
	});
});
