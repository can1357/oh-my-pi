import { expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { IpcConnection, ipcEndpoint, TouchBroker, TouchOwner, TouchSession } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { daemonClient } from "../../src/daemon/client";
import { daemonTokenPath, daemonTouchEndpoint } from "../../src/daemon/paths";
import { DAEMON_IDLE_EXIT_GRACE_ENV } from "../../src/daemon/protocol";
import { type DaemonTouchRoute, openDaemonTouch } from "../../src/daemon/touch-client";
import { daemonLockHeld, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { touchFrame } from "../fixtures/touch-wire";
import { initWorktreeFixture } from "../helpers/git-worktree";
import { rejectionOf } from "../helpers/rejection";

function sequence(n: number): Buffer {
	const b = Buffer.alloc(8);
	b.writeBigUInt64LE(BigInt(n));
	return b;
}

// A wire-level owner lets the test deliberately withhold or forge a receipt.
async function owner(sock: string, token: string) {
	const connection = await IpcConnection.connect(sock, { framing: "raw", timeoutMs: 2000 });
	let pending = Buffer.alloc(0);
	connection.startRaw(
		chunk => {
			pending = Buffer.concat([pending, chunk]);
		},
		() => {},
	);
	async function next(kind: number) {
		return waitFor(
			() => {
				if (pending.length < 4) return undefined;
				const end = 4 + pending.readUInt32LE();
				if (pending.length < end) return undefined;
				const frame = pending.subarray(4, end);
				pending = pending.subarray(end);
				expect([...frame.subarray(0, 2)]).toEqual([1, kind]);
				const idEnd = 3 + frame[2];
				return { id: frame.toString("ascii", 3, idEnd), body: frame.subarray(idEnd) };
			},
			`owner frame ${kind}`,
			2000,
		);
	}
	connection.send(touchFrame(3, "", Buffer.from(token)));
	const { body } = await next(4);
	return {
		connection,
		number: body.readBigUInt64LE(),
		async open() {
			connection.send(touchFrame(5, "", sequence(1), Buffer.from("step")));
			return (await next(6)).id;
		},
		async delivery(frame: Buffer) {
			const { body } = await next(8);
			expect(body.subarray(8).equals(frame.subarray(4))).toBe(true);
			return body.subarray(0, 8);
		},
		receipt(n: Buffer, ack = 1) {
			connection.send(touchFrame(9, "", n, Uint8Array.of(ack)));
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
		async ack() {
			await waitFor(() => bytes.length > 0, "writer ACK", 2000);
			return bytes.shift();
		},
	};
}

it("routes same-step owners independently and rejects deliveries after revoke, disconnect and restart", async () => {
	using temp = TempDir.createSync("omp-touch-");
	const sock = ipcEndpoint(temp.path(), "touch");
	const token = crypto.randomUUID();
	const file = Buffer.from(temp.join("same.txt"));
	let broker = await TouchBroker.listen(sock, token, () => {});
	try {
		await expect(TouchOwner.connect(sock, `${token}!`)).rejects.toThrow();
		const incompatible = await IpcConnection.connect(sock, { framing: "raw", timeoutMs: 2000 });
		const closed = Promise.withResolvers<void>();
		incompatible.startRaw(
			() => {},
			() => closed.resolve(),
		);
		const hello = touchFrame(3, "", Buffer.from(token));
		hello[4]++;
		incompatible.send(hello);
		await closed.promise;
		const [a, b, first, second] = await Promise.all([
			owner(sock, token),
			owner(sock, token),
			writer(sock),
			writer(sock),
		]);
		expect(a.number).not.toBe(b.number);
		const [aId, bId] = await Promise.all([a.open(), b.open()]);
		expect(aId).not.toBe(bId);
		expect(broker.stopIfIdle()).toBe(false);
		const one = touchFrame(10, aId, file);
		const two = touchFrame(1, bId, file);
		first.connection.send(one.subarray(0, 5));
		first.connection.send(one.subarray(5));
		second.connection.send(two);
		const [reportA, reportB] = await Promise.all([a.delivery(one), b.delivery(two)]);
		b.receipt(reportA, 3); // Cannot blacklist another owner's writer.
		b.receipt(reportB);
		expect(await second.ack()).toBe(1);
		a.connection.send(touchFrame(7, aId));
		expect(await first.ack()).toBe(0);
		first.connection.send(one);
		expect(await first.ack()).toBe(0);
		first.connection.send(two);
		await b.delivery(two);
		b.connection.destroy();
		expect(await first.ack()).toBe(0);
		first.connection.send(two);
		expect(await first.ack()).toBe(0);
		await broker.close();

		broker = await TouchBroker.listen(sock, token, () => {});
		const replacement = await owner(sock, token);
		const id = await replacement.open();
		expect(id).not.toBe(aId);
		expect(id).not.toBe(bId);
		const survivor = await writer(sock);
		survivor.connection.send(one);
		expect(await survivor.ack()).toBe(0);
		const newFrame = touchFrame(1, id, file);
		survivor.connection.send(newFrame);
		replacement.receipt(await replacement.delivery(newFrame));
		expect(await survivor.ack()).toBe(1);
		// Even an authenticated owner cannot give legacy Touch/Changes
		// writers directory hints, or invent ACK values for an opt-in writer.
		for (const [kind, forged] of [
			[1, 3],
			[2, 3],
			[10, 2],
		] as const) {
			const frame = touchFrame(kind, id, file);
			survivor.connection.send(frame);
			replacement.receipt(await replacement.delivery(frame), forged);
			expect(await survivor.ack()).toBe(0);
		}
		replacement.connection.send(touchFrame(7, id));
		await waitFor(() => !broker.active, "last route revoked", 2000);
		expect(broker.stopIfIdle()).toBe(true);
		expect(await replacement.open()).toBe("");
	} finally {
		await broker.close();
	}
});

it("pins the daemon for a legacy route but not for its idle owner", async () => {
	await using harness = await IsolatedDaemon.create();
	const grace = process.env[DAEMON_IDLE_EXIT_GRACE_ENV];
	process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = "300";
	let connection: IpcConnection | undefined;
	try {
		const startup = await daemonClient("startup-only");
		harness.track(startup.welcome.daemon.pid);
		const sock = daemonTouchEndpoint();
		const legacy = await owner(sock, (await Bun.file(daemonTokenPath()).text()).trim());
		connection = legacy.connection;
		const id = await legacy.open();
		startup.close();
		// With no control connection left, the broker must still deliver to the owner.
		const sender = await writer(sock);
		try {
			const frame = touchFrame(10, id, Buffer.from(path.join(harness.dir, "file")));
			sender.connection.send(frame);
			legacy.receipt(await legacy.delivery(frame));
			expect(await sender.ack()).toBe(1);
		} finally {
			sender.connection.destroy();
		}
		legacy.connection.send(touchFrame(7, id));
		await waitFor(() => !daemonLockHeld(), "idle exit despite idle owner", 4000);
	} finally {
		connection?.destroy();
		if (grace === undefined) delete process.env[DAEMON_IDLE_EXIT_GRACE_ENV];
		else process.env[DAEMON_IDLE_EXIT_GRACE_ENV] = grace;
	}
}, 15_000);

function runTouchHost(tmpdir: string): string {
	const client = path.join(import.meta.dir, "../../src/daemon/touch-client.ts");
	const result = Bun.spawnSync(
		[
			process.execPath,
			"-e",
			`import { postmortem } from "@oh-my-pi/pi-utils";
			import { existsSync } from "node:fs";
			import { dirname } from "node:path";
			import { openDaemonTouch } from ${JSON.stringify(client)};
			const route = await openDaemonTouch("unfinished");
			if (!route) throw new Error("No touch route");
			await postmortem.cleanup();
			if (process.platform !== "win32" && existsSync(dirname(route.sock))) throw new Error("Socket directory survived cleanup");
			const next = await openDaemonTouch("after-cleanup");
			if (!next) throw new Error("No touch route after cleanup");
			process.stdout.write(next.sock);`,
		],
		{ cwd: import.meta.dir, env: { ...process.env, TMPDIR: tmpdir }, timeout: 5_000 },
	);
	expect(result.exitCode, result.stderr.toString()).toBe(0);
	expect(daemonLockHeld()).toBe(false);
	return result.stdout.toString();
}

it("removes the private socket and bind lock before restart and cleans up a later broker at exit", async () => {
	await using daemon = await IsolatedDaemon.create();
	const tmpdir = path.join(daemon.dir, "t");
	await fs.mkdir(tmpdir);
	const sock = runTouchHost(tmpdir);
	if (process.platform === "win32") {
		expect(await rejectionOf(IpcConnection.connect(sock, { framing: "raw", timeoutMs: 1000 }))).toBeInstanceOf(Error);
	} else {
		expect(path.dirname(path.dirname(sock))).toBe(tmpdir);
		expect(await rejectionOf(fs.stat(path.dirname(sock)))).toMatchObject({ code: "ENOENT" });
	}
}, 10_000);

it.skipIf(process.platform === "win32")(
	"uses the configured runtime dir when TMPDIR cannot host a private socket",
	async () => {
		await using daemon = await IsolatedDaemon.create();
		const file = path.join(daemon.dir, "file");
		const long = path.join(daemon.dir, "x".repeat(110));
		await Bun.write(file, "not a directory");
		await fs.mkdir(long);
		for (const tmpdir of [file, long]) {
			const sock = runTouchHost(tmpdir);
			expect(path.dirname(path.dirname(sock))).toBe(daemon.dir);
			expect(await rejectionOf(fs.stat(path.dirname(sock)))).toMatchObject({ code: "ENOENT" });
		}
		expect(await fs.readdir(long)).toEqual([]);
	},
);

it("opens concurrent routes without starting a daemon and snapshots while the host JS thread is blocked", async () => {
	using temp = TempDir.createSync("omp-touch-git-");
	const { cwd } = await initWorktreeFixture(temp, [], {
		files: { ".gitignore": "outputs/\n*.scratch\n", "lesson.txt": "before\n" },
	});
	const lesson = await fs.realpath(path.join(cwd, "lesson.txt"));
	await using _daemon = await IsolatedDaemon.create();
	let routes: Array<DaemonTouchRoute | undefined> = [];
	let session: TouchSession | undefined;
	try {
		routes = await Promise.all([openDaemonTouch("step"), openDaemonTouch("step")]);
		const [route, unused] = routes;
		if (!route || !unused) throw new Error("Tool touch routes unavailable");
		expect(daemonLockHeld()).toBe(false);
		expect(route.id).not.toBe(unused.id);
		unused.close();
		session = TouchSession.open(route.id);
		const root = path.dirname(lesson);
		const outputs = path.join(root, "outputs");
		const nested = path.join(outputs, "nested");
		await fs.mkdir(nested, { recursive: true });
		const sender = await writer(route.sock);
		const report = async (target: string, kind = 10) => {
			sender.connection.send(touchFrame(kind, route.id, Buffer.from(target)));
			return sender.ack();
		};
		const excluded = path.join(outputs, "new.txt");
		expect(await report(excluded)).toBe(3);
		expect(await report(excluded, 1)).toBe(1);
		await fs.writeFile(excluded, "ignored");
		expect(await report(excluded)).toBe(3);
		expect(await report(path.join(excluded, "child"))).toBe(1); // Not a destination directory.
		const scratch = path.join(root, "notes.scratch");
		expect(await report(scratch)).toBe(1);
		await fs.writeFile(scratch, "ignored file, eligible siblings");
		expect(await report(nested)).toBe(1); // A directory operation is not a file hint.
		expect(await report(path.join(outputs, "nonexistent", "child"))).toBe(1);
		const outside = path.join(await fs.realpath(temp.path()), "not-in-git.txt");
		expect(await report(outside)).toBe(3);
		if (process.platform !== "win32") {
			const alias = path.join(root, "alias");
			await fs.symlink(outputs, alias);
			expect(await report(path.join(alias, "new.txt"))).toBe(1);
			expect(await report(`${nested}/../new.txt`)).toBe(1);
			const link = path.join(outputs, "linked");
			await fs.symlink(lesson, link);
			expect(await report(link)).toBe(1);
		}
		// The child cannot mutate until the native owner has captured "before". A JS owner would deadlock.
		const result = Bun.spawnSync(
			[
				process.execPath,
				"-e",
				`
			import { createConnection } from 'node:net';
			const [sock, frame, path] = process.argv.slice(1);
			const conn = createConnection(sock);
			conn.setTimeout(2000, () => process.exit(2));
			conn.once('data', async data => {
				if (data[0] !== 1) process.exit(3);
				await Bun.write(path, 'after\\n');
				conn.destroy();
			});
			conn.write(Buffer.from(frame, 'hex'));
		`,
				route.sock,
				touchFrame(10, route.id, Buffer.from(lesson)).toString("hex"),
				lesson,
			],
			{ timeout: 5000 },
		);
		expect(result.exitCode).toBe(0);
		expect(await session.close()).toEqual([
			{ path: lesson, before: Buffer.from("before\n"), after: Buffer.from("after\n") },
		]);
		session = undefined;
		expect(await report(excluded)).toBe(0); // Route still owned, collector gone.
		sender.connection.destroy();
	} finally {
		await session?.close();
		for (const route of routes) route?.close();
	}
}, 15_000);
