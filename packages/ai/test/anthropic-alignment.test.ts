import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as tls from "node:tls";
import { type as arkType } from "@oh-my-pi/omptype";
import { Effort } from "@oh-my-pi/pi-ai";
import { NO_AUTH_SENTINEL } from "@oh-my-pi/pi-ai/auth-retry";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { streamBedrock } from "@oh-my-pi/pi-ai/providers/amazon-bedrock";
import {
	type AnthropicClientOptionsArgs,
	type AnthropicOptions,
	applyClaudeToolPrefix,
	buildAnthropicClientOptions,
	claudeCodeSystemInstruction,
	claudeToolPrefix,
	deriveClaudeDeviceId,
	generateClaudeCloakingUserId,
	isClaudeCloakingUserId,
	streamAnthropic,
	stripClaudeToolPrefix,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import {
	type AnthropicHeaderOptions,
	buildAnthropicHeaders,
	mapStainlessArch,
	mapStainlessOs,
} from "@oh-my-pi/pi-ai/providers/anthropic-headers";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { getClaudeCodeVersion } from "@oh-my-pi/pi-ai/providers/claude-code-fingerprint";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	AssistantMessage,
	Context,
	Model,
	ModelSpec,
	ThinkingConfig,
	TJsonSchema,
	Tool,
} from "@oh-my-pi/pi-ai/types";
import { resolveClaudeCodeTurn } from "@oh-my-pi/pi-ai/providers/claude-code-turn";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { withEnv, withOfficialAnthropicEndpoint } from "./helpers";
import { bedrockAnthropicChunkEvent } from "./helpers/bedrock-stream";

type AnthropicModel = Model<"anthropic-messages">;
type WireBlock = { type?: string; text?: string; cache_control?: unknown };
type WireSchema = { [key: string]: unknown; properties?: Record<string, WireSchema>; items?: WireSchema };
type Payload = {
	system?: WireBlock[];
	messages?: Array<{ role: string; content: string | WireBlock[] }>;
	tools?: Array<{
		name?: string;
		strict?: boolean;
		eager_input_streaming?: boolean;
		cache_control?: unknown;
		input_schema?: WireSchema;
	}>;
	tool_choice?: unknown;
	metadata?: { user_id?: string };
	max_tokens?: number;
	temperature?: number;
	top_p?: number;
	top_k?: number;
	thinking?: { type?: string; display?: string; budget_tokens?: number };
	context_management?: unknown;
	output_config?: unknown;
	fallbacks?: unknown;
	anthropic_beta?: string[];
	diagnostics?: unknown;
};

const ANTHROPIC_MODEL_SPEC: ModelSpec<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};
const model = (overrides: Partial<ModelSpec<"anthropic-messages">> = {}): AnthropicModel =>
	buildModel({ ...ANTHROPIC_MODEL_SPEC, ...overrides });
const ANTHROPIC_MODEL = model();
const UMANS_ANTHROPIC_MODEL = model({ id: "umans-kimi-k2.7", provider: "umans", baseUrl: "https://api.code.umans.ai" });
const CLOUDFLARE_ANTHROPIC_MODEL = model({
	id: "anthropic/claude-sonnet-4-5",
	provider: "cloudflare-ai-gateway",
	baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/anthropic",
});
const ADAPTIVE: ThinkingConfig = {
	mode: "anthropic-adaptive",
	efforts: [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max],
};
const OPUS_47 = model({ id: "claude-opus-4-7", thinking: ADAPTIVE });
const VERTEX_URL =
	"https://us-east5-aiplatform.googleapis.com/v1/projects/p/locations/us-east5/publishers/anthropic/models";
const OPUS_55 = model({ id: "claude-opus-5-5", thinking: ADAPTIVE });
const OPUS_56 = model({ id: "claude-opus-5-6" });
const SONNET_56 = model({ id: "claude-sonnet-5-6" });
/**
 * Claude Code 2.1.336's captured main-request betas for Opus 5.5 with a 1h cache, plus omp's
 * fallback credit. Deferred tools add `advanced-tool-use-2025-11-20` per request.
 */
const CC_OAUTH_BETAS =
	"claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-management-2025-06-27,prompt-caching-scope-2026-01-05,per-turn-control-2026-07-01,mid-conversation-tool-changes-2026-07-01,tool-provenance-2026-10-26,thinking-token-count-2026-05-13,mid-conversation-system-clear-at-2026-08-21,effort-2025-11-24,thinking-binding-controls-2026-08-01,extended-cache-ttl-2025-04-11,cache-diagnosis-2026-04-07,fallback-credit-2026-06-01";
// Read lazily: a version-too-old retry adopts a newer version for the rest of the process.
const ccUserAgent = () => `claude-cli/${getClaudeCodeVersion()} (external, cli)`;
const SESSION_ID = "167ec5b4-e711-4169-879f-84fa52679d9c";
const ACCOUNT_ID = "12345678-1234-1234-1234-1234567890ab";
const OTHER_ID = "abcdefab-cdef-abcd-efab-cdefabcdef12";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const H1 = { type: "ephemeral", ttl: "1h" };
const EPHEMERAL = { type: "ephemeral" };

const user = (content: string) => ({ role: "user" as const, content, timestamp: 0 });
const ctx = (extra: Partial<Context> = {}, text = "Hi"): Context => ({
	systemPrompt: ["Stay concise."],
	messages: [user(text)],
	...extra,
});
const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop") =>
	({
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: ANTHROPIC_MODEL.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 0,
	}) satisfies AssistantMessage;
const schema = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
	({ type: "object", properties, required }) as TJsonSchema;
const tool = (name: string, extra: Partial<Tool> = {}): Tool => ({
	name,
	description: `${name} tool`,
	parameters: schema({ value: { type: "string" } }),
	...extra,
});
const LOOKUP: Tool = { name: "lookup", description: "Lookup", parameters: schema({}) };
const cacheAt = (content: string | WireBlock[] | undefined, index = 0) =>
	Array.isArray(content) ? content.at(index)?.cache_control : undefined;

/** Resolves the request body built for an already-aborted stream (OAuth by default). */
function capture(m: AnthropicModel = ANTHROPIC_MODEL, context = ctx(), options: AnthropicOptions = {}) {
	const { promise, resolve } = Promise.withResolvers<Payload>();
	streamAnthropic(m, context, {
		apiKey: "sk-ant-oat-test",
		isOAuth: true,
		signal: AbortSignal.abort(),
		...options,
		onPayload: payload => resolve(payload as Payload),
	});
	return promise;
}

const jsonResponse = (body: string, status = 400) =>
	new Response(body, { status, headers: { "Content-Type": "application/json" } });
const CAPTURED_ERROR = JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } });
const sseStop = () =>
	new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});

/** Sends one request through a fetch that records headers and body, then fails with a 400. */
async function send(m: AnthropicModel, context: Context, options: AnthropicOptions) {
	const sent = { headers: new Headers(), beta: "", body: {} as Payload };
	const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
		sent.headers = new Headers(init?.headers);
		sent.beta = sent.headers.get("anthropic-beta") ?? "";
		sent.body = JSON.parse(requestBodyText(init) ?? "{}");
		return jsonResponse(CAPTURED_ERROR);
	}) as typeof fetch;
	await streamAnthropic(m, context, { ...options, fetch: fetchMock }).result();
	return sent;
}

const clientOptions = (args: Partial<AnthropicClientOptionsArgs> = {}) =>
	buildAnthropicClientOptions({ model: ANTHROPIC_MODEL, apiKey: "sk-ant-api-test", ...args });
const betaOf = (args: Partial<AnthropicClientOptionsArgs>) => clientOptions(args).defaultHeaders["anthropic-beta"];

async function userIdOf(options: AnthropicOptions) {
	return (await capture(ANTHROPIC_MODEL, ctx(), options)).metadata?.user_id;
}
function parseUserId(userId: string | undefined) {
	return JSON.parse(userId ?? "{}") as { device_id?: string; account_uuid?: string; session_id?: string };
}
function expectClaudeMetadataUserId(userId: string | undefined, expectedSessionId?: string): void {
	const parsed = parseUserId(userId);
	expect(parsed.device_id).toMatch(/^[0-9a-f]{64}$/);
	if (parsed.account_uuid !== undefined) expect(parsed.account_uuid).toMatch(UUID);
	if (expectedSessionId) expect(parsed.session_id).toBe(expectedSessionId);
	else expect(parsed.session_id).toMatch(UUID);
}

