/**
 * The speech unit's keep-loaded lifecycle against an in-process unit table and the fake frame worker
 * (`test/fixtures/fake-frame-worker.ts`): a kept unit outlives its idle window with no lease, an unkept unit is
 * stopped after it, and the `keep` call switches a live unit between the two without starting another worker.
 * Time is controlled with fake timers; waiting on the worker's exit is event-driven through its tunnel closing.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import type { ModuleClient, ModuleTunnel } from "../../src/daemon/module";
import {
	encodeFrame,
	FrameDecoder,
	SPEECH_KEEP_METHOD,
	type SpeechFrame,
} from "../../src/daemon/modules/speech-frames";
import { speechModule } from "../../src/daemon/modules/speech";
import { GLOBAL_SCOPE, type UnitSnapshot } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";

const FIXTURES = path.join(import.meta.dir, "..", "fixtures");
const WORKER = path.join(FIXTURES, "fake-frame-worker.ts");
const KEY = "stt:auto:auto";
/** A short idle window for the tests that wait one out; the policy's own default is checked through `idleAt`. */
const SHORT_IDLE_MS = 80;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Client end of one speech tunnel for an in-process unit: frames in, every decoded frame recorded. */
class TestTunnel implements ModuleTunnel {
	readonly client: ModuleClient;
	readonly frames: SpeechFrame[] = [];
	readonly closed = Promise.withResolvers<void>();
	#onData: ((chunk: Uint8Array) => void) | undefined;
	#onClose: (() => void) | undefined;
	readonly #decoder = new FrameDecoder();
	readonly #wake = new Set<() => void>();

	constructor(client: ModuleClient) {
		this.client = client;
	}

	send(data: string | Uint8Array): boolean {
		this.#decoder.push(typeof data === "string" ? new TextEncoder().encode(data) : data, frame => {
			this.frames.push(frame);
			for (const wake of this.#wake) wake();
		});
		return true;
	}

	drained(): Promise<void> {
		return Promise.resolve();
	}

	start(onData: (chunk: Uint8Array) => void, onClose: () => void): void {
		this.#onData = onData;
		this.#onClose = onClose;
	}

	close(): void {
		this.#onClose?.();
		this.closed.resolve();
	}

	/** Resolve once a frame of `type` with `id` was received (already received: at once). */
	async frame(type: string, id: string): Promise<SpeechFrame> {
		for (;;) {
			const found = this.frames.find(frame => frame.header.type === type && frame.header.id === id);
			if (found) return found;
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#wake.add(resolve);
			await promise;
			this.#wake.delete(resolve);
		}
	}

	feed(header: Record<string, unknown>): void {
		this.#onData?.(encodeFrame(header));
	}

	async ping(id: string): Promise<void> {
		this.feed({ type: "ping", id });
		await this.frame("pong", id);
	}
}

function connection(): UnitConnection & { closed: boolean } {
	return { client: { connectionId: crypto.randomUUID(), pid: 0, build: "" }, closed: false, send() {} };
}

async function startTable(): Promise<{ table: UnitTable; client: UnitConnection & { closed: boolean } }> {
	const dir = await TempDir.create("daemon-speech-keep-");
	const store = DaemonStore.open(dir.join("daemon.db"));
	const table = new UnitTable({
		store,
		modules: [speechModule],
		resumed: false,
		leaseGraceMs: 60_000,
		onLivenessChange() {},
	});
	await table.start();
	cleanups.push(
		() => dir.remove(),
		() => store.close(),
		() => table.shutdown(),
	);
	return { table, client: connection() };
}

function params(keepLoaded?: boolean) {
	return {
		command: [process.execPath, WORKER],
		cwd: FIXTURES,
		env: { PATH: process.env.PATH ?? "", HOME: os.tmpdir() },
		...(keepLoaded === undefined ? {} : { keepLoaded }),
	};
}

function open(table: UnitTable, client: UnitConnection, keepLoaded?: boolean, idleMs?: number) {
	return table.open(client, {
		kind: "speech",
		scope: GLOBAL_SCOPE,
		key: KEY,
		params: params(keepLoaded),
		policy: idleMs === undefined ? undefined : { idleMs },
	});
}

