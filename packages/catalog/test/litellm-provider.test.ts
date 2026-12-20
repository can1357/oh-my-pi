import { afterEach, describe, expect, test, vi } from "bun:test";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModelReferenceIndex, resolveModelReference } from "@oh-my-pi/pi-catalog/identity";
import {
	type FetchLiteLLMRichModelsOptions,
	fetchLiteLLMRichModels,
	litellmModelManagerOptions,
	resolveLiteLLMApi,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { Api, FetchImpl, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { resolveOpenAICompatPolicy } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { fixtureModel } from "./helpers/ucatalog1";

const ORIGINAL_LITELLM_BASE_URL = Bun.env.LITELLM_BASE_URL;
const MODELS_DEV_URL = "https://catalog.stencil.so/models.json.zstd";
const BASE = "http://primary:4000";
const MODELS = "/v1/models";
const GROUP = "/model_group/info";
const V2 = "/v2/model/info";
const INFO = "/model/info";
const V1_INFO = "/v1/model/info";
const RICH_PATHS = [GROUP, V2, INFO, V1_INFO];
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Path (with query) → response: a number is an HTTP status, anything else a JSON body; unrouted paths 404. */
type Routes = Record<string, unknown>;

function inputUrl(input: string | URL | Request): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.toString();
	return input.url;
}

function gateway(routes: Routes, catalog: unknown = {}) {
	const calls: string[] = [];
	const requests: { url: string; init?: RequestInit }[] = [];
	const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = inputUrl(input);
		if (url === MODELS_DEV_URL) return Response.json(catalog);
		const { pathname, search } = new URL(url);
		calls.push(pathname + search);
		requests.push({ url, init });
		const route = routes[pathname + search];
		if (route === undefined) return new Response("Not Found", { status: 404 });
		if (typeof route === "number") return new Response("{}", { status: route });
		return Response.json(route);
	}) as FetchImpl;
	return { fetch, calls, requests };
}

async function discover(routes: Routes, { catalog, apiKey = "sk-rich" }: { catalog?: unknown; apiKey?: string } = {}) {
	const gw = gateway(routes, catalog);
	const models = await litellmModelManagerOptions({
		apiKey,
		baseUrl: `${BASE}/v1`,
		fetch: gw.fetch,
	}).fetchDynamicModels?.();
	return { ...gw, models, byId: (id: string) => models?.find(model => model.id === id) };
}

async function rich(routes: Routes, options: Partial<FetchLiteLLMRichModelsOptions<Api>> = {}) {
	const gw = gateway(routes);
	const models = await fetchLiteLLMRichModels<Api>({
		api: "openai-completions",
		provider: "litellm",
		baseUrl: `${BASE}/v1`,
		fetch: gw.fetch,
		...options,
	});
	return { ...gw, models };
}

const ids = (...list: string[]) => ({ data: list.map(id => ({ id })) });
const rows = (...data: Record<string, unknown>[]) => ({ data });
const catalogOf = (provider: string, models: Record<string, unknown>) => ({ [provider]: { models } });
const routesOf = (models: readonly ModelSpec<Api>[] | null | undefined) =>
	models?.map(model => ({ id: model.id, api: model.api, kind: model.kind }));

/** The empty row LiteLLM emits for a key scoped to a sentinel model group. */
const placeholder = (modelGroup: string, modelInfo: Record<string, unknown> = {}) => ({
	model_group: modelGroup,
	model_name: null,
	providers: [],
	model_info: { max_input_tokens: null, supports_vision: null, ...modelInfo },
});

afterEach(() => {
	if (ORIGINAL_LITELLM_BASE_URL === undefined) delete Bun.env.LITELLM_BASE_URL;
	else Bun.env.LITELLM_BASE_URL = ORIGINAL_LITELLM_BASE_URL;
	vi.restoreAllMocks();
});

