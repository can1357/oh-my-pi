import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { removeWithRetries } from "../../utils/src/temp";
import { withEnv } from "./helpers";

const profileArn = "arn:aws:bedrock:us-east-2:1234567890:application-inference-profile/company-opus-48";
const profileModel: Model<"bedrock-converse-stream"> = buildModel({
	id: profileArn,
	name: "Bedrock inference profile",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	contextWindow: 1000000,
	maxTokens: 128000,
	thinking: {
		mode: "anthropic-adaptive",
		efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.Max],
		supportsDisplay: true,
	},
});

function userContext(): Context {
	return {
		messages: [{ role: "user", content: "Say hello", timestamp: 0 }],
	};
}

describe("Bedrock inference profile ARNs", () => {
	test("routes requests to the ARN region and preserves the ARN model id", async () => {
		const calls: string[] = [];
		const customFetch: FetchImpl = Object.assign(
			async (input: string | URL | Request, _init?: RequestInit) => {
				calls.push(String(input instanceof Request ? input.url : input));
				return new Response("nope", { status: 418 });
			},
			{ preconnect: fetch.preconnect },
		);

		const result = await streamBedrock(profileModel, userContext(), {
			bearerToken: "test-token",
			fetch: customFetch,
			maxTokens: 16,
		}).result();

		expect(result.stopReason).toBe("error");
		expect(calls).toEqual([
			`https://bedrock-runtime.us-east-2.amazonaws.com/model/${encodeURIComponent(profileArn)}/converse-stream`,
		]);
	});

	test("replays captured thinking signatures for ARN profiles", async () => {
		const context: Context = {
			messages: [
				{ role: "user", content: "Plan the change", timestamp: 0 },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "Inspect the implementation", thinkingSignature: "signed-reasoning" },
						{ type: "text", text: "I found the relevant code." },
					],
					api: "bedrock-converse-stream",
					provider: "amazon-bedrock",
					model: profileArn,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1,
				},
				{ role: "user", content: "Continue", timestamp: 2 },
			],
		};
		const controller = new AbortController();
		controller.abort();
		const { promise, resolve } = Promise.withResolvers<unknown>();

		void streamBedrock(profileModel, context, {
			bearerToken: "test-token",
			signal: controller.signal,
			reasoning: Effort.High,
			maxTokens: 16,
			onPayload: payload => {
				resolve(payload);
			},
		});

		expect(await promise).toMatchObject({
			additionalModelRequestFields: {
				thinking: { type: "adaptive", display: "summarized" },
				output_config: { effort: "high" },
			},
			messages: [
				{ role: "user", content: [{ text: "Plan the change" }] },
				{
					role: "assistant",
					content: [
						{
							reasoningContent: {
								reasoningText: {
									text: "Inspect the implementation",
									signature: "signed-reasoning",
								},
							},
						},
						{ text: "I found the relevant code." },
					],
				},
				{ role: "user", content: [{ text: "Continue" }] },
			],
		});
	});
});

function bedrockModel(
	id: string,
	baseUrl = "https://bedrock-runtime.us-east-1.amazonaws.com",
): Model<"bedrock-converse-stream"> {
	return buildModel({
		id,
		name: id,
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 1000000,
		maxTokens: 128000,
	});
}

async function capturedRequestHost(
	model: Model<"bedrock-converse-stream">,
	options: { region?: string; profile?: string; guardrailIdentifier?: string } = {},
): Promise<string> {
	return new URL(await capturedRequestUrl(model, options)).host;
}

async function capturedRequestUrl(
	model: Model<"bedrock-converse-stream">,
	options: { region?: string; profile?: string; guardrailIdentifier?: string } = {},
): Promise<string> {
	const calls: string[] = [];
	const customFetch: FetchImpl = Object.assign(
		async (input: string | URL | Request, _init?: RequestInit) => {
			calls.push(String(input instanceof Request ? input.url : input));
			return new Response("nope", { status: 418 });
		},
		{ preconnect: fetch.preconnect },
	);
	const result = await streamBedrock(model, userContext(), {
		bearerToken: "test-token",
		fetch: customFetch,
		maxTokens: 16,
		...options,
	}).result();
	expect(result.stopReason).toBe("error");
	expect(calls).toHaveLength(1);
	return calls[0];
}

const NO_REGION = { AWS_REGION: undefined, AWS_DEFAULT_REGION: undefined };
const NO_PROFILE = { ...NO_REGION, AWS_PROFILE: undefined, AWS_SDK_LOAD_CONFIG: undefined };
const OPUS = "anthropic.claude-opus-4-8";
const AWS_HOST = (region: string) => `bedrock-runtime.${region}.amazonaws.com`;

