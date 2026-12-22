import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { TextContent } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import * as sessionProcessesModule from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { BASH_SESSION_ENV, bashSessionTag } from "@oh-my-pi/pi-coding-agent/exec/session-processes";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import * as services from "@oh-my-pi/pi-coding-agent/launch/services";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgLaunchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import * as natives from "@oh-my-pi/pi-natives";
import type { HeldProcess, TaggedProcess } from "@oh-my-pi/pi-natives";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "./fixtures/daemon-harness";
import { assistantMessage, useSessionHarness } from "./helpers/agent-session-8";
import { fileToolSession } from "./helpers/Ucodingagen26";

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Polls real OS process state (a kill or spawn has no event to await), bounded at ~3s. */
async function waitFor(check: () => boolean, what: string): Promise<void> {
	for (let i = 0; i < 300; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`Timed out waiting for ${what}`);
}

describe.skipIf(process.platform === "win32")("AgentSession leftover background processes", () => {
	const harness = useSessionHarness();
	let sessionManager: SessionManager;
	/** Leftover pids a case started, killed after it whatever it asserted. */
	const spawned: number[] = [];
	beforeAll(async () => {
		const scripts = {
			"sleeper.ts": "await Bun.sleep(300_000);\n",
			"parent.ts":
				'Bun.spawn([process.execPath, import.meta.dir + "/sleeper.ts", "sub-child"], { stdio: ["ignore", "ignore", "ignore"] });\nawait Bun.sleep(300_000);\n',
			// As `ovnfs start` does: setsid the daemon and exit. The daemon keeps the inherited tag.
			"daemonize.ts":
				'Bun.spawn([process.execPath, import.meta.dir + "/sleeper.ts", "daemon"], { detached: true, stdio: ["ignore", "ignore", "ignore"] }).unref();\n',
			// service (tagged) -> untagged wrapper (its env stripped, as macOS hides Apple-signed
			// binaries) -> tagged leaf the env scan sees but the tagged chain misses.
			"service-tree.ts":
				"const env: Record<string, string | undefined> = { ...process.env };\n" +
				"const sid = env.OMP_BASH_SESSION;\n" +
				"delete env.OMP_BASH_SESSION;\n" +
				`Bun.spawn(["sh", "-c", \`OMP_BASH_SESSION='\${sid}' '${process.execPath}' \${import.meta.dir}/sleeper.ts svc-leaf >/dev/null 2>&1\`], { env, stdio: ["ignore", "ignore", "ignore"] });\n` +
				"await Bun.sleep(300_000);\n",
		};
		for (const [name, body] of Object.entries(scripts)) await Bun.write(path.join(harness.cwd, name), body);
	});

	/** A session whose agent never continues, with an initially empty service registry. */
	function createSession(
		options: {
			agentKind?: "sub";
			backgroundLifecycle?: ToolSession["backgroundLifecycle"];
			extensionRunner?: ExtensionRunner;
			asyncJobManager?: AsyncJobManager;
		} = {},
	) {
		const manager = SessionManager.inMemory(harness.cwd);
		const settings = Settings.isolated({ "todo.enabled": false });
		const toolSession: ToolSession = {
			cwd: harness.cwd,
			settings,
			hasUI: false,
			backgroundLifecycle: options.backgroundLifecycle ?? "interactive",
			getSessionId: () => manager.getSessionId(),
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
		};
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([]);
		const created = harness.create({
			sessionManager: manager,
			config: {
				settings,
				agentKind: options.agentKind,
				evalToolSession: toolSession,
				extensionRunner: options.extensionRunner,
				asyncJobManager: options.asyncJobManager,
			},
		});
		sessionManager = created.sessionManager;
		vi.spyOn(created.agent, "continue").mockResolvedValue();
		return created.session;
	}

	/** Runs `script` as a bash tool call of the session would: on its shell, tagged with its id. */
	async function runTagged(script: string): Promise<void> {
		const sessionId = sessionManager.getSessionId();
		const result = await bashExecutor.executeBash(script, {
			cwd: harness.cwd,
			sessionKey: sessionId,
			env: { [BASH_SESSION_ENV]: bashSessionTag(sessionId) },
			timeout: 10_000,
		});
		expect(result.exitCode).toBe(0);
	}

	/** What the tracker sees: env-tagged processes plus the externals the session's shells hold. */
	function sessionProcesses() {
		const sessionId = sessionManager.getSessionId();
		const held = bashExecutor.heldShellProcesses(sessionId).map(proc => proc.pid);
		const tag = bashSessionTag(sessionId);
		const tagged = natives.listProcessesWithEnvPrefix(BASH_SESSION_ENV, tag).filter(proc => proc.envValue === tag);
		return [...tagged, ...natives.processInfo(held)];
	}

	/** Waits for the session process whose command ends with `suffix`; it is killed after the test. */
	async function pidOf(suffix: string): Promise<number> {
		let pid = 0;
		await waitFor(() => {
			pid = sessionProcesses().find(proc => proc.command.endsWith(suffix))?.pid ?? 0;
			return pid > 0;
		}, suffix);
		spawned.push(pid);
		return pid;
	}

	/**
	 * Leftovers of every shape. macOS hides the env of Apple-signed binaries, so env-tag cases run bun
	 * children; `/bin/sleep &` on the session's own shell is found through the shell's held pids instead.
	 */
	async function spawnLeftovers() {
		const bun = `'${process.execPath}'`;
		// Orphaned by its `sh` at once: reparented to init/launchd.
		await runTagged(`sh -c "${bun} sleeper.ts plain >/dev/null 2>&1 &"`);
		// The `(cd X && server &)` subshell form, with a descendant of its own.
		await runTagged(`(cd '${harness.cwd}' && ${bun} parent.ts sub >/dev/null 2>&1 &)`);
		await runTagged(`sh -c "nohup ${bun} sleeper.ts nohup >/dev/null 2>&1 &"`);
		await runTagged("/bin/sleep 304 >/dev/null 2>&1 &");
		// The shell's own `nohup` (case B) leaves SIGHUP unmasked: the shell's held pids say it.
		await runTagged("nohup /bin/sleep 305 >/dev/null 2>&1 &");
		return {
			plain: await pidOf("sleeper.ts plain"),
			sub: await pidOf("parent.ts sub"),
			subChild: await pidOf("sub-child"),
			nohup: await pidOf("sleeper.ts nohup"),
			held: await pidOf("/bin/sleep 304"),
			heldNohup: await pidOf("/bin/sleep 305"),
		};
	}

	/** Ends a text-only turn, settles, and returns the leftover reminders persisted so far. */
	async function stopTurn(session: AgentSession): Promise<string[]> {
		const msg = assistantMessage("done");
		session.agent.emitExternalEvent({ type: "message_end", message: msg });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [msg] });
		await session.waitForIdle();
		return sessionManager.getBranch().flatMap(entry => {
			if (entry.type !== "message" || entry.message.role !== "developer") return [];
			const content = Array.isArray(entry.message.content) ? (entry.message.content as TextContent[]) : [];
			return content.flatMap(item =>
				item.type === "text" && item.text.includes("unregistered background process") ? [item.text] : [],
			);
		});
	}

	afterEach(() => {
		// Also whatever still carries the tag: a disposed session's shells stop listing what they held.
		for (const pid of [...spawned.splice(0), ...sessionProcesses().map(proc => proc.pid)]) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	});

	it("reminds once per leftover root and reaps owned families at session end, including nohup", async () => {
		const session = createSession();
		const { plain, sub, subChild, nohup, held, heldNohup } = await spawnLeftovers();

		const [first, ...rest] = await stopTurn(session);
		expect(rest).toEqual([]);
		for (const pid of [plain, sub, held]) expect(first).toContain(`pid ${pid} (&,`);
		for (const pid of [nohup, heldNohup]) expect(first).toContain(`pid ${pid} (nohup,`);
		// A root's descendants belong to it.
		expect(first).not.toContain(`pid ${subChild} `);
		expect(first).toContain("o2ctl services add <name> <pid>");
		expect(first).toContain("survive turns, not session end, including `nohup`");
		expect(first).toMatch(/NEVER adopt or kill\b.*self-managed daemon/);
		expect(await stopTurn(session)).toHaveLength(1);

		await session.dispose();
		const pids = [plain, sub, subChild, held, nohup, heldNohup];
		await waitFor(() => pids.every(pid => !alive(pid)), "all unregistered leftovers to die");
	});

	it.each([undefined, "sub"] as const)(
		"never scans, reminds or reaps under an external host (%s)",
		async agentKind => {
			const session = createSession({ backgroundLifecycle: "externalHost", agentKind });
			const leftovers = await spawnLeftovers();
			const scan = vi.spyOn(sessionProcessesModule, "listLeftoverProcesses");

			expect(await stopTurn(session)).toEqual([]);
			await session.dispose();
			expect(scan).not.toHaveBeenCalled();
			expect(Object.values(leftovers).every(alive)).toBe(true);
		},
	);

	it("does not suggest adopting leftovers as services when service launch is disabled", async () => {
		const session = createSession();
		cfgLaunchEnabled.override(session.settings, false);
		const { plain } = await spawnLeftovers();

		const [reminder] = await stopTurn(session);
		expect(reminder).toContain(`pid ${plain} (&,`);
		expect(reminder).not.toContain("o2ctl services add");
		expect(reminder).toContain("stop it if no longer needed");
		await session.dispose();
	});

	it("leaves service processes out of the reminder and the session-end kill", async () => {
		const session = createSession();
		const { plain, sub, subChild } = await spawnLeftovers();
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([sub]);

		const [reminder] = await stopTurn(session);
		expect(reminder).not.toContain(`pid ${sub} `);
		expect(reminder).toContain(`pid ${plain} `);

		await session.dispose();
		await waitFor(() => !alive(plain), "the unregistered leftover to die");
		expect([alive(sub), alive(subChild)]).toEqual([true, true]);
	});

	it.serial(
		"spares a service adopted during the final scan but reaps the other leftover",
		async () => {
			const listServices = services.listRegisteredServicePids;
			const session = createSession();
			await using _daemon = await IsolatedDaemon.running();
			vi.spyOn(services, "listRegisteredServicePids").mockImplementation(listServices);
			const adopter = fileToolSession(harness.cwd, { getSessionId: () => "adopter" });
			const spawn = () => Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
			const service = spawn();
			const leftover = spawn();
			try {
				const envValue = bashSessionTag(session.sessionId);
				const table = natives.processInfo([service.pid, leftover.pid]).map(proc => ({ ...proc, envValue }));
				let adopted: number[] = [];
				vi.spyOn(natives, "listProcessesWithEnvPrefixAsync")
					.mockResolvedValue(table)
					.mockResolvedValueOnce(table)
					.mockImplementationOnce(async () => {
						const { unit } = await services.adoptService(adopter, "web", service.pid);
						adopted = unit.pids;
						return table;
					});
				const kill = vi.spyOn(natives, "killProcessFamily");
				await session.dispose();
				expect(adopted).toEqual([service.pid]);
				expect(kill).toHaveBeenCalledTimes(1);
				expect(kill).toHaveBeenCalledWith([expect.objectContaining({ pid: leftover.pid })]);
				await withTimeout(leftover.exited, 1000, "unregistered leftover still running");
				expect(leftover.signalCode).toBe("SIGKILL");
				expect(alive(service.pid)).toBe(true);
			} finally {
				service.stdin.end();
				leftover.stdin.end();
				await Promise.all([service.exited, leftover.exited]);
			}
		},
		15_000,
	);

	it("rechecks registrations on /new before reaping the outgoing session's leftovers", async () => {
		const session = createSession();
		await runTagged("nohup /bin/sleep 311 >/dev/null 2>&1 & /bin/sleep 312 >/dev/null 2>&1 &");
		const unregistered = await pidOf("/bin/sleep 311");
		const adopted = await pidOf("/bin/sleep 312");
		const [reminder] = await stopTurn(session);
		expect(reminder).toContain(`pid ${adopted} `);
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([adopted]);

		expect(await session.newSession()).toBe(true);
		await waitFor(() => !alive(unregistered), "the previous session's nohup leftover to die");
		expect(alive(adopted)).toBe(true);
	});

	it("leaves a tagged leaf under an untagged intermediate of a service alone", async () => {
		const session = createSession();
		await runTagged(`'${process.execPath}' service-tree.ts >/dev/null 2>&1 &`);
		const service = await pidOf("service-tree.ts");
		const leaf = await pidOf("sleeper.ts svc-leaf");
		const wrapper = natives.processInfo([leaf])[0]?.ppid ?? 0;
		spawned.push(wrapper);
		expect(wrapper).not.toBe(service);
		vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([service]);

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect(alive(leaf)).toBe(true);
	});

	it("leaves a daemon that detached itself out of the reminder and the session-end kill", async () => {
		const session = createSession();
		await runTagged(`'${process.execPath}' daemonize.ts`);
		const daemon = await pidOf("sleeper.ts daemon");

		expect(await stopTurn(session)).toEqual([]);
		await session.dispose();
		expect(alive(daemon)).toBe(true);
	});

	/** A process of this session's tag for a stubbed scan; pids above 2^31 - 1, which no process can have. */
	function sentinel(n: number, ppid: number, command: string, tagged = true): TaggedProcess {
		return {
			pid: 2 ** 31 + n,
			ppid,
			sid: -1,
			startedAt: Date.now(),
			command,
			ignoresHangup: false,
			stopped: false,
			...(tagged ? { envValue: bashSessionTag(sessionManager.getSessionId()) } : {}),
		};
	}

	/** Registers a running async job whose externals are `pids()`, as the bash tool does; returns what ends it. */
	function registerJob(jobs: AsyncJobManager, pids: () => readonly number[]): () => void {
		const done = Promise.withResolvers<void>();
		jobs.register(
			"bash",
			"watcher",
			async () => {
				await done.promise;
				return "stopped";
			},
			{ process: { command: "while :; do sleep 20; done", cwd: harness.cwd, pids } },
		);
		return () => done.resolve();
	}

	/**
	 * Runs `check` with the process table and pid lookups stubbed, then restores them and `alsoRestore`, ends the job
	 * and disposes the session.
	 */
	async function withStubbedTable(
		jobs: AsyncJobManager,
		endJob: () => void,
		session: AgentSession,
		scan: () => TaggedProcess[],
		lookup: (pids: number[]) => TaggedProcess[],
		check: () => Promise<void>,
		alsoRestore: Array<{ mockRestore(): void }> = [],
	): Promise<void> {
		const spies = [
			vi.spyOn(natives, "listProcessesWithEnvPrefixAsync").mockImplementation(async () => scan()),
			vi.spyOn(natives, "processInfoAsync").mockImplementation(async pids => lookup(pids)),
			...alsoRestore,
		];
		try {
			await check();
		} finally {
			for (const spy of spies) spy.mockRestore();
			endJob();
			await jobs.dispose();
			await session.dispose();
		}
	}

	it("holds back a daemon that escaped a running job's tree until the job ends", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const earlier = sentinel(1, 1, "sleep 306");
		const endJob = registerJob(jobs, () => []);
		// Double-forked out of the job (Chrome's crashpad handler): reparented to init.
		const daemon = { ...sentinel(2, 1, "chrome_crashpad_handler"), startedAt: Date.now() + 1 };
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => [earlier, daemon],
			() => [],
			async () => {
				const [during] = await stopTurn(session);
				expect(during).toContain(`pid ${earlier.pid} (&,`);
				expect(during).not.toContain(`pid ${daemon.pid}`);

				endJob();
				await jobs.waitForAll();
				const [, after, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(after).toContain(`pid ${daemon.pid} (&,`);
				expect(after).not.toContain(`pid ${earlier.pid}`);
			},
		);
	});

	it("leaves out the child a running async job starts while the services are listed", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const shell = 2 ** 31 + 10;
		const old = sentinel(1, shell, "sleep 20");
		const replacement = sentinel(2, shell, "sleep 20");
		const leftover = sentinel(3, 2 ** 31 + 11, "sleep 306");
		let table = [old, leftover];
		let jobPids = [old.pid];
		const endJob = registerJob(jobs, () => jobPids);
		// The watcher's child turns over while the daemon answers: the old one is gone and its replacement runs on.
		const listing = vi.spyOn(services, "listRegisteredServicePids").mockImplementation(async () => {
			table = [replacement, leftover];
			jobPids = [replacement.pid];
			return [];
		});
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => table,
			() => [],
			async () => {
				const [reminder, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(reminder).toContain(`pid ${leftover.pid} (&,`);
				expect(reminder).not.toContain(`pid ${replacement.pid}`);
				expect(reminder).not.toContain(`pid ${old.pid}`);
			},
			[listing],
		);
	});

	it("leaves out a child a running async job starts during the process-table scan", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const child = sentinel(1, 2 ** 31 + 10, "sleep 20");
		const leftover = sentinel(2, 2 ** 31 + 11, "sleep 306");
		let jobPids: number[] = [];
		const endJob = registerJob(jobs, () => jobPids);
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => {
				// The watcher starts its next child while the table is read: the scan sees it, the pids read before it do not.
				jobPids = [child.pid];
				return [child, leftover];
			},
			() => [],
			async () => {
				const [reminder, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(reminder).toContain(`pid ${leftover.pid} (&,`);
				expect(reminder).not.toContain(`pid ${child.pid}`);
			},
		);
	});

	it("leaves out a tagged child under an untagged wrapper a running async job starts during the scan", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		// The job's external is a wrapper the scan cannot see (its env stripped, as macOS hides Apple-signed binaries).
		const wrapper = sentinel(1, 2 ** 31 + 10, "env -i wrapper", false);
		const child = sentinel(2, wrapper.pid, "sleep 20");
		const leftover = sentinel(3, 2 ** 31 + 11, "sleep 306");
		let jobPids: number[] = [];
		const endJob = registerJob(jobs, () => jobPids);
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => {
				// The job starts the wrapper, and the wrapper its tagged child, while the table is read.
				jobPids = [wrapper.pid];
				return [child, leftover];
			},
			pids => (pids.includes(wrapper.pid) ? [wrapper] : []),
			async () => {
				const [reminder, ...rest] = await stopTurn(session);
				expect(rest).toEqual([]);
				expect(reminder).toContain(`pid ${leftover.pid} (&,`);
				expect(reminder).not.toContain(`pid ${child.pid}`);
			},
		);
	});

	it("spares a replacement when the shell releases a held PID during the final lookup", async () => {
		const session = createSession();
		const original = sentinel(1, 1, "original", false);
		const replacement = {
			...original,
			command: "replacement",
			startedAt: original.startedAt + 1,
		} satisfies TaggedProcess;
		const stable = sentinel(2, 1, "still held", false);
		const retained = { pid: stable.pid, detached: true } satisfies HeldProcess;
		let held: HeldProcess[] = [{ pid: original.pid, detached: false }, retained];
		const shells = vi.spyOn(bashExecutor, "heldShellProcesses").mockImplementation(() => held);
		vi.spyOn(natives, "listProcessesWithEnvPrefixAsync").mockResolvedValue([]);
		vi.spyOn(natives, "processInfoAsync")
			.mockResolvedValueOnce([original, stable])
			.mockImplementation(async () => {
				held = [retained];
				return [replacement, stable];
			});
		const kill = vi.spyOn(natives, "killProcessFamily").mockReturnValue(0);
		try {
			await session.dispose();
			expect(kill).toHaveBeenCalledTimes(1);
			expect(kill).toHaveBeenCalledWith([
				expect.objectContaining({ pid: stable.pid, startedAt: stable.startedAt, kind: "nohup" }),
			]);
		} finally {
			shells.mockRestore();
		}
	});

	it("excludes a job's new wrapper published by the event loop during the final scan", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const wrapper = sentinel(1, 1, "env -i wrapper", false);
		const child = sentinel(2, wrapper.pid, "sleep 20");
		const leftover = sentinel(3, 1, "sleep 306");
		let jobPids: number[] = [];
		const endJob = registerJob(jobs, () => jobPids);
		let registered = false;
		const listing = vi.spyOn(services, "listRegisteredServicePids").mockImplementation(async () => {
			registered = true;
			return [];
		});
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => {
				if (!registered) return [leftover];
				queueMicrotask(() => {
					jobPids = [wrapper.pid];
				});
				return [child, leftover];
			},
			pids => (pids.includes(wrapper.pid) ? [wrapper] : []),
			async () => {
				const [reminder] = await stopTurn(session);
				expect(reminder).toContain(`pid ${leftover.pid} (`);
				expect(reminder).not.toContain(`pid ${child.pid} (`);
			},
			[listing],
		);
	});

	it("protects both sides of a job's tree when its PIDs appear during ancestry lookup", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const wrapper = sentinel(1, 1, "env -i wrapper", false);
		const child = sentinel(2, wrapper.pid, "sleep 20");
		const parent = sentinel(3, 1, "parent");
		const intermediate = sentinel(4, parent.pid, "sh", false);
		const external = sentinel(5, intermediate.pid, "watcher", false);
		const leftover = sentinel(6, 1, "sleep 306");
		const service = sentinel(7, 1, "service", false);
		let jobPids: number[] = [];
		const endJob = registerJob(jobs, () => jobPids);
		const listing = vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([service.pid]);
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => [child, parent, leftover],
			pids => {
				if (pids.includes(service.pid)) {
					queueMicrotask(() => {
						jobPids = [wrapper.pid, external.pid];
					});
				}
				return [wrapper, intermediate, external, service].filter(proc => pids.includes(proc.pid));
			},
			async () => {
				const [reminder] = await stopTurn(session);
				expect(reminder).toContain(`pid ${leftover.pid} (`);
				expect(reminder).not.toContain(`pid ${child.pid} (`);
				expect(reminder).not.toContain(`pid ${parent.pid} (`);
			},
			[listing],
		);
	});

	it("protects a service's tagged parent and a job's tagged child on the final registry read", async () => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const parent = sentinel(1, 1, "parent");
		const service = sentinel(2, parent.pid, "web", false);
		const wrapper = sentinel(3, 1, "wrapper", false);
		const child = sentinel(4, wrapper.pid, "child");
		const leftover = sentinel(5, 1, "unmanaged");
		let jobPids: number[] = [];
		const endJob = registerJob(jobs, () => jobPids);
		const listing = vi
			.spyOn(services, "listRegisteredServicePids")
			.mockResolvedValueOnce([])
			.mockImplementation(async () => {
				jobPids = [wrapper.pid];
				return [service.pid];
			});
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => [parent, child, leftover],
			pids => [wrapper, service].filter(proc => pids.includes(proc.pid)),
			async () => {
				const [reminder] = await stopTurn(session);
				expect(reminder).toContain(`pid ${leftover.pid} (`);
				expect(reminder).not.toContain(`pid ${parent.pid} (`);
				expect(reminder).not.toContain(`pid ${child.pid} (`);
			},
			[listing],
		);
	});

	it("leaves families alone if new services appear on both registry rechecks", async () => {
		const session = createSession();
		const first = sentinel(1, 1, "first");
		const second = sentinel(2, 1, "second");
		vi.spyOn(natives, "listProcessesWithEnvPrefixAsync").mockResolvedValue([first, second]);
		vi.spyOn(natives, "processInfoAsync").mockResolvedValue([]);
		const listing = vi
			.spyOn(services, "listRegisteredServicePids")
			.mockResolvedValueOnce([])
			.mockResolvedValueOnce([first.pid])
			.mockResolvedValue([first.pid, second.pid]);
		const kill = vi.spyOn(natives, "killProcessFamily").mockReturnValue(0);
		await session.dispose();
		expect(listing).toHaveBeenCalledTimes(3);
		expect(kill).not.toHaveBeenCalled();
	});

	it.each(["untraced", "tagged"])("reaps only safe families when the second late job PID is %s", async kind => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const service = sentinel(1, 1, "service", false);
		const firstParent = sentinel(2, 1, "first parent");
		const first = sentinel(3, firstParent.pid, "first job", false);
		const parent = sentinel(4, 1, "second parent");
		const intermediate = sentinel(5, parent.pid, "sh", false);
		const external = sentinel(6, intermediate.pid, "second job", false);
		const leftover = sentinel(7, 1, "unmanaged");
		const jobPids: number[] = [];
		const endJob = registerJob(jobs, () => jobPids);
		const listing = vi.spyOn(services, "listRegisteredServicePids").mockResolvedValue([service.pid]);
		const kill = vi.spyOn(natives, "killProcessFamily").mockReturnValue(0);
		let batches = 0;
		await withStubbedTable(
			jobs,
			endJob,
			session,
			() => [firstParent, parent, leftover],
			pids => {
				batches++;
				if (pids.includes(service.pid)) jobPids.push(first.pid);
				if (pids.includes(first.pid)) jobPids.push(kind === "untraced" ? external.pid : parent.pid);
				return [service, first, intermediate, external].filter(proc => pids.includes(proc.pid));
			},
			async () => {
				await session.dispose();
				expect(jobPids).toHaveLength(2);
				expect(batches).toBe(2);
				if (kind === "untraced") {
					expect(kill).not.toHaveBeenCalled();
				} else {
					expect(kill).toHaveBeenCalledTimes(1);
					expect(kill).toHaveBeenCalledWith([expect.objectContaining({ pid: leftover.pid })]);
				}
			},
			[listing, kill],
		);
	});

	it("discards the scan after one late ancestry walk under continuous job PID turnover", async () => {
		const session = createSession();
		const wrapper = sentinel(1, 1, "env -i wrapper", false);
		const child = sentinel(2, wrapper.pid, "sleep 20");
		const leftover = sentinel(3, 1, "sleep 306");
		const listing = vi.spyOn(natives, "listProcessesWithEnvPrefixAsync").mockResolvedValue([child, leftover]);
		let nextPid = leftover.pid + 1;
		let published = false;
		let batches = 0;
		const lookup = vi.spyOn(natives, "processInfoAsync").mockImplementation(async pids => {
			// One level of parents and at most one batch for new job roots. Fail before a runaway scan.
			expect(++batches).toBeLessThanOrEqual(2);
			if (!pids.includes(wrapper.pid)) return [];
			queueMicrotask(() => {
				published = true;
			});
			return [wrapper];
		});
		try {
			const roots = await sessionProcessesModule.listLeftoverProcesses(
				session.sessionId,
				() => [],
				[],
				() => (published ? [nextPid++, wrapper.pid] : [nextPid++]),
			);
			expect(batches).toBe(2);
			expect(roots).toEqual([]);
		} finally {
			lookup.mockRestore();
			listing.mockRestore();
			await session.dispose();
		}
	});

	it("cancels a project move without waiting for a pending native scan", async () => {
		const session = createSession();
		const cancel = new AbortController();
		const scan = Promise.withResolvers<TaggedProcess[]>();
		const listing = vi.spyOn(natives, "listProcessesWithEnvPrefixAsync").mockReturnValueOnce(scan.promise);
		session.holdProjectMoveInput();
		try {
			const move = session.awaitProjectMoveSafePoint(cancel.signal);
			expect(listing).toHaveBeenCalled();
			cancel.abort();
			await expect(withTimeout(move, 1000, "move still waiting for scan")).rejects.toMatchObject({
				name: "AbortError",
			});
		} finally {
			scan.resolve([sentinel(1, 1, "sleep 306")]);
			listing.mockRestore();
			session.releaseProjectMoveInput();
			await session.dispose();
		}
	});

	it("reports cancellation before interpreting a completed scan with leftovers", async () => {
		const session = createSession();
		const cancel = new AbortController();
		vi.spyOn(sessionProcessesModule, "listLeftoverProcesses").mockResolvedValueOnce([
			{ pid: 42, startedAt: 1000, command: "sleep 306", kind: "&" },
		]);
		session.holdProjectMoveInput();
		try {
			const move = session.awaitProjectMoveSafePoint(cancel.signal);
			queueMicrotask(() => cancel.abort());
			await expect(move).rejects.toMatchObject({ name: "AbortError" });
		} finally {
			session.releaseProjectMoveInput();
			await session.dispose();
		}
	});

	it.each(["cancelled", "writer started"])("keeps project jobs unfrozen if %s during the scan", async change => {
		const jobs = new AsyncJobManager({});
		const session = createSession({ asyncJobManager: jobs });
		const freeze = vi.spyOn(jobs, "freezeProjectJobs");
		const cancel = new AbortController();
		const writer = Promise.withResolvers<void>();
		session.holdProjectMoveInput();
		try {
			const move = session.awaitProjectMoveSafePoint(cancel.signal);
			if (change === "cancelled") {
				cancel.abort();
				await expect(move).rejects.toMatchObject({ name: "AbortError" });
			} else {
				session.trackPostPromptTaskForTests(writer.promise);
				await expect(move).rejects.toThrow("independent writer");
			}
			expect(freeze).not.toHaveBeenCalled();
		} finally {
			writer.resolve();
			session.releaseProjectMoveInput();
			await session.dispose();
			await jobs.dispose();
		}
	});

	it("does not remind subagents", async () => {
		const session = createSession({ agentKind: "sub" });
		await spawnLeftovers();
		expect(await stopTurn(session)).toEqual([]);
	});

	it("still runs session_stop hooks when listing the leftovers throws", async () => {
		// As a native addon built before `listProcessesWithEnvPrefix` existed does.
		vi.spyOn(sessionProcessesModule, "listLeftoverProcesses").mockImplementation(() => {
			throw new TypeError("listProcessesWithEnvPrefix is not a function");
		});
		const extensionRunner = {
			emit: vi.fn().mockResolvedValue(undefined),
			emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
			hasHandlers: vi.fn((eventType: string) => eventType === "session_stop"),
			emitSessionStop: vi.fn().mockResolvedValue(undefined),
		} as unknown as ExtensionRunner;
		const session = createSession({ extensionRunner });

		expect(await stopTurn(session)).toEqual([]);
		expect(extensionRunner.emitSessionStop).toHaveBeenCalledTimes(1);
		await session.dispose();
	});
});
