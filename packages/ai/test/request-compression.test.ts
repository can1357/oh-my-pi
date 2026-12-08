import { afterEach, describe, expect, it } from "bun:test";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import {
	resetRequestCompressionForTesting,
	wrapFetchForRequestCompression,
} from "@oh-my-pi/pi-ai/utils/request-compression";
import type { Api } from "@oh-my-pi/pi-catalog/types";
import { testModel } from "./helpers/uai7";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages?beta=true";
const COPILOT_URL = "https://api.individual.githubcopilot.com/chat/completions";
const LARGE_BODY = JSON.stringify({ messages: [{ role: "user", content: "hello world ".repeat(500) }] });

function model(provider: string, api: Api, baseUrl: string): Model {
	return testModel({
		id: "test-model",
		name: "Test Model",
		api,
		provider,
		baseUrl,
		contextWindow: 128000,
	});
}

const anthropic = model("anthropic", "anthropic-messages", "https://api.anthropic.com");
const copilot = model("github-copilot", "openai-completions", "https://api.individual.githubcopilot.com");

interface Captured {
	body: RequestInit["body"];
	headers: Record<string, string | undefined>;
}

function captureFetch(responses: Response[]): { calls: Captured[]; fetch: FetchImpl } {
	const calls: Captured[] = [];
	const fetch: FetchImpl = async (_input, init) => {
		calls.push({ body: init?.body, headers: init?.headers as Record<string, string | undefined> });
		return responses.shift() ?? new Response("{}", { status: 200 });
	};
	return { calls, fetch };
}

const post = (headers: Record<string, string> = { "Content-Type": "application/json" }) => ({
	method: "POST",
	headers,
	body: LARGE_BODY,
});

const decode = (body: RequestInit["body"], decoder: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array) =>
	new TextDecoder().decode(decoder(body as Uint8Array<ArrayBuffer>));

const invalidAnthropicRequest = (message: string, details?: { error_code: string }) =>
	Response.json({ type: "error", error: { type: "invalid_request_error", message, details } }, { status: 400 });
const anthropicRejection = () =>
	invalidAnthropicRequest("Request body is not valid gzip.", { error_code: "request_body_encoding_invalid" });
const copilotRejection = () =>
	Response.json({ error: { message: "Failed to read request body.", code: "invalid_request_body" } }, { status: 400 });
const proxyPage = (status: number) =>
	new Response("<html><body>Compressed uploads are blocked.</body></html>", {
		status,
		headers: { "Content-Type": "text/html" },
	});

afterEach(() => resetRequestCompressionForTesting());

