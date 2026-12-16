import { describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { completeSimple } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamOpenAIResponses } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type { AssistantMessage, Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	CHATGPT_BACKEND,
	captureFetch,
	createCodexTestContext,
	createCodexTestModel,
	createCodexTestToken,
	createCompletedCodexSse,
	installCodexTestHooks,
	sseResponse,
	toSse,
} from "./helpers/tai5";
import { startMockGateway } from "./helpers/tai7";

installCodexTestHooks();

const USAGE_POLICY =
	"Invalid prompt: your prompt was flagged as potentially violating our usage policy. Please try again with a different prompt: https://platform.openai.com/docs/guides/reasoning#advice-on-prompting";
const CYBER_FLAG =
	"This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.";
/** Representative Codex errors as relayed by the gateway. */
const RELAYED_FAILURES = [
	`Codex error event: ${USAGE_POLICY}`,
	`Codex error event: ${CYBER_FLAG} (code=cyber_policy)`,
	"Codex error event: Request blocked. (code=invalid_request_error)",
	"Codex error event: Request blocked. (code=invalid_response)",
];
const PROVIDER_POLICY = { type: "refusal", category: "provider_policy" };

function expectTerminalPolicyRefusal(message: AssistantMessage): void {
	expect(message.stopReason).toBe("error");
	expect(message.stopDetails).toEqual(PROVIDER_POLICY);
	expect(AIError.is(message.errorId, AIError.Flag.ContentBlocked)).toBe(true);
	for (const flag of [AIError.Flag.AccountPolicy, AIError.Flag.Transient, AIError.Flag.UsageLimit]) {
		expect(AIError.is(message.errorId, flag)).toBe(false);
	}
}

describe("isPromptPolicyRefusal", () => {
	it.each([
		...RELAYED_FAILURES,
		USAGE_POLICY,
		CYBER_FLAG,
		"Codex response failed: Request blocked. (code=invalid_request_error, status=failed)",
		"Request blocked. (code=invalid_response)",
		`502 {"type":"response.failed","status_code":502,"error":{"message":"Codex error event: ${USAGE_POLICY}"}}`,
	])("matches %s", text => {
		expect(AIError.isPromptPolicyRefusal(text)).toBe(true);
	});

	it.each([
		undefined,
		"",
		"Request blocked.",
		"400 Request blocked.",
		"Request blocked by Google (SAFETY)",
		"Your request was blocked by the firewall.",
		"Request blocked. (code=rate_limit_exceeded)",
		"Codex error event: Request blocked. (code=server_error)",
		"Codex response failed: Request blocked. (code=rate_limit_exceeded, status=failed)",
		"Codex error event: Request blocked.",
		"Codex error event: This account requires Trusted Access for Cyber to use this model. (code=cyber_policy)",
		"incomplete: content_filter",
		"502 Bad Gateway",
	])("ignores %p", text => {
		expect(AIError.isPromptPolicyRefusal(text)).toBe(false);
	});
});

describe("prompt-policy classification", () => {
	it.each(RELAYED_FAILURES)("a gateway 502 cannot make it retryable: %s", text => {
		const error = new AIError.ProviderHttpError(`502 ${text}`, 502);
		const id = AIError.classify(error);
		expect(AIError.is(id, AIError.Flag.ContentBlocked)).toBe(true);
		expect(AIError.is(id, AIError.Flag.Transient)).toBe(false);
		expect(AIError.is(id, AIError.Flag.AccountPolicy)).toBe(false);
		expect(AIError.retriable(id)).toBe(false);
		expect(AIError.isProviderRetryableError(error)).toBe(false);
		expect(AIError.isAuthRetryableError(new AIError.ProviderHttpError(`403 ${text}`, 403))).toBe(false);
	});

	it("keeps an ordinary 502 and a bare `Request blocked.` 502 transient", () => {
		for (const text of ["502 Bad Gateway", "502 Request blocked."]) {
			const error = new AIError.ProviderHttpError(text, 502);
			expect(AIError.is(AIError.classify(error), AIError.Flag.ContentBlocked)).toBe(false);
			expect(AIError.isProviderRetryableError(error)).toBe(true);
		}
	});

	it("keeps account-scoped cyber access recovery when no content was flagged", () => {
		const error = new Error(
			"Codex error event: This account requires Trusted Access for Cyber to use this model. (code=cyber_policy)",
		);
		expect(AIError.isAccountPolicyError(error)).toBe(true);
		expect(AIError.isAuthRetryableError(error)).toBe(true);
	});

	it("turns a 502 in-band response.failed refusal into a content block without a status", () => {
		const frame = { status: "failed", error: { status: 502, message: RELAYED_FAILURES[2] } };
		const error = AIError.createInBandProviderError(frame);
		expect(error).toBeInstanceOf(AIError.ProviderResponseError);
		expect(AIError.status(error)).toBeUndefined();
		expect(AIError.isProviderRetryableError(error)).toBe(false);
		const transient = AIError.createInBandProviderError({ error: { status: 502, message: "Request blocked." } });
		expect(AIError.isProviderRetryableError(transient)).toBe(true);
	});

	it.each([
		["a 502 status", new AIError.ProviderHttpError(RELAYED_FAILURES[0], 502)],
		["an upstream failure message", RELAYED_FAILURES[1]],
		["a wrapped cause", new Error("upstream failed", { cause: new Error(RELAYED_FAILURES[3]) })],
	])("answers a gateway refusal with %s as a non-retryable 400", (_name, error) => {
		expect(AIError.classifyGatewayError(error)).toMatchObject({
			status: 400,
			type: "invalid_request_error",
			shouldRetry: false,
		});
	});

	it("leaves ordinary gateway failures and a bare `Request blocked.` at 502", () => {
		for (const error of [new Error("upstream exploded"), new Error("Request blocked.")]) {
			const classified = AIError.classifyGatewayError(error);
			expect(classified).toMatchObject({ status: 502, type: "upstream_error" });
			expect(classified.shouldRetry).toBeUndefined();
		}
	});
});

