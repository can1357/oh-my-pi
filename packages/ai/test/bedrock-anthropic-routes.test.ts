import { describe, expect, it } from "bun:test";
import { clearAwsCredentialCache } from "@oh-my-pi/pi-ai/providers/aws-credentials";
import type { AnthropicOptions } from "@oh-my-pi/pi-ai/providers/anthropic";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model, ModelSpec, TJsonSchema } from "@oh-my-pi/pi-ai/types";
import { withEnv, withOfficialAnthropicEndpoint } from "./helpers";
import { captureRequests, testModel, userMessage } from "./helpers/uai7";

const RUNTIME_URL = "https://bedrock-runtime.us-east-1.amazonaws.com/anthropic";
const SESSION_ID = "01a0d8ae-cf8c-74ee-b93b-d12f887b3488";
const JSON_USER_ID = JSON.stringify({ session_id: SESSION_ID });

const context: Context = {
	systemPrompt: ["Stay concise."],
	messages: [userMessage("Hi")],
	tools: [
		{
			name: "edit",
			description: "edit a file",
			parameters: {
				type: "object",
				properties: { command: { type: "string" } },
				required: ["command"],
			} satisfies TJsonSchema,
		},
	],
};

function claude(
	provider: string,
	id: string,
	baseUrl: string,
	compat?: ModelSpec<"anthropic-messages">["compat"],
): Model<"anthropic-messages"> {
	return testModel({
		id,
		name: "Claude Opus 5.5",
		api: "anthropic-messages",
		provider,
		baseUrl,
		reasoning: true,
		cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		compat,
	});
}

const runtime = claude("amazon-bedrock", "us.anthropic.claude-opus-5-5", RUNTIME_URL);
const mantle = claude(
	"bedrock-mantle",
	"anthropic.claude-opus-5-5",
	"https://bedrock-mantle.us-east-1.api.aws/anthropic",
);
const official = claude("anthropic", "claude-opus-5-5", "https://api.anthropic.com");

type WirePayload = { metadata?: { user_id?: string }; tools?: Array<{ name: string; strict?: unknown }> };

const callerMetadata = { user_id: JSON_USER_ID };
const mantledUrl = "https://bedrock-mantle.{region}.api.aws/anthropic";
const templateModel = claude("bedrock-mantle", mantle.id, mantledUrl);

async function send(model: Model<"anthropic-messages">, options: AnthropicOptions = {}) {
	const { fetch, requests } = captureRequests(() =>
		Response.json({ type: "error", error: { type: "invalid_request_error", message: "x" } }, { status: 400 }),
	);
	await stream(model, context, {
		apiKey: "bedrock-api-key",
		isOAuth: false,
		metadata: callerMetadata,
		...options,
		fetch,
	}).result();
	const request = requests[0];
	if (!request) throw new Error("Expected a request");
	return {
		...request,
		get payload(): WirePayload {
			const body = request.body;
			return JSON.parse(body instanceof Uint8Array ? new TextDecoder().decode(body) : String(body));
		},
	};
}

function expectBedrockShape(payload: WirePayload): void {
	const edit = payload.tools?.find(tool => tool.name === "edit");
	expect(edit).toBeDefined();
	expect(edit?.strict).toBeUndefined();
	expect(payload.metadata?.user_id).toBe(SESSION_ID);
}

withOfficialAnthropicEndpoint();

