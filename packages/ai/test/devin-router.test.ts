import { assistant as replayedAssistant } from "./helpers/tai7";
import { describe, expect, it } from "bun:test";
import { gunzipSync } from "node:zlib";
import { mockFetch } from "./helpers/fetch-mock";
import { type DevinOptions, streamDevin } from "@oh-my-pi/pi-ai/providers/devin";
import type { AssistantMessage, Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	type AssignModelRequest,
	AssignModelRequestSchema,
	AssignModelResponseSchema,
	ChatMessageSource,
	type GetChatMessageRequest,
	GetChatMessageRequestSchema,
	GetChatMessageResponseSchema,
	type GetUserJwtRequest,
	GetUserJwtRequestSchema,
	GetUserJwtResponseSchema,
	ModelAssignmentSchema,
	type ModelUsageStats,
	ModelUsageStatsSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import type { DevinCompat, ModelSpec } from "@oh-my-pi/pi-catalog/types";

const AUTH_PAYLOAD = toBinary(GetUserJwtResponseSchema, create(GetUserJwtResponseSchema, { userJwt: "user-jwt" }));

function frameConnectMessage(payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(5 + payload.length);
	const view = new DataView(out.buffer);
	view.setUint8(0, 0);
	view.setUint32(1, payload.length, false);
	out.set(payload, 5);
	return out;
}

function devinModel(
	compat: DevinCompat,
	requestModelId = "adaptive",
	spec: Partial<ModelSpec<"devin-agent">> = {},
): Model<"devin-agent"> {
	return buildModel({
		id: "devin-router-test",
		name: "Devin Router Test",
		api: "devin-agent",
		provider: "devin",
		baseUrl: "https://server.codeium.com",
		requestModelId,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 64_000,
		compat,
		...spec,
	});
}

interface ChatResponseFields {
	actualModelUid?: string;
	usage?: ModelUsageStats;
	creditCost?: number;
	committedCreditCost?: number;
	committedAcuCost?: number;
}

interface RecordedTurn {
	/** Request paths in call order, so ordering between AssignModel and chat is observable. */
	paths: string[];
	assignment?: AssignModelRequest;
	authApiKeys: string[];
	chat?: GetChatMessageRequest;
}

function decodeAssignRequest(body: RequestInit["body"]): AssignModelRequest {
	return fromBinary(AssignModelRequestSchema, new Uint8Array(body as ArrayBuffer));
}

function decodeChatRequest(body: RequestInit["body"]): GetChatMessageRequest {
	const framed = new Uint8Array(body as ArrayBuffer);
	const length = new DataView(framed.buffer, framed.byteOffset, framed.byteLength).getUint32(1, false);
	const message = framed.subarray(5, 5 + length);
	return fromBinary(GetChatMessageRequestSchema, framed[0] & 0x01 ? gunzipSync(message) : message);
}

function decodeAuthRequest(body: RequestInit["body"]): GetUserJwtRequest {
	return fromBinary(GetUserJwtRequestSchema, new Uint8Array(body as ArrayBuffer));
}

type FakeDevinBackend = { assignment?: { assignmentJwt: string; modelUid: string }; chat?: ChatResponseFields };
/** Fake Devin edge: serves auth, a fixed model assignment, and one chat response frame. */
function fakeDevin(options: FakeDevinBackend): {
	fetch: typeof fetch;
	recorded: RecordedTurn;
} {
	const recorded: RecordedTurn = { paths: [], authApiKeys: [] };
	const chatFrame = frameConnectMessage(
		toBinary(
			GetChatMessageResponseSchema,
			create(GetChatMessageResponseSchema, {
				messageId: "msg-1",
				stopReason: StopReason.STOP_PATTERN,
				...options.chat,
			}),
		),
	);
	const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input);
		recorded.paths.push(new URL(url).pathname);
		if (url.includes("GetUserJwt")) {
			recorded.authApiKeys.push(decodeAuthRequest(init?.body).metadata?.apiKey ?? "");
			return new Response(AUTH_PAYLOAD);
		}
		if (url.includes("AssignModel")) {
			recorded.assignment = decodeAssignRequest(init?.body);
			const response = create(AssignModelResponseSchema, {
				assignment: options.assignment ? create(ModelAssignmentSchema, options.assignment) : undefined,
			});
			return new Response(toBinary(AssignModelResponseSchema, response));
		}
		recorded.chat = decodeChatRequest(init?.body);
		return new Response(chatFrame);
	}) as typeof fetch;
	return { fetch: fetchImpl, recorded };
}

