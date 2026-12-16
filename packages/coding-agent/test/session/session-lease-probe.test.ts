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
import { __resetDirsFromEnvForTests, getSessionsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../src/daemon/client";
import { daemonDir, daemonEndpoint } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");
const DROP_LISTENER = path.join(import.meta.dir, "../fixtures/lease-drop-listener.ts");

interface DropListener {
	readonly drops: number;
	/** Closes stdin. The listener then stops and removes its socket. */
	stop(): Promise<void>;
	kill(): void;
}

/** Runs the drop listener on `socket` in its own process and resolves once it listens. */
async function dropListener(socket: string): Promise<DropListener> {
	const child = Bun.spawn([process.execPath, DROP_LISTENER, socket], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const ready = Promise.withResolvers<void>();
	let drops = 0;
	void (async () => {
		let buffered = "";
		for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
			buffered += chunk;
			for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				if (line === "ready") ready.resolve();
				else if (line === "drop") drops++;
			}
		}
		ready.reject(new Error(`Drop listener exited: ${await new Response(child.stderr).text()}`));
	})();
	await ready.promise;
	let stopped = false;
	return {
		get drops() {
			return drops;
		},
		async stop() {
			if (!stopped) child.stdin.end();
			stopped = true;
			await child.exited;
		},
		kill() {
			child.kill("SIGKILL");
		},
	};
}

/** The journal's physical records as written: title slot, header id, then each entry's identity and text. */
function journal(file: string) {
	const [title, header, ...entries] = fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line));
	return {
		title: title.type,
		header: header.id,
		entries: entries.map(entry => ({ id: entry.id, parentId: entry.parentId, content: entry.message?.content })),
	};
}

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
 * clients and refuses every request as restarting, refuses every hello as shutting down, drops
 * the connection on the first request after the hello, or holds that request: it prints "asked",
 * answers once its stdin gets a line, and prints "continued" when the same connection asks again.
 * It runs in its own process because a synchronous lease claim blocks this thread while it waits.
 */
