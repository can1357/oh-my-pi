import { TUNNEL_TURN_HEADERS, tunnelZstdSupported } from "../providers/delta-tunnel-frame";
import { type DeltaTunnelScope, DeltaTunnelSessions } from "../providers/delta-tunnel-session";
import type { FetchImpl } from "../types";
import { toWebSocketUrl } from "./websocket";

/** Routes whose POST bodies ride the tunnel. */
const TUNNELED_SUFFIXES = ["/messages", "/responses", "/chat/completions", "/pi/stream"];
/** Headers that identify the caller; they travel on the upgrade and a change opens a new socket. */
const SOCKET_HEADERS = ["authorization", "x-api-key", "stencil-workspace", "x-stencil-client", "user-agent"];
const CONNECT_TIMEOUT_MS = 10_000;
const TEXT_ENCODER = new TextEncoder();

const processSessions = new DeltaTunnelSessions();

/** Where a wrapped fetch tunnels to. */
export interface TunnelFetchTarget {
	/** The tunnel route (`https://host/v1/tunnel`); only POSTs to its origin ride it. */
	url: string;
	/** Keys the socket and its anchor when a request carries no `x-session-id`. */
	sessionId?: string;
}

/**
 * Wraps `base` so inference POSTs to the target's origin travel through its
 * WebSocket tunnel, each sending only what changed since the session's
 * previous request. The socket authenticates with the credential headers of
 * the request it serves, so a refreshed token opens a new one.
 *
 * A request the tunnel cannot take (no session id, a body that is not bytes,
 * a custom TLS context) and one the tunnel did not dispatch (upgrade refused,
 * socket draining, anchor trouble that a resend did not clear) goes to `base`
 * unchanged. A socket that fails after the request was sent rejects like a
 * connection reset, and the provider's own retry policy applies.
 *
 * Returns `base` itself on a runtime whose zstd cannot encode tunnel payloads
 * (Bun older than `TUNNEL_MIN_BUN_VERSION`).
 */
export function tunnelFetch(
	base: FetchImpl,
	target: TunnelFetchTarget,
	sessions: DeltaTunnelSessions = processSessions,
): FetchImpl {
	if (!tunnelZstdSupported()) return base;
	const tunnelUrl = new URL(target.url);
	const socketUrl = toWebSocketUrl(tunnelUrl.href);
	const fetch: FetchImpl = async (input, init) => {
		if (input instanceof Request || init?.method !== "POST" || (init !== undefined && "tls" in init)) {
			return base(input, init);
		}
		const url = new URL(input);
		const suffix =
			url.origin === tunnelUrl.origin
				? TUNNELED_SUFFIXES.find(candidate => url.pathname.endsWith(candidate))
				: undefined;
		const rawBody = init.body;
		let body: Uint8Array | undefined;
		// The session keeps these bytes as its anchor and zeroes them later, so they must be its own.
		if (typeof rawBody === "string") body = TEXT_ENCODER.encode(rawBody);
		else if (rawBody instanceof Uint8Array) body = rawBody.slice();
		const headers = new Headers(init.headers);
		const sessionId = headers.get("x-session-id") ?? target.sessionId;
		if (!suffix || !body || !sessionId) return base(input, init);

		const socketHeaders: Record<string, string> = {};
		for (const name of SOCKET_HEADERS) {
			const value = headers.get(name);
			if (value !== null) socketHeaders[name] = value;
		}
		const turnHeaders: Record<string, string> = {};
		for (const name of TUNNEL_TURN_HEADERS) {
			const value = headers.get(name);
			if (value !== null) turnHeaders[name] = value;
		}
		const scope: DeltaTunnelScope = {
			url: socketUrl,
			sessionId,
			headers: socketHeaders,
			proxy: "proxy" in init && typeof init.proxy === "string" ? init.proxy : undefined,
			connectTimeoutMs: CONNECT_TIMEOUT_MS,
		};
		const response = await sessions.fetch(scope, {
			path: url.pathname + url.search,
			headers: turnHeaders,
			body,
			signal: init.signal ?? undefined,
		});
		if (!response) return base(input, init);
		const bodiless = response.status === 204 || response.status === 205 || response.status === 304;
		// The turn still ends with RES_END; reading it out frees the socket without a CANCEL.
		if (bodiless) void new Response(response.body).arrayBuffer().catch(() => {});
		return new Response(bodiless ? null : response.body, { status: response.status, headers: response.headers });
	};
	if (base.preconnect) fetch.preconnect = base.preconnect;
	return fetch;
}