function countSerializedSchemaParameters(value: unknown): { optionalCount: number; unionCount: number } {
	const counts = { optionalCount: 0, unionCount: 0 };
	const visit = (node: unknown): void => {
		if (node === null || typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		if (record.properties !== null && typeof record.properties === "object") {
			const required = new Set(Array.isArray(record.required) ? record.required : []);
			counts.optionalCount += Object.keys(record.properties).filter(name => !required.has(name)).length;
		}
		if (Array.isArray(record.type) || Array.isArray(record.anyOf)) counts.unionCount++;
		for (const key in record) visit(record[key]);
	};
	// Match the wire representation, without deduplicating shared schema objects.
	visit(JSON.parse(JSON.stringify(value)));
	return counts;
}

withOfficialAnthropicEndpoint();

describe("Anthropic request fingerprint alignment", () => {
	it("maps Stainless OS and arch values from explicit inputs", () => {
		const os: Array<[string, string]> = [
			["darwin", "MacOS"],
			["windows", "Windows"],
			["linux", "Linux"],
			["freebsd", "FreeBSD"],
			["solaris", "Other::solaris"],
		];
		for (const [input, expected] of os) expect<string>(mapStainlessOs(input)).toBe(expected);
		const arch: Array<[string, string]> = [
			["x64", "x64"],
			["amd64", "x64"],
			["arm64", "arm64"],
			["386", "x86"],
			["x86", "x86"],
			["sparc64", "other::sparc64"],
		];
		for (const [input, expected] of arch) expect<string>(mapStainlessArch(input)).toBe(expected);
	});

	it("matches Claude Code's OAuth main-request headers", () => {
		const { defaultHeaders: headers } = clientOptions({
			model: OPUS_55,
			apiKey: "sk-ant-oat-test",
			isOAuth: true,
			hasTools: true,
			extendedCacheTtl: true,
			thinkingEnabled: true,
			sessionId: SESSION_ID,
			claudeCodeTurn: resolveClaudeCodeTurn([user("Hi")], { agentRequest: true, sessionId: SESSION_ID }),
		});

		expect(headers).toMatchObject({
			Accept: "application/json",
			"User-Agent": ccUserAgent(),
			"X-Stainless-Arch": mapStainlessArch(process.arch),
			"X-Stainless-OS": mapStainlessOs(process.platform),
			"X-Stainless-Package-Version": "0.128.0",
			"X-Stainless-Runtime-Version": "v26.12.1",
			"X-Stainless-Timeout": "600",
			"X-Claude-Code-Session-Id": SESSION_ID,
			"anthropic-beta": CC_OAUTH_BETAS,
			"x-claude-1p-request-class": "main",
			"x-claude-code-request-class": "main",
			"x-claude-code-sandy-plover": "[]",
		});
		expect(headers["x-claude-code-prompt-id"]).toMatch(UUID);
		expect(headers["x-client-request-id"]).toMatch(UUID);
		expect(Object.keys(headers)).toEqual([
			"Accept",
			"Content-Type",
			"User-Agent",
			"X-Claude-Code-Session-Id",
			"X-Stainless-Arch",
			"X-Stainless-Lang",
			"X-Stainless-OS",
			"X-Stainless-Package-Version",
			"X-Stainless-Retry-Count",
			"X-Stainless-Runtime",
			"X-Stainless-Runtime-Version",
			"X-Stainless-Timeout",
			"anthropic-beta",
			"anthropic-dangerous-direct-browser-access",
			"anthropic-version",
			"Authorization",
			"x-app",
			"x-claude-1p-request-class",
			"x-claude-code-prompt-id",
			"x-claude-code-request-class",
			"x-claude-code-sandy-plover",
			"x-client-request-id",
			"Connection",
			"Accept-Encoding",
		]);
	});

	it("attributes an agent-loop request to its prompt, previous response, and used tools", async () => {
		const answered = {
			...assistant([{ type: "text", text: "Hello" }]),
			requestId: "req_011A",
			responseId: "msg_011A",
		};
		const toolTurn = {
			...assistant([{ type: "toolCall", id: "tool-1", name: "lookup", arguments: {} }], "toolUse"),
			requestId: "req_011B",
			responseId: "msg_011B",
		};
		const failed = { ...assistant([], "error"), requestId: "req_011C", responseId: "msg_011C" };
		const prompt = [{ ...user("Hi"), timestamp: 1 }, answered, { ...user("Use the tool"), timestamp: 2 }];
		const loop = [
			...prompt,
			toolTurn,
			{
				role: "toolResult" as const,
				toolCallId: "tool-1",
				toolName: "lookup",
				content: [{ type: "text" as const, text: "found" }],
				details: {},
				isError: false,
				timestamp: 3,
			},
			failed,
		];
		const options = { apiKey: "sk-ant-oat-test", isOAuth: true, sessionId: SESSION_ID };

		// Opus 5.5 declares inactive tools as deferred.
		const first = await send(
			OPUS_55,
			ctx({ tools: [LOOKUP], inactiveTools: [tool("later")], messages: prompt }),
			options,
		);
		expect(first.body.tools?.map(wire => wire.name)).toContain(applyClaudeToolPrefix("later"));
		expect(first.beta).toContain("advanced-tool-use-2025-11-20");
		const { headers, body } = await send(ANTHROPIC_MODEL, ctx({ tools: [LOOKUP], messages: loop }), options);

		const promptId = headers.get("x-claude-code-prompt-id");
		expect(promptId).toMatch(UUID);
		// One prompt id spans the whole tool loop; an errored response is not a previous one.
		expect(first.headers.get("x-claude-code-prompt-id")).toBe(promptId);
		expect(body.system?.[0]?.text).toMatch(
			new RegExp(
				`; cch=[0-9a-f]{5}; cc_prev_req=req_011B; cc_prompt_id=${promptId}; cc_turn_origin=human; cc_prompt_index=2; cc_turn_index=2;$`,
			),
		);
		expect(first.body.diagnostics).toEqual({ previous_message_id: "msg_011A" });
		expect(body.diagnostics).toEqual({ previous_message_id: "msg_011B" });
		expect(first.headers.get("x-claude-code-sandy-plover")).toBe("[]");
		expect(headers.get("x-claude-code-sandy-plover")).toBe(`[{"name":"${applyClaudeToolPrefix("lookup")}"}]`);
	});

	it("sends diagnostics only to the first-party API (#21756)", async () => {
		const answered = { ...assistant([{ type: "text", text: "Hello" }]), responseId: "msg_011A" };
		const context = ctx({ tools: [LOOKUP], messages: [user("Hi"), answered, user("Again")] });
		const options = { apiKey: "sk-ant-oat-test", isOAuth: true, sessionId: SESSION_ID };
		const gateway = model({ provider: "my-gateway", baseUrl: "http://localhost:4000/v1" });

		expect((await send(ANTHROPIC_MODEL, context, options)).body.diagnostics).toEqual({
			previous_message_id: "msg_011A",
		});
		const { headers, body } = await send(gateway, context, options);
		expect(headers.get("x-claude-code-request-class")).toBe("main");
		expect(body.diagnostics).toBeUndefined();
	});

	it("keeps side queries out of the prompt attribution", async () => {
		const { headers, body } = await send(ANTHROPIC_MODEL, ctx(), { apiKey: "sk-ant-oat-test", isOAuth: true });

		expect(headers.get("x-claude-code-request-class")).toBe("auxiliary");
		expect(headers.get("x-claude-1p-request-class")).toBe("summary-extraction");
		expect(headers.get("x-claude-code-prompt-id")).toBeNull();
		expect(headers.get("anthropic-beta")).toContain("claude-code-side-query-2026-09-29");
		expect(body.system?.[0]?.text).toMatch(/; cch=[0-9a-f]{5};$/);
		expect(body.diagnostics).toBeUndefined();
	});

	it.each([
		["progress updates on Opus 5.5", OPUS_55, "updates", "updates", ["thinking-display-updates-2026-08-18"]],
		["progress updates on Opus 4.7, which writes none", OPUS_47, "updates", "summarized", []],
		["titles on Opus 4.7", OPUS_47, "titles", "titles", ["thinking-display-titles-2026-12-01"]],
		[
			"titles on a gateway not known to accept them",
			model({
				id: "claude-opus-4-7",
				thinking: ADAPTIVE,
				provider: "my-gateway",
				baseUrl: "http://localhost:4000/v1",
			}),
			"titles",
			"summarized",
			[],
		],
	] as const)("requests %s only where supported", async (_, m, thinkingDisplay, display, displayBetas) => {
		const { body, beta: betas } = await send(m, ctx(), {
			apiKey: "sk-ant-api-test",
			thinkingEnabled: true,
			thinkingDisplay,
		});

		expect(body.thinking?.display).toBe(display);
		expect(betas.split(",").filter(beta => beta.startsWith("thinking-display-"))).toEqual([...displayBetas]);
	});

	it.each([
		["Opus 5.6", OPUS_56],
		["Sonnet 5.6", SONNET_56],
	] as const)("runs %s at its lowest effort when thinking is turned off", async (_, m) => {
		const { promise, resolve } = Promise.withResolvers<Payload>();
		streamSimple(m, ctx(), {
			apiKey: "sk-ant-api-test",
			disableReasoning: true,
			signal: AbortSignal.abort(),
			onPayload: payload => resolve(payload as Payload),
		});
		const body = await promise;
		expect(body.thinking?.type).toBe("adaptive");
		expect(body.output_config).toMatchObject({ effort: "low" });
	});

	it("omits the legacy redact-thinking beta from Claude Code requests", () => {
		const base = { apiKey: "sk-ant-oat-test", interleavedThinking: true, hasTools: true, thinkingEnabled: true };
		const utility = { ...base, hasTools: false, thinkingEnabled: false, thinkingDisplay: "omitted" } as const;
		for (const args of [base, { ...base, thinkingDisplay: "omitted" } as const, utility]) {
			expect(betaOf(args)).not.toContain("redact-thinking-2026-02-12");
		}
		// The no-tools/no-thinking utility branch builds its betas separately; dropping the OAuth beta there 403s.
		expect(betaOf(utility)).toContain("oauth-2025-04-20");
	});

	it("never advertises context-1m on OAuth requests for million-token models (#7238)", () => {
		// OAuth subscriptions have no long-context credit, so the beta hard-429s every 1M-model request.
		const beta = betaOf({
			model: model({ id: "claude-opus-5", contextWindow: 1_000_000 }),
			apiKey: "sk-ant-oat-test",
			hasTools: true,
			thinkingEnabled: true,
		});
		expect(beta).toContain("oauth-2025-04-20");
		expect(beta).not.toContain("context-1m-2025-08-07");
	});

	it.each([
		["default 1h", undefined, H1],
		["explicit short", "short" as const, EPHEMERAL],
	])(
		"places the %s OAuth breakpoint on the trailing message of a one-message request",
		async (_, retention, cache) => {
			const prev = process.env.PI_CACHE_RETENTION;
			if (retention === undefined) delete process.env.PI_CACHE_RETENTION;
			try {
				const payload = await capture(ANTHROPIC_MODEL, ctx(), { cacheRetention: retention });

				expect(payload.system?.[0]?.text).toStartWith("x-anthropic-billing-header:");
				expect(payload.system?.[0]?.cache_control).toBeUndefined();
				expect(claudeCodeSystemInstruction).toBe("You are Claude Code, Anthropic's official CLI for Claude.");
				expect(payload.system?.[1]).toEqual({ type: "text", text: claudeCodeSystemInstruction });
				expect(payload.system?.[2]?.cache_control).toEqual(cache);
				expect(cacheAt(payload.messages?.[0]?.content)).toEqual(cache);
			} finally {
				if (prev === undefined) delete process.env.PI_CACHE_RETENTION;
				else process.env.PI_CACHE_RETENTION = prev;
			}
		},
	);

	it("caches the Claude Code identity when no caller system prompt exists", async () => {
		const payload = await capture(ANTHROPIC_MODEL, { messages: [user("Hi")] }, { cacheRetention: "long" });

		expect(payload.system).toHaveLength(2);
		expect(payload.system?.[0]?.text).toStartWith("x-anthropic-billing-header:");
		expect(payload.system?.[0]?.cache_control).toBeUndefined();
		expect(payload.system?.[1]).toEqual({ type: "text", text: claudeCodeSystemInstruction, cache_control: H1 });
		expect(cacheAt(payload.messages?.[0]?.content)).toEqual(H1);
	});

	it("preserves OAuth billing and identity without cache markers when caching is disabled", async () => {
		const payload = await capture(ANTHROPIC_MODEL, { messages: [user("Hi")] }, { cacheRetention: "none" });
		expect(payload.system).toHaveLength(2);
		expect(payload.system?.[0]?.text).toStartWith("x-anthropic-billing-header:");
		expect(payload.system?.[0]?.cache_control).toBeUndefined();
		expect(payload.system?.[1]).toEqual({ type: "text", text: claudeCodeSystemInstruction });
		expect(JSON.stringify(payload.messages)).not.toContain('"cache_control":');
	});

	it("omits OAuth cache markers across caller instructions, tools and messages when disabled", async () => {
		const payload = await capture(ANTHROPIC_MODEL, ctx({ tools: [LOOKUP] }, "Use the tool"), {
			cacheRetention: "none",
		});
		expect(JSON.stringify(payload)).not.toContain('"cache_control":');
	});

	it("omits OAuth cache markers when PI_CACHE_RETENTION=none", async () => {
		const prev = process.env.PI_CACHE_RETENTION;
		process.env.PI_CACHE_RETENTION = "none";
		try {
			const payload = await capture(ANTHROPIC_MODEL, { messages: [user("Hi")] });
			expect(payload.system?.[0]?.text).toStartWith("x-anthropic-billing-header:");
			expect(payload.system?.[1]).toEqual({ type: "text", text: claudeCodeSystemInstruction });
			expect(JSON.stringify(payload)).not.toContain('"cache_control":');
		} finally {
			if (prev === undefined) delete process.env.PI_CACHE_RETENTION;
			else process.env.PI_CACHE_RETENTION = prev;
		}
	});

	it("caches tool-result-only user messages in OAuth request payloads", async () => {
		const payload = await capture(
			ANTHROPIC_MODEL,
			ctx({
				messages: [
					user("Use the tool"),
					assistant([{ type: "toolCall", id: "tool-1", name: "lookup", arguments: {} }], "toolUse"),
					{
						role: "toolResult",
						toolCallId: "tool-1",
						toolName: "lookup",
						content: [{ type: "text", text: "large tool output" }],
						details: {},
						isError: false,
						timestamp: 0,
					},
				],
			}),
			{ cacheRetention: "long" },
		);

		expect(payload.system?.filter(block => block.cache_control != null)).toHaveLength(1);
		const messages = payload.messages ?? [];
		expect(messages[0]?.content).toBe("Use the tool");
		for (const [message, type] of [
			[messages.at(-2), "tool_use"],
			[messages.at(-1), "tool_result"],
		] as const) {
			const content = Array.isArray(message?.content) ? message.content : [];
			expect(content.at(-1)).toMatchObject({ type, cache_control: H1 });
		}
	});

	it.each([true, false])("requests the full model output ceiling (OAuth: %p)", async isOAuth => {
		const opus = model({ id: "claude-opus-4-8", maxTokens: 128_000 });
		expect((await capture(opus, ctx(), { isOAuth })).max_tokens).toBe(128_000);
	});

	it("does not place cache_control on thinking blocks in the trailing cache window", async () => {
		const thinkingOnly = assistant([{ type: "thinking", thinking: "long deliberation", thinkingSignature: "sig-1" }]);
		const payload = await capture(ANTHROPIC_MODEL, ctx({ messages: [user("Think about it"), thinkingOnly] }), {
			isOAuth: false,
			cacheRetention: "short",
		});

		// The thinking-only assistant cannot take cache_control, so the preceding real user turn gets
		// the fallback breakpoint; the synthetic trailing Continue. pad must never consume it.
		const assistantContent = payload.messages?.find(message => message.role === "assistant")?.content;
		expect(Array.isArray(assistantContent)).toBe(true);
		for (const block of Array.isArray(assistantContent) ? assistantContent : []) {
			expect(block.cache_control).toBeUndefined();
		}
		expect(cacheAt(payload.messages?.[0]?.content)).toEqual(EPHEMERAL);
		expect(payload.messages?.at(-1)?.content).toBe("Continue.");
	});

	it("caches the last two real messages and the last system block, ignoring a synthetic Continue pad", async () => {
		const payload = await capture(
			ANTHROPIC_MODEL,
			{
				systemPrompt: ["stable system", "volatile project footer", "active repo context"],
				messages: [user("question"), assistant([{ type: "text", text: "real assistant answer" }])],
			},
			{ isOAuth: false, cacheRetention: "short" },
		);

		expect(payload.system?.[0]).toEqual({ type: "text", text: "stable system" });
		expect(payload.system?.slice(0, -1).some(block => block.cache_control != null)).toBe(false);
		expect(payload.system?.at(-1)?.cache_control).toEqual(EPHEMERAL);
		expect(cacheAt(payload.messages?.[0]?.content)).toEqual(EPHEMERAL);
		const assistantContent = payload.messages?.find(message => message.role === "assistant")?.content;
		expect(cacheAt(assistantContent)).toEqual(EPHEMERAL);
		expect(payload.messages?.at(-1)?.content).toBe("Continue.");
	});

	const ADAPTIVE_OPUS_48 = model({ id: "claude-opus-4-8-20260528", thinking: ADAPTIVE });
	const TOOL_CONTEXT = ctx({ tools: [LOOKUP] }, "Use the tool");

	it("adds only the betas API-key requests still require", async () => {
		const { beta } = await send(ADAPTIVE_OPUS_48, ctx(), { apiKey: "sk-ant-api-test", thinkingEnabled: false });
		// Thinking-off on an adaptive-only model still pins output_config.effort; mid-conversation
		// system messages need no beta.
		expect(beta).toContain("effort-2025-11-24");
		expect(beta).not.toContain("mid-conversation-system-2026-04-07");
	});

	it("adds the effort beta when a direct forced tool choice creates an adaptive effort pin", async () => {
		const { beta, body } = await send(ADAPTIVE_OPUS_48, TOOL_CONTEXT, {
			apiKey: "sk-ant-api-test",
			toolChoice: "any",
		});
		expect(body.tool_choice).toEqual({ type: "any" });
		expect(body.output_config).toEqual({ effort: "low" });
		expect(beta).toContain("effort-2025-11-24");
	});

	it("attaches the effort beta per-request for injected clients on forced tool choice", async () => {
		// Injected clients bypass client-level `anthropic-beta`, so the pin's beta must ride the
		// per-request headers (#6590 review) or Anthropic 400s the forced-tool request.
		let capturedParams: MessageCreateParams | undefined;
		let capturedOptions: { headers?: Record<string, string> } | undefined;
		await streamAnthropic(ADAPTIVE_OPUS_48, TOOL_CONTEXT, {
			apiKey: "sk-ant-api-test",
			toolChoice: "any",
			client: {
				messages: {
					create: (params, requestOptions) => {
						capturedParams = params;
						capturedOptions = requestOptions as { headers?: Record<string, string> } | undefined;
						throw new Error("stop-after-capture");
					},
				},
			},
		})
			.result()
			.catch(() => undefined);

		expect(capturedParams?.tool_choice).toEqual({ type: "any" });
		expect(capturedParams?.thinking).toBeUndefined();
		expect(capturedParams?.output_config).toEqual({ effort: "low" });
		expect(capturedOptions?.headers?.["anthropic-beta"] ?? "").toContain("effort-2025-11-24");
	});

	it.each([
		// OAuth defaults to 1h retention and, like Claude Code 2.1.336, advertises the beta for it.
		["API-key default", ANTHROPIC_MODEL, "sk-ant-api-test", undefined, false],
		["API-key long", ANTHROPIC_MODEL, "sk-ant-api-test", "long" as const, true],
		["OAuth default", ANTHROPIC_MODEL, "sk-ant-oat-test", "long" as const, true],
		["OAuth short", ANTHROPIC_MODEL, "sk-ant-oat-test", "short" as const, false],
		["proxy long", UMANS_ANTHROPIC_MODEL, "sk-umans-test", "long" as const, false],
	])("sends the extended-cache-ttl beta only with 1h caching (%s)", async (_, m, apiKey, cacheRetention, on) => {
		const { beta } = await send(m, ctx(), { apiKey, cacheRetention });
		expect(beta.includes("extended-cache-ttl-2025-04-11")).toBe(on);
	});

	it("uses 1h cache TTL on Vertex without sending the extended-cache beta", async () => {
		const vertex = model({
			id: "claude-opus-5-5@default",
			provider: "google-vertex",
			baseUrl: `${VERTEX_URL}/claude-opus-5-5@default:streamRawPredict`,
		});
		const { beta, body } = await send(vertex, ctx(), { apiKey: "vertex-adc", cacheRetention: "long" });

		const breakpoint = body.messages
			?.flatMap(message => (Array.isArray(message.content) ? message.content : []))
			.find(block => block.cache_control)?.cache_control;
		expect(breakpoint).toEqual(H1);
		expect(beta).not.toContain("extended-cache-ttl-2025-04-11");
		expect(body.anthropic_beta ?? []).not.toContain("extended-cache-ttl-2025-04-11");
	});

	const tooOldError = (pinned: string, required: string) =>
		JSON.stringify({
			type: "error",
			error: {
				type: "invalid_request_error",
				message: `Claude Code ${pinned} does not support this model; version ${required} or newer is required.`,
				details: { error_code: "claude_code_version_too_old" },
			},
		});

	it("retries once with the version a claude_code_version_too_old rejection requires", async () => {
		const tooOld = tooOldError("2.1.257", "99.0.0");
		const requests: { userAgent: string; body: string }[] = [];
		const record = async (init?: RequestInit) =>
			requests.push({
				userAgent: new Headers(init?.headers).get("User-Agent") ?? "",
				body: await new Response(init?.body).text(),
			});
		const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
			await record(init);
			return jsonResponse(requests.length === 1 ? tooOld : CAPTURED_ERROR);
		}) as typeof fetch;
		const context: Context = { messages: [user("Hello there")] };

		await streamAnthropic(ANTHROPIC_MODEL, context, { apiKey: "sk-ant-oat-test", fetch: fetchMock }).result();

		expect(requests).toHaveLength(2);
		expect(requests[0].userAgent).not.toBe("claude-cli/99.0.0 (external, cli)");
		expect(requests[1].userAgent).toBe("claude-cli/99.0.0 (external, cli)");
		expect(requests[1].body).toContain("cc_version=99.0.0.");

		// Same rejection at the already-adopted version is terminal, not a retry loop.
		requests.length = 0;
		const alwaysTooOld = (async (_input: string | URL | Request, init?: RequestInit) => {
			await record(init);
			return jsonResponse(tooOld);
		}) as typeof fetch;
		const result = await streamAnthropic(ANTHROPIC_MODEL, context, {
			apiKey: "sk-ant-oat-test",
			fetch: alwaysTooOld,
		}).result();
		expect(requests).toHaveLength(1);
		expect(result.stopReason).toBe("error");
	});

	it("retries every concurrent first request rejected as too old, not just the first", async () => {
		const pinned = getClaudeCodeVersion();
		const pinnedUserAgent = ccUserAgent();
		const requiredUserAgent = "claude-cli/100.0.0 (external, cli)";
		const tooOld = tooOldError(pinned, "100.0.0");
		const concurrency = 3;
		const requests: string[] = [];
		const allFirstAttemptsSent = Promise.withResolvers<void>();
		const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
			const userAgent = new Headers(init?.headers).get("User-Agent") ?? "";
			requests.push(userAgent);
			if (userAgent !== pinnedUserAgent) return jsonResponse(CAPTURED_ERROR);
			if (requests.length === concurrency) allFirstAttemptsSent.resolve();
			// Hold every first rejection until all requests sent theirs, so they race on the adoption.
			await allFirstAttemptsSent.promise;
			return jsonResponse(tooOld);
		}) as typeof fetch;
		const context: Context = { messages: [user("Hello there")] };

		const results = await Promise.all(
			Array.from({ length: concurrency }, () =>
				streamAnthropic(ANTHROPIC_MODEL, context, { apiKey: "sk-ant-oat-test", fetch: fetchMock }).result(),
			),
		);

		expect(requests).toEqual([
			...Array<string>(concurrency).fill(pinnedUserAgent),
			...Array<string>(concurrency).fill(requiredUserAgent),
		]);
		for (const result of results) expect(result.stopReason).toBe("error");
	});

	it("gates the effort beta and field off google-vertex requests (#5614)", async () => {
		// Vertex rawPredict rejects unknown `anthropic-beta` header values and this path cannot put the
		// effort beta in the body, so primary and fallback effort fields are dropped.
		const vertex = model({
			id: "claude-haiku-4-5@20260101",
			provider: "google-vertex",
			baseUrl: `${VERTEX_URL}/claude-haiku-4-5:rawPredict`,
			thinking: ADAPTIVE,
		});
		const { beta, body } = await send(vertex, ctx(), {
			apiKey: "vertex-adc",
			thinkingEnabled: true,
			effort: "high",
			fallbacks: [{ model: "claude-sonnet-4-6@20260101", max_tokens: 4_096, output_config: { effort: "high" } }],
		});

		expect(beta).not.toContain("effort-2025-11-24");
		expect(body.output_config).toBeUndefined();
		expect(body.fallbacks).toEqual([{ model: "claude-sonnet-4-6@20260101", max_tokens: 4_096 }]);
	});

	it.each([true, false])(
		"advertises the context-management beta on API-key requests only with thinking (%p) (#3288)",
		async thinkingEnabled => {
			// `context_management.clear_thinking_20251015` is rejected without the beta.
			const { beta } = await send(ANTHROPIC_MODEL, ctx(), { apiKey: "sk-ant-api-test", thinkingEnabled });
			expect(beta.includes("context-management-2025-06-27")).toBe(thinkingEnabled);
		},
	);

	it("keeps the OAuth billing header cached across developer-first main and side turns", async () => {
		const first: Context["messages"][number] = {
			role: "developer",
			content: [{ type: "text", text: "Approve and execute the current plan" }],
			timestamp: 1,
		};
		const billing = async (...rest: Context["messages"]) =>
			(await capture(ANTHROPIC_MODEL, { systemPrompt: ["Be helpful."], messages: [first, ...rest] })).system?.[0]
				?.text;

		const main = await billing();
		expect(main).toStartWith("x-anthropic-billing-header:");
		expect(
			await billing(
				{ role: "developer", content: "No tools in this side turn", timestamp: 2 },
				{ role: "user", content: "Summarize the progress so far", timestamp: 3 },
			),
		).toBe(main);
		expect(await billing({ role: "user", content: "Continue with the implementation", timestamp: 4 })).toBe(main);
	});

	it.each<[string, AnthropicHeaderOptions, { auth?: string; apiKey?: string }]>([
		[
			"Bearer for non-Anthropic bases",
			{ apiKey: "sk-ant-api-test", baseUrl: "https://proxy.example.com" },
			{ auth: "Bearer sk-ant-api-test" },
		],
		// Keyless (`auth: none`) providers resolve to the sentinel; `Bearer N/A` breaks local proxies.
		["nothing for the keyless sentinel", { apiKey: NO_AUTH_SENTINEL, baseUrl: "https://proxy.example.com" }, {}],
		[
			"caller Authorization on non-official endpoints (#3391)",
			{ apiKey: "sk-ant-api-test", baseUrl: "https://proxy.example.com/a", modelHeaders: { Authorization: "k" } },
			{ auth: "k" },
		],
		[
			"lowercase caller authorization without duplicating the key",
			{ apiKey: "sk-ant-api-test", baseUrl: "https://proxy.example.com/a", modelHeaders: { authorization: "k" } },
			{ auth: "k" },
		],
		[
			"caller X-Api-Key on official endpoints",
			{ apiKey: "sk-ant-api-test", baseUrl: "https://api.anthropic.com", modelHeaders: { "X-Api-Key": "custom" } },
			{ apiKey: "custom" },
		],
		// The official endpoint keeps X-Api-Key and forwards Authorization for a fronting gateway.
		[
			"caller Authorization alongside X-Api-Key on official endpoints",
			{
				apiKey: "sk-ant-api-test",
				baseUrl: "https://api.anthropic.com",
				modelHeaders: { Authorization: "Token t" },
			},
			{ auth: "Token t", apiKey: "sk-ant-api-test" },
		],
		[
			"forced OAuth bearer, ignoring caller Authorization",
			{ apiKey: "sk-ant-oat-test", isOAuth: true, modelHeaders: { Authorization: "should-not-leak" } },
			{ auth: "Bearer sk-ant-oat-test" },
		],
	])("sends %s", (_, options, expected) => {
		const headers = buildAnthropicHeaders({ stream: true, ...options });
		const authKeys = Object.keys(headers).filter(key => key.toLowerCase() === "authorization");
		expect(authKeys.length).toBeLessThanOrEqual(1);
		expect<string | undefined>(authKeys.length ? headers[authKeys[0]] : undefined).toBe(expected.auth);
		expect<string | undefined>(headers["X-Api-Key"]).toBe(expected.apiKey);
	});

	it("honors opted-in OAuth fingerprint headers on non-official endpoints only (#5888)", () => {
		const overrides = {
			"anthropic-beta": "custom-beta-token",
			"x-app": "custom-app-token",
			"X-Stainless-Runtime-Version": "custom-runtime-token",
		};
		const { defaultHeaders } = clientOptions({
			model: model({
				provider: "custom-anthropic",
				baseUrl: "https://proxy.example.com/anthropic",
				headers: { ...overrides, Authorization: "should-not-leak" },
				compat: { allowAnthropicHeaderOverrides: true },
			}),
			apiKey: "sk-ant-oat-test",
		});
		expect(defaultHeaders).toMatchObject({ ...overrides, Authorization: "Bearer sk-ant-oat-test" });

		const official = buildAnthropicHeaders({
			apiKey: "sk-ant-oat-test",
			baseUrl: "https://api.anthropic.com",
			isOAuth: true,
			allowAnthropicHeaderOverrides: true,
			modelHeaders: overrides,
		});
		expect(official["anthropic-beta"]).not.toBe("custom-beta-token");
		expect(official["x-app"]).toBe("cli");
		expect(official["X-Stainless-Runtime-Version"]).toBe("v26.12.1");
	});

	it.each([
		// Without the guard the client would inject its own `X-Api-Key: N/A`.
		["the keyless sentinel", NO_AUTH_SENTINEL, undefined, undefined],
		["a custom model Authorization (#3391)", "sk-ant-api-test", { Authorization: "secret" }, "secret"],
	])("suppresses the client-level X-Api-Key for %s", (_, apiKey, headers, auth) => {
		const options = clientOptions({
			model: model({ baseUrl: "https://proxy.example.com/anthropic", headers }),
			apiKey,
		});
		expect(options.apiKey).toBeNull();
		expect<string | undefined>(options.defaultHeaders.Authorization).toBe(auth);
		expect(options.defaultHeaders["X-Api-Key"]).toBeUndefined();
	});

	it("keeps Umans on X-Api-Key auth and adds its gateway web search header from env", async () => {
		await withEnv({ UMANS_WEBSEARCH_PROVIDER: "exa" }, () => {
			const options = clientOptions({ model: UMANS_ANTHROPIC_MODEL, apiKey: "sk-umans-test", hasTools: true });
			expect(options.apiKey).toBe("sk-umans-test");
			expect(options.defaultHeaders.Authorization).toBeUndefined();
			expect(options.defaultHeaders["X-Umans-Websearch-Provider"]).toBe("exa");
		});
	});

	it.each([
		[true, "claude-cli/2.1.63 (external, cli)", "claude-cli/2.1.63 (external, cli)"],
		[true, "claude-cli-dev", "claude-cli-dev"],
		// `undefined`: normalized to Claude Code's own User-Agent.
		[true, "curl/8.7.1", undefined],
		[true, "my-client claude-cli/2.1.63", undefined],
		[false, "corp-gateway-client/2.0", "corp-gateway-client/2.0"],
	])("forwards User-Agent only when allowed (OAuth: %p, %s)", (isOAuth, userAgent, expected) => {
		const apiKey = isOAuth ? "sk-ant-oat-test" : "sk-ant-api-test";
		for (const baseUrl of isOAuth ? [undefined] : [undefined, "https://gateway.example.com/anthropic"]) {
			const headers = buildAnthropicHeaders({
				apiKey,
				isOAuth,
				stream: true,
				baseUrl,
				modelHeaders: { "User-Agent": userAgent },
			});
			expect(headers["User-Agent"]).toBe(expected ?? ccUserAgent());
		}
	});

	it("omits Claude Code betas, and an empty beta header, on API-key requests by default", () => {
		const base = { apiKey: "sk-ant-api-test", isOAuth: false, stream: true };
		expect(buildAnthropicHeaders({ ...base, extraBetas: ["web-search-2025-03-05"] })["anthropic-beta"]).toBe(
			"web-search-2025-03-05",
		);
		expect(buildAnthropicHeaders(base)["anthropic-beta"]).toBeUndefined();
	});

	it("skips Claude Code instruction injection for claude-3-5-haiku models", async () => {
		const payload = await capture(model({ id: "claude-3-5-haiku" }));
		expect(payload.system?.some(block => block.text?.startsWith("x-anthropic-billing-header:"))).toBe(false);
		expect(payload.system?.[0]?.text).toBe("Stay concise.");
	});

	it("generates and accepts cloaking-compatible user IDs, including uppercase user hashes", () => {
		expect(isClaudeCloakingUserId(generateClaudeCloakingUserId())).toBe(true);
		expect(isClaudeCloakingUserId(`user_${"ABCDEF".repeat(10)}ABCD_account_${ACCOUNT_ID}_session_${OTHER_ID}`)).toBe(
			true,
		);
	});

	it("scopes derived Claude device IDs to the account when known", () => {
		const deviceId = deriveClaudeDeviceId("test-install-id", ACCOUNT_ID);
		expect(deviceId).toMatch(/^[0-9a-f]{64}$/);
		expect(deviceId).toBe(deriveClaudeDeviceId("test-install-id", ACCOUNT_ID));
		expect(deviceId).not.toBe(deriveClaudeDeviceId("test-install-id", OTHER_ID));
		expect(deviceId).not.toBe(deriveClaudeDeviceId("test-install-id"));
	});

	it("injects Claude Code JSON metadata.user_id for OAuth requests, using an explicit session id", async () => {
		expectClaudeMetadataUserId(await userIdOf({}));
		expectClaudeMetadataUserId(await userIdOf({ sessionId: SESSION_ID }), SESSION_ID);
		expect((await capture(ANTHROPIC_MODEL, ctx(), { isOAuth: false })).metadata).toBeUndefined();
	});

	it("derives the OAuth device_id per account, not per session", async () => {
		const first = parseUserId(await userIdOf({ sessionId: SESSION_ID }));
		expect(parseUserId(await userIdOf({ sessionId: OTHER_ID })).device_id).toBe(first.device_id);

		const account = parseUserId(await userIdOf({ metadata: { account_uuid: ACCOUNT_ID }, sessionId: SESSION_ID }));
		const other = parseUserId(await userIdOf({ metadata: { account_uuid: OTHER_ID }, sessionId: SESSION_ID }));
		expect(account.account_uuid).toBe(ACCOUNT_ID);
		expect(other.account_uuid).toBe(OTHER_ID);
		expect(account.device_id).toMatch(/^[0-9a-f]{64}$/);
		expect(account.device_id).not.toBe(other.device_id);
	});

	it.each([
		["a cloaking id", generateClaudeCloakingUserId()],
		// Shape of Claude Code's getAPIMetadata: { device_id, account_uuid, session_id }.
		[
			"real Claude Code JSON",
			JSON.stringify({ device_id: "a".repeat(64), account_uuid: ACCOUNT_ID, session_id: OTHER_ID }),
		],
		["minimal { session_id } JSON", JSON.stringify({ session_id: "0190fb1e-0000-7000-8000-000000000001" })],
	])("preserves valid caller metadata.user_id (%s) for OAuth requests", async (_, userId) => {
		expect(await userIdOf({ metadata: { user_id: userId } })).toBe(userId);
	});

	it.each([
		["JSON without session_id", JSON.stringify({ device_id: "x".repeat(64) })],
		["invalid", "invalid-user-id"],
	])("replaces %s caller metadata.user_id for OAuth requests", async (_, userId) => {
		const replaced = await userIdOf({ metadata: { user_id: userId } });
		expect(replaced).not.toBe(userId);
		expectClaudeMetadataUserId(replaced);
	});

	it("mirrors JSON metadata session_id into the Claude Code session header", async () => {
		const userId = JSON.stringify({ device_id: "a".repeat(64), account_uuid: ACCOUNT_ID, session_id: SESSION_ID });
		const seen = Promise.withResolvers<{ sessionHeader: string | null; url: string; accept: string | null }>();
		const controller = new AbortController();
		const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			const headers = new Headers(init?.headers);
			seen.resolve({
				sessionHeader: headers.get("X-Claude-Code-Session-Id"),
				url: input instanceof Request ? input.url : String(input),
				accept: headers.get("Accept"),
			});
			controller.abort();
			return sseStop();
		};

		streamAnthropic(ANTHROPIC_MODEL, ctx(), {
			apiKey: "sk-ant-oat-test",
			isOAuth: true,
			metadata: { user_id: userId },
			signal: controller.signal,
			fetch: fakeFetch,
		});

		expect(await seen.promise).toEqual({
			sessionHeader: SESSION_ID,
			url: "https://api.anthropic.com/v1/messages?beta=true",
			accept: "application/json",
		});
	});

	it.each([
		[
			"escapes client tool names for unambiguous round-trips",
			{},
			["_web_search", "_read", "__web_search"],
			"_web_search",
		],
		[
			"leaves web_search unescaped when gateway web search is selected",
			{ "X-Umans-Websearch-Provider": "native" },
			["web_search", "_read", "__web_search"],
			"web_search",
		],
	])("Umans %s", async (_, headers, names, choice) => {
		const payload = await capture(
			UMANS_ANTHROPIC_MODEL,
			ctx({ tools: [tool("web_search"), tool("read"), tool("_web_search")] }),
			{ isOAuth: false, headers, toolChoice: { type: "tool", name: "web_search" } },
		);
		expect(payload.tools?.map(t => t.name)).toEqual(names);
		expect(payload.tool_choice).toEqual({ type: "tool", name: choice });
	});

	it("normalizes tool schemas to the subset Anthropic accepts", async () => {
		const target = { type: "object", properties: { path: { type: "string" } }, patternProperties: { "^x-": {} } };
		const tools = [
			tool("edit_file", {
				parameters: schema(
					{
						target,
						operations: { type: "array", items: schema({ content: { type: "string" } }) },
						env: { type: "object", patternProperties: { "^A": {} }, propertyNames: { pattern: "^A" } },
						// Open record shapes (Zod `z.record` emits `{}`, typed maps a schema) must stay open.
						extra: { type: "object", propertyNames: { type: "string" }, additionalProperties: {} },
						extraTyped: { type: "object", additionalProperties: { type: "string" } },
						extraLoose: { type: "object", additionalProperties: true },
						sub: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 2 },
						nonEmpty: { type: "array", items: { type: "string" }, minItems: 1 },
						block: { ...schema({ a: { type: "string" } }), minItems: 1 },
					},
					["target"],
				),
			}),
		];

		const inputSchema = (await capture(ANTHROPIC_MODEL, ctx({ tools }))).tools?.[0]?.input_schema;
		const p = inputSchema?.properties ?? {};

		expect(inputSchema?.additionalProperties).toBe(false);
		expect(inputSchema?.required).toEqual(["target"]);
		expect(p.target?.additionalProperties).toBe(false);
		expect(p.target).not.toHaveProperty("patternProperties");
		expect(p.operations?.items).toMatchObject({ additionalProperties: false, required: ["content"] });
		expect(p.env?.additionalProperties).toBe(false);
		expect(p.env).not.toHaveProperty("patternProperties");
		expect(p.env).not.toHaveProperty("propertyNames");
		expect(p.extra).not.toHaveProperty("propertyNames");
		// `{}` and `true` are equivalent (JSON Schema 2020-12 §4.3.1).
		expect(p.extra?.additionalProperties).toBe(true);
		expect(p.extraTyped?.additionalProperties).toEqual({ type: "string" });
		expect(p.extraLoose?.additionalProperties).toBe(true);
		expect(p.sub).not.toHaveProperty("minItems");
		expect(p.sub).not.toHaveProperty("maxItems");
		expect(p.nonEmpty?.minItems).toBe(1);
		expect(p.block?.type).toBe("object");
		expect(p.block).not.toHaveProperty("minItems");
		// The caller's schema is not mutated.
		expect(target).not.toHaveProperty("additionalProperties");
		expect(target).toHaveProperty("patternProperties");
	});

	it("keeps OAuth tool names behind the proxy prefix with eager streaming and strict flags", async () => {
		const payload = await capture(ANTHROPIC_MODEL, ctx({ tools: [tool("edit", { strict: true })] }), {
			cacheRetention: "long",
		});
		// Sole tool is also the last tool, so it carries the head breakpoint.
		expect(payload.tools?.[0]).toMatchObject({
			name: `${claudeToolPrefix}edit`,
			strict: true,
			eager_input_streaming: true,
			cache_control: H1,
		});
	});

	it("breakpoints the last tool definition so the stable head gets its own cache entry", async () => {
		const payload = await capture(
			ANTHROPIC_MODEL,
			ctx({ tools: ["search", "fetch", "run"].map(name => tool(name)) }),
			{ cacheRetention: "long" },
		);

		// Only the last tool is marked: it caches every definition before it as one prefix.
		expect(payload.tools?.map(t => t.cache_control)).toEqual([undefined, undefined, H1]);
		expect(cacheAt(payload.messages?.at(-1)?.content, -1)).toEqual(H1);
		// The system breakpoint sits on the last caller block, not the OAuth identity block.
		expect(payload.system?.[1]?.cache_control).toBeUndefined();
		expect(payload.system?.[2]?.cache_control).toEqual(H1);
		// Anthropic rejects a fifth breakpoint.
		const marked = (blocks: WireBlock[] | string | undefined) =>
			Array.isArray(blocks) ? blocks.filter(block => block.cache_control != null).length : 0;
		const messageBreakpoints = (payload.messages ?? []).reduce((total, m) => total + marked(m.content), 0);
		expect(marked(payload.tools) + marked(payload.system) + messageBreakpoints).toBeLessThanOrEqual(4);
	});

	it("marks only allowlisted tools strict, honors strict=false, and buffers yield input streaming", async () => {
		// `bash` is off the allowlist: strict decoding fixes property order, which made its `timeout`
		// unreachable once a call had written `async`.
		const offList = ["bash", "write", "grep", "read", "task", "todo", "web_search", "ast_grep"];
		const tools = [
			tool("python", { strict: true }),
			tool("edit", { strict: false }),
			tool("find"),
			tool("yield", { strict: true }),
			...offList.map(name => tool(name, { strict: true })),
		];
		const payload = await capture(ANTHROPIC_MODEL, ctx({ tools }), { isOAuth: false });
		const byName = (name: string) => payload.tools?.find(t => t.name === name);

		expect(payload.tools?.filter(t => t.strict === true).map(t => t.name)).toEqual(["python", "find", "yield"]);
		expect(byName("python")?.input_schema?.required).toEqual(["value"]);
		// Eager streaming skips the API's input validation, so eagerly streamed yields arrived as invalid JSON.
		expect(byName("yield")?.eager_input_streaming).toBe(false);
		expect(byName("read")?.eager_input_streaming).toBe(true);
	});

	it("marks regular two-field object tools strict", async () => {
		const edit: Tool = {
			name: "edit",
			description: "edit",
			strict: true,
			parameters: arkType({ command: "string", cwd: "string" }),
		};
		const payload = await capture(ANTHROPIC_MODEL, ctx({ tools: [edit] }), { isOAuth: false });
		const wire = payload.tools?.[0];

		expect(wire?.strict).toBe(true);
		expect(Object.keys(wire?.input_schema?.properties ?? {})).toEqual(["command", "cwd"]);
		expect(wire?.input_schema?.required).toEqual(["command", "cwd"]);
	});

	it("demotes allowlisted tools with strict-incompatible schemas to non-strict", async () => {
		// Open maps, oneOf/allOf/$ref, and patternProperties (which contradicts the injected
		// additionalProperties:false) compile unpredictably under the strict grammar.
		const openMap = { type: "object", additionalProperties: { type: "string" } };
		const tools = [
			tool("edit", { strict: true, parameters: schema({ command: { type: "string" }, env: openMap }, ["command"]) }),
			tool("python", { parameters: schema({ q: { oneOf: [{ type: "string" }, { type: "integer" }] } }) }),
			tool("find", { parameters: schema({ tagged: { type: "object", patternProperties: { "^x-": {} } } }) }),
			tool("yield", { strict: true }),
		];
		const payload = await capture(ANTHROPIC_MODEL, ctx({ tools }), { isOAuth: false });

		expect(payload.tools?.filter(t => t.strict === true).map(t => t.name)).toEqual(["yield"]);
		expect(payload.tools?.[0]?.input_schema?.properties?.env?.additionalProperties).toEqual({ type: "string" });
	});

	it.each([11, 12])("charges optional parameters for all %p occurrences of a shared schema", async copies => {
		const shared = { type: "object", properties: { first: { type: "string" }, second: { type: "string" } } };
		const payloads: Payload[] = [];
		for (const reuse of [true, false]) {
			const properties = Object.fromEntries(
				Array.from({ length: copies }, (_, index) => [`item${index}`, reuse ? shared : structuredClone(shared)]),
			);
			const find = tool("find", {
				parameters: { type: "object", properties: { query: { type: "string" } } } as TJsonSchema,
			});
			const edit = tool("edit", { parameters: schema(properties) });
			payloads.push(
				await capture(ANTHROPIC_MODEL, { messages: [user("Hi")], tools: [find, edit] }, { isOAuth: false }),
			);
		}

		for (const { tools = [] } of payloads) {
			const counts = countSerializedSchemaParameters(tools.filter(t => t.strict).map(t => t.input_schema));
			expect(counts.unionCount).toBeLessThanOrEqual(16);
			expect(tools.map(t => t.strict)).toEqual([true, true]);
			expect(counts.optionalCount).toBe(copies === 11 ? 23 : 24);
		}
		expect(JSON.stringify(payloads[0].tools)).toBe(JSON.stringify(payloads[1].tools));
	});

	it.each([
		["claude-opus-5-5", 6],
		["claude-opus-5-6", 0],
	])("on %s forces %p of 30 optional strict parameters to be required", async (id, forced) => {
		const properties = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, { type: "string" }]));
		const edit = tool("edit", { parameters: schema(properties, []) });
		const payload = await capture(
			model({ id, thinking: ADAPTIVE }),
			{ messages: [user("Hi")], tools: [edit] },
			{ isOAuth: false },
		);

		expect(payload.tools?.[0]?.strict).toBe(true);
		expect(payload.tools?.[0]?.input_schema?.required).toHaveLength(forced);
	});

	it.each([16, 17])("charges union parameters for all %p occurrences of a shared schema", async copies => {
		const shared = { anyOf: [{ type: "string" }, { type: "number" }] };
		const properties = Object.fromEntries(Array.from({ length: copies }, (_, index) => [`item${index}`, shared]));
		const payload = await capture(
			ANTHROPIC_MODEL,
			{ messages: [user("Hi")], tools: [tool("edit", { parameters: schema(properties) })] },
			{ isOAuth: false },
		);

		const wire = payload.tools?.[0];
		expect(wire?.strict).toBe(copies === 16 ? true : undefined);
		if (wire?.strict) expect(countSerializedSchemaParameters(wire.input_schema).unionCount).toBeLessThanOrEqual(16);
	});

	it("keeps the interleaved-thinking beta for dated Opus 4.0 ids", () => {
		const beta = (id: string) => betaOf({ model: model({ id }), interleavedThinking: true }) ?? "";
		// The date suffix must not parse as minor=20250514 (>= 4.7 display support).
		expect(beta("claude-opus-4-20250514")).toContain("interleaved-thinking-2025-05-14");
		expect(beta("claude-opus-4-7")).not.toContain("interleaved-thinking-2025-05-14");
	});

	it("uses the effective route for adaptive interleaved-thinking beta headers", () => {
		const proxySpec: Partial<ModelSpec<"anthropic-messages">> = {
			id: "claude-opus-4-8",
			provider: "custom-anthropic",
			baseUrl: "https://proxy.example.com/anthropic",
			thinking: { ...ADAPTIVE, supportsDisplay: true },
		};
		const signingProxyUrl = "https://gateway.ai.cloudflare.com/v1/account/gateway/anthropic";
		const canonical = model({ ...proxySpec, provider: "anthropic", baseUrl: "https://api.anthropic.com" });
		const routes: Array<[string, AnthropicModel, boolean]> = [
			["signing proxy URL", model({ ...proxySpec, baseUrl: signingProxyUrl }), true],
			// Runtime provider overrides replace baseUrl without rebuilding official-endpoint compat.
			["rerouted canonical model", { ...canonical, baseUrl: signingProxyUrl }, true],
			["non-signing proxy", model(proxySpec), false],
			// Vertex rawPredict signs but only accepts betas in the JSON body (#5614).
			[
				"Vertex rawPredict",
				model({ ...proxySpec, provider: "custom-vertex", baseUrl: `${VERTEX_URL}/claude-opus-4-8:rawPredict` }),
				false,
			],
			// The Copilot proxy rejects Anthropic betas outright.
			[
				"Copilot host",
				model({ ...proxySpec, provider: "custom-copilot", baseUrl: "https://api.githubcopilot.com" }),
				false,
			],
			// #6717: an opaque proxy explicitly marked signing via spec compat.
			["flagged opaque proxy", model({ ...proxySpec, compat: { signingEndpoint: true } }), true],
			// ZenMux's provider id classifies signing even on a mirror URL.
			[
				"ZenMux mirror",
				model({ ...proxySpec, provider: "zenmux", baseUrl: "https://mirror.example.net/api/anthropic" }),
				true,
			],
		];
		for (const [route, m, expected] of routes) {
			const beta = betaOf({ model: m, apiKey: "sk-proxy-test", interleavedThinking: true }) ?? "";
			expect({ route, interleaved: beta.includes("interleaved-thinking-2025-05-14") }).toEqual({
				route,
				interleaved: expected,
			});
		}
	});

	it("adds legacy fine-grained tool-streaming beta only for tool requests on incompatible models", () => {
		const incompatible = model({ compat: { supportsEagerToolInputStreaming: false } });
		const beta = (m: AnthropicModel, hasTools: boolean, hasBufferedInputTools = false) =>
			betaOf({ model: m, interleavedThinking: false, hasTools, hasBufferedInputTools });

		expect(beta(incompatible, false)).toBeUndefined();
		expect(beta(ANTHROPIC_MODEL, true)).toBeUndefined();
		expect(beta(incompatible, true)).toContain("fine-grained-tool-streaming-2025-05-14");
		// The beta would stream `yield` eagerly, past the API's input validation.
		expect(beta(incompatible, true, true)).toBeUndefined();
	});

	it.each([
		["no caller auth headers", undefined],
		[
			"stale caller auth headers",
			{ Authorization: "Bearer oauth", "X-Api-Key": "sk-ant-api-leak", "cf-aig-authorization": "Bearer stale" },
		],
	])("keeps Cloudflare AI Gateway authorization authoritative with %s", (_, headers) => {
		const options = clientOptions({ model: { ...CLOUDFLARE_ANTHROPIC_MODEL, headers }, apiKey: "cf-gateway-token" });

		expect(options.baseURL).toBe("https://gateway.ai.cloudflare.com/v1/account/gateway/anthropic");
		expect(options.apiKey).toBeNull();
		expect(options.authToken).toBeNull();
		expect(options.defaultHeaders["cf-aig-authorization"]).toBe("Bearer cf-gateway-token");
		expect(options.defaultHeaders.Authorization).toBeUndefined();
		expect(options.defaultHeaders["X-Api-Key"]).toBeUndefined();
	});

	it("applies Claude Code's TLS profile for direct Anthropic transport", () => {
		expect(clientOptions({ apiKey: "sk-ant-oat-test" }).fetchOptions?.tls).toMatchObject({
			rejectUnauthorized: true,
			serverName: "api.anthropic.com",
			ciphers: tls.DEFAULT_CIPHERS,
		});
	});

	it("uses Foundry base URL, Bearer auth, custom headers, and no eager tool streaming when enabled", async () => {
		await withEnv(
			{
				CLAUDE_CODE_USE_FOUNDRY: "true",
				FOUNDRY_BASE_URL: "https://foundry.example.com/anthropic/",
				ANTHROPIC_CUSTOM_HEADERS: "user-id: alice, x-route: engineering",
			},
			async () => {
				const options = clientOptions({ apiKey: "foundry-token", interleavedThinking: false, hasTools: true });
				expect(options.baseURL).toBe("https://foundry.example.com/anthropic");
				expect(options.defaultHeaders).toMatchObject({
					Authorization: "Bearer foundry-token",
					"user-id": "alice",
					"x-route": "engineering",
				});
				expect(options.defaultHeaders["X-Api-Key"]).toBeUndefined();
				expect(options.defaultHeaders["anthropic-beta"] ?? "").not.toContain(
					"fine-grained-tool-streaming-2025-05-14",
				);

				const payload = await capture(ANTHROPIC_MODEL, ctx({ tools: [LOOKUP] }));
				expect(payload.tools?.[0]).not.toHaveProperty("eager_input_streaming");
			},
		);
	});

	it.each([
		// A non-official gateway forwards ANTHROPIC_CUSTOM_HEADERS without Foundry mode.
		[
			"a gateway model URL",
			"https://gateway.example.com",
			undefined,
			"X-Gateway-Key: s",
			undefined,
			"X-Gateway-Key",
			"s",
		],
		["the official endpoint", undefined, undefined, "X-Gateway-Key: s", undefined, "X-Gateway-Key", undefined],
		// #7874: chat no longer leaks a gateway-scoped key to api.anthropic.com.
		[
			"ANTHROPIC_BASE_URL",
			undefined,
			"https://my-gateway.example.com",
			"x-api-key: gateway-key",
			"https://my-gateway.example.com",
			"X-Api-Key",
			"gateway-key",
		],
		// #7874: an explicit non-official model URL outranks ANTHROPIC_BASE_URL.
		[
			"a configured model URL over ANTHROPIC_BASE_URL",
			"https://configured.example.com",
			"https://my-gateway.example.com",
			undefined,
			"https://configured.example.com",
			"X-Gateway-Key",
			undefined,
		],
	])("routes and forwards custom headers for %s", async (_, baseUrl, envBase, custom, expectedBase, header, value) => {
		await withEnv(
			{
				CLAUDE_CODE_USE_FOUNDRY: undefined,
				FOUNDRY_BASE_URL: undefined,
				ANTHROPIC_BASE_URL: envBase,
				ANTHROPIC_CUSTOM_HEADERS: custom,
			},
			() => {
				const options = clientOptions({ model: baseUrl ? model({ baseUrl }) : ANTHROPIC_MODEL });
				if (expectedBase) expect(options.baseURL).toBe(expectedBase);
				expect<string | undefined>(options.defaultHeaders[header]).toBe(value);
			},
		);
	});

	it("loads Foundry mTLS and CA material from file paths", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ai-foundry-"));
		const write = (name: string, label: string) => {
			const file = path.join(tmpDir, name);
			fs.writeFileSync(file, `-----BEGIN ${label}-----\nX\n-----END ${label}-----\n`);
			return file;
		};
		try {
			await withEnv(
				{
					CLAUDE_CODE_USE_FOUNDRY: "1",
					FOUNDRY_BASE_URL: "https://foundry.example.com",
					NODE_EXTRA_CA_CERTS: write("ca.pem", "CERTIFICATE"),
					CLAUDE_CODE_CLIENT_CERT: write("cert.pem", "CERTIFICATE"),
					CLAUDE_CODE_CLIENT_KEY: write("key.pem", "PRIVATE KEY"),
				},
				() => {
					const tlsOptions = clientOptions({ apiKey: "foundry-token" }).fetchOptions?.tls;
					const defaults = tls.getCACertificates("default");
					const ca = Array.isArray(tlsOptions?.ca) ? tlsOptions.ca : [];
					expect(tlsOptions?.serverName).toBe("foundry.example.com");
					expect(ca.slice(0, defaults.length)).toEqual([...defaults]);
					expect(ca).toHaveLength(defaults.length + 1);
					expect(ca.at(-1)).toContain("BEGIN CERTIFICATE");
					expect(tlsOptions?.cert).toContain("BEGIN CERTIFICATE");
					expect(tlsOptions?.key).toContain("BEGIN PRIVATE KEY");
				},
			);
		} finally {
			removeSyncWithRetries(tmpDir);
		}
	});

	it("throws when Foundry mTLS cert/key pair is incomplete", async () => {
		await withEnv(
			{
				CLAUDE_CODE_USE_FOUNDRY: "true",
				FOUNDRY_BASE_URL: "https://foundry.example.com",
				CLAUDE_CODE_CLIENT_CERT: "-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n",
				CLAUDE_CODE_CLIENT_KEY: undefined,
			},
			() => {
				expect(() => clientOptions({ apiKey: "foundry-token" })).toThrow(
					"Both CLAUDE_CODE_CLIENT_CERT and CLAUDE_CODE_CLIENT_KEY must be set for mTLS.",
				);
			},
		);
	});

	it("resolves Anthropic Foundry API key when Foundry mode is enabled", async () => {
		await withEnv(
			{
				CLAUDE_CODE_USE_FOUNDRY: "true",
				ANTHROPIC_FOUNDRY_API_KEY: "foundry-env-token",
				ANTHROPIC_OAUTH_TOKEN: "sk-ant-oat-should-not-win",
				ANTHROPIC_API_KEY: "sk-ant-api-should-not-win",
			},
			() => expect(getEnvApiKey("anthropic")).toBe("foundry-env-token"),
		);
	});

	const SAMPLING = { temperature: 0.2, topP: 0.3, topK: 4 };
	const sampling = ({ temperature, top_p, top_k, thinking }: Payload): Payload => ({
		temperature,
		top_p,
		top_k,
		thinking,
	});

	it("keeps sampling params without enabled thinking and sends disabled thinking when explicitly off", async () => {
		expect(sampling(await capture(ANTHROPIC_MODEL, ctx(), { temperature: 0.2 }))).toEqual({ temperature: 0.2 });
		expect(sampling(await capture(ANTHROPIC_MODEL, ctx(), { thinkingEnabled: false, ...SAMPLING }))).toEqual({
			temperature: 0.2,
			top_p: 0.3,
			top_k: 4,
			thinking: { type: "disabled" },
		});
	});

	it.each(["claude-opus-4-7", "claude-fable-5", "claude-mythos-5"])(
		"drops sampling params for %s without enabled thinking",
		async id => {
			expect(sampling(await capture(model({ id }), ctx(), SAMPLING))).toEqual({});
		},
	);

	it.each([
		[true, Effort.High, "high"],
		[true, Effort.XHigh, "xhigh"],
		[true, Effort.Max, "max"],
		[false, Effort.High, "high"],
	])(
		"keeps summarized adaptive thinking and context management for Opus 4.7+ (OAuth: %p, %s)",
		async (isOAuth, reasoning, effort) => {
			const payload = await capture(OPUS_47, ctx(), { isOAuth, thinkingEnabled: true, reasoning, ...SAMPLING });

			expect(sampling(payload)).toEqual({ thinking: { type: "adaptive", display: "summarized" } });
			expect(payload.context_management).toEqual({ edits: [{ type: "clear_thinking_20251015", keep: "all" }] });
			expect(payload.output_config).toEqual({ effort });
		},
	);

	it("maps simple-stream budget-effort reasoning to Anthropic output_config effort", async () => {
		const umans = model({
			id: "umans-glm-5.2",
			provider: "umans",
			baseUrl: "https://api.code.umans.ai",
			thinking: { mode: "anthropic-budget-effort", efforts: [Effort.High, Effort.Max] },
		});
		const { promise, resolve } = Promise.withResolvers<Payload>();
		streamSimple(umans, ctx(), {
			apiKey: "sk-ant-oat-test",
			signal: AbortSignal.abort(),
			reasoning: Effort.Max,
			onPayload: payload => resolve(payload as Payload),
		});
		const payload = await promise;

		expect(payload.thinking?.type).toBe("enabled");
		expect(payload.thinking?.budget_tokens).toBeGreaterThan(0);
		expect(payload.output_config).toEqual({ effort: "max" });
	});

	it.each([
		// The first-party API 400s `output_config.effort` on Sonnet/Haiku 4.5; the tier rides budget_tokens.
		["claude-sonnet-4-5", undefined],
		["claude-opus-4-5", { effort: "medium" }],
	])("emits output_config.effort on direct %s budget thinking only where supported (#3497)", async (id, config) => {
		const payload = await capture(model({ id }), ctx(), {
			isOAuth: false,
			thinkingEnabled: true,
			reasoning: Effort.Medium,
		});
		expect(payload.thinking?.type).toBe("enabled");
		expect(payload.thinking?.budget_tokens).toBeGreaterThan(0);
		expect(payload.output_config).toEqual(config);
	});

	it("sends task budgets through Anthropic output_config without dropping adaptive effort", async () => {
		const taskBudget = { type: "tokens", total: 64_000, remaining: 48_000 } as const;
		const payload = await capture(OPUS_47, ctx(), { thinkingEnabled: true, reasoning: Effort.High, taskBudget });
		expect(payload.output_config).toEqual({ effort: "high", task_budget: taskBudget });
	});

	it("pins low effort (not a bare omission) when forced tool choice disables adaptive-only thinking", async () => {
		// Adaptive-only Opus 4.7 rejects `thinking.type: "disabled"` and a bare omission defaults to
		// adaptive thinking ON, so the forced-tool turn pins the lowest effort (#6589).
		const payload = await capture(OPUS_47, TOOL_CONTEXT, {
			thinkingEnabled: true,
			reasoning: Effort.High,
			taskBudget: { type: "tokens", total: 64_000 },
			toolChoice: "any",
		});
		expect(payload.thinking).toBeUndefined();
		expect(payload.output_config).toEqual({ effort: "low", task_budget: { type: "tokens", total: 64_000 } });
	});

	it.each(["disableReasoning", "forceReasoningOff"] as const)(
		"disables Fable adaptive thinking when the public stream sets %s",
		async flag => {
			const think = tool("think", { strict: true, parameters: schema({ thoughts: { type: "string" } }) });
			const { promise, resolve } = Promise.withResolvers<Payload>();
			streamSimple(model({ id: "claude-fable-5", thinking: ADAPTIVE }), ctx({ tools: [think] }), {
				apiKey: "sk-ant-oat-test",
				signal: AbortSignal.abort(),
				reasoning: Effort.High,
				[flag]: true,
				onPayload: payload => resolve(payload as Payload),
			});
			const payload = await promise;

			expect(payload.thinking).toBeUndefined();
			expect(payload.output_config).toEqual({ effort: "low" });
			expect(payload.tools?.[0]?.eager_input_streaming).toBe(true);
			expect(payload.tools?.[0]?.input_schema?.properties).toHaveProperty("thoughts");
			expect(payload.tools?.[0]?.input_schema?.required).toEqual(["thoughts"]);
		},
	);

	it("deletes thinking without an effort pin for non-adaptive reasoning models on forced tool choice", async () => {
		// Budget-thinking models turn thinking off by omission; the adaptive low pin must not leak (#6589).
		const payload = await capture(ANTHROPIC_MODEL, TOOL_CONTEXT, {
			thinkingEnabled: true,
			reasoning: Effort.High,
			toolChoice: { type: "tool", name: "lookup" },
		});
		expect(payload.thinking).toBeUndefined();
		expect(payload.output_config).toBeUndefined();
	});

	it.each(["claude-fable-5", "claude-mythos-5"])(
		"downgrades forced tool choice for %s without deleting adaptive thinking",
		async id => {
			const fable = model({ id, contextWindow: 1_000_000, maxTokens: 128_000, thinking: ADAPTIVE });
			const payload = await capture(fable, TOOL_CONTEXT, {
				thinkingEnabled: true,
				reasoning: Effort.High,
				toolChoice: "any",
			});

			expect(payload.tool_choice).toEqual({ type: "auto" });
			expect(payload.thinking).toEqual({ type: "adaptive", display: "summarized" });
			expect(payload.output_config).toEqual({ effort: "high" });
		},
	);

	it("prefixes only custom tool names, injectively and reversibly", () => {
		for (const builtin of ["web_search", "CODE_EXECUTION", "Text_Editor", "computer"]) {
			expect(applyClaudeToolPrefix(builtin)).toBe(builtin);
		}
		expect(applyClaudeToolPrefix("Read")).toBe(`${claudeToolPrefix}Read`);
		expect(stripClaudeToolPrefix(applyClaudeToolPrefix("Read"))).toBe("Read");
		// Not idempotent: an already-prefixed internal name gets a second prefix so its real leading
		// underscore survives the return trip.
		const underscored = `${claudeToolPrefix}foo`;
		expect(applyClaudeToolPrefix(underscored)).toBe(`${claudeToolPrefix}${underscored}`);
		expect(stripClaudeToolPrefix(applyClaudeToolPrefix(underscored))).toBe(underscored);
	});
});

