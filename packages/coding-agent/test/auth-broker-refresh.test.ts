import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type OAuthCredentials, REMOTE_REFRESH_SENTINEL, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import * as vault from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import { captureStdout } from "./helpers/t-coding-agen-41";
import { useTempAgentDir } from "./helpers/ucodingagen22";

const oauth = (email: string, refresh: string) => ({
	type: "oauth" as const,
	access: `access-${email}`,
	refresh,
	// Far from expiry: only an explicit refresh re-mints it.
	expires: Date.now() + 3_600_000,
	email,
});

/** Stores one OAuth account of `provider` per `email: refresh-token` pair. */
async function seed(
	provider: string,
	accounts: Readonly<Record<string, string>>,
	options: { encrypt?: boolean } = {},
): Promise<void> {
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath(), options);
	try {
		for (const [email, refresh] of Object.entries(accounts)) {
			await store.upsertAuthCredential(provider, oauth(email, refresh));
		}
	} finally {
		store.close();
	}
}

/** Refresh tokens of `provider`'s active rows. */
async function storedRefreshTokens(provider: string): Promise<string[]> {
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
	try {
		return store
			.listAuthCredentials(provider)
			.map(entry => (entry.credential.type === "oauth" ? entry.credential.refresh : ""));
	} finally {
		store.close();
	}
}

/** `provider`'s rows as written to disk: `salt` is set on sealed rows. */
function rawRows(provider: string): Array<{ data: string; salt: string | null }> {
	using db = new Database(getAgentDbPath(), { readonly: true });
	return db
		.query<{ data: string; salt: string | null }, [string]>(
			"SELECT data, salt FROM auth_credentials WHERE provider = ? ORDER BY id",
		)
		.all(provider);
}

/** Replaces `provider`'s token exchange for the test; the fixture restores it. */
function stubRefresh(provider: string, refresh: (credentials: OAuthCredentials) => OAuthCredentials) {
	const definition = getProviderDefinition(provider);
	if (!definition?.refreshToken) throw new Error(`${provider} has no token refresher`);
	return spyOn(definition, "refreshToken").mockImplementation(async credentials => refresh(credentials));
}

const rotate = (credentials: OAuthCredentials): OAuthCredentials => ({
	...credentials,
	access: `${credentials.access}-2`,
	refresh: `${credentials.refresh}-2`,
	expires: Date.now() + 7_200_000,
});

const runRefresh = (provider: string | undefined, json = false) =>
	captureStdout(() => runAuthBrokerCommand({ action: "refresh", flags: { provider, json } }));

describe("auth-broker refresh", () => {
	useTempAgentDir("omp-broker-refresh-");
	let exitCode: typeof process.exitCode;

	beforeEach(() => {
		exitCode = process.exitCode;
		process.exitCode = 0;
	});
	afterEach(() => {
		process.exitCode = exitCode;
	});

	test("re-mints every stored account of the named provider, even ones far from expiry", async () => {
		await seed("anthropic", { "alice@example.com": "r-alice", "bob@example.com": "r-bob" });
		await seed("openai-codex", { "carol@example.com": "r-carol" });
		stubRefresh("anthropic", rotate);
		stubRefresh("openai-codex", () => {
			throw new Error("refresh must stay scoped to the named provider");
		});

		const output = JSON.parse(await runRefresh("anthropic", true));

		expect(output.ok).toBe(true);
		expect(output.results).toMatchObject([
			{ ok: true, provider: "anthropic", email: "alice@example.com" },
			{ ok: true, provider: "anthropic", email: "bob@example.com" },
		]);
		expect(await storedRefreshTokens("anthropic")).toEqual(["r-alice-2", "r-bob-2"]);
		expect(await storedRefreshTokens("openai-codex")).toEqual(["r-carol"]);
		expect(process.exitCode).toBe(0);
	});

	test("skips logins it cannot re-mint and rows a remote broker refreshes", async () => {
		await seed("anthropic", { "alice@example.com": "r-alice", "long-lived@example.com": "" });
		await seed("openai-codex", { "carol@example.com": REMOTE_REFRESH_SENTINEL });
		// A login an extension registered; this process never loads it, so it has no refresher here.
		await seed("extension-oauth", { "dave@example.com": "r-dave" });
		// A built-in login whose provider never refreshes: reporting it refreshed would be a no-op claim.
		await seed("devin", { "erin@example.com": "devin-token" });
		// Copilot's refresher only re-stamps the stored GitHub token: a revoked one would still "refresh".
		await seed("github-copilot", { "frank@example.com": "gho-token" });
		const anthropic = stubRefresh("anthropic", rotate);
		stubRefresh("openai-codex", () => {
			throw new Error("a remote broker owns this refresh");
		});

		const output = JSON.parse(await runRefresh(undefined, true));

		expect(output.ok).toBe(true);
		expect(output.results).toMatchObject([{ ok: true, provider: "anthropic", email: "alice@example.com" }]);
		expect(anthropic).toHaveBeenCalledTimes(1);
		expect(process.exitCode).toBe(0);
	});

	test("reports a transient failure on one line without the provider's response and keeps the login", async () => {
		await seed("anthropic", { "alice@example.com": "r-alice" });
		stubRefresh("anthropic", () => {
			throw new Error("upstream echoed refresh_token=r-alice\nRefreshed anthropic (credential #9)");
		});

		const output = await runRefresh("anthropic");

		expect(output).toBe("FAILED anthropic (credential #1): refresh failed\n");
		expect(process.exitCode).toBe(1);
		expect(await storedRefreshTokens("anthropic")).toEqual(["r-alice"]);
	});

	test("disables a login whose refresh is definitively rejected", async () => {
		await seed("anthropic", { "alice@example.com": "r-alice" });
		stubRefresh("anthropic", () => {
			throw new Error("invalid_grant");
		});

		const output = JSON.parse(await runRefresh("anthropic", true));

		expect(output.ok).toBe(false);
		expect(process.exitCode).toBe(1);
		expect(await storedRefreshTokens("anthropic")).toEqual([]);
	});

	test("refuses --dry-run before any token exchange", async () => {
		await seed("anthropic", { "alice@example.com": "r-alice" });
		const exchange = stubRefresh("anthropic", rotate);

		await expect(
			runAuthBrokerCommand({ action: "refresh", flags: { provider: "anthropic", dryRun: true } }),
		).rejects.toThrow("no --dry-run");
		expect(exchange).not.toHaveBeenCalled();
		expect(await storedRefreshTokens("anthropic")).toEqual(["r-alice"]);
	});

	test("keeps refreshed credentials sealed in an encrypted store", async () => {
		// Tests never reach the OS vault; stand in a fixed master key for it.
		spyOn(vault, "loadCredentialCipher").mockResolvedValue(new vault.CredentialCipher(new Uint8Array(32).fill(7)));
		await seed("anthropic", { "alice@example.com": "r-alice" }, { encrypt: true });
		stubRefresh("anthropic", rotate);

		const output = JSON.parse(await runRefresh("anthropic", true));

		expect(output.ok).toBe(true);
		expect(await storedRefreshTokens("anthropic")).toEqual(["r-alice-2"]);
		const [row] = rawRows("anthropic");
		expect(row!.salt).not.toBeNull();
		expect(row!.data).not.toContain("r-alice-2");
	});
});
