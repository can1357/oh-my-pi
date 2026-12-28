import { CredentialSources } from "../src/auth/sources";
import { describe, expect, test } from "bun:test";
import { withEnv } from "./helpers";
import { SqliteAuthCredentialStore } from "../src/auth-storage";
import { authFixture, oauthCredential } from "./helpers/uai1";

const SUPPRESS_ANTHROPIC_ENV = {
	ANTHROPIC_API_KEY: undefined,
	ANTHROPIC_OAUTH_TOKEN: undefined,
} as const;

describe("AuthStorage config-override apiKey", () => {
	const fixture = authFixture();

	async function seedOAuth(provider: string, access: string): Promise<void> {
		await fixture.auth.credentials.set(provider, [
			{
				type: "oauth",
				access,
				refresh: `${access}-refresh`,
				expires: Date.now() + 60 * 60_000,
			},
		]);
	}

	test("setConfigApiKey beats OAuth access token for getApiKey", async () => {
		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			await seedOAuth("anthropic", "oauth-from-broker");
			fixture.auth.keys.setConfig("anthropic", "gateway-bearer");

			expect(await fixture.auth.keys.get("anthropic")).toBe("gateway-bearer");
			expect(await fixture.auth.keys.peek("anthropic")).toBe("gateway-bearer");
		});
	});

	test("runtime override (--api-key) still beats setConfigApiKey", async () => {
		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			await seedOAuth("anthropic", "oauth-from-broker");
			fixture.auth.keys.setConfig("anthropic", "gateway-bearer");
			fixture.auth.keys.setRuntime("anthropic", "cli-flag-bearer");

			expect(await fixture.auth.keys.get("anthropic")).toBe("cli-flag-bearer");
		});
	});

	test("removeConfigApiKey restores OAuth resolution", async () => {
		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			await seedOAuth("anthropic", "oauth-from-broker");
			fixture.auth.keys.setConfig("anthropic", "gateway-bearer");
			expect(await fixture.auth.keys.get("anthropic")).toBe("gateway-bearer");

			fixture.auth.keys.removeConfig("anthropic");
			expect(await fixture.auth.keys.get("anthropic")).toBe("oauth-from-broker");
		});
	});

	test("clearConfigApiKeys drops every config override at once", async () => {
		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			await seedOAuth("anthropic", "oauth-anthropic");
			await seedOAuth("openai-codex", "oauth-codex");
			fixture.auth.keys.setConfig("anthropic", "gateway-bearer-A");
			fixture.auth.keys.setConfig("openai-codex", "gateway-bearer-B");

			fixture.auth.keys.clearConfig();

			expect(await fixture.auth.keys.get("anthropic")).toBe("oauth-anthropic");
			expect(await fixture.auth.keys.get("openai-codex")).toBe("oauth-codex");
		});
	});

	test("setConfigApiKey suppresses OAuth account_uuid attribution", async () => {
		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			await fixture.auth.credentials.set("anthropic", [
				{
					type: "oauth",
					access: "oauth-with-account",
					refresh: "r",
					expires: Date.now() + 60 * 60_000,
					accountId: "acc-123",
				},
			]);
			// Sanity: without override, accountId is exposed.
			expect(fixture.auth.oauth.identity("anthropic")?.accountId).toBe("acc-123");

			fixture.auth.keys.setConfig("anthropic", "gateway-bearer");
			// With an explicit config bearer in play, OAuth account attribution
			// must NOT leak — outbound auth is the gateway bearer, not OAuth.
			expect(fixture.auth.oauth.identity("anthropic")?.accountId).toBeUndefined();
		});
	});

	test("usage probes only the configured key when a stale login key is stored", async () => {
		const provider = "configured-usage";
		const probedKeys: string[] = [];
		await fixture.auth.credentials.set(provider, { type: "api_key", key: "sk-stale", source: "login" });
		fixture.auth.keys.setConfig(provider, "sk-configured");
		fixture.auth.usage.setProvider(provider, {
			id: provider,
			async fetchUsage({ credential }) {
				probedKeys.push(credential.apiKey ?? "");
				return {
					provider,
					fetchedAt: Date.now(),
					limits: [
						{ id: "quota", label: "Quota", scope: { provider }, amount: { usedFraction: 0.4, unit: "percent" } },
					],
				};
			},
		});

		const reports = await fixture.auth.usage.reports();
		expect(reports?.filter(report => report.provider === provider)).toHaveLength(1);
		expect(probedKeys).toEqual(["sk-configured"]);
	});

	test("describeCredentialSource reports config override", async () => {
		await withEnv(SUPPRESS_ANTHROPIC_ENV, async () => {
			await seedOAuth("anthropic", "oauth-from-broker");
			fixture.auth.keys.setConfig("anthropic", "gateway-bearer");
			expect(fixture.auth.keys.describe("anthropic")).toBe("config override (models.yml)");
		});
	});
});

test.each([
	["is no list", async () => 5 as never],
	["holds a null entry", async () => [null as never]],
	["holds a null credential", async () => [{ key: "a", credential: null as never }]],
])("a credential source whose listing %s lends nothing and rejects nothing", async (_label, list) => {
	const sources = new CredentialSources();
	try {
		sources.set("acme-lent", { list, fetch: async () => null });
		await sources.sync();
		expect(sources.active("acme-lent")).toEqual([]);
	} finally {
		sources.close();
	}
});

test("a login listed before a malformed entry is lent once the source lists it again", async () => {
	const valid = { key: "a", credential: { access: "token-a", expires: Date.now() + 3_600_000 } };
	let listing = [valid, null as never];
	const sources = new CredentialSources();
	let changes = 0;
	try {
		sources.onChange(() => changes++);
		sources.set("acme-lent", { list: async () => listing, fetch: async () => null });
		await sources.sync();
		expect(sources.active("acme-lent")).toEqual([]);
		expect(changes).toBe(0);
		listing = [valid];
		await sources.sync();
		expect(sources.active("acme-lent")).toHaveLength(1);
		expect(changes).toBe(1);
	} finally {
		sources.close();
	}
});

describe("a credential source that lists a malformed login", () => {
	const fixture = authFixture({ disk: true });

	test.each(["access", "accountId", "email", "orgId", "projectId"])(
		"with a numeric %s lends its other logins and leaves other providers' login changes working",
		async field => {
			const expires = Date.now() + 3_600_000;
			fixture.auth.credentials.setSource("acme-lent", {
				list: async () => [
					{ key: "bad", credential: { access: "token-bad", expires, [field]: 5 } },
					{ key: "good", credential: { access: "token-good", expires } },
				],
				fetch: async () => null,
			});
			const otherProcess = await SqliteAuthCredentialStore.open(fixture.dbPath);
			try {
				await otherProcess.upsertAuthCredential("anthropic", oauthCredential("added"));
			} finally {
				otherProcess.close();
			}
			await fixture.auth.credentials.revalidate();
			const held = fixture.auth.credentials.snapshot().credentials;
			expect(
				Object.fromEntries(
					held.map(({ provider, credential }) => [provider, credential.type === "oauth" && credential.access]),
				),
			).toEqual({ anthropic: "access-added", "acme-lent": "token-good" });
			expect(held).toHaveLength(2);
		},
	);
});
