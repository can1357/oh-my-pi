/**
 * Contract of the daemon's `disasm` module (`src/daemon/modules/disasm.ts`) as omp processes see
 * it through `disasm/client.ts`: one shared worker per database, tunnel-owned references, the
 * idle/cap policies, the database file lock, and re-adoption across a daemon crash.
 *
 * Runs a real daemon in a private runtime dir (`IsolatedDaemon`). The worker is
 * `test/fixtures/fake-disasm-worker.py`, launched through `params.runtime.pythonPath` (a shim
 * that execs python3 on it); it journals every step to a file the tests read.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { closeDaemonClient, daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { GLOBAL_SCOPE, type UnitSnapshot } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { DisasmDatabase, findDatabaseHandle, releaseDatabases } from "@oh-my-pi/pi-coding-agent/disasm/client";
import {
	DISASM_UNIT_KIND,
	type DisasmUnitParams,
	disasmUnitKey,
	parseDatabaseHandle,
} from "@oh-my-pi/pi-coding-agent/disasm/protocol";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { daemonLockHeld, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

const PYTHON3 = Bun.which("python3");
const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-disasm-worker.py");

interface JournalEvent {
	event: "start" | "opening" | "open" | "recv" | "done" | "interrupted" | "save" | "close" | "orphaned";
	pid: number;
	tag?: string | null;
	save?: boolean;
}

let daemon: IsolatedDaemon;
let tmp: string;
let journal: string;
let shim: string;
const attached: DisasmDatabase[] = [];

function isLive(unit: UnitSnapshot | undefined): unit is UnitSnapshot {
	return unit !== undefined && unit.state !== "exited" && unit.state !== "failed";
}

function journalEvents(): JournalEvent[] {
	if (!fs.existsSync(journal)) return [];
	const lines = fs.readFileSync(journal, "utf8").split("\n").filter(Boolean);
	return lines.map(line => JSON.parse(line) as JournalEvent);
}

function eventsOf(kind: JournalEvent["event"]): JournalEvent[] {
	return journalEvents().filter(event => event.event === kind);
}

function unitRef(key: string) {
	return { kind: DISASM_UNIT_KIND, scope: GLOBAL_SCOPE, key };
}

function newKey(): { id: string; key: string } {
	const id = `db-${crypto.randomUUID().slice(0, 8)}`;
	return { id, key: disasmUnitKey("ida", id) };
}

function unitParams(
	id: string,
	{ lockTarget, idleCloseMs = 0, maxOpen = 8 }: { lockTarget?: string; idleCloseMs?: number; maxOpen?: number } = {},
): DisasmUnitParams {
	const idb = path.join(tmp, `${id}.i64`);
	return {
		backend: "ida",
		loc: {
			id,
			dir: tmp,
			sourcePath: idb,
			stagedPath: idb,
			kind: "inplace",
			openPath: idb,
			isNew: false,
			lockTarget: lockTarget ?? idb,
		},
		runtime: { pythonPath: shim, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", FAKE_DISASM_JOURNAL: journal } },
		idleCloseMs,
		maxOpen,
	};
}

/** Ask the daemon to find-or-start the unit, as `acquireDatabase` does (references, not leases, pin it). */
async function startUnit(key: string, params: DisasmUnitParams): Promise<boolean> {
	const client = await daemonClient();
	return (await client.open({ ...unitRef(key), label: key, params, lease: false })).created;
}

/** A new tunnel (its own daemon connection) to the unit, after its database opened. */
async function attachDb(key: string): Promise<DisasmDatabase> {
	const db = await DisasmDatabase.attach(key, "open");
	if (!db) throw new Error(`no ${key} unit to attach to`);
	attached.push(db);
	return db;
}

async function openDb(key: string, params: DisasmUnitParams): Promise<DisasmDatabase> {
	await startUnit(key, params);
	return attachDb(key);
}

async function describeUnit(key: string): Promise<UnitSnapshot | undefined> {
	try {
		return (await (await daemonClient()).request({ op: "describe", unit: unitRef(key) })).unit;
	} catch {
		return undefined;
	}
}

async function waitUnitGone(key: string): Promise<void> {
	await waitFor(async () => !isLive(await describeUnit(key)), `${key} to close`);
}

async function workerPid(key: string): Promise<number> {
	const pid = (await describeUnit(key))?.pids[0];
	if (pid === undefined) throw new Error(`${key} has no worker`);
	return pid;
}

function exec(db: DisasmDatabase, tag: string, sleep?: number): Promise<{ pid: number }> {
	return db.request<{ pid: number }>("exec", { tag, sleep });
}

