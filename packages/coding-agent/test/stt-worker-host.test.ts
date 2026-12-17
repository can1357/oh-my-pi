/**
 * The speech worker host over a fake daemon: a quiet warm request never holds the process alive, a lost worker
 * connection notifies and a keep change still reaches the last unit through the daemon control connection, an old
 * speech protocol is not sent keep/warm calls, and an idle kept unit from an older build is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { errorMessage, withTimeout } from "@oh-my-pi/pi-utils";
import * as daemonClientModule from "../src/daemon/client";
import { daemonBuildId } from "../src/daemon/build";
import {
	encodeFrame,
	FrameDecoder,
	SPEECH_INFO_METHOD,
	SPEECH_KEEP_METHOD,
	SPEECH_MODULE_KIND,
	SPEECH_MODULE_VERSION,
} from "../src/daemon/modules/speech-frames";
import {
	type DaemonClient,
	type DaemonTunnel,
	type DaemonWelcome,
	GLOBAL_SCOPE,
	type OpenRequest,
	type UnitSnapshot,
} from "../src/daemon/protocol";
import { SttClient } from "../src/stt/asr-client";
import * as titleClientModule from "../src/tiny/title-client";
import { yieldMacrotask } from "../src/utils/sliced-work";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { IsolatedDaemon, waitFor } from "./fixtures/daemon-harness";

type ChildProcess = Bun.Subprocess<"ignore", "ignore", "pipe">;

const stillRunning = new Error("child still running");

/** The child's exit code, or null if it is still running after `ms`. */
async function exitedWithin(proc: ChildProcess, ms: number): Promise<number | null> {
	// Observing that a live process stays alive has no event to await; only a real clock window can prove it.
	try {
		return await withTimeout(proc.exited, ms, stillRunning);
	} catch (error) {
		if (error === stillRunning) return null;
		throw error;
	}
}

function snapshot(overrides: Partial<UnitSnapshot> = {}): UnitSnapshot {
	return {
		id: "u1",
		kind: SPEECH_MODULE_KIND,
		scope: GLOBAL_SCOPE,
		key: "stt:auto:auto",
		label: "speech stt:auto:auto",
		generation: "g1",
		state: "ready",
		pids: [4242],
		createdAt: 0,
		startedAt: 0,
		restartCount: 0,
		outputBytes: 0,
		leases: 0,
		policy: { hold: "leases", idleMs: 15 * 60_000, onIdle: "stop", restart: "no", survive: "none" },
		supervised: true,
		...overrides,
	};
}

interface FakeTunnel extends DaemonTunnel {
	headers: Record<string, unknown>[];
	closeFromDaemon(reason?: string): void;
}

interface FakeDaemon {
	client: DaemonClient;
	openRequests: OpenRequest[];
	keepCalls: { keepLoaded: boolean; unitId: string; maxLeases?: number }[];
	units: Map<string, UnitSnapshot>;
	tunnels: FakeTunnel[];
	attachRequests: string[];
	closeTunnels(reason?: string): void;
	reconnect(): void;
}

