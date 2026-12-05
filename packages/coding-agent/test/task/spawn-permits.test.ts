/**
 * Session spawn permits: the global `task.maxConcurrency` cap plus per-agent caps
 * (`task.maxConcurrencyPerAgent`, `task.agentConcurrencyOverrides`). A spawn takes its
 * agent's slot first and the global slot second, so spawns queued behind their own
 * agent's cap never hold global capacity other agent types could use.
 *
 * Queueing across agents, cancellation while queued, overrides and a live raise on
 * acquire are covered through the task tool in task-spawn.test.ts; these cases need
 * control over microtask timing or limit changes between releases.
 */
import { describe, expect, it } from "bun:test";
import { type SpawnLimits, SpawnPermits } from "@oh-my-pi/pi-coding-agent/task/spawn-permits";

interface Limits {
	global: number;
	perAgent: number;
	overrides: Record<string, number>;
}

interface Spawn {
	agent: string;
	readonly admitted: boolean;
	readonly error: unknown;
	controller: AbortController;
	settled: Promise<void>;
	release(): void;
}

function harness(initial: Partial<Limits> = {}) {
	const limits: Limits = { global: 0, perAgent: 0, overrides: {}, ...initial };
	const watchers = new Set<() => void>();
	const source: SpawnLimits = {
		global: () => limits.global,
		perAgent: agent => limits.overrides[agent] ?? limits.perAgent,
		watch: onChange => {
			watchers.add(onChange);
			return () => watchers.delete(onChange);
		},
	};
	const changed = () => {
		for (const onChange of watchers) onChange();
	};
	const permits = new SpawnPermits(source);
	const start = (agent: string): Spawn => {
		const controller = new AbortController();
		const permit = permits.for(agent);
		let admitted = false;
		let error: unknown;
		let released = false;
		const settled = permit.acquire(controller.signal).then(
			() => {
				admitted = true;
			},
			err => {
				error = err;
			},
		);
		return {
			agent,
			get admitted() {
				return admitted;
			},
			get error() {
				return error;
			},
			controller,
			settled,
			release: () => {
				if (!admitted || released) throw new Error(`${agent} released without a held permit`);
				released = true;
				permit.release();
			},
		};
	};
	return { limits, permits, start, watchers, changed };
}

/** Let every resolved waiter's continuation (agent slot → global acquire) run. */
async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

const admittedCount = (spawns: Spawn[]) => spawns.filter(spawn => spawn.admitted).length;

describe("SpawnPermits", () => {
	it("runs 2 of 5 spawns of a capped agent, queues 3, and starts the next one when one finishes", async () => {
		const { start } = harness({ global: 8, overrides: { implementer: 2 } });
		const spawns = Array.from({ length: 5 }, () => start("implementer"));
		await flush();
		expect(spawns.map(spawn => spawn.admitted)).toEqual([true, true, false, false, false]);

		spawns[0]!.release();
		await flush();
		// FIFO: the earliest queued spawn takes the freed slot, and only that one.
		expect(spawns.map(spawn => spawn.admitted)).toEqual([true, true, true, false, false]);

		spawns[1]!.release();
		spawns[2]!.release();
		await flush();
		expect(admittedCount(spawns)).toBe(5);
	});

	it("gives back the agent slot when the abort lands right as the agent slot is granted", async () => {
		const { start } = harness({ global: 8, overrides: { implementer: 1 } });
		const first = start("implementer");
		const raced = start("implementer");
		const third = start("implementer");
		const fourth = start("implementer");
		await flush();

		// release() hands `raced` the agent slot synchronously; the abort lands before its
		// continuation tries the global semaphore.
		first.release();
		raced.controller.abort(new Error("cancelled at handoff"));
		await raced.settled;
		expect(raced.admitted).toBe(false);
		expect((raced.error as Error).message).toBe("cancelled at handoff");

		await flush();
		expect(third.admitted).toBe(true);
		expect(fourth.admitted).toBe(false);
	});

	it("rejects an already-aborted spawn without taking any slot", async () => {
		const { start, permits } = harness({ global: 1, overrides: { implementer: 1 } });
		const controller = new AbortController();
		controller.abort(new Error("gone"));
		await expect(permits.for("implementer").acquire(controller.signal)).rejects.toThrow("gone");
		const live = start("implementer");
		await flush();
		expect(live.admitted).toBe(true);
	});

	it("applies a raised per-agent cap to queued spawns when another agent's run finishes", async () => {
		const { limits, start } = harness({ global: 8, overrides: { implementer: 1 } });
		const reviewer = start("reviewer");
		const implementers = Array.from({ length: 3 }, () => start("implementer"));
		await flush();
		expect(admittedCount(implementers)).toBe(1);

		limits.overrides.implementer = 0;
		reviewer.release();
		await flush();
		expect(admittedCount(implementers)).toBe(3);
	});

	it("lets running spawns drain after a lowered per-agent cap before admitting queued ones", async () => {
		const { limits, start } = harness({ global: 8, overrides: { implementer: 3 } });
		const implementers = Array.from({ length: 4 }, () => start("implementer"));
		await flush();
		expect(admittedCount(implementers)).toBe(3);

		limits.overrides.implementer = 1;
		implementers[0]!.release();
		implementers[1]!.release();
		await flush();
		// One still runs, which already meets the lowered cap of 1.
		expect(implementers[3]!.admitted).toBe(false);

		implementers[2]!.release();
		await flush();
		expect(implementers[3]!.admitted).toBe(true);
	});

	it("counts runs started while unlimited against a cap introduced later", async () => {
		const { limits, start } = harness({ global: 8 });
		const running = Array.from({ length: 3 }, () => start("implementer"));
		await flush();
		expect(admittedCount(running)).toBe(3);

		limits.perAgent = 2;
		const late = start("implementer");
		await flush();
		expect(late.admitted).toBe(false);

		running[0]!.release();
		await flush();
		// Two still run, which meets the new cap.
		expect(late.admitted).toBe(false);
		running[1]!.release();
		await flush();
		expect(late.admitted).toBe(true);
	});

	it("admits queued spawns on a limit change and watches limits only while a spawn waits", async () => {
		const { limits, start, watchers, changed } = harness({ global: 2, overrides: { implementer: 1 } });
		const first = start("implementer");
		await flush();
		expect(first.admitted).toBe(true);
		expect(watchers.size).toBe(0);

		const queued = [start("implementer"), start("implementer")];
		await flush();
		expect(watchers.size).toBe(1);
		limits.overrides.implementer = 0;
		changed();
		await flush();
		// The global cap of 2 still holds the third.
		expect(queued.map(spawn => spawn.admitted)).toEqual([true, false]);
		expect(watchers.size).toBe(1);

		queued[1]!.controller.abort(new Error("cancelled"));
		await queued[1]!.settled;
		expect(watchers.size).toBe(0);
		first.release();
		queued[0]!.release();
	});
});
