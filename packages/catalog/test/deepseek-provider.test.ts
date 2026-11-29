import { expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { restoreEnvAfterEach } from "./helpers/ucatalog2";

restoreEnvAfterEach("DEEPSEEK_API_KEY");

test("registers DeepSeek as an API-key login provider resolving DEEPSEEK_API_KEY", () => {
	expect(getOAuthProviders().find(item => item.id === "deepseek")).toMatchObject({
		name: "DeepSeek",
		available: true,
	});
	Bun.env.DEEPSEEK_API_KEY = "deepseek-test-key";
	expect(getEnvApiKey("deepseek")).toBe("deepseek-test-key");
});