function fakeDaemon(
	options: {
		version?: number;
		build?: string;
		units?: UnitSnapshot[];
		keepGate?: Promise<void>;
		keepReplyGate?: Promise<void>;
		openGate?: Promise<void>;
		attachGate?: Promise<void>;
		attachError?: Error;
		attachFailures?: number;
		unknownBuild?: boolean;
	} = {},
): FakeDaemon {
	const openRequests: OpenRequest[] = [];
	const keepCalls: { keepLoaded: boolean; unitId: string; maxLeases?: number }[] = [];
	const reconnectSinks = new Set<() => void>();
	const units = new Map<string, UnitSnapshot>();
	const leaseUnits = new Map<string, string>();
	const tunnels: FakeTunnel[] = [];
	const attachRequests: string[] = [];
	let attachFailures = options.attachFailures ?? 0;
	const welcome: DaemonWelcome = {
		v: 1,
		daemon: { pid: 1, build: daemonBuildId(), startedAt: 0 },
		caps: { [SPEECH_MODULE_KIND]: options.version ?? SPEECH_MODULE_VERSION },
	};
	const tunnelFor = (unit: UnitSnapshot): FakeTunnel => {
		const headers: Record<string, unknown>[] = [];
		const decoder = new FrameDecoder();
		let onData: ((chunk: Uint8Array) => void) | undefined;
		let onClose: ((reason: string | null) => void) | undefined;
		const tunnel: FakeTunnel = {
			unit,
			headers,
			send: data => {
				const chunk = typeof data === "string" ? new TextEncoder().encode(data) : data;
				decoder.push(chunk, frame => {
					headers.push(frame.header);
					if (frame.header.type === "ping" && typeof frame.header.id === "string") {
						const id = frame.header.id;
						queueMicrotask(() => onData?.(encodeFrame({ type: "pong", id })));
					}
				});
				return true;
			},
			drained: () => Promise.resolve(),
			start: (onDataHandler, close) => {
				onData = onDataHandler;
				onClose = close;
			},
			close: () => {},
			ref() {},
			unref() {},
			closeFromDaemon: reason => {
				onClose?.(reason ?? null);
			},
		};
		tunnels.push(tunnel);
		return tunnel;
	};
	const client = {
		welcome,
		request: async (operation: { op: string; unit?: unknown }) => {
			if (operation.op === "list") return { units: options.units ?? [] };
			if (operation.op === "describe") {
				const unit = units.get(String(operation.unit));
				if (!unit) throw new Error(`unknown unit ${String(operation.unit)}`);
				return { unit: { ...unit, policy: { ...unit.policy } } };
			}
			return {};
		},
		open: async (request: OpenRequest) => {
			const index = openRequests.push(request);
			await options.openGate;
			const keepLoaded =
				request.params !== null &&
				typeof request.params === "object" &&
				"keepLoaded" in request.params &&
				request.params.keepLoaded === true;
			const unit = snapshot({
				id: `u${index}`,
				key: request.key,
				leases: request.lease === false ? 0 : 1,
				policy: {
					hold: keepLoaded ? "persist" : "leases",
					idleMs: 15 * 60_000,
					onIdle: "stop",
					restart: "no",
					survive: "none",
				},
			});
			units.set(unit.id, unit);
			const lease = `lease-${index}`;
			leaseUnits.set(lease, unit.id);
			return { unit, lease, created: true };
		},
		release: async (lease: string) => {
			const unit = units.get(leaseUnits.get(lease) ?? "");
			if (unit && unit.leases > 0) unit.leases--;
		},
		call: async (module: string, method: string, params: unknown, opts?: { unit?: unknown }) => {
			const unitId = String(opts?.unit ?? "");
			if (method === SPEECH_INFO_METHOD) {
				return { build: options.unknownBuild ? undefined : (options.build ?? daemonBuildId()) };
			}
			if (method === SPEECH_KEEP_METHOD) {
				const keepLoaded =
					params !== null && typeof params === "object" && "keepLoaded" in params ? params.keepLoaded : undefined;
				const maxLeases =
					params !== null && typeof params === "object" && "maxLeases" in params ? params.maxLeases : undefined;
				if (typeof keepLoaded === "boolean") {
					keepCalls.push({
						keepLoaded,
						unitId,
						...(typeof maxLeases === "number" ? { maxLeases } : {}),
					});
				}
				await options.keepGate;
				const current = units.get(unitId);
				if (typeof maxLeases === "number" && current && current.leases > maxLeases) return { applied: false };
				if (current && typeof keepLoaded === "boolean") {
					current.policy = { ...current.policy, hold: keepLoaded ? "persist" : "leases" };
				}
				await options.keepReplyGate;
				return { applied: true };
			}
			throw new Error(`unexpected speech method ${module}/${method}`);
		},
		attach: async (unitId: string) => {
			attachRequests.push(unitId);
			await options.attachGate;
			if (attachFailures > 0) {
				attachFailures--;
				throw new Error("attach failed");
			}
			if (options.attachError) throw options.attachError;
			return tunnelFor(snapshot({ id: unitId }));
		},
		onCompletion: () => () => {},
		onNotify: () => () => {},
		onUnit: () => () => {},
		onReconnect: (sink: () => void) => {
			reconnectSinks.add(sink);
			return () => reconnectSinks.delete(sink);
		},
		close() {},
	};
	return {
		client: client as unknown as DaemonClient,
		openRequests,
		keepCalls,
		units,
		tunnels,
		attachRequests,
		closeTunnels: reason => {
			for (const tunnel of tunnels) tunnel.closeFromDaemon(reason);
		},
		reconnect: () => {
			for (const sink of Array.from(reconnectSinks)) sink();
		},
	};
}

