/**
 * Shared type vocabulary of the compiled compat rules: the JSON shape emitted
 * by `scripts/compat-compiler` into `rules.json`, plus the structured
 * identity/resolve types the runtime engine (`taxonomy.ts`, `cascade.ts`,
 * `behavior.ts`, `resolve.ts`) exposes to consumers.
 */
import type { Effort } from "../effort";
import type { Api, KindApiKind, ModelTokenizer, ThinkingControlMode, TokenCost } from "../types";
import type { RevisionOp } from "./revision";

/** Class-membership matcher kinds, most to least specific. */
export type MatcherKind = "exact" | "bounded" | "namespace" | "prefix" | "glob";

/** One compiled class-membership matcher (token pre-lowercased). */
export interface CompiledMatcher {
	kind: MatcherKind;
	token: string;
	/** Namespace matchers only: accept dot/colon segments with token boundaries. */
	bounded?: boolean;
}

/** One compiled product-family rule (glob pre-lowercased). */
export interface CompiledFamily {
	id: string;
	glob: string;
	priority: number;
}

/** One compiled revision-extraction prefix (pre-lowercased). */
export interface CompiledRevisionPrefix {
	prefix: string;
	anywhere?: boolean;
}

interface CompiledIdentityOverrideFields {
	id: string;
	provider?: string;
	logical?: string;
	class?: string;
	family?: string;
	/** Canonical `major.minor.patch`. */
	revision?: string;
	effort?: Effort | "off";
	thinkingVariant?: boolean;
	rationale: string;
	provenance: string;
	expiresAtMs?: number;
}

/** One compiled reviewed identity correction with exactly one bare-model selector. */
export type CompiledIdentityOverride = CompiledIdentityOverrideFields &
	(
		| {
				/** Exact bare-model selector. */
				model: string;
				glob?: never;
		  }
		| {
				model?: never;
				/** Anchored, case-insensitive bare-model glob. */
				glob: string;
		  }
	);

/** One compiled model class: matchers, families, revision rules, overrides. */
export interface CompiledClass {
	id: string;
	matchers: CompiledMatcher[];
	families: CompiledFamily[];
	revisionPrefixes: CompiledRevisionPrefix[];
	skipBare: string[];
	overrides: CompiledIdentityOverride[];
}

/** One collapse suffix rule (thinking or effort variant). */
export interface CompiledCollapseSuffix {
	suffix: string;
	/** Present on `effort-suffix` rules. */
	effort?: Effort | "off";
	/** True on `thinking-suffix` rules. */
	thinking?: boolean;
	exceptBarePrefix?: string;
}

/** One provider-scoped effort-lane suffix rule. */
export interface CompiledEffortLane {
	suffix: string;
	providers: string[];
	barePrefix?: string;
}

/** One provider-scoped routing-variant suffix rule. */
export interface CompiledRoutingVariant {
	suffix: string;
	providers: string[];
}

/** One reviewed provider-scoped effort-sibling family seed. */
export interface CompiledEffortFamily {
	provider: string;
	logical: string;
	aliases: string[];
}
/** Per-effort routing tier keys (`"off"` = thinking disabled). */
export type VariantTier = Effort | "off";

/**
 * Revision placeholder in a templated `variant-family` (`gemini-{rev}-flash`).
 * A family whose id carries it is instantiated once per live revision that
 * discovery advertises, so new generations of a lineage collapse without a
 * new reviewed entry.
 */
export const REVISION_PLACEHOLDER = "{rev}";

/**
 * One reviewed provider-scoped variant family: a logical model whose provider
 * serves per-effort/thinking sibling wire ids, with explicit routing, ladder,
 * and wire facts. Compiled from `variant-family` nodes in `_collapse.kdl`.
 */
export interface CompiledVariantFamily {
	provider: string;
	id: string;
	name: string;
	/**
	 * Revision constraint (`">=3.6"`) gating instantiation of a
	 * {@link REVISION_PLACEHOLDER} template; absent on concrete families.
	 */
	revision?: string;
	/** Member wire ids in priority order. */
	members: string[];
	/** Preferred default wire id when live. */
	defaultMember?: string;
	/** Wire ids upstream no longer serves. */
	retiredMembers?: string[];
	/** Per-effort upstream wire id. */
	routing: Partial<Record<VariantTier, string>>;
	/** Explicit per-effort thinking budgets (budget-mode families). */
	effortBudgets?: Partial<Record<Effort, number>>;
	/** Thinking control mode of the collapsed surface. */
	mode?: ThinkingControlMode;
	/** Effort ladder of the collapsed surface, least → most intensive. */
	efforts?: Effort[];
	defaultLevel?: Effort;
	requiresEffort?: boolean;
	suppressWhenOff?: boolean;
	/** Collapsed spec carries no thinking surface (single-wire-id renames). */
	noThinking?: boolean;
	preserveAbsentEffortRoutes?: boolean;
	/** Retired/recycled selector ids aliasing to this family without membership. */
	extraAliases?: string[];
}

