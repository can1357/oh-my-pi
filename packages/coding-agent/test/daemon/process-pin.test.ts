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
import { processStartTime, spawnManagedChild, verifyProcess } from "../../src/daemon/children";
import * as paths from "../../src/daemon/paths";
import { GLOBAL_SCOPE, type UnitPolicy } from "../../src/daemon/protocol";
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

/**
 * A stranger whose start mark is not `mark`, as one at the unit's own pid would have. On Linux a mark counts 10 ms
 * clock ticks and names a process only with its pid: a stranger at another pid forked within the tick the unit started
 * in would have the unit's mark, while a pid comes back only after the kernel has handed out the others up to pid_max.
 */
function strangerUnlike(mark: string | null | undefined): Promise<Bun.Subprocess> {
	return until(() => {
		const stranger = spawnStranger();
		return Process.fromPid(stranger.pid)?.startMark() === mark ? undefined : stranger;
	}, "a stranger that started a clock tick after the unit");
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
			const mark = Process.fromPid(unit.pids[0])?.startMark();
			process.kill(unit.pids[0], "SIGKILL");
			await exitOf(unit.pids[0]);
			const stranger = await strangerUnlike(mark);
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

	it("a record with neither a start mark nor a start time pins nothing: the stranger at its pid is never signalled", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const detached = await conn.openProc("unpinned-detached", shProc("exec sleep 60", root), { policy: DETACHED });
		const pipe = await conn.openProc("unpinned-pipe", shProc("exec sleep 60", root));
		await d.kill();
		const strangers: number[] = [];
		for (const { unit } of [detached, pipe]) {
			process.kill(unit.pids[0], "SIGKILL");
			await exitOf(unit.pids[0]);
			const stranger = spawnStranger().pid;
			strangers.push(stranger);
			// A row with neither value: what a daemon from before marks writes when it could not read the start time.
			editUnits(
				d.dbPath,
				"UPDATE units SET pid = ?1, pid_started_at = NULL, pid_start_mark = NULL, snapshot = json_set(snapshot, '$.pids[0]', ?1) WHERE key = ?2",
				stranger,
				unit.key,
			);
		}
		const [detachedStranger, pipeStranger] = strangers;
		const unverified = (pid: number) =>
			`process ${pid} cannot be verified (its record has neither a start mark nor a start time)`;

		const next = await d.spawn();
		expect(await next.describe("unpinned-pipe")).toMatchObject({
			state: "exited",
			exitReason: `daemon exited; ${unverified(pipeStranger)} and was left running`,
			pids: [],
		});
		// The detached unit stays on the board, but its pid is never signalled.
		expect(await next.describe("unpinned-detached")).toMatchObject({ state: "running", pids: [detachedStranger] });
		const refused = `${unverified(detachedStranger)}; it was not signalled`;
		expect(await rejection(next.request({ op: "send", unit: "unpinned-detached", signal: "SIGTERM" }))).toContain(
			refused,
		);
		expect(await rejection(next.request({ op: "stop", unit: "unpinned-detached", timeoutMs: 200 }))).toContain(
			refused,
		);
		expect(strangers.map(pidAlive)).toEqual([true, true]);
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

/** `Process.fromPid` as the natives give it, whatever a test spies on. */
const realFromPid = Process.fromPid.bind(Process);

/** A daemon store in a fresh directory, which the unit logs of a unit table run in this process go under too. */
function freshStore(): { dir: string; store: DaemonStore } {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-daemon-pin-")));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	spyOn(paths, "unitLogDir").mockImplementation(id => path.join(dir, "units", id));
	const store = DaemonStore.open(path.join(dir, "daemon.db"));
	cleanups.push(() => store.close());
	return { dir, store };
}

/** A unit table over `store`, run in this process as a daemon runs it. */
async function startTable(store: DaemonStore): Promise<UnitTable> {
	const table = new UnitTable({ store, modules: [], resumed: false, leaseGraceMs: 60_000, onLivenessChange() {} });
	await table.start();
	return table;
}

/**
 * Open `key` on `table` as a client does, a process that writes `output` and sleeps past the test; returns its pid.
 * With `lease: false` no lease holds it, so a `leases` policy's idle stop is armed once it runs.
 */
async function openSleeper(
	table: UnitTable,
	key: string,
	dir: string,
	{ policy, output, lease }: { policy?: Partial<UnitPolicy>; output?: string; lease?: boolean } = {},
): Promise<number> {
	const client: UnitConnection = {
		client: { connectionId: crypto.randomUUID(), pid: 0, build: "" },
		closed: false,
		send() {},
	};
	const opened = await table.open(client, {
		kind: "proc",
		scope: GLOBAL_SCOPE,
		key,
		proc: shProc(output === undefined ? "exec sleep 60" : `echo '${output}'; exec sleep 60`, dir),
		policy,
		lease,
	});
	const pid = opened.unit.pids[0];
	cleanups.push(() => void realFromPid(pid)?.signal(os.constants.signals.SIGKILL));
	return pid;
}

function unitOf(table: UnitTable) {
	return table.list({ op: "list", kind: "proc" }).units[0];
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
			const { dir, store } = freshStore();
			const first = await startTable(store);
			const pid = await openSleeper(first, "unverified", dir, { policy: DETACHED });
			await first.shutdown();

			const faulty = { on: true };
			spyOn(Process, "fromPid").mockImplementation(candidate => {
				const pinned = realFromPid(candidate);
				if (candidate !== pid || !faulty.on || !pinned) return pinned;
				return fault === "it cannot be pinned" ? null : withoutMark(pinned);
			});
			const second = await startTable(store);
			cleanups.push(() => second.shutdown());
			expect(unitOf(second)).toMatchObject({ state: "running", pids: [pid] });
			const refused = `process ${pid} cannot be verified (${fault}); it was not signalled`;
			expect(await rejection(second.send({ op: "send", unit: "unverified", signal: "SIGTERM" }))).toContain(refused);
			expect(await rejection(second.stop({ op: "stop", unit: "unverified", timeoutMs: 200 }))).toContain(refused);
			expect(unitOf(second).state).toBe("running");
			expect(realFromPid(pid)?.status()).toBe(ProcessStatus.Running);

			faulty.on = false;
			await second.stop({ op: "stop", unit: "unverified", timeoutMs: 1_000 });
			expect(unitOf(second).state).toBe("exited");
			await until(
				() => (realFromPid(pid)?.status() === ProcessStatus.Running ? undefined : true),
				"the unit's process to exit",
			);
		}, 30_000);
	}
});

