/**
 * Z.ai / GLM OAuth flow (GLM Coding Plan · Sign in)
 *
 * Mirrors ZCode's desktop "Individual Plan" browser sign-in: an
 * authorization-code flow (no PKCE) against chat.z.ai, a JSON token exchange
 * that yields a short-lived OAuth access token, and a business login that
 * trades it for the biz token ZCode keeps as its session. The biz token finds
 * or creates OMP's dedicated key and has Z.ai issue a short-lived Project
 * Access Token for it, because Z.ai retired the endpoint that revealed a key's
 * secret. The project token is placed in {@link OAuthCredentials.access}, where
 * `getOAuthApiKey` returns it verbatim as the request bearer for the `zai`
 * provider, so no dialect change is needed. The biz token is kept in
 * {@link OAuthCredentials.refresh} to issue the next one.
 */

import * as AIError from "../../error";
import type { FetchImpl } from "../../types";
import type { AfterExchangeHook, RefreshHook } from "../hooks/types";

const env = (key: string): string | undefined => {
	const value = process.env[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
};

const BIZ_BASE = env("ZAI_BIZ_BASE") ?? "https://api.z.ai";
/** Business-login endpoint: exchanges the OAuth access token for a biz token. */
const BUSINESS_LOGIN_URL = env("ZAI_BUSINESS_LOGIN_URL") ?? "https://api.z.ai/api/auth/z/login";
/** OMP's own key name so sign-in never mutates ZCode's `zcode-api-key`. */
const KEY_NAME = "oh-my-pi";
/** `usageScene` ZCode creates its keys with: `1` is the Coding Plan, `2` pay-as-you-go. */
const CODING_PLAN_USAGE_SCENE = 1;
const ZCODE_CLIENT_VERSION = "4.2.0";

type ZaiTokenStage = "token-exchange" | "token-refresh";

/**
 * Z.ai's `{ code, msg, data, success }` envelope. The OAuth token endpoint
 * signals success with `code: 0`; the biz endpoints (`api.z.ai`) use
 * `code: 200` / `success: true`. Accept both; throw `msg` on failure. Bodies
 * without a status wrapper pass through unchanged.
 */
function isSuccessCode(code: unknown): boolean {
	if (code == null) return true;
	if (typeof code === "number") return code === 0 || code === 200;
	if (typeof code === "string") return code === "0" || code === "200";
	return false;
}

/**
 * Z.ai rejects an expired biz token with HTTP 200 and `code: 401`. That code
 * marks the failure `definitive`, so the stored session is disabled instead of
 * retried whatever `msg` says.
 */
function unwrapEnvelope(body: unknown, operation: string, kind: ZaiTokenStage): unknown {
	if (body && typeof body === "object" && ("code" in body || "success" in body)) {
		const envelope = body as { code?: unknown; msg?: string; data?: unknown; success?: unknown };
		if (envelope.success === false || !isSuccessCode(envelope.code)) {
			const code = envelope.code == null ? undefined : String(envelope.code);
			const suffix = code === undefined ? "" : ` (code ${code})`;
			throw new AIError.OAuthError(`Z.ai ${operation} failed: ${envelope.msg ?? "no message"}${suffix}`, {
				kind,
				provider: "zai",
				code,
				definitive: code === "401" ? true : undefined,
			});
		}
		return "data" in envelope ? envelope.data : envelope;
	}
	return body;
}

function requestSignal(signal: AbortSignal | undefined): AbortSignal {
	const timeout = AbortSignal.timeout(30_000);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function getJson(
	url: string,
	headers: Record<string, string>,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<unknown> {
	const response = await fetchImpl(url, {
		method: "GET",
		headers,
		signal: requestSignal(signal),
	});
	const responseBody = await response.text();
	if (!response.ok) {
		throw new AIError.ProviderHttpError(
			`HTTP request failed. status=${response.status}; url=${url}; body=${responseBody}`,
			response.status,
		);
	}
	return responseBody.length > 0 ? JSON.parse(responseBody) : undefined;
}

async function postJson(
	url: string,
	body: Record<string, string | number>,
	headers: Record<string, string>,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<unknown> {
	const response = await fetchImpl(url, {
		method: "POST",
		headers: { ...headers, "Content-Type": "application/json" },
		body: JSON.stringify(body),
		signal: requestSignal(signal),
	});
	const responseBody = await response.text();
	if (!response.ok) {
		throw new AIError.ProviderHttpError(
			`HTTP request failed. status=${response.status}; url=${url}; body=${responseBody}`,
			response.status,
		);
	}
	return responseBody.length > 0 ? JSON.parse(responseBody) : undefined;
}

/** Coerce an api_keys list response (bare array or common wrapper shapes) to an array. */
function asKeyArray(value: unknown): Array<Record<string, unknown>> {
	if (Array.isArray(value)) return value as Array<Record<string, unknown>>;
	if (value && typeof value === "object") {
		const record = value as Record<string, unknown>;
		for (const field of ["list", "keys", "apiKeys", "records"]) {
			if (Array.isArray(record[field])) return record[field] as Array<Record<string, unknown>>;
		}
	}
	return [];
}

function trimmedString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Exchange the short-lived OAuth access token for a durable biz token via
 * ZCode's business-login endpoint. The biz APIs reject the raw OAuth token;
 * they require this token.
 */
async function businessLogin(
	oauthAccessToken: string,
	fetchImpl: FetchImpl,
	signal: AbortSignal | undefined,
): Promise<string> {
	const data = unwrapEnvelope(
		await postJson(BUSINESS_LOGIN_URL, { token: oauthAccessToken }, {}, fetchImpl, signal),
		"business login",
		"token-exchange",
	) as { access_token?: unknown; accessToken?: unknown } | undefined;
	const bizToken = trimmedString(data?.access_token) ?? trimmedString(data?.accessToken);
	if (!bizToken) {
		throw new AIError.OAuthError("Z.ai business login returned no access token", {
			kind: "token-exchange",
			provider: "zai",
		});
	}
	return bizToken;
}

interface ZaiProject {
	projectId?: unknown;
	isDefault?: unknown;
}
interface ZaiOrganization {
	organizationId?: unknown;
	isDefault?: unknown;
	projects?: ZaiProject[];
}

interface ProjectToken {
	access: string;
	expires: number;
}

/**
 * Issue a Project Access Token from a biz token, mirroring ZCode 4.x: resolve
 * the default org/project from `getCustomerInfo` → find/create the OMP-named
 * Coding Plan key → POST its ID to `access_tokens`. The key is resolved on
 * every call, so a key deleted in the console is recreated on the next refresh.
 */
async function issueProjectToken(
	bizToken: string,
	fetchImpl: FetchImpl,
	kind: ZaiTokenStage,
	signal: AbortSignal | undefined,
): Promise<ProjectToken> {
	const auth = { Authorization: `Bearer ${bizToken}` };

	const customer = unwrapEnvelope(
		await getJson(`${BIZ_BASE}/api/biz/customer/getCustomerInfo`, auth, fetchImpl, signal),
		"customer lookup",
		kind,
	) as { organizations?: ZaiOrganization[] } | undefined;
	const orgs = Array.isArray(customer?.organizations) ? customer.organizations : [];
	const org = orgs.find(o => o?.isDefault) ?? orgs[0];
	const projects = Array.isArray(org?.projects) ? org.projects : [];
	const project = projects.find(p => p?.isDefault) ?? projects[0];
	const organizationId = trimmedString(org?.organizationId);
	const projectId = trimmedString(project?.projectId);
	if (!organizationId || !projectId) {
		throw new AIError.OAuthError("Z.ai key provisioning failed: no organization/project on account", {
			kind,
			provider: "zai",
		});
	}

	const keysUrl = `${BIZ_BASE}/api/biz/v1/organization/${organizationId}/projects/${projectId}/api_keys`;
	const existing = asKeyArray(
		unwrapEnvelope(await getJson(keysUrl, auth, fetchImpl, signal), "api key list", kind),
	).find(key => key.name === KEY_NAME);
	const keyRecord =
		existing ??
		(unwrapEnvelope(
			await postJson(keysUrl, { name: KEY_NAME, usageScene: CODING_PLAN_USAGE_SCENE }, auth, fetchImpl, signal),
			"api key create",
			kind,
		) as Record<string, unknown> | undefined);

	// `apiKey` is the key's public ID, not a secret.
	const apiKey = trimmedString(keyRecord?.apiKey);
	if (!apiKey) {
		throw new AIError.OAuthError("Z.ai key provisioning returned no apiKey", {
			kind,
			provider: "zai",
		});
	}

	// The lifetime counts from the request, not the server's `expiresAt`, so local clock skew cannot extend it.
	const requestedAt = Date.now();
	const issued = unwrapEnvelope(
		await postJson(
			`${keysUrl}/${encodeURIComponent(apiKey)}/access_tokens`,
			{ clientType: "zcode", clientVersion: ZCODE_CLIENT_VERSION },
			auth,
			fetchImpl,
			signal,
		),
		"project token",
		kind,
	) as { enable?: unknown; accessToken?: unknown; expiresIn?: unknown } | undefined;
	if (issued?.enable === false) {
		throw new AIError.OAuthError("Z.ai project tokens are disabled for this account", { kind, provider: "zai" });
	}
	const access = trimmedString(issued?.accessToken);
	const expiresIn = issued?.expiresIn;
	if (!access || typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
		throw new AIError.OAuthError("Z.ai project token response is missing accessToken or expiresIn", {
			kind,
			provider: "zai",
		});
	}
	return { access, expires: requestedAt + expiresIn * 1000 };
}

/** Replaces the short-lived OAuth token with a project token and keeps the biz token to issue the next one. */
export const zaiProjectTokenHook: AfterExchangeHook = async (credentials, context) => {
	const bizToken = await businessLogin(credentials.access, context.fetch, context.signal);
	return {
		...credentials,
		...(await issueProjectToken(bizToken, context.fetch, "token-exchange", context.signal)),
		refresh: bizToken,
	};
};

/** Issues the next project token from the stored biz token. Z.ai offers no biz-token refresh, so its expiry ends the session. */
export const refreshZaiProjectTokenHook: RefreshHook = async (credentials, signal) => {
	// Logins from before project tokens stored a permanent `id.secret` key and no biz token.
	if (!credentials.refresh) {
		throw new AIError.OAuthError("Z.ai credentials predate project tokens; run /login zai-coding-plan again", {
			kind: "token-refresh",
			provider: "zai",
			definitive: true,
		});
	}
	return { ...credentials, ...(await issueProjectToken(credentials.refresh, fetch, "token-refresh", signal)) };
};
