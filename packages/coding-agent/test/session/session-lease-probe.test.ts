import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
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
 * clients and refuses every request as restarting, or refuses every hello as shutting down. It runs
 * in its own process because a synchronous lease claim blocks this thread while it waits.
 */
async function exitingDaemon(refuse: "request" | "hello") {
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
	it("stopping an idle harness does not launch a daemon", async () => {
		await using daemon = await IsolatedDaemon.create();
		await daemon.stop();
		await daemon.stop();
		expect(fs.readdirSync(daemon.dir)).toEqual([]);
	});

	it("rejects restart from a harness that does not own the daemon dir, leaving the active daemon untouched", async () => {
		await using wrong = await IsolatedDaemon.create();
		await using active = await IsolatedDaemon.running();
		const client = await active.peer();
		const { pid } = client.welcome.daemon;
		let ranWhileStopped = false;
		await expect(
			wrong.restart(async () => {
				ranWhileStopped = true;
			}),
		).rejects.toThrow("Cannot restart daemon");
		expect(ranWhileStopped).toBe(false);
		await wrong.stop();
		expect(await daemonClient()).toBe(client);
		await expect(client.request({ op: "ping" })).resolves.toMatchObject({ pid });
	}, 30_000);

	it.each(["request", "hello"] as const)(
		"opens a session offline at once while its daemon refuses each %s on the way out, then enrolls it with the successor",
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

	it("restores a draft after its first save moves the session to a continuation", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-draft-continuation-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const original = manager.getArtifactsDir()!;
		const id = manager.getSessionId();
		expect(storage.hasSessionClaim(id)).toBe(true);
		await (await daemonClient()).request({ op: "shutdown" });
		await waitFor(() => !storage.hasSessionClaim(id), "draft lease loss");
		await manager.saveDraft("unsent text");
		const file = manager.getSessionFile()!;
		expect(manager.getHeader()?.continuationOf).toBe(id);
		await manager.close();
		expect(fs.existsSync(path.join(original, "draft.txt"))).toBe(false);
		expect(fs.existsSync(file)).toBe(true);
		const resumed = SessionManager.create(dir.path(), dir.path());
		try {
			await resumed.setSessionFile(file);
			expect(await resumed.consumeDraft()).toBe("unsent text");
		} finally {
			await resumed.close();
		}
	}, 30_000);

	it.each(["append", "rewrite"])(
		"continues in a separate journal on the first %s after losing ownership to a peer",
		async operation => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-lease-continuation-");
			const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			const artifact = path.join("local", "1.log");
			await Bun.write(path.join(manager.getArtifactsDir()!, artifact), "saved output");
			const bytes = fs.readFileSync(original);
			try {
				const peer = await daemon.restart();
				const profile = getSessionsDir();
				const claim = { profile, key: `session:${id}` };
				expect(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
				try {
					if (operation === "rewrite") await manager.rewriteEntries();
					manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
					manager.flushSync();
					const continuation = manager.getSessionFile()!;
					expect(continuation).not.toBe(original);
					if (operation === "append") {
						expect(fs.readFileSync(path.join(manager.getArtifactsDir()!, artifact), "utf8")).toBe("saved output");
					}
					expect(manager.getHeader()?.continuationOf).toBe(id);
					const ids = [manager.getSessionId()];
					const held = await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids });
					expect(held).toEqual([true]);
					manager.appendMessage({ role: "user", content: "later", timestamp: 3 });
					await manager.flush();
					expect(await Bun.file(path.join(manager.getArtifactsDir()!, artifact)).text()).toBe("saved output");
					expect(manager.getSessionFile()).toBe(continuation);
					expect(fs.readFileSync(original)).toEqual(bytes);
					const saved = await SessionManager.open(continuation, dir.path(), new FileSessionStorage(), {
						suppressBreadcrumb: true,
					});
					try {
						const turns = saved
							.getEntries()
							.flatMap(entry =>
								entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
							);
						expect(turns).toEqual(["before", "after", "later"]);
					} finally {
						await saved.close();
					}
				} finally {
					await peer.call(SESSION_LEASES_KIND, "release", claim);
				}
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it("reclaims an idle writer only while its journal still names that session", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-idle-reclaim-");
		const storage = new FileSessionStorage();
		const replaced = SessionManager.create(dir.path(), dir.path(), storage);
		const retained = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			await replaced.ensureOnDisk();
			await retained.ensureOnDisk();
			const ids = [replaced.getSessionId(), retained.getSessionId()];
			const peer = await daemon.restart(async () => {
				await fs.promises.copyFile(retained.getSessionFile()!, replaced.getSessionFile()!);
			});
			const probe = () => peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile: getSessionsDir(), ids });
			await waitFor(async () => (await probe())[1], "idle journal enrollment");
			expect(await probe()).toEqual([false, true]);
		} finally {
			await Promise.all([replaced.close(), retained.close()]);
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

	it("releases a claim whose daemon died without asking it, while writes through it stay fenced", async () => {
		await using daemon = await IsolatedDaemon.running();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		await daemon.stop();
		// The daemon dropped the claim with the connection; a session close must not fail on it (#22618).
		lease!.release();
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);
});
