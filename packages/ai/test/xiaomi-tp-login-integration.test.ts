import { expect, it } from "bun:test";
import { loginXiaomi } from "@oh-my-pi/pi-ai/registry/oauth/xiaomi";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { xiaomiModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";

const key = "tp-ci1p8t1w4e1sbxgyc8v65tnrjbzro287igmvyf25van9mt76";
const regions = ["sgp", "ams", "cn"];
const urls = (route: string) => regions.map(region => `https://token-plan-${region}.xiaomimimo.com/v1/${route}`);
const validationUrls = urls("chat/completions");
const discoveryUrls = urls("models");
const modelsResponse = () => Response.json({ data: [{ id: "mimo-v2.6-pro" }] });

function regionalFetch(reply: (index: number, init?: RequestInit) => Response) {
	const seen: string[] = [];
	const fetch: FetchImpl = async (input, init) => reply(seen.push(String(input)) - 1, init);
	return { seen, fetch };
}

function login(fetch: FetchImpl, apiKey = key) {
	return loginXiaomi({ onPrompt: async () => apiKey, onAuth: () => {}, onProgress: () => {}, fetch });
}

function discover(fetch: FetchImpl, apiKey = key) {
	return xiaomiModelManagerOptions({ apiKey, fetch }).fetchDynamicModels?.();
}

it.each([key, `t${key}`])("validates and discovers models with token-plan key %s (issue #17045)", async apiKey => {
	const validation = regionalFetch((_index, init) => {
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe(`Bearer ${apiKey}`);
		expect(headers.has("x-api-key")).toBe(false);
		expect(JSON.parse(String(init?.body))).toMatchObject({
			model: "mimo-v2.6-flash",
			max_tokens: 1,
			messages: [{ role: "user", content: "ping" }],
		});
		return Response.json({});
	});
	const returned = await login(validation.fetch, apiKey);
	expect(returned).toBe(apiKey);
	expect(validation.seen).toEqual(validationUrls.slice(0, 1));
	const discovery = regionalFetch(modelsResponse);
	expect(await discover(discovery.fetch, returned)).toEqual([expect.objectContaining({ id: "mimo-v2.6-pro" })]);
	expect(discovery.seen).toEqual(discoveryUrls.slice(0, 1));
});

it.each(["401", "timeout"])("falls back from SGP through AMS to CN after %s", async failure => {
	const { fetch, seen } = regionalFetch(index => {
		if (index === 2) return Response.json({});
		if (failure === "timeout") throw new DOMException("Regional timeout", "AbortError");
		return new Response("Invalid API Key", { status: 401 });
	});
	await login(fetch);
	expect(seen).toEqual(validationUrls);
});

it.each([
	["exhausts the regions on 401", 401, validationUrls],
	["surfaces the non-auth SGP failure without trying more regions (issue #17045)", 400, validationUrls.slice(0, 1)],
] as const)("%s", async (_name, status, expectedUrls) => {
	const { fetch, seen } = regionalFetch(index =>
		index === 0 && status === 400
			? Response.json({ error: { code: "400", message: "Unsupported model" } }, { status: 400 })
			: new Response("Invalid API Key", { status: 401 }),
	);
	await expect(login(fetch)).rejects.toThrow(`Xiaomi MiMo API key validation failed (${status})`);
	expect(seen).toEqual(expectedUrls);
});

it.each([
	["CN succeeds", true],
	["all regions fail", false],
] as const)("walks the three discovery regions when %s", async (_name, succeeds) => {
	const { fetch, seen } = regionalFetch(index =>
		succeeds && index === 2 ? modelsResponse() : new Response("error", { status: 500 }),
	);
	expect(await discover(fetch)).toEqual(succeeds ? [expect.objectContaining({ id: "mimo-v2.6-pro" })] : null);
	expect(seen).toEqual(discoveryUrls);
});
