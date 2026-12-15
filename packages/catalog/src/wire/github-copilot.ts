import type { FetchImpl } from "../types";
import { isRecord } from "../utils";

/**
 * GitHub Copilot wire metadata: API-key envelope parsing and endpoint
 * derivation shared by catalog discovery and the pi-ai OAuth flow. The device
 * login / token refresh flow lives in `@oh-my-pi/pi-ai`'s registry.
 */

const COPILOT_CLI_VERSION = "1.0.82";
const COPILOT_CLI_USER_AGENT = `copilot/${COPILOT_CLI_VERSION}`;

/** Headers sent by Copilot CLI to GitHub API and OAuth endpoints. */
export const COPILOT_GITHUB_HEADERS = {
	"User-Agent": COPILOT_CLI_USER_AGENT,
} as const;

/** Copilot CLI identity sent to the Copilot API. */
export const COPILOT_CAPI_IDENTITY_HEADERS = {
	...COPILOT_GITHUB_HEADERS,
	"Editor-Version": COPILOT_CLI_USER_AGENT,
	"Copilot-Integration-Id": "copilot-developer-cli",
	"Copilot-Harness-Id": "copilot-sdk",
	"Openai-Intent": "conversation-agent",
} as const;

/**
 * Chat-surface identity for Copilot chat and model-policy requests.
 * Some Business organizations gate premium models per client surface and
 * block the CLI identity while allowing chat (issue #11372), so chat traffic
 * defaults to this id with `COPILOT_INTEGRATION_ID` as an explicit pin and a
 * one-shot CLI retry on denial. Model discovery keeps the CLI identity above:
 * it unlocks enterprise/experimental models and listing is not policy-gated
 * the way chat completions are.
 */
export const COPILOT_CHAT_INTEGRATION_ID = "copilot-chat" as const;

/**
 * Copilot API version sent on `api.githubcopilot.com` requests (`/models`,
 * chat endpoints). Newer versions unlock tiered context metadata: `/models`
 * reports the full long-context window in `capabilities.limits` plus per-tier
 * boundaries/prices under `billing.token_prices.{default,long_context}`.
 * Without it the endpoint serves default-tier limits only (e.g. 264k instead
 * of 1M for Claude Opus). Never send this to `api.github.com` REST endpoints —
 * they validate `X-GitHub-Api-Version` against the REST version vocabulary.
 */
export const COPILOT_API_VERSION = "2026-08-01" as const;

/** Headers shared by Copilot API model requests and model definitions. */
export const COPILOT_API_HEADERS = {
	...COPILOT_CAPI_IDENTITY_HEADERS,
	"X-GitHub-Api-Version": COPILOT_API_VERSION,
} as const;

/** Copilot CLI headers for user-initiated model discovery. */
export const COPILOT_DISCOVERY_HEADERS = {
	...COPILOT_API_HEADERS,
	"X-Initiator": "user",
} as const;

const MANAGED_COPILOT_HEADER_NAMES: Record<string, true> = {
	"user-agent": true,
	"editor-version": true,
	"copilot-integration-id": true,
	"copilot-harness-id": true,
	"openai-intent": true,
	"x-github-api-version": true,
	"x-initiator": true,
	"x-interaction-type": true,
};

/** Preserve model-specific headers while enforcing the current Copilot API identity. */
export function mergeCopilotApiHeaders(headers?: Readonly<Record<string, string>>): Record<string, string> {
	const merged: Record<string, string> = {};
	if (headers) {
		for (const name in headers) {
			const value = headers[name];
			if (value !== undefined && !MANAGED_COPILOT_HEADER_NAMES[name.toLowerCase()]) {
				merged[name] = value;
			}
		}
	}
	return { ...merged, ...COPILOT_API_HEADERS };
}

/**
 * Validate an explicit `Copilot-Integration-Id` override.
 * omp identifies as the Copilot CLI (`copilot-developer-cli`); some Business
 * organizations allow Chat clients but block CLI/agentic ones, rejecting every
 * model with HTTP 403 on an otherwise valid token (issue #11372). Callers pass
 * the raw `COPILOT_INTEGRATION_ID` value; blank or CR/LF-bearing values are
 * rejected so the header stays well-formed and the default identity applies.
 */
