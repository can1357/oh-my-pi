import { expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { generateOpenAIImage } from "../src/images/openai-images";
import { resolveOpenAIRequestSetup } from "../src/providers/openai-shared";
import { withEnv } from "./helpers";
import { captureFetch } from "./helpers/uai9";

const official = "https://api.x.ai/v1";
const proxy = "https://xai-proxy.example/v1";
const custom = "https://models-yml.example/v1";
const oauthKey = `e30.${Buffer.from('{"sub":"xai-user"}').toString("base64url")}.sig`;

test.each([
	["xai", official, `${proxy}//`, "xai-test", proxy],
	["xai-oauth", `${official}/`, proxy, "xai-test", proxy],
	["xai", undefined, proxy, "xai-test", proxy],
	["xai", custom, proxy, "xai-test", custom],
	["xai", official, undefined, "xai-test", official],
	["openai", official, proxy, "xai-test", official],
	["xai-oauth", official, proxy, oauthKey, official],
	["xai-oauth", undefined, proxy, oauthKey, undefined],
] as const)("routes %s endpoint %s when XAI_BASE_URL=%s", async (provider, baseUrl, override, apiKey, expected) => {
	await withEnv({ XAI_BASE_URL: override }, () => {
		const model = { provider, id: "grok-4.6", api: "openai-responses", reasoning: true, baseUrl } as const;
		expect(resolveOpenAIRequestSetup(model, { apiKey, messages: [] }).baseUrl).toBe(expected);
	});
});

test.each([
	[official, proxy],
	[custom, custom],
])("routes xAI images for %s", async (baseUrl, expected) => {
	await withEnv({ XAI_BASE_URL: `${proxy}/` }, async () => {
		const { fetch, requests } = captureFetch(() =>
			Response.json({ data: [{ b64_json: "aGVsbG8=", media_type: "image/png" }] }),
		);
		const model = { provider: "xai", id: "grok-imagine-image", baseUrl } as Model;
		await generateOpenAIImage(model, { prompt: "a cat" }, { apiKey: "xai-test", fetch });
		expect(requests.map(request => request.url)).toEqual([`${expected}/images/generations`]);
	});
});
