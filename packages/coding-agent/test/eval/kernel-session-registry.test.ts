import { describe, expect, it, vi } from "bun:test";
import { createKernelSessionRegistry, type KernelSession } from "../../src/eval/kernel-session-registry";

interface TestOptions {
	sessionId?: string;
	kernelOwnerId?: string;
	interpreter?: string;
	reset?: boolean;
	signal?: AbortSignal;
	deadlineMs?: number;
	claimKernelRestartNotice?: () => boolean;
	kernelIdleTtlMs?: number;
}

interface TestResult {
	cancelled: boolean;
	value: string;
}

class TestCancelledError extends Error {
	constructor(readonly timedOut: boolean) {
		super(timedOut ? "timed out" : "cancelled");
		this.name = "TestCancelledError";
	}
}

class FakeKernel {
	alive = true;
	shutdowns = 0;
	/** Set by claimingRegistry's slowShutdown fake; resolves the parked shutdown. */
	releaseShutdown?: () => void;

	constructor(readonly index: number) {}

	isAlive(): boolean {
		return this.alive;
	}

	async shutdown(): Promise<{ confirmed: boolean }> {
		this.alive = false;
		this.shutdowns += 1;
		return { confirmed: true };
	}
}

type ExecuteFakeKernel = (kernel: FakeKernel, code: string, options: TestOptions) => Promise<TestResult>;
type StartFakeKernel = (kernel: FakeKernel, options: TestOptions) => Promise<void>;

function createFakeRegistry(executeWithKernel: ExecuteFakeKernel, onStartKernel?: StartFakeKernel) {
	const kernels: FakeKernel[] = [];
	const registry = createKernelSessionRegistry<FakeKernel, TestOptions, TestResult, KernelSession<FakeKernel>>({
		languageLabel: "Test",
		cancelledErrorClass: TestCancelledError,
		buildSessionKey: sessionId => sessionId,
		createSession: session => session,
		startKernel: async (_cwd, options) => {
			const kernel = new FakeKernel(kernels.length);
			kernels.push(kernel);
			await onStartKernel?.(kernel, options);
			return kernel;
		},
		executeWithKernel,
	});
	const run = (code: string, options: TestOptions) => registry.executeOnSession(code, "/tmp", options);
	return { kernels, registry, run };
}

/** Kernels in `deadAtStart` start dead; starting each kernel in `gated` blocks until its gate is released. */
function gatedRegistry(executeWithKernel: ExecuteFakeKernel, deadAtStart = [0], gated = [1]) {
	const gates = new Map(
		gated.map(index => [index, { started: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }]),
	);
	const startOptions: TestOptions[] = [];
	const fake = createFakeRegistry(executeWithKernel, async (kernel, options) => {
		startOptions[kernel.index] = options;
		if (deadAtStart.includes(kernel.index)) kernel.alive = false;
		const gate = gates.get(kernel.index);
		if (!gate) return;
		gate.started.resolve();
		await gate.release.promise;
	});
	const gate = (index = gated[0]!) => gates.get(index)!;
	return {
		...fake,
		startOptions,
		started: (index?: number) => gate(index).started.promise,
		release: (index?: number) => gate(index).release.resolve(),
		async [Symbol.asyncDispose]() {
			for (const { release } of gates.values()) release.resolve();
			await fake.registry.disposeAll();
		},
	};
}

const echo: ExecuteFakeKernel = async (_kernel, code) => ({ cancelled: false, value: code });
const kernelIndex: ExecuteFakeKernel = async kernel => ({ cancelled: false, value: `${kernel.index}` });

/** Parks every shutdown of `kernel` until the returned release is called. */
function holdShutdown(kernel: FakeKernel): () => void {
	const gate = Promise.withResolvers<void>();
	kernel.shutdown = async () => {
		await gate.promise;
		return await FakeKernel.prototype.shutdown.call(kernel);
	};
	return gate.resolve;
}

async function expectCancelled(execution: Promise<unknown>, timedOut = false): Promise<void> {
	await expect(execution).rejects.toBeInstanceOf(TestCancelledError);
	await expect(execution).rejects.toMatchObject({ timedOut });
}

/** Whether `promise` settles before the event loop's next turn. */
async function settlesThisTurn(promise: Promise<unknown>): Promise<boolean> {
	const nextTurn = Promise.withResolvers<void>();
	setImmediate(nextTurn.resolve);
	return Promise.race([promise.then(() => true), nextTurn.promise.then(() => false)]);
}

