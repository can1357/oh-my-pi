/**
 * The speech worker host over a fake daemon: a quiet warm request never holds the process alive, a lost worker
 * connection notifies and a keep change still reaches the last unit through the daemon control connection, an old
 * speech protocol is not sent keep/warm calls, and an idle kept unit from an older build is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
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

function nextTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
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
	keepCalls: { keepLoaded: boolean; unitId: string }[];
	units: Map<string, UnitSnapshot>;
	tunnels: FakeTunnel[];
	closeTunnels(reason?: string): void;
	reconnect(): void;
}

function fakeDaemon(
	options: {
		version?: number;
		build?: string;
		units?: UnitSnapshot[];
		keepGate?: Promise<void>;
		openGate?: Promise<void>;
		unknownBuild?: boolean;
	} = {},
): FakeDaemon {
	const openRequests: OpenRequest[] = [];
	const keepCalls: { keepLoaded: boolean; unitId: string }[] = [];
	const reconnectSinks = new Set<() => void>();
	const units = new Map<string, UnitSnapshot>();
	const tunnels: FakeTunnel[] = [];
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
				return { unit };
			}
			return {};
		},
		open: async (request: OpenRequest) => {
			openRequests.push(request);
			await options.openGate;
			const keepLoaded =
				request.params !== null &&
				typeof request.params === "object" &&
				"keepLoaded" in request.params &&
				request.params.keepLoaded === true;
			const unit = snapshot({
				id: `u${openRequests.length}`,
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
			return { unit, lease: "lease-1", created: true };
		},
		release: async () => {},
		call: async (module: string, method: string, params: unknown, opts?: { unit?: unknown }) => {
			const unitId = String(opts?.unit ?? "");
			if (method === SPEECH_INFO_METHOD) {
				return { build: options.unknownBuild ? undefined : (options.build ?? daemonBuildId()) };
			}
			if (method === SPEECH_KEEP_METHOD) {
				const keepLoaded =
					params !== null && typeof params === "object" && "keepLoaded" in params ? params.keepLoaded : undefined;
				if (typeof keepLoaded === "boolean") keepCalls.push({ keepLoaded, unitId });
				await options.keepGate;
				return null;
			}
			throw new Error(`unexpected speech method ${module}/${method}`);
		},
		attach: async (unitId: string) => tunnelFor(snapshot({ id: unitId })),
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
	openGate?: Promise<void>;
	unknownBuild?: boolean;
}): SttClient {
	if (options) fake = fakeDaemon(options);
	vi.spyOn(daemonClientModule, "daemonClient").mockResolvedValue(fake.client);
	const client = new SttClient();
	clients.push(client);
	return client;
}

describe("speech worker host", () => {
	it("a quiet warm request does not hold the process alive, an interactive request does", async () => {
		const client = startClient({});
		const intervals = vi.spyOn(globalThis, "setInterval");
		const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(fake.openRequests).toHaveLength(1);
		expect(intervals).not.toHaveBeenCalled();

		const transcribe = client.transcribe("gigaam-multilingual-v2", Float32Array.of(1)).catch(() => "");
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(intervals).toHaveBeenCalledTimes(1);
		await client.terminate();
		await Promise.all([warm, transcribe]);
	}, 30_000);

	it("notifies when the daemon connection comes back and sends a keep change through the daemon control connection while no tunnel is open", async () => {
		const client = startClient({});
		const lost = vi.fn();
		client.onWorkerLost(lost);
		client.syncKeepLoaded(true);
		const ping = client.ping(5_000).catch(() => {});
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(fake.openRequests[0]?.params).toMatchObject({ keepLoaded: true });
		expect(lost).not.toHaveBeenCalled();

		fake.reconnect();
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(lost).toHaveBeenCalledTimes(1);

		client.syncKeepLoaded(false);
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(fake.keepCalls.at(-1)).toEqual({ keepLoaded: false, unitId: "u1" });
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
		for (let i = 0; i < 3; i++) await nextTurn();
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
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(fake.openRequests[0]?.replaceIf).toEqual({ id: "u1", generation: "g1" });
		await client.terminate();
		await ping;

		const busy = snapshot({
			policy: { hold: "persist", idleMs: 15 * 60_000, onIdle: "stop", restart: "no", survive: "none" },
			leases: 1,
		});
		const second = startClient({ units: [busy], build: "1.0.0+1" });
		const ping2 = second.ping(5_000).catch(() => {});
		for (let i = 0; i < 3; i++) await nextTurn();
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
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(fake.openRequests).toHaveLength(1);
		expect(fake.tunnels).toHaveLength(1);

		// A daemon shutdown stops the speech worker before closing the control connection.
		fake.closeTunnels("daemon shutting down");
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(lost).not.toHaveBeenCalled();

		fake.reconnect();
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(lost).toHaveBeenCalledTimes(1);

		const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
		for (let i = 0; i < 4; i++) await nextTurn();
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
		await nextTurn();
		abort.abort();
		await expect(warm).rejects.toMatchObject({ name: "AbortError" });
		pending.resolve(fake.client);
		await nextTurn();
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
			for (let i = 0; i < 3; i++) await nextTurn();
			expect(lost).toHaveBeenCalledTimes(1);

			const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
			for (let i = 0; i < 4; i++) await nextTurn();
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
			for (let i = 0; i < 4; i++) await nextTurn();
			expect(fake.keepCalls).toContainEqual({ keepLoaded: false, unitId: "u1" });
			expect(fake.openRequests[1]?.params).toMatchObject({ keepLoaded: true });

			client.syncKeepLoaded(false);
			for (let i = 0; i < 4; i++) await nextTurn();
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
			for (let i = 0; i < 4; i++) await nextTurn();
			expect(fake.keepCalls).not.toContainEqual({ keepLoaded: false, unitId: "u1" });
			await client.terminate();
		} finally {
			envSpy.mockRestore();
		}
	}, 30_000);

	it("does not send a queued warm request aborted while its open is pending", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ openGate: gate.promise });
		const abort = new AbortController();
		const warm = client
			.warmModel("gigaam-multilingual-v2", { keepLoaded: true, signal: abort.signal })
			.catch(() => false);
		for (let i = 0; i < 4 && fake.openRequests.length === 0; i++) await nextTurn();
		expect(fake.openRequests).toHaveLength(1);
		abort.abort();
		gate.resolve();
		for (let i = 0; i < 4; i++) await nextTurn();
		expect(fake.tunnels[0]?.headers ?? []).toHaveLength(0);
		expect(await warm).toBe(false);
	}, 30_000);

	it("serializes sends behind a pending keep-policy alignment so stream frames stay in order", async () => {
		const gate = Promise.withResolvers<void>();
		const client = startClient({ keepGate: gate.promise });
		client.syncKeepLoaded(false);
		const ping = client.ping(5_000).catch(() => {});
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(fake.openRequests).toHaveLength(1);

		const warm = client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
		for (let i = 0; i < 5 && !fake.keepCalls.some(call => call.keepLoaded); i++) await nextTurn();
		expect(fake.keepCalls.at(-1)).toEqual({ keepLoaded: true, unitId: "u1" });
		const sentBefore = fake.tunnels[0]?.headers.length ?? 0;

		const stream = client.startStream("gigaam-multilingual-v2");
		stream.pushAudio(Float32Array.of(1));
		const stopped = stream.stop().catch(() => "");
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(fake.tunnels[0]?.headers.length).toBe(sentBefore);

		gate.resolve();
		for (let i = 0; i < 6; i++) await nextTurn();
		const types = (fake.tunnels[0]?.headers ?? []).slice(sentBefore).map(header => header.type);
		expect(types).toEqual(["warm", "stream_start", "stream_audio", "stream_stop"]);
		await client.terminate();
		await Promise.all([ping, warm, stopped]);
	}, 30_000);
});
