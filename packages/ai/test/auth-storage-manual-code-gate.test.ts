import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthLoginCallbacks } from "@oh-my-pi/pi-ai/registry/oauth/types";

const TEST_SOURCE = "manual-code-gate-test";

describe("AuthStorage.oauth.login manual-code prompt gating", () => {
	let storage: AuthStorage;
	beforeEach(async () => {
		storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		await storage.credentials.reload();
	});
	afterEach(() => {
		unregisterOAuthProviders(TEST_SOURCE);
		storage.close();
	});

	it.each([false, true])("only forwards a loopback manual prompt when explicitly supplied (%p)", async supplied => {
		const id = "loopback-capture-provider";
		const login = vi.fn(async (_callbacks: OAuthLoginCallbacks) => "");
		// Extension providers without paste-code opt-in use the loopback path.
		registerOAuthProvider({ id, name: id, sourceId: TEST_SOURCE, login });
		const explicit = supplied ? async () => "explicit-code" : undefined;
		await storage.oauth.login(id, { onAuth() {}, onPrompt: async () => "unused", onManualCodeInput: explicit });
		expect(login).toHaveBeenCalledTimes(1);
		expect(login.mock.calls[0][0].onManualCodeInput).toBe(explicit);
	});

	it("synthesizes a default manual-code prompt for a paste-code provider when the caller omits one", async () => {
		let authUrl = "";
		const fetchImpl = vi.fn(async () =>
			Response.json({
				access_token: "access-token",
				refresh_token: "refresh-token",
				expires_in: 3600,
				created_at: 1000,
			}),
		);

		await storage.oauth.login("gitlab-duo-agent", {
			onAuth: info => {
				authUrl = info.url;
			},
			onPrompt: async () => {
				const state = new URL(authUrl).searchParams.get("state");
				return `vscode://gitlab.gitlab-workflow/authentication?code=manual-code&state=${state}`;
			},
			fetch: fetchImpl,
		});

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(storage.credentials.list("gitlab-duo-agent").map(row => row.credential)).toEqual([
			expect.objectContaining({ type: "oauth", access: "access-token", refresh: "refresh-token" }),
		]);
	});
});
