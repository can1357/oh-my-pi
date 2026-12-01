import { afterEach, describe, expect, it, vi } from "bun:test";
import { ASYNC_JOB_MANAGER_SHUTDOWN_REASON, AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { HindsightSessionState } from "@oh-my-pi/pi-coding-agent/hindsight/state";
import { MnemopiSessionState, setMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { logger } from "@oh-my-pi/pi-utils";
import type { AgentSessionConfig } from "../src/session/agent-session-types";
import { useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession concurrent disposal", () => {
	const harness = useSessionHarness();
	const createSession = (config: Partial<AgentSessionConfig> = {}) =>
		harness.create({ config: { agentId: "Main", ...config } }).session;

	afterEach(() => {
		vi.useRealTimers();
		AsyncJobManager.resetForTests();
	});

	it.each([
		["tags an owner's jobs with the shutdown reason before disposing the manager", false],
		["propagates a generic cancellation for a subagent dispose so nested children stay terminal", true],
	])("%s", async (_, subagent) => {
		// A main session pre-cancels its owned manager's jobs with the shutdown reason so subagent jobs park
		// (regression: they were tombstoned). A subagent inherits the shared manager; its dispose (e.g. a hard
		// kill) must cancel generically, or nested children would be rediscovered as parked instead of terminal.
		const manager = new AsyncJobManager({ maxRunningJobs: 1 });
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<unknown>();
		manager.register(
			"task",
			"child",
			async ({ signal }) => {
				signal.addEventListener("abort", () => aborted.resolve(signal.reason), { once: true });
				started.resolve();
				await aborted.promise;
				return "stopped";
			},
			{ ownerId: subagent ? "Sub" : "Main", agentId: "Child" },
		);
		const session = createSession(
			subagent ? { agentId: "Sub", asyncJobManager: manager } : { ownedAsyncJobManager: manager },
		);

		await started.promise;
		await session.dispose();

		const reason = await aborted.promise;
		expect(reason === ASYNC_JOB_MANAGER_SHUTDOWN_REASON).toBe(!subagent);
		if (subagent) expect(reason).toBeInstanceOf(DOMException);
		await manager.dispose({ timeoutMs: 1_000 });
	});

	it("starts independent writers together and closes persistence after their barrier", async () => {
		const owned = new AsyncJobManager({ maxRunningJobs: 1, retentionMs: 1_000, onJobComplete: () => {} });
		const order: string[] = [];
		const gate = Promise.withResolvers<void>();
		const writer = (name: string) => async () => {
			order.push(`${name}:start`);
			await gate.promise;
			order.push(`${name}:end`);
		};
		const asyncStarted = Promise.withResolvers<void>();
		vi.spyOn(owned, "dispose").mockImplementation(async () => {
			asyncStarted.resolve();
			await writer("async")();
			return true;
		});
		const session = createSession({ ownedAsyncJobManager: owned });
		const hindsight: HindsightSessionState = Object.create(HindsightSessionState.prototype);
		vi.spyOn(hindsight, "flushRetainQueue").mockImplementation(writer("hindsight"));
		vi.spyOn(hindsight, "retainRemainingTurns").mockImplementation(async () => {
			order.push("hindsight-turns");
		});
		vi.spyOn(hindsight, "dispose").mockImplementation(() => {});
		session.setHindsightSessionState(hindsight);
		const mnemopi: MnemopiSessionState = Object.create(MnemopiSessionState.prototype);
		vi.spyOn(mnemopi, "dispose").mockImplementation(writer("mnemopi"));
		setMnemopiSessionState(session, mnemopi);
		vi.spyOn(session.sessionManager, "close").mockImplementation(async () => {
			order.push("session:close");
		});

		const dispose = session.dispose();
		await asyncStarted.promise;
		await Promise.resolve();
		const startedTogether = [...order].sort();
		gate.resolve();
		await dispose;

		expect(startedTogether).toEqual(["async:start", "hindsight:start", "mnemopi:start"]);
		const closeAt = order.indexOf("session:close");
		for (const end of ["async:end", "hindsight:end", "mnemopi:end"]) {
			expect(closeAt).toBeGreaterThan(order.indexOf(end));
		}
		// Hindsight's final retain reads the transcript once the writers and the run have settled.
		const finalRetainAt = order.indexOf("hindsight-turns");
		expect(finalRetainAt).toBeGreaterThan(order.indexOf("hindsight:end"));
		expect(closeAt).toBeGreaterThan(finalRetainAt);
	});

	it.each([
		["the shutdown budget it is given", { mnemopiConsolidateTimeoutMs: 20 }],
		["the default shutdown budget when none is given", {}],
	])("bounds Hindsight's last retain by %s and cancels it", async (_, options) => {
		// The retain never settles, so the budget always expires (20 ms here, 1.5 s by default).
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const session = createSession();
		const hindsight: HindsightSessionState = Object.create(HindsightSessionState.prototype);
		vi.spyOn(hindsight, "flushRetainQueue").mockResolvedValue();
		const retain = vi
			.spyOn(hindsight, "retainRemainingTurns")
			.mockImplementation(() => Promise.withResolvers<void>().promise);
		vi.spyOn(hindsight, "dispose").mockImplementation(() => {});
		session.setHindsightSessionState(hindsight);

		await session.dispose(options);

		expect(retain).toHaveBeenCalledTimes(1);
		expect(retain.mock.calls[0][0]?.aborted).toBe(true);
		expect(warn).toHaveBeenCalledWith("Session dispose: Hindsight final retain did not finish", {
			error: "Error: Timed out retaining the last Hindsight turns during dispose",
		});
	});

	it("bounds post-prompt work that ignores abort", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const session = createSession();
		session.trackPostPromptTaskForTests(Promise.withResolvers<void>().promise);

		const dispose = session.dispose();
		for (let i = 0; i < 3; i++) await Promise.resolve();
		vi.advanceTimersByTime(5_000);
		await dispose;

		expect(warn).toHaveBeenCalledWith(
			"Post-prompt tasks still draining at dispose deadline",
			expect.objectContaining({ error: "Error: Timed out draining post-prompt tasks during dispose" }),
		);
	});

	it("clears the owned async manager when its dispose rejects", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const owned = new AsyncJobManager({ maxRunningJobs: 1, retentionMs: 1_000, onJobComplete: () => {} });
		vi.spyOn(owned, "dispose").mockRejectedValue(new Error("async dispose failed"));
		AsyncJobManager.setInstance(owned);

		await createSession({ ownedAsyncJobManager: owned }).dispose();

		expect(AsyncJobManager.instance()).toBeUndefined();
		expect(warn).toHaveBeenCalledWith("Session dispose subsystem failed during parallel teardown", {
			error: "Error: async dispose failed",
		});
	});
});
