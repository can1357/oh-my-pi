import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import * as kimiOauth from "@oh-my-pi/pi-ai/registry/oauth/kimi";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const provider = "kimi-code";
const hour = 60 * 60_000;
const windowDurations = [
	["7d", 7 * 24 * hour],
	["5h", 5 * hour],
] as const;

function usage(accountId: string, fiveHour: number, weekly: number): UsageReport {
	const now = Date.now();
	const limits = windowDurations.map(([id, durationMs], index): UsageLimit => {
		const used = index === 0 ? weekly : fiveHour;
		const label = `${id} limit`;
		return {
			id: `${provider}:${id}`,
			label,
			scope: { provider, accountId, windowId: id, shared: true },
			window: { id, label, durationMs, resetsAt: now + durationMs },
			amount: { unit: "percent", usedFraction: used, remainingFraction: 1 - used },
			status: used >= 1 ? "exhausted" : used >= 0.9 ? "warning" : "ok",
		};
	});
	return { provider, fetchedAt: now, limits, metadata: { accountId } };
}

afterEach(() => vi.restoreAllMocks());

describe("AuthStorage Kimi OAuth ranking", () => {
	const byAccount = new Map<string, UsageReport>();
	const fixture = diskAuthFixture({
		usageProviderResolver: candidate =>
			candidate === provider
				? {
						id: provider,
						async fetchUsage({ credential }) {
							return byAccount.get(credential.accountId ?? "") ?? null;
						},
					}
				: undefined,
	});

	beforeEach(() => {
		byAccount.clear();
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials[provider] as OAuthCredentials | undefined;
			return credential ? { apiKey: credential.access, newCredentials: credential } : null;
		});
	});

	async function seed(...accounts: Array<[string, number, number]>) {
		for (const [account, fiveHour, weekly] of accounts) byAccount.set(account, usage(account, fiveHour, weekly));
		await fixture.auth.credentials.set(
			provider,
			accounts.map(([accountId]) => oauthCredential(accountId, { accountId })),
		);
	}

	test("new sessions choose the Kimi account with headroom in both quota windows", async () => {
		await seed(["loaded", 0.92, 0.8], ["fresh", 0.01, 0.02]);
		for (let i = 0; i < 20; i++)
			expect(await fixture.auth.keys.get(provider, `kimi-ranking-${i}`)).toBe("access-fresh");
	});

	test("blocks the exhausted Kimi account only until its 5h window resets", async () => {
		await seed(["exhausted", 1, 0.7], ["sibling", 0, 0]);
		const row = fixture.store
			.listAuthCredentials(provider)
			.find(({ credential }) => credential.type === "oauth" && credential.accountId === "exhausted");
		if (!row) throw new Error("Expected the exhausted Kimi account");
		const result = await fixture.auth.limits.markReached(provider, undefined, { credentialId: row.id });
		expect(result.switched).toBe(true);
		const resetAt = byAccount.get("exhausted")?.limits.find(limit => limit.window?.id === "5h")?.window?.resetsAt;
		expect(fixture.store.getCredentialBlock(row.id, "kimi-code:oauth", "")).toBe(resetAt);
	});
});

const issuedAt = 1_700_000_000_000;
const expirySkew = 5 * 60_000;

function stubRefresh(accessToken: string, refresh = "refresh-1") {
	vi.spyOn(kimiOauth, "getKimiCommonHeaders").mockReturnValue({
		"User-Agent": "KimiCLI/0.0.0",
		"X-Msh-Platform": "kimi_cli",
		"X-Msh-Version": "0.0.0",
		"X-Msh-Device-Name": "test",
		"X-Msh-Device-Model": "test",
		"X-Msh-Os-Version": "test",
		"X-Msh-Device-Id": "test",
	});
	const requests: URLSearchParams[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (_input: string | URL | Request, init?: RequestInit) => {
		requests.push(new URLSearchParams(String(init?.body)));
		return Response.json({ access_token: accessToken, refresh_token: refresh, expires_in: 3600 });
	}) as typeof fetch);
	return requests;
}

test("maps the JWT identity and schedules token expiry five minutes early", async () => {
	vi.spyOn(Date, "now").mockReturnValue(issuedAt);
	const claims = Buffer.from(JSON.stringify({ user_id: "kimi-user-42", sub: "kimi-user-42" })).toString("base64url");
	const access = `header.${claims}.signature`;
	const requests = stubRefresh(access);
	const refresh = getProviderDefinition(provider)?.refreshToken;
	if (!refresh) throw new Error("Expected registered Kimi refresh");
	expect(await refresh({ access: "access-0", refresh: "refresh-0", expires: issuedAt })).toMatchObject({
		access,
		refresh: "refresh-1",
		accountId: "kimi-user-42",
		expires: issuedAt + hour - expirySkew,
	});
	expect(requests.map(query => [query.get("grant_type"), query.get("refresh_token")])).toEqual([
		["refresh_token", "refresh-0"],
	]);
});

describe("Kimi OAuth refresh through AuthStorage", () => {
	const fixture = diskAuthFixture();
	test("refreshes and persists tokens while the stored credential is still nominally valid", async () => {
		const expires = issuedAt + hour - expirySkew;
		vi.spyOn(Date, "now").mockReturnValue(expires - 60_000);
		const requests = stubRefresh("access-refreshed", "refresh-refreshed");
		await fixture.auth.credentials.set(provider, [oauthCredential("stored", { expires })]);
		expect(await fixture.auth.keys.get(provider)).toBe("access-refreshed");
		expect(requests.map(query => [query.get("grant_type"), query.get("refresh_token")])).toEqual([
			["refresh_token", "refresh-stored"],
		]);
		expect(fixture.store.listAuthCredentials(provider).map(row => row.credential)).toMatchObject([
			{ type: "oauth", access: "access-refreshed", refresh: "refresh-refreshed" },
		]);
	});
});