describe("cch attestation", () => {
	it("wrapFetchForCch: patches cch over the uncompressed body before the transport gzips it", async () => {
		const sent = Promise.withResolvers<{ body: string; gzipped: boolean }>();
		const controller = new AbortController();
		const fakeFetch = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
			sent.resolve({
				body: requestBodyText(init) ?? "",
				gzipped: new Headers(init?.headers).get("content-encoding") === "gzip",
			});
			controller.abort();
			return sseStop();
		};

		// Above the gzip floor, so the official-API request is compressed.
		streamAnthropic(ANTHROPIC_MODEL, ctx({ systemPrompt: ["Be helpful."] }, "hello ".repeat(500)), {
			apiKey: "sk-ant-oat-test",
			isOAuth: true,
			signal: controller.signal,
			fetch: fakeFetch,
		});

		const { body, gzipped } = await sent.promise;
		expect(gzipped).toBe(true);
		const cch = body.match(/cch=([0-9a-f]{5})/)?.[1];
		expect(cch).toBeDefined();
		expect(cch).not.toBe("00000");
		// Hashing the body with the placeholder restored must reproduce the embedded cch.
		const withPlaceholder = body.replace(/cch=[0-9a-f]{5}/, "cch=00000");
		const hash = Bun.hash.xxHash64(new TextEncoder().encode(withPlaceholder), 0x4d659218e32a3268n);
		expect(cch).toBe((hash & 0xfffffn).toString(16).padStart(5, "0"));
	});
});

