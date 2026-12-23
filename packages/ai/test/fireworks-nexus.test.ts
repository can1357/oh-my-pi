import { expect, it } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { streamOpenAICompletions } from "../src/providers/openai-completions";
import { enrichReportWithPace } from "../src/usage/pace";
import { defaultUsageProvider } from "../src/usage/registry";
import { captureFetch as captureSseFetch } from "./helpers/sse-capture";
import { captureFetch, loginWith } from "./helpers/uai9";

const auto = getBundledModel<"openai-completions">("fireworks-nexus", "auto");

function signIn(token: Record<string, unknown>) {
	let state: string | null = "";
	return loginWith("fireworks-nexus", {
		onAuth: ({ url }) => {
			state = new URL(url).searchParams.get("state");
		},
		onManualCodeInput: async () => `code#${state}`,
		fetch: captureFetch(() => Response.json(token)).fetch,
	});
}

it("stores the minted key's expiry, and refuses a key that reports none", async () => {
	const token = { api_key: "fw_minted", parent: "accounts/a/users/u" };
	expect(await signIn({ ...token, expire_time: "2026-12-12T17:36:32Z" })).toMatchObject({
		access: "fw_minted",
		accountId: "accounts/a/users/u",
		expires: Date.parse("2026-12-12T17:31:32Z"),
	});
	await expect(signIn(token)).rejects.toThrow("missing expire_time");
});

it.each([
	["priority", 3, [{ usage: { prompt_tokens: 1_000_000 } }]],
	["default", 2, [{ usage: { prompt_tokens: 1_000_000 } }, { service_tier: "default" }]],
] as const)("records the routed model and bills the served tier: %s", async (tier, cost, frames) => {
	const chunks = [...frames, { choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] }];
	const result = await streamOpenAICompletions(
		{
			...auto,
			cost: { input: 2, output: 0, cacheRead: 0, cacheWrite: 0 },
			serviceTiers: ["priority"],
			serviceTierCost: { priority: 1.5 },
		},
		{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
		{
			apiKey: "fw",
			serviceTier: "priority",
			fetch: captureSseFetch(
				[],
				chunks.map(chunk => JSON.stringify({ id: "1", model: "glm-5p3", choices: [], ...chunk })),
			),
		},
	).result();
	expect(result).toMatchObject({ upstreamModel: "glm-5p3", serviceTier: tier });
	expect(result.usage.cost.total).toBeCloseTo(cost);
});

it("meters a pasted key by looking up the user it belongs to, pacing only the exact 5-hour window", async () => {
	const now = Date.now();
	const routes: Record<string, () => Response> = {
		"/verifyApiKey": () =>
			new Response(null, { headers: { "x-fireworks-account-id": "a", "x-fireworks-developer-email": "u@x.dev" } }),
		"/v1/accounts/a/users": () => Response.json({ users: [{ name: "accounts/a/users/u" }] }),
		"/v1/accounts/a/users/u/nexusPlanUsage": () =>
			Response.json({
				rollingWindow: { usedPercent: 40, endTime: new Date(now + 2 * 3_600_000).toISOString() },
				monthly: { usedPercent: 95, endTime: new Date(now + 20 * 86_400_000).toISOString() },
			}),
		"/v1/accounts/a/nexusPlans": () => Response.json({ nexusPlans: [{ state: "ACTIVE", level: "ULTRA" }] }),
	};
	const report = await defaultUsageProvider("fireworks-nexus")!.fetchUsage(
		{ provider: "fireworks-nexus", credential: { type: "api_key", apiKey: "fw" } },
		{ fetch: async input => routes[new URL(String(input)).pathname]?.() ?? new Response(null, { status: 404 }) },
	);
	if (!report) throw new Error("expected a usage report");
	expect(report.metadata?.subscriptionPlan).toBe("Ultra");
	expect(report.limits.map(limit => [limit.window?.id, limit.amount.used, limit.status])).toEqual([
		["5h", 40, "ok"],
		["monthly", 95, "warning"],
	]);
	// The API reports only when the month ends, not how long it is.
	expect(enrichReportWithPace(report, now).limits.map(limit => limit.pace !== undefined)).toEqual([true, false]);
});
