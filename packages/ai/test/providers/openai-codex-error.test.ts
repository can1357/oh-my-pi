import { describe, expect, it } from "bun:test";
import {
	createCodexProviderStreamError,
	isRetryableCodexFailureEvent,
} from "../../src/providers/openai-codex-responses";

const resets = (code: number, remote: string) =>
	`<StreamReset stream_id:1283, error_code:${code}, remote_reset:${remote}>`;

describe("isRetryableCodexFailureEvent", () => {
	it.each([
		// Code chain: nested error.code, error.type, then top-level code.
		[{ error: { code: "server_error" } }, true],
		[{ error: { type: "internal_error" } }, true],
		[{ code: "model_error" }, true],
		// Nested error.code wins over a retryable top-level code (matching the factory).
		[{ code: "server_error", error: { code: "bad_request" } }, false],
		// Retryable messages when the code is absent or unknown.
		[{ message: "Please retry your request shortly" }, true],
		[{ code: "bad_request", message: "we are overloaded" }, true],
		[{ response: { message: "service unavailable" } }, true],
		[{ code: "bad_request", message: "invalid input" }, false],
		[{}, false],
		// Falls back to response.error when rawEvent.error is not an object.
		[{ error: "boom", response: { error: { code: "server_error" } } }, true],
		// Mistyped fields are dropped, not fatal; the retryable message still counts.
		[{ code: 500, message: "internal error while processing" }, true],
		[{ error: { code: 123, message: "server error happened" } }, true],
		// api_error stays outside transport retry except for transient stream drops.
		...[
			"generic provider failure",
			"malformed chunk footer",
			resets(8, "True"),
			resets(2, "False"),
			"Codex: connection lost mid-reply (codex websocket: failed to get reader: received close frame: status = StatusPolicyViolation)",
		].map(message => [{ type: "error", error: { type: "api_error", message } }, false] as const),
		[
			{
				type: "error",
				error: {
					type: "api_error",
					message:
						"ChatGPT: connection lost mid-reply (codex websocket: failed to get reader: failed to read frame header: local error: tls: bad record MAC)",
				},
			},
			true,
		],
		[
			{
				type: "response.failed",
				response: {
					error: {
						code: "content_filter",
						message: "ChatGPT: connection lost mid-reply (unexpected EOF)",
					},
				},
			},
			false,
		],
		[
			{
				type: "error",
				error: {
					code: "authentication_error",
					message: "Please retry your request shortly",
				},
			},
			false,
		],
	] as const)("%p → %p", (event, expected) => {
		expect(isRetryableCodexFailureEvent(event)).toBe(expected);
	});
});

describe("createCodexProviderStreamError", () => {
	it.each([
		// Nested error.code wins over top-level code (aligned with isRetryable), then error.type.
		[{ code: "outer_code", error: { code: "inner_code" } }, "inner_code"],
		[{ error: { code: "inner_code" } }, "inner_code"],
		[{ error: { type: "inner_type" } }, "inner_type"],
		[{ message: "boom" }, undefined],
	] as const)("derives code from %p", (event, code) => {
		expect(createCodexProviderStreamError(event).code).toBe(code);
	});

	it.each([
		{
			label: "retryable error events format as error events",
			event: { type: "error", code: "server_error", message: "kaboom" },
			retryable: true,
			code: "server_error",
			parts: ["error event", "kaboom"],
		},
		{
			label: "a refused remote stream keeps its diagnostic and retries via the nested response failure",
			event: { type: "response.failed", response: { error: { type: "api_error", message: resets(7, "True") } } },
			retryable: true,
			code: "api_error",
			parts: [resets(7, "True")],
		},
		{
			label: "non-error failures format via the response-failure path",
			event: { type: "response.failed", response: { error: { message: "downstream blew up" } } },
			retryable: false,
			code: undefined,
			parts: ["response failed", "downstream blew up"],
		},
		{
			label: "falls back to response.error when rawEvent.error is not an object",
			event: { error: "boom", response: { error: { code: "server_error", message: "nested boom" } } },
			retryable: true,
			code: "server_error",
			parts: ["nested boom"],
		},
	])("$label", ({ event, retryable, code, parts }) => {
		const err = createCodexProviderStreamError(event);
		expect(err.retryable).toBe(retryable);
		expect(err.code).toBe(code);
		for (const part of parts) expect(err.message).toContain(part);
	});
});
