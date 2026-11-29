import { describe, expect, it } from "bun:test";
import { isProviderRetryableError } from "@oh-my-pi/pi-ai/error";

describe("isProviderRetryableError", () => {
	it.each([
		["Rate limit exceeded", true],
		["error 1302 from upstream", true],
		["JSON Parse error: Unterminated string", true],
		["Unexpected end of JSON input", true],
		["Anthropic stream envelope error: received content_block_start before message_start", true],
		["Anthropic stream envelope error: stream ended before message_start", true],
		["Anthropic stream envelope error: stream ended before message_delta", true],
		["Claude upstream stream ended before message_delta, reason=scanner_error", true],
		["Claude upstream stream ended before message_start, reason=scanner_error", true],
		["Anthropic stream envelope error: stream ended before terminal stop signal", false],
		["stream error: stream ID 391; INTERNAL_ERROR; received from peer", true],
		[
			"The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()",
			true,
		],
		["Anthropic stream timed out while waiting for the first event", true],
		["Invalid tool schema", false],
		["Bad request", false],
		[
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}}',
			false,
		],
		["usage_limit_reached", false],
		["You have hit your ChatGPT usage limit", false],
		// #4787: account spend caps must reach credential rotation, not retry backoff.
		[
			'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s monthly spend limit. Please try again later."}}',
			false,
		],
	] as const)("classifies %s as retryable: %s", (message, expected) => {
		expect(isProviderRetryableError(new Error(message))).toBe(expected);
	});

	it("does not retry Copilot 400 model rejections", () => {
		// Both codes are deterministic: GitHub gates models per integrator and
		// per account, so a replay of the same request fails identically.
		for (const code of ["model_not_supported", "model_not_available_for_integrator"]) {
			const body = {
				error: {
					message: "The requested model is not supported.",
					code,
					param: "model",
					type: "invalid_request_error",
				},
			};
			const err = Object.assign(new Error(`400 ${JSON.stringify(body)}`), { status: 400, code, error: body });
			expect(isProviderRetryableError(err)).toBe(false);
		}
	});

	it("retries Aliyun multimodal-gateway 400s (flaky, byte-identical replay succeeds)", () => {
		for (const text of [
			"The provided URL does not appear to be valid. Ensure it is correctly formatted.",
			"Download multimodal file timed out",
		]) {
			const message = `400 <400> InternalError.Algo.InvalidParameter: ${text}\n<400> InternalError.Algo.InvalidParameter: ${text} (type=invalid_request_error param=invalid_parameter_error)`;
			const err = Object.assign(new Error(message), { status: 400 });
			expect(isProviderRetryableError(err)).toBe(true);
		}
		// A genuine validation 400 stays terminal.
		const bad = Object.assign(new Error("400 invalid_request_error: unknown field 'temperaturee'"), { status: 400 });
		expect(isProviderRetryableError(bad)).toBe(false);
	});
});
