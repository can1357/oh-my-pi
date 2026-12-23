/**
 * A machine-shared embed unit whose worker never answers `init` (a hung native load, a stalled
 * install, or a daemon connection that never opens) must not hold the caller forever: the first
 * turn's memory recall and the shutdown consolidation both await this load. The caller gets a
 * failure text at the deadline and falls back to keyword-only memory.
 */
import { afterEach, expect, it, spyOn } from "bun:test";
import * as daemonClientModule from "../src/daemon/client";
import type { DaemonClient, DaemonTunnel, UnitSnapshot } from "../src/daemon/protocol";
import { MnemopiEmbedClient } from "../src/mnemopi/embed-client";

const stalls: Array<{ mockRestore(): void }> = [];

afterEach(() => {
	for (const stall of stalls.splice(0)) stall.mockRestore();
});

it("fails a model load whose worker never reports ready instead of waiting forever", async () => {
	// The daemon never completes the unit open, so the init request never gets a reply.
	stalls.push(spyOn(daemonClientModule, "daemonClient").mockReturnValue(new Promise(() => {})));

	const error = await new MnemopiEmbedClient().load("fast-bge-base-en-v1.5", undefined, 50);

	expect(error).toBe("mnemopi embed worker did not finish init within 50ms");
});

/**
 * A fake daemon client/tunnel serving this process's `InferConnection`:
 * `init` is answered with `ready`, the first `embed` is never answered, and
 * every later `embed` answers `[[1, 2, 3]]` after `secondEmbedDelayMs`.
 */
function fakeEmbedDaemon(secondEmbedDelayMs = 0): { client: DaemonClient; attachCalls: () => number } {
	const encoder = new TextEncoder();
	const unit = { id: "fake-embed-unit" } as UnitSnapshot;
	let attachCalls = 0;
	let embedCount = 0;
	let started = false;
	let onData: ((chunk: Uint8Array) => void) | undefined;
	const reply = (message: Record<string, unknown>, delayMs = 0): void => {
		const line = encoder.encode(`${JSON.stringify(message)}\n`);
		if (delayMs > 0) setTimeout(() => onData?.(line), delayMs);
		else queueMicrotask(() => onData?.(line));
	};
	const tunnel: DaemonTunnel = {
		unit,
		send(data) {
			if (typeof data !== "string") return true;
			const request = JSON.parse(data.trim()) as { type: string; id: string };
			if (request.type === "init") reply({ type: "ready", id: request.id });
			else if (request.type === "embed") {
				embedCount++;
				if (embedCount > 1) reply({ type: "vectors", id: request.id, vectors: [[1, 2, 3]] }, secondEmbedDelayMs);
			}
			return true;
		},
		drained: () => Promise.resolve(),
		start(onChunk) {
			if (started) throw new Error("Daemon tunnel already started");
			started = true;
			onData = onChunk;
		},
		close() {},
		ref() {},
		unref() {},
	};
	const client = {
		open: async () => ({ unit, lease: "lease-1", created: true }),
		attach: async () => {
			attachCalls++;
			return tunnel;
		},
		release: async () => {},
		onReconnect: () => () => {},
	} as unknown as DaemonClient;
	return { client, attachCalls: () => attachCalls };
}

it("rejects a steady-state embed that times out, then embeds on the same tunnel", async () => {
	const fake = fakeEmbedDaemon();
	stalls.push(spyOn(daemonClientModule, "daemonClient").mockResolvedValue(fake.client));
	const client = new MnemopiEmbedClient();
	try {
		expect(await client.load("fast-bge-base-en-v1.5", undefined, 5_000)).toBeUndefined();
		await expect(client.embed("fast-bge-base-en-v1.5", undefined, ["a"], undefined, 50)).rejects.toThrow(
			"mnemopi embed worker did not finish embed within 50ms",
		);
		// Same client and tunnel: the timed-out request alone expired.
		await expect(client.embed("fast-bge-base-en-v1.5", undefined, ["b"], undefined, 5_000)).resolves.toEqual([
			[1, 2, 3],
		]);
		expect(fake.attachCalls()).toBe(1);
	} finally {
		await client.terminate();
	}
});

it("does not fail a pending sibling embed when another embed on the same tunnel expires", async () => {
	// The sibling answers after the first embed's deadline, so it is still in
	// flight when the first expires: the exact case a tunnel-wide drop breaks.
	const fake = fakeEmbedDaemon(120);
	stalls.push(spyOn(daemonClientModule, "daemonClient").mockResolvedValue(fake.client));
	const client = new MnemopiEmbedClient();
	try {
		expect(await client.load("fast-bge-base-en-v1.5", undefined, 5_000)).toBeUndefined();
		const timedOut = client.embed("fast-bge-base-en-v1.5", undefined, ["a"], undefined, 50);
		const sibling = client.embed("fast-bge-base-en-v1.5", undefined, ["b"], undefined, 5_000);
		await expect(timedOut).rejects.toThrow("mnemopi embed worker did not finish embed within 50ms");
		await expect(sibling).resolves.toEqual([[1, 2, 3]]);
		expect(fake.attachCalls()).toBe(1);
	} finally {
		await client.terminate();
	}
});

it("retries a timed-out model load on a fresh daemon connection instead of the wedged one", async () => {
	const daemonClient = spyOn(daemonClientModule, "daemonClient").mockReturnValue(new Promise(() => {}));
	stalls.push(daemonClient);
	const client = new MnemopiEmbedClient();
	try {
		expect(await client.load("fast-bge-base-en-v1.5", undefined, 50)).toBe(
			"mnemopi embed worker did not finish init within 50ms",
		);
		expect(daemonClient).toHaveBeenCalledTimes(1);

		// The retry must not queue behind the wedged init: it opens its own unit connection.
		expect(await client.load("fast-bge-base-en-v1.5", undefined, 50)).toBe(
			"mnemopi embed worker did not finish init within 50ms",
		);
		expect(daemonClient).toHaveBeenCalledTimes(2);
	} finally {
		await client.terminate();
	}
});