describe("direct Codex prompt-policy refusals", () => {
	const model = createCodexTestModel(CHATGPT_BACKEND, { id: "gpt-5.1-codex", preferWebsockets: false });

	it.each([
		[
			"a server_error response.failed",
			{
				type: "response.failed",
				response: { status: "failed", error: { code: "server_error", message: USAGE_POLICY } },
			},
		],
		["a Request blocked. error event", { type: "error", code: "invalid_request_error", message: "Request blocked." }],
		["a cyber_policy error event", { type: "error", code: "cyber_policy", message: CYBER_FLAG }],
	])("ends the turn on %s without replay", async (_name, event) => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const fetch = captureFetch((_request, index) =>
			sseResponse(index === 0 ? toSse([event]) : createCompletedCodexSse("replayed")),
		);
		const result = await completeSimple(model, createCodexTestContext(), { apiKey: createCodexTestToken(), fetch });
		expect(fetch.requests).toHaveLength(1);
		expectTerminalPolicyRefusal(result);
	});

	it("still replays a retryable server_error without a policy verdict", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const event = {
			type: "response.failed",
			response: { status: "failed", error: { code: "server_error", message: "An internal error occurred." } },
		};
		const fetch = captureFetch((_request, index) =>
			sseResponse(index === 0 ? toSse([event]) : createCompletedCodexSse("replayed")),
		);
		const result = await completeSimple(model, createCodexTestContext(), { apiKey: createCodexTestToken(), fetch });
		expect(fetch.requests).toHaveLength(2);
		expect(result.stopReason).toBe("stop");
	});

	it("never rotates a cyber content flag to a sibling credential", async () => {
		const tokens = [createCodexTestToken("acc_a"), createCodexTestToken("acc_b")];
		const fetch = captureFetch(request =>
			request.headers.get("authorization") === `Bearer ${tokens[1]}`
				? sseResponse(createCompletedCodexSse("sibling"))
				: sseResponse(toSse([{ type: "error", code: "cyber_policy", message: CYBER_FLAG }])),
		);
		const result = await completeSimple(model, createCodexTestContext(), {
			apiKey: ctx => (ctx.error === undefined ? tokens[0] : tokens[1]),
			fetch,
		});
		expect(fetch.requests.map(request => request.headers.get("authorization"))).toEqual([`Bearer ${tokens[0]}`]);
		expectTerminalPolicyRefusal(result);
	});

	it("does not resend a relayed 502 refusal at the transport", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const body = JSON.stringify({
			type: "response.failed",
			status_code: 502,
			error: { message: RELAYED_FAILURES[0] },
		});
		const fetch = captureFetch((_request, index) =>
			index === 0
				? new Response(body, { status: 502, headers: { "content-type": "application/json" } })
				: sseResponse(createCompletedCodexSse("replayed")),
		);
		const result = await completeSimple(model, createCodexTestContext(), { apiKey: createCodexTestToken(), fetch });
		expect(fetch.requests).toHaveLength(1);
		expectTerminalPolicyRefusal(result);
	});

	it("still retries an ordinary 502 at the transport", async () => {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const fetch = captureFetch((_request, index) =>
			index === 0
				? new Response(JSON.stringify({ error: { message: "Request blocked." } }), { status: 502 })
				: sseResponse(createCompletedCodexSse("replayed")),
		);
		const result = await completeSimple(model, createCodexTestContext(), { apiKey: createCodexTestToken(), fetch });
		expect(fetch.requests).toHaveLength(2);
		expect(result.stopReason).toBe("stop");
	});
});

