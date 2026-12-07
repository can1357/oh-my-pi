// Integration tests on isolated daemon endpoints (see test/fixtures/daemon-harness.ts).
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { procmgr, withTimeout } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import {
	daemonDbPath,
	daemonEndpoint,
	daemonLaunchClaimPath,
	daemonStartFailurePath,
	daemonTokenPath,
} from "../../src/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
	DAEMON_WORKER_ARG,
	type DaemonClient,
	type DaemonCompletionEvent,
	type DaemonResults,
	GLOBAL_SCOPE,
	type ProcSpec,
} from "../../src/daemon/protocol";
import { resolveWorkerSpawnCmd, workerEnvFromParent } from "../../src/subprocess/worker-client";
import { daemonLockHeld, IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

const SHELL = process.platform === "win32" ? procmgr.resolveWindowsShell() : "/bin/sh";
const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
/** Well under the client's 10s start timeout: a backed-off start must not wait it out. */
const START_REJECT_BOUND_MS = 3_000;

let harness: IsolatedDaemon;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

afterEach(async () => {
	await harness.dispose();
});

/** Read per call: the harness points `OMP_DAEMON_DIR` at its own dir. */
function parentEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name in process.env) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return env;
}

function shProc(script: string): ProcSpec {
	return { application: SHELL, args: ["-c", script], env: parentEnv(), cwd: harness.dir, pty: false };
}

/**
 * Start the harness's daemon as a client does and wait until it answers. A client gives a daemon it
 * spawns 10 s to answer, and a loaded machine can take longer to start one: a test whose subject is
 * not the start waits here instead, bounded by its own timeout, and fails at once if the daemon
 * exits first. The returned connection keeps the daemon from idling out until it is closed.
 */
async function startDaemon(): Promise<DaemonClient> {
	const spawn = resolveWorkerSpawnCmd(DAEMON_WORKER_ARG);
	const daemon = Bun.spawn(spawn.cmd, {
		cwd: spawn.cwd ?? harness.dir,
		env: workerEnvFromParent(),
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
	});
	harness.track(daemon.pid);
	for (;;) {
		const probe = await probeDaemon();
		if (probe) return probe;
		if (daemon.exitCode !== null || daemon.signalCode !== null) {
			throw new Error(`The daemon exited (${daemon.exitCode ?? daemon.signalCode}) before it answered`);
		}
		await Bun.sleep(25);
	}
}

async function client() {
	const keep = await startDaemon();
	try {
		const connected = await daemonClient();
		harness.track(connected.welcome.daemon.pid);
		return connected;
	} finally {
		keep.close();
	}
}

/** Collects a child's stdout and resolves lines as they arrive. */
function lineReader(stream: ReadableStream<Uint8Array>): (what: string) => Promise<string> {
	const lines: string[] = [];
	const decoder = new TextDecoder();
	let buffer = "";
	void (async () => {
		for await (const chunk of stream) {
			const parts = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
			buffer = parts.pop() ?? "";
			lines.push(...parts);
		}
	})().catch(() => {
		// The child was killed mid-read; the next read times out naming what was missing.
	});
	return what => waitFor(() => lines.shift(), what, 30_000);
}

/**
 * An in-process stand-in daemon on the harness endpoint: it welcomes with an older build and answers
 * each `upgrade` with the next scripted reply. After a `reexec: true` it drops the connection and
 * welcomes later clients with this process's own build. It can also drop the old link after welcome.
 */
async function scriptedDaemon(replies: Array<DaemonResults["upgrade"]>, { handoverOnWelcome = false } = {}) {
	let build = "0.0.1+1";
	let upgrades = 0;
	const waiters: Array<{ count: number; resolve: () => void }> = [];
	const connections = new Set<IpcConnection>();
	const server = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, connection => {
		connections.add(connection);
		let welcomed = false;
		connection.start(
			line => {
				if (!welcomed) {
					welcomed = true;
					connection.send(
						JSON.stringify({
							v: DAEMON_PROTOCOL_VERSION,
							daemon: { pid: process.pid, build, startedAt: 1 },
							caps: {},
						}),
					);
					if (handoverOnWelcome) {
						handoverOnWelcome = false;
						build = daemonBuildId();
						connection.end();
					}
					return;
				}
				const request = JSON.parse(line) as { id: string; op: string };
				if (request.op !== "upgrade") {
					connection.send(JSON.stringify({ id: request.id, ok: true, result: { pid: process.pid, build } }));
					return;
				}
				upgrades++;
				const reply = replies.shift() ?? { reexec: false, reason: "not-newer" };
				connection.send(JSON.stringify({ id: request.id, ok: true, result: reply }));
				for (const waiter of waiters.filter(w => w.count <= upgrades)) {
					waiters.splice(waiters.indexOf(waiter), 1);
					waiter.resolve();
				}
				if (reply.reexec) {
					build = daemonBuildId();
					connection.end();
				}
			},
			() => connections.delete(connection),
		);
	});
	return {
		get upgrades() {
			return upgrades;
		},
		/** Resolves once `count` upgrade requests arrived in total. */
		upgraded(count: number): Promise<void> {
			if (upgrades >= count) return Promise.resolve();
			const { promise, resolve } = Promise.withResolvers<void>();
			waiters.push({ count, resolve });
			return promise;
		},
		async close() {
			for (const connection of connections) connection.destroy();
			await server.close();
		},
	};
}

