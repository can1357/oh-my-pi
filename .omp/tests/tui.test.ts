import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as zod from "@oh-my-pi/omptype/zod";
import { TempDir } from "@oh-my-pi/pi-utils";
import createTool, { type TuiParams } from "../tools/tui";

const tool = createTool({ cwd: path.resolve(import.meta.dir, "../.."), zod });

async function execute(params: TuiParams): Promise<string> {
	const result = await tool.execute("regression", params);
	return result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
}

// The child and ConPTY advance on an external event loop that fake timers cannot
// drive. Poll the rendered condition rather than guessing a startup delay.
async function waitForScreen(name: string, expected: string): Promise<string> {
	const deadline = Date.now() + 5_000;
	let screen = "";
	do {
		screen = await execute({ op: "screen", name });
		if (screen.includes(expected)) return screen;
		await Bun.sleep(50);
	} while (Date.now() < deadline);
	throw new Error(`Missing ${expected} in screen:\n${screen}`);
}

async function sessionDirs(name: string): Promise<string[]> {
	return (await fs.readdir(os.tmpdir())).filter(entry => entry.startsWith(`omp-tui-${name}-`));
}

const nativesModuleUrl = pathToFileURL(path.resolve(import.meta.dir, "../../packages/natives/native/index.js")).href;

// The marker is written by a real child process, outside the reach of fake timers.
async function waitForFile(file: string): Promise<void> {
	const deadline = Date.now() + 8_000;
	while (!(await Bun.file(file).exists())) {
		if (Date.now() >= deadline) throw new Error(`Missing marker ${file}`);
		await Bun.sleep(10);
	}
}

/**
 * A debug host on the production IPC server, which prepares the socket directory
 * when a long TMPDIR relocates it. `onRequest` runs on the first request line,
 * with `connection` in scope, before `marker` is written.
 */
function debugHostFixture(marker: string, onRequest: string): string {
	return `
import { writeFileSync } from "node:fs";
import { IpcServer } from ${JSON.stringify(nativesModuleUrl)};
await IpcServer.listen(process.env.OMP_TUI_DEBUG, { framing: "lines" }, connection => {
  connection.start(() => {
    ${onRequest}
    writeFileSync(${JSON.stringify(marker)}, "");
  }, () => {});
});
`;
}

afterEach(() => {
	tool.onSession({ reason: "shutdown" });
});

