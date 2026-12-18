/**
 * `POST /v1/spotlight`: Stencil Cloud's Spotlight ranking, forwarded under the gateway's stencil.so credential so a
 * credential-free omp can set `spotlight.url` to this route and send the gateway token as its `STENCIL_API_KEY`.
 *
 * The route fronts a service, not a model: the request's `model` names a Spotlight model, so the body goes upstream
 * byte for byte and Cloud's answer comes back as it is. Its status, error code (`waitlisted`/`forbidden` pause the
 * client for hours), backoff hints and cost header therefore reach the client intact. Failures of the gateway's own
 * use Cloud's error envelope, `{ error: <code>, message }`, which the Spotlight client already reads.
 */
import { stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { CLIENT_IDENTITY, logger, USER_AGENT } from "@oh-my-pi/pi-utils";
import {
	MAX_SPOTLIGHT_BODY_BYTES,
	STENCIL_CLIENT_HEADER,
	STENCIL_SESSION_HEADER,
	STREAM_AUTH_PROVIDER,
} from "@oh-my-pi/pi-wire";
import { deterministicUuid } from "../../utils/deterministic-id";
import { readBoundedRequestBody } from "../../utils/request-body";
import { type AuthGatewayRouteOptions, gatewayRequestLogFields, resolveGatewayProviderKey } from "../dispatch";
import { json, mirrorRequestAbort } from "../http";

/** Longest wait for Cloud: the Spotlight client's cold-start (warm-up) budget. */
const UPSTREAM_TIMEOUT_MS = 120_000;
/** Cloud's headers the Spotlight client reads: its cost and request id, and every backoff hint it honours. */
const RELAYED_HEADERS = [
	"content-type",
	"stencil-cost-usd",
	"x-request-id",
	"retry-after",
	"retry-after-ms",
	"x-ratelimit-reset",
	"x-ratelimit-reset-ms",
] as const;

function spotlightError(status: number, code: string, message: string): Response {
	return json(status, { error: code, message }, { "Cache-Control": "no-store" });
}

/** `POST /v1/spotlight` gateway handler. */
export async function handleSpotlight(
	bootOpts: AuthGatewayRouteOptions,
	req: Request,
	peer: string,
): Promise<Response> {
	const requestId = crypto.randomUUID();
	const controller = mirrorRequestAbort(req);
	const aborted = () => spotlightError(499, "request_aborted", "client closed request");

	const { client } = bootOpts;
	// A scoped client's `models` and `accounts` bound what it may spend; this route spends the gateway's Stencil account.
	if (client && !client.allowsProvider(STREAM_AUTH_PROVIDER)) {
		return spotlightError(403, "forbidden", `Client ${client.name} may not use Spotlight`);
	}

	const encoding = req.headers.get("content-encoding");
	if (encoding !== null && !/^(?:identity|gzip|zstd)$/i.test(encoding)) {
		return spotlightError(415, "unsupported_content_encoding", "Spotlight accepts identity, gzip or zstd");
	}
	const tooLarge = new Error("Request payload exceeds the 32 MiB limit");
	let body: Uint8Array;
	try {
		body = await readBoundedRequestBody(req, MAX_SPOTLIGHT_BODY_BYTES, () => tooLarge);
	} catch (error) {
		if (controller.signal.aborted) return aborted();
		if (error === tooLarge) return spotlightError(413, "payload_too_large", tooLarge.message);
		throw error;
	}
	if (controller.signal.aborted) return aborted();

	const apiKey = await resolveGatewayProviderKey(
		bootOpts,
		STREAM_AUTH_PROVIDER,
		deterministicUuid(`spotlight\u0000${STREAM_AUTH_PROVIDER}`),
		peer,
		{ signal: controller.signal },
	);
	if (controller.signal.aborted) return aborted();
	if ("status" in apiKey) return spotlightError(apiKey.status, apiKey.type, apiKey.message);
	logger.info("auth-gateway request", {
		requestId,
		format: "spotlight",
		peer,
		...gatewayRequestLogFields(bootOpts, apiKey),
	});

	const deadline = AbortSignal.timeout(UPSTREAM_TIMEOUT_MS);
	const sessionId = req.headers.get(STENCIL_SESSION_HEADER);
	let upstream: Response;
	try {
		// `STENCIL_CLOUD_URL` picks the deployment; `STENCIL_SPOTLIGHT_URL` is the client-side setting that may
		// name this very route, so the gateway never follows it.
		upstream = await (bootOpts.fetch ?? fetch)(stencilCloudUrl("/v1/spotlight"), {
			method: "POST",
			headers: {
				authorization: `Bearer ${apiKey.apiKey}`,
				"content-type": "application/json",
				...(encoding !== null && { "content-encoding": encoding }),
				"user-agent": USER_AGENT,
				// Cloud attributes the ranking to the client behind the gateway, else to the gateway itself.
				[STENCIL_CLIENT_HEADER]: req.headers.get(STENCIL_CLIENT_HEADER) ?? CLIENT_IDENTITY,
				...(sessionId && { [STENCIL_SESSION_HEADER]: sessionId }),
			},
			body,
			signal: AbortSignal.any([controller.signal, deadline]),
		});
	} catch (error) {
		if (controller.signal.aborted) return aborted();
		logger.warn("auth-gateway spotlight failed", { requestId, peer, error: String(error) });
		return deadline.aborted
			? spotlightError(504, "gateway_timeout", `Stencil Cloud gave no answer within ${UPSTREAM_TIMEOUT_MS} ms`)
			: spotlightError(502, "bad_gateway", "Stencil Cloud is unreachable");
	}

	const headers = new Headers({ "cache-control": "no-store", "x-request-id": requestId });
	for (const name of RELAYED_HEADERS) {
		const value = upstream.headers.get(name);
		if (value !== null) headers.set(name, value);
	}
	return new Response(upstream.body, { status: upstream.status, headers });
}
