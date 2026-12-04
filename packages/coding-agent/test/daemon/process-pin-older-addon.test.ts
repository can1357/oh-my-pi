/**
 * A daemon on an addon built before start marks, whose `Process` has no `startMark` method: what a checkout loads
 * beside this code until `bun run build:native` rebuilds it, since a workspace load skips the release check. It reads
 * every mark as unreadable. Where the loaded addon has the method, `Process.fromPid` is stubbed to pin the same process
 * without it; an addon built before marks is used as it is.
 */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Process } from "@oh-my-pi/pi-natives";
import { spawnManagedChild, verifyProcess } from "../../src/daemon/children";
import * as paths from "../../src/daemon/paths";
import { GLOBAL_SCOPE, type OpenRequest } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import { pidAlive, rejection, shProc, until } from "../fixtures/daemon-proc-harness";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** `Process.fromPid` as the natives give it, whatever a test spies on. */
const realFromPid = Process.fromPid.bind(Process);

function killAfterTest(pid: number | undefined): void {
	if (pid !== undefined) cleanups.push(() => void realFromPid(pid)?.signal(os.constants.signals.SIGKILL));
}

/** Every `Process.fromPid` pin without a `startMark` method, as an addon built before marks gives it. */
function withoutStartMarkMethod(): void {
	if (typeof Process.prototype.startMark !== "function") return;
	spyOn(Process, "fromPid").mockImplementation(candidate => {
		const pinned = realFromPid(candidate);
		if (!pinned) return null;
		return new Proxy(pinned, {
			get(target, key) {
				if (key === "startMark") return undefined;
				const value: unknown = Reflect.get(target, key, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
	});
}

/** A daemon store in a fresh directory, which the unit logs of a unit table run in this process go under too. */
function freshStore(): { dir: string; store: DaemonStore } {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-daemon-older-addon-")));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	spyOn(paths, "unitLogDir").mockImplementation(id => path.join(dir, "units", id));
	const store = DaemonStore.open(path.join(dir, "daemon.db"));
	cleanups.push(() => store.close());
	return { dir, store };
}

async function startTable(store: DaemonStore): Promise<UnitTable> {
	const table = new UnitTable({ store, modules: [], resumed: false, leaseGraceMs: 60_000, onLivenessChange() {} });
	await table.start();
	return table;
}

function open(table: UnitTable, request: Omit<OpenRequest, "kind" | "scope">) {
	const client: UnitConnection = {
		client: { connectionId: crypto.randomUUID(), pid: 0, build: "" },
		closed: false,
		send() {},
	};
	return table.open(client, { kind: "proc", scope: GLOBAL_SCOPE, ...request });
}

function unitOf(table: UnitTable, key: string) {
	return table.list({ op: "list", kind: "proc" }).units.find(unit => unit.key === key);
}

const unread = "its start mark could not be read when it was recorded";

describe.skipIf(process.platform === "win32")("a daemon on an addon whose Process has no startMark", () => {
	it("spawns and tracks a managed child, whose mark it records as unreadable", async () => {
		withoutStartMarkMethod();
		const child = spawnManagedChild({
			application: "sleep",
			args: ["60"],
			env: { PATH: process.env.PATH ?? "" },
			cwd: os.tmpdir(),
		});
		killAfterTest(child.pid);
		expect(child.state().startMark).toBeNull();
		expect(verifyProcess(child.pid, child.state())).toEqual({ state: "unverified", reason: unread });
		// A mark a daemon recorded on another addon cannot be compared here.
		expect(verifyProcess(child.pid, { startMark: "a mark read elsewhere" })).toEqual({
			state: "unverified",
			reason: "its start mark cannot be read",
		});
		child.kill("SIGKILL");
		expect(await child.exited).toEqual({ signal: os.constants.signals.SIGKILL });
	}, 30_000);

	it("launches a pipe unit and a detached one and adopts a process, and signals none of them by its bare pid", async () => {
		const { dir, store } = freshStore();
		withoutStartMarkMethod();
		const table = await startTable(store);
		cleanups.push(() => table.shutdown());
		const stranger = Bun.spawn(["sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
		killAfterTest(stranger.pid);

		const requests: Omit<OpenRequest, "kind" | "scope">[] = [
			{ key: "pipe", proc: shProc("exec sleep 60", dir) },
			{ key: "detached", proc: shProc("exec sleep 60", dir), policy: { hold: "detached" } },
			{ key: "adopted", adopt: stranger.pid, policy: { hold: "persist" } },
		];
		for (const request of requests) {
			const { unit } = await open(table, request);
			const pid = unit.pids[0];
			killAfterTest(pid);
			expect(unit).toMatchObject({ key: request.key, state: "running", pids: [expect.any(Number)] });
			const refused = `process ${pid} cannot be verified (${unread}); it was not signalled`;
			expect(await rejection(table.stop({ op: "stop", unit: unit.key, timeoutMs: 200 }))).toContain(refused);
			expect(unitOf(table, unit.key)?.state).toBe("running");
			expect(pidAlive(pid)).toBe(true);
		}
	}, 30_000);

	it("restores a unit a daemon from before marks recorded, matched by its start time, and stops it", async () => {
		const { dir, store } = freshStore();
		const first = await startTable(store);
		const { unit } = await open(first, {
			key: "older",
			proc: shProc("exec sleep 60", dir),
			policy: { hold: "detached" },
		});
		const pid = unit.pids[0];
		killAfterTest(pid);
		expect(unit).toMatchObject({ state: "running", pids: [expect.any(Number)] });
		await first.shutdown();
		// The row as a daemon from before marks writes it: the start time alone.
		const db = new Database(path.join(dir, "daemon.db"));
		try {
			db.query<unknown, SQLQueryBindings[]>("UPDATE units SET pid_start_mark = NULL WHERE key = ?1").run("older");
		} finally {
			db.close();
		}

		withoutStartMarkMethod();
		const second = await startTable(store);
		cleanups.push(() => second.shutdown());
		expect(unitOf(second, "older")).toMatchObject({ state: "running", pids: [pid] });
		// Restored whole: a restore that fails is logged and its row deleted, so the next daemon would not know the unit.
		expect(store.loadUnits().map(stored => stored.key)).toContain("older");
		await second.stop({ op: "stop", unit: "older", timeoutMs: 1_000 });
		expect(unitOf(second, "older")?.state).toBe("exited");
		await until(() => (pidAlive(pid) ? undefined : true), "the unit's process to exit");
	}, 30_000);
});
