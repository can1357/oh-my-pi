/**
 * Contract of the daemon `lsp` module (shared language servers) and of the
 * `lsp/client.ts` connector in front of it. Each test runs a real daemon in a
 * private runtime dir and a fake stdio language server
 * (`test/fixtures/fake-language-server.ts`) that reports what it observed.
 * The linger tests also wait out the daemon's own timers, which run in its process.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import { closeDaemonClient, daemonClient, probeDaemon } from "@oh-my-pi/pi-coding-agent/daemon/client";
import {
	DAEMON_IDLE_EXIT_GRACE_ENV,
	DAEMON_RESUME_LEASE_GRACE_ENV,
	type DaemonClient,
	type DaemonTunnel,
	type UnitPolicy,
} from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { encodeMessageFrame, MessageFramer } from "@oh-my-pi/pi-coding-agent/jsonrpc/message-framing";
import { getOrCreateClient, holdSharedLsp, sendRequest, shutdownAll } from "@oh-my-pi/pi-coding-agent/lsp/client";
import {
	LSP_ACQUIRE_METHOD,
	LSP_MODULE_KIND,
	LSP_UNRESERVE_METHOD,
	type LspAcquireResult,
	type LspServerParams,
	lspInstanceKey,
	MUX_SERVER_EXITED_METHOD,
	muxServerKey,
} from "@oh-my-pi/pi-coding-agent/lsp/mux/protocol";
import { Process } from "@oh-my-pi/pi-natives";
import { daemonLockHeld, IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";
import { withEnv } from "../helpers/Ucodingagen4";

setDefaultTimeout(60_000);

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-language-server.ts");
const BASE_ENV: Record<string, string> = { PATH: process.env.PATH ?? "" };
for (const name of ["HOME", "TMPDIR"]) {
	const value = process.env[name];
	if (value) BASE_ENV[name] = value;
}

interface RpcMessage {
	id?: string | number;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: unknown;
}

interface FakeState {
	pid: number;
	ppid: number;
	initializeCount: number;
	open: string[];
	closed: string[];
	requestIds: Array<string | number>;
	env: { mark: string | null; daemonDir: string | null };
}

interface InitializeResult {
	serverInfo: { name: string; version: string };
}

let harness: IsolatedDaemon;
let cwd = "";
const sessions: LspSession[] = [];

/** One client session on an attached `lsp` unit tunnel, speaking framed JSON-RPC. */
class LspSession {
	readonly messages: RpcMessage[] = [];
	readonly closed: Promise<void>;
	readonly #tunnel: DaemonTunnel;
	readonly #framer = new MessageFramer(Buffer.alloc(0));
	#nextId = 1;

	constructor(tunnel: DaemonTunnel) {
		this.#tunnel = tunnel;
		const closed = Promise.withResolvers<void>();
		this.closed = closed.promise;
		tunnel.start(
			chunk => {
				this.#framer.push(chunk);
				for (const text of this.#framer.drain(() => {})) this.messages.push(JSON.parse(text) as RpcMessage);
			},
			() => closed.resolve(),
		);
	}

	send(data: Uint8Array): void {
		this.#tunnel.send(data);
	}

	notify(method: string, params: unknown): void {
		this.send(encodeMessageFrame({ jsonrpc: "2.0", method, params }));
	}

	async request<T>(method: string, params: unknown, id: number = this.#nextId++): Promise<T> {
		this.send(encodeMessageFrame({ jsonrpc: "2.0", id, method, params }));
		const response = await this.response(id);
		if (response.error !== undefined) throw new Error(`${method} failed: ${JSON.stringify(response.error)}`);
		return response.result as T;
	}

	response(id: string | number): Promise<RpcMessage> {
		return waitFor(() => this.messages.find(m => m.id === id && m.method === undefined), `response ${id}`);
	}

	/** Full handshake; returns the `initialize` result this session saw. */
	async initialize(initializationOptions: unknown = {}): Promise<InitializeResult> {
		const params = { processId: process.pid, rootUri: null, capabilities: {}, initializationOptions };
		const result = await this.request<InitializeResult>("initialize", params);
		this.notify("initialized", {});
		return result;
	}

	/** The fake server's observations; its pid is killed on teardown. */
	async state(): Promise<FakeState> {
		const state = await this.request<FakeState>("fake/state", {});
		harness.track(state.pid);
		return state;
	}

	close(): void {
		this.#tunnel.close();
	}

	get unitId(): string {
		return this.#tunnel.unit.id;
	}
}

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
	cwd = await fs.realpath(harness.dir);
});