describe("LiteLLM provider discovery", () => {
	test("recovers a bare catalog name without changing its namespaced selector", async () => {
		const { byId } = await discover({
			[MODELS]: ids("team/gpt-6-sol"),
			[GROUP]: rows({
				model_group: "team/gpt-6-sol",
				model_name: "team/gpt-6-sol",
				providers: ["openai"],
				supports_vision: true,
				max_input_tokens: 196_000,
				max_output_tokens: 24_000,
			}),
		});
		const spec = byId("team/gpt-6-sol");
		if (spec?.api !== "openai-responses") throw new Error("expected the OpenAI Responses transport");
		const model = buildModel({ ...spec, api: spec.api });
		expect(model.name).toBe("GPT-6 Sol");
		expect(`${model.provider}/${model.id}`).toBe("litellm/team/gpt-6-sol");
		expect(model.compat).toMatchObject({ wireModelIdMode: "raw" });
		expect(spec).toMatchObject({ cost: FREE, contextWindow: 196_000, maxTokens: 24_000 });
	});

	test.each([
		{ id: "openai/gpt-6.1-sol", modelName: "Team Sol (2x usage)", catalog: {}, name: "Team Sol" },
		{ id: "minimax-m3", modelName: "MiniMax M3 (3x usage)", catalog: {}, name: "MiniMax M3" },
		{
			id: "openai/gpt-6.1-sol",
			modelName: "openai/gpt-6.1-sol",
			catalog: catalogOf("openai", { "openai/gpt-6.1-sol": { name: "GPT-6.1 Sol Deployment", tool_call: true } }),
			name: "GPT-6.1 Sol Deployment",
		},
	])("names $id with model_name $modelName as $name", async ({ id, modelName, catalog, name }) => {
		const { byId } = await discover(
			{
				[MODELS]: ids(id),
				[GROUP]: rows({ model_group: id, model_name: modelName, providers: ["openai"], supports_vision: true }),
			},
			{ catalog },
		);
		expect(byId(id)?.name).toBe(name);
	});

	test.each(["rich", "models"] as const)(
		"keeps bare-reference routing and pricing out of %s proxy discovery",
		async endpoint => {
			const proxied = ["azure/gpt-5.6-sol-pro", "volcengine/doubao-seed-1-6-250615", "proxy/claude-fable-5.1"];
			const { models, byId } = await discover({
				[MODELS]: ids(...proxied),
				[GROUP]:
					endpoint === "rich"
						? { data: proxied.map(id => ({ model_group: id, model_name: id, supports_vision: false })) }
						: undefined,
			});
			expect(byId(proxied[0])?.name).toBe("GPT-5.6 Sol Pro");
			expect(byId(proxied[2])?.name).toBe("Claude Fable 5.1");
			expect(models).toHaveLength(3);
			for (const model of models ?? []) {
				expect(model).not.toHaveProperty("requestModelId");
				expect(model.headers).toBeUndefined();
				expect(model.thinking).toBeUndefined();
				expect(model.cost).toEqual(FREE);
			}
		},
	);

	test.each([
		{ env: "http://litellm.example:4100/v1", baseUrl: undefined, expected: "http://litellm.example:4100/v1" },
		{
			env: "http://litellm-env.example:4100/v1",
			baseUrl: "http://litellm-config.example:4200/v1/",
			expected: "http://litellm-config.example:4200/v1",
		},
	])("resolves the base URL from config ahead of LITELLM_BASE_URL: $expected", async ({ env, baseUrl, expected }) => {
		Bun.env.LITELLM_BASE_URL = env;
		const gw = gateway({ [V2]: 500, [MODELS]: ids("openai/gpt-5") });
		const models = await litellmModelManagerOptions({
			apiKey: "sk-litellm-test",
			baseUrl,
			fetch: gw.fetch,
		}).fetchDynamicModels?.();

		expect(gw.requests.map(request => request.url)).toContain(`${expected}/models`);
		for (const { init } of gw.requests) {
			expect(init).toMatchObject({
				method: "GET",
				headers: { Accept: "application/json", Authorization: "Bearer sk-litellm-test" },
			});
		}
		expect(models).toMatchObject([{ id: "openai/gpt-5", baseUrl: expected }]);
	});

	test("falls back to /v1/models with catalog metadata while keeping LiteLLM transport", async () => {
		const { models, byId } = await discover(
			{ [V2]: 500, [MODELS]: ids("deepseek-v4-flash", "minimax-m3") },
			{
				catalog: catalogOf("ollama-cloud", {
					"deepseek-v4-flash": {
						name: "DeepSeek V4 Flash",
						tool_call: true,
						limit: { context: 64_000, output: 8_000 },
						cost: { input: 1, output: 2 },
					},
					"minimax-m3": {
						name: "MiniMax M3 (3x usage)",
						tool_call: true,
						limit: { context: 262_144, output: 8_192 },
					},
				}),
			},
		);
		expect(models).toHaveLength(2);
		expect(byId("deepseek-v4-flash")).toMatchObject({
			name: "DeepSeek V4 Flash",
			api: "openai-completions",
			provider: "litellm",
			baseUrl: `${BASE}/v1`,
			contextWindow: 64_000,
			maxTokens: 8_000,
			cost: { input: 1, output: 2 },
		});
		expect(byId("minimax-m3")).toMatchObject({ name: "MiniMax M3", contextWindow: 262_144, maxTokens: 8_192 });
	});

	test("does not inherit ClinePass metadata through a colliding bare model id (#10932)", async () => {
		const { models } = await discover(
			{
				[MODELS]: ids("glm-5.3-flash"),
				[GROUP]: rows({
					model_group: "glm-5.3-flash",
					model_name: "glm-5.3-flash",
					litellm_params: { model: "openrouter/z-ai/glm-5.3-flash" },
				}),
			},
			{
				catalog: {
					...catalogOf("cline-pass", {
						"cline-pass/glm-5.3-flash": {
							name: "cline-pass/glm-5.3-flash",
							tool_call: true,
							cost: { input: 0.15, output: 0.5 },
						},
					}),
					...catalogOf("zai", {
						"glm-5.3-flash": { name: "GLM-5.3-Flash", tool_call: true, cost: { input: 0.075, output: 0.25 } },
					}),
				},
			},
		);
		expect(models).toMatchObject([
			{ id: "glm-5.3-flash", name: "GLM-5.3-Flash", cost: { input: 0.075, output: 0.25 } },
		]);
	});

	test("does not inherit a colliding bundled model's provider-specific wire transport (#9938)", async () => {
		// A custom endpoint exposing `kimi-k3` must not inherit the bundled Fireworks
		// `wireModelIdMode: "fireworks"` (the proxy rejects `accounts/fireworks/models/kimi-k3`).
		// Only the effort map may cross the provider boundary; effort support is a host contract.
		const reference = {
			id: "kimi-k3",
			api: "openai-completions",
			provider: "fireworks",
			reasoning: true,
			compat: {
				wireModelIdMode: "fireworks",
				toolSchemaFlavor: "moonshot-mfjs",
				supportsReasoningEffort: true,
				reasoningEffortMap: { max: "max" },
			},
		} as unknown as ModelSpec<Api>;
		const { models } = await rich(
			{
				[GROUP]: rows({
					model_group: "kimi-k3",
					model_info: { max_input_tokens: 200_000, max_output_tokens: 32_000, supports_function_calling: true },
				}),
			},
			{
				provider: "e-infra",
				referenceResolver: id => (id === "kimi-k3" ? reference : undefined),
				resolveApi: (entry, id) => resolveLiteLLMApi(entry, id, "openai-completions"),
			},
		);

		expect(models).toHaveLength(1);
		const spec = models?.[0];
		expect(spec?.provider).toBe("e-infra");
		expect(spec?.compat).not.toHaveProperty("wireModelIdMode");
		expect(spec?.compat).not.toHaveProperty("toolSchemaFlavor");
		expect(spec?.compat).not.toHaveProperty("supportsReasoningEffort");
		expect(spec?.compat).toMatchObject({ reasoningEffortMap: { max: "max" } });
		expect(buildModel(spec as ModelSpec<"openai-completions">).compat.wireModelIdMode).toBe("raw");
	});

	test("never borrows the base model's price for an unpriced TEE route", async () => {
		const resolveReference = (id: string) => resolveModelReference(id, getBundledModelReferenceIndex());
		// Only the base model's row is bundled: it names the weights, not the route's price.
		expect(resolveReference("kimi-k3.1-pro:tee")?.cost.input).toBeGreaterThan(0);
		const { models } = await rich(
			{ [GROUP]: rows({ model_group: "kimi-k3.1-pro:tee", model_info: { max_input_tokens: 200_000 } }) },
			{ referenceResolver: id => resolveReference(id) as ModelSpec<Api> | undefined },
		);
		expect(models?.[0]?.cost).toEqual(FREE);
	});

	test("preserves generic effort support when rich metadata and references omit it", async () => {
		const { models } = await rich(
			{ [GROUP]: rows({ model_group: "private-reasoner", supports_vision: false, supports_reasoning: true }) },
			{ provider: "private-litellm" },
		);
		expect(models).toHaveLength(1);
		const spec = models?.[0] as ModelSpec<"openai-completions">;
		expect(spec.compat).not.toHaveProperty("supportsReasoningEffort");
		expect(buildModel(spec).compat.supportsReasoningEffort).toBe(true);
	});

	interface RoutingCase {
		name: string;
		group: Record<string, unknown>[];
		v2?: Record<string, unknown>[];
		info?: Record<string, unknown>[];
		apis: Record<string, Api>;
	}
	/** A complete `/model_group/info` row of an OpenAI-backed group. */
	const openAIGroup = (id: string) => ({
		model_group: id,
		providers: ["openai"],
		mode: "chat",
		supports_vision: false,
	});
	/** `/v2/model/info` rows for a group's deployments, one per `litellm_params.model`. */
	const deployments = (id: string, models: readonly string[]) =>
		models.map(model => ({ model_name: id, litellm_params: { model }, model_info: { supports_vision: false } }));
	const openaiParams = { custom_llm_provider: "openai", model: "internal-model-name" };
	const routingCases: RoutingCase[] = [
		{
			name: "per-row backend evidence",
			group: [
				{ model_group: "team-reasoner", providers: ["openai"] },
				{ model_group: "configured-reasoner", litellm_params: openaiParams },
				{ model_group: "backend-reasoner", litellm_params: { model: "openai/gpt-5.6-sol" } },
				{ model_group: "base-reasoner", model_info: { base_model: "openai/gpt-5.4" } },
				{ model_group: "mixed-gpt", providers: ["openai", "azure"] },
				{ model_group: "claude-proxy", providers: ["anthropic"] },
			].map(row => ({ ...row, supports_vision: false })),
			apis: {
				"team-reasoner": "openai-responses",
				"configured-reasoner": "openai-responses",
				"backend-reasoner": "openai-responses",
				"base-reasoner": "openai-responses",
				"mixed-gpt": "openai-completions",
				"claude-proxy": "openai-completions",
			},
		},
		{
			name: "evidence merged across endpoints",
			group: [{ model_group: "aliased-openai" }, { model_group: "mixed-backend", providers: ["openai"] }],
			v2: [
				{ model_name: "aliased-openai", litellm_params: openaiParams, model_info: { supports_vision: false } },
				{ model_name: "mixed-backend", providers: ["openai", "azure"], model_info: { supports_vision: false } },
			],
			apis: { "aliased-openai": "openai-responses", "mixed-backend": "openai-completions" },
		},
		{
			name: "unknown routing keeps probing despite complete vision metadata",
			group: [{ model_group: "opaque-alias", supports_vision: false }],
			v2: [{ model_name: "opaque-alias", litellm_params: openaiParams, model_info: { supports_vision: false } }],
			apis: { "opaque-alias": "openai-responses" },
		},
		{
			name: "mixed providers within one endpoint",
			group: [
				{ model_group: "openai-last", providers: ["anthropic"] },
				{ model_group: "openai-last", providers: ["openai"] },
				{ model_group: "openai-first", providers: ["openai"] },
				{ model_group: "openai-first", providers: ["anthropic"] },
			].map(row => ({ ...row, supports_vision: false })),
			apis: { "openai-last": "openai-completions", "openai-first": "openai-completions" },
		},
		{
			// OpenAI answers Responses for these with 400 "not supported with the Responses API". The aliases name their
			// deployments only on the per-deployment endpoint, after their group rows already looked complete.
			name: "OpenAI-backed models the Responses heuristic excludes",
			group: [
				{ model_group: "gpt-5-search-api", providers: ["openai"] },
				{ model_group: "base-search", model_info: { base_model: "openai/gpt-5-search-api" } },
				{ model_group: "search-alias", providers: ["openai"], mode: "chat" },
				{ model_group: "bare-search-alias", providers: ["openai"], mode: "chat" },
			].map(row => ({ ...row, supports_vision: false })),
			v2: [
				{
					model_name: "search-alias",
					litellm_params: { model: "openai/gpt-5-search-api" },
					model_info: { supports_vision: false },
				},
				// The deployment names its model without the provider its group declares.
				{
					model_name: "bare-search-alias",
					litellm_params: { model: "gpt-5-search-api" },
					model_info: { supports_vision: false },
				},
			],
			apis: {
				"gpt-5-search-api": "openai-completions",
				"base-search": "openai-completions",
				"search-alias": "openai-completions",
				"bare-search-alias": "openai-completions",
			},
		},
		{
			name: "an alias whose deployment only the last model-info endpoint names",
			group: [{ model_group: "late-search-alias", providers: ["openai"], mode: "chat", supports_vision: false }],
			v2: [{ model_name: "late-search-alias", model_info: { supports_vision: false } }],
			info: [{ model_name: "late-search-alias", litellm_params: { model: "openai/gpt-5-search-api" } }],
			apis: { "late-search-alias": "openai-completions" },
		},
		{
			// LiteLLM may send any call to any deployment of a group, in whatever order the proxy lists them.
			name: "a group with one deployment Responses serves and one it refuses",
			group: ["split-alias", "split-bare-alias", "bare-split-alias", "bare-split", "bare-split-reversed"].map(
				openAIGroup,
			),
			v2: [
				...deployments("split-alias", ["openai/gpt-5.4", "openai/gpt-5-search-api"]),
				...deployments("split-bare-alias", ["openai/gpt-5-search-api", "gpt-5.4"]),
				...deployments("bare-split-alias", ["gpt-5.4", "openai/gpt-5-search-api"]),
				...deployments("bare-split", ["gpt-5-search-api", "gpt-5.4"]),
				...deployments("bare-split-reversed", ["gpt-5.4", "gpt-5-search-api"]),
			],
			apis: {
				"split-alias": "openai-completions",
				"split-bare-alias": "openai-completions",
				"bare-split-alias": "openai-completions",
				"bare-split": "openai-completions",
				"bare-split-reversed": "openai-completions",
			},
		},
		{
			// A group id is only a guess at its model: the deployment's own model decides.
			name: "an alias named like one model whose deployment serves another",
			group: ["team-search-api", "gpt-5-search-api-team", "gpt-5.4-team"].map(openAIGroup),
			v2: [
				...deployments("team-search-api", ["openai/gpt-5.4"]),
				...deployments("gpt-5-search-api-team", ["gpt-5.4"]),
				...deployments("gpt-5.4-team", ["gpt-5-search-api"]),
			],
			apis: {
				"team-search-api": "openai-responses",
				"gpt-5-search-api-team": "openai-responses",
				"gpt-5.4-team": "openai-completions",
			},
		},
	];
	test.each(routingCases)(
		"routes only OpenAI-backed rich models through Responses: $name",
		async ({ group, v2, info, apis }) => {
			const { models } = await discover({
				[MODELS]: ids(...Object.keys(apis)),
				[GROUP]: { data: group },
				[V2]: v2 && { data: v2 },
				[INFO]: info && { data: info },
			});
			expect(Object.fromEntries(models?.map(model => [model.id, model.api]) ?? [])).toEqual(apis);
		},
	);

	test("keeps a model the Responses heuristic excludes off a configured Responses fallback", async () => {
		const { models } = await rich(
			{
				[GROUP]: rows(
					...[
						{ model_group: "gpt-5-search-api", providers: ["openai"] },
						{ model_group: "claude-proxy", providers: ["anthropic"] },
					].map(row => ({ ...row, mode: "chat", supports_vision: false })),
				),
			},
			{ resolveApi: (entry, id) => resolveLiteLLMApi(entry, id, "openai-responses") },
		);
		expect(routesOf(models)).toEqual([
			{ id: "claude-proxy", api: "openai-responses", kind: undefined },
			{ id: "gpt-5-search-api", api: "openai-completions", kind: undefined },
		]);
		// A `/v1/models` row carries only its id: an OpenAI model the heuristic excludes still stays off Responses.
		const listed = ["openai/gpt-5-search-api", "gpt-5-search-api", "openai/gpt-5.4", "team-alias"];
		expect(listed.map(id => resolveLiteLLMApi({ id }, id, "openai-responses"))).toEqual([
			"openai-completions",
			"openai-completions",
			"openai-responses",
			"openai-responses",
		]);
	});

	test("lets a deployment's named provider replace a route guessed from the group id", async () => {
		const { models } = await rich(
			{
				[GROUP]: rows({ model_group: "gpt-5-search-api", mode: "chat", supports_vision: false }),
				[V2]: rows(...deployments("gpt-5-search-api", ["anthropic/claude-sonnet-4-5"])),
			},
			{ resolveApi: (entry, id) => resolveLiteLLMApi(entry, id, "openai-responses") },
		);
		expect(routesOf(models)).toEqual([{ id: "gpt-5-search-api", api: "openai-responses", kind: undefined }]);
	});

	test.each([
		{ order: ["azure/gpt-5.4", "gpt-5-search-api", "openai/gpt-5.4"] },
		{ order: ["gpt-5-search-api", "openai/gpt-5.4", "azure/gpt-5.4"] },
		// With no other OpenAI row, the group's provider list still names OpenAI for the bare deployment.
		{ order: ["azure/gpt-5.4", "gpt-5-search-api"] },
		{ order: ["gpt-5-search-api", "azure/gpt-5.4"] },
	])("keeps a mixed-provider group with a refused deployment off Responses: $order", async ({ order }) => {
		const { models } = await rich(
			{
				[GROUP]: rows({ ...openAIGroup("mixed-team"), providers: ["openai", "azure"] }),
				[V2]: rows(...deployments("mixed-team", order)),
			},
			{ resolveApi: (entry, id) => resolveLiteLLMApi(entry, id, "openai-responses") },
		);
		expect(routesOf(models)).toEqual([{ id: "mixed-team", api: "openai-completions", kind: undefined }]);
	});

	test.each([{ order: ["azure/gpt-5.4", "gpt-5.4"] }, { order: ["gpt-5.4", "azure/gpt-5.4"] }])(
		"keeps a mixed-provider group with a served bare deployment on its fallback API: $order",
		async ({ order }) => {
			const { models } = await rich(
				{
					[GROUP]: rows({ ...openAIGroup("mixed-team"), providers: ["openai", "azure"] }),
					[V2]: rows(...deployments("mixed-team", order)),
				},
				{ resolveApi: (entry, id) => resolveLiteLLMApi(entry, id) },
			);
			expect(routesOf(models)).toEqual([{ id: "mixed-team", api: "openai-completions", kind: undefined }]);
		},
	);

	test.each([
		{ model: "gpt-5-search-api", api: "openai-completions" },
		{ model: "gpt-5.4", api: "openai-responses" },
	])("reads a later endpoint for an OpenAI group's unnamed deployment: $model", async ({ model, api }) => {
		const { models } = await rich(
			{
				[GROUP]: rows(openAIGroup("openai-team")),
				[V2]: rows(...deployments("openai-team", ["openai/gpt-5.4"]), {
					model_name: "openai-team",
					model_info: { supports_vision: false },
				}),
				[INFO]: rows(...deployments("openai-team", ["openai/gpt-5.4", model])),
			},
			{ resolveApi: (entry, id) => resolveLiteLLMApi(entry, id, "openai-responses") },
		);
		expect(routesOf(models)).toEqual([{ id: "openai-team", api, kind: undefined }]);
	});

	test("reads a later endpoint for the model of a mixed-provider group's deployment", async () => {
		const { models } = await rich(
			{
				[GROUP]: rows({ ...openAIGroup("mixed-team"), providers: ["openai", "azure"] }),
				[V2]: rows(...deployments("mixed-team", ["azure/gpt-5.4"]), {
					model_name: "mixed-team",
					model_info: { supports_vision: false },
				}),
				[INFO]: rows(...deployments("mixed-team", ["azure/gpt-5.4", "gpt-5-search-api"])),
			},
			{ resolveApi: (entry, id) => resolveLiteLLMApi(entry, id, "openai-responses") },
		);
		expect(routesOf(models)).toEqual([{ id: "mixed-team", api: "openai-completions", kind: undefined }]);
	});

	test("takes the effort ladder from deployment model_info past complete group metadata (#11353)", async () => {
		// Complete group metadata that claims no reasoning: only the deployment's declared levels reveal the effort surface.
		const group = (id: string) => ({
			model_group: id,
			supports_vision: true,
			supports_reasoning: false,
			max_input_tokens: 200_000,
			supported_openai_params: ["tools", "reasoning_effort"],
		});
		// The params list omits `reasoning_effort`; the declared levels still enable it.
		// One deployment's own limits must not replace the group aggregate.
		const deployment = (id: string) => ({
			model_name: id,
			model_info: {
				supports_vision: false,
				max_input_tokens: 32_000,
				supported_openai_params: ["tools"],
				reasoning_effort_levels: ["none", "low", "high", "max"],
			},
		});
		const pair = ["my-gateway/coding-pro", "zai-org/GLM-5.3"];
		// A colliding reference whose wire map describes another host.
		const reference: ModelSpec<"openai-completions"> = {
			id: "zai-org/GLM-5.3",
			name: "GLM-5.3",
			api: "openai-completions",
			provider: "other-host",
			baseUrl: "https://other-host.example/v1",
			reasoning: true,
			input: ["text"],
			cost: FREE,
			contextWindow: 128_000,
			maxTokens: 16_384,
			compat: { reasoningEffortMap: { [Effort.High]: "other-host-high" } },
		};
		const { models } = await rich(
			{
				// An incomplete sibling must not pull complete groups into the full merge.
				[GROUP]: rows(...pair.map(group), { model_group: "no-vision-info" }),
				[INFO]: rows(...pair.map(deployment)),
			},
			{ referenceResolver: id => (id === reference.id ? reference : undefined) },
		);
		const built = new Map(models?.map(spec => [spec.id, buildModel(spec)]));
		for (const id of pair) {
			const model = built.get(id);
			if (!model) throw new Error(`expected ${id} to be discovered`);
			expect(model).toMatchObject({ reasoning: true, contextWindow: 200_000 });
			expect(model.input).toContain("image");
			expect(model.thinking?.effortMap?.[Effort.High]).toBeUndefined();
			// `none` is thinking-off, not a tier; it makes reasoning optional even
			// for GLM-5.3, whose lineage rule otherwise requires an effort.
			expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
			expect(model.thinking?.requiresEffort).toBe(false);
			expect(model.compat).toMatchObject({ supportsReasoningEffort: true, reasoningDisableMode: "none-effort" });
		}
	});

	const discoverDeploymentLadders = async (
		ladders: readonly (readonly string[])[],
		api: Api = "openai-completions",
	) => {
		const deployments = ladders.map(levels => ({
			model_name: api === "anthropic-messages" ? "claude-opus-4-7" : "coding-pro",
			model_info: { reasoning_effort_levels: levels },
		}));
		const { models } = await rich(
			{
				[GROUP]: rows({
					model_group: deployments[0]?.model_name,
					supports_vision: false,
					supports_reasoning: true,
				}),
				[INFO]: rows(...deployments),
			},
			{ api, resolveApi: () => api },
		);
		const model = models?.[0] && buildModel(models[0]);
		if (!model) throw new Error("expected the group to be discovered");
		return model;
	};

	test.each([
		[
			"first order",
			[
				["low", "high", "none"],
				["low", "max", "none"],
			],
		],
		[
			"reverse order",
			[
				["low", "max", "none"],
				["low", "high", "none"],
			],
		],
	] as const)("offers only the levels every deployment of a group accepts (%s)", async (_order, ladders) => {
		const model = await discoverDeploymentLadders(ladders);
		expect(model.thinking?.efforts).toEqual([Effort.Low]);
		expect(model.compat).toMatchObject({ reasoningDisableMode: "none-effort" });
	});

	test.each([
		[
			"both accept none",
			[
				["high", "none"],
				["max", "none"],
			],
			"none",
		],
		["one omits none", [["high", "none"], ["max"]], undefined],
	] as const)(
		"keeps no effort dial when a group's deployments share no level (%s)",
		async (_case, ladders, offWireEffort) => {
			const model = await discoverDeploymentLadders(ladders);
			expect(model.reasoning).toBe(true);
			expect(model.thinking).toBeUndefined();
			// Thinking-off needs no tier to clamp to: it sends `none` only when every deployment accepts it.
			const policy = resolveOpenAICompatPolicy(model, { endpoint: "chat-completions", disableReasoning: true });
			expect(policy.reasoning.wireEffort).toBe(offWireEffort);
		},
	);

	test("keeps the Anthropic thinking mode on Messages routes while taking the declared tiers", async () => {
		const model = await discoverDeploymentLadders([["low", "high", "max"]], "anthropic-messages");
		expect(model.thinking?.mode).toBe("anthropic-adaptive");
		expect(model.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
	});

	test("returns group metadata by the deadline when a deployment endpoint ignores abort", async () => {
		const specs = await fetchLiteLLMRichModels<"openai-completions">({
			api: "openai-completions",
			provider: "litellm",
			baseUrl: `${BASE}/v1`,
			timeoutMs: 50,
			fetch: (async (input: string | URL | Request) =>
				inputUrl(input) === `${BASE}${GROUP}`
					? Response.json(rows({ model_group: "coding-pro", supports_vision: true, max_input_tokens: 200_000 }))
					: // Never settles, even after the deadline aborts the signal.
						Promise.withResolvers<Response>().promise) as FetchImpl,
		});
		expect(specs?.map(spec => [spec.id, spec.contextWindow])).toEqual([["coding-pro", 200_000]]);
	});

	test("enriches scoped /v1/models entries with matching rich LiteLLM metadata", async () => {
		const { models } = await discover({
			[MODELS]: ids("gpt-big"),
			[GROUP]: rows({
				model_group: "gpt-big",
				model_name: "Gateway GPT Big",
				max_input_tokens: 262_144,
				max_output_tokens: 16_384,
				supports_vision: true,
				supports_reasoning: true,
				supports_function_calling: true,
				supported_openai_params: ["reasoning_effort"],
			}),
		});
		expect(models).toMatchObject([
			{
				name: "Gateway GPT Big",
				contextWindow: 262_144,
				maxTokens: 16_384,
				input: ["text", "image"],
				reasoning: true,
				compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: true },
				supportsTools: true,
			},
		]);
	});

	test("uses only scoped IDs and never inherits metadata from a different rich ID", async () => {
		const { models, byId } = await discover({
			[MODELS]: ids("allowed-rich", "allowed-only"),
			[GROUP]: rows(
				{ model_group: "allowed-rich", max_input_tokens: 8192, supports_vision: true },
				{ model_group: "unauthorized", max_input_tokens: 999999, supports_vision: true },
			),
		});
		expect(models?.map(model => model.id)).toEqual(["allowed-only", "allowed-rich"]);
		expect(byId("allowed-rich")).toMatchObject({ contextWindow: 8192, input: ["text", "image"] });
		expect(byId("allowed-only")).toMatchObject({ contextWindow: null, input: ["text"] });
	});

	test("fails closed when scoped /v1/models is forbidden", async () => {
		const { models, calls } = await discover({
			[MODELS]: 403,
			[GROUP]: rows({ model_group: "unauthorized", supports_vision: true }),
		});
		expect(models).toBeNull();
		expect(calls).not.toContain(GROUP);
	});

	test("discovers the full paginated /v2/model/info roster before later metadata endpoints", async () => {
		const chat = (n: number) => `chat-${n}`;
		const page = (current_page: number, data: Record<string, unknown>[]) => ({
			current_page,
			total_pages: 2,
			total_count: 67,
			size: 50,
			data,
		});
		const chatRows = (from: number, count: number) =>
			Array.from({ length: count }, (_, index) => ({
				model_name: chat(from + index),
				model_info: { mode: "chat", supports_vision: from + index === 1 ? null : false },
			}));
		const { models, byId } = await discover({
			[MODELS]: ids(...Array.from({ length: 66 }, (_, index) => chat(index + 1)), "embedding-only"),
			[V2]: page(1, chatRows(1, 50)),
			[`${V2}?page=2`]: page(2, [
				...chatRows(51, 16),
				{ model_name: "embedding-only", model_info: { mode: "embedding", supports_vision: false } },
			]),
			[V1_INFO]: rows(
				{ model_name: "chat-1", model_info: { supports_vision: true, max_input_tokens: 200_000 } },
				{ model_name: "unlisted", model_info: { mode: "chat", supports_vision: false } },
			),
		});

		const listed = models?.map(model => model.id);
		expect(listed).toHaveLength(66);
		expect(listed).toContain("chat-66");
		expect(listed).not.toContain("embedding-only");
		expect(listed).not.toContain("unlisted");
		expect(byId("chat-1")).toMatchObject({ contextWindow: 200_000, input: ["text", "image"] });
	});

	test.each([
		{ current_page: 2, total_pages: 2 },
		{ current_page: 1, total_pages: 2.5 },
		{ current_page: 1, total_pages: 101 },
		{ current_page: 1, total_pages: 1, total_count: 2 },
	])("rejects invalid or unbounded LiteLLM pagination metadata: %j", async pagination => {
		const { models, calls } = await discover({
			[V2]: { ...pagination, data: [{ model_name: "page-one-only", mode: "chat" }] },
			[MODELS]: ids("fallback-chat"),
		});
		expect(models?.map(model => model.id)).toEqual(["fallback-chat"]);
		expect(calls).not.toContain(`${V2}?page=2`);
	});

	test.each([
		["fails", 403],
		[
			"repeats the first page's metadata",
			{ current_page: 1, total_pages: 2, total_count: 2, data: [{ model_name: "second" }] },
		],
	])("does not publish a truncated rich roster when a later page %s", async (_, secondPage) => {
		const { models, calls } = await discover({
			[V2]: { current_page: 1, total_pages: 2, total_count: 2, data: [{ model_name: "first" }] },
			[`${V2}?page=2`]: secondPage,
			[MODELS]: ids("fallback-chat"),
		});
		expect(models?.map(model => model.id)).toEqual(["fallback-chat"]);
		expect(calls).toContain(`${V2}?page=2`);
	});

	const droppedModes = [
		"audio_speech",
		"audio_transcription",
		"batch",
		"embedding",
		"guardrail",
		"image_edit",
		"image_generation",
		"moderation",
		"ocr",
		"rerank",
		"search",
		"vector_store",
		"video_generation",
	];
	const keptModes: Record<string, unknown> = {
		chat: "chat",
		completion: "completion",
		realtime: "realtime",
		responses: "responses",
		null: null,
		missing: undefined,
		unknown: "future_mode",
		malformed: ["embedding"],
	};
	const modeRows = [
		...droppedModes.map(mode => ({ name: `drop-${mode}`, mode })),
		...Object.entries(keptModes).map(([label, mode]) => ({ name: `keep-${label}`, mode })),
	];
	const keptIds = Object.keys(keptModes)
		.map(label => `keep-${label}`)
		.sort();

	test("filters known non-conversational modes from rich discovery even when the scoped roster lists them", async () => {
		const { models } = await discover({
			[MODELS]: ids(...modeRows.map(({ name }) => name), "drop-nested"),
			[GROUP]: rows(...modeRows.map(({ name, mode }) => ({ model_group: name, mode, supports_vision: false })), {
				model_group: "drop-nested",
				model_info: { mode: "embedding", supports_vision: false },
			}),
		});
		expect(models?.map(model => model.id)).toEqual(keptIds);
	});

	test("filters non-conversational modes from the /v1/models fallback and routes decisions rows as judges (#16939)", async () => {
		const { models } = await discover({
			[MODELS]: {
				data: [
					...modeRows.map(({ name, mode }) => ({ id: name, mode })),
					{ id: "typesafe/jev-1.14", mode: "decisions" },
				],
			},
		});
		expect(models?.map(model => model.id)).toEqual([...keptIds, "typesafe/jev-1.14"]);
		expect(routesOf(models?.filter(model => model.id === "keep-chat" || model.id.startsWith("typesafe/")))).toEqual([
			{ id: "keep-chat", api: "openai-completions", kind: undefined },
			{ id: "typesafe/jev-1.14", api: "openai-decisions", kind: "judge" },
		]);
	});

	test("routes decisions-mode groups to the Decisions runner as judge rows (#16939)", async () => {
		// `luna` leaves vision unreported, so discovery merges /v2/model/info, which omits `mode`.
		const { models } = await discover({
			[MODELS]: ids("typesafe/jev-1.14", "luna", "claude-proxy"),
			[GROUP]: rows(
				{ model_group: "typesafe/jev-1.14", mode: "decisions", providers: ["typesafe"] },
				{ model_group: "luna", mode: "decisions", providers: ["openai"] },
				{ model_group: "claude-proxy", mode: "chat", providers: ["anthropic"], supports_vision: false },
			),
			[V2]: rows({ model_group: "luna", providers: ["openai"], supports_vision: true }),
		});
		expect(routesOf(models)).toEqual([
			{ id: "claude-proxy", api: "openai-completions", kind: undefined },
			{ id: "luna", api: "openai-decisions", kind: "judge" },
			{ id: "typesafe/jev-1.14", api: "openai-decisions", kind: "judge" },
		]);
	});

	test.each([
		["last", [undefined, "decisions"]],
		["first", ["decisions", undefined]],
	])("keeps a decisions mode the %s of two bare deployments reports", async (_, modes) => {
		const { models } = await discover({
			[MODELS]: ids("judge-team"),
			[GROUP]: rows({ model_group: "judge-team", providers: ["openai"], supports_vision: false }),
			[V2]: rows(
				...modes.map(mode => ({
					model_name: "judge-team",
					litellm_params: { model: "gpt-5.4" },
					model_info: mode ? { mode } : {},
				})),
			),
		});
		expect(routesOf(models)).toEqual([{ id: "judge-team", api: "openai-decisions", kind: "judge" }]);
	});

	test("keeps probing for a decisions mode that only a later endpoint reports (#16939)", async () => {
		const { models } = await discover({
			[MODELS]: ids("typesafe/jev-1.14"),
			[GROUP]: rows({ model_group: "typesafe/jev-1.14", providers: ["typesafe"], supports_vision: false }),
			[V2]: rows({ model_group: "typesafe/jev-1.14", model_info: { mode: "decisions" } }),
		});
		expect(routesOf(models)).toEqual([{ id: "typesafe/jev-1.14", api: "openai-decisions", kind: "judge" }]);
	});

	test("does not reintroduce a non-conversational model from later rich metadata", async () => {
		const { models, calls } = await rich({
			[GROUP]: rows({ model_group: "shared-model", mode: "embedding" }),
			[V2]: rows(
				{ model_name: "shared-model", model_info: { supports_vision: false } },
				{ model_name: "keep-chat", model_info: { mode: "chat", supports_vision: false } },
			),
		});
		expect(calls).toEqual([GROUP, V2]);
		expect(models?.map(model => model.id)).toEqual(["keep-chat"]);
	});

	test("warns once when forbidden rich metadata forces /v1/models fallback", async () => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const gw = gateway({
			...Object.fromEntries(RICH_PATHS.map(path => [path, 403])),
			[MODELS]: ids("hosted_vllm/private-model"),
		});
		// The warning dedupes per base URL, so use a host no other test touches.
		const options = litellmModelManagerOptions({
			apiKey: "sk-restricted",
			baseUrl: "http://forbidden:4000/v1",
			fetch: gw.fetch,
		});

		const models = await options.fetchDynamicModels?.();
		await options.fetchDynamicModels?.();

		expect(models?.[0]).toMatchObject({ id: "hosted_vllm/private-model", contextWindow: null, maxTokens: null });
		expect(warnSpy).toHaveBeenCalledTimes(1);
		expect(warnSpy).toHaveBeenCalledWith(
			"LiteLLM rich model metadata unavailable; falling back to /v1/models",
			expect.objectContaining({ endpoint: `http://forbidden:4000${GROUP}`, status: 403, reason: "http-status" }),
		);
	});

	test.each([
		["missing (404) endpoints as absent", 404],
		["retryable 401s to the caller's auth retry", 401],
	])("leaves %s without warning", async (_, status) => {
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { models } = await rich(Object.fromEntries(RICH_PATHS.map(path => [path, status])), { apiKey: "sk-stale" });
		expect(models).toBeNull();
		expect(warnSpy).not.toHaveBeenCalled();
	});

	interface PricingCase {
		name: string;
		group: Record<string, number>;
		v2?: Record<string, number>;
		cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
	}
	const perToken = { input_cost_per_token: 0.000_005, output_cost_per_token: 0.000_03 };
	const pricingCases: PricingCase[] = [
		{
			name: "cache prices omitted by model group info",
			group: { input_cost_per_token: 0.000_005_5, output_cost_per_token: 0.000_033 },
			v2: { cache_read_input_token_cost: 0.000_000_55, cache_creation_input_token_cost: 0.000_006_875 },
			cost: { input: 5.5, output: 33, cacheRead: 0.55, cacheWrite: 6.875 },
		},
		{
			name: "later zero placeholder prices",
			group: { ...perToken, cache_read_input_token_cost: 0.000_000_5 },
			v2: {
				input_cost_per_token: 0,
				output_cost_per_token: 0,
				cache_read_input_token_cost: 0,
				cache_creation_input_token_cost: 0,
			},
			cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
		},
		{
			name: "cache prices reported before base prices",
			group: { cache_read_input_token_cost: 0.000_000_5, cache_creation_input_token_cost: 0.000_006_25 },
			v2: perToken,
			cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
		},
	];
	test.each(pricingCases)("maps LiteLLM per-token prices to cost: $name", async ({ group, v2, cost }) => {
		const { models } = await discover({
			[MODELS]: ids("priced"),
			[GROUP]: rows({ model_group: "priced", supports_vision: false, ...group }),
			[V2]: v2 && rows({ model_name: "priced", model_info: v2 }),
		});
		expect(models?.[0]?.cost).toEqual(cost);
	});

	test.each([
		["rich", { [GROUP]: rows({ model_group: "glm-5.2", model_name: "GLM-5.2" }) }],
		["/v1/models fallback", {}],
	])("enriches %s entries missing from stencil.so with bundled reasoning metadata", async (_, routes) => {
		const { models } = await discover({ ...routes, [MODELS]: ids("glm-5.2") });
		expect(models).toMatchObject([
			{
				id: "glm-5.2",
				name: "GLM-5.2",
				api: "openai-completions",
				reasoning: true,
				thinking: {
					mode: "effort",
					efforts: ["minimal", "low", "medium", "high", "max"],
					effortMap: { minimal: "none" },
				},
			},
		]);
	});

	test("reads LiteLLM tool support, ignoring /model_group/info defaulted false (#21061)", async () => {
		// LiteLLM's ModelGroupInfo coerces unknown capability bools to `false` and params to `[]`.
		const grouped = await discover({
			[MODELS]: ids("unmapped", "provider-tools", "no-tool-params"),
			[GROUP]: rows(
				{
					model_group: "unmapped",
					providers: ["deepseek"],
					supports_function_calling: false,
					supported_openai_params: [],
				},
				{ model_group: "provider-tools", supports_function_calling: false, supported_openai_params: ["tools"] },
				{
					model_group: "no-tool-params",
					supports_function_calling: false,
					supported_openai_params: ["temperature"],
				},
			),
		});
		expect(grouped.byId("unmapped")?.supportsTools).toBeUndefined();
		expect(grouped.byId("provider-tools")?.supportsTools).toBe(true);
		expect(grouped.byId("no-tool-params")?.supportsTools).toBe(false);
		const deployed = await discover({
			[MODELS]: ids("deployment-no-tools"),
			[V2]: rows({ model_name: "deployment-no-tools", model_info: { supports_function_calling: false } }),
		});
		expect(deployed.byId("deployment-no-tools")?.supportsTools).toBe(false);
	});

	test.each([
		["all-team-models placeholder", rows(placeholder("all-team-models"))],
		["all-proxy-models placeholder", rows(placeholder("all-proxy-models"))],
		["no-default-models placeholder", rows(placeholder("no-default-models"))],
		["missing model_group endpoint", 404],
	])("falls back from a %s to v2 model info", async (_, groupInfo) => {
		const { models, calls } = await discover({
			[GROUP]: groupInfo,
			[V2]: rows({
				model_name: "real-model",
				model_info: { max_input_tokens: 200_000, supports_vision: false, supports_reasoning: true },
			}),
			[MODELS]: ids("real-model"),
		});
		expect(calls).toContain(V2);
		expect(models).toMatchObject([{ id: "real-model", contextWindow: 200_000, input: ["text"], reasoning: true }]);
	});

	test("ignores excluded modes on sentinel placeholders before /v1/models fallback", async () => {
		const { models, calls } = await discover({
			[GROUP]: rows(placeholder("all-team-models", { mode: "embedding" })),
			[MODELS]: { data: [{ id: "fallback-chat", mode: "chat" }] },
		});
		expect(calls).toContain(MODELS);
		expect(models?.map(model => model.id)).toEqual(["fallback-chat"]);
	});

	test("filters all-team-models placeholder from mixed model_group info", async () => {
		const { models, calls } = await discover({
			[GROUP]: rows(placeholder("all-team-models"), {
				model_group: "real-model",
				providers: ["anthropic"],
				mode: "chat",
				max_input_tokens: 96_000,
				supports_vision: false,
			}),
			[MODELS]: ids("real-model"),
		});
		expect(calls).toContain(GROUP);
		expect(models).toMatchObject([{ id: "real-model", contextWindow: 96_000 }]);
	});

	test("continues to LiteLLM model info when model_group omits vision metadata", async () => {
		const { models, calls } = await discover({
			[GROUP]: rows({
				model_group: "vision-proxy-model",
				model_name: "Vision Proxy Model",
				max_input_tokens: 64_000,
				max_output_tokens: 8_000,
			}),
			[V2]: rows({ model_name: "unrelated-v2-model", model_info: { supports_vision: false } }),
			[INFO]: rows(
				{ model_name: "text-only-model", model_info: { supports_vision: false } },
				{ model_name: "vision-proxy-model", model_info: { supports_vision: true } },
			),
			[MODELS]: ids("vision-proxy-model"),
		});
		expect(calls).toEqual(expect.arrayContaining([GROUP, V2, INFO]));
		expect(models).toMatchObject([{ id: "vision-proxy-model", input: ["text", "image"], contextWindow: 64_000 }]);
	});

	test("falls back from v2 model info to LiteLLM model info", async () => {
		const { models, calls } = await rich({
			[INFO]: rows({ model_name: "legacy-gpt", model_info: { max_input_tokens: 96_000, supports_vision: false } }),
		});
		expect(calls).toEqual([GROUP, V2, INFO]);
		expect(models?.[0]).toMatchObject({ id: "legacy-gpt", contextWindow: 96_000 });
	});
});

