import { describe, expect, it } from "bun:test";
import type { PythonKernelMemory } from "../../src/eval/py/kernel";
import {
	IDLE_TURNS,
	type MemoryWatchedKernel,
	PythonMemoryGuard,
	RELEASE_BYTES,
	RESET_NOTICE_BYTES,
} from "../../src/eval/py/memory-guard";

const GB = 1024 ** 3;

/** Kernel whose footprint the test sets; a release drops it to `afterRelease` and reports `caches` cleared. */
class FakeKernel implements MemoryWatchedKernel {
	uses = 0;
	footprint = 0;
	afterRelease = 0;
	caches = 1;
	/** `releaseAboveBytes` of every probe, in order. */
	readonly probes: Array<number | undefined> = [];

	async memory(options: { releaseAboveBytes?: number }): Promise<PythonKernelMemory> {
		this.probes.push(options.releaseAboveBytes);
		const before = this.footprint;
		if (options.releaseAboveBytes === undefined || before <= options.releaseAboveBytes) {
			return { footprintBytes: before };
		}
		this.footprint = this.afterRelease;
		return { footprintBytes: before, released: { caches: this.caches, footprintBytes: this.footprint } };
	}
}

async function turns(guard: PythonMemoryGuard, count: number): Promise<void> {
	for (let i = 0; i < count; i++) await guard.onTurnEnd();
}

describe("PythonMemoryGuard", () => {
	it("releases a large kernel once per idle stretch, and a use starts a new stretch", async () => {
		const kernel = new FakeKernel();
		kernel.footprint = 3 * GB;
		kernel.afterRelease = 2.5 * GB;
		const guard = new PythonMemoryGuard(() => [kernel]);

		await turns(guard, IDLE_TURNS);
		expect(kernel.probes.every(probe => probe === undefined)).toBe(true);
		await guard.onTurnEnd();
		expect(kernel.probes.at(-1)).toBe(RELEASE_BYTES);
		// Still above the threshold after the release: no second release in the same stretch.
		await turns(guard, 3);
		expect(kernel.probes.slice(-3)).toEqual([undefined, undefined, undefined]);
		const released = guard.takeNotice();
		expect(released?.content).toContain("3.0GB");
		expect(released?.content).toContain("2.5GB");

		kernel.uses++;
		kernel.footprint = 3 * GB;
		await turns(guard, IDLE_TURNS);
		expect(kernel.probes.slice(-IDLE_TURNS).every(probe => probe === undefined)).toBe(true);
		await guard.onTurnEnd();
		expect(kernel.probes.at(-1)).toBe(RELEASE_BYTES);
	});

	it("tells the agent nothing when a release cleared no caches", async () => {
		const kernel = new FakeKernel();
		kernel.footprint = 3 * GB;
		kernel.afterRelease = 1 * GB;
		kernel.caches = 0;
		const guard = new PythonMemoryGuard(() => [kernel]);
		await turns(guard, IDLE_TURNS + 1);
		expect(kernel.footprint).toBe(1 * GB);
		expect(guard.takeNotice()).toBeUndefined();
	});

	it("asks for a reset at the notice threshold while the kernel is in use, again only after doubling or re-crossing", async () => {
		const kernel = new FakeKernel();
		const guard = new PythonMemoryGuard(() => [kernel]);
		const turn = async (footprint: number): Promise<string | undefined> => {
			kernel.uses++;
			kernel.footprint = footprint;
			await guard.onTurnEnd();
			const notice = guard.takeNotice();
			return typeof notice?.content === "string" ? notice.content : undefined;
		};

		expect(await turn(RESET_NOTICE_BYTES - 1)).toBeUndefined();
		expect(await turn(5 * GB)).toContain("5.0GB");
		expect(await turn(9 * GB)).toBeUndefined();
		expect(await turn(10 * GB)).toContain("10.0GB");
		expect(await turn(3 * GB)).toBeUndefined();
		expect(await turn(4 * GB)).toContain("4.0GB");
		// Probes of a kernel in use never release.
		expect(kernel.probes.every(probe => probe === undefined)).toBe(true);
	});
});
