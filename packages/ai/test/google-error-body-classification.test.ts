import { expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { modelFixture, userContext } from "./helpers/uai9";

const model = modelFixture({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: "",
	reasoning: true,
	maxTokens: 32_000,
});

async function failedTurn(status: number, error: object) {
	return streamGoogle(model, userContext("hi"), {
		apiKey: "k",
		fetch: async () => Response.json({ error: { code: status, ...error } }, { status }),
	}).result();
}

// A spending cap is terminal; a per-minute throttle must stay retryable (#13090).
it.each([
	["QUOTA_EXHAUSTED", "Your project has exceeded its monthly spending cap.", true],
	["RATE_LIMIT_EXCEEDED", "Quota exceeded for aiplatform.googleapis.com/generate_content_requests_per_minute.", false],
] as const)("preserves Google 429 details for %s", async (reason, message, quota) => {
	const details: object[] = [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason }];
	if (!quota) details.push({ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "27s" });
	const response = await failedTurn(429, { message, status: "RESOURCE_EXHAUSTED", details });
	const error = new AIError.ProviderHttpError(response.errorMessage ?? "", response.errorStatus ?? 429);
	expect(AIError.isUsageLimit(error)).toBe(quota);
	expect(AIError.isProviderRetryableError(error)).toBe(!quota);
});

it("leaves a Google 400 as the plain validation message", async () => {
	const message = "* GenerateContentRequest.contents[2].parts[0].function_response.name: Name cannot be empty.";
	const result = await failedTurn(400, {
		message,
		status: "INVALID_ARGUMENT",
		details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [] }],
	});
	expect(result.errorMessage).toBe(`Google API error (400): ${message}`);
});