function parsedHandle(handle: string) {
	const parsed = parseDatabaseHandle(handle);
	if (!parsed) throw new Error(`${handle} is not a dsm handle`);
	return parsed;
}

describe.skipIf(!PYTHON3 || process.platform === "win32")("daemon disasm module", () => {
	beforeEach(async () => {
		daemon = await IsolatedDaemon.create();
		tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-disasm-")));
		journal = path.join(tmp, "journal.ndjson");
		shim = path.join(tmp, "python-shim");
		fs.writeFileSync(shim, `#!/bin/sh\nexec '${PYTHON3}' '${FIXTURE}' "$@"\n`, { mode: 0o755 });
	});

	afterEach(async () => {
		try {
			await releaseDatabases();
			for (const db of attached.splice(0)) db.disconnect();
			// Workers are detached (`survive: "detached"`): a daemon shutdown leaves them running, so dispose kills them.
			daemon.track(...new Set(journalEvents().map(event => event.pid)));
		} finally {
			await daemon.dispose();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	}, 30_000);

	it("lets a second client share the database's one worker, which runs calls one at a time and survives a cancel", async () => {
		const { id, key } = newKey();
		const params = unitParams(id);
		const first = await openDb(key, params);
		// Regression: a second open spawning its own worker double-locks and double-analyzes the database.
		expect(await startUnit(key, params)).toBe(false);
		const second = await attachDb(key);
		expect(second.handle).toBe(first.handle);

		const [a, b] = await Promise.all([exec(first, "a", 0.3), exec(second, "b", 0.3)]);
		expect(a.pid).toBe(b.pid);
		expect(eventsOf("start")).toHaveLength(1);
		expect(eventsOf("open")).toHaveLength(1);
		// The daemon hands the worker the next call only after the previous one answered.
		const order = journalEvents()
			.filter(
				event => (event.event === "recv" || event.event === "done") && (event.tag === "a" || event.tag === "b"),
			)
			.map(event => `${event.event}:${event.tag}`);
		expect([
			["recv:a", "done:a", "recv:b", "done:b"],
			["recv:b", "done:b", "recv:a", "done:a"],
		]).toContainEqual(order);

		// A cancelled call interrupts the running worker request, keeping the worker.
		const abort = new AbortController();
		const long = first.request("exec", { tag: "long", sleep: 120 }, { signal: abort.signal });
		await waitFor(() => eventsOf("recv").some(event => event.tag === "long"), "the long call to start");
		abort.abort();
		await expect(long).rejects.toThrow();
		await waitFor(() => eventsOf("interrupted").some(event => event.tag === "long"), "the worker to be interrupted");
		expect((await exec(second, "next")).pid).toBe(a.pid);
	});

	it("closes a retained database on the last release, saving as an earlier owner asked; its handle then expires", async () => {
		const { id, key } = newKey();
		const owner = await openDb(key, unitParams(id));
		const other = await attachDb(key);
		const ownerRef = await owner.retain();
		const otherRef = await other.retain();
		expect(otherRef.references).toBe(2);

		await expect(owner.close({ save: false })).rejects.toThrow("active dsm references");
		await owner.release(ownerRef.lease, { save: true });
		expect((await other.refresh()).references).toBe(1);
		expect(eventsOf("close")).toEqual([]);
		await other.release(otherRef.lease, { save: false });
		expect(eventsOf("close").map(event => event.save)).toEqual([true]);
		await waitUnitGone(key);

		// Reopened: a new incarnation, so the closed one's handle is rejected.
		const current = await openDb(key, unitParams(id));
		expect(current.handle).not.toBe(owner.handle);
		await expect(
			findDatabaseHandle({ cwd: tmp, settings: Settings.isolated() } as ToolSession, parsedHandle(owner.handle)),
		).rejects.toThrow("dsm handle has expired");
		await expect(current.retain(owner.handle)).rejects.toThrow("dsm handle has expired");
		expect((await current.refresh()).references).toBe(0);
		await current.close({ save: false });
		expect(eventsOf("close").map(event => event.save)).toEqual([true, false]);
		await waitUnitGone(key);
	});

	it("drops the references of a client whose tunnel closed, closing and saving after the last one", async () => {
		const { id, key } = newKey();
		const crashed = await openDb(key, unitParams(id));
		const survivor = await attachDb(key);
		await crashed.retain();
		await survivor.retain();

		crashed.disconnect();
		await waitFor(async () => (await survivor.refresh()).references === 1, "the dropped reference");
		expect(isLive(await describeUnit(key))).toBe(true);
		expect(eventsOf("close")).toEqual([]);

		survivor.disconnect();
		await waitUnitGone(key);
		// An owner that vanished cannot say whether to keep its edits, so the close saves.
		expect(eventsOf("close").map(event => event.save)).toEqual([true]);
	});

	it("kills a worker still opening once the last client waiting for it disconnects", async () => {
		const { id, key } = newKey();
		const params = unitParams(id);
		params.runtime.env.FAKE_DISASM_OPEN_S = "120";
		await startUnit(key, params);
		const first = new AbortController();
		const second = new AbortController();
		const waits = [first, second].map(abort => DisasmDatabase.attach(key, "open", abort.signal));
		await waitFor(() => eventsOf("opening").length > 0, "the analysis to start");
		const [{ pid }] = eventsOf("start");

		// Another client still waits: the analysis keeps going.
		first.abort();
		await expect(waits[0]).rejects.toThrow();
		// No event marks "the daemon handled the close and kept the unit"; give a wrong stop time to land.
		await Bun.sleep(500);
		expect(isLive(await describeUnit(key))).toBe(true);

		// Regression: nobody waits anymore, yet the analysis ran on for hours after omp exited.
		second.abort();
		await expect(waits[1]).rejects.toThrow();
		await waitUnitGone(key);
		await waitFor(() => {
			try {
				process.kill(pid, 0);
				return false;
			} catch {
				return true;
			}
		}, "the worker to be killed");
		expect(eventsOf("open")).toEqual([]);
	});

	it("saves and closes an unreferenced database once it sat idle for idleCloseMs", async () => {
		const { id, key } = newKey();
		const db = await openDb(key, unitParams(id, { idleCloseMs: 1_500 }));
		const editStarted = Date.now();
		await exec(db, "edit");

		await waitUnitGone(key);
		expect(Date.now() - editStarted).toBeGreaterThanOrEqual(1_500);
		const steps = journalEvents().filter(event => event.event === "save" || event.event === "close");
		expect(steps.map(event => event.event)).toEqual(["save", "close"]);
	});

	it("evicts the least recently used unreferenced database at the cap, never a retained one", async () => {
		const [retained, idle, incoming] = [newKey(), newKey(), newKey()];
		const pinned = await openDb(retained.key, unitParams(retained.id, { maxOpen: 2 }));
		await pinned.retain();
		// `retained` is now the least recently used; only its reference keeps it open.
		await openDb(idle.key, unitParams(idle.id, { maxOpen: 2 }));
		await openDb(incoming.key, unitParams(incoming.id, { maxOpen: 2 }));

		await waitUnitGone(idle.key);
		expect(isLive(await describeUnit(retained.key))).toBe(true);
		expect(isLive(await describeUnit(incoming.key))).toBe(true);
		expect((await pinned.refresh()).state).toBe("open");
	});

	it("reports a database already open under another key as in use", async () => {
		const [first, second] = [newKey(), newKey()];
		const lockTarget = path.join(tmp, "shared.i64");
		await openDb(first.key, unitParams(first.id, { lockTarget }));
		await startUnit(second.key, unitParams(second.id, { lockTarget }));

		await expect(DisasmDatabase.attach(second.key, "open")).rejects.toThrow("is in use by another process");
		expect(eventsOf("start")).toHaveLength(1);
	});

	it("re-adopts the same worker and incarnation after the daemon is killed, so an earlier handle still opens", async () => {
		const { id, key } = newKey();
		const { handle } = await openDb(key, unitParams(id));
		const pid = await workerPid(key);
		const killed = (await daemonClient()).welcome.daemon.pid;
		daemon.track(killed);
		// A fresh control connection after the crash spawns the next daemon (no reconnect race).
		await closeDaemonClient();

		process.kill(killed, "SIGKILL");
		await waitFor(() => !daemonLockHeld(), "the killed daemon to release its lock");
		const restored = await waitFor(
			async () => {
				const unit = await describeUnit(key);
				return isLive(unit) && unit.pids.length > 0 ? unit : undefined;
			},
			"the restarted daemon to restore the unit",
			40_000,
		);
		const successor = (await daemonClient()).welcome.daemon.pid;
		daemon.track(successor);
		expect(successor).not.toBe(killed);
		expect(restored.pids[0]).toBe(pid);
		// The restored unit answers `open` once the re-adopted worker confirmed its database.
		expect((await attachDb(key)).handle).toBe(handle);

		// Session settings of its own (sandbox off): the daemon serves it, whatever the user's config says.
		const reopened = await findDatabaseHandle(
			{ cwd: tmp, settings: Settings.isolated() } as ToolSession,
			parsedHandle(handle),
		);
		expect(reopened.handle).toBe(handle);
		expect((await exec(reopened, "after-restart")).pid).toBe(pid);
		expect(eventsOf("start")).toHaveLength(1);
	});
});
