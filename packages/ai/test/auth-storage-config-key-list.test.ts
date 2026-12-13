import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { DEFAULT_BLOCK_MS } from "@oh-my-pi/pi-ai/auth/blocks";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";

const PROVIDER = "mistral";
const NOW = new Date("2026-11-06T12:00:00Z");

function authError(): Error & { status: number } {
	return Object.assign(new Error("401 Unauthorized"), { status: 401 });
}

function usageLimitError(): Error & { status: number } {
	return Object.assign(new Error("429 usage limit reached"), { status: 429 });
}

/**
 * `!fail` stands in for a `!command` entry whose command fails or prints
 * nothing, `!alias-primary` for a second reference to the primary's key.
 */
async function resolveConfigValue(config: string): Promise<string | undefined> {
	if (config === "!fail") return undefined;
	return config === "!alias-primary" ? "key-primary" : config;
}

/** Drive the resolver like the auth-retry loop does after one rejected request. */
async function retryAfterRejection(storage: AuthStorage, error: unknown, previousKey: string) {
	const resolver = storage.keys.resolver(PROVIDER);
	return resolver({ lastChance: true, error, previousKey });
}

describe("AuthStorage ordered config key list", () => {
	let storage: AuthStorage;

	beforeEach(async () => {
		setSystemTime(NOW);
		storage = await AuthStorage.create(":memory:", { configValueResolver: resolveConfigValue });
	});

	afterEach(() => {
		storage.close();
		setSystemTime();
	});

	test.each([
		["a 401", authError()],
		["a usage limit", usageLimitError()],
		["an account-policy denial", Object.assign(new Error("403 cyber_policy: request blocked"), { status: 403 })],
	])("%s on the primary moves to the next entry until the block expires", async (_, error) => {
		storage.keys.setConfig(PROVIDER, ["key-primary", "key-secondary"]);
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");

		expect(await retryAfterRejection(storage, error, "key-primary")).toMatchObject({ apiKey: "key-secondary" });
		expect(await storage.keys.get(PROVIDER)).toBe("key-secondary");

		setSystemTime(new Date(NOW.getTime() + DEFAULT_BLOCK_MS + 1));
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");
	});

	test("a request's entry id is not the entry text and still blocks that entry after a config reload", async () => {
		storage.keys.setConfig(PROVIDER, ["key-primary", "key-secondary"]);
		const served = await storage.keys.getWithCredential(PROVIDER);
		expect(served?.apiKey).toBe("key-primary");
		expect(served?.configEntryId).toBeString();
		expect(served?.configEntryId).not.toContain("key-");

		storage.keys.setConfig(PROVIDER, ["key-primary", "key-secondary"]);
		await storage.limits.markReached(PROVIDER, "a", { configEntryId: served?.configEntryId, retryAfterMs: 120_000 });
		expect(await storage.keys.get(PROVIDER)).toBe("key-secondary");
	});

	test("a delayed mark blocks the entry that served its request, not the one resolved last", async () => {
		storage.keys.setConfig(PROVIDER, ["key-primary", "key-secondary"]);
		const primary = await storage.keys.getWithCredential(PROVIDER);
		await storage.limits.markReached(PROVIDER, "a", { configEntryId: primary?.configEntryId, retryAfterMs: 1 });
		// Request B is served by the secondary while the primary is blocked.
		const secondary = await storage.keys.getWithCredential(PROVIDER);
		expect(secondary?.apiKey).toBe("key-secondary");
		// The primary's block expires and request A resolves it again.
		setSystemTime(new Date(NOW.getTime() + 2));
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");

		// B's quota error arrives only now: it blocks the secondary, and the primary keeps serving.
		await storage.limits.markReached(PROVIDER, "b", {
			configEntryId: secondary?.configEntryId,
			retryAfterMs: 120_000,
		});
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");
		expect(
			await storage.limits.markReached(PROVIDER, "a", {
				configEntryId: primary?.configEntryId,
				retryAfterMs: 300_000,
			}),
		).toMatchObject({ switched: false, retryAtMs: NOW.getTime() + 2 + 120_000 });
	});

	test("a mark that names no request blocks no entry", async () => {
		storage.keys.setConfig(PROVIDER, ["key-primary", "key-secondary"]);
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");
		await storage.limits.markReached(PROVIDER, "session", { retryAfterMs: 120_000 });
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");
	});

	test("an unresolvable fallback is not reported as an available switch", async () => {
		storage.keys.setConfig(PROVIDER, ["key-primary", "!fail"]);
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");
		const mark = await storage.limits.markReached(PROVIDER, "session", {
			apiKey: "key-primary",
			retryAfterMs: 120_000,
		});
		expect(mark.switched).toBe(false);
		expect(mark.retryAtMs).toBeUndefined();
		expect(await retryAfterRejection(storage, usageLimitError(), "key-primary")).toBeUndefined();
	});

	test("entries that resolve to the rejected key are skipped with it", async () => {
		storage.keys.setConfig(PROVIDER, ["key-primary", "!alias-primary", "key-secondary"]);
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");

		expect(await retryAfterRejection(storage, authError(), "key-primary")).toMatchObject({ apiKey: "key-secondary" });
		expect(await storage.keys.get(PROVIDER)).toBe("key-secondary");
	});

	test("an entry whose command fails is skipped", async () => {
		storage.keys.setConfig(PROVIDER, ["!fail", "key-secondary"]);

		expect(await storage.keys.get(PROVIDER)).toBe("key-secondary");
	});

	test("when every entry is blocked, requests fail the way a single rejected key does", async () => {
		storage.keys.setConfig(PROVIDER, ["key-primary", "key-secondary"]);
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");
		expect(await retryAfterRejection(storage, authError(), "key-primary")).toMatchObject({
			apiKey: "key-secondary",
		});

		// Auth: the primary is sent again so the provider's 401 surfaces.
		expect(
			(await storage.limits.rotate(PROVIDER, undefined, { error: authError(), apiKey: "key-secondary" })).switched,
		).toBe(false);
		expect(await storage.keys.get(PROVIDER)).toBe("key-primary");

		// Quota: no entry left, so the resolver stops for the outer backoff.
		expect(await retryAfterRejection(storage, usageLimitError(), "key-primary")).toBeUndefined();
	});

	test("a single string apiKey never rotates", async () => {
		storage.keys.setConfig(PROVIDER, "key-only");
		expect(await storage.keys.get(PROVIDER)).toBe("key-only");

		expect(
			(await storage.limits.rotate(PROVIDER, undefined, { error: authError(), apiKey: "key-only" })).switched,
		).toBe(false);
		expect(await storage.keys.get(PROVIDER)).toBe("key-only");
		expect(await retryAfterRejection(storage, usageLimitError(), "key-only")).toBeUndefined();
		expect(await storage.keys.get(PROVIDER)).toBe("key-only");
	});
});
