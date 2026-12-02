/**
 * How a daemon tells a unit's process from a stranger at its pid: by the start mark it recorded
 * (`Process.startMark()`), compared exactly whatever the wall clock did; by the start time alone in
 * a record a daemon from before marks wrote; and never by a bare pid it cannot verify.
 */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import { processStartTime } from "../../src/daemon/children";
import * as paths from "../../src/daemon/paths";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import { type DaemonConn, pidAlive, rejection, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

const DETACHED = { hold: "detached" } as const;

let daemon: TestDaemon | undefined;
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await daemon?.dispose();
	daemon = undefined;
});

async function startDaemon(): Promise<{ daemon: TestDaemon; conn: DaemonConn; root: string }> {
	const started = await TestDaemon.start();
	daemon = started.daemon;
	return { ...started, root: started.daemon.root };
}

/** Rewrite the persisted units of a daemon that is down. */
function editUnits(dbPath: string, sql: string, ...params: SQLQueryBindings[]): void {
	const db = new Database(dbPath);
	try {
		db.query<unknown, SQLQueryBindings[]>(sql).run(...params);
	} finally {
		db.close();
	}
}

/** A process in a session of its own that sleeps past the test: what took a unit's pid. */
function spawnStranger(): Bun.Subprocess {
	const stranger = Bun.spawn(["sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
	cleanups.push(() => stranger.kill("SIGKILL"));
	return stranger;
}

function exitOf(pid: number): Promise<true> {
	return until(() => (pidAlive(pid) ? undefined : true), `pid ${pid} to exit`);
}

describe.skipIf(process.platform === "win32")("daemon units pinned by their start mark", () => {
	it("a wall-clock step between two daemons changes no unit's identity: the detached unit is re-adopted and the pipe unit's orphan killed", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const detached = await conn.openProc("stepped-detached", shProc("exec sleep 60", root), { policy: DETACHED });
		const pipe = await conn.openProc("stepped-pipe", shProc("exec sleep 60", root));
		await d.kill();
		// Recorded before the clock stepped a minute forward, which moves every start time derived from it.
		editUnits(d.dbPath, "UPDATE units SET pid_started_at = pid_started_at - 60000");

		const next = await d.spawn();
		expect(await next.describe("stepped-detached")).toMatchObject({ state: "running", pids: detached.unit.pids });
		expect(await next.describe("stepped-pipe")).toMatchObject({ state: "exited", exitReason: "daemon exited" });
		await exitOf(pipe.unit.pids[0]);
	}, 30_000);

	it("a stranger that took a unit's pid within the second the unit started in is neither adopted nor signalled", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const detached = await conn.openProc("reused-detached", shProc("exec sleep 60", root), { policy: DETACHED });
		const pipe = await conn.openProc("reused-pipe", shProc("exec sleep 60", root));
		await d.kill();
		const strangers: Bun.Subprocess[] = [];
		for (const { unit } of [detached, pipe]) {
			process.kill(unit.pids[0], "SIGKILL");
			await exitOf(unit.pids[0]);
			const stranger = spawnStranger();
			strangers.push(stranger);
			// The record names the stranger with its own start time: the second it started in. Only the mark differs.
			editUnits(
				d.dbPath,
				"UPDATE units SET pid = ?1, pid_started_at = ?2, snapshot = json_set(snapshot, '$.pids[0]', ?1) WHERE key = ?3",
				stranger.pid,
				processStartTime(stranger.pid)!,
				unit.key,
			);
		}

		const next = await d.spawn();
		for (const key of ["reused-detached", "reused-pipe"]) {
			expect(await next.describe(key)).toMatchObject({ state: "exited", exitReason: "daemon exited", pids: [] });
		}
		expect(strangers.map(stranger => pidAlive(stranger.pid))).toEqual([true, true]);
	}, 30_000);

	it("a unit whose record a daemon from before marks wrote is matched by its start time, then pinned by its mark", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const detached = await conn.openProc("older-detached", shProc("exec sleep 60", root), { policy: DETACHED });
		const pipe = await conn.openProc("older-pipe", shProc("exec sleep 60", root));
		await d.kill();
		// As a daemon from before marks leaves a row it relaunched: a new launch, and no mark read in it.
		editUnits(d.dbPath, "UPDATE units SET snapshot = json_set(snapshot, '$.generation', 'before-marks')");

		const upgraded = await d.spawn();
		expect(await upgraded.describe("older-detached")).toMatchObject({ state: "running", pids: detached.unit.pids });
		await exitOf(pipe.unit.pids[0]);

		await d.kill();
		editUnits(d.dbPath, "UPDATE units SET pid_started_at = pid_started_at - 60000");
		const next = await d.spawn();
		expect(await next.describe("older-detached")).toMatchObject({ state: "running", pids: detached.unit.pids });
	}, 30_000);
});

