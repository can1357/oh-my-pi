import { expect, test } from "bun:test";
import { hasModelScopedEffortLadder, resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	moonshotModelManagerOptions,
	novitaModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { fixtureModel } from "./helpers/ucatalog1";

const catalogUrl = "https://catalog.stencil.so/models.json.zstd";
const baseUrl = "https://api.moonshot.ai/v1";
const id = "nebula-9b-thinking";
const qualified = `acme/${id}`;
const reviewed = "kimi-k3";
const lowHigh = [Effort.Low, Effort.High];
const full = [...lowHigh, Effort.Max];
const foreign = [Effort.Minimal, Effort.Low];
const ladder = (efforts: Effort[]) => ({ mode: "effort" as const, efforts });

type Catalog = Record<string, Record<string, Effort[] | null>>;

function sharedCatalog(hosts: Catalog) {
	return Object.fromEntries(
		Object.entries(hosts).map(([host, rows]) => [
			host,
			{
				models: Object.fromEntries(
					Object.entries(rows).map(([modelId, efforts]) => [
						modelId,
						{
							tool_call: true,
							reasoning: true,
							modalities: { input: ["text"] },
							limit: { context: 131_072, output: 32_768 },
							cost: { input: 1, output: 2 },
							...(efforts && { reasoning_options: [{ type: "effort", values: efforts }] }),
						},
					]),
				),
			},
		]),
	);
}

function host(initial: Catalog | undefined, modelIds = [id]) {
	let catalog = initial;
	const catalogRequests: string[] = [];
	const fetch: FetchImpl = async input => {
		const url = String(input);
		if (url.startsWith(`${baseUrl}/models`))
			return Response.json({ data: modelIds.map(id => ({ id, object: "model" })) });
		catalogRequests.push(url);
		return url === catalogUrl && catalog
			? Response.json(sharedCatalog(catalog))
			: new Response(null, { status: 404 });
	};
	const options = moonshotModelManagerOptions({ apiKey: "key", baseUrl, fetch });
	return {
		discover: options.fetchDynamicModels!,
		catalogRequests,
		fail: () => {
			catalog = undefined;
		},
	};
}

test("only the reviewed ladder is model-scoped before enrichment", () => {
	const spec = fixtureModel(id, "openai-completions", "moonshot", { baseUrl });
	expect(hasModelScopedEffortLadder(spec)).toBe(false);
	expect(hasModelScopedEffortLadder({ ...spec, id: reviewed })).toBe(true);
});

const cases: { label: string; catalog: Catalog | undefined; result?: Effort[]; target?: string }[] = [
	{ label: "replaces the neutral guess", catalog: { moonshotai: { [id]: full } }, result: full },
	{
		label: "resolves a gateway prefix to the upstream host",
		catalog: { acme: { [id]: lowHigh } },
		result: lowHigh,
		target: qualified,
	},
	{
		label: "prefers the model's own host",
		catalog: { acme: { [id]: foreign }, moonshotai: { [id]: full } },
		result: full,
	},
	{
		label: "prefers an inferred host to a foreign full id",
		catalog: { zeta: { [qualified]: foreign }, acme: { [id]: lowHigh } },
		result: lowHigh,
		target: qualified,
	},
	{
		label: "honors the inferred host's dial veto",
		catalog: { zeta: { [qualified]: foreign }, acme: { [id]: null } },
		target: qualified,
	},
	{ label: "honors the own host's dial veto", catalog: { acme: { [id]: lowHigh }, moonshotai: { [id]: null } } },
	{ label: "ignores disagreeing foreign hosts", catalog: { acme: { [id]: lowHigh }, zeta: { [id]: full } } },
	{
		label: "accepts agreeing foreign hosts",
		catalog: { acme: { [id]: lowHigh }, zeta: { [id]: lowHigh } },
		result: lowHigh,
	},
	{ label: "honors a bare-id veto before a dial", catalog: { acme: { [id]: null }, zeta: { [id]: lowHigh } } },
	{ label: "honors a bare-id veto after a dial", catalog: { acme: { [id]: lowHigh }, zeta: { [id]: null } } },
	{ label: "retains the guess on network failure", catalog: undefined },
	{ label: "retains the guess when the catalog has no match", catalog: { acme: { other: lowHigh } } },
];

test.each(cases)("$label", async ({ catalog, result, target = id }) => {
	const { discover, catalogRequests } = host(catalog, [target]);
	const models = await discover();
	expect(models?.map(model => model.id)).toEqual([target]);
	expect(models?.[0]?.thinking).toEqual(result ? ladder(result) : undefined);
	expect(catalogRequests).toEqual([catalogUrl]);
});

test("does not consult the catalog for reviewed tiers or non-reasoning rows", async () => {
	const plain = "plain-chat-9b";
	const { discover, catalogRequests } = host({ moonshotai: { [reviewed]: foreign, [plain]: lowHigh } }, [
		reviewed,
		plain,
	]);
	const models = await discover();
	expect(models?.find(model => model.id === reviewed)?.thinking?.efforts).toEqual(full);
	expect(models?.find(model => model.id === plain)?.reasoning).toBeUndefined();
	expect(models?.find(model => model.id === plain)?.thinking).toBeUndefined();
	expect(catalogRequests).toEqual([]);
});

test("a provider-wide unknown-class ladder yields to published tiers", async () => {
	const baseUrl = "https://api.novita.ai/openai/v1";
	const id = "acme/nebula-9b";
	const fetch: FetchImpl = async input =>
		String(input) === `${baseUrl}/models`
			? Response.json({
					data: [
						{
							id,
							features: ["reasoning", "function-calling"],
							endpoints: ["chat/completions"],
							max_output_tokens: 32_768,
						},
					],
				})
			: Response.json(sharedCatalog({ novita: { [id]: lowHigh } }));
	const models = await novitaModelManagerOptions({ apiKey: "key", baseUrl, fetch }).fetchDynamicModels?.();
	const model = models?.[0];
	if (!model) throw new Error("Novita did not discover the model");
	expect(resolveModelPolicy({ ...model, thinking: undefined }).thinking?.efforts).not.toEqual(lowHigh);
	expect(resolveModelPolicy(model).thinking?.efforts).toEqual(lowHigh);
});

test("coalesces concurrent refreshes, but isolates data by fetch implementation", async () => {
	const a = host({ moonshotai: { [id]: lowHigh } });
	const b = host({ moonshotai: { [id]: foreign } });
	const [first, concurrent, other] = await Promise.all([a.discover(), a.discover(), b.discover()]);
	expect(first?.[0]?.thinking).toEqual(ladder(lowHigh));
	expect(concurrent?.[0]?.thinking).toEqual(ladder(lowHigh));
	expect(other?.[0]?.thinking).toEqual(ladder(foreign));
	expect(a.catalogRequests).toEqual([catalogUrl]);
	expect(b.catalogRequests).toEqual([catalogUrl]);
});

test("keeps the last good ladder when the catalog refresh fails", async () => {
	const { discover, catalogRequests, fail } = host({ moonshotai: { [id]: lowHigh } });
	expect((await discover())?.[0]?.thinking).toEqual(ladder(lowHigh));
	fail();
	expect((await discover())?.[0]?.thinking).toEqual(ladder(lowHigh));
	expect(catalogRequests).toEqual([catalogUrl, catalogUrl]);
});

test("explicit persistent support keeps the tier; without it the tier is stripped", () => {
	const spec = (supportsPersistentThinking?: boolean) =>
		fixtureModel("acme-persistent-model", "openai-completions", "acme", {
			thinking: {
				mode: "effort",
				efforts: [Effort.Low, Effort.High, Effort.Persistent],
				defaultLevel: Effort.Persistent,
			},
			...(supportsPersistentThinking !== undefined ? { supportsPersistentThinking } : {}),
		});
	const kept = resolveModelPolicy(spec(true)).thinking;
	expect(kept?.efforts).toEqual([Effort.Low, Effort.High, Effort.Persistent]);
	// `persistent` is an opt-in mode, never the inferred default depth.
	expect(kept?.defaultLevel).toBe(Effort.Low);
	for (const flag of [false, undefined] as const) {
		const stripped = resolveModelPolicy(spec(flag)).thinking;
		expect(stripped?.efforts).toEqual([Effort.Low, Effort.High]);
		expect(stripped?.defaultLevel).toBe(Effort.Low);
	}
});
