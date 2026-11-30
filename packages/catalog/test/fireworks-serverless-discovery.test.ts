import { expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { fireworksModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const route = "/v1/accounts/fireworks/models";
const namespace = "accounts/fireworks/models/";
const kimi = "kimi-k2.7-code";
const kimiWire = "kimi-k2p7-code";
const flash = "deepseek-v4-flash";
const flux = "flux-1-schnell-fp8";
const catalogUrl = "https://catalog.stencil.so/models.json.zstd";

function row(id: string, details: Record<string, unknown> = {}) {
	return {
		name: `${namespace}${id}`,
		contextLength: 262_144,
		supportsTools: true,
		supportsServerless: true,
		state: "READY",
		...details,
	};
}

const page1 = [
	row(kimiWire, { displayName: "Kimi K2.7 Code", supportsImageInput: true }),
	row(flux, { supportsTools: false }),
];
const page2 = [
	row(flash),
	row("dedicated-only", { supportsServerless: false }),
	row("still-deploying", { state: "DEPLOYING" }),
];

async function discover(catalog = {}, fail = false) {
	const requests: URL[] = [];
	const fetch: FetchImpl = async input => {
		const url = new URL(String(input));
		if (url.href === catalogUrl) return Response.json(catalog);
		requests.push(url);
		if (url.pathname !== route || fail) return new Response(null, { status: 500 });
		return url.searchParams.get("pageToken") === "page-2"
			? Response.json({ models: page2 })
			: Response.json({ models: page1, nextPageToken: "page-2" });
	};
	const models = await fireworksModelManagerOptions({ apiKey: "fw_test_key", fetch }).fetchDynamicModels?.();
	return { models, requests };
}

it("paginates the control-plane catalog, not inference, and retains only eligible models", async () => {
	const { models, requests } = await discover();
	expect(
		requests.map(url => [url.pathname, url.searchParams.get("filter"), url.searchParams.get("pageToken")]),
	).toEqual([
		[route, "supports_serverless=true", null],
		[route, "supports_serverless=true", "page-2"],
	]);
	expect(models?.map(model => model.id).sort()).toEqual([flash, flux, kimi].sort());
	expect(models?.find(model => model.id === flux)?.supportsTools).toBe(false);
	const coder = models?.find(model => model.id === kimi);
	if (!coder) throw new Error("Fireworks did not normalize the Kimi serverless wire ID");
	expect(coder).toMatchObject({
		baseUrl: "https://api.fireworks.ai/inference/v1",
		contextWindow: 262_144,
		input: ["text", "image"],
		reasoning: true,
	});
	expect(coder.maxTokens).toBeGreaterThan(32_768);
	expect(buildModel(coder).thinking?.mode).toBe("effort");
});

const price = (input: number, output: number, cache_read: number) => ({ input, output, cache_read });
const expected = (input: number, output: number, cacheRead: number) => ({ input, output, cacheRead, cacheWrite: 0 });
const card = (cost?: object) => ({ tool_call: true, cost });

it.each([false, true])("uses Fireworks-owned tariffs over any foreign price, even if free (%p)", async free => {
	const own = free ? price(0, 0, 0) : price(0.3, 1.2, 0.06);
	const { models } = await discover({
		deepseek: {
			models: { [flash]: { ...card(price(0.14, 0.28, 0.028)), limit: { context: 1_048_576, output: 393_216 } } },
		},
		"fireworks-ai": {
			models: {
				[`${namespace}${flash}`]: card(own),
				[`${namespace}${kimiWire}`]: card(free ? undefined : price(1, 4.5, 0.2)),
			},
		},
	});
	expect(models?.find(model => model.id === flash)?.cost).toEqual(expected(own.input, own.output, own.cache_read));
	expect(models?.find(model => model.id === kimi)?.cost).toEqual(
		free ? getBundledModel("fireworks", kimi).cost : expected(1, 4.5, 0.2),
	);
});

it("returns null on control-plane failure to preserve the manager's cache", async () => {
	expect((await discover({}, true)).models).toBeNull();
});