async function exitingDaemon(refuse: "request" | "hello" | "drop" | "hold") {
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
let answer;
await IpcServer.listen(endpoint, { framing: "lines" }, conn => {
	let welcomed = false;
	let held = false;
	conn.start(line => {
		if (refuse === "hello") {
			conn.send(JSON.stringify({ error: "Daemon is shutting down" }));
			conn.end();
		} else if (welcomed && refuse === "drop") {
			conn.end();
		} else if (welcomed && refuse === "hold") {
			process.stdout.write(held ? "continued" : "asked");
			held = true;
			answer = () => conn.send(JSON.stringify({ id: JSON.parse(line).id, ok: true, result: "held" }));
		} else if (welcomed) {
			conn.send(JSON.stringify({ id: JSON.parse(line).id, ok: false, error: "Daemon is restarting" }));
		} else {
			welcomed = true;
			conn.send(welcome);
		}
	}, () => {});
});
process.stdout.write("ready");
for await (const _ of console) answer();`,
			daemonEndpoint(),
			refuse,
			JSON.stringify(welcome),
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const reader = child.stdout.getReader();
	const { value } = await reader.read();
	reader.releaseLock();
	if (new TextDecoder().decode(value) !== "ready") {
		child.kill();
		throw new Error(`Stand-in daemon did not start: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

/**
 * A separate realm holding a draft claim made before any daemon runs. Its enrollment timer never fires by itself:
 * the first line on its stdin runs that timer and then `act` at once, while the enrollment is unanswered, and
 * the second line releases the lease `act` put in `lease`. It prints a word after each step.
 */
async function offlineRealm(id: string, dir: TempDir, act: string) {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { FileSessionStorage, tryAcquireSessionLease } from ${JSON.stringify(STORAGE)};
const [id, file, cwd] = process.argv.slice(-3);
const setInterval = globalThis.setInterval;
let enroll, lease;
globalThis.setInterval = (run, ms) => ms === 500 ? ((enroll = run), setInterval(() => {}, 60_000)) : setInterval(run, ms);
const release = new FileSessionStorage().claimSession(id, file, { draftCwd: cwd });
process.stdout.write("offline");
const lines = console[Symbol.asyncIterator]();
await lines.next();
// A named pipe cannot be checked for a daemon, so on Windows the first claim already probed and backs off for 1 s.
if (process.platform === "win32") await Bun.sleep(1_100);
enroll();
${act}
process.stdout.write(lease ? "held" : "refused");
await lines.next();
lease?.release();
process.stdout.write("released");
await lines.next();`,
			id,
			dir.join("draft.jsonl"),
			dir.path(),
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const output = child.stdout.getReader();
	const next = async () => new TextDecoder().decode((await output.read()).value);
	expect(await next()).toBe("offline");
	return {
		step: () => {
			child.stdin.write("\n");
			child.stdin.flush();
			return next();
		},
		async [Symbol.asyncDispose]() {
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

	it("keeps the event loop running while a daemon is slow to answer an idle session's enrollment", async () => {
		await using daemon = await IsolatedDaemon.create();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		try {
			const slow = await exitingDaemon("hold");
			const output = slow.stdout.getReader();
			const next = async () => new TextDecoder().decode((await output.read()).value);
			try {
				expect(await next()).toBe("asked");
				// A thread blocked on the answer gets here only after giving this connection up.
				slow.stdin.write("\n");
				slow.stdin.flush();
				expect(await next()).toBe("continued");
			} finally {
				slow.kill("SIGKILL");
				await slow.exited;
			}
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"enrollment with the next daemon",
			);
			lease!.assertHeld();
		} finally {
			lease!.release();
		}
	}, 30_000);

	it("asks again on a new connection when a daemon never answers an idle session's enrollment", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const lease = tryAcquireSessionLease(Bun.randomUUIDv7());
		expect(lease).not.toBeNull();
		try {
			const silent = await exitingDaemon("hold");
			const output = silent.stdout.getReader();
			const next = async () => new TextDecoder().decode((await output.read()).value);
			try {
				expect(await next()).toBe("asked");
				// Nothing else in this realm asks the daemon anything: only the enrollment's own deadline can move on.
				expect(await next()).toBe("asked");
				lease!.assertHeld();
			} finally {
				silent.kill("SIGKILL");
				await silent.exited;
			}
		} finally {
			lease!.release();
		}
	}, 30_000);

	it("reports nonlocal sessions as unknown when enrollment stalls a probe", async () => {
		await using _daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-probe-stall-");
		const localId = Bun.randomUUIDv7();
		const remoteId = Bun.randomUUIDv7();
		const child = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
import { FileSessionStorage, probeSessionLeases } from ${JSON.stringify(STORAGE)};
const [localId, remoteId, file, cwd] = process.argv.slice(-4);
const setInterval = globalThis.setInterval;
globalThis.setInterval = (run, ms) => (ms === 500 ? setInterval(() => {}, 60_000).unref() : setInterval(run, ms));
const release = new FileSessionStorage().claimSession(localId, file, { draftCwd: cwd });
if (!release) throw new Error("Expected offline draft claim");
process.stdout.write("offline");
const lines = console[Symbol.asyncIterator]();
await lines.next();
if (process.platform === "win32") await Bun.sleep(1_100);
const report = probeSessionLeases([localId, remoteId]);
release();
process.stdout.write(JSON.stringify(report));
await lines.return?.();`,
				localId,
				remoteId,
				dir.join("draft.jsonl"),
				dir.path(),
			],
			{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		const output = child.stdout.getReader();
		const decoder = new TextDecoder();
		try {
			expect(decoder.decode((await output.read()).value)).toBe("offline");
			const silent = await exitingDaemon("hold");
			const silentOutput = silent.stdout.getReader();
			try {
				child.stdin.write("\n");
				child.stdin.flush();
				expect(decoder.decode((await silentOutput.read()).value)).toBe("asked");
				let raw = "";
				for (;;) {
					const chunk = await output.read();
					if (chunk.done) break;
					raw += decoder.decode(chunk.value, { stream: true });
				}
				raw += decoder.decode();
				if (!raw) {
					await child.exited;
					throw new Error(`Probe child exited without output: ${await new Response(child.stderr).text()}`);
				}
				expect(JSON.parse(raw)).toEqual({ held: [localId], unknown: [remoteId] });
			} finally {
				silent.kill("SIGKILL");
				await silent.exited;
			}
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
	}, 30_000);

	it("gives back an enrollment released on its way before the session is claimed again", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-retake-");
		const id = Bun.randomUUIDv7();
		await using realm = await offlineRealm(id, dir, "release(); lease = tryAcquireSessionLease(id);");
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		const params = { profile: getSessionsDir(), ids: [id] };
		expect(await realm.step()).toBe("held");
		expect(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params)).toEqual([true]);
		const { token, owners } = await peer.call<{ token: string; owners: SessionOwnerInfo[] }>(
			SESSION_LEASES_KIND,
			"beginMove",
			{ profile: params.profile },
		);
		await peer.call(SESSION_LEASES_KIND, "endMove", { token });
		expect(owners).toEqual([]); // The new claim does not carry the released draft's identity.
		expect(await realm.step()).toBe("released");
		expect(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params)).toEqual([false]);
	}, 30_000);

	it("stops the next claim when an enrollment on its way is refused", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-refused-");
		const id = Bun.randomUUIDv7();
		await using realm = await offlineRealm(
			id,
			dir,
			`try { lease = tryAcquireSessionLease("other"); } catch (error) {
	if (!error.message.includes("Another writer holds")) throw error;
}`,
		);
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		// Another process claimed the session before the realm reached the daemon.
		const claim = { profile: getSessionsDir(), key: `session:${id}` };
		expect(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
		expect(await realm.step()).toBe("refused");
	}, 30_000);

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

	// The listener runs on this test's main thread. The lease bridge blocks that thread in Atomics.wait
	// while it awaits a reply. The drop cannot land until that wait ends. This covers the 10 s reply timeout.
	it("enrolls an offline draft after a lease reply timed out on a stalled endpoint", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-dropped-daemon-");
		const id = Bun.randomUUIDv7();
		const storage = new FileSessionStorage();
		const release = storage.claimSession(id, dir.join("draft.jsonl"), { draftCwd: dir.path() });
		expect(release).not.toBeNull();
		const socket = daemonEndpoint();
		let attempts = 0;
		const barrier = Bun.listen({
			unix: socket,
			socket: {
				open(connection) {
					attempts++;
					connection.end();
				},
				data() {},
			},
		});
		let second: (() => void) | null = null;
		try {
			await waitFor(() => attempts >= 1, "dropped daemon connection");
			barrier.stop(true);
			fs.rmSync(socket, { force: true });
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"offline draft enrollment after a dropped connection",
				10_000,
			);
			second = storage.claimSession(Bun.randomUUIDv7(), dir.join("second.jsonl"), { draftCwd: dir.path() });
			expect(second).not.toBeNull();
		} finally {
			second?.();
			release!();
			barrier.stop(true);
		}
	}, 30_000);

	it("enrolls an offline draft after its daemon dropped the first connection", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-dropped-daemon-");
		const id = Bun.randomUUIDv7();
		const storage = new FileSessionStorage();
		const release = storage.claimSession(id, dir.join("draft.jsonl"), { draftCwd: dir.path() });
		expect(release).not.toBeNull();
		const socket = daemonEndpoint();
		// The daemon dir is cross-platform scratch space; a marker appended to
		// the endpoint itself would name a Windows pipe instead of a file.
		const notice = path.join(daemonDir(), "barrier-connected");
		// The barrier runs out of process so it can drop the handshake immediately:
		// the main thread is inside Atomics.wait while the worker connects.
		const barrier = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
import * as fs from "node:fs";
let attempts = 0;
Bun.listen({
	unix: ${JSON.stringify(socket)},
	socket: {
		open(connection) {
			attempts++;
			fs.writeFileSync(${JSON.stringify(notice)}, String(attempts));
			connection.end();
		},
		data() {},
	},
});`,
			],
			{ env: process.env, stdin: "ignore", stdout: "ignore", stderr: "inherit" },
		);
		let second: (() => void) | null = null;
		try {
			await waitFor(() => fs.existsSync(notice), "dropped daemon connection", 15_000);
			barrier.kill("SIGKILL");
			await barrier.exited;
			fs.rmSync(socket, { force: true });
			fs.rmSync(notice, { force: true });
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"offline draft enrollment after a dropped connection",
				10_000,
			);
			second = storage.claimSession(Bun.randomUUIDv7(), dir.join("second.jsonl"), { draftCwd: dir.path() });
			expect(second).not.toBeNull();
		} finally {
			second?.();
			release!();
			barrier.kill("SIGKILL");
			await barrier.exited;
			// The real daemon owns the socket by now. The harness removes its dir either way.
			fs.rmSync(notice, { force: true });
		}
	}, 30_000);

	it("keeps two offline sessions saving after repeated dropped lease connections", async () => {
		await using daemon = await IsolatedDaemon.create(); // Started only after the drops.
		using root = TempDir.createSync("omp-lease-disk-");
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		setAgentDir(root.join("agent")); // A private profile for both claims.
		const sessionDir = root.join("sessions");
		const managers = ["A", "B"].map(() => SessionManager.create(root.path(), sessionDir, new FileSessionStorage()));
		const user = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
		const ids: string[][] = [[], []];
		let listener: DropListener | undefined;
		try {
			for (const [index, manager] of managers.entries()) {
				await manager.ensureOnDisk();
				ids[index].push(manager.appendMessage(user(`${"AB"[index]} before`)));
			}
			listener = await dropListener(daemonEndpoint());
			// More losses than the old per-process cap of three. Stock 19.6.1 fences the profile on the
			// first loss and stops retrying. The disk assertions below then report its lost entries.
			await waitFor(() => listener!.drops >= 4, "four dropped lease connections", 10_000).catch(() => undefined);
			const drops = listener.drops;
			for (const [index, manager] of managers.entries()) {
				ids[index].push(manager.appendMessage(user(`${"AB"[index]} during`)));
			}
			await listener.stop();
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const sessionIds = managers.map(manager => manager.getSessionId());
			const params = { profile: getSessionsDir(), ids: sessionIds };
			// Checked after the disk assertions. A stock build then fails on lost entries first.
			const recognized = await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params)).every(Boolean),
				"broker recognition of both original claims",
				12_000,
			).then(
				() => true,
				() => false,
			);
			for (const [index, manager] of managers.entries()) {
				ids[index].push(manager.appendMessage(user(`${"AB"[index]} after`)));
			}
			const files = managers.map(manager => manager.getSessionFile()!);
			const closeErrors = await Promise.all(
				managers.map(manager =>
					manager.close().then(
						() => undefined,
						(error: Error) => error.message,
					),
				),
			);
			for (const [index, file] of files.entries()) {
				const label = "AB"[index];
				const [before, during, after] = ids[index];
				expect(journal(file)).toEqual({
					title: "title",
					header: sessionIds[index],
					entries: [
						{ id: before, parentId: null, content: `${label} before` },
						{ id: during, parentId: before, content: `${label} during` },
						{ id: after, parentId: during, content: `${label} after` },
					],
				});
				const reopened = await SessionManager.open(file, sessionDir, new FileSessionStorage(), {
					suppressBreadcrumb: true,
				});
				expect(reopened.getSessionId()).toBe(sessionIds[index]);
				expect(reopened.getEntries().map(entry => [entry.id, entry.parentId])).toEqual([
					[before, null],
					[during, before],
					[after, during],
				]);
			}
			expect(closeErrors).toEqual([undefined, undefined]);
			expect(drops).toBeGreaterThan(3);
			expect(recognized).toBe(true);
		} finally {
			listener?.kill();
			await Promise.all(managers.map(manager => manager.close().catch(() => undefined)));
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			__resetDirsFromEnvForTests();
		}
	}, 60_000);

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

	// Windows has no SIGSTOP to stall a daemon with.
	it.skipIf(process.platform === "win32")(
		"takes a claim back from a daemon that stalled past the reply deadline and then went on",
		async () => {
			await using _daemon = await IsolatedDaemon.running();
			const peer = await daemonClient();
			const { pid } = peer.welcome.daemon;
			const profile = getSessionsDir();
			const held = async (id: string) =>
				(await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] }))[0];
			const id = Bun.randomUUIDv7();
			const lease = tryAcquireSessionLease(id);
			expect(await held(id)).toBe(true);
			try {
				process.kill(pid, "SIGSTOP");
				try {
					// Blocks until the deadline, then gives the connection up.
					tryAcquireSessionLease(Bun.randomUUIDv7())!.release();
				} finally {
					process.kill(pid, "SIGCONT");
				}
				// The daemon granting a new claim means the next connection already asked for the old one.
				await waitFor(async () => {
					const next = Bun.randomUUIDv7();
					const nextLease = tryAcquireSessionLease(next);
					try {
						return await held(next);
					} finally {
						nextLease!.release();
					}
				}, "a claim on the next connection");
				lease!.assertHeld();
			} finally {
				lease!.release();
			}
			expect(await held(id)).toBe(false);
		},
		40_000,
	);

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
