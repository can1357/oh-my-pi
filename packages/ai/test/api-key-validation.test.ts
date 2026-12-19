import { describe, expect, it } from "bun:test";
import { ApiKeyRequiredError } from "../src/error/auth";
import { ProviderHttpError } from "../src/error/classes";
import { classify, Flag, is } from "../src/error/flags";
import {
	validateAnthropicCompatibleApiKey,
	validateApiKeyAgainstModelsEndpoint,
	validateOpenAICompatibleApiKey,
	validateSystemOneApiKey,
} from "../src/registry/api-key-validation";
import { getProviderDefinition } from "../src/registry/registry";
import type { FetchImpl } from "../src/types";

const loginQianfan = getProviderDefinition("qianfan")?.login;
if (!loginQianfan) throw new Error("Qianfan login is not registered");

type Validator = (fetch: FetchImpl) => Promise<void>;

const common = { provider: "test-provider", apiKey: "test-key" };
const compatible = { ...common, baseUrl: "https://example.test/v1", model: "test-model" };
const validateOpenAI: Validator = fetch => validateOpenAICompatibleApiKey({ ...compatible, fetch });
const validators: ReadonlyArray<readonly [string, Validator]> = [
	["OpenAI-compatible chat completions", validateOpenAI],
	["Anthropic-compatible messages", fetch => validateAnthropicCompatibleApiKey({ ...compatible, fetch })],
	[
		"models endpoint",
		fetch => validateApiKeyAgainstModelsEndpoint({ ...common, modelsUrl: "https://example.test/v1/models", fetch }),
	],
	[
		"System One decisions",
		fetch =>
			validateSystemOneApiKey({
				...common,
				url: "https://example.test/v1/systemone",
				model: "subq-snap-latest",
				fetch,
			}),
	],
];

async function captureError(run: () => Promise<void>): Promise<Error> {
	try {
		await run();
	} catch (error) {
		if (error instanceof Error) return error;
		throw new Error("validator rejected with a non-Error value");
	}
	throw new Error("validator unexpectedly succeeded");
}

describe("API key validation HTTP errors", () => {
	it.each(validators)("preserves HTTP metadata for %s", async (_name, validate) => {
		const fetchMock: FetchImpl = async () =>
			new Response('{"error":"rate limited"}', {
				status: 429,
				headers: { "Retry-After": "17" },
			});

		const error = await captureError(() => validate(fetchMock));

		expect(error).toBeInstanceOf(ProviderHttpError);
		expect(error).not.toBeInstanceOf(ApiKeyRequiredError);
		const httpError = error as ProviderHttpError;
		expect(httpError.status).toBe(429);
		expect(httpError.headers?.get("Retry-After")).toBe("17");
		expect(httpError.message).toContain('test-provider API key validation failed (429): {"error":"rate limited"}');
	});

	it.each([
		{ status: 401, authFailed: true, transient: false },
		{ status: 403, authFailed: true, transient: false },
		{ status: 402, authFailed: false, transient: false },
		{ status: 429, authFailed: false, transient: true },
		{ status: 503, authFailed: false, transient: true },
	])("classifies HTTP $status without reporting a missing key", async expectation => {
		const fetchMock: FetchImpl = async () => new Response("validation failure", { status: expectation.status });
		const error = await captureError(() => validateOpenAI(fetchMock));

		expect(error).toBeInstanceOf(ProviderHttpError);
		expect((error as ProviderHttpError).status).toBe(expectation.status);
		expect(error).not.toBeInstanceOf(ApiKeyRequiredError);
		const flags = classify(error);
		expect(is(flags, Flag.AuthFailed)).toBe(expectation.authFailed);
		expect(is(flags, Flag.Transient)).toBe(expectation.transient);
	});

	it("propagates network failures without relabeling them as credential failures", async () => {
		const networkError = new TypeError("fetch failed");
		const fetchMock: FetchImpl = async () => {
			throw networkError;
		};

		const error = await captureError(() => validateOpenAI(fetchMock));

		expect(error).toBe(networkError);
		expect(error).not.toBeInstanceOf(ProviderHttpError);
		expect(error).not.toBeInstanceOf(ApiKeyRequiredError);
	});
});

describe("System One key validation", () => {
	it("posts one noul question with the key as a bearer token", async () => {
		let sentUrl: string | undefined;
		let sentInit: RequestInit | undefined;
		const fetchMock: FetchImpl = async (input, init) => {
			sentUrl = String(input);
			sentInit = init;
			return Response.json({ answers: { valid: { type: "noul", noul: 0.99 } } });
		};

		await validateSystemOneApiKey({
			provider: "SubQ",
			apiKey: "subq_sk_test",
			url: "https://api.subq.ai/v1/systemone",
			model: "subq-snap-latest",
			fetch: fetchMock,
		});

		expect(sentUrl).toBe("https://api.subq.ai/v1/systemone");
		expect(new Headers(sentInit?.headers).get("authorization")).toBe("Bearer subq_sk_test");
		expect(JSON.parse(String(sentInit?.body))).toEqual({
			model: "subq-snap-latest",
			state: "API key validation.",
			questions: {
				valid: { type: "noul", instructions: "Is this a connectivity test?" },
			},
		});
	});

	it("preserves SubQ's detail.error_type as the error code", async () => {
		const fetchMock: FetchImpl = async () =>
			Response.json(
				{ detail: { error_type: "authentication_error", message: "Missing API key." } },
				{ status: 401 },
			);

		const error = await captureError(() =>
			validateSystemOneApiKey({
				provider: "SubQ",
				apiKey: "bad",
				url: "https://api.subq.ai/v1/systemone",
				model: "subq-snap-latest",
				fetch: fetchMock,
			}),
		);

		expect(error).toBeInstanceOf(ProviderHttpError);
		expect(error).toMatchObject({ status: 401, code: "authentication_error" });
		expect(error.message).toContain("SubQ API key validation failed (401)");
	});
});

