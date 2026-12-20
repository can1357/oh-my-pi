import { describe, expect, test } from "bun:test";
import { toFireworksPublicModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { ollamaCloudModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/ollama";
import { googleModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/google";
import {
	anthropicModelManagerOptions,
	deepinfraModelManagerOptions,
	deepseekModelManagerOptions,
	fireworksModelManagerOptions,
	mistralModelManagerOptions,
	sambanovaModelManagerOptions,
	umansModelManagerOptions,
	xaiModelManagerOptions,
	xaiOAuthModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const GATEWAY = "https://gateway.example/v1";

/** A gateway listing `ids` in the wire shape each discovery path reads; other hosts list nothing. */
function gateway(ids: string[]): FetchImpl {
	return async input => {
		const url = new URL(String(input));
		if (url.host !== "gateway.example") return Response.json({});
		const path = url.pathname;
		if (path.endsWith("/models/info")) return Response.json(Object.fromEntries(ids.map(id => [id, {}])));
		if (path.includes("/accounts/fireworks/models")) {
			return Response.json({ models: ids.map(name => ({ name, supportsServerless: true, state: "READY" })) });
		}
		if (path.endsWith("/api/tags")) return Response.json({ models: ids.map(id => ({ model: id, name: id })) });
		if (path.endsWith("/api/show")) return Response.json({ capabilities: ["completion"] });
		return Response.json({
			object: "list",
			data: ids.map(id => ({ id, object: "model", metadata: { tags: ["chat"] } })),
		});
	};
}

const firstId = (provider: "deepinfra" | "umans" | "fireworks" | "ollama-cloud" | "sambanova") =>
	getBundledModels(provider)[0]!.id;

// The providers whose discovery maps listings itself, beside one on the shared OpenAI-compatible fetcher.
const cases = [
	{
		provider: "deepinfra",
		id: firstId("deepinfra"),
		create: (fetch: FetchImpl) => deepinfraModelManagerOptions({ baseUrl: GATEWAY, fetch }),
	},
	{
		provider: "umans",
		id: firstId("umans"),
		create: (fetch: FetchImpl) => umansModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }),
	},
	{
		provider: "fireworks",
		id: toFireworksPublicModelId(firstId("fireworks")),
		create: (fetch: FetchImpl) => fireworksModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }),
	},
	{
		provider: "ollama-cloud",
		id: firstId("ollama-cloud"),
		create: (fetch: FetchImpl) => ollamaCloudModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }),
	},
	{
		provider: "sambanova",
		id: firstId("sambanova"),
		create: (fetch: FetchImpl) => sambanovaModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch }),
	},
];

