import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus, processInfo } from "@oh-my-pi/pi-natives";
import {
	AbortError,
	ChildProcess,
	createLinuxSubreaperScript,
	exec,
	NonZeroExitError,
	spawn,
	TimeoutError,
} from "@oh-my-pi/pi-utils/ptree";

const UNSHARE = ["unshare", "--user", "--map-root-user", "--mount", "--propagation", "private"];
const quiet = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
const linuxMountNamespacesAvailable =
	process.platform === "linux" &&
	(await Bun.spawn([...UNSHARE, "/bin/sh", "-c", "mount -t tmpfs tmpfs /proc"], quiet)
		.exited.then(code => code === 0)
		.catch(() => false));
const onWindows = process.platform === "win32";
const notLinux = process.platform !== "linux";

const rejection = (promise: Promise<unknown>) =>
	promise.then(
		() => undefined,
		(error: unknown) => error,
	);

/** Polls real process state: SIGKILL is synchronous, but pidfd exit observation may settle on a later turn. */
async function runningAfter(pid: number, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	let status = Process.fromPid(pid)?.status();
	while (status === ProcessStatus.Running && Date.now() < deadline) {
		await Bun.sleep(10);
		status = Process.fromPid(pid)?.status();
	}
	return status === ProcessStatus.Running;
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-utils-ptree-timeout-"));
	try {
		await fn(dir);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

/** Runs `fn`, then SIGKILLs whatever pid it reported, so orphaned fixtures never leak. */
async function cleaningOrphan(fn: (report: (pid: number | undefined) => void) => Promise<void>): Promise<void> {
	let orphanPid: number | undefined;
	try {
		await fn(pid => {
			orphanPid = pid;
		});
	} finally {
		if (orphanPid) Process.fromPid(orphanPid)?.killTree(9);
	}
}

/** Runs the subreaper supervisor script (optionally under a prefix such as `unshare`) and returns its result. */
async function runSupervisor(prefix: string[], script: string, command: string[]) {
	const child = Bun.spawn([...prefix, process.execPath, "-e", script], {
		cwd: "/tmp",
		env: { ...Bun.env, BUN_BE_BUN: "1", OMP_PTREE_SUBREAPER_COMMAND: JSON.stringify(command) },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

describe("ptree timeout", () => {
	it("contains the lifecycle rejection when the caller does not observe exited", async () => {
		const unhandled = new Set<unknown>();
		const onUnhandled = (reason: unknown) => unhandled.add(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			// Bun's subprocess timeout uses the platform clock; fake timers cannot drive this lifecycle.
			using child = spawn([process.execPath, "-e", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)"], {
				timeout: 20,
			});
			await child.nothrow().text();
			await child.proc.exited;
			const nextTurn = Promise.withResolvers<void>();
			setImmediate(nextTurn.resolve);
			await nextTurn.promise;

			expect(child.exitReason).toBeInstanceOf(TimeoutError);
			expect(unhandled.has(child.exitReason)).toBe(false);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it.skipIf(notLinux)("kills descendants adopted while an AbortSignal races the timeout sweep", async () => {
		await withTempDir(async testRoot => {
			const pidFile = path.join(testRoot, "worker.pid");
			const launcher = path.join(testRoot, "launcher.sh");
			await Bun.write(
				launcher,
				`#!/bin/sh\nsetsid sleep 30 </dev/null >/dev/null 2>&1 &\nprintf '%s\\n' "$!" > ${JSON.stringify(pidFile)}\nsleep 30\n`,
			);
			await fs.chmod(launcher, 0o755);

			const controller = new AbortController();
			using child = spawn([launcher], { signal: controller.signal, subreaper: true });
			const cleanupProcesses: Process[] = [];
			try {
				// A BunFile handle caches a negative `exists()`; stat fresh each poll.
				const pidFileExists = () => fs.stat(pidFile).then(Boolean, () => false);
				const setupDeadline = Date.now() + 2_000;
				while (!(await pidFileExists()) && Date.now() < setupDeadline) await Bun.sleep(10);
				expect(await pidFileExists(), "the launcher must create its worker").toBe(true);

				const workerPid = Number.parseInt((await Bun.file(pidFile).text()).trim(), 10);
				const subreaper = Process.fromPid(child.pid);
				const command = subreaper?.children()[0];
				const worker = Process.fromPid(workerPid);
				if (!subreaper || !command || !worker) throw new Error("failed to capture the subreaper process tree");
				cleanupProcesses.push(worker, command, subreaper);
				expect(worker.ppid, "the worker must initially belong to the supervised command").toBe(command.pid);

				const killOnly = (pid: number): number => {
					try {
						process.kill(pid, "SIGKILL");
						return 1;
					} catch {
						return 0;
					}
				};
				const commandSnapshot = { killTree: () => killOnly(command.pid) } as unknown as Process;
				const pendingAdoption = { killTree: () => 0 } as unknown as Process;
				let snapshots = 0;
				let observedAdoption = false;
				const controlledSubreaper = {
					children: (): Process[] => {
						snapshots++;
						if (snapshots === 1) return [commandSnapshot];
						if (subreaper.status() !== ProcessStatus.Running || worker.status() !== ProcessStatus.Running)
							return [];
						if (worker.ppid !== subreaper.pid) return [pendingAdoption];
						observedAdoption = true;
						return [worker];
					},
					killTree: () => killOnly(subreaper.pid),
					terminate: () => Promise.resolve(killOnly(subreaper.pid) > 0),
				} as unknown as Process;
				const nativeFromPid = Process.fromPid.bind(Process);
				const fromPid = spyOn(Process, "fromPid").mockImplementation(pid =>
					pid === child.pid ? controlledSubreaper : nativeFromPid(pid),
				);
				try {
					child.kill(new TimeoutError(1, ""), -1);
					controller.abort("concurrent abort");

					const result = await child.wait({ allowAbort: true });
					expect(result.exitError).toBeInstanceOf(TimeoutError);
					expect(observedAdoption, "the worker must reparent to the live subreaper during cleanup").toBe(true);
					expect(worker.status(), `adopted descendant ${worker.pid} survived cleanup`).not.toBe(
						ProcessStatus.Running,
					);
				} finally {
					fromPid.mockRestore();
				}
			} finally {
				for (const processHandle of cleanupProcesses) processHandle.killTree(9);
			}
		});
	});

	it.skipIf(notLinux)("falls back after the first libc soname is unavailable", async () => {
		const script = createLinuxSubreaperScript(["libc.so.omp-missing", "libc.so.6", "libc.so"]);
		const result = await runSupervisor([], script, [
			process.execPath,
			"-e",
			'process.stdout.write("libc-fallback-ok")',
		]);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toBe("libc-fallback-ok");
	});

	it.skipIf(!linuxMountNamespacesAvailable)("supervises commands without a mounted procfs", async () => {
		const script = `
const mountExit = await Bun.spawn(["mount", "-t", "tmpfs", "tmpfs", "/proc"], { stdout: "ignore", stderr: "inherit" }).exited;
if (mountExit !== 0) throw new Error("failed to hide procfs");
${createLinuxSubreaperScript()}
`;
		const result = await runSupervisor(UNSHARE, script, ["/bin/sh", "-c", "printf procfs-free-ok"]);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toBe("procfs-free-ok");
	});

	it.skipIf(notLinux).each([
		["does not leak supervisor-only BUN_BE_BUN into the command", Bun.env, "unset"],
		["preserves caller-supplied BUN_BE_BUN for the command", { ...Bun.env, BUN_BE_BUN: "1" }, "1"],
	])("%s", async (_name, env, expected) => {
		const result = await exec(["/bin/sh", "-c", `printf %s "\${BUN_BE_BUN-unset}"`], { subreaper: true, env });
		expect(result.stdout).toBe(expected);
	});

	it("clears the timeout timer once the child exits so a fast command does not hold the event loop", async () => {
		// The probe resolves a quick command under a 10 s ptree timeout and must then exit on its own; a pending
		// timeout timer would hold its event loop for the full 10 s.
		const start = performance.now();
		const text = await spawn([process.execPath, `${import.meta.dir}/fixtures/ptree-timeout-probe.ts`], {
			timeout: 15_000,
		}).text();
		expect(text).toContain("probe-done");
		expect(performance.now() - start).toBeLessThan(5_000);
	});

	// Real subprocess timing: the root exits immediately, but its child writes after the legacy 100 ms drain grace
	// and before the 1 s command deadline (or EOF, without one).
	it.skipIf(onWindows).each([1_000, undefined])("keeps reading inherited stdout with timeout %p", async timeout => {
		const result = await exec(["/bin/sh", "-c", "(sleep .2; printf token) &"], {
			timeout,
			allowNonZero: true,
			allowAbort: true,
		});
		expect(result.ok).toBe(true);
		expect(result.stdout).toBe("token");
	});

	it.skipIf(onWindows).each(["text", "blob", "json", "arrayBuffer", "bytes"] as const)(
		"rejects %s when the deadline fires after the root exits",
		async outputMethod => {
			using child = spawn(["/bin/sh", "-c", `sleep 30 2>/dev/null & printf '"token"'`], {
				detached: true,
				timeout: 250,
			});
			expect(await rejection(child[outputMethod]())).toBeInstanceOf(TimeoutError);
		},
	);

	// POSIX: a detached group outlives its leader. Windows has no process groups, so the retained root handle must
	// anchor the Toolhelp tree walk when the deadline expires.
	it(`terminates a pipe-holding ${onWindows ? "descendant after the Windows root exits" : "detached group past the command deadline"}`, async () => {
		const command = onWindows
			? [process.execPath, `${import.meta.dir}/fixtures/ptree-dead-root-probe.ts`]
			: ["/bin/sh", "-c", "sleep 30 & echo $!"];
		await cleaningOrphan(async report => {
			const result = await exec(command, {
				detached: !onWindows,
				timeout: 250,
				allowNonZero: true,
				allowAbort: true,
			});
			const orphanPid = Number.parseInt(result.stdout.trim(), 10);
			report(orphanPid);
			expect(result.exitError).toBeInstanceOf(TimeoutError);
			expect(await runningAfter(orphanPid, 500)).toBe(false);
		});
	});

	it.skipIf(onWindows)("throws NonZeroExitError by default when the child exits nonzero", async () => {
		expect(await rejection(exec(["sh", "-c", "exit 3"]))).toBeInstanceOf(NonZeroExitError);
	});

	// The root exits at once but the background sleep inherits the pipe, so an EOF-based read would stall for the
	// orphan's lifetime. A nonzero exit must key its grace on the raw process exit, not on normalization that awaits
	// the stderr drain.
	it.skipIf(onWindows).each([
		["stdout", "sleep 30 & echo $!", 0],
		["stderr", "sleep 30 >&2 & echo $!", 0],
		["stderr through a nonzero exit", "sleep 30 >&2 & echo $!; exit 1", 1],
	])("completes when an orphan holds %s past the root's exit", async (_name, script, exitCode) => {
		await cleaningOrphan(async report => {
			const start = performance.now();
			const result = await exec(["sh", "-c", script], { timeout: 1_000, allowNonZero: true, allowAbort: true });
			report(Number.parseInt(result.stdout.trim(), 10));
			expect(result.stdout).toMatch(/^\d+\n$/);
			expect(result.exitCode).toBe(exitCode);
			expect(performance.now() - start).toBeLessThan(5_000);
		});
	});

	it.skipIf(onWindows)("applies the deadline when the root exited before the timeout was attached", async () => {
		// Under load Bun can reap the root before spawn() returns, so attachTimeout() sees `proc.killed`; the orphan
		// still holds stdout and only the deadline's cutoff ends the read.
		const proc = Bun.spawn(["sh", "-c", "sleep 30 & echo token $!"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		await proc.exited;
		expect(proc.killed).toBe(true);
		await cleaningOrphan(async report => {
			const child = new ChildProcess(proc, false);
			child.attachTimeout(250);
			const text = await child.nothrow().text();
			const match = /^token (\d+)$/.exec(text.trim());
			report(match ? Number.parseInt(match[1], 10) : undefined);
			expect(match, `stdout was: ${text}`).not.toBeNull();
		});
	});

	it.skipIf(onWindows)("preserves the timeout reason when nonzero normalization waits for stderr", async () => {
		// The deadline kills the detached group while exit normalization awaits the drain; the timeout outranks exit 7.
		const run = exec(["/bin/sh", "-c", "sleep 30 >&2 & exit 7"], {
			detached: true,
			timeout: 250,
			allowNonZero: true,
		});
		expect(await rejection(run)).toBeInstanceOf(TimeoutError);
	});

	it.skipIf(onWindows)(
		"bounds post-exit drain across stdout and stderr on detached non-subreaper spawns while preserving real exit code and killing helpers",
		async () => {
			await withTempDir(async dir => {
				// 1. Helper holds ONLY stderr open on exit 23
				const stderrSentinel = path.join(dir, "stderr-helper.txt");
				const t1 = Date.now();
				const cp1 = spawn(
					[
						"/bin/sh",
						"-c",
						`(trap '' TERM; sleep 0.5 && echo lived > ${JSON.stringify(stderrSentinel)}) >/dev/null & echo err-msg >&2; exit 23`,
					],
					{ detached: true, subreaper: false, descendantDrainMs: 120 },
				);
				expect(await cp1.exited).toBe(23);
				expect(cp1.peekStderr()).toContain("err-msg");
				expect(Date.now() - t1).toBeLessThan(450);
				await Bun.sleep(550);
				expect(await Bun.file(stderrSentinel).exists()).toBe(false);

				// 2. wait() with helper holding ONLY stdout open (stderr closes immediately)
				const stdoutSentinel = path.join(dir, "stdout-helper.txt");
				const t2 = Date.now();
				const cp2 = spawn(
					[
						"/bin/sh",
						"-c",
						`(trap '' TERM; sleep 0.5 && echo lived > ${JSON.stringify(stdoutSentinel)}) 2>/dev/null & echo out-ok; exit 0`,
					],
					{ detached: true, subreaper: false, descendantDrainMs: 120 },
				);
				const res2 = await cp2.wait({ allowNonZero: true });
				expect(res2.exitCode).toBe(0);
				expect(res2.stdout).toContain("out-ok");
				expect(Date.now() - t2).toBeLessThan(450);
				await Bun.sleep(550);
				expect(await Bun.file(stdoutSentinel).exists()).toBe(false);

				// 3. wait() with stderr closing 40ms into the drain while stdout stays open
				const mixedSentinel = path.join(dir, "mixed-helper.txt");
				const t3 = Date.now();
				const cp3 = spawn(
					[
						"/bin/sh",
						"-c",
						`(trap '' TERM; sleep 0.04) >/dev/null & (trap '' TERM; sleep 0.5 && echo lived > ${JSON.stringify(mixedSentinel)}) 2>/dev/null & echo mixed-ok; exit 0`,
					],
					{ detached: true, subreaper: false, descendantDrainMs: 120 },
				);
				const res3 = await cp3.wait({ allowNonZero: true });
				expect(res3.exitCode).toBe(0);
				expect(res3.stdout).toContain("mixed-ok");
				expect(Date.now() - t3).toBeLessThan(450);
				await Bun.sleep(550);
				expect(await Bun.file(mixedSentinel).exists()).toBe(false);

				// 4. Streaming readStdout() with exit 23 and stdout-only helper
				const streamSentinel = path.join(dir, "stream-helper.txt");
				const t4 = Date.now();
				const cp4 = spawn(
					[
						"/bin/sh",
						"-c",
						`(trap '' TERM; sleep 0.5 && echo lived > ${JSON.stringify(streamSentinel)}) 2>/dev/null & echo stream-ok; exit 23`,
					],
					{ detached: true, subreaper: false, descendantDrainMs: 120 },
				);
				let streamed = "";
				const dec = new TextDecoder();
				const readP = cp4.readStdout(chunk => {
					streamed += dec.decode(chunk, { stream: true });
				});
				expect(await cp4.exited).toBe(23);
				await Promise.all([readP, cp4.stderrDone]);
				expect(streamed).toContain("stream-ok");
				expect(Date.now() - t4).toBeLessThan(450);
				await Bun.sleep(550);
				expect(await Bun.file(streamSentinel).exists()).toBe(false);

				// 5. Late readStdout() registered after the post-exit drain deadline preserves ready stdout, expires immediately, and kills helper
				const lateSentinel = path.join(dir, "late-helper.txt");
				const cp5 = spawn(
					[
						"/bin/sh",
						"-c",
						`(trap '' TERM; sleep 0.6 && echo lived > ${JSON.stringify(lateSentinel)}) 2>/dev/null & printf late-ok; exit 0`,
					],
					{ detached: true, subreaper: false, descendantDrainMs: 60 },
				);
				expect(await cp5.exited).toBe(0);
				await Bun.sleep(140);
				const tLate = performance.now();
				let lateOut = "";
				const lateDec = new TextDecoder();
				await cp5.readStdout(chunk => {
					lateOut += lateDec.decode(chunk, { stream: true });
				});
				lateOut += lateDec.decode();
				expect(lateOut).toBe("late-ok");
				expect(performance.now() - tLate).toBeLessThan(60);
				await Bun.sleep(550);
				expect(await Bun.file(lateSentinel).exists()).toBe(false);

				// 6. Late readStdout(), wait(), and bytes() after deadline with NO descendants preserve ready stdout
				for (const mode of ["readStdout", "wait", "bytes"] as const) {
					const cpNoHelper = spawn(["/bin/sh", "-c", "printf normal-output; exit 0"], {
						detached: true,
						subreaper: false,
						descendantDrainMs: 40,
					});
					expect(await cpNoHelper.exited).toBe(0);
					await Bun.sleep(100);
					if (mode === "readStdout") {
						let out = "";
						const d = new TextDecoder();
						await cpNoHelper.readStdout(c => {
							out += d.decode(c, { stream: true });
						});
						out += d.decode();
						expect(out).toBe("normal-output");
					} else if (mode === "wait") {
						const r = await cpNoHelper.wait();
						expect(r.stdout).toBe("normal-output");
					} else {
						const b = await cpNoHelper.bytes();
						expect(new TextDecoder().decode(b)).toBe("normal-output");
					}
				}

				// 7. Backward wall-clock jump (Date.now) does not extend the monotonic post-exit drain deadline.
				//    Use detached:false with a finite-lived inherited stdout holder (portable across macOS/Linux without setsid)
				//    so the holder remains alive when the late reader starts.
				const holderPidFile = path.join(dir, "clock-holder.pid");
				const cpClock = spawn(
					[
						"/bin/sh",
						"-c",
						`(sh -c 'echo $$ > ${JSON.stringify(holderPidFile)}; sleep 0.6' </dev/null 2>/dev/null) & printf clock-ok; exit 0`,
					],
					{ detached: false, subreaper: false, descendantDrainMs: 50 },
				);
				expect(await cpClock.exited).toBe(0);
				await Bun.sleep(130);
				const holderPid = Number.parseInt(
					(
						await Bun.file(holderPidFile)
							.text()
							.catch(() => "")
					).trim(),
					10,
				);
				expect(holderPid).toBeGreaterThan(1);
				// Confirm the stdout holder is still alive when the late reader starts
				expect(() => process.kill(holderPid, 0)).not.toThrow();
				const realDateNow = Date.now;
				const dateNowSpy = spyOn(Date, "now").mockImplementation(() => realDateNow() - 10_000);
				try {
					const tClock = performance.now();
					let clockOut = "";
					const d = new TextDecoder();
					await cpClock.readStdout(c => {
						clockOut += d.decode(c, { stream: true });
					});
					clockOut += d.decode();
					expect(clockOut).toBe("clock-ok");
					expect(performance.now() - tClock).toBeLessThan(60);
				} finally {
					dateNowSpy.mockRestore();
					try {
						process.kill(holderPid, "SIGKILL");
					} catch {}
				}

				// 8. Standalone one-shot caller awaiting wait() kills closed-pipe same-group helpers before exiting
				const closedPipeSentinel = path.join(dir, "closed-pipe-helper.txt");
				const oneShotScript = path.join(dir, "one-shot-wait.ts");
				await Bun.write(
					oneShotScript,
					`import { spawn } from ${JSON.stringify(path.join(import.meta.dir, "../src/ptree.ts"))};
const cp = spawn(
	["/bin/sh", "-c", ${JSON.stringify(`(trap '' TERM; sleep 0.5 && echo lived > ${JSON.stringify(closedPipeSentinel)}) </dev/null >/dev/null 2>&1 & printf root-ok; exit 0`)}],
	{ detached: true, subreaper: false, descendantDrainMs: 120 },
);
const res = await cp.wait();
process.stdout.write(res.stdout + ":" + res.exitCode);
`,
				);
				const caller = Bun.spawn([process.execPath, oneShotScript], { stdout: "pipe", stderr: "pipe" });
				const [callerExit, callerOut] = await Promise.all([caller.exited, new Response(caller.stdout).text()]);
				expect(callerExit).toBe(0);
				expect(callerOut).toBe("root-ok:0");
				await Bun.sleep(550);
				expect(await Bun.file(closedPipeSentinel).exists()).toBe(false);

				// 9. Closed-pipe descendant settlement honors both command timeout and AbortSignal
				for (const kind of ["timeout", "abort"] as const) {
					const cutSentinel = path.join(dir, `closed-pipe-${kind}.txt`);
					const ac = new AbortController();
					const tCut = performance.now();
					const cpCut = spawn(
						[
							"/bin/sh",
							"-c",
							`(trap '' TERM; sleep 0.4 && echo lived > ${JSON.stringify(cutSentinel)}) </dev/null >/dev/null 2>&1 & printf cut-ok; exit 0`,
						],
						{
							detached: true,
							subreaper: false,
							descendantDrainMs: 750,
							...(kind === "timeout" ? { timeout: 150 } : { signal: ac.signal }),
						},
					);
					const abortTimer = kind === "abort" ? setTimeout(() => ac.abort("stop-drain"), 150) : undefined;
					let caught: unknown;
					try {
						await cpCut.wait();
					} catch (err) {
						caught = err;
					} finally {
						if (abortTimer) clearTimeout(abortTimer);
					}
					expect(performance.now() - tCut).toBeLessThan(500);
					if (kind === "timeout") {
						expect(caught).toBeInstanceOf(TimeoutError);
					} else {
						expect(caught).toBeInstanceOf(AbortError);
					}
					await Bun.sleep(450);
					expect(await Bun.file(cutSentinel).exists()).toBe(false);
				}

				// 10. A late abort after drain settlement (natural exit, closed-stdio expiry, and pipe-holding expiry) must not fail a completed wait()
				for (const mode of ["natural", "expired", "expired-piped"] as const) {
					const acLate = new AbortController();
					const helperSleep = mode === "natural" ? "0.04" : "0.5";
					const drainBudget = mode === "natural" ? 300 : 60;
					const cmd =
						mode === "expired-piped"
							? `(trap '' TERM; sleep ${helperSleep}) </dev/null & printf finished; exit 0`
							: `(trap '' TERM; sleep ${helperSleep}) </dev/null >/dev/null 2>&1 & printf finished; exit 0`;
					const cpLateAbort = spawn(["/bin/sh", "-c", cmd], {
						detached: true,
						subreaper: false,
						descendantDrainMs: drainBudget,
						signal: acLate.signal,
					});
					const waitP = cpLateAbort.wait({ allowAbort: true });
					void cpLateAbort.exited.then(() =>
						cpLateAbort.drainDone.then(() => {
							acLate.abort("too-late");
						}),
					);
					const resLate = await waitP;
					expect(resLate.stdout).toBe("finished");
					expect(resLate.exitCode).toBe(0);
					expect(resLate.ok).toBe(true);
					expect(resLate.exitError).toBeUndefined();
					expect(cpLateAbort.exitReason).toBeUndefined();
				}

				// 11. Aborting closed-stdio drain after a signal-terminated leader kills descendants and reports AbortError
				{
					const sigSentinel = path.join(dir, "signal-drain-abort.txt");
					const acSig = new AbortController();
					const cpSig = spawn(
						[
							"/bin/sh",
							"-c",
							`(trap '' TERM; sleep 0.25; echo survived > "$1") </dev/null >/dev/null 2>&1 & kill -TERM $$`,
							"_",
							sigSentinel,
						],
						{ detached: true, subreaper: false, descendantDrainMs: 2500, signal: acSig.signal },
					);
					const tSig = performance.now();
					let sigAbortTimer: ReturnType<typeof setTimeout> | undefined;
					void cpSig.exited
						.catch(() => {})
						.then(() => {
							sigAbortTimer = setTimeout(() => acSig.abort("cancel-after-signal"), 30);
						});
					let caught: unknown;
					try {
						await cpSig.wait();
					} catch (err) {
						caught = err;
					} finally {
						if (sigAbortTimer) clearTimeout(sigAbortTimer);
					}
					expect(performance.now() - tSig).toBeLessThan(600);
					expect(caught).toBeInstanceOf(AbortError);
					await Bun.sleep(350);
					expect(await Bun.file(sigSentinel).exists()).toBe(false);
				}
			});
		},
		30_000,
	);
});

describe.skipIf(notLinux)("ptree subreaper stop", () => {
	async function readPid(pidFile: string): Promise<number> {
		const deadline = Date.now() + 10_000;
		while (Date.now() < deadline) {
			const pid = Number.parseInt(
				await Bun.file(pidFile)
					.text()
					.catch(() => ""),
				10,
			);
			if (pid > 0) return pid;
			await Bun.sleep(10);
		}
		throw new Error("command never wrote its pid");
	}
	const stopError = () => new AbortError(new Error("stop"), "");

	it.each([
		["an AbortSignal", (_child: ChildProcess, controller: AbortController) => controller.abort()],
		["dispose", (child: ChildProcess) => child[Symbol.dispose]()],
		["a graceful kill", (child: ChildProcess) => child.kill(stopError(), 500)],
		["a hard kill", (child: ChildProcess) => child.kill(stopError(), -1)],
	] as const)(
		"ends a descendant that ignores SIGTERM on %s",
		async (_name, stop) => {
			// An ignored SIGTERM disposition survives exec: only the stop's SIGKILL ends them, and only while the
			// subreaper still holds the orphaned child.
			await withTempDir(dir =>
				cleaningOrphan(async report => {
					const pidFile = path.join(dir, "pid");
					const controller = new AbortController();
					const child = spawn(["/bin/sh", "-c", `trap "" TERM; sleep 3600 & echo $! > '${pidFile}'; wait`], {
						subreaper: true,
						signal: controller.signal,
					});
					const outcome = child.wait().then(
						() => new Error("run finished without the stop"),
						(error: unknown) => error,
					);
					const orphanPid = await readPid(pidFile);
					report(orphanPid);
					const stoppedAt = Date.now();
					stop(child, controller);
					expect(await outcome).toBeInstanceOf(AbortError);
					expect(await runningAfter(orphanPid, 2_000)).toBe(false);
					expect(Date.now() - stoppedAt).toBeLessThan(10_000);
				}),
			);
		},
		30_000,
	);

	// Only a stop with a grace period can promise the handler runs: a zero grace races SIGKILL against the trap.
	it("gives the command its SIGTERM before the hard kill on an AbortSignal", async () => {
		await withTempDir(async dir => {
			const pidFile = path.join(dir, "pid");
			const marker = path.join(dir, "cleaned");
			const controller = new AbortController();
			const child = spawn(
				[
					"/bin/sh",
					"-c",
					`trap 'echo cleaned > "${marker}"; exit 0' TERM; echo $$ > '${pidFile}'; sleep 3600 & wait`,
				],
				{ subreaper: true, signal: controller.signal },
			);
			const outcome = rejection(child.wait());
			await readPid(pidFile);
			controller.abort();
			expect(await outcome).toBeInstanceOf(AbortError);
			expect(await Bun.file(marker).text()).toBe("cleaned\n");
		});
	}, 30_000);

	it.each([
		[
			"its signal is already aborted",
			(cmd: string[], env: Record<string, string | undefined>) =>
				spawn(cmd, { subreaper: true, env, signal: AbortSignal.abort() }),
		],
		[
			"it is killed before the subreaper launches it",
			(cmd: string[], env: Record<string, string | undefined>) => {
				const child = spawn(cmd, { subreaper: true, env });
				child.kill(stopError());
				return child;
			},
		],
	] as const)(
		"never runs the command when %s",
		async (_name, start) => {
			// The subreaper has no child yet, so the stop must end it before it launches the command. A preload holds
			// the subreaper's Bun until the stop has been issued, so a loaded runner cannot let the command start first.
			await withTempDir(async dir => {
				const marker = path.join(dir, "ran");
				const go = path.join(dir, "go");
				const gate = path.join(dir, "gate.ts");
				await Bun.write(
					gate,
					`import { existsSync } from "node:fs";\nconst until = Date.now() + 10_000;\nwhile (!existsSync(${JSON.stringify(go)}) && Date.now() < until) Bun.sleepSync(5);\n`,
				);
				const child = start(["/bin/sh", "-c", `echo ran > '${marker}'; sleep 5`], {
					...Bun.env,
					BUN_OPTIONS: `--preload=${gate}`,
				});
				await Bun.write(go, "");
				expect(await rejection(child.wait())).toBeInstanceOf(AbortError);
				// No event marks "it never wrote", so give an escaped command real time to write before checking.
				await Bun.sleep(100);
				expect(await fs.exists(marker)).toBe(false);
			});
		},
		30_000,
	);

	it.each([
		["the command exits on SIGTERM", false],
		["a hard kill ends the grace period", true],
	] as const)(
		"lets the caller's process exit once the stop is over when %s",
		async (_name, escalate) => {
			// The stop runs in a fresh Bun process with a 10 s grace period; once wait() settled, nothing may keep that
			// process alive. For the hard kill the command ignores SIGTERM, so only the hard kill ends the grace.
			await withTempDir(async dir => {
				const pidFile = path.join(dir, "pid");
				const script = path.join(dir, "stop.ts");
				const onTerm = escalate ? `trap "" TERM` : `trap 'exit 0' TERM`;
				await Bun.write(
					script,
					`import { AbortError, spawn } from ${JSON.stringify(path.join(import.meta.dir, "../src/ptree.ts"))};
const child = spawn(["/bin/sh", "-c", ${JSON.stringify(`${onTerm}; echo $$ > '${pidFile}'; sleep 3600 & wait`)}], { subreaper: true });
const outcome = child.wait().catch(() => {});
while (!(await Bun.file(${JSON.stringify(pidFile)}).text().catch(() => ""))) await Bun.sleep(10);
child.kill(new AbortError(new Error("stop"), ""), 10_000);
${escalate ? `await Bun.sleep(50); child.kill(new AbortError(new Error("stop"), ""), -1);` : ""}
await outcome;
console.log("settled");
`,
				);
				const caller = Bun.spawn([process.execPath, script], { stdout: "pipe", stderr: "inherit" });
				const reader = caller.stdout.getReader();
				let output = "";
				while (!output.includes("settled")) {
					const chunk = await reader.read();
					if (chunk.done) break;
					output += new TextDecoder().decode(chunk.value);
				}
				const settledAt = Date.now();
				reader.releaseLock();
				expect(output).toContain("settled");
				expect(await caller.exited).toBe(0);
				expect(Date.now() - settledAt).toBeLessThan(3_000);
			});
		},
		60_000,
	);

	it.skipIf(notLinux)(
		"kills pgrp helpers and fails closed on surviving setsid helpers when procfs discovery fails",
		async () => {
			await withTempDir(async dir => {
				const pgrpSentinel = path.join(dir, "pgrp-lived.txt");
				const setsidPidFile = path.join(dir, "setsid.pid");
				const brokenProcScript = createLinuxSubreaperScript().replaceAll('"/proc/"', '"/nonexistent-proc-dir/"');
				try {
					// Non-setsid helper is still killed via kill(-child.pid, 9) even when /proc fails
					const pgrpProc = Bun.spawn([process.execPath, "-e", brokenProcScript], {
						env: {
							...Bun.env,
							BUN_BE_BUN: "1",
							OMP_PTREE_SUBREAPER_COMMAND: JSON.stringify([
								"/bin/sh",
								"-c",
								`(trap '' TERM; sleep 0.6 && echo lived > ${JSON.stringify(pgrpSentinel)}) >/dev/null 2>&1 & exit 0`,
							]),
							OMP_PTREE_SUBREAPER_DRAIN_MS: "80",
						},
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					});
					expect(await pgrpProc.exited).toBe(0);
					await Bun.sleep(750);
					expect(await Bun.file(pgrpSentinel).exists()).toBe(false);

					// Session-detached helper that cannot be discovered without /proc forces nonzero exit (fail closed)
					const setsidProc = Bun.spawn([process.execPath, "-e", brokenProcScript], {
						env: {
							...Bun.env,
							BUN_BE_BUN: "1",
							OMP_PTREE_SUBREAPER_COMMAND: JSON.stringify([
								"/bin/sh",
								"-c",
								`setsid sh -c 'echo $$ > ${JSON.stringify(setsidPidFile)}; sleep 5' </dev/null >/dev/null 2>&1 & sleep 0.05; exit 0`,
							]),
							OMP_PTREE_SUBREAPER_DRAIN_MS: "80",
						},
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					});
					const [setsidExit, setsidStderr] = await Promise.all([
						setsidProc.exited,
						new Response(setsidProc.stderr).text(),
					]);
					expect(setsidExit).toBe(1);
					expect(setsidStderr).toContain("failed to terminate lingering descendants");
				} finally {
					const rawPid = await Bun.file(setsidPidFile)
						.text()
						.catch(() => "");
					const pid = Number.parseInt(rawPid.trim(), 10);
					if (pid > 1) {
						try {
							process.kill(pid, "SIGKILL");
						} catch {}
					}
				}
			});
		},
	);

	it.skipIf(onWindows)(
		"kills SIGINT-ignoring descendants in a non-subreaper detached group after the leader exits on SIGINT",
		async () => {
			await withTempDir(async dir => {
				const helperScript = path.join(dir, "helper.sh");
				const helperPidFile = path.join(dir, "helper.pid");
				const leaderSigFile = path.join(dir, "leader.sig");
				const readyFile = path.join(dir, "ready");
				try {
					await fs.writeFile(
						helperScript,
						`trap '' INT TERM\necho $$ > ${JSON.stringify(helperPidFile)}\nexec sleep 15\n`,
						"utf8",
					);
					const leaderCmd = `trap 'echo SIGINT > ${JSON.stringify(leaderSigFile)}; exit 130' INT; trap 'echo SIGTERM > ${JSON.stringify(leaderSigFile)}; exit 143' TERM; /bin/sh ${JSON.stringify(helperScript)} </dev/null >/dev/null 2>&1 & while [ ! -s ${JSON.stringify(helperPidFile)} ]; do sleep 0.01; done; echo ready > ${JSON.stringify(readyFile)}; sleep 15`;
					const cp = spawn(["/bin/sh", "-c", leaderCmd], {
						detached: true,
						subreaper: false,
						descendantDrainMs: 100,
					});
					const deadline = Date.now() + 3000;
					while (!(await Bun.file(readyFile).exists()) && Date.now() < deadline) {
						await Bun.sleep(10);
					}
					expect(await Bun.file(readyFile).exists()).toBe(true);
					const helperPid = Number.parseInt((await Bun.file(helperPidFile).text()).trim(), 10);
					expect(helperPid).toBeGreaterThan(1);
					expect(helperPid).not.toBe(cp.pid);
					expect(processInfo([helperPid]).map(p => p.pid)).toEqual([helperPid]);

					cp.kill(new AbortError("steer", ""), 120, "SIGINT");
					await cp.wait({ allowAbort: true });

					expect((await Bun.file(leaderSigFile).text()).trim()).toBe("SIGINT");

					// The SIGINT/SIGTERM-ignoring descendant must be hard-killed by the group SIGKILL sweep.
					// Native `processInfo` excludes exited and zombie processes without swallowing probe errors.
					const stopDeadline = Date.now() + 1000;
					while (processInfo([helperPid]).length > 0 && Date.now() < stopDeadline) {
						await Bun.sleep(20);
					}
					expect(processInfo([helperPid])).toEqual([]);
				} finally {
					const rawPid = await Bun.file(helperPidFile)
						.text()
						.catch(() => "");
					const pid = Number.parseInt(rawPid.trim(), 10);
					if (pid > 1) {
						try {
							process.kill(pid, "SIGKILL");
						} catch {}
					}
				}
			});
		},
	);
});