describe("TUI debug tool PTY launcher", () => {
	it("gives file targets a real terminal, preserves argv, and resizes before delivering input", async () => {
		using dir = TempDir.createSync("@omp-tui-tool-fixture-");
		const file = dir.join("terminal.ts");
		await Bun.write(
			file,
			`
process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write("TTY=" + [process.stdin.isTTY, process.stdout.isTTY, process.stderr.isTTY].join(",") + "\\r\\n");
process.stdout.write("ARGS=" + JSON.stringify(process.argv.slice(2)) + "\\r\\n");
process.stdout.on("resize", () => process.stdout.write("\\r\\nRESIZED=" + process.stdout.columns + "x" + process.stdout.rows + "\\r\\n"));
process.stdin.on("data", chunk => {
  if (chunk.toString() === "p") process.stdout.write("\\x1b[4;7H\\x1b[6n");
  if (chunk.toString().includes("\\x1b[")) process.stdout.write("\\r\\nREPLY=" + JSON.stringify(chunk.toString()) + "\\r\\n");
  if (chunk.toString().includes("x")) process.stdout.write("\\r\\nSIZE=" + process.stdout.columns + "x" + process.stdout.rows + "\\r\\n");
});
`,
		);
		const name = `terminal-${crypto.randomUUID()}`;
		const args = ['space and "quote"', "中文", "trailing\\"];
		await execute({ op: "start", name, file, args, cols: 100, rows: 30, timeout: 0.2 });
		const screen = await waitForScreen(name, `ARGS=${JSON.stringify(args)}`);
		expect(screen).toContain("TTY=true,true,true");
		await execute({ op: "send", name, text: "p", quiet: true });
		await waitForScreen(name, 'REPLY="\\u001b[4;7R"');
		await execute({ op: "resize", name, cols: 48, rows: 18, quiet: true });
		await waitForScreen(name, "RESIZED=48x18");
		await execute({ op: "send", name, text: "x", quiet: true });
		expect(await waitForScreen(name, "SIZE=48x18")).toContain("screen 48x18");
		expect(await execute({ op: "stop", name })).toContain("exit -9");
		expect(await sessionDirs(name)).toEqual([]);
	}, 15_000);

	it("rejects non-UTF-8 input on Windows without writing a prefix and preserves valid input bytes", async () => {
		using dir = TempDir.createSync("@omp-tui-input-fixture-");
		const file = dir.join("input.ts");
		await Bun.write(
			file,
			`
process.stdin.setRawMode(true);
process.stdin.resume();
let input = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  input = Buffer.concat([input, chunk]);
  if (input.includes(13)) process.stdout.write("\\r\\nINPUT=" + input.toString("hex") + "\\r\\n");
});
process.stdout.write("READY\\r\\n");
`,
		);
		const name = `input-${crypto.randomUUID()}`;
		await execute({ op: "start", name, file, timeout: 0.2 });
		await waitForScreen(name, "READY");
		for (const text of ["prefix\\x9b", "\\xc3"]) {
			const sent = execute({ op: "send", name, text, quiet: true });
			if (process.platform === "win32") {
				await expect(sent).rejects.toThrow(/Windows.*UTF-8/);
			} else {
				await sent;
			}
		}
		await execute({
			op: "send",
			name,
			text: "\\xef\\xbb\\xbf中文\\r",
			quiet: true,
		});
		const expected = process.platform === "win32" ? "efbbbfe4b8ade696870d" : "7072656669789bc3efbbbfe4b8ade696870d";
		expect(await waitForScreen(name, `INPUT=${expected}`)).toContain(`INPUT=${expected}`);
		await execute({ op: "stop", name });
	}, 15_000);

	it.skipIf(process.platform !== "win32")(
		"keeps the Windows PTY, screen, and reported size aligned with native dimensions",
		async () => {
			using dir = TempDir.createSync("@omp-tui-dimensions-fixture-");
			const preload = dir.join("interactive.ts");
			const envModuleUrl = pathToFileURL(path.resolve(import.meta.dir, "../../packages/utils/src/env.ts")).href;
			// CI marks test children headless; opt only this real-PTY child back into terminal I/O.
			await Bun.write(
				preload,
				`import { setTerminalHeadless } from ${JSON.stringify(envModuleUrl)};
setTerminalHeadless(false);
`,
			);
			const name = `dimensions-${crypto.randomUUID()}`;
			const started = await execute({
				op: "start",
				name,
				bin: process.execPath,
				args: ["--preload", preload, path.resolve(import.meta.dir, "../../packages/tui/examples/debug-demo.tsx")],
				cols: 10,
				rows: 3,
			});
			expect(started).toContain("pty=20x5");
			expect(JSON.parse(await execute({ op: "info", name }))).toMatchObject({ columns: 20, rows: 5 });
			expect(await execute({ op: "screen", name })).toContain("screen 20x5");

			for (const { size, columns, rows } of [
				{ size: { cols: 401, rows: 201 }, columns: 400, rows: 200 },
				{ size: { cols: 48.9, rows: 18.9 }, columns: 48, rows: 18 },
				{ size: { rows: 3 }, columns: 48, rows: 5 },
				{ size: { cols: -1, rows: -1 }, columns: 20, rows: 5 },
				{ size: { cols: 2 ** 32, rows: 2 ** 32 }, columns: 400, rows: 200 },
			]) {
				expect(await execute({ op: "resize", name, ...size, quiet: true })).toContain(
					`resized to ${columns}x${rows}`,
				);
				// ConPTY and child resizes run on an external OS event loop; poll actual dimensions instead of using fake timers.
				const deadline = Date.now() + 5_000;
				let info: { columns: number; rows: number };
				do {
					info = JSON.parse(await execute({ op: "info", name }));
					if (info.columns === columns && info.rows === rows) break;
					await Bun.sleep(50);
				} while (Date.now() < deadline);
				expect(info).toMatchObject({ columns, rows });
				expect(await execute({ op: "screen", name })).toContain(`screen ${columns}x${rows}`);
				expect(await execute({ op: "list" })).toContain(`${columns}x${rows}`);
			}
			await execute({ op: "stop", name });
		},
		15_000,
	);

	it("reports a fast bin target's exit code and output without leaving a session or temp directory", async () => {
		const name = `finite-${crypto.randomUUID()}`;
		await expect(
			execute({
				op: "start",
				name,
				bin: process.execPath,
				args: ["-e", 'process.stdout.write("FINITE-OUTPUT"); process.exit(7)'],
				timeout: 3,
			}),
		).rejects.toThrow(/code 7[\s\S]*FINITE-OUTPUT/);
		expect(await execute({ op: "list" })).not.toContain(name);
		expect(await sessionDirs(name)).toEqual([]);
	}, 15_000);

	it.skipIf(process.platform === "win32")(
		"runs a file target with bun, not the compiled omp binary's own executable",
		async () => {
			using dir = TempDir.createSync("@omp-tui-compiled-fixture-");
			// Stands in for the compiled omp: it takes the entry path as its prompt.
			const fakeOmp = dir.join("omp");
			await Bun.write(fakeOmp, '#!/bin/sh\nprintf "OMP-PROMPT=%s" "$1"\n');
			await fs.chmod(fakeOmp, 0o755);
			const file = dir.join("entry.ts");
			await Bun.write(
				file,
				'process.stdout.write("ENTRY=" + JSON.stringify(process.argv.slice(2))); process.stdin.resume();',
			);
			const name = `compiled-${crypto.randomUUID()}`;
			const { execPath } = process;
			const compiled = process.env.PI_COMPILED;
			// isCompiledBinary() honors PI_COMPILED.
			process.env.PI_COMPILED = "1";
			process.execPath = fakeOmp;
			try {
				await execute({ op: "start", name, file, args: ["--help"], timeout: 0.2 });
			} finally {
				process.execPath = execPath;
				if (compiled === undefined) delete process.env.PI_COMPILED;
				else process.env.PI_COMPILED = compiled;
			}
			await waitForScreen(name, 'ENTRY=["--help"]');
			await execute({ op: "stop", name });
		},
		15_000,
	);

	it("reports a child that exits while the first screenshot request is pending", async () => {
		using dir = TempDir.createSync("@omp-tui-startup-exit-fixture-");
		const file = dir.join("startup-exit.ts");
		const marker = dir.join("requested");
		await Bun.write(
			file,
			debugHostFixture(
				marker,
				`process.stderr.write("STARTUP_FAILED\\n"); setTimeout(() => process.exit(23), 200);`,
			),
		);
		const name = `exit-${crypto.randomUUID()}`;
		const failure = execute({ op: "start", name, file }).then(String, String);
		await waitForFile(marker);
		const requested = Date.now();
		expect(await failure).toMatch(/code 23[\s\S]*STARTUP_FAILED/);
		// Well below the 10 s request timeout: the exit itself must settle `start`.
		expect(Date.now() - requested).toBeLessThan(5_000);
		expect(await execute({ op: "list" })).not.toContain(name);
		expect(await sessionDirs(name)).toEqual([]);
	}, 15_000);

	it("reports a stop, not a startup exit, when a session is stopped during start", async () => {
		using dir = TempDir.createSync("@omp-tui-startup-stop-fixture-");
		const file = dir.join("startup-stop.ts");
		const marker = dir.join("disconnected");
		// Drops the debug connection but stays alive until `stop` ends it.
		await Bun.write(file, debugHostFixture(marker, "connection.destroy();"));
		const name = `stop-${crypto.randomUUID()}`;
		const failure = execute({ op: "start", name, file }).then(String, String);
		await waitForFile(marker);
		// Stop only once the tool has seen the disconnect, so `start` is waiting on the child's exit.
		const deadline = Date.now() + 1_000;
		while (!(await execute({ op: "list" })).includes("(no socket)")) {
			if (Date.now() >= deadline) throw new Error("tool never saw the disconnect");
			await Bun.sleep(10);
		}
		expect(await execute({ op: "stop", name })).toContain(`stopped "${name}"`);
		const message = await failure;
		expect(message).toMatch(/Session stopped/);
		expect(message).not.toMatch(/exited immediately/);
		expect(await execute({ op: "list" })).not.toContain(name);
		expect(await sessionDirs(name)).toEqual([]);
	}, 15_000);

	it("cleans up a failed executable launch and permits reusing its session name", async () => {
		const name = `missing-${crypto.randomUUID()}`;
		await expect(
			execute({ op: "start", name, bin: path.join(os.tmpdir(), crypto.randomUUID(), "missing.exe") }),
		).rejects.toThrow(/missing\.exe/);
		expect(await sessionDirs(name)).toEqual([]);
		await expect(
			execute({
				op: "start",
				name,
				bin: process.execPath,
				args: ["-e", 'process.stdout.write("REUSED-NAME"); process.exit(3)'],
				timeout: 3,
			}),
		).rejects.toThrow(/code 3[\s\S]*REUSED-NAME/);
		expect(await execute({ op: "list" })).not.toContain(name);
		expect(await sessionDirs(name)).toEqual([]);
	}, 15_000);

	it.skipIf(process.platform === "win32")(
		"keeps one instance's terminals alive when another instance shuts down",
		async () => {
			const other = createTool({ cwd: path.resolve(import.meta.dir, "../.."), zod });
			const name = `owned-${crypto.randomUUID()}`;
			await execute({
				op: "start",
				name,
				bin: "/bin/sh",
				args: ["-c", 'while read -r line; do echo "pong:$line"; done'],
				timeout: 0.2,
			});
			const listOther = await other.execute("regression", { op: "list" });
			expect(listOther.content).toEqual([{ type: "text", text: "no sessions" }]);
			other.onSession({ reason: "shutdown" });
			await execute({ op: "send", name, text: "ping\\n", quiet: true });
			await waitForScreen(name, "pong:ping");
			expect(await execute({ op: "list" })).toContain(`${name}: /bin/sh`);
		},
		15_000,
	);
});
