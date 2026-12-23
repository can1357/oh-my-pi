import { attach, create, Flag } from "./flags";

/**
 * No API key / credential was available to dispatch a request.
 *
 * The default message preserves the historical `"No API key for provider: X"`
 * wording, which {@link Flag.AuthFailed}'s regex (`no api key`) keys off — but
 * the flag is also attached structurally so classification never depends on the
 * exact phrasing.
 */
export class MissingApiKeyError extends Error {
	readonly provider: string | undefined;

	constructor(provider?: string, message?: string) {
		super(message ?? (provider ? `No API key for provider: ${provider}` : "No API key available"));
		this.name = "MissingApiKeyError";
		this.provider = provider;
		attach(this, create(Flag.AuthFailed));
	}
}

/** The provider is turned off in its auth rules (`disabled "<reason>"`), so nothing may call it. */
export class ProviderDisabledError extends MissingApiKeyError {
	readonly reason: string;

	constructor(provider: string, reason: string) {
		super(provider, `${provider} is turned off: ${reason}`);
		this.name = "ProviderDisabledError";
		this.reason = reason;
	}
}

/**
 * The provider's stored login is encrypted and this process cannot open it: the
 * OS credential vault withholds the master key (a locked keychain) or holds
 * another one. The login itself is intact.
 */
export class SealedCredentialError extends MissingApiKeyError {
	constructor(provider: string) {
		super(
			provider,
			`The stored login for ${provider} cannot be decrypted: the OS credential vault is locked or does not hold its master key. ` +
				"Unlock the vault (macOS: `security unlock-keychain`) and retry, or log in again.",
		);
		this.name = "SealedCredentialError";
	}
}

/**
 * Every usable OAuth credential for a provider failed to refresh with a
 * retryable error (network blip, timeout, 5xx). The stored credentials are
 * intact, so this is classified transient: retrying the request can succeed,
 * unlike {@link MissingApiKeyError}. The refresh failure is kept as `cause`.
 */
export class OAuthRefreshUnavailableError extends Error {
	readonly provider: string;

	constructor(provider: string, cause: unknown) {
		super(
			`OAuth token refresh failed for provider ${provider}: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
		this.name = "OAuthRefreshUnavailableError";
		this.provider = provider;
		attach(this, create(Flag.Transient));
	}
}

/**
 * Every account a session restricted with a hard `reservePct` may use is
 * inside its reserve or cannot be measured, so none may serve it. Carries
 * HTTP status 429; `retryAtMs` is the earliest reset of a window holding one
 * of them, when their usage reports give one, or else when a blocked one's
 * block lifts. The message classifies as a usage limit unless every account is
 * merely "unmeasured": a missing report is no evidence of spent quota.
 */
export class UsageReserveError extends Error {
	readonly status = 429;
	readonly provider: string;
	readonly reservePct: number;
	readonly retryAtMs: number | undefined;

	constructor(
		provider: string,
		reservePct: number,
		retryAtMs: number | undefined,
		reason: "held" | "unmeasured" = "held",
	) {
		super(
			(reason === "unmeasured"
				? `No ${provider} account this session may use could be measured against its usage reserve`
				: `Usage limit: no ${provider} account this session may use is measured above its usage reserve`) +
				` (${reservePct}%, or the account's own reserve if larger)` +
				(retryAtMs === undefined ? "" : `; earliest retry at ${new Date(retryAtMs).toISOString()}`),
		);
		this.name = "UsageReserveError";
		this.provider = provider;
		this.reservePct = reservePct;
		this.retryAtMs = retryAtMs;
	}
}

/** A user-facing login flow required an `onPrompt` callback that was not supplied. */
export class OnPromptRequiredError extends Error {
	constructor(providerLabel: string) {
		super(`${providerLabel} login requires onPrompt callback`);
		this.name = "OnPromptRequiredError";
	}
}

/** An interactive login asked for an API key but the user supplied an empty value. */
export class ApiKeyRequiredError extends Error {
	constructor(message = "API key is required") {
		super(message);
		this.name = "ApiKeyRequiredError";
	}
}

/**
 * A user cancelled an interactive login / device flow. Classified as an abort
 * so it is never surfaced as a retryable transient failure.
 */
export class LoginCancelledError extends Error {
	constructor(message = "Login cancelled") {
		super(message);
		this.name = "LoginCancelledError";
		attach(this, create(Flag.Abort));
	}
}