/** The single collapse vocabulary. */
export interface CompiledCollapse {
	suffixes: CompiledCollapseSuffix[];
	/** Bounded (possibly infix) tokens naming the thinking sibling of a bare twin; pair derivation only. */
	pairTokens: string[];
	lanes: CompiledEffortLane[];
	routingVariants: CompiledRoutingVariant[];
	effortFamilies: CompiledEffortFamily[];
	/** Reviewed per-provider variant families (hand-curated routing). */
	variantFamilies: CompiledVariantFamily[];
	/** Provider-scoped selector aliases: `provider → { alias → logical id }`. */
	providerAliases: Record<string, Record<string, string>>;
}

/** The discovery vocabulary. */
export interface CompiledDiscovery {
	canonicalRecovery: string[];
	responsesHintGroups: string[][];
	responsesRouteModels: Record<string, string[]>;
	billingVariantSuffixes: string[];
	/** Routing/quantization markers resellers append without changing identity. */
	trailingMarkers: string[];
	/** Markers stripped only for proxy-reference recovery, never canonical coalescing. */
	referenceOnlyTrailingMarkers: string[];
	/** The reference-only markers the frontier chart folds into the model they serve. */
	frontierTrailingMarkers: string[];
	/** Provider → reviewed base ids the generator projects `-pro` reasoning aliases from. */
	proReasoningAliases: Record<string, string[]>;
	/** Providers swept for stale generated pro aliases during regeneration. */
	proReasoningSweep: string[];
	/** Vendor-lineage tokens anchoring canonical-family extraction and version-separator insertion. */
	canonicalFamilyTokens: string[];
	/** Reseller wrapper prefixes stripped during canonical candidate expansion. */
	wrapperPrefixes: string[];
	/** Synthetic namespace prefixes (`hf:`) stripped during canonical candidate expansion. */
	syntheticPrefixes: string[];
}

/** Compiled taxonomy: identity classes plus collapse/discovery vocabularies. */
export interface CompiledTaxonomy {
	classes: CompiledClass[];
	collapse: CompiledCollapse;
	discovery: CompiledDiscovery;
}

/** One compiled `models` selector alternative. */
export interface CompiledSelector {
	kind: "exact" | "glob" | "token";
	value: string;
}

/** One comparison term of a compiled revision constraint. */
export interface CompiledRevisionTerm {
	op: RevisionOp;
	revision: string;
}

/** One compiled cascade conjunction rule. */
export interface CompiledRule {
	/** `file:line` diagnostic label. */
	source: string;
	class?: string;
	providers?: string[];
	/** Request adapter identifiers matched by an `on-api` selector. */
	apis?: string[];
	/** Selected upstream behind a deployment, matched by `on-upstream`. */
	upstreams?: string[];
	family?: string;
	revision?: CompiledRevisionTerm[];
	models?: CompiledSelector[];
	priority?: number;
	/** Wire axis assignments keyed by resolved camelCase field. */
	wire?: Record<string, unknown>;
	/** Thinking axis assignments keyed by `ThinkingConfig` field. */
	thinking?: Record<string, unknown>;
	/** Catalog-data axis assignments. */
	catalog?: Record<string, unknown>;
}

/** Compiled cascade: flat rule list in file order. */
export interface CompiledCascade {
	rules: CompiledRule[];
}

/** Exact/prefix/substring/glob matcher token list used by behavior nodes. */
export interface CompiledMatchList {
	exact?: string[];
	prefix?: string[];
	substring?: string[];
	glob?: string[];
	/** Bounded identifier tokens: match when a non-alphanumeric-delimited part equals the token. */
	token?: string[];
}

/** Conservative include/exclude prefix heuristic for discovered OpenAI ids. */
export interface CompiledResponsesHeuristic {
	includePrefixes: string[];
	excludePrefixes: string[];
	excludeSubstrings: string[];
}

/** Extra declared operations for discovered provider models. */
export interface CompiledModelOperations {
	provider: string;
	models: CompiledMatchList;
	operations: string[];
}

/** Cursor effort-suffix sibling vocabulary. */
export interface CompiledCursorEffort {
	familyMarker: string;
	tiers: string[];
}

