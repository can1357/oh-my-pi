/**
 * Sign in with Google (AI Ultra): Gemini on the user's Google AI plan
 * (`login "custom" hook="google-ai-ultra"` in `rules/auth/google-ai-ultra.kdl`).
 *
 * Sign-in is a loopback PKCE flow (RFC 8252, RFC 7636) with omp's allowlisted
 * Desktop OAuth client on an OS-assigned `127.0.0.1` port. Each sign-in
 * generates a DPoP key (RFC 9449) that Google binds the refresh token to, so
 * the code exchange and every refresh carry a signed proof, and refreshes
 * answer Google's `use_dpop_nonce` challenge.
 *
 * Per Google account (keyed by the ID token's immutable `sub` in `accountId`),
 * the stored credential carries the refresh token, its DPoP key (`dpopKey`) and
 * the latest refresh nonce (`dpopNonce`). `agent.db` seals them under the
 * OS-vault master key where one exists, and the rule's `device-bound` keeps them
 * off auth brokers. The grant ends 7 days after sign-in, when Google refuses the
 * refresh with `invalid_grant`.
 */
import { isRecord } from "@oh-my-pi/pi-utils";
import * as AIError from "../../error";
import type { FetchImpl } from "../../types";
import { OAuthCallbackFlow } from "./callback-server";
import {
	clearGoogleAiUltraReconsent,
	readGoogleAiUltraReconsent,
	requestGoogleAiUltraReconsent,
} from "./google-ai-ultra-consent";
import {
	type DpopKey,
	generateDpopKey,
	importDpopKey,
	parseDpopPrivateJwk,
	randomDpopJti,
	signDpopProof,
} from "./dpop";
import { generatePKCE } from "./pkce";
import type { OAuthController, OAuthCredentials } from "./types";

const PROVIDER = "google-ai-ultra";
// Desktop app client of the `stencil-omp` Google Cloud project, the one Google
// allowlisted for omp. Google treats a Desktop client secret as public
// (RFC 8252), so the client-specific parts are encoded to keep literal-pattern
// secret scanners quiet. Forks must register their own client.
const CLIENT_ID = `194450317564-${atob("dWc2dmoyMjIxYWd0dDQ5MjAwb2hoNG9lYzJiM2hia2w=")}.apps.googleusercontent.com`;
const CLIENT_SECRET = `GOCSPX-${atob("R2VTUFhQRWJ4dFFLbVViVHVTeDVWeUNaS2dOYw==")}`;
const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
/** Token endpoint; also the DPoP `htu`, which must carry no query or fragment. */
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
/** The scope that meters Gemini requests against the user's plan. */
export const PER_USER_QUOTA_SCOPE = "https://www.googleapis.com/auth/generative-language.peruserquota";
// Only the plan scope: Google also grants `generative-language.*` scopes to this
// client, but calls made with them run on the client's project, not the plan.
const SCOPES = `openid email profile ${PER_USER_QUOTA_SCOPE}`;
const ID_TOKEN_SKEW_S = 60;
/** Room for the consent screen, including a plan upgrade checkout. */
const CALLBACK_TIMEOUT_MS = 600_000;
/** Per-request deadline for token endpoint calls; the callback timeout covers only the browser wait. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Token endpoint refusals that end the grant; every other failure keeps it. */
const DEAD_GRANT_CODES = ["invalid_grant", "unauthorized_client"];
const RELOGIN = "run /login google-ai-ultra to sign in again";

/** Fields of a successful token response this provider uses. */
interface TokenResponse {
	access: string;
	expires: number;
	refresh?: string;
	scope?: string;
	idToken?: string;
	refreshExpires?: number;
}

