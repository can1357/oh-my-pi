import { afterEach, describe, expect, it, vi } from "bun:test";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	type AuthCredential,
	type AuthCredentialStore,
	AuthStorage,
	type AuthStorageOptions,
	type CompletionProbe,
	type OAuthCredential,
	REMOTE_REFRESH_SENTINEL,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import { claudeUsageProvider } from "@oh-my-pi/pi-ai/usage/claude";
import { ollamaCloudUsageProvider } from "@oh-my-pi/pi-ai/usage/ollama";
import { TempDir } from "@oh-my-pi/pi-utils";
import { oauthCredential, seededAuthStore } from "./helpers/uai1";

function row(id: number, provider: string, credential: AuthCredential): StoredAuthCredential {
	return { id, provider, credential, disabledCause: null };
}

function claudeRow(id: number, email: string, overrides?: Partial<OAuthCredential>): StoredAuthCredential {
	return row(
		id,
		"anthropic",
		oauthCredential(id, { access: `oat-${id}`, accountId: `account-${id}`, email, ...overrides }),
	);
}

function report(provider = "anthropic", metadata?: UsageReport["metadata"]): UsageReport {
	return { provider, fetchedAt: Date.now(), limits: [], metadata };
}

describe("AuthStorage.health.check", () => {
	let storage: AuthStorage | undefined;
	afterEach(() => {
		storage?.close();
		storage = undefined;
		vi.restoreAllMocks();
	});

	async function open(
		rows: StoredAuthCredential[],
		options?: AuthStorageOptions,
		storeOverrides?: Partial<AuthCredentialStore>,
	): Promise<AuthStorage> {
		storage = new AuthStorage(seededAuthStore(rows, storeOverrides), {
			usageProviderResolver: provider => (provider === "anthropic" ? claudeUsageProvider : undefined),
			...options,
		});
		await storage.credentials.reload();
		return storage;
	}

	it("keeps order and distinguishes successful, failed, and empty usage probes", async () => {
		const auth = await open([
			claudeRow(1, "alpha@example.com"),
			claudeRow(2, "beta@example.com"),
			claudeRow(3, "gamma@example.com"),
		]);
		const healthy = report("anthropic", { email: "verified@example.com", accountId: "verified" });
		vi.spyOn(claudeUsageProvider, "fetchUsage").mockImplementation(async ({ credential }) => {
			if (credential.accessToken === "oat-1") return healthy;
			if (credential.accessToken === "oat-2") throw new Error("401 Invalid authentication credentials");
			return null;
		});
		const results = await auth.health.check();
		expect(results).toMatchObject([
			{
				id: 1,
				provider: "anthropic",
				type: "oauth",
				ok: true,
				email: "verified@example.com",
				accountId: "verified",
				report: healthy,
			},
			{
				id: 2,
				ok: false,
				email: "beta@example.com",
				accountId: "account-2",
				reason: "401 Invalid authentication credentials",
			},
			{ id: 3, ok: null, email: "gamma@example.com", reason: expect.stringContaining("no data") },
		]);
		expect(results[0].reason).toBeUndefined();
	});

	it("skips both probes when the credential cannot refresh", async () => {
		const refresh = vi
			.fn<NonNullable<AuthCredentialStore["refreshOAuthCredential"]>>()
			.mockRejectedValue(new Error("invalid_grant: refresh token revoked"));
		const auth = await open([claudeRow(3, "dave@example.com", { expires: Date.now() - 60_000 })], undefined, {
			refreshOAuthCredential: refresh,
		});
		const usage = vi.spyOn(claudeUsageProvider, "fetchUsage");
		const completionProbe = vi.fn<CompletionProbe>().mockResolvedValue({ ok: true });
		const [result] = await auth.health.check({ completionProbe });
		expect(result.ok).toBe(false);
		expect(result.reason).toMatch(/oauth refresh failed.*invalid_grant/);
		expect(result.completion).toBeUndefined();
		expect(usage).not.toHaveBeenCalled();
		expect(completionProbe).not.toHaveBeenCalled();
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("reports a definitively rejected refresh as failed and leaves the stored row active", async () => {
		await using temp = await TempDir.create("auth-health-refresh-");
		const store = await SqliteAuthCredentialStore.open(temp.join("agent.db"));
		await store.saveOAuth("anthropic", {
			access: "oat-expired",
			refresh: "refresh-revoked",
			expires: Date.now() - 60_000,
			accountId: "account-expired",
		});
		const credentialId = store.listAuthCredentials("anthropic")[0]!.id;
		const local = new AuthStorage(store, {
			refreshOAuthCredential: async () => {
				throw new Error(
					'anthropic token refresh failed: 400 {"error":"invalid_grant","error_description":"Refresh token not found or invalid"}',
				);
			},
		});
		try {
			await local.credentials.reload();
			const [result] = await local.health.check();
			expect(result).toMatchObject({ id: credentialId, ok: false });
			expect(result.reason).toMatch(/oauth refresh failed.*invalid_grant/);
			expect(store.listAuthCredentials("anthropic").map(entry => entry.id)).toEqual([credentialId]);
		} finally {
			local.close();
			store.close();
		}
	});

	it("never reports the probed credential bytes in a reason", async () => {
		const provider = "opencode-go";
		const auth = await open([row(22, provider, { type: "api_key", key: "ref:echo" })], {
			usageProviderResolver: () => ({
				id: provider,
				validatesCredentials: true,
				async fetchUsage({ credential }) {
					throw new Error(`401: key ${credential.apiKey} is invalid`);
				},
			}),
			configValueResolver: async config => (config === "ref:echo" ? "sk-echoed-secret-1234" : config),
		});
		const completionProbe = vi
			.fn<CompletionProbe>()
			.mockImplementation(async ({ credential }) => ({
				ok: false,
				reason: `rejected Bearer ${credential.type === "api_key" ? credential.apiKey : credential.accessToken}`,
			}));
		const [result] = await auth.health.check({ completionProbe });
		expect(result.reason).toBe("401: key [credential redacted] is invalid");
		expect(result.completion?.reason).toBe("rejected Bearer [credential redacted]");
		expect(JSON.stringify(result)).not.toContain("sk-echoed-secret-1234");
	});

	it.each([
		{ provider: "made-up-provider", usage: undefined, reason: "no usage probe configured" },
		{ provider: "ollama-cloud", usage: ollamaCloudUsageProvider, reason: "does not validate credentials" },
	])("only the completion probe can validate $provider", async ({ provider, usage, reason }) => {
		const auth = await open([row(11, provider, { type: "api_key", key: "sk-test-key" })], {
			usageProviderResolver: () => usage,
		});
		const completion = { ok: false, reason: "401 invalid_api_key" };
		const completionProbe = vi.fn<CompletionProbe>().mockResolvedValue(completion);
		const [result] = await auth.health.check({ completionProbe });
		expect(completionProbe).toHaveBeenCalledTimes(1);
		expect(completionProbe.mock.calls[0][0].credential).toEqual({ type: "api_key", apiKey: "sk-test-key" });
		expect(result).toMatchObject({
			id: 11,
			provider,
			type: "api_key",
			ok: null,
			reason: expect.stringContaining(reason),
			completion,
		});
		expect(result.report).toBeUndefined();
	});

	it("sends the refreshed bearer to the completion probe", async () => {
		const refreshed = oauthCredential("refreshed", { access: "oat-refreshed", email: "dave@example.com" });
		const refresh = vi.fn<NonNullable<AuthCredentialStore["refreshOAuthCredential"]>>().mockResolvedValue(refreshed);
		const auth = await open([claudeRow(3, "dave@example.com", { expires: Date.now() - 60_000 })], undefined, {
			refreshOAuthCredential: refresh,
		});
		vi.spyOn(claudeUsageProvider, "fetchUsage").mockResolvedValue(report());
		const completion = { ok: true, modelId: "test-probe-model", latencyMs: 42 };
		const completionProbe = vi.fn<CompletionProbe>().mockResolvedValue(completion);
		const [result] = await auth.health.check({ completionProbe });
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(completionProbe).toHaveBeenCalledTimes(1);
		expect(completionProbe.mock.calls[0][0]).toMatchObject({
			provider: "anthropic",
			credentialId: 3,
			credential: { type: "oauth", accessToken: "oat-refreshed", email: "dave@example.com" },
		});
		expect(result).toMatchObject({ ok: true, completion });
	});

	it("preserves the Copilot API endpoint through the usage refresh and write-back", async () => {
		const provider = "github-copilot";
		const apiEndpoint = "https://api.business.githubcopilot.com";
		const credential = oauthCredential("business", { expires: Date.now() - 60_000, apiEndpoint });
		const refresh = vi
			.fn<NonNullable<AuthCredentialStore["refreshOAuthCredential"]>>()
			.mockResolvedValue(oauthCredential("business-refreshed"));
		const update = vi.fn<AuthCredentialStore["updateAuthCredential"]>();
		const auth = await open(
			[row(8, provider, credential)],
			{
				usageProviderResolver: () => ({
					id: provider,
					async fetchUsage(params) {
						expect(params.credential.apiEndpoint).toBe(apiEndpoint);
						return report(provider);
					},
				}),
			},
			{ refreshOAuthCredential: refresh, updateAuthCredential: update },
		);
		const [result] = await auth.health.check();
		expect(result.ok).toBe(true);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(update.mock.calls).toEqual([
			[8, expect.objectContaining({ type: "oauth", access: "access-business-refreshed", apiEndpoint })],
		]);
	});

	it("captures completion exceptions independently of successful usage probes", async () => {
		const auth = await open([claudeRow(7, "frank@example.com")]);
		vi.spyOn(claudeUsageProvider, "fetchUsage").mockResolvedValue(report());
		const completionProbe = vi.fn<CompletionProbe>().mockRejectedValue(new Error("network ECONNRESET"));
		const [result] = await auth.health.check({ completionProbe });
		expect(result).toMatchObject({ ok: true, completion: { ok: false, reason: "network ECONNRESET" } });
	});

	it("marks broker-owned refresh and forwards its sentinel to the completion probe", async () => {
		const auth = await open([claudeRow(13, "remote@example.com", { refresh: REMOTE_REFRESH_SENTINEL })]);
		vi.spyOn(claudeUsageProvider, "fetchUsage").mockResolvedValue(report());
		const completionProbe = vi.fn<CompletionProbe>().mockResolvedValue({ ok: true });
		const [result] = await auth.health.check({ completionProbe });
		expect(result.remoteRefresh).toBe(true);
		expect(completionProbe.mock.calls[0][0].credential).toMatchObject({
			type: "oauth",
			refreshToken: REMOTE_REFRESH_SENTINEL,
			accessToken: "oat-13",
		});
	});

	it("probes the secret rather than the stored API key reference", async () => {
		const provider = "opencode-go";
		const seen: (string | undefined)[] = [];
		const auth = await open([row(21, provider, { type: "api_key", key: "ref:opencode" })], {
			usageProviderResolver: () => ({
				id: provider,
				validatesCredentials: true,
				async fetchUsage({ credential }) {
					seen.push(credential.apiKey);
					return report(provider);
				},
			}),
			configValueResolver: async config => (config === "ref:opencode" ? "sk-resolved-secret" : config),
		});
		const [result] = await auth.health.check();
		expect(seen).toEqual(["sk-resolved-secret"]);
		expect(result.ok).toBe(true);
	});

	it("excludes providers from both results and probes", async () => {
		const auth = await open([
			claudeRow(1, "alice@example.com"),
			row(9, "openrouter", { type: "api_key", key: "sk-or-test" }),
		]);
		vi.spyOn(claudeUsageProvider, "fetchUsage").mockResolvedValue(report());
		const completionProbe = vi.fn<CompletionProbe>().mockResolvedValue({ ok: true });
		const results = await auth.health.check({ completionProbe, excludeProviders: new Set(["openrouter"]) });
		expect(results.map(result => result.provider)).toEqual(["anthropic"]);
		expect(completionProbe.mock.calls.map(([input]) => input.provider)).toEqual(["anthropic"]);
	});
});