/** One fixed Cursor `requestedModel` parameter. */
export interface CompiledCursorParameter {
	model: string;
	id: string;
	value: string;
}

/** One provider quota-scope table. */
export interface CompiledQuotaRule {
	provider: string;
	/** Tier used when no exact or fallback membership matches. */
	defaultTier?: string;
	tiers: { label: string; models: string[] }[];
	fallbacks: { label: string; substring: string }[];
}

/** Provider-default wire model for model-less hosted operations. */
export interface CompiledHostedDefault {
	provider: string;
	model: string;
}

/** One API-routing alternative within an `api-routes` node. */
export interface CompiledApiRoute {
	api: string;
	match: CompiledMatchList;
	stripPrefix?: boolean;
}

/** Provider API-routing table for discovered model ids. */
export interface CompiledApiRoutes {
	provider: string;
	default?: string;
	routes: CompiledApiRoute[];
}

/** One provider model-limits pin. */
export interface CompiledModelLimits {
	provider: string;
	limits: { model: string; context?: number; maxTokens?: number }[];
}

/** Provider roster exclusion list (non-text SKUs, unsupported surfaces). */
export interface CompiledExcludeModels {
	provider: string;
	match: CompiledMatchList;
}

/** Exact upstream discovery modes excluded from one provider's coding-model roster. */
export interface CompiledExcludeDiscoveryModes {
	provider: string;
	modes: string[];
}

/** Provider plan-requirement tiers keyed by matcher token lists. */
export interface CompiledPlanRequirement {
	provider: string;
	tiers: { tier: string; match: CompiledMatchList }[];
}

/** Cross-provider pricing-peer aliases for one provider. */
export interface CompiledPricingPeer {
	provider: string;
	peers: string[];
	aliases: { model: string; peerId: string }[];
}

/** Provider timezone assumption for offset-less absolute retry-reset timestamps. */
export interface CompiledRetryResetTimezone {
	provider: string;
	/** Exact upstream endpoint whose custom provider IDs inherit this offset. */
	baseUrl?: string;
	offset: string;
}

/** Compiled runtime behavior vocabulary (`runtime/behavior.kdl`). */
export interface CompiledBehavior {
	/** Upstream raw-text tokenizer assignments by exact, lowercased bare wire ID. */
	modelTokenizers: Record<string, ModelTokenizer>;
	openaiResponsesHeuristic?: CompiledResponsesHeuristic;
	modelOperations: CompiledModelOperations[];
	cursorEffort?: CompiledCursorEffort;
	cursorParameters: CompiledCursorParameter[];
	quotaTiers: CompiledQuotaRule[];
	hostedDefaults: CompiledHostedDefault[];
	apiRoutes: CompiledApiRoutes[];
	modelLimits: CompiledModelLimits[];
	excludeDiscoveryModes: CompiledExcludeDiscoveryModes[];
	excludeModels: CompiledExcludeModels[];
	planRequirements: CompiledPlanRequirement[];
	pricingPeers: CompiledPricingPeer[];
	retryResetTimezones: CompiledRetryResetTimezone[];
	retiredProviders: string[];
	/** Hosts whose prefix caches benefit from a stable append-only conversation. */
	appendOnlyContextProviders: string[];
	referenceIsolatedProviders: string[];
	/** Built-in model selector chains per agent role, keyed by role in declaration order. */
	roleDefaults: Record<string, string[]>;
}

/**
 * A string setting from `auth/*.kdl` that may be overridden by environment
 * variables (consulted in order before `value`), stored obfuscated, or
 * resolved at runtime by a named `@oh-my-pi/pi-ai` hook.
 */
export interface CompiledAuthValue {
	value?: string;
	env?: string[];
	/** `base64`: the rule tree stores the value base64-encoded; decode before use. */
	encoding?: "base64";
	/** Hook name resolving the value at runtime; mutually exclusive with `value`. */
	hook?: string;
}

