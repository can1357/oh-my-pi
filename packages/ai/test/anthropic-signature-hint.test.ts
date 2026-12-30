import { describe, expect, it } from "bun:test";
import { isThinkingPrefixBindingError } from "@oh-my-pi/pi-ai/error";
import {
	isInvalidThinkingSignatureError,
	maybeAddReplayUnsignedThinkingHint,
} from "@oh-my-pi/pi-ai/providers/anthropic";
import type { ModelSpec } from "@oh-my-pi/pi-ai/types";
import { testModel } from "./helpers/uai2";

/**
 * Regression for #4297 — an unmarked custom `anthropic-messages` signing proxy
 * must return an actionable remediation instead of the raw Anthropic 400.
 */
const proxyModel = (overrides: Partial<ModelSpec<"anthropic-messages">> = {}) =>
	testModel("anthropic-messages", "cf-anthropic", "cf-anthropic/claude-opus-4-8", {
		baseUrl: "https://opencode.cloudflare.dev/anthropic",
		...overrides,
	});

const SIGNATURE_400 =
	'400 {"message":"messages.1.content.0: Invalid `signature` in `thinking` block","type":"invalid_request_error"}';
const PREFIX_BINDING_400 =
	'400 {"message":"messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. Remove the block, or set `thinking.block_binding.prefix_mismatch_behavior` to \\"drop_block\\".","type":"invalid_request_error"}';

describe("#4297 anthropic-messages replay-unsigned-thinking hint", () => {
	it.each([
		SIGNATURE_400,
		"Invalid `signature` in `thinking` block",
		"Invalid signature in thinking block",
		// #4192 / ZenMux wording without the trailing `block`.
		"messages.1.content.0: Invalid `signature` in `thinking`",
		"messages.1.content.0: Invalid signature in thinking",
		// Bedrock-backed proxies fail `signature: ""` in schema validation as a missing field.
		'400 {"type":"error","error":{"type":"ValidationException","message":"The model returned the following errors: messages.369.content.0.thinking.signature: Field required"}}',
		"content.2.thinking.signature is required",
	])("recognises %s as an invalid thinking signature", message => {
		expect(isInvalidThinkingSignatureError(message)).toBe(true);
	});

	it.each([
		"400 rate_limit_error",
		"Bad Request: missing 'model'",
		// Names a different required field on a thinking block, not its signature.
		"messages.1.content.0.thinking.thinking: Field required",
	])("does not fire on %s", message => {
		expect(isInvalidThinkingSignatureError(message)).toBe(false);
	});

	it("separates conversation binding failures from malformed signatures", () => {
		expect(isThinkingPrefixBindingError(PREFIX_BINDING_400)).toBe(true);
		expect(isThinkingPrefixBindingError(SIGNATURE_400)).toBe(false);
		expect(maybeAddReplayUnsignedThinkingHint(proxyModel(), PREFIX_BINDING_400)).toBe(PREFIX_BINDING_400);
	});

	it("prepends a provider-scoped remediation on unmarked custom signing proxies", () => {
		const surfaced = maybeAddReplayUnsignedThinkingHint(proxyModel(), SIGNATURE_400);
		expect(surfaced).toContain('Provider "cf-anthropic"');
		expect(surfaced).toContain("compat.replayUnsignedThinking: false");
		expect(surfaced).toContain("providers.cf-anthropic");
		expect(surfaced).toContain(SIGNATURE_400);
	});

	it.each([
		[
			"the user already set `compat.replayUnsignedThinking`",
			proxyModel({ compat: { replayUnsignedThinking: false } }),
		],
		[
			"official Anthropic (already demoting)",
			proxyModel({ provider: "anthropic", id: "claude-opus-4-8", baseUrl: "https://api.anthropic.com" }),
		],
	])("passes through when %s", (_, model) => {
		expect(maybeAddReplayUnsignedThinkingHint(model, SIGNATURE_400)).toBe(SIGNATURE_400);
	});
});
