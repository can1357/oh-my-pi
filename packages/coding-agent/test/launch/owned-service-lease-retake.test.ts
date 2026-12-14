/**
 * Owned-service lease retake after a daemon reconnect.
 *
 * Reconnect adopts whatever live unit now holds the name and is granted a lease.
 * When that unit is not the one this session leased — another session replaced it,
 * it no longer has this session's owner, or it no longer lives on leases — the
 * retake must give the lease back. A replaced service must also leave this
 * session's owned set, or wait/print keep treating it as still owned and every
 * later reconnect takes another lease.
 */
import { afterEach, describe, expect, it, vi, type Mock } from "bun:test";
import { Settings } from "../../src/config/settings";
import * as daemonClient from "../../src/daemon/client";
import type { DaemonClient, DaemonOp } from "../../src/daemon/protocol";
import type { UnitSnapshot } from "../../src/daemon/daemon-types";
import {
	adoptService,
	describeService,
	hasLiveOwnedService,
	liveOwnedServiceNames,
	waitForOwnedServiceCompletion,
} from "../../src/launch/services";
import type { ToolSession } from "../../src/tools";
import { cfgLaunchOwnerNotifications } from "../../src/tools/settings";

const NAME = "api";
const PID = 4321;

function toolSession(): ToolSession {
	return {
		cwd: process.cwd(),
		hasUI: false,
		getAgentId: () => "Main",
		getSessionId: () => "Main",
		settings: Settings.isolated({ "launch.enabled": true }),
	} as unknown as ToolSession;
}

