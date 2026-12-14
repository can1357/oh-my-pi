/**
 * Abstract base class for OAuth flows with local callback servers.
 *
 * Handles:
 * - Port allocation (tries expected port, falls back to random)
 * - Callback server setup and request handling
 * - Common OAuth flow logic
 *
 * Providers extend this and implement:
 * - generateAuthUrl(): Build provider-specific authorization URL
 * - exchangeToken(): Exchange authorization code for tokens
 */
import { randomBytes } from "node:crypto";
import * as os from "node:os";
import { logger } from "@oh-my-pi/pi-utils";
import { timingSafeEqual } from "../../auth-gateway/http";
import * as AIError from "../../error";
import * as nativeSchemeCallback from "./native-scheme-callback";
import type { NativeSchemeCallbackReceiver } from "./native-scheme-callback";
import templateHtml from "./oauth.html" with { type: "text" };
import type { OAuthController, OAuthCredentials } from "./types";

const DEFAULT_TIMEOUT = 300_000;
const DEFAULT_HOSTNAME = "localhost";
const CALLBACK_PATH = "/callback";
const IPV4_LOOPBACK = "127.0.0.1";
const IPV6_LOOPBACK = "::1";
/**
 * How many times a random-port bind may be redrawn when the ephemeral port it
 * landed on is already held on {@link IPV6_LOOPBACK} by that exact address.
 * Small on purpose: each redraw picks a fresh port, so a repeat collision is
 * vanishingly unlikely.
 */
const IPV6_COMPANION_ATTEMPTS = 4;
/**
 * Path served by {@link OAuthCallbackFlow} that 302-redirects to the pending
 * authorization URL. Kept out of {@link OAuthCallbackFlowOptions} because it
 * lives on the loopback callback server alongside {@link CALLBACK_PATH} and
 * must never clash with a provider-registered redirect URI (all known
 * providers register `/callback`-shaped paths).
 */
const LAUNCH_PATH = "/launch";

export type CallbackResult = { code: string; state: string };

/**
 * Subset of {@link Bun.Server} this flow depends on, so a `localhost` flow can
 * hand back one listener per loopback address family while still looking like a
 * single server to callers.
 */
interface CallbackServer {
	readonly port: Bun.Server<unknown>["port"];
	stop: Bun.Server<unknown>["stop"];
}

/**
 * Whether a failed bind means "another process already holds this port".
 * Bun surfaces `EADDRINUSE` on the error's `code` where the platform reports
 * it, and otherwise only in the message, so both are checked.
 */
function isAddressInUse(error: unknown): boolean {
	const code = (error as { code?: unknown } | null | undefined)?.code;
	if (typeof code === "string") return code === "EADDRINUSE";
	return error instanceof Error && /EADDRINUSE|in use/i.test(error.message);
}

/** Keep JSON data inside the template's script element; JSON.parse restores the original text. */
function serializeCallbackState(state: unknown): string {
	return JSON.stringify(state).replaceAll("<", "\\u003c");
}

const STATE_ENCODER = new TextEncoder();

/** Whether a callback's `state` is the flow's own nonce, compared in constant time. */
function stateMatches(state: string, expectedState: string): boolean {
	return timingSafeEqual(STATE_ENCODER.encode(state), STATE_ENCODER.encode(expectedState));
}

/**
 * Whether this host exposes an IPv6 loopback (`::1`) the companion listener can
 * bind. A kernel with IPv6 disabled (`ipv6.disable=1`) lists no internal IPv6
 * address, and the `::1` companion bind there fails with a generic Bun error
 * {@link isAddressInUse} cannot distinguish from a real collision — Bun reuses
 * its "Is port X in use?" message for every listen failure (oven-sh/bun#7187) —
 * so the dual-bind path must be skipped up front rather than misread as a
 * conflict (issue #8814).
 */
function ipv6LoopbackAvailable(): boolean {
	let interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
	try {
		interfaces = os.networkInterfaces();
	} catch {
		// Android denies getifaddrs (EACCES) to apps; assume no IPv6 loopback (issue #16127).
		return false;
	}
	for (const name in interfaces) {
		const addresses = interfaces[name];
		if (!addresses) continue;
		for (const address of addresses) {
			if (address.internal && address.family === "IPv6") return true;
		}
	}
	return false;
}

