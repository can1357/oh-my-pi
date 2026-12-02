import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";

import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import * as devinCliModule from "@oh-my-pi/pi-ai/registry/oauth/devin-cli";
import { serializeAlibabaTokenPlanCredential } from "@oh-my-pi/pi-catalog/wire/alibaba-token-plan";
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

	it("lists Cloud.ru in /login, strips Bearer prefix, rejects auth errors, and stores the key", async () => {
		const provider = getOAuthProviders().find(item => item.id === "cloud-ru");
		expect(provider?.name).toBe("Cloud.ru");
		expect(provider?.available).toBe(true);

		const seen: { url: string; authorization: string | null }[] = [];
		await fixture.auth.oauth.login("cloud-ru", {
			onAuth: () => {},
			onPrompt: async () => "  Bearer key-id.key-secret  ",
			fetch: async (input, init) => {
				seen.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
				return Response.json({ id: "cmpl-1", choices: [{ message: { role: "assistant", content: "ok" } }] });
			},
		});

		expect(seen).toEqual([
			{
				url: "https://foundation-models.api.cloud.ru/v1/chat/completions",
				authorization: "Bearer key-id.key-secret",
			},
		]);
		expect(fixture.store.listAuthCredentials("cloud-ru").map(entry => entry.credential)).toEqual([
			{ type: "api_key", key: "key-id.key-secret", source: "login" },
		]);
		expect(await fixture.auth.keys.get("cloud-ru", "session-cloud-ru")).toBe("key-id.key-secret");

		// Malformed keys return 400 with "invalid api key secret" on Cloud.ru and must fail login.
		await expect(
			fixture.auth.oauth.login("cloud-ru", {
				onAuth: () => {},
				onPrompt: async () => "bad-key",
				fetch: async () =>
					new Response(JSON.stringify({ code: "InvalidArgument", message: "invalid api key secret" }), {
						status: 400,
					}),
			}),
		).rejects.toThrow(/invalid api key secret/i);

		// Unknown well-formed keys return 403 and must fail login.
		await expect(
			fixture.auth.oauth.login("cloud-ru", {
				onAuth: () => {},
				onPrompt: async () => "valid-shape.unknown-secret",
				fetch: async () =>
					new Response(JSON.stringify({ code: "AccessDenied", message: "api key not found: record not found" }), {
						status: 403,
					}),
			}),
		).rejects.toThrow(/api key not found/i);

		// Transient upstream errors fall through because validation is optional.
		await fixture.auth.oauth.login("cloud-ru", {
			onAuth: () => {},
			onPrompt: async () => "second-id.second-secret",
			fetch: async () => new Response("Service Unavailable", { status: 503 }),
		});
		expect(fixture.store.listAuthCredentials("cloud-ru").map(entry => entry.credential)).toEqual([
			{ type: "api_key", key: "key-id.key-secret", source: "login" },
			{ type: "api_key", key: "second-id.second-secret", source: "login" },
		]);
	});
});