function useFakeTimers(): void {
	vi.useFakeTimers();
	cleanups.push(() => {
		vi.useRealTimers();
	});
}

function unitById(table: UnitTable, id: string): UnitSnapshot {
	const unit = table.list({ op: "list", kind: "speech" }).units.find(item => item.id === id);
	if (!unit) throw new Error(`unit ${id} left the board`);
	return unit;
}

describe("daemon speech keepLoaded", () => {
	it("stops an unkept unit once the idle window after its last lease passes", async () => {
		const { table, client } = await startTable();
		const opened = await open(table, client, false, SHORT_IDLE_MS);
		expect(opened.unit.policy).toMatchObject({ hold: "leases", idleMs: SHORT_IDLE_MS, survive: "none" });
		const pid = opened.unit.pids[0]!;
		const tunnel = new TestTunnel(client.client);
		await table.attach(opened.unit.id, undefined, tunnel);
		await tunnel.ping("alive");

		useFakeTimers();
		await table.release(client, opened.lease!);
		const releasedAt = Date.now();
		expect(unitById(table, opened.unit.id).idleAt).toBe(releasedAt + SHORT_IDLE_MS);
		vi.advanceTimersByTime(SHORT_IDLE_MS - 1);
		expect(unitById(table, opened.unit.id).state).toBe("ready");
		vi.advanceTimersByTime(1);
		const stopped = (await table.wait({ op: "wait", unit: opened.unit.id, for: "exit", timeoutMs: 5_000 })).unit;

		expect(stopped).toMatchObject({ state: "exited", exitReason: "idle", pids: [] });
		expect(stopped.exitedAt! - releasedAt).toBeGreaterThanOrEqual(SHORT_IDLE_MS);
		expect(() => process.kill(pid, 0)).toThrow();
	}, 30_000);

	it("keeps a unit opened with keepLoaded ready past the idle window with no lease, and answers through a tunnel", async () => {
		const { table, client } = await startTable();
		const opened = await open(table, client, true, SHORT_IDLE_MS);
		expect(opened.unit.policy).toMatchObject({ hold: "persist", survive: "none" });
		const pid = opened.unit.pids[0]!;
		const tunnel = new TestTunnel(client.client);
		await table.attach(opened.unit.id, undefined, tunnel);

		useFakeTimers();
		await table.release(client, opened.lease!);
		vi.advanceTimersByTime(SHORT_IDLE_MS * 4);

		const unit = unitById(table, opened.unit.id);
		expect(unit).toMatchObject({ state: "ready", pids: [pid], leases: 0 });
		expect(unit.idleAt).toBeUndefined();
		await tunnel.ping("kept");
	}, 30_000);

	it("the default idle window of an unkept unit is 15 minutes, with no idle deadline on a kept one", async () => {
		const { table, client } = await startTable();
		useFakeTimers();
		const opened = await open(table, client, false);
		expect(opened.unit.policy).toMatchObject({ hold: "leases", idleMs: 15 * 60_000 });
		const releasedAt = Date.now();
		await table.release(client, opened.lease!);
		expect(unitById(table, opened.unit.id).idleAt).toBe(releasedAt + 15 * 60_000);
		await table.stop({ op: "stop", unit: opened.unit.id, timeoutMs: 2_000 });

		const kept = await open(table, client, true);
		expect(kept.created).toBe(true);
		await table.release(client, kept.lease!);
		expect(unitById(table, kept.unit.id).idleAt).toBeUndefined();
	}, 30_000);

	it("switches a live unit (same worker) between kept and lease-held with the keep call", async () => {
		const { table, client } = await startTable();
		const opened = await open(table, client, false, SHORT_IDLE_MS);
		const pid = opened.unit.pids[0]!;
		const tunnel = new TestTunnel(client.client);
		await table.attach(opened.unit.id, undefined, tunnel);

		useFakeTimers();
		await table.release(client, opened.lease!);
		await table.call(client, {
			op: "call",
			module: "speech",
			method: SPEECH_KEEP_METHOD,
			params: { keepLoaded: true },
			unit: opened.unit.id,
		});
		const kept = unitById(table, opened.unit.id);
		expect(kept.policy).toMatchObject({ hold: "persist", survive: "none" });
		expect(kept.idleAt).toBeUndefined();
		vi.advanceTimersByTime(SHORT_IDLE_MS * 4);
		expect(unitById(table, opened.unit.id)).toMatchObject({ state: "ready", pids: [pid] });
		await tunnel.ping("kept");

		await table.call(client, {
			op: "call",
			module: "speech",
			method: SPEECH_KEEP_METHOD,
			params: { keepLoaded: false },
			unit: opened.unit.id,
		});
		const unkept = unitById(table, opened.unit.id);
		expect(unkept.policy).toMatchObject({ hold: "leases", survive: "none" });
		expect(unkept.idleAt).toBe(Date.now() + SHORT_IDLE_MS);
		vi.advanceTimersByTime(SHORT_IDLE_MS);
		const stopped = (await table.wait({ op: "wait", unit: opened.unit.id, for: "exit", timeoutMs: 5_000 })).unit;

		expect(stopped.exitReason).toBe("idle");
		expect(() => process.kill(pid, 0)).toThrow();
	}, 30_000);

	it("adopts a unit instead of replacing it when the conditional replacement names another generation", async () => {
		const { table, client } = await startTable();
		const opened = await open(table, client, true, SHORT_IDLE_MS);
		const pid = opened.unit.pids[0]!;
		await table.release(client, opened.lease!);

		const second = connection();
		const result = await table.open(second, {
			kind: "speech",
			scope: GLOBAL_SCOPE,
			key: KEY,
			params: params(true),
			policy: { idleMs: SHORT_IDLE_MS },
			replaceIf: { id: opened.unit.id, generation: "stale-generation" },
		});

		expect(result.created).toBe(false);
		expect(result.unit.id).toBe(opened.unit.id);
		expect(result.unit.pids).toEqual([pid]);
		expect(unitById(table, opened.unit.id)).toMatchObject({ state: "ready", pids: [pid] });
	}, 30_000);

	it("adopts a unit another client leased after the idle inspection instead of replacing it", async () => {
		const { table, client } = await startTable();
		const opened = await open(table, client, true, SHORT_IDLE_MS);
		const pid = opened.unit.pids[0]!;
		await table.release(client, opened.lease!);
		const inspected = unitById(table, opened.unit.id);

		const other = connection();
		const leased = await table.open(other, {
			kind: "speech",
			scope: GLOBAL_SCOPE,
			key: KEY,
			params: params(true),
			policy: { idleMs: SHORT_IDLE_MS },
		});
		expect(leased.created).toBe(false);
		expect(leased.unit.id).toBe(inspected.id);

		const replacing = connection();
		const result = await table.open(replacing, {
			kind: "speech",
			scope: GLOBAL_SCOPE,
			key: KEY,
			params: params(true),
			policy: { idleMs: SHORT_IDLE_MS },
			replaceIf: { id: inspected.id, generation: inspected.generation },
		});

		expect(result.created).toBe(false);
		expect(result.unit.id).toBe(inspected.id);
		expect(result.unit.pids).toEqual([pid]);
		expect(unitById(table, inspected.id)).toMatchObject({ state: "ready", pids: [pid] });
		expect(() => process.kill(pid, 0)).not.toThrow();
	}, 30_000);

	it("replaces an idle lease-held unit when the generation matches and adopts it once leased", async () => {
		const { table, client } = await startTable();
		const opened = await open(table, client, false, SHORT_IDLE_MS);
		const pid = opened.unit.pids[0]!;
		await table.release(client, opened.lease!);
		const inspected = unitById(table, opened.unit.id);
		expect(inspected).toMatchObject({ leases: 0, policy: { hold: "leases" } });

		const replacing = connection();
		const result = await table.open(replacing, {
			kind: "speech",
			scope: GLOBAL_SCOPE,
			key: KEY,
			params: params(true),
			policy: { idleMs: SHORT_IDLE_MS },
			replaceIf: { id: inspected.id, generation: inspected.generation },
		});

		expect(result.created).toBe(true);
		expect(result.unit.id).not.toBe(inspected.id);
		expect(result.unit.policy.hold).toBe("persist");
		expect(() => process.kill(pid, 0)).toThrow();
		const replacementPid = result.unit.pids[0]!;
		await table.release(replacing, result.lease!);

		// Once another client holds a lease on an idle lease-held unit, the same condition adopts it.
		const other = connection();
		const leased = await table.open(other, {
			kind: "speech",
			scope: GLOBAL_SCOPE,
			key: KEY,
			params: params(false),
		});
		const busyInspected = unitById(table, leased.unit.id);
		const late = await table.open(connection(), {
			kind: "speech",
			scope: GLOBAL_SCOPE,
			key: KEY,
			params: params(true),
			replaceIf: { id: busyInspected.id, generation: busyInspected.generation },
		});
		expect(late.created).toBe(false);
		expect(late.unit.id).toBe(busyInspected.id);
		expect(() => process.kill(replacementPid, 0)).not.toThrow();
	}, 30_000);

	it("blocks conditional keep(false) when another client holds more leases than maxLeases", async () => {
		const { table, client } = await startTable();
		const opened = await open(table, client, true, SHORT_IDLE_MS);
		await table.release(client, opened.lease!);
		const other = connection();
		const leased = await table.open(other, {
			kind: "speech",
			scope: GLOBAL_SCOPE,
			key: KEY,
			params: params(true),
		});
		expect(unitById(table, opened.unit.id).leases).toBe(1);

		// A rollover client that already released its own lease sends maxLeases: 0: the live lease blocks it.
		const blocked = await table.call(client, {
			op: "call",
			module: "speech",
			method: SPEECH_KEEP_METHOD,
			params: { keepLoaded: false, maxLeases: 0 },
			unit: opened.unit.id,
		});
		expect(blocked.result).toEqual({ applied: false });
		expect(unitById(table, opened.unit.id)).toMatchObject({ leases: 1, policy: { hold: "persist" } });
		expect(unitById(table, opened.unit.id).idleAt).toBeUndefined();

		// The same client releasing its last lease (leases: 1, its own) is allowed to unkeep.
		const applied = await table.call(client, {
			op: "call",
			module: "speech",
			method: SPEECH_KEEP_METHOD,
			params: { keepLoaded: false, maxLeases: 1 },
			unit: opened.unit.id,
		});
		expect(applied.result).toEqual({ applied: true });
		expect(unitById(table, opened.unit.id)).toMatchObject({ leases: 1, policy: { hold: "leases" } });
		useFakeTimers();
		await table.release(other, leased.lease!);
		expect(unitById(table, opened.unit.id).idleAt).toBe(Date.now() + SHORT_IDLE_MS);
	}, 30_000);

	it("refuses a keep call with a non-boolean choice and leaves the unit as it was", async () => {
		const { table, client } = await startTable();
		const opened = await open(table, client, true, SHORT_IDLE_MS);
		await expect(
			table.call(client, {
				op: "call",
				module: "speech",
				method: SPEECH_KEEP_METHOD,
				params: { keepLoaded: "yes" },
				unit: opened.unit.id,
			}),
		).rejects.toThrow("keep requires { keepLoaded: boolean }");
		expect(unitById(table, opened.unit.id).policy.hold).toBe("persist");
		await expect(
			table.call(client, {
				op: "call",
				module: "speech",
				method: SPEECH_KEEP_METHOD,
				params: { keepLoaded: false, maxLeases: -1 },
				unit: opened.unit.id,
			}),
		).rejects.toThrow("maxLeases to be a non-negative integer");
		expect(unitById(table, opened.unit.id).policy.hold).toBe("persist");
	}, 30_000);
});
