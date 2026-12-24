import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	probeSessionLeases,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir, VERSION } from "@oh-my-pi/pi-utils";
import { SESSION_LEASE_WORKER_ARG } from "../../src/cli/worker-selectors";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonEndpoint } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
import type { LeaseHandle, SessionLeaseReport } from "../../src/session/lease-client";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");
const NATIVES = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);
const LEASE_CLIENT = path.join(import.meta.dir, "../../src/session/lease-client.ts");
const LEASE_WORKER = path.join(import.meta.dir, "../../src/session/lease-worker.ts");
const WORKER_HOST = Bun.resolveSync("@oh-my-pi/pi-utils/worker-host", import.meta.dir);

/** A separate realm holding a draft claim, with no journal on disk, until stdin closes or it crashes. */
async function owner(id: string, dir: TempDir) {
	const file = dir.join("draft.jsonl");
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { FileSessionStorage } from ${JSON.stringify(STORAGE)};
const [id, file, cwd] = process.argv.slice(-3);
const release = new FileSessionStorage().claimSession(id, file, { draftCwd: cwd, draftDirectories: [cwd] });
process.stdout.write(release ? "held" : "refused");
for await (const _ of console) {}
release?.();`,
			id,
			file,
			dir.path(),
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "held") {
		child.stdin.end();
		throw new Error(`Could not claim draft: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

/**
 * A stand-in for a daemon on its way out on this runtime dir's endpoint, until killed: it welcomes
 * clients and refuses every request as restarting, refuses every hello as shutting down, or drops
 * the connection on the first request after the hello. It runs in its own process because a
 * synchronous lease claim blocks this thread while it waits.
 */
async function exitingDaemon(refuse: "request" | "hello" | "drop") {
	const welcome: DaemonWelcome = {
		v: DAEMON_PROTOCOL_VERSION,
		daemon: { pid: process.pid, build: daemonBuildId(), startedAt: Date.now() },
		caps: { [SESSION_LEASES_KIND]: SESSION_LEASES_CAPABILITY.version },
	};
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { IpcServer } from ${JSON.stringify(NATIVES)};
const [endpoint, refuse, welcome] = process.argv.slice(-3);
await IpcServer.listen(endpoint, { framing: "lines" }, conn => {
	let welcomed = false;
	conn.start(line => {
		if (refuse === "hello") {
			conn.send(JSON.stringify({ error: "Daemon is shutting down" }));
			conn.end();
		} else if (welcomed && refuse === "drop") {
			conn.end();
		} else if (welcomed) {
			conn.send(JSON.stringify({ id: JSON.parse(line).id, ok: false, error: "Daemon is restarting" }));
		} else {
			welcomed = true;
			conn.send(welcome);
		}
	}, () => {});
});
process.stdout.write("ready");
for await (const _ of console) {}`,
			daemonEndpoint(),
			refuse,
			JSON.stringify(welcome),
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "ready") {
		child.kill();
		throw new Error(`Stand-in daemon did not start: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

/**
 * An installed omp in its own process, holding a claim on `id` until disposed. `upgrade` replaces the
 * install in place with a release whose workers cannot start in this process, as a package manager
 * does under an open session. `probe` answers from that process, with its longest event-loop stall.
 */
async function installedClient(id: string, dir: TempDir) {
	const cli = dir.join("dist/cli.ts");
	const manifest = dir.join("package.json");
	await Bun.write(manifest, JSON.stringify({ version: VERSION }));
	await Bun.write(
		cli,
		`
import { parentPort } from "node:worker_threads";
import { declareWorkerHostEntry, installWorkerInbox } from ${JSON.stringify(WORKER_HOST)};
declareWorkerHostEntry();
if (process.argv.includes(${JSON.stringify(SESSION_LEASE_WORKER_ARG)})) {
	installWorkerInbox(parentPort);
	require(${JSON.stringify(LEASE_WORKER)});
} else {
	const { probeSessionLeases, tryAcquireSessionLease } = require(${JSON.stringify(LEASE_CLIENT)});
	const lease = tryAcquireSessionLease(process.argv.at(-1));
	let last = performance.now();
	let stallMs = 0;
	const tick = () => {
		const now = performance.now();
		stallMs = Math.max(stallMs, now - last);
		last = now;
	};
	setInterval(tick, 20);
	process.stdout.write(lease ? "held" : "refused");
	for await (const other of console) {
		const report = probeSessionLeases([other]);
		tick();
		process.stdout.write(JSON.stringify({ report, stallMs }));
	}
	lease?.release();
	process.exit(0);
}`,
	);
	const child = Bun.spawn([process.execPath, cli, id], {
		env: process.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stdout = child.stdout.getReader();
	const reply = async () => new TextDecoder().decode((await stdout.read()).value);
	if ((await reply()) !== "held") {
		child.kill();
		throw new Error(`Installed client did not start: ${await new Response(child.stderr).text()}`);
	}
	return {
		async upgrade(): Promise<void> {
			await Bun.write(cli, `throw new Error("The old release's native addon is still loaded");`);
			await Bun.write(manifest, JSON.stringify({ version: `${VERSION}-next` }));
		},
		async probe(other: string): Promise<{ report: SessionLeaseReport; stallMs: number }> {
			child.stdin.write(`${other}\n`);
			child.stdin.flush();
			return JSON.parse(await reply());
		},
		async [Symbol.asyncDispose](): Promise<void> {
			child.kill("SIGKILL");
			await child.exited;
		},
	};
}

describe("session lease bridge", () => {
	it.each(["request", "hello", "drop"] as const)(
		"opens a session offline at once while its daemon refuses (%s) on the way out, then enrolls it with the successor",
		async refuse => {
			await using daemon = await IsolatedDaemon.create();
			const id = Bun.randomUUIDv7();
			const exiting = await exitingDaemon(refuse);
			const started = performance.now();
			const lease = await Promise.try(() => tryAcquireSessionLease(id)).finally(() => {
				exiting.kill("SIGKILL");
				return exiting.exited;
			});
			// Not the host's synchronous lease timeout (10s), and not an error.
			expect(performance.now() - started).toBeLessThan(5_000);
			expect(lease).not.toBeNull();
			try {
				const peer = await daemonClient();
				daemon.track(peer.welcome.daemon.pid);
				const params = { profile: getSessionsDir(), ids: [id] };
				await waitFor(
					async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
					"offline lease enrollment with the successor",
				);
				lease!.assertHeld();
			} finally {
				lease!.release();
			}
		},
		30_000,
	);

	it("keeps same-realm claims refcounted but takes no cross-process lock offline", async () => {
		await using _daemon = await IsolatedDaemon.create(); // Deliberately never started.
		using dir = TempDir.createSync("omp-lease-offline-");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const child = await owner(id, dir);
		try {
			expect(isSessionLeaseHeld(id)).toBe(false);
			const first = storage.claimSession(id, dir.join("draft.jsonl"), { draftCwd: dir.path() });
			const second = storage.claimSession(id, dir.join("draft.jsonl"));
			expect(first).not.toBeNull();
			expect(second).not.toBeNull();
			first!();
			expect(tryAcquireSessionLease(id)).toBeNull();
			second!();
			expect(isSessionLeaseHeld(id)).toBe(false);
			expect(fs.readdirSync(dir.path())).toEqual([]);
		} finally {
			child.stdin.end();
			await child.exited;
		}
	}, 15_000);

	it("enrolls an already-open idle draft when its daemon starts later", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-late-daemon-");
		const id = Bun.randomUUIDv7();
		const storage = new FileSessionStorage();
		const file = dir.join("draft.jsonl");
		const release = storage.claimSession(id, file, { draftCwd: dir.path() });
		expect(release).not.toBeNull();
		try {
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"offline draft enrollment",
			);
			const newCwd = dir.join("new");
			storage.updateSessionOwner(id, file, { draftCwd: newCwd, draftDirectories: [] });
			const { token, owners } = await peer.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: params.profile },
			);
			try {
				expect(owners).toContainEqual({ id, file, cwd: newCwd, directories: [] });
				expect(() =>
					storage.updateSessionOwner(id, file, { draftCwd: dir.path(), draftDirectories: [] }),
				).toThrow();
			} finally {
				await peer.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			release!();
		}
	}, 15_000);

	it("exposes draft owners, refuses contention and fenced claims, and reclaims a crashed owner's lease", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-broker-");
		const id = "held with spaces/../x";
		const child = await owner(id, dir);
		try {
			expect(probeSessionLeases(["", "free", id])).toEqual({ held: [id], unknown: [] });
			expect(tryAcquireSessionLease(id)).toBeNull();
			const result = Bun.spawnSync([process.execPath, CLI, "session", "lease", "--json", "--", id, "free"], {
				env: process.env,
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ held: [id], unknown: [] });
			const client = await daemonClient();
			const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: getSessionsDir() },
			);
			try {
				expect(owners).toContainEqual({
					id,
					file: dir.join("draft.jsonl"),
					cwd: dir.path(),
					directories: [dir.path()],
				});
				expect(() => tryAcquireSessionLease("fenced")).toThrow();
				// The draft claim is a bare storage owner, not a movable SessionManager.
				// Its realm must receive the freeze and return that refusal over the control connection.
				await expect(client.call(SESSION_LEASES_KIND, "freeze", { token, ids: [id] })).rejects.toThrow(
					"uncooperative session holder",
				);
			} finally {
				await client.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
		await waitFor(() => isSessionLeaseHeld(id) === false, "crashed draft lease release");
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);

	it("takes its claims back after the daemon left a request unanswered", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const peer = await daemonClient();
		const { pid } = peer.welcome.daemon;
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		try {
			process.kill(pid, "SIGSTOP");
			let late: LeaseHandle | null;
			try {
				late = tryAcquireSessionLease(Bun.randomUUIDv7()); // Times out, which drops the connection holding `id`.
			} finally {
				process.kill(pid, "SIGCONT");
			}
			late?.release();
			// Past the stall backoff, the next bridge must get the claim from the daemon, not a refusal.
			const next = Bun.randomUUIDv7();
			await waitFor(async () => {
				lease!.assertHeld();
				const probe = tryAcquireSessionLease(next);
				try {
					const params = { profile: getSessionsDir(), ids: [id, next] };
					return (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params)).every(Boolean);
				} finally {
					probe?.release();
				}
			}, "the claim on a new connection");
			lease!.assertHeld();
		} finally {
			lease!.release();
		}
		expect(
			await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile: getSessionsDir(), ids: [id] }),
		).toEqual([false]);
	}, 60_000);

	it("keeps writing through a claim whose daemon died, and claims it again from the next daemon", async () => {
		await using daemon = await IsolatedDaemon.running();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		try {
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"the claim on the next daemon",
			);
			lease!.assertHeld();
		} finally {
			// A session close must not fail on a claim its daemon lost (#22618).
			lease!.release();
		}
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);

	it("claims a session again from the next daemon after its own install was upgraded, without stalling", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-upgraded-");
		const id = Bun.randomUUIDv7();
		await using client = await installedClient(id, dir);
		await client.upgrade();
		process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
		await closeDaemonClient();
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		const params = { profile: getSessionsDir(), ids: [id] };
		await waitFor(
			async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
			"the upgraded client's claim on the next daemon",
		);
		// Not the host's synchronous lease timeout (10s).
		expect((await client.probe("free")).stallMs).toBeLessThan(5_000);
	}, 40_000);

	it("reports leases unknown, not free, when an upgrade left it no worker to ask the daemon with", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-upgraded-offline-");
		await using client = await installedClient(Bun.randomUUIDv7(), dir); // Offline: no worker started yet.
		await client.upgrade();
		daemon.track((await daemonClient()).welcome.daemon.pid);
		const other = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(other);
		try {
			const { report, stallMs } = await client.probe(other);
			expect(report).toEqual({ held: [], unknown: [other] });
			expect(stallMs).toBeLessThan(5_000);
		} finally {
			lease!.release();
		}
	}, 40_000);
});
