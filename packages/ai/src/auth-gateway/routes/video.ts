import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import type { ResolvedApiKey } from "../../auth-retry";
import * as videoServer from "../../providers/video-server";
import { downloadVideo, pollVideo, submitVideo } from "../../video";
import type { VideoJob } from "../../video/types";
import {
	type AuthGatewayRouteOptions,
	buildGatewayApiKeyResolver,
	type ServedCredential,
	trackServedCredential,
} from "../dispatch";
import { codedErrorResponse, gatewayResponseHeaders, json, mirrorRequestAbort, resolveClientIdentity } from "../http";
import { abortedResponse, gatewayFailureResponse, logGatewayRequest, resolveRouteCredential } from "./gateway-request";

interface ResolvedVideoRequest {
	model: Model<Api>;
	upstreamId: string;
	sessionId: string;
	apiKey: ResolvedApiKey;
	controller: AbortController;
}

async function resolveVideoJob(
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	gatewayId: string,
): Promise<ResolvedVideoRequest | Response> {
	const controller = mirrorRequestAbort(req);
	if (controller.signal.aborted) return abortedResponse();
	let identity: videoServer.GatewayJobIdentity;
	try {
		identity = videoServer.decodeGatewayJobId(gatewayId);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return codedErrorResponse(400, "invalid_request_error", message);
	}
	const model = bootOpts.resolveModel(`${identity.provider}/${identity.modelId}`);
	if (!model) {
		return codedErrorResponse(
			404,
			"invalid_request_error",
			`Unknown model: ${identity.provider}/${identity.modelId}`,
		);
	}
	if (model.api !== "openrouter-video") {
		return codedErrorResponse(400, "invalid_request_error", `Model ${model.id} does not support video generation`);
	}
	const credential = await resolveRouteCredential(bootOpts, model, "video", controller.signal, peer);
	if (credential instanceof Response) return credential;
	return { model, upstreamId: identity.upstreamId, ...credential, controller };
}

function videoOptions(
	bootOpts: AuthGatewayRouteOptions,
	resolved: ResolvedVideoRequest,
	peer: string,
	served: ServedCredential | undefined,
) {
	return {
		apiKey: buildGatewayApiKeyResolver(
			bootOpts,
			resolved.model,
			resolved.sessionId,
			resolved.apiKey,
			resolved.controller.signal,
			"video",
			peer,
			served,
		),
		fetch: bootOpts.fetch,
		signal: resolved.controller.signal,
	};
}

function logVideoRequest(
	bootOpts: AuthGatewayRouteOptions,
	requestId: string,
	operation: "submit" | "poll" | "content",
	resolved: ResolvedVideoRequest,
	peer: string,
): void {
	logGatewayRequest(bootOpts, {
		requestId,
		format: `video-${operation}`,
		modelId: resolved.model.id,
		model: resolved.model,
		stream: operation === "content",
		peer,
		apiKey: resolved.apiKey,
	});
}

function recordCompletedUsage(
	bootOpts: AuthGatewayRouteOptions,
	resolved: ResolvedVideoRequest,
	req: Request,
	job: VideoJob,
): void {
	if (job.status !== "completed" || job.usage === undefined) return;
	bootOpts.storage.usage.observe({
		provider: resolved.model.provider,
		model: resolved.model.id,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		costUsd: job.usage.cost.total,
		client: resolveClientIdentity(req.headers),
	});
}