const context: Context = {
	messages: [
		{ role: "user", content: "older turn", timestamp: 1 },
		replayedAssistant([{ type: "text", text: "ok" }], {
			api: "devin-agent",
			provider: "devin",
			model: "devin-router-test",
			timestamp: 2,
		}),
		{ role: "user", content: "route me", timestamp: 3 },
	],
};

const concreteModel = "claude-sonnet-4-5";
const assignment = { assignmentJwt: "assign-jwt", modelUid: concreteModel };
const router = devinModel({ modelRouter: true });
const direct = devinModel({}, concreteModel);
const gemini = devinModel({}, "gemini-3-7-flash-medium");
const codex = devinModel({}, "gpt-5-6-sol-medium");

async function run(model = direct, backend: FakeDevinBackend = {}, options: DevinOptions = {}, ctx = context) {
	const { fetch, recorded } = fakeDevin(backend);
	const result = await streamDevin(model, ctx, { apiKey: "token", fetch, ...options }).result();
	return { result, recorded };
}

function runWithChatError(response: Response) {
	const auth = fakeDevin({});
	return streamDevin(gemini, context, {
		apiKey: "token",
		fetch: mockFetch((input, init) =>
			String(input).includes("GetChatMessage") ? response : auth.fetch(input, init),
		),
	}).result();
}

