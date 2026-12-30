import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";

import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import * as devinCliModule from "@oh-my-pi/pi-ai/registry/oauth/devin-cli";
import { serializeAlibabaTokenPlanCredential } from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";
import { withEnv } from "./helpers";
import { diskAuthFixture } from "./helpers/uai1";

function countCredentialRows(dbPath: string, provider: string): number {
	using db = new Database(dbPath, { readonly: true });
	const row = db.query("SELECT COUNT(*) AS count FROM auth_credentials WHERE provider = ?").get(provider) as
		| { count?: number }
		| undefined;
	return row?.count ?? 0;
}

function countCredentialRowsByDisabledState(dbPath: string, provider: string, disabled: boolean): number {
	const disabledClause = disabled ? "IS NOT NULL" : "IS NULL";
	using db = new Database(dbPath, { readonly: true });
	const row = db
		.query(`SELECT COUNT(*) AS count FROM auth_credentials WHERE provider = ? AND disabled_cause ${disabledClause}`)
		.get(provider) as { count?: number } | undefined;
	return row?.count ?? 0;
}

describe("AuthStorage api-key login upsert", () => {
	// Most tests neutralize the env leg so ambient shell / ~/.env keys cannot
	// hide the stored credential behavior under test. Login-persisted API keys
	// have their own precedence coverage below.
	const fixture = diskAuthFixture();
	// Prevent ambient environment keys from hiding stored-credential behavior.
	let getEnvApiKeySpy: Mock<typeof envApiKey.getEnvApiKey>;
	beforeEach(() => {
		getEnvApiKeySpy = vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	});
	afterEach(() => vi.restoreAllMocks());

	it("saves Team scope only on the Z.AI key being logged in and clears it on personal re-login", async () => {
		const login = (key: string, orgId?: string, projectId?: string) =>
			withEnv({ ZAI_ORGANIZATION_ID: orgId, ZAI_PROJECT_ID: projectId }, async () => {
				await fixture.auth.oauth.login("zai", {
					onAuth: () => {},
					onPrompt: async () => key,
					fetch: async () => Response.json({ choices: [] }),
				});
			});
		await login("personal-test-key");
		await login("team-test-key", "org", "team");
		const stored = () => fixture.store.listAuthCredentials("zai").map(row => row.credential);
		expect(stored()).toEqual(
			expect.arrayContaining([
				{ type: "api_key", key: "personal-test-key", source: "login" },
				{ type: "api_key", key: "team-test-key", source: "login", zaiTeam: { orgId: "org", projectId: "team" } },
			]),
		);
		await expect(login("team-test-key", "org")).rejects.toThrow("ZAI_PROJECT_ID");
		expect(stored()).toContainEqual(expect.objectContaining({ zaiTeam: { orgId: "org", projectId: "team" } }));
		await login("team-test-key");
		expect(stored()).toHaveLength(2);
		expect(stored()).toContainEqual({ type: "api_key", key: "team-test-key", source: "login" });
	});

	it("reuses the stored api-key row when re-login returns the same key", async () => {
		const controller = {
			onAuth: () => {},
			onPrompt: async () => "same-kagi-key",
		};

		await fixture.auth.oauth.login("kagi", controller);
		await fixture.auth.oauth.login("kagi", controller);

		expect(countCredentialRows(fixture.dbPath, "kagi")).toBe(1);
		const credentials = fixture.store.listAuthCredentials("kagi");
		expect(credentials).toHaveLength(1);
		const [stored] = credentials;
		expect(stored?.credential.type).toBe("api_key");
		if (stored?.credential.type !== "api_key") {
			throw new Error("expected stored api-key credential");
		}
		expect(stored.credential.key).toBe("same-kagi-key");
		expect(fixture.store.getApiKey("kagi")).toBe("same-kagi-key");
		expect(await fixture.auth.keys.get("kagi", "session-kagi-relogin")).toBe("same-kagi-key");
	});

	it("appends a different api-key row when re-login returns a new key", async () => {
		const keys = ["first-kagi-key", "second-kagi-key"];
		const controller = {
			onAuth: () => {},
			onPrompt: async () => keys.shift() ?? "",
		};

		await fixture.auth.oauth.login("kagi", controller);
		await fixture.auth.oauth.login("kagi", controller);

		expect(countCredentialRows(fixture.dbPath, "kagi")).toBe(2);
		expect(countCredentialRowsByDisabledState(fixture.dbPath, "kagi", false)).toBe(2);
		expect(countCredentialRowsByDisabledState(fixture.dbPath, "kagi", true)).toBe(0);

		const credentials = fixture.store.listAuthCredentials("kagi");
		expect(credentials.map(entry => entry.credential)).toEqual([
			{ type: "api_key", key: "first-kagi-key", source: "login" },
			{ type: "api_key", key: "second-kagi-key", source: "login" },
		]);
		const rotatedKeys = [await fixture.auth.keys.get("kagi"), await fixture.auth.keys.get("kagi")].sort();
		expect(rotatedKeys).toEqual(["first-kagi-key", "second-kagi-key"]);
	});

	it("stores an API-key login under the rule's store-as provider, not the auth id", async () => {
		vi.spyOn(devinCliModule, "loginDevinCliHook").mockResolvedValue("sk-ws-01-adopted");

		await fixture.auth.oauth.login("devin-cli", { onAuth: () => {}, onPrompt: async () => "" });

		expect(countCredentialRows(fixture.dbPath, "devin-cli")).toBe(0);
		expect(fixture.store.listAuthCredentials("devin").map(entry => entry.credential)).toEqual([
			{ type: "api_key", key: "sk-ws-01-adopted", source: "login" },
		]);
	});

	it("replaces Token Plan Cookies by API-token identity without collapsing different tokens", async () => {
		const firstToken = "sk-sp-first";
		const secondToken = "sk-sp-second";

		await fixture.store.upsertAuthCredential("alibaba-token-plan", {
			type: "api_key",
			key: serializeAlibabaTokenPlanCredential(firstToken, "session=old"),
			source: "login",
		});
		await fixture.store.upsertAuthCredential("alibaba-token-plan", {
			type: "api_key",
			key: serializeAlibabaTokenPlanCredential(firstToken, "session=fresh"),
			source: "login",
		});
		await fixture.store.upsertAuthCredential("alibaba-token-plan", {
			type: "api_key",
			key: serializeAlibabaTokenPlanCredential(secondToken, "session=second"),
			source: "login",
		});

		expect(fixture.store.listAuthCredentials("alibaba-token-plan").map(entry => entry.credential)).toEqual([
			{
				type: "api_key",
				key: serializeAlibabaTokenPlanCredential(firstToken, "session=fresh"),
				source: "login",
			},
			{
				type: "api_key",
				key: serializeAlibabaTokenPlanCredential(secondToken, "session=second"),
				source: "login",
			},
		]);

		await fixture.store.upsertAuthCredential("alibaba-token-plan", {
			type: "api_key",
			key: firstToken,
			source: "login",
		});
		expect(fixture.store.listAuthCredentials("alibaba-token-plan").map(entry => entry.credential)).toEqual([
			{ type: "api_key", key: firstToken, source: "login" },
			{
				type: "api_key",
				key: serializeAlibabaTokenPlanCredential(secondToken, "session=second"),
				source: "login",
			},
		]);
	});

	it("hard-deletes superseded api-key rows when a different key replaces them", async () => {
		await fixture.store.saveApiKey("kagi", "old-key-123");
		await fixture.store.saveApiKey("kagi", "new-key-456");

		expect(countCredentialRows(fixture.dbPath, "kagi")).toBe(1);
		expect(countCredentialRowsByDisabledState(fixture.dbPath, "kagi", false)).toBe(1);
		expect(countCredentialRowsByDisabledState(fixture.dbPath, "kagi", true)).toBe(0);
		expect(fixture.store.getApiKey("kagi")).toBe("new-key-456");
	});

	it("reuses the stored api-key row when ollama-cloud re-login returns the same key", async () => {
		const controller = {
			onAuth: () => {},
			onPrompt: async () => "same-ollama-cloud-key",
		};

		await fixture.auth.oauth.login("ollama-cloud", controller);
		await fixture.auth.oauth.login("ollama-cloud", controller);

		expect(countCredentialRows(fixture.dbPath, "ollama-cloud")).toBe(1);
		const credentials = fixture.store.listAuthCredentials("ollama-cloud");
		expect(credentials).toHaveLength(1);
		const [stored] = credentials;
		expect(stored?.credential.type).toBe("api_key");
		if (stored?.credential.type !== "api_key") {
			throw new Error("expected stored api-key credential");
		}
		expect(stored.credential.key).toBe("same-ollama-cloud-key");
		expect(fixture.store.getApiKey("ollama-cloud")).toBe("same-ollama-cloud-key");
		expect(await fixture.auth.keys.get("ollama-cloud", "session-ollama-cloud-relogin")).toBe("same-ollama-cloud-key");
	});

	it("stores DeepSeek login credentials as a reusable api-key credential", async () => {
		const controller = {
			onAuth: () => {},
			onPrompt: async () => "same-deepseek-key",
			fetch: async () => Response.json({ object: "list", data: [] }),
		};

		await fixture.auth.oauth.login("deepseek", controller);
		await fixture.auth.oauth.login("deepseek", controller);

		expect(countCredentialRows(fixture.dbPath, "deepseek")).toBe(1);
		const credentials = fixture.store.listAuthCredentials("deepseek");
		expect(credentials).toHaveLength(1);
		const [stored] = credentials;
		expect(stored?.credential.type).toBe("api_key");
		if (stored?.credential.type !== "api_key") {
			throw new Error("expected stored api-key credential");
		}
		expect(stored.credential.key).toBe("same-deepseek-key");
		expect(fixture.store.getApiKey("deepseek")).toBe("same-deepseek-key");
		expect(await fixture.auth.keys.get("deepseek", "session-deepseek-relogin")).toBe("same-deepseek-key");
	});

	it("offers Gemini API-key login and stores the pasted key for google", async () => {
		expect(getOAuthProviders().find(provider => provider.id === "google")?.available).toBe(true);
		await fixture.auth.oauth.login("google", { onAuth: () => {}, onPrompt: async () => "  AIza-gemini-key  " });

		expect(fixture.store.listAuthCredentials("google").map(entry => entry.credential)).toEqual([
			{ type: "api_key", key: "AIza-gemini-key", source: "login" },
		]);
		expect(await fixture.auth.keys.get("google", "session-gemini")).toBe("AIza-gemini-key");
	});

	it("uses a fresh OpenCode Go login over an existing env fallback", async () => {
		getEnvApiKeySpy.mockImplementation(provider => (provider === "opencode-go" ? "old-opencode-key" : undefined));

		await fixture.auth.oauth.login("opencode-go", {
			onAuth: () => {},
			onPrompt: async () => "new-opencode-key",
		});

		expect(await fixture.auth.keys.get("opencode-go", "session-opencode-go-login")).toBe("new-opencode-key");
		expect(await fixture.auth.keys.peek("opencode-go")).toBe("new-opencode-key");
	});
});
