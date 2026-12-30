import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { parseStencilUsageBody } from "@oh-my-pi/pi-ai/usage/stencil";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const DAY_MS = 24 * 60 * 60_000;
const MODEL = { modelId: "anthropic/claude-opus-5-6", reserveFraction: 0.1 };

const gauge = (usedFraction: number) => ({
	usedFraction,
	resetsAt: Math.floor((Date.now() + 5 * DAY_MS) / 1000),
	state: usedFraction >= 1 ? "exhausted" : "ok",
});

describe("Stencil usage-block healing", () => {
	/** `windows` of each login's `GET /v1/usage` body, keyed by access token. */
	let usage: Record<string, object> = {};
	const fixture = diskAuthFixture({
		usageProviderResolver: provider =>
			provider === "stencil"
				? {
						id: "stencil",
						fetchUsage: async ({ credential }) =>
							parseStencilUsageBody(
								{ windows: usage[credential.accessToken ?? ""] },
								"https://cloud.example.test/v1/usage",
								null,
								Date.now(),
							),
					}
				: undefined,
	});

	const logIn = (...ids: string[]) =>
		fixture.auth.credentials.set(
			"stencil",
			ids.map(id => oauthCredential(id, { accountId: `account-${id}` })),
		);
	const blockedLogins = () => {
		const logins = fixture.store.listAuthCredentials("stencil");
		return fixture.store
			.listCredentialBlocks(logins.map(({ id }) => id))
			.map(block => logins.find(({ id }) => id === block.credentialId)?.credential)
			.map(credential => (credential?.type === "oauth" ? credential.access : undefined));
	};
	/** The account-wide row an earlier process stored for a `plan_limit` 429, `ageMs` ago. */
	const storeBlock = (ageMs: number) => {
		using db = new Database(fixture.dbPath);
		db.run(
			`INSERT INTO auth_credential_blocks (credential_id, provider_key, block_scope, blocked_until_ms, updated_at)
			 SELECT id, 'stencil:oauth', '', ?, ? FROM auth_credentials WHERE provider = 'stencil'`,
			[Date.now() + 5 * DAY_MS, Math.floor((Date.now() - ageMs) / 1000)],
		);
	};

	it("lifts a stale account-wide block during preflight once both chat windows recovered", async () => {
		await logIn("a");
		storeBlock(DAY_MS);
		// A spent media budget says nothing about chat.
		usage = { "access-a": { rolling5h: gauge(0.1), weekly7d: gauge(0.4), media30d: gauge(1) } };

		expect((await fixture.auth.health.model("stencil", MODEL)).state).toBe("healthy");
		expect(blockedLogins()).toEqual([]);
	});

	it.each([
		["the weekly window is still spent", DAY_MS, () => ({ rolling5h: gauge(0.1), weekly7d: gauge(1) })],
		["the report omits the weekly window", DAY_MS, () => ({ rolling5h: gauge(0.1) })],
		["the refusal is newer than usage may show", 0, () => ({ rolling5h: gauge(0.1), weekly7d: gauge(0.4) })],
	] as const)("keeps the block while %s", async (_case, ageMs, windows) => {
		await logIn("a");
		storeBlock(ageMs);
		usage = { "access-a": windows() };

		expect((await fixture.auth.health.model("stencil", MODEL)).state).toBe("depleted");
		expect(blockedLogins()).toEqual(["access-a"]);
	});

	it("routes chat by the chat windows, not by a spent media budget", async () => {
		await logIn("media-spent", "chat-spent");
		usage = {
			"access-media-spent": { rolling5h: gauge(0.1), weekly7d: gauge(0.4), media30d: gauge(1) },
			"access-chat-spent": { rolling5h: gauge(0.1), weekly7d: gauge(1), media30d: gauge(0) },
		};

		expect(await fixture.auth.keys.get("stencil", "session", MODEL)).toBe("access-media-spent");
		expect(blockedLogins()).toEqual(["access-chat-spent"]);
	});
});