afterEach(async () => {
	await shutdownAll();
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) session.close();
	await harness.dispose();
});

async function daemon(): Promise<DaemonClient> {
	const client = await daemonClient();
	harness.track(client.welcome.daemon.pid);
	return client;
}

function serverParams(overrides: Partial<LspServerParams> = {}): LspServerParams {
	return { command: process.execPath, args: ["run", FIXTURE], cwd, ...overrides };
}

function acquire(client: DaemonClient, server: LspServerParams): Promise<LspAcquireResult> {
	return client.call<LspAcquireResult>(LSP_MODULE_KIND, LSP_ACQUIRE_METHOD, server);
}

/** Acquire instance 0 of `server` once the daemon noticed the previous session detached; unreserve others. */
async function acquireIdle(client: DaemonClient, server: LspServerParams): Promise<LspAcquireResult> {
	const first = lspInstanceKey(muxServerKey(server), 0);
	return waitFor(async () => {
		const reservation = await acquire(client, server);
		if (reservation.key === first) return reservation;
		await client.call(LSP_MODULE_KIND, LSP_UNRESERVE_METHOD, reservation);
		return undefined;
	}, `idle instance of ${first}`);
}

/** Acquire (unless given a reservation), open and attach a session to `server`. */
async function connect(
	client: DaemonClient,
	server: LspServerParams,
	options: { reservation?: LspAcquireResult; spawnEnv?: Record<string, string>; policy?: Partial<UnitPolicy> } = {},
): Promise<LspSession> {
	const reservation = options.reservation ?? (await acquire(client, server));
	const spawnEnv = options.spawnEnv ?? { ...BASE_ENV, ...server.env };
	const { scope, key } = reservation;
	const params = { ...server, spawnEnv };
	const opened = await client.open({ kind: LSP_MODULE_KIND, scope, key, params, policy: options.policy });
	const session = new LspSession(await client.attach(opened.unit.id, reservation.token));
	sessions.push(session);
	return session;
}