/** One API-key validation probe run after the user pastes a key. */
export type CompiledAuthValidation =
	| {
			kind: "chat-completions";
			label?: string;
			baseUrl: string;
			model: string;
			tolerateModelDenied?: boolean;
			maxTokensField?: "max_tokens" | "max_completion_tokens";
			maxTokens?: number;
			optional?: boolean;
			/** With `optional`: a 403 also trusts the key; only a 401 rejects it. */
			trustForbidden?: boolean;
	  }
	| {
			kind: "anthropic-messages";
			label?: string;
			baseUrl: string;
			model: string;
			optional?: boolean;
			trustForbidden?: boolean;
	  }
	| {
			kind: "models-endpoint";
			label?: string;
			url: string;
			/** Model id the response roster must list; proves plan entitlement, not just key validity. */
			model?: string;
			/** Env var holding an alternate base URL; `baseUrlPath` is appended to it. */
			baseUrlEnv?: string;
			/** Path segment ensured on the `baseUrlEnv` value (appended when absent) before `baseUrlPath` is applied — e.g. `/v1` for bases that may be bare origins. */
			baseUrlAppend?: string;
			/** Path appended to the `baseUrlEnv` value (default `/models`), for bases that exclude the API version. */
			baseUrlPath?: string;
			/** Hook returning extra request headers (may throw a configuration error). */
			headersHook?: string;
			optional?: boolean;
			trustForbidden?: boolean;
	  };

/** Paste-an-API-key login: optional browser hint, prompt, optional validation. */
export interface CompiledApiKeyLogin {
	kind: "api-key";
	authUrl?: string;
	instructions?: string;
	prompt: string;
	placeholder?: string;
	/** Returned for an empty paste; presence also allows an empty answer. */
	emptyFallback?: string;
	normalize?: "strip-bearer";
	validate?: CompiledAuthValidation;
}

/** How one `OAuthCredentials` field is derived from a token response. */
export interface CompiledCredentialField {
	/** Dot path into the JSON response body. */
	path?: string;
	/** JWT claim name read from the access token payload (first present wins). */
	claim?: string[];
	literal?: string;
}

/** Expiry derivation for a token response. */
export type CompiledCredentialExpiry =
	| { mode: "seconds"; path: string; fromPath?: string; skewMs: number; fallbackMs?: number }
	| { mode: "jwt"; skewMs: number; fallbackMs?: number }
	| { mode: "never" };

/** Token-response → `OAuthCredentials` projection. */
export interface CompiledCredentialMap {
	access: CompiledCredentialField;
	refresh?: CompiledCredentialField;
	expires: CompiledCredentialExpiry;
	email?: CompiledCredentialField;
	accountId?: CompiledCredentialField;
	orgId?: CompiledCredentialField;
	orgName?: CompiledCredentialField;
	projectId?: CompiledCredentialField;
	apiEndpoint?: CompiledCredentialField;
	enterpriseUrl?: CompiledCredentialField;
	/** Dot path to the refresh token's remaining lifetime in seconds (`OAuthCredentials.refreshExpires`). */
	refreshExpiresIn?: string;
	/** Granted scopes (`OAuthCredentials.scope`), usually the response's `scope`. */
	scope?: CompiledCredentialField;
}

/** Bearer GET that enriches credentials with identity fields. */
export interface CompiledUserinfo {
	url: string;
	email?: string;
	accountId?: string;
}

/**
 * One token-endpoint style request. String `params` values may use
 * `{placeholders}` (`code`, `state`, `redirect_uri`, `code_verifier`,
 * `client_id`, `client_secret`, `refresh_token`, `device_code`, `scope`,
 * `base`); numeric values go out as JSON numbers.
 */
export interface CompiledOAuthRequest {
	url: CompiledAuthValue;
	body: "form" | "json";
	/** Include the grant's standard parameter set before `params`. */
	standard: boolean;
	params: Record<string, string | number>;
	headers: Record<string, string>;
	timeoutMs?: number;
}

/** Callback transport configuration for authorization-code logins. */
export interface CompiledCallback {
	port: number;
	/** Env var overriding `port` (`0` = random free port). */
	portEnv?: string;
	path: string;
	hostname: string;
	redirectUri?: CompiledAuthValue;
	portFallback: boolean;
	/** Second port the provider has also registered for this redirect URI. */
	fallbackPort?: number;
	manualOnly: boolean;
	/** Temporarily receive a custom-scheme redirect through the native OS handler. */
	nativeScheme: boolean;
}

/** Authorization-code login through a loopback, native-scheme, or manual callback. */
export interface CompiledOAuthCodeLogin {
	kind: "oauth-code";
	clientId?: CompiledAuthValue;
	clientSecret?: CompiledAuthValue;
	/** `{base}` placeholder source (the provider's API origin). */
	baseUrl?: CompiledAuthValue;
	/** `{auth}` placeholder source for the authorize, token, and userinfo URLs when the issuer is a separate host. */
	authUrl?: CompiledAuthValue;
	authorizeUrl: CompiledAuthValue;
	scopes: string[];
	scopeSeparator: string;
	pkce: boolean;
	state: "hex" | "uuid" | "none";
	/** Include the standard authorize query set before `authorizeParams`. */
	standardAuthorizeParams: boolean;
	authorizeParams: Record<string, string>;
	instructions?: string;
	callback: CompiledCallback;
	token: CompiledOAuthRequest;
	credential: CompiledCredentialMap;
	userinfo?: CompiledUserinfo;
	/** Hook run on the mapped credentials with the raw token response. */
	afterExchange?: string;
	/** Manual input starting with `prefix` is a pasted API key, validated at `validateUrl`. */
	pasteKey?: { prefix: string; validateUrl: string };
}

