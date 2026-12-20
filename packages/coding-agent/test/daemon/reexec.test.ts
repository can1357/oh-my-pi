// Integration test: a real supervisor activates a successor while retaining its control plane.
//
// The upgrade seam: the daemon rolls when a client's hello presents a build newer than its own
// (`compareDaemonBuilds`, server.ts `#upgrade`). `DaemonClient` always sends this process's own
// `daemonBuildId()`, so the newer/older clients here speak the documented wire protocol directly
// (hello line, then `{ id, op }` requests) with a chosen build string and this checkout's entry as
// `exe`, which is exactly what a newer install's client sends.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as net from "node:net";
import * as path from "node:path";
import { IpcConnection, TouchOwner, TouchSession } from "@oh-my-pi/pi-natives";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonClient, probeDaemon } from "../../src/daemon/client";
import { GENERATION_PROTOCOL } from "../../src/daemon/generation-protocol";
import { DaemonMutex } from "../../src/daemon/modules/mutex";
import { DaemonProviderSlots, PROVIDER_SLOTS_KIND } from "../../src/daemon/modules/provider-slots";
import { daemonEndpoint, daemonTokenPath, daemonTouchEndpoint, unitLogDir } from "../../src/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
	DAEMON_RESUME_LEASE_GRACE_ENV,
	type DaemonClient,
	type DaemonHello,
	GLOBAL_SCOPE,
	parseDaemonBuild,
	type UnitSnapshot,
} from "../../src/daemon/protocol";
import { openDaemonTouch } from "../../src/daemon/touch-client";
import { tryAcquireSessionLease } from "../../src/session/lease-client";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { resolveCliEntryCmd } from "../../src/subprocess/worker-client";
import { daemonLockHeld, IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";
import { touchFrame } from "../fixtures/touch-wire";
import { initWorktreeFixture } from "../helpers/git-worktree";
import { rejectionOf } from "../helpers/rejection";
import { currentGeneration } from "../mcp-host/reexec-support";

let harness: IsolatedDaemon;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});

// Past the harness's 10s lock wait: a daemon stuck mid-exec is killed before the next test swaps
// `OMP_DAEMON_DIR`, instead of a timed-out teardown restoring the env and removing the dir under it.
afterEach(async () => {
	await harness.dispose();
}, 30_000);

/** A persistent `/bin/sh -c script` unit with the parent's env, tracked for cleanup. */
async function openUnit(
	client: DaemonClient,
	key: string,
	script: string,
	pty: boolean,
	survive: "exec" | "none" = "exec",
): Promise<UnitSnapshot> {
	const env: Record<string, string> = {};
	for (const name in process.env) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	const proc = { application: "/bin/sh", args: ["-c", script], env, cwd: harness.dir, pty };
	const { unit } = await client.open({
		kind: "proc",
		scope: GLOBAL_SCOPE,
		key,
		proc,
		policy: { hold: "persist", survive },
	});
	harness.track(...unit.pids);
	return unit;
}

type WireResponse = { id?: string; ok?: boolean; result?: unknown; error?: string };

/** A control connection that presents `build` (and `pid`, standing for another process) in its hello. */
async function wireClient(build: string, pid = process.pid, exe = resolveCliEntryCmd()) {
	const token = (await fs.readFile(daemonTokenPath(), "utf8")).trim();
	const conn = await IpcConnection.connect(daemonEndpoint(), { framing: "lines", timeoutMs: 2_000 });
	const responses = new Map<string, WireResponse>();
	const welcome = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	let welcomed = false;
	conn.start(
		line => {
			const message = JSON.parse(line) as WireResponse;
			if (welcomed) {
				if (typeof message.id === "string") responses.set(message.id, message);
			} else {
				welcomed = true;
				if ("error" in message) welcome.reject(new Error(String(message.error)));
				else welcome.resolve();
			}
		},
		() => {
			if (!welcomed) welcome.reject(new Error("closed during hello"));
			closed.resolve();
		},
	);
	const hello: DaemonHello = {
		v: DAEMON_PROTOCOL_VERSION,
		token,
		client: { pid, build, exe },
	};
	conn.send(JSON.stringify(hello));
	await welcome.promise;
	return {
		closed: closed.promise,
		close: () => conn.destroy(),
		async request(op: Record<string, unknown>): Promise<unknown> {
			const id = crypto.randomUUID();
			conn.send(JSON.stringify({ id, ...op }));
			const response = await waitFor(() => responses.get(id), `${String(op.op)} response`);
			if (!response.ok) throw new Error(response.error);
			return response.result;
		},
	};
}

