import { describe, expect, it, spyOn } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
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

	// Holds a subreaper at its launch, inside its Bun.spawn just before it forks the command, until `release()`.
	async function holdAtLaunch(dir: string) {
		const preload = path.join(dir, "hold-launch.ts");
		const reached = path.join(dir, "reached");
		const release = path.join(dir, "release-launch");
		const launched = path.join(dir, "launched");
		await Bun.write(
			preload,
			`import * as fs from "node:fs";
const spawn = Bun.spawn;
Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
	fs.writeFileSync(${JSON.stringify(reached)}, "");
	while (!fs.existsSync(${JSON.stringify(release)})) Bun.sleepSync(2);
	const child = spawn(...args);
	fs.writeFileSync(${JSON.stringify(launched)}, "");
	return child;
}) as typeof Bun.spawn;
`,
		);
		return {
			env: { ...Bun.env, BUN_OPTIONS: `--preload ${preload}` },
			reached: async () => {
				const deadline = Date.now() + 10_000;
				while (!existsSync(reached)) {
					if (Date.now() > deadline) throw new Error("the subreaper never reached its launch");
					await Bun.sleep(5);
				}
			},
			release: () => writeFileSync(release, ""),
			launched: () => existsSync(launched),
		};
	}

	// The process group and session of the Linux process `pid`, from /proc.
	function groupOf(pid: number): { pgrp: number; session: number } | undefined {
		let stat: string;
		try {
			stat = readFileSync(`/proc/${pid}/stat`, "latin1");
		} catch {
			return undefined;
		}
		// After the name, which is in parentheses: state, ppid, pgrp, session.
		const [, , pgrp, session] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		return { pgrp: Number(pgrp), session: Number(session) };
	}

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
			// Leaving the hold, the preload writes `passed`, so a subreaper that has exited without writing it never
			// reached its launch.
			await withTempDir(async dir => {
				const marker = path.join(dir, "ran");
				const go = path.join(dir, "go");
				const passed = path.join(dir, "passed");
				const gate = path.join(dir, "gate.ts");
				await Bun.write(
					gate,
					`import { existsSync, writeFileSync } from "node:fs";\nconst until = Date.now() + 10_000;\nwhile (!existsSync(${JSON.stringify(go)}) && Date.now() < until) Bun.sleepSync(5);\nwriteFileSync(${JSON.stringify(passed)}, "");\n`,
				);
				const child = start(["/bin/sh", "-c", `echo ran > '${marker}'; sleep 5`], {
					...Bun.env,
					BUN_OPTIONS: `--preload=${gate}`,
				});
				await Bun.write(go, "");
				// wait() settles once the subreaper has exited, and a subreaper writes `passed` before it can launch
				// anything, so both checks are final.
				expect(await rejection(child.wait())).toBeInstanceOf(AbortError);
				expect(await fs.exists(passed)).toBe(false);
				expect(await fs.exists(marker)).toBe(false);
			});
		},
		30_000,
	);

	it("ends a command the subreaper launches when another process resumes it between the freeze and the kill", async () => {
		// The subreaper is held at its launch, so the stop finds no child, freezes it, finds none again, and kills it.
		// A third process resumes the subreaper after the native kill has listed its descendants and before it signals
		// them: the subreaper forks the command, and the kill then signals as native signal_tree does with that list,
		// the group the subreaper leads (if it leads one) and then the subreaper. This is the window the original
		// defect opens too: a fork in progress at the freeze adds its child after the kill's list. Only the group
		// signal reaches the command; Linux delivers it to a child a fork in progress adds. That native killTree
		// signals the group is tested on its own below, without a stand-in.
		await withTempDir(async dir => {
			const seen = new Map<number, Process>();
			let subreaperPid: number | undefined;
			try {
				const hold = await holdAtLaunch(dir);
				const child = spawn(["/bin/sh", "-c", "exec sleep 3600"], { subreaper: true, env: hold.env });
				subreaperPid = child.pid;
				await hold.reached();
				const subreaper = Process.fromPid(child.pid);
				if (!subreaper) throw new Error("failed to open the subreaper");
				let resumed = false;
				const resumedBeforeTheKill = {
					pid: subreaper.pid,
					children: () => subreaper.children(),
					status: () => subreaper.status(),
					killTree: (signal?: number) => {
						if (signal !== 9 || resumed) return subreaper.killTree(signal);
						resumed = true;
						const leadsGroup = groupOf(subreaper.pid)?.pgrp === subreaper.pid;
						hold.release();
						process.kill(subreaper.pid, "SIGCONT");
						const deadline = Date.now() + 10_000;
						while (subreaper.children().length === 0 && Date.now() < deadline) Bun.sleepSync(2);
						for (const command of subreaper.children()) seen.set(command.pid, command);
						if (leadsGroup) process.kill(-subreaper.pid, "SIGKILL");
						process.kill(subreaper.pid, "SIGKILL");
						return 1;
					},
				} as unknown as Process;
				const nativeFromPid = Process.fromPid.bind(Process);
				const fromPid = spyOn(Process, "fromPid").mockImplementation(pid =>
					pid === child.pid ? resumedBeforeTheKill : nativeFromPid(pid),
				);
				try {
					child.kill(stopError(), -1);
					expect(await rejection(child.wait())).toBeInstanceOf(AbortError);
				} finally {
					fromPid.mockRestore();
					hold.release();
				}
				expect(resumed, "the stop must kill the childless subreaper").toBe(true);
				expect(seen.size, "the resumed subreaper must launch the command").toBeGreaterThan(0);
				for (const command of seen.values()) {
					expect(await runningAfter(command.pid, 2_000), `command ${command.pid} survived the stop`).toBe(false);
				}
			} finally {
				for (const command of seen.values()) command.killTree(9);
				if (subreaperPid !== undefined) Process.fromPid(subreaperPid)?.killTree(9);
			}
		});
	}, 30_000);

	it("signals a member of the group a process leads that is not its descendant", async () => {
		// Native killTree must signal the group the root leads, not only the root and its descendants: the stop relies
		// on it to reach a command whose fork finished after the kill listed the descendants. The member here is no
		// descendant: the subshell that started it exits, so it is reparented away, but it stays in the root's group.
		// The test waits for that, as the leader's only child is that subshell: while it lives, the member is a
		// grandchild and the descendant walk alone would end it.
		await withTempDir(dir =>
			cleaningOrphan(async report => {
				const pidFile = path.join(dir, "member");
				const leader = spawn(["/bin/sh", "-c", `(sleep 3600 & echo $! > '${pidFile}'); exec sleep 3600`], {
					detached: true,
				});
				try {
					const member = await readPid(pidFile);
					report(member);
					const root = Process.fromPid(leader.pid);
					if (!root) throw new Error("failed to open the group leader");
					const deadline = Date.now() + 10_000;
					while (root.children().length > 0) {
						if (Date.now() > deadline) throw new Error("the subshell that started the member never exited");
						await Bun.sleep(5);
					}
					expect(groupOf(member)?.pgrp, "the member must be in the leader's group").toBe(leader.pid);
					expect(
						readFileSync(`/proc/${member}/stat`, "latin1").split(") ")[1]?.split(" ")[1],
						"the member must have been reparented away from the leader's tree",
					).not.toBe(String(leader.pid));
					root.killTree(9);
					expect(await runningAfter(member, 2_000), "the group member survived killTree").toBe(false);
				} finally {
					leader.kill(stopError(), -1);
					await leader.wait().catch(() => {});
				}
			}),
		);
	}, 30_000);

	it("ends a subreaper whose launch cannot progress, on a hard kill", async () => {
		// Its launching thread is held just before the fork and never released, as a debugger holding that thread
		// would hold it, while the runtime's other threads run on. The stop must not wait for the launch. A real
		// debugger stop needs ptrace from a helper program, so this case holds the thread in a preload instead.
		await withTempDir(async dir => {
			const hold = await holdAtLaunch(dir);
			let subreaperPid: number | undefined;
			try {
				const child = spawn(["/bin/sh", "-c", "exec sleep 3600"], { subreaper: true, env: hold.env });
				subreaperPid = child.pid;
				await hold.reached();
				child.kill(stopError(), -1);
				const settled = await Promise.race([
					rejection(child.wait()),
					Bun.sleep(10_000).then(() => "still waiting after 10 s"),
				]);
				expect(settled).toBeInstanceOf(AbortError);
				expect(hold.launched(), "the held launch must not run").toBe(false);
			} finally {
				if (subreaperPid !== undefined) Process.fromPid(subreaperPid)?.killTree(9);
				hold.release();
			}
		});
	}, 30_000);

	// Only root can start a process as another user.
	it.skipIf(process.getuid?.() !== 0)(
		"runs a command as another user",
		async () => {
			const result = await spawn(["/bin/sh", "-c", "id -u; id -g"], {
				subreaper: true,
				uid: 65534,
				gid: 65534,
			}).wait({ allowNonZero: true });
			expect({ stdout: result.stdout, exitCode: result.exitCode }).toEqual({
				stdout: "65534\n65534\n",
				exitCode: 0,
			});
		},
		30_000,
	);

	it("refuses a subreaper with detached: false", () => {
		expect(() => spawn(["/bin/true"], { subreaper: true, detached: false })).toThrow("subreaper implies detached");
	});

	it("starts a subreaper as the leader of its own process group and session", async () => {
		const child = spawn(["/bin/sh", "-c", "exec sleep 30"], { subreaper: true });
		try {
			expect(groupOf(child.pid)).toEqual({ pgrp: child.pid, session: child.pid });
		} finally {
			child.kill(stopError(), -1);
			await child.wait().catch(() => {});
		}
	});

	it.each([
		["on a graceful kill", undefined],
		["on a hard kill", -1],
	] as const)(
		"ends a subreaper that its own command stopped before it exited, %s",
		async (_name, gracefulMs) => {
			// The command sends SIGSTOP to its parent, the subreaper, and exits. The subreaper has no running child
			// and, while stopped, neither launches nor exits, so a stop that waits for either never ends.
			const child = spawn(["/bin/sh", "-c", 'kill -STOP "$PPID"'], { subreaper: true });
			const subreaper = Process.fromPid(child.pid);
			if (!subreaper) throw new Error("failed to open the subreaper");
			const stateOf = async (pid: number) => {
				const stat = await fs.readFile(`/proc/${pid}/stat`, "latin1").catch(() => "");
				return stat.charAt(stat.lastIndexOf(")") + 2);
			};
			const deadline = Date.now() + 10_000;
			while ((await stateOf(child.pid)) !== "T" || subreaper.children().length > 0) {
				if (Date.now() > deadline) throw new Error("the command never stopped the subreaper");
				await Bun.sleep(5);
			}
			try {
				child.kill(stopError(), gracefulMs);
				const settled = await Promise.race([
					rejection(child.wait()),
					Bun.sleep(10_000).then(() => "still waiting after 10 s"),
				]);
				expect(settled).toBeInstanceOf(AbortError);
				expect(child.proc.signalCode).toBe("SIGKILL");
			} finally {
				subreaper.killTree(9);
			}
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
});