/** A live owned `proc` unit. `owner` must be this session or `track` will not record it. */
function serviceUnit(fields: Partial<UnitSnapshot> = {}): UnitSnapshot {
	const now = Date.now();
	return {
		id: "owned-id",
		kind: "proc",
		scope: { kind: "project", dir: process.cwd() },
		key: NAME,
		label: NAME,
		generation: "gen-1",
		state: "running",
		pids: [PID],
		createdAt: now,
		startedAt: now,
		restartCount: 0,
		outputBytes: 0,
		owner: "Main",
		leases: 1,
		policy: { hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		supervised: true,
		...fields,
	};
}

interface OpenResult {
	unit: UnitSnapshot;
	lease?: string;
	created: boolean;
}

type RetakeOpen = (request: { key: string; owner?: string }) => Promise<OpenResult>;

interface Harness {
	session: ToolSession;
	reconnect: () => void;
	open: Mock<RetakeOpen>;
	released: string[];
	/** Unit `describe` returns; the race test points this at a service started while a retake is in flight. */
	described: { current: UnitSnapshot | undefined };
}

function harness(adopted: UnitSnapshot, retake: () => Promise<OpenResult>): Harness {
	const released: string[] = [];
	const described: { current: UnitSnapshot | undefined } = { current: undefined };
	let reconnect: (() => void) | undefined;
	const open = vi.fn(async (_request: { key: string; owner?: string }) => retake());
	const client = {
		onCompletion: () => () => {},
		onNotify: () => () => {},
		onReconnect: (sink: () => void) => {
			reconnect = sink;
			return () => {};
		},
		close() {},
		open,
		request: async (operation: DaemonOp) => {
			if (operation.op === "open") return { unit: adopted, lease: "lease-1", created: true };
			if (operation.op === "describe") {
				if (!described.current) throw new Error("no unit to describe");
				return { unit: described.current };
			}
			if (operation.op === "release") {
				released.push(operation.lease);
				return {};
			}
			throw new Error(`Unexpected daemon op ${operation.op}`);
		},
	} as unknown as DaemonClient;
	vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(client);
	return {
		session: toolSession(),
		reconnect: () => {
			if (!reconnect) throw new Error("reconnect sink was not registered");
			reconnect();
		},
		open,
		released,
		described,
	};
}

async function settleRetake(open: Harness["open"]): Promise<void> {
	await open.mock.results.at(-1)?.value;
	// The waiter is resolved from the retake callback; one more turn lets that settle.
	await Promise.resolve();
}

describe("owned service lease retake", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("gives back a lease retaken on another session's replacement and stops treating the service as owned", async () => {
		const adopted = serviceUnit();
		const replacement = serviceUnit({ id: "replacement-id", owner: "Other", generation: "gen-2" });
		const { session, reconnect, open, released } = harness(adopted, async () => ({
			unit: replacement,
			lease: "lease-2",
			created: false,
		}));
		await adoptService(session, NAME, PID);
		expect(hasLiveOwnedService(session)).toBe(true);
		let finished = false;
		const waiting = waitForOwnedServiceCompletion(session).then(() => {
			finished = true;
		});

		reconnect();
		await settleRetake(open);

		expect(open).toHaveBeenCalledTimes(1);
		expect(open.mock.calls[0]?.[0]).toMatchObject({ key: NAME, owner: "Main" });
		expect(released).toEqual(["lease-2"]);
		expect(hasLiveOwnedService(session)).toBe(false);
		expect(liveOwnedServiceNames(session)).toEqual([]);
		expect(finished).toBe(true);
		await waiting;
		// The stale entry is gone: a later reconnect does not take another lease on the replacement.
		reconnect();
		expect(open).toHaveBeenCalledTimes(1);
	});

	it("gives back a lease retaken after an owned service was switched to persistent", async () => {
		const adopted = serviceUnit();
		const persistent = serviceUnit({
			policy: { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		});
		const { session, reconnect, open, released } = harness(adopted, async () => ({
			unit: persistent,
			lease: "lease-2",
			created: false,
		}));
		await adoptService(session, NAME, PID);
		expect(hasLiveOwnedService(session)).toBe(true);

		reconnect();
		await settleRetake(open);
		reconnect();
		await settleRetake(open);

		expect(open).toHaveBeenCalledTimes(1);
		expect(open.mock.calls[0]?.[0]).toMatchObject({ key: NAME, owner: "Main" });
		expect(released).toEqual(["lease-2"]);
		// Still ours, just no longer lease-held: a later reconnect must not take another lease.
		expect(hasLiveOwnedService(session)).toBe(true);
		expect(liveOwnedServiceNames(session)).toEqual([NAME]);
	});

	it("gives back a lease retaken on a unit that no longer has this session's owner", async () => {
		const adopted = serviceUnit();
		const foreign = serviceUnit({ owner: "Other" });
		const { session, reconnect, open, released } = harness(adopted, async () => ({
			unit: foreign,
			lease: "lease-2",
			created: false,
		}));
		await adoptService(session, NAME, PID);

		reconnect();
		await settleRetake(open);

		expect(open.mock.calls[0]?.[0]).toMatchObject({ key: NAME, owner: "Main" });
		expect(released).toEqual(["lease-2"]);
	});

	it("does not drop a service this session started while a stale retake was in flight", async () => {
		const adopted = serviceUnit();
		const replacement = serviceUnit({ id: "replacement-id", owner: "Other" });
		const restarted = serviceUnit({ id: "restarted-id" });
		const gate = Promise.withResolvers<OpenResult>();
		const { session, reconnect, open, released, described } = harness(adopted, () => gate.promise);
		await adoptService(session, NAME, PID);
		reconnect();
		expect(open).toHaveBeenCalledTimes(1);

		described.current = restarted;
		await describeService(session, NAME);
		expect(liveOwnedServiceNames(session)).toEqual([NAME]);
		gate.resolve({ unit: replacement, lease: "lease-2", created: false });
		await settleRetake(open);

		expect(released).toEqual(["lease-2"]);
		expect(hasLiveOwnedService(session)).toBe(true);
		expect(liveOwnedServiceNames(session)).toEqual([NAME]);
	});

	it("gives back an ownerless lease when that service stopped living on leases", async () => {
		const adopted = serviceUnit({ owner: undefined });
		const persistent = serviceUnit({
			owner: undefined,
			policy: { hold: "persist", idleMs: 0, onIdle: "stop", restart: "no", survive: "exec" },
		});
		const { session, reconnect, open, released } = harness(adopted, async () => ({
			unit: persistent,
			lease: "lease-2",
			created: false,
		}));
		cfgLaunchOwnerNotifications.set(session.settings, false);
		await adoptService(session, NAME, PID);
		expect(hasLiveOwnedService(session)).toBe(false);

		reconnect();
		await settleRetake(open);

		expect(open.mock.calls[0]?.[0]?.owner).toBeUndefined();
		expect(released).toEqual(["lease-2"]);
	});

	it("keeps the lease when the same owned service is still lease-held", async () => {
		const adopted = serviceUnit();
		const { session, reconnect, open, released } = harness(adopted, async () => ({
			unit: adopted,
			lease: "lease-2",
			created: false,
		}));
		await adoptService(session, NAME, PID);

		reconnect();
		await settleRetake(open);
		reconnect();
		await settleRetake(open);

		expect(open).toHaveBeenCalledTimes(2);
		expect(open.mock.calls[0]?.[0]).toMatchObject({ key: NAME, owner: "Main" });
		expect(released).toEqual([]);
		expect(hasLiveOwnedService(session)).toBe(true);
	});
});
