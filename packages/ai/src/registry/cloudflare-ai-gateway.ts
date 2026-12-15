import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { apiRouteFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { parseCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import {
	CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL,
	CLOUDFLARE_AI_GATEWAY_BASE_URL,
	CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL,
	CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL,
	CLOUDFLARE_AI_GATEWAY_REST_BASE_URL,
} from "@oh-my-pi/pi-catalog/wire/cloudflare-ai-gateway";
import { $env } from "@oh-my-pi/pi-utils";
import { NO_AUTH_SENTINEL } from "../auth-retry";
import * as AIError from "../error";
import type { Api, Model } from "../types";
import type { ProviderTransport } from "./build";

/**
 * `prepareModel` runs per request, and the OpenAI-compat route rebuilds the
 * model through the full compat engine. The rebuilt route is kept per source
 * object together with a shallow snapshot of the source's fields; any field
 * replaced in place since (headers, compatConfig, id, baseUrl, ...) misses the
 * snapshot check and rebuilds.
 */
const compatRouteModels = new WeakMap<Model<Api>, { source: Model<Api>; prepared: Model<Api> }>();

function sameOwnFields(a: object, b: object): boolean {
	const aKeys = Object.keys(a);
	if (aKeys.length !== Object.keys(b).length) return false;
	for (const key of aKeys) {
		if ((a as Record<string, unknown>)[key] !== (b as Record<string, unknown>)[key]) return false;
	}
	return true;
}

/** Cloudflare AI Gateway model/request shaping; login lives in `oauth/cloudflare-ai-gateway.ts` + its auth rule. */
export const cloudflareAiGatewayTransport: ProviderTransport = {
	prepareModel: model => {
		const hasGatewayPlaceholders = model.baseUrl.includes("<account>") || model.baseUrl.includes("<gateway>");
		const route = apiRouteFor("cloudflare-ai-gateway", model.id);
		if (!route) return model;
		if (route.api === "anthropic-messages") {
			const requestModelId = (route.requestModelId ?? model.id).replaceAll(".", "-");
			const baseUrl = hasGatewayPlaceholders ? CLOUDFLARE_AI_GATEWAY_ANTHROPIC_BASE_URL : model.baseUrl;
			if (
				model.api === "anthropic-messages" &&
				model.baseUrl === baseUrl &&
				model.requestModelId === requestModelId
			) {
				return model;
			}
			return {
				...model,
				api: "anthropic-messages",
				baseUrl,
				requestModelId,
			};
		}
		if (route.api === "openai-completions") {
			let baseUrl = model.baseUrl;
			if (hasGatewayPlaceholders) {
				switch (route.endpoint) {
					case "rest":
						baseUrl = CLOUDFLARE_AI_GATEWAY_REST_BASE_URL;
						break;
					case "openai":
						baseUrl = CLOUDFLARE_AI_GATEWAY_OPENAI_BASE_URL;
						break;
					case "compat":
						baseUrl = CLOUDFLARE_AI_GATEWAY_COMPAT_BASE_URL;
						break;
				}
			}
			if (
				model.api === "openai-completions" &&
				model.baseUrl === baseUrl &&
				model.requestModelId === route.requestModelId
			) {
				return model;
			}
			const cached = compatRouteModels.get(model);
			if (cached && sameOwnFields(cached.source, model)) return cached.prepared;
			const prepared = buildModel({
				...model,
				api: "openai-completions",
				baseUrl,
				compat: model.compatConfig,
				...(route.requestModelId !== undefined ? { requestModelId: route.requestModelId } : {}),
			});
			compatRouteModels.set(model, { source: { ...model }, prepared });
			return prepared;
		}
		return model;
	},
	prepareRequest: (model, options) => {
		const credential = parseCloudflareCredential(options.apiKey ?? $env.CLOUDFLARE_AI_GATEWAY_API_KEY ?? "");
		if (!credential) return { model, options };
		const accountId = credential.accountId ?? $env.CLOUDFLARE_ACCOUNT_ID;
		const gatewayId = credential.gatewayId ?? $env.CLOUDFLARE_GATEWAY_ID;
		let baseUrl = model.baseUrl;
		const isRest = baseUrl === CLOUDFLARE_AI_GATEWAY_REST_BASE_URL;
		if (isRest || baseUrl.startsWith(CLOUDFLARE_AI_GATEWAY_BASE_URL)) {
			if (!accountId) throw new AIError.ConfigurationError("Cloudflare account ID is required");
			if (!gatewayId) throw new AIError.ConfigurationError("Cloudflare AI Gateway ID is required");
			baseUrl = baseUrl.replace("<account>", accountId).replace("<gateway>", gatewayId);
		}

		let headers = model.headers;
		let apiKey = credential.token;
		if (model.api !== "anthropic-messages") {
			headers = { ...headers };
			for (const name in headers) {
				const key = name.toLowerCase();
				if (
					key === "authorization" ||
					key === "x-api-key" ||
					key === "cf-aig-authorization" ||
					(isRest && key === "cf-aig-gateway-id")
				) {
					delete headers[name];
				}
			}
			if (isRest) {
				// The account API takes a standard bearer; gateway routes must not forward it upstream.
				headers["cf-aig-gateway-id"] = gatewayId!;
			} else {
				headers["cf-aig-authorization"] = `Bearer ${credential.token}`;
				apiKey = NO_AUTH_SENTINEL;
			}
		}
		return { model: { ...model, baseUrl, headers }, options: { ...options, apiKey } };
	},
};
