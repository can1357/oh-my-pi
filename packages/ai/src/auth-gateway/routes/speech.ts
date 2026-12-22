import { ValidationError } from "../../error/validation";
import * as speechWire from "../../providers/speech-server";
import { isSpeechApi, synthesizeSpeech } from "../../speech";
import {
	type AuthGatewayRouteOptions,
	buildGatewayApiKeyResolver,
	recordGatewayUsage,
	trackServedCredential,
} from "../dispatch";
import {
	codedErrorResponse,
	gatewayResponseHeaders,
	mirrorRequestAbort,
	readGatewayJsonBody,
	resolveClientIdentity,
} from "../http";
import { gatewayFailureResponse, logGatewayRequest, resolveRouteCredential } from "./gateway-request";

export async function handleSpeech(bootOpts: AuthGatewayRouteOptions, req: Request, peer: string): Promise<Response> {
	const startedAt = performance.now();
	const requestId = crypto.randomUUID();
	const controller = mirrorRequestAbort(req);
	const read = await readGatewayJsonBody(req, controller.signal, codedErrorResponse);
	if (read instanceof Response) return read;

	let parsed: speechWire.SpeechParsedRequest;
	try {
		parsed = speechWire.parseRequest(read.body, req.headers);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return codedErrorResponse(400, "invalid_request_error", message);
	}

	const model = bootOpts.resolveModel(parsed.modelId);
	if (!model) return codedErrorResponse(404, "invalid_request_error", `Unknown model: ${parsed.modelId}`);
	if (!isSpeechApi(model.api)) {
		const route =
			model.kind === "image"
				? "/v1/images/generations"
				: model.kind === "stt"
					? "/v1/audio/transcriptions"
					: model.kind === "judge"
						? "/v1/systemone"
						: undefined;
		const message = route
			? `Model ${parsed.modelId} does not synthesize speech; use POST ${route}`
			: `Model ${parsed.modelId} does not synthesize speech`;
		return codedErrorResponse(400, "invalid_request_error", message);
	}

	const client = resolveClientIdentity(req.headers);
	const credential = await resolveRouteCredential(bootOpts, model, "speech", controller.signal, peer);
	if (credential instanceof Response) return credential;
	const { sessionId, apiKey } = credential;
	logGatewayRequest(bootOpts, {
		requestId,
		format: "speech",
		modelId: parsed.modelId,
		model,
		stream: false,
		peer,
		apiKey,
	});

	const served = trackServedCredential(bootOpts);
	try {
		const result = await synthesizeSpeech(model, parsed.request, {
			apiKey: buildGatewayApiKeyResolver(
				bootOpts,
				model,
				sessionId,
				apiKey,
				controller.signal,
				"speech",
				peer,
				served,
			),
			fetch: bootOpts.fetch,
			signal: controller.signal,
		});
		recordGatewayUsage(bootOpts.storage, model, client, result.usage);
		const response = speechWire.encodeResponse(result, parsed.modelId);
		const responseHeaders = gatewayResponseHeaders(model, {
			requestId,
			costUsd: result.usage.cost.total,
			startedAt,
			credentialId: served?.credentialId,
		});
		for (const name in responseHeaders) response.headers.set(name, responseHeaders[name]);
		return response;
	} catch (error) {
		// Adapter validation is a client error: the wire schema admits values the
		// adapter cannot serve, and the classifier would bill them as a 502.
		if (!controller.signal.aborted && error instanceof ValidationError) {
			return codedErrorResponse(400, "invalid_request_error", error.message);
		}
		return gatewayFailureResponse(error, controller.signal, "speech", "speech", peer);
	}
}