describe("daemon lsp module", () => {
	test("a sequential session reuses the idle server: cached initialize, departed session's documents and late answers cleaned up", async () => {
		const client = await daemon();
		const server = serverParams();
		const uri = `file://${path.join(cwd, "a.ts")}`;
		const first = await connect(client, server);
		const firstInit = await first.initialize();
		first.notify("textDocument/didOpen", {
			textDocument: { uri, languageId: "typescript", version: 1, text: "let a = 1;\n" },
		});
		first.send(
			encodeMessageFrame({ jsonrpc: "2.0", id: 50, method: "fake/echo", params: { value: "first", hold: true } }),
		);
		const firstState = await first.state();
		expect(firstState.open).toEqual([uri]);
		first.close();

		const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
		// No second initialize reaches the server.
		expect(await second.initialize()).toEqual(firstInit);
		expect(await second.request("fake/echo", { value: "second" }, 50)).toEqual({ value: "second" });
		// Release the departed session's held request, then wait until the server answered it.
		second.notify("fake/release", {});
		await second.request("fake/drain", {});
		const state = await second.state();

		expect(state).toMatchObject({ pid: firstState.pid, initializeCount: 1, open: [], closed: [uri] });
		const answers = second.messages.filter(m => m.id === 50 && m.method === undefined);
		expect(answers.map(m => m.result)).toEqual([{ value: "second" }]);
		expect(new Set(state.requestIds).size).toBe(state.requestIds.length);
	});

	test("two concurrent sessions with the same server identity get two server processes", async () => {
		const client = await daemon();
		const server = serverParams();
		const firstReservation = await acquire(client, server);
		const secondReservation = await acquire(client, server);
		expect(secondReservation.key).not.toBe(firstReservation.key);

		const first = await connect(client, server, { reservation: firstReservation });
		const second = await connect(client, server, { reservation: secondReservation });
		await Promise.all([first.initialize(), second.initialize()]);
		const [a, b] = await Promise.all([first.state(), second.state()]);
		expect(a.pid).not.toBe(b.pid);
		expect([a.initializeCount, b.initializeCount]).toEqual([1, 1]);
	});

	test.each<{ name: string; a: Partial<LspServerParams>; b: Partial<LspServerParams> }>([
		{ name: "env overlay", a: { env: { FAKE_LS_FLAVOR: "a" } }, b: { env: { FAKE_LS_FLAVOR: "b" } } },
		{ name: "initializationOptions", a: { initializationOptions: { a: 1 } }, b: { initializationOptions: { b: 1 } } },
	])("a different $name never reuses an idle server started with another", async ({ a, b }) => {
		const client = await daemon();
		const first = await connect(client, serverParams(a));
		await first.initialize(a.initializationOptions);
		const firstState = await first.state();
		first.close();

		const second = await connect(client, serverParams(b));
		await second.initialize(b.initializationOptions);
		const secondState = await second.state();
		expect(secondState.pid).not.toBe(firstState.pid);
		expect(secondState.initializeCount).toBe(1);
	});

	test("a server exit delivers omp/muxServerExited with the exit code and the next acquire starts a fresh server", async () => {
		const client = await daemon();
		const server = serverParams();
		const first = await connect(client, server);
		await first.initialize();
		const firstState = await first.state();
		first.notify("fake/exit", { code: 3 });

		const exited = await waitFor(
			() => first.messages.find(m => m.method === MUX_SERVER_EXITED_METHOD),
			"exit notification",
		);
		expect(exited.params).toMatchObject({ code: 3 });
		await first.closed;

		const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
		const secondInit = await second.initialize();
		const secondState = await second.state();
		expect(secondState.pid).not.toBe(firstState.pid);
		expect(secondInit.serverInfo.version).toBe(String(secondState.pid));
		expect(secondState.initializeCount).toBe(1);
	});

	test("the server runs with the client-supplied env and reassembles frames split across chunks both ways", async () => {
		const client = await daemon();
		const spawnEnv = { ...BASE_ENV, FAKE_LS_MARK: "from-client" };
		const session = await connect(client, serverParams(), { spawnEnv });
		await session.initialize();
		const state = await session.state();
		expect(state.ppid).toBe(client.welcome.daemon.pid);
		expect(state.env).toEqual({ mark: "from-client", daemonDir: null });

		const echo = (id: number, value: string) =>
			encodeMessageFrame({ jsonrpc: "2.0", id, method: "fake/echo", params: { value } });
		const whole = echo(70, "whole");
		const splitHeader = echo(71, "split in header");
		const splitBody = echo(72, "split in body");
		const cut = splitBody.indexOf("\r\n\r\n") + 7;
		// Each send completes one request and starts the next. Its answer proves the daemon read that chunk, so the
		// rest of the started frame arrives in a later one.
		session.send(Buffer.concat([whole, splitHeader.subarray(0, 9)]));
		expect((await session.response(70)).result).toEqual({ value: "whole" });
		session.send(Buffer.concat([splitHeader.subarray(9), splitBody.subarray(0, cut)]));
		expect((await session.response(71)).result).toEqual({ value: "split in header" });
		session.send(splitBody.subarray(cut));
		expect((await session.response(72)).result).toEqual({ value: "split in body" });
		expect(await session.request("fake/split", { value: "server-split" })).toEqual({ value: "server-split" });
	});
});

