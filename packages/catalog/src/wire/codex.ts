/**
 * Constants for OpenAI Codex (ChatGPT OAuth) backend
 */

export const CODEX_BASE_URL = "https://chatgpt.com/backend-api";

const OFFICIAL_CODEX_URL = new URL(CODEX_BASE_URL);

/** Strict official-Codex endpoint check; exact origin or a path boundary after {@link CODEX_BASE_URL}. */
export function isOfficialCodexApiUrl(baseUrl: string | undefined): boolean {
	if (!baseUrl) return true;
	try {
		const candidate = new URL(baseUrl);
		const candidatePath = candidate.pathname.replace(/\/+$/, "");
		return (
			candidate.origin === OFFICIAL_CODEX_URL.origin &&
			(candidatePath === OFFICIAL_CODEX_URL.pathname || candidatePath.startsWith(`${OFFICIAL_CODEX_URL.pathname}/`))
		);
	} catch {
		return false;
	}
}

/**
 * Pinned OpenAI Codex client version (corresponds to @openai/codex package version):
 * the floor and offline fallback for `getCodexClientVersion()` in `./codex-version`,
 * which tracks the latest npm release at runtime. Read the version through that
 * function, not this constant. Updated from npm by `bun run check-spoofed-versions --update`.
 *
 * The backend version-gates model availability against this value on both
 * `/models?client_version=` and `/responses`, independently of a model's
 * declared `minimal_client_version`: GPT-6.1 Sol declares 0.153.0 yet is
 * omitted from `/models` at 0.155.1 and listed at 0.159.0. An older pin
 * silently hides newer SKUs from discovery.
 */
export const CODEX_CLIENT_VERSION = "0.172.0";

export const OPENAI_HEADERS = {
	BETA: "OpenAI-Beta",
	/** Codex feature-negotiation header; values identify opt-in wire protocols. */
	CODEX_BETA_FEATURES: "x-codex-beta-features",
	ACCOUNT_ID: "chatgpt-account-id",
	ORIGINATOR: "originator",
	VERSION: "version",
	/** Session correlation header (codex-rs `SESSION_ID_HEADER`); value is the session-id string. */
	SESSION_ID: "session-id",
	THREAD_ID: "thread-id",
	INSTALLATION_ID: "x-codex-installation-id",
	WINDOW_ID: "x-codex-window-id",
	TURN_METADATA: "x-codex-turn-metadata",
	PARENT_THREAD_ID: "x-codex-parent-thread-id",
	SUBAGENT: "x-openai-subagent",
	/** Responses Lite transport marker (codex-rs `add_responses_lite_header`); value is always `"true"`. */
	RESPONSES_LITE: "x-openai-internal-codex-responses-lite",
	/** DeviceCheck attestation envelope (codex-rs `X_OAI_ATTESTATION_HEADER`); sent on ChatGPT-OAuth requests. */
	ATTESTATION: "x-oai-attestation",
	/** Client-declared data residency for region-pinned enterprise workspaces. */
	RESIDENCY: "x-openai-internal-codex-residency",
	/**
	 * Model routing hint (codex-rs `X_CODEX_ROUTING_HINT_HEADER`): `model=<slug>`
	 * or `model=<slug>;tier=<service_tier>`; sent on every ChatGPT-OAuth
	 * Responses, compaction, and WebSocket handshake request. Built by
	 * {@link codexRoutingHint}.
	 */
	ROUTING_HINT: "x-codex-routing-hint",
} as const;

export const OPENAI_HEADER_VALUES = {
	BETA_RESPONSES_WEBSOCKETS_V2: "responses_websockets=2026-02-06",
	REMOTE_COMPACTION_V2: "remote_compaction_v2",
	ORIGINATOR_CODEX: "omp",
} as const;

export const URL_PATHS = {
	RESPONSES: "/responses",
	CODEX_RESPONSES: "/codex/responses",
	/** ChatGPT backend dictation route; it is not under `/codex` (that prefix 404s). */
	TRANSCRIBE: "/transcribe",
} as const;

export const JWT_CLAIM_PATH = "https://api.openai.com/auth" as const;

/**
 * Build the `x-codex-routing-hint` value for a request (codex-rs
 * `build_routing_hint_header`): the requested model slug plus the explicit
 * service tier when one is set. Callers set it only on ChatGPT-OAuth requests
 * to the Codex backend; API-key OpenAI traffic never carries it.
 */
export function codexRoutingHint(model: string, serviceTier: string | null | undefined): string {
	return serviceTier ? `model=${model};tier=${serviceTier}` : `model=${model}`;
}

/**
 * Extract account ID from a Codex JWT access token.
 * Returns undefined if the token is not a valid Codex JWT.
 */
export function getCodexAccountId(accessToken: string): string | undefined {
	try {
		const parts = accessToken.split(".");
		if (parts.length !== 3) return undefined;
		const decoded = Buffer.from(parts[1] ?? "", "base64").toString("utf-8");
		const payload = JSON.parse(decoded) as Record<string, unknown>;
		const auth = payload[JWT_CLAIM_PATH] as { chatgpt_account_id?: string } | undefined;
		return auth?.chatgpt_account_id ?? undefined;
	} catch {
		return undefined;
	}
}

