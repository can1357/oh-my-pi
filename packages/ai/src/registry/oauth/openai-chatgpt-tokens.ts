import { fetchWithRetry, isRecord } from "@oh-my-pi/pi-utils";
import { BoundedJsonReadError, readBoundedJson } from "@oh-my-pi/pi-utils/bounded-json";
import * as AIError from "../../error";
import { decodeJwtJsonSegment, decodeJwtPayload } from "../jwt";
import type { OAuthController, OAuthCredentials } from "./types";

export const PROVIDER_ID = "openai-chatgpt";
export const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
export const RESOURCE = "https://api.openai.com/v1";
export const AUTH_ISSUER = "https://auth.openai.com";
const REQUIRED_PLAN_SCOPE = "chatgpt.tokens.use.direct";
export const REQUESTED_SCOPE = `openid profile email offline_access resource.invoke ${REQUIRED_PLAN_SCOPE}`;

const DISCOVERY_URL = `${AUTH_ISSUER}/.well-known/openid-configuration`;
const JWKS_URL = `${AUTH_ISSUER}/.well-known/jwks.json`;
const TOKEN_URL = `${AUTH_ISSUER}/api/accounts/oauth/token`;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

type RequestContext = Pick<OAuthController, "signal" | "fetch">;
type EndpointName = "revocation_endpoint";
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

function decodeClaims(token: string): Record<string, unknown> {
	const payload = decodeJwtPayload(token, true);
	if (!payload) throw new Error("Invalid ID token claims");
	return payload;
}

function retainedNonce(token: string | undefined): string | undefined {
	if (!token) return undefined;
	try {
		const nonce = decodeClaims(token).nonce;
		return typeof nonce === "string" ? nonce : undefined;
	} catch {
		return undefined;
	}
}

/** Verifies the directly received login token against the fixed OpenAI key set. */
async function verifyLoginSignature(token: string, ctx: RequestContext): Promise<void> {
	const parts = token.split(".");
	const header = parts.length === 3 ? decodeJwtJsonSegment(parts[0]!, true) : null;
	const signature = parts[2] ? Buffer.from(parts[2], "base64url") : null;
	if (
		!header ||
		header.alg !== "RS256" ||
		typeof header.kid !== "string" ||
		!header.kid ||
		["jku", "jwk", "x5u", "x5c", "crit"].some(name => name in header) ||
		!signature ||
		signature.toString("base64url") !== parts[2]
	) {
		throw oauthError("OpenAI ID token validation failed.", { kind: "validation" });
	}
	const response = await request(JWKS_URL, { headers: { Accept: "application/json" } }, ctx);
	const body = await readObject(response);
	if (ctx.signal?.aborted) throw new AIError.LoginCancelledError("OpenAI OAuth request was cancelled.");
	const keys = Array.isArray(body?.keys)
		? body.keys.filter(
				(key: unknown) =>
					isRecord(key) &&
					key.kid === header.kid &&
					key.kty === "RSA" &&
					(key.alg === undefined || key.alg === "RS256") &&
					(key.use === undefined || key.use === "sig") &&
					(key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes("verify"))) &&
					typeof key.n === "string" &&
					typeof key.e === "string" &&
					!["d", "p", "q", "dp", "dq", "qi", "oth"].some(name => name in key),
			)
		: [];
	if (response.status !== 200 || keys.length !== 1) {
		throw oauthError("OpenAI ID token validation failed.", { kind: "validation" });
	}
	try {
		const key = await crypto.subtle.importKey(
			"jwk",
			{ kty: "RSA", n: keys[0].n, e: keys[0].e },
			{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
			false,
			["verify"],
		);
		const verified = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			key,
			signature,
			new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
		);
		if (!verified) throw new Error("Invalid signature");
	} catch {
		throw oauthError("OpenAI ID token validation failed.", { kind: "validation" });
	}
}

// Refresh ID tokens are only checked for consistency with the verified login identity.
function validateIdToken(
	token: string,
	clientId: string,
	attempt: { nonce: string } | { prior: ChatGPTCredentials; receivedAt: number },
): { subject: string; email?: string } {
	try {
		const payload = decodeClaims(token);
		const now = ("prior" in attempt ? attempt.receivedAt : Date.now()) / 1000;
		const aud = payload.aud;
		if (
			payload.iss !== AUTH_ISSUER ||
			!(aud === clientId || (Array.isArray(aud) && aud.length === 1 && aud[0] === clientId)) ||
			typeof payload.exp !== "number" ||
			!Number.isFinite(payload.exp) ||
			payload.exp <= now ||
			(payload.nbf !== undefined &&
				(typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf > now)) ||
			(payload.azp !== undefined && payload.azp !== clientId) ||
			typeof payload.sub !== "string" ||
			!payload.sub.trim()
		)
			throw new Error("Invalid ID token claims");
		if ("nonce" in attempt) {
			if (payload.nonce !== attempt.nonce) throw new Error("Invalid nonce");
		} else if (payload.nonce !== undefined && payload.nonce !== retainedNonce(attempt.prior.idToken)) {
			throw new Error("Invalid nonce");
		}
		return {
			subject: payload.sub,
			email:
				typeof payload.email === "string" && payload.email_verified === true
					? payload.email.trim() || undefined
					: undefined,
		};
	} catch {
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
	const response = await request(TOKEN_URL, { method: "POST", headers: FORM_HEADERS, body }, ctx);
	let data: Record<string, unknown> | undefined;
	try {
		const value = await readBoundedJson(response, MAX_RESPONSE_BYTES);
		data = isRecord(value) ? value : undefined;
	} catch (error) {
		if (!(error instanceof BoundedJsonReadError)) {
			if (ctx.signal?.aborted) throw new AIError.LoginCancelledError("OpenAI OAuth request was cancelled.");
			throw oauthError("OpenAI OAuth response could not be read.", { kind: "polling", definitive: false });
		}
	}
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
	const { subject, email } = validateIdToken(idToken, args.clientId, { nonce: args.nonce });
	await verifyLoginSignature(idToken, ctrl);
	return { ...fields, subject, email, clientId: args.clientId, issuer: AUTH_ISSUER, idToken };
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
	const prior = { ...credentials, clientId, issuer, subject, scope };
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
	const identity = validateIdToken(idToken, clientId, { prior, receivedAt });
	if (identity.subject !== prior.subject) {
		throw oauthError("OpenAI refresh changed the authenticated identity.", { kind: "validation", definitive: true });
	}
	return { ...prior, ...fields };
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
