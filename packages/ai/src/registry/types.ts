/**
 * Single-source provider auth model. Every provider — model providers,
 * gateways, search/tool credentials, and login-only flows — is described by
 * one {@link ProviderDefinition}, built by `./build.ts` from the compiled
 * `rules/auth/<id>.kdl` policy in `@oh-my-pi/pi-catalog` plus optional
 * TypeScript transport hooks. The legacy scattered structures
 * (`serviceProviderMap`, `builtInOAuthProviders`, the refresh/login
 * switches, and the CLI callback maps) are all *derived* from
 * the registry of these definitions. Adding a provider is one new
 * `auth/<id>.kdl`. Model-catalog metadata (default model, model-manager
 * factory, catalog discovery) lives in `@oh-my-pi/pi-catalog`'s descriptor
 * table.
 */

import type { Api, FetchImpl, Model, SimpleStreamOptions, StreamOptions } from "../types";
import type { OAuthRefreshReason } from "../auth/types";
import type { SignOutHook } from "./hooks/types";
import type { OAuthController, OAuthCredentials } from "./oauth/types";

/**
 * API-key environment fallback: either a single env var name (e.g.
 * `"OPENAI_API_KEY"`) or a resolver that inspects several env vars / probes
 * the host (Vertex ADC, Bedrock credential chains, …).
 */
export type KeyResolver = string | (() => string | undefined);

/** Credentials are resolved by the provider transport rather than used as a bearer string. */
export const AUTHENTICATED_SENTINEL = "<authenticated>";

export interface PreparedProviderRequest {
	readonly model: Model<Api>;
	readonly options: StreamOptions;
}

export type ProviderRequestPreparer = (model: Model<Api>, options: StreamOptions) => PreparedProviderRequest;
export type ProviderModelPreparer = (model: Model<Api>) => Model<Api>;
export type ProviderSimpleOptionsMapper = (options: SimpleStreamOptions) => Readonly<Record<string, unknown>>;

export interface ProviderModelDiscoveryConfig {
	readonly apiKey?: string;
	readonly baseUrl?: string;
	readonly fetch?: FetchImpl;
	readonly authenticated?: boolean;
}

export type ProviderModelDiscoveryPreparer = (config: ProviderModelDiscoveryConfig) => ProviderModelDiscoveryConfig;

/**
 * Declarative description of a single provider's auth/login wiring. All
 * fields are optional except `id`/`name`; presence of a field opts the
 * provider into a derived structure:
 *
 * - `envKeys` present ⇒ env-var fallback in `getEnvApiKey`, overriding the
 *   catalog table's `envVars` for that provider.
 * - `login` present ⇒ shown in the `/login` list
 *   (unless `showInLoginList === false`) and dispatchable via `AuthStorage.oauth.login`.
 * - `callbackPort` present ⇒ entry in the auth-broker `CALLBACK_PORTS` map.
 * - `pasteCodeFlow` ⇒ member of `PASTE_CODE_LOGIN_PROVIDERS`.
 *
 * Heavy OAuth flow modules MUST be reached through the lazy hook tables in
 * `./hooks` so they stay out of the eager startup graph.
 */
export interface ProviderDefinition {
	readonly id: string;
	readonly name: string;
	/** Login-list availability flag. Defaults to true when shown. */
	readonly available?: boolean;
	/** Whether to surface in the interactive login list. Defaults to true when `login` is present. */
	readonly showInLoginList?: boolean;
	// --- env-var fallback (the catalog table's `envVars` supplies plain names; set this only for computed resolvers) ---
	readonly envKeys?: KeyResolver;
	/** Provider transport can authenticate without a resolved API-key string. */
	readonly allowsMissingApiKey?: boolean;
	/** APIs whose provider transport resolves credentials without a stored account. */
	readonly nativeAuthApis?: readonly string[];
	/** Provider-owned model normalization that must run before API-specific option mapping. */
	readonly prepareModel?: ProviderModelPreparer;
	/** Provider-owned request shaping applied before generic API dispatch. */
	readonly prepareRequest?: ProviderRequestPreparer;
	/** Provider-owned request shaping for embeddings only; chat's `prepareRequest` never runs there. */
	readonly prepareEmbeddingRequest?: ProviderRequestPreparer;
	/** Provider-owned projection from the generic simple-stream option bag. */
	readonly mapSimpleOptions?: ProviderSimpleOptionsMapper;
	/** Provider-owned authentication and endpoint setup for model discovery. */
	readonly prepareModelDiscovery?: ProviderModelDiscoveryPreparer;
	/** Whether a stored API key is this provider's keyless marker (an empty optional-key login), not a credential. */
	readonly isKeylessApiKey?: (apiKey: string) => boolean;
	// --- interactive login (OAuthProviderInterface-compatible) ---
	/** Interactive login; flows that need `onPrompt`/`onAuth` reject a bare controller at runtime. */
	readonly login?: (callbacks: OAuthController) => Promise<OAuthCredentials | string>;
	/**
	 * Refresh a stored grant; the signal bounds provider network work to refresh ownership.
	 * `reason` is why the refresh was requested; undefined means the grant is near expiry.
	 */
	readonly refreshToken?: (
		credentials: OAuthCredentials,
		signal?: AbortSignal,
		reason?: OAuthRefreshReason,
	) => Promise<OAuthCredentials>;
	readonly getApiKey?: (credentials: OAuthCredentials) => string;
	/** Forget a removed login's secrets kept outside `agent.db` and revoke it upstream (`sign-out hook=`). */
	readonly signOut?: SignOutHook;
	/** Store OAuth credentials under a different provider id (e.g. `openai-codex-device` ⇒ `openai-codex`). */
	readonly storeCredentialsAs?: string;
	// --- coding-agent login UX ---
	/** Auth-broker local callback-server port. Presence ⇒ entry in `CALLBACK_PORTS`. */
	readonly callbackPort?: number;
	/** OAuth flow needs a pasted code/redirect URL rather than a callback server. */
	readonly pasteCodeFlow?: boolean;
}
