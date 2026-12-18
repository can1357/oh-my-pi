import { afterEach, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import type { UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";

const PROVIDER = "devin";
const PROVIDER_KEY = "devin:oauth";
const LIMITED_MODEL = "gemini-4-neon";
const OTHER_MODEL = "swe-2";
const HOUR_MS = 60 * 60_000;

// Devin's end-of-stream Connect trailer for a model-specific limit: no HTTP
// status, a reset many hours out, and an account that still has quota. The
// provider marks it model-scoped (devin-trailer-evidence.test.ts).
const PER_MODEL_LIMIT =
	"Devin stream error resource_exhausted: You have reached the rate limit for this model. Please try again later or switch to a different model. Your limit will reset in 20 hours 2 minutes (at Nov 30 18:01 UTC).";
const ACCOUNT_LIMIT =
	"Devin stream error permission_denied: Reached overall message rate limit. Please try again later. Your limit will reset in 13 minutes.";
const PER_MODEL_ERROR = AIError.markModelScopedLimit(new AIError.ValidationError(PER_MODEL_LIMIT));

/** A Devin usage report whose weekly quota window has `usedFraction` spent and resets in `resetInMs`. */
function weeklyQuota(usedFraction: number, resetInMs: number): UsageReport {
	return {
		provider: PROVIDER,
		fetchedAt: Date.now(),
		limits: [
			{
				id: "devin:quota:weekly",
				label: "Weekly quota",
				scope: { provider: PROVIDER, windowId: "weekly", shared: true },
				window: { id: "weekly", label: "Weekly", resetsAt: Date.now() + resetInMs },
				amount: { usedFraction, unit: "percent" },
				status: usedFraction >= 1 ? "exhausted" : "ok",
			},
		],
	};
}

describe("Devin model-specific rate limits", () => {
	let store: SqliteAuthCredentialStore;
	let storage: AuthStorage;
	let unexpectedRequests: string[];
	let reports: Record<string, UsageReport>;

	beforeEach(async () => {
		// A frozen clock makes each block's stored deadline exact to the minute.
		setSystemTime(new Date("2026-12-02T19:14:43Z"));
		unexpectedRequests = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | URL | Request) => {
					const url = input instanceof Request ? input.url : String(input);
					unexpectedRequests.push(url);
					throw new Error(`Unexpected network request: ${url}`);
				},
				{ preconnect: fetch.preconnect },
			),
		);
		// Both logins have used 1% of their weekly quota: the account is healthy.
		reports = {
			"login-a": weeklyQuota(0.01, 120 * HOUR_MS),
			"login-b": weeklyQuota(0.01, 120 * HOUR_MS),
		};
		const usageProvider: UsageProvider = {
			id: PROVIDER,
			fetchUsage: async params => reports[params.credential.accessToken ?? ""] ?? null,
		};
		store = await SqliteAuthCredentialStore.open(":memory:");
		storage = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === PROVIDER ? usageProvider : undefined),
		});
		await storage.credentials.set(
			PROVIDER,
			["login-a", "login-b"].map(access => ({
				type: "oauth" as const,
				access,
				refresh: `refresh-${access}`,
				expires: Date.now() + HOUR_MS,
				accountId: `account-${access}`,
			})),
		);
	});

	afterEach(() => {
		setSystemTime();
		vi.restoreAllMocks();
		storage.close();
		expect(unexpectedRequests).toEqual([]);
	});

	function rowId(access: string): number {
		const row = store
			.listAuthCredentials(PROVIDER)
			.find(entry => entry.credential.type === "oauth" && entry.credential.access === access);
		if (!row) throw new Error(`missing credential ${access}`);
		return row.id;
	}

	function blocks(access: string): Array<{ blockScope: string; minutes: number }> {
		return store.listCredentialBlocks([rowId(access)]).map(block => {
			expect(block.providerKey).toBe(PROVIDER_KEY);
			return { blockScope: block.blockScope, minutes: (block.blockedUntilMs - Date.now()) / 60_000 };
		});
	}

	async function rotate(access: string, modelId: string, error: Error) {
		return storage.limits.rotate(PROVIDER, undefined, {
			error,
			modelId,
			credentialId: rowId(access),
			waitForSibling: false,
		});
	}

	async function health(modelId: string) {
		return (await storage.health.model(PROVIDER, { modelId, reserveFraction: 0.1 })).state;
	}

	it("blocks only the refused model and keeps the login's other models usable", async () => {
		const rotation = await rotate("login-a", LIMITED_MODEL, PER_MODEL_ERROR);

		expect(rotation.switched).toBe(true);
		// The provider's reset is honoured, minutes included, but under the
		// model's own scope: an empty-scope row would read as an account-wide
		// block for every model.
		expect(blocks("login-a")).toEqual([{ blockScope: `model-limit:${LIMITED_MODEL}`, minutes: 20 * 60 + 2 }]);
		expect(blocks("login-b")).toEqual([]);

		expect(await storage.keys.get(PROVIDER, "limited-session", { modelId: LIMITED_MODEL })).toBe("login-b");
		await rotate("login-b", LIMITED_MODEL, PER_MODEL_ERROR);
		expect(await health(LIMITED_MODEL)).toBe("depleted");
		expect(await health(OTHER_MODEL)).toBe("healthy");
		expect(await storage.keys.get(PROVIDER, "other-session", { modelId: OTHER_MODEL })).toMatch(/^login-[ab]$/);
	});

	it("still blocks the login's metered models for a cap not marked model-scoped", async () => {
		await rotate("login-a", LIMITED_MODEL, new AIError.ValidationError(ACCOUNT_LIMIT));
		await rotate("login-b", LIMITED_MODEL, new AIError.ValidationError(ACCOUNT_LIMIT));

		expect(blocks("login-a").map(block => block.blockScope)).toEqual(["pool:metered"]);
		expect(await health("gpt-6-3-astra")).toBe("depleted");
	});

	it("keeps the stated reset instead of stretching the block to an account usage window", async () => {
		// The account report would extend an account-wide block to its 72-hour
		// weekly reset; the refusal names one model, so that window does not apply.
		reports["login-a"] = weeklyQuota(1, 72 * HOUR_MS);
		await storage.limits.markReached(PROVIDER, undefined, {
			credentialId: rowId("login-a"),
			modelId: LIMITED_MODEL,
			retryAfterMs: 20 * HOUR_MS,
			providerTimed: true,
			modelScoped: true,
		});

		expect(blocks("login-a")).toEqual([{ blockScope: `model-limit:${LIMITED_MODEL}`, minutes: 20 * 60 }]);
	});
});
