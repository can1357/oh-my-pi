import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { postmortem } from "@oh-my-pi/pi-utils";

const hang = () => Promise.withResolvers<void>().promise;
const pipeError = (message: string, props: { code?: string; syscall?: string; errno?: number }) =>
	Object.assign(new Error(message), props);

/** Child modes: this file re-runs itself with `--child <mode> [marker]`, after installing the process handlers. */
const CHILDREN: Record<string, (marker: string) => Promise<void> | void> = {
	// A synchronous throw with no stdio identity must stay fatal.
	"unrelated-uncaught": async () => {
		setImmediate(() => {
			throw "unrelated fatal exception";
		});
		await hang();
	},
	// A worker IPC `send()` EPIPE surfaced as an uncaught exception is logged and contained.
	"uncaught-ipc-epipe": async marker => {
		setImmediate(() => {
			throw pipeError("broken pipe", { code: "EPIPE", syscall: "send" });
		});
		setImmediate(async () => {
			await Bun.write(marker, "survived");
			process.exit(0);
		});
		await hang();
	},
	// A real write to a stdout whose consumer closed the pipe surfaces on process.stdout's own `error` event, driving
	// graceful runQuit(0) + cleanup.
	"stdout-disconnect": async marker => {
		postmortem.registerStdioDisconnectHandling();
		postmortem.register("stdio-disconnect-test", async () => {
			await Bun.write(marker, "cleanup complete");
		});
		for (let i = 0; i < 64; i++) process.stdout.write(`${"x".repeat(64 * 1024)}\n`);
		await hang();
	},
	// A write EPIPE that did not come from stdout (a closed subprocess stdin or socket) stays fatal even while
	// stdout-disconnect handling is active, so an unrelated failure is never masked as a clean exit.
	"attribution-write-epipe": async () => {
		postmortem.registerStdioDisconnectHandling();
		setImmediate(() => {
			throw pipeError("EPIPE: broken pipe, write", { code: "EPIPE", syscall: "write", errno: -32 });
		});
		await hang();
	},
	// A non-EPIPE stdout error (a revoked PTY reporting EIO) is deferred: a fatal exit would preempt the TUI's own
	// stdout listener (SIGHUP/exit-129) on an interactive launch.
	"defer-non-epipe-stdout": async marker => {
		postmortem.registerStdioDisconnectHandling();
		process.stdout.emit("error", pipeError("EIO", { code: "EIO", syscall: "write" }));
		await Bun.write(marker, "survived");
		process.exit(0);
	},
	// A real write to a stderr whose consumer already closed the pipe (a headless
	// run whose launcher dropped its stderr reader) surfaces on process.stderr's
	// own `error` event. stderr carries best-effort diagnostics, never session
	// output, so the session must outlive it. The last write's callback settles
	// once the stream has resolved the failure.
	"stderr-disconnect": async marker => {
		postmortem.registerStdioDisconnectHandling();
		const settled = Promise.withResolvers<void>();
		for (let i = 0; i < 64; i++) {
			process.stderr.write(`${"x".repeat(64 * 1024)}\n`, i === 63 ? () => settled.resolve() : undefined);
		}
		await settled.promise;
		await Bun.write(marker, "survived stderr disconnect");
		// No explicit process.exit: a fatal path armed by the failed write must be
		// allowed to run to completion and set the exit code.
	},
	"socket-closed": () => {
		const err = pipeError("Socket is closed", { code: "ERR_SOCKET_CLOSED" });
		err.stack = "Error: Socket is closed\n    at unknown\n    at close (node:net:686:67)";
		process.emit("uncaughtException", err);
		process.stdout.write("survived\n");
	},
};