export interface OAuthCallbackFlowOptions<T extends CallbackResult = CallbackResult> {
	preferredPort: number;
	callbackPath?: string;
	callbackHostname?: string;
	/** Exact redirect URI advertised to the provider; disables port fallback. */
	redirectUri?: string;
	/**
	 * Whether the flow may bind to a random port when {@link preferredPort} is
	 * unavailable. Defaults to `true` so historical AI-provider flows (which
	 * pick uncommon ports and tolerate any loopback callback) keep working.
	 *
	 * Set to `false` for providers that validate the redirect URI against a
	 * registered callback — silently advertising a random-port URI would be
	 * rejected by the authorization server, leaving the browser on an opaque
	 * 500 page and the local callback waiting until the 5-minute timeout fires.
	 * With fallback disabled, {@link OAuthCallbackFlow.login} throws a
	 * {@link AIError.ConfigurationError} immediately so the caller can surface
	 * an actionable message before opening the browser.
	 */
	allowPortFallback?: boolean;
	/**
	 * Second port the authorization server has ALSO registered for this
	 * client's redirect URI. Tried when {@link preferredPort} is occupied,
	 * ahead of both the strict-{@link redirectUri} failure and the
	 * {@link allowPortFallback} random-port policy: the advertised redirect URI
	 * moves to this port, which the provider still accepts.
	 */
	fallbackPort?: number;
	/** Skip the local callback server entirely; the user pastes the code or redirect URL back. */
	manualInputOnly?: boolean;
	/** Provider-specific description of the accepted pasted input. */
	manualInputHint?: string;
	/** Receive a custom-scheme redirect through the native OS handler when supported. */
	nativeScheme?: boolean;
	/** How long to wait for the browser callback, in ms; defaults to 5 minutes. */
	timeoutMs?: number;
	/** Provider-specific parsing for both browser and pasted callbacks. Null ignores a request. */
	parseCallback?: (input: string, redirectUri: string, state: string, source: "browser" | "manual") => T | null;
	/** Use an unguessable local launch endpoint. */
	privateLaunch?: boolean;
	callbackHeaders?: Record<string, string>;
	timeoutError?: () => Error;
}

function parseNativeCallback(input: string, redirectUri: string, expectedState: string): CallbackResult {
	let callback: URL;
	let expected: URL;
	try {
		callback = new URL(input);
		expected = new URL(redirectUri);
	} catch {
		throw new AIError.OAuthError("OAuth application callback was not a valid URL", { kind: "device-auth" });
	}
	if (
		callback.protocol !== expected.protocol ||
		callback.host !== expected.host ||
		callback.pathname !== expected.pathname
	) {
		throw new AIError.OAuthError("OAuth application returned an unexpected callback target", {
			kind: "device-auth",
		});
	}
	const state = callback.searchParams.get("state") ?? "";
	if (expectedState && !stateMatches(state, expectedState)) {
		throw new AIError.OAuthError("State mismatch - possible CSRF attack", { kind: "device-auth" });
	}
	const error = callback.searchParams.get("error");
	if (error) {
		const description = callback.searchParams.get("error_description") || error;
		throw new AIError.OAuthError(`Authorization failed: ${description}`, { kind: "device-auth" });
	}
	const code = callback.searchParams.get("code") ?? callback.searchParams.get("authCode");
	if (!code)
		throw new AIError.OAuthError("OAuth application callback omitted the authorization code", {
			kind: "device-auth",
		});
	return { code, state };
}

/**
 * Abstract base class for OAuth flows with local callback servers.
 */
export abstract class OAuthCallbackFlow<T extends CallbackResult = CallbackResult, R = OAuthCredentials> {
	ctrl: OAuthController;
	preferredPort: number;
	callbackPath: string;
	callbackHostname: string;
	redirectUri?: string;
	allowPortFallback: boolean;
	timeoutMs: number;
	fallbackPort?: number;
	#manualInputOnly: boolean;
	#manualInputHint?: string;
	#nativeScheme: boolean;
	#callbackResolve?: (result: T) => void;
	#callbackReject?: (error: Error) => void;
	#parseCallback?: OAuthCallbackFlowOptions<T>["parseCallback"];
	#launchPath = LAUNCH_PATH;
	#callbackHeaders?: Record<string, string>;
	#timeoutError?: () => Error;
	#activeRedirectUri?: string;
	/**
	 * Authorization URL the `/launch` route currently redirects to. Set by
	 * {@link login} after {@link generateAuthUrl} and before {@link OAuthController.onAuth}
	 * fires, cleared when the server stops. `undefined` before the flow reaches
	 * that point and after it finishes, so `/launch` returns 503 rather than
	 * a stale URL.
	 */
	#pendingAuthUrl?: string;

