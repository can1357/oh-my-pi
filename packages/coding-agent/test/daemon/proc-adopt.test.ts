/**
 * `proc` units over processes the daemon did not launch (`o2ctl services add`): adoption keeps the
 * process (same pid), lists it, and links the file its stdout writes as the unit log. `stop`
 * kills it; `detach` forgets it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { pidAlive, rejection, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

const TEST_TIMEOUT_MS = 30_000;

let daemon: TestDaemon | undefined;
let child: Bun.Subprocess | undefined;

afterEach(async () => {
	child?.kill("SIGKILL");
	await child?.exited;
	child = undefined;
	await daemon?.dispose();
	daemon = undefined;
});

describe.skipIf(process.platform === "win32")("daemon adopted proc units", () => {
	it(
		"adopts a running process in place with its stdout file as the log, refuses a taken name, and stop kills it",
		async () => {
			const started = await TestDaemon.start();
			daemon = started.daemon;
			const { conn } = started;
			const root = daemon.root;
			const out = path.join(root, "nohup.out");
			const go = path.join(root, "go");
			child = Bun.spawn(
				["/bin/sh", "-c", `echo before; while [ ! -e "${go}" ]; do sleep 0.05; done; echo after; exec sleep 30`],
				{ cwd: root, stdin: "ignore", stdout: Bun.file(out), stderr: "ignore" },
			);
			const pid = child.pid;
			await until(
				async () => ((await fs.readFile(out, "utf8").catch(() => "")).includes("before") ? true : undefined),
				"first output",
			);

			const adopt = {
				op: "open",
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key: "web",
				adopt: pid,
				policy: { hold: "persist" },
				lease: false,
				awaitReady: false,
			} as const;
			const opened = await conn.request(adopt);
			expect(opened.unit.pids).toEqual([pid]);
			expect(opened.unit.adopted).toBe(true);
			expect(opened.unit.state).toBe("running");
			expect((await conn.request({ op: "list" })).units.map(unit => unit.key)).toContain("web");
			expect(await fs.readlink(path.join(daemon.dir, "units", opened.unit.id, "output.log"))).toBe(out);

			expect(await rejection(conn.request({ ...adopt, adopt: pid }))).toContain("already exists");

			await fs.writeFile(go, "");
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

			const stopped = await conn.request({ op: "stop", unit: "web", timeoutMs: 2_000 });
			expect(stopped.unit.state).toBe("exited");
			await child.exited;
			expect(pidAlive(pid)).toBe(false);
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"recovers the tail and byte cursor of an adopted log, then clears stale matches when the log is truncated",
		async () => {
			const started = await TestDaemon.start();
			daemon = started.daemon;
			const out = path.join(daemon.root, "adopted.log");
			child = Bun.spawn(["/bin/sh", "-c", "echo initial; exec sleep 60"], {
				cwd: daemon.root,
				stdin: "ignore",
				stdout: Bun.file(out),
				stderr: "ignore",
			});
			await until(
				async () =>
					(await Bun.file(out)
						.text()
						.catch(() => "")) === "initial\n"
						? true
						: undefined,
				"first output",
			);
			const { unit } = await started.conn.request({
				op: "open",
				kind: "proc",
				scope: GLOBAL_SCOPE,
				key: "recovered",
				adopt: child.pid,
				policy: { hold: "persist" },
			});

			await daemon.kill();
			const marker = "written while daemon was down";
			const limit = 25 * 1024 * 1024;
			const line = `\n${marker}\n`;
			await fs.truncate(out, limit);
			await fs.appendFile(out, line);
			const conn = await daemon.spawn();
			const wait = (pattern: string) =>
				conn.request({ op: "wait", unit: unit.id, for: "ready", pattern, timeoutMs: 0 });
			expect(await wait(marker)).toMatchObject({ matched: true, match: marker });
			const size = limit + Buffer.byteLength(line);
			expect((await conn.describe(unit.id)).outputBytes).toBe(size);
			expect((await fs.stat(out)).size).toBe(size);

			await fs.truncate(out, 384 * 1024);
			await fs.appendFile(out, "\nrotated log\n");
			expect(await wait("rotated log")).toMatchObject({ matched: true, match: "rotated log" });
			expect((await wait(marker)).matched).toBe(false);

			await fs.truncate(out, 0);
			expect((await conn.describe(unit.id)).outputBytes).toBe(0);
			expect((await wait("rotated log")).matched).toBe(false);

			await fs.appendFile(out, "new log\n");
			expect(await wait("new log")).toMatchObject({ matched: true, match: "new log" });
		},
		TEST_TIMEOUT_MS,
	);

	it(
		"detaches an adopted process without stopping it and remembers the removal across a daemon restart",
		async () => {
			const started = await TestDaemon.start();
			daemon = started.daemon;
			const { conn } = started;
			child = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
			const pid = child.pid;
			const ref = { kind: "proc", scope: GLOBAL_SCOPE, key: "web" };
			const adopt = { op: "open", ...ref, adopt: pid, policy: { hold: "persist" } } as const;
			await conn.request({ op: "watch" });
			const { unit } = await conn.request(adopt);
			const { unit: launched } = await conn.openProc("worker", shProc("exec sleep 60", daemon.root), {
				policy: { hold: "detached" },
				lease: false,
			});

			const [waitError, detached] = await Promise.all([
				rejection(conn.request({ op: "wait", unit: unit.id, for: "exit", timeoutMs: 5_000 })),
				conn.request({ op: "detach", unit: ref }),
			]);
			expect(waitError).toContain("was detached");
			expect(detached.unit).toMatchObject({ id: unit.id, pids: [pid], state: "running", leases: 0 });
			expect(conn.events).toContainEqual({ ev: "unit", unit: detached.unit, removed: true });
			expect(pidAlive(pid)).toBe(true);
			expect((await conn.request({ op: "list" })).units.map(row => row.id)).toEqual([launched.id]);
			expect(await rejection(conn.request({ op: "describe", unit: ref }))).toContain("Unknown proc unit web");

			await daemon.kill();
			const restored = await daemon.spawn();
			expect((await restored.request({ op: "list" })).units.map(row => row.id)).toEqual([launched.id]);
			expect(await rejection(restored.request({ op: "detach", unit: launched.id }))).toContain(
				"not an adopted process",
			);
			expect(await restored.describe(launched.id)).toMatchObject({ state: "running", pids: launched.pids });
			expect(pidAlive(launched.pids[0]!)).toBe(true);
			expect(pidAlive(pid)).toBe(true);

			const readopted = await restored.request(adopt);
			expect(readopted.unit.pids).toEqual([pid]);
			expect(readopted.unit.id).not.toBe(unit.id);
		},
		TEST_TIMEOUT_MS,
	);
});
