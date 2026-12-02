import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, ipcEndpoint, TouchSession } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DAEMON_IDLE_EXIT_GRACE_ENV } from "../../src/daemon/protocol";
import { type DaemonTouchRoute, openDaemonTouch } from "../../src/daemon/touch-client";
import { DaemonTouchBroker } from "../../src/daemon/touch-server";
import { daemonLockHeld, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { initWorktreeFixture } from "../helpers/git-worktree";

async function owner(sock: string, token: string) {
	const connection = await IpcConnection.connect(sock, { framing: "lines", timeoutMs: 2000 });
	const messages: Record<string, unknown>[] = [];
	connection.start(
		line => messages.push(JSON.parse(line)),
		() => {},
	);
	connection.send(JSON.stringify({ owner: token }));
	const next = (what: string) => waitFor(() => messages.shift(), what, 2000);
	const hello = await next("owner authentication");
	return {
		connection,
		number: hello.connection,
		next,
		send(frame: object) {
			connection.send(JSON.stringify(frame));
		},
	};
}

async function writer(sock: string) {
	const connection = await IpcConnection.connect(sock, { framing: "raw", timeoutMs: 2000 });
	const bytes: number[] = [];
	connection.startRaw(
		chunk => bytes.push(...chunk),
		() => {},
	);
	return {
		connection,
		send(frame: object) {
			connection.send(`${JSON.stringify(frame)}\n`);
		},
		async ack() {
			const received = await waitFor(() => (bytes.length > 0 ? bytes : undefined), "writer ACK", 2000);
			return received.shift();
		},
	};
}

it("routes same-step owners independently and rejects deliveries after revoke, disconnect and restart", async () => {
	using temp = TempDir.createSync("@omp-touch-");
	const sock = ipcEndpoint(temp.path(), "touch");
	const token = crypto.randomUUID();
	const file = temp.join("same.txt");
	let broker = await DaemonTouchBroker.listen(
		sock,
		token,
		() => true,
		() => {},
	);
	try {
		const [a, b, first, second] = await Promise.all([
			owner(sock, token),
			owner(sock, token),
			writer(sock),
			writer(sock),
		]);
		expect(a.number).not.toBe(b.number);
		a.send({ request: 1, open: "step" });
		b.send({ request: 1, open: "step" });
		const [{ id: aId }, { id: bId }] = await Promise.all([a.next("route A"), b.next("route B")]);
		expect(aId).not.toBe(bId);
		first.send({ id: aId, path: file, before: null });
		second.send({ id: bId, path: file, before: "" });
		const [reportA, reportB] = await Promise.all([a.next("report A"), b.next("report B")]);
		expect(reportA).toMatchObject({ id: aId, path: file, before: null });
		expect(reportB).toMatchObject({ id: bId, path: file, before: "" });

		b.send({ delivery: reportA.delivery, ok: true }); // Must not ACK another owner's writer.
		b.send({ delivery: reportB.delivery, ok: true });
		expect(await second.ack()).toBe(1);
		a.send({ close: aId }); // Refuses A's still-pending report, not B's report.
		expect(await first.ack()).toBe(0);
		first.send({ id: aId, path: file });
		expect(await first.ack()).toBe(0);

		first.send({ id: bId, path: file });
		const pending = await b.next("writer on B, after a refusal on the same connection");
		expect(pending).not.toHaveProperty("before");
		b.connection.destroy();
		expect(await first.ack()).toBe(0);
		first.send({ id: bId, path: file });
		expect(await first.ack()).toBe(0);
		await broker.close();

		broker = await DaemonTouchBroker.listen(
			sock,
			token,
			() => true,
			() => {},
		);
		const replacement = await owner(sock, token);
		replacement.send({ request: 1, open: "step" });
		const { id } = await replacement.next("route from successor");
		expect(id).not.toBe(aId);
		expect(id).not.toBe(bId);
		const survivor = await writer(sock);
		survivor.send({ id: aId, path: file });
		expect(await survivor.ack()).toBe(0);
		survivor.send({ id, path: file });
		const report = await replacement.next("report for new route");
		replacement.send({ delivery: report.delivery, ok: true });
		expect(await survivor.ack()).toBe(1);
	} finally {
		await broker.close();
	}
});

it("ACKs only after native snapshots and keeps the daemon running only while a route is held", async () => {
	using temp = TempDir.createSync("@omp-touch-git-");
	const { cwd } = await initWorktreeFixture(temp, [], {
		files: { "lesson.txt": "before\n", "empty.txt": "disk\n" },
	});
	const lesson = path.join(cwd, "lesson.txt");
	const empty = path.join(cwd, "empty.txt");
	const added = path.join(cwd, "added.txt");
	const harness = await IsolatedDaemon.create();
	const grace = process.env[DAEMON_IDLE_EXIT_GRACE_ENV];
	const idleMs = 300;
	process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = String(idleMs);
	let routes: Array<DaemonTouchRoute | undefined> = [];
	let session: TouchSession | undefined;
	let writerConnection: IpcConnection | undefined;
	try {
		routes = await Promise.all([openDaemonTouch("step"), openDaemonTouch("step")]);
		const [route, unused] = routes;
		if (!route || !unused) throw new Error("Daemon touch routes unavailable");
		expect(route.id).not.toBe(unused.id);
		unused.close();
		session = TouchSession.open(route.id);
		const reports = await writer(route.sock);
		writerConnection = reports.connection;
		// The grace runs in a separate daemon process, so wait past it on the platform clock.
		await Bun.sleep(idleMs + 300);
		reports.send({ id: route.id, path: lesson });
		expect(await reports.ack()).toBe(1);
		await fs.writeFile(lesson, "middle\n");
		reports.send({ id: route.id, path: lesson, before: Buffer.from("wrong\n").toString("base64") });
		expect(await reports.ack()).toBe(1);
		await fs.writeFile(lesson, "after\n");
		reports.send({ id: route.id, path: empty, before: "" });
		expect(await reports.ack()).toBe(1);
		await fs.writeFile(empty, "filled\n");
		reports.send({ id: route.id, path: added, before: null });
		expect(await reports.ack()).toBe(1);
		await fs.writeFile(added, "new\n");

		const changes = new Map((await session.close()).map(change => [path.basename(change.path), change]));
		session = undefined;
		expect(changes.get("lesson.txt")).toMatchObject({
			before: Buffer.from("before\n"),
			after: Buffer.from("after\n"),
		});
		expect(changes.get("empty.txt")).toMatchObject({ before: Buffer.alloc(0), after: Buffer.from("filled\n") });
		expect(changes.get("added.txt")).toMatchObject({ after: Buffer.from("new\n") });
		expect(changes.get("added.txt")?.before).toBeUndefined();
		route.close();
		await waitFor(() => !daemonLockHeld(), "idle exit despite idle owner and writer connections", 4000);
	} finally {
		writerConnection?.destroy();
		await session?.close();
		for (const route of routes) route?.close();
		try {
			await harness.dispose();
		} finally {
			if (grace === undefined) delete process.env[DAEMON_IDLE_EXIT_GRACE_ENV];
			else process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = grace;
		}
	}
}, 15_000);