/** A unit table over `store`, run in this process as a daemon runs it. */
async function startTable(store: DaemonStore): Promise<UnitTable> {
	const table = new UnitTable({ store, modules: [], resumed: false, leaseGraceMs: 60_000, onLivenessChange() {} });
	await table.start();
	return table;
}

/** `pinned` with a start mark that cannot be read, as when the boot id is hidden or no descriptor is left. */
function withoutMark(pinned: Process): Process {
	return new Proxy(pinned, {
		get(target, key) {
			if (key === "startMark") return () => null;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

describe.skipIf(process.platform === "win32")("a restored detached unit whose process cannot be verified", () => {
	for (const fault of ["it cannot be pinned", "its start mark cannot be read"] as const) {
		it(`stays running and is never signalled while ${fault}; once it can be verified, a stop stops it`, async () => {
			const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-daemon-pin-")));
			cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
			spyOn(paths, "unitLogDir").mockImplementation(id => path.join(dir, "units", id));
			const store = DaemonStore.open(path.join(dir, "daemon.db"));
			cleanups.push(() => store.close());
			const first = await startTable(store);
			const client: UnitConnection = {
				client: { connectionId: crypto.randomUUID(), pid: 0, build: "" },
				closed: false,
				send() {},
			};
			const opened = await first.open(client, {
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key: "unverified",
				proc: shProc("exec sleep 60", dir),
				policy: DETACHED,
			});
			const pid = opened.unit.pids[0];
			const pin = Process.fromPid.bind(Process);
			cleanups.push(() => void pin(pid)?.signal(os.constants.signals.SIGKILL));
			await first.shutdown();

			const faulty = { on: true };
			spyOn(Process, "fromPid").mockImplementation(candidate => {
				const pinned = pin(candidate);
				if (candidate !== pid || !faulty.on || !pinned) return pinned;
				return fault === "it cannot be pinned" ? null : withoutMark(pinned);
			});
			const second = await startTable(store);
			cleanups.push(() => second.shutdown());
			const unit = () => second.list({ op: "list", kind: "proc" }).units[0];
			expect(unit()).toMatchObject({ state: "running", pids: [pid] });
			const refused = `process ${pid} cannot be verified (${fault}); it was not signalled`;
			expect(await rejection(second.send({ op: "send", unit: "unverified", signal: "SIGTERM" }))).toContain(refused);
			expect(await rejection(second.stop({ op: "stop", unit: "unverified", timeoutMs: 200 }))).toContain(refused);
			expect(unit().state).toBe("running");
			expect(pin(pid)?.status()).toBe(ProcessStatus.Running);

			faulty.on = false;
			await second.stop({ op: "stop", unit: "unverified", timeoutMs: 1_000 });
			expect(unit().state).toBe("exited");
			await until(
				() => (pin(pid)?.status() === ProcessStatus.Running ? undefined : true),
				"the unit's process to exit",
			);
		}, 30_000);
	}
});