export function normalizeCopilotIntegrationId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed || /[\r\n]/.test(trimmed)) return undefined;
	return trimmed;
}

type GitHubCopilotApiKeyPayload = {
	token?: unknown;
	enterpriseUrl?: unknown;
	apiEndpoint?: unknown;
	tokenBasedBilling?: unknown;
};

export type ParsedGitHubCopilotApiKey = {
	accessToken: string;
	enterpriseUrl?: string;
	apiEndpoint?: string;
	/** The account meters usage in AI credits (`token_based_billing`); absent when unknown. */
	tokenBasedBilling?: boolean;
};

/** What `copilot_internal/user` reports about the account a GitHub token belongs to. */
export type GitHubCopilotAccountInfo = {
	apiEndpoint?: string;
	tokenBasedBilling?: boolean;
};

/**
 * Whether a `copilot_internal/user` body flags usage-based (AI credit) billing:
 * on the account or on its premium-interactions snapshot. True wins, then an
 * explicit false; undefined when neither field is a boolean.
 */
export function readCopilotTokenBilling(data: unknown): boolean | undefined {
	if (!isRecord(data)) return undefined;
	const snapshots = isRecord(data.quota_snapshots) ? data.quota_snapshots : undefined;
	const premium = snapshots && isRecord(snapshots.premium_interactions) ? snapshots.premium_interactions : undefined;
	const flags = [data.token_based_billing, premium?.token_based_billing];
	if (flags.includes(true)) return true;
	return flags.includes(false) ? false : undefined;
}

/**
 * Billing modes learned this process for bare GitHub tokens, keyed by a hash of
 * the token (never the token itself). A raw `COPILOT_GITHUB_TOKEN` has no
 * credential row to persist the mode on, so request-time billing reads it here.
 */
const learnedTokenBilling = new Map<string, boolean>();

function tokenBillingKey(token: string): string {
	return Bun.hash(token).toString(36);
}

/** Remember the billing mode `copilot_internal/user` reported for `token`, for this process. */
export function rememberCopilotTokenBilling(token: string, tokenBasedBilling: boolean): void {
	learnedTokenBilling.set(tokenBillingKey(token), tokenBasedBilling);
}

/** Forget the billing modes learned this process for `tokens` only. Tests use it to reset process-wide state without touching other tests' entries. */
export function resetCopilotTokenBillingForTesting(...tokens: string[]): void {
	for (const token of tokens) learnedTokenBilling.delete(tokenBillingKey(token));
}

/** A request key's billing mode: the one it carries, else the one learned for its token, else unknown. */
export function resolveCopilotTokenBilling(apiKey: ParsedGitHubCopilotApiKey): boolean | undefined {
	return apiKey.tokenBasedBilling ?? learnedTokenBilling.get(tokenBillingKey(apiKey.accessToken));
}

const PUBLIC_GITHUB_HOSTS = new Set(["api.github.com", "github.com", "www.github.com"]);

export function isPublicGitHubHost(host: string): boolean {
	return PUBLIC_GITHUB_HOSTS.has(host.trim().toLowerCase());
}

/** Canonical personal-Copilot API host. */
export const PERSONAL_GITHUB_COPILOT_BASE_URL = "https://api.githubcopilot.com" as const;

/** `true` when the resolved base URL is the canonical personal-Copilot host. */
export function isPersonalGitHubCopilotBaseUrl(baseUrl: string | undefined): boolean {
	return baseUrl === PERSONAL_GITHUB_COPILOT_BASE_URL;
}

export function normalizeGitHubCopilotEnterpriseDomain(input: string | undefined): string | undefined {
	const trimmed = input?.trim();
	if (!trimmed) return undefined;
	const normalized = normalizeDomain(trimmed) ?? trimmed.toLowerCase();
	if (!normalized || isPublicGitHubHost(normalized)) return undefined;
	return normalized;
}

