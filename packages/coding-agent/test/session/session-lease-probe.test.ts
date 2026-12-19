import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	probeSessionLeases,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonEndpoint } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
import { localLeaseBinding } from "../../src/session/lease-client";
import type { SessionEntry } from "../../src/session/session-entries";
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

async function waitForLeaseDisconnection(id: string): Promise<void> {
	await waitFor(async () => {
		{
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			await promise;
		}
		const binding = localLeaseBinding(getSessionsDir(), `session:${id}`);
		return binding === "offline" || binding === "lost";
	}, "lease connection loss");
}

function userMessagesInJournal(file: string): string[] {
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(line => line.trim().length > 0)
		.flatMap(line => {
			const entry = JSON.parse(line) as SessionEntry;
			return entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string"
				? [entry.message.content]
				: [];
		});
}

describe("session lease bridge", () => {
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

	it("reports an offline non-shared local reservation as held", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		try {
			expect(probeSessionLeases([id])).toEqual({ held: [id], unknown: [] });
		} finally {
			lease!.release();
		}
	});

	it("keeps confirmed contention scoped to the contended session key", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-key-contention-");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const file = dir.join("owned.jsonl");
		const first = storage.claimSession(id, file, { managed: true });
		const second = storage.claimSession(id, file, { managed: true });
		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		let peerClaimed = false;
		try {
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			peerClaimed = await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
				profile: getSessionsDir(),
				key: `session:${id}`,
			});
			expect(peerClaimed).toBe(true);
			expect(storage.hasSessionClaim(id, file)).toBe(false);
			first!();
			const sibling = storage.claimSession(Bun.randomUUIDv7(), dir.join("sibling.jsonl"), { managed: true });
			expect(sibling).not.toBeNull();
			sibling!();
		} finally {
			first!();
			second!();
			if (peerClaimed) {
				const peer = await daemonClient();
				await peer.call(SESSION_LEASES_KIND, "release", {
					profile: getSessionsDir(),
					key: `session:${id}`,
				});
			}
		}
	}, 30_000);

	it("re-enrolls a raw shared session claim after its daemon dies", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-raw-reconnect-");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const release = storage.claimSession(id, dir.join("replica.jsonl"));
		expect(release).not.toBeNull();
		try {
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"raw shared lease enrollment with the successor",
			);
		} finally {
			release!();
		}
	}, 30_000);

	it("re-enrolls a raw shared claim that joins a disconnected managed claim", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-raw-join-reconnect-");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const managed = storage.claimSession(id, dir.join("managed.jsonl"), { managed: true });
		expect(managed).not.toBeNull();
		let raw: (() => void) | null | undefined;
		try {
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			raw = storage.claimSession(id, dir.join("managed.jsonl"));
			expect(raw).not.toBeNull();
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"joined raw shared lease enrollment with the successor",
			);
		} finally {
			raw?.();
			managed!();
		}
	}, 30_000);

	it.each(["append", "rewrite"] as const)(
		"continues in a separate journal on the first %s after losing ownership to a peer",
		async operation => {
			await using daemon = await IsolatedDaemon.running();
			using dir = TempDir.createSync("omp-lease-continuation-");
			const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
			try {
				await manager.ensureOnDisk();
				const original = manager.getSessionFile()!;
				const id = manager.getSessionId();
				manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
				await manager.flush();
				const originalBytes = fs.readFileSync(original);
				process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
				await closeDaemonClient();
				await waitForLeaseDisconnection(id);
				const peer = await daemonClient();
				daemon.track(peer.welcome.daemon.pid);
				expect(
					await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
						profile: getSessionsDir(),
						key: `session:${id}`,
					}),
				).toBe(true);
				try {
					if (operation === "rewrite") {
						await manager.rewriteEntries();
						const rewrittenTo = manager.getSessionFile()!;
						expect(rewrittenTo).not.toBe(original);
						expect(manager.getHeader()?.continuationOf).toBe(id);
						expect(fs.readFileSync(original)).toEqual(originalBytes);
						expect(fs.existsSync(rewrittenTo)).toBe(true);
						expect(userMessagesInJournal(rewrittenTo)).toEqual(["before"]);
					}
					manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
					manager.flushSync();
					const continuation = manager.getSessionFile()!;
					expect(continuation).not.toBe(original);
					expect(manager.getHeader()?.continuationOf).toBe(id);
					expect(
						await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", {
							profile: getSessionsDir(),
							ids: [manager.getSessionId()],
						}),
					).toEqual([true]);
					manager.appendMessage({ role: "user", content: "later", timestamp: 3 });
					await manager.flush();
					expect(manager.getSessionFile()).toBe(continuation);
					expect(fs.readFileSync(original)).toEqual(originalBytes);
					const reopened = await SessionManager.open(continuation, dir.path(), new FileSessionStorage(), {
						suppressBreadcrumb: true,
					});
					try {
						expect(
							reopened
								.getEntries()
								.flatMap(entry =>
									entry.type === "message" &&
									entry.message.role === "user" &&
									typeof entry.message.content === "string"
										? [entry.message.content]
										: [],
								),
						).toEqual(["before", "after", "later"]);
					} finally {
						await reopened.close();
					}
				} finally {
					await peer.call(SESSION_LEASES_KIND, "release", {
						profile: getSessionsDir(),
						key: `session:${id}`,
					});
				}
			} finally {
				await manager.close();
			}
		},
		30_000,
	);

	it("publishes an in-flight rewrite to a continuation when ownership is lost during staging", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-staged-rewrite-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const createFile = Bun.file;
		const stagingReady = Promise.withResolvers<void>();
		const releaseStaging = Promise.withResolvers<void>();
		let intercepted = false;
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const originalBytes = fs.readFileSync(original);
			vi.spyOn(Bun, "file").mockImplementation((input, options) => {
				const file = createFile(input as string, options);
				if (
					intercepted ||
					typeof input !== "string" ||
					path.dirname(input) !== dir.path() ||
					!input.endsWith(".tmp")
				) {
					return file;
				}
				intercepted = true;
				const createWriter = file.writer.bind(file);
				vi.spyOn(file, "writer").mockImplementation(writerOptions => {
					const sink = createWriter(writerOptions);
					const end = sink.end.bind(sink);
					vi.spyOn(sink, "end").mockImplementation(async () => {
						stagingReady.resolve();
						await releaseStaging.promise;
						return end();
					});
					return sink;
				});
				return file;
			});
			const rewrite = manager.rewriteEntries();
			await stagingReady.promise;
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			expect(
				await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
					profile: getSessionsDir(),
					key: `session:${id}`,
				}),
			).toBe(true);
			releaseStaging.resolve();
			await rewrite;
			const continuation = manager.getSessionFile()!;
			expect(continuation).not.toBe(original);
			expect(manager.getHeader()?.continuationOf).toBe(id);
			expect(fs.readFileSync(original)).toEqual(originalBytes);
			expect(fs.existsSync(continuation)).toBe(true);
			expect(userMessagesInJournal(continuation)).toEqual(["before"]);
		} finally {
			releaseStaging.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("does not retain a session claim reacquired while closing", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-close-rewrite-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const createFile = Bun.file;
		const stagingReady = Promise.withResolvers<void>();
		const releaseStaging = Promise.withResolvers<void>();
		let intercepted = false;
		try {
			await manager.ensureOnDisk();
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			vi.spyOn(Bun, "file").mockImplementation((input, options) => {
				const file = createFile(input as string, options);
				if (
					intercepted ||
					typeof input !== "string" ||
					path.dirname(input) !== dir.path() ||
					!input.endsWith(".tmp")
				) {
					return file;
				}
				intercepted = true;
				const createWriter = file.writer.bind(file);
				vi.spyOn(file, "writer").mockImplementation(writerOptions => {
					const sink = createWriter(writerOptions);
					const end = sink.end.bind(sink);
					vi.spyOn(sink, "end").mockImplementation(async () => {
						stagingReady.resolve();
						await releaseStaging.promise;
						return end();
					});
					return sink;
				});
				return file;
			});
			const rewrite = manager.rewriteEntries();
			await stagingReady.promise;
			const closing = manager.close();
			releaseStaging.resolve();
			await Promise.all([rewrite, closing]);
			expect(probeSessionLeases([id])).toEqual({ held: [], unknown: [] });
		} finally {
			releaseStaging.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("does not publish a staged rewrite over a peer while relocation drains", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-relocation-staged-rewrite-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const createFile = Bun.file;
		const stagingReady = Promise.withResolvers<void>();
		const releaseStaging = Promise.withResolvers<void>();
		let intercepted = false;
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const originalBytes = fs.readFileSync(original);
			const peerBytes = Buffer.from(originalBytes);
			const beforeAt = peerBytes.indexOf("before");
			expect(beforeAt).toBeGreaterThanOrEqual(0);
			peerBytes.write("xxxxxx", beforeAt, "utf8");
			vi.spyOn(Bun, "file").mockImplementation((input, options) => {
				const file = createFile(input as string, options);
				if (
					intercepted ||
					typeof input !== "string" ||
					path.dirname(input) !== dir.path() ||
					!input.endsWith(".tmp")
				) {
					return file;
				}
				intercepted = true;
				const createWriter = file.writer.bind(file);
				vi.spyOn(file, "writer").mockImplementation(writerOptions => {
					const sink = createWriter(writerOptions);
					const end = sink.end.bind(sink);
					vi.spyOn(sink, "end").mockImplementation(async () => {
						stagingReady.resolve();
						await releaseStaging.promise;
						return end();
					});
					return sink;
				});
				return file;
			});
			const edited = manager
				.getBranchView()
				.find(entry => entry.type === "message" && entry.message.role === "user");
			if (edited?.type !== "message" || edited.message.role !== "user" || typeof edited.message.content !== "string")
				throw new Error("missing user entry");
			edited.message.content = "edited";
			const rewrite = manager.rewriteEntries();
			await stagingReady.promise;
			const targetSessions = dir.join("move-target-sessions");
			const move = manager.moveTo(dir.join("move-target-cwd"), targetSessions);
			const moveResult = move.then(
				() => undefined,
				(error: unknown) => error,
			);
			await waitFor(() => fs.existsSync(targetSessions), "relocation target creation");
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			expect(
				await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
					profile: getSessionsDir(),
					key: `session:${id}`,
				}),
			).toBe(true);
			fs.writeFileSync(original, peerBytes);
			manager.appendMessage({ role: "user", content: "during", timestamp: 2 });
			releaseStaging.resolve();
			await rewrite;
			const moveError = await moveResult;
			expect(moveError).toBeInstanceOf(Error);
			expect((moveError as Error).message).toContain("another live omp process writes it");
			expect(fs.readFileSync(original)).toEqual(peerBytes);
			const continuation = manager.getSessionFile();
			expect(continuation).not.toBe(original);
			expect(userMessagesInJournal(continuation!)).toEqual(["edited", "during"]);
		} finally {
			releaseStaging.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("revalidates relocation ownership after the final header reads", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-move-late-loss-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const readStarted = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const targetSessions = dir.join("late-target-sessions");
			const openFile = fs.promises.open;
			vi.spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
				if (typeof file === "string" && file === original && fs.existsSync(targetSessions)) {
					readStarted.resolve();
					await releaseRead.promise;
				}
				return openFile(file, flags, mode);
			});
			const move = manager.moveTo(dir.join("late-target-cwd"), targetSessions);
			const moveResult = move.then(
				() => undefined,
				(error: unknown) => error,
			);
			await readStarted.promise;
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			expect(
				await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
					profile: getSessionsDir(),
					key: `session:${id}`,
				}),
			).toBe(true);
			releaseRead.resolve();
			const moveError = await moveResult;
			expect(moveError).toBeInstanceOf(Error);
			expect((moveError as Error).message).toContain("another live omp process writes it");
			expect(fs.existsSync(original)).toBe(true);
			expect(fs.existsSync(path.join(targetSessions, path.basename(original)))).toBe(false);
		} finally {
			releaseRead.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("does not publish authoritative recovery to a path relocation vacated", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-authoritative-move-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const createFile = Bun.file;
		const stagingReady = Promise.withResolvers<void>();
		const releaseStaging = Promise.withResolvers<void>();
		let intercepted = false;
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			vi.spyOn(Bun, "file").mockImplementation((input, options) => {
				const file = createFile(input as string, options);
				if (
					intercepted ||
					typeof input !== "string" ||
					path.dirname(input) !== dir.path() ||
					!input.endsWith(".tmp")
				) {
					return file;
				}
				intercepted = true;
				const createWriter = file.writer.bind(file);
				vi.spyOn(file, "writer").mockImplementation(writerOptions => {
					const sink = createWriter(writerOptions);
					const end = sink.end.bind(sink);
					vi.spyOn(sink, "end").mockImplementation(async () => {
						stagingReady.resolve();
						await releaseStaging.promise;
						return end();
					});
					return sink;
				});
				return file;
			});
			const recovery = manager.recoverPersistenceFromCurrentState();
			await stagingReady.promise;
			const targetSessions = dir.join("authoritative-target-sessions");
			const move = manager.moveTo(dir.join("authoritative-target-cwd"), targetSessions);
			await waitFor(() => fs.existsSync(path.join(targetSessions, path.basename(original))), "the moved journal");
			releaseStaging.resolve();
			await Promise.all([recovery, move]);
			expect(fs.existsSync(original)).toBe(false);
			const moved = manager.getSessionFile()!;
			expect(moved).toBe(path.join(targetSessions, path.basename(original)));
			expect(userMessagesInJournal(moved)).toEqual(["before"]);
		} finally {
			releaseStaging.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("finishes authoritative recovery after relocation refuses ownership loss", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-authoritative-refusal-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const createFile = Bun.file;
		const stagingReady = Promise.withResolvers<void>();
		const releaseStaging = Promise.withResolvers<void>();
		const artifactStarted = Promise.withResolvers<void>();
		const releaseArtifact = Promise.withResolvers<void>();
		let intercepted = false;
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const oldArtifacts = original.slice(0, -".jsonl".length);
			fs.mkdirSync(oldArtifacts, { recursive: true });
			fs.writeFileSync(path.join(oldArtifacts, "artifact"), "saved");
			const targetSessions = dir.join("authoritative-refusal-target-sessions");
			const moved = path.join(targetSessions, path.basename(original));
			const newArtifacts = moved.slice(0, -".jsonl".length);
			vi.spyOn(Bun, "file").mockImplementation((input, options) => {
				const file = createFile(input as string, options);
				if (
					intercepted ||
					typeof input !== "string" ||
					path.dirname(input) !== dir.path() ||
					!input.endsWith(".tmp")
				) {
					return file;
				}
				intercepted = true;
				const createWriter = file.writer.bind(file);
				vi.spyOn(file, "writer").mockImplementation(writerOptions => {
					const sink = createWriter(writerOptions);
					const end = sink.end.bind(sink);
					vi.spyOn(sink, "end").mockImplementation(async () => {
						stagingReady.resolve();
						await releaseStaging.promise;
						return end();
					});
					return sink;
				});
				return file;
			});
			const renameFile = fs.promises.rename;
			vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
				if (source === oldArtifacts && destination === newArtifacts) {
					artifactStarted.resolve();
					await releaseArtifact.promise;
					const error = new Error("artifact move denied") as NodeJS.ErrnoException;
					error.code = "EACCES";
					throw error;
				}
				return renameFile(source, destination);
			});
			const recovery = manager.recoverPersistenceFromCurrentState().then(
				() => undefined,
				(error: unknown) => error,
			);
			await stagingReady.promise;
			const move = manager.moveTo(dir.join("authoritative-refusal-cwd"), targetSessions);
			const moveResult = move.then(
				() => undefined,
				(error: unknown) => error,
			);
			await artifactStarted.promise;
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			expect(
				await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
					profile: getSessionsDir(),
					key: `session:${id}`,
				}),
			).toBe(true);
			await waitFor(
				() => localLeaseBinding(getSessionsDir(), `session:${id}`) === "lost",
				"the victim to observe the peer claim",
			);
			releaseStaging.resolve();
			await new Promise<void>(resolve => setImmediate(resolve));
			releaseArtifact.resolve();
			const [recoveryError, moveError] = await Promise.all([recovery, moveResult]);
			expect(recoveryError).toBeUndefined();
			expect(moveError).toBeInstanceOf(Error);
			const journal = manager.getSessionFile()!;
			expect(journal).not.toBe(original);
			expect(manager.getHeader()?.continuationOf).toBe(id);
			expect(userMessagesInJournal(journal)).toEqual(["before"]);
		} finally {
			releaseStaging.resolve();
			releaseArtifact.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("materializes a header-only journal when relocation blocks its first publication", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-first-publish-move-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const createFile = Bun.file;
		const stagingReady = Promise.withResolvers<void>();
		const releaseStaging = Promise.withResolvers<void>();
		let intercepted = false;
		try {
			const id = manager.getSessionId();
			const original = manager.getSessionFile()!;
			vi.spyOn(Bun, "file").mockImplementation((input, options) => {
				const file = createFile(input as string, options);
				if (
					intercepted ||
					typeof input !== "string" ||
					path.dirname(input) !== dir.path() ||
					!input.endsWith(".tmp")
				) {
					return file;
				}
				intercepted = true;
				const createWriter = file.writer.bind(file);
				vi.spyOn(file, "writer").mockImplementation(writerOptions => {
					const sink = createWriter(writerOptions);
					const end = sink.end.bind(sink);
					vi.spyOn(sink, "end").mockImplementation(async () => {
						stagingReady.resolve();
						await releaseStaging.promise;
						return end();
					});
					return sink;
				});
				return file;
			});
			const ensure = manager.ensureOnDisk();
			await stagingReady.promise;
			const move = manager.moveTo(dir.join("first-publish-cwd"), dir.join("first-publish-sessions"));
			await waitFor(() => fs.existsSync(dir.join("first-publish-sessions")), "relocation target creation");
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			expect(
				await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
					profile: getSessionsDir(),
					key: `session:${id}`,
				}),
			).toBe(true);
			releaseStaging.resolve();
			await Promise.all([ensure, move]);
			const journal = manager.getSessionFile()!;
			expect(journal).not.toBe(original);
			expect(fs.existsSync(journal)).toBe(true);
			expect(manager.getHeader()?.continuationOf).toBe(id);
		} finally {
			releaseStaging.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("does not overwrite a contested destination while relocation drains", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-move-occupied-drain-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const readStarted = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		let foreignOwner: Awaited<ReturnType<typeof owner>> | undefined;
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const targetSessions = dir.join("occupied-target-sessions");
			const target = path.join(targetSessions, path.basename(original));
			const foreign = SessionManager.create(dir.path(), dir.join("foreign-sessions"), new FileSessionStorage());
			let foreignBytes: string;
			try {
				await foreign.ensureOnDisk();
				foreign.appendMessage({ role: "user", content: "remote", timestamp: 1 });
				await foreign.flush();
				foreignBytes = fs.readFileSync(foreign.getSessionFile()!, "utf8");
			} finally {
				await foreign.close();
			}
			const openFile = fs.promises.open;
			vi.spyOn(fs.promises, "open").mockImplementation(async (file, flags, mode) => {
				if (typeof file === "string" && file === original && fs.existsSync(targetSessions)) {
					readStarted.resolve();
					await releaseRead.promise;
				}
				return openFile(file, flags, mode);
			});
			const move = manager.moveTo(dir.join("occupied-target-cwd"), targetSessions);
			const moveResult = move.then(
				() => undefined,
				(error: unknown) => error,
			);
			await readStarted.promise;
			fs.writeFileSync(target, foreignBytes);
			expect(foreignBytes.length).toBe(fs.statSync(original).size);
			foreignOwner = await owner(foreign.getSessionId(), dir);
			manager.appendMessage({ role: "user", content: "during", timestamp: 2 });
			releaseRead.resolve();
			const moveError = await moveResult;
			expect(moveError).toBeInstanceOf(Error);
			expect(fs.readFileSync(target, "utf8")).toBe(foreignBytes);
			expect(userMessagesInJournal(original)).toEqual(["before", "during"]);
		} finally {
			releaseRead.resolve();
			foreignOwner?.kill("SIGKILL");
			await foreignOwner?.exited;
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("does not write post-rename appends to a recreated source", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-move-recreated-source-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const artifactStarted = Promise.withResolvers<void>();
		const releaseArtifact = Promise.withResolvers<void>();
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const foreign = SessionManager.create(
				dir.path(),
				dir.join("foreign-source-sessions"),
				new FileSessionStorage(),
			);
			let foreignBytes: string;
			try {
				await foreign.ensureOnDisk();
				foreign.appendMessage({ role: "user", content: "remote", timestamp: 1 });
				await foreign.flush();
				foreignBytes = fs.readFileSync(foreign.getSessionFile()!, "utf8");
			} finally {
				await foreign.close();
			}
			expect(foreignBytes.length).toBe(fs.statSync(original).size);
			const oldArtifacts = original.slice(0, -".jsonl".length);
			fs.mkdirSync(oldArtifacts, { recursive: true });
			fs.writeFileSync(path.join(oldArtifacts, "artifact"), "saved");
			const targetSessions = dir.join("recreated-target-sessions");
			const moved = path.join(targetSessions, path.basename(original));
			const newArtifacts = moved.slice(0, -".jsonl".length);
			const renameFile = fs.promises.rename;
			vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
				if (source === oldArtifacts && destination === newArtifacts) {
					artifactStarted.resolve();
					await releaseArtifact.promise;
				}
				return renameFile(source, destination);
			});
			const move = manager.moveTo(dir.join("recreated-target-cwd"), targetSessions);
			await artifactStarted.promise;
			fs.writeFileSync(original, foreignBytes);
			manager.appendMessage({ role: "user", content: "during", timestamp: 2 });
			expect(fs.readFileSync(original, "utf8")).toBe(foreignBytes);
			releaseArtifact.resolve();
			await move;
			expect(fs.readFileSync(original, "utf8")).toBe(foreignBytes);
			expect(userMessagesInJournal(manager.getSessionFile()!)).toEqual(["before", "during"]);
		} finally {
			releaseArtifact.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("does not roll back over a recreated source", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-move-rollback-occupied-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const artifactStarted = Promise.withResolvers<void>();
		const releaseArtifact = Promise.withResolvers<void>();
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const foreign = SessionManager.create(
				dir.path(),
				dir.join("foreign-rollback-sessions"),
				new FileSessionStorage(),
			);
			let foreignBytes: string;
			try {
				await foreign.ensureOnDisk();
				foreign.appendMessage({ role: "user", content: "remote", timestamp: 1 });
				await foreign.flush();
				foreignBytes = fs.readFileSync(foreign.getSessionFile()!, "utf8");
			} finally {
				await foreign.close();
			}
			expect(foreignBytes.length).toBe(fs.statSync(original).size);
			const oldArtifacts = original.slice(0, -".jsonl".length);
			fs.mkdirSync(oldArtifacts, { recursive: true });
			fs.writeFileSync(path.join(oldArtifacts, "artifact"), "saved");
			const targetSessions = dir.join("rollback-occupied-target-sessions");
			const moved = path.join(targetSessions, path.basename(original));
			const newArtifacts = moved.slice(0, -".jsonl".length);
			const renameFile = fs.promises.rename;
			vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
				if (source === oldArtifacts && destination === newArtifacts) {
					artifactStarted.resolve();
					await releaseArtifact.promise;
					const error = new Error("artifact move denied") as NodeJS.ErrnoException;
					error.code = "EACCES";
					throw error;
				}
				return renameFile(source, destination);
			});
			const move = manager.moveTo(dir.join("rollback-occupied-target-cwd"), targetSessions);
			const moveResult = move.then(
				() => undefined,
				(error: unknown) => error,
			);
			await artifactStarted.promise;
			fs.writeFileSync(original, foreignBytes);
			releaseArtifact.resolve();
			const moveError = await moveResult;
			expect(moveError).toBeInstanceOf(Error);
			expect(fs.readFileSync(original, "utf8")).toBe(foreignBytes);
			expect(fs.existsSync(moved)).toBe(true);
		} finally {
			releaseArtifact.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("validates each shared session path after reconnect", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-shared-validation-");
		const storage = new FileSessionStorage();
		const first = SessionManager.create(dir.path(), dir.path(), storage);
		let second: SessionManager | undefined;
		try {
			await first.ensureOnDisk();
			const firstFile = first.getSessionFile()!;
			const id = first.getSessionId();
			first.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await first.flush();
			const secondSessions = dir.join("shared-copy-sessions");
			fs.mkdirSync(secondSessions, { recursive: true });
			const secondFile = path.join(secondSessions, path.basename(firstFile));
			fs.copyFileSync(firstFile, secondFile);
			second = await SessionManager.open(secondFile, secondSessions, storage);
			second.appendMessage({ role: "user", content: "setup", timestamp: 2 });
			await second.flush();
			const foreign = SessionManager.create(
				dir.path(),
				dir.join("foreign-shared-sessions"),
				new FileSessionStorage(),
			);
			let foreignBytes: string;
			try {
				await foreign.ensureOnDisk();
				foreign.appendMessage({ role: "user", content: "remote", timestamp: 1 });
				await foreign.flush();
				foreignBytes = fs.readFileSync(foreign.getSessionFile()!, "utf8");
			} finally {
				await foreign.close();
			}
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			fs.writeFileSync(secondFile, foreignBytes);
			daemon.track((await daemonClient()).welcome.daemon.pid);
			await waitFor(() => {
				const binding = localLeaseBinding(getSessionsDir(), `session:${id}`);
				return binding === "live" || binding === "enrolled";
			}, "the shared claim's re-enrollment");
			expect(storage.hasSessionClaim(id, firstFile)).toBe(true);
			second.appendMessage({ role: "user", content: "second", timestamp: 3 });
			await second.flush();
			expect(fs.readFileSync(secondFile, "utf8")).toBe(foreignBytes);
			expect(second.getSessionFile()).not.toBe(secondFile);
			expect(userMessagesInJournal(second.getSessionFile()!)).toEqual(["before", "setup", "second"]);
		} finally {
			await second?.close();
			await first.close();
		}
	}, 30_000);

	it("moves a lazy draft after late daemon enrollment", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-lazy-move-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const id = manager.getSessionId();
			await waitFor(
				async () =>
					(
						await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", {
							profile: getSessionsDir(),
							ids: [id],
						})
					)[0],
				"lazy draft enrollment",
			);
			const original = manager.getSessionFile()!;
			const targetSessions = dir.join("lazy-target-sessions");
			await manager.moveTo(dir.join("lazy-target-cwd"), targetSessions);
			expect(manager.getSessionFile()).toBe(path.join(targetSessions, path.basename(original)));
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("validates a moved shared journal after reconnect", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-moved-shared-validation-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		let copy: SessionManager | undefined;
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const originalBytes = fs.readFileSync(original, "utf8");
			const targetSessions = dir.join("moved-shared-target-sessions");
			await manager.moveTo(dir.join("moved-shared-target-cwd"), targetSessions);
			const moved = manager.getSessionFile()!;
			expect(moved).not.toBe(original);
			fs.writeFileSync(original, originalBytes);
			copy = await SessionManager.open(original, dir.path(), storage);
			copy.appendMessage({ role: "user", content: "copy", timestamp: 2 });
			await copy.flush();
			const foreign = SessionManager.create(
				dir.path(),
				dir.join("foreign-moved-sessions"),
				new FileSessionStorage(),
			);
			let foreignBytes: string;
			try {
				await foreign.ensureOnDisk();
				foreign.appendMessage({ role: "user", content: "remote", timestamp: 1 });
				await foreign.flush();
				foreignBytes = fs.readFileSync(foreign.getSessionFile()!, "utf8");
			} finally {
				await foreign.close();
			}
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			fs.writeFileSync(moved, foreignBytes);
			daemon.track((await daemonClient()).welcome.daemon.pid);
			await waitFor(() => {
				const binding = localLeaseBinding(getSessionsDir(), `session:${id}`);
				return binding === "live" || binding === "enrolled";
			}, "the moved shared claim's re-enrollment");
			expect(storage.hasSessionClaim(id, original)).toBe(true);
			manager.appendMessage({ role: "user", content: "after", timestamp: 3 });
			await manager.flush();
			expect(fs.readFileSync(moved, "utf8")).toBe(foreignBytes);
			expect(manager.getSessionFile()).not.toBe(moved);
			expect(userMessagesInJournal(manager.getSessionFile()!)).toEqual(["before", "after"]);
		} finally {
			await copy?.close();
			await manager.close();
		}
	}, 30_000);

	it("revalidates relocation ownership after a cross-device copy", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-move-exdev-loss-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const copyStarted = Promise.withResolvers<void>();
		const releaseCopy = Promise.withResolvers<void>();
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const targetSessions = dir.join("exdev-target-sessions");
			const target = path.join(targetSessions, path.basename(original));
			const renameFile = fs.renameSync;
			vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
				if (source === original && destination === target) {
					const error = new Error("cross-device link not permitted") as NodeJS.ErrnoException;
					error.code = "EXDEV";
					throw error;
				}
				return renameFile(source, destination);
			});
			const copyFile = fs.promises.copyFile;
			vi.spyOn(fs.promises, "copyFile").mockImplementation(async (source, destination, mode) => {
				if (source === original && typeof destination === "string" && destination.startsWith(`${target}.`)) {
					const copied = copyFile(source, destination, mode);
					copyStarted.resolve();
					await releaseCopy.promise;
					return copied;
				}
				return copyFile(source, destination, mode);
			});
			const move = manager.moveTo(dir.join("exdev-target-cwd"), targetSessions);
			const moveResult = move.then(
				() => undefined,
				(error: unknown) => error,
			);
			await copyStarted.promise;
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			const connecting = daemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await connecting;
			daemon.track(peer.welcome.daemon.pid);
			expect(
				await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
					profile: getSessionsDir(),
					key: `session:${id}`,
				}),
			).toBe(true);
			releaseCopy.resolve();
			const moveError = await moveResult;
			expect(moveError).toBeInstanceOf(Error);
			expect((moveError as Error).message).toContain("another live omp process writes it");
			expect(fs.existsSync(original)).toBe(true);
			expect(fs.existsSync(target)).toBe(false);
		} finally {
			releaseCopy.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("does not roll back a moved journal after ownership is lost", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-move-rollback-loss-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const artifactStarted = Promise.withResolvers<void>();
		const releaseArtifact = Promise.withResolvers<void>();
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const oldArtifacts = original.slice(0, -".jsonl".length);
			fs.mkdirSync(oldArtifacts, { recursive: true });
			fs.writeFileSync(path.join(oldArtifacts, "artifact"), "saved");
			const targetSessions = dir.join("rollback-target-sessions");
			const moved = path.join(targetSessions, path.basename(original));
			const newArtifacts = moved.slice(0, -".jsonl".length);
			const renameFile = fs.promises.rename;
			vi.spyOn(fs.promises, "rename").mockImplementation(async (source, destination) => {
				if (source === oldArtifacts && destination === newArtifacts) {
					artifactStarted.resolve();
					await releaseArtifact.promise;
					const error = new Error("artifact move denied") as NodeJS.ErrnoException;
					error.code = "EACCES";
					throw error;
				}
				return renameFile(source, destination);
			});
			const move = manager.moveTo(dir.join("rollback-target-cwd"), targetSessions);
			const moveResult = move.then(
				() => undefined,
				(error: unknown) => error,
			);
			await artifactStarted.promise;
			expect(fs.existsSync(moved)).toBe(true);
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			expect(
				await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
					profile: getSessionsDir(),
					key: `session:${id}`,
				}),
			).toBe(true);
			releaseArtifact.resolve();
			const moveError = await moveResult;
			expect(moveError).toBeInstanceOf(Error);
			expect(fs.existsSync(moved)).toBe(true);
			expect(fs.existsSync(original)).toBe(false);
		} finally {
			releaseArtifact.resolve();
			vi.restoreAllMocks();
			await manager.close();
		}
	}, 30_000);

	it("refuses relocation after ownership is confirmed lost", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-move-refused-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			const originalBytes = fs.readFileSync(original);
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			expect(
				await peer.call<boolean>(SESSION_LEASES_KIND, "claim", {
					profile: getSessionsDir(),
					key: `session:${id}`,
				}),
			).toBe(true);
			await expect(manager.moveTo(dir.join("next-cwd"), dir.join("target-sessions"))).rejects.toThrow(
				"another live omp process writes it",
			);
			expect(manager.getSessionFile()).toBe(original);
			expect(fs.readFileSync(original)).toEqual(originalBytes);
			manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
			await manager.flush();
			const continuation = manager.getSessionFile()!;
			expect(continuation).not.toBe(original);
			expect(userMessagesInJournal(continuation)).toEqual(["before", "after"]);
			expect(fs.readFileSync(original)).toEqual(originalBytes);
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("keeps the original journal when a write reaches the restart gap before the successor", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-restart-");
		const manager = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			await manager.ensureOnDisk();
			const original = manager.getSessionFile()!;
			const id = manager.getSessionId();
			manager.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await manager.flush();
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			manager.appendMessage({ role: "user", content: "after", timestamp: 2 });
			await manager.flush();
			expect(manager.getSessionFile()).toBe(original);
			expect(manager.getSessionId()).toBe(id);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			manager.appendMessage({ role: "user", content: "later", timestamp: 3 });
			await manager.flush();
			expect(manager.getSessionFile()).toBe(original);
			expect(manager.getSessionId()).toBe(id);
			expect(
				await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", {
					profile: getSessionsDir(),
					ids: [id],
				}),
			).toEqual([true]);
			const reopened = await SessionManager.open(original, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				expect(
					reopened
						.getEntries()
						.flatMap(entry =>
							entry.type === "message" &&
							entry.message.role === "user" &&
							typeof entry.message.content === "string"
								? [entry.message.content]
								: [],
						),
				).toEqual(["before", "after", "later"]);
			} finally {
				await reopened.close();
			}
		} finally {
			await manager.close();
		}
	}, 30_000);

	it("leaves a journal replaced while offline untouched and continues in a sibling", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-replaced-");
		const victim = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		const other = SessionManager.create(dir.path(), dir.path(), new FileSessionStorage());
		try {
			await other.ensureOnDisk();
			other.appendMessage({ role: "user", content: "other", timestamp: 5 });
			await other.flush();
			const otherFile = other.getSessionFile()!;
			const otherBytes = fs.readFileSync(otherFile);
			await victim.ensureOnDisk();
			const original = victim.getSessionFile()!;
			const id = victim.getSessionId();
			victim.appendMessage({ role: "user", content: "before", timestamp: 1 });
			await victim.flush();
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			await waitForLeaseDisconnection(id);
			fs.copyFileSync(otherFile, original);
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"the victim's re-enrolled claim",
			);
			victim.appendMessage({ role: "user", content: "after", timestamp: 2 });
			await victim.flush();
			expect(fs.readFileSync(original)).toEqual(otherBytes);
			const continuation = victim.getSessionFile()!;
			expect(continuation).not.toBe(original);
			expect(victim.getHeader()?.continuationOf).toBe(id);
			const reopened = await SessionManager.open(continuation, dir.path(), new FileSessionStorage(), {
				suppressBreadcrumb: true,
			});
			try {
				expect(
					reopened
						.getEntries()
						.flatMap(entry =>
							entry.type === "message" &&
							entry.message.role === "user" &&
							typeof entry.message.content === "string"
								? [entry.message.content]
								: [],
						),
				).toEqual(["before", "after"]);
			} finally {
				await reopened.close();
			}
		} finally {
			await victim.close();
			await other.close();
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
