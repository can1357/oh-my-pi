/**
 * `proc` units over processes the daemon did not launch (`o2ctl services add`): adoption keeps the
 * process (same pid), lists it, and links the file its stdout writes as the unit log. `stop`
 * kills it; `detach` forgets it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { type DaemonConn, pidAlive, rejection, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

let daemon: TestDaemon | undefined;
let child: Bun.Subprocess | undefined;

// dispose() can wait on a 5 s hello, a 1 s stop per running unit and the shutdown, up to 5 s for the daemon to exit
// and a 10 s sweep of leftover processes; without --timeout, Bun gives a hook only 5 s.
afterEach(async () => {
	child?.kill("SIGKILL");
	await child?.exited;
	child = undefined;
	await daemon?.dispose();
	daemon = undefined;
}, 30_000);

/** Start a daemon and a foreign `sh -c script` child whose stdout goes to `root/<out>` (when given). */
async function startWithChild(
	script: string,
	out?: string,
): Promise<{ daemon: TestDaemon; conn: DaemonConn; child: Bun.Subprocess; out: string }> {
	const started = await TestDaemon.start();
	daemon = started.daemon;
	const outPath = path.join(daemon.root, out ?? "unused.out");
	child = Bun.spawn(["/bin/sh", "-c", script], {
		cwd: daemon.root,
		stdin: "ignore",
		stdout: out ? Bun.file(outPath) : "ignore",
		stderr: "ignore",
	});
	if (out) {
		await until(
			async () => ((await fs.readFile(outPath, "utf8").catch(() => "")).length > 0 ? true : undefined),
			"first output",
		);
	}
	return { daemon, conn: started.conn, child, out: outPath };
}

function adoptOp(key: string, pid: number) {
	return { op: "open", kind: "proc", scope: GLOBAL_SCOPE, key, adopt: pid, policy: { hold: "persist" } } as const;
}

describe.skipIf(process.platform === "win32")("daemon adopted proc units", () => {
	it("adopts a running process in place with its stdout file as the log, refuses a taken name, and stop kills it", async () => {
		const go = "go";
		const {
			daemon: d,
			conn,
			child,
			out,
		} = await startWithChild(
			`echo before; while [ ! -e "${go}" ]; do sleep 0.05; done; echo after; exec sleep 30`,
			"nohup.out",
		);
		const pid = child.pid;
		const adopt = { ...adoptOp("web", pid), lease: false, awaitReady: false } as const;

		const opened = await conn.request(adopt);
		expect(opened.unit).toMatchObject({ pids: [pid], adopted: true, state: "running" });
		expect((await conn.request({ op: "list" })).units.map(unit => unit.key)).toContain("web");
		expect(await fs.readlink(path.join(d.dir, "units", opened.unit.id, "output.log"))).toBe(out);
		expect(await rejection(conn.request(adopt))).toContain("already exists");

		await Bun.write(path.join(d.root, go), "");
		const tail = await until(async () => {
			const logs = await conn.request({
				op: "logs",
				unit: "web",
				lines: 10,
				head: false,
				follow: false,
				timeoutMs: 0,
			});
			return logs.text.includes("after") ? logs.text : undefined;
		}, "output written after adoption");
		expect(tail).toContain("before");
		expect(pidAlive(pid)).toBe(true);

		expect((await conn.request({ op: "stop", unit: "web", timeoutMs: 2_000 })).unit.state).toBe("exited");
		await child.exited;
		expect(pidAlive(pid)).toBe(false);
	}, 30_000);

	it("recovers the tail and byte cursor of an adopted log, then clears stale matches when the log is truncated", async () => {
		const { daemon: d, conn: first, child, out } = await startWithChild("echo initial; exec sleep 60", "adopted.log");
		const { unit } = await first.request(adoptOp("recovered", child.pid));

		await d.kill();
		const marker = "written while daemon was down";
		const limit = 25 * 1024 * 1024;
		const line = `\n${marker}\n`;
		await fs.truncate(out, limit);
		await fs.appendFile(out, line);
		const conn = await d.spawn();
		const expectMatch = async (pattern: string, matched = true) =>
			expect(await conn.request({ op: "wait", unit: unit.id, for: "ready", pattern, timeoutMs: 0 })).toMatchObject(
				matched ? { matched, match: pattern } : { matched },
			);
		await expectMatch(marker);
		const size = limit + Buffer.byteLength(line);
		expect((await conn.describe(unit.id)).outputBytes).toBe(size);
		expect((await fs.stat(out)).size).toBe(size);

		await fs.truncate(out, 384 * 1024);
		await fs.appendFile(out, "\nrotated log\n");
		await expectMatch("rotated log");
		await expectMatch(marker, false);

		await fs.truncate(out, 0);
		expect((await conn.describe(unit.id)).outputBytes).toBe(0);
		await expectMatch("rotated log", false);

		await fs.appendFile(out, "new log\n");
		await expectMatch("new log");
	}, 30_000);

	it("detaches an adopted process without stopping it and remembers the removal across a daemon restart", async () => {
		const { daemon: d, conn, child } = await startWithChild("exec sleep 60");
		const pid = child.pid;
		const ref = { kind: "proc", scope: GLOBAL_SCOPE, key: "web" } as const;
		await conn.request({ op: "watch" });
		const { unit } = await conn.request(adoptOp("web", pid));
		const { unit: launched } = await conn.openProc("worker", shProc("exec sleep 60", d.root), {
			policy: { hold: "detached" },
			lease: false,
		});
		const listed = async (c: DaemonConn) => (await c.request({ op: "list" })).units.map(row => row.id);

		const [waitError, detached] = await Promise.all([
			rejection(conn.request({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 5_000 })),
			conn.request({ op: "detach", unit: ref }),
		]);
		expect(waitError).toContain("was detached");
		expect(detached.unit).toMatchObject({ id: unit.id, pids: [pid], state: "running", leases: 0 });
		expect(conn.events).toContainEqual({ ev: "unit", unit: detached.unit, removed: true });
		expect(pidAlive(pid)).toBe(true);
		expect(await listed(conn)).toEqual([launched.id]);
		expect(await rejection(conn.request({ op: "describe", unit: ref }))).toContain("Unknown proc unit web");

		await d.kill();
		const restored = await d.spawn();
		expect(await listed(restored)).toEqual([launched.id]);
		expect(await rejection(restored.request({ op: "detach", unit: launched.id }))).toContain(
			"not an adopted process",
		);
		expect(await restored.describe(launched.id)).toMatchObject({ state: "running", pids: launched.pids });
		expect(pidAlive(launched.pids[0]!)).toBe(true);
		expect(pidAlive(pid)).toBe(true);

		const readopted = await restored.request(adoptOp("web", pid));
		expect(readopted.unit.pids).toEqual([pid]);
		expect(readopted.unit.id).not.toBe(unit.id);
	}, 30_000);
});
