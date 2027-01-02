import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as path from "node:path";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { HindsightError, type OperationStatusResponse } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { HindsightOperationTracker } from "@oh-my-pi/pi-coding-agent/hindsight/operations";

let temp: TempDir;

const destinationDir = () => path.join(temp.path(), "hindsight-outbox", "destination");

function operation(
	operationId: string,
	status: OperationStatusResponse["status"],
	errorMessage?: string,
): OperationStatusResponse {
	return {
		operation_id: operationId,
		status,
		...(errorMessage === undefined ? {} : { error_message: errorMessage }),
	};
}

function tracker(getOperation: (bankId: string, operationId: string) => Promise<OperationStatusResponse | null>) {
	return new HindsightOperationTracker({ dir: destinationDir(), bankId: "bank", client: { getOperation } });
}

beforeEach(() => {
	temp = TempDir.createSync("hindsight-operations-");
});

afterEach(async () => {
	await temp.remove();
});

describe("Hindsight operation tracking", () => {
	it("persists operation ids from retain responses for later sessions", async () => {
		const first = tracker(async () => null);
		expect(await first.record({ operation_id: "op-1", operation_ids: ["op-1", "op-2"] })).toBe(true);
		expect(await first.record({})).toBe(false);

		const seen: string[] = [];
		const second = tracker(async (bankId, operationId) => {
			seen.push(`${bankId}:${operationId}`);
			return operation(operationId, "pending");
		});
		expect(await second.poll()).toEqual({ failures: [], pending: 2 });
		expect(seen).toEqual(["bank:op-1", "bank:op-2"]);
	});

	it("reports failed and cancelled operations once and drops completed or missing ones", async () => {
		const statuses: Record<string, OperationStatusResponse | null> = {
			failed: operation("failed", "failed", "extraction failed"),
			cancelled: operation("cancelled", "cancelled"),
			done: operation("done", "completed"),
			missing: null,
		};
		const tracked = tracker(async (_bankId, operationId) => statuses[operationId] ?? null);
		await tracked.record({ operation_ids: ["failed", "cancelled", "done", "missing"] });

		const first = await tracked.poll();
		expect(first.failures).toEqual([
			{ operationId: "failed", errorMessage: "extraction failed" },
			{ operationId: "cancelled", errorMessage: "operation was cancelled" },
		]);
		expect(first.pending).toBe(0);
		expect((await tracked.poll()).failures).toEqual([]);
	});

	it("keeps an operation pending when its status request fails", async () => {
		let fail = true;
		const tracked = tracker(async (_bankId, operationId) => {
			if (fail) throw new Error("network down");
			return operation(operationId, "completed");
		});
		await tracked.record({ operation_id: "op-1" });
		expect(await tracked.poll()).toEqual({ failures: [], pending: 1 });

		fail = false;
		expect(await tracked.poll()).toEqual({ failures: [], pending: 0 });
	});

	it("stops after one unanswered batch instead of timing out on every operation", async () => {
		let requests = 0;
		const tracked = tracker(async () => {
			requests++;
			throw new HindsightError("request timed out");
		});
		await tracked.record({ operation_ids: Array.from({ length: 40 }, (_, index) => `op-${index}`) });
		expect(await tracked.poll()).toEqual({ failures: [], pending: 40 });
		expect(requests).toBe(8);
	});

	it("leaves a failure on disk when the poller cannot report it", async () => {
		const statuses: Record<string, OperationStatusResponse> = {
			op: operation("op", "failed", "extraction failed"),
		};
		const first = tracker(async (_bankId, operationId) => statuses[operationId] ?? null);
		await first.record({ operation_id: "op" });
		expect(await first.poll({ signal: AbortSignal.abort() })).toEqual({ failures: [], pending: 1 });

		const second = tracker(async (_bankId, operationId) => statuses[operationId] ?? null);
		expect(await second.poll()).toEqual({
			failures: [{ operationId: "op", errorMessage: "extraction failed" }],
			pending: 0,
		});
	});

	it("keeps a young operation after an unconfirmed check and accepts its later completion", async () => {
		vi.useFakeTimers();
		try {
			setSystemTime(new Date("2026-01-01T00:00:00Z"));
			let mode: "error" | "processing" | "completed" = "error";
			const tracked = tracker(async (_bankId, operationId) => {
				if (mode === "error") throw new Error("network down");
				return operation(operationId, mode);
			});
			await tracked.record({ operation_id: "op-1" });
			setSystemTime(Date.now() + 24 * 60 * 60 * 1000);

			expect(await tracked.poll()).toEqual({ failures: [], pending: 1 });
			mode = "processing";
			expect(await tracked.poll()).toEqual({ failures: [], pending: 1 });
			mode = "completed";
			expect(await tracked.poll()).toEqual({ failures: [], pending: 0 });
		} finally {
			setSystemTime();
			vi.useRealTimers();
		}
	});

	it("expires stuck or permanently rejected operations after the TTL and keeps transient errors", async () => {
		vi.useFakeTimers();
		try {
			setSystemTime(new Date("2026-01-01T00:00:00Z"));
			const statuses: Record<string, OperationStatusResponse> = {
				opStuck: operation("opStuck", "processing"),
				opFailed: operation("opFailed", "failed", "extraction failed"),
			};
			const tracked = tracker(async (_bankId, operationId) => {
				if (operationId === "opNetwork") throw new Error("network down");
				if (operationId === "opAuth") throw new HindsightError("unauthorized", 401);
				if (operationId === "opRate") throw new HindsightError("rate limited", 429);
				return statuses[operationId] ?? null;
			});
			await tracked.record({ operation_ids: ["opStuck", "opNetwork", "opAuth", "opFailed", "opRate"] });
			setSystemTime(Date.now() + 8 * 24 * 60 * 60 * 1000);

			const result = await tracked.poll();
			expect(result.failures).toEqual([
				{ operationId: "opStuck", errorMessage: "operation was still processing after 7 days", expired: true },
				{
					operationId: "opAuth",
					errorMessage: "operation status could not be confirmed within 7 days: unauthorized",
					expired: true,
				},
				{ operationId: "opFailed", errorMessage: "extraction failed" },
			]);
			expect(result.pending).toBe(2);
			expect((await tracked.poll()).failures).toEqual([]);
		} finally {
			setSystemTime();
			vi.useRealTimers();
		}
	});

	it("warns when dropping the oldest tracked operations past capacity", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const tracked = tracker(async (_bankId, operationId) => operation(operationId, "pending"));
			const ids = Array.from({ length: 501 }, (_, index) => `op-${index}`);
			await tracked.record({ operation_ids: ids });

			expect(warn).toHaveBeenCalledWith("Hindsight: dropped oldest tracked retain operations", {
				bankId: "bank",
				count: 1,
				capacity: 500,
			});
			expect(await tracked.poll()).toMatchObject({ pending: 500 });
		} finally {
			warn.mockRestore();
		}
	});

	it("lets only one of two concurrent pollers report an operation failure", async () => {
		const bothQueried = Promise.withResolvers<void>();
		let queried = 0;
		const client = {
			async getOperation(_bankId: string, operationId: string) {
				queried++;
				if (queried === 2) bothQueried.resolve();
				await bothQueried.promise;
				return operation(operationId, "failed", "extraction failed");
			},
		};
		const first = new HindsightOperationTracker({ dir: destinationDir(), bankId: "bank", client });
		const second = new HindsightOperationTracker({ dir: destinationDir(), bankId: "bank", client });
		await first.record({ operation_id: "op-1" });

		const [a, b] = await Promise.all([first.poll(), second.poll()]);
		expect(a.failures.length + b.failures.length).toBe(1);
	});
});
