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

	test("resolved request billingMode follows the winning credential, not the provider pool", async () => {
		await withEnv({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_OAUTH_TOKEN: undefined }, async () => {
			await fixture.auth.credentials.set("anthropic", {
				type: "oauth",
				access: "oauth-access",
				refresh: "oauth-refresh",
				expires: Date.now() + 60 * 60_000,
			});
			const oauth = await fixture.auth.keys.getWithCredential("anthropic", "s1");
			expect(oauth?.billingMode).toBe("subscription");
			expect(oauth?.credentialId).toBeDefined();

			// A runtime API key overrides the stored OAuth credential; billing must be metered.
			fixture.auth.keys.setRuntime("anthropic", "sk-runtime-override");
			const override = await fixture.auth.keys.getWithCredential("anthropic", "s1");
			expect(override?.billingMode).toBe("metered");
			expect(override?.credentialId).toBeUndefined();
		});

		await withEnv({ OPENAI_CODEX_OAUTH_TOKEN: "codex-oauth-tok", COPILOT_GITHUB_TOKEN: "ghu_copilot_tok" }, async () => {
			expect((await fixture.auth.keys.getWithCredential("openai-codex", "s2"))?.billingMode).toBe("subscription");
			expect((await fixture.auth.keys.getWithCredential("github-copilot", "s2"))?.billingMode).toBeUndefined();
		});

		fixture.auth.keys.removeRuntime("anthropic");
		await fixture.auth.credentials.remove("anthropic");
		await withEnv({ ANTHROPIC_OAUTH_TOKEN: "anth-oauth-tok", ANTHROPIC_API_KEY: "sk-anth" }, async () => {
			expect((await fixture.auth.keys.getWithCredential("anthropic", "s3"))?.billingMode).toBe("subscription");
		});
		await withEnv({ ANTHROPIC_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: "sk-anth" }, async () => {
			expect((await fixture.auth.keys.getWithCredential("anthropic", "s3"))?.billingMode).toBe("metered");
		});
	});
});
