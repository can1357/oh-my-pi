import { expect, it } from "bun:test";
import { fireworksNexusModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const route = "/v1/serverless/models";

// Shapes from the live endpoint: the `auto` router row a Pro plan gets, plus model rows an Enterprise plan adds.
const page1 = [
	{ id: "firerouter/auto", kind: "router", usage_identifier: "auto", display_name: "Nexus Auto" },
	{
		name: "accounts/fireworks/models/kimi-k3",
		usage_identifier: "accounts/fireworks/models/kimi-k3",
		display_name: "Kimi K3",
		context_length: 262_144,
		input_modalities: ["text", "image"],
	},
];
const page2 = [
	// A second serving mode of the same model collapses onto the first row.
	{ name: "accounts/fireworks/models/kimi-k3", usage_identifier: "accounts/fireworks/models/kimi-k3" },
	{ name: "accounts/fireworks/models/flux-1-schnell-fp8", supports_tools: false },
];

async function discover(status = 200) {
	const requests: URL[] = [];
	const fetch: FetchImpl = async input => {
		const url = new URL(String(input));
		requests.push(url);
		if (url.pathname !== route || status !== 200)
			return new Response(null, { status: status === 200 ? 404 : status });
		return url.searchParams.get("pageToken") === "page-2"
			? Response.json({ data: page2 })
			: Response.json({ data: page1, nextPageToken: "page-2" });
	};
	const models = await fireworksNexusModelManagerOptions({ apiKey: "fw_test_key", fetch }).fetchDynamicModels?.();
	return { models, requests };
}

it("lists the plan's models from the per-account serverless catalog under the ids the gateway accepts", async () => {
	const { models, requests } = await discover();
	expect(requests.map(url => [url.pathname, url.searchParams.get("pageToken")])).toEqual([
		[route, null],
		[route, "page-2"],
	]);
	expect(models?.map(model => model.id)).toEqual([
		"auto",
		"accounts/fireworks/models/kimi-k3",
		"accounts/fireworks/models/flux-1-schnell-fp8",
	]);
	// `auto` inherits the bundled seed's limits; listed fields win over the bundle.
	expect(models?.[0]).toMatchObject({ provider: "fireworks-nexus", name: "Nexus Auto", contextWindow: 1_048_575 });
	expect(models?.[1]).toMatchObject({ contextWindow: 262_144, input: ["text", "image"] });
	expect(models?.[2]?.supportsTools).toBe(false);
});

it("returns null when the key is refused, so the cached list survives", async () => {
	expect((await discover(401)).models).toBeNull();
});