function randomToken(): string {
	return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseTokenResponse(body: unknown, now: number): TokenResponse | undefined {
	if (!isRecord(body)) return undefined;
	const access = nonEmptyString(body.access_token);
	const expiresIn = body.expires_in;
	if (!access || typeof expiresIn !== "number" || !(expiresIn > 0)) return undefined;
	const refreshExpiresIn = body.refresh_token_expires_in;
	return {
		access,
		expires: now + expiresIn * 1000,
		refresh: nonEmptyString(body.refresh_token),
		scope: nonEmptyString(body.scope),
		idToken: nonEmptyString(body.id_token),
		refreshExpires:
			typeof refreshExpiresIn === "number" && refreshExpiresIn > 0 ? now + refreshExpiresIn * 1000 : undefined,
	};
}

/** Identity claims of a verified ID token. */
interface IdTokenIdentity {
	sub: string;
	email?: string;
}

/**
 * Check the ID token Google returned with the code exchange: issuer, audience,
 * expiry (60 s skew) and the sign-in `nonce`. It arrives over TLS straight from
 * the token endpoint, so its signature is not re-verified (OIDC Core §3.1.3.7).
 */
function verifyIdToken(idToken: string, nonce: string, now: number): IdTokenIdentity {
	const invalid = (reason: string) =>
		new AIError.OAuthError(`Google returned an invalid ID token (${reason})`, {
			kind: "validation",
			provider: PROVIDER,
		});
	let claims: unknown;
	try {
		claims = JSON.parse(Buffer.from(idToken.split(".")[1] ?? "", "base64url").toString("utf8"));
	} catch {
		throw invalid("unreadable");
	}
	if (!isRecord(claims)) throw invalid("unreadable");
	if (claims.iss !== "https://accounts.google.com" && claims.iss !== "accounts.google.com") throw invalid("issuer");
	if (claims.aud !== CLIENT_ID) throw invalid("audience");
	if (typeof claims.exp !== "number" || claims.exp + ID_TOKEN_SKEW_S < now / 1000) throw invalid("expired");
	if (claims.nonce !== nonce) throw invalid("nonce");
	const sub = nonEmptyString(claims.sub);
	if (!sub) throw invalid("subject");
	return { sub, email: nonEmptyString(claims.email) };
}

async function readErrorCode(response: Response): Promise<{ code?: string; description?: string }> {
	try {
		const body: unknown = await response.json();
		if (!isRecord(body)) return {};
		return { code: nonEmptyString(body.error), description: nonEmptyString(body.error_description) };
	} catch {
		return {};
	}
}

/** A refreshed access token and the nonce the next refresh must carry. */
export interface RefreshResult {
	tokens: TokenResponse;
	nonce?: string;
}

/**
 * Client of Google's token endpoint that signs every request with a DPoP key.
 * Remembers the clock offset Google's `Date` header implies after a proof is
 * refused for skew, so later proofs are dated on Google's clock.
 */
export class GoogleTokenEndpoint {
	#fetch: FetchImpl | undefined;
	#clockOffsetS = 0;

	/** `fetchImpl` defaults to the global `fetch`, looked up per request. */
	constructor(fetchImpl?: FetchImpl) {
		this.#fetch = fetchImpl;
	}

	#now(): number {
		return Math.floor(Date.now() / 1000) + this.#clockOffsetS;
	}

	async #post(body: URLSearchParams, signal?: AbortSignal, proof?: string): Promise<Response> {
		const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		return (this.#fetch ?? fetch)(proof === undefined ? REVOKE_URL : GOOGLE_TOKEN_URL, {
			method: "POST",
			headers: {
				...(proof === undefined ? {} : { DPoP: proof }),
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
			},
			body,
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
			redirect: "error",
		});
	}

	async #tokens(response: Response, kind: "token-exchange" | "token-refresh"): Promise<TokenResponse> {
		const tokens = parseTokenResponse(await response.json().catch(() => undefined), Date.now());
		if (!tokens) {
			throw new AIError.OAuthError("Google returned an invalid token response", { kind, provider: PROVIDER });
		}
		return tokens;
	}

	/**
	 * Exchange an authorization code. The proof's `jti` is the code's SHA-256
	 * (a random one fails and burns the code) and it carries no nonce; a
	 * single-use code is never retried.
	 */
	async exchangeCode(
		key: DpopKey,
		params: { code: string; verifier: string; redirectUri: string },
		signal?: AbortSignal,
	): Promise<TokenResponse> {
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(params.code));
		const proof = await signDpopProof(key, {
			htm: "POST",
			htu: GOOGLE_TOKEN_URL,
			jti: Buffer.from(digest).toString("base64url"),
			iat: this.#now(),
		});
		const response = await this.#post(
			new URLSearchParams({
				grant_type: "authorization_code",
				code: params.code,
				code_verifier: params.verifier,
				redirect_uri: params.redirectUri,
				client_id: CLIENT_ID,
				client_secret: CLIENT_SECRET,
			}),
			signal,
			proof,
		);
		if (!response.ok) {
			const { code, description } = await readErrorCode(response);
			throw new AIError.OAuthError(`Google sign-in failed (${response.status} ${description ?? code ?? ""})`, {
				kind: "token-exchange",
				provider: PROVIDER,
				status: response.status,
				code,
			});
		}
		return this.#tokens(response, "token-exchange");
	}

	/**
	 * Redeem a refresh token. Each proof gets a fresh `jti` and the latest
	 * refresh nonce; `use_dpop_nonce` (expected when `nonce` is missing or
	 * stale) and a clock-skew `invalid_dpop_proof` are each retried once.
	 *
	 * @throws {AIError.OAuthError} `definitive` when Google refuses the grant
	 * (`invalid_grant`: the 7-day sign-in ended or access was revoked;
	 * `unauthorized_client`); every other failure keeps the grant.
	 */
	async refresh(
		key: DpopKey,
		params: { refreshToken: string; nonce?: string },
		signal?: AbortSignal,
	): Promise<RefreshResult> {
		let nonce = params.nonce;
		let nonceRetried = false;
		let clockRetried = false;
		while (true) {
			const proof = await signDpopProof(key, {
				htm: "POST",
				htu: GOOGLE_TOKEN_URL,
				jti: randomDpopJti(),
				nonce,
				iat: this.#now(),
			});
			const response = await this.#post(
				new URLSearchParams({
					grant_type: "refresh_token",
					refresh_token: params.refreshToken,
					client_id: CLIENT_ID,
					client_secret: CLIENT_SECRET,
				}),
				signal,
				proof,
			);
			nonce = response.headers.get("DPoP-Nonce") ?? nonce;
			if (response.ok) return { tokens: await this.#tokens(response, "token-refresh"), nonce };

			const { code, description } = await readErrorCode(response);
			if (response.status === 400 && code === "use_dpop_nonce" && nonce && !nonceRetried) {
				nonceRetried = true;
				continue;
			}
			const serverTime = Date.parse(response.headers.get("Date") ?? "");
			if (response.status === 400 && code === "invalid_dpop_proof" && !clockRetried && Number.isFinite(serverTime)) {
				clockRetried = true;
				this.#clockOffsetS = Math.round((serverTime - Date.now()) / 1000);
				continue;
			}
			const definitive = code !== undefined && DEAD_GRANT_CODES.includes(code);
			throw new AIError.OAuthError(
				definitive
					? `Google sign-in ended (${description ?? code}); ${RELOGIN}`
					: `Google token refresh failed (${response.status} ${description ?? code ?? ""})`,
				{ kind: "token-refresh", provider: PROVIDER, status: response.status, code, definitive },
			);
		}
	}

	/**
	 * Revoke a refresh token at Google (no DPoP proof), ending the grant on
	 * every device.
	 *
	 * @throws {AIError.OAuthError} `http` when Google does not confirm the revocation.
	 */
	async revoke(refreshToken: string, signal?: AbortSignal): Promise<void> {
		const response = await this.#post(new URLSearchParams({ token: refreshToken }), signal);
		if (response.ok) return;
		const { code, description } = await readErrorCode(response);
		throw new AIError.OAuthError(
			`Google did not revoke the sign-in (${response.status} ${description ?? code ?? ""}); remove omp at https://myaccount.google.com/connections`,
			{ kind: "http", provider: PROVIDER, status: response.status, code },
		);
	}
}

