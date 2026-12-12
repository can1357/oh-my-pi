import { describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import {
	type ApiKeyResolver,
	createAuthRetryKeyState,
	resolveApiKeyOnce,
	resolveNextAuthRetryKey,
} from "@oh-my-pi/pi-ai/auth-retry";
import * as oauthRegistry from "@oh-my-pi/pi-ai/registry/oauth";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { createBrokerAuthStorage } from "../../src/cli/auth-broker-cli";
import { createExactSecurityOAuthResolver, createSecurityAuthResolver, selectSecurityAuth } from "../../src/security";
import { AuthStorage, SqliteAuthCredentialStore } from "../../src/session/auth-storage";

function bundled(provider: string, id: string) {
	const value = getBundledModel(provider, id);
	if (!value) throw new Error(`Expected bundled model ${provider}/${id}`);
	return value;
}
const model = () => bundled("openai-codex", "gpt-5.6-sol");
const ACCOUNT = { provider: "openai-codex", credentialId: 42, accountId: "workspace-a" };
const NO_OAUTH = { oauth: { accounts: vi.fn(() => []) } } as unknown as AuthStorage;
const unauthorized = Object.assign(new Error("401 invalid_api_key"), { status: 401 });

/** An exact resolver over a storage whose `accessById` is `accessById`, pinned to `account`. */
function exactResolver(accessById: (...args: never[]) => unknown, account: Record<string, unknown> = ACCOUNT) {
	const authStorage = { oauth: { accessById } } as unknown as AuthStorage;
	return createExactSecurityOAuthResolver({ authStorage, account: account as typeof ACCOUNT });
}

describe("exact security OAuth resolver", () => {
	test("selects an explicit credential without account rotation", () => {
		const accounts = vi.fn(() => [
			{ credentialId: 11, position: 0, active: true, accountId: "workspace-a" },
			{ credentialId: 42, position: 1, active: false, accountId: "workspace-b" },
		]);
		const selected = selectSecurityAuth({ oauth: { accounts } } as unknown as AuthStorage, model(), 42, "session-a");
		expect(selected).toEqual({ provider: "openai-codex", credentialId: 42, accountId: "workspace-b" });
		expect(accounts).toHaveBeenCalledWith("openai-codex", "session-a");
	});

	test("plans provider-owned authentication for recognized Bedrock routes and rejects other routes", () => {
		for (const [provider, modelId, api] of [
			["amazon-bedrock", "us.anthropic.claude-opus-4-8", "bedrock-converse-stream"],
			["bedrock-mantle", "openai.gpt-5.6-terra", "openai-responses"],
		] as const) {
			expect(selectSecurityAuth(NO_OAUTH, bundled(provider, modelId))).toEqual({ provider, api });
		}
		expect(() => selectSecurityAuth(NO_OAUTH, { provider: "openai", api: "openai-responses" })).toThrow(
			"require a stored OAuth account",
		);
		expect(() => selectSecurityAuth(NO_OAUTH, { provider: "amazon-bedrock", api: "openai-responses" })).toThrow(
			"do not support provider authentication",
		);
	});

	test("provider-owned resolver stays within the pinned provider and API", () => {
		const bedrockModel = bundled("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		const providerResolver = vi.fn(() => "provider-owned");
		const resolver = createSecurityAuthResolver({
			authStorage: {} as unknown as AuthStorage,
			auth: { provider: bedrockModel.provider, api: bedrockModel.api },
			providerResolver,
		});
		expect(resolver(bedrockModel)).toBe("provider-owned");
		expect(() => resolver(bundled("bedrock-mantle", "openai.gpt-5.6-terra"))).toThrow("provider mismatch");
		expect(() => resolver({ ...bedrockModel, api: "openai-responses" })).toThrow("API mismatch");
		expect(providerResolver).toHaveBeenCalledTimes(1);
	});

	test("resolves and refreshes only the pinned durable row, never crossing its provider", async () => {
		// A structured-credential provider: the bearer wraps, and differs from, the access token.
		const accessById = vi.fn(
			async (_provider: string, credentialId: number, options?: { forceRefresh?: boolean }) => {
				const stage = options?.forceRefresh ? "refreshed" : "initial";
				return {
					ok: true as const,
					accessToken: `${stage}-access`,
					apiKey: `${stage}-key`,
					credentialId,
					accountId: "workspace-a",
				};
			},
		);
		const resolver = exactResolver(accessById);
		expect(() =>
			resolver({ ...model(), provider: "anthropic" } as unknown as Parameters<typeof resolver>[0]),
		).toThrow("provider mismatch");
		expect(accessById).not.toHaveBeenCalled();
		const exact = resolver(model()) as ApiKeyResolver;
		expect(await exact({ lastChance: false, error: undefined })).toEqual({
			apiKey: "initial-key",
			credentialId: 42,
			oauthAccess: "initial-access",
		});
		expect(await exact({ lastChance: false, error: unauthorized, previousKey: "initial-key" })).toEqual({
			apiKey: "refreshed-key",
			credentialId: 42,
			oauthAccess: "refreshed-access",
		});
		expect(await exact({ lastChance: true, error: unauthorized })).toBeUndefined();
		expect(accessById.mock.calls.map(call => call[1])).toEqual([42, 42]);
		// Broker auth recovery must name the access token the rejected bearer wrapped.
		expect(accessById.mock.calls[1]?.[2]).toMatchObject({
			forceRefresh: true,
			refreshReason: "auth-recovery",
			rejectedAccessToken: "initial-access",
		});
	});

	test.each([
		{ credentialId: 99 },
		{ accountId: "workspace-b" },
		{ email: "other@example.com" },
		{ orgId: "org-b" },
		{ orgName: "Workspace B" },
		{ accountId: undefined },
	])("fails closed when a durable account identity changes: %j", async mismatch => {
		const resolver = exactResolver(
			async () => ({
				ok: true as const,
				accessToken: "token",
				credentialId: 42,
				accountId: "workspace-a",
				email: "owner@example.com",
				orgId: "org-a",
				orgName: "Workspace A",
				...mismatch,
			}),
			{ ...ACCOUNT, email: "owner@example.com", organizationId: "org-a", organizationName: "Workspace A" },
		);
		const error = await Promise.resolve(
			(resolver(model()) as ApiKeyResolver)({ lastChance: false, error: undefined }),
		).then(
			() => undefined,
			(caught: unknown) => caught,
		);
		if (!(error instanceof Error)) throw new Error("expected identity mismatch");
		expect(error.message).toContain("identity mismatch");
		// A lost identity names neither the pinned nor the missing value.
		if ("accountId" in mismatch && mismatch.accountId === undefined) {
			expect(error.message).not.toContain("workspace-a");
			expect(error.message).not.toContain("undefined");
		}
	});

	test("a provider 401 reuses the auth broker's recent mint for the pinned row", async () => {
		const provider = "unit-security-broker-recovery";
		const sourceId = "security-auth-test";
		registerOAuthProvider({
			id: provider,
			name: "Security Broker Recovery Unit",
			sourceId,
			async login() {
				return { access: "login-access", refresh: "login-refresh", expires: Date.now() + 3_600_000 };
			},
		});
		// The broker's refresh handler exchanges tokens through the provider registry.
		let mints = 0;
		const exchange = vi
			.spyOn(oauthRegistry, "refreshOAuthToken")
			.mockImplementation(async (_provider, credential) => {
				mints += 1;
				return { ...credential, access: `access-${mints}`, expires: Date.now() + 3_600_000 };
			});
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "security-broker-recovery-"));
		const store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
		await store.saveOAuth(provider, {
			access: "access-0",
			refresh: "refresh-0",
			expires: Date.now() + 3_600_000,
			accountId: "workspace-a",
		});
		const brokerStorage = createBrokerAuthStorage(store);
		await brokerStorage.credentials.reload();
		const handle = startAuthBroker({
			storage: brokerStorage,
			bind: "127.0.0.1:0",
			bearerTokens: ["security-broker-token"],
			disableRefresher: true,
		});
		let remote: RemoteAuthCredentialStore | undefined;
		let clientStorage: AuthStorage | undefined;
		try {
			const client = new AuthBrokerClient({ url: handle.url, token: "security-broker-token" });
			const initial = await client.fetchSnapshot();
			if (initial.status !== 200) throw new Error("expected broker snapshot");
			const credentialId = initial.snapshot.credentials[0]!.id;
			// A generic refresh just minted this row on the broker.
			await client.refreshCredential(credentialId);
			const minted = await client.fetchSnapshot();
			if (minted.status !== 200) throw new Error("expected minted snapshot");
			remote = new RemoteAuthCredentialStore({ client, initialSnapshot: minted.snapshot, streamSnapshots: false });
			clientStorage = new AuthStorage(remote);
			await clientStorage.credentials.reload();
			const resolver = createExactSecurityOAuthResolver({
				authStorage: clientStorage,
				account: { provider, credentialId, accountId: "workspace-a" },
			});
			const exact = resolver({ ...model(), provider }) as ApiKeyResolver;
			expect(await exact({ lastChance: false, error: unauthorized })).toEqual({
				apiKey: "access-1",
				credentialId,
				oauthAccess: "access-1",
			});
			expect(mints).toBe(1);
			// Any other forced refresh still mints.
			const serverError = Object.assign(new Error("500 server_error"), { status: 500 });
			expect(await exact({ lastChance: false, error: serverError })).toEqual({
				apiKey: "access-2",
				credentialId,
				oauthAccess: "access-2",
			});
			expect(mints).toBe(2);
		} finally {
			clientStorage?.close();
			remote?.close();
			await handle.close();
			brokerStorage.close();
			store.close();
			exchange.mockRestore();
			unregisterOAuthProviders(sourceId);
			await removeWithRetries(tempDir);
		}
	});

	test("preserves credentialId and oauthAccess so account-bound Kilo 401 retry refreshes the pinned row", async () => {
		const accessById = vi.fn(
			async (_provider: string, credentialId: number, options?: { forceRefresh?: boolean }) => {
				const stage = options?.forceRefresh ? "refreshed" : "initial";
				return {
					ok: true as const,
					accessToken: `kilo-${stage}-access`,
					apiKey: `kilo-${stage}-bearer`,
					credentialId,
					accountId: "user-123",
				};
			},
		);
		const kiloAccount = { provider: "kilo", credentialId: 77, accountId: "user-123" };
		const resolver = exactResolver(accessById, kiloAccount);
		const exact = resolver({ ...model(), provider: "kilo" }) as ApiKeyResolver;

		let initialCredentialId: number | undefined;
		let initialOAuthAccess: string | undefined;
		const initialKey = await resolveApiKeyOnce(exact, undefined, resolved => {
			if (resolved && typeof resolved === "object") {
				initialCredentialId = resolved.credentialId;
				initialOAuthAccess = resolved.oauthAccess;
			}
		});
		expect(initialKey).toBe("kilo-initial-bearer");
		expect(initialCredentialId).toBe(77);
		expect(initialOAuthAccess).toBe("kilo-initial-access");

		const retryState = createAuthRetryKeyState(initialKey!);
		const refreshedKey = await resolveNextAuthRetryKey(retryState, exact, unauthorized, undefined, undefined, {
			provider: "kilo",
			exactCredentialId: initialCredentialId,
			rejectedAccessToken: initialOAuthAccess,
		});
		expect(refreshedKey).toBe("kilo-refreshed-bearer");
		expect(accessById).toHaveBeenCalledTimes(2);
		expect(accessById.mock.calls[1]?.[2]).toMatchObject({
			forceRefresh: true,
			refreshReason: "auth-recovery",
			rejectedAccessToken: "kilo-initial-access",
		});
	});
});
