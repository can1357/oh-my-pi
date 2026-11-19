/**
 * `proc` units against a real daemon isolated in a temp dir: find-or-start,
 * readiness, logs, wait/cancel, send, stop generations, restart backoff, mode
 * transitions, and completion/notify delivery to the owner.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Process, ProcessStatus } from "@oh-my-pi/pi-natives";
import type { DaemonCompletionEvent, DaemonEvent, DaemonNotifyEvent, DaemonOp } from "../../src/daemon/protocol";
import { type DaemonConn, pidAlive, rejection, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

let daemon: TestDaemon | undefined;

afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
});

async function startDaemon(): Promise<{ daemon: TestDaemon; conn: DaemonConn; root: string }> {
	const started = await TestDaemon.start();
	daemon = started.daemon;
	return { ...started, root: started.daemon.root };
}

type LogsOptions = Partial<Omit<Extract<DaemonOp, { op: "logs" }>, "op" | "unit">>;

function logs(conn: DaemonConn, unit: string, options: LogsOptions = {}) {
	return conn.request({ op: "logs", unit, lines: 100, head: false, follow: false, timeoutMs: 0, ...options });
}

function waitReady(conn: DaemonConn, unit: string, pattern: string, timeoutMs = 5_000) {
	return conn.request({ op: "wait", unit, for: "ready", pattern, timeoutMs });
}

function waitExit(conn: DaemonConn, unit: string, timeoutMs = 5_000) {
	return conn.request({ op: "wait", unit, for: "exit", timeoutMs });
}

function stop(conn: DaemonConn, unit: string, generation?: string) {
	return conn.request({ op: "stop", unit, timeoutMs: 1_000, generation });
}

function exitOf(pid: number): Promise<true> {
	return until(() => (pidAlive(pid) ? undefined : true), `pid ${pid} to exit`);
}

/** Readiness on a log line matching `log`. */
function readyOn(log: string) {
	return { ready: { log, timeoutMs: 5_000 } };
}

function visibleLines(text: string): string[] {
	return text.split("\n").filter(line => line.length > 0);
}

function completionOf(key: string) {
	return (event: DaemonEvent): event is DaemonCompletionEvent => event.ev === "completed" && event.unit.key === key;
}

function notifyOf(key: string) {
	return (event: DaemonEvent): event is DaemonNotifyEvent => event.ev === "notify" && event.unit.key === key;
}