describe("Bedrock cross-region inference-profile geo routing", () => {
	test.each([
		["eu", "us-east-1", "eu-west-1", undefined],
		["au", "us-east-1", "ap-southeast-2", undefined],
		["jp", "us-east-1", "ap-northeast-1", undefined],
		["us", undefined, "us-east-1", undefined],
		["global", undefined, "us-east-1", undefined],
		["eu", "eu-central-1", "eu-central-1", undefined],
		["eu", "eu-central-1", "eu-west-3", "eu-west-3"],
	] as const)("routes %s profile with ambient region %s to %s", async (geo, AWS_REGION, expected, region) => {
		await withEnv({ ...NO_REGION, AWS_REGION }, async () => {
			expect(await capturedRequestHost(bedrockModel(`${geo}.${OPUS}`), { region })).toBe(AWS_HOST(expected));
		});
	});

	test("uses the selected profile region when environment regions are absent", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "bedrock-profile-region-"));
		try {
			const configPath = path.join(tmp, "config");
			await Bun.write(configPath, "[profile regional]\nregion = eu-west-2\n");
			await withEnv(
				{
					AWS_REGION: undefined,
					AWS_DEFAULT_REGION: undefined,
					AWS_PROFILE: "regional",
					AWS_CONFIG_FILE: configPath,
				},
				async () => {
					expect(
						await capturedRequestHost(bedrockModel("eu.anthropic.claude-opus-4-8"), {
							profile: "regional",
						}),
					).toBe("bedrock-runtime.eu-west-2.amazonaws.com");
				},
			);
		} finally {
			await removeWithRetries(tmp);
		}
	});

	test.each([
		["openai.gpt-oss-20b-1:0", "eu-west-1", "eu-west-1", undefined],
		[`eu.${OPUS}`, "eu-west-2", "eu-west-2", undefined],
		["openai.gpt-oss-20b-1:0", "eu-west-1", "us-west-2", "us-west-2"],
	] as const)("routes %s with guardrail in %s to %s", async (id, guardrailRegion, expected, region) => {
		await withEnv(NO_PROFILE, async () => {
			const guardrailIdentifier = `arn:aws:bedrock:${guardrailRegion}:123456789012:guardrail/abcd1234`;
			expect(await capturedRequestHost(bedrockModel(id), { guardrailIdentifier, region })).toBe(AWS_HOST(expected));
		});
	});
});

describe("Bedrock custom baseUrl", () => {
	test.each([
		[`https://${AWS_HOST("us-west-2")}`, undefined, `https://${AWS_HOST("us-west-2")}`, "", ""],
		[undefined, "eu-central-1", `https://${AWS_HOST("eu-central-1")}`, "", ""],
		[
			"https://bedrock-runtime-fips.us-west-2.amazonaws.com",
			"us-west-2",
			"https://bedrock-runtime-fips.us-west-2.amazonaws.com",
			"",
			"",
		],
		[
			"https://vpce-0123456789abcdef0.bedrock-runtime.us-east-1.vpce.amazonaws.com",
			undefined,
			"https://vpce-0123456789abcdef0.bedrock-runtime.us-east-1.vpce.amazonaws.com",
			"",
			"",
		],
		["https://gateway.example.com/bedrock/team/", undefined, "https://gateway.example.com", "/bedrock/team", ""],
		[
			"https://gateway.example.com/bedrock?code=secret-token",
			undefined,
			"https://gateway.example.com",
			"/bedrock",
			"?code=secret-token",
		],
	] as const)("routes baseUrl %s with ambient region %s", async (baseUrl, AWS_REGION, origin, prefix, query) => {
		await withEnv({ ...NO_PROFILE, AWS_REGION }, async () => {
			const id = `global.${OPUS}`;
			expect(await capturedRequestUrl(bedrockModel(id, baseUrl))).toBe(
				`${origin}${prefix}/model/${id}/converse-stream${query}`,
			);
		});
	});
});

describe("Bedrock error handling", () => {
	const circular: Record<string, unknown> = {};
	circular.self = circular;

	test.each([
		["undefined", undefined],
		["BigInt", 1n],
		["circular object", circular],
	])("surfaces a stream error when %s is thrown", async (_name, thrown) => {
		const result = await streamBedrock(profileModel, userContext(), {
			bearerToken: "test-token",
			maxTokens: 16,
			onPayload: () => {
				throw thrown;
			},
		}).result();

		expect(result.stopReason).toBe("error");
	});
});
