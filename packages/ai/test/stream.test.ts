import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { type ChildProcess, execSync, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Effort } from "@oh-my-pi/pi-ai";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { __resetVertexTokenCache } from "@oh-my-pi/pi-ai/providers/google-auth";
import { MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
import { complete, stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	Api,
	AssistantMessage,
	Context,
	Model,
	OptionsForApi,
	Tool,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { $which } from "@oh-my-pi/pi-utils";
import { removeWithRetries } from "../../utils/src/temp";
import { withEnv } from "./helpers";
import { e2eApiKey, resolveApiKey } from "./oauth";

const [anthropicOAuthToken, githubCopilotToken, openaiCodexToken] = await Promise.all([
	resolveApiKey("anthropic"),
	resolveApiKey("github-copilot"),
	resolveApiKey("openai-codex"),
]);

function hasBedrockCredentials(): boolean {
	// Bedrock needs a region plus explicit env creds or a profile; e2eApiKey gates on E2E=1.
	if (!(e2eApiKey("AWS_REGION") ?? e2eApiKey("AWS_DEFAULT_REGION"))) return false;
	return Boolean((e2eApiKey("AWS_ACCESS_KEY_ID") && e2eApiKey("AWS_SECRET_ACCESS_KEY")) || e2eApiKey("AWS_PROFILE"));
}

const calculatorSchema = type({ a: "number", b: "number", operation: "'add'|'subtract'|'multiply'|'divide'" });
const calculatorTool: Tool<typeof calculatorSchema> = {
	name: "math_operation",
	description: "Perform basic arithmetic operations",
	parameters: calculatorSchema,
};

const userMsg = (content: string) => ({ role: "user" as const, content, timestamp: Date.now() });
const textOf = (response: AssistantMessage) => response.content.map(b => (b.type === "text" ? b.text : "")).join("");

async function basicTextGeneration<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const context: Context = {
		systemPrompt: ["You are a helpful assistant. Be concise."],
		messages: [userMsg("Reply with exactly: 'Hello test successful'")],
	};
	for (const [prompt, expected] of [
		[undefined, "Hello test successful"],
		["Now say 'Goodbye test successful'", "Goodbye test successful"],
	] as const) {
		if (prompt) context.messages.push(userMsg(prompt));
		const response = await complete(model, context, options);
		expect(response.errorMessage).toBeFalsy();
		expect(response.usage.input + response.usage.cacheRead).toBeGreaterThan(0);
		expect(response.usage.output).toBeGreaterThan(0);
		expect(textOf(response)).toContain(expected);
		context.messages.push(response);
	}
}

async function handleToolCall<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const s = stream(
		model,
		{
			systemPrompt: ["You are a helpful assistant that uses tools when asked."],
			messages: [userMsg("Calculate 15 + 27 using the math_operation tool.")],
			tools: [calculatorTool],
		},
		options,
	);
	const seen = new Set<string>();
	let args = "";
	let index = -1;
	for await (const event of s) {
		if (event.type !== "toolcall_start" && event.type !== "toolcall_delta" && event.type !== "toolcall_end") continue;
		seen.add(event.type);
		if (event.type === "toolcall_start") index = event.contentIndex;
		expect(event.contentIndex).toBe(index);
		const toolCall = event.partial.content[event.contentIndex];
		if (toolCall.type !== "toolCall") throw new Error(`expected toolCall block, got ${toolCall.type}`);
		expect(toolCall.name).toBe("math_operation");
		// Arguments are a parsed object at every streaming step.
		expect(typeof toolCall.arguments).toBe("object");
		expect(toolCall.arguments).not.toBeNull();
		if (event.type === "toolcall_delta") args += event.delta;
		if (event.type === "toolcall_end") {
			JSON.parse(args);
			expect(toolCall.arguments).toMatchObject({ a: 15, b: 27 });
		}
	}
	expect([...seen].sort()).toEqual(["toolcall_delta", "toolcall_end", "toolcall_start"]);
	const response = await s.result();
	expect(response.stopReason).toBe("toolUse");
	const toolCall = response.content.find(b => b.type === "toolCall");
	expect(toolCall).toMatchObject({ name: "math_operation", id: expect.any(String) });
}

/** Streams `prompt` and asserts the start/delta/end lifecycle for `kind` blocks. */
async function expectBlockLifecycle<TApi extends Api>(
	model: Model<TApi>,
	options: OptionsForApi<TApi> | undefined,
	prompt: string,
	kind: "text" | "thinking",
) {
	const s = stream(model, { messages: [userMsg(prompt)] }, options);
	let started = false;
	let chunks = "";
	let ended = false;
	for await (const event of s) {
		if (event.type === `${kind}_start`) started = true;
		else if (event.type === `${kind}_end`) ended = true;
		else if ((event.type === "text_delta" || event.type === "thinking_delta") && event.type === `${kind}_delta`)
			chunks += event.delta;
	}
	const response = await s.result();
	if (kind === "thinking") expect(response.stopReason, `Error: ${response.errorMessage}`).toBe("stop");
	expect({ started, ended, hasChunks: chunks.length > 0 }).toEqual({ started: true, ended: true, hasChunks: true });
	expect(response.content.some(b => b.type === kind)).toBe(true);
}