/** RFC 8628 device-code login. */
export interface CompiledDeviceCodeLogin {
	kind: "device-code";
	clientId: CompiledAuthValue;
	/** `{base}` placeholder source for request URLs. */
	baseUrl?: CompiledAuthValue;
	scopes: string[];
	scopeSeparator: string;
	/** Hook returning headers merged into every request of the flow. */
	headersHook?: string;
	device: CompiledOAuthRequest;
	token: CompiledOAuthRequest;
	response: {
		userCode: string;
		deviceCode: string;
		verificationUri: string;
		verificationUriComplete?: string;
		interval?: string;
		expiresIn?: string;
	};
	/** `{user_code}` placeholder allowed. */
	instructions: string;
	credential: CompiledCredentialMap;
	userinfo?: CompiledUserinfo;
	afterExchange?: string;
}

/** Login implemented entirely by a named hook. */
export interface CompiledCustomLogin {
	kind: "custom";
	hook: string;
}

export type CompiledLogin =
	| CompiledApiKeyLogin
	| CompiledOAuthCodeLogin
	| CompiledDeviceCodeLogin
	| CompiledCustomLogin;

/**
 * Token-endpoint refusals that prove a refresh grant dead: a 400/401 whose
 * RFC 6749 `error` code is in `codes`, unless its `error_description` equals
 * `exceptDescription`.
 */
export interface CompiledDeadGrant {
	codes: string[];
	exceptDescription?: string;
}

/** Refresh-token grant declared for a provider. */
export type CompiledRefresh =
	| { kind: "none" }
	| {
			kind: "hook";
			hook: string;
			/** Refresh once the access token is this close to expiry; the engine default otherwise. */
			windowMs?: number;
	  }
	| {
			kind: "request";
			token: CompiledOAuthRequest;
			/** Stored credential fields that must be present before refreshing. */
			require: string[];
			/** Sent space-joined as `scope`; a 400 `invalid_scope` retries once without it. */
			scopes?: string[];
			/** Refresh once the access token is this close to expiry; the engine default otherwise. */
			windowMs?: number;
			/** When set, only these refusals disable the login; every other refresh failure keeps it. */
			deadGrant?: CompiledDeadGrant;
			credential: CompiledCredentialMap;
			userinfo?: CompiledUserinfo;
			afterRefresh?: string;
			headersHook?: string;
	  };

