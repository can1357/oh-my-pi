import * as tls from "node:tls";
import { isOfficialAnthropicApiUrl } from "@oh-my-pi/pi-catalog/compat/anthropic";
import {
	foundryClientCertificateFromEnv,
	IncompleteClientCertificateError,
	isFoundryEnabled,
} from "@oh-my-pi/pi-catalog/compat/vendor-base-url";
import { $env, PemPathError, pemValueCacheKey, readPemValue } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type { Api, Model } from "../types";
import type { AnthropicFetchOptions } from "./anthropic-client";
import { normalizeAnthropicBaseUrl, resolveDirectAnthropicBaseUrl } from "./anthropic-state";
import { resolveGitHubCopilotBaseUrl } from "./github-copilot-headers";
import { isAnthropicMessagesModel } from "./transform-messages";

const CLAUDE_CODE_TLS_CIPHERS = tls.DEFAULT_CIPHERS;

type FoundryTlsOptions = {
	ca?: string | string[];
	cert?: string;
	key?: string;
};

const foundryTlsOptionsCache = new Map<string, FoundryTlsOptions | undefined>();

/** Runs a TLS material reader, rethrowing its configuration errors as chat's error classes with the same message. */
function readChatTlsMaterial<T>(read: () => T): T {
	try {
		return read();
	} catch (error) {
		if (error instanceof PemPathError) throw new AIError.ValidationError(error.message);
		if (error instanceof IncompleteClientCertificateError) throw new AIError.ConfigurationError(error.message);
		throw error;
	}
}

export function resolveAnthropicBaseUrl(model: Model<"anthropic-messages">, apiKey?: string): string | undefined {
	if (model.provider === "github-copilot") {
		return normalizeAnthropicBaseUrl(resolveGitHubCopilotBaseUrl(model.baseUrl, apiKey) ?? model.baseUrl);
	}
	if (model.compat.firstPartyProvider) return resolveDirectAnthropicBaseUrl(model);
	return normalizeAnthropicBaseUrl(model.baseUrl);
}

function resolveFoundryTlsOptions(model: Model<"anthropic-messages">): FoundryTlsOptions | undefined {
	if (!model.compat.firstPartyProvider) return undefined;
	if (!isFoundryEnabled()) return undefined;

	const certificate = readChatTlsMaterial(foundryClientCertificateFromEnv);
	const cacheKey = JSON.stringify([pemValueCacheKey($env.NODE_EXTRA_CA_CERTS), certificate?.cert, certificate?.key]);
	if (foundryTlsOptionsCache.has(cacheKey)) return foundryTlsOptionsCache.get(cacheKey);

	const ca = readChatTlsMaterial(() => readPemValue($env.NODE_EXTRA_CA_CERTS, "NODE_EXTRA_CA_CERTS"));
	const options: FoundryTlsOptions = {};
	if (ca) options.ca = [...tls.getCACertificates("default"), ca];
	if (certificate) {
		options.cert = certificate.cert;
		options.key = certificate.key;
	}
	const resolved = Object.keys(options).length > 0 ? options : undefined;
	foundryTlsOptionsCache.set(cacheKey, resolved);
	return resolved;
}

export function buildClaudeCodeTlsFetchOptions(
	model: Model<"anthropic-messages">,
	baseUrl: string | undefined,
): AnthropicFetchOptions | undefined {
	if (!model.compat.firstPartyProvider) return undefined;
	if (!baseUrl) return undefined;

	let serverName: string;
	try {
		serverName = new URL(baseUrl).hostname;
	} catch {
		return undefined;
	}

	if (!serverName) return undefined;

	const foundryTlsOptions = resolveFoundryTlsOptions(model);

	return {
		tls: {
			rejectUnauthorized: true,
			serverName,
			...(CLAUDE_CODE_TLS_CIPHERS ? { ciphers: CLAUDE_CODE_TLS_CIPHERS } : {}),
			...foundryTlsOptions,
		},
	};
}

/**
 * Warm-up target for a first-party `anthropic` model: the effective official
 * API URL plus the TLS options real requests use (sockets pool per TLS
 * configuration, so a warm-up made with other options is never reused).
 * `undefined` when requests resolve elsewhere — `ANTHROPIC_BASE_URL` or
 * Foundry gateways never receive unsolicited probes.
 */
export function resolveAnthropicPrewarmTarget(model: Model<Api>): { url: string; init: RequestInit } | undefined {
	if (!isAnthropicMessagesModel(model)) return undefined;
	const baseUrl = resolveAnthropicBaseUrl(model) ?? "https://api.anthropic.com";
	if (!isOfficialAnthropicApiUrl(baseUrl)) return undefined;
	return { url: baseUrl, init: { ...buildClaudeCodeTlsFetchOptions(model, baseUrl) } };
}