export function normalizeGitHubCopilotApiEndpoint(input: string | undefined): string | undefined {
	const trimmed = input?.trim();
	if (!trimmed?.startsWith("https://")) return undefined;
	try {
		const url = new URL(trimmed);
		if (url.protocol !== "https:" || !url.hostname) return undefined;
		return trimmed.replace(/\/+$/, "");
	} catch {
		return undefined;
	}
}
/**
 * Read the plan-specific Copilot API endpoint and billing mode advertised for a
 * GitHub token. Login and raw environment-token discovery share this
 * best-effort probe. Pass a `signal` to bound it against the same discovery
 * deadline as `/models`; a stalled probe otherwise blocks discovery indefinitely.
 */
export async function discoverGitHubCopilotAccount(
	token: string,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
	/** The GitHub REST API host the token belongs to; GitHub Enterprise logins pass theirs. */
	githubApiBaseUrl = "https://api.github.com",
): Promise<GitHubCopilotAccountInfo> {
	try {
		const response = await fetchImpl(`${githubApiBaseUrl}/copilot_internal/user`, {
			headers: {
				Accept: "application/json",
				Authorization: `token ${token}`,
				...COPILOT_GITHUB_HEADERS,
			},
			signal,
		});
		if (!response.ok) return {};
		const data: unknown = await response.json();
		if (!isRecord(data)) return {};
		const endpoint = isRecord(data.endpoints) ? data.endpoints.api : undefined;
		const apiEndpoint = typeof endpoint === "string" ? normalizeGitHubCopilotApiEndpoint(endpoint) : undefined;
		const tokenBasedBilling = readCopilotTokenBilling(data);
		if (tokenBasedBilling !== undefined) rememberCopilotTokenBilling(token, tokenBasedBilling);
		return {
			...(apiEndpoint ? { apiEndpoint } : {}),
			...(tokenBasedBilling === undefined ? {} : { tokenBasedBilling }),
		};
	} catch {
		return {};
	}
}

/** The plan-specific Copilot API endpoint advertised for a GitHub token (see {@link discoverGitHubCopilotAccount}). */
export async function discoverGitHubCopilotApiEndpoint(
	token: string,
	fetchImpl: FetchImpl,
	signal?: AbortSignal,
): Promise<string | undefined> {
	return (await discoverGitHubCopilotAccount(token, fetchImpl, signal)).apiEndpoint;
}

export function parseGitHubCopilotApiKey(apiKeyRaw: string): ParsedGitHubCopilotApiKey {
	try {
		const parsed = JSON.parse(apiKeyRaw) as GitHubCopilotApiKeyPayload;
		if (typeof parsed.token === "string") {
			return {
				accessToken: parsed.token,
				enterpriseUrl:
					typeof parsed.enterpriseUrl === "string"
						? normalizeGitHubCopilotEnterpriseDomain(parsed.enterpriseUrl)
						: undefined,
				apiEndpoint:
					typeof parsed.apiEndpoint === "string"
						? normalizeGitHubCopilotApiEndpoint(parsed.apiEndpoint)
						: undefined,
				...(typeof parsed.tokenBasedBilling === "boolean" ? { tokenBasedBilling: parsed.tokenBasedBilling } : {}),
			};
		}
	} catch {}

	return { accessToken: apiKeyRaw };
}

export function normalizeDomain(input: string): string | null {
	const trimmed = input.trim();
	if (!trimmed) return null;
	try {
		const url = trimmed.includes("://") ? new URL(trimmed) : new URL(`https://${trimmed}`);
		return url.hostname;
	} catch {
		return null;
	}
}

export function getGitHubCopilotBaseUrl(enterpriseDomain?: string): string {
	const normalizedEnterpriseDomain = normalizeGitHubCopilotEnterpriseDomain(enterpriseDomain);
	if (!normalizedEnterpriseDomain) return "https://api.githubcopilot.com";
	const host = normalizedEnterpriseDomain.startsWith("copilot-api.")
		? normalizedEnterpriseDomain
		: `copilot-api.${normalizedEnterpriseDomain}`;
	return `https://${host}`;
}