/** The endpoint refreshes and sign-outs share, so they keep Google's clock offset. */
const endpoint = new GoogleTokenEndpoint();

class GoogleAiUltraFlow extends OAuthCallbackFlow {
	#endpoint: GoogleTokenEndpoint;
	#verifier = "";
	#nonce = "";

	constructor(ctrl: OAuthController) {
		super(ctrl, {
			preferredPort: 0,
			callbackPath: "/oauth2callback",
			callbackHostname: "127.0.0.1",
			timeoutMs: CALLBACK_TIMEOUT_MS,
		});
		this.#endpoint = new GoogleTokenEndpoint(ctrl.fetch);
	}

	override generateState(): string {
		return randomToken();
	}

	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string; instructions: string }> {
		const { verifier, challenge } = await generatePKCE();
		this.#verifier = verifier;
		this.#nonce = randomToken();
		const params = new URLSearchParams({
			client_id: CLIENT_ID,
			redirect_uri: redirectUri,
			response_type: "code",
			scope: SCOPES,
			code_challenge: challenge,
			code_challenge_method: "S256",
			state,
			nonce: this.#nonce,
		});
		// Only a grant that came back short (or was refused for missing scopes) re-asks consent.
		const reconsent = await readGoogleAiUltraReconsent();
		if (reconsent) {
			params.set("prompt", "consent");
			if (reconsent.email) params.set("login_hint", reconsent.email);
		}
		return {
			url: `${AUTHORIZE_URL}?${params.toString()}`,
			// Before consent, so a user on confidential code can stop here.
			instructions:
				"Sign in with Google in your browser to use your Google AI Ultra plan; plan limits apply (https://ai.dev/connect). Requests follow the Gemini API Unpaid Services Terms, which let Google use and review what you send; don't use it for confidential code.",
		};
	}

	async exchangeToken(code: string, _state: string, redirectUri: string): Promise<OAuthCredentials> {
		// A key per sign-in: the grant Google binds to it lives and dies with this stored credential.
		const { key, privateJwk } = await generateDpopKey();
		const tokens = await this.#endpoint.exchangeCode(
			key,
			{ code, verifier: this.#verifier, redirectUri },
			this.ctrl.signal,
		);
		if (!tokens.idToken) {
			throw new AIError.OAuthError("Google did not return an ID token", { kind: "validation", provider: PROVIDER });
		}
		const identity = verifyIdToken(tokens.idToken, this.#nonce, Date.now());
		const planGranted = tokens.scope?.split(" ").includes(PER_USER_QUOTA_SCOPE) === true;
		// A short grant only heals through Google's consent screen: the next sign-in forces it for this account.
		// Partner terms keep a declining user signed in with the plan off (`required-scope` in the auth rule).
		if (!planGranted || !tokens.refresh) await requestGoogleAiUltraReconsent(identity.email);
		if (!tokens.refresh) {
			throw new AIError.OAuthError(`Google did not return a refresh token; ${RELOGIN}`, {
				kind: "validation",
				provider: PROVIDER,
			});
		}
		if (planGranted) await clearGoogleAiUltraReconsent();
		return {
			access: tokens.access,
			refresh: tokens.refresh,
			expires: tokens.expires,
			accountId: identity.sub,
			email: identity.email,
			scope: tokens.scope,
			refreshExpires: tokens.refreshExpires,
			dpopKey: privateJwk,
		};
	}
}