async function handleStreaming<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	await expectBlockLifecycle(model, options, "Count from 1 to 3", "text");
}

async function handleThinking<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const prompt = `Think long and hard about ${(Math.random() * 255) | 0} + 27. Think step by step. Then output the result.`;
	await expectBlockLifecycle(model, options, prompt, "thinking");
}

async function handleImage<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const data = (await fs.readFile(path.join(import.meta.dir, "data", "red-circle.png"))).toBase64();
	const text =
		"What do you see in this image? Please describe the shape (circle, rectangle, square, triangle, ...) and color (red, blue, green, ...). You MUST reply in English.";
	const response = await complete(
		model,
		{
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text },
						{ type: "image", data, mimeType: "image/png" },
					],
					timestamp: Date.now(),
				},
			],
		},
		options,
	);
	const reply = textOf(response).toLowerCase();
	expect(reply).toContain("red");
	expect(reply).toContain("circle");
}

async function multiTurn<TApi extends Api>(model: Model<TApi>, options?: OptionsForApi<TApi>) {
	const context: Context = {
		systemPrompt: ["You are a helpful assistant that can use tools to answer questions."],
		messages: [
			userMsg("Think about this briefly, then calculate 42 * 17 and 453 + 434 using the math_operation tool."),
		],
		tools: [calculatorTool],
	};
	let allText = "";
	let sawThinkingOrTools = false;
	for (let turn = 0; turn < 5; turn++) {
		const response = await complete(model, context, options);
		context.messages.push(response);
		const results: ToolResultMessage[] = [];
		for (const block of response.content) {
			if (block.type === "text") allText += block.text;
			else sawThinkingOrTools = true;
			if (block.type !== "toolCall") continue;
			expect(block.name).toBe("math_operation");
			const a = Number(block.arguments.a);
			const b = Number(block.arguments.b);
			const result =
				block.arguments.operation === "add" ? a + b : block.arguments.operation === "multiply" ? a * b : 0;
			results.push({
				role: "toolResult",
				toolCallId: block.id,
				toolName: block.name,
				content: [{ type: "text", text: `${result}` }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		context.messages.push(...results);
		expect(response.stopReason, `Error: ${response.errorMessage}`).not.toBe("error");
		if (response.stopReason === "stop") break;
	}
	expect(sawThinkingOrTools).toBe(true);
	expect(allText).toContain("714");
	expect(allText).toContain("887");
}

const CHECKS = {
	basic: basicTextGeneration,
	tools: handleToolCall,
	streaming: handleStreaming,
	thinking: handleThinking,
	multiTurn,
	image: handleImage,
} as const;
type Check = keyof typeof CHECKS;

/** One live suite per provider: each `plan` entry runs that check with its options. */
function describeE2E<TApi extends Api>(
	title: string,
	enabled: unknown,
	getModel: () => Model<TApi> | undefined,
	plan: Partial<Record<Check, OptionsForApi<TApi>>>,
	hooks?: () => void,
) {
	describe.skipIf(!enabled)(title, () => {
		hooks?.();
		for (const key in plan) {
			const check = key as Check;
			it(
				`should handle ${check}`,
				async () => {
					const model = getModel();
					if (model) await CHECKS[check](model, plan[check]);
				},
				{ retry: 3 },
			);
		}
	});
}

const METADATA_TOKEN_URL = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token";
const VERTEX_ENV_KEYS = [
	"GOOGLE_CLOUD_PROJECT",
	"GCP_PROJECT",
	"GCLOUD_PROJECT",
	"GOOGLE_VERTEX_LOCATION",
	"GOOGLE_CLOUD_LOCATION",
	"VERTEX_LOCATION",
	"GOOGLE_CLOUD_API_KEY",
	"GOOGLE_APPLICATION_CREDENTIALS",
	"APPDATA",
];

/**
 * Runs `fn` with every Vertex env var cleared, then `overrides` applied, and host ADC
 * hidden so token resolution falls through to the GCE metadata server unless overridden.
 */
async function withVertexEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void>) {
	const absentAdcHome = path.join(os.tmpdir(), `vertex-adc-absent-${Date.now()}`);
	const homedirSpy = spyOn(os, "homedir").mockReturnValue(absentAdcHome);
	__resetVertexTokenCache();
	try {
		const cleared = Object.fromEntries(VERTEX_ENV_KEYS.map(key => [key, undefined]));
		await withEnv({ ...cleared, APPDATA: absentAdcHome, ...overrides }, fn);
	} finally {
		__resetVertexTokenCache();
		homedirSpy.mockRestore();
	}
}

interface CapturedRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

/**
 * Streams through a fake fetch: `auth` answers token requests (default: metadata server),
 * the first other request is captured and rejected with a 400.
 */
async function captureVertexRequest<TApi extends Api>(
	model: Model<TApi>,
	context: Context,
	options: OptionsForApi<TApi> = {},
	auth: (url: string, headers: Headers, body: string) => Response | undefined = url =>
		url === METADATA_TOKEN_URL
			? new Response(JSON.stringify({ access_token: "vertex-token", expires_in: 3600 }))
			: undefined,
): Promise<CapturedRequest> {
	const captured = Promise.withResolvers<CapturedRequest>();
	const events = stream(model, context, {
		...options,
		apiKey: "<authenticated>",
		fetch: async (input, init) => {
			const url = input instanceof Request ? input.url : input.toString();
			const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
			const body = input instanceof Request ? await input.clone().text() : String(init?.body ?? "");
			const authResponse = auth(url, headers, body);
			if (authResponse) return authResponse;
			captured.resolve({ url, headers, body: JSON.parse(body) });
			return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
		},
	});
	for await (const _ of events) {
	}
	return captured.promise;
}

const VERTEX_CLAUDE_URL =
	"https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/anthropic/models/claude-sonnet-4@20250514:streamRawPredict";
const vertexClaude = () =>
	buildModel({
		id: "claude-sonnet-4@20250514",
		name: "Claude Sonnet 4",
		api: "anthropic-messages",
		provider: "google-vertex",
		baseUrl: VERTEX_CLAUDE_URL,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	});
const hello: Context = { messages: [userMsg("Hello")] };

describe("google-vertex env auth", () => {
	it("treats GOOGLE_CLOUD_API_KEY as a configured google-vertex credential", async () => {
		await withVertexEnv({ GOOGLE_CLOUD_API_KEY: "vertex-test-key" }, async () => {
			expect(getEnvApiKey("google-vertex")).toBe("vertex-test-key");
		});
	});

	it("ignores the '<authenticated>' sentinel apiKey from the agent loop and uses ADC", async () => {
		const debugSpy = spyOn(console, "debug").mockImplementation(() => {});
		try {
			await withEnv(
				{
					GOOGLE_CLOUD_PROJECT: "test-project",
					GOOGLE_CLOUD_LOCATION: "us-central1",
					GOOGLE_CLOUD_API_KEY: undefined,
				},
				async () => {
					await complete(getBundledModel("google-vertex", "gemini-3-flash-preview"), hello, {
						apiKey: "<authenticated>",
						signal: AbortSignal.abort(),
					});
				},
			);
			const messages = debugSpy.mock.calls.map(args => args.map(String).join(" "));
			expect(messages.some(m => m.includes("API key will take precedence"))).toBe(false);
		} finally {
			debugSpy.mockRestore();
		}
	});

	it("keeps every system prompt array entry in Vertex systemInstruction", async () => {
		const controller = new AbortController();
		const { promise, resolve } = Promise.withResolvers<unknown>();
		const events = stream(
			getBundledModel("google-vertex", "gemini-3-flash-preview"),
			{ ...hello, systemPrompt: ["Primary instruction.", "Secondary instruction."] },
			{
				apiKey: "vertex-test-key",
				signal: controller.signal,
				onPayload: payload => {
					resolve(payload);
					controller.abort();
				},
			},
		);
		for await (const _ of events) {
		}
		const payload = (await promise) as { config: { systemInstruction?: unknown }; contents: unknown[] };
		expect(payload.config.systemInstruction).toEqual({
			parts: [{ text: "Primary instruction." }, { text: "Secondary instruction." }],
		});
		expect(payload.contents).toEqual([{ role: "user", parts: [{ text: "Hello" }] }]);
	});

	it("allows explicit Vertex API keys without requiring project or location", async () => {
		await withVertexEnv({}, async () => {
			const response = await complete(getBundledModel("google-vertex", "gemini-3-flash-preview"), hello, {
				apiKey: "vertex-test-key",
				signal: AbortSignal.abort(),
			});
			expect(response.stopReason).toBe("aborted");
			expect(response.errorMessage).not.toContain("Vertex AI requires a project ID");
			expect(response.errorMessage).not.toContain("Vertex AI requires a location");
		});
	});

	it.each([
		{ location: "global", host: "aiplatform.googleapis.com" },
		{ location: "eu", host: "aiplatform.eu.rep.googleapis.com" },
		{ location: "us", host: "aiplatform.us.rep.googleapis.com" },
	] as const)("routes Vertex Claude rawPredict to $host for location $location", async ({ location, host }) => {
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: location }, async () => {
			const request = await captureVertexRequest(vertexClaude(), hello, { thinkingEnabled: true });
			// Multi-region eu/us must hit REP hosts, not the invalid {location}-aiplatform pattern.
			expect(request.url).toBe(
				`https://${host}/v1/projects/vertex-project/locations/${location}/publishers/anthropic/models/claude-sonnet-4@20250514:streamRawPredict`,
			);
			expect(request.headers.get("authorization")).toBe("Bearer vertex-token");
			expect(request.body).toMatchObject({
				anthropic_version: "vertex-2023-10-16",
				messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
				stream: true,
				thinking: { type: "enabled" },
			});
			expect(request.body.model).toBeUndefined();
			expect(request.body.context_management).toBeUndefined();
			expect(request.headers.get("anthropic-beta") ?? "").not.toContain("context-management-2025-06-27");
		});
	});

	it("routes impersonated_service_account ADC through IAM to the Vertex request", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-vertex-impersonation-"));
		const adcPath = path.join(tmpDir, "impersonated-adc.json");
		const iamUrl =
			"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/target@project.iam.gserviceaccount.com:generateAccessToken";
		const delegates = ["projects/-/serviceAccounts/delegate@project.iam.gserviceaccount.com"];
		await Bun.write(
			adcPath,
			JSON.stringify({
				type: "impersonated_service_account",
				service_account_impersonation_url: iamUrl,
				source_credentials: {
					type: "authorized_user",
					client_id: "client-id",
					client_secret: "client-secret",
					refresh_token: "refresh-token",
				},
				delegates,
			}),
		);
		const callOrder: string[] = [];
		let iamRequest: { url: string; authorization: string | null; body: unknown } | undefined;
		try {
			await withVertexEnv(
				{
					GOOGLE_CLOUD_PROJECT: "vertex-project",
					GOOGLE_VERTEX_LOCATION: "global",
					GOOGLE_APPLICATION_CREDENTIALS: adcPath,
				},
				async () => {
					const request = await captureVertexRequest(vertexClaude(), hello, {}, (url, headers, body) => {
						if (url === "https://oauth2.googleapis.com/token") {
							callOrder.push("source");
							return new Response(JSON.stringify({ access_token: "source-token", expires_in: 3600 }));
						}
						if (url.startsWith("https://iamcredentials.googleapis.com/")) {
							callOrder.push("iam");
							iamRequest = { url, authorization: headers.get("authorization"), body: JSON.parse(body) };
							const expireTime = new Date(Date.now() + 3_600_000).toISOString();
							return new Response(JSON.stringify({ accessToken: "impersonated-token", expireTime }));
						}
						callOrder.push("vertex");
					});
					expect(callOrder).toEqual(["source", "iam", "vertex"]);
					// IAM exchange is authorized by the source token and forwards delegates verbatim.
					expect(iamRequest).toEqual({
						url: iamUrl,
						authorization: "Bearer source-token",
						body: { delegates, scope: ["https://www.googleapis.com/auth/cloud-platform"], lifetime: "3600s" },
					});
					expect(request.url).toBe(
						"https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/anthropic/models/claude-sonnet-4@20250514:streamRawPredict",
					);
					expect(request.headers.get("authorization")).toBe("Bearer impersonated-token");
				},
			);
		} finally {
			await removeWithRetries(tmpDir);
		}
	});

	it("attaches ADC auth to openai-responses on a Vertex publisher Responses URL (#19009)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const { url, headers } = await captureVertexRequest(model, hello);
			expect(url).toBe(
				"https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1/responses",
			);
			expect(headers.get("authorization")).toBe("Bearer vertex-token");
		});
	});

	it("attaches ADC auth to openai-responses on a Vertex OpenAI publisher Responses URL", async () => {
		const model = buildModel({
			id: "gpt-oss-120b",
			name: "GPT OSS 120B",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/openai/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const { url, headers } = await captureVertexRequest(model, hello);
			expect(url).toBe(
				"https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/openai/v1/responses",
			);
			expect(headers.get("authorization")).toBe("Bearer vertex-token");
		});
	});

	it("uses ADC for the keyless auth sentinel on Vertex publisher Responses (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const { headers } = await captureVertexRequest(model, hello, { apiKey: "N/A" });
			expect(headers.get("authorization")).toBe("Bearer vertex-token");
		});
	});

	it("uses ADC when apiKey is omitted on Vertex publisher Responses (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const { headers } = await captureVertexRequest(model, hello, { apiKey: undefined });
			expect(headers.get("authorization")).toBe("Bearer vertex-token");
		});
	});

	it("keeps an explicit apiKey on Vertex publisher Responses instead of ADC (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const events = stream(model, hello, {
				apiKey: "explicit-token",
				fetch: async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
					seen.push({ url, authorization: headers.get("authorization") });
					return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
				},
			});
			for await (const _ of events) {
			}
		});
		expect(seen).toEqual([
			{
				url: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1/responses",
				authorization: "Bearer explicit-token",
			},
		]);
	});

	it("sends the GOOGLE_CLOUD_API_KEY bearer from stream() on Vertex publisher Responses instead of ADC (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		await withVertexEnv(
			{
				GOOGLE_CLOUD_API_KEY: "ya29.env",
				GOOGLE_CLOUD_PROJECT: "vertex-project",
				GOOGLE_VERTEX_LOCATION: "global",
			},
			async () => {
				const events = stream(model, hello, {
					fetch: async (input, init) => {
						const url = input instanceof Request ? input.url : input.toString();
						const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
						seen.push({ url, authorization: headers.get("authorization") });
						return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
					},
				});
				for await (const _ of events) {
				}
			},
		);
		expect(seen).toEqual([
			{
				url: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1/responses",
				authorization: "Bearer ya29.env",
			},
		]);
	});

	it("keeps an explicit Authorization header on Vertex publisher Responses instead of ADC (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const events = stream(model, hello, {
				apiKey: "<authenticated>",
				headers: { Authorization: "Bearer header-token" },
				fetch: async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
					seen.push({ url, authorization: headers.get("authorization") });
					return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
				},
			});
			for await (const _ of events) {
			}
		});
		expect(seen).toEqual([
			{
				url: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1/responses",
				authorization: "Bearer header-token",
			},
		]);
	});

	it("expands a templated Vertex publisher Responses URL when an explicit apiKey bypasses ADC (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl:
				"https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const events = stream(model, hello, {
				apiKey: "explicit-token",
				fetch: async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
					seen.push({ url, authorization: headers.get("authorization") });
					if (url === METADATA_TOKEN_URL) {
						return new Response(JSON.stringify({ access_token: "vertex-token", expires_in: 3600 }));
					}
					return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
				},
			});
			for await (const _ of events) {
			}
		});
		// No metadata-token entry: the explicit key bypasses ADC entirely, and the
		// templated host/path reach fetch expanded.
		expect(seen).toEqual([
			{
				url: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1/responses",
				authorization: "Bearer explicit-token",
			},
		]);
	});

	it("sends only the caller's bearer for a lowercase authorization header with a sentinel apiKey (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null; rawHeaders: string }> = [];
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const events = stream(model, hello, {
				apiKey: "<authenticated>",
				headers: { authorization: "Bearer header-token" },
				fetch: async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
					seen.push({
						url,
						authorization: headers.get("authorization"),
						rawHeaders: JSON.stringify([...headers.entries()]),
					});
					return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
				},
			});
			for await (const _ of events) {
			}
		});
		expect(seen).toHaveLength(1);
		expect(seen[0]?.url).toBe(
			"https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1/responses",
		);
		expect(seen[0]?.authorization).toBe("Bearer header-token");
		expect(seen[0]?.rawHeaders).not.toContain("<authenticated>");
	});

	it("accepts an Authorization header as the sole credential on Vertex publisher Responses (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const events = stream(model, hello, {
				headers: { Authorization: "Bearer header-token" },
				fetch: async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
					seen.push({ url, authorization: headers.get("authorization") });
					return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
				},
			});
			for await (const _ of events) {
			}
		});
		expect(seen).toEqual([
			{
				url: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1/responses",
				authorization: "Bearer header-token",
			},
		]);
	});

	it("never sends Vertex ADC to a non-Vertex proxy on a publisher Responses path", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://proxy.example.com/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const events = stream(model, hello, {
				apiKey: "proxy-key",
				fetch: async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
					seen.push({ url, authorization: headers.get("authorization") });
					if (url === METADATA_TOKEN_URL) {
						return new Response(JSON.stringify({ access_token: "vertex-token", expires_in: 3600 }));
					}
					return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
				},
			});
			for await (const _ of events) {
			}
		});
		expect(seen).toEqual([
			{ url: "https://proxy.example.com/publishers/meta/v1/responses", authorization: "Bearer proxy-key" },
		]);
	});

	it.each(["<authenticated>", "explicit-token"])(
		"never sends a Vertex credential to a host a location value moves the request to (#21548, apiKey %s)",
		async apiKey => {
			const model = buildModel({
				id: "muse-spark-1.3",
				name: "Muse Spark 1.3",
				api: "openai-responses",
				provider: "google-vertex",
				baseUrl:
					"https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/meta/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 131_072,
				maxTokens: 8_192,
			});
			const seen: Array<{ url: string; authorization: string | null }> = [];
			// `#` ends the host: the expanded destination's parsed host is a.evil.test.
			await withVertexEnv(
				{ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "a.evil.test#" },
				async () => {
					const events = stream(model, hello, {
						apiKey,
						fetch: async (input, init) => {
							const url = input instanceof Request ? input.url : input.toString();
							const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
							seen.push({ url, authorization: headers.get("authorization") });
							if (url === METADATA_TOKEN_URL) {
								return new Response(JSON.stringify({ access_token: "vertex-token", expires_in: 3600 }));
							}
							return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
						},
					});
					for await (const _ of events) {
					}
				},
			);
			expect(seen.filter(request => request.url.includes("evil.test"))).toEqual([]);
		},
		// The refusal is a fetch failure the SDK retries with backoff before the stream errors (~15 s).
		30_000,
	);

	it("sends the ADC token to a literal gateway baseUrl, as the documented override does (#21548)", async () => {
		const gatewayUrl =
			"https://gateway.example.test/v1/projects/vertex-project/locations/global/publishers/anthropic/models/claude-sonnet-4-5:streamRawPredict";
		const model = buildModel({
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet 4.5",
			api: "anthropic-messages",
			provider: "google-vertex",
			baseUrl: gatewayUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const events = stream(model, hello, {
				apiKey: "<authenticated>",
				fetch: async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
					seen.push({ url, authorization: headers.get("authorization") });
					if (url === METADATA_TOKEN_URL) {
						return new Response(JSON.stringify({ access_token: "vertex-token", expires_in: 3600 }));
					}
					return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
				},
			});
			for await (const _ of events) {
			}
		});
		expect(seen.filter(request => request.url.startsWith("https://gateway.example.test/"))).toEqual([
			{ url: gatewayUrl, authorization: "Bearer vertex-token" },
		]);
	});

	it("refuses a keyless rawPredict call with only a caller Authorization header, without sending ADC", async () => {
		const gatewayUrl =
			"https://gateway.example.test/v1/projects/vertex-project/locations/global/publishers/anthropic/models/claude-sonnet-4-5:streamRawPredict";
		const model = buildModel({
			id: "claude-sonnet-4-5",
			name: "Claude Sonnet 4.5",
			api: "anthropic-messages",
			provider: "google-vertex",
			baseUrl: gatewayUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			let caught: unknown;
			let events: AsyncIterable<unknown> | undefined;
			try {
				events = stream(model, hello, {
					headers: { Authorization: "Bearer caller-token" },
					fetch: async (input, init) => {
						const url = input instanceof Request ? input.url : input.toString();
						const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
						seen.push({ url, authorization: headers.get("authorization") });
						if (url === METADATA_TOKEN_URL) {
							return new Response(JSON.stringify({ access_token: "vertex-token", expires_in: 3600 }));
						}
						return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
					},
				});
			} catch (error) {
				caught = error;
			}
			if (events)
				for await (const _ of events) {
				}
			expect(caught).toBeInstanceOf(MissingApiKeyError);
		});
		expect(seen).toEqual([]);
	});

	it("does not validate the ambient location for a literal Vertex URL with no template (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		const abort = new AbortController();
		await withVertexEnv(
			{ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "a.evil.test#" },
			async () => {
				const events = stream(model, hello, {
					apiKey: "explicit-token",
					signal: abort.signal,
					// A fetch failure is not retried here; abort so the transport backoff cannot hang the test.
					onProviderRetry: () => abort.abort("unexpected retry"),
					fetch: async (input, init) => {
						const url = input instanceof Request ? input.url : input.toString();
						const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
						seen.push({ url, authorization: headers.get("authorization") });
						return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
					},
				});
				for await (const _ of events) {
				}
			},
		);
		expect(seen).toEqual([
			{
				url: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1/responses",
				authorization: "Bearer explicit-token",
			},
		]);
	});

	it("accepts an Authorization header as the sole credential through streamSimple (#21548)", async () => {
		const model = buildModel({
			id: "muse-spark-1.3",
			name: "Muse Spark 1.3",
			api: "openai-responses",
			provider: "google-vertex",
			baseUrl: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		const seen: Array<{ url: string; authorization: string | null }> = [];
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const events = streamSimple(model, hello, {
				headers: { Authorization: "Bearer header-token" },
				fetch: async (input, init) => {
					const url = input instanceof Request ? input.url : input.toString();
					const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
					seen.push({ url, authorization: headers.get("authorization") });
					return new Response(JSON.stringify({ error: { message: "stop after capture" } }), { status: 400 });
				},
			});
			for await (const _ of events) {
			}
		});
		expect(seen).toEqual([
			{
				url: "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/meta/v1/responses",
				authorization: "Bearer header-token",
			},
		]);
	});

	it("routes Vertex Mistral rawPredict with ADC auth and an OpenAI-shaped body (#19010)", async () => {
		const model = buildModel({
			id: "mistral-small-2503",
			name: "Mistral Small 2503",
			api: "openai-completions",
			provider: "google-vertex",
			baseUrl:
				"https://{location}-aiplatform.googleapis.com/v1/projects/{project}/locations/{location}/publishers/mistralai/models/mistral-small-2503:streamRawPredict",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 131_072,
			maxTokens: 8_192,
		});
		// Replay a tool call from another model: the long OpenAI-style id must be clamped.
		const callId = "call_abcdefghijklmnopqrstuvwxyz";
		const priorAssistant: AssistantMessage = {
			role: "assistant",
			api: "openai-completions",
			provider: "openai",
			model: "gpt-4o",
			content: [
				{ type: "toolCall", id: callId, name: "math_operation", arguments: { a: 1, b: 2, operation: "add" } },
			],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		};
		const context: Context = {
			messages: [
				userMsg("Hello"),
				priorAssistant,
				{
					role: "toolResult",
					toolCallId: callId,
					toolName: "math_operation",
					content: [{ type: "text", text: "3" }],
					isError: false,
					timestamp: Date.now(),
				},
				userMsg("Thanks"),
			],
		};
		await withVertexEnv({ GOOGLE_CLOUD_PROJECT: "vertex-project", GOOGLE_VERTEX_LOCATION: "global" }, async () => {
			const { url, headers, body } = await captureVertexRequest(model, context, { maxTokens: 100 });
			// The rawPredict endpoint takes no /chat/completions suffix.
			expect(url).toBe(
				"https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/mistralai/models/mistral-small-2503:streamRawPredict",
			);
			expect(headers.get("authorization")).toBe("Bearer vertex-token");
			// OpenAI-shaped Mistral body: keeps `model`, no anthropic_version, `max_tokens`, no `store`.
			expect(body).toMatchObject({ model: "mistral-small-2503", max_tokens: 100 });
			expect(body.anthropic_version).toBeUndefined();
			expect(body.max_completion_tokens).toBeUndefined();
			expect(body.store).toBeUndefined();
			const wire = body.messages as Array<Record<string, unknown>>;
			const toolIndex = wire.findIndex(msg => msg.role === "tool");
			expect(wire.find(msg => Array.isArray(msg.tool_calls))?.tool_calls).toMatchObject([
				{ id: "callabcde", function: { name: "math_operation" } },
			]);
			expect(wire[toolIndex]).toMatchObject({ tool_call_id: "callabcde", name: "math_operation" });
			// Mistral rejects user turns directly after tool results: a bridge assistant follows.
			expect(wire[toolIndex + 1]?.role).toBe("assistant");
		});
	});
});

