import { expect, test } from "bun:test";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import {
	resolveCredentialProviderPolicy,
	resolveResponsesBearerBaseUrl,
} from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { setRuntimeProviderRule } from "@oh-my-pi/pi-catalog/compat/cascade";
import { supportsOutputTokenLimit } from "@oh-my-pi/pi-catalog/compat/output-limits";
import { requiresNativeTools, requiresToolFreeHistoryForToolOptOut } from "@oh-my-pi/pi-catalog/compat/tools";
import { getBundledModel, getBundledModels, type GeneratedProvider } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";

function fixture(provider: GeneratedProvider, predicate?: (candidate: Model) => boolean): Model {
	const models = getBundledModels(provider);
	const found = predicate ? models.find(predicate) : models[0];
	if (!found) throw new Error(`missing bundled fixture for ${provider}`);
	return found;
}

test("transports that cannot encode output limits are omitted", () => {
	expect(supportsOutputTokenLimit(fixture("openai-codex", m => m.api === "openai-codex-responses"))).toBe(false);
	expect(supportsOutputTokenLimit(fixture("cursor", m => m.api === "cursor-agent"))).toBe(false);
	expect(supportsOutputTokenLimit(fixture("gitlab-duo-agent"))).toBe(false);
	// Model-level omitMaxOutputTokens still vetoes through the same helper.
	expect(supportsOutputTokenLimit(fixture("ollama-cloud"))).toBe(false);
	// Providers riding encoding-capable apis are unaffected.
	expect(supportsOutputTokenLimit(fixture("gitlab-duo", m => m.api === "anthropic-messages"))).toBe(true);
	expect(supportsOutputTokenLimit(getBundledModel("anthropic", "claude-sonnet-4-6")!)).toBe(true);
});

test("direct-use credential restrictions ignore runtime provider overlays", () => {
	const model = getBundledModel("openai-chatgpt", "gpt-6.2-sol")!;
	setRuntimeProviderRule("openai-chatgpt", {
		"supports-websockets": true,
		"responses-stateless-only": false,
		"omit-max-output-tokens": false,
		"responses-omit-request-fields": ["temperature"],
	});
	try {
		expect(authPolicyFor(model.provider)?.responsesBearerBaseUrl).toBe("https://api.openai.com/v1");
		expect(resolveResponsesBearerBaseUrl({ ...model, providerType: "openai" })).toBe("https://api.openai.com/v1");
		expect(resolveCredentialProviderPolicy(model)).toMatchObject({
			supportsWebsockets: false,
			responsesStatelessOnly: true,
			omitMaxOutputTokens: true,
			responsesOmitRequestFields: ["prompt_cache_retention", "prompt_cache_options", "temperature"],
		});
		expect(supportsOutputTokenLimit({ ...model, omitMaxOutputTokens: false })).toBe(false);
	} finally {
		setRuntimeProviderRule("openai-chatgpt", undefined);
	}
});

test("ordinary credential providers retain runtime transport preferences", () => {
	const model = getBundledModel("openai", "gpt-5.4")!;
	setRuntimeProviderRule("openai", { "responses-stateless-only": true });
	try {
		expect(resolveCredentialProviderPolicy(model).responsesStatelessOnly).toBe(true);
	} finally {
		setRuntimeProviderRule("openai", undefined);
	}
});

test("requiresNativeTools marks only cursor-agent transports", () => {
	expect(requiresNativeTools(fixture("cursor", m => m.api === "cursor-agent"))).toBe(true);
	expect(requiresNativeTools(fixture("gitlab-duo", m => m.api === "anthropic-messages"))).toBe(false);
});

test("requiresToolFreeHistoryForToolOptOut marks only bedrock-converse-stream", () => {
	expect(requiresToolFreeHistoryForToolOptOut(fixture("amazon-bedrock", m => m.reasoning))).toBe(true);
	expect(requiresToolFreeHistoryForToolOptOut(getBundledModel("anthropic", "claude-sonnet-4-6")!)).toBe(false);
});