describe("kernel session recovery", () => {
	it("preserves partial output without replaying side effects and recovers on the next call", async () => {
		const effects: string[] = [];
		await using fake = gatedRegistry(
			async (kernel, code) => {
				effects.push(code);
				if (kernel.index > 0) return { cancelled: false, value: "new cell completed" };
				kernel.alive = false;
				return { cancelled: true, value: "partial output before death" };
			},
			[],
			[],
		);
		expect(await fake.run("first effect", { sessionId: "recovery" })).toEqual({
			cancelled: true,
			value: "partial output before death",
		});
		expect(fake.kernels).toHaveLength(1);
		expect(await fake.run("next effect", { sessionId: "recovery" })).toEqual({
			cancelled: false,
			value: "new cell completed",
		});
		expect(effects).toEqual(["first effect", "next effect"]);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("coalesces concurrent recovery before dispatch to a dead kernel", async () => {
		const executions: string[] = [];
		await using fake = gatedRegistry(async (kernel, code) => {
			executions.push(code);
			return echo(kernel, code, {});
		});
		const first = fake.run("first", { sessionId: "concurrent" });
		await fake.started();
		const second = fake.run("second", { sessionId: "concurrent" });
		fake.release();
		expect(await Promise.all([first, second])).toEqual([
			{ cancelled: false, value: "first" },
			{ cancelled: false, value: "second" },
		]);
		expect(executions.sort()).toEqual(["first", "second"]);
		expect(fake.kernels).toHaveLength(2);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("does not replay a stale execution after a newer call replaces its dead kernel", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const effects: string[] = [];
		await using fake = gatedRegistry(
			async (kernel, code) => {
				effects.push(code);
				if (code !== "old") return { cancelled: false, value: "new result" };
				kernel.alive = false;
				started.resolve();
				await release.promise;
				return { cancelled: true, value: "old partial output" };
			},
			[],
			[],
		);
		const old = fake.run("old", { sessionId: "stale" });
		await started.promise;
		expect(await fake.run("new", { sessionId: "stale" })).toEqual({ cancelled: false, value: "new result" });
		release.resolve();
		expect(await old).toEqual({ cancelled: true, value: "old partial output" });
		expect(effects).toEqual(["old", "new"]);
	});

	it("keeps a shared replacement alive when its initiating caller aborts", async () => {
		const controller = new AbortController();
		const executions: Array<{ code: string; kernel: number }> = [];
		await using fake = gatedRegistry(async (kernel, code) => {
			executions.push({ code, kernel: kernel.index });
			return { cancelled: false, value: `recovered ${code}` };
		});
		const first = fake.run("first", {
			sessionId: "independent-recovery",
			signal: controller.signal,
			deadlineMs: Date.now() + 60_000,
		});
		await fake.started();
		const second = fake.run("second", { sessionId: "independent-recovery" });
		await Promise.resolve();
		controller.abort(new Error("cancelled by caller"));

		await expectCancelled(first);
		// The replacement is shared, so it must not inherit the initiating caller's signal or deadline.
		expect(fake.startOptions[1]?.signal).toBeUndefined();
		expect(fake.startOptions[1]?.deadlineMs).toBeUndefined();

		fake.release();
		expect(await second).toEqual({ cancelled: false, value: "recovered second" });
		expect(executions).toEqual([{ code: "second", kernel: 1 }]);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("does not dispatch a cell when the caller aborts during replacement", async () => {
		const controller = new AbortController();
		const executions: number[] = [];
		await using fake = gatedRegistry(async kernel => {
			executions.push(kernel.index);
			return { cancelled: true, value: "cancelled" };
		});
		const execution = fake.run("code", { sessionId: "abort-during-replacement", signal: controller.signal });
		await fake.started();
		controller.abort(new Error("cancelled by caller"));
		fake.release();

		await expectCancelled(execution);
		expect(executions).toEqual([]);
		expect(fake.kernels).toHaveLength(2);
	});

	it.each([
		{ name: "the caller aborted", abort: true, deadlineMs: undefined },
		{ name: "its deadline passed", abort: false, deadlineMs: Date.now() - 1 },
	])("preserves a dead-kernel cancellation without retrying when $name", async ({ abort, deadlineMs }) => {
		const controller = new AbortController();
		const executions: number[] = [];
		await using fake = gatedRegistry(
			async kernel => {
				executions.push(kernel.index);
				kernel.alive = false;
				if (abort) controller.abort(new Error("cancelled by caller"));
				return { cancelled: true, value: "partial output" };
			},
			[],
			[],
		);
		expect(await fake.run("code", { sessionId: "no-retry", signal: controller.signal, deadlineMs })).toEqual({
			cancelled: true,
			value: "partial output",
		});
		expect(executions).toEqual([0]);
		expect(fake.kernels).toHaveLength(1);
	});

	it("times out while acquiring a replacement without dispatching the cell", async () => {
		const executions: string[] = [];
		await using fake = gatedRegistry(async (kernel, code) => {
			executions.push(code);
			return echo(kernel, code, {});
		});
		const execution = fake.run("expired", { sessionId: "deadline", deadlineMs: Date.now() + 200 });
		await fake.started();
		await expectCancelled(execution, true);
		expect(executions).toEqual([]);
		fake.release();
		expect(await fake.run("next", { sessionId: "deadline" })).toEqual({ cancelled: false, value: "next" });
		expect(executions).toEqual(["next"]);
	});

	it("surfaces uncertain completion after an exception without replaying effects", async () => {
		const effects: string[] = [];
		const failure = new Error("transport closed");
		await using fake = gatedRegistry(
			async (kernel, code) => {
				effects.push(code);
				if (kernel.index > 0) return { cancelled: false, value: "recovered" };
				kernel.alive = false;
				throw failure;
			},
			[],
			[],
		);
		await expect(fake.run("first", { sessionId: "throw" })).rejects.toMatchObject({
			cause: failure,
			message: expect.stringContaining("completion is uncertain"),
		});
		expect(await fake.run("next", { sessionId: "throw" })).toEqual({ cancelled: false, value: "recovered" });
		expect(effects).toEqual(["first", "next"]);
	});

	it("keeps disposeAll pending until an in-flight replacement shuts down", async () => {
		const controller = new AbortController();
		await using fake = gatedRegistry(async () => ({ cancelled: true, value: "kernel died" }));
		const execution = fake.run("code", { sessionId: "dispose-all-replacement", signal: controller.signal });
		await fake.started();
		controller.abort(new Error("caller left"));
		await expectCancelled(execution);

		const disposal = fake.registry.disposeAll();
		expect(await settlesThisTurn(disposal)).toBe(false);
		expect(fake.kernels[1]?.shutdowns).toBe(0);

		fake.release();
		await disposal;
		expect(fake.kernels[1]?.shutdowns).toBe(1);
		expect(fake.kernels[1]?.alive).toBe(false);
	});

	it("keeps last-owner disposal pending for its replacement without awaiting another owner", async () => {
		await using fake = gatedRegistry(async () => ({ cancelled: true, value: "kernel died" }), [0, 2], [1, 3]);
		for (const [owner, replacement] of [
			["target", 1],
			["unrelated", 3],
		] as const) {
			const controller = new AbortController();
			const execution = fake.run(owner, {
				sessionId: `${owner}-session`,
				kernelOwnerId: `${owner}-owner`,
				signal: controller.signal,
			});
			await fake.started(replacement);
			controller.abort(new Error(`${owner} caller left`));
			await expectCancelled(execution);
		}

		const disposal = fake.registry.disposeByOwner("target-owner");
		expect(await settlesThisTurn(disposal)).toBe(false);
		expect(fake.kernels[1]?.shutdowns).toBe(0);
		fake.release(1);
		expect(await settlesThisTurn(disposal)).toBe(true);
		expect(fake.kernels[1]).toMatchObject({ shutdowns: 1, alive: false });
		expect(fake.kernels[3]).toMatchObject({ shutdowns: 0, alive: true });
	});
});

describe("kernel restart notice claim", () => {
	/** A cell in `failBeforeStart` throws before claiming (as a failing prelude does); one in `failAfterStart` claims, then throws. */
	function claimingRegistry(options?: {
		unconfirmedShutdown?: boolean;
		failBeforeStart?: string[];
		failAfterStart?: string[];
		/** Park each kernel's shutdown until released (simulates a slow shutdown). */
		slowShutdown?: boolean;
	}) {
		const fake = createFakeRegistry(
			async (_kernel, code, runOptions) => {
				if (options?.failBeforeStart?.includes(code)) throw new Error(`${code}: prelude failed`);
				const restarted = runOptions.claimKernelRestartNotice?.() ?? false;
				if (options?.failAfterStart?.includes(code)) throw new Error(`${code}: failed after start`);
				return { cancelled: false, value: restarted ? "notice" : "none" };
			},
			async kernel => {
				if (options?.slowShutdown) {
					const gate = Promise.withResolvers<void>();
					const real = kernel.shutdown.bind(kernel);
					kernel.shutdown = async () => {
						await gate.promise;
						return await real();
					};
					kernel.releaseShutdown = () => gate.resolve();
				}
				if (!options?.unconfirmedShutdown) return;
				kernel.shutdown = async () => {
					kernel.alive = false;
					kernel.shutdowns += 1;
					return { confirmed: false };
				};
			},
		);
		return {
			...fake,
			cell: async (code: string, extra?: Partial<TestOptions>): Promise<string> =>
				(await fake.run(code, { sessionId: "claimed", ...extra })).value,
			async [Symbol.asyncDispose]() {
				for (const kernel of fake.kernels) kernel.shutdown = FakeKernel.prototype.shutdown;
				await fake.registry.disposeAll();
			},
		};
	}

	it("gives the notice to the first cell on a replacement for a kernel that died between cells, once", async () => {
		await using fake = claimingRegistry();
		expect(await fake.cell("first")).toBe("none");
		expect(await fake.cell("second")).toBe("none");
		fake.kernels[0]!.alive = false;
		expect(await fake.cell("after death")).toBe("notice");
		expect(await fake.cell("after notice")).toBe("none");
		expect(fake.kernels).toHaveLength(2);
	});

	it("leaves the notice for the next cell when a cell fails before it starts", async () => {
		await using fake = claimingRegistry({ failBeforeStart: ["prelude"] });
		expect(await fake.cell("first")).toBe("none");
		fake.kernels[0]!.alive = false;
		await expect(fake.cell("prelude")).rejects.toThrow("prelude failed");
		expect(await fake.cell("next")).toBe("notice");
		expect(await fake.cell("after notice")).toBe("none");
	});

	it("does not hand the notice back when the cell that claimed it throws after it starts", async () => {
		await using fake = claimingRegistry({ failAfterStart: ["throws"] });
		expect(await fake.cell("first")).toBe("none");
		fake.kernels[0]!.alive = false;
		await expect(fake.cell("throws")).rejects.toThrow("failed after start");
		expect(await fake.cell("next")).toBe("none");
	});

	it.each([false, true])(
		"gives the notice when a session is recreated after disposeByOwner (unconfirmed shutdown: %p)",
		async unconfirmedShutdown => {
			await using fake = claimingRegistry({ unconfirmedShutdown });
			const owned = { kernelOwnerId: "owner" };
			expect(await fake.cell("first", owned)).toBe("none");
			await fake.registry.disposeByOwner("owner");
			expect(fake.kernels[0]?.alive).toBe(false);
			expect(await fake.cell("after disposal", owned)).toBe("notice");
			expect(await fake.cell("after notice", owned)).toBe("none");
			expect(fake.kernels).toHaveLength(2);
		},
	);

	it("expires an idle kernel proactively and reports the loss once", async () => {
		await using fake = claimingRegistry();
		const ttl = { kernelIdleTtlMs: 30 };
		expect(await fake.cell("first", ttl)).toBe("none");
		await Bun.sleep(80);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
		expect(fake.kernels[0]?.alive).toBe(false);
		expect(await fake.cell("after idle expiry", ttl)).toBe("notice");
		expect(await fake.cell("after notice", ttl)).toBe("none");
		expect(fake.kernels).toHaveLength(2);
	});

	it("with ttl 0 never expires and use resets the idle clock", async () => {
		await using fake = claimingRegistry();
		let now = 1_000_000;
		using _clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		expect(await fake.cell("no ttl", { kernelIdleTtlMs: 0 })).toBe("none");
		now += 70_000;
		// Yield to the event loop: a 0 ms expiry armed by the ttl-0 caller would fire here.
		await Bun.sleep(10);
		expect(fake.kernels[0]?.shutdowns).toBe(0);
		// A ttl far beyond any real wait: the clock is driven, so the proactive timer never races the test.
		const ttl = { kernelIdleTtlMs: 60_000 };
		expect(await fake.cell("arm", ttl)).toBe("none");
		now += 40_000;
		expect(await fake.cell("reuse", ttl)).toBe("none");
		now += 40_000;
		expect(fake.kernels[0]?.shutdowns).toBe(0);
		expect(await fake.cell("still alive", ttl)).toBe("none");
		now += 60_001;
		expect(await fake.cell("after expiry", ttl)).toBe("notice");
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("does not expire mid-cell; expires one ttl after the cell settles", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const fake = createFakeRegistry(async (_kernel, code, runOptions) => {
			const restarted = runOptions.claimKernelRestartNotice?.() ?? false;
			if (code === "long") {
				started.resolve();
				await release.promise;
			}
			return { cancelled: false, value: restarted ? "notice" : "none" };
		});
		try {
			const ttl = { kernelIdleTtlMs: 30 };
			const running = fake.run("long", { sessionId: "mid-cell", ...ttl });
			await started.promise;
			await Bun.sleep(80);
			expect(fake.kernels[0]?.shutdowns).toBe(0);
			release.resolve();
			expect((await running).value).toBe("none");
			await Bun.sleep(15);
			expect(fake.kernels[0]?.shutdowns).toBe(0);
			await Bun.sleep(70);
			expect(fake.kernels[0]?.shutdowns).toBe(1);
			const next = await fake.run("next", { sessionId: "mid-cell", ...ttl });
			expect(next.value).toBe("notice");
			const after = await fake.run("after", { sessionId: "mid-cell", ...ttl });
			expect(after.value).toBe("none");
		} finally {
			release.resolve();
			await fake.registry.disposeAll();
		}
	});

	it("disabling ttl after arming disarms the old timer", async () => {
		await using fake = claimingRegistry();
		const ttl = { kernelIdleTtlMs: 30 };
		expect(await fake.cell("arm", ttl)).toBe("none");
		expect(await fake.cell("disable", { kernelIdleTtlMs: 0 })).toBe("none");
		await Bun.sleep(80);
		expect(fake.kernels[0]?.shutdowns).toBe(0);
		expect(fake.kernels[0]?.alive).toBe(true);
		expect(await fake.cell("after old deadline", { kernelIdleTtlMs: 0 })).toBe("none");
		expect(fake.kernels).toHaveLength(1);
	});

	it("beginLiveKernelUse holds a kernel against expiry until endLiveKernelUse", async () => {
		await using fake = claimingRegistry();
		const ttl = { kernelIdleTtlMs: 30 };
		expect(await fake.cell("arm", ttl)).toBe("none");
		// Mirrors executor.ts invokePythonToolRequest: begin before invokeTool, end in finally.
		fake.registry.beginLiveKernelUse("/tmp", { sessionId: "claimed", ...ttl });
		await Bun.sleep(80);
		expect(fake.kernels[0]?.shutdowns).toBe(0);
		expect(fake.kernels[0]?.alive).toBe(true);
		fake.registry.endLiveKernelUse("/tmp", { sessionId: "claimed", ...ttl });
		await Bun.sleep(80);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("a stale owner's cleanup does not delete a newer session's idle watch", async () => {
		// Kernel 0's start is gated: its startup is in flight when the old owner's disposal
		// begins. The disposal removes the starting entry and waits for it, meanwhile a fresh
		// cell under the same key starts kernel 1 and arms its watch. When the gated start
		// finally resolves, the disposal's late-started cleanup must not delete kernel 1's watch.
		await using fake = gatedRegistry(async (_kernel, code) => ({ cancelled: false, value: code }), [], [0]);
		const ttl = { kernelIdleTtlMs: 40 };
		const slowStart = fake.run("stale", { sessionId: "genkey", kernelOwnerId: "owner-old", ...ttl });
		await fake.started(0);
		const disposal = fake.registry.disposeByOwner("owner-old");
		expect(await fake.run("fresh", { sessionId: "genkey", kernelOwnerId: "owner-new", ...ttl })).toEqual({
			cancelled: false,
			value: "fresh",
		});
		expect(fake.kernels).toHaveLength(2);
		fake.release(0);
		await disposal;
		// The stale startup's session was superseded by the fresh one; its caller errors cleanly.
		await expectCancelled(slowStart);
		// The fresh kernel's watch survived the stale cleanup, so it still expires on its timer.
		expect(fake.kernels[1]?.alive).toBe(true);
		await Bun.sleep(120);
		expect(fake.kernels[1]?.shutdowns).toBe(1);
		expect(fake.kernels[1]?.alive).toBe(false);
	});

	it("owner cleanup during expiry shutdown shares one shutdown and cannot restore the session", async () => {
		const fake = claimingRegistry({ slowShutdown: true, unconfirmedShutdown: false });
		try {
			const owned = { kernelOwnerId: "expire-owner", kernelIdleTtlMs: 30 };
			expect(await fake.cell("arm", owned)).toBe("none");
			// Let expiry fire; the slow shutdown parks in flight.
			await Bun.sleep(70);
			expect(fake.kernels[0]?.shutdowns).toBe(0);
			const disposal = fake.registry.disposeByOwner("expire-owner");
			expect(await settlesThisTurn(disposal)).toBe(false);
			fake.kernels[0]?.releaseShutdown?.();
			await disposal;
			// Exactly one shutdown total: the expiry's, awaited by disposeByOwner.
			expect(fake.kernels[0]?.shutdowns).toBe(1);
			// The session is gone: the next call starts fresh and reports the loss once.
			expect(await fake.cell("after", { sessionId: "claimed", ...owned })).toBe("notice");
			expect(fake.kernels).toHaveLength(2);
		} finally {
			for (const kernel of fake.kernels) {
				kernel.releaseShutdown?.();
				kernel.shutdown = FakeKernel.prototype.shutdown;
			}
			await fake.registry.disposeAll();
		}
	});

	it("enabling ttl via beginLiveKernelUse holds a kernel started with ttl 0 until end", async () => {
		await using fake = claimingRegistry();
		expect(await fake.cell("no ttl", { kernelIdleTtlMs: 0 })).toBe("none");
		const ttl = { kernelIdleTtlMs: 40 };
		fake.registry.beginLiveKernelUse("/tmp", { sessionId: "claimed", ...ttl });
		await Bun.sleep(90);
		expect(fake.kernels[0]?.shutdowns).toBe(0);
		expect(fake.kernels[0]?.alive).toBe(true);
		fake.registry.endLiveKernelUse("/tmp", { sessionId: "claimed", ...ttl });
		await Bun.sleep(90);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
		expect(fake.kernels[0]?.alive).toBe(false);
		// Disabling ttl while a hold is in flight keeps the hold's count intact. (The first cell
		// on the fresh kernel reports the expiry loss once, as after any idle expiry.)
		expect(await fake.cell("recreate", { kernelIdleTtlMs: 0 })).toBe("notice");
		expect(await fake.cell("settled", { kernelIdleTtlMs: 0 })).toBe("none");
		fake.registry.beginLiveKernelUse("/tmp", { sessionId: "claimed", kernelIdleTtlMs: 30 });
		fake.registry.beginLiveKernelUse("/tmp", { sessionId: "claimed", kernelIdleTtlMs: 0 });
		await Bun.sleep(80);
		expect(fake.kernels[1]?.shutdowns).toBe(0);
		fake.registry.endLiveKernelUse("/tmp", { sessionId: "claimed", kernelIdleTtlMs: 0 });
		fake.registry.endLiveKernelUse("/tmp", { sessionId: "claimed", kernelIdleTtlMs: 30 });
	});

	it("lazy expiry does not fire for a caller that disabled ttl after the deadline passed", async () => {
		// The watch is armed, then the clock passes its deadline while the proactive timer (60 s) is still far off, so
		// the watch is overdue. Only the lazy check in acquireSession can expire it, and a ttl-0 caller must not run it.
		await using fake = claimingRegistry();
		let now = 1_000_000;
		using _clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		expect(await fake.cell("arm", { kernelIdleTtlMs: 60_000 })).toBe("none");
		now += 60_001;
		expect(await fake.cell("disable", { kernelIdleTtlMs: 0 })).toBe("none");
		expect(fake.kernels[0]?.shutdowns).toBe(0);
		expect(fake.kernels[0]?.alive).toBe(true);
		expect(await fake.cell("still same kernel", { kernelIdleTtlMs: 0 })).toBe("none");
		expect(fake.kernels).toHaveLength(1);
	});

	it("a stale finishing use does not re-arm expiry a newer ttl=0 use disabled", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const fake = createFakeRegistry(async (_kernel, code, runOptions) => {
			const restarted = runOptions.claimKernelRestartNotice?.() ?? false;
			if (code === "old") {
				started.resolve();
				await release.promise;
			}
			return { cancelled: false, value: restarted ? "notice" : "none" };
		});
		try {
			const ttl = { kernelIdleTtlMs: 40 };
			const oldCall = fake.run("old", { sessionId: "claimed", ...ttl });
			await started.promise;
			// A newer use with ttl 0 runs and disables expiry while the old call is in flight.
			expect((await fake.run("disable", { sessionId: "claimed", kernelIdleTtlMs: 0 })).value).toBe("none");
			release.resolve();
			expect((await oldCall).value).toBe("none");
			// The stale finish must not have re-armed expiry with its captured ttl.
			await Bun.sleep(90);
			expect(fake.kernels[0]?.shutdowns).toBe(0);
			expect(fake.kernels[0]?.alive).toBe(true);
			expect((await fake.run("after", { sessionId: "claimed", kernelIdleTtlMs: 0 })).value).toBe("none");
			expect(fake.kernels).toHaveLength(1);
		} finally {
			release.resolve();
			await fake.registry.disposeAll();
		}
	});

	it("endLiveKernelUse with a stale ttl does not re-arm expiry a newer ttl=0 use disabled", async () => {
		await using fake = claimingRegistry();
		const ttl = { kernelIdleTtlMs: 40 };
		expect(await fake.cell("arm", ttl)).toBe("none");
		fake.registry.beginLiveKernelUse("/tmp", { sessionId: "claimed", ...ttl });
		// Newer ttl=0 begin disables expiry while the first hold is in flight.
		fake.registry.beginLiveKernelUse("/tmp", { sessionId: "claimed", kernelIdleTtlMs: 0 });
		fake.registry.endLiveKernelUse("/tmp", { sessionId: "claimed", kernelIdleTtlMs: 0 });
		// Release the stale (ttl=40) hold last: must not re-arm.
		fake.registry.endLiveKernelUse("/tmp", { sessionId: "claimed", ...ttl });
		await Bun.sleep(90);
		expect(fake.kernels[0]?.shutdowns).toBe(0);
		expect(fake.kernels[0]?.alive).toBe(true);
	});

	it("a huge ttl does not overflow the timer and expire immediately", async () => {
		const delays: number[] = [];
		const realSetTimeout = globalThis.setTimeout;
		using _timers = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			handler: () => void,
			delay?: number,
			...args: unknown[]
		) => {
			delays.push(Number(delay ?? 0));
			return realSetTimeout(handler, delay, ...args);
		}) as typeof setTimeout);
		await using fake = claimingRegistry();
		const ttl = { kernelIdleTtlMs: 2_147_483_647 + 60_000 };
		expect(await fake.cell("arm", ttl)).toBe("none");
		// The expiry timer is armed at the clamp; an unclamped delay overflows to ~1 ms and re-arms in a loop.
		expect(delays).toContain(2_147_483_647);
		expect(Math.max(...delays)).toBeLessThanOrEqual(2_147_483_647);
		await Bun.sleep(90);
		expect(fake.kernels[0]?.shutdowns).toBe(0);
		expect(fake.kernels[0]?.alive).toBe(true);
		expect(await fake.cell("still same kernel", ttl)).toBe("none");
		expect(fake.kernels).toHaveLength(1);
	});

	it("disposeByOwner detaches an owner of a superseded expiring generation", async () => {
		const fake = claimingRegistry({ slowShutdown: true });
		try {
			const owned = { kernelOwnerId: "old-owner", kernelIdleTtlMs: 30 };
			expect(await fake.cell("arm", owned)).toBe("none");
			await Bun.sleep(70);
			// Kernel 0's expiry shutdown is parked in flight. A fresh cell overwrites sessions[key]
			// with kernel 1, so kernel 0's session is only reachable via expiringSessions.
			expect(await fake.cell("fresh", { kernelOwnerId: "new-owner", kernelIdleTtlMs: 0 })).toBe("notice");
			expect(fake.kernels).toHaveLength(2);
			const disposal = fake.registry.disposeByOwner("old-owner");
			let settled = false;
			void disposal.then(() => {
				settled = true;
			});
			await Bun.sleep(10);
			expect(settled).toBe(false);
			fake.kernels[0]?.releaseShutdown?.();
			await disposal;
			expect(fake.kernels[0]?.shutdowns).toBe(1);
			// The fresh (new owner's) kernel is untouched and the old session was not restored.
			expect(fake.kernels[1]?.shutdowns).toBe(0);
			expect(fake.kernels[1]?.alive).toBe(true);
			expect(await fake.cell("after", { kernelOwnerId: "new-owner", kernelIdleTtlMs: 0 })).toBe("none");
			expect(fake.kernels).toHaveLength(2);
		} finally {
			for (const kernel of fake.kernels) {
				kernel.releaseShutdown?.();
				kernel.shutdown = FakeKernel.prototype.shutdown;
			}
			await fake.registry.disposeAll();
		}
	});

	it("disposeByOwner detaches the last expiring owner before the shutdown settles", async () => {
		// Unconfirmed expiry shutdown: the expiry continuation would restore the session if an
		// owner remained. Detaching before the await must prevent that restore. Park kernel 0's
		// shutdown on a manual gate, then release it unconfirmed.
		const fake = claimingRegistry();
		try {
			const owned = { kernelOwnerId: "expire-owner", kernelIdleTtlMs: 120 };
			expect(await fake.cell("arm", owned)).toBe("none");
			const gate = Promise.withResolvers<void>();
			fake.kernels[0]!.shutdown = async () => {
				await gate.promise;
				fake.kernels[0]!.alive = false;
				fake.kernels[0]!.shutdowns += 1;
				return { confirmed: false };
			};
			fake.kernels[0]!.releaseShutdown = () => gate.resolve();
			await Bun.sleep(180);
			const disposal = fake.registry.disposeByOwner("expire-owner");
			fake.kernels[0]?.releaseShutdown?.();
			await disposal;
			// Shutdown ran once and was unconfirmed, but with no owner left the session stays gone:
			// the next cell starts a fresh kernel (no second shutdown of kernel 0 on disposeAll).
			expect(fake.kernels[0]?.shutdowns).toBe(1);
			expect(await fake.cell("after", owned)).toBe("notice");
			expect(fake.kernels).toHaveLength(2);
			await fake.registry.disposeAll();
			expect(fake.kernels[0]?.shutdowns).toBe(1);
		} finally {
			for (const kernel of fake.kernels) {
				kernel.releaseShutdown?.();
				kernel.shutdown = FakeKernel.prototype.shutdown;
			}
			await fake.registry.disposeAll();
		}
	});

	it("does not expire a running ttl 0 cell when a shorter-ttl cell finishes beside it", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await using fake = gatedRegistry(
			async (kernel, code) => {
				if (code === "long") {
					started.resolve();
					await release.promise;
				}
				return echo(kernel, code, {});
			},
			[],
			[],
		);
		const long = fake.run("long", { sessionId: "overlap", kernelIdleTtlMs: 0 });
		try {
			await started.promise;
			await fake.run("short", { sessionId: "overlap", kernelIdleTtlMs: 30 });
			await Bun.sleep(90);
			expect(fake.kernels[0]?.shutdowns).toBe(0);
		} finally {
			release.resolve();
			await long;
		}
	});

	it("disposeByOwner shuts down a startup pending behind an expiring session", async () => {
		await using fake = gatedRegistry(kernelIndex, [], [1]);
		const owned = { sessionId: "behind-expiry", kernelOwnerId: "owner-a" };
		await fake.run("arm", { ...owned, kernelIdleTtlMs: 30 });
		const releaseShutdown = holdShutdown(fake.kernels[0]!);
		try {
			await Bun.sleep(70);
			const pending = Promise.allSettled([fake.run("pending", { ...owned, kernelIdleTtlMs: 0 })]);
			await fake.started(1);
			const disposal = fake.registry.disposeByOwner("owner-a");
			releaseShutdown();
			fake.release(1);
			await Promise.all([disposal, pending]);
			expect(fake.kernels[1]).toMatchObject({ shutdowns: 1, alive: false });
			expect(fake.registry.liveKernelsOwnedBy("owner-a")).toEqual([]);
		} finally {
			releaseShutdown();
		}
	});

	it("disposeAll waits for a superseded kernel's expiry shutdown without repeating it", async () => {
		await using fake = gatedRegistry(kernelIndex, [], []);
		await fake.run("arm", { sessionId: "superseded", kernelIdleTtlMs: 30 });
		const releaseShutdown = holdShutdown(fake.kernels[0]!);
		try {
			await Bun.sleep(70);
			await fake.run("fresh", { sessionId: "superseded", kernelIdleTtlMs: 0 });
			const disposal = fake.registry.disposeAll();
			expect(await settlesThisTurn(disposal)).toBe(false);
			releaseShutdown();
			await disposal;
			expect(fake.kernels[0]?.shutdowns).toBe(1);
		} finally {
			releaseShutdown();
		}
	});

	it("disposeAll shares the expiry shutdown of a still-current session", async () => {
		await using fake = gatedRegistry(kernelIndex, [], []);
		await fake.run("arm", { sessionId: "expiring", kernelIdleTtlMs: 30 });
		const releaseShutdown = holdShutdown(fake.kernels[0]!);
		try {
			await Bun.sleep(70);
			const disposal = fake.registry.disposeAll();
			expect(await settlesThisTurn(disposal)).toBe(false);
			releaseShutdown();
			await disposal;
			expect(fake.kernels[0]?.shutdowns).toBe(1);
		} finally {
			releaseShutdown();
		}
	});

	it("reset discards a startup pending behind an expiring session", async () => {
		await using fake = gatedRegistry(kernelIndex, [], [1]);
		const session = { sessionId: "reset-pending", kernelIdleTtlMs: 0 };
		await fake.run("arm", { ...session, kernelIdleTtlMs: 30 });
		const releaseShutdown = holdShutdown(fake.kernels[0]!);
		try {
			await Bun.sleep(70);
			const pending = Promise.allSettled([fake.run("pending", session)]);
			await fake.started(1);
			const reset = fake.run("reset", { ...session, reset: true });
			releaseShutdown();
			fake.release(1);
			expect((await reset).value).toBe("2");
			await pending;
			expect(fake.kernels[1]).toMatchObject({ shutdowns: 1, alive: false });
		} finally {
			releaseShutdown();
		}
	});

	it("honours the ttl of a caller that joins a pending startup", async () => {
		await using fake = gatedRegistry(kernelIndex, [], [0]);
		const first = fake.run("first", { sessionId: "joined", kernelIdleTtlMs: 60_000 });
		await fake.started(0);
		const joiner = fake.run("joiner", { sessionId: "joined", kernelIdleTtlMs: 30 });
		fake.release(0);
		await Promise.all([first, joiner]);
		await Bun.sleep(90);
		expect(fake.kernels[0]?.shutdowns).toBe(1);
	});

	it("keeps a kernel unexpired when a ttl 0 caller joins a pending startup", async () => {
		await using fake = gatedRegistry(kernelIndex, [], [0]);
		const first = fake.run("first", { sessionId: "joined-off", kernelIdleTtlMs: 30 });
		await fake.started(0);
		const joiner = fake.run("joiner", { sessionId: "joined-off", kernelIdleTtlMs: 0 });
		fake.release(0);
		await Promise.all([first, joiner]);
		await Bun.sleep(90);
		expect(fake.kernels[0]?.shutdowns).toBe(0);
	});

	it("gives no notice after disposeAll or an explicit reset", async () => {
		await using fake = claimingRegistry();
		expect(await fake.cell("first")).toBe("none");
		await fake.registry.disposeAll();
		expect(await fake.cell("after disposeAll")).toBe("none");
		expect(await fake.cell("reset", { reset: true })).toBe("none");
		expect(fake.kernels).toHaveLength(3);
	});
});