describe("a released server's linger", () => {
	/** Idle-exit grace of the daemon: short, so a daemon that nothing holds exits within the test. */
	const IDLE_EXIT_GRACE_MS = 300;
	/** Reconnect grace of a dropped lease: short, so it is not what keeps a released server. */
	const LEASE_GRACE_MS = 200;
	/** Past both graces: a daemon or server that only they kept is gone by then. */
	const PAST_GRACES_MS = IDLE_EXIT_GRACE_MS + LEASE_GRACE_MS + 500;
	/** The 5 minutes the docs and the setting's description state; a literal, so a new `SERVER_LINGER_MS` fails here until they change too. */
	const SERVER_LINGER_MS = 5 * 60 * 1_000;

	/**
	 * Start an initialized server for one client, then leave as an exiting omp process does:
	 * its tunnel and its control connection close, and no other client is connected.
	 */
	async function startThenLeave(policy?: Partial<UnitPolicy>) {
		// The daemon reads both graces when it starts.
		const graces = {
			[DAEMON_IDLE_EXIT_GRACE_ENV]: String(IDLE_EXIT_GRACE_MS),
			[DAEMON_RESUME_LEASE_GRACE_ENV]: String(LEASE_GRACE_MS),
		};
		const client = await withEnv(graces, daemon);
		const session = await connect(client, serverParams(), { policy });
		await session.initialize();
		const { pid } = await session.state();
		const leftAt = Date.now();
		session.close();
		await closeDaemonClient();
		return { unitId: session.unitId, serverPid: pid, leftAt };
	}

	test("a server released by the last client stays warm for 5 minutes and keeps the daemon running with no client connected", async () => {
		const { unitId, serverPid, leftAt } = await startThenLeave();
		// Nothing may stop the daemon or the server here, and that has no event: the daemon's timers run in its own
		// process, so fake timers cannot drive them and only a real wait past the graces shows what they did.
		await Bun.sleep(PAST_GRACES_MS);
		// The lock, not the pid: an exited daemon nobody reaped yet still answers `kill(pid, 0)`.
		expect(daemonLockHeld()).toBe(true);
		expect(isAlive(serverPid)).toBe(true);

		// `probeDaemon` never starts a daemon, so it reaches only the one that stayed.
		const probe = await probeDaemon();
		if (!probe) throw new Error("The daemon stopped answering");
		try {
			// A unit that still looked busy when its lease dropped arms its idle timer on a later check.
			const unit = await waitFor(async () => {
				const { unit } = await probe.request({ op: "describe", unit: unitId });
				return unit.idleAt !== undefined && unit;
			}, "the released unit's idle deadline");
			expect(unit).toMatchObject({ state: "ready", leases: 0, pids: [serverPid] });
			expect(unit.idleAt).toBeGreaterThanOrEqual(leftAt + SERVER_LINGER_MS);
			expect(unit.idleAt).toBeLessThanOrEqual(Date.now() + SERVER_LINGER_MS);
		} finally {
			probe.close();
		}
	});

	test("when the linger ends the server stops and the daemon exits, with no client connected in between", async () => {
		// The open request's policy override shortens the linger; the rest of the policy is the module's own.
		const lingerMs = 3_000;
		const { serverPid, leftAt } = await startThenLeave({ idleMs: lingerMs });
		await waitFor(() => !daemonLockHeld(), "the idle daemon to exit", lingerMs + 10_000);
		// The graces alone would have let it exit within a second.
		expect(Date.now() - leftAt).toBeGreaterThanOrEqual(lingerMs);
		expect(isAlive(serverPid)).toBe(false);
	});
});

