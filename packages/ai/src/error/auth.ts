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
 * The kind of credential source that produced no key: `command`, a provider's
 * `!command` apiKey; `stored`, the stored credentials (a login a failed refresh
 * disabled or that could not refresh now, or a store that could not be read).
 */
export type CredentialUnavailableSource = "command" | "stored";

/**
 * A configured credential source produced no key for this request (for example
 * a key helper failed, or the stored credentials are disabled or refreshing).
 * Unlike {@link MissingApiKeyError} it is transient: the same source may produce
 * a key on retry. Nothing was sent, so an agent turn that ends on it carries
 * {@link source} as `credentialUnavailable` on its assistant message.
 */
export class CredentialUnavailableError extends Error {
	readonly source: CredentialUnavailableSource;

	constructor(source: CredentialUnavailableSource, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "CredentialUnavailableError";
		this.source = source;
		attach(this, create(Flag.Transient));
	}
}

/**
 * Every usable OAuth credential for a provider failed to refresh with a
 * retryable error (network blip, timeout, 5xx). The stored credentials are
 * intact, so this is classified transient: retrying the request can succeed,
 * unlike {@link MissingApiKeyError}. The refresh failure is kept as `cause`.
 */
export class OAuthRefreshUnavailableError extends CredentialUnavailableError {
	readonly provider: string;

	constructor(provider: string, cause: unknown) {
		super(
			"stored",
			`OAuth token refresh failed for provider ${provider}: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
		this.name = "OAuthRefreshUnavailableError";
		this.provider = provider;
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