describe("Amazon Bedrock /anthropic requests", () => {
	it.each([
		["Runtime", runtime, true],
		["Mantle", mantle, true],
		["a Mantle region template", templateModel, true],
		["Converse root", claude("amazon-bedrock", runtime.id, "https://bedrock-runtime.us-east-1.amazonaws.com"), false],
		[
			"a proxy path embedding a Bedrock host",
			claude("custom", official.id, `https://proxy.example.com/${new URL(RUNTIME_URL).host}/anthropic`),
			false,
		],
		["Claude API", official, false],
	] as const)("selects catalog strict-tool compat for %s", (_name, target, disable) => {
		expect(target.compat.disableStrictTools).toBe(disable);
	});

	it("resolves a Mantle region template before sending an Anthropic Messages request", async () => {
		const { url, payload } = await send(templateModel, { providerOptions: { region: "us-east-2" } });
		expect(url).toBe("https://bedrock-mantle.us-east-2.api.aws/anthropic/v1/messages");
		expectBedrockShape(payload);
	});

	it.each([
		["bedrock-runtime", runtime],
		["bedrock-mantle", mantle],
		[
			"bedrock-runtime FIPS",
			claude(
				"amazon-bedrock",
				"us.anthropic.claude-opus-5-5",
				"https://bedrock-runtime-fips.us-east-1.amazonaws.com/anthropic",
			),
		],
		[
			"bedrock-runtime PrivateLink",
			claude(
				"amazon-bedrock",
				"us.anthropic.claude-opus-5-5",
				"https://vpce-0a1b2c3d4e5f67890-abcd1234.bedrock-runtime.us-east-1.vpce.amazonaws.com/anthropic",
			),
		],
		[
			"bedrock-mantle zonal PrivateLink",
			claude(
				"bedrock-mantle",
				"anthropic.claude-opus-5-5",
				"https://vpce-0a1b2c3d4e5f67890-abcd1234-us-east-1a.bedrock-mantle.us-east-1.vpce.amazonaws.com/anthropic",
			),
		],
	])("drops strict tools and sends the session id from caller metadata on %s", async (_route, model) => {
		expectBedrockShape((await send(model)).payload);
	});

	it("reshapes strict tools and metadata that an onPayload hook restores", async () => {
		const { payload } = await send(runtime, {
			onPayload: params => {
				const built = params as { tools?: Array<Record<string, unknown>> };
				return {
					...built,
					tools: built.tools?.map(tool => ({ ...tool, strict: true })),
					metadata: { user_id: JSON_USER_ID },
				};
			},
		});
		expectBedrockShape(payload);
	});

	it.each([false, true])("respects Bedrock opt-in when the first-party provider reroutes (opt in=%j)", async optIn => {
		const target = optIn
			? claude("anthropic", official.id, official.baseUrl, { bedrockMessagesApi: true })
			: official;
		await withEnv({ ANTHROPIC_BASE_URL: RUNTIME_URL }, async () => {
			const { payload } = await send(target);
			if (optIn) expectBedrockShape(payload);
			else {
				expect(payload.tools?.find(tool => tool.name === "edit")?.strict).toBe(true);
				expect(payload.metadata).toEqual(callerMetadata);
			}
		});
	});

	it("shapes a custom provider id on a Bedrock route", async () => {
		expectBedrockShape((await send(claude("my-bedrock", runtime.id, RUNTIME_URL))).payload);
	});

	it("keeps caller metadata when compat.bedrockMessagesApi opts a Bedrock route out", async () => {
		const target = claude("amazon-bedrock", runtime.id, RUNTIME_URL, { bedrockMessagesApi: false });
		expect((await send(target)).payload.metadata).toEqual(callerMetadata);
	});

	it("omits metadata whose user id cannot fit Bedrock's pattern", async () => {
		const { payload } = await send(runtime, { metadata: { user_id: "user{with}braces" } });
		expect(payload.metadata).toBeUndefined();
	});

	it("keeps strict tools and caller metadata on the Claude API", async () => {
		const { payload } = await send(official);
		expect(payload.tools?.find(tool => tool.name === "edit")?.strict).toBe(true);
		expect(payload.metadata).toEqual(callerMetadata);
	});

	it("signs Mantle requests with SigV4 and sends no placeholder x-api-key without a bearer token", async () => {
		await withEnv(
			{
				AWS_REGION: "us-west-2",
				AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
				AWS_SECRET_ACCESS_KEY: "secret",
				AWS_SESSION_TOKEN: undefined,
				AWS_PROFILE: undefined,
				AWS_BEARER_TOKEN_BEDROCK: undefined,
				AWS_CONFIG_FILE: "/nonexistent/aws-config",
				AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/aws-credentials",
				AWS_EC2_METADATA_DISABLED: "true",
			},
			async () => {
				clearAwsCredentialCache();
				try {
					// The registry's ambient-credentials sentinel, as a live SigV4 session passes it.
					const { url, headers } = await send(templateModel, { apiKey: "<authenticated>" });
					expect(url).toBe("https://bedrock-mantle.us-west-2.api.aws/anthropic/v1/messages");
					expect(headers.get("authorization")).toContain("/us-west-2/bedrock-mantle/aws4_request");
					expect(headers.has("x-api-key")).toBe(false);
				} finally {
					clearAwsCredentialCache();
				}
			},
		);
	});
});
