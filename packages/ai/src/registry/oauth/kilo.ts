/**
 * Kilo Gateway sign-in through UTS (the pre-registered third-party OAuth
 * contract). Local desktop login is loopback PKCE on 127.0.0.1 with an
 * OS-assigned port; SSH/CI/headless hosts use RFC 8628 device authorization.
 * Tokens come only from `issued_tokens[]` entries matched by exact scope,
 * audience and token type — never the top-level `access_token`.
 */
import { type } from "@oh-my-pi/omptype";
import { REMOTE_REFRESH_SENTINEL } from "../../auth/types";
import * as AIError from "../../error";
import type { OAuthErrorOptions } from "../../error/oauth";
import type { FetchImpl } from "../../types";
import { getRetryAfterMsFromHeaders } from "../../utils/retry-after";
import { decodeJwtPayload } from "../engine/common";
import { OAuthCallbackFlow } from "./callback-server";
import { pollOAuthDeviceCodeFlow } from "./device-code";
import { generatePKCE } from "./pkce";
import type { SignOutOptions } from "../hooks/types";
import type { OAuthController, OAuthCredentials } from "./types";

const KILO_UTS_ISSUER = "https://uts.kiloapps.io";
const KILO_GATEWAY_BASE_URL = "https://ai-gateway.kilo.ai/api/v1";
const KILO_CLIENT_ID = "https://uts.kiloapps.io/oauth/clients/omp";
export const KILO_MANAGE_URL = "https://uts.kiloapps.io/signin/apps";
const KILO_DEVICE_PAGE_URL = `${KILO_UTS_ISSUER}/device`;
const INFERENCE_SCOPE = "kilo-gateway:inference";
const PROFILE_SCOPE = "kilo-gateway:profile.read";
const REQUESTED_SCOPES = `${INFERENCE_SCOPE} ${PROFILE_SCOPE}`;
const DEFAULT_REFRESH_RETRY_AFTER_MS = 30_000;

const issuedTokenSchema = type({
	access_token: "string",
	"token_type?": "string",
	"scope?": "string",
	"audience?": "string",
	"expires_in?": "number",
});
const tokenResponseSchema = type({
	issued_tokens: issuedTokenSchema.array(),
	"access_token?": "string",
	"token_type?": "string",
	"scope?": "string",
	"expires_in?": "number",
	"refresh_token?": "string",
	"refresh_token_expires_in?": "number.integer",
});
const deviceAuthorizationSchema = type({
	device_code: "string",
	user_code: "string",
	"verification_uri?": "string",
	"verification_uri_complete?": "string",
	expires_in: "number",
	"interval?": "number",
});
const oauthErrorSchema = type({
	"error?": "string",
	"error_description?": "string",
});
const profileOrganizationSchema = type({
	id: "string",
	name: "string",
});
const profileSchema = type({
	account: {
		id: "string",
		"name?": "string | null",
		"email?": "string | null",
	},
	"organization?": profileOrganizationSchema.or("null"),
	balance: {
		credits: "number",
		isDepleted: "boolean",
	},
});

type IssuedToken = typeof issuedTokenSchema.infer;

function oauthProblem(message: string, options: OAuthErrorOptions = {}): AIError.OAuthError {
	return new AIError.OAuthError(message, { provider: "kilo", ...options });
}

function retryAfterMsFrom(response: Response): number {
	const parsed = getRetryAfterMsFromHeaders(response.headers);
	if (parsed !== undefined) return parsed;
	// The central parser drops a zero delay; a provider `Retry-After: 0`
	// still means "retry now" rather than the default window.
	if (response.headers.get("Retry-After")?.trim() === "0") return 0;
	return DEFAULT_REFRESH_RETRY_AFTER_MS;
}

const kiloClaimsSchema = type({
	sub: "string",
	"org?": "string",
	"email?": "string",
	"exp?": "number",
});

interface KiloClaims {
	sub: string;
	org?: string;
	email?: string;
	expSeconds?: number;
}

