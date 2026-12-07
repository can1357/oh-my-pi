import { describe, expect, test } from "bun:test";
import { withEnv } from "./helpers";
import { diskAuthFixture } from "./helpers/uai1";

describe("stored subscription credentials", () => {
	const fixture = diskAuthFixture();

	test("Mistral Vibe login keys count as subscription, but pasted and env keys remain metered", async () => {
		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "pasted-key" });
		expect(fixture.auth.credentials.hasSubscription("mistral")).toBe(false);
		expect(fixture.auth.credentials.hasOAuth("mistral")).toBe(false);

		await withEnv({ MISTRAL_API_KEY: "env-key" }, () => {
			expect(fixture.auth.credentials.hasSubscription("mistral")).toBe(false);
		});

		await fixture.auth.credentials.set("mistral", { type: "api_key", key: "vibe-key", source: "login" });
		expect(fixture.store.listAuthCredentials("mistral")[0]?.credential).toEqual({
			type: "api_key",
			key: "vibe-key",
			source: "login",
		});
		expect(fixture.auth.credentials.hasSubscription("mistral")).toBe(true);
		expect(fixture.auth.credentials.hasOAuth("mistral")).toBe(false);
	});

	test("login keys without a subscription policy remain metered; OAuth remains a subscription", async () => {
		await fixture.auth.credentials.set("kagi", { type: "api_key", key: "login-key", source: "login" });
		expect(fixture.auth.credentials.hasSubscription("kagi")).toBe(false);
		expect(fixture.auth.credentials.hasOAuth("kagi")).toBe(false);

		await fixture.auth.credentials.set("mistral", {
			type: "oauth",
			access: "oauth-access",
			refresh: "oauth-refresh",
			expires: Date.now() + 60_000,
		});
		expect(fixture.auth.credentials.hasSubscription("mistral")).toBe(true);
		expect(fixture.auth.credentials.hasOAuth("mistral")).toBe(true);
	});
});
