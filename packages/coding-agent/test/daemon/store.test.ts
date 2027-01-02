/**
 * The daemon store as its consumers see it: the offline reader (`omp ps`
 * without a daemon), env deduplication, and what a daemon restarted after a
 * crash makes of the units the dead one persisted.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { readStoredUnits } from "../../src/daemon/store";
import { shellProcessCommand } from "../../src/exec/shell-process";
import { quotePosixArgv } from "../../src/utils/shell-quote";
import { type DaemonConn, pidAlive, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

let daemon: TestDaemon | undefined;

afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
}, TestDaemon.DISPOSE_TIMEOUT_MS);

async function startDaemon(): Promise<{ daemon: TestDaemon; conn: DaemonConn; root: string }> {
	const started = await TestDaemon.start();
	daemon = started.daemon;
	return { ...started, root: started.daemon.root };
}

function envRowCount(dbPath: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM envs").get()?.count ?? 0;
	} finally {
		db.close();
	}
}

async function logText(conn: DaemonConn, unit: string, lines: number, head = false): Promise<string> {
	return (await conn.request({ op: "logs", unit, lines, head, follow: false, timeoutMs: 0 })).text;
}

/** Poll until `unit` has logged past `tick N`; returns the highest tick seen. */
function tickPast(conn: DaemonConn, unit: string, tick: number): Promise<number> {
	return until(async () => {
		let last = 0;
		for (const match of (await logText(conn, unit, 5)).matchAll(/tick (\d+)/g))
			last = Math.max(last, Number(match[1]));
		return last > tick ? last : undefined;
	}, `${unit} past tick ${tick}`);
}

describe.skipIf(process.platform === "win32")("daemon store", () => {
	it("readStoredUnits gives the offline reader each unit a running daemon persisted with its launch env restored; identical envs are stored once whatever their key order", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const PATH = process.env.PATH ?? "/usr/bin:/bin";
		const env = { PATH, ALPHA: "1", BETA: "2" };
		const proc = (vars: Record<string, string>) => shProc("exec sleep 60", root, { env: vars });
		const opened = await conn.openProc("stored", proc(env), {
			label: "Stored service",
			owner: "store-owner",
			policy: { hold: "persist" },
		});
		await conn.openProc("reordered", proc({ BETA: "2", ALPHA: "1", PATH }));
		expect(envRowCount(d.dbPath)).toBe(1);
		await conn.openProc("other", proc({ PATH, ALPHA: "other" }));
		expect(envRowCount(d.dbPath)).toBe(2);

		const stored = readStoredUnits(d.dbPath);
		expect(stored.find(unit => unit.id === opened.unit.id)).toMatchObject({
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "stored",
			label: "Stored service",
			owner: "store-owner",
			policy: { hold: "persist" },
			proc: { application: "/bin/sh", args: ["-c", "exec sleep 60"], env, cwd: root },
			pid: opened.unit.pids[0],
			snapshot: { state: "running" },
		});
		const envByKey = new Map(stored.map(unit => [unit.key, unit.proc?.env]));
		expect(envByKey.get("reordered")).toEqual(env);
		expect(envByKey.get("other")).toEqual({ PATH, ALPHA: "other" });
	}, 30_000);

	it("readStoredUnits returns nothing instead of throwing when no daemon ever created a store", () => {
		const missing = path.join(os.tmpdir(), `omp-no-daemon-${crypto.randomUUID()}`, "daemon.db");
		expect(readStoredUnits(missing)).toEqual([]);
		expect(fs.existsSync(missing)).toBe(false);
	});

	it("crash recovery lets a leftover shell service handle TERM once", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const handler = path.join(import.meta.dir, "../fixtures/service-term-handler.ts");
		const command = quotePosixArgv([process.execPath, handler, "150"]);
		const { unit } = await conn.openProc("leftover", {
			...shellProcessCommand({ command, cwd: root }),
			cwd: root,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root },
			pty: false,
			ready: { log: "^ready$", timeoutMs: 5_000 },
		});
		await d.kill();
		expect(pidAlive(unit.pids[0])).toBe(true);
		await d.spawn();
		expect(await Bun.file(path.join(root, "cleaned")).text()).toBe("1");
		expect(pidAlive(unit.pids[0])).toBe(false);
	}, 30_000);

	it("after a daemon crash and restart, a live pipe unit is reported exited and its orphan killed, while a hold: detached unit is re-adopted with its log kept", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const session = await conn.openProc("session-svc", shProc("exec sleep 60", root));
		const ticker = 'i=0; while :; do i=$((i+1)); echo "tick $i"; sleep 0.05; done';
		const detached = await conn.openProc("detached-svc", shProc(ticker, root), { policy: { hold: "detached" } });
		await tickPast(conn, "detached-svc", 2);

		await d.kill();
		const offline = new Map(readStoredUnits(d.dbPath).map(unit => [unit.key, unit.snapshot.state]));
		expect(offline.get("session-svc")).toBe("running");
		expect(offline.get("detached-svc")).toBe("running");

		const next = await d.spawn();
		const sessionAfter = await next.describe("session-svc");
		expect(sessionAfter).toMatchObject({ state: "exited", exitReason: "daemon exited", pids: [] });
		await until(() => (pidAlive(session.unit.pids[0]) ? undefined : true), "orphaned pipe unit to be killed");

		const detachedAfter = await next.describe("detached-svc");
		expect(detachedAfter.state).toBe("running");
		expect(detachedAfter.pids[0]).toBe(detached.unit.pids[0]);
		expect((await logText(next, "detached-svc", 1, true)).split("\n")[0]).toBe("tick 1");
	}, 30_000);
});
