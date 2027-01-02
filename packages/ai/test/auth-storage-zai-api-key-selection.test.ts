import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { diskAuthFixture } from "./helpers/uai1";

const HOUR = 3_600_000;
const references: Record<string, string> = { ZAI_EXHAUSTED_REF: "zai-exhausted", ZAI_HEALTHY_REF: "zai-healthy" };

function quota(kind: "requests" | "credits" | "zread", usedFraction: number, resetsAt: number): UsageLimit {
	const id = kind === "credits" ? "1w" : "5h";
	const key = kind === "zread" ? "features:zread" : kind;
	return {
		id: `zai:${key}:${id}`,
		label: kind,
		scope: { provider: "zai", windowId: id, shared: kind !== "zread", tier: kind === "zread" ? "zread" : undefined },
		window: { id, label: id, durationMs: (kind === "credits" ? 168 : 5) * HOUR, resetsAt },
		amount: { unit: kind === "credits" ? "credits" : "requests", usedFraction, remainingFraction: 1 - usedFraction },
		status: usedFraction >= 1 ? "exhausted" : "ok",
	};
}

describe("Z.AI API-key usage ranking", () => {
	const usage = new Map<string, UsageReport>();
	const fixture = diskAuthFixture({
		usageProviderResolver: provider =>
			provider === "zai"
				? {
						id: "zai",
						supports: params => params.provider === "zai" && params.credential.type === "api_key",
						fetchUsage: async params => usage.get(params.credential.apiKey ?? "") ?? null,
					}
				: undefined,
		configValueResolver: async key => references[key] ?? key,
	});

	beforeEach(() => usage.clear());
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function report(key: string, ...limits: UsageLimit[]): void {
		usage.set(key, { provider: "zai", fetchedAt: Date.now(), limits });
	}

	async function loginKeys(...keys: string[]): Promise<void> {
		await fixture.auth.credentials.set(
			"zai",
			keys.map(key => ({ type: "api_key", key, source: "login" })),
		);
	}

	test.each([
		{ mode: "literal keys", keys: ["zai-exhausted", "zai-healthy"] },
		{ mode: "key references", keys: ["ZAI_EXHAUSTED_REF", "ZAI_HEALTHY_REF"] },
	])("uses the account with request quota for $mode", async ({ keys }) => {
		await loginKeys(...keys);
		report("zai-exhausted", quota("requests", 1, Date.now() + HOUR));
		report("zai-healthy", quota("requests", 0.2, Date.now() + 2 * HOUR));
		expect(await fixture.auth.keys.get("zai")).toBe("zai-healthy");
	});

	test("blocks the exhausted key until the latest exhausted quota resets", async () => {
		await loginKeys("zai-acc1", "zai-acc2");
		const futureReset = Date.now() + 24 * HOUR;
		report("zai-acc1", quota("requests", 1, Date.now() + HOUR), quota("credits", 1, futureReset));

		const outcome = await fixture.auth.limits.markReached("zai", "session-xyz", { apiKey: "zai-acc1" });
		const [blockedRow] = fixture.store.listAuthCredentials("zai");
		expect(blockedRow.credential).toMatchObject({ type: "api_key", key: "zai-acc1" });
		expect(outcome.switched).toBe(true);
		expect(fixture.store.listCredentialBlocks([blockedRow.id]).map(block => block.blockedUntilMs)).toContain(
			futureReset,
		);
		expect(await fixture.auth.keys.get("zai", "session-xyz")).toBe("zai-acc2");
	});

	/** Block `key`, then move ten minutes on: a block younger than one usage-cache window never heals. */
	function blockKey(key: string): void {
		const row = fixture.store
			.listAuthCredentials("zai")
			.find(entry => entry.credential.type === "api_key" && entry.credential.key === key);
		const now = Date.now();
		fixture.store.upsertCredentialBlock({
			credentialId: row!.id,
			providerKey: "zai:api_key",
			blockScope: "credits",
			blockedUntilMs: now + 96 * HOUR,
		});
		vi.spyOn(Date, "now").mockReturnValue(now + HOUR / 6);
	}

	test("selects a blocked key again once its live usage shows quota", async () => {
		await loginKeys("zai-recovered", "zai-busier");
		blockKey("zai-recovered");
		const reset = Date.now() + 2 * HOUR;
		report("zai-recovered", quota("credits", 0.1, reset));
		report("zai-busier", quota("credits", 0.9, reset));
		expect(await fixture.auth.keys.get("zai")).toBe("zai-recovered");
	});

	test("rotates to a blocked sibling key whose live usage shows quota", async () => {
		await loginKeys("zai-spent", "zai-recovered");
		blockKey("zai-recovered");
		const reset = Date.now() + 2 * HOUR;
		report("zai-spent", quota("credits", 1, reset));
		report("zai-recovered", quota("credits", 0.1, reset));
		const outcome = await fixture.auth.limits.markReached("zai", "session-abc", { apiKey: "zai-spent" });
		expect(outcome.switched).toBe(true);
		expect(await fixture.auth.keys.get("zai", "session-abc")).toBe("zai-recovered");
	});

	test("ignores an exhausted feature quota when routing model requests", async () => {
		await loginKeys("zai-feature-exhausted", "zai-general-busier");
		const reset = Date.now() + 2 * HOUR;
		report("zai-feature-exhausted", quota("zread", 1, reset), quota("requests", 0.1, reset));
		report("zai-general-busier", quota("requests", 0.8, reset));
		expect(await fixture.auth.keys.get("zai")).toBe("zai-feature-exhausted");
	});
});