/** One provider's compiled auth policy (`auth/<id>.kdl`). */
export interface CompiledAuthProvider {
	id: string;
	name: string;
	env?: { vars: string[] } | { hook: string };
	allowsMissingApiKey?: boolean;
	/** Login-sourced API keys use the provider's subscription quota rather than metered billing. */
	loginSubscription?: boolean;
	/**
	 * Concurrent LLM request ceiling for this provider's plan, per credential:
	 * requests queue in a credential-scoped lane through the slot broker on
	 * the same best-effort path as ordinary limits (with no broker, or a lost
	 * one, the request still dispatches under this process's own lane). A
	 * settings entry may lower it, never raise it.
	 */
	maxInFlight?: number;
	/** Qualify credential and usage-report identity by org when an email may have multiple subscriptions. */
	orgScopedIdentity?: boolean;
	/**
	 * Identity keys lead with the account id (`account:<sub>`, org-qualified
	 * when present) independent of email, for refresh-holding OAuth rows
	 * (`account-first-identity #true`). Refresh-less legacy rows fall through
	 * to the ordinary identity rules so they stay separate logins.
	 */
	accountFirstIdentity?: boolean;
	/**
	 * Auth-retry policy for this provider's account-bound denials
	 * (`auth-retry "account-bound"`): a covered 401/403 never rotates to a
	 * sibling credential, which would silently switch the account/org the
	 * request is billed under.
	 */
	authRetry?: string;
	/** Environment variables carrying this provider's own OAuth bearer, excluding borrowed API-key aliases. */
	oauthTokenEnv?: string[];
	/** APIs whose provider transport resolves credentials without a stored account. */
	nativeAuthApis?: string[];
	available?: boolean;
	showInLoginList?: boolean;
	/**
	 * Unix ms before which login pickers leave the provider out (a launch); it
	 * stays reachable by id, and stored logins keep serving requests.
	 */
	listedFrom?: number;
	/** Why the provider is turned off: no login, and no credential of any source reaches it. */
	disabled?: string;
	/** When {@link disabled} takes effect (`disabled … from="<instant>"`, Unix ms); always in effect when absent. */
	disabledFrom?: number;
	/**
	 * The `/login` menu this provider shares with related sign-in methods
	 * (`login-group` in `auth/_order.kdl`): `title` heads the menu, `label` is
	 * its row in the roster, `order` (from 1) is this member's place in it.
	 */
	loginGroup?: { title: string; label: string; order: number };
	/**
	 * Provider id whose brand logo this provider shows, for a regional or
	 * alternate deployment of another provider's product (`kimi-code` for
	 * `kimi-code-global`).
	 */
	logo?: string;
	/** Account risk a user must accept (by typing "yes") before a new login starts. */
	loginWarning?: string;
	/**
	 * What every surface calls the provider once an account is linked (such as
	 * "Acme Pro plan"); `name` stays the pre-sign-in `/login` label.
	 */
	connectedName?: string;
	/**
	 * One transcript line shown when a session starts using one of the provider's
	 * models (such as "Using your Acme Pro plan").
	 */
	activeNotice?: string;
	/** Shown once after each successful sign-in (such as the terms requests follow). */
	loginNotice?: string;
	/** The host's page where the user turns this app's access on or off. */
	manageUrl?: string;
	/** Public label for the host's account management link. */
	manageLabel?: string;
	/**
	 * OAuth scope a login must hold for the provider to serve requests. A login
	 * whose granted scope lacks it stays signed in with the provider off.
	 */
	requiredScope?: string;
	storeAs?: string;
	callbackPort?: number;
	pasteCode?: boolean;
	/**
	 * Logins are bound to a key that must stay on this machine (such as a DPoP
	 * key), so they stay in the local `agent.db`: the auth broker neither stores
	 * nor refreshes them.
	 */
	deviceBound?: boolean;
	/**
	 * Revokes the grant at the provider. A `label` opts into separate local sign-out and disconnect actions.
	 * `requireRefreshToken` (`require-refresh-token=#true`) gates Disconnect on a
	 * locally held refresh token; `forbidBrokerRemoval` (`forbid-broker-removal=#true`)
	 * hides broker/lent sentinel rows and rejects their direct removal.
	 */
	signOut?: { hook: string; label?: string; requireRefreshToken?: boolean; forbidBrokerRemoval?: boolean };
	apiKeyFormat: "bearer" | "structured";
	expiry?: "jwt-or-never";
	/** `api-key`: an OAuth login persists only `credentials.access` as a plain API key. */
	result?: "api-key";
	login?: CompiledLogin;
	refresh?: CompiledRefresh;
}

/** Compiled auth stratum: providers in `/login` display order. */
export interface CompiledAuth {
	providers: CompiledAuthProvider[];
}

/**
 * When a provider's seed rows enter the generated bundle:
 * - `always`: every regeneration; same-id upstream/discovery rows win dedup.
 * - `fallback`: only when authoritative catalog discovery did not succeed.
 * - `empty`: only when no other source produced a row for the provider.
 * - `never`: runtime-only; the provider's model manager is the sole consumer.
 */
export type SeedBundlePolicy = "always" | "fallback" | "empty" | "never";

/** Catalog-generation discovery settings (`discovery` node in `providers/<id>.kdl`). */
export interface CompiledProviderDiscovery {
	/** Human-readable name for generator log messages. */
	label: string;
	/** Env vars checked for a generation-time API key; defaults to the provider's `env`. */
	envVars?: string[];
	/** OAuth provider whose stored credential may stand in for an API key. */
	oauthProvider?: string;
	/** Discovery proceeds without credentials. */
	allowUnauthenticated?: boolean;
}

/**
 * One authored seed row: the intrinsic `ModelSpec` fields plus optional
 * explicit `thinking` / `compat` overrides compiled from the axis vocabulary
 * (keyed by resolved field, value-validated at compile time). `seeds.ts`
 * projects rows to `ModelSpec` at the JSON boundary.
 */
export interface CompiledSeedModel {
	id: string;
	name: string;
	api: Api;
	provider: string;
	baseUrl: string;
	reasoning: boolean;
	input: ("text" | "image" | "audio")[];
	/** Wire model id sent upstream when it differs from the row id (`request-model-id`). */
	requestModelId?: string;
	supportsTools?: boolean;
	cost: TokenCost;
	contextWindow: number | null;
	maxTokens: number | null;
	thinking?: Record<string, unknown>;
	compat?: Record<string, unknown>;
}

