/**
 * The daemon `infer` module against a real isolated daemon and a fake JSONL
 * worker (`test/fixtures/fake-jsonl-worker.ts`).
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { daemonClient } from "../../src/daemon/client";
import { INFER_CONNECTION_CLOSED, InferConnection, type InferParams } from "../../src/daemon/modules/infer";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE, type UnitPolicy } from "../../src/daemon/protocol";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
const WORKER = path.join(FIXTURES, "fake-jsonl-worker.ts");

interface Reply {
	type: string;
	id?: string;
	text?: string;
	step?: number;
	value?: string | null;
	pid?: number;
	error?: string;
}

/** Client end of one infer tunnel: JSONL requests out, every reply recorded in arrival order. */
class InferTunnel {
	readonly replies: Reply[] = [];
	readonly closed: Promise<string | null>;
	readonly #tunnel: DaemonTunnel;

	constructor(tunnel: DaemonTunnel) {
		this.#tunnel = tunnel;
		const { promise, resolve } = Promise.withResolvers<string | null>();
		this.closed = promise;
		const decoder = new TextDecoder();
		let buffered = "";
		tunnel.start(chunk => {
			const lines = (buffered + decoder.decode(chunk, { stream: true })).split("\n");
			buffered = lines.pop() ?? "";
			for (const line of lines) if (line.trim()) this.replies.push(JSON.parse(line) as Reply);
		}, resolve);
	}

	send(request: Record<string, unknown>): void {
		this.#tunnel.send(`${JSON.stringify(request)}\n`);
	}

	repliesFor(id: string): Reply[] {
		return this.replies.filter(reply => reply.id === id);
	}

	/** The terminal (non-`progress`) reply for `id`. */
	final(id: string): Promise<Reply> {
		return waitFor(() => this.repliesFor(id).find(reply => reply.type !== "progress"), `reply ${id}`);
	}

	/** Park a never-answered request `id` in the worker. */
	async hang(id: string): Promise<void> {
		this.send({ type: "hang", id });
		await waitFor(() => this.repliesFor(id)[0], `worker to receive ${id}`);
	}

	close(): void {
		this.#tunnel.close();
	}
}

function workerParams(worker: InferParams["worker"]): InferParams {
	return {
		worker,
		label: `fake ${worker} worker`,
		application: process.execPath,
		args: [WORKER],
		cwd: FIXTURES,
		env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? os.tmpdir() },
	};
}

async function isListed(client: DaemonClient, unitId: string): Promise<boolean> {
	const { units } = await client.request({ op: "list", kind: "infer" });
	return units.some(unit => unit.id === unitId);
}