function decodeKiloClaims(accessToken: string): KiloClaims | undefined {
	// Identity hints from the TLS token response only: decode without
	// verification and validate the payload shape; never trust it beyond that.
	const raw = decodeJwtPayload(accessToken);
	if (raw === null) return undefined;
	const payload = kiloClaimsSchema(raw);
	if (payload instanceof type.errors || payload.sub.length === 0) return undefined;
	return {
		sub: payload.sub,
		org: payload.org !== undefined && payload.org.length > 0 ? payload.org : undefined,
		email: payload.email !== undefined && payload.email.length > 0 ? payload.email : undefined,
		expSeconds: payload.exp,
	};
}

async function readJson(response: Response): Promise<unknown> {
	try {
		return await response.json();
	} catch (cause) {
		// A SyntaxError means the endpoint sent malformed JSON; any other
		// rejection is a body-read transport failure (reset, abort) and must
		// stay non-definitive so a saved login is not disabled by it.
		const malformed = cause instanceof SyntaxError;
		throw oauthProblem(
			malformed ? "Kilo token endpoint returned malformed JSON" : "Kilo token endpoint response could not be read",
			{
				kind: "validation",
				definitive: malformed,
				cause,
			},
		);
	}
}

function schemaMalformed(what: string): AIError.OAuthError {
	return oauthProblem(`Kilo ${what} response failed validation`, { kind: "validation", definitive: true });
}

function selectIssuedToken(tokens: readonly IssuedToken[], scope: string): IssuedToken | undefined {
	const matches = tokens.filter(
		token => token.scope === scope && token.audience === "kilo-gateway" && token.token_type === "Bearer",
	);
	return matches.length === 1 ? matches[0] : undefined;
}

/** Enrich identity labels from the profile token once at login; any mismatch or outage falls back to JWT claims. */
async function enrichFromProfile(
	base: { accountId: string; orgId?: string; email?: string; orgName?: string },
	profileToken: IssuedToken | undefined,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
): Promise<{ email?: string; orgName?: string }> {
	if (!profileToken) return { email: base.email };
	try {
		// Optional enrichment gets its own short deadline; only caller
		// cancellation (checked in the catch) is terminal.
		const profileSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000);
		const response = await fetchImpl(`${KILO_GATEWAY_BASE_URL}/profile`, {
			headers: { Authorization: `Bearer ${profileToken.access_token}`, Accept: "application/json" },
			redirect: "manual",
			signal: profileSignal,
		});
		if (!response.ok) return { email: base.email };
		const raw = await response.json().catch(() => undefined);
		const profile = profileSchema(raw);
		if (profile instanceof type.errors) return { email: base.email };
		if (profile.account.id !== base.accountId) return { email: base.email };
		if ((profile.organization?.id ?? undefined) !== (base.orgId ?? undefined)) return { email: base.email };
		return {
			email: profile.account.email ?? base.email,
			orgName: profile.organization?.name,
		};
	} catch (error) {
		// Caller cancellation is not an optional profile outage: a cancelled
		// login must never fall back to JWT labels and persist an account.
		if (signal?.aborted) throw error;
		return { email: base.email };
	}
}

