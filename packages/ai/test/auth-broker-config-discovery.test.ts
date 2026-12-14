import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { discoverAuthStorage, loadAuthAccountPolicyConfig, resolveAuthBrokerConfig } from "@oh-my-pi/pi-ai/auth-broker";
import { writeAuthBrokerSnapshotCache } from "@oh-my-pi/pi-ai/auth-broker/snapshot-cache";
import { type AuthAccountPolicies, DEFAULT_USAGE_RESERVE_PCT } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import {
	activeChatGPTRegistration,
	saveChatGPTRegistration,
	selectChatGPTRegistration,
} from "@oh-my-pi/pi-ai/oauth/openai-chatgpt-state";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const BROKER_ENV_KEYS = [
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	"OMP_AUTH_ENCRYPT",
];
const EMPTY_POLICY_CONFIG = { accountPolicies: [], defaultReservePct: DEFAULT_USAGE_RESERVE_PCT };

/** YAML is a JSON superset, so policy fixtures are written as JSON. */
const policiesYaml = (accountPolicies: unknown, extra: object = {}) =>
	JSON.stringify({ auth: { accountPolicies }, ...extra });
/** One openai-codex policy with `fields` overriding its defaults. */
const policyYaml = (fields: object) =>
	policiesYaml([{ provider: "openai-codex", account: { email: "preferred@example.com" }, ...fields }]);
const P0 = "auth.accountPolicies[0]";