describe("Anthropic empty-messages guard", () => {
	// `prepareParams` throws surface as "error" events. The fetch probe records whether a request ever
	// reached the transport: a pre-aborted signal would make a missing guard look like a present one.
	async function run(messages: Context["messages"], onPayload?: (params: MessageCreateParams) => MessageCreateParams) {
		const seen: { errors: string[]; sentBody?: string } = { errors: [] };
		const controller = new AbortController();
		const stream = streamAnthropic(
			ANTHROPIC_MODEL,
			{ systemPrompt: ["Be helpful."], messages, tools: [] },
			{
				apiKey: "sk-ant-oat-test",
				signal: controller.signal,
				fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
					seen.sentBody = requestBodyText(init) ?? "";
					// Abort only after the transport was reached, so an escaped request cannot retry-loop.
					controller.abort();
					return sseStop();
				}) as typeof fetch,
				onPayload: onPayload && (params => onPayload(params as MessageCreateParams)),
			},
		);
		for await (const evt of stream) if (evt.type === "error") seen.errors.push(evt.error.errorMessage ?? "");
		return { ...seen, refusal: seen.errors.find(error => error.includes("refusing")) };
	}

	it("refuses to send a request when context.messages is empty (regression: 400 'messages is required')", async () => {
		const { refusal, sentBody } = await run([]);
		for (const part of [
			"refusing to send a request with no messages",
			"claude-sonnet-4-5",
			"anthropic",
			"none survived encoding.",
		]) {
			expect(refusal).toContain(part);
		}
		expect(sentBody).toBeUndefined();
	});

	it("checks the encoded context after the onPayload hook, which may repair it", async () => {
		// A user message filtered down to nothing: one input message, zero wire messages.
		const empty = [{ role: "user" as const, content: [], timestamp: 1 }];
		const unrepaired = await run(empty);
		expect(unrepaired.refusal).toContain("Context had 1 input messages");
		expect(unrepaired.refusal).toContain("none survived encoding.");
		expect(unrepaired.sentBody).toBeUndefined();

		// Any refusal wording counts: a guard moved back before the hook must fail this.
		const repaired = await run(empty, params => ({
			...params,
			messages: [{ role: "user", content: "repaired by hook" }],
		}));
		expect(repaired.refusal).toBeUndefined();
		expect(repaired.sentBody).toContain("repaired by hook");
	});

	it("reports the cause when an onPayload hook empties the request", async () => {
		const { refusal, sentBody } = await run([user("hello")], params => ({ ...params, messages: [] }));
		expect(refusal).toContain("Context had 1 input messages");
		expect(refusal).toContain("encoding produced 1, then the onPayload hook returned an empty list");
		expect(sentBody).toBeUndefined();
	});

	it("sends a request when context has at least one message", async () => {
		const { refusal, sentBody } = await run([user("hello")]);
		expect(refusal).toBeUndefined();
		expect(sentBody).toContain("hello");
	});
});