/** OpenRouter-compatible `POST /v1/videos` asynchronous video submit handler. */
export async function handleVideoSubmit(
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
): Promise<Response> {
	const startedAt = performance.now();
	const requestId = crypto.randomUUID();
	const controller = mirrorRequestAbort(req);
	if (controller.signal.aborted) return abortedResponse();
	let parsed: videoServer.VideoParsedRequest;
	try {
		parsed = videoServer.parseRequest(await req.json());
	} catch (error) {
		if (controller.signal.aborted) return abortedResponse();
		const message = error instanceof Error ? error.message : String(error);
		return codedErrorResponse(400, "invalid_request_error", message);
	}
	const model = bootOpts.resolveModel(parsed.modelId);
	if (!model) return codedErrorResponse(404, "invalid_request_error", `Unknown model: ${parsed.modelId}`);
	if (model.api !== "openrouter-video") {
		return codedErrorResponse(
			400,
			"invalid_request_error",
			`Model ${parsed.modelId} does not support video generation`,
		);
	}
	const credential = await resolveRouteCredential(bootOpts, model, "video", controller.signal, peer);
	if (credential instanceof Response) return credential;
	const { sessionId, apiKey } = credential;
	logGatewayRequest(bootOpts, {
		requestId,
		format: "video-submit",
		modelId: parsed.modelId,
		model,
		stream: false,
		peer,
		apiKey,
	});
	const served = trackServedCredential(bootOpts);
	try {
		const job = await submitVideo(model, parsed.request, {
			apiKey: buildGatewayApiKeyResolver(
				bootOpts,
				model,
				sessionId,
				apiKey,
				controller.signal,
				"video",
				peer,
				served,
			),
			fetch: bootOpts.fetch,
			signal: controller.signal,
		});
		const gatewayId = videoServer.encodeGatewayJobId({
			provider: model.provider,
			modelId: model.id,
			upstreamId: job.id,
		});
		return json(
			202,
			videoServer.encodeSubmitResponse(job, req, gatewayId),
			gatewayResponseHeaders(model, { requestId, startedAt, credentialId: served?.credentialId }),
		);
	} catch (error) {
		return gatewayFailureResponse(error, controller.signal, "video submit", "video-submit", peer);
	}
}

/** OpenRouter-compatible `GET /v1/videos/:id` asynchronous video poll handler. */
export async function handleVideoPoll(
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	gatewayId: string,
): Promise<Response> {
	const startedAt = performance.now();
	const requestId = crypto.randomUUID();
	const resolved = await resolveVideoJob(bootOpts, req, peer, gatewayId);
	if (resolved instanceof Response) return resolved;
	logVideoRequest(bootOpts, requestId, "poll", resolved, peer);
	const served = trackServedCredential(bootOpts);
	try {
		const job = await pollVideo(resolved.model, resolved.upstreamId, videoOptions(bootOpts, resolved, peer, served));
		recordCompletedUsage(bootOpts, resolved, req, job);
		return json(
			200,
			videoServer.encodePollResponse(job, req, gatewayId),
			gatewayResponseHeaders(resolved.model, {
				requestId,
				...(job.usage !== undefined && { costUsd: job.usage.cost.total }),
				startedAt,
				credentialId: served?.credentialId,
			}),
		);
	} catch (error) {
		return gatewayFailureResponse(error, resolved.controller.signal, "video poll", "video-poll", peer);
	}
}

/** OpenRouter-compatible `GET /v1/videos/:id/content` streaming video content handler. */
export async function handleVideoContent(
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
	gatewayId: string,
): Promise<Response> {
	const startedAt = performance.now();
	const requestId = crypto.randomUUID();
	const resolved = await resolveVideoJob(bootOpts, req, peer, gatewayId);
	if (resolved instanceof Response) return resolved;
	logVideoRequest(bootOpts, requestId, "content", resolved, peer);
	const served = trackServedCredential(bootOpts);
	try {
		const content = await downloadVideo(
			resolved.model,
			resolved.upstreamId,
			videoOptions(bootOpts, resolved, peer, served),
		);
		const headers = new Headers(
			gatewayResponseHeaders(resolved.model, { requestId, startedAt, credentialId: served?.credentialId }),
		);
		headers.set("Content-Type", content.contentType);
		headers.set("X-Content-Type-Options", "nosniff");
		if (content.contentLength !== undefined) headers.set("Content-Length", String(content.contentLength));
		return new Response(content.body, { status: 200, headers });
	} catch (error) {
		return gatewayFailureResponse(error, resolved.controller.signal, "video content", "video-content", peer);
	}
}