async function credentialsFromTokenResponse(
	raw: unknown,
	fetchImpl: FetchImpl,
	options: {
		enrichProfile?: boolean;
		signal?: AbortSignal;
		stored?: OAuthCredentials;
		/** The refresh token just posted; a response repeating it proves no rotation. */
		postedRefreshToken?: string;
	} = {},
): Promise<OAuthCredentials> {
	// Capture receipt before parsing or optional profile enrichment so a
	// slow profile cannot extend the recorded bearer lifetime.
	const receivedAtMs = Date.now();
	const parsed = tokenResponseSchema(raw);
	if (parsed instanceof type.errors) throw schemaMalformed("token");
	if (parsed.refresh_token_expires_in !== undefined && !(parsed.refresh_token_expires_in > 0)) {
		throw schemaMalformed("token");
	}
	const inference = selectIssuedToken(parsed.issued_tokens, INFERENCE_SCOPE);
	if (!inference) {
		throw oauthProblem("Kilo token response has no unique kilo-gateway:inference bearer", {
			kind: "validation",
			definitive: true,
		});
	}
	if (!parsed.refresh_token) {
		throw oauthProblem("Kilo token response is missing a refresh token", {
			kind: "validation",
			definitive: true,
		});
	}
	if (options.postedRefreshToken !== undefined && parsed.refresh_token === options.postedRefreshToken) {
		// UTS rotates refresh tokens, so a repeated token is an unexpected transient response, not a dead grant.
		throw oauthProblem("Kilo refresh returned the same refresh token that was posted; refusing to save it", {
			kind: "validation",
			definitive: false,
		});
	}
	const claims = decodeKiloClaims(inference.access_token);
	if (!claims) {
		throw oauthProblem("Kilo access token is missing its account claim", {
			kind: "validation",
			definitive: true,
		});
	}
	const stored = options.stored;
	if (stored?.accountId !== undefined && stored.accountId !== claims.sub) {
		throw oauthProblem("Kilo refresh returned a different account; refusing to rebind the login", {
			kind: "validation",
			definitive: true,
		});
	}
	if (stored !== undefined && (stored.orgId ?? undefined) !== (claims.org ?? undefined)) {
		throw oauthProblem("Kilo refresh returned a different organization; refusing to rebind the login", {
			kind: "validation",
			definitive: true,
		});
	}
	const profileToken = selectIssuedToken(parsed.issued_tokens, PROFILE_SCOPE);
	const labels = options.enrichProfile
		? await enrichFromProfile(
				{ accountId: claims.sub, orgId: claims.org, email: claims.email },
				profileToken,
				fetchImpl,
				options.signal,
			)
		: { email: claims.email, orgName: stored?.orgName };
	options.signal?.throwIfAborted();
	// Expiry is the earlier valid deadline: receipt plus `expires_in`, capped
	// by the JWT `exp`. Missing or already-expired deadlines are unusable.
	const deadlines: number[] = [];
	if (typeof inference.expires_in === "number" && inference.expires_in > 0) {
		deadlines.push(receivedAtMs + inference.expires_in * 1000);
	}
	if (claims.expSeconds !== undefined && claims.expSeconds > 0) {
		deadlines.push(claims.expSeconds * 1000);
	}
	const expires = deadlines.length > 0 ? Math.min(...deadlines) : undefined;
	if (expires === undefined || expires <= receivedAtMs) {
		throw oauthProblem("Kilo token response has no usable expiry", { kind: "validation", definitive: true });
	}
	const grantedScopes = [INFERENCE_SCOPE, ...(profileToken ? [PROFILE_SCOPE] : [])];
	return {
		// Deliberately no `refreshExpires`: UTS enforces a sliding idle expiry
		// (with a hard ceiling) server-side, so recording the initial login's
		// deadline would let `mergeRefreshedCredential` clamp every later
		// rotation to that first timestamp. The field is still validated
		// above (positive integer when present) as part of the token schema.
		refresh: parsed.refresh_token,
		access: inference.access_token,
		expires,
		accountId: claims.sub,
		...(claims.org !== undefined ? { orgId: claims.org } : {}),
		...(labels.email !== undefined ? { email: labels.email } : {}),
		...(labels.orgName !== undefined ? { orgName: labels.orgName } : {}),
		scope: grantedScopes.join(" "),
	};
}

async function postForm(
	fetchImpl: FetchImpl,
	url: string,
	params: URLSearchParams,
	signal?: AbortSignal,
): Promise<Response> {
	return fetchImpl(url, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
		body: params.toString(),
		redirect: "manual",
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
	});
}

