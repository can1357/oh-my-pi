import { expect, test, vi } from "bun:test";
import { AuthStorage, REMOTE_REFRESH_SENTINEL } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, RemoteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import { startGateway } from "./helpers/tai7";

test("excluded providers stay out of usage and credential health", async () => {
	const brokerClient = new AuthBrokerClient({ url: "http://127.0.0.1:9", token: "unused" });
	const now = Date.now();
	const oauth = (email: string) => ({
		type: "oauth" as const,
		access: `access-${email}`,
		refresh: REMOTE_REFRESH_SENTINEL,
		expires: now + 120_000,
		email,
	});
	const reports: UsageReport[] = [
		{ provider: "anthropic", fetchedAt: now, limits: [], metadata: { email: "friend@example.com" } },
		{ provider: "devin", fetchedAt: now, limits: [], metadata: { email: "owner@example.com" } },
	];
	const fetchUsage = vi.spyOn(brokerClient, "fetchUsage").mockResolvedValue({ generatedAt: now, reports });
	const credentials = [
		["anthropic", oauth("friend@example.com"), "email:friend@example.com"],
		["devin", oauth("owner@example.com"), "email:owner@example.com"],
		["openrouter", { type: "api_key" as const, key: "owner-key" }, null],
	] as const;
	const store = new RemoteAuthCredentialStore({
		client: brokerClient,
		streamSnapshots: false,
		initialSnapshot: {
			generation: 1,
			generatedAt: now,
			serverNowMs: now,
			refresher: { enabled: false, intervalMs: 0, skewMs: 0, nextSweepInMs: Number.MAX_SAFE_INTEGER },
			credentials: credentials.map(([provider, credential, identityKey], i) => ({
				id: i + 1,
				provider,
				credential,
				identityKey,
				rotatesInMs: null,
			})),
		},
	});
	const storage = new AuthStorage(store, { usageProviderResolver: () => undefined });
	await storage.credentials.reload();
	await using gw = await startGateway({
		storage,
		bearerTokens: [],
		excludeProviders: new Set(["devin", "openrouter"]),
	});
	try {
		const usage = (await (await fetch(`${gw.url}/v1/usage`)).json()) as { reports: UsageReport[] };
		expect(usage.reports.map(report => report.metadata?.email)).toEqual(["friend@example.com"]);
		const check = (await (await fetch(`${gw.url}/v1/credentials/check`)).json()) as {
			credentials: { id: number; provider: string }[];
		};
		expect(check.credentials.map(row => [row.id, row.provider])).toEqual([[1, "anthropic"]]);
	} finally {
		fetchUsage.mockRestore();
	}
});