describe("a listing under the provider's own prefix", () => {
	test.each(cases)(
		"$provider maps it as its bare listing, under the listed wire id",
		async ({ provider, id, create }) => {
			const listed = `${provider}/${id}`;
			const rows = await create(gateway([listed])).fetchDynamicModels?.();
			expect(rows?.find(row => row.id === id)?.requestModelId).toBe(listed);
			expect(rows?.some(row => row.id.startsWith(`${provider}/`))).toBe(false);

			// Control: the bare listing maps to the same id without the listed wire id.
			const bare = await create(gateway([id])).fetchDynamicModels?.();
			expect(bare?.find(row => row.id === id)).toBeDefined();
			expect(bare?.find(row => row.id === id)?.requestModelId).not.toBe(listed);
		},
	);

	test.each(cases)(
		"$provider keeps the bare listing of a model listed both ways",
		async ({ id, provider, create }) => {
			const listed = `${provider}/${id}`;
			for (const ids of [
				[listed, id],
				[id, listed],
			]) {
				const rows = await create(gateway(ids)).fetchDynamicModels?.();
				expect(rows?.filter(row => row.id === id)).toHaveLength(1);
				expect(rows?.find(row => row.id === id)?.requestModelId).not.toBe(listed);
			}
		},
	);

	test("xai-oauth sends each curated model it injects under that model's own id", async () => {
		// Curation injects curated ids the listing lacks by copying the first listed row.
		const id = getBundledModels("xai-oauth")[0]!.id;
		const listed = `xai-oauth/${id}`;
		const create = (ids: string[]) =>
			xaiOAuthModelManagerOptions({ apiKey: "k", baseUrl: GATEWAY, fetch: gateway(ids) }).fetchDynamicModels?.();
		const rows = (await create([listed])) ?? [];
		const injected = rows.filter(row => row.id !== id);
		expect(injected.length).toBeGreaterThan(0);
		expect(injected.filter(row => row.requestModelId !== `xai-oauth/${row.id}`).map(row => row.id)).toEqual([]);

		// Control: under a bare listing no injected row sends the listed model's id.
		const bare = ((await create([id])) ?? []).filter(row => row.id !== id);
		expect(bare.length).toBeGreaterThan(0);
		expect(bare.filter(row => (row.requestModelId ?? row.id) === id).map(row => row.id)).toEqual([]);
	});

	test("a redirected Anthropic listing under the prefix with no display name takes its models.dev name", async () => {
		// The mapper sees the bare id (`ListingRoster`); the listed id says the listing had the
		// prefix. Such a row is named from models.dev, and a bare one keeps its id.
		const fetch: FetchImpl = async input => {
			if (new URL(String(input)).host === "gateway.example") {
				return Response.json({
					data: [
						{ id: "anthropic/claude-prefixname-9" },
						{ id: "claude-barename-9" },
						{ id: "anthropic/claude-nodev-9" },
					],
				});
			}
			const model = (name: string) => ({ name, tool_call: true, limit: { context: 100_000, output: 8_000 } });
			return Response.json({
				anthropic: {
					models: {
						"claude-prefixname-9": model("Claude Prefix Name 9"),
						"claude-barename-9": model("Claude Bare Name 9"),
					},
				},
			});
		};
		const rows =
			(await anthropicModelManagerOptions({
				apiKey: "k",
				baseUrl: GATEWAY,
				fetch,
				redirected: true,
			}).fetchDynamicModels?.()) ?? [];
		expect(
			Object.fromEntries(rows.map(row => [row.id, { name: row.name, wire: row.requestModelId ?? row.id }])),
		).toEqual({
			"claude-prefixname-9": { name: "Claude Prefix Name 9", wire: "anthropic/claude-prefixname-9" },
			"claude-barename-9": { name: "claude-barename-9", wire: "claude-barename-9" },
			// No models.dev entry and no display name: named as listed.
			"claude-nodev-9": { name: "anthropic/claude-nodev-9", wire: "anthropic/claude-nodev-9" },
		});
	});

	test.each([
		{ provider: "xai", id: "grok-nodev-9", create: xaiModelManagerOptions },
		{ provider: "mistral", id: "mistral-nodev-9", create: mistralModelManagerOptions },
		{ provider: "deepseek", id: "deepseek-nodev-9", create: deepseekModelManagerOptions },
		{ provider: "google", id: "gemini-nodev-9", create: googleModelManagerOptions },
	] as const)(
		"a $provider listing under the prefix with no name of its own is named as listed",
		async ({ provider, id, create }) => {
			// A row nothing names keeps its listed id as its name; the bare id the mapper sees is no
			// better name. A row the catalog or the endpoint names keeps that name.
			const listed = `${provider}/${id}`;
			const fetch: FetchImpl = async input => {
				if (new URL(String(input)).host !== "gateway.example") return Response.json({});
				return provider === "google"
					? Response.json({
							models: [{ name: `models/${listed}`, supportedGenerationMethods: ["generateContent"] }],
						})
					: Response.json({ data: [{ id: listed }] });
			};
			const options = (create as (config: object) => { fetchDynamicModels?: () => Promise<unknown> })({
				apiKey: "k",
				baseUrl: GATEWAY,
				fetch,
				redirected: true,
			});
			const rows = ((await options.fetchDynamicModels?.()) ?? []) as { id: string; name: string }[];
			expect(rows.find(row => row.id === id)?.name).toBe(listed);
		},
	);
});