async function errorCodeOf(response: Response): Promise<string | undefined> {
	const raw = await response.json().catch(() => undefined);
	if (raw === undefined) return undefined;
	const validated = oauthErrorSchema(raw);
	if (validated instanceof type.errors) return undefined;
	return validated.error;
}

function isHeadlessEnvironment(): boolean {
	const env = process.env;
	if (env.SSH_CONNECTION || env.SSH_TTY || env.CI) return true;
	return process.platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY;
}

function isBindFailure(error: unknown): boolean {
	const code = (error as { code?: unknown } | null | undefined)?.code;
	return code === "EADDRINUSE" || code === "EACCES" || code === "EADDRNOTAVAIL";
}

class KiloCallbackFlow extends OAuthCallbackFlow {
	#verifier: string | undefined;
	#challenge: string | undefined;

	constructor(ctrl: OAuthController) {
		super(ctrl, {
			preferredPort: 0,
			callbackHostname: "127.0.0.1",
			callbackPath: "/callback",
			expectedIssuer: KILO_UTS_ISSUER,
		});
	}

	override async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string }> {
		if (this.#challenge === undefined) {
			const pkce = await generatePKCE();
			this.#verifier = pkce.verifier;
			this.#challenge = pkce.challenge;
		}
		const url = new URL(`${KILO_UTS_ISSUER}/authorize`);
		url.searchParams.set("client_id", KILO_CLIENT_ID);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("scope", REQUESTED_SCOPES);
		url.searchParams.set("state", state);
		url.searchParams.set("code_challenge", this.#challenge);
		url.searchParams.set("code_challenge_method", "S256");
		return { url: url.toString() };
	}

	override async exchangeToken(code: string, _state: string, redirectUri: string): Promise<OAuthCredentials> {
		const fetchImpl = this.ctrl.fetch ?? fetch;
		const params = new URLSearchParams({
			grant_type: "authorization_code",
			code,
			redirect_uri: redirectUri,
			client_id: KILO_CLIENT_ID,
		});
		if (this.#verifier !== undefined) params.set("code_verifier", this.#verifier);
		let response: Response;
		try {
			response = await postForm(fetchImpl, `${KILO_UTS_ISSUER}/token`, params, this.ctrl.signal);
		} catch (cause) {
			if (this.ctrl.signal?.aborted) throw cause;
			throw oauthProblem("Kilo token exchange outcome is unknown (lost response); sign in again", {
				kind: "token-exchange",
				definitive: true,
				cause,
			});
		}
		if (response.status >= 300 && response.status < 400) {
			throw oauthProblem("Kilo token endpoint redirected; refusing to follow", {
				kind: "token-exchange",
				status: response.status,
				definitive: true,
			});
		}
		if (!response.ok) {
			const codeValue = await errorCodeOf(response);
			throw oauthProblem(`Kilo token exchange failed: ${codeValue ?? response.status}`, {
				kind: "token-exchange",
				status: response.status,
				code: codeValue,
				definitive: true,
			});
		}
		const raw = await readJson(response);
		return credentialsFromTokenResponse(raw, fetchImpl, {
			enrichProfile: true,
			signal: this.ctrl.signal,
		});
	}
}

async function loginKiloDevice(callbacks: OAuthController): Promise<OAuthCredentials> {
	const fetchImpl = callbacks.fetch ?? fetch;
	let initiated: Response;
	try {
		initiated = await postForm(
			fetchImpl,
			`${KILO_UTS_ISSUER}/device_authorization`,
			new URLSearchParams({ client_id: KILO_CLIENT_ID, scope: REQUESTED_SCOPES }),
			callbacks.signal,
		);
	} catch (cause) {
		if (callbacks.signal?.aborted) throw cause;
		throw oauthProblem("Failed to start Kilo device authorization", { kind: "device-auth", cause });
	}
	if (!initiated.ok) {
		throw oauthProblem(`Failed to initiate Kilo device authorization: ${initiated.status}`, {
			kind: "device-auth",
			status: initiated.status,
		});
	}
	const raw = await readJson(initiated);
	const device = deviceAuthorizationSchema(raw);
	if (device instanceof type.errors) throw schemaMalformed("device authorization");
	if (!device.device_code || !device.user_code || !(device.expires_in > 0)) {
		throw oauthProblem("Kilo device authorization response missing required fields", {
			kind: "validation",
			definitive: true,
		});
	}
	// Pin the fixed UTS device page (anti-phishing) instead of server-supplied URLs.
	callbacks.onAuth?.({ url: KILO_DEVICE_PAGE_URL, instructions: `Enter code: ${device.user_code}` });

	return pollOAuthDeviceCodeFlow<OAuthCredentials>({
		intervalSeconds: device.interval ?? 5,
		expiresInSeconds: device.expires_in,
		signal: callbacks.signal,
		waitBeforeFirstPoll: true,
		poll: async signal => {
			let response: Response;
			try {
				response = await postForm(
					fetchImpl,
					`${KILO_UTS_ISSUER}/token`,
					new URLSearchParams({
						grant_type: "urn:ietf:params:oauth:grant-type:device_code",
						device_code: device.device_code,
						client_id: KILO_CLIENT_ID,
					}),
					signal,
				);
			} catch (cause) {
				if (callbacks.signal?.aborted || signal?.aborted) throw cause;
				// Transient transport blip: keep polling until the device-code deadline.
				return { status: "pending" as const };
			}
			if (response.ok) {
				const body = await readJson(response);
				// The token exchange already succeeded: profile enrichment runs
				// under the caller's signal only, never the device-code expiry
				// signal, so a slow `/profile` near the deadline cannot abort
				// and discard valid tokens. Caller cancellation still applies.
				return {
					status: "complete" as const,
					value: await credentialsFromTokenResponse(body, fetchImpl, {
						enrichProfile: true,
						signal: callbacks.signal,
					}),
				};
			}
			if (response.status >= 300 && response.status < 400) {
				return { status: "failed" as const, message: "Kilo device authorization failed: unexpected redirect" };
			}
			if (response.status >= 500) {
				// Transient server blip: keep polling until the device-code deadline.
				return { status: "pending" as const };
			}
			const codeValue = await errorCodeOf(response);
			if (codeValue === "authorization_pending" && response.status === 400) return { status: "pending" as const };
			if (
				codeValue === "slow_down" &&
				(response.status === 400 || response.status === 428 || response.status === 429)
			) {
				return { status: "slow_down" as const };
			}
			if (codeValue === "access_denied") return { status: "failed" as const, message: "Authorization was denied" };
			if (codeValue === "expired_token")
				return { status: "failed" as const, message: "Authorization code expired. Please try again." };
			return {
				status: "failed" as const,
				message: `Kilo device authorization failed: ${codeValue ?? response.status}`,
			};
		},
	});
}

export async function loginKilo(callbacks: OAuthController): Promise<OAuthCredentials> {
	if (isHeadlessEnvironment()) return loginKiloDevice(callbacks);
	let advertised = false;
	const ctrl: OAuthController = {
		...callbacks,
		onAuth: info => {
			advertised = true;
			callbacks.onAuth?.(info);
		},
	};
	try {
		return await new KiloCallbackFlow(ctrl).login();
	} catch (error) {
		// Loopback bind failure before the auth URL was advertised: fall back to
		// the device flow. After advertising, never fall back (denial, cancel
		// and exchange outcomes are terminal for this attempt).
		if (!advertised && !callbacks.signal?.aborted && isBindFailure(error)) {
			callbacks.onProgress?.(
				"Local callback unavailable (bind failed); falling back to device-code sign-in. If the browser cannot reach this machine, run `omp login kilo` there.",
			);
			return loginKiloDevice(callbacks);
		}
		throw error;
	}
}

export async function refreshKiloToken(credentials: OAuthCredentials, signal?: AbortSignal): Promise<OAuthCredentials> {
	const fetchImpl: FetchImpl = fetch;
	const storedRefresh = credentials.refresh;
	if (!storedRefresh || storedRefresh === REMOTE_REFRESH_SENTINEL) {
		throw oauthProblem("Kilo login has no UTS refresh token (legacy login); run `omp login kilo` to sign in again", {
			kind: "token-refresh",
			definitive: true,
		});
	}
	let response: Response;
	try {
		response = await postForm(
			fetchImpl,
			`${KILO_UTS_ISSUER}/token`,
			new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: storedRefresh,
				client_id: KILO_CLIENT_ID,
			}),
			signal,
		);
	} catch (cause) {
		if (signal?.aborted) throw cause;
		throw oauthProblem("Kilo refresh outcome is unknown (lost response); sign in again", {
			kind: "token-refresh",
			definitive: false,
			cause,
		});
	}
	if (response.status >= 300 && response.status < 400) {
		throw oauthProblem("Kilo token endpoint redirected; refusing to follow", {
			kind: "token-refresh",
			status: response.status,
			definitive: true,
		});
	}
	if (!response.ok) {
		const codeValue = await errorCodeOf(response);
		if (response.status === 429 && codeValue === "temporarily_unavailable") {
			throw oauthProblem(
				`Kilo refresh failed: temporarily_unavailable; retry after ${Math.ceil(retryAfterMsFrom(response) / 1000)}s`,
				{ kind: "token-refresh", status: response.status, code: codeValue, definitive: false },
			);
		}
		const definitive =
			(response.status === 400 || response.status === 401) &&
			(codeValue === "invalid_grant" || codeValue === "invalid_client" || codeValue === "unauthorized_client");
		throw oauthProblem(`Kilo refresh failed: ${codeValue ?? response.status}`, {
			kind: "token-refresh",
			status: response.status,
			code: codeValue,
			definitive,
		});
	}
	const raw = await readJson(response);
	return credentialsFromTokenResponse(raw, fetchImpl, {
		stored: credentials,
		signal,
		postedRefreshToken: storedRefresh,
	});
}

