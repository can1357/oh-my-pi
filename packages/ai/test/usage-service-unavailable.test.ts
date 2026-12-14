import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageUnavailableCode } from "@oh-my-pi/pi-ai/usage";
import { googleAiUltraUsageProvider } from "@oh-my-pi/pi-ai/usage/google-ai-ultra";

const liveStorages = new Set<AuthStorage>();
const tempDirs = new Set<string>();

afterEach(async () => {
	for (const storage of liveStorages) storage.close();
	liveStorages.clear();
	for (const dir of tempDirs) {
		await fs.rm(dir, { recursive: true, force: true });
	}
	tempDirs.clear();
});

function toUsageFetch(impl: FetchImpl): typeof fetch {
	return Object.assign(impl, { preconnect: () => {} }) as typeof fetch;
}

async function setupUltraAccount(usageFetch: FetchImpl, email = "ultra@example.com") {
	const store = new SqliteAuthCredentialStore(new Database(":memory:"));
	const storage = new AuthStorage(store, {
		usageFetch: toUsageFetch(usageFetch),
		usageProviderResolver: provider => (provider === "google-ai-ultra" ? googleAiUltraUsageProvider : undefined),
	});
	liveStorages.add(storage);
	await storage.credentials.set("google-ai-ultra", {
		type: "oauth",
		access: "ya29.ultra",
		refresh: "refresh-ultra",
		expires: Date.now() + 3_600_000,
		email,
		accountId: "ultra-acct-1",
	});
	const [row] = storage.credentials.list("google-ai-ultra");
	if (!row) throw new Error("expected stored Ultra credential");
	return { store, storage, rowId: row.id };
}

describe("UsageService unavailableDetail (#22437)", () => {
	it.each<[string, FetchImpl, UsageUnavailableCode, number | undefined]>([
		["HTTP 200 {}", async () => Response.json({}), "empty-payload", 200],
		["HTTP 503", async () => Response.json({}, { status: 503 }), "http-error", 503],
		["HTTP 401", async () => Response.json({}, { status: 401 }), "auth-rejected", 401],
		[
			"network error",
			async () => {
				throw new TypeError("socket closed");
			},
			"network-error",
			undefined,
		],
	])(
		"persists %s detail across failure backoff cache hits when retainLastGoodOnFailure is false",
		async (_label, fetchImpl, expectedCode, expectedStatus) => {
			let calls = 0;
			const { storage, rowId } = await setupUltraAccount(async (input, init) => {
				calls++;
				return fetchImpl(input, init);
			});

			const firstReports = await storage.usage.reports({ provider: "google-ai-ultra" });
			expect(firstReports).toEqual([]);
			expect(calls).toBe(1);

			const firstDetail = storage.usage.unavailableDetail?.("google-ai-ultra", rowId);
			expect(firstDetail?.code).toBe(expectedCode);
			expect(firstDetail?.httpStatus).toBe(expectedStatus);
			if (expectedCode === "empty-payload") {
				expect(firstDetail?.reason).toContain("Empty quota payload (HTTP 200 {})");
			}
			expect(storage.usage.authRejection("google-ai-ultra", rowId)).toBeUndefined();

			// Second call inside failureBackoffMs hits #fetchUsageCached early return and must keep the detail.
			const cachedReports = await storage.usage.reports({ provider: "google-ai-ultra" });
			expect(cachedReports).toEqual([]);
			expect(calls).toBe(1);
			expect(storage.usage.unavailableDetail?.("google-ai-ultra", rowId)).toEqual(firstDetail);
		},
	);

	it("retains unavailableDetail across AuthStorage recreation over the same store and clears after recovery", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ultra-unavailable-"));
		tempDirs.add(dir);
		const dbPath = path.join(dir, "auth.db");

		let fail = true;
		const fetchImpl = toUsageFetch(async () =>
			fail ? Response.json({}) : Response.json({ remainingPercentage: 75 }),
		);

		const first = new AuthStorage(new SqliteAuthCredentialStore(new Database(dbPath)), {
			usageFetch: fetchImpl,
			usageProviderResolver: provider => (provider === "google-ai-ultra" ? googleAiUltraUsageProvider : undefined),
		});
		liveStorages.add(first);
		await first.credentials.set("google-ai-ultra", {
			type: "oauth",
			access: "ya29.ultra",
			refresh: "refresh-ultra",
			expires: Date.now() + 3_600_000,
			email: "ultra@example.com",
			accountId: "ultra-acct-1",
		});
		const [row] = first.credentials.list("google-ai-ultra");
		await first.usage.reports({ provider: "google-ai-ultra" });
		expect(first.usage.unavailableDetail?.("google-ai-ultra", row!.id)?.code).toBe("empty-payload");
		first.close();
		liveStorages.delete(first);

		// Reopen against the same SQLite database while backoff is active.
		const reopenStore = new SqliteAuthCredentialStore(new Database(dbPath));
		const second = new AuthStorage(reopenStore, {
			usageFetch: fetchImpl,
			usageProviderResolver: provider => (provider === "google-ai-ultra" ? googleAiUltraUsageProvider : undefined),
		});
		liveStorages.add(second);
		await second.credentials.reload();
		await second.usage.reports({ provider: "google-ai-ultra" });
		expect(second.usage.unavailableDetail?.("google-ai-ultra", row!.id)?.code).toBe("empty-payload");

		// Expire cache payloads and recover.
		fail = false;
		reopenStore.deleteCachePrefix("usage_cache:");
		const recovered = await second.usage.reports({ provider: "google-ai-ultra" });
		expect(recovered).toHaveLength(1);
		expect(second.usage.unavailableDetail("google-ai-ultra", row!.id)).toBeUndefined();
	});

	it("propagates unavailableDetail from a broker-backed store hook", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ultra-broker-unavailable-"));
		tempDirs.add(dir);
		const baseStore = new SqliteAuthCredentialStore(new Database(path.join(dir, "auth.db")));
		const brokerDetail = {
			code: "empty-payload" as const,
			httpStatus: 200,
			reason: "Empty quota payload (HTTP 200 {}): account has no active AI Ultra quota data",
		};
		let rowId = -1;
		const brokerStore = Object.assign(baseStore, {
			fetchUsageReports: async () => [],
			getUsageReport: async () => null,
			getUsageUnavailableDetail: (provider: string, credentialId: number) =>
				provider === "google-ai-ultra" && credentialId === rowId ? brokerDetail : undefined,
		});
		const storage = new AuthStorage(brokerStore, {
			usageProviderResolver: provider => (provider === "google-ai-ultra" ? googleAiUltraUsageProvider : undefined),
		});
		liveStorages.add(storage);
		await storage.credentials.set("google-ai-ultra", {
			type: "oauth",
			access: "ya29.broker",
			refresh: "refresh-broker",
			expires: Date.now() + 3_600_000,
			email: "broker@example.com",
			accountId: "ultra-broker-1",
		});
		rowId = storage.credentials.list("google-ai-ultra")[0]!.id;
		const reports = await storage.usage.reports({ provider: "google-ai-ultra" });
		expect(reports).toEqual([]);
		expect(storage.usage.unavailableDetail("google-ai-ultra", rowId)).toEqual(brokerDetail);
	});
});