describe("daemon client upgrade deferral", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("asks a busy daemon again until it upgrades, then talks to the successor", async () => {
		const daemon = await scriptedDaemon([
			// A daemon from before refusal reasons: busy is its only refusal to an older-daemon upgrade.
			{ reexec: false },
			{ reexec: false, reason: "busy" },
			{ reexec: true },
		]);
		vi.useFakeTimers();
		try {
			const connected = await daemonClient();
			expect(daemon.upgrades).toBe(1);
			vi.advanceTimersByTime(5_000);
			await daemon.upgraded(2);
			// Replies arrive in order: once the ping is answered, the client has handled the second refusal.
			await connected.request({ op: "ping" });
			// Backoff: the second refusal doubles the wait.
			vi.advanceTimersByTime(9_999);
			await connected.request({ op: "ping" });
			expect(daemon.upgrades).toBe(2);
			// The accepting daemon drops the link; a reconnect sink makes the client dial the successor.
			const reconnected = Promise.withResolvers<void>();
			const offReconnect = connected.onReconnect(() => reconnected.resolve());
			vi.advanceTimersByTime(1);
			vi.useRealTimers();
			await daemon.upgraded(3);
			await reconnected.promise;
			offReconnect();
			expect(await connected.request({ op: "ping" })).toEqual({ pid: process.pid, build: daemonBuildId() });
			expect(connected.welcome.daemon.build).toBe(daemonBuildId());
			expect(daemon.upgrades).toBe(3);
		} finally {
			await closeDaemonClient();
			await daemon.close();
		}
	});

	it("does not ask again after a not-newer or no-exe refusal", async () => {
		for (const reply of [
			{ reexec: false, reason: "not-newer" },
			{ reexec: false, reason: "no-exe" },
		] as const) {
			const daemon = await scriptedDaemon([reply]);
			vi.useFakeTimers();
			try {
				const connected = await daemonClient();
				vi.advanceTimersByTime(10 * 60_000);
				// The round trip flushes any retry the timers would have sent first.
				await connected.request({ op: "ping" });
				expect(daemon.upgrades).toBe(1);
			} finally {
				vi.useRealTimers();
				await closeDaemonClient();
				await daemon.close();
			}
		}
	});
});

