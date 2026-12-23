import { TUNNEL_TURN_HEADERS, tunnelZstdSupported } from "../providers/delta-tunnel-frame";
import { type DeltaTunnelScope, DeltaTunnelSessions } from "../providers/delta-tunnel-session";
import type { FetchImpl } from "../types";
import { toWebSocketUrl } from "./websocket";

/** Routes whose POST bodies ride the tunnel. */
const TUNNELED_SUFFIXES = ["/messages", "/responses", "/chat/completions", "/pi/stream"];
/**
 * Headers that identify the caller; they travel on the upgrade and a change opens a new socket.
 * `x-omp-*` is the pi-native client's usage attribution (see `auth-gateway/http.ts`).
 */
const SOCKET_HEADERS = [
	"authorization",
	"x-api-key",
	"stencil-workspace",
	"x-stencil-client",
	"user-agent",
	"x-omp-install-id",
	"x-omp-hostname",
	"x-omp-app",
];
const TUNNEL_TURN_HEADER_NAMES: Record<string, true> = Object.fromEntries(
	TUNNEL_TURN_HEADERS.map(name => [name, true as const]),
);
/**
 * HTTP hop-by-hop and WebSocket handshake headers that must never be copied from a POST request
 * onto the tunnel's WebSocket upgrade (RFC 9110 / RFC 6455).
 */
const RESERVED_UPGRADE_HEADERS: Record<string, true> = {
	connection: true,
	"content-encoding": true,
	"content-length": true,
	expect: true,
	host: true,
	"keep-alive": true,
	"proxy-authenticate": true,
	"proxy-authorization": true,
	"proxy-connection": true,
	te: true,
	trailer: true,
	"transfer-encoding": true,
	upgrade: true,
};
/** The tunnel's route beside the server's others; what precedes it in a tunnel URL is a proxy's mount prefix. */
const TUNNEL_ROUTE = "/v1/tunnel";
const CONNECT_TIMEOUT_MS = 10_000;
const TEXT_ENCODER = new TextEncoder();

const processSessions = new DeltaTunnelSessions();

/** Where a wrapped fetch tunnels to. */
export interface TunnelFetchTarget {
	/** The tunnel route (`https://host/v1/tunnel`); only POSTs to its origin ride it. */
	url: string;
	/** Keys the socket and its anchor when a request carries no `x-session-id`. */
	sessionId?: string;
	/**
	 * Optional sub-pool key within `(url, sessionId)` (see {@link DeltaTunnelScope.lane}).
	 */
	lane?: string;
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
	// A `REQ` names its route as the server sees it, after a proxy in front strips the mount.
	const mount = tunnelUrl.pathname.endsWith(TUNNEL_ROUTE) ? tunnelUrl.pathname.slice(0, -TUNNEL_ROUTE.length) : "";
	const fetch: FetchImpl = async (input, init) => {
		if (input instanceof Request || init?.method !== "POST" || (init !== undefined && "tls" in init)) {
			return base(input, init);
		}
		const url = new URL(input);
		const suffix =
			url.origin === tunnelUrl.origin && url.pathname.startsWith(mount)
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
		const turnHeaders: Record<string, string> = {};
		if (suffix === "/pi/stream") {
			const connectionNominated = new Set<string>();
			const connection = headers.get("connection");
			if (connection) {
				for (const token of connection.split(",")) {
					const trimmed = token.trim().toLowerCase();
					if (trimmed) connectionNominated.add(trimmed);
				}
			}
			headers.forEach((value, name) => {
				if (
					Object.hasOwn(TUNNEL_TURN_HEADER_NAMES, name) ||
					Object.hasOwn(RESERVED_UPGRADE_HEADERS, name) ||
					connectionNominated.has(name) ||
					name.startsWith("sec-websocket-")
				) {
					return;
				}
				socketHeaders[name] = value;
			});
			for (const name of TUNNEL_TURN_HEADERS) {
				if (connectionNominated.has(name)) continue;
				const value = headers.get(name);
				if (value !== null) turnHeaders[name] = value;
			}
		} else {
			for (const name of SOCKET_HEADERS) {
				const value = headers.get(name);
				if (value !== null) socketHeaders[name] = value;
			}
			for (const name of TUNNEL_TURN_HEADERS) {
				const value = headers.get(name);
				if (value !== null) turnHeaders[name] = value;
			}
		}
		const scope: DeltaTunnelScope = {
			url: socketUrl,
			sessionId,
			lane: target.lane,
			headers: socketHeaders,
			proxy: "proxy" in init && typeof init.proxy === "string" ? init.proxy : undefined,
			connectTimeoutMs: CONNECT_TIMEOUT_MS,
		};
		const response = await sessions.fetch(scope, {
			path: url.pathname.slice(mount.length) + url.search,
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
