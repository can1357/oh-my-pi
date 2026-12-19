/**
 * Owned-service lease retake after a daemon reconnect.
 *
 * Reconnect adopts whatever live unit now holds the name and is granted a lease.
 * When that unit is not the one this session leased — another session replaced it,
 * or it no longer lives on leases — the retake must give the lease back. A replaced
 * service must also leave this session's owned set. A reply that arrives after the
 * service has already finished must not put the older running snapshot back, or the
 * next wait blocks on a service that is already done.
 */
import { afterEach, describe, expect, it, vi, type Mock } from "bun:test";
import { Settings } from "../../src/config/settings";
import * as daemonClient from "../../src/daemon/client";
import type {
	DaemonClient,
	DaemonCompletionEvent,
	DaemonOp,
	DaemonResult,
	DaemonResults,
	OpenRequest,
	OpenResult,
	UnitSnapshot,
} from "../../src/daemon/protocol";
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
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated({ "launch.enabled": true }),
	};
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

type RetakeOpen = (request: OpenRequest) => Promise<OpenResult>;

interface Harness {
	session: ToolSession;
	reconnect: () => void;
	complete: (event: DaemonCompletionEvent) => void;
	open: Mock<RetakeOpen>;
	released: string[];
	/** Unit `describe` returns; the race test points this at a service started while a retake is in flight. */
	described: { current: UnitSnapshot | undefined };
}

/**
 * Daemon stub whose `request` returns the protocol result for each op it serves.
 * The generic cast only bridges `DaemonResult<O["op"]>`; `satisfies` checks the payload.
 */
class RetakeDaemon implements DaemonClient {
	readonly welcome = { v: 1, daemon: { pid: 1, build: "test", startedAt: 0 }, caps: {} };
	readonly released: string[] = [];
	readonly described: { current: UnitSnapshot | undefined } = { current: undefined };
	readonly opened: Mock<RetakeOpen>;
	#adopted: UnitSnapshot;
	#complete: ((event: DaemonCompletionEvent) => Promise<void> | void) | undefined;
	#reconnect: (() => void) | undefined;

	constructor(adopted: UnitSnapshot, retake: () => Promise<OpenResult>) {
		this.#adopted = adopted;
		this.opened = vi.fn((_request: OpenRequest) => retake());
	}

	async request<O extends DaemonOp>(operation: O): Promise<DaemonResult<O["op"]>> {
		const command: DaemonOp = operation;
		switch (command.op) {
			case "open":
				return {
					unit: this.#adopted,
					lease: "lease-1",
					created: true,
				} satisfies DaemonResults["open"] as DaemonResult<O["op"]>;
			case "describe": {
				const unit = this.described.current;
				if (!unit) throw new Error("no unit to describe");
				return { unit } satisfies DaemonResults["describe"] as DaemonResult<O["op"]>;
			}
			case "release":
				this.released.push(command.lease);
				return {} satisfies DaemonResults["release"] as DaemonResult<O["op"]>;
			default:
				throw new Error(`Unexpected daemon op ${command.op}`);
		}
	}

	open(request: OpenRequest): Promise<OpenResult> {
		return this.opened(request);
	}

	async release(lease: string): Promise<void> {
		await this.request({ op: "release", lease });
	}

	call<T>(): Promise<T> {
		throw new Error("not served");
	}

	attach(): never {
		throw new Error("not served");
	}

	onCompletion(_owner: string, sink: (event: DaemonCompletionEvent) => Promise<void> | void): () => void {
		this.#complete = sink;
		return () => {
			this.#complete = undefined;
		};
	}

	onNotify(): () => void {
		return () => {};
	}

	onUnit(): () => void {
		return () => {};
	}

	onReconnect(sink: () => void): () => void {
		this.#reconnect = sink;
		return () => {
			this.#reconnect = undefined;
		};
	}

	close(): void {}

	fireReconnect(): void {
		if (!this.#reconnect) throw new Error("reconnect sink was not registered");
		this.#reconnect();
	}

	fireCompletion(event: DaemonCompletionEvent): void {
		if (!this.#complete) throw new Error("completion sink was not registered");
		void this.#complete(event);
	}
}

function harness(adopted: UnitSnapshot, retake: () => Promise<OpenResult>): Harness {
	const daemon = new RetakeDaemon(adopted, retake);
	vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(daemon);
	return {
		session: toolSession(),
		reconnect: () => daemon.fireReconnect(),
		complete: event => daemon.fireCompletion(event),
		open: daemon.opened,
		released: daemon.released,
		described: daemon.described,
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

	it("does not put a finished service back in the owned set when the retake reply arrives late", async () => {
		const adopted = serviceUnit();
		const gate = Promise.withResolvers<OpenResult>();
		const { session, reconnect, complete, open, released } = harness(adopted, () => gate.promise);
		await adoptService(session, NAME, PID);
		let finished = false;
		const waiting = waitForOwnedServiceCompletion(session).then(() => {
			finished = true;
		});

		reconnect();
		expect(open).toHaveBeenCalledTimes(1);
		// The reply promise resolves before the completion sink runs, and the reply
		// callback is still queued. Do not await between these two lines: an await
		// would run the callback first and hide the race.
		gate.resolve({ unit: adopted, lease: "lease-2", created: false });
		complete({
			ev: "completed",
			completionId: "completion-1",
			owner: "Main",
			unit: { ...adopted, state: "exited", exitedAt: adopted.startedAt + 1, exitCode: 0 },
		});
		expect(hasLiveOwnedService(session)).toBe(false);

		await settleRetake(open);

		expect(open.mock.calls[0]?.[0]).toMatchObject({ key: NAME, owner: "Main" });
		expect(released).toEqual(["lease-2"]);
		expect(hasLiveOwnedService(session)).toBe(false);
		expect(liveOwnedServiceNames(session)).toEqual([]);
		expect(finished).toBe(true);
		await waiting;
		// The next wait must not block on the snapshot the late reply carried.
		await waitForOwnedServiceCompletion(session);
		reconnect();
		expect(open).toHaveBeenCalledTimes(1);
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