describe("OpenAI Responses through a relaying gateway", () => {
	const model = getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">;
	const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

	function events(...frames: unknown[]): Response {
		return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	}
	const completed = () =>
		events(
			{ type: "response.created", response: { id: "resp_ok" } },
			{
				type: "response.output_item.added",
				item: { type: "message", id: "msg_ok", role: "assistant", content: [] },
			},
			{ type: "response.output_text.delta", delta: "ok" },
			{
				type: "response.output_item.done",
				item: { type: "message", id: "msg_ok", role: "assistant", content: [{ type: "output_text", text: "ok" }] },
			},
			{
				type: "response.completed",
				response: {
					id: "resp_ok",
					status: "completed",
					usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
				},
			},
		);
	const failed = (error: Record<string, unknown>) =>
		events(
			{ type: "response.created", response: { id: "resp_failed" } },
			{ type: "response.failed", response: { id: "resp_failed", status: "failed", output: [], error } },
		);

	async function run(first: () => Response) {
		vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		let calls = 0;
		const fetch: FetchImpl = async () => (++calls === 1 ? first() : completed());
		const result = await streamOpenAIResponses(model, context, {
			apiKey: "gateway-key",
			fetch,
			providerRetryWait: async () => {},
		}).result();
		return { calls, result };
	}

	it("does not resend an HTTP 502 refusal envelope", async () => {
		const body = JSON.stringify({
			type: "response.failed",
			status_code: 502,
			error: { message: RELAYED_FAILURES[1] },
		});
		const { calls, result } = await run(() => new Response(body, { status: 502 }));
		expect(calls).toBe(1);
		expectTerminalPolicyRefusal(result);
	});

	it("still retries an ordinary HTTP 502", async () => {
		const { calls, result } = await run(
			() => new Response(JSON.stringify({ error: { message: "Bad gateway" } }), { status: 502 }),
		);
		expect(calls).toBe(2);
		expect(result.stopReason).toBe("stop");
	});

	it("does not replay a streamed response.failed refusal that carries a 502", async () => {
		const { calls, result } = await run(() => failed({ status: 502, message: RELAYED_FAILURES[2] }));
		expect(calls).toBe(1);
		expectTerminalPolicyRefusal(result);
	});

	it("still replays a streamed 502 response.failed with a bare `Request blocked.`", async () => {
		const { calls, result } = await run(() => failed({ status: 502, message: "Request blocked." }));
		expect(calls).toBe(2);
		expect(result.stopReason).toBe("stop");
	});
});

describe("auth gateway prompt-policy disposition", () => {
	const request = (stream: boolean) => ({ model: "gpt-astra", input: "hi", stream });

	it.each([
		["an upstream failure message", { stopReason: "error" as const, errorMessage: RELAYED_FAILURES[0] }],
		["an upstream failure carrying HTTP 502", { throw: `HTTP 502: ${RELAYED_FAILURES[2]}` }],
	])("answers %s with a non-retryable 400", async (_name, response) => {
		await using gw = await startMockGateway({ id: "gpt-astra" });
		gw.mock.push(response);
		const res = await gw.post("/v1/responses", request(false));
		expect(res.status).toBe(400);
		expect(res.headers.get("x-should-retry")).toBe("false");
		expect(await res.json()).toMatchObject({ error: { type: "invalid_request_error" } });
		expect(gw.mock.calls).toHaveLength(1);
	});

	it.each([
		["an ordinary upstream failure", "Codex error event: upstream connection reset"],
		["a bare `Request blocked.`", "Request blocked."],
	])("keeps %s a 502 without a retry verdict", async (_name, failure) => {
		await using gw = await startMockGateway({ id: "gpt-astra" });
		gw.mock.push({ throw: failure });
		const res = await gw.post("/v1/responses", request(false));
		expect(res.status).toBe(502);
		expect(res.headers.get("x-should-retry")).toBeNull();
	});

	it("leaves an already committed stream's response.failed unrewritten", async () => {
		await using gw = await startMockGateway({ id: "gpt-astra" });
		gw.mock.push({ stopReason: "error", errorMessage: RELAYED_FAILURES[1] });
		const res = await gw.post("/v1/responses", request(true));
		expect(res.status).toBe(200);
		expect(res.headers.get("x-should-retry")).toBeNull();
		const body = await res.text();
		expect(body).toContain("response.failed");
		expect(body).toContain(CYBER_FLAG);
	});
});