let fake: FakeDaemon;
let clients: SttClient[];

beforeEach(() => {
	clients = [];
});

afterEach(async () => {
	for (const client of clients) await client.terminate().catch(() => {});
	clients = [];
	vi.restoreAllMocks();
});

function startClient(options?: {
	version?: number;
	build?: string;
	units?: UnitSnapshot[];
	keepGate?: Promise<void>;
	keepReplyGate?: Promise<void>;
	openGate?: Promise<void>;
	attachGate?: Promise<void>;
	attachError?: Error;
	attachFailures?: number;
	unknownBuild?: boolean;
}): SttClient {
	if (options) fake = fakeDaemon(options);
	vi.spyOn(daemonClientModule, "daemonClient").mockResolvedValue(fake.client);
	const client = new SttClient();
	clients.push(client);
	return client;
}

describe("speech worker host", () => {
	it("lets a child with an unresolved quiet warm exit, while a foreground request holds it open", async () => {
		const daemon = await IsolatedDaemon.running();
		const dir = await TempDir.create("omp-stt-liveness-");
		const marker = dir.join("frames.log");
		const fixture = path.join(import.meta.dir, "fixtures", "stt-worker-liveness.ts");
		const spawnChild = (args: string[]) =>
			Bun.spawn([process.execPath, fixture, ...args], {
				env: { ...process.env, OMP_DAEMON_DIR: daemon.dir, STT_LIVENESS_MARKER: marker },
				stdout: "ignore",
				stderr: "pipe",
			});
		const sawFrame = async (type: string, proc: ChildProcess): Promise<void> => {
			try {
				await waitFor(
					async () =>
						(await Bun.file(marker).exists()) && (await Bun.file(marker).text()).includes(`${type}-received`),
					`worker ${type} frame`,
					30_000,
				);
			} catch (error) {
				proc.kill("SIGKILL");
				await proc.exited;
				const stderr = await new Response(proc.stderr).text();
				throw new Error(`${errorMessage(error)}; child stderr: ${stderr}`);
			}
		};
		let quiet: ChildProcess | undefined;
		let foreground: ChildProcess | undefined;
		try {
			quiet = spawnChild([]);
			// The real worker received `warm` and has not answered; nothing may hold the child's event loop.
			await sawFrame("warm", quiet);
			expect(await exitedWithin(quiet, 30_000)).toBe(0);

			foreground = spawnChild(["--foreground"]);
			await sawFrame("transcribe", foreground);
			expect(await exitedWithin(foreground, 1_500)).toBeNull();
			foreground.kill("SIGKILL");
			await foreground.exited;
		} finally {
			quiet?.kill("SIGKILL");
			foreground?.kill("SIGKILL");
			await dir.remove();
			await daemon.dispose();
		}
	}, 90_000);

	it("notifies when the daemon connection comes back and sends a keep change through the daemon control connection while no tunnel is open", async () => {
		const client = startClient({});
		const lost = vi.fn();
		client.onWorkerLost(lost);
		client.syncKeepLoaded(true);
		const ping = client.ping(5_000).catch(() => {});
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(fake.openRequests[0]?.params).toMatchObject({ keepLoaded: true });
		expect(lost).not.toHaveBeenCalled();

		fake.reconnect();
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(lost).toHaveBeenCalledTimes(1);

		client.syncKeepLoaded(false);
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(fake.keepCalls.at(-1)).toEqual({ keepLoaded: false, unitId: "u1", maxLeases: 0 });
		await client.terminate();
		await ping;
	}, 30_000);

	it("does not send keep/warm to a daemon that speaks an older speech protocol", async () => {
		const client = startClient({ version: SPEECH_MODULE_VERSION - 1 });
		client.syncKeepLoaded(true);
		expect(await client.warmModel("gigaam-multilingual-v2", { keepLoaded: true })).toBe(false);
		expect(fake.openRequests).toHaveLength(0);
		expect(fake.keepCalls).toEqual([]);

		const transcribe = client.transcribe("gigaam-multilingual-v2", Float32Array.of(1)).catch(() => "");
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(1);
		expect(fake.keepCalls).toEqual([]);
		await client.terminate();
		await transcribe;
	}, 30_000);

	it("replaces an idle kept unit from an older build, and adopts a leased one as it is", async () => {
		const stale = snapshot({
			policy: { hold: "persist", idleMs: 15 * 60_000, onIdle: "stop", restart: "no", survive: "none" },
			leases: 0,
		});
		const client = startClient({ units: [stale], build: "1.0.0+1" });
		const ping = client.ping(5_000).catch(() => {});
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(fake.openRequests[0]?.replaceIf).toEqual({ id: "u1", generation: "g1" });
		await client.terminate();
		await ping;

		const busy = snapshot({
			policy: { hold: "persist", idleMs: 15 * 60_000, onIdle: "stop", restart: "no", survive: "none" },
			leases: 1,
		});
		const second = startClient({ units: [busy], build: "1.0.0+1" });
		const ping2 = second.ping(5_000).catch(() => {});
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(fake.openRequests[0]?.replaceIf).toBeUndefined();
		await second.terminate();
		await ping2;
	}, 30_000);

	it("replaces an idle kept worker whose spawn build is unknown, but adopts a leased one", async () => {
		const idle = snapshot({
			policy: { hold: "persist", idleMs: 15 * 60_000, onIdle: "stop", restart: "no", survive: "none" },
			leases: 0,
		});
		const client = startClient({ units: [idle], unknownBuild: true });
		await client.ping(5_000);
		expect(fake.openRequests[0]?.replaceIf).toEqual({ id: "u1", generation: "g1" });
		await client.terminate();

		const leased = snapshot({
			policy: { hold: "persist", idleMs: 15 * 60_000, onIdle: "stop", restart: "no", survive: "none" },
			leases: 1,
		});
		const second = startClient({ units: [leased], unknownBuild: true });
		await second.ping(5_000);
		expect(fake.openRequests[0]?.replaceIf).toBeUndefined();
		await second.terminate();
	}, 30_000);

	it("notifies and opens a fresh unit after the worker tunnel closes before the daemon reconnects", async () => {
		const client = startClient({});
		const lost = vi.fn();
		client.onWorkerLost(lost);
		client.syncKeepLoaded(true);
		const ping = client.ping(5_000).catch(() => {});
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(1);
		expect(fake.tunnels).toHaveLength(1);

		// A daemon shutdown stops the speech worker before closing the control connection.
		fake.closeTunnels("daemon shutting down");
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(lost).not.toHaveBeenCalled();

		fake.reconnect();
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(lost).toHaveBeenCalledTimes(1);

		const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
		for (let i = 0; i < 4; i++) await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(2);
		expect(fake.openRequests[1]?.params).toMatchObject({ keepLoaded: true });
		await client.terminate();
		await Promise.all([ping, warm]);
	}, 30_000);

	it("a warm aborted while the daemon version lookup is pending never opens the worker", async () => {
		const pending = Promise.withResolvers<DaemonClient>();
		fake = fakeDaemon({});
		vi.spyOn(daemonClientModule, "daemonClient").mockReturnValue(pending.promise);
		const client = new SttClient();
		clients.push(client);
		const abort = new AbortController();
		const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true, signal: abort.signal });
		void warm.catch(() => {});
		await yieldMacrotask();
		abort.abort();
		await expect(warm).rejects.toMatchObject({ name: "AbortError" });
		pending.resolve(fake.client);
		await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(0);
		expect(fake.keepCalls).toEqual([]);
	}, 30_000);

	it("keeps the replacement connection's reconnect subscription after a device/dtype change", async () => {
		const client = startClient({});
		const lost = vi.fn();
		client.onWorkerLost(lost);
		let env: Record<string, string> = {};
		const envSpy = vi.spyOn(titleClientModule, "tinyWorkerEnv").mockImplementation(() => env);
		try {
			await client.ping(5_000);
			expect(fake.openRequests).toHaveLength(1);
			expect(fake.openRequests[0]?.key).toBe("stt:auto:auto");

			env = { PI_TINY_DEVICE: "gpu" };
			await client.ping(5_000);
			expect(fake.openRequests).toHaveLength(2);
			expect(fake.openRequests[1]?.key).toBe("stt:gpu:auto");
			expect(lost).not.toHaveBeenCalled();

			fake.reconnect();
			for (let i = 0; i < 3; i++) await yieldMacrotask();
			expect(lost).toHaveBeenCalledTimes(1);

			const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
			for (let i = 0; i < 4; i++) await yieldMacrotask();
			expect(fake.openRequests).toHaveLength(3);
			expect(fake.openRequests[2]?.params).toMatchObject({ keepLoaded: true });
			await client.terminate();
			await warm;
		} finally {
			envSpy.mockRestore();
		}
	}, 30_000);

	it("unkeeps the old unit on q8 to fp32 rollover and keep off targets the current unit", async () => {
		const client = startClient({});
		let env: Record<string, string> = { PI_TINY_DTYPE: "q8" };
		const envSpy = vi.spyOn(titleClientModule, "tinyWorkerEnv").mockImplementation(() => env);
		try {
			client.syncKeepLoaded(true);
			await client.ping(5_000);
			expect(fake.openRequests[0]?.key).toBe("stt:auto:q8");

			env = { PI_TINY_DTYPE: "fp32" };
			await client.ping(5_000);
			expect(fake.openRequests[1]?.key).toBe("stt:auto:fp32");
			for (let i = 0; i < 4; i++) await yieldMacrotask();
			expect(fake.keepCalls).toContainEqual({ keepLoaded: false, unitId: "u1", maxLeases: 1 });
			expect(fake.openRequests[1]?.params).toMatchObject({ keepLoaded: true });

			client.syncKeepLoaded(false);
			for (let i = 0; i < 4; i++) await yieldMacrotask();
			expect(fake.keepCalls.at(-1)).toEqual({ keepLoaded: false, unitId: "u2" });
			await client.terminate();
		} finally {
			envSpy.mockRestore();
		}
	}, 30_000);

	it("does not unkeep a replaced unit another client has leased", async () => {
		const client = startClient({});
		let env: Record<string, string> = { PI_TINY_DTYPE: "q8" };
		const envSpy = vi.spyOn(titleClientModule, "tinyWorkerEnv").mockImplementation(() => env);
		try {
			client.syncKeepLoaded(true);
			await client.ping(5_000);
			fake.units.get("u1")!.leases = 2;

			env = { PI_TINY_DTYPE: "fp32" };
			await client.ping(5_000);
			for (let i = 0; i < 4; i++) await yieldMacrotask();
			expect(fake.keepCalls).not.toContainEqual({ keepLoaded: false, unitId: "u1" });
			await client.terminate();
		} finally {
			envSpy.mockRestore();
		}
	}, 30_000);

	it("does not unkeep a replaced unit leased while its rollover keep(false) is pending", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ keepGate: gate.promise });
		let env: Record<string, string> = { PI_TINY_DTYPE: "q8" };
		const envSpy = vi.spyOn(titleClientModule, "tinyWorkerEnv").mockImplementation(() => env);
		try {
			client.syncKeepLoaded(true);
			await client.ping(5_000);

			env = { PI_TINY_DTYPE: "fp32" };
			const nextPing = client.ping(5_000);
			for (let i = 0; i < 5 && fake.keepCalls.length === 0; i++) await yieldMacrotask();
			expect(fake.keepCalls).toEqual([{ keepLoaded: false, unitId: "u1", maxLeases: 1 }]);

			// Another session leases the old unit while keep(false) is still in flight.
			fake.units.get("u1")!.leases = 2;
			gate.resolve();
			await nextPing;
			await yieldMacrotask();
			expect(fake.units.get("u1")?.policy.hold).toBe("persist");
			await client.terminate();
		} finally {
			envSpy.mockRestore();
		}
	}, 30_000);

	it("can unkeep a unit opened before its tunnel attach failed", async () => {
		const client = startClient({ attachError: new Error("attach failed") });
		client.syncKeepLoaded(true);
		await expect(client.ping(5_000)).rejects.toThrow("attach failed");
		await yieldMacrotask();
		expect(fake.openRequests[0]?.params).toMatchObject({ keepLoaded: true });
		expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "persist" } });

		client.syncKeepLoaded(false);
		for (let i = 0; i < 4; i++) await yieldMacrotask();
		expect(fake.keepCalls.at(-1)).toEqual({ keepLoaded: false, unitId: "u1", maxLeases: 0 });
		expect(fake.units.get("u1")?.policy.hold).toBe("leases");
	}, 30_000);

	it("applies a keepLoaded change made while attach was pending when attach then rejects", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ attachGate: gate.promise, attachError: new Error("attach failed") });
		client.syncKeepLoaded(true);
		const ping = client.ping(5_000).catch(() => {});
		for (let i = 0; i < 4 && fake.openRequests.length === 0; i++) await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(1);

		// Attach is still pending when persistence is turned off; the sync waits on the same open.
		client.syncKeepLoaded(false);
		await yieldMacrotask();
		gate.resolve();
		await ping;
		for (let i = 0; i < 4; i++) await yieldMacrotask();
		expect(fake.keepCalls.at(-1)).toEqual({ keepLoaded: false, unitId: "u1", maxLeases: 0 });
		expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "leases" } });
		await client.terminate();
	}, 30_000);

	it("unkeeps a keep-loaded unit whose pending open was superseded by a rollover", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ openGate: gate.promise });
		let env: Record<string, string> = { PI_TINY_DTYPE: "q8" };
		const envSpy = vi.spyOn(titleClientModule, "tinyWorkerEnv").mockImplementation(() => env);
		try {
			client.syncKeepLoaded(true);
			const abort = new AbortController();
			const warm = client
				.warmModel("gigaam-multilingual-v2", { keepLoaded: true, signal: abort.signal })
				.catch(() => false);
			for (let i = 0; i < 4 && fake.openRequests.length === 0; i++) await yieldMacrotask();
			expect(fake.openRequests).toHaveLength(1);

			// Cancel the warm while daemon.open() is pending, then change device/dtype so rollover supersedes the open.
			abort.abort();
			expect(await warm).toBe(false);
			env = { PI_TINY_DTYPE: "fp32" };
			const ping = client.ping(5_000);
			for (let i = 0; i < 4 && fake.openRequests.length < 2; i++) await yieldMacrotask();
			expect(fake.openRequests).toHaveLength(2);

			gate.resolve();
			await ping;
			for (let i = 0; i < 4; i++) await yieldMacrotask();
			expect(fake.keepCalls).toContainEqual({ keepLoaded: false, unitId: "u1", maxLeases: 1 });
			expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "leases" } });
			expect(fake.units.get("u2")).toMatchObject({ policy: { hold: "persist" } });
			await client.terminate();
		} finally {
			envSpy.mockRestore();
		}
	}, 30_000);

	it("unkeeps a persistent unit when a rollover supersedes its pending attach and attach rejects", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ attachGate: gate.promise, attachFailures: 1 });
		let env: Record<string, string> = { PI_TINY_DTYPE: "q8" };
		const envSpy = vi.spyOn(titleClientModule, "tinyWorkerEnv").mockImplementation(() => env);
		try {
			client.syncKeepLoaded(true);
			const abort = new AbortController();
			const warm = client
				.warmModel("gigaam-multilingual-v2", { keepLoaded: true, signal: abort.signal })
				.catch(() => false);
			for (let i = 0; i < 6 && fake.attachRequests.length === 0; i++) await yieldMacrotask();
			expect(fake.attachRequests).toEqual(["u1"]);

			abort.abort();
			expect(await warm).toBe(false);
			env = { PI_TINY_DTYPE: "fp32" };
			const ping = client.ping(5_000);
			for (let i = 0; i < 6 && fake.attachRequests.length < 2; i++) await yieldMacrotask();
			expect(fake.attachRequests).toEqual(["u1", "u2"]);

			gate.resolve();
			await ping;
			for (let i = 0; i < 4; i++) await yieldMacrotask();
			expect(fake.keepCalls).toContainEqual({ keepLoaded: false, unitId: "u1", maxLeases: 1 });
			expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "leases" } });
			await client.terminate();
		} finally {
			envSpy.mockRestore();
		}
	}, 30_000);

	it("drains a pending keep(true) alignment before rollover unkeeps the old unit", async () => {
		const replyGate = Promise.withResolvers<void>();
		const client = startClient({ keepReplyGate: replyGate.promise });
		let env: Record<string, string> = { PI_TINY_DTYPE: "q8" };
		const envSpy = vi.spyOn(titleClientModule, "tinyWorkerEnv").mockImplementation(() => env);
		try {
			client.syncKeepLoaded(false);
			await client.ping(5_000);
			expect(fake.units.get("u1")?.policy.hold).toBe("leases");

			// The daemon applied keep(true), but its reply is still in flight when rollover starts.
			client.syncKeepLoaded(true);
			for (let i = 0; i < 4 && fake.keepCalls.length === 0; i++) await yieldMacrotask();
			expect(fake.units.get("u1")?.policy.hold).toBe("persist");

			env = { PI_TINY_DTYPE: "fp32" };
			const ping = client.ping(5_000);
			await yieldMacrotask();
			expect(fake.keepCalls).not.toContainEqual({ keepLoaded: false, unitId: "u1", maxLeases: 1 });

			replyGate.resolve();
			await ping;
			for (let i = 0; i < 4; i++) await yieldMacrotask();
			expect(fake.keepCalls).toContainEqual({ keepLoaded: false, unitId: "u1", maxLeases: 1 });
			expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "leases" } });
			await client.terminate();
		} finally {
			envSpy.mockRestore();
		}
	}, 30_000);

	it("unkeeps a retained unit from a failed attach when retrying under a different key", async () => {
		const client = startClient({ attachFailures: 1 });
		let env: Record<string, string> = { PI_TINY_DTYPE: "q8" };
		const envSpy = vi.spyOn(titleClientModule, "tinyWorkerEnv").mockImplementation(() => env);
		try {
			client.syncKeepLoaded(true);
			await expect(client.ping(5_000)).rejects.toThrow("attach failed");
			await yieldMacrotask();
			expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "persist" } });

			env = { PI_TINY_DTYPE: "fp32" };
			await client.ping(5_000);
			expect(fake.keepCalls).toContainEqual({ keepLoaded: false, unitId: "u1", maxLeases: 0 });
			expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "leases" } });

			client.syncKeepLoaded(false);
			for (let i = 0; i < 4; i++) await yieldMacrotask();
			expect(fake.units.get("u2")?.policy.hold).toBe("leases");
			await client.terminate();
		} finally {
			envSpy.mockRestore();
		}
	}, 30_000);

	it("replaces an idle lease-held worker from an unknown build only when about to keep it", async () => {
		const stale = snapshot({
			id: "u1",
			generation: "g1",
			leases: 0,
			policy: { hold: "leases", idleMs: 15 * 60_000, onIdle: "stop", restart: "no", survive: "none" },
		});
		const transient = startClient({ units: [stale], unknownBuild: true });
		transient.syncKeepLoaded(false);
		await transient.ping(5_000);
		expect(fake.openRequests[0]?.replaceIf).toBeUndefined();
		await transient.terminate();

		const client = startClient({ units: [stale], unknownBuild: true });
		client.syncKeepLoaded(true);
		await client.ping(5_000);
		expect(fake.openRequests[0]?.replaceIf).toEqual({ id: "u1", generation: "g1" });
		await client.terminate();
	}, 30_000);

	it("flushes a keep-disable before ordinary terminate while open is pending, keeping persistence when still enabled", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ openGate: gate.promise });
		client.syncKeepLoaded(true);
		const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
		for (let i = 0; i < 4 && fake.openRequests.length === 0; i++) await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(1);

		client.syncKeepLoaded(false);
		const terminating = client.terminate();
		gate.resolve();
		expect(await warm).toBe(false);
		await terminating;
		for (let i = 0; i < 4; i++) await yieldMacrotask();
		expect(fake.keepCalls).toContainEqual({ keepLoaded: false, unitId: "u1", maxLeases: 1 });
		expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "leases" } });

		// With keepLoaded still enabled, an ordinary terminate() before open resolves leaves the unit persisted.
		const keepGate = Promise.withResolvers<void>();
		const keptClient = startClient({ openGate: keepGate.promise });
		keptClient.syncKeepLoaded(true);
		const keptWarm = keptClient.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
		for (let i = 0; i < 4 && fake.openRequests.length === 0; i++) await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(1);

		const keptTerminating = keptClient.terminate();
		keepGate.resolve();
		expect(await keptWarm).toBe(false);
		await keptTerminating;
		for (let i = 0; i < 4; i++) await yieldMacrotask();
		expect(fake.keepCalls).toEqual([]);
		expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "persist" } });
	}, 30_000);

	it("unkeeps a pending open invalidated by a daemon reconnect after keep was disabled, keeping it when still enabled", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ openGate: gate.promise });
		client.syncKeepLoaded(true);
		const lost = vi.fn();
		client.onWorkerLost(lost);
		const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
		for (let i = 0; i < 4 && fake.openRequests.length === 0; i++) await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(1);

		// Keep is disabled while the daemon restarts under the pending open; the open then lands on the successor.
		client.syncKeepLoaded(false);
		fake.reconnect();
		expect(await warm).toBe(false);
		expect(lost).toHaveBeenCalledTimes(1);

		gate.resolve();
		for (let i = 0; i < 6; i++) await yieldMacrotask();
		expect(fake.keepCalls).toContainEqual({ keepLoaded: false, unitId: "u1", maxLeases: 1 });
		expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "leases" } });
		await client.terminate();

		// With keep still enabled across the reconnect, the late open stays persisted for the reconnect warm.
		const keepGate = Promise.withResolvers<void>();
		const keptClient = startClient({ openGate: keepGate.promise });
		keptClient.syncKeepLoaded(true);
		const keptWarm = keptClient.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
		for (let i = 0; i < 4 && fake.openRequests.length === 0; i++) await yieldMacrotask();
		fake.reconnect();
		expect(await keptWarm).toBe(false);
		keepGate.resolve();
		for (let i = 0; i < 6; i++) await yieldMacrotask();
		expect(fake.keepCalls).toEqual([]);
		expect(fake.units.get("u1")).toMatchObject({ leases: 0, policy: { hold: "persist" } });
		await keptClient.terminate();
	}, 30_000);

	it("does not send a queued warm request aborted while its open is pending", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ openGate: gate.promise });
		const abort = new AbortController();
		const warm = client
			.warmModel("gigaam-multilingual-v2", { keepLoaded: true, signal: abort.signal })
			.catch(() => false);
		for (let i = 0; i < 4 && fake.openRequests.length === 0; i++) await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(1);
		abort.abort();
		gate.resolve();
		for (let i = 0; i < 4; i++) await yieldMacrotask();
		expect(fake.tunnels[0]?.headers ?? []).toHaveLength(0);
		expect(await warm).toBe(false);
	}, 30_000);

	it("serializes sends behind a pending keep-policy alignment so stream frames stay in order", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ keepGate: gate.promise });
		client.syncKeepLoaded(false);
		const ping = client.ping(5_000).catch(() => {});
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(fake.openRequests).toHaveLength(1);

		const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
		for (let i = 0; i < 5 && !fake.keepCalls.some(call => call.keepLoaded); i++) await yieldMacrotask();
		expect(fake.keepCalls.at(-1)).toEqual({ keepLoaded: true, unitId: "u1" });
		const sentBefore = fake.tunnels[0]?.headers.length ?? 0;

		const stream = client.startStream("gigaam-multilingual-v2");
		stream.pushAudio(Float32Array.of(1));
		const stopped = stream.stop().catch(() => "");
		for (let i = 0; i < 3; i++) await yieldMacrotask();
		expect(fake.tunnels[0]?.headers.length).toBe(sentBefore);

		gate.resolve();
		for (let i = 0; i < 6; i++) await yieldMacrotask();
		const types = (fake.tunnels[0]?.headers ?? []).slice(sentBefore).map(header => header.type);
		expect(types).toEqual(["warm", "stream_start", "stream_audio", "stream_stop"]);
		await client.terminate();
		await Promise.all([ping, warm, stopped]);
	}, 30_000);
});
