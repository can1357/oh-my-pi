import { expect, it } from "bun:test";
import { resolveUsedFraction, type UsageFetchParams } from "@oh-my-pi/pi-ai/usage";
import { charmHyperUsageProvider } from "@oh-my-pi/pi-ai/usage/charm-hyper";
import { recordingFetch } from "./helpers/tai12";

const credential: UsageFetchParams["credential"] = { type: "api_key", apiKey: "sk-hyper-test-key" };
const auth = { provider: "charm-hyper", credential };
const canonical = "https://hyper.charm.land/v1/credits";
const proxy = "https://gateway.internal/v1/credits";

// A custom host keeps the key on its own origin and still uses the versioned balance route.
it.each([
	[undefined, canonical],
	["   ", canonical],
	["https://gateway.internal/v1/", proxy],
	["https://gateway.internal", proxy],
	["https://gateway.internal/", proxy],
] as const)("fetches a remaining-only shared credits balance at the URL for %s", async (baseUrl, expected) => {
	let authorization: string | null | undefined;
	const { fetch, urls } = recordingFetch((_url, init) => {
		authorization = new Headers(init?.headers).get("authorization");
		return Response.json({ balance: 100 });
	});
	const report = await charmHyperUsageProvider.fetchUsage({ ...auth, baseUrl }, { fetch });
	expect(urls).toEqual([expected]);
	expect(authorization).toBe("Bearer sk-hyper-test-key");
	expect(report?.limits).toHaveLength(1);
	const limit = report!.limits[0];
	expect(limit.amount).toEqual({ remaining: 100, unit: "credits" });
	expect(limit.scope.shared).toBe(true);
	expect(limit.window).toBeUndefined();
	expect(resolveUsedFraction(limit)).toBeUndefined();
});

// Throwing an auth status is what purges the last-good report for a revoked key.
it.each([401, 403])("throws on a revoked key with HTTP %d", async status => {
	await expect(
		charmHyperUsageProvider.fetchUsage(auth, {
			fetch: async () => Response.json({ error: "authentication failed" }, { status }),
		}),
	).rejects.toMatchObject({ status });
});

it.each([
	[500, '{"balance":100}'],
	[429, '{"error":"slow down"}'],
	[200, "not-json{{{"],
	[200, "{}"],
	[200, '{"balance":"100"}'],
	[200, '{"balance":null}'],
] as const)("does not report zero credits for an unusable HTTP %d response: %s", async (status, body) => {
	expect(
		await charmHyperUsageProvider.fetchUsage(auth, { fetch: async () => new Response(body, { status }) }),
	).toBeNull();
});

it.each(["oauth", "api_key"] as const)("does not probe upstream for a %s credential with no key", async type => {
	const { fetch, urls } = recordingFetch(() => Response.json({ balance: 100 }));
	const report = await charmHyperUsageProvider.fetchUsage(
		{ ...auth, credential: { type } as UsageFetchParams["credential"] },
		{ fetch },
	);
	expect(report).toBeNull();
	expect(urls).toEqual([]);
});