describe.skipIf(process.platform === "win32")("a unit whose process cannot be verified", () => {
	it("keeps the policy it runs with, and replays none of its output, when a switch to detached cannot stop its process", async () => {
		const { dir, store } = freshStore();
		const table = await startTable(store);
		cleanups.push(() => table.shutdown());
		const line = "written before the switch";
		const pid = await openSleeper(table, "switching", dir, { output: line });
		const { id, policy } = unitOf(table);
		// The line is in the unit's own log, the file a detached unit's output is read from.
		const log = path.join(dir, "units", id, "output.log");
		await until(
			() => (fs.existsSync(log) && fs.readFileSync(log, "utf8").includes(line) ? true : undefined),
			"the unit's output in its log",
		);
		const { outputBytes } = unitOf(table);
		const tunnelled: string[] = [];
		await table.attach("switching", undefined, {
			client: { connectionId: crypto.randomUUID(), pid: 0, build: "" },
			send(data) {
				tunnelled.push(typeof data === "string" ? data : new TextDecoder().decode(data));
				return true;
			},
			drained: () => Promise.resolve(),
			start() {},
			close() {},
		});
		spyOn(Process, "fromPid").mockImplementation(candidate => {
			const pinned = realFromPid(candidate);
			return candidate === pid && pinned ? withoutMark(pinned) : pinned;
		});

		const switching = table.mode({ op: "mode", unit: "switching", mode: "detached" });
		expect(await rejection(switching)).toContain(`process ${pid} cannot be verified`);
		expect(unitOf(table)).toMatchObject({ state: "running", pids: [pid], policy, outputBytes });
		expect(tunnelled).toEqual([]);
		expect(policy.survive).not.toBe("detached");
	}, 30_000);

	it("writes none of a send's data when the signal sent with it is refused", async () => {
		const { dir, store } = freshStore();
		const table = await startTable(store);
		cleanups.push(() => table.shutdown());
		const client: UnitConnection = {
			client: { connectionId: crypto.randomUUID(), pid: 0, build: "" },
			closed: false,
			send() {},
		};
		const { unit } = await table.open(client, {
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "reader",
			proc: shProc('while read -r line; do echo "got $line"; done', dir),
		});
		const pid = unit.pids[0];
		cleanups.push(() => void realFromPid(pid)?.signal(os.constants.signals.SIGKILL));
		const faulty = { on: true };
		spyOn(Process, "fromPid").mockImplementation(candidate => {
			const pinned = realFromPid(candidate);
			return candidate === pid && pinned && faulty.on ? withoutMark(pinned) : pinned;
		});

		const sending = table.send({ op: "send", unit: "reader", data: "first\n", signal: "SIGTERM" });
		const refused = `process ${pid} cannot be verified (its start mark cannot be read); it was not signalled`;
		expect(await rejection(sending)).toContain(refused);
		faulty.on = false;
		// The pipe keeps order: had the first line been written, it would be read before this one.
		await table.send({ op: "send", unit: "reader", data: "second\n" });
		const log = path.join(dir, "units", unit.id, "output.log");
		const output = await until(() => {
			const text = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
			return text.includes("got second") ? text : undefined;
		}, "the second line's echo in the unit's log");
		expect(output).not.toContain("got first");
		expect(unitOf(table)).toMatchObject({ state: "running", pids: [pid] });
	}, 30_000);

	it.each(["a stop", "its own idle stop", "a switch to detached"] as const)(
		"keeps a lease-less unit's idle stop scheduled when %s is refused, so the unit stops once its process can be verified",
		async route => {
			const { dir, store } = freshStore();
			const table = await startTable(store);
			cleanups.push(() => table.shutdown());
			const pid = await openSleeper(table, "idle", dir, { policy: { idleMs: 300 }, lease: false });
			const faulty = { on: true, checks: 0 };
			spyOn(Process, "fromPid").mockImplementation(candidate => {
				const pinned = realFromPid(candidate);
				if (candidate !== pid || !pinned) return pinned;
				// A switch to detached checks the process before it changes anything; it is unverifiable from then on.
				const fault = route === "a switch to detached" ? unitOf(table).policy.survive === "detached" : faulty.on;
				if (!fault) return pinned;
				faulty.checks++;
				return withoutMark(pinned);
			});

			const refused = `process ${pid} cannot be verified (its start mark cannot be read); it was not signalled`;
			const refusing = Date.now();
			if (route === "a stop") {
				expect(await rejection(table.stop({ op: "stop", unit: "idle", timeoutMs: 200 }))).toContain(refused);
			} else if (route === "a switch to detached") {
				expect(await rejection(table.mode({ op: "mode", unit: "idle", mode: "detached" }))).toContain(refused);
			} else {
				await until(() => (faulty.checks > 0 ? true : undefined), "the idle stop to check the unit's process");
			}
			// Scheduled again, and not in a loop: the next try waits well past the unit's 300 ms idle grace.
			expect(unitOf(table)).toMatchObject({ state: "running", pids: [pid], idleAt: expect.any(Number) });
			expect(unitOf(table).idleAt).toBeGreaterThan(refusing + 1_000);

			faulty.on = false;
			await until(
				() => (unitOf(table).state === "exited" ? true : undefined),
				"the idle stop to stop the unit",
				15_000,
			);
			await exitOf(pid);
		},
		30_000,
	);

	it("tries a refused idle stop again after 5 s, not after a whole new idle grace", async () => {
		const { dir, store } = freshStore();
		const table = await startTable(store);
		cleanups.push(() => table.shutdown());
		const idleMs = 8_000;
		const pid = await openSleeper(table, "idle", dir, { policy: { idleMs }, lease: false });
		const faulty = { on: true };
		spyOn(Process, "fromPid").mockImplementation(candidate => {
			const pinned = realFromPid(candidate);
			return candidate === pid && pinned && faulty.on ? withoutMark(pinned) : pinned;
		});
		const armed = await until(() => unitOf(table).idleAt, "the idle stop to be armed");

		// The idle timer fires at `armed` or later, and its stop is refused: the grace has run out by then, so the next
		// try waits only for the 5 s floor.
		const retry = await until(
			() => {
				const { idleAt } = unitOf(table);
				return idleAt !== undefined && idleAt !== armed ? idleAt : undefined;
			},
			"the refused idle stop to be scheduled again",
			idleMs + 5_000,
		);
		expect(unitOf(table)).toMatchObject({ state: "running", pids: [pid] });
		// At least the floor after the grace ran out, and well short of the grace counted again from the refusal.
		expect(retry).toBeGreaterThan(armed + 4_000);
		expect(retry).toBeLessThan(armed + idleMs - 1_000);

		faulty.on = false;
		await until(
			() => (unitOf(table).state === "exited" ? true : undefined),
			"the idle stop to stop the unit",
			15_000,
		);
		await exitOf(pid);
	}, 30_000);
});