/** A provider's authored seed rows (`seed` node in `providers/<id>.kdl`). */
export interface CompiledSeed {
	bundle: SeedBundlePolicy;
	/**
	 * `seed`: rows are prepended after upstream merging so they outrank same-id
	 * rows and never receive cross-provider reference fills. `upstream`
	 * (default): rows are appended and same-id upstream rows win.
	 */
	precedence: "upstream" | "seed";
	/** Rows in declaration order (inherited `models-from` rows appended last). */
	models: CompiledSeedModel[];
}

/**
 * One model provider's catalog entry: the non-code half of what the runtime
 * and generator know about a provider. A `providers/<id>.kdl` file
 * declares one by carrying `default-model`; files without it are wire-compat
 * only (custom provider ids such as `llama.cpp`).
 */
export interface CompiledProvider {
	id: string;
	/** Preferred model id when no explicit selection is made. */
	defaultModel: string;
	/** Whether the provider participates in automatic default selection (defaults to true). */
	automaticDefault?: boolean;
	/** Env vars consulted, in order, for the runtime API-key fallback. */
	envVars?: string[];
	/** The provider's own managed API base URL when its deployment has one (chat, discovery, usages, search). */
	baseUrl?: string;
	/** Env var naming an alternate base URL for that deployment; consumers keep override resolution in code. */
	baseUrlEnv?: string;
	/** The runtime creates a model manager even without a valid API key. */
	allowUnauthenticated?: boolean;
	/** Successful runtime discovery replaces bundled provider models instead of merging. */
	dynamicModelsAuthoritative?: boolean;
	/** Generator backfills never copy reasoning/input/limits from same-id rows on other hosts. */
	skipCrossProviderReferenceFills?: boolean;
	/** Runtime discovery keeps a bundled row's display name instead of the live one. */
	keepBundledNames?: boolean;
	/** Use the catalog display name instead of the model ID on model picker rows. */
	useModelNamesInPicker?: boolean;
	/** Present only for providers enrolled in `generate-models.ts` discovery. */
	discovery?: CompiledProviderDiscovery;
	/** Non-chat model kinds mapped to their runtime transport APIs. */
	kindApis?: Partial<Record<KindApiKind, Api>>;
	/** Authored bundled rows, when the provider cannot be discovered at generation time. */
	seed?: CompiledSeed;
}

/**
 * What an endpoint type names: a self-hosted serving engine or a gateway that
 * fronts other hosts. Declared by `endpoint-type` at a provider root.
 */
export type EndpointKind = "engine" | "gateway";

/**
 * One sufficient fingerprint of an endpoint type (`detect` under
 * `endpoint-type`); every present field must hold. Entry fields test every
 * entry of the `{base}/models` listing (an empty or unreadable listing never
 * matches them); header fields test every probed response; `get` names one
 * root-relative GET whose 2xx body carries the check.
 */
export interface EndpointDetectRule {
	/** Every `/models` entry's `owned_by` equals this literal (`owned-by`). */
	ownedBy?: string;
	/** Every `/models` entry has exactly these keys, sorted (`entry-keys`). */
	entryKeys?: string[];
	/** Every `/models` entry has at least these keys, sorted (`entry-has`). */
	entryHas?: string[];
	/** Some probed response's `Server` header value starts with this (`server`). */
	server?: string;
	/** Some probed response carries a header whose lowercased name starts with this (`header-prefix`). */
	headerPrefix?: string;
	/** Root-relative path (base URL minus a trailing `/v1`) that must answer 2xx; a JSON body unless `textPrefix` is set (`get`). */
	get?: string;
	/** Dotted path into the `get` JSON body that must be present (`json-key`). */
	jsonKey?: string;
	/** String the `jsonKey` value must equal (`json-equals`). */
	jsonEquals?: string;
	/** Text the `get` body must start with (`text-prefix`). */
	textPrefix?: string;
}

