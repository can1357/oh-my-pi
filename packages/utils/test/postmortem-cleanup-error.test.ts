import { describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { postmortem } from "@oh-my-pi/pi-utils";

const postmortemModuleUrl = pathToFileURL(join(import.meta.dir, "../src/index.ts")).href;
const onWindows = process.platform === "win32";

/**
 * Runs `source` in a fresh Bun with postmortem's process handlers installed. In scope: `postmortem`, `fs`, `vi`,
 * `spyOn`, `flush()` (drains microtasks) and `step(ms)` (advances fake timers between flushes).
 */
async function runProbe(source: string): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
	const root = await mkdtemp(join(tmpdir(), "omp-postmortem-probe-"));
	const probePath = join(root, "probe.ts");
	try {
		await Bun.write(
			probePath,
			`import * as fs from "node:fs";
import { spyOn, vi } from "bun:test";
import { postmortem } from "${postmortemModuleUrl}";
postmortem.installProcessHandlers();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const step = async (ms: number) => { await flush(); vi.advanceTimersByTime(ms); await flush(); };
${source}`,
		);
		const proc = Bun.spawn([process.execPath, probePath], {
			cwd: process.cwd(),
			stdout: "pipe",
			stderr: "pipe",
			env: { ...process.env, OMP_AGENT_DIR: join(root, "agent") },
		});
		// Process-level regressions can hang the child; the watchdog bounds the fixture without slowing green runs.
		// Generous: a cold bun spawn transpiling the pi-utils module graph can take seconds on a loaded CI runner.
		const watchdog = Bun.sleep(15_000).then(() => {
			// A thread blocked in a write runs no SIGTERM handler.
			proc.kill("SIGKILL");
			return -999;
		});
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			Promise.race([proc.exited, watchdog]),
		]);
		return { exitCode, stdout, stderr };
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

/** Fails the probe with `code` and `message` on stderr when `condition` holds. */
const failIf = (condition: string, code: number, message: string) =>
	`if (${condition}) { console.error(${JSON.stringify(message)}); process.exit(${code}); }`;
// Teardown can save a session and then unregister its hint, so the hint is read from a snapshot taken before cleanup.
const SAVED_HINT = `let saved = false;
const cancelHint = postmortem.registerFatalRecoveryHint(() => (saved ? { label: "Main", command: "omp --resume 019cafe0-dead-beef" } : undefined));`;
const RECOVERY = "[Recovery]\n  Main: omp --resume 019cafe0-dead-beef";
// Keep-alive only: a real child must stay open until its signal handler exits it; a fake clock cannot hold the loop.
const KEEP_ALIVE = "setInterval(() => {}, 60_000);";