	constructor(
		ctrl: OAuthController,
		preferredPortOrOptions: number | OAuthCallbackFlowOptions<T>,
		callbackPath: string = CALLBACK_PATH,
	) {
		this.ctrl = ctrl;
		if (typeof preferredPortOrOptions === "number") {
			this.preferredPort = preferredPortOrOptions;
			this.callbackPath = callbackPath;
			this.callbackHostname = DEFAULT_HOSTNAME;
			this.allowPortFallback = true;
			this.timeoutMs = DEFAULT_TIMEOUT;
			this.#manualInputOnly = false;
			this.#nativeScheme = false;
			return;
		}

		this.preferredPort = preferredPortOrOptions.preferredPort;
		this.callbackPath = preferredPortOrOptions.callbackPath ?? CALLBACK_PATH;
		this.callbackHostname = preferredPortOrOptions.callbackHostname ?? DEFAULT_HOSTNAME;
		this.redirectUri = preferredPortOrOptions.redirectUri;
		this.allowPortFallback = preferredPortOrOptions.allowPortFallback ?? true;
		this.timeoutMs = preferredPortOrOptions.timeoutMs ?? DEFAULT_TIMEOUT;
		this.fallbackPort = preferredPortOrOptions.fallbackPort;
		this.#manualInputOnly = preferredPortOrOptions.manualInputOnly ?? false;
		this.#manualInputHint = preferredPortOrOptions.manualInputHint;
		this.#nativeScheme = preferredPortOrOptions.nativeScheme ?? false;
		this.#parseCallback = preferredPortOrOptions.parseCallback;
		if (preferredPortOrOptions.privateLaunch) {
			this.#launchPath = `${LAUNCH_PATH}/${randomBytes(32).toString("base64url")}`;
		}
		this.#callbackHeaders = preferredPortOrOptions.callbackHeaders;
		this.#timeoutError = preferredPortOrOptions.timeoutError;
	}

	/**
	 * Generate provider-specific authorization URL.
	 * @param state - CSRF state token
	 * @param redirectUri - The actual redirect URI to use (may differ from expected if port fallback occurred)
	 * @returns Portable authorization URL, optional private launch target, and instructions
	 */
	abstract generateAuthUrl(
		state: string,
		redirectUri: string,
	): Promise<{ url: string; privateLaunchUrl?: string; instructions?: string }>;

	/**
	 * Exchange authorization code for OAuth tokens.
	 * @param code - Authorization code from callback
	 * @param state - CSRF state token
	 * @param redirectUri - The actual redirect URI used (must match authorization request)
	 * @returns OAuth credentials
	 */
	abstract exchangeToken(code: string, state: string, redirectUri: string, callback: T): Promise<R>;

	/**
	 * Generate CSRF state token. Override if provider needs custom state generation.
	 */
	generateState(): string {
		return crypto.getRandomValues(new Uint8Array(16)).toHex();
	}