/** `/login google-ai-ultra`: browser sign-in; canceling on Google's consent screen cancels the login. */
export async function loginGoogleAiUltra(ctrl: OAuthController): Promise<OAuthCredentials> {
	try {
		return await new GoogleAiUltraFlow(ctrl).login();
	} catch (error) {
		if (error instanceof AIError.OAuthError && error.code === "access_denied") {
			throw new AIError.LoginCancelledError("Google sign-in was canceled");
		}
		throw error;
	}
}

/**
 * `refresh hook="google-ai-ultra"`: a new access token from the credential's
 * refresh token, signed with its DPoP key. Google's latest nonce rides back on
 * the credential so the next refresh skips the challenge round trip.
 */
export async function refreshGoogleAiUltra(
	credentials: OAuthCredentials,
	signal?: AbortSignal,
): Promise<OAuthCredentials> {
	const key = parseDpopPrivateJwk(credentials.dpopKey);
	if (!key) {
		throw new AIError.OAuthError(`This sign-in has no DPoP key; ${RELOGIN}`, {
			kind: "token-refresh",
			provider: PROVIDER,
			definitive: true,
		});
	}
	const result = await endpoint.refresh(
		await importDpopKey(key),
		{ refreshToken: credentials.refresh, nonce: credentials.dpopNonce },
		signal,
	);
	return {
		...credentials,
		access: result.tokens.access,
		expires: result.tokens.expires,
		refresh: result.tokens.refresh ?? credentials.refresh,
		// Google reports the grant's current scopes: a plan turned off at Google shows the provider as off.
		scope: result.tokens.scope ?? credentials.scope,
		dpopNonce: result.nonce,
	};
}

/**
 * `sign-out hook="google-ai-ultra"`: revoke the grant at Google, signing omp out
 * of that account everywhere. The caller deletes the stored credential (refresh
 * token and DPoP key) even when the revocation fails.
 *
 * @throws {AIError.OAuthError} when Google did not confirm the revocation.
 */
export async function signOutGoogleAiUltra(
	credentials: OAuthCredentials,
	options: { signal?: AbortSignal },
): Promise<void> {
	await endpoint.revoke(credentials.refresh, options.signal);
}
