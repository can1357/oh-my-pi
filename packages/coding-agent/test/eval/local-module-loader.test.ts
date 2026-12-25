import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { embeddedJsEvalWorkerFiles } from "../../scripts/embed-js-eval-worker";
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

	it("suggests reset: true when a package exists on disk but Bun's resolver cannot see its manifest", async () => {
		const tmp = TempDir.createSync("local-module-loader-stale-cache");
		tempDirs.push(tmp);
		const root = tmp.path();
		fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ private: true, type: "module" }));
		const lateDir = path.join(root, "node_modules", "late-installed-pkg");
		fs.mkdirSync(lateDir, { recursive: true });
		fs.writeFileSync(
			path.join(lateDir, "package.json"),
			JSON.stringify({ name: "late-installed-pkg", version: "1.0.0", main: "index.js" }),
		);
		fs.writeFileSync(path.join(lateDir, "index.js"), "export const late = true;\n");

		const loader = new LocalModuleLoader("test-stale-cache");
		// Simulate a stale per-process node_modules listing where both the bare specifier
		// and `<pkg>/package.json` miss even though the package exists on disk.
		const resolveSpy = spyOn(Bun, "resolveSync").mockImplementation((specifier, from) => {
			throw new Error(`Cannot find package '${specifier}' imported from '${from}'`);
		});
		let thrown: unknown;
		try {
			await loader.resolveForRun(root, "late-installed-pkg");
		} catch (error) {
			thrown = error;
		} finally {
			resolveSpy.mockRestore();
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

	it("resolves subdirectory bare imports inside a compiled standalone binary on this platform", async () => {
		const tmp = TempDir.createSync("compiled-js-eval-bare-imports");
		tempDirs.push(tmp);
		const repoRoot = path.resolve(import.meta.dir, "../../../..");
		const embeddedModule = path.resolve(import.meta.dir, "../../src/eval/js/embedded-standalone-worker.ts");

		// Project fixture mirroring packages like handlebars (`main: "lib/index.js"`),
		// conditional `exports` targets in subdirectories, transitive imports, and a broken export.
		const projectDir = path.join(tmp.path(), "project");
		fs.mkdirSync(projectDir, { recursive: true });
		fs.writeFileSync(path.join(projectDir, "package.json"), JSON.stringify({ private: true, type: "module" }));

		const subMainDir = path.join(projectDir, "node_modules", "sub-main-pkg");
		fs.mkdirSync(path.join(subMainDir, "lib"), { recursive: true });
		fs.writeFileSync(
			path.join(subMainDir, "package.json"),
			JSON.stringify({ name: "sub-main-pkg", version: "4.7.9", main: "lib/index.js" }),
		);
		fs.writeFileSync(path.join(subMainDir, "lib", "index.js"), 'export default { VERSION: "4.7.9" };\n');

		const subExportsDir = path.join(projectDir, "node_modules", "sub-exports-pkg");
		fs.mkdirSync(path.join(subExportsDir, "dist"), { recursive: true });
		fs.writeFileSync(
			path.join(subExportsDir, "package.json"),
			JSON.stringify({
				name: "sub-exports-pkg",
				version: "1.0.0",
				type: "module",
				exports: { ".": { import: "./dist/index.js" } },
			}),
		);
		fs.writeFileSync(path.join(subExportsDir, "dist", "index.js"), 'export const tag = "exports-ok";\n');

		const transitiveDir = path.join(projectDir, "node_modules", "transitive-pkg");
		fs.mkdirSync(transitiveDir, { recursive: true });
		fs.writeFileSync(
			path.join(transitiveDir, "package.json"),
			JSON.stringify({ name: "transitive-pkg", version: "1.0.0", type: "module", main: "index.js" }),
		);
		fs.writeFileSync(
			path.join(transitiveDir, "index.js"),
			'import sub from "sub-main-pkg";\nexport const summary = "transitive:" + sub.VERSION;\n',
		);

		const brokenDir = path.join(projectDir, "node_modules", "broken-export-pkg");
		fs.mkdirSync(brokenDir, { recursive: true });
		fs.writeFileSync(
			path.join(brokenDir, "package.json"),
			JSON.stringify({
				name: "broken-export-pkg",
				version: "1.0.0",
				type: "module",
				exports: { ".": "./dist/missing.js" },
			}),
		);

		const harnessPath = path.join(tmp.path(), "harness.ts");
		await Bun.write(
			harnessPath,
			[
				'import * as fs from "node:fs";',
				'import * as path from "node:path";',
				`import { embeddedJsEvalWorkerHash, embeddedJsEvalWorkerZstPath } from ${JSON.stringify(embeddedModule)};`,
				"",
				"if (!embeddedJsEvalWorkerZstPath || !embeddedJsEvalWorkerHash) {",
				'	throw new Error("Expected embedded standalone JS eval worker inside compiled binary");',
				"}",
				"const projectDir = process.argv[2];",
				"const cacheDir = process.argv[3];",
				"fs.mkdirSync(cacheDir, { recursive: true });",
				'const workerPath = path.join(cacheDir, "worker-" + embeddedJsEvalWorkerHash + ".mjs");',
				"fs.writeFileSync(workerPath, Bun.zstdDecompressSync(fs.readFileSync(embeddedJsEvalWorkerZstPath)));",
				"",
				"const messages: Record<string, unknown>[] = [];",
				"const waiters: Array<(msg: Record<string, unknown>) => void> = [];",
				"const nextMessage = (): Promise<Record<string, unknown>> => {",
				"	const queued = messages.shift();",
				"	if (queued) return Promise.resolve(queued);",
				"	const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();",
				"	waiters.push(resolve);",
				"	return promise;",
				"};",
				"const proc = Bun.spawn({",
				"	cmd: [process.execPath, workerPath],",
				"	cwd: projectDir,",
				'	stdin: "ignore",',
				'	stdout: "ignore",',
				'	stderr: "pipe",',
				'	serialization: "advanced",',
				'	env: { ...process.env, BUN_BE_BUN: "1" },',
				"	ipc(message) {",
				'		if (!message || typeof message !== "object") return;',
				"		const record = message as Record<string, unknown>;",
				"		const waiter = waiters.shift();",
				"		if (waiter) waiter(record);",
				"		else messages.push(record);",
				"	},",
				"});",
				"const runCell = async (runId: string, code: string) => {",
				'	proc.send({ type: "run", runId, code, filename: runId + ".ts", snapshot: { cwd: projectDir, sessionId: "compiled-test" } });',
				'	let text = "";',
				"	for (;;) {",
				"		const msg = await nextMessage();",
				'		if (msg.type === "text" && msg.runId === runId && typeof msg.chunk === "string") {',
				"			text += msg.chunk;",
				"			continue;",
				"		}",
				'		if (msg.type === "result" && msg.runId === runId) {',
				"			return { msg, text };",
				"		}",
				"	}",
				"};",
				"try {",
				'	proc.send({ type: "init", snapshot: { cwd: projectDir, sessionId: "compiled-test" } });',
				"	const initMsg = await nextMessage();",
				'	if (initMsg.type !== "ready") throw new Error("Unexpected init message: " + JSON.stringify(initMsg));',
				"	const okRun = await runCell(",
				'		"ok-cell",',
				'		\'import subMain from "sub-main-pkg"; import { tag } from "sub-exports-pkg"; import { summary } from "transitive-pkg"; console.log(JSON.stringify({ version: subMain.VERSION, tag, summary, bunBeBun: process.env.BUN_BE_BUN ?? null }));\',',
				"	);",
				'	if (!okRun.msg.ok) throw new Error("Expected ok-cell to succeed: " + JSON.stringify(okRun.msg));',
				'	const brokenRun = await runCell("broken-cell", \'import "broken-export-pkg";\');',
				'	if (brokenRun.msg.ok) throw new Error("Expected broken-cell to fail");',
				"	console.log(JSON.stringify({ ok: JSON.parse(okRun.text.trim()), brokenError: brokenRun.msg.error }));",
				"} finally {",
				"	proc.kill();",
				"	await proc.exited;",
				"}",
			].join("\n"),
		);

		const executable = process.platform === "win32" ? "eval-harness.exe" : "eval-harness";
		const outfile = path.join(tmp.path(), "dist", executable);
		const compiled = await Bun.build({
			entrypoints: [harnessPath],
			root: repoRoot,
			target: "bun",
			format: "esm",
			bytecode: true,
			splitting: true,
			define: {
				"process.env.PI_COMPILED": JSON.stringify("true"),
			},
			files: await embeddedJsEvalWorkerFiles(repoRoot),
			compile: {
				outfile,
				autoloadBunfig: false,
				autoloadDotenv: false,
				autoloadTsconfig: false,
				autoloadPackageJson: false,
			},
			throw: false,
		});
		expect(compiled.success, compiled.logs.map(log => log.message).join("\n")).toBe(true);

		const isolatedCache = path.join(tmp.path(), "cache");
		const child = Bun.spawn({
			cmd: [outfile, projectDir, isolatedCache],
			cwd: projectDir,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		expect(exitCode, `stderr: ${stderr}\nstdout: ${stdout}`).toBe(0);
		const parsed = JSON.parse(stdout.trim()) as {
			ok: { version: string; tag: string; summary: string; bunBeBun: string | null };
			brokenError: { message?: string };
		};
		expect(parsed.ok).toEqual({
			version: "4.7.9",
			tag: "exports-ok",
			summary: "transitive:4.7.9",
			bunBeBun: null,
		});
		expect(parsed.brokenError.message).toContain("Cannot find package");
		expect(parsed.brokenError.message).not.toContain("reset: true");
	}, 30_000);
});
