import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { fetchCursorUsableModels } from "@oh-my-pi/pi-catalog/discovery/cursor";
import {
	AvailableModelsResponse_ModelDetailsSchema,
	AvailableModelsResponseSchema,
	GetDefaultModelForCliResponseSchema,
	GetUsableModelsResponseSchema,
	ModelDetailsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { fetchDevinModels } from "@oh-my-pi/pi-catalog/discovery/devin";
import {
	type ClientModelConfig,
	ClientModelConfigSchema,
	DefaultOverrideModelConfigSchema,
	GetCliModelConfigsResponseSchema,
	ModelFamilyMetadataEntrySchema,
	ModelFamilyMetadataSchema,
	ModelFamilyMetadataValueSchema,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { DEFAULT_MODEL_PER_PROVIDER } from "@oh-my-pi/pi-catalog/provider-models";
import { pickDefaultAvailableModel } from "@oh-my-pi/pi-coding-agent/config/model-resolver";

/** One `GetCliModelConfigs` row; `effort` files it as a lane of a server-declared family. */
function devinConfig(
	uid: string,
	options: { disabled?: boolean; family?: string; effort?: string; familyDefault?: boolean } = {},
): ClientModelConfig {
	const { disabled = false, family, effort, familyDefault = false } = options;
	return create(ClientModelConfigSchema, {
		modelUid: uid,
		label: uid,
		disabled,
		maxTokens: 200_000,
		isDefaultModelInFamily: familyDefault,
		...(family === undefined
			? {}
			: {
					modelFamilyMetadata: create(ModelFamilyMetadataSchema, {
						modelFamilyLabel: family,
						entries:
							effort === undefined
								? []
								: [
										create(ModelFamilyMetadataEntrySchema, {
											key: "Reasoning Effort",
											value: create(ModelFamilyMetadataValueSchema, { name: effort, order: 0 }),
										}),
									],
					}),
				}),
	});
}

/** Devin's discovered models for a roster whose account default is `defaultUid`. */
async function discoverDevin(configs: ClientModelConfig[], defaultUid: string): Promise<Model<Api>[]> {
	const payload = toBinary(
		GetCliModelConfigsResponseSchema,
		create(GetCliModelConfigsResponseSchema, {
			clientModelConfigs: configs,
			defaultOverrideModelConfig: create(DefaultOverrideModelConfigSchema, { modelUid: defaultUid }),
		}),
	);
	const specs = await fetchDevinModels({
		apiKey: "fixture-token",
		fetch: async () => new Response(payload, { status: 200, headers: { "content-type": "application/proto" } }),
	});
	if (specs === null) throw new Error("expected the fixture roster to yield Devin models");
	return specs.map(spec => buildModel(spec));
}

const swe2 = (disabled = false) => [
	devinConfig("swe-2-high", { disabled, family: "SWE-2", effort: "High", familyDefault: true }),
	devinConfig("swe-2-medium", { disabled, family: "SWE-2", effort: "Medium" }),
];
const swe16 = (disabled = false) => devinConfig("swe-1-6", { disabled, family: "SWE-1.6" });

// The old default was absent from Synthetic's catalog, so availability order won.
describe("provider default selection", () => {
	test("picks Synthetic's declared default over availability order", () => {
		const bundled = getBundledModels("synthetic");
		const id = DEFAULT_MODEL_PER_PROVIDER.synthetic;
		const declared = bundled.find(model => model.id === id);
		const other = bundled.find(model => model.id !== id);
		if (!declared || !other) throw new Error("expected a choice of Synthetic models");
		expect(pickDefaultAvailableModel([other, declared])?.id).toBe(id);
	});

	const familyCases = [
		[
			"declared family default over bundled SWE-1.6",
			[...swe2(), swe16()],
			"swe-2-high",
			"swe-2",
			"swe-2-high",
			"high",
		],
		["account lane over family default", [...swe2(), swe16()], "swe-2-medium", "swe-2", "swe-2-medium", "medium"],
		[
			"statically collapsed family",
			["claude-opus-5-low", "claude-opus-5-medium", "claude-opus-5-high"].map(uid => devinConfig(uid)),
			"claude-opus-5-medium",
			"claude-opus-5",
			"claude-opus-5-medium",
			"medium",
		],
	] as const;
	test.each(familyCases)("starts Devin on %s", async (_name, roster, account, id, requestModelId, defaultLevel) => {
		const models = await discoverDevin([...roster], account);
		expect(pickDefaultAvailableModel(models)).toMatchObject({
			provider: "devin",
			id,
			requestModelId,
			thinking: { defaultLevel },
		});
	});

	test("uses the family's reasoning default when the account names its off lane", async () => {
		const devin = await discoverDevin(
			[
				devinConfig("gpt-5-5-none", { family: "GPT-5.5", effort: "None" }),
				devinConfig("gpt-5-5-high", { family: "GPT-5.5", effort: "High", familyDefault: true }),
			],
			"gpt-5-5-none",
		);
		expect(pickDefaultAvailableModel(devin)).toMatchObject({
			provider: "devin",
			id: "gpt-5-5",
			requestModelId: "gpt-5-5-high",
			thinking: { defaultLevel: "high", effortRouting: { off: "gpt-5-5-none", high: "gpt-5-5-high" } },
		});
	});

	test("gives a Free Devin account its enabled default before the next provider", async () => {
		const devin = await discoverDevin(
			[...swe2(true), swe16(true), devinConfig("swe-1-6-slow", { family: "SWE-1.6 Slow" })],
			"swe-1-6-slow",
		);
		const openai = getBundledModel("openai", DEFAULT_MODEL_PER_PROVIDER.openai);
		expect(pickDefaultAvailableModel([...devin, openai])).toMatchObject({ provider: "devin", id: "swe-1-6-slow" });
	});

	test("keeps Cursor on its bundled default when the account default is the Auto router", async () => {
		const ids = ["default", DEFAULT_MODEL_PER_PROVIDER.cursor];
		const responses: Record<string, Uint8Array> = {
			"/agent.v1.AgentService/GetUsableModels": toBinary(
				GetUsableModelsResponseSchema,
				create(GetUsableModelsResponseSchema, {
					models: ids.map(modelId => create(ModelDetailsSchema, { modelId })),
				}),
			),
			"/aiserver.v1.AiService/AvailableModels": toBinary(
				AvailableModelsResponseSchema,
				create(AvailableModelsResponseSchema, {
					models: ids.map(name =>
						create(AvailableModelsResponse_ModelDetailsSchema, { name, supportsAgent: true }),
					),
				}),
			),
			"/agent.v1.AgentService/GetDefaultModelForCli": toBinary(
				GetDefaultModelForCliResponseSchema,
				create(GetDefaultModelForCliResponseSchema, { model: create(ModelDetailsSchema, { modelId: "default" }) }),
			),
		};
		const server = Bun.serve({
			port: 0,
			fetch: request => {
				const body = responses[new URL(request.url).pathname];
				return body ? new Response(body) : new Response(null, { status: 404 });
			},
		});
		try {
			const specs = await fetchCursorUsableModels({
				apiKey: "account-token",
				baseUrl: server.url.toString(),
				timeoutMs: 1_000,
			});
			const cursor = (specs ?? []).map(spec => buildModel(spec));
			expect(cursor.map(model => model.id).sort()).toEqual([...ids].sort());

			const picked = pickDefaultAvailableModel(cursor);

			expect(picked).toMatchObject({ provider: "cursor", id: DEFAULT_MODEL_PER_PROVIDER.cursor });
		} finally {
			server.stop(true);
		}
	});
});