describe("streamDevin router assignment", () => {
	it("assigns a concrete model before chat and forwards the assignment", async () => {
		const { result, recorded } = await run(
			router,
			{ assignment },
			{
				apiKey: "header.payload.signature",
				conversationId: "cascade-42",
			},
		);

		expect(recorded.paths).toEqual([
			"/exa.auth_pb.AuthService/GetUserJwt",
			"/exa.api_server_pb.ApiServerService/AssignModel",
			"/exa.api_server_pb.ApiServerService/GetChatMessage",
		]);
		expect(recorded.assignment?.modelRouterUid).toBe("adaptive");
		expect(recorded.assignment?.cascadeId).toBe("cascade-42");
		expect(recorded.assignment?.chatMessagePrompt).toMatchObject({
			messageId: "",
			source: ChatMessageSource.USER,
			prompt: "route me",
		});
		expect(recorded.assignment?.metadata).toMatchObject({
			ideName: "devin-cli",
			ideType: "chisel",
			extensionName: "chisel",
			extensionVersion: "3000.12.57",
			apiKey: "devin-session-token$header.payload.signature",
			userJwt: "",
		});
		// The router uid must never reach GetChatMessage as the chat model.
		expect(recorded.chat?.chatModelUid).toBe("claude-sonnet-4-5");
		expect(recorded.chat?.modelAssignmentJwt).toBe("assign-jwt");
		expect(recorded.chat?.cascadeId).toBe("cascade-42");
		expect(recorded.chat?.metadata).toMatchObject({ ideType: "chisel", userJwt: "user-jwt" });
		expect(result.upstreamModel).toBe("claude-sonnet-4-5");
		expect(result.stopReason).toBe("stop");
	});

	it("sends a legacy Windsurf key bare on the first and only auth attempt", async () => {
		// Legacy `sk-ws-` keys are rejected with the session-token prefix, so they
		// must go out bare everywhere, without a failing prefixed probe.
		const { result, recorded } = await run(router, { assignment }, { apiKey: "sk-ws-01-legacy" });

		expect(recorded.authApiKeys).toEqual(["sk-ws-01-legacy"]);
		expect(recorded.assignment?.metadata?.apiKey).toBe("sk-ws-01-legacy");
		expect(recorded.chat?.metadata?.apiKey).toBe("sk-ws-01-legacy");
		expect(result.stopReason).toBe("stop");
	});

	it("prefers the model the response actually ran on", async () => {
		const { result } = await run(router, { assignment, chat: { actualModelUid: "gpt-5-codex" } });

		expect(result.upstreamModel).toBe("gpt-5-codex");
	});

	it("fails the turn when the assignment is incomplete instead of chatting with the router uid", async () => {
		const { result, recorded } = await run(router, { assignment: { assignmentJwt: "", modelUid: "" } });

		expect(result.stopReason).toBe("error");
		expect(recorded.chat).toBeUndefined();
		expect(recorded.paths).not.toContain("/exa.api_server_pb.ApiServerService/GetChatMessage");
	});

	it("replays a router turn's thinking only when the request is assigned the model that served it", async () => {
		const geminiUid = "MODEL_GOOGLE_GEMINI_3_0_FLASH_LOW";
		const served: AssistantMessage = {
			...(context.messages[1] as AssistantMessage),
			content: [
				{ type: "thinking", thinking: "GEMINI_THINKING", thinkingSignature: "gemini-signature" },
				{ type: "text", text: "GEMINI_ANSWER" },
			],
			upstreamModel: geminiUid,
		};
		const replayed = async (assigned: string) => {
			const history: Context = { messages: [context.messages[0]!, served, context.messages[2]!] };
			const { recorded } = await run(router, { assignment: { ...assignment, modelUid: assigned } }, {}, history);
			return recorded.chat?.chatMessagePrompts.find(prompt => prompt.source === ChatMessageSource.SYSTEM);
		};

		// The router served the earlier turn with Gemini and now assigns Claude.
		const toClaude = await replayed(concreteModel);
		expect(toClaude?.prompt).toBe("GEMINI_ANSWER");
		expect(toClaude?.thinking).toBe("");
		expect(toClaude?.signature).toBe("");
		// The model that served it gets its thinking back.
		const toGemini = await replayed(geminiUid);
		expect(toGemini?.thinking).toBe("GEMINI_THINKING");
		expect(toGemini?.signature).toBe("gemini-signature");
	});

	it("skips assignment for non-router models", async () => {
		const { result, recorded } = await run(direct, {}, { sessionId: "session-7" });

		expect(recorded.paths).not.toContain("/exa.api_server_pb.ApiServerService/AssignModel");
		expect(recorded.chat?.chatModelUid).toBe("claude-sonnet-4-5");
		expect(recorded.chat?.modelAssignmentJwt).toBeUndefined();
		expect(recorded.chat?.cascadeId).toBe("session-7");
		expect(result.upstreamModel).toBeUndefined();
	});

	it("sends the fast-lane uid under /fast and bills the lane's card", async () => {
		const model = devinModel({}, "claude-sonnet-4-5", {
			cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
			priorityLane: {
				id: "devin-router-test-fast",
				routes: { "claude-sonnet-4-5": "claude-sonnet-4-5-fast" },
				cost: { input: 6, output: 30, cacheRead: 0, cacheWrite: 0 },
			},
		});
		const usage = create(ModelUsageStatsSchema, { inputTokens: 1_000_000n });

		for (const serviceTier of [undefined, "priority"] as const) {
			const { result, recorded } = await run(model, { chat: { usage } }, { serviceTier });
			expect(recorded.chat?.chatModelUid).toBe(serviceTier ? "claude-sonnet-4-5-fast" : concreteModel);
			expect(result.serviceTier).toBe(serviceTier);
			expect(result.usage.cost.input).toBe(serviceTier ? 6 : 3);
		}
	});

	it.each([undefined, { creditCost: 3, committedCreditCost: 2, committedAcuCost: 0.25 }])(
		"maps Devin billing %j to usage",
		async chat => {
			const { result } = await run(direct, { chat });
			expect(result.usage.credits).toEqual(chat ? { cost: 3, committedCost: 2, acuCost: 0.25 } : undefined);
		},
	);

	it.each([false, true])(
		"enables parallel tool calls only when compat support is %s",
		async supportsParallelToolCalls => {
			const { recorded } = await run(devinModel(supportsParallelToolCalls ? { supportsParallelToolCalls } : {}));
			expect(recorded.chat?.disableParallelToolCalls).toBe(!supportsParallelToolCalls);
		},
	);

	it.each([
		["direct Gemini", gemini, {}, { type: "number", nullable: true }],
		[
			"routed Gemini",
			router,
			{ assignment: { ...assignment, modelUid: "MODEL_GOOGLE_GEMINI_3_0_FLASH_LOW" } },
			{ type: "number", nullable: true },
		],
		["Claude", direct, {}, { type: ["number", "null"] }],
	] as const)("serializes the nullable tool schema for %s", async (_label, model, backend, expected) => {
		const ctx: Context = {
			...context,
			tools: [
				{
					name: "grep",
					description: "Search files",
					parameters: {
						type: "object",
						properties: { skip: { type: ["number", "null"] } },
						required: [],
						additionalProperties: false,
					},
				},
			],
		};
		const { result, recorded } = await run(model, backend, {}, ctx);
		const schema = JSON.parse(recorded.chat?.tools[0]?.jsonSchemaString ?? "{}");
		expect(schema.properties?.skip).toEqual(expected);
		expect(result.stopReason).toBe("stop");
	});

	it("hides proxy HTML in Devin HTTP errors while preserving the status", async () => {
		const result = await runWithChatError(
			new Response("<html><title>Gateway Time-out</title></html>", {
				status: 504,
				statusText: "Gateway Time-out",
				headers: { "content-type": "text/html", "retry-after": "1" },
			}),
		);

		expect(result.errorMessage).toBe("Devin API error 504 Gateway Time-out retry-after-ms=1000");
		expect(result.errorMessage).not.toContain("<html>");
	});

	const chatError = (message: string) =>
		Response.json({ error: { message } }, { status: 502, statusText: "Bad Gateway" });
	it.each([
		["C0 escape", "\u001b[2J<html>injected</html>"],
		["C1 CSI", "\u009b2Jinjected"],
		["DEL", "inject\u007fed"],
	])("suppresses %s bytes materialized from JSON error envelopes", async (_label, message) => {
		const result = await runWithChatError(chatError(message));
		expect(result.errorMessage).toBe("Devin API error 502 Bad Gateway");
	});

	it("truncates oversized error details on a code-point boundary", async () => {
		// 4095 units of padding put the astral pair astride the 4096 cutoff.
		const result = await runWithChatError(chatError(`${"x".repeat(4095)}😀tail`));
		expect(result.errorMessage?.isWellFormed()).toBe(true);
		expect(result.errorMessage?.endsWith("x")).toBe(true);
		expect(result.errorMessage).not.toContain("\ufffd");
	});

	it("sends the native CLI's completion configuration by default", async () => {
		const { recorded } = await run(codex);

		expect(recorded.chat?.configuration).toMatchObject({
			numCompletions: 1n,
			maxTokens: 64_000n,
			maxNewlines: 400n,
			temperature: 1,
			firstTemperature: 0,
			topK: 40n,
			stopPatterns: [],
			fimEotProbThreshold: 0,
		});
		// float32-widened, matching the native CLI's bytes rather than the double 0.95.
		expect(recorded.chat?.configuration?.topP).toBe(Math.fround(0.95));
		expect(recorded.chat?.configuration?.topP).not.toBe(0.95);
	});

	it("keeps explicit completion overrides without adding stop patterns", async () => {
		const { recorded } = await run(
			codex,
			{},
			{
				maxTokens: 32_000,
				temperature: 0.2,
				topP: 0.8,
				stopSequences: ["END"],
			},
		);

		expect(recorded.chat?.configuration).toMatchObject({
			maxTokens: 32_000n,
			temperature: 0.2,
			topP: Math.fround(0.8),
			stopPatterns: ["END"],
		});
	});

	it("raises temperature 0 to the wire floor Cascade accepts", async () => {
		// Cascade rejects 0 with `invalid_argument` (#18423).
		const { recorded } = await run(codex, {}, { temperature: 0 });

		expect(recorded.chat?.configuration?.temperature).toBe(0.0001);
	});
});