/** The complete compiled rule tree persisted as `rules.json`. */
export interface CompiledCompatRules {
	/** Compiled-format version; bump on incompatible shape changes. */
	version: 1;
	/** Hash of the serialized policy alone, excluding `hash` and `priceChanges`. */
	hash: string;
	/** Distinct effective price-change instants in the policy, ascending (Unix ms). */
	priceChanges: number[];
	/** Every compiled source file, `rules/`-relative, sorted. */
	files: string[];
	taxonomy: CompiledTaxonomy;
	cascade: CompiledCascade;
	behavior: CompiledBehavior;
	auth: CompiledAuth;
	/** Catalog provider entries keyed by provider id, sorted. */
	providers: Record<string, CompiledProvider>;
	/**
	 * Provider ids a custom provider may name as its endpoint type (models.yml
	 * `type`), keyed by id, sorted. Custom models then resolve that provider's
	 * rules under their own provider name.
	 */
	endpointTypes: Record<string, EndpointKind>;
	/**
	 * Other engine names that serve an endpoint type's wire (`alias` under
	 * `endpoint-type`), mapped to that type, sorted. models.yml `type` values
	 * naming one resolve to its type.
	 */
	endpointTypeAliases: Record<string, string>;
	/**
	 * Fingerprints of endpoint types (`detect` under `endpoint-type`), keyed by
	 * type, sorted; each type's rules keep declaration order. A type matches
	 * when any of its rules does.
	 */
	endpointTypeDetection: Record<string, EndpointDetectRule[]>;
}

/** Structured identity of one classified model. */
export interface ModelIdentity {
	/** Vendor lineage id, `"unknown"` when unclassified. */
	class: string;
	/** Product family within the class, when classified. */
	family?: string;
	/** Canonical `major.minor.patch`, when extracted. */
	revision?: string;
	/** Effort tier collapsed out of the id, when the id was an effort variant. */
	effort?: Effort | "off";
	/** Whether the id carried a thinking-variant suffix. */
	thinkingVariant?: boolean;
	/** Canonical logical id when it differs from the wire id. */
	logicalId?: string;
}

/** Structured identity and capability input to `resolveCascade`. */
export interface ResolveTarget {
	/** Deployment provider hosting the model. */
	provider: string;
	/** Request adapter used to serialize the model. */
	api: string;
	/** Actual upstream chosen for this request, not the deployment provider. */
	upstream?: string;
	/** Centrally classified vendor lineage. */
	class: string;
	/** Classified product family within the class, when known. */
	family?: string;
	/** Parsed model revision, when present in the identity. */
	revision?: string;
	/** Provider-relative model identifier. */
	model: string;
	/** Whether the model exposes a reasoning control surface. */
	reasoning: boolean;
}

/** Wire, thinking, and catalog assignments resolved for one target. */
export interface ResolvedAxes {
	wire: Record<string, unknown>;
	thinking: Record<string, unknown>;
	catalog: Record<string, unknown>;
	/**
	 * Reasoning capability after the exact-model effort upgrade: `true` when the
	 * target reported reasoning or an exact rule declares a ladder for it (the
	 * reviewed correction to metadata-less discovery rows). Compat resolvers
	 * read this instead of the raw spec flag, or one id resolves two different
	 * wire contracts depending on whether it came from discovery or the bake.
	 */
	reasoning: boolean;
}

/** Selected-route request dialect. Absent fields impose no deployment override. */
export interface RequestPolicy {
	completionsReasoningMode?: "none" | "effort" | "opt-in" | "forced-on";
	completionsReasoningHistory?: "omit" | "preserved" | "interleaved";
	/** Send `allow_missing_thinking` with the effort so tool-call turns may arrive without reasoning. */
	completionsAllowMissingThinking?: boolean;
	anthropicThinking?: "adaptive" | "adaptive-summarized" | "budget-interleaved" | "budget-effort";
	/** Advertise `fine-grained-tool-streaming-2025-05-14` on requests that carry tools. */
	anthropicToolStreamingBeta?: boolean;
	/** `OpenAI-Platform` header value the route sends on OpenAI-family wires. */
	openaiPlatformHeader?: string;
	responsesCacheRetention?: boolean;
	responsesVerbosity?: "low";
	responsesServiceTier?: "priority" | "ultrafast";
	responsesParallelToolCalls?: boolean;
	responsesSafetyIdentifier?: boolean;
	/** Default `tool_choice` to `auto` when the request carries tools and the caller picks none. */
	responsesToolChoiceAuto?: boolean;
	googleThinking?: "level" | "level-medium";
	/** Send no `temperature`, `topP` or `topK` in `generationConfig`. */
	googleOmitSampling?: boolean;
	/** Send `generationConfig.maxOutputTokens` as the model's output maximum. */
	googlePinMaxOutputTokens?: boolean;
	/** Replay the model's own turns as the native Gemini content it streamed. */
	googleNativeReplay?: boolean;
	/** The route locks its upstream for the session (`x-provider-routing-source: session_lock`). */
	routingSessionLock?: boolean;
}
