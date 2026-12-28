/**
 * What keeps a unit — and the daemon — alive, against a real daemon isolated
 * in a temp dir: explicit release, lease loss on disconnect and its reconnect
 * grace, `hold: "persist"`, `survive: "detached"` lease units across a daemon
 * crash, per-scope caps, idle daemon exit, and the unit env.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as children from "../../src/daemon/children";
import { DAEMON_IDLE_EXIT_GRACE_ENV, DAEMON_RESUME_LEASE_GRACE_ENV, GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { TEXT_PREDICT_KIND, textPredictKey } from "../../src/predict/protocol";
import { type DaemonConn, pidAlive, rejection, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

/**
 * Reconnect lease grace of the daemons whose tests wait it out (`DAEMON_RESUME_LEASE_GRACE_ENV`; 15 s by default):
 * long enough for a client to see the unit still held after its lease dropped or the daemon restarted.
 */
const LEASE_GRACE_MS = 750;
const LEASE_GRACE_ENV = { [DAEMON_RESUME_LEASE_GRACE_ENV]: String(LEASE_GRACE_MS) };
/**
 * Idle-exit grace of the daemon whose test waits it out (`DAEMON_IDLE_EXIT_GRACE_ENV`; 3 s by default):
 * long enough for the harness's first connect to land before the fresh daemon idles out.
 */
const IDLE_EXIT_GRACE_MS = 300;

let daemon: TestDaemon | undefined;

afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
});

async function startDaemon(
	env?: Record<string, string>,
): Promise<{ daemon: TestDaemon; conn: DaemonConn; root: string }> {
	const started = await TestDaemon.start({ env });
	daemon = started.daemon;
	return { ...started, root: started.daemon.root };
}

/** Prints `tick N` every 50 ms, forever. */
const TICKER = 'i=0; while :; do i=$((i+1)); echo "tick $i"; sleep 0.05; done';
const DETACHED_LEASES = { hold: "leases", survive: "detached", idleMs: 0 } as const;

async function lastTick(conn: DaemonConn, key: string): Promise<number> {
	const { text } = await conn.request({ op: "logs", unit: key, lines: 5, head: false, follow: false, timeoutMs: 0 });
	let last = 0;
	for (const match of text.matchAll(/tick (\d+)/g)) last = Math.max(last, Number(match[1]));
	return last;
}

/** Poll until `key` has printed past `tick`; returns the tick seen. */
function tickPast(conn: DaemonConn, key: string, tick: number): Promise<number> {
	return until(async () => {
		const last = await lastTick(conn, key);
		return last > tick ? last : undefined;
	}, `${key} past tick ${tick}`);
}

function waitExit(conn: DaemonConn, unit: string, timeoutMs = 5_000) {
	return conn.request({ op: "wait", unit, for: "exit", timeoutMs });
}

function exitOf(pid: number): Promise<true> {
	return until(() => (pidAlive(pid) ? undefined : true), `pid ${pid} to exit`);
}

async function liveKeys(conn: DaemonConn): Promise<string[]> {
	const { units } = await conn.request({ op: "list" });
	return units
		.filter(unit => unit.state !== "exited" && unit.state !== "failed")
		.map(unit => unit.key)
		.sort();
}