/** A control connection that stops reading after its welcome, then sends pings until the daemon's replies back up behind it. */
async function stalledClient(): Promise<net.Socket> {
	const token = (await fs.readFile(daemonTokenPath(), "utf8")).trim();
	const socket = net.connect(daemonEndpoint());
	const welcomed = Promise.withResolvers<void>();
	socket.once("data", () => welcomed.resolve());
	socket.once("error", welcomed.reject);
	const hello: DaemonHello = {
		v: DAEMON_PROTOCOL_VERSION,
		token,
		client: { pid: process.pid, build: "0.0.1+1", exe: resolveCliEntryCmd() },
	};
	socket.write(`${JSON.stringify(hello)}\n`);
	await welcomed.promise;
	socket.pause();
	const sent = Promise.withResolvers<void>();
	socket.write(`${JSON.stringify({ id: "ping", op: "ping" })}\n`.repeat(50_000), () => sent.resolve());
	await sent.promise;
	return socket;
}

/** Upgrade from another connection without releasing the first client's leases. */
async function upgradeToNewer(): Promise<DaemonClient> {
	const newer = await wireClient("999.0.0+1");
	try {
		expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: true });
		await newer.closed;
	} finally {
		newer.close();
	}
	return waitFor(() => probeDaemon(), "the successor to answer");
}

async function logText(client: DaemonClient, id: string): Promise<string> {
	return (await client.request({ op: "logs", unit: id, lines: 1_000, head: false, follow: false, timeoutMs: 0 })).text;
}

async function waitForLog(client: DaemonClient, id: string, needle: string): Promise<void> {
	await waitFor(async () => (await logText(client, id)).includes(needle), `${JSON.stringify(needle)} in unit output`);
}

async function byId(client: DaemonClient, id: string): Promise<UnitSnapshot> {
	return (await client.request({ op: "describe", unit: id })).unit;
}

/** Counter values of the `tick:N` lines in `text`, in log order. */
function ticks(text: string): number[] {
	return Array.from(text.matchAll(/^tick:(\d+)\r?$/gm), match => Number(match[1]));
}

async function lastTick(client: DaemonClient, id: string): Promise<number> {
	return ticks(await logText(client, id)).at(-1) ?? 0;
}

it("keeps a legacy touch route usable across a roll and defers a full restart", async () => {
	harness.track((await daemonClient()).welcome.daemon.pid);
	const newer = await wireClient("999.0.0+1");
	let owner: TouchOwner | undefined;
	try {
		owner = await TouchOwner.connect(daemonTouchEndpoint(), (await Bun.file(daemonTokenPath()).text()).trim());
		const id = await owner.open("step");
		if (process.platform !== "win32") {
			expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: true });
			await newer.closed;
			owner.revoke(id);
			owner.revoke(await owner.open("step"));
			return;
		}
		// A newer client must be able to tell "come back later" from "not newer".
		expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "busy" });
		owner.revoke(id);
		// The revoke reaches the broker asynchronously; until then the daemon still answers busy.
		await waitFor(async () => {
			const result = (await newer.request({ op: "upgrade" })) as { reexec: boolean; reason?: string };
			if (!result.reexec) expect(result.reason).toBe("busy");
			return result.reexec;
		}, "the daemon to accept the upgrade");
		await newer.closed;
	} finally {
		owner?.close();
		newer.close();
	}
});

