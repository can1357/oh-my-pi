import { expect, it } from "bun:test";
import * as path from "node:path";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { fireworksNexusModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { withTempDir } from "./helpers/ucatalog1";

const route = "/v1/serverless/models";
const kimi = "accounts/fireworks/models/kimi-k3";

// Shapes from the live endpoint: the `auto` router row a Pro plan gets, plus model rows an Enterprise plan adds.
const autoRow = { id: "firerouter/auto", kind: "router", usage_identifier: "auto", display_name: "Nexus Auto" };
const page1 = [
	autoRow,
	{
		name: kimi,
		usage_identifier: kimi,
		display_name: "Kimi K3",
		context_length: 262_144,
		input_modalities: ["text", "image"],
	},
];
const page2 = [
	// A second serving mode of the same model collapses onto the first row.
	{ name: kimi, usage_identifier: kimi },
	{ name: "accounts/fireworks/models/flux-1-schnell-fp8", supports_tools: false },
];

/** A gateway that serves `rosters[apiKey]` (paged when it has two pages) and records each caller's key. */
function gateway(rosters: Record<string, unknown[][]>, status = 200) {
	const calls: string[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const url = new URL(String(input));
		const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
		calls.push(`${key} ${url.pathname} ${url.searchParams.get("pageToken") ?? "-"}`);
		if (url.pathname !== route || status !== 200)
			return new Response(null, { status: status === 200 ? 404 : status });
		const [first = [], second] = rosters[key] ?? [];
		if (url.searchParams.get("pageToken") === "page-2") return Response.json({ data: second });
		return Response.json({ data: first, ...(second ? { nextPageToken: "page-2" } : {}) });
	};
	return { fetch, calls };
}

it("lists the plan's models from the per-account serverless catalog under the ids the gateway accepts", async () => {
	const { fetch, calls } = gateway({ fw_ent: [page1, page2] });
	const models = await fireworksNexusModelManagerOptions({ apiKey: "fw_ent", fetch }).fetchDynamicModels?.();
	expect(calls).toEqual([`fw_ent ${route} -`, `fw_ent ${route} page-2`]);
	expect(models?.map(model => model.id)).toEqual(["auto", kimi, "accounts/fireworks/models/flux-1-schnell-fp8"]);
	// `auto` inherits the bundled seed's limits; listed fields win over the bundle.
	expect(models?.[0]).toMatchObject({ provider: "fireworks-nexus", name: "Nexus Auto", contextWindow: 1_048_575 });
	// An Enterprise open model borrows the `fireworks` bundle row the Nexus bundle lacks.
	expect(models?.[1]).toMatchObject({
		contextWindow: 262_144,
		input: ["text", "image"],
		maxTokens: getBundledModel("fireworks", "kimi-k3").maxTokens,
	});
	expect(models?.[2]?.supportsTools).toBe(false);
});

it("returns null when the key is refused, so the cached list survives", async () => {
	const { fetch } = gateway({}, 401);
	expect(await fireworksNexusModelManagerOptions({ apiKey: "fw_bad", fetch }).fetchDynamicModels?.()).toBeNull();
});

it("drops the bundled auto row when a successful roster omits it", async () => {
	const { fetch } = gateway({ fw_empty: [[]] });
	const options = fireworksNexusModelManagerOptions({ apiKey: "fw_empty", fetch });
	const { models } = await resolveProviderModels({ ...options, cacheDbPath: ":memory:" }, "online");
	expect(models.map(model => model.id)).toEqual([]);
});

it("re-fetches the roster when the key changes within the cache TTL", async () => {
	await withTempDir(async dir => {
		const cacheDbPath = path.join(dir, "catalog.db");
		const { fetch, calls } = gateway({ fw_ent: [page1], fw_pro: [[autoRow]] });
		const enterprise = fireworksNexusModelManagerOptions({ apiKey: "fw_ent", fetch });
		await resolveProviderModels({ ...enterprise, cacheDbPath }, "online");
		const pro = fireworksNexusModelManagerOptions({ apiKey: "fw_pro", fetch });
		const { models } = await resolveProviderModels({ ...pro, cacheDbPath }, "online-if-uncached");
		expect(calls).toEqual([`fw_ent ${route} -`, `fw_pro ${route} -`]);
		expect(models.map(model => model.id)).toEqual(["auto"]);
	});
});
