/**
 * The speech worker host over a fake daemon: a quiet warm request never holds the process alive, a lost worker
 * connection notifies and a keep change still reaches the last unit through the daemon control connection, an old
 * speech protocol is not sent keep/warm calls, and an idle kept unit from an older build is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as daemonClientModule from "../src/daemon/client";
import { daemonBuildId } from "../src/daemon/build";
import {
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

interface FakeDaemon {
	client: DaemonClient;
	openRequests: OpenRequest[];
	keepCalls: { keepLoaded: boolean; unitId: string }[];
	reconnect(): void;
}

function fakeDaemon(options: { version?: number; build?: string; units?: UnitSnapshot[] } = {}): FakeDaemon {
	const openRequests: OpenRequest[] = [];
	const keepCalls: { keepLoaded: boolean; unitId: string }[] = [];
	const reconnectSinks = new Set<() => void>();
	const welcome: DaemonWelcome = {
		v: 1,
		daemon: { pid: 1, build: daemonBuildId(), startedAt: 0 },
		caps: { [SPEECH_MODULE_KIND]: options.version ?? SPEECH_MODULE_VERSION },
	};
	const tunnelFor = (unit: UnitSnapshot): DaemonTunnel => ({
		unit,
		send: () => true,
		drained: () => Promise.resolve(),
		start: () => {},
		close: () => {},
		ref() {},
		unref() {},
	});
	const client = {
		welcome,
		request: async (operation: { op: string }) => {
			if (operation.op === "list") return { units: options.units ?? [] };
			return {};
		},
		open: async (request: OpenRequest) => {
			openRequests.push(request);
			const keepLoaded =
				request.params !== null &&
				typeof request.params === "object" &&
				"keepLoaded" in request.params &&
				request.params.keepLoaded === true;
			const unit = snapshot({
				key: request.key,
				policy: {
					hold: keepLoaded ? "persist" : "leases",
					idleMs: 15 * 60_000,
					onIdle: "stop",
					restart: "no",
					survive: "none",
				},
			});
			return { unit, lease: "lease-1", created: true };
		},
		release: async () => {},
		call: async (module: string, method: string, params: unknown, opts?: { unit?: unknown }) => {
			const unitId = String(opts?.unit ?? "");
			if (method === SPEECH_INFO_METHOD) return { build: options.build ?? daemonBuildId() };
			if (method === SPEECH_KEEP_METHOD) {
				const keepLoaded =
					params !== null && typeof params === "object" && "keepLoaded" in params ? params.keepLoaded : undefined;
				if (typeof keepLoaded === "boolean") keepCalls.push({ keepLoaded, unitId });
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

function startClient(options?: { version?: number; build?: string; units?: UnitSnapshot[] }): SttClient {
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
		expect(fake.openRequests[0]?.replace).toBe(true);
		await client.terminate();
		await ping;

		const busy = snapshot({
			policy: { hold: "persist", idleMs: 15 * 60_000, onIdle: "stop", restart: "no", survive: "none" },
			leases: 1,
		});
		const second = startClient({ units: [busy], build: "1.0.0+1" });
		const ping2 = second.ping(5_000).catch(() => {});
		for (let i = 0; i < 3; i++) await nextTurn();
		expect(fake.openRequests[0]?.replace).toBe(false);
		await second.terminate();
		await ping2;
	}, 30_000);
});
