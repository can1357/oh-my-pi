/**
 * Z.ai / GLM OAuth flow (GLM Coding Plan · Sign in)
 *
 * Mirrors ZCode's desktop "Individual Plan" browser sign-in: an
 * authorization-code flow (no PKCE) against chat.z.ai, a JSON token exchange
 * authorization-code flow (no PKCE) against chat.z.ai, a JSON token exchange
 * that yields a short-lived OAuth access token, and a business login that
 * trades it for the biz token ZCode keeps as its session. The biz token finds
 * or creates OMP's dedicated key and has Z.ai issue a short-lived Project
 * Access Token for it, because Z.ai retired the endpoint that revealed a key's
 * secret. The project token is placed in {@link OAuthCredentials.access}, where
 * `getOAuthApiKey` returns it verbatim as the request bearer for the `zai`
 * provider, so no dialect change is needed. The biz token is kept in
 * {@link OAuthCredentials.refresh} to issue the next one. The exchange's two
 * durable JWTs are banked for the coding-plan reset routes.
 */

import { ptree } from "@oh-my-pi/pi-utils";
import * as AIError from "../../error";
import type { FetchImpl } from "../../types";
import type { AfterExchangeHook, RefreshHook } from "../hooks/types";
import { isRecord } from "../../utils";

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
const ZCODE_CLIENT_VERSION = "4.2.1";

/** Per-flow request context: the stage tags every error, the signal cancels every request. */
interface BizContext {
	fetch: FetchImpl;
	kind: "token-exchange" | "token-refresh";
	signal: AbortSignal | undefined;
}

function isSuccessCode(code: unknown): boolean {
	if (code == null) return true;
	if (typeof code === "number") return code === 0 || code === 200;
	if (typeof code === "string") return code === "0" || code === "200";
	return false;
}

/**
 * GETs `url`, or POSTs `body` as JSON when given, and returns the payload of
 * Z.ai's `{ code, msg, data, success }` envelope (bodies without one pass
 * through). Success is `code` 0 or 200 (number or string), per ZCode's shared
 * success-code contract. A rejected token arrives either as HTTP 401 or as
 * HTTP 200 with `code: 401`; both are `definitive`, so the stored login is
 * disabled whatever the message says instead of being retried.
 */
async function callBiz(
	ctx: BizContext,
	operation: string,
	url: string,
	headers: Record<string, string>,
	body?: Record<string, string | number>,
): Promise<unknown> {
	const response = await ctx.fetch(url, {
		method: body ? "POST" : "GET",
		headers: body ? { ...headers, "Content-Type": "application/json" } : headers,
		body: body && JSON.stringify(body),
		signal: ptree.combineSignals(ctx.signal, 30_000),
	});
	const text = await response.text();
	if (!response.ok) {
		const message = `Z.ai ${operation} failed: HTTP ${response.status}: ${text.slice(0, 500)}`;
		if (response.status === 401) {
			throw new AIError.OAuthError(message, { kind: ctx.kind, provider: "zai", code: "401", definitive: true });
		}
		throw new AIError.ProviderHttpError(message, response.status);
	}
	const parsed: unknown = text.length > 0 ? JSON.parse(text) : undefined;
	if (!parsed || typeof parsed !== "object" || !("code" in parsed || "success" in parsed)) return parsed;
	const envelope = parsed as { code?: unknown; msg?: string; data?: unknown; success?: unknown };
	if (envelope.success === false || !isSuccessCode(envelope.code)) {
		const code = envelope.code == null ? undefined : String(envelope.code);
		const suffix = code === undefined ? "" : ` (code ${code})`;
		throw new AIError.OAuthError(`Z.ai ${operation} failed: ${envelope.msg ?? "no message"}${suffix}`, {
			kind: ctx.kind,
			provider: "zai",
			code,
			definitive: code === "401" ? true : undefined,
		});
	}
	return "data" in envelope ? envelope.data : envelope;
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
async function businessLogin(oauthAccessToken: string, ctx: BizContext): Promise<string> {
	const data = (await callBiz(ctx, "business login", BUSINESS_LOGIN_URL, {}, { token: oauthAccessToken })) as
		| { access_token?: unknown; accessToken?: unknown }
		| undefined;
	const bizToken = trimmedString(data?.access_token) ?? trimmedString(data?.accessToken);
	if (!bizToken) {
		throw new AIError.OAuthError("Z.ai business login returned no access token", {
			kind: ctx.kind,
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
async function issueProjectToken(bizToken: string, ctx: BizContext): Promise<ProjectToken> {
	const { kind } = ctx;
	const auth = { Authorization: `Bearer ${bizToken}` };

	const customer = (await callBiz(ctx, "customer lookup", `${BIZ_BASE}/api/biz/customer/getCustomerInfo`, auth)) as
		| { organizations?: ZaiOrganization[] }
		| undefined;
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

	const keysUrl = `${BIZ_BASE}/api/biz/v1/organization/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/api_keys`;
	// A same-name entry without an ID fails below rather than creating a duplicate key.
	const existing = asKeyArray(await callBiz(ctx, "api key list", keysUrl, auth)).find(key => key?.name === KEY_NAME);
	const keyRecord =
		existing ??
		((await callBiz(ctx, "api key create", keysUrl, auth, {
			name: KEY_NAME,
			usageScene: CODING_PLAN_USAGE_SCENE,
		})) as Record<string, unknown> | undefined);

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
	const issued = (await callBiz(ctx, "project token", `${keysUrl}/${encodeURIComponent(apiKey)}/access_tokens`, auth, {
		clientType: "zcode",
		clientVersion: ZCODE_CLIENT_VERSION,
	})) as { enable?: unknown; accessToken?: unknown; expiresIn?: unknown } | undefined;
	if (issued?.enable === false) {
		throw new AIError.OAuthError("Z.ai declined to issue a project token (enable=false)", { kind, provider: "zai" });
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

/**
 * Replaces the short-lived OAuth token with a project token and keeps the biz
 * token to issue the next one. Also banks the two JWTs the coding-plan reset
 * routes require (they reject the project token): `credentials.access` still
 * holds the MaaS OAuth JWT at hook time and `context.raw.data.token` is the
 * zcode control-plane JWT. When either is missing the login still completes —
 * the reset feature just stays unavailable for that credential. Neither JWT
 * carries an `exp` claim (observed live: zcodeJwt claims {user_id,
 * token_version, sub, iat}; zaiOauthJwt claims {user_type, user_id, api_key,
 * user_key, customer_id, username, customer}), so nothing about them needs
 * refreshing; a 401 from the reset routes surfaces as `reauth_required`
 * (listZaiResetStatus), telling the user to sign in again rather than retrying
 * dead tokens.
 */
export const zaiProjectTokenHook: AfterExchangeHook = async (credentials, context) => {
	const ctx: BizContext = { fetch: context.fetch, kind: "token-exchange", signal: context.signal };
	const zaiOauthJwt = trimmedString(credentials.access);
	const zcodeJwt = isRecord(context.raw)
		? trimmedString(isRecord(context.raw.data) ? context.raw.data.token : undefined)
		: undefined;
	const bizToken = await businessLogin(credentials.access, ctx);
	return {
		...credentials,
		...(await issueProjectToken(bizToken, ctx)),
		refresh: bizToken,
		...(zcodeJwt && zaiOauthJwt ? { zcodeJwt, zaiOauthJwt } : {}),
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
	const ctx: BizContext = { fetch, kind: "token-refresh", signal };
	return { ...credentials, ...(await issueProjectToken(credentials.refresh, ctx)) };
};