const childIndex = process.argv.indexOf("--child");
if (childIndex !== -1) {
	postmortem.installProcessHandlers();
	await CHILDREN[process.argv[childIndex + 1]!]!(process.argv[childIndex + 2] ?? "");
} else {
	describe("postmortem broken-pipe handling", () => {
		async function runChild(mode: string) {
			const marker = path.join(os.tmpdir(), `omp-postmortem-${mode}-${process.pid}-${Date.now()}`);
			const child = Bun.spawn([process.execPath, "run", import.meta.path, "--child", mode, marker], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			try {
				const [exitCode, stdout, stderr] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				const markerText = await Bun.file(marker)
					.text()
					.catch(() => null);
				return { exitCode, stdout, stderr, markerText };
			} finally {
				await fs.rm(marker, { force: true });
			}
		}

		it("classifies only worker IPC and stdio EPIPE errors as recoverable broken pipes", () => {
			const err = (code?: string, syscall?: string) => pipeError("broken pipe", { code, syscall });
			expect(postmortem.classifyBrokenPipe(err("EPIPE", "send"))).toBe("ipc-send");
			expect(postmortem.classifyBrokenPipe(err("EPIPE", "write"))).toBe("stdio-write");
			expect(postmortem.isIpcSendEpipe(err("EPIPE", "send"))).toBe(true);
			expect(postmortem.isIpcSendEpipe(err("EPIPE", "write"))).toBe(false);
			for (const unrelated of [err("EPIPE"), err("ENOENT", "send"), new Error("boom"), err()]) {
				expect(postmortem.classifyBrokenPipe(unrelated)).toBeUndefined();
			}
		});

		it.each([
			["keeps the process alive for a worker IPC EPIPE surfaced as an uncaught exception", "uncaught-ipc-epipe"],
			["defers a non-EPIPE stdout error instead of forcing a fatal exit", "defer-non-epipe-stdout"],
		])("%s", async (_name, mode) => {
			const result = await runChild(mode);
			expect(result.exitCode, result.stderr).toBe(0);
			expect(result.stdout).toBe("");
			expect(result.stderr).toBe("");
			expect(result.markerText).toBe("survived");
		});

		it.each([
			["keeps unrelated uncaught exceptions fatal", "unrelated-uncaught", "Error: unrelated fatal exception"],
			[
				"keeps a non-stdout write EPIPE fatal while stdio-disconnect handling is registered",
				"attribution-write-epipe",
				"EPIPE",
			],
		])("%s", async (_name, mode, detail) => {
			const result = await runChild(mode);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain(`[Uncaught Exception]`);
			expect(result.stderr).toContain(detail);
		});

		// A real failed stdout write: `| true` closes the read end immediately; PIPESTATUS[0] is the child's exit code.
		// Unix pipe semantics + bash PIPESTATUS => skip on Windows.
		it.skipIf(process.platform === "win32")(
			"runs cleanup and exits 0 when a registered stdout consumer closes early",
			async () => {
				const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-postmortem-stdout-"));
				const marker = path.join(tmpDir, "cleanup");
				const errPath = path.join(tmpDir, "child.err");
				try {
					const script = `"${process.execPath}" run "${import.meta.path}" --child stdout-disconnect "${marker}" 2>"${errPath}" | true; echo "\${PIPESTATUS[0]}"`;
					const proc = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
					const childExit = Number((await new Response(proc.stdout).text()).trim());
					const childStderr = await fs.readFile(errPath, "utf8").catch(() => "");
					expect(childStderr).not.toContain("Uncaught Exception");
					expect(childStderr).not.toContain("Unhandled Rejection");
					expect(childExit).toBe(0);
					expect(await fs.readFile(marker, "utf8")).toBe("cleanup complete");
				} finally {
					await fs.rm(tmpDir, { recursive: true, force: true });
				}
			},
		);

		// Regression: `omp -p` whose stderr reader vanished (launcher closed its end;
		// stdout and stdin unaffected) died with `[Uncaught Exception] Error: EPIPE:
		// broken pipe, write` because nothing listened on process.stderr's `error`
		// event. A dead diagnostics channel must not take the session down. `2>&1
		// >/dev/null | true` routes only stderr into a pipe whose read end closes
		// immediately; PIPESTATUS[0] is the child's exit code.
		it.skipIf(process.platform === "win32")("survives a stderr consumer that closes early", async () => {
			const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-postmortem-stderr-"));
			const marker = path.join(tmpDir, "survived");
			try {
				const script = `"${process.execPath}" run "${import.meta.path}" --child stderr-disconnect "${marker}" 2>&1 >/dev/null | true; echo "\${PIPESTATUS[0]}"`;
				const proc = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
				const [, pipestatusText] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
				expect(Number(pipestatusText.trim())).toBe(0);
				expect(await fs.readFile(marker, "utf8")).toBe("survived stderr disconnect");
			} finally {
				await fs.rm(tmpDir, { recursive: true, force: true });
			}
		});

		it("keeps the process alive for Bun's async node:net close error", async () => {
			const result = await runChild("socket-closed");
			expect(result.exitCode).toBe(0);
			expect(result.stdout).toBe("survived\n");
		});

		it("keeps ERR_SOCKET_CLOSED fatal when application frames are on the stack", () => {
			for (const stack of [
				"Error: Socket is closed\n    at send (/app/src/broker.ts:12:3)\n    at close (node:net:686:67)",
				"Error: Socket is closed\n    at unknown",
				"Error: Socket is closed\n    at tick (node:timers:1:1)",
			]) {
				const err = pipeError("Socket is closed", { code: "ERR_SOCKET_CLOSED" });
				err.stack = stack;
				expect(postmortem.isInternalSocketClosedError(err)).toBe(false);
			}
			expect(postmortem.isInternalSocketClosedError(pipeError("Socket is closed", { code: "EPIPE" }))).toBe(false);
			expect(postmortem.isInternalSocketClosedError("not an error")).toBe(false);
		});
	});
}
