import { afterEach, describe, expect, test, vi } from "bun:test";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

const SOURCE = "auth-storage-refresh-skew-test";
const PROVIDER = "unit-oauth-skew";

describe("AuthStorage OAuth refresh skew", () => {
	const fixture = diskAuthFixture();
	afterEach(() => unregisterOAuthProviders(SOURCE));

	test("coalesces concurrent requests inside the expiry skew and persists the refreshed token pair", async () => {
		const before = oauthCredential("before", { expires: Date.now() + 30_000 });
		const after = oauthCredential("after");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const refreshToken = vi.fn(async () => {
			started.resolve();
			await release.promise;
			return after;
		});
		registerOAuthProvider({
			id: PROVIDER,
			name: PROVIDER,
			sourceId: SOURCE,
			login: async () => before,
			refreshToken,
			getApiKey: credential => credential.access,
		});
		await fixture.auth.credentials.set(PROVIDER, before);
		const pending = Promise.all([
			fixture.auth.keys.get(PROVIDER, "same-session"),
			fixture.auth.keys.get(PROVIDER, "same-session"),
		]);
		await Promise.race([started.promise, pending]);
		release.resolve();
		expect(await pending).toEqual(["access-after", "access-after"]);
		expect(refreshToken).toHaveBeenCalledTimes(1);
		expect(fixture.store.listAuthCredentials(PROVIDER).map(row => row.credential)).toEqual([after]);
	});
});
