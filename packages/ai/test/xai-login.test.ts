import { expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { withEnv } from "./helpers";

import { verifyKeyLogin, withAuth } from "./helpers/uai8";

test("XAI_API_KEY supplies a paid key and optional alias but does not mark SuperGrok available", async () => {
	await withEnv({ XAI_API_KEY: "xai-env-key", XAI_OAUTH_TOKEN: undefined }, () =>
		withAuth(async storage => {
			expect(getEnvApiKey("xai")).toBe("xai-env-key");
			expect(getEnvApiKey("xai-oauth")).toBe("xai-env-key");
			expect(storage.keys.source("xai")).toEqual({ kind: "env", envVar: "XAI_API_KEY", concrete: true });
			expect(storage.keys.source("xai-oauth")).toBeUndefined();
			expect(storage.keys.source("xai", { env: "aliases" })).toBeDefined();
			expect(storage.keys.source("xai-oauth", { env: "aliases" })).toBeDefined();
		}),
	);
});

test("XAI_OAUTH_TOKEN marks SuperGrok available without a paid key", async () => {
	await withEnv({ XAI_API_KEY: undefined, XAI_OAUTH_TOKEN: "xai-oauth-env" }, () =>
		withAuth(async storage => {
			expect(storage.keys.source("xai")).toBeUndefined();
			expect(storage.keys.source("xai-oauth")).toEqual({ kind: "env", concrete: true });
		}),
	);
});

test.each([200, 401])("validates against /models before saving a pasted xAI key: HTTP %d", status =>
	verifyKeyLogin("xai", "xAI", "https://api.x.ai/v1/models", status),
);
