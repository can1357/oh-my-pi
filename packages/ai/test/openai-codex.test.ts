import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import {
	createOpenAICodexAuthorizationUrl,
	formatOpenAICodexTokenEndpointError,
} from "@oh-my-pi/pi-ai/oauth/openai-codex";
import {
	type InputItem,
	type RequestBody,
	transformRequestBody,
} from "@oh-my-pi/pi-ai/providers/openai-codex/request-transformer";
import { CodexApiError, parseCodexError } from "@oh-my-pi/pi-ai/providers/openai-codex/response-handler";
import { convertOpenAICodexResponsesTools } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import type { Tool } from "@oh-my-pi/pi-ai/types";
import { extractProviderRetryHint } from "@oh-my-pi/pi-ai/utils/retry-after";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { OPENAI_HEADER_VALUES } from "@oh-my-pi/pi-catalog/wire/codex";
import { createCodexModel } from "./helpers";

const DEFAULT_PROMPT_PREFIX =
	"You are an expert coding assistant. You help users with coding tasks by reading files, executing commands";

const GPT51_CODEX = createCodexModel("gpt-5.1-codex");
async function transformInput(input: InputItem[]): Promise<InputItem[]> {
	return (await transformRequestBody({ model: GPT51_CODEX.id, input }, GPT51_CODEX, {})).input ?? [];
}

const codex429 = (error: Record<string, unknown>, headers: Record<string, string>) =>
	new Response(JSON.stringify({ error }), { status: 429, headers });

const convertTool = (tool: Omit<Tool, "description">) =>
	convertOpenAICodexResponsesTools([{ description: "d", ...tool }], createCodexModel("gpt-5.5"))[0];

describe("openai-codex oauth", () => {
	it("uses the API originator and requests Codex connector scopes during browser login", () => {
		const authUrl = new URL(
			createOpenAICodexAuthorizationUrl({
				state: "state",
				redirectUri: "http://localhost:1455/auth/callback",
				challenge: "challenge",
			}),
		);
		expect(authUrl.searchParams.get("originator")).toBe(OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
		const scopes = (authUrl.searchParams.get("scope") ?? "").split(" ");
		expect(scopes).toEqual(expect.arrayContaining(["api.connectors.read", "api.connectors.invoke"]));
	});

	it("formats object token endpoint errors without object coercion", () => {
		const body = JSON.stringify({ error: { code: "access_denied", message: "Connector scope missing" } });
		expect(formatOpenAICodexTokenEndpointError(403, body)).toBe("403 access_denied: Connector scope missing");
	});
});

describe("openai-codex tool schemas", () => {
	it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
		[
			"adds empty properties to no-argument object schemas",
			{ type: "object" },
			{ type: "object", properties: {}, additionalProperties: true },
		],
		[
			"strips MCP regex lookaround patterns",
			{
				type: "object",
				properties: { fileKey: { type: "string", pattern: "^(?!undefined$|null$)" } },
				propertyNames: { pattern: "^(?!undefined$|null$)" },
			},
			{ type: "object", properties: { fileKey: { type: "string" } }, propertyNames: true },
		],
		[
			"strips MCP regex lookaround patternProperties",
			{
				type: "object",
				patternProperties: { "^(?!secret_)": { type: "string" }, "^public_": { type: "string" } },
				additionalProperties: false,
			},
			{
				type: "object",
				patternProperties: { ".*": { type: "string" }, "^public_": { type: "string" } },
				additionalProperties: false,
				properties: {},
			},
		],
		[
			"strips MCP regex patterns with a nested character class (#20137)",
			{ type: "object", properties: { query: { type: "string", pattern: "^[^[\\]]*$" } } },
			{ type: "object", properties: { query: { type: "string" } } },
		],
	])("%s", (_label, parameters, expected) => {
		expect(convertTool({ name: "t", parameters })).toEqual({
			type: "function",
			name: "t",
			description: "d",
			parameters: expected,
		});
	});

	// Author-set `strict: false` MUST survive to the wire; an unset flag MUST NOT be synthesized (#4336).
	it.each([false, undefined])("forwards strict=%p exactly as authored", strict => {
		const parameters = { type: "object", additionalProperties: false, properties: { name: { type: "string" } } };
		const tool = convertTool({ name: "search", strict, parameters });
		expect("strict" in tool ? tool.strict : undefined).toBe(strict);
	});
});

