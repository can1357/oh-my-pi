import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type OAuthCredentials, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import * as vault from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { getAgentDbPath, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { captureStdout } from "./helpers/t-coding-agen-41";

const oauth = (email: string, refresh: string) => ({
	type: "oauth" as const,
	access: `access-${refresh}`,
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
	return db.query("SELECT data, salt FROM auth_credentials WHERE provider = ? ORDER BY id").all(provider) as Array<{
		data: string;
		salt: string | null;
	}>;
}

/** Replaces `provider`'s token exchange for the test; restored by `mockRestore`. */
function stubRefresh(provider: string, refresh: (credentials: OAuthCredentials) => OAuthCredentials) {
	const definition = getProviderDefinition(provider);
	if (!definition?.refreshToken) throw new Error(`${provider} has no token refresher`);
	return spyOn(definition, "refreshToken").mockImplementation(async credentials => refresh(credentials));
}

const runRefresh = (provider: string | undefined, json = false) =>
	captureStdout(() => runAuthBrokerCommand({ action: "refresh", flags: { provider, json } }));

describe("auth-broker refresh", () => {
	let agentDir = "";
	const restores: Array<{ mockRestore(): void }> = [];

	beforeEach(async () => {
		agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-broker-refresh-"));
		setAgentDir(agentDir);
		process.exitCode = 0;
	});
	afterEach(async () => {
		for (const restore of restores.splice(0)) restore.mockRestore();
		process.exitCode = 0;
		await removeWithRetries(agentDir);
	});

	test("re-mints every stored account of the named provider, even ones far from expiry", async () => {
		await seed("anthropic", { "alice@example.com": "r-alice", "bob@example.com": "r-bob" });
		await seed("openai-codex", { "carol@example.com": "r-carol" });
		restores.push(
			stubRefresh("anthropic", credentials => ({
				...credentials,
				access: `access-${credentials.refresh}-2`,
				refresh: `${credentials.refresh}-2`,
				expires: Date.now() + 7_200_000,
			})),
			stubRefresh("openai-codex", () => {
				throw new Error("refresh must stay scoped to the named provider");
			}),
		);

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

	test("reports a failed refresh and exits non-zero", async () => {
		await seed("anthropic", { "alice@example.com": "r-alice" });
		restores.push(
			stubRefresh("anthropic", () => {
				throw new Error("token endpoint unavailable");
			}),
		);

		const output = await runRefresh("anthropic");

		expect(output).toContain("FAILED");
		expect(output).toContain("token endpoint unavailable");
		expect(process.exitCode).toBe(1);
		expect(await storedRefreshTokens("anthropic")).toEqual(["r-alice"]);
	});

	test("keeps refreshed credentials sealed in an encrypted store", async () => {
		// Tests never reach the OS vault; stand in a fixed master key for it.
		restores.push(
			spyOn(vault, "loadCredentialCipher").mockResolvedValue(new vault.CredentialCipher(new Uint8Array(32).fill(7))),
		);
		await seed("anthropic", { "alice@example.com": "r-alice" }, { encrypt: true });
		restores.push(
			stubRefresh("anthropic", credentials => ({
				...credentials,
				access: `access-${credentials.refresh}-2`,
				refresh: `${credentials.refresh}-2`,
				expires: Date.now() + 7_200_000,
			})),
		);

		const output = JSON.parse(await runRefresh("anthropic", true));

		expect(output.ok).toBe(true);
		expect(await storedRefreshTokens("anthropic")).toEqual(["r-alice-2"]);
		const [row] = rawRows("anthropic");
		expect(row!.salt).not.toBeNull();
		expect(row!.data).not.toContain("r-alice-2");
	});
});