describe("lsp client shared-server connector", () => {
	let hold: { set(enabled: boolean): void; release(): void } | undefined;
	const fixtureConfig = { command: process.execPath, args: ["run", FIXTURE], fileTypes: [".ts"], rootMarkers: [] };

	beforeEach(() => {
		hold = holdSharedLsp(true);
	});

	afterEach(() => {
		hold?.release();
		hold = undefined;
	});

	async function fixtureServerParent(): Promise<number> {
		const lsp = await getOrCreateClient(fixtureConfig, cwd, 20_000);
		const state = (await sendRequest(lsp, "fake/state", {}, undefined, 10_000)) as FakeState;
		harness.track(state.pid);
		return state.ppid;
	}

	test("with the lsp module the server runs under the daemon; a failed open releases its reservation", async () => {
		const client = await daemon();
		expect(await fixtureServerParent()).toBe(client.welcome.daemon.pid);

		const missing = path.join(cwd, "no-such-language-server");
		await expect(getOrCreateClient({ ...fixtureConfig, command: missing, args: [] }, cwd, 20_000)).rejects.toThrow();
		// The connector keys the server exactly like this: no lspmux env, `{}` initialization options.
		const server: LspServerParams = { command: missing, args: [], cwd, initializationOptions: {} };
		expect((await acquireIdle(client, server)).key).toBe(muxServerKey(server));
	});

	test("a startup cancelled while attaching to the shared server does not fail later acquisitions", async () => {
		const client = await daemon();
		const cancelled = new AbortController();
		cancelled.abort(new Error("cancelled by caller"));
		await expect(getOrCreateClient(fixtureConfig, cwd, 20_000, cancelled.signal)).rejects.toBe(
			cancelled.signal.reason,
		);

		expect(await fixtureServerParent()).toBe(client.welcome.daemon.pid);
	});

	test.each([true, false])("a timed-out LSP startup (shared: %p) reaps its launcher and descendant", async shared => {
		hold?.set(shared);
		const owner = shared ? (await daemon()).welcome.daemon.pid : process.pid;
		const marker = path.join(cwd, "launcher.json");
		const launcher = `
			const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60000)"], {
				stdin: "ignore", stdout: "inherit", stderr: "inherit"
			});
			await Bun.write(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, ppid: process.ppid, child: child.pid }));
			await child.exited;
		`;
		const config = {
			...fixtureConfig,
			command: "broken-launcher",
			resolvedCommand: process.execPath,
			args: ["-e", launcher],
		};
		// The real launcher and daemon run in other processes; fake clocks cannot drive their exits.
		const result = (
			shared
				? getOrCreateClient(config, cwd, 2_000)
				: getOrCreateClient(config, cwd, undefined, AbortSignal.timeout(2_000))
		).catch((error: unknown) => error);
		const record = await waitFor(async () => {
			const file = Bun.file(marker);
			const text = (await file.exists()) ? await file.text() : "";
			return text.endsWith("}") ? (JSON.parse(text) as { pid: number; ppid: number; child: number }) : undefined;
		}, "launcher PID record");
		harness.track(record.pid, record.child);
		expect(record.ppid).toBe(owner);
		const error = await result;
		if (!(error instanceof Error)) throw new Error("Expected the startup to fail");
		expect(error.message).toContain(process.execPath);
		expect(error.message).toMatch(/timed out/i);

		await waitFor(
			() => [record.pid, record.child].every(pid => Process.fromPid(pid)?.status() !== "running"),
			"launcher and descendant to exit",
			3_000,
		);
	});

	test("a daemon without the lsp capability makes the client spawn the server itself instead of acquiring", async () => {
		const calls: string[] = [];
		const stub = {
			welcome: { v: 1, daemon: { pid: 1, build: "stub", startedAt: 0 }, caps: {} },
			call: async (module: string, method: string) => {
				calls.push(`${module}.${method}`);
				throw new Error("stub daemon has no lsp module");
			},
		} as unknown as DaemonClient;
		vi.spyOn(daemonClientModule, "daemonClient").mockResolvedValue(stub);

		expect(await fixtureServerParent()).toBe(process.pid);
		expect(calls).toEqual([]);
	});
});
