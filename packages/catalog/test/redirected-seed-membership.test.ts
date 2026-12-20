/**
 * An authored seed row (Command Code's `typesafe/jev`, OpenCode Zen's System One judges) is
 * bundled, kind `judge`, so the model manager's merge keeps it beside an
 * authoritative listing that prunes every chat row. At an endpoint redirected away from the
 * provider's own, the resolved roster offers such a seed only when that endpoint listed it,
 * sent under the id it listed; the provider's own endpoint serves every seed, listed or not.
 */
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { writeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { type ModelManagerOptions, resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import {
	commandCodeModelManagerOptions,
	openaiModelManagerOptions,
	opencodeZenModelManagerOptions,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Api, FetchImpl, Model } from "@oh-my-pi/pi-catalog/types";

const PROXY = "https://gateway.example/v1";
const ZEN_JUDGES = ["jev-1.13", "jev-1.13-free", "jev-1.14", "gemini-decision-1", "gpt-6-luna-decision"];
const SEED_IDS = ["typesafe/jev", ...ZEN_JUDGES];
/** Every OpenCode Zen judge, sent under its own id. */
const zenJudgesByOwnId = Object.fromEntries(ZEN_JUDGES.map(id => [id, id]));

type Manager = (baseUrl: string | undefined, fetch: FetchImpl) => ModelManagerOptions<Api>;
const commandcode: Manager = (baseUrl, fetch) => commandCodeModelManagerOptions({ apiKey: "k", baseUrl, fetch });
const opencodeZen: Manager = (baseUrl, fetch) => opencodeZenModelManagerOptions({ apiKey: "k", baseUrl, fetch });

/** Serves `listing` as the endpoint's model list, with the shared catalog down; throws while `endpoint.down`. */
function listingFetch(listing: readonly string[], endpoint = { down: false }): FetchImpl {
	return async input => {
		if (new URL(String(input)).host === "catalog.stencil.so") return Response.json({}, { status: 503 });
		if (endpoint.down) throw new Error("endpoint down");
		return Response.json({ data: listing.map(id => ({ id })) });
	};
}

/** The seed rows `models` offers, each by the id it is sent under. */
function offeredSeeds(models: readonly Model[]): Partial<Record<string, string>> {
	return Object.fromEntries(
		models.filter(model => SEED_IDS.includes(model.id)).map(model => [model.id, model.requestModelId ?? model.id]),
	);
}

async function withCacheDb(run: (cacheDbPath: string) => Promise<void>): Promise<void> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-catalog-redirected-seeds-"));
	try {
		await run(path.join(dir, "models.db"));
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
}

describe("a redirected endpoint's resolved roster offers a seed only when the endpoint lists it", () => {
	test.each([
		{ name: "Command Code's typesafe/jev, unlisted", manager: commandcode, listing: ["glm-5"], expected: {} },
		{
			name: "OpenCode Zen's judges, unlisted",
			manager: opencodeZen,
			listing: ["glm-5"],
			expected: {},
		},
		{
			name: "Command Code's typesafe/jev, listed",
			manager: commandcode,
			listing: ["glm-5", "typesafe/jev"],
			expected: { "typesafe/jev": "typesafe/jev" },
		},
		{
			name: "OpenCode Zen's jev-1.13, listed bare",
			manager: opencodeZen,
			listing: ["glm-5", "jev-1.13"],
			expected: { "jev-1.13": "jev-1.13" },
		},
		{
			name: "OpenCode Zen's jev-1.13, listed under the provider's prefix",
			manager: opencodeZen,
			listing: ["glm-5", "opencode-zen/jev-1.13"],
			expected: { "jev-1.13": "opencode-zen/jev-1.13" },
		},
	])("$name", async ({ manager, listing, expected }) => {
		await withCacheDb(async cacheDbPath => {
			const resolved = await resolveProviderModels(
				{ ...manager(PROXY, listingFetch(listing)), cacheDbPath },
				"online",
			);
			expect(resolved.source).toBe("provider");
			expect(resolved.models.some(model => model.id === "glm-5")).toBe(true);
			expect(offeredSeeds(resolved.models)).toEqual(expected);
		});
	});

	test.each([
		{ name: "Command Code", manager: commandcode, listing: ["glm-5"], expected: {} },
		{
			name: "OpenCode Zen",
			manager: opencodeZen,
			listing: ["glm-5", "jev-1.13"],
			expected: { "jev-1.13": "jev-1.13" },
		},
	])(
		"$name's cached proxy roster keeps only the seeds the proxy listed, with the proxy down",
		async ({ manager, listing, expected }) => {
			await withCacheDb(async cacheDbPath => {
				const endpoint = { down: false };
				const options = { ...manager(PROXY, listingFetch(listing, endpoint)), cacheDbPath };
				await resolveProviderModels(options, "online");
				endpoint.down = true;
				for (const strategy of ["online", "offline"] as const) {
					const resolved = await resolveProviderModels(options, strategy);
					expect(resolved.source).toBe("cache");
					expect(offeredSeeds(resolved.models)).toEqual(expected);
				}
			});
		},
	);

	test("OpenAI's bundled Decisions judge is absent when the proxy lists neither it nor its target", async () => {
		await withCacheDb(async cacheDbPath => {
			const options = openaiModelManagerOptions({ baseUrl: PROXY, apiKey: "k", fetch: listingFetch(["gpt-4o"]) });
			const { models } = await resolveProviderModels({ ...options, cacheDbPath }, "online");
			expect(models.some(model => model.id === "gpt-4o")).toBe(true);
			expect(models.some(model => model.id === "gpt-6-luna-decisions")).toBe(false);
		});
	});

	test.each(["gpt-6-luna", "openai/gpt-6-luna"])("the listed target %s restores the Decisions judge", async target => {
		await withCacheDb(async cacheDbPath => {
			const options = {
				...openaiModelManagerOptions({ baseUrl: PROXY, apiKey: "k", fetch: listingFetch([target]) }),
				cacheDbPath,
			};
			for (const strategy of ["online", "offline"] as const) {
				const { models } = await resolveProviderModels(options, strategy);
				const judge = models.find(model => model.id === "gpt-6-luna-decisions");
				expect(judge).toMatchObject({
					kind: "judge",
					api: "openai-decisions",
					baseUrl: PROXY,
					requestModelId: target,
				});
			}
		});
	});

	test("a legacy merged snapshot cannot vouch for a proxy's bundled seed", async () => {
		await withCacheDb(async cacheDbPath => {
			const options = { ...commandcode(PROXY, listingFetch([])), cacheDbPath };
			const seed = getBundledModel("commandcode", "typesafe/jev")!;
			writeModelCache(options.cacheProviderId!, Date.now(), [seed], true, "legacy", cacheDbPath);
			const resolved = await resolveProviderModels(options, "offline");
			expect(offeredSeeds(resolved.models)).toEqual({});
		});
	});

	test.each([
		{ form: "whitespace", baseUrl: "   " },
		{ form: "empty", baseUrl: "" },
		{ form: "omitted", baseUrl: undefined },
		{ form: "canonical", baseUrl: "https://opencode.ai/inference" },
		{ form: "canonical /v1", baseUrl: "https://opencode.ai/inference/v1" },
	])("OpenCode Zen keeps vendor judges with a $form base URL", async ({ baseUrl }) => {
		await withCacheDb(async cacheDbPath => {
			const urls: string[] = [];
			const fetch: FetchImpl = async input => {
				const url = String(input);
				if (new URL(url).host === "catalog.stencil.so") return Response.json({}, { status: 503 });
				urls.push(url);
				return Response.json({ data: [{ id: "glm-5" }] });
			};
			const result = await resolveProviderModels({ ...opencodeZen(baseUrl, fetch), cacheDbPath }, "online");
			expect(urls).toEqual(["https://opencode.ai/inference/v1/models"]);
			expect(offeredSeeds(result.models)).toEqual(zenJudgesByOwnId);
		});
	});

	test.each([
		{ name: "Command Code", manager: commandcode, expected: { "typesafe/jev": "typesafe/jev" } },
		{ name: "OpenCode Zen", manager: opencodeZen, expected: zenJudgesByOwnId },
	])("$name's own endpoint offers every seed, listed or not", async ({ manager, expected }) => {
		// Control: the filter fires only at a redirected endpoint.
		await withCacheDb(async cacheDbPath => {
			const resolved = await resolveProviderModels(
				{ ...manager(undefined, listingFetch(["glm-5"])), cacheDbPath },
				"online",
			);
			expect(resolved.source).toBe("provider");
			expect(offeredSeeds(resolved.models)).toEqual(expected);
		});
	});
});

describe("an api-scoped endpoint override sends only the seeds of the APIs it names to the endpoint", () => {
	type Scoped = (baseUrlApis: readonly Api[], fetch: FetchImpl) => ModelManagerOptions<Api>;
	const scoped: Record<"commandcode" | "opencode-zen" | "openai", Scoped> = {
		commandcode: (baseUrlApis, fetch) =>
			commandCodeModelManagerOptions({ apiKey: "k", baseUrl: PROXY, baseUrlApis, fetch }),
		"opencode-zen": (baseUrlApis, fetch) =>
			opencodeZenModelManagerOptions({ apiKey: "k", baseUrl: PROXY, baseUrlApis, fetch }),
		openai: (baseUrlApis, fetch) => openaiModelManagerOptions({ apiKey: "k", baseUrl: PROXY, baseUrlApis, fetch }),
	};
	/** Each judge at its vendor root, sent under its authored id. */
	const vendorJudges = {
		commandcode: { "typesafe/jev": ["typesafe/jev", "https://api.commandcode.ai/provider"] },
		"opencode-zen": Object.fromEntries(
			ZEN_JUDGES.map(id => [id, [id, "https://opencode.ai/inference/systemone"] as const]),
		),
		openai: { "gpt-6-luna-decisions": ["gpt-6-luna", "https://api.openai.com/v1"] },
	} as const;

	/** Each judge row `models` offers: the id it is sent under and its request root. */
	function offeredJudges(models: readonly Model[]): Partial<Record<string, readonly [string, string]>> {
		return Object.fromEntries(
			models
				.filter(model => model.kind === "judge")
				.map(model => [model.id, [model.requestModelId ?? model.id, model.baseUrl] as const]),
		);
	}

	test.each([
		{ provider: "commandcode", listing: ["glm-5"] },
		{ provider: "commandcode", listing: ["glm-5", "typesafe/jev"] },
		{ provider: "opencode-zen", listing: ["glm-5"] },
		{ provider: "opencode-zen", listing: ["glm-5", "jev-1.13", "opencode-zen/jev-1.13-free"] },
		{ provider: "openai", listing: ["gpt-4o"] },
		{ provider: "openai", listing: ["gpt-4o", "gpt-6-luna-decisions", "openai/gpt-6-luna"] },
	] as const)(
		"a completions-scoped proxy listing $listing leaves $provider's judges at the vendor, live and cached",
		async ({ provider, listing }) => {
			// The judges' APIs (Decisions, System One) stay at the vendor root, which serves them listed or
			// not; a row the proxy lists under a judge's id neither hosts it nor renames its wire id.
			await withCacheDb(async cacheDbPath => {
				const endpoint = { down: false };
				const options = {
					...scoped[provider](["openai-completions"], listingFetch(listing, endpoint)),
					cacheDbPath,
				};
				expect(options.listedOnlyModelIds?.size ?? 0).toBe(0);
				const live = await resolveProviderModels(options, "online");
				expect(live.source).toBe("provider");
				expect(offeredJudges(live.models)).toEqual(vendorJudges[provider]);
				endpoint.down = true;
				for (const strategy of ["online", "offline"] as const) {
					const cached = await resolveProviderModels(options, strategy);
					expect({ strategy, judges: offeredJudges(cached.models) }).toEqual({
						strategy,
						judges: vendorJudges[provider],
					});
				}
			});
		},
	);

	test("a Responses-scoped proxy gates OpenAI's Responses seeds and leaves its Decisions judge at the vendor", async () => {
		await withCacheDb(async cacheDbPath => {
			const fetch = listingFetch(["gpt-4o", "daybreak-red-latest"]);
			const options = { ...scoped.openai(["openai-responses"], fetch), cacheDbPath };
			expect([...(options.listedOnlyModelIds ?? [])].sort()).toEqual([
				"daybreak-blue-latest",
				"daybreak-red-latest",
				"gpt-5.6-cyber",
			]);
			const { models } = await resolveProviderModels(options, "online");
			const responsesSeeds = models.filter(
				model => model.id.startsWith("daybreak-") || model.id === "gpt-5.6-cyber",
			);
			expect(responsesSeeds.map(model => model.id)).toEqual(["daybreak-red-latest"]);
			expect(offeredJudges(models)).toEqual(vendorJudges.openai);
		});
	});

	test.each([
		{ provider: "commandcode", api: "typesafe", listing: ["glm-5"], expected: {} },
		{
			provider: "commandcode",
			api: "typesafe",
			listing: ["glm-5", "commandcode/typesafe/jev"],
			expected: { "typesafe/jev": "commandcode/typesafe/jev" },
		},
		{
			provider: "opencode-zen",
			api: "typesafe",
			listing: ["glm-5", "opencode-zen/jev-1.13"],
			expected: { "jev-1.13": "opencode-zen/jev-1.13" },
		},
		{ provider: "openai", api: "openai-decisions", listing: ["gpt-4o"], expected: {} },
		{
			provider: "openai",
			api: "openai-decisions",
			listing: ["gpt-4o", "openai/gpt-6-luna"],
			expected: { "gpt-6-luna-decisions": "openai/gpt-6-luna" },
		},
	] as const)(
		"a proxy scoped to $provider's judge API $api offers the judge only as listed: $listing",
		async ({ provider, api, listing, expected }) => {
			// Control: a scope naming the judge's API sends the judge to the proxy, which offers it only
			// as listed, as with an unscoped URL. Its request root is the registry's to apply.
			await withCacheDb(async cacheDbPath => {
				const options = { ...scoped[provider]([api], listingFetch(listing)), cacheDbPath };
				expect(options.listedOnlyModelIds?.size).toBeGreaterThan(0);
				const { models } = await resolveProviderModels(options, "online");
				const judges = models.filter(model => model.kind === "judge");
				const wires: Partial<Record<string, string>> = Object.fromEntries(
					judges.map(model => [model.id, model.requestModelId ?? model.id]),
				);
				expect(wires).toEqual(expected);

				// The cache still names this gateway, but the new scope sends its judges
				// back to the vendor. Never replay the old gateway's spelling or request root.
				const narrowed = await resolveProviderModels(
					{
						...scoped[provider](["openai-completions"], listingFetch([])),
						cacheDbPath,
					},
					"offline",
				);
				expect(offeredJudges(narrowed.models)).toEqual(vendorJudges[provider]);
			});
		},
	);

	/** Every OpenAI seed except the Decisions judge, at its vendor root under its authored id. */
	const openaiVendorSeeds = Object.fromEntries(
		seedModels("openai")
			.filter(seed => seed.api !== "openai-decisions")
			.map(seed => [seed.id, [seed.requestModelId ?? seed.id, seed.baseUrl] as const]),
	);
	const proxyJudge = { "gpt-6-luna-decisions": ["openai/gpt-6-luna", PROXY] } as const;

	/** Each OpenAI seed row `models` offers: the id it is sent under and its request root. */
	function offeredOpenAISeeds(models: readonly Model[]): Partial<Record<string, readonly [string, string]>> {
		const seedIds = new Set(seedModels("openai").map(seed => seed.id));
		return Object.fromEntries(
			models
				.filter(model => seedIds.has(model.id))
				.map(model => [model.id, [model.requestModelId ?? model.id, model.baseUrl] as const]),
		);
	}

	test.each([
		{
			name: "unscoped to Decisions-scoped",
			from: undefined,
			to: ["openai-decisions"],
			before: { ...proxyJudge, "daybreak-red-latest": ["daybreak-red-latest", PROXY] },
			after: { ...openaiVendorSeeds, ...proxyJudge },
		},
		{
			name: "Decisions-scoped to unscoped",
			from: ["openai-decisions"],
			to: undefined,
			before: { ...openaiVendorSeeds, ...proxyJudge },
			after: proxyJudge,
		},
	] as const)(
		"an OpenAI scope change, $name, keeps the cached listing of each seed whose endpoint stays",
		async ({ from, to, before, after }) => {
			// The Decisions judge goes to the proxy under both scopes, so the proxy's cached listing of its
			// target still proves it. Every other seed changes endpoint: a proxy row does not show how the
			// vendor serves it, and a vendor row does not show that the proxy lists it.
			await withCacheDb(async cacheDbPath => {
				const listing = ["gpt-4o", "openai/gpt-6-luna", "daybreak-red-latest"];
				const endpoint = { down: false };
				const options = (baseUrlApis: readonly Api[] | undefined) => ({
					...openaiModelManagerOptions({
						apiKey: "k",
						baseUrl: PROXY,
						baseUrlApis,
						fetch: listingFetch(listing, endpoint),
					}),
					cacheDbPath,
				});
				const live = await resolveProviderModels(options(from), "online");
				expect(offeredOpenAISeeds(live.models)).toEqual(before);
				endpoint.down = true;
				for (const strategy of ["online", "offline"] as const) {
					const changed = await resolveProviderModels(options(to), strategy);
					expect({ strategy, seeds: offeredOpenAISeeds(changed.models) }).toEqual({ strategy, seeds: after });
				}
			});
		},
	);
});
