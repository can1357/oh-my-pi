import { expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createProductionChildEnv } from "../../../../scripts/test-env";

/** Spawns `cmd` and collects its exit code and output. */
async function spawnCollect(cmd: string[], options: { env?: Record<string, string>; cwd?: string } = {}) {
	const proc = Bun.spawn(cmd, { ...options, stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

it("imports the CLI entry graph without loading dotenv before profile bootstrap", async () => {
	using tempDir = TempDir.createSync("@omp-js-process-import-");
	await Bun.write(path.join(tempDir.path(), ".env"), "OMP_PROCESS_ENTRY_ENV_PROBE=loaded-too-early\n");
	// As production, with the probe's `.env` in its home: a test child reads no home `.env`, so with
	// the test-runtime marker this test would pass whatever the entry graph loads.
	using production = createProductionChildEnv();
	const env = { ...production.env, HOME: tempDir.path(), USERPROFILE: tempDir.path() };
	const fixture = path.resolve(import.meta.dir, "../fixtures/js-process-entry-import.ts");
	expect(await spawnCollect([process.execPath, fixture], { env })).toEqual({ exitCode: 0, stdout: "", stderr: "" });
});

async function pingComputerWorker(
	entry: string,
	id: string,
	argv: string[] = ["__omp_worker_computer"],
): Promise<unknown> {
	const worker = new Worker(entry, { type: "module", argv });
	const response = Promise.withResolvers<unknown>();
	worker.addEventListener("message", event => {
		if (event.data?.type === "pong" && event.data.id === id) response.resolve(event.data);
	});
	worker.addEventListener("error", event => response.reject(event.error ?? new Error(event.message)));
	worker.postMessage({ type: "ping", id });
	try {
		return await response.promise;
	} finally {
		worker.terminate();
	}
}

it("starts ordinary CLI paths without loading the native computer addon", async () => {
	const cliPath = path.resolve(import.meta.dir, "../../src/cli.ts");
	for (const { args, expectedStdout } of [
		{ args: ["--no-addons", cliPath, "--version"] },
		{ args: ["--no-addons", cliPath, "--help"], expectedStdout: "--thinking" },
	]) {
		const { exitCode, stdout, stderr } = await spawnCollect([process.execPath, ...args]);
		expect(exitCode, `${args.at(-1)}: ${stderr}`).toBe(0);
		if (expectedStdout) expect(stdout).toContain(expectedStdout);
	}
}, 30_000);

it("dispatches the computer worker through the CLI host selector in a child process", async () => {
	const fixture = path.resolve(import.meta.dir, "../fixtures/computer-worker-cli-selector.ts");
	const { exitCode, stdout, stderr } = await spawnCollect([process.execPath, "--no-addons", fixture]);
	expect(exitCode, stderr).toBe(0);
	expect(stdout).toBe('{"type":"pong","id":"computer-cli-selector"}\n');
});

it("loads the computer worker module directly outside a declared CLI host", async () => {
	const entry = new URL("../../src/tools/computer/worker-entry.ts", import.meta.url).href;
	const response = await pingComputerWorker(entry, "computer-direct-module", []);
	expect(response).toEqual({ type: "pong", id: "computer-direct-module" });
});

it("dispatches the computer worker from a single npm-style host bundle", async () => {
	using outDir = TempDir.createSync("@omp-computer-worker-bundle-");
	const packageDir = path.resolve(import.meta.dir, "../..");
	const nodeModulesDir = path.resolve(packageDir, "../../node_modules");
	fs.symlinkSync(nodeModulesDir, outDir.join("node_modules"), process.platform === "win32" ? "junction" : "dir");
	const output = await Bun.build({
		entrypoints: [path.join(packageDir, "test/fixtures/computer-worker-bundled-host.ts")],
		outdir: outDir.path(),
		naming: "cli.js",
		target: "bun",
		external: ["@oh-my-pi/pi-natives"],
		define: { "process.env.PI_BUNDLED": JSON.stringify("true") },
		throw: false,
	});
	expect(output.logs).toEqual([]);
	expect(output.outputs.map(file => path.basename(file.path))).toEqual(["cli.js"]);
	const response = await pingComputerWorker(output.outputs[0]!.path, "computer-npm-bundle");
	expect(response).toEqual({ type: "pong", id: "computer-npm-bundle" });
});

it("keeps non-computer selectors isolated in a compiled single-entry worker host", async () => {
	using tempDir = TempDir.createSync("@omp-compiled-worker-selector-");
	const packageDir = path.resolve(import.meta.dir, "../..");
	const outfile = path.join(tempDir.path(), process.platform === "win32" ? "worker-host.exe" : "worker-host");
	const fixture = path.join(packageDir, "test/fixtures/compiled-worker-selector-host.ts");
	const build = await spawnCollect(
		[process.execPath, "build", "--compile", "--target=bun", `--outfile=${outfile}`, fixture],
		{ cwd: packageDir },
	);
	expect(build.exitCode, build.stderr).toBe(0);
	const { exitCode, stdout, stderr } = await spawnCollect([outfile], { cwd: packageDir });
	expect(exitCode, stderr).toBe(0);
	expect(stdout).toBe('{"ok":true,"kind":"pong"}\n');
}, 60_000);