/** Residency claim value of an account that is not region-pinned. */
const CODEX_UNCONSTRAINED_RESIDENCY = "no_constraint";

/**
 * Extract the account's data residency from a Codex JWT access token.
 *
 * Enterprise ChatGPT workspaces can be pinned to a region. Such a workspace
 * rejects a Codex request whose egress does not match it — HTTP 401
 * `Workspace is not authorized in this region.` — unless the client declares
 * the residency itself. The token already carries it, so no configuration is
 * needed: `chatgpt_data_residency` is the authoritative claim, with
 * `chatgpt_compute_residency` as the fallback for tokens that only carry that.
 *
 * Returns undefined for a non-JWT token, or for the (common) accounts that are
 * not region-pinned: their claims omit residency or carry the
 * {@link CODEX_UNCONSTRAINED_RESIDENCY} sentinel. The backend answers 404 to a
 * declared `no_constraint`, and codex-rs never sends it.
 */
export function getCodexResidency(accessToken: string): string | undefined {
	try {
		const parts = accessToken.split(".");
		if (parts.length !== 3) return undefined;
		const decoded = Buffer.from(parts[1] ?? "", "base64").toString("utf-8");
		const payload = JSON.parse(decoded) as Record<string, unknown>;
		const auth = payload[JWT_CLAIM_PATH] as
			| { chatgpt_data_residency?: unknown; chatgpt_compute_residency?: unknown }
			| undefined;
		for (const claim of [auth?.chatgpt_data_residency, auth?.chatgpt_compute_residency]) {
			if (typeof claim !== "string") continue;
			const residency = claim.trim();
			if (residency.length === 0) continue;
			// The first present claim is authoritative, so an unconstrained data
			// residency is not overridden by a compute residency.
			return residency.toLowerCase() === CODEX_UNCONSTRAINED_RESIDENCY ? undefined : residency;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * Adds the token's workspace residency to Codex request headers without
 * replacing a caller-supplied value.
 */
export function applyCodexResidencyHeader(headers: Headers | Record<string, string>, accessToken: string): void {
	const headerName = OPENAI_HEADERS.RESIDENCY;
	if (headers instanceof Headers) {
		if (headers.has(headerName)) return;
		const residency = getCodexResidency(accessToken);
		if (residency) headers.set(headerName, residency);
		return;
	}
	for (const configuredName in headers) {
		if (configuredName.toLowerCase() === headerName) return;
	}
	const residency = getCodexResidency(accessToken);
	if (residency) headers[headerName] = residency;
}

function setHeader(headers: Headers | Record<string, string>, name: string, value: string): void {
	if (headers instanceof Headers) headers.set(name, value);
	else headers[name] = value;
}

function setOrDeleteHeader(headers: Headers | Record<string, string>, name: string, value: string | undefined): void {
	if (value !== undefined) setHeader(headers, name, value);
	else if (headers instanceof Headers) headers.delete(name);
	else delete headers[name];
}

/**
 * Apply the shared Codex wire headers (account id, workspace residency, attestation,
 * routing hint, originator, session correlation, beta feature, and Responses Lite)
 * onto either a `Headers` instance or a plain header record.
 */
export function applyCodexRequestHeaders(
	headers: Headers | Record<string, string>,
	options: {
		accessToken: string;
		accountId?: string;
		attestation?: string;
		sessionId?: string;
		affinitySessionId?: string;
		routing?: { model: string; serviceTier?: string | null };
		betaFeature?: string;
		responsesLite?: boolean;
	},
): void {
	const accountId = options.accountId ?? getCodexAccountId(options.accessToken);
	if (accountId) setHeader(headers, OPENAI_HEADERS.ACCOUNT_ID, accountId);
	setOrDeleteHeader(
		headers,
		OPENAI_HEADERS.ROUTING_HINT,
		options.routing ? codexRoutingHint(options.routing.model, options.routing.serviceTier) : undefined,
	);
	applyCodexResidencyHeader(headers, options.accessToken);
	setOrDeleteHeader(headers, OPENAI_HEADERS.ATTESTATION, options.attestation);
	setHeader(headers, OPENAI_HEADERS.ORIGINATOR, OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
	if (options.betaFeature !== undefined) {
		setHeader(headers, OPENAI_HEADERS.CODEX_BETA_FEATURES, options.betaFeature);
	}
	if ("sessionId" in options) {
		setOrDeleteHeader(
			headers,
			OPENAI_HEADERS.SESSION_ID,
			options.sessionId ? (options.affinitySessionId ?? options.sessionId) : undefined,
		);
		setOrDeleteHeader(headers, "x-client-request-id", options.sessionId);
	}
	setOrDeleteHeader(headers, OPENAI_HEADERS.RESPONSES_LITE, options.responsesLite ? "true" : undefined);
}