/** Every `Process.fromPid` pin with a start mark that cannot be read, as on a host that hides the boot id. */
function hideMarks(): void {
	spyOn(Process, "fromPid").mockImplementation(candidate => {
		const pinned = realFromPid(candidate);
		return pinned && withoutMark(pinned);
	});
}

describe.skipIf(process.platform === "win32")("a process whose start mark could not be read when it started", () => {
	const unread = "its start mark could not be read when it was recorded";

	it("is not matched by its start time: a stranger that took a restored detached unit's pid is never signalled", async () => {
		const { dir, store } = freshStore();
		hideMarks();
		const first = await startTable(store);
		const pid = await openSleeper(first, "markless", dir, { policy: DETACHED });
		await first.shutdown();
		process.kill(pid, "SIGKILL");
		await until(
			() => (realFromPid(pid)?.status() === ProcessStatus.Running ? undefined : true),
			"the unit's process to exit",
		);
		const stranger = spawnStranger().pid;
		// The record names the stranger with its own start time, as at the unit's pid within the same second.
		editUnits(
			path.join(dir, "daemon.db"),
			"UPDATE units SET pid = ?1, pid_started_at = ?2, snapshot = json_set(snapshot, '$.pids[0]', ?1) WHERE key = ?3",
			stranger,
			processStartTime(stranger)!,
			"markless",
		);

		const second = await startTable(store);
		cleanups.push(() => second.shutdown());
		expect(unitOf(second)).toMatchObject({ state: "running", pids: [stranger] });
		const refused = `process ${stranger} cannot be verified (${unread}); it was not signalled`;
		expect(await rejection(second.send({ op: "send", unit: "markless", signal: "SIGTERM" }))).toContain(refused);
		expect(await rejection(second.stop({ op: "stop", unit: "markless", timeoutMs: 200 }))).toContain(refused);
		expect(pidAlive(stranger)).toBe(true);
	}, 30_000);

	it("is not matched by its start time: a managed child's state does not let adoption take a stranger at its pid", () => {
		hideMarks();
		const child = spawnManagedChild({
			application: "sleep",
			args: ["60"],
			env: { PATH: process.env.PATH ?? "" },
			cwd: os.tmpdir(),
		});
		cleanups.push(async () => {
			child.kill("SIGKILL");
			await child.exited;
		});
		const stranger = spawnStranger().pid;
		// What `adoptChild` checks, were the stranger at the child's pid within the second the child started in.
		const state = { ...child.state(), pid: stranger, startedAt: processStartTime(stranger)! };
		expect(verifyProcess(state.pid, state)).toEqual({ state: "unverified", reason: unread });
	}, 30_000);
});
