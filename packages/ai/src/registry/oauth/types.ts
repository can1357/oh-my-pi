import type { OAuthRefreshReason } from "../../auth/types";
import type { FetchImpl } from "../../types";
import type { DpopPrivateJwk } from "./dpop";

export type OAuthCredentials = {
	refresh: string;
	access: string;
	expires: number;
	enterpriseUrl?: string;
	projectId?: string;
	email?: string;
	accountId?: string;
	apiEndpoint?: string;
	/**
	 * OAuth client issued to this credential's registration. Sign in with ChatGPT
	 * stores the dynamic client identity separately from the access token so that
	 * refresh and reauthorization cannot accidentally switch clients.
	 */
	clientId?: string;
	/** Verified OpenID issuer for the credential's registered identity. */
	issuer?: string;
	/** Verified OpenID subject bound to the issued OAuth client. */
	subject?: string;
	/** ID token retained for authorized refresh and identity verification. */
	idToken?: string;
	/** Local-only successor of a rotated grant. The row is expired until its ID token is verified. */
	pendingChatGPTVerification?: { access: string; expires: number; idToken: string; receivedAt?: number };
	/**
	 * GitHub Copilot: the account meters usage in AI credits
	 * (`token_based_billing`), so requests record no premium-request estimate.
	 * Read at login and from each Copilot quota fetch; absent when unknown.
	 */
	tokenBasedBilling?: boolean;
	/**
	 * Organization/workspace the token is scoped to (e.g. an Anthropic org
	 * UUID or canonical Factory org ID). Lets one account email hold
	 * credentials for multiple subscriptions.
	 */
	orgId?: string;
	/** Human-readable organization name for display (may embed the email). */
	orgName?: string;
	/**
	 * Account residency region (e.g. `"eu"`), when the provider is
	 * region-partitioned. Captured at login; refreshed identity may update it
	 * when the account migrates, while failed lookups preserve the stored value.
	 * Residency selects the API host, not inference eligibility. For Kiro, the
	 * API region the login routes to.
	 */
	region?: string;
	/** Factory organization inference scope, independent of account residency. */
	inferenceRegion?: "global" | "eu" | "us";
	/** WorkOS selected organization; never used as a Factory API organization header. */
	activeOrganizationId?: string;
	/**
	 * Kiro AWS SSO-OIDC client binding (IAM Identity Center / Builder ID). Refresh
	 * must reuse the registered client at `oidc.{kiroOidcRegion}`; a row without
	 * `kiroClientId` is a Google/GitHub sign-in refreshed by the Kiro auth service.
	 */
	kiroClientId?: string;
	kiroClientSecret?: string;
	kiroOidcRegion?: string;
	/** Kiro profile ARN the login routes by; absent for Builder ID. Embeds the AWS account id, so never displayed. */
	kiroProfileArn?: string;
	/**
	 * DPoP (RFC 9449) private key the refresh token is bound to, generated at
	 * sign-in. Every refresh signs a proof with it.
	 */
	dpopKey?: DpopPrivateJwk;
	/** Latest `DPoP-Nonce` the token endpoint issued, so the next refresh skips its challenge. */
	dpopNonce?: string;
	/**
	 * Epoch ms of the interactive login that minted this grant. Set by
	 * `AuthStorage.oauth.login`; token refreshes preserve it. Providers with an
	 * absolute grant lifetime (Anthropic expires the whole refresh-token
	 * family ~30 days after authorization regardless of rotation) estimate
	 * re-login deadlines from it when {@link refreshExpires} is unknown.
	 */
	authorizedAt?: number;
	/**
	 * Epoch ms the server says the refresh token, and with it the login, ends.
	 * Set at login from the token response; a refresh can only bring it forward
	 * (see `mergeRefreshedCredential`).
	 */
	refreshExpires?: number;
	/**
	 * Space-separated scopes the token endpoint granted at login (`scope` in
	 * the token response), when the rule maps them. Lets callers skip features
	 * a narrower grant cannot use, such as Anthropic's 1-year login without
	 * `user:file_upload`. Absent on rows minted before scopes were recorded.
	 */
	scope?: string;
};

/** Id of a provider whose auth policy declares a `login` flow, or of a `registerOAuthProvider` custom provider. */
export type OAuthProviderId = string;

export type OAuthPrompt = {
	message: string;
	placeholder?: string;
	allowEmpty?: boolean;
	/** Request masked entry from interactive hosts. Hosts that cannot hide input must reject the prompt. */
	secret?: boolean;
	/**
	 * Marks the yes/no acceptance of a provider's `login-warning`, asked before any auth URL.
	 * Hosts that refuse pre-auth input (RPC) must still surface it; only an answer of "yes" continues.
	 */
	riskAcknowledgement?: boolean;
};

export type OAuthAuthInfo = {
	/**
	 * Full authorization URL. Suitable for direct browser launch, OSC 8
	 * hyperlinks, and clipboard when the target UI can guarantee the full
	 * string reaches the user unmodified.
	 */
	url: string;
	/**
	 * Short loopback URL that 302-redirects to {@link url}. Provided by flows
	 * that host the redirect on the same callback server they already run
	 * ({@link OAuthCallbackFlow}). UIs SHOULD prefer this as the copy target
	 * so viewport truncation cannot corrupt OAuth query parameters. Undefined
	 * for flows without a loopback callback server (device code, paste-code
	 * providers with fixed non-loopback redirects, etc.).
	 */
	launchUrl?: string;
	instructions?: string;
};

export interface OAuthProviderInfo {
	id: OAuthProviderId;
	name: string;
	available: boolean;
	loginGroup?: { title: string; label: string; order: number };
	/**
	 * Provider id the login stores credentials under, when it differs from `id`
	 * (e.g. `openai-codex-device` ⇒ `openai-codex`). Lets callers map a login
	 * entry back to the model provider it authenticates.
	 */
	storeCredentialsAs?: string;
}

/** Sign-in URL and accepted cookies for an isolated, host-owned browser. */
export type OAuthBrowserSessionRequest = {
	url: string;
	/** Cookie names in preference order; return the first non-empty matching value. */
	cookieNames: readonly string[];
};

export interface OAuthController {
	onAuth?(info: OAuthAuthInfo): void;
	onProgress?(message: string): void;
	/** Request pasted callback input; stop any visible prompt when `signal` aborts. */
	onManualCodeInput?(signal?: AbortSignal): Promise<string>;
	onPrompt?(prompt: OAuthPrompt): Promise<string>;
	/** Complete browser login and return one matching cookie value privately. Reject on cancellation or failure. */
	onBrowserSession?(request: OAuthBrowserSessionRequest, signal?: AbortSignal): Promise<string>;
	signal?: AbortSignal;
	fetch?: FetchImpl;
}

export interface OAuthLoginCallbacks extends OAuthController {
	onAuth: (info: OAuthAuthInfo) => void;
	onPrompt: (prompt: OAuthPrompt) => Promise<string>;
}

export interface OAuthProviderInterface {
	readonly id: OAuthProviderId;
	readonly name: string;
	readonly sourceId?: string;
	login(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials | string>;
	/**
	 * Refresh a stored grant; the signal bounds provider network work to refresh ownership.
	 * `reason` is why the refresh was requested; undefined means the grant is near expiry.
	 */
	refreshToken?(
		credentials: OAuthCredentials,
		signal?: AbortSignal,
		reason?: OAuthRefreshReason,
	): Promise<OAuthCredentials>;
	getApiKey?(credentials: OAuthCredentials): string;
	/** Store resulting OAuth credentials under a different provider id. */
	readonly storeCredentialsAs?: string;
}
