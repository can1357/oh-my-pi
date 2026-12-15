import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	listManualUsageDisables,
	MANUAL_USAGE_DISABLES_TIMEOUT_MS,
} from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-report";

function storage(listDisabled: () => Promise<unknown[]>): AuthStorage {
	return { credentials: { listDisabled } } as unknown as AuthStorage;
}

describe("listManualUsageDisables", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("gives up on a credential store that does not answer", async () => {
		vi.useFakeTimers();
		let settled = false;
		const pending = listManualUsageDisables(storage(() => Promise.withResolvers<unknown[]>().promise)).finally(() => {
			settled = true;
		});
		vi.advanceTimersByTime(MANUAL_USAGE_DISABLES_TIMEOUT_MS - 1);
		await Promise.resolve();
		expect(settled).toBe(false);
		vi.advanceTimersByTime(1);
		expect(await pending).toEqual([]);
	});

	it("returns nothing without a credential store or when it fails", async () => {
		expect(await listManualUsageDisables(undefined)).toEqual([]);
		expect(await listManualUsageDisables(storage(() => Promise.reject(new Error("down"))))).toEqual([]);
	});
});