describe("daemon client", () => {
	it("talks to the successor when the old daemon disconnects just after welcome", async () => {
		const daemon = await scriptedDaemon([], { handoverOnWelcome: true });
		const dial = IpcConnection.connect.bind(IpcConnection);
		const connect = vi.spyOn(IpcConnection, "connect").mockImplementationOnce(async (endpoint, options) => {
			const conn = await dial(endpoint, options);
			const start = conn.start.bind(conn);
			// Deliver welcome and EOF in one turn so the old link is already closed before upgrade starts.
			vi.spyOn(conn, "start").mockImplementationOnce((onLine, onClose) => {
				let welcome: string | undefined;
				start(
					line => {
						welcome = line;
					},
					reason => {
						if (welcome !== undefined) onLine(welcome);
						onClose(reason);
					},
				);
			});
			return conn;
		});
		const connected = daemonClient("startup-only");
		try {
			const ping = connected.then(client => client.request({ op: "ping" }));
			expect(await withTimeout(ping, 3_000, "The daemon successor did not answer")).toEqual({
				pid: process.pid,
				build: daemonBuildId(),
			});
		} finally {
			connect.mockRestore();
			void connected.then(
				client => client.close(),
				() => {},
			);
			await daemon.close();
		}
	});

	it("converges two processes that start at once with no daemon on one daemon", async () => {
		const children = [0, 1].map(() =>
			Bun.spawn([process.execPath, path.join(FIXTURES, "daemon-client-pid.ts")], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
				env: parentEnv(),
			}),
		);
		try {
			const readers = children.map(child => lineReader(child.stdout));
			// Both are loaded and waiting before either may dial: the start really races.
			for (const next of readers) expect(await next("child ready")).toBe("ready");
			for (const child of children) {
				child.stdin.write("go\n");
				await child.stdin.flush();
			}
			const answers = await Promise.all(
				readers.map(async next => JSON.parse(await next("daemon pid")) as { pid?: number; error?: string }),
			);
			for (const answer of answers) if (answer.pid !== undefined) harness.track(answer.pid);
			expect(answers.map(answer => answer.error)).toEqual([undefined, undefined]);
			expect(answers[0].pid).toBe(answers[1].pid!);

			const probe = await probeDaemon();
			try {
				expect(probe?.welcome.daemon.pid).toBe(answers[0].pid!);
			} finally {
				probe?.close();
			}
		} finally {
			for (const child of children) child.kill("SIGKILL");
			await Promise.all(children.map(child => child.exited));
		}
	});

	it("starts the daemon outside the spawning process's cwd", async () => {
		// The shared daemon outlives its spawner; holding a project dir as cwd blocks removing it on Windows.
		const project = await fs.mkdtemp(path.join(os.tmpdir(), "omp-proj-"));
		try {
			const child = Bun.spawn([process.execPath, path.join(FIXTURES, "daemon-host-cwd.ts")], {
				cwd: project,
				stdout: "pipe",
				stderr: "ignore",
				env: parentEnv(),
			});
			const answer = JSON.parse((await new Response(child.stdout).text()).trim()) as {
				pid?: number;
				error?: string;
			};
			await child.exited;
			if (answer.pid !== undefined) harness.track(answer.pid);
			expect(answer.error).toBeUndefined();
			const daemonCwd = await Bun.file(path.join(harness.dir, "daemon-cwd")).text();
			expect(await fs.realpath(daemonCwd)).toBe(await fs.realpath(harness.dir));
		} finally {
			await fs.rm(project, { recursive: true, force: true });
		}
	});

	it("rejects a client holding the wrong token at once instead of retrying until the start timeout", async () => {
		const daemonPid = (await client()).welcome.daemon.pid;
		// Keeps the daemon from idling out while the shared client is replaced.
		const keep = (await probeDaemon())!;
		await closeDaemonClient();
		const realToken = await fs.readFile(daemonTokenPath(), "utf8");
		try {
			await fs.writeFile(daemonTokenPath(), "not-the-daemon-token");
			// A retry loop would end in the 10s "did not answer" error instead of the daemon's verdict.
			await expect(daemonClient()).rejects.toThrow(/authentication failed/);
			// Nothing replaced the daemon that refused the token.
			expect((await keep.request({ op: "ping" })).pid).toBe(daemonPid);
		} finally {
			await fs.writeFile(daemonTokenPath(), realToken);
			keep.close();
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"reports a denied daemon socket without waiting for startup or launching a daemon",
		async () => {
			// Deny the native socket dial while leaving the daemon token readable.
			const blocked = path.join(harness.dir, "blocked");
			await fs.mkdir(blocked);
			await fs.symlink(path.join(blocked, "daemon.sock"), daemonEndpoint());
			await fs.chmod(blocked, 0o000);
			try {
				const startedAt = Date.now();
				await expect(daemonClient("startup-only")).rejects.toMatchObject({ code: "EACCES" });
				expect(Date.now() - startedAt).toBeLessThan(START_REJECT_BOUND_MS);
				expect(await Bun.file(daemonLaunchClaimPath()).exists()).toBe(false);
			} finally {
				await fs.chmod(blocked, 0o700);
			}
		},
	);

	it("reports a daemon that fails to start and backs off instead of respawning it per dial", async () => {
		// A store that is not a database fails every start the same way, before the daemon listens.
		// Everything stays local: no endpoint is ever reachable, so each dial fails at once.
		await Bun.write(daemonDbPath(), "not a sqlite database, not a sqlite database, not a sqlite database");
		await expect(daemonClient()).rejects.toThrow(/omp daemon failed to start at /);
		// Let any daemon still starting from that dial finish failing.
		await waitFor(() => !daemonLockHeld(), "failed daemon exit", 10_000);
		const recorded = await fs.readFile(daemonStartFailurePath(), "utf8");

		// Inside the backoff window a caller fails at once with the recorded diagnostic and spawns nothing.
		const startedAt = Date.now();
		await expect(daemonClient()).rejects.toThrow(/Next start attempt after/);
		expect(Date.now() - startedAt).toBeLessThan(START_REJECT_BOUND_MS);
		expect(daemonLockHeld()).toBe(false);
		expect(await fs.readFile(daemonStartFailurePath(), "utf8")).toBe(recorded);
	});

	it("probeDaemon resolves undefined and starts nothing when no daemon runs", async () => {
		expect(await probeDaemon()).toBeUndefined();
		// No token is created for a daemon that may not exist.
		expect(await Bun.file(daemonTokenPath()).exists()).toBe(false);

		// A token left by an exited daemon: probing dials once and still spawns nothing.
		await fs.writeFile(daemonTokenPath(), "stale-token", { mode: 0o600 });
		expect(await probeDaemon()).toBeUndefined();
		// A spawned daemon would take the lock well within this window.
		const deadline = Date.now() + 1_500;
		while (Date.now() < deadline) {
			expect(daemonLockHeld()).toBe(false);
			await Bun.sleep(50);
		}
	});

	it("rejects an aborted open and releases the lease its late answer grants", async () => {
		const daemon = await client();
		const key = "abort-open";
		const controller = new AbortController();
		const opening = daemon.open(
			{
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key,
				proc: { ...shProc("read line; echo READY; exec sleep 60"), ready: { log: "^READY", timeoutMs: 30_000 } },
				policy: { hold: "leases", idleMs: 0 },
			},
			controller.signal,
		);
		const started = await waitFor(async () => {
			const { units } = await daemon.request({ op: "list", kind: "proc" });
			return units.find(unit => unit.key === key && unit.pids.length > 0);
		}, "unit launch");
		harness.track(...started.pids);
		controller.abort();
		// Not created earlier: Bun's `expect(promise).rejects` drives the event loop until the promise settles.
		await expect(opening).rejects.toThrow(/aborted/);

		// Readiness answers the abandoned open; the client must give the granted lease back.
		await daemon.request({ op: "send", unit: { kind: "proc", scope: GLOBAL_SCOPE, key }, data: "go\n" });
		// This client's connection stays open: only a released lease lets `idleMs: 0` stop the unit.
		await waitFor(async () => {
			const { unit } = await daemon.request({ op: "describe", unit: started.id });
			return unit.state === "exited" || unit.state === "failed";
		}, "the unleased unit to stop");
		await waitFor(() => !isAlive(started.pids[0]), "the unit process to exit");
	});

	it("fires onReconnect and redelivers an unacked completion after the daemon is killed", async () => {
		const daemon = await client();
		const firstPid = daemon.welcome.daemon.pid;
		let reconnects = 0;
		const removeReconnect = daemon.onReconnect(() => {
			reconnects++;
		});
		const deliveries: { event: DaemonCompletionEvent; daemonPid: number }[] = [];
		const removeSink = daemon.onCompletion("owner-reconnect", event => {
			deliveries.push({ event, daemonPid: daemon.welcome.daemon.pid });
			// The first delivery stays unacked.
			if (deliveries.length === 1) throw new Error("sink failed before ack");
		});
		try {
			// Requests on one connection are handled in order: the subscription is in place after this.
			await daemon.request({ op: "ping" });
			// Leased: an unleased `idleMs: 0` unit is stopped as idle at once, and a stopped unit reports no completion.
			const proc = shProc("exit 3");
			await daemon.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "completes", owner: "owner-reconnect", proc });
			await waitFor(() => deliveries.length >= 1, "first completion delivery");
			// Crash the daemon with the completion unacked and no request in flight.
			process.kill(firstPid, "SIGKILL");
			const redelivered = await waitFor(
				() => deliveries.find(delivery => delivery.daemonPid !== firstPid),
				"redelivery from the respawned daemon",
				40_000,
			);
			harness.track(redelivered.daemonPid);
			expect(reconnects).toBeGreaterThanOrEqual(1);
			expect(redelivered.event.completionId).toBe(deliveries[0].event.completionId);
			expect(redelivered.event.unit).toMatchObject({ key: "completes", exitCode: 3 });
		} finally {
			removeSink();
			removeReconnect();
		}
	});

	it("tunnels bytes sent immediately after attach to a proc unit and its output back", async () => {
		const daemon = await client();
		const { unit } = await daemon.open({ kind: "proc", scope: GLOBAL_SCOPE, key: "cat", proc: shProc("exec cat") });
		harness.track(...unit.pids);
		const tunnel = await daemon.attach(unit.id);
		try {
			// Written before any reader is installed on either side.
			tunnel.send("first line\n");
			tunnel.send(new TextEncoder().encode("second line\n"));
			let received = "";
			const decoder = new TextDecoder();
			tunnel.start(
				chunk => {
					received += decoder.decode(chunk, { stream: true });
				},
				() => {},
			);
			await waitFor(() => received.includes("second line\n"), "echoed tunnel bytes");
			expect(received).toBe("first line\nsecond line\n");
		} finally {
			tunnel.close();
		}
	});
});
