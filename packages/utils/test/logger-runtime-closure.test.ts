import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { LoggerCacheSnapshot } from "./fixtures/logger-cache-snapshot";

const fixtureDir = path.join(import.meta.dir, "fixtures");
const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

/** Runs a fixture with `<outputPath> [logsDir]` appended to `args` and returns the module-cache snapshot it wrote. */
async function runFixture(fixture: string, args: string[], withLogsDir: boolean): Promise<LoggerCacheSnapshot> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-logger-cache-"));
	roots.push(root);
	const outputPath = path.join(root, "result.json");
	const logsDir = path.join(root, "logs");
	await fs.mkdir(logsDir);
	const proc = Bun.spawn(
		[process.execPath, path.join(fixtureDir, fixture), ...args, outputPath, ...(withLogsDir ? [logsDir] : [])],
		{
			cwd: path.resolve(import.meta.dir, "../../.."),
			env: { ...process.env, TZ: "Etc/GMT+5" },
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(await fs.readFile(outputPath, "utf8")) as LoggerCacheSnapshot;
}

describe("central logger runtime closure", () => {
	test("detector observes the direct rotating-file positive control", async () => {
		const { rotatingFile } = await runFixture("logger-cache-positive-control.ts", [], false);
		expect(rotatingFile.modules, JSON.stringify(rotatingFile)).toBeGreaterThan(0);
		expect(rotatingFile.bytes, JSON.stringify(rotatingFile)).toBeGreaterThan(0);
	}, 30_000);

	test.each(["import", "console", "file"])(
		"%s evaluates zero external logger runtime modules",
		async scenario => {
			const snapshot = await runFixture("logger-cache-probe.ts", [scenario], true);
			expect(
				{ logger: snapshot.externalLogger.modules, rotator: snapshot.externalRotator.modules },
				JSON.stringify(snapshot),
			).toEqual({ logger: 0, rotator: 0 });
		},
		30_000,
	);
});
