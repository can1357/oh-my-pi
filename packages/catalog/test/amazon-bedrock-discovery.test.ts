import { describe, expect, it } from "bun:test";
import { getBundledModel } from "../src/models";
import { amazonBedrockModelManagerOptions } from "../src/provider-models/amazon-bedrock";
import { jsonFetch } from "./helpers/ucatalog2";

const baseUrl = "https://bedrock.ap-southeast-1.amazonaws.com";
const arn = (id: string) => `arn:aws:bedrock:ap-southeast-1::foundation-model/${id}`;
const summary = (modelId: string, fields: Record<string, unknown> = {}) => ({
	modelId,
	modelName: modelId,
	inputModalities: ["TEXT"],
	outputModalities: ["TEXT"],
	responseStreamingSupported: true,
	inferenceTypesSupported: ["ON_DEMAND"],
	modelLifecycle: { status: "ACTIVE" },
	...fields,
});
const profile = (id: string, foundationId: string) => ({
	inferenceProfileId: id,
	models: [{ modelArn: arn(foundationId) }],
});

const foundationModels = {
	modelSummaries: [
		summary("anthropic.claude-sonnet-4-5-20250929-v1:0", {
			modelName: "Claude Sonnet 4.5",
			inputModalities: ["TEXT", "IMAGE"],
			inferenceTypesSupported: ["INFERENCE_PROFILE"],
		}),
		summary("deepseek.v3-v1:0"),
		summary("deepseek.v4-pro-v1:0", { modelName: "DeepSeek V4 Pro" }),
		summary("meta.llama3-8b-instruct-v1:0", { modelLifecycle: { status: "LEGACY" } }),
		summary("cohere.rerank-v3-5:0", { responseStreamingSupported: false }),
		summary("amazon.nova-2-5-sonic", { inputModalities: ["SPEECH", "TEXT"], outputModalities: ["SPEECH", "TEXT"] }),
		summary("ai21.jamba-1-5-large-v1:0"),
	],
};
const profilePages: Record<string, unknown> = {
	"": {
		inferenceProfileSummaries: [
			profile("apac.anthropic.claude-sonnet-4-5-20250929-v1:0", "anthropic.claude-sonnet-4-5-20250929-v1:0"),
			profile("us.ai21.jamba-1-5-large-v1:0", "ai21.jamba-1-5-large-v1:0"),
		],
		nextToken: "page+2/=",
	},
	"page+2/=": {
		inferenceProfileSummaries: [
			profile("global.cohere.embed-v4:0", "cohere.embed-v4:0"),
			profile("us.deepseek.v4-pro-v1:0", "deepseek.v4-pro-v1:0"),
		],
	},
};

function discover(reply: (url: string) => unknown) {
	const { fetch, calls } = jsonFetch(reply);
	const options = amazonBedrockModelManagerOptions({ authenticated: true, baseUrl, fetch });
	return { calls, models: options.fetchDynamicModels?.() };
}

describe("Amazon Bedrock Runtime discovery", () => {
	it("lists on-demand foundation ids and every paged inference profile that streams text", async () => {
		const { calls, models } = discover(url => {
			const { pathname, searchParams } = new URL(url);
			return pathname === "/foundation-models"
				? foundationModels
				: profilePages[searchParams.get("nextToken") ?? ""];
		});
		const rows = (await models) ?? [];

		expect(rows.map(row => row.id)).toEqual([
			"apac.anthropic.claude-sonnet-4-5-20250929-v1:0",
			"deepseek.v3-v1:0",
			"deepseek.v4-pro-v1:0",
			"us.deepseek.v4-pro-v1:0",
		]);
		expect(calls.map(call => new URL(call.url).searchParams.get("nextToken"))).toContain("page+2/=");

		// An unbundled geo profile borrows its foundation model's bundled limits and price.
		const sibling = getBundledModel("amazon-bedrock", "global.anthropic.claude-sonnet-4-5-20250929-v1:0");
		const apac = rows[0];
		expect(apac).toMatchObject({
			api: "bedrock-converse-stream",
			input: ["text", "image"],
			contextWindow: sibling.contextWindow,
			maxTokens: sibling.maxTokens,
			cost: sibling.cost,
		});
		expect(apac?.name).toEndWith(" (APAC)");

		// A model the catalog has never seen keeps unknown limits and AWS's name.
		expect(rows[3]).toMatchObject({ name: "DeepSeek V4 Pro (US)", contextWindow: null, maxTokens: null });
	});

	it("rejects with AWS's reason when a listing is denied", async () => {
		const { models } = discover(url =>
			new URL(url).pathname === "/foundation-models"
				? foundationModels
				: Response.json({ message: "not authorized to perform: bedrock:ListInferenceProfiles" }, { status: 403 }),
		);
		await expect(models).rejects.toThrow(
			"GET /inference-profiles returned HTTP 403: not authorized to perform: bedrock:ListInferenceProfiles",
		);
	});
});
