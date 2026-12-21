/**
 * Contract of the daemon `lsp` module (shared language servers) and of the
 * `lsp/client.ts` connector in front of it. Each test runs a real daemon in a
 * private runtime dir and a fake stdio language server
 * (`test/fixtures/fake-language-server.ts`) that reports what it observed.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { type DaemonClient, type DaemonTunnel, projectScope } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { encodeMessageFrame, MessageFramer } from "@oh-my-pi/pi-coding-agent/jsonrpc/message-framing";
import { getOrCreateClient, holdSharedLsp, sendRequest, shutdownAll } from "@oh-my-pi/pi-coding-agent/lsp/client";
import {
	LSP_ACQUIRE_METHOD,
	LSP_MODULE_KIND,
	LSP_UNRESERVE_METHOD,
	type LspAcquireResult,
	type LspServerParams,
	type LspUnitParams,
	lspInstanceKey,
	MUX_SERVER_EXITED_METHOD,
	muxServerKey,
} from "@oh-my-pi/pi-coding-agent/lsp/mux/protocol";
import { Process } from "@oh-my-pi/pi-natives";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-language-server.ts");
/** Fixture that records notifications and workspace folders and can issue server-to-client requests. */
const REQUESTING_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-lsp-server.ts");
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
	options: { reservation?: LspAcquireResult; spawnEnv?: Record<string, string> } = {},
): Promise<LspSession> {
	const reservation = options.reservation ?? (await acquire(client, server));
	const spawnEnv = options.spawnEnv ?? { ...BASE_ENV, ...server.env };
	const { scope, key } = reservation;
	const opened = await client.open({ kind: LSP_MODULE_KIND, scope, key, params: { ...server, spawnEnv } });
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

		const request = encodeMessageFrame({ jsonrpc: "2.0", id: 70, method: "fake/echo", params: { value: "joined" } });
		const cut = request.indexOf("\r\n\r\n") + 7;
		// Real pauses: the daemon must read each slice as its own socket chunk.
		session.send(request.subarray(0, 9));
		await Bun.sleep(30);
		session.send(request.subarray(9, cut));
		await Bun.sleep(30);
		session.send(request.subarray(cut));
		expect((await session.response(70)).result).toEqual({ value: "joined" });
		expect(await session.request("fake/split", { value: "server-split" })).toEqual({ value: "server-split" });
	});
});

describe("daemon lsp module workspace roots", () => {
	interface RequestingState {
		initializeCount: number;
		notifications: string[];
		workspaceFolders: string[];
	}

	const UNSAFE_ROOT = "Refusing LSP workspace root";

	function requestingServer(overrides: Partial<LspServerParams> = {}): LspServerParams {
		return { command: process.execPath, args: ["run", REQUESTING_FIXTURE], cwd, ...overrides };
	}

	function requestingState(session: LspSession): Promise<RequestingState> {
		return session.request<RequestingState>("test/state", {});
	}

	async function lspUnitCount(client: DaemonClient): Promise<number> {
		return (await client.request({ op: "list", kind: LSP_MODULE_KIND })).units.length;
	}

	const unsafeRoots: Array<{ name: string; root: () => Promise<string> }> = [
		{ name: "filesystem root", root: async () => path.parse(cwd).root },
		{ name: "OS temporary directory", root: async () => os.tmpdir() },
		{
			name: "symlink to the filesystem root",
			root: async () => {
				const alias = path.join(cwd, "root-alias");
				await fs.symlink(path.parse(cwd).root, alias, "junction");
				return alias;
			},
		},
	];
	for (const row of unsafeRoots) {
		test(`refuses the ${row.name} as a server root before spawning`, async () => {
			const client = await daemon();
			const server = requestingServer({ cwd: await row.root() });
			await expect(acquire(client, server)).rejects.toThrow(UNSAFE_ROOT);
			await expect(
				client.open({
					kind: LSP_MODULE_KIND,
					scope: projectScope(server.cwd),
					key: lspInstanceKey(muxServerKey(server), 0),
					params: { ...server, spawnEnv: BASE_ENV } satisfies LspUnitParams,
				}),
			).rejects.toThrow(UNSAFE_ROOT);
			expect(await lspUnitCount(client)).toBe(0);
		});
	}

	for (const field of ["rootPath", "rootUri", "workspaceFolders", "relativeRootPath"]) {
		test(`refuses an initialize with an unsafe ${field} before forwarding or cache replay`, async () => {
			const client = await daemon();
			const session = await connect(client, requestingServer());
			const key = field === "relativeRootPath" ? "rootPath" : field;
			const value =
				field === "relativeRootPath"
					? ".."
					: field === "rootPath"
						? os.tmpdir()
						: field === "rootUri"
							? Bun.pathToFileURL(os.tmpdir()).href
							: [{ uri: Bun.pathToFileURL(os.tmpdir()).href, name: "temp" }];
			const unsafeParams = { processId: process.pid, rootUri: null, capabilities: {}, [key]: value };
			await expect(session.request("initialize", unsafeParams)).rejects.toThrow(UNSAFE_ROOT);
			expect((await requestingState(session)).initializeCount).toBe(0);
			await session.initialize();
			await expect(session.request("initialize", unsafeParams)).rejects.toThrow(UNSAFE_ROOT);
			expect((await requestingState(session)).initializeCount).toBe(1);
		});
	}

	test("does not forward unsafe workspace additions sent as requests or notifications", async () => {
		const client = await daemon();
		const session = await connect(client, requestingServer());
		await session.initialize();
		const params = { event: { added: [{ uri: Bun.pathToFileURL(os.tmpdir()).href, name: "temp" }], removed: [] } };
		await expect(session.request("workspace/didChangeWorkspaceFolders", params)).rejects.toThrow(UNSAFE_ROOT);
		session.notify("workspace/didChangeWorkspaceFolders", params);
		expect((await requestingState(session)).notifications).not.toContain("workspace/didChangeWorkspaceFolders");
		session.notify("workspace/didChangeWorkspaceFolders", {
			event: { added: [{ uri: Bun.pathToFileURL(cwd).href, name: "project" }], removed: params.event.added },
		});
		expect((await requestingState(session)).notifications).toContain("workspace/didChangeWorkspaceFolders");
	});

	test("relays a server's workspaceFolders request to the attached session", async () => {
		const client = await daemon();
		const session = await connect(client, requestingServer());
		await session.initialize();
		const checkout = path.join(cwd, "other-checkout");
		await fs.mkdir(checkout);
		const added = { uri: Bun.pathToFileURL(checkout).href, name: "other-checkout" };
		session.notify("workspace/didChangeWorkspaceFolders", { event: { added: [added], removed: [] } });
		expect((await requestingState(session)).workspaceFolders).toEqual([added.uri]);

		const answer = session.request("test/serverRequest", { method: "workspace/workspaceFolders" });
		const relayed = await waitFor(
			() => session.messages.find(message => message.method === "workspace/workspaceFolders"),
			"relayed workspaceFolders request",
		);
		const root = { uri: Bun.pathToFileURL(cwd).href, name: path.basename(cwd) };
		session.send(encodeMessageFrame({ jsonrpc: "2.0", id: relayed.id, result: [root, added] }));
		expect(await answer).toMatchObject({ result: [root, added] });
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
