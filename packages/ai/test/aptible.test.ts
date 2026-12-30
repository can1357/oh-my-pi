import { expect, test } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { stream } from "@oh-my-pi/pi-ai/stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { withEnv } from "./helpers";
import { textEvents } from "./helpers/tai10-anthropic";
import { sse } from "./helpers/tai10-copilot";
import { chatSse, responsesSse } from "./helpers/tai12";
import { captureFetch, expectBearerProbe, loginAttempt, userContext } from "./helpers/uai9";

const root = "https://llm-gateway.aptible.com";

test("Aptible login validates the key against its allowed models without generating a completion", async () => {
	const { login, requests } = loginAttempt("aptible", " gateway-key ", () => Response.json({ data: [] }));
	expect(await login()).toBe("gateway-key");
	expectBearerProbe(requests, `${root}/openai/v1/models`, "gateway-key");
});

test.each([
	["claude-sonnet-5", "/anthropic/v1/messages", () => sse(textEvents("Hi"))],
	["gpt-5.4", "/openai/v1/responses", () => responsesSse("Hi")],
	["kimi-k3", "/openai/v1/chat/completions", () => chatSse("Hi")],
] as const)(
	"Aptible streams %s through the gateway with the bare model ID and gateway key",
	async (id, path, respond) => {
		await withEnv(
			{ APTIBLE_LLM_KEY: "gateway-key", ANTHROPIC_API_KEY: "direct-key", OPENAI_API_KEY: "direct-key" },
			async () => {
				const apiKey = getEnvApiKey("aptible");
				const descriptor = PROVIDER_DESCRIPTORS.find(entry => entry.providerId === "aptible")!;
				const options = descriptor.createModelManagerOptions({
					apiKey,
					fetch: async () => Response.json({ data: [{ id }] }),
				});
				const [spec] = (await options.fetchDynamicModels?.()) ?? [];
				const { fetch, requests } = captureFetch(respond);
				const reply = await stream(buildModel(spec), userContext("Hello"), {
					apiKey,
					fetch,
					maxTokens: 16,
				}).result();
				expect(reply.stopReason).toBe("stop");
				expect(reply.content).toMatchObject([{ type: "text", text: "Hi" }]);
				expect(requests[0].url.split("?")[0]).toBe(root + path);
				expect(requests[0].headers.get("authorization")).toBe("Bearer gateway-key");
				expect(requests[0].body).toMatchObject({ model: id, stream: true });
			},
		);
	},
);