// Claude groups ride chat completions, where Anthropic caches nothing without explicit
// `cache_control` breakpoints; other groups keep the plain wire (#19927).
test.each([
	["claude-sonnet-5-5", "anthropic"],
	["qwen3-coder", undefined],
] as const)("LiteLLM %s requests cache_control format %s", (id, format) => {
	const model = buildModel(fixtureModel(id, "openai-completions", "litellm", { baseUrl: "http://localhost:4000/v1" }));
	expect(model.compat.cacheControlFormat).toBe(format);
});

describe("LiteLLM declared model capabilities", () => {
	// The deployment's declarations, reported across management endpoints, must survive both
	// the compat merge and the id-keyed DeepSeek class guard (issues #11602, #11982).
	const ID = "deepseek-v4.1-flash";
	const limits = { max_input_tokens: 1_048_576, max_output_tokens: 384_000, supports_reasoning: true };
	const deepseekCatalog = catalogOf("deepseek", { [ID]: { name: "DeepSeek V4.1 Flash", reasoning: true } });
	const declared = async (groupInfo: Record<string, unknown>, modelInfo: Record<string, unknown>, catalog = {}) => {
		const info = rows({ model_name: ID, model_info: modelInfo });
		const { byId } = await discover(
			{
				[MODELS]: ids(ID),
				[GROUP]: rows({ model_name: ID, model_info: groupInfo }),
				[V2]: info,
				[INFO]: info,
				[V1_INFO]: info,
			},
			{ catalog },
		);
		const spec = byId(ID);
		const compat = spec?.compat as { stripImageInput?: boolean; supportsReasoningEffort?: boolean } | undefined;
		return { spec, compat };
	};

	test.each([
		[true, false],
		[false, undefined],
	])("honours a later endpoint's supports_vision=%p (stripImageInput=%p)", async (vision, strip) => {
		// `/model_group/info` gives no vision verdict, so discovery continues to `/model/info`.
		const { spec, compat } = await declared(limits, { ...limits, supports_vision: vision });
		expect(compat?.stripImageInput).toBe(strip);
		expect(sendsImageInputOnWire(buildModel(spec as ModelSpec<"openai-completions">))).toBe(vision);
	});

	test.each([
		["keeps an earlier endpoint's omission over the reference fallback", limits, false],
		["takes a later endpoint's params list", { ...limits, supported_openai_params: ["reasoning_effort"] }, true],
	])("supportsReasoningEffort %s", async (_, modelInfo, effort) => {
		// An endpoint without `supported_openai_params` answers from the reference (which says true);
		// that inferred value must not override a list that omitted `reasoning_effort`.
		const { compat } = await declared({ ...limits, supported_openai_params: ["tools"] }, modelInfo, deepseekCatalog);
		expect(compat?.supportsReasoningEffort).toBe(effort);
	});
});
