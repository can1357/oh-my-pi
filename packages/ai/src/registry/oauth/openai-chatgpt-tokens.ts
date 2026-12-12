import { fetchWithRetry, isRecord } from "@oh-my-pi/pi-utils";
import { createLocalJWKSet, decodeJwt, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from "jose";
import { readBoundedJson } from "@oh-my-pi/pi-utils/bounded-json";
import * as AIError from "../../error";
import type { OAuthController, OAuthCredentials } from "./types";

export const PROVIDER_ID = "openai-chatgpt";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const RESOURCE = "https://api.openai.com/v1";
export const AUTH_ISSUER = "https://auth.openai.com";
const REQUIRED_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const REQUESTED_SCOPE = `openid profile email offline_access resource.invoke ${REQUIRED_PLAN_SCOPE}`;

const DISCOVERY_URL = `${AUTH_ISSUER}/.well-known/openid-configuration`;
const TOKEN_URL = `${AUTH_ISSUER}/api/accounts/oauth/token`;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

type RequestContext = Pick<OAuthController, "signal" | "fetch">;
type EndpointName = "jwks_uri" | "revocation_endpoint";
type TokenGrant = "token-exchange" | "token-refresh";
const FORM_HEADERS = { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" };

export type ChatGPTCredentials = OAuthCredentials & {
	clientId: string;
	issuer: string;
	subject: string;
	scope: string;
	idToken?: string;
};

function oauthError(message: string, options: AIError.OAuthErrorOptions = {}): AIError.OAuthError {
	return new AIError.OAuthError(message, { provider: PROVIDER_ID, ...options });
}

function requestSignal(signal?: AbortSignal): AbortSignal {
	return signal
		? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
		: AbortSignal.timeout(REQUEST_TIMEOUT_MS);
}

async function request(
	url: string,
	init: RequestInit,
	ctx: RequestContext,
	rotatingRefresh = false,
): Promise<Response> {
	const signal = requestSignal(ctx.signal);
	let response: Response;
	try {
		response = await (ctx.fetch ?? fetch)(url, { ...init, redirect: "error", signal });
	} catch {
		if (rotatingRefresh) {
			throw oauthError("ChatGPT session could not be recovered after refresh. Sign in again.", {
				kind: "token-refresh",
				definitive: true,
			});
		}
		if (ctx.signal?.aborted) throw new AIError.LoginCancelledError("OpenAI OAuth request was cancelled.");
		throw oauthError("OpenAI OAuth request failed.", {
			kind: signal.aborted ? "timeout" : "polling",
			definitive: false,
		});
	}
	if (response.status === 408 || response.status === 429 || response.status >= 500) {
		void response.body?.cancel().catch(() => {});
		throw oauthError(`OpenAI OAuth request temporarily failed (${response.status}).`, {
			kind: "polling",
			status: response.status,
			definitive: false,
		});
	}
	return response;
}

async function readObject(response: Response): Promise<Record<string, unknown> | undefined> {
	const value = await readBoundedJson(response, MAX_RESPONSE_BYTES).catch(() => undefined);
	return isRecord(value) ? value : undefined;
}

async function discoverEndpoint(name: EndpointName, ctx: RequestContext): Promise<URL> {
	const response = await request(DISCOVERY_URL, { headers: { Accept: "application/json" } }, ctx);
	const body = await readObject(response);
	if (response.status !== 200 || body?.issuer !== AUTH_ISSUER) {
		throw oauthError("OpenAI OIDC discovery failed.", { kind: "discovery", status: response.status });
	}
	const value = body[name];
	const url = typeof value === "string" ? URL.parse(value) : null;
	if (!url || url.origin !== AUTH_ISSUER || url.username || url.password || url.hash || url.protocol !== "https:") {
		throw oauthError(`OpenAI discovery has an untrusted ${name}.`, { kind: "discovery" });
	}
	return url;
}

function requiredString(body: Record<string, unknown>, field: string): string {
	const value = body[field];
	if (typeof value !== "string" || !value.trim())
		throw oauthError(`OpenAI token response is missing ${field}`, { kind: "validation" });
	return value;
}

function entitlement(scope: string, definitive = false): void {
	const granted = scope.trim().split(/\s+/);
	if (!granted.includes("resource.invoke") || !granted.includes(REQUIRED_PLAN_SCOPE)) {
		throw oauthError("ChatGPT subscription access was not granted. Sign in again and allow ChatGPT plan usage.", {
			kind: "entitlement",
			definitive,
		});
	}
}

function retainedNonce(token: string | undefined): string | undefined {
	if (!token) return undefined;
	try {
		// This is the previously verified token, used only to compare a refresh nonce if returned.
		const nonce = decodeJwt(token).nonce;
		return typeof nonce === "string" ? nonce : undefined;
	} catch {
		return undefined;
	}
}

type IdTokenVerification = { keys: JWTVerifyGetKey };

/** A rotating successor whose grant succeeded but whose ID token could not yet be verified. */
export class ChatGPTPendingVerificationError extends AIError.OAuthError {
	readonly #credential: ChatGPTCredentials;

	constructor(credential: ChatGPTCredentials, cause: AIError.OAuthError) {
		super("OpenAI ID token verification is temporarily unavailable.", {
			provider: PROVIDER_ID,
			kind: cause.kind,
			status: cause.status,
			definitive: false,
			cause,
		});
		this.#credential = credential;
	}

	get credential(): ChatGPTCredentials {
		return this.#credential;
	}
}

async function prepareIdTokenVerification(ctx: RequestContext): Promise<IdTokenVerification> {
	const url = await discoverEndpoint("jwks_uri", ctx);
	let keys: JWTVerifyGetKey | undefined;
	return {
		keys: async (header, token) => {
			if (!keys) {
				try {
					const response = await request(url.href, { headers: { Accept: "application/json" } }, ctx);
					if (response.status !== 200) throw new Error("JWKS request failed");
					const body = await readObject(response);
					if (!body || !Array.isArray(body.keys) || !body.keys.every(isRecord)) {
						throw new Error("Invalid JWKS");
					}
					keys = createLocalJWKSet(body as unknown as JSONWebKeySet);
				} catch (error) {
					if (error instanceof AIError.OAuthError && (error.kind === "polling" || error.kind === "timeout")) {
						throw error;
					}
					throw oauthError("OpenAI ID token verification is temporarily unavailable.", {
						kind: "polling",
						definitive: false,
					});
				}
			}
			return keys(header, token);
		},
	};
}

async function validateIdToken(
	token: string,
	clientId: string,
	verification: IdTokenVerification,
	attempt: { nonce: string } | { prior: ChatGPTCredentials; receivedAt?: number },
): Promise<{ subject: string; email?: string }> {
	try {
		const { payload } = await jwtVerify(token, verification.keys, {
			issuer: AUTH_ISSUER,
			audience: clientId,
			algorithms: ["RS256"],
			requiredClaims: ["exp", "sub"],
			currentDate: "prior" in attempt && attempt.receivedAt !== undefined ? new Date(attempt.receivedAt) : undefined,
		});
		if (
			(payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) &&
			payload.azp !== clientId
		)
			throw new Error();
		if ("nonce" in attempt) {
			if (payload.nonce !== attempt.nonce) throw new Error();
		} else if (
			payload.nonce !== undefined &&
			(typeof payload.nonce !== "string" || payload.nonce !== retainedNonce(attempt.prior.idToken))
		) {
			throw new Error();
		}
		if (!payload.sub?.trim()) throw new Error();
		return {
			subject: payload.sub,
			email:
				typeof payload.email === "string" && payload.email_verified === true
					? payload.email.trim() || undefined
					: undefined,
		};
	} catch (error) {
		if (error instanceof AIError.OAuthError || error instanceof AIError.LoginCancelledError) throw error;
		throw oauthError("OpenAI ID token validation failed.", {
			kind: "validation",
			definitive: "prior" in attempt,
		});
	}
}

async function tokenRequest(
	body: URLSearchParams,
	ctx: RequestContext,
	kind: TokenGrant,
): Promise<{ data: Record<string, unknown>; receivedAt: number }> {
	// Neither authorization codes nor rotating refresh tokens can be replayed safely after a lost response.
	const response = await request(
		TOKEN_URL,
		{ method: "POST", headers: FORM_HEADERS, body },
		ctx,
		kind === "token-refresh",
	);
	const data = await readObject(response);
	const receivedAt = Date.now();
	if (!response.ok) {
		const code = response.status === 400 && data?.error === "invalid_grant" ? "invalid_grant" : undefined;
		throw oauthError(
			kind === "token-refresh" && code
				? "ChatGPT session is no longer renewable. Sign in again."
				: `OpenAI token request failed (${response.status}).`,
			{ kind, status: response.status, code, definitive: kind === "token-refresh" && code !== undefined },
		);
	}
	if (!data) {
		throw oauthError(
			kind === "token-refresh"
				? "ChatGPT session could not be recovered after refresh. Sign in again."
				: "OpenAI returned an invalid token response.",
			{ kind: kind === "token-refresh" ? "token-refresh" : "validation", definitive: kind === "token-refresh" },
		);
	}
	return { data, receivedAt };
}

function parseTokenResponse(token: Record<string, unknown>, receivedAt: number, prior?: ChatGPTCredentials) {
	const access = requiredString(token, "access_token");
	const refresh = token.refresh_token === undefined && prior ? prior.refresh : requiredString(token, "refresh_token");
	const scope = token.scope === undefined && prior ? prior.scope : requiredString(token, "scope");
	entitlement(scope, prior !== undefined);
	if (
		(!prior || token.token_type !== undefined) &&
		(typeof token.token_type !== "string" || token.token_type.toLowerCase() !== "bearer")
	) {
		throw oauthError("OpenAI token response did not specify a compatible bearer token.", { kind: "validation" });
	}
	const seconds = token.expires_in;
	if (typeof seconds !== "number" || seconds <= 0 || !Number.isFinite(seconds * 1000)) {
		throw oauthError("OpenAI token response has invalid expires_in.", { kind: "validation" });
	}
	return { access, refresh, scope, expires: receivedAt + seconds * 1000 };
}

export async function exchangeAuthorizationCode(
	args: { code: string; verifier: string; clientId: string; redirectUri: string; nonce: string },
	ctrl: RequestContext,
): Promise<ChatGPTCredentials> {
	const { data: token, receivedAt } = await tokenRequest(
		new URLSearchParams({
			grant_type: "authorization_code",
			client_id: args.clientId,
			code: args.code,
			code_verifier: args.verifier,
			redirect_uri: args.redirectUri,
			resource: RESOURCE,
		}),
		ctrl,
		"token-exchange",
	);
	const fields = parseTokenResponse(token, receivedAt);
	const idToken = requiredString(token, "id_token");
	const identity = await validateIdToken(idToken, args.clientId, await prepareIdTokenVerification(ctrl), {
		nonce: args.nonce,
	});
	return { ...fields, ...identity, clientId: args.clientId, issuer: AUTH_ISSUER, idToken };
}

export async function refreshOpenAIChatGPTToken(
	credentials: OAuthCredentials,
	options: RequestContext = {},
): Promise<ChatGPTCredentials> {
	const { clientId, issuer, subject, scope } = credentials;
	if (
		!clientId ||
		clientId === DYNAMIC_CLIENT_ID ||
		!credentials.refresh ||
		!subject ||
		issuer !== AUTH_ISSUER ||
		!scope
	) {
		throw oauthError("ChatGPT credential is incomplete. Sign in again.", { kind: "configuration", definitive: true });
	}
	entitlement(scope, true);
	let prior = { ...credentials, clientId, issuer, subject, scope };
	const verification = await prepareIdTokenVerification(options);
	const pending = prior.pendingChatGPTVerification;
	if (pending) {
		prior = await verifyRefreshIdToken(prior, pending, verification);
		if (prior.expires > Date.now()) return prior;
	}
	const { data: token, receivedAt } = await tokenRequest(
		new URLSearchParams({
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: prior.refresh,
			resource: RESOURCE,
		}),
		options,
		"token-refresh",
	);
	let fields: Pick<ChatGPTCredentials, "access" | "refresh" | "scope" | "expires">;
	let idToken: string | undefined;
	try {
		fields = parseTokenResponse(token, receivedAt, prior);
		idToken = token.id_token === undefined ? undefined : requiredString(token, "id_token");
	} catch (error) {
		if (!(error instanceof AIError.OAuthError) || error.definitive) throw error;
		// A successful response may already have consumed the predecessor.
		// Do not retry it when the replacement response cannot be trusted.
		throw oauthError("ChatGPT session could not be recovered after refresh. Sign in again.", {
			kind: "token-refresh",
			definitive: true,
			cause: error,
		});
	}
	if (idToken === undefined) return { ...prior, ...fields };
	const successor = { access: fields.access, expires: fields.expires, idToken, receivedAt };
	try {
		return await verifyRefreshIdToken({ ...prior, ...fields }, successor, verification);
	} catch (error) {
		if (error instanceof AIError.OAuthError && (error.kind === "polling" || error.kind === "timeout")) {
			throw new ChatGPTPendingVerificationError(
				{
					...prior,
					refresh: fields.refresh,
					scope: fields.scope,
					expires: 0,
					pendingChatGPTVerification: successor,
				},
				error,
			);
		}
		throw error;
	}
}

async function verifyRefreshIdToken(
	prior: ChatGPTCredentials,
	successor: NonNullable<OAuthCredentials["pendingChatGPTVerification"]>,
	verification: IdTokenVerification,
): Promise<ChatGPTCredentials> {
	const identity = await validateIdToken(successor.idToken, prior.clientId, verification, {
		prior,
		receivedAt: successor.receivedAt,
	});
	if (identity.subject !== prior.subject) {
		throw oauthError("OpenAI refresh changed the authenticated identity.", { kind: "validation", definitive: true });
	}
	return {
		...prior,
		access: successor.access,
		expires: successor.expires,
		idToken: successor.idToken,
		email: identity.email ?? prior.email,
		pendingChatGPTVerification: undefined,
	};
}

export async function revokeChatGPTToken(credentials: OAuthCredentials, options: RequestContext = {}): Promise<void> {
	const { clientId, refresh } = credentials;
	if (!clientId || clientId === DYNAMIC_CLIENT_ID || !refresh) {
		throw oauthError("ChatGPT credential is incomplete; cannot revoke the renewable session.", {
			kind: "configuration",
		});
	}
	const endpoint = await discoverEndpoint("revocation_endpoint", options);
	let response: Response;
	try {
		response = await fetchWithRetry(endpoint, {
			method: "POST",
			headers: FORM_HEADERS,
			redirect: "error",
			body: new URLSearchParams({ token: refresh, token_type_hint: "refresh_token", client_id: clientId }),
			signal: requestSignal(options.signal),
			fetch: options.fetch,
			maxAttempts: 3,
			defaultDelayMs: [100, 200],
			maxDelayMs: 1_000,
		});
	} catch {
		throw oauthError("OpenAI token revocation failed.", { kind: "http" });
	}
	void response.body?.cancel().catch(() => {});
	if (response.status !== 200) {
		throw oauthError(`OpenAI token revocation failed (${response.status}).`, {
			kind: "http",
			status: response.status,
		});
	}
}
