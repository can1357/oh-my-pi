/**
 * Steps every model-backed gateway route repeats: answering a client abort, resolving the
 * credential for a model, logging the accepted request, and mapping an upstream failure.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { ResolvedApiKey } from "../../auth-retry";
import { classifyGatewayError } from "../../error/gateway";
import type { Api, Model } from "../../types";
import { deterministicUuid } from "../../utils/deterministic-id";
import { type AuthGatewayRouteOptions, gatewayRequestLogFields, resolveGatewayApiKey } from "../dispatch";
import { codedErrorResponse, withGatewayRetryVerdict } from "../http";

/** 499 answer for a request whose client went away. */
export function abortedResponse(): Response {
	return codedErrorResponse(499, "request_aborted", "client closed request");
}

/**
 * Resolve `model`'s credential under a session id stable per (`namespace`, model); an error
 * response when the client aborted meanwhile or no credential serves the model.
 */
export async function resolveRouteCredential(
	bootOpts: AuthGatewayRouteOptions,
	model: Model<Api>,
	namespace: string,
	signal: AbortSignal,
	peer: string,
): Promise<{ sessionId: string; apiKey: ResolvedApiKey } | Response> {
	const sessionId = deterministicUuid(`${namespace}\u0000${model.provider}/${model.id}`);
	const apiKey = await resolveGatewayApiKey(bootOpts, model, sessionId, signal, peer);
	if (signal.aborted) return abortedResponse();
	if ("status" in apiKey) return codedErrorResponse(apiKey.status, apiKey.type, apiKey.message);
	return { sessionId, apiKey };
}

/** Log one accepted gateway request with its resolved model and credential. */
export function logGatewayRequest(
	bootOpts: AuthGatewayRouteOptions,
	request: {
		requestId: string;
		format: string;
		modelId: string;
		model: Model<Api>;
		stream: boolean;
		peer: string;
		apiKey: ResolvedApiKey;
	},
): void {
	logger.info("auth-gateway request", {
		requestId: request.requestId,
		format: request.format,
		model: request.modelId,
		resolvedProvider: request.model.provider,
		resolvedModel: request.model.id,
		stream: request.stream,
		peer: request.peer,
		...gatewayRequestLogFields(bootOpts, request.apiKey),
	});
}

/** Answer an upstream failure: 499 after a client abort, else the classified error, logged as `auth-gateway <failure> failed`. */
export function gatewayFailureResponse(
	error: unknown,
	signal: AbortSignal,
	failure: string,
	format: string,
	peer: string,
): Response {
	if (signal.aborted) return abortedResponse();
	const classified = classifyGatewayError(error);
	logger.warn(`auth-gateway ${failure} failed`, { format, error: classified.message, peer });
	const response = codedErrorResponse(classified.status, classified.type, classified.message);
	return withGatewayRetryVerdict(response, classified);
}