describe("model-denied 401 triage", () => {
	const denied = "The model does not exist or you do not have access to it.";
	const rejection =
		(code: string, message: string): FetchImpl =>
		async () =>
			Response.json({ error: { code, message, type: "invalid_request_error" } }, { status: 401 });
	const modelDenied = rejection("invalid_model", denied);

	function qianfanValidator(fetch: FetchImpl, tolerateModelDenied?: boolean) {
		return validateOpenAICompatibleApiKey({
			provider: "qianfan",
			apiKey: "bce-v3/ALTAK-test",
			baseUrl: "https://qianfan.baidubce.com/v2",
			model: "deepseek-v3.2",
			fetch,
			tolerateModelDenied,
		});
	}

	it("tolerates model denial for a valid scoped key, including on Qianfan login", async () => {
		await expect(qianfanValidator(modelDenied, true)).resolves.toBeUndefined();
		const key = "bce-v3/ALTAK-valid-model-scoped-key";
		await expect(loginQianfan({ onPrompt: async () => key, fetch: modelDenied })).resolves.toBe(key);
	});

	it("rejects a personal Token Plan key on the general Qianfan login", async () => {
		const code = "token_plan_person_api_key_not_allowed";
		await expect(
			loginQianfan({
				onPrompt: async () => "personal-key",
				fetch: rejection(code, "Token Plan Person API key is not allowed for non-Token Plan Person requests"),
			}),
		).rejects.toMatchObject({ status: 401, code });
	});

	it.each([
		["invalid_model", denied, false],
		["invalid_iam_token", "invalid IAM token", true],
	] as const)(
		"surfaces %s when model denial is not tolerated or the key is invalid",
		async (code, message, tolerate) => {
			const error = await captureError(() => qianfanValidator(rejection(code, message), tolerate));
			expect(error).toBeInstanceOf(ProviderHttpError);
			expect(error).toMatchObject({ status: 401, code });
			expect(error.message).toContain("qianfan API key validation failed (401)");
			expect(error.message).toContain(message);
		},
	);
});

describe("models-endpoint required model roster", () => {
	const requiredModel = "deepseek-v4.1-flash-value";
	const rosterFetch =
		(body: string): FetchImpl =>
		async () =>
			new Response(body, { status: 200, headers: { "content-type": "application/json" } });
	const validateRoster = (fetch: FetchImpl, model?: string) =>
		validateApiKeyAgainstModelsEndpoint({
			provider: "CoralBricks",
			apiKey: "cb-test",
			modelsUrl: "https://example.test/v1/models",
			model,
			fetch,
		});

	it("accepts a key whose roster lists the required model, with the bearer sent", async () => {
		const seen: string[] = [];
		const fetchMock: FetchImpl = async (_input, init) => {
			seen.push(new Headers(init?.headers).get("authorization") ?? "");
			return Response.json({ data: [{ id: "deepseek-v4.1-flash-fast" }, { id: requiredModel }] });
		};
		await validateRoster(fetchMock, requiredModel);
		expect(seen).toEqual(["Bearer cb-test"]);
	});

	it("rejects a valid key for another plan whose roster lacks the required model", async () => {
		const error = await captureError(() =>
			validateRoster(rosterFetch('{"data":[{"id":"deepseek-v4.1-flash-fast"}]}'), requiredModel),
		);
		expect(error).toBeInstanceOf(ProviderHttpError);
		expect((error as ProviderHttpError).status).toBe(403);
		expect(error.message).toContain(`does not list required model "${requiredModel}"`);
		expect(error.message).toContain("not entitled to this login");
	});

	it.each([
		["unparseable body", "not json"],
		["non-array data", '{"data":{"id":"deepseek-v4.1-flash-value"}}'],
		["rows without id", '{"data":[{"name":"x"}]}'],
	])("fails closed on a %s that cannot prove entitlement", async (_label, body) => {
		const error = await captureError(() => validateRoster(rosterFetch(body), requiredModel));
		expect(error).toBeInstanceOf(ProviderHttpError);
		expect((error as ProviderHttpError).status).toBe(403);
	});

	it("leaves the HTTP error path untouched when the endpoint itself refuses the key", async () => {
		const fetchMock: FetchImpl = async () => new Response("bad key", { status: 401 });
		const error = await captureError(() => validateRoster(fetchMock, requiredModel));
		expect((error as ProviderHttpError).status).toBe(401);
		expect(error.message).not.toContain("not entitled");
	});

	it("does not gate rosters when no model is required", async () => {
		await validateRoster(rosterFetch('{"data":[{"id":"anything"}]}'));
		await validateRoster(rosterFetch("not json"));
	});

	it("propagates body-read failures instead of reporting entitlement", async () => {
		const failure = new Error("connection reset during body read");
		const fetchMock: FetchImpl = async () =>
			({
				ok: true,
				status: 200,
				headers: new Headers(),
				text: async () => {
					throw failure;
				},
			}) as unknown as Response;
		const error = await captureError(() => validateRoster(fetchMock, requiredModel));
		expect(error).toBe(failure);
	});
});
