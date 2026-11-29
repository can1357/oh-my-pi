import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const GUARD_MODULE = JSON.stringify(path.resolve(import.meta.dir, "../src/stderr-guard.ts"));
let root: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "stderr-guard-"));
});
afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

async function fixture(source: string) {
	const file = path.join(root, "probe.ts");
	await Bun.write(file, source);
	return file;
}

// Isolate the test runner's fd 2 from the guard.
async function probe<T>(args: string[], env = {}) {
	const child = Bun.spawn([process.execPath, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		env: { ...process.env, ...env },
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	expect(code, stderr).toBe(0);
	return { report: JSON.parse(stdout) as T, stderr, pid: child.pid };
}

describe("stderr guard", () => {
	it("suppresses fd-2 writes only while active and refuses non-terminal stderr without force", async () => {
		const redirect = path.join(root, "redirect.log");
		const file = await fixture(`
			import { isTerminalStderrSuppressed, restoreTerminalStderr, suppressTerminalStderr } from ${GUARD_MODULE};
			import * as fs from "node:fs";
			const options = { force: true, redirectPath: process.argv[2] };
			fs.writeSync(2, "before\\n");
			const gate = suppressTerminalStderr();
			const forced = suppressTerminalStderr(options);
			const active = isTerminalStderrSuppressed();
			if (forced) fs.writeSync(2, "hidden\\n");
			const repeated = suppressTerminalStderr(options);
			restoreTerminalStderr();
			fs.writeSync(2, "after\\n");
			restoreTerminalStderr();
			fs.writeSync(2, "still-visible\\n");
			process.stdout.write(JSON.stringify({ gate, forced, active, repeated, restored: !isTerminalStderrSuppressed() }));
		`);
		const { report, stderr } = await probe<{ forced: boolean }>([file, redirect]);
		expect(report).toMatchObject({ gate: false, restored: true });
		expect(stderr).toBe("before\nafter\nstill-visible\n");

		if (report.forced) {
			expect(report).toMatchObject({ active: true, repeated: true });
			expect(await Bun.file(redirect).text()).toBe("hidden\n");
		} else expect(await Bun.file(redirect).exists()).toBe(false);
	});

	it.skipIf(process.platform === "win32")("suppresses same-terminal fd-2 writes by default", async () => {
		const redirect = path.join(root, "redirect.log");
		const file = await fixture(`
			import { restoreTerminalStderr, suppressTerminalStderr } from ${GUARD_MODULE};
			import * as fs from "node:fs";
			const redirected = suppressTerminalStderr({ redirectPath: process.argv[2] });
			process.stdout.write(JSON.stringify([process.stdout.isTTY, process.stderr.isTTY, redirected]) + "\\n");
			fs.writeSync(2, "redirected\\n");
			restoreTerminalStderr();
			fs.writeSync(2, "restored\\n");
		`);

		const chunks: Buffer[] = [];
		const terminalExited = Promise.withResolvers<void>();
		const proc = Bun.spawn([process.execPath, file, redirect], {
			terminal: {
				data(_terminal, data) {
					chunks.push(Buffer.from(data));
				},
				exit() {
					terminalExited.resolve();
				},
			},
			timeout: 10_000,
		});
		const exitCode = await proc.exited;
		await terminalExited.promise;
		proc.terminal?.close();

		expect(exitCode).toBe(0);
		const output = Buffer.concat(chunks).toString("utf8").replaceAll("\r\n", "\n");
		expect(output).toBe("[true,true,true]\nrestored\n");
		expect(await Bun.file(redirect).text()).toBe("redirected\n");
	});

	it("follows the rotating sink across a local-day boundary (#13003)", async () => {
		const logs = path.join(root, "logs");
		fs.mkdirSync(logs);
		const fixtureDir = path.join(import.meta.dir, "fixtures");
		const { report, stderr, pid } = await probe<{
			forced: boolean;
			logPathBasename: string;
			startupFile: string;
			currentFile?: string;
			startupBody: string;
			currentBody: string;
		}>(
			[
				"--preload",
				path.join(fixtureDir, "logger-fixed-date-preload.ts"),
				path.join(fixtureDir, "stderr-guard-rotation-probe.ts"),
				logs,
				"2026-09-23T17:00:00Z",
				"2026-09-24T17:00:00Z",
			],
			{
				BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
				OMP_LOGGER_TEST_NOW: "2026-09-22T17:00:00Z",
				TZ: "Asia/Singapore",
			},
		);
		expect(report).toMatchObject({
			startupFile: `omp.2026-09-23.${pid}.log`,
			logPathBasename: `omp.2026-09-23.${pid}.log`,
			currentFile: `omp.2026-09-24.${pid}.log`,
		});

		if (report.forced) {
			expect(report.startupBody).toContain("startup-day-marker");
			expect(report.startupBody).not.toContain("next-day-marker");
			expect(report.currentBody).toContain("next-day-marker");
			// Written after restore and one more rotation: the guard must have
			// released fd 2 back to the terminal and left it there.
			expect(stderr).toBe("restored\n");
		} else {
			// libc fd ops unavailable: the guard stays inert, every marker
			// reaches the real stderr and no log file absorbs them.
			expect(stderr).toBe("startup-day-marker\nnext-day-marker\nrestored\n");
			expect(report.startupBody).not.toContain("marker");
			expect(report.currentBody).not.toContain("marker");
		}
	});
});
