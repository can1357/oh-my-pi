import { afterEach, describe, expect, it } from "bun:test";
import { clearCopilotIntegrationCache } from "@oh-my-pi/pi-ai/providers/github-copilot-headers";
import { stream } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { captureFetch, copilotModel, jsonResponse, sse, unauthorized } from "./helpers/tai10-copilot";

afterEach(() => clearCopilotIntegrationCache());

const testContext: Context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] };
const testToken = "ghu_test_copilot_token";
const CLI = "copilot-developer-cli";
const chatModel = getBundledModel("github-copilot", "gpt-4o") as Model<"openai-completions">;
const responsesModel = getBundledModel("github-copilot", "gpt-5-mini") as Model<"openai-responses">;
const idOf = (headers: Headers) => headers.get("Copilot-Integration-Id");

function send(
	model: Model<"openai-completions"> | Model<"openai-responses">,
	fetch: FetchImpl,
	options: { apiKey?: string; headers?: Record<string, string>; serviceTier?: "priority" } = {},
) {
	return stream(model, testContext, { apiKey: testToken, fetch, ...options }).result();
}

const notSupported = () =>
	jsonResponse(400, {
		error: { message: "The requested model is not supported.", code: "model_not_supported", param: "model" },
	});

describe("GitHub Copilot OpenAI transport base URL", () => {
	const enterprise = JSON.stringify({ token: testToken, enterpriseUrl: "ghe.example.com" });
	const business = JSON.stringify({ token: testToken, apiEndpoint: "https://api.business.githubcopilot.com" });

	it.each([
		[chatModel, testToken, "https://api.githubcopilot.com/chat/completions", "copilot-chat"],
		[chatModel, enterprise, "https://copilot-api.ghe.example.com/chat/completions", CLI],
		[chatModel, business, "https://api.business.githubcopilot.com/chat/completions", "copilot-chat"],
		[responsesModel, testToken, "https://api.githubcopilot.com/responses", "copilot-chat"],
		[responsesModel, enterprise, "https://copilot-api.ghe.example.com/responses", CLI],
		[responsesModel, business, "https://api.business.githubcopilot.com/responses", "copilot-chat"],
	] as const)("%#: routes %p credentials to %p as %p with initiatorOverride", async (model, apiKey, url, id) => {
		const { fetch, requests } = captureFetch();
		const result = await stream(model, testContext, { apiKey, fetch, initiatorOverride: "agent" }).result();
		expect(result.stopReason).toBe("error");
		const [first] = requests;
		expect(first.url).toBe(url);
		expect(first.headers.get("Authorization")).toBe(`Bearer ${testToken}`);
		expect(idOf(first.headers)).toBe(id);
		expect(first.headers.get("X-Initiator")).toBe("agent");
	});

	it("sends an explicit caller integration id on chat completions", async () => {
		const { fetch, requests } = captureFetch();
		await send(chatModel, fetch, { headers: { "Copilot-Integration-Id": "vscode-chat" } });
		expect(requests.length).toBeGreaterThan(0);
		expect(requests.every(request => idOf(request.headers) === "vscode-chat")).toBe(true);
	});

	it.each([
		[
			"a denied chat request",
			() => jsonResponse(403, { error: { message: "denied" } }),
			403,
			"GitHub Copilot access denied (HTTP 403)",
		],
		["a terminal model_not_supported", notSupported, 400, "The requested model is not supported."],
		// The retry's own 401 surfaces, proving the CLI retry fired.
		[
			"a model_not_supported the CLI retry clears",
			(call: number) => (call === 1 ? notSupported() : unauthorized()),
			401,
			"(HTTP 401)",
		],
	] as const)("retries %s once as the Copilot CLI", async (_name, respond, status, message) => {
		const { fetch, requests } = captureFetch((_request, call) => respond(call));
		const result = await send(chatModel, fetch);
		expect(requests.map(request => idOf(request.headers))).toEqual(["copilot-chat", CLI]);
		expect(result.stopReason).toBe("error");
		expect(result.errorStatus).toBe(status);
		expect(result.errorMessage).toContain(message);
	});

	it("surfaces responses API integrator entitlement details without retrying", async () => {
		const { fetch, requests } = captureFetch(() =>
			jsonResponse(400, {
				error: {
					message:
						'The requested model is not available for integrator "opencode". Available models: [gpt-4.1 claude-opus-4.7 gpt-5.5]',
					code: "model_not_available_for_integrator",
					param: "model",
					type: "invalid_request_error",
				},
			}),
		);
		const result = await send(getBundledModel("github-copilot", "gpt-5.6-sol") as Model<"openai-responses">, fetch);
		expect(requests).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain('not available for integrator "opencode"');
		expect(result.errorMessage).toContain("Available models: [gpt-4.1 claude-opus-4.7 gpt-5.5]");
	});

	it("omits OpenAI priority service tier while native OpenAI keeps it", async () => {
		const { fetch, requests } = captureFetch();
		await send(getBundledModel("github-copilot", "gpt-5.4") as Model<"openai-responses">, fetch, {
			serviceTier: "priority",
		});
		await send(getBundledModel("openai", "gpt-5-mini") as Model<"openai-responses">, fetch, {
			serviceTier: "priority",
		});
		expect(requests.map(request => request.body?.service_tier)).toEqual([undefined, "priority"]);
	});

	it("starts a second stream at the learned CLI shape without a chat denial", async () => {
		const chunk = (delta: unknown, finish_reason: string | null) => ({
			id: "chatcmpl-working-shape",
			object: "chat.completion.chunk",
			created: 0,
			model: "gpt-4o",
			choices: [{ index: 0, delta, finish_reason }],
		});
		const { fetch, requests } = captureFetch(request =>
			idOf(request.headers) === "copilot-chat"
				? jsonResponse(403, { error: { message: "denied" } })
				: sse([chunk({ role: "assistant", content: "ok" }, null), chunk({}, "stop")], true),
		);
		const options = { apiKey: "ghu_test_working_shape_transport" };
		expect((await send(chatModel, fetch, options)).stopReason).toBe("stop");
		expect((await send(chatModel, fetch, options)).stopReason).toBe("stop");
		expect(requests.map(request => idOf(request.headers))).toEqual(["copilot-chat", CLI, CLI]);
	});
});

describe("GitHub Copilot Responses caller abort", () => {
	// A hung SSE body that ignores the fetch signal must still settle on caller
	// abort instead of waiting for the idle watchdog (default 100s); 3s absorbs jitter.
	it("settles within bounded time when the caller aborts a hung Copilot response that ignores fetch abort", async () => {
		const fetchInvoked = Promise.withResolvers<void>();
		const { fetch } = captureFetch(request => {
			if (!request.url.endsWith("/responses")) throw new Error(`Unexpected fetch to ${request.url}`);
			fetchInvoked.resolve();
			return new Response(new ReadableStream<Uint8Array>({ start() {} }), {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});
		});
		const model = copilotModel({
			api: "openai-responses",
			id: "gpt-5-mini",
			baseUrl: "https://api.githubcopilot.example/test",
			reasoning: true,
		});
		const controller = new AbortController();
		const providerStream = stream(model, testContext, {
			apiKey: JSON.stringify({ token: "ghu_test_token" }),
			signal: controller.signal,
			fetch,
		});

		await fetchInvoked.promise;
		await Bun.sleep(50);
		controller.abort();

		const result = await Promise.race([
			providerStream.result(),
			Bun.sleep(3_000).then(() => {
				throw new Error("providerStream.result() did not settle within 3s after abort");
			}),
		]);
		expect(result.stopReason).toBe("aborted");
	}, 10_000);
});