describe("Anthropic empty-messages guard on the Bedrock compaction transport", () => {
	// The transport runs the caller's hook inside `prepareBedrockAnthropicCompactionRequest`, so a hook
	// repairing an empty encoding there only works if the guard reads the body the transport produced.
	const bedrockModel = buildModel({
		id: "anthropic.claude-3-5-sonnet-20241022-v2:0",
		name: "Claude 3.5 Sonnet",
		api: "bedrock-converse-stream",
		provider: "amazon-bedrock",
		baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
		reasoning: false,
		input: ["text"],
		cost: ANTHROPIC_MODEL_SPEC.cost,
		contextWindow: 200_000,
		maxTokens: 8_192,
		compat: { supportsServerCompaction: true },
	});
	const usage = { input_tokens: 1, output_tokens: 0 };
	// A complete stream: a body ending before `message_stop` would surface as an envelope error.
	const compactionEvents = [
		{
			type: "message_start",
			message: { id: "m", type: "message", role: "assistant", model: bedrockModel.id, content: [], usage },
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "compaction", content: "Signed compacted context", signature: "sig" },
		},
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "compaction", stop_sequence: null }, usage },
		{ type: "message_stop" },
	];

	async function run(onPayload?: (payload: unknown) => unknown) {
		const seen: { errors: string[]; sentBody?: string; done: boolean } = { errors: [], done: false };
		const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
			seen.sentBody = requestBodyText(init) ?? String(init?.body ?? "");
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					for (const event of compactionEvents) controller.enqueue(bedrockAnthropicChunkEvent(event));
					controller.close();
				},
			});
			return new Response(body, { status: 200, headers: { "content-type": "application/vnd.amazon.eventstream" } });
		}) as typeof fetch;
		const stream = streamBedrock(
			bedrockModel,
			{ messages: [], tools: [] },
			{ apiKey: "bedrock-test-token", anthropicCompaction: {}, fetch: fetchMock, onPayload },
		);
		for await (const evt of stream) {
			if (evt.type === "error") seen.errors.push(evt.error.errorMessage ?? "(no message)");
			if (evt.type === "done") seen.done = true;
		}
		return seen;
	}

	it("lets the transport's hook repair an empty encoded context", async () => {
		const seen = await run(payload => ({
			...(payload as Record<string, unknown>),
			messages: [{ role: "user", content: "repaired by transport hook" }],
		}));
		// The request must finish cleanly, so "no refusal" cannot pass on an unrelated envelope failure.
		expect(seen.errors).toEqual([]);
		expect(seen.done).toBe(true);
		expect(seen.sentBody).toContain("repaired by transport hook");
	});

	it("fails before the request when the transport leaves the body empty", async () => {
		const seen = await run();
		expect(seen.errors.find(error => error.includes("refusing to send a request with no messages"))).toContain(
			"none survived encoding.",
		);
		expect(seen.sentBody).toBeUndefined();
	});
});