describe("resolveAuthBrokerConfig config discovery", () => {
	let temp: TempDir;
	let agentDir = "";
	let savedEnv: Record<string, string | undefined> = {};
	const writeConfig = (content: string) => Bun.write(path.join(agentDir, "config.yml"), content);

	beforeEach(async () => {
		temp = await TempDir.create("pi-ai-auth-broker-config-");
		agentDir = temp.path();
		savedEnv = Object.fromEntries(BROKER_ENV_KEYS.map(key => [key, Bun.env[key]]));
		for (const key of BROKER_ENV_KEYS) delete Bun.env[key];
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete Bun.env[key];
			else Bun.env[key] = value;
		}
		await temp.remove();
	});

	test("reads config.yaml when config.yml is absent and prefers config.yml when both exist", async () => {
		await Bun.write(path.join(agentDir, "config.yaml"), "auth.broker.url: https://a.example\nauth.broker.token: a\n");
		expect(await resolveAuthBrokerConfig({ agentDir })).toEqual({ url: "https://a.example", token: "a" });
		await writeConfig("auth.broker.url: https://b.example\nauth.broker.token: b\n");
		expect(await resolveAuthBrokerConfig({ agentDir })).toEqual({ url: "https://b.example", token: "b" });
	});

	test("shares one main config read across broker resolution, policies and encryption", async () => {
		await writeConfig(
			JSON.stringify({
				auth: {
					broker: { url: "!no-broker", token: "!must-not-run" },
					accountPolicies: [{ provider: "openai-codex", account: { accountId: "preferred" }, priority: 40 }],
					encrypt: false,
				},
			}),
		);
		const resolver = vi.fn(async (_config: string) => {
			// Further main-config reads would now fail instead of seeing the initial policy.
			await writeConfig("auth: [");
			return undefined;
		});
		const storage = await discoverAuthStorage({ agentDir, configValueResolver: resolver });
		try {
			expect(resolver.mock.calls).toEqual([["!no-broker"]]);
			expect(storage.oauth.policy("openai-codex", { accountId: "preferred" })?.priority).toBe(40);
		} finally {
			storage.close();
		}
	});

	test("never evaluates configured values masked by env", async () => {
		await withEnv({ OMP_AUTH_BROKER_TOKEN: "env-token" }, async () => {
			const resolver = vi.fn(async (_config: string) => "https://resolved.example");
			const persistedSettings = { url: "!url", token: "!must-not-run" };
			expect(await resolveAuthBrokerConfig({ agentDir, persistedSettings, configValueResolver: resolver })).toEqual({
				url: "https://resolved.example",
				token: "env-token",
			});
			expect(resolver.mock.calls).toEqual([["!url"]]);
		});
	});

	test("loads account policy config with the configured or default global reserve", async () => {
		const accountPolicies = [
			{ provider: "anthropic", account: { email: "policy@example.com" }, reservePct: 25, reclaimAbovePct: 60 },
		] satisfies AuthAccountPolicies;
		await writeConfig(policiesYaml(accountPolicies, { retry: { usageReservePct: 17 } }));
		expect(await loadAuthAccountPolicyConfig({ agentDir })).toEqual({ accountPolicies, defaultReservePct: 17 });

		await writeConfig("auth: {}\n");
		expect(await loadAuthAccountPolicyConfig({ agentDir })).toEqual(EMPTY_POLICY_CONFIG);
	});

	test.each(["", "# nothing configured yet\n"])("treats config.yml %j as no configuration", async content => {
		await writeConfig(content);
		expect(await resolveAuthBrokerConfig({ agentDir })).toBeNull();
		expect(await loadAuthAccountPolicyConfig({ agentDir })).toEqual(EMPTY_POLICY_CONFIG);
	});

	test("strictly validates effective policy overrides without parsing superseded main-config values", async () => {
		await writeConfig("auth:\n  accountPolicies: null\n");
		const discover = (accountPolicies: AuthAccountPolicies, defaultReservePct: number) =>
			discoverAuthStorage({ agentDir, accountPolicies, authStorageOptions: { defaultReservePct } });
		const unknownField = [{ provider: "openai-codex", account: { email: "p@example.com" }, reservePercent: 25 }];
		(await discover([], 17)).close();
		await expect(discover(unknownField, 17)).rejects.toThrow(`${P0} has unknown fields: reservePercent`);
		await expect(discover([], Number.NaN)).rejects.toThrow("retry.usageReservePct must be a finite number");
	});

	test("applies selector-list account priority from config.yml during credential selection", async () => {
		await writeConfig(
			policiesYaml([
				{ provider: "openai-codex", account: { email: "a@example.com", accountId: "a" }, priority: 100 },
				{ provider: "openai-codex", account: { accountId: "b" }, priority: 10 },
			]),
		);
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (_provider, credentials) => {
			const credential = credentials["openai-codex"];
			return credential ? { apiKey: credential.access, newCredentials: credential } : null;
		});
		const oauth = (name: string) => ({
			type: "oauth" as const,
			access: `${name}-access`,
			refresh: `${name}-refresh`,
			expires: Date.now() + 60 * 60_000,
			accountId: name,
			email: `${name}@example.com`,
		});
		const storage = await discoverAuthStorage({ agentDir });
		try {
			await storage.credentials.set("openai-codex", [oauth("a"), oauth("b")]);
			expect((await storage.oauth.access("openai-codex", "fresh-session"))?.email).toBe("a@example.com");
		} finally {
			storage.close();
		}
	});

	test("isolates ChatGPT account selection and sign-out between discovered profiles", async () => {
		const firstDir = path.join(agentDir, "first");
		const secondDir = path.join(agentDir, "second");
		const first = await discoverAuthStorage({ agentDir: firstDir });
		const second = await discoverAuthStorage({ agentDir: secondDir });
		const provider = "openai-chatgpt";
		const credential = (subject: string) => ({
			type: "oauth" as const,
			access: `access-${subject}`,
			refresh: `refresh-${subject}`,
			expires: Date.now() + 3_600_000,
			clientId: `client-${subject}`,
			issuer: "https://auth.openai.com",
			subject,
		});
		const a = credential("a");
		const b = credential("b");
		const revoke = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
		try {
			await first.credentials.set(provider, [a, b]);
			await second.credentials.set(provider, [a, b]);
			for (const dir of [firstDir, secondDir]) {
				await saveChatGPTRegistration(a, dir);
				await saveChatGPTRegistration(b, dir);
			}
			await selectChatGPTRegistration(a, firstDir);
			await selectChatGPTRegistration(b, secondDir);
			expect((await first.oauth.access(provider))?.accessToken).toBe(a.access);
			expect((await second.oauth.access(provider))?.accessToken).toBe(b.access);
			const account = first.oauth.accounts(provider).find(entry => entry.active);
			expect(account).toBeDefined();
			await first.oauth.signOut(provider, account!.credentialId);
			expect(activeChatGPTRegistration(firstDir)).toBeUndefined();
			expect(activeChatGPTRegistration(secondDir)?.clientId).toBe(b.clientId);
			expect((await second.oauth.access(provider))?.accessToken).toBe(b.access);
		} finally {
			revoke.mockRestore();
			first.close();
			second.close();
		}
	});

	test("native ChatGPT grant ownership cannot be replaced by an extension", async () => {
		const credential = { access: "native", refresh: "refresh", expires: Date.now() + 60_000 };
		const extension = {
			id: "openai-chatgpt",
			name: "Shadow",
			sourceId: "profile-shadow-test",
			login: async () => credential,
			refreshToken: async () => ({ ...credential, access: "shadow" }),
			getApiKey: () => "shadow",
		};
		expect(() => oauthUtils.registerOAuthProvider(extension)).toThrow("reserved");
		expect(oauthUtils.getOAuthProvider(extension.id)).toBeUndefined();
		expect((await oauthUtils.getOAuthApiKey(extension.id, { [extension.id]: credential }))?.apiKey).toBe("native");
		await expect(oauthUtils.refreshProviderOAuthToken(extension.id, credential)).rejects.toThrow(
			"credential is incomplete",
		);
		const other = { ...extension, id: "profile-shadow-other" };
		try {
			oauthUtils.registerOAuthProvider(other);
			expect(oauthUtils.getOAuthProvider(other.id)?.getApiKey?.(credential)).toBe("shadow");
			expect((await oauthUtils.refreshProviderOAuthToken(other.id, credential)).access).toBe("shadow");
		} finally {
			oauthUtils.unregisterOAuthProviders(extension.sourceId);
		}
	});

	test.each([
		["auth: [", "contains invalid YAML"],
		["[]\n", "must contain a YAML object"],
		[policiesYaml(null), "auth.accountPolicies must be an array"],
		[policiesYaml({ "openai-codex": {} }), "auth.accountPolicies must be an array"],
		[
			policyYaml({ account: { orgId: "org-only" } }),
			`${P0}.account must include at least one of email, accountId, or projectId`,
		],
		[
			policyYaml({ account: { email: "a@example.com", tenantId: "x" } }),
			`${P0}.account has unknown fields: tenantId`,
		],
		[policyYaml({ reservePct: 101 }), `${P0}.reservePct must be between 0 and 100`],
		[policyYaml({ reclaimAbovePct: "high" }), `${P0}.reclaimAbovePct must be a finite number`],
		[policyYaml({ provider: " openai-codex" }), `${P0}.provider must not contain surrounding whitespace`],
		["retry:\n  usageReservePct: .inf\n", "retry.usageReservePct must be a finite number"],
	])("rejects malformed account policy config %#: %s", async (yaml, error) => {
		await writeConfig(yaml);
		await expect(loadAuthAccountPolicyConfig({ agentDir })).rejects.toThrow(error);
	});

	test("starts from a fresh snapshot cache while an unreachable broker revalidates in background", async () => {
		const token = "cached-token";
		const url = "http://127.0.0.1:1";
		const cachePath = temp.join("snapshot.enc");
		const now = Date.now();
		await writeAuthBrokerSnapshotCache({
			path: cachePath,
			token,
			url,
			snapshot: {
				generation: 3,
				generatedAt: now,
				serverNowMs: now,
				refresher: { enabled: true, intervalMs: 60_000, skewMs: 300_000, nextSweepInMs: 10_000 },
				credentials: [
					{
						id: 1,
						provider: "anthropic",
						credential: { type: "api_key", key: "cached-key" },
						identityKey: null,
						rotatesInMs: null,
					},
				],
			},
		});
		await withEnv({ OMP_AUTH_BROKER_URL: url, OMP_AUTH_BROKER_TOKEN: token }, async () => {
			const storage = await discoverAuthStorage({ agentDir, cachePath });
			try {
				expect(storage.keys.source("anthropic")).not.toBeUndefined();
			} finally {
				storage.close();
			}
		});
	});

	test("rejects unreadable or malformed account-pool files before connecting", async () => {
		const poolPath = temp.join("account-pool.json");
		const brokerEnv = {
			OMP_AUTH_BROKER_URL: "http://127.0.0.1:1",
			OMP_AUTH_BROKER_TOKEN: "test-token",
			OMP_AUTH_BROKER_ACCOUNT_POOL_FILE: poolPath,
		};
		await withEnv(brokerEnv, async () => {
			await expect(discoverAuthStorage({ agentDir })).rejects.toThrow(
				"Unable to read OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
			);
			for (const [content, expectedError] of [
				["[]", "must contain a JSON object"],
				['{"anthropic":"email:a@example.com"}', "must be an array of identity keys"],
				['{"anthropic":[42]}', "contains an invalid identity key"],
				['{" anthropic":["email:a@example.com"]}', "provider id with surrounding whitespace"],
				['{"anthropic":[" email:a@example.com"]}', "identity key with surrounding whitespace"],
			]) {
				await Bun.write(poolPath, content);
				await expect(discoverAuthStorage({ agentDir })).rejects.toThrow(expectedError);
			}
		});
	});
});