export async function signOutKilo(credentials: OAuthCredentials, options: SignOutOptions = {}): Promise<void> {
	const storedRefresh = credentials.refresh;
	// Refresh-less legacy logins hold no UTS grant and are removed locally only.
	if (!storedRefresh) return;
	// Broker-redacted rows carry only the sentinel here; the authoritative
	// grant lives on the broker host, so this client cannot revoke it. Fail
	// loudly (the caller still removes the row and surfaces `signOutError`)
	// instead of silently reporting Disconnect as a successful revocation.
	if (storedRefresh === REMOTE_REFRESH_SENTINEL) {
		throw oauthProblem(
			`Kilo grant is stored on the auth broker, so this client cannot revoke it remotely. Revoke access at ${KILO_MANAGE_URL}.`,
			{ kind: "configuration" },
		);
	}
	const fetchImpl: FetchImpl = fetch;
	let response: Response;
	try {
		response = await postForm(
			fetchImpl,
			`${KILO_UTS_ISSUER}/revoke`,
			new URLSearchParams({
				client_id: KILO_CLIENT_ID,
				token: storedRefresh,
				token_type_hint: "refresh_token",
			}),
			options.signal,
		);
	} catch (cause) {
		if (options.signal?.aborted) throw cause;
		throw oauthProblem(
			`Kilo sign-out could not revoke the login upstream (${cause instanceof Error ? cause.message : String(cause)}). Visit ${KILO_MANAGE_URL} to revoke it there.`,
			{ kind: "configuration", cause },
		);
	}
	if (!response.ok) {
		throw oauthProblem(
			`Kilo sign-out could not revoke the login upstream (HTTP ${response.status}). Visit ${KILO_MANAGE_URL} to revoke it there.`,
			{ kind: "configuration", status: response.status },
		);
	}
}
