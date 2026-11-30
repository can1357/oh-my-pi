import { describe, expect, it } from "bun:test";
import { classifyGatewayError } from "@oh-my-pi/pi-ai/error";

const withStatus = (status: number) => Object.assign(new Error("boom"), { status });
const aborted = Object.assign(new Error("client gave up"), { name: "AbortError" });

describe("auth-gateway classifyGatewayError", () => {
	it.each([
		["an explicit numeric status property", withStatus(503), 503, "upstream_error"],
		["401 via status property", withStatus(401), 401, "authentication_error"],
		["403 via status property", withStatus(403), 403, "authentication_error"],
		["429 via status property", withStatus(429), 429, "rate_limit_error"],
		// The original bug: Google's missing functionResponse.name 400 was classified as rate-limited.
		[
			"a GenerateContentRequest 400 as invalid, not rate-limited",
			new Error(
				"Google API error (400): * GenerateContentRequest.contents[2].parts[0].function_response.name: Name cannot be empty.",
			),
			400,
			"invalid_request_error",
		],
		[
			"an embedded `API error (429)`",
			new Error("OpenAI API error (429): too many requests"),
			429,
			"rate_limit_error",
		],
		["an embedded `HTTP 503`", new Error("HTTP 503: upstream gone away"), 503, "upstream_error"],
		["an embedded `status: 401`", new Error("status: 401 unauthorized"), 401, "authentication_error"],
		["an embedded `status_code=400`", new Error("status_code=400 — bad json"), 400, "invalid_request_error"],
		["an embedded 529", new Error("Anthropic API error (529): overloaded"), 529, "upstream_error"],
		// "took 200ms" must not be read as a 2xx status.
		[
			"incidental three-digit numbers as unclassified",
			new Error("upstream took 200ms then timed out"),
			502,
			"upstream_error",
		],
		["rate-limit wording without a status", new Error("too many requests — back off"), 429, "rate_limit_error"],
		[
			"rate-limit wording over auth wording",
			new Error("Rate limit exceeded - unauthorized due to throttling"),
			429,
			"rate_limit_error",
		],
		// Codex's usage_limit_reached message has no status or rate-limit wording;
		// a 502 kept retry loops spinning instead of switching credentials.
		[
			"Codex's ChatGPT usage-limit message as 429",
			new Error("You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min."),
			429,
			"rate_limit_error",
		],
		[
			"generic usage_limit_reached code text as 429",
			new Error('{"code":"usage_limit_reached","message":"…"}'),
			429,
			"rate_limit_error",
		],
		["AbortError instances as 499", aborted, 499, "request_aborted"],
		["word-boundaried `aborted` wording as 499", new Error("request aborted by caller"), 499, "request_aborted"],
		["anything else as 502", new Error("something inscrutable happened"), 502, "upstream_error"],
	])("classifies %s", (_name, error, status, type) => {
		expect(classifyGatewayError(error)).toMatchObject({ status, type });
	});

	it("does not match 'rate' inside camelCase or compound words", () => {
		for (const msg of [
			"GenerateContentRequest validation failed",
			"iterate over the candidate list",
			"deprecated field on response",
			"AccelerateProvider not registered",
		]) {
			expect({ msg, status: classifyGatewayError(new Error(msg)).status }).not.toEqual({ msg, status: 429 });
		}
	});
});
