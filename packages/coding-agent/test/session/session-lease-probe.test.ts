import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	probeSessionLeases,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonEndpoint } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, DAEMON_TCP_ENV, type DaemonWelcome } from "../../src/daemon/protocol";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");
const NATIVES = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);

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

	it("reports a saved session free when a killed daemon left only its socket behind", async () => {
		await using _daemon = await IsolatedDaemon.create(); // Deliberately never started.
		const dead = await exitingDaemon("request");
		dead.kill("SIGKILL");
		await dead.exited;
		// Windows pipes vanish with their listener; a Unix socket file stays.
		if (process.platform !== "win32") expect(fs.existsSync(daemonEndpoint())).toBe(true);
		expect(probeSessionLeases(["saved"])).toEqual({ held: [], unknown: [] });
	}, 15_000);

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

	it("gives up on a silent daemon quickly, keeps writers offline and refuses GC reservations", async () => {
		await using _daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-silent-");
		const storage = new FileSessionStorage();
		// Accepts and never answers the hello. The accept runs on this thread, which the claim blocks,
		// but the kernel completes the connection without it.
		const sockets = new Set<net.Socket>();
		const server = net.createServer(socket => {
			sockets.add(socket);
			socket.on("data", () => {});
		});
		const listening = Promise.withResolvers<void>();
		server.once("error", listening.reject);
		server.listen(0, "127.0.0.1", listening.resolve);
		await listening.promise;
		const address = server.address();
		if (typeof address !== "object" || address === null) throw new Error("Silent listener has no port");
		process.env[DAEMON_TCP_ENV] = `127.0.0.1:${address.port}`;
		try {
			const started = performance.now();
			const writer = storage.claimSession(Bun.randomUUIDv7(), dir.join("draft.jsonl"), { draftCwd: dir.path() });
			expect(performance.now() - started).toBeLessThan(6_000);
			expect(writer).not.toBeNull();
			expect(tryAcquireSessionLease(Bun.randomUUIDv7())).toBeNull();
			expect(probeSessionLeases(["elsewhere"])).toEqual({ held: [], unknown: ["elsewhere"] });
			writer!();
		} finally {
			delete process.env[DAEMON_TCP_ENV];
			for (const socket of sockets) socket.destroy();
			const closing = Promise.withResolvers<void>();
			server.close(() => closing.resolve());
			await closing.promise;
		}
	}, 30_000);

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
});
