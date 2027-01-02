/**
 * `OMP_DAEMON_IDLE_GRACE_MS` is the daemon's idle-exit wait after its last client
 * disconnects: `-1` keeps the daemon running indefinitely, `0` / other negative /
 * non-numeric values fall back to the 3 s default, and a long grace (including one
 * past `setTimeout`'s 32-bit limit) does not collapse into a near-instant exit.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import { DAEMON_IDLE_EXIT_GRACE_ENV, graceMsFromEnv } from "../../src/daemon/protocol";
import { type DaemonConn, TestDaemon, until } from "../fixtures/daemon-proc-harness";

const DEFAULT_GRACE_MS = 3_000;
/** A 24 h grace, as metaharness sets it. */
const DAY_MS = 24 * 60 * 60 * 1_000;

let daemon: TestDaemon | undefined;

afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
}, TestDaemon.DISPOSE_TIMEOUT_MS);

async function startDaemon(env: Record<string, string>): Promise<{ daemon: TestDaemon; conn: DaemonConn }> {
	const started = await TestDaemon.start({ env });
	daemon = started.daemon;
	return started;
}

describe("daemon idle grace from env", () => {
	it("parses OMP_DAEMON_IDLE_GRACE_MS as a JavaScript number, honoring -1 as infinite and falling back on 0, other negatives, blank, non-finite, or non-numeric values", () => {
		const saved = process.env[DAEMON_IDLE_EXIT_GRACE_ENV];
		try {
			for (const [value, expected] of [
				["-1", Number.POSITIVE_INFINITY],
				[" -1 ", Number.POSITIVE_INFINITY],
				["1", 1],
				["3000", 3000],
				["2.5", 2.5],
				["0.5", 0.5],
				["1e6", 1_000_000],
				["0x1000", 4096],
				[" 250 ", 250],
			] as const) {
				process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = value;
				expect(graceMsFromEnv(DAEMON_IDLE_EXIT_GRACE_ENV, DEFAULT_GRACE_MS, { allowInfinite: true })).toBe(
					expected,
				);
			}
			for (const value of ["0", "-0", "-2", "5s", "abc", "", "   ", "Infinity", "-Infinity", "NaN"]) {
				process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = value;
				expect(graceMsFromEnv(DAEMON_IDLE_EXIT_GRACE_ENV, DEFAULT_GRACE_MS, { allowInfinite: true })).toBe(
					DEFAULT_GRACE_MS,
				);
			}
			// Without allowInfinite (e.g. resume lease grace), -1 still falls back to the default.
			process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = "-1";
			expect(graceMsFromEnv(DAEMON_IDLE_EXIT_GRACE_ENV, DEFAULT_GRACE_MS)).toBe(DEFAULT_GRACE_MS);
			delete process.env[DAEMON_IDLE_EXIT_GRACE_ENV];
			expect(graceMsFromEnv(DAEMON_IDLE_EXIT_GRACE_ENV, DEFAULT_GRACE_MS, { allowInfinite: true })).toBe(
				DEFAULT_GRACE_MS,
			);
		} finally {
			if (saved === undefined) delete process.env[DAEMON_IDLE_EXIT_GRACE_ENV];
			else process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = saved;
		}
	});

	it("stays alive past the 3 s default when OMP_DAEMON_IDLE_GRACE_MS is -1", async () => {
		const { conn, daemon: d } = await startDaemon({ [DAEMON_IDLE_EXIT_GRACE_ENV]: "-1" });
		await conn.close();
		await Bun.sleep(4_000);
		expect(d.running).toBe(true);
	}, 30_000);

	it("waits the 3 s default after the last client leaves when the grace is 0", async () => {
		const { conn, daemon: d } = await startDaemon({ [DAEMON_IDLE_EXIT_GRACE_ENV]: "0" });
		await conn.close();
		await Bun.sleep(1_200);
		expect(d.running).toBe(true);
		const exited = await Promise.race([d.exited.then(() => true), Bun.sleep(3_000).then(() => false)]);
		expect(exited).toBe(true);
	}, 30_000);

	it("stays up well past the 3 s default when the grace is 24 hours", async () => {
		const { conn, daemon: d } = await startDaemon({ [DAEMON_IDLE_EXIT_GRACE_ENV]: String(DAY_MS) });
		await conn.close();
		await Bun.sleep(4_000);
		expect(d.running).toBe(true);
	}, 30_000);

	it("a client reconnecting just before the deadline keeps the daemon up for a fresh full grace", async () => {
		const { conn, daemon: d } = await startDaemon({ [DAEMON_IDLE_EXIT_GRACE_ENV]: "2000" });
		await conn.close();
		await Bun.sleep(1_500);
		const ping = await d.connect();
		expect(await ping.request({ op: "ping" })).toMatchObject({ pid: d.pid });
		await ping.close();
		await Bun.sleep(1_000);
		expect(d.running).toBe(true);
		const exited = await Promise.race([d.exited.then(() => true), Bun.sleep(3_000).then(() => false)]);
		expect(exited).toBe(true);
		expect(FileLock.isHeld(path.join(d.dir, "daemon.lock"))).toBe(false);
	}, 30_000);

	it("does not collapse a grace past the 32-bit timer limit into a near-instant exit", async () => {
		// setTimeout delays above 2^31 - 1 overflow to ~1 ms; the daemon must wait in chunks instead.
		const { conn, daemon: d } = await startDaemon({ [DAEMON_IDLE_EXIT_GRACE_ENV]: String(2 ** 31) });
		await conn.close();
		await Bun.sleep(1_000);
		expect(d.running).toBe(true);
	}, 30_000);

	it("keeps the startup wait when an unauthenticated socket closes before sending hello with a short grace", async () => {
		const started = await TestDaemon.startRaw({ env: { [DAEMON_IDLE_EXIT_GRACE_ENV]: "100" } });
		daemon = started.daemon;
		started.raw.destroy();
		await Bun.sleep(1_000);
		expect(daemon.running).toBe(true);
		const conn = await daemon.connect();
		await conn.close();
		await until(
			() => (daemon?.running ? undefined : true),
			"daemon to exit after authenticated client closes",
			2_000,
		);
		expect(daemon.running).toBe(false);
	}, 30_000);
});
