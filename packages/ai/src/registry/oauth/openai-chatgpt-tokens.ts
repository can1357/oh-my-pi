import { fetchWithRetry, isRecord } from "@oh-my-pi/pi-utils";
import { createRemoteJWKSet, customFetch, decodeJwt, jwtVerify } from "jose";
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

async function request(url: string, init: RequestInit, ctx: RequestContext): Promise<Response> {
	const signal = requestSignal(ctx.signal);
	let response: Response;
	try {
		response = await (ctx.fetch ?? fetch)(url, { ...init, redirect: "error", signal });
	} catch {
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

async function validateIdToken(
	token: string,
	clientId: string,
	ctx: RequestContext,
	attempt: { nonce: string } | { prior: ChatGPTCredentials },
): Promise<{ subject: string; email?: string }> {
	const keys = createRemoteJWKSet(await discoverEndpoint("jwks_uri", ctx), {
		timeoutDuration: REQUEST_TIMEOUT_MS,
		[customFetch]: (url, init) => request(url, init, ctx),
	});
	try {
		const { payload } = await jwtVerify(token, keys, {
			issuer: AUTH_ISSUER,
			audience: clientId,
			algorithms: ["RS256"],
			requiredClaims: ["exp", "sub"],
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
		throw oauthError("OpenAI ID token validation failed.", { kind: "validation" });
	}
}

async function tokenRequest(
	body: URLSearchParams,
	ctx: RequestContext,
	kind: TokenGrant,
): Promise<Record<string, unknown>> {
	// Neither authorization codes nor rotating refresh tokens can be replayed safely after a lost response.
	const response = await request(TOKEN_URL, { method: "POST", headers: FORM_HEADERS, body }, ctx);
	const data = await readObject(response);
	if (!response.ok) {
		const code = response.status === 400 && data?.error === "invalid_grant" ? "invalid_grant" : undefined;
		throw oauthError(
			kind === "token-refresh" && code
				? "ChatGPT session is no longer renewable. Sign in again."
				: `OpenAI token request failed (${response.status}).`,
			{ kind, status: response.status, code, definitive: kind === "token-refresh" && code !== undefined },
		);
	}
	if (!data) throw oauthError("OpenAI returned an invalid token response.", { kind: "validation" });
	return data;
}

function parseTokenResponse(token: Record<string, unknown>, prior?: ChatGPTCredentials) {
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
	return { access, refresh, scope, expires: Date.now() + seconds * 1000 };
}

export async function exchangeAuthorizationCode(
	args: { code: string; verifier: string; clientId: string; redirectUri: string; nonce: string },
	ctrl: RequestContext,
): Promise<ChatGPTCredentials> {
	const token = await tokenRequest(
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
	const fields = parseTokenResponse(token);
	const idToken = requiredString(token, "id_token");
	const identity = await validateIdToken(idToken, args.clientId, ctrl, { nonce: args.nonce });
	return { ...fields, ...identity, clientId: args.clientId, issuer: AUTH_ISSUER, idToken };
}

export async function refreshOpenAIChatGPTToken(
	credentials: OAuthCredentials,
	options: RequestContext = {},
): Promise<ChatGPTCredentials> {
	const { clientId, issuer, subject, refresh, scope } = credentials;
	if (!clientId || clientId === DYNAMIC_CLIENT_ID || !refresh || !subject || issuer !== AUTH_ISSUER || !scope) {
		throw oauthError("ChatGPT credential is incomplete. Sign in again.", { kind: "configuration", definitive: true });
	}
	entitlement(scope, true);
	const prior = { ...credentials, clientId, issuer, subject, scope };
	const token = await tokenRequest(
		new URLSearchParams({
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: refresh,
			resource: RESOURCE,
		}),
		options,
		"token-refresh",
	);
	const fields = parseTokenResponse(token, prior);
	const idToken = token.id_token === undefined ? undefined : requiredString(token, "id_token");
	if (idToken === undefined) return { ...prior, ...fields };
	const identity = await validateIdToken(idToken, clientId, options, { prior });
	if (identity.subject !== subject) {
		throw oauthError("OpenAI refresh changed the authenticated identity.", { kind: "validation", definitive: true });
	}
	return { ...prior, ...fields, email: identity.email ?? prior.email, idToken };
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