it("retains a lock and provider stream across a roll, blocking a full restart until unlock", async () => {
	const client = await daemonClient();
	harness.track(client.welcome.daemon.pid);
	const slots = new DaemonProviderSlots({ connect: async () => client, key: () => "handoff" });
	const finish = await slots.acquire("test", 1);
	const release = await new DaemonMutex("handoff").lock("shared");
	const newer = await wireClient("999.0.0+1");
	try {
		if (process.platform !== "win32") {
			expect(await newer.request({ op: "upgrade", keepConnection: true })).toEqual({ reexec: true });
			expect(await newer.request({ op: "ping" })).toMatchObject({ pid: client.welcome.daemon.pid });
			expect((await client.request({ op: "list", kind: PROVIDER_SLOTS_KIND })).units).toMatchObject([{ leases: 1 }]);
			expect((await client.request({ op: "list", kind: "mutex" })).units).toMatchObject([{ leases: 1 }]);
			return;
		}
		expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "busy" });
		release();
		expect((await client.request({ op: "list", kind: PROVIDER_SLOTS_KIND })).units).toMatchObject([{ leases: 1 }]);
		await waitFor(async () => {
			const result = (await newer.request({ op: "upgrade" })) as { reexec: boolean };
			return result.reexec;
		}, "the daemon to accept the upgrade after unlock");
		await newer.closed;
	} finally {
		release();
		finish();
		newer.close();
	}
});

it("preserves a move's publication fence while upgrading", async () => {
	const client = await daemonClient();
	const { token } = await client.call<{ token: string }>(SESSION_LEASES_KIND, "beginMove", { profile: harness.dir });
	const newer = await wireClient("999.0.0+1");
	try {
		await client.call(SESSION_LEASES_KIND, "publishing", { token });
		if (process.platform === "win32") {
			expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "busy" });
			await client.call(SESSION_LEASES_KIND, "endMove", { token });
			expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: true });
		} else {
			expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: true });
			await client.call(SESSION_LEASES_KIND, "endMove", { token });
		}
		await newer.closed;
	} finally {
		newer.close();
	}
});