describe("daemon infer module", () => {
	let daemon: IsolatedDaemon;
	const tunnels: InferTunnel[] = [];

	beforeEach(async () => {
		daemon = await IsolatedDaemon.create();
	});

	afterEach(async () => {
		for (const tunnel of tunnels.splice(0)) tunnel.close();
		await daemon.dispose();
	}, IsolatedDaemon.DISPOSE_TIMEOUT_MS);

	/** Start the daemon and open an infer unit; `attach()` opens one more tunnel to it. */
	async function openInfer(key: string, params: InferParams, policy?: Partial<UnitPolicy>) {
		const client = await daemonClient();
		daemon.track(client.welcome.daemon.pid);
		const { unit, lease } = await client.open({
			kind: "infer",
			scope: GLOBAL_SCOPE,
			key,
			label: params.label,
			params,
			policy,
		});
		const attach = async () => {
			const tunnel = new InferTunnel(await client.attach(unit.id));
			tunnels.push(tunnel);
			return tunnel;
		};
		return { client, unitId: unit.id, lease: lease!, attach };
	}

	/** The worker's pid, as reported over `tunnel`. */
	async function workerPid(tunnel: InferTunnel, id: string): Promise<number> {
		tunnel.send({ type: "pid", id });
		const pid = (await tunnel.final(id)).pid!;
		daemon.track(pid);
		return pid;
	}

	it("routes same-id replies only to the asking tunnel, streams progress first, and uses only the client env", async () => {
		const params = workerParams("embed");
		params.env.FAKE_INFER_MARKER = "from-client";
		const { attach } = await openInfer("embed:routing", params);
		const a = await attach();
		const b = await attach();
		// Same client-side id on both tunnels; A's reply comes back after B's.
		a.send({ type: "echo", id: "1", text: "for A", delayMs: 300 });
		b.send({ type: "echo", id: "1", text: "for B", delayMs: 0 });
		expect((await a.final("1")).text).toBe("for A");
		expect((await b.final("1")).text).toBe("for B");
		// The worker answers in order, so a misrouted reply would have arrived before these pongs.
		a.send({ type: "ping", id: "after" });
		b.send({ type: "ping", id: "after" });
		await a.final("after");
		await b.final("after");
		expect(a.replies).toEqual([
			{ type: "text", id: "1", text: "for A" },
			{ type: "pong", id: "after" },
		]);
		expect(b.replies).toEqual([
			{ type: "text", id: "1", text: "for B" },
			{ type: "pong", id: "after" },
		]);

		a.send({ type: "steps", id: "load", count: 2 });
		await a.final("load");
		expect(a.repliesFor("load")).toEqual([
			{ type: "progress", id: "load", step: 0 },
			{ type: "progress", id: "load", step: 1 },
			{ type: "text", id: "load", text: "done" },
		]);

		a.send({ type: "env", id: "marker", name: "FAKE_INFER_MARKER" });
		a.send({ type: "env", id: "daemon-dir", name: "OMP_DAEMON_DIR" });
		expect((await a.final("marker")).value).toBe("from-client");
		// The daemon itself runs with OMP_DAEMON_DIR set; it must not leak into the worker.
		expect((await a.final("daemon-dir")).value).toBeNull();
	});

	it("fails every in-flight request when a tiny worker dies, then ends the unit", async () => {
		const { client, unitId, attach } = await openInfer("tiny:crash", workerParams("tiny"));
		const a = await attach();
		const b = await attach();
		const pid = await workerPid(a, "pid");
		await a.hang("stuck-a");
		await b.hang("stuck-b");

		process.kill(pid, "SIGKILL");
		expect(await a.final("stuck-a")).toMatchObject({ type: "error", error: expect.stringContaining("exited") });
		expect((await b.final("stuck-b")).type).toBe("error");
		await Promise.all([a.closed, b.closed]);
		await waitFor(async () => !(await isListed(client, unitId)), "tiny unit to leave the board");
	});

	it("fails in-flight requests when an embed worker dies and respawns it on the next request", async () => {
		const { client, unitId, attach } = await openInfer("embed:crash", workerParams("embed"));
		const tunnel = await attach();
		const firstPid = await workerPid(tunnel, "pid-1");
		await tunnel.hang("stuck");

		process.kill(firstPid, "SIGKILL");
		expect((await tunnel.final("stuck")).type).toBe("error");
		const secondPid = await workerPid(tunnel, "pid-2");
		expect(secondPid).not.toBe(firstPid);
		expect(isAlive(secondPid)).toBe(true);
		expect(await isListed(client, unitId)).toBe(true);
	});

	it("does not stay busy after a tunnel closes mid-request: an idleMs 0 unit stops once unleased", async () => {
		const { client, unitId, lease, attach } = await openInfer("tiny:abandoned", workerParams("tiny"), { idleMs: 0 });
		const tunnel = await attach();
		await tunnel.hang("never-answered");
		await client.release(lease);
		// Unleased but busy: the in-flight request holds the unit.
		expect((await client.request({ op: "describe", unit: unitId })).unit.state).not.toBe("exited");

		tunnel.close();
		await waitFor(async () => !(await isListed(client, unitId)), "abandoned unit to idle-stop");
	});

	it("issue #20452: an idle connection releases its lease, so the unit idle-stops while its owner lives", async () => {
		const client = await daemonClient();
		daemon.track(client.welcome.daemon.pid);
		const key = "embed:issue-20452";
		const params: InferParams = { ...workerParams("embed"), idleMs: 200 };
		const replies: Reply[] = [];
		const { promise: closed, resolve: onClose } = Promise.withResolvers<Error>();
		const connection = new InferConnection<{ type: "pid"; id: string }, Reply>(
			async () => ({ key, params }),
			message => replies.push(message),
			onClose,
		);
		try {
			connection.send({ type: "pid", id: "pid" });
			const pid = (await waitFor(() => replies.find(reply => reply.id === "pid"), "pid reply")).pid!;
			daemon.track(pid);

			// The connection stays open in this process; the unit must still stop once idle.
			await waitFor(
				async () => !(await client.request({ op: "list", kind: "infer" })).units.some(unit => unit.key === key),
				"idle unit to leave the board",
				10_000,
			);
			expect((await closed).message.startsWith(INFER_CONNECTION_CLOSED)).toBe(true);
			await waitFor(() => !isAlive(pid), "worker child to exit");
		} finally {
			await connection.close();
		}
	});

	it("issue #12067: a short-lived client stays alive for its pending reply, then exits on its own", async () => {
		// Start the isolated daemon here so the child only connects to it.
		daemon.track((await daemonClient()).welcome.daemon.pid);
		const child = Bun.spawn([process.execPath, path.join(FIXTURES, "infer-pending-reply-client.ts")], {
			cwd: path.join(import.meta.dir, "..", ".."),
			env: { ...process.env, FAKE_JSONL_WORKER: WORKER },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const deadline = setTimeout(() => child.kill("SIGKILL"), 30_000);
		try {
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]);
			expect({ exitCode, signal: child.signalCode, stderr: exitCode === 0 ? "" : stderr }).toEqual({
				exitCode: 0,
				signal: null,
				stderr: "",
			});
			expect(JSON.parse(stdout.trim())).toEqual({ type: "text", id: "late", text: "reply after delay" });
		} finally {
			clearTimeout(deadline);
			if (child.exitCode === null) child.kill("SIGKILL");
		}
	});
});
