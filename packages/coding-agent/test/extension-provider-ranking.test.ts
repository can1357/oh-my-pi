import { afterEach, expect, test } from "bun:test";
import {
	type AuthCredential,
	AuthStorage,
	type CredentialRankingStrategy,
	type UsageProvider,
	type UsageReport,
} from "@oh-my-pi/pi-ai";
import { unregisterOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import { ModelRegistry } from "../src/config/model-registry";

const PROVIDER = "acme-ranked";
const HOUR_MS = 60 * 60 * 1000;

function login(accountId: string): AuthCredential {
	return {
		type: "oauth",
		access: `access-${accountId}`,
		refresh: `refresh-${accountId}`,
		expires: Date.now() + HOUR_MS,
		accountId,
	};
}

/** One 5-hour window per account: `spent` has used all of it, every other account a tenth. */
function report(accountId: string): UsageReport {
	const usedFraction = accountId === "spent" ? 1 : 0.1;
	return {
		provider: PROVIDER,
		fetchedAt: Date.now(),
		metadata: { accountId },
		limits: [
			{
				id: "5h",
				label: "5 Hour",
				scope: { provider: PROVIDER },
				window: { id: "5h", label: "5 Hour", resetsAt: Date.now() + HOUR_MS },
				amount: { usedFraction, unit: "percent" },
				status: usedFraction >= 1 ? "exhausted" : "ok",
			},
		],
	};
}

const usage: UsageProvider = {
	id: PROVIDER,
	fetchUsage: async params => report(params.credential.accountId ?? ""),
};

const ranking: CredentialRankingStrategy = {
	findWindowLimits: usageReport => ({ primary: usageReport.limits[0] }),
	windowDefaults: { primaryMs: 5 * HOUR_MS, secondaryMs: 7 * 24 * HOUR_MS },
};

afterEach(() => unregisterOAuthProvider(PROVIDER));

test("an extension provider's ranking steers credential selection away from a spent account", async () => {
	const storage = await AuthStorage.create(":memory:");
	try {
		// Unranked selection serves the spent account, the last one stored.
		await storage.credentials.set(PROVIDER, [login("fresh"), login("spent")]);
		new ModelRegistry(storage).registerProvider(PROVIDER, {
			baseUrl: "http://127.0.0.1:9/v1",
			api: "openai-completions",
			oauth: {
				name: "Acme",
				login: async () => {
					throw new Error("no login in tests");
				},
			},
			usage,
			ranking,
			models: [
				{
					id: "acme-chat",
					name: "Acme Chat",
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128_000,
					maxTokens: 4096,
				},
			],
		});

		expect(await storage.keys.get(PROVIDER, "session-ranked", { modelId: "acme-chat" })).toBe("access-fresh");
	} finally {
		storage.close();
	}
});
