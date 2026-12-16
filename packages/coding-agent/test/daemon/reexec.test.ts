// Integration test: a real daemon re-execs itself in place (same pid, new image) and must carry its
// `survive: "exec"` units across. Progress is observed by polling with a deadline.
//
// The upgrade seam: the daemon re-execs when a client's hello presents a build newer than its own
// (`compareDaemonBuilds`, server.ts `#upgrade`). `DaemonClient` always sends this process's own
// `daemonBuildId()`, so the newer/older clients here speak the documented wire protocol directly
// (hello line, then `{ id, op }` requests) with a chosen build string and this checkout's entry as
// `exe`, which is exactly what a newer install's client sends.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection } from "@oh-my-pi/pi-natives";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import { daemonEndpoint, daemonTokenPath, unitLogDir } from "../../src/daemon/paths";
import {
	DAEMON_PROTOCOL_VERSION,
	type DaemonClient,
	type DaemonHello,
	GLOBAL_SCOPE,
	type UnitSnapshot,
} from "../../src/daemon/protocol";
import { openDaemonTouch } from "../../src/daemon/touch-client";
import { SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { SessionManager } from "../../src/session/session-manager";
import { resolveCliEntryCmd } from "../../src/subprocess/worker-client";
import { daemonLockHeld, IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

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

/** A control connection that presents `build` in its hello. */
async function wireClient(build: string) {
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
		client: { pid: process.pid, build, exe: resolveCliEntryCmd() },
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

/** Have a newer-build client trigger the re-exec, then return a client of the re-exec'd daemon. */
async function upgradeToNewer(): Promise<DaemonClient> {
	// The shared client must not race the re-exec gap by spawning a second daemon.
	await closeDaemonClient();
	const newer = await wireClient("999.0.0+1");
	try {
		expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: true });
		await newer.closed;
	} finally {
		newer.close();
	}
	return waitFor(() => probeDaemon(), "the re-exec'd daemon to answer");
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

it("declines an upgrade as busy while a touch route is open, and accepts it once the route closes", async () => {
	const route = await openDaemonTouch("step");
	if (!route) throw new Error("Daemon touch route unavailable");
	const newer = await wireClient("999.0.0+1");
	try {
		// A newer client must be able to tell "come back later" from "not newer".
		expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "busy" });
		route.close();
		// The revoke reaches the broker asynchronously; until then the daemon still answers busy.
		await waitFor(async () => {
			const result = (await newer.request({ op: "upgrade" })) as { reexec: boolean; reason?: string };
			if (!result.reexec) expect(result.reason).toBe("busy");
			return result.reexec;
		}, "the daemon to accept the upgrade");
		await newer.closed;
	} finally {
		newer.close();
	}
});

it("keeps a move's fence through publication instead of upgrading under its coordinator", async () => {
	const client = await daemonClient();
	const { token } = await client.call<{ token: string }>(SESSION_LEASES_KIND, "beginMove", { profile: harness.dir });
	const newer = await wireClient("999.0.0+1");
	try {
		await client.call(SESSION_LEASES_KIND, "publishing", { token });
		expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: false, reason: "busy" });
		await client.call(SESSION_LEASES_KIND, "endMove", { token });
		expect(await newer.request({ op: "upgrade" })).toEqual({ reexec: true });
		await newer.closed;
	} finally {
		newer.close();
	}
});

describe.skipIf(process.platform === "win32")("daemon in-place re-exec", () => {
	it.each(["crash", "upgrade"] as const)(
		"keeps an idle journal exclusively owned through a daemon %s",
		async mode => {
			const first = await daemonClient();
			const { pid, startedAt } = first.welcome.daemon;
			harness.track(pid);
			const manager = SessionManager.create(harness.dir, path.join(harness.dir, "journals"));
			const sessionId = manager.getSessionId();
			const sessionFile = manager.getSessionFile()!;
			const profile = getSessionsDir();
			const probe = (peer: DaemonClient) =>
				peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [sessionId] });
			const resumesElsewhere = async () => {
				const child = Bun.spawn(
					[
						process.execPath,
						"-e",
						`
					import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
					const [file, dir] = process.argv.slice(-2);
					const renamed = await SessionManager.renameSessionTitle(file, "other writer");
					const session = await SessionManager.open(file, dir);
					session.appendMessage({ role: "user", content: "entry from the other writer", timestamp: Date.now() });
					await session.close();
					process.stdout.write(JSON.stringify({ renamed, file: session.getSessionFile() }));
					`,
						sessionFile,
						path.dirname(sessionFile),
					],
					{ env: process.env, stdout: "pipe", stderr: "pipe" },
				);
				const [code, output, error] = await Promise.all([
					child.exited,
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				expect(code, error).toBe(0);
				const fork: { renamed: string | null; file: string } = JSON.parse(output);
				expect(fork.renamed).toBeNull();
				expect(fork.file).not.toBe(sessionFile);
				expect(await Bun.file(fork.file).text()).toContain("entry from the other writer");
			};
			let successor: DaemonClient | undefined;
			try {
				await manager.ensureOnDisk();
				manager.appendMessage({ role: "user", content: "original before replacement", timestamp: 1 });
				await manager.flush();
				expect(await probe(first)).toEqual([true]);
				if (mode === "crash") {
					process.kill(pid, "SIGKILL");
					await waitFor(() => !daemonLockHeld(), "the killed daemon to release its lock");
					await closeDaemonClient();
					await resumesElsewhere(); // The original cannot have reconnected yet.
					successor = await daemonClient();
					harness.track(successor.welcome.daemon.pid);
					expect(successor.welcome.daemon.pid).not.toBe(pid);
				} else {
					successor = await upgradeToNewer();
					expect(successor.welcome.daemon.pid).toBe(pid);
					expect(successor.welcome.daemon.startedAt).toBeGreaterThan(startedAt);
				}
				expect(await probe(successor)).toEqual([true]);
				await resumesElsewhere();
				manager.appendMessage({ role: "user", content: "original after replacement", timestamp: 2 });
				await manager.flush();
				const journal = await Bun.file(sessionFile).text();
				expect(journal).toContain("original after replacement");
				expect(journal).not.toContain("entry from the other writer");
				const move = await successor.call<{ token: string; owners: SessionOwnerInfo[] }>(
					SESSION_LEASES_KIND,
					"beginMove",
					{ profile },
				);
				try {
					expect(move.owners).toContainEqual({
						id: sessionId,
						file: sessionFile,
						cwd: harness.dir,
						directories: [],
					});
				} finally {
					await successor.call(SESSION_LEASES_KIND, "endMove", { token: move.token });
				}
			} finally {
				try {
					await manager.close();
				} finally {
					if (mode === "upgrade") successor?.close();
				}
			}
			const peer = await daemonClient();
			expect(await probe(peer)).toEqual([false]);
		},
		30_000,
	);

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

			// The same shell process keeps counting: its pipes crossed the exec.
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
				// Output printed after the exec reaches the log too.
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