describe("Generate E2E Tests", () => {
	const medium = { reasoning: Effort.Medium };
	const high = { reasoning: Effort.High };

	describeE2E(
		"Gemini Provider (gemini-2.5-flash)",
		e2eApiKey("GEMINI_API_KEY"),
		() => getBundledModel("google", "gemini-2.5-flash"),
		{
			basic: {},
			tools: {},
			streaming: {},
			thinking: { thinking: { enabled: true, budgetTokens: 1024 } },
			multiTurn: { thinking: { enabled: true, budgetTokens: 2048 } },
			image: {},
		},
	);

	const vertexApiKey = e2eApiKey("GOOGLE_CLOUD_API_KEY");
	const vertexProject = e2eApiKey("GOOGLE_CLOUD_PROJECT") || e2eApiKey("GCLOUD_PROJECT");
	const vertexLocation = e2eApiKey("GOOGLE_CLOUD_LOCATION");
	const vertex = { project: vertexProject, location: vertexLocation } as const;
	const vertexGemini = () => getBundledModel("google-vertex", "gemini-3-flash-preview");
	describeE2E("Google Vertex Provider with API key", vertexApiKey, vertexGemini, { basic: { apiKey: vertexApiKey } });
	describeE2E("Google Vertex Provider (gemini-3-flash-preview)", vertexProject && vertexLocation, vertexGemini, {
		basic: vertex,
		tools: vertex,
		thinking: { ...vertex, thinking: { enabled: true, budgetTokens: 1024, level: "LOW" } },
		streaming: vertex,
		multiTurn: { ...vertex, thinking: { enabled: true, budgetTokens: 1024, level: "MEDIUM" } },
		image: vertex,
	});

	const openai = e2eApiKey("OPENAI_API_KEY");
	const gpt4oMiniCompletions = (): Model<"openai-completions"> => ({
		...(getBundledModel("openai", "gpt-4o-mini") as Model<"openai-completions">),
		api: "openai-completions",
	});
	const basicSet = { basic: {}, tools: {}, streaming: {} };
	describeE2E("OpenAI Completions Provider (gpt-4o-mini)", openai, gpt4oMiniCompletions, { ...basicSet, image: {} });
	describeE2E(
		"OpenAI Responses Provider (gpt-5-mini)",
		openai,
		() => getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">,
		{ ...basicSet, thinking: high, multiTurn: high, image: {} },
	);
	describeE2E(
		"Anthropic Provider (claude-haiku-4-5-20251001)",
		e2eApiKey("ANTHROPIC_API_KEY"),
		() => getBundledModel("anthropic", "claude-haiku-4-5-20251001"),
		{ basic: { thinkingEnabled: true }, tools: {}, streaming: {}, image: {} },
	);

	const multiTurnSet = { ...basicSet, multiTurn: medium };
	const reasoningSet = { ...multiTurnSet, thinking: medium };
	const visionSet = { ...reasoningSet, image: {} };
	for (const [title, key, provider, id, plan] of [
		["xAI Provider (grok-code-fast-1 via OpenAI Responses)", "XAI_API_KEY", "xai", "grok-code-fast-1", reasoningSet],
		[
			"Groq Provider (gpt-oss-20b via OpenAI Completions)",
			"GROQ_API_KEY",
			"groq",
			"openai/gpt-oss-20b",
			reasoningSet,
		],
		[
			"Cerebras Provider (gpt-oss-120b via OpenAI Completions)",
			"CEREBRAS_API_KEY",
			"cerebras",
			"gpt-oss-120b",
			reasoningSet,
		],
		["OpenRouter Provider (glm-4.5v)", "OPENROUTER_API_KEY", "openrouter", "z-ai/glm-4.5v", visionSet],
		["zAI Provider (glm-4.5-air)", "ZAI_API_KEY", "zai", "glm-4.5-air", multiTurnSet],
		["zAI Provider (glm-4.5v)", "ZAI_API_KEY", "zai", "glm-4.5v", visionSet],
		[
			"Mistral Provider (devstral-medium-latest)",
			"MISTRAL_API_KEY",
			"mistral",
			"devstral-medium-latest",
			multiTurnSet,
		],
	] as const) {
		describeE2E(title, e2eApiKey(key), () => getBundledModel(provider, id) as Model<Api>, plan);
	}
	describeE2E(
		"Mistral Provider (pixtral-12b)",
		e2eApiKey("MISTRAL_API_KEY"),
		() => getBundledModel("mistral", "pixtral-12b"),
		{
			...basicSet,
			image: {},
		},
	);

	const oauth = { apiKey: anthropicOAuthToken };
	describeE2E(
		"Anthropic OAuth Provider (claude-sonnet-4-5-20250929)",
		anthropicOAuthToken,
		() => getBundledModel("anthropic", "claude-sonnet-4-5-20250929"),
		{
			basic: oauth,
			tools: oauth,
			streaming: oauth,
			thinking: { ...oauth, thinkingEnabled: true },
			multiTurn: { ...oauth, thinkingEnabled: true },
			image: oauth,
		},
	);

	const copilot = { apiKey: githubCopilotToken };
	describeE2E(
		"GitHub Copilot Provider (gpt-4o)",
		githubCopilotToken,
		() => getBundledModel("github-copilot", "gpt-4o"),
		{
			basic: copilot,
			tools: copilot,
			streaming: copilot,
			image: copilot,
		},
	);
	describeE2E(
		"GitHub Copilot Provider (gpt-5.2)",
		githubCopilotToken,
		() => getBundledModel("github-copilot", "gpt-5.2"),
		{
			thinking: { ...copilot, ...high },
			multiTurn: { ...copilot, ...high },
		},
	);

	const codex = { apiKey: openaiCodexToken };
	describeE2E(
		"OpenAI Codex Provider (gpt-5.2-codex)",
		openaiCodexToken,
		() => getBundledModel("openai-codex", "gpt-5.2-codex"),
		{
			basic: codex,
			tools: codex,
			streaming: codex,
			thinking: { ...codex, ...high },
			multiTurn: codex,
			image: codex,
		},
	);

	describe.skipIf(!hasBedrockCredentials())("Amazon Bedrock Provider (claude-opus-4-6 interleaved thinking)", () => {
		it(
			"should use adaptive thinking without anthropic_beta",
			async () => {
				let payload: { additionalModelRequestFields?: Record<string, unknown> } | undefined;
				const response = await complete(
					getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1"),
					{
						systemPrompt: ["You are a helpful assistant that uses tools when asked."],
						messages: [userMsg("Think first, then calculate 15 + 27 using the math_operation tool.")],
						tools: [calculatorTool],
					},
					{
						reasoning: Effort.Max,
						interleavedThinking: true,
						onPayload: p => {
							payload = p as typeof payload;
						},
					},
				);
				expect(response.stopReason, `Error: ${response.errorMessage}`).not.toBe("error");
				const fields = payload?.additionalModelRequestFields;
				expect(fields?.thinking).toEqual({ type: "adaptive" });
				expect(fields?.output_config).toEqual({ effort: "max" });
				expect(fields?.anthropic_beta).toBeUndefined();
			},
			{ retry: 3 },
		);
	});

	// Ollama tests require PI_LOCAL_LLM=1 and ollama installed
	const ollamaInstalled = !!Bun.env.PI_LOCAL_LLM && !!$which("ollama");
	let ollamaModel: Model<"openai-completions"> | undefined;
	let ollamaProcess: ChildProcess | null = null;
	const ollama = { apiKey: "test" };
	describeE2E(
		"Ollama Provider (gpt-oss-20b via OpenAI Completions)",
		ollamaInstalled,
		() => ollamaModel,
		{
			basic: ollama,
			tools: ollama,
			streaming: ollama,
			thinking: { ...ollama, ...medium },
			multiTurn: { ...ollama, ...medium },
		},
		() => {
			beforeAll(async () => {
				try {
					execSync("ollama list | grep -q 'gpt-oss:20b'", { stdio: "ignore" });
				} catch {
					try {
						execSync("ollama pull gpt-oss:20b", { stdio: "inherit" });
					} catch {
						console.warn("Failed to pull gpt-oss:20b model, tests will be skipped");
						return;
					}
				}
				ollamaProcess = spawn("ollama", ["serve"], { stdio: "ignore" });
				// Polls a real external server until it accepts connections; no signal to await.
				await Bun.sleep(1000);
				while (
					!(await fetch("http://localhost:11434/api/tags").then(
						r => r.ok,
						() => false,
					))
				)
					await Bun.sleep(500);
				ollamaModel = buildModel({
					id: "gpt-oss:20b",
					name: "Ollama GPT-OSS 20B",
					api: "openai-completions",
					provider: "ollama",
					baseUrl: "http://localhost:11434/v1",
					reasoning: true,
					input: ["text"],
					contextWindow: 128000,
					maxTokens: 16000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				});
			}, 30000);
			afterAll(() => {
				ollamaProcess?.kill("SIGTERM");
				ollamaProcess = null;
			});
		},
	);
});