describe("wrapFetchForRequestCompression", () => {
	it("gzips large bodies to the official Anthropic API without disturbing other headers", async () => {
		const { calls, fetch } = captureFetch([]);
		await wrapFetchForRequestCompression(fetch, anthropic)(ANTHROPIC_URL, post());

		expect(calls[0].headers).toEqual({ "Content-Type": "application/json", "Content-Encoding": "gzip" });
		expect(decode(calls[0].body, Bun.gunzipSync)).toBe(LARGE_BODY);
	});

	it("zstd-compresses large bodies to the first-party Copilot API", async () => {
		const { calls, fetch } = captureFetch([]);
		await wrapFetchForRequestCompression(fetch, copilot)(COPILOT_URL, post());

		expect(calls[0].headers["Content-Encoding"]).toBe("zstd");
		expect(decode(calls[0].body, Bun.zstdDecompressSync)).toBe(LARGE_BODY);
	});

	it("leaves proxies, unverified Copilot hosts, providers without rules, and tiny bodies uncompressed", async () => {
		const { calls, fetch } = captureFetch([]);
		await wrapFetchForRequestCompression(fetch, anthropic)("https://gateway.example/anthropic/v1/messages", post());
		await wrapFetchForRequestCompression(fetch, copilot)("https://copilot-api.acme.ghe.com/chat/completions", post());
		const relay = model("deepseek", "openai-completions", "https://api.deepseek.com");
		await wrapFetchForRequestCompression(fetch, relay)("https://api.deepseek.com/chat/completions", post());
		await wrapFetchForRequestCompression(fetch, anthropic)(ANTHROPIC_URL, { method: "POST", body: '{"model":"x"}' });

		expect(calls.map(call => call.body)).toEqual([LARGE_BODY, LARGE_BODY, LARGE_BODY, '{"model":"x"}']);
		expect(calls[0].headers).toEqual({ "Content-Type": "application/json" });
	});

	it("resends uncompressed after an encoding rejection and stops compressing for that host only", async () => {
		const { calls, fetch } = captureFetch([anthropicRejection()]);
		const toAnthropic = wrapFetchForRequestCompression(fetch, anthropic);

		const response = await toAnthropic(ANTHROPIC_URL, post());
		await toAnthropic(ANTHROPIC_URL, post());
		await wrapFetchForRequestCompression(fetch, copilot)(COPILOT_URL, post());

		expect(response.status).toBe(200);
		expect(calls.map(call => call.headers["Content-Encoding"])).toEqual(["gzip", undefined, undefined, "zstd"]);
		expect(calls[1].body).toBe(LARGE_BODY);
	});

	type RetryCase = [string, Model, string, () => Response[], number[], Array<string | undefined>];
	it.each<RetryCase>([
		["proxy HTML 403", anthropic, ANTHROPIC_URL, () => [proxyPage(403)], [200, 200], ["gzip", undefined, undefined]],
		["proxy HTML 415", anthropic, ANTHROPIC_URL, () => [proxyPage(415)], [200, 200], ["gzip", undefined, undefined]],
		[
			"proxy strips Content-Encoding",
			anthropic,
			ANTHROPIC_URL,
			() => [invalidAnthropicRequest("The request body is not valid JSON: expected value at line 1 column 1")],
			[200, 200],
			["gzip", undefined, undefined],
		],
		[
			"proxy also denies the raw request",
			anthropic,
			ANTHROPIC_URL,
			() => [proxyPage(403), proxyPage(403), proxyPage(403)],
			[403, 403],
			["gzip", undefined, "gzip"],
		],
		[
			"raw request reaches a provider JSON error",
			anthropic,
			ANTHROPIC_URL,
			() => [
				proxyPage(403),
				Response.json({ error: { message: "Model not accessible." } }, { status: 403 }),
				proxyPage(403),
			],
			[403, 200],
			["gzip", undefined, "gzip", undefined],
		],
		[
			"Copilot rejects zstd but accepts fallback",
			copilot,
			COPILOT_URL,
			() => [copilotRejection()],
			[200, 200],
			["zstd", undefined, "gzip"],
		],
		[
			"Copilot rejects zstd and the raw request",
			copilot,
			COPILOT_URL,
			() => [copilotRejection(), copilotRejection()],
			[400, 200],
			["zstd", undefined, "zstd"],
		],
	])("selects next encodings when %s", async (_name, model, url, responses, statuses, encodings) => {
		const { calls, fetch } = captureFetch(responses());
		const send = wrapFetchForRequestCompression(fetch, model);
		expect([(await send(url, post())).status, (await send(url, post())).status]).toEqual(statuses);
		expect(calls.map(call => call.headers["Content-Encoding"])).toEqual(encodings);
		for (const [index, encoding] of encodings.entries()) {
			const body = calls[index]?.body;
			const plain =
				encoding === "gzip"
					? decode(body, Bun.gunzipSync)
					: encoding === "zstd"
						? decode(body, Bun.zstdDecompressSync)
						: body;
			expect(plain).toBe(LARGE_BODY);
		}
	});

	it("surfaces unrelated 400s once, with the error body still readable", async () => {
		const error = '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long"}}';
		const { calls, fetch } = captureFetch([new Response(error, { status: 400 })]);

		const response = await wrapFetchForRequestCompression(fetch, anthropic)(ANTHROPIC_URL, post());

		expect(calls).toHaveLength(1);
		expect(await response.text()).toBe(error);
	});

	it("surfaces a host's own JSON 403 once, even where every 400/415 is re-checked", async () => {
		const codex = model("openai-codex", "openai-codex-responses", "https://chatgpt.com/backend-api");
		const error = '{"error":{"message":"Your workspace does not have access to this model."}}';
		const { calls, fetch } = captureFetch([new Response(error, { status: 403 })]);

		const response = await wrapFetchForRequestCompression(fetch, codex)(
			"https://chatgpt.com/backend-api/codex/responses",
			post(),
		);

		expect(calls.map(call => call.headers["Content-Encoding"])).toEqual(["zstd"]);
		expect(await response.text()).toBe(error);
	});
});
