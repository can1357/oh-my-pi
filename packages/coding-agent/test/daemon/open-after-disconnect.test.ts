/**
 * A lease taken by a connection that closed while its `open` was still waiting for the unit to be created
 * is dropped as a lost connection's, instead of pinning the unit forever.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DaemonModule, ModuleUnit } from "../../src/daemon/module";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";

const KIND = "gated";
const LEASE_GRACE_MS = 60_000;
const OPEN = { kind: KIND, scope: GLOBAL_SCOPE, key: "k" };

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A unit table whose one module's `open` waits for `finishOpen()`; `released` lists the clients its unit released. */
async function startTable() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-open-lease-"));
	const store = DaemonStore.open(path.join(dir, "daemon.db"));
	const gate = Promise.withResolvers<void>();
	const released: string[] = [];
	const module: DaemonModule = {
		kind: KIND,
		version: 1,
		// No idle delay of its own, so an idle timer that waits longer shows the reconnect grace.
		policy: () => ({ hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" }),
		async open(): Promise<ModuleUnit> {
			await gate.promise;
			const exited = Promise.withResolvers<{ reason?: string }>();
			return {
				label: "gated",
				pids: () => [],
				ready: Promise.resolve(),
				busy: () => false,
				attach() {},
				released: client => void released.push(client.connectionId),
				async stop(reason: string) {
					exited.resolve({ reason });
				},
				exited: exited.promise,
			};
		},
	};
	const table = new UnitTable({
		store,
		modules: [module],
		resumed: false,
		leaseGraceMs: LEASE_GRACE_MS,
		onLivenessChange() {},
	});
	await table.start();
	cleanups.push(
		() => fs.rmSync(dir, { recursive: true, force: true }),
		() => store.close(),
		() => table.shutdown(),
	);
	const unit = () => table.list({ op: "list", kind: KIND }).units[0];
	/** Close `client`'s connection; returns when, for the idle-timer bound. */
	const disconnect = (client: UnitConnection & { closed: boolean }) => {
		client.closed = true;
		table.disconnected(client);
		return Date.now();
	};
	return { table, finishOpen: () => gate.resolve(), released, unit, disconnect };
}

function connection(): UnitConnection & { closed: boolean } {
	return { client: { connectionId: crypto.randomUUID(), pid: 0, build: "" }, closed: false, send() {} };
}

describe("daemon open after its connection closed", () => {
	it("drops the lease of a connection that closed while its open created the unit", async () => {
		const { table, finishOpen, released, unit, disconnect } = await startTable();
		const client = connection();

		const opening = table.open(client, OPEN);
		const closedAt = disconnect(client);
		finishOpen();
		await opening;

		expect(unit().leases).toBe(0);
		// The idle timer is armed again, after the reconnect grace: the unit is no longer pinned.
		expect(unit().idleAt).toBeGreaterThanOrEqual(closedAt + LEASE_GRACE_MS);
		expect(released).toEqual([client.client.connectionId]);
	});

	it("drops the lease of a connection that closed while its open waited for another client's creation", async () => {
		const { table, finishOpen, released, unit, disconnect } = await startTable();
		const [creator, waiter] = [connection(), connection()];

		const creating = table.open(creator, OPEN);
		const waiting = table.open(waiter, OPEN);
		const closedAt = disconnect(waiter);
		finishOpen();
		const created = await creating;
		await waiting;

		expect(unit().leases).toBe(1);
		expect(released).toEqual([waiter.client.connectionId]);
		table.release(creator, created.lease!);
		expect(unit().leases).toBe(0);
		expect(unit().idleAt).toBeGreaterThanOrEqual(closedAt + LEASE_GRACE_MS);
	});
});
