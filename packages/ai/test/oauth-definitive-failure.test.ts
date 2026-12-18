import { expect, it } from "bun:test";
import { isDefinitiveOAuthFailure, OAuthError } from "@oh-my-pi/pi-ai/error";

// A false positive permanently disables a working credential instead of backing off.
it.each([
	['HTTP 400 invalid_grant {"error":"invalid_grant"}', true],
	["invalid_token", true],
	["OAuth refresh failed: refresh token revoked", true],
	["unauthorized_client", true],
	["HTTP 401 Unauthorized", true],
	["HTTP 403 Forbidden", false],
	["403 PERMISSION_DENIED: account verification required", false],
	["429 too many requests", false],
	["HTTP 503 Service Unavailable", false],
	["fetch failed: ECONNRESET", false],
	["OAuth token refresh timed out for provider: anthropic", false],
	["401 unauthorized — 429 too many requests", false],
	["502 bad gateway (was 401 upstream)", false],
] as const)("classifies OAuth refresh failure %j as definitive=%s", (message, expected) => {
	expect(isDefinitiveOAuthFailure(message)).toBe(expected);
});

it("uses a provider's typed verdict even through an error cause", () => {
	const details = { kind: "token-refresh", provider: "test", status: 400 } as const;
	const definitive = new OAuthError("opaque refresh rejection", { ...details, definitive: true });
	expect(isDefinitiveOAuthFailure(definitive)).toBe(true);
	expect(isDefinitiveOAuthFailure(new Error("wrapper", { cause: definitive }))).toBe(true);
	expect(isDefinitiveOAuthFailure(new OAuthError("opaque refresh rejection", details))).toBe(false);
});