describe.skipIf(process.platform === "win32")("rolling daemon upgrade", () => {
	it("continues serving during startup and rejects a concurrent roll and an incompatible candidate", async () => {
		const client = await daemonClient();
		const before = client.welcome.daemon;
		harness.track(before.pid);
		const socket = path.join(harness.dir, "candidate.sock");
		const connected = Promise.withResolvers<() => void>();
		const barrier = Bun.listen({
			unix: socket,
			socket: { open: peer => connected.resolve(() => peer.end()), data() {} },
		});
		const entry = path.join(harness.dir, "candidate.ts");
		await Bun.write(
			entry,
			`await Bun.connect({
			unix: ${JSON.stringify(socket)},
			socket: { data() {}, close() {
				process.send({ type: "ready", protocol: -1, build: "999.0.0+1", caps: {} });
			} }
		});`,
		);
		const candidate = await wireClient("999.0.0+1", process.pid, [process.execPath, entry]);
		const other = await wireClient("999.0.0+2");
		try {
			const rolling = candidate.request({ op: "upgrade" });
			const release = await connected.promise;
			expect(await other.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "busy" });
			expect(await client.request({ op: "ping" })).toEqual({ pid: before.pid, build: before.build });
			release();
			expect(await rolling).toEqual({ reexec: false, reason: "failed" });
			// A version bump in a malformed inventory must not authorize a full restart.
			const caps = { ...client.welcome.caps, mcp: client.welcome.caps.mcp + 1, speech: null };
			const ready = { type: "ready", protocol: GENERATION_PROTOCOL, build: "999.0.0+1", caps };
			await Bun.write(entry, `process.send(${JSON.stringify(ready)});`);
			expect(await candidate.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "failed" });
			const after = await probeDaemon();
			try {
				expect(after?.welcome.daemon).toEqual(before);
			} finally {
				after?.close();
			}
		} finally {
			barrier.stop(true);
			other.close();
			candidate.close();
		}
	}, 30_000);

	it("defers a module protocol bump until managed work is gone, then serves the new capabilities", async () => {
		const owner = await daemonClient("startup-only");
		const before = owner.welcome;
		harness.track(before.daemon.pid);
		const entry = path.join(harness.dir, "new-install.ts");
		const source = (file: string) => JSON.stringify(path.resolve(import.meta.dir, file));
		// Re-enter the same install for the readiness probe, supervisor and its first worker.
		await Bun.write(
			entry,
			`import { declareWorkerHostEntry } from ${source("../../../utils/src/worker-host.ts")};
			import { DAEMON_GENERATION_ARG } from ${source("../../src/cli/worker-selectors.ts")};
			import { daemonBuildId } from ${source("../../src/daemon/build.ts")};
			import { runDaemonGeneration } from ${source("../../src/daemon/generation-worker.ts")};
			import { mcpModule } from ${source("../../src/daemon/modules/mcp.ts")};
			import { DAEMON_WORKER_ARG } from ${source("../../src/daemon/protocol.ts")};
			import { startDaemonFromEnvironment } from ${source("../../src/daemon/server.ts")};
			declareWorkerHostEntry();
			mcpModule.version++;
			if (process.argv.includes(DAEMON_GENERATION_ARG)) await runDaemonGeneration();
			else if (process.argv.includes(DAEMON_WORKER_ARG)) await startDaemonFromEnvironment();
			else process.stdout.write(daemonBuildId());`,
		);
		const newerTime = new Date(parseDaemonBuild(before.daemon.build).stamp / 1000 + 10_000);
		await fs.utimes(entry, newerTime, newerTime);
		const build = await Bun.$`${process.execPath} ${entry}`.text();
		const newer = await wireClient(build, process.pid, [process.execPath, entry]);
		try {
			const unit = await openUnit(owner, "held", "exec sleep 600", false);
			const upgrade = { op: "upgrade", keepConnection: true };
			expect(await newer.request(upgrade)).toEqual({ reexec: false, reason: "busy" });
			expect(await byId(owner, unit.id)).toMatchObject({ leases: 1, state: "running", pids: unit.pids });
			await owner.request({ op: "stop", unit: unit.id, timeoutMs: 5_000 });
			owner.close();
			await waitFor(async () => {
				const result = (await newer.request({ op: "describe", unit: unit.id })) as { unit: UnitSnapshot };
				return result.unit.leases === 0;
			}, "the process lease to end");
			expect(await newer.request(upgrade)).toEqual({ reexec: true });
			await newer.closed;
			const after = await waitFor(() => probeDaemon(), "the replacement supervisor to answer");
			try {
				expect(after.welcome.daemon).toMatchObject({ pid: before.daemon.pid, build });
				expect(after.welcome.caps.mcp).toBe(before.caps.mcp + 1);
			} finally {
				after.close();
			}
		} finally {
			owner.close();
			newer.close();
		}
	}, 30_000);

	it("releases the daemon lock when a dead generation's executable has been pruned", async () => {
		harness.track((await daemonClient()).welcome.daemon.pid);
		const [runtime, ...args] = resolveCliEntryCmd();
		const executable = path.join(harness.dir, "versioned-bun");
		await fs.symlink(runtime, executable);
		const newer = await wireClient("999.0.0+1", process.pid, [executable, ...args]);
		try {
			expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: true });
			await newer.closed;
			const active = await currentGeneration(harness);
			await fs.unlink(executable);
			process.kill(active.generationPid, "SIGKILL");
			await waitFor(() => !daemonLockHeld(), "the unavailable supervisor to step aside");
			const replacement = await daemonClient("startup-only");
			try {
				const ping = await replacement.request({ op: "ping" });
				harness.track(ping.pid);
				expect(ping.pid).not.toBe(active.pid);
			} finally {
				replacement.close();
			}
		} finally {
			newer.close();
		}
	}, 30_000);

	it("keeps a tool writer connected and snapshots writes on both sides of an upgrade", async () => {
		using temp = TempDir.createSync("omp-touch-upgrade-");
		const { cwd } = await initWorktreeFixture(temp, []);
		const file = await fs.realpath(path.join(cwd, "lesson.txt"));
		harness.track((await daemonClient()).welcome.daemon.pid);
		const route = await openDaemonTouch("step");
		if (!route) throw new Error("Tool touch route unavailable");
		const session = TouchSession.open(route.id);
		const writer = net.createConnection(route.sock);
		try {
			const frame = touchFrame(10, route.id, Buffer.from(file));
			const write = async (text: string) => {
				const ack = once(writer, "data");
				writer.write(frame);
				expect((await ack)[0]).toEqual(Buffer.from([1]));
				await Bun.write(file, text);
				return session.flush();
			};
			expect(await write("during\n")).toEqual([
				{ path: file, before: Buffer.from("before\n"), after: Buffer.from("during\n") },
			]);
			const daemonToken = (await Bun.file(daemonTokenPath()).text()).trim();
			expect(await rejectionOf(TouchOwner.connect(route.sock, daemonToken))).toBeInstanceOf(Error);
			(await upgradeToNewer()).close();
			expect(await write("after\n")).toEqual([
				{ path: file, before: Buffer.from("during\n"), after: Buffer.from("after\n") },
			]);
		} finally {
			writer.destroy();
			route.close();
			await session.close();
		}
	}, 30_000);

	it("upgrades with a session open, and keeps its claim for this process alone", async () => {
		process.env[DAEMON_RESUME_LEASE_GRACE_ENV] = "4000";
		try {
			harness.track((await daemonClient()).welcome.daemon.pid);
			const id = Bun.randomUUIDv7();
			const lease = tryAcquireSessionLease(id);
			expect(lease).not.toBeNull();
			let released = false;
			try {
				// An open claim used to answer every upgrade as busy.
				(await upgradeToNewer()).close();
				// Pid 1 stands for another process: a live one that is not this test.
				const foreign = await wireClient("0.0.1+1", 1);
				try {
					const claim = {
						op: "call",
						module: SESSION_LEASES_KIND,
						method: "claim",
						params: { profile: getSessionsDir(), key: `session:${id}` },
					};
					expect(await foreign.request(claim)).toEqual({ result: false });
					// Real time: the grace runs in the daemon's process. Past it, only this process's
					// own claim through a new connection keeps the key.
					await Bun.sleep(4_500);
					expect(await foreign.request(claim)).toEqual({ result: false });
					lease!.release();
					released = true;
					await waitFor(
						async () => Bun.deepEquals(await foreign.request(claim), { result: true }),
						"the released claim to reach the new image",
					);
				} finally {
					foreign.close();
				}
			} finally {
				if (!released) lease!.release();
			}
		} finally {
			delete process.env[DAEMON_RESUME_LEASE_GRACE_ENV];
		}
	}, 30_000);

	// The re-exec used to wait for every connection to drain, refusing all requests as restarting meanwhile.
	it("activates a successor while a client has stopped reading its replies", async () => {
		const client = await daemonClient();
		const daemonPid = client.welcome.daemon.pid;
		const firstStartedAt = client.welcome.daemon.startedAt;
		harness.track(daemonPid);
		const stalled = await stalledClient();
		try {
			const after = await upgradeToNewer();
			try {
				expect(after.welcome.daemon.pid).toBe(daemonPid);
				expect(after.welcome.daemon.startedAt).not.toBe(firstStartedAt);
			} finally {
				after.close();
			}
		} finally {
			stalled.destroy();
		}
	}, 30_000);

	it("keeps exec-surviving units, their state and logs across an upgrade, loses and repeats no streamed output, and never downgrades", async () => {
		const client = await daemonClient();
		const daemonPid = client.welcome.daemon.pid;
		const firstStartedAt = client.welcome.daemon.startedAt;
		harness.track(daemonPid);

		const counter = await openUnit(
			client,
			"counter",
			'n=0; while read line; do n=$((n+1)); echo "$n:$line"; done',
			false,
		);
		const pty = await openUnit(client, "pty", 'while read line; do echo "pty:$line"; done', true);
		const doomed = await openUnit(client, "doomed", "exec sleep 600", false, "none");
		const ticker = 'n=0; while :; do n=$((n+1)); echo "tick:$n"; sleep 0.002; done';
		const tickers = [
			await openUnit(client, "ticker-pipe", ticker, false),
			await openUnit(client, "ticker-pty", ticker, true),
		];

		await client.request({ op: "send", unit: counter.id, data: "a\n" });
		await waitForLog(client, counter.id, "1:a");
		await client.request({ op: "send", unit: pty.id, data: "before\n" });
		await waitForLog(client, pty.id, "pty:before");
		for (const unit of tickers) await waitFor(async () => (await lastTick(client, unit.id)) >= 20, "ticks before");
		const counterLog = path.join(unitLogDir(counter.id), "output.log");
		const logInode = (await fs.stat(counterLog)).ino;

		// Upgrade while the tickers keep printing.
		const after = await upgradeToNewer();
		try {
			expect(after.welcome.daemon.pid).toBe(daemonPid);
			// A new image answered, not the old one.
			expect(after.welcome.daemon.startedAt).not.toBe(firstStartedAt);

			for (const before of [counter, pty]) {
				expect(await byId(after, before.id)).toMatchObject({
					state: "running",
					pids: before.pids,
					generation: before.generation,
				});
			}
			expect(["exited", "failed"]).toContain((await byId(after, doomed.id)).state);
			await waitFor(() => !isAlive(doomed.pids[0]), "the survive:none unit's process to exit");

			// The same shell process keeps counting on the original pipes.
			await after.request({ op: "send", unit: counter.id, data: "b\n" });
			await waitForLog(after, counter.id, "2:b");
			expect((await fs.stat(counterLog)).ino).toBe(logInode);
			const logged = await fs.readFile(counterLog, "utf8");
			expect(logged.indexOf("1:a\n")).toBeGreaterThanOrEqual(0);
			expect(logged.indexOf("2:b\n")).toBeGreaterThan(logged.indexOf("1:a\n"));

			await after.request({ op: "send", unit: pty.id, data: "after\n" });
			await waitForLog(after, pty.id, "pty:after");

			for (const unit of tickers) {
				const resumedAt = await lastTick(after, unit.id);
				// Output printed after activation reaches the log too.
				await waitFor(async () => (await lastTick(after, unit.id)) >= resumedAt + 20, "ticks after");
				await after.request({ op: "stop", unit: unit.id, timeoutMs: 5_000 });
				await waitFor(
					async () => ["exited", "failed"].includes((await byId(after, unit.id)).state),
					"the unit to stop",
				);
				const values = ticks(await fs.readFile(path.join(unitLogDir(unit.id), "output.log"), "utf8"));
				expect(values.length).toBeGreaterThan(40);
				expect(values).toEqual(Array.from({ length: values.length }, (_, index) => index + 1));
			}

			const older = await wireClient("0.0.1+1");
			try {
				expect(await older.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "not-newer" });
				// Still the same image, still serving the older client.
				expect(await older.request({ op: "ping" })).toMatchObject({ pid: daemonPid });
			} finally {
				older.close();
			}
			const still = await probeDaemon();
			try {
				expect(still?.welcome.daemon.startedAt).toBe(after.welcome.daemon.startedAt);
			} finally {
				still?.close();
			}
		} finally {
			after.close();
		}
	}, 90_000);
});