describe.skipIf(process.platform === "win32")("daemon unit lifecycle", () => {
	it("word prediction stops after the last editor releases it, not while another still uses it", async () => {
		const { conn, root, daemon: d } = await startDaemon();
		const other = await d.connect();
		const request = {
			op: "open",
			kind: TEXT_PREDICT_KIND,
			scope: GLOBAL_SCOPE,
			key: textPredictKey(root),
			params: {
				agentDir: root,
				historyDbPath: `${root}/history.db`,
				modelDir: `${root}/models`,
				stateDirs: { ngram: `${root}/ngram`, smollm: `${root}/smollm`, apple: `${root}/apple` },
			},
		} as const;
		const first = await conn.request(request);
		const second = await other.request(request);
		expect(second.unit.id).toBe(first.unit.id);
		await conn.request({ op: "release", lease: first.lease! });
		expect((await other.describe(second.unit.id)).leases).toBe(1);
		await other.request({ op: "release", lease: second.lease! });
		await until(async () => {
			const { units } = await conn.request({ op: "list", kind: TEXT_PREDICT_KIND });
			return units.some(unit => unit.id === first.unit.id) ? undefined : true;
		}, "word prediction to stop after the last release");
	}, 30_000);

	it("releasing the last lease of an idleMs 0 unit stops it right away instead of leaking the process", async () => {
		const { conn, root } = await startDaemon();
		const opened = await conn.openProc("leased", shProc("exec sleep 30", root), { policy: { idleMs: 0 } });

		await conn.request({ op: "release", lease: opened.lease! });
		const exit = await waitExit(conn, "leased");

		expect(exit).toMatchObject({ matched: true, unit: { state: "exited", exitReason: "idle" } });
		await exitOf(opened.unit.pids[0]);
	}, 30_000);

	it("a lease lost to a dropped connection keeps the unit for the reconnect grace (a client reconnecting within it adopts the same process), then the idle policy stops it", async () => {
		const { daemon: d, conn: holder, root } = await startDaemon(LEASE_GRACE_ENV);
		const observer = await d.connect();
		const proc = shProc("exec sleep 60", root);
		await holder.openProc("graced", proc, { policy: { idleMs: 0 } });
		const opened = await holder.openProc("rejoin", proc, { policy: { idleMs: 0 } });

		const closedAt = Date.now();
		await holder.close();
		// The daemon sees the drop asynchronously; reconnect once it has, as a real client would after its socket closed.
		await until(
			async () => ((await observer.describe("rejoin")).leases === 0 ? true : undefined),
			"the dropped rejoin lease",
		);
		const again = await observer.openProc("rejoin", proc, { policy: { idleMs: 0 } });
		expect(again.created).toBe(false);
		expect(again.unit).toMatchObject({ pids: opened.unit.pids, generation: opened.unit.generation, leases: 1 });

		const held = await until(async () => {
			const unit = await observer.describe("graced");
			return unit.leases === 0 ? unit : undefined;
		}, "the dropped lease");
		expect(held.state).toBe("running");
		expect(held.idleAt).toBeGreaterThanOrEqual(closedAt + LEASE_GRACE_MS);

		const exit = await waitExit(observer, "graced", LEASE_GRACE_MS + 10_000);
		expect(exit.matched).toBe(true);
		expect(exit.unit.exitedAt! - closedAt).toBeGreaterThanOrEqual(LEASE_GRACE_MS);
	}, 30_000);

	it("a hold: persist unit outlives every client and keeps the daemon up past its idle grace; once it stops the idle daemon exits", async () => {
		const { daemon: d, conn, root } = await startDaemon({ [DAEMON_IDLE_EXIT_GRACE_ENV]: String(IDLE_EXIT_GRACE_MS) });
		const opened = await conn.openProc("keeper", shProc("exec sleep 60", root), { policy: { hold: "persist" } });
		await conn.close();

		// Negative contract: nothing may stop the unit or the daemon once the idle grace has passed. The idle timer
		// runs in the daemon process and has no observable event, so a real wait past it (plus timer slack) is the only probe.
		await Bun.sleep(IDLE_EXIT_GRACE_MS + 300);
		expect(d.running).toBe(true);
		const back = await d.connect();
		const unit = await back.describe("keeper");
		expect(unit).toMatchObject({ state: "running", pids: opened.unit.pids, leases: 0 });
		expect(unit.idleAt).toBeUndefined();

		await back.request({ op: "stop", unit: "keeper", timeoutMs: 1_000 });
		await back.close();
		const exited = await Promise.race([d.exited.then(() => true), Bun.sleep(15_000).then(() => false)]);
		expect(exited).toBe(true);
	}, 30_000);

	it("hold: leases, survive: detached units keep their process and growing log across a daemon crash; a returning client retakes its lease, and one nobody retakes is idle-stopped once the reconnect grace passes", async () => {
		const { daemon: d, conn, root } = await startDaemon(LEASE_GRACE_ENV);
		const proc = shProc(TICKER, root);
		const leased = await conn.openProc("crash-leased", proc, { policy: DETACHED_LEASES });
		const orphan = await conn.openProc("crash-orphan", proc, { policy: DETACHED_LEASES });
		const ticksBefore = await tickPast(conn, "crash-leased", 2);

		await d.kill();
		expect(pidAlive(leased.unit.pids[0])).toBe(true);
		const restartedAt = Date.now();
		const next = await d.spawn();
		const again = await next.openProc("crash-leased", proc, { policy: DETACHED_LEASES });
		expect(again.created).toBe(false);
		expect(again.unit).toMatchObject({ state: "running", pids: leased.unit.pids, leases: 1 });
		expect(again.unit.idleAt).toBeUndefined();
		const held = await next.describe("crash-orphan");
		expect(held).toMatchObject({ state: "running", pids: orphan.unit.pids });
		expect(held.idleAt).toBeGreaterThanOrEqual(restartedAt + LEASE_GRACE_MS);
		await tickPast(next, "crash-leased", ticksBefore + 5);

		const exit = await waitExit(next, "crash-orphan", LEASE_GRACE_MS + 10_000);
		expect(exit).toMatchObject({ matched: true, unit: { exitReason: "idle" } });
		expect(exit.unit.exitedAt! - restartedAt).toBeGreaterThanOrEqual(LEASE_GRACE_MS);
		await exitOf(orphan.unit.pids[0]);
		expect(pidAlive(leased.unit.pids[0])).toBe(true);
	}, 30_000);

	it.skipIf(process.platform !== "linux")(
		"disposes a detached unit whose PID was not recorded before the daemon crashed",
		async () => {
			const { daemon: d, conn, root } = await startDaemon();
			const connected = Promise.withResolvers<void>();
			const socket = `${root}/hold.sock`;
			const barrier = Bun.listen({ unix: socket, socket: { open: () => connected.resolve(), data() {} } });
			try {
				const lookup = spyOn(children, "processStartTime").mockReturnValue(undefined);
				const script = 'import { createConnection } from "node:net"; createConnection(process.argv[1]);';
				const proc = { application: process.execPath, args: ["-e", script, socket], cwd: "/", env: {}, pty: false };
				const opened = await conn
					.openProc("untracked", proc, { policy: DETACHED_LEASES })
					.finally(() => lookup.mockRestore());
				const pid = opened.unit.pids[0];
				const stdout = `/proc/${pid}/fd/1`;
				await connected.promise;
				await d.kill();
				expect((await fs.readlink(stdout)).startsWith(`${root}/daemon/units/`)).toBe(true);

				await d.dispose();
				daemon = undefined;
				expect(pidAlive(pid)).toBe(false);
				await expect(fs.readlink(stdout)).rejects.toMatchObject({ code: "ENOENT" });
				await expect(fs.stat(root)).rejects.toMatchObject({ code: "ENOENT" });
			} finally {
				barrier.stop(true);
			}
		},
		30_000,
	);

	it.skipIf(process.platform !== "linux")(
		"disposes a cwd-only holder without signalling its non-fixture child",
		async () => {
			const { daemon: d, root } = await startDaemon();
			const connected = Promise.withResolvers<number>();
			const socket = `${root}/child.sock`;
			const barrier = Bun.listen({
				unix: socket,
				socket: { data: (_socket, data) => connected.resolve(Number(data.toString())) },
			});
			const script =
				'const s = require("node:net").createConnection(process.argv[1], () => s.write(String(process.pid)))';
			const holder = Bun.spawn(
				["/bin/sh", "-c", '(cd / && exec "$@") & wait', "sh", process.execPath, "-e", script, socket],
				{ cwd: root, stdout: "ignore", stderr: "ignore" },
			);
			try {
				const child = await connected.promise;
				await d.kill();
				await d.dispose();
				daemon = undefined;
				await holder.exited;
				expect(holder.signalCode).toBe("SIGKILL");
				expect(pidAlive(child)).toBe(true);
			} finally {
				barrier.stop(true);
				holder.kill();
				await holder.exited;
			}
		},
		30_000,
	);

	it("a detached unit refuses a PTY at open (never reaching the board) and stdin data on send, yet takes signals", async () => {
		const { conn, root } = await startDaemon();
		const opening = conn.openProc("detached-pty", shProc("exec sleep 30", root, { pty: true }), {
			policy: { hold: "detached" },
		});
		expect(await rejection(opening)).toContain("A detached service cannot allocate a PTY");
		expect((await conn.request({ op: "list" })).units).toEqual([]);

		await conn.openProc("detached-stdin", shProc("exec sleep 30", root), { policy: DETACHED_LEASES });
		const sending = conn.request({ op: "send", unit: "detached-stdin", data: "hello\n" });
		expect(await rejection(sending)).toContain("has no stdin");

		await conn.request({ op: "send", unit: "detached-stdin", signal: "SIGTERM" });
		expect((await waitExit(conn, "detached-stdin")).matched).toBe(true);
	}, 30_000);

	it("cap evicts the least recently used unleased unit of the scope, not merely the oldest one", async () => {
		const { conn, root } = await startDaemon();
		const proc = shProc("exec sleep 60", root);
		const open = (key: string) => conn.openProc(key, proc, { lease: false, policy: { cap: 2, hold: "persist" } });
		// The daemon (another process) orders use by millisecond `Date.now()`: the short sleeps keep the opens distinct.
		await open("old");
		await Bun.sleep(10);
		await open("newer");
		await Bun.sleep(10);
		// Using `old` again makes `newer` the least recently used.
		expect((await open("old")).created).toBe(false);
		await Bun.sleep(10);
		await open("third");

		expect(await liveKeys(conn)).toEqual(["old", "third"]);
		expect(await conn.describe("newer")).toMatchObject({ state: "exited", exitReason: "evicted" });
	}, 30_000);

	it("cap never evicts a leased unit, even when that leaves the scope over the cap", async () => {
		const { conn, root } = await startDaemon();
		const pinned = ["pinned-a", "pinned-b", "pinned-c"];
		for (const key of pinned) await conn.openProc(key, shProc("exec sleep 60", root), { policy: { cap: 2 } });
		expect(await liveKeys(conn)).toEqual(pinned);
	}, 30_000);

	it("a unit runs with exactly the env of its open request, never inheriting the daemon's env", async () => {
		const { conn, root } = await startDaemon({ OMP_UNIT_MARKER: "daemon", OMP_DAEMON_ONLY: "leak" });
		await conn.openProc(
			"env",
			// oxlint-disable-next-line no-template-curly-in-string -- shell parameter expansion, not a JS template
			shProc('echo "marker=$OMP_UNIT_MARKER only=${OMP_DAEMON_ONLY-unset}"; read hold', root, {
				env: { OMP_UNIT_MARKER: "request" },
			}),
		);

		const printed = await conn.request({
			op: "wait",
			unit: "env",
			for: "ready",
			pattern: "^marker=.*$",
			timeoutMs: 5_000,
		});
		expect(printed.match).toBe("marker=request only=unset");
	}, 30_000);
});