describe.skipIf(process.platform === "win32")("daemon proc units", () => {
	it("two concurrent opens of one identity converge on one process instead of launching a duplicate service", async () => {
		const { daemon: d, conn: a, root } = await startDaemon();
		const b = await d.connect();
		const launches = path.join(root, "launches");
		const proc = shProc(`echo launched >> "${launches}"; echo up; exec sleep 30`, root, readyOn("^up$"));

		const [first, second] = await Promise.all([a.openProc("svc", proc), b.openProc("svc", proc)]);

		expect([first.created, second.created].sort()).toEqual([false, true]);
		expect(second.unit.id).toBe(first.unit.id);
		expect(second.unit.pids).toEqual(first.unit.pids);
		expect(visibleLines(await fs.readFile(launches, "utf8"))).toEqual(["launched"]);
	}, 30_000);

	it("open waits for the readiness log and reports the matched line; past the readiness timeout it returns a still-starting unit naming the unmet condition, without killing it", async () => {
		const { conn, root } = await startDaemon();
		const web = await conn.openProc(
			"web",
			shProc(
				'echo booting; sleep 0.2; echo "listening on 8123"; exec sleep 30',
				root,
				readyOn("listening on (\\d+)"),
			),
		);
		expect(web.unit).toMatchObject({ state: "ready", readyMatch: "listening on 8123" });
		expect(web.unit.readyPending).toBeUndefined();

		const slow = await conn.openProc(
			"slow",
			shProc("echo booting; exec sleep 30", root, { ready: { log: "^never$", timeoutMs: 300 } }),
		);
		expect(slow.unit).toMatchObject({ state: "starting", readyPending: ["log"] });
		expect(slow.unit.readyAt).toBeUndefined();
		expect(pidAlive(slow.unit.pids[0])).toBe(true);
	}, 30_000);

	it("logs serve the head, the tail, grep-filtered lines, and a byte cursor equal to the output written", async () => {
		const { conn, root } = await startDaemon();
		const script = 'i=1; while [ $i -le 20 ]; do echo "line $i"; i=$((i+1)); done; exec sleep 30';
		await conn.openProc("counter", shProc(script, root, readyOn("^line 20$")));
		const written = Array.from({ length: 20 }, (_, index) => `line ${index + 1}\n`).join("");

		const head = await logs(conn, "counter", { lines: 3, head: true });
		expect(visibleLines(head.text)).toEqual(["line 1", "line 2", "line 3"]);
		expect(head.cursor).toBe(Buffer.byteLength(written));
		expect(visibleLines((await logs(conn, "counter", { lines: 3 })).text)).toEqual(["line 18", "line 19", "line 20"]);
		const grep = await logs(conn, "counter", { grep: "^line 1\\d$" });
		expect(visibleLines(grep.text)).toEqual(Array.from({ length: 10 }, (_, index) => `line ${index + 10}`));
	}, 30_000);

	it("tail reads after the first stay current once unread output outgrows a quarter of the read window", async () => {
		const { conn, root } = await startDaemon();
		const pad = "x".repeat(64);
		const script = `echo ready; read go; i=0; while [ $i -lt 8000 ]; do echo "line $i ${pad}"; i=$((i+1)); done; printf 'saving 10%%\\rdone\\033[K\\n'; exec sleep 30`;
		await conn.openProc("chatty", shProc(script, root, readyOn("^ready$")));
		expect(visibleLines((await logs(conn, "chatty")).text)).toEqual(["ready"]);

		await conn.request({ op: "send", unit: "chatty", data: "go\n" });
		await conn.request({ op: "wait", unit: "chatty", for: "ready", pattern: "^done$", timeoutMs: 10_000 });
		const tail = await logs(conn, "chatty", { lines: 3 });
		expect(visibleLines(tail.text)).toEqual([`line 7998 ${pad}`, `line 7999 ${pad}`, "done"]);
		const lines = Array.from({ length: 8000 }, (_, index) => `line ${index} ${pad}\n`).join("");
		expect(tail.cursor).toBe(Buffer.byteLength(`ready\n${lines}saving 10%\rdone\x1b[K\n`));
	}, 30_000);

	it("follow-logs from a cursor returns as soon as new output lands, and returns the unchanged cursor when nothing arrives in time", async () => {
		const { conn, root } = await startDaemon();
		await conn.openProc(
			"chat",
			shProc('echo ready; while read line; do echo "got:$line"; done', root, readyOn("^ready$")),
		);
		const { cursor } = await logs(conn, "chat");

		expect((await logs(conn, "chat", { follow: true, cursor, timeoutMs: 200 })).cursor).toBe(cursor);

		const following = logs(conn, "chat", { follow: true, cursor, timeoutMs: 10_000 });
		await conn.request({ op: "send", unit: "chat", data: "ping\n" });
		const next = await following;
		expect(next.cursor).toBeGreaterThan(cursor);
		expect(next.text).toContain("got:ping");
	}, 30_000);

	it("wait reports a pattern match, a timeout as unmatched while the unit runs, and the exit with its code", async () => {
		const { conn, root } = await startDaemon();
		await conn.openProc("exiter", shProc('echo "port=4321"; read go; exit 4', root));

		expect(await waitReady(conn, "exiter", "port=(\\d+)")).toMatchObject({ matched: true, match: "port=4321" });
		expect(await waitReady(conn, "exiter", "^never$", 150)).toMatchObject({
			matched: false,
			unit: { state: "running" },
		});

		await conn.request({ op: "send", unit: "exiter", data: "go\n" });
		expect(await waitExit(conn, "exiter")).toMatchObject({ matched: true, unit: { state: "failed", exitCode: 4 } });
	}, 30_000);

	it("cancel aborts an in-flight wait and follow-logs instead of leaving them parked until their timeout", async () => {
		const { conn, root } = await startDaemon();
		await conn.openProc("quiet", shProc("exec sleep 30", root));
		const waiting = conn.request(
			{ op: "wait", unit: "quiet", for: "ready", pattern: "^never$", timeoutMs: 60_000 },
			"wait-1",
		);
		const following = conn.request(
			{ op: "logs", unit: "quiet", lines: 10, head: false, follow: true, timeoutMs: 60_000 },
			"follow-1",
		);

		expect(await conn.request({ op: "cancel", requestId: "wait-1" })).toEqual({ cancelled: true });
		expect(await rejection(waiting)).toContain("wait cancelled");
		expect(await conn.request({ op: "cancel", requestId: "follow-1" })).toEqual({ cancelled: true });
		expect(await rejection(following)).toContain("logs request cancelled");
		expect(await conn.request({ op: "cancel", requestId: "wait-1" })).toEqual({ cancelled: false });
	}, 30_000);

	it("send writes data to the unit's stdin and delivers a signal to its process; an exited unit rejects input", async () => {
		const { conn, root } = await startDaemon();
		await conn.openProc("echoer", shProc('read line; echo "got:$line"; exec sleep 30', root));
		await conn.request({ op: "send", unit: "echoer", data: "hello\n" });
		expect((await waitReady(conn, "echoer", "^got:hello$")).matched).toBe(true);

		const trap = "trap 'echo caught-term; exit 7' TERM; echo armed; while :; do sleep 0.05; done";
		await conn.openProc("trapper", shProc(trap, root, readyOn("^armed$")));
		await conn.request({ op: "send", unit: "trapper", signal: "SIGTERM" });
		const exit = await waitExit(conn, "trapper");
		expect(exit.unit.exitCode).toBe(7);
		expect((await logs(conn, "trapper")).text).toContain("caught-term");
		expect(await rejection(conn.request({ op: "send", unit: "trapper", data: "late\n" }))).toContain(
			`is ${exit.unit.state}`,
		);
	}, 30_000);

	it("stop naming a stale generation leaves the relaunched process running; the current generation stops it", async () => {
		const { conn, root } = await startDaemon();
		const opened = await conn.openProc("gen", shProc("exec sleep 30", root));
		const restarted = await conn.request({ op: "restart", unit: "gen" });
		expect(restarted.unit.generation).not.toBe(opened.unit.generation);
		const pid = restarted.unit.pids[0];

		expect((await stop(conn, "gen", opened.unit.generation)).unit.state).toBe("running");
		expect(pidAlive(pid)).toBe(true);
		const current = await stop(conn, "gen", restarted.unit.generation);
		expect(current.unit).toMatchObject({ state: "exited", exitReason: "stopped" });
		await exitOf(pid);
	}, 30_000);

	for (const pty of [false, true]) {
		it(`stop also ends a descendant that started its own session and ignores SIGTERM (pty: ${pty})`, async () => {
			const { conn, root } = await startDaemon();
			const pidPath = path.join(root, "detached.pid");
			const pidFile = JSON.stringify(pidPath);
			const launcher = path.join(root, "launcher.js");
			// Like Playwright's runner and webServer: the launcher stays up and dies on SIGTERM; its
			// child runs in a new session, ignores SIGTERM, and reports its pid once that handler is set.
			const child = `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${pidFile}, String(process.pid)); setInterval(() => {}, 1000);`;
			await Bun.write(
				launcher,
				[
					'const fs = require("node:fs");',
					`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { detached: true, stdio: "ignore" });`,
					`const ready = setInterval(() => { if (fs.existsSync(${pidFile}) && fs.readFileSync(${pidFile}, "utf8").length > 0) { clearInterval(ready); console.log("up"); } }, 20);`,
					"setInterval(() => {}, 1000);",
				].join("\n"),
			);
			const key = `detached-${pty}`;
			await conn.openProc(key, shProc(`exec "${process.execPath}" "${launcher}"`, root, { pty, ...readyOn("up") }));
			const detached = Process.fromPid(Number(await fs.readFile(pidPath, "utf8")));
			if (!detached) throw new Error("detached descendant already exited");
			try {
				expect(detached.status()).toBe(ProcessStatus.Running);
				expect((await conn.request({ op: "stop", unit: key, timeoutMs: 500 })).unit.state).toBe("exited");
				await until(
					() => (detached.status() === ProcessStatus.Running ? undefined : true),
					"detached descendant to exit",
					3_000,
				);
			} finally {
				if (detached.status() === ProcessStatus.Running) detached.killTree();
			}
		}, 30_000);
	}

	it("restart on-failure relaunches a crashing unit with a growing backoff, stop during the backoff ends it for good, and a clean exit is not relaunched", async () => {
		const { conn, root } = await startDaemon();
		const policy = { restart: "on-failure" } as const;
		await conn.openProc("flaky", shProc("echo attempt; exit 3", root), { policy });
		await conn.openProc("oneshot", shProc("echo done; exit 0", root), { policy });

		await until(
			async () => ((await conn.describe("flaky")).restartCount >= 2 ? true : undefined),
			"two restarts",
			15_000,
			50,
		);
		const { text } = await logs(conn, "flaky");
		const delays = [...text.matchAll(/restarting in (\d+)ms/g)].map(match => Number(match[1]));
		expect(delays.length).toBeGreaterThanOrEqual(2);
		expect(delays[1]).toBeGreaterThan(delays[0]);
		expect(text).toContain("exited with code 3");

		const stopped = await stop(conn, "flaky");
		expect(stopped.unit.state).toBe("exited");
		const settled = await waitExit(conn, "flaky", 100);
		expect(settled.unit).toMatchObject({ state: "exited", restartCount: stopped.unit.restartCount });

		expect((await waitExit(conn, "oneshot")).unit).toMatchObject({ state: "exited", exitCode: 0, restartCount: 0 });
	}, 30_000);

	it("mode persist keeps a released unit running, and mode session hands it back to the idle policy that stops it", async () => {
		const { conn, root } = await startDaemon();
		const opened = await conn.openProc("moded", shProc("exec sleep 30", root));
		const persisted = await conn.request({ op: "mode", unit: "moded", mode: "persist" });
		expect(persisted.unit.policy.hold).toBe("persist");

		await conn.request({ op: "release", lease: opened.lease! });
		expect(await waitExit(conn, "moded", 500)).toMatchObject({ matched: false, unit: { state: "running" } });

		const session = await conn.request({ op: "mode", unit: "moded", mode: "session" });
		expect(session.unit.policy.hold).toBe("leases");
		expect(await waitExit(conn, "moded")).toMatchObject({ matched: true, unit: { state: "exited" } });
		await exitOf(opened.unit.pids[0]);
	}, 30_000);

	it("mode detached relaunches the unit as a detached process whose output still reaches logs, and refuses to go back to session", async () => {
		const { conn, root } = await startDaemon();
		const opened = await conn.openProc("bg", shProc("while :; do echo tick; sleep 0.1; done", root));
		const detached = await conn.request({ op: "mode", unit: "bg", mode: "detached" });

		expect(detached.unit.policy).toMatchObject({ hold: "detached", survive: "detached" });
		expect(detached.unit.pids[0]).not.toBe(opened.unit.pids[0]);
		await exitOf(opened.unit.pids[0]);

		const { cursor } = await logs(conn, "bg");
		const next = await logs(conn, "bg", { follow: true, cursor, timeoutMs: 5_000 });
		expect(next.cursor).toBeGreaterThan(cursor);
		expect(next.text).toContain("tick");
		expect(await rejection(conn.request({ op: "mode", unit: "bg", mode: "session" }))).toContain(
			"must remain persistent",
		);
	}, 30_000);

	it("detached readiness sees a UTF-8 marker split across chunks even when one burst outgrows the readiness buffer", async () => {
		const { conn, daemon: d, root } = await startDaemon();
		const marker = "🟢 listening";
		const { unit } = await conn.openProc("burst", shProc("exec sleep 30", root, readyOn(marker)), {
			policy: { hold: "detached" },
			awaitReady: false,
		});

		// Publish the whole burst before any poll can see only its prefix.
		const payload = `${"x".repeat(32 * 1024 - 1)}${marker}\n${"x".repeat(128 * 1024)}\nlast\n`;
		const staged = path.join(root, "burst.log");
		await Bun.write(staged, payload);
		await fs.rename(staged, path.join(d.dir, "units", unit.id, "output.log"));

		const tail = await logs(conn, unit.id, { lines: 1 });
		expect(tail.cursor).toBe(Buffer.byteLength(payload));
		expect(tail.unit).toMatchObject({ state: "ready", readyMatch: marker });
		expect(tail.text).toBe("last\n");
	}, 30_000);

	it("clears a full detached log in place without breaking the child's output or a follow cursor", async () => {
		const { conn, daemon: d, root } = await startDaemon();
		const go = path.join(root, "go");
		const line = "after truncate\n";
		const { unit } = await conn.openProc(
			"trim",
			shProc(`while [ ! -e "${go}" ]; do sleep 0.05; done; echo "after truncate"; exec sleep 30`, root),
			{ policy: { hold: "detached" } },
		);
		const logPath = path.join(d.dir, "units", unit.id, "output.log");
		const limit = 25 * 1024 * 1024;
		await fs.truncate(logPath, limit);

		const { cursor } = await logs(conn, unit.id);
		expect(cursor).toBe(limit);
		expect((await fs.stat(logPath)).size).toBe(0);

		const following = logs(conn, unit.id, { follow: true, cursor, timeoutMs: 2_000 });
		await Bun.write(go, "");
		expect(await following).toMatchObject({ cursor: cursor + Buffer.byteLength(line), text: line });
	}, 30_000);

	it("a completion reaches the owner's subscriber, is redelivered until acked (replay and resubscribe), and blocks reuse of the name while pending", async () => {
		const { daemon: d, conn: opener, root } = await startDaemon();
		const reopen = () => opener.openProc("job", shProc("exec sleep 30", root), { owner: "owner-a" });
		const first = await d.connect();
		await first.request({ op: "subscribe", subscriptionId: "sub-1", owners: ["owner-a"] });
		await opener.openProc("job", shProc("echo finished", root), { owner: "owner-a" });

		const delivered = await first.event(completionOf("job"), "completion on the subscriber");
		expect(delivered.owner).toBe("owner-a");
		expect(delivered.unit).toMatchObject({ state: "exited", exitCode: 0 });
		expect(opener.events.some(completionOf("job"))).toBe(false);
		expect(await rejection(reopen())).toContain("unacknowledged completion");

		await first.request({ op: "subscribe", subscriptionId: "sub-1", owners: ["owner-a"], replays: ["owner-a"] });
		const replayed = await until(() => {
			const events = first.events.filter(completionOf("job"));
			return events.length >= 2 ? events : undefined;
		}, "replayed completion");
		expect(new Set(replayed.map(event => event.completionId))).toEqual(new Set([delivered.completionId]));

		await first.close();
		const second = await d.connect();
		await second.request({ op: "subscribe", subscriptionId: "sub-2", owners: ["owner-a"] });
		const redelivered = await second.event(completionOf("job"), "completion after resubscribe");
		expect(redelivered.completionId).toBe(delivered.completionId);

		await second.request({ op: "subscribe", subscriptionId: "sub-2", owners: [], acks: [delivered.completionId] });
		expect((await reopen()).created).toBe(true);
	}, 30_000);

	it("output lines matching the notify regex are reported to the owner's subscriber, and non-matching lines are not", async () => {
		const { daemon: d, conn: opener, root } = await startDaemon();
		const watcher = await d.connect();
		await watcher.request({ op: "subscribe", subscriptionId: "sub-n", owners: ["owner-n"] });
		const script = 'echo "ok one"; echo "ERROR disk full"; echo "ok two"; exec sleep 30';
		await opener.openProc("noisy", shProc(script, root, { notify: "ERROR" }), { owner: "owner-n" });

		const notice = await watcher.event(notifyOf("noisy"), "notify event");
		expect(notice).toMatchObject({ owner: "owner-n", pattern: "ERROR" });
		expect(notice.lines.some(line => line.includes("ERROR disk full"))).toBe(true);
		expect(notice.lines.some(line => line.includes("ok"))).toBe(false);
	}, 30_000);

	it("readiness, notify, and logs see a line a PTY service redrew in place once, in its last state", async () => {
		const { daemon: d, conn: opener, root } = await startDaemon();
		const watcher = await d.connect();
		await watcher.request({ op: "subscribe", subscriptionId: "sub-r", owners: ["owner-r"] });
		const script = String.raw`printf 'boot 10%%\rboot 60%%\r\033[2K\033[32mlistening on 8123\033[0m\n'; exec sleep 30`;
		const opened = await opener.openProc(
			"redraw",
			shProc(script, root, { pty: true, ...readyOn("^listening on \\d+$"), notify: "boot|listening" }),
			{ owner: "owner-r" },
		);

		expect(opened.unit.readyMatch).toBe("listening on 8123");
		expect((await watcher.event(notifyOf("redraw"), "notify event")).lines).toEqual(["listening on 8123"]);
		expect(visibleLines((await logs(opener, "redraw")).text)).toEqual(["listening on 8123"]);
	}, 30_000);

	it("an unreadable detached log degrades that unit's refresh instead of failing describe and stop", async () => {
		const { conn, root } = await startDaemon();
		const opened = await conn.openProc(
			"stucklog",
			shProc("echo up; exec sleep 30", root, { ready: { log: "^up$", timeoutMs: 5_000 } }),
			{ policy: { hold: "detached" } },
		);
		expect(opened.unit.state).toBe("ready");

		// Replace the log file with a directory: stat succeeds, but reading it
		// fails on every platform and even when tests run as root.
		const logPath = path.join(root, "daemon", "units", opened.unit.id, "output.log");
		await fs.rm(logPath);
		await fs.mkdir(logPath);
		// Degradation is per file: a readable previous log must still serve.
		await fs.writeFile(path.join(path.dirname(logPath), "output.previous.log"), "earlier-output\n");
		const after = await logs(conn, "stucklog");
		expect(after.text).toContain("earlier-output");

		const described = await conn.describe("stucklog");
		expect(described.state).toBe("ready");

		const stopped = await conn.request({ op: "stop", unit: "stucklog", timeoutMs: 5_000 });
		expect(["stopped", "exited"]).toContain(stopped.unit.state);
		await until(() => (pidAlive(opened.unit.pids[0]) ? undefined : true), "detached child to exit");
	}, 30_000);
});