	#loginCancelledError(): AIError.LoginCancelledError {
		return new AIError.LoginCancelledError(`OAuth callback cancelled: ${this.ctrl.signal?.reason}`);
	}

	#throwIfCancelled(): void {
		if (this.ctrl.signal?.aborted) throw this.#loginCancelledError();
	}

	/**
	 * Execute the OAuth login flow.
	 */
	async login(): Promise<R> {
		const state = this.generateState();
		this.#throwIfCancelled();

		// Start callback server first to get actual redirect URI. Manual-only
		// flows never bind a server — the advertised redirect URI is fixed and
		// the user pastes the code/redirect URL back instead.
		const { server, redirectUri, launchUrl } = this.#manualInputOnly
			? { server: undefined, redirectUri: this.#buildRedirectUri(), launchUrl: undefined }
			: await this.#startCallbackServer(state);
		this.#activeRedirectUri = redirectUri;
		const receiverAbort = new AbortController();
		let receiver: NativeSchemeCallbackReceiver | undefined;
		let nativeCallback: Promise<CallbackResult> | undefined;

		try {
			this.#throwIfCancelled();
			if (this.#nativeScheme) {
				const redirect = new URL(redirectUri);
				if (redirect.protocol !== "http:" && redirect.protocol !== "https:") {
					try {
						receiver = await nativeSchemeCallback.createNativeSchemeCallbackReceiver(
							redirect.protocol.slice(0, -1),
							{ signal: this.ctrl.signal },
						);
					} catch (error) {
						this.#throwIfCancelled();
						this.#reportNativeWarning(
							"Native OAuth callback setup failed; paste the authorization code instead",
							error,
						);
					}
				}
			}
			this.#throwIfCancelled();

			// Attach rejection handling before invoking callbacks: onAuth and
			// onProgress are allowed to cancel synchronously, which aborts the
			// native waiter before #waitForCallback gets a chance to observe it.
			if (receiver) {
				nativeCallback = receiver
					.waitForCallback(receiverAbort.signal)
					.then(input => parseNativeCallback(input, redirectUri, state));
				void nativeCallback.catch(() => undefined);
			}

			// Generate auth URL with the ACTUAL redirect URI (may differ from expected if port was busy)
			const { url: authUrl, privateLaunchUrl, instructions } = await this.generateAuthUrl(state, redirectUri);
			this.#throwIfCancelled();
			if (privateLaunchUrl && (!launchUrl || this.#launchPath === LAUNCH_PATH)) {
				throw new AIError.ConfigurationError("A private OAuth launch URL is required for this authorization.");
			}

			// Publish the auth URL to the `/launch` route BEFORE handing it to
			// callers. `onAuth` immediately renders a UI that advertises the
			// launch URL as a copy target, so `/launch` must already resolve if
			// the user clicks/pastes it during the same render pass.
			this.#pendingAuthUrl = privateLaunchUrl ?? authUrl;

			// Notify controller that auth is ready
			this.ctrl.onAuth?.({ url: authUrl, launchUrl, instructions });
			this.#throwIfCancelled();
			this.ctrl.onProgress?.(
				receiver || !this.#manualInputOnly
					? "Waiting for you to finish in the browser…"
					: "Waiting for you to paste the address or code from your browser…",
			);
			this.#throwIfCancelled();

			let callback: T;
			try {
				callback = await this.#waitForCallback(state, nativeCallback as Promise<T> | undefined);
			} catch (error) {
				// UI escape handlers commonly abort the controller and reject the
				// active manual prompt in the same turn. Cancellation remains the
				// authoritative outcome regardless of which rejection wins the race.
				this.#throwIfCancelled();
				throw error;
			}
			this.#throwIfCancelled();

			receiverAbort.abort("OAuth callback received");
			await nativeCallback?.catch(() => undefined);
			this.ctrl.onProgress?.("Finishing sign-in…");
			this.#throwIfCancelled();

			return await this.exchangeToken(callback.code, state, redirectUri, callback);
		} finally {
			this.#pendingAuthUrl = undefined;
			this.#activeRedirectUri = undefined;
			receiverAbort.abort("OAuth login finished");
			await nativeCallback?.catch(() => undefined);
			if (receiver) {
				try {
					await receiver.dispose();
				} catch (error) {
					this.#reportNativeWarning(
						"Native OAuth callback cleanup failed; recovery information was retained",
						error,
					);
				}
			}
			server?.stop();
		}
	}

	/**
	 * Surface native callback failures without allowing reporting hooks to
	 * replace the login result they are meant to describe.
	 */
	#reportNativeWarning(message: string, error: unknown): void {
		const detail = error instanceof Error ? error.message : String(error);
		const warning = `${message}: ${detail}`;
		logger.warn(warning, { error });
		try {
			this.ctrl.onProgress?.(warning);
		} catch (progressError) {
			logger.warn("OAuth progress callback failed while reporting a native callback warning", {
				error: progressError,
			});
		}
	}

	#buildRedirectUri(): string {
		return this.redirectUri ?? `http://${this.callbackHostname}:${this.preferredPort}${this.callbackPath}`;
	}

	/**
	 * Start callback server, trying preferred port first, falling back to random.
	 * `launchUrl` is `undefined` when the caller configured `callbackPath` to
	 * collide with {@link LAUNCH_PATH} — the callback handler resolves the real
	 * callback in that case, so advertising a self-redirecting URL would be
	 * incorrect.
	 */
	async #startCallbackServer(
		expectedState: string,
	): Promise<{ server: CallbackServer; redirectUri: string; launchUrl: string | undefined }> {
		try {
			const server = this.#createServer(this.preferredPort, expectedState);
			// `preferredPort: 0` opts into a random port — read the actual bound
			// port from the server so both the redirect URI and launch URL point at
			// a reachable socket, not the sentinel.
			const actualPort = this.#resolveServerPort(server);
			const launchUrl = this.#launchUrlIfSafe(actualPort);
			if (this.redirectUri) {
				return { server, redirectUri: this.redirectUri, launchUrl };
			}
			const redirectUri = `http://${this.callbackHostname}:${actualPort}${this.callbackPath}`;
			return { server, redirectUri, launchUrl };
		} catch (cause) {
			const registered = this.#startOnRegisteredFallbackPort(expectedState);
			if (typeof registered === "object") return registered;
			const inUse =
				registered === undefined
					? `port ${this.preferredPort} is`
					: `ports ${this.preferredPort} and ${registered} are`;
			if (this.redirectUri) {
				throw new AIError.ConfigurationError(
					`OAuth callback ${inUse} in use, but oauth.redirectUri (${this.redirectUri}) requires this exact port. Free port ${this.preferredPort} (e.g. stop the process bound to it) and retry, or change oauth.redirectUri to point at an available port.`,
					{ cause },
				);
			}
			if (!this.allowPortFallback) {
				throw new AIError.ConfigurationError(
					`OAuth callback ${inUse} in use. The OAuth provider validates redirect URIs against its registered callback, so falling back to a random port would be rejected. Free port ${this.preferredPort} (e.g. stop the process bound to it) and retry, or set oauth.callbackPort/oauth.redirectUri to a port the provider has registered.`,
					{ cause },
				);
			}
			const server = this.#createServer(0, expectedState);
			const actualPort = this.#resolveServerPort(server);
			const redirectUri = `http://${this.callbackHostname}:${actualPort}${this.callbackPath}`;
			const launchUrl = this.#launchUrlIfSafe(actualPort);
			this.ctrl.onProgress?.(`Preferred port ${this.preferredPort} unavailable, using port ${actualPort}`);
			return { server, redirectUri, launchUrl };
		}
	}

	/**
	 * Read the numeric port a callback server bound to. `Bun.Server.port` is
	 * declared `number | undefined` because Unix-socket servers have no port,
	 * but every callback flow uses TCP; a missing port here indicates a
	 * configuration error rather than a fallback case.
	 */
	#resolveServerPort(server: CallbackServer): number {
		const port = server.port;
		if (typeof port !== "number") {
			throw new AIError.ConfigurationError(
				"OAuth callback server bound to a non-TCP endpoint; expected a numeric port. Check `oauth.callbackPort`/`oauth.redirectUri`.",
			);
		}
		return port;
	}

	/**
	 * Bind {@link fallbackPort}, a second port the authorization server has
	 * also registered for this client, after the preferred port turned out to
	 * be occupied. Returns `undefined` when no such port is configured, or the
	 * port number when it cannot be bound either, so the caller falls through
	 * to its regular in-use policy and names every port it tried.
	 */
	#startOnRegisteredFallbackPort(
		expectedState: string,
	): { server: CallbackServer; redirectUri: string; launchUrl: string | undefined } | number | undefined {
		const port = this.fallbackPort;
		if (port === undefined || port === this.preferredPort) return undefined;
		const redirectUri = this.#redirectUriForPort(port);
		if (redirectUri === undefined) return undefined;
		let server: CallbackServer;
		try {
			server = this.#createServer(port, expectedState);
		} catch {
			return port;
		}
		const actualPort = this.#resolveServerPort(server);
		this.ctrl.onProgress?.(`Preferred port ${this.preferredPort} unavailable, using registered port ${actualPort}`);
		return { server, redirectUri, launchUrl: this.#launchUrlIfSafe(actualPort) };
	}

	/**
	 * Redirect URI to advertise when the flow binds `port` instead of
	 * {@link preferredPort}: the configured URI with its port swapped, or the
	 * derived loopback URI when no exact URI was configured. `undefined` for a
	 * configured URI that is not a parseable `http:` URL: its port cannot be
	 * moved, so no registered fallback is possible.
	 */
	#redirectUriForPort(port: number): string | undefined {
		if (!this.redirectUri) return `http://${this.callbackHostname}:${port}${this.callbackPath}`;
		let parsed: URL;
		try {
			parsed = new URL(this.redirectUri);
		} catch {
			return undefined;
		}
		if (parsed.protocol !== "http:") return undefined;
		parsed.port = String(port);
		return parsed.toString();
	}

	/**
	 * Build the `/launch` URL served by the callback server bound to `port`, or
	 * `undefined` when it must not be advertised:
	 * - the configured `callbackPath` (or a `redirectUri` whose pathname
	 *   resolves to {@link LAUNCH_PATH}) would collide with the launch route;
	 * - the flow's `redirectUri` never returns to this loopback server: fixed
	 *   non-loopback hosts, or custom schemes like GitLab Duo's `vscode://`
	 *   URI — which `new URL` parses without complaint, so a scheme/host check
	 *   is required, not just the parse failure path. Advertising a localhost
	 *   `/launch` target for such flows misrepresents the callback endpoint
	 *   and hands remote users a URL that resolves nowhere.
	 * Kept short (~30 chars) so UIs can advertise it as a
	 * viewport-truncation-safe copy target for the full authorization URL.
	 */
	#launchUrlIfSafe(port: number): string | undefined {
		if (this.callbackPath === this.#launchPath) return undefined;
		if (this.redirectUri) {
			try {
				const parsed = new URL(this.redirectUri);
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
				if (parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") {
					return undefined;
				}
				if (parsed.pathname === this.#launchPath) return undefined;
			} catch {
				// A redirectUri even WHATWG URL cannot parse certainly does not
				// return to this server — never advertise a launch URL for it.
				return undefined;
			}
		}
		return `http://${this.callbackHostname}:${port}${this.#launchPath}`;
	}

	/**
	 * Create the HTTP listener(s) for the OAuth callback.
	 *
	 * `localhost` is not a single endpoint: it resolves to both
	 * {@link IPV4_LOOPBACK} and {@link IPV6_LOOPBACK}, and clients commonly try
	 * `::1` first. Binding only the IPv4 literal hands the authorization code to
	 * whatever holds the IPv6 loopback on the same port — a dev server on
	 * `*:3000` is the common case — which answers from its own routes while this
	 * flow waits out the full {@link DEFAULT_TIMEOUT}. Nothing detects it either:
	 * a specific-address bind coexists with another process's wildcard bind, so
	 * `Bun.serve` reports the port as free and the random-port fallback in
	 * {@link #startCallbackServer} never runs.
	 *
	 * Binding both loopback literals fixes the delivery rather than dodging it:
	 * the kernel routes a connection to the most specific matching bind, so our
	 * `::1` listener receives `localhost` traffic that would otherwise reach a
	 * process bound to the `::` wildcard. Both listeners answer the same routes,
	 * so which family the client resolves stops mattering.
	 *
	 * A genuine collision — another process on exactly this loopback address and
	 * port — still raises EADDRINUSE and reaches the caller's in-use policy. A
	 * host that cannot bind `::1` at all (IPv6 disabled, address unavailable) is
	 * not a collision: the IPv4 listener is the only reachable endpoint there, so
	 * it serves alone.
	 */
	#createServer(port: number, expectedState: string): CallbackServer {
		if (this.callbackHostname !== DEFAULT_HOSTNAME) {
			return this.#serve(this.callbackHostname, port, expectedState);
		}
		// A host with IPv6 disabled at the kernel exposes no `::1`, so the
		// companion bind cannot succeed there. Bun reports that failure with the
		// same generic "Is port X in use?" message it uses for a real collision
		// (oven-sh/bun#7187), which the catch below would misread — tearing down
		// the healthy IPv4 listener and, for a pinned port, throwing a bogus
		// "port in use" ConfigurationError. Detecting the missing stack up front
		// lets the IPv4 listener serve alone (issue #8814).
		const dualStack = ipv6LoopbackAvailable();
		for (let attempt = 0; ; attempt++) {
			const primary = this.#serve(IPV4_LOOPBACK, port, expectedState);
			const boundPort = primary.port;
			// A non-TCP endpoint has no port for the companion to target;
			// #resolveServerPort reports that case precisely.
			if (typeof boundPort !== "number") return primary;
			if (!dualStack) return primary;
			let companion: Bun.Server<unknown>;
			try {
				companion = this.#serve(IPV6_LOOPBACK, boundPort, expectedState);
			} catch (cause) {
				if (!isAddressInUse(cause)) return primary;
				void primary.stop(true);
				// A pinned port has no alternative, so surface it as in use and let
				// the caller apply its fallback or diagnostic policy. A random port
				// can just be redrawn, since only that one number clashed.
				if (port !== 0 || attempt >= IPV6_COMPANION_ATTEMPTS) throw cause;
				continue;
			}
			// One server to callers. The IPv4 listener stays authoritative for
			// `port` because the companion was bound to the port it resolved.
			return {
				get port() {
					return primary.port;
				},
				stop: (closeActiveConnections?: boolean) => {
					void companion.stop(closeActiveConnections);
					return primary.stop(closeActiveConnections);
				},
			};
		}
	}

	/** Bind one loopback listener serving the callback and launch routes. */
	#serve(hostname: string, port: number, expectedState: string): Bun.Server<unknown> {
		return Bun.serve({
			hostname,
			port,
			reusePort: false,
			fetch: req => this.#handleCallback(req, expectedState),
		});
	}

	/**
	 * Handle OAuth callback HTTP request. Two routes on the same loopback server:
	 * - `callbackPath` (default `/callback`) — the provider redirect target.
	 * - {@link LAUNCH_PATH} (`/launch`) — 302 to the pending authorization URL so
	 *   viewport-safe copy targets can survive TUI truncation.
	 *
	 * `callbackPath` wins any collision: an OMP config that pins the provider
	 * redirect at `/launch` (via `oauth.callbackPath` or a loopback
	 * `oauth.redirectUri`) must resolve the callback normally rather than
	 * self-redirect. `#startCallbackServer` also suppresses `launchUrl` in that
	 * case, so the launch route is never advertised when it would collide.
	 */
	#handleCallback(req: Request, expectedState: string): Response {
		const url = new URL(req.url);

		const redirectUri = this.#activeRedirectUri;
		if (this.#parseCallback && (!redirectUri || req.method !== "GET" || url.origin !== new URL(redirectUri).origin)) {
			return new Response(null, { status: 404, headers: this.#callbackHeaders });
		}
		if (url.pathname !== this.callbackPath) {
			if (url.pathname === this.#launchPath) {
				const pending = this.#pendingAuthUrl;
				if (!pending) {
					return new Response("OAuth launch URL is no longer active", {
						status: 503,
						headers: this.#callbackHeaders,
					});
				}
				return this.#callbackHeaders
					? new Response(null, { status: 302, headers: { ...this.#callbackHeaders, Location: pending } })
					: Response.redirect(pending, 302);
			}
			return new Response("Not Found", { status: 404, headers: this.#callbackHeaders });
		}

		if (this.#parseCallback && redirectUri) {
			try {
				const result = this.#parseCallback(req.url, redirectUri, expectedState, "browser");
				if (!result) return new Response("Invalid sign-in state.", { status: 400, headers: this.#callbackHeaders });
				const resolve = this.#callbackResolve;
				queueMicrotask(() => resolve?.(result));
				return new Response("Authorization received. Return to Oh My Pi to finish sign-in.", {
					headers: this.#callbackHeaders,
				});
			} catch (error) {
				const reject = this.#callbackReject;
				queueMicrotask(() => reject?.(error as Error));
				return new Response("Authorization failed. Return to Oh My Pi.", {
					status: 400,
					headers: this.#callbackHeaders,
				});
			}
		}

		const code = url.searchParams.get("code");
		const state = url.searchParams.get("state") || "";
		const error = url.searchParams.get("error") || "";
		const errorDescription = url.searchParams.get("error_description") || error;

		type OkState = { ok: true; code: string; state: string };
		type ErrorState = { ok?: false; error?: string; canceled?: true };
		let resultState: OkState | ErrorState;
		const genuine = !expectedState || stateMatches(state, expectedState);
		// The user declined the provider's consent screen: a choice, not a failure.
		const canceled = error === "access_denied" && genuine;

		if (error) {
			resultState = canceled
				? { ok: false, canceled: true, error: "Sign-in canceled. You can close this window." }
				: { ok: false, error: `Authorization failed: ${errorDescription}` };
		} else if (!code) {
			resultState = { ok: false, error: "Missing authorization code" };
		} else if (!genuine) {
			resultState = { ok: false, error: "State mismatch - possible CSRF attack" };
		} else {
			resultState = { ok: true, code, state };
		}

		if (resultState.ok) {
			const resolve = this.#callbackResolve;
			queueMicrotask(() => {
				resolve?.({ code: resultState.code, state: resultState.state } as T);
			});
		} else if (error && genuine) {
			// The redirect carries our state nonce, so it came from the genuine
			// authorization flow (e.g. the user denied the consent screen).
			// Surface the denial now instead of leaving the login waiting for
			// the 5-minute timeout. Errors WITHOUT the expected state stay
			// ignored — any local process can forge those (#4106).
			const reject = this.#callbackReject;
			const message = `Authorization failed: ${errorDescription}`;
			queueMicrotask(() => {
				reject?.(new AIError.OAuthError(message, { kind: "device-auth", code: error }));
			});
		}

		return new Response(
			(templateHtml as unknown as string).replaceAll("__OAUTH_STATE__", () => serializeCallbackState(resultState)),
			{
				status: resultState.ok || canceled ? 200 : 500,
				headers: { "Content-Type": "text/html" },
			},
		);
	}

	/**
	 * Wait for OAuth callback or manual input (whichever comes first).
	 */
	#waitForCallback(expectedState: string, nativeCallback?: Promise<T>): Promise<T> {
		const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
		const settledSignal = new AbortController();
		const signals = this.ctrl.signal
			? [this.ctrl.signal, timeoutSignal, settledSignal.signal]
			: [timeoutSignal, settledSignal.signal];
		const signal = AbortSignal.any(signals);
		if (signal.aborted) return Promise.reject(this.#loginCancelledError());

		const callback = Promise.withResolvers<T>();
		this.#callbackResolve = callback.resolve;
		this.#callbackReject = callback.reject;

		signal.addEventListener(
			"abort",
			() => {
				this.#callbackResolve = undefined;
				this.#callbackReject = undefined;
				callback.reject(
					timeoutSignal.aborted && this.#timeoutError
						? this.#timeoutError()
						: new AIError.LoginCancelledError(`OAuth callback cancelled: ${signal.reason}`),
				);
			},
			{ once: true },
		);
		const callbackPromise = callback.promise;

		const candidates = [callbackPromise];
		if (nativeCallback) candidates.push(nativeCallback);
		if (this.ctrl.onManualCodeInput) {
			const requestManualInput = this.ctrl.onManualCodeInput;
			const manualPromise = (async (): Promise<T> => {
				while (true) {
					const result = await Promise.race([
						callbackPromise,
						requestManualInput(signal, this.#manualInputHint).then((input): T | null | undefined => {
							if (input === undefined) return undefined;
							if (this.#parseCallback)
								return this.#parseCallback(input, this.#activeRedirectUri!, expectedState, "manual");
							const parsed = parseCallbackInput(input);
							// A pasted redirect with our state and an `error` (consent denied on a
							// remote host) ends the login like the HTTP callback; others are ignored.
							if (parsed.error && (!expectedState || stateMatches(parsed.state ?? "", expectedState))) {
								throw new AIError.OAuthError(`Authorization failed: ${parsed.error}`, {
									kind: "device-auth",
									code: parsed.error,
								});
							}
							if (!parsed.code) return null;
							if (expectedState && parsed.state && !stateMatches(parsed.state, expectedState)) return null;
							return { code: parsed.code, state: parsed.state ?? "" } as T;
						}),
					]);
					if (result === undefined) {
						if (this.#manualInputOnly && !nativeCallback) throw new AIError.LoginCancelledError();
						return callbackPromise;
					}
					if (result) return result;
				}
			})();
			candidates.push(manualPromise);
		}

		return Promise.race(candidates).finally(() => {
			this.#callbackResolve = undefined;
			this.#callbackReject = undefined;
			settledSignal.abort("OAuth callback settled");
		});
	}
}

/**
 * Parse a redirect URL or code string to extract code, state, and the
 * authorization server's `error` (a denied consent arrives without a code).
 */
export function parseCallbackInput(input: string): { code?: string; state?: string; error?: string } {
	const value = input.trim();
	if (!value) return {};

	const fromParams = (params: URLSearchParams) => ({
		code: params.get("code") ?? undefined,
		state: params.get("state") ?? undefined,
		error: params.get("error") ?? undefined,
	});
	try {
		return fromParams(new URL(value).searchParams);
	} catch {
		// Not a URL - check for query string format
	}

	if (value.includes("code=") || value.includes("error=")) {
		return fromParams(new URLSearchParams(value.replace(/^[?#]/, "")));
	}

	// Assume raw code, possibly with state after #
	const [code, state] = value.split("#", 2);
	return { code, state };
}