describe("postmortem expected cleanup errors", () => {
	it("marks errors with the well-known symbol and recognizes them through bounded cause chains", () => {
		const reason = new Error("browser run ended");
		expect(postmortem.markExpectedCleanupError(reason)).toBe(reason);
		expect(Reflect.get(reason, Symbol.for("omp.expectedCleanupError"))).toBe(true);
		const wrap = (count: number) => {
			let current = reason;
			for (let index = 0; index < count; index++) current = new Error(`wrapper ${index}`, { cause: current });
			return current;
		};
		expect(postmortem.isExpectedCleanupError(wrap(0))).toBe(true);
		expect(postmortem.isExpectedCleanupError(wrap(7))).toBe(true);
		expect(postmortem.isExpectedCleanupError(wrap(8))).toBe(false);
	});

	it("requires an explicit cleanup marker for aborts and closed sockets", () => {
		const abort = new DOMException("operation aborted", "AbortError");
		const closedSocket = Object.assign(new Error("Socket is closed"), { code: "ERR_SOCKET_CLOSED" });
		expect(postmortem.isExpectedCleanupError(abort)).toBe(false);
		expect(postmortem.isExpectedCleanupError(new Error("request failed", { cause: closedSocket }))).toBe(false);
		expect(postmortem.isExpectedCleanupError(new Error("Socket is closed"))).toBe(false);
		expect(postmortem.isExpectedCleanupError(postmortem.markExpectedCleanupError(abort))).toBe(true);
		const markedSocket = postmortem.markExpectedCleanupError(closedSocket);
		expect(postmortem.isExpectedCleanupError(new Error("request failed", { cause: markedSocket }))).toBe(true);
	});

	it.each<[string, string, number, string[], string[]]>([
		[
			"survives an unhandled rejection whose cause chain is marked",
			`Promise.reject(new Error("abort wrapper", { cause: postmortem.markExpectedCleanupError(new Error("browser run ended")) }));
			await Promise.resolve();
			console.log("survived");`,
			0,
			[],
			["[Unhandled Rejection]"],
		],
		[
			"survives an uncaught exception marked as expected cleanup",
			`queueMicrotask(() => { throw postmortem.markExpectedCleanupError(new Error("expected cleanup exception")); });
			await Promise.resolve();
			console.log("survived");`,
			0,
			[],
			["[Uncaught Exception]"],
		],
		[
			"keeps an unmarked unhandled AbortError fatal",
			`Promise.reject(new DOMException("unexpected abort rejection", "AbortError")); await Promise.resolve();`,
			1,
			["[Unhandled Rejection] AbortError: unexpected abort rejection"],
			[],
		],
		[
			"keeps an unmarked ERR_SOCKET_CLOSED rejection fatal",
			`Promise.reject(Object.assign(new Error("unexpected socket rejection"), { code: "ERR_SOCKET_CLOSED" }));
			await Promise.resolve();`,
			1,
			["[Unhandled Rejection] Error: unexpected socket rejection"],
			[],
		],
		[
			"keeps a synchronously thrown unmarked AbortError fatal",
			`queueMicrotask(() => { throw new DOMException("unexpected abort exception", "AbortError"); }); await Promise.resolve();`,
			1,
			["[Uncaught Exception] AbortError: unexpected abort exception"],
			[],
		],
		[
			"keeps unmarked uncaught exceptions fatal, with the stack on piped stderr",
			`queueMicrotask(() => { throw new Error("unexpected cleanup exception"); }); await Promise.resolve();`,
			1,
			["[Uncaught Exception] Error: unexpected cleanup exception", "probe.ts:"],
			[],
		],
		[
			"writes no fatal report or recovery hint to a terminal declared dead",
			`postmortem.registerFatalRecoveryHint(() => ({ label: "Main", command: "omp --resume" }));
			postmortem.declareTerminalDead();
			Promise.reject(new Error("fatal on stalled terminal"));
			await Promise.withResolvers<void>().promise;`,
			1,
			[],
			["fatal on stalled terminal", "[Recovery]"],
		],
		[
			"exits after an uncaught exception when terminal stderr is revoked",
			`spyOn(process.stderr, "write").mockImplementation(() => { throw Object.assign(new Error("terminal revoked"), { code: "EIO" }); });
			queueMicrotask(() => { throw new Error("fatal after disconnect"); });
			await Promise.withResolvers<void>().promise;`,
			1,
			["[Uncaught Exception] Error: fatal after disconnect"],
			[],
		],
	])("%s", async (_name, source, exitCode, present, absent) => {
		const result = await runProbe(source);
		expect(result.exitCode).toBe(exitCode);
		if (exitCode === 0) expect(result.stdout).toContain("survived");
		for (const text of present) expect(result.stderr).toContain(text);
		for (const text of absent) expect(result.stderr).not.toContain(text);
	});

	/** Logs to a full pipe, on which a write waits as on a stuck disk. */
	const stuckLog = (logs: string) => `import { logger } from "${postmortemModuleUrl}";
				const day = new Date();
				const date = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, "0")).join("-");
				const pipe = \`${logs}/omp.\${date}.\${process.pid}.log\`;
				Bun.spawnSync(["mkfifo", pipe]);
				const reader = fs.openSync(pipe, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
				try { for (;;) fs.writeSync(reader, Buffer.alloc(4096)); } catch {}
				logger.setTransports({ console: false, file: ${JSON.stringify(logs)} });
				logger.setBackgroundWrites(true);`;

	it.skipIf(onWindows)(
		"prints the whole error when the log could not take it",
		async () => {
			const logs = await mkdtemp(join(tmpdir(), "omp-postmortem-logs-"));
			try {
				const result = await runProbe(`${stuckLog(logs)}
				for (const stream of [process.stdin, process.stdout, process.stderr]) {
					Object.defineProperty(stream, "isTTY", { value: true });
				}
				logger.warn("x".repeat(200_000));
				function whereItBroke() { return new Error("boom-cause"); }
				await postmortem.fatal(whereItBroke());`);
				expect(result.exitCode).toBe(1);
				expect(result.stderr).toContain("boom-cause");
				expect(result.stderr).toContain("whereItBroke");
				expect(result.stderr).not.toContain("Details:");
			} finally {
				await rm(logs, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it.each([
		[
			"the UI stopped before a full disk",
			"logger.setBackgroundWrites(true); logger.setBackgroundWrites(false);",
			true,
		],
		["the disk is full and no UI ever ran", "", true],
		["the error cannot be serialized", "", false],
	])("prints the whole error instead of naming a log without it when %s", async (_name, setup, diskFull) => {
		const logs = await mkdtemp(join(tmpdir(), "omp-postmortem-logs-"));
		try {
			const result = await runProbe(`import { logger } from "${postmortemModuleUrl}";
				for (const stream of [process.stdin, process.stdout, process.stderr]) {
					Object.defineProperty(stream, "isTTY", { value: true });
				}
				logger.setTransports({ console: false, file: ${JSON.stringify(logs)} });
				logger.warn("opens the log");
				${setup}
				const { writeSync } = fs;
				if (${diskFull}) spyOn(fs, "writeSync").mockImplementation(((fd: number, ...rest: [string]) => {
					if (fd > 2) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
					return writeSync(fd, ...rest);
				}) as typeof fs.writeSync);
				function whereItBroke() { return Object.assign(new Error("boom-cause"), ${diskFull} ? {} : { id: 1n }); }
				await postmortem.fatal(whereItBroke());`);
			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("boom-cause");
			expect(result.stderr).toContain("whereItBroke");
			expect(result.stderr).not.toContain("Details:");
		} finally {
			await rm(logs, { recursive: true, force: true });
		}
	});

	it.skipIf(onWindows).each([
		["while the UI runs", `logger.info("buffered");`],
		["after the UI stopped", `logger.info("buffered"); logger.setBackgroundWrites(false);`],
		["the first one logged, after the UI stopped", `logger.setBackgroundWrites(false); logger.info("buffered");`],
		[
			"after the UI stopped, with a cleanup that outlasts the flush timer",
			`logger.info("buffered"); logger.setBackgroundWrites(false); await Bun.sleep(1_500);`,
		],
		[
			"after the UI stopped, with a full buffer",
			`logger.setBackgroundWrites(false); for (let i = 0; i < 70; i++) logger.info("x".repeat(1_000));`,
		],
	])(
		"exits although the log cannot take a buffered record, %s",
		async (_name, source) => {
			const logs = await mkdtemp(join(tmpdir(), "omp-postmortem-logs-"));
			try {
				const result = await runProbe(`${stuckLog(logs)}
				${source}
				const exitAt = performance.now();
				process.on("exit", () => fs.writeSync(1, String(performance.now() - exitAt)));
				process.exit(0);`);
				expect(result.exitCode).toBe(0);
				expect(Number(result.stdout)).toBeLessThan(5_000);
			} finally {
				await rm(logs, { recursive: true, force: true });
			}
		},
		20_000,
	);

	it("saves records buffered or logged during a normal exit", async () => {
		const logs = await mkdtemp(join(tmpdir(), "omp-postmortem-logs-"));
		try {
			const result = await runProbe(`import { logger } from "${postmortemModuleUrl}";
				logger.setTransports({ console: false, file: ${JSON.stringify(logs)} });
				logger.setBackgroundWrites(true);
				logger.info("buffered-before-exit");
				process.on("exit", () => {
					logger.debug("logged-during-exit");
					logger.warn("warned-during-exit");
				});
				process.exit(0);`);
			expect(result.exitCode).toBe(0);
			const saved = await Promise.all((await readdir(logs)).map(name => Bun.file(join(logs, name)).text()));
			expect(
				saved
					.join("")
					.trim()
					.split("\n")
					.map(line => JSON.parse(line).message),
			).toEqual(["buffered-before-exit", "logged-during-exit", "warned-during-exit"]);
		} finally {
			await rm(logs, { recursive: true, force: true });
		}
	});

	it("names the log file that holds the fatal record when a rotation was due behind a background write", async () => {
		const logs = await mkdtemp(join(tmpdir(), "omp-postmortem-logs-"));
		try {
			const result = await runProbe(`import { logger } from "${postmortemModuleUrl}";
				for (const stream of [process.stdin, process.stdout, process.stderr]) {
					Object.defineProperty(stream, "isTTY", { value: true });
				}
				logger.setTransports({ console: false, file: ${JSON.stringify(logs)} });
				logger.setBackgroundWrites(true);
				queueMicrotask(() => {
					// Fills the log past its 10 MiB limit, so the next record belongs to the next file.
					logger.warn("x".repeat(10 * 1024 * 1024));
					throw new Error("fatal behind a rotation");
				});
				await Promise.withResolvers<void>().promise;`);
			expect(result.exitCode).toBe(1);
			const file = /^Details: (.+)$/m.exec(result.stderr)?.[1];
			expect(file, result.stderr).toBeDefined();
			expect((await Bun.file(file!).text()).includes("fatal behind a rotation"), file).toBe(true);
		} finally {
			await rm(logs, { recursive: true, force: true });
		}
	});

	it("prints recovery commands for a session that fatal cleanup saved, after the async handoff", async () => {
		const result = await runProbe(`${SAVED_HINT}
			postmortem.register("session", async () => {
				await Promise.resolve();
				process.stderr.write("async handoff complete\\n");
				saved = true;
				cancelHint();
			});
			Promise.reject(new Error("session crashed"));
			await Promise.resolve();
		`);
		expect(result.exitCode).toBe(1);
		const handoff = result.stderr.indexOf("async handoff complete");
		expect(handoff).toBeGreaterThanOrEqual(0);
		expect(handoff).toBeLessThan(result.stderr.indexOf("[Unhandled Rejection] Error: session crashed"));
		expect(result.stderr).toContain(RECOVERY);
	});

	it.skipIf(onWindows).each([
		// postmortem's own SIGTERM listener runs first, so once this one fires the repeated signal's handler has
		// already joined the running cleanup.
		[
			"repeated SIGTERMs",
			"SIGTERM",
			143,
			`const repeated = Promise.withResolvers<void>();
			process.once("SIGTERM", () => repeated.resolve());
			process.kill(process.pid, "SIGTERM");
			await repeated.promise;`,
		],
		["SIGHUP", "SIGHUP", 129, ""],
	])("prints recovery commands once when %s stop the process", async (_name, signal, exitCode, beforeSave) => {
		const result = await runProbe(`${SAVED_HINT}
			postmortem.register("session", async () => {
				${beforeSave}
				saved = true;
				cancelHint();
			});
			${KEEP_ALIVE}
			process.kill(process.pid, "${signal}");
		`);
		expect(result.exitCode).toBe(exitCode);
		expect(result.stderr).toContain(`[Stopped by ${signal}]\n${RECOVERY}`);
		expect(result.stderr.split("[Recovery]")).toHaveLength(2);
	});

	it.skipIf(onWindows)("skips the recovery hints when the terminal is already declared dead", async () => {
		// What the TUI does before raising its own SIGHUP: stdout stalled, so fd 2 is a full, blocking pty and a
		// report write would hang instead of exiting.
		const result = await runProbe(`
			postmortem.registerFatalRecoveryHint(() => ({ label: "Main", command: "omp --resume 019cafe0-dead-beef" }));
			postmortem.declareTerminalDead();
			${KEEP_ALIVE}
			process.kill(process.pid, "SIGHUP");
		`);
		expect(result.exitCode).toBe(129);
		expect(result.stderr).not.toContain("[Stopped by SIGHUP]");
		expect(result.stderr).not.toContain("[Recovery]");
	});

	it.each([
		[
			"releases manual cleanup at the deadline even when a callback never settles",
			`postmortem.register("never-settles", () => Promise.withResolvers<void>().promise);
			let settled = false;
			const cleanup = postmortem.cleanup().then(() => { settled = true; });
			await Promise.resolve();
			${failIf("settled", 2, "cleanup settled before the deadline")}
			vi.advanceTimersByTime(9999);
			await Promise.resolve();
			${failIf("settled", 3, "cleanup settled before the full deadline")}
			vi.advanceTimersByTime(1);
			await cleanup;
			${failIf("!settled", 4, "cleanup stayed pending after the deadline")}`,
		],
		[
			"holds cleanup open past the default deadline for a pending callback with a longer deadlineMs",
			`const save = Promise.withResolvers<void>();
			let saved = false;
			postmortem.register("slow-save", async () => { await save.promise; saved = true; }, { deadlineMs: 30_000 });
			let settled = false;
			const cleanup = postmortem.cleanup().then(() => { settled = true; });
			vi.advanceTimersByTime(20_000);
			await flush();
			${failIf("settled", 2, "cleanup gave up on a pending save at the default deadline")}
			save.resolve();
			await cleanup;
			${failIf("!saved", 3, "cleanup settled before the save finished")}
			postmortem.register("hung-save", () => Promise.withResolvers<void>().promise, { deadlineMs: 30_000 });
			settled = false;
			const bounded = postmortem.cleanup().then(() => { settled = true; });
			vi.advanceTimersByTime(29_000);
			await flush();
			${failIf("settled", 4, "cleanup settled before the callback's own deadline")}
			vi.advanceTimersByTime(2_000);
			// The expiry check runs on a timer the hold's own deadline schedules.
			await flush();
			vi.advanceTimersByTime(1_000);
			await bounded;`,
		],
		[
			"keeps the default deadline once a callback with a longer deadlineMs has settled",
			`postmortem.register("finished-save", async () => {}, { deadlineMs: 30_000 });
			postmortem.register("never-settles", () => Promise.withResolvers<void>().promise);
			let settled = false;
			const cleanup = postmortem.cleanup().then(() => { settled = true; });
			await flush();
			vi.advanceTimersByTime(9_000);
			await flush();
			${failIf("settled", 2, "cleanup settled before the default deadline")}
			vi.advanceTimersByTime(2_000);
			await cleanup;`,
		],
	])("%s", async (_name, source) => {
		const result = await runProbe(`vi.useFakeTimers();\n${source}\nconsole.log("cleanup done");`);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toContain("cleanup done");
	});

	// `save` is the callback exit may wait on; `screen` is another owner (a terminal, say) that writes "released" to
	// stderr once it let go of the screen. `before` names the stderr marker the wait line must follow, or null when
	// no line may appear.
	const releaseScreenSoon = `postmortem.register("screen", () => new Promise<void>(resolve => setTimeout(() => { fs.writeSync(2, "released\\n"); resolve(); }, 100)));`;
	it.each<[string, string, string | null]>([
		[
			"prints once the other callbacks finish while the save is pending",
			`postmortem.register("save", () => save.promise, saveOptions);
			${releaseScreenSoon}
			const cleanup = postmortem.cleanup();
			await step(100); await step(1);
			// Past the default deadline too: the line must still appear only once.
			await step(10_000);
			save.resolve(); await cleanup;`,
			"released",
		],
		[
			"prints nothing for a save that already finished",
			`save.resolve();
			postmortem.register("save", () => save.promise, saveOptions);
			${releaseScreenSoon}
			const cleanup = postmortem.cleanup();
			await step(100); await step(1);
			await cleanup;`,
			null,
		],
		[
			"prints at the default deadline when another callback hangs",
			`postmortem.register("save", () => save.promise, saveOptions);
			postmortem.register("screen", () => Promise.withResolvers<void>().promise);
			const cleanup = postmortem.cleanup();
			await step(9_000);
			fs.writeSync(2, "nine seconds\\n");
			await step(1_000);
			save.resolve(); await step(1); await cleanup;`,
			"nine seconds",
		],
		[
			"prints for a save registered late, after the other callbacks finished",
			`const keeper = Promise.withResolvers<void>();
			postmortem.register("keeper", () => keeper.promise, { deadlineMs: 30_000 });
			${releaseScreenSoon}
			const cleanup = postmortem.cleanup();
			await step(100); await step(1);
			postmortem.register("save", () => save.promise, saveOptions);
			await step(1);
			save.resolve(); keeper.resolve(); await cleanup;`,
			"released",
		],
	])("waitMessage %s", async (_name, script, before) => {
		const result = await runProbe(`vi.useFakeTimers();
			const save = Promise.withResolvers<void>();
			const saveOptions = { deadlineMs: 30_000, waitMessage: "Saving the token" };
			${script}
			console.log("cleanup done");
		`);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain("cleanup done");
		if (before === null) {
			expect(result.stderr).not.toContain("Saving the token");
			return;
		}
		expect(result.stderr.match(/Saving the token \(up to \d+ s\)…/g)).toHaveLength(1);
		// Never before the other owners are done with the screen (or the default deadline passed).
		expect(result.stderr.indexOf(before)).toBeGreaterThanOrEqual(0);
		expect(result.stderr.indexOf(before)).toBeLessThan(result.stderr.indexOf("Saving the token"));
	});

	// One full event-loop turn makes a late async callback settle strictly after the snapshot pass.
	const lateAsync = (done: string) => `postmortem.register("late", async () => {
		const { promise, resolve } = Promise.withResolvers();
		setImmediate(resolve);
		await promise;
		${done}
	});`;
	const printOrderAtExit = `process.on("exit", () => { console.log(JSON.stringify(order)); }); process.exit(0);`;
	it.each([
		[
			// Registered after a completed manual cleanup: arms for the next pass, not a one-shot late callback.
			"re-arms registrations after a manual cleanup keeps the process alive",
			`await postmortem.cleanup();
			postmortem.register("late", () => { order.push("cleanup"); });
			order.push("registered");
			await postmortem.cleanup();
			console.log(JSON.stringify(order));`,
			'["registered","cleanup"]',
		],
		[
			// The owner stays registered while its subsystem creates resources again.
			"runs a persistent owner again at real exit after a keep-alive cleanup",
			`postmortem.register("persistent", () => { order.push("cleanup"); });
			await postmortem.cleanup();
			order.push("reused");
			${printOrderAtExit}`,
			'["cleanup","reused","cleanup"]',
		],
		[
			// A keep-alive cleanup skips an exit-only callback without latching it.
			"skips exit-only callbacks on keep-alive cleanup but runs them on the real exit",
			`postmortem.register("exit-only", () => { order.push("cleanup"); }, { exitOnly: true });
			await postmortem.cleanup();
			order.push("after-keepalive");
			${printOrderAtExit}`,
			'["after-keepalive","cleanup"]',
		],
		[
			"awaits an async callback registered mid-pass before cleanup() settles",
			`postmortem.register("outer", () => {
				${lateAsync(`order.push("late");`)}
				order.push("outer");
			});
			await postmortem.cleanup();
			order.push("settled");
			console.log(JSON.stringify(order));`,
			'["outer","late","settled"]',
		],
	])("%s", async (_name, source, expected) => {
		const result = await runProbe(`const order: string[] = [];\n${source}`);
		expect(result.exitCode).toBe(0);
		expect(result.stdout).toContain(expected);
	});

	it.skipIf(onWindows)("finishes an async late registration before a SIGTERM exit", async () => {
		const result = await runProbe(`
			postmortem.register("outer", () => { ${lateAsync(`console.log("late-done");`)} });
			process.kill(process.pid, "SIGTERM");
			// Stay alive until the signal path exits; the harness watchdog bounds a regression.
			await Promise.withResolvers().promise;
		`);
		expect(result.exitCode).toBe(143);
		expect(result.stdout).toContain("late-done");
	});
});