describe("openai-codex request transformer", () => {
	it("filters item_reference, strips ids, and folds orphaned tool results", async () => {
		const developer = [{ type: "input_text", text: `${DEFAULT_PROMPT_PREFIX}...` }];
		const body: RequestBody = {
			model: "gpt-5.1-codex",
			input: [
				{ type: "message", role: "developer", id: "sys-1", content: developer },
				{ type: "message", role: "user", id: "user-1", content: [{ type: "input_text", text: "hello" }] },
				{ type: "item_reference", id: "ref-1" },
				{ type: "function_call_output", call_id: "missing", name: "tool", output: "result" },
			],
			tools: [{ type: "function", name: "tool", description: "", parameters: {} }],
		};
		const transformed = await transformRequestBody(body, createCodexModel(body.model), {});
		expect(transformed).toMatchObject({ store: false, stream: true, include: ["reasoning.encrypted_content"] });
		const input = transformed.input ?? [];
		expect(input.some(item => item.type === "item_reference" || "id" in item)).toBe(false);
		expect(input[0]).toMatchObject({ type: "message", role: "developer", content: developer });
		const orphaned = input.find(item => item.type === "message" && item.role === "assistant");
		expect(orphaned?.content).toMatch(/Previous tool result/);
	});
});

describe("openai-codex orphan tool-call repair", () => {
	it.each<[string, InputItem, string]>([
		[
			"function_call",
			{ type: "function_call", call_id: "call_orphan", name: "read", arguments: "{}" },
			"function_call_output",
		],
		[
			"custom_tool_call",
			{ type: "custom_tool_call", call_id: "call_orphan", name: "apply_patch" },
			"custom_tool_call_output",
		],
	])("synthesizes an output right after an orphan %s", async (_label, call, outputType) => {
		const input = await transformInput([
			{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
			call,
			{ type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
		]);
		const callIndex = input.findIndex(item => item.type === call.type && item.call_id === "call_orphan");
		expect(callIndex).toBeGreaterThanOrEqual(0);
		expect(input[callIndex + 1]).toMatchObject({
			type: outputType,
			call_id: "call_orphan",
			output: expect.stringMatching(/interrupted/i),
		});
	});

	it("keeps a partly answered parallel batch contiguous (#25176)", async () => {
		const call = (id: string): InputItem => ({ type: "function_call", call_id: id, name: "read", arguments: "{}" });
		const input = await transformInput([
			call("call_a"),
			call("call_b"),
			call("call_c"),
			{ type: "function_call_output", call_id: "call_a", output: "ok" },
		]);
		expect(input.map(item => `${item.type}:${item.call_id}`)).toEqual([
			"function_call:call_a",
			"function_call:call_b",
			"function_call:call_c",
			"function_call_output:call_b",
			"function_call_output:call_c",
			"function_call_output:call_a",
		]);
	});

	it("leaves a paired function_call untouched", async () => {
		const input = await transformInput([
			{ type: "function_call", call_id: "call_paired", name: "read", arguments: "{}" },
			{ type: "function_call_output", call_id: "call_paired", output: "real result" },
		]);
		const outputs = input.filter(item => item.type === "function_call_output");
		expect(outputs).toEqual([expect.objectContaining({ call_id: "call_paired", output: "real result" })]);
	});

	it("folds an orphan custom_tool_call_output into an assistant message", async () => {
		const input = await transformInput([
			{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
			{ type: "custom_tool_call_output", call_id: "call_custom_orphan", name: "apply_patch", output: "Done!" },
		]);
		expect(input.some(item => item.type === "custom_tool_call_output")).toBe(false);
		const note = input.find(item => item.type === "message" && item.role === "assistant");
		expect(note?.content).toMatch(/call_custom_orphan/);
		expect(note?.content).toMatch(/Done!/);
	});
});

describe("openai-codex reasoning effort", () => {
	it.each([
		["gpt-5.1", "xhigh", /Supported efforts: minimal, low, medium, high/],
		["gpt-5.1", "persistent", /Thinking effort persistent is not supported/],
		// Codex mini rejects instead of clamping.
		["gpt-5.1-codex-mini", "low", /Supported efforts: medium, high/],
		["gpt-5.1-codex-mini", "xhigh", /Supported efforts: medium, high/],
		// The gpt-5.6 wire floor is low.
		["gpt-5.6-sol", "minimal", /Supported efforts: low, medium, high, xhigh, max/],
	] as const)("rejects %s effort %s not listed in metadata", async (model, reasoningEffort, message) => {
		await expect(
			transformRequestBody({ model, input: [] }, createCodexModel(model), { reasoningEffort }),
		).rejects.toThrow(message);
	});

	it.each([
		...(["low", "medium", "high", "xhigh", "max"] as const).map(effort => ["gpt-5.6-sol", effort] as const),
		["gpt-5.5", "xhigh"],
		["gpt-5.6-sol", "none"],
	] as const)("maps %s effort %s 1:1 onto the wire", async (model, reasoningEffort) => {
		const transformed = await transformRequestBody({ model }, createCodexModel(model), { reasoningEffort });
		expect(transformed.reasoning?.effort).toBe(reasoningEffort);
	});

	it("maps persistent to disabled while keeping reasoning summaries enabled", async () => {
		const model = createCodexModel("gpt-6.3-astra", {
			thinking: {
				mode: "effort",
				efforts: [Effort.High, Effort.Persistent],
				effortMap: { persistent: "disabled" },
			},
		});
		const body = await transformRequestBody({ model: model.id }, model, { reasoningEffort: "persistent" });
		expect(body.reasoning).toMatchObject({ effort: "disabled", summary: "auto" });
	});
});

describe("openai-codex error parsing", () => {
	it("produces friendly usage-limit messages and rate limits", async () => {
		const resetAt = Math.floor(Date.now() / 1000) + 600;
		const info = await parseCodexError(
			codex429(
				{ code: "usage_limit_reached", plan_type: "Plus", resets_at: resetAt },
				{
					"x-codex-primary-used-percent": "99",
					"x-codex-primary-window-minutes": "60",
					"x-codex-primary-reset-at": String(resetAt),
				},
			),
		);
		expect(info.friendlyMessage?.toLowerCase()).toContain("usage limit");
		expect(info.rateLimits?.primary?.used_percent).toBe(99);
	});

	it("CodexApiError carries status/headers/code for structural retry classification", async () => {
		const error = await CodexApiError.fromResponse(
			codex429({ code: "rate_limit_exceeded", message: "slow down" }, { "retry-after": "7" }),
		);
		// Downstream reads .status, .headers (retry-after), and .code; the message is friendly text, not raw JSON.
		expect(error.status).toBe(429);
		expect(error.code).toBe("rate_limit_exceeded");
		expect(error.headers?.get("retry-after")).toBe("7");
		expect(error.message).toContain("rate limit exceeded");
	});

	it.each([
		// A transient capacity throttle: borrowing a window's reset while it has headroom made retries wait hours.
		[
			"keeps a capacity 429's Retry-After over a window with headroom",
			{ code: "turn_rate_limit_exceeded", message: "Codex is at capacity, please try again later" },
			{ "retry-after": "152", "x-codex-primary-used-percent": "14" },
			152_000,
		],
		[
			"keeps an exhausted window's reset when the 429 has no Retry-After",
			{ code: "rate_limit_exceeded", message: "slow down" },
			{ "x-codex-primary-used-percent": "100" },
			3 * 60 * 60 * 1000,
		],
	] as const)("%s", async (_label, error, headers, expectedHintMs) => {
		const resetAt = String(Math.floor(Date.now() / 1000) + 3 * 60 * 60);
		const response = codex429(
			{ type: "rate_limit_error", ...error },
			{ ...headers, "x-codex-primary-reset-at": resetAt },
		);
		const result = await AIError.finalize(await CodexApiError.fromResponse(response), {
			api: "openai-codex-responses",
			provider: "openai-codex",
			model: "gpt-5.6-sol",
		});
		expect(extractProviderRetryHint("openai-codex", result.message)).toBe(expectedHintMs);
	});
});
