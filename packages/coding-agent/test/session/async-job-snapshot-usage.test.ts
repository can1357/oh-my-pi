import { describe, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { asyncJobSnapshot } from "@oh-my-pi/pi-coding-agent/session/async-job-views";

describe("asyncJobSnapshot usage", () => {
	it("snapshots a task's usage from its own agent record and retains usage after settling", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const done = Promise.withResolvers<string>();
		const reported = Promise.withResolvers<void>();
		const jobId = manager.register(
			"task",
			"Beta",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [
						{
							id: "Alpha",
							completionPercent: 10,
							tokens: 1000,
							contextTokens: 800,
							contextWindow: 128000,
							cost: 0.01,
						},
						{
							id: "Beta",
							completionPercent: 60,
							tokens: 24598,
							contextTokens: 18400,
							contextWindow: 200000,
							cost: 0.042,
						},
					],
				});
				reported.resolve();
				return done.promise;
			},
			{ ownerId: "main", id: "Beta-2", agentId: "Beta" },
		);
		await reported.promise;

		const running = asyncJobSnapshot(manager, "main").running.find(job => job.id === jobId);
		expect(running?.completionPercent).toBe(60);
		expect(running?.usage).toEqual({
			tokens: 24598,
			contextTokens: 18400,
			contextWindow: 200000,
			cost: 0.042,
		});

		done.resolve("ok");
		await manager.waitForAll();

		const settled = asyncJobSnapshot(manager, "main").recent.find(job => job.id === jobId);
		expect(settled?.completionPercent).toBeUndefined();
		expect(settled?.usage).toEqual({
			tokens: 24598,
			contextTokens: 18400,
			contextWindow: 200000,
			cost: 0.042,
		});
	});

	it("omits usage for non-task bash jobs even if details contain progress", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const done = Promise.withResolvers<string>();
		const reported = Promise.withResolvers<void>();
		const jobId = manager.register(
			"bash",
			"echo hi",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [{ id: "bash-1", tokens: 500, cost: 0.001 }],
				});
				reported.resolve();
				return done.promise;
			},
			{ ownerId: "main", id: "bash-1" },
		);
		await reported.promise;

		const running = asyncJobSnapshot(manager, "main").running.find(job => job.id === jobId);
		expect(running?.usage).toBeUndefined();
		expect(running?.completionPercent).toBeUndefined();

		done.resolve("ok");
		await manager.waitForAll();
	});

	it("omits non-finite or missing optional fields and omits usage when tokens is invalid", async () => {
		const manager = new AsyncJobManager({ onJobComplete: () => {} });
		const done = Promise.withResolvers<string>();
		const reported = Promise.withResolvers<void>();
		const partialId = manager.register(
			"task",
			"Partial",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [
						{
							id: "Partial",
							tokens: 1200,
							contextTokens: Number.NaN,
							contextWindow: Number.POSITIVE_INFINITY,
							cost: undefined,
						},
					],
				});
				reported.resolve();
				return done.promise;
			},
			{ ownerId: "main", id: "Partial", agentId: "Partial" },
		);
		const invalidReported = Promise.withResolvers<void>();
		const invalidId = manager.register(
			"task",
			"Invalid",
			async ({ reportProgress }) => {
				await reportProgress("running", {
					progress: [
						{
							id: "Invalid",
							tokens: Number.NaN,
							contextTokens: 300,
							cost: 0.02,
						},
					],
				});
				invalidReported.resolve();
				return done.promise;
			},
			{ ownerId: "main", id: "Invalid", agentId: "Invalid" },
		);
		await Promise.all([reported.promise, invalidReported.promise]);

		const snapshot = asyncJobSnapshot(manager, "main");
		const partial = snapshot.running.find(job => job.id === partialId);
		expect(partial?.usage).toEqual({ tokens: 1200 });
		expect("contextTokens" in (partial?.usage ?? {})).toBe(false);
		expect("contextWindow" in (partial?.usage ?? {})).toBe(false);
		expect("cost" in (partial?.usage ?? {})).toBe(false);

		const invalid = snapshot.running.find(job => job.id === invalidId);
		expect(invalid?.usage).toBeUndefined();

		done.resolve("ok");
		await manager.waitForAll();
	});
});
