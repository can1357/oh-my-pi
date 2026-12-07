/**
 * Cloud browser vendors as a transport for the browser tool (`browser.provider`). omp creates a session through the
 * vendor's REST API, drives it over CDP like any connected browser, and releases it when the browser handle is
 * disposed (the last tab closed, the session ended) or omp exits: a vendor bills a session until it is released or
 * times out. The browser tool's tab API is unchanged; nothing is routed between vendors.
 */
import { type AuthStorage, resolveApiKeyOnce } from "@oh-my-pi/pi-ai";
import { $env, errorMessage, logger, postmortem } from "@oh-my-pi/pi-utils";
import { ToolError } from "../../tool-errors";
import { browserUseProvider } from "./browser-use";
import { browserbaseProvider } from "./browserbase";
import {
	type CloudBrowserProvider,
	type CloudBrowserProviderId,
	type CloudFetch,
	type CloudProfileStore,
	fileProfileStore,
} from "./common";
import { kernelProvider } from "./kernel";
import { steelProvider } from "./steel";

export { CLOUD_BROWSER_PROVIDERS, type CloudBrowserProviderId } from "./common";

const PROVIDERS: Record<CloudBrowserProviderId, CloudBrowserProvider> = {
	steel: steelProvider,
	browserbase: browserbaseProvider,
	kernel: kernelProvider,
	"browser-use": browserUseProvider,
};

export function cloudProviderLabel(id: CloudBrowserProviderId): string {
	return PROVIDERS[id].label;
}

/** A live vendor session behind a browser handle. */
export interface CloudBrowserSession {
	provider: CloudBrowserProviderId;
	label: string;
	id: string;
	cdpUrl: string;
	liveViewUrl?: string;
	/** Ends the session at the vendor. Idempotent; a failure is logged, never thrown. */
	release(): Promise<void>;
}

export interface OpenCloudSessionOptions {
	authStorage?: AuthStorage;
	signal?: AbortSignal;
	env?: Record<string, string | undefined>;
	fetch?: CloudFetch;
	profiles?: CloudProfileStore;
}

const liveSessions = new Set<CloudBrowserSession>();
let cancelExitRelease: (() => void) | undefined;

/** The vendor key: a stored credential for the provider id, else its environment variable. */
async function resolveApiKey(
	vendor: CloudBrowserProvider,
	env: Record<string, string | undefined>,
	opts: OpenCloudSessionOptions,
): Promise<string | undefined> {
	const stored = opts.authStorage
		? await resolveApiKeyOnce(opts.authStorage.keys.resolver(vendor.id), opts.signal)
		: undefined;
	return stored || env[vendor.apiKeyEnv]?.trim() || undefined;
}

/**
 * Create a session at `provider`, starting from (and saving back to) `profile` when set. The create request is not
 * tied to `opts.signal`: dropping its response would leave a session omp cannot release, billed until the vendor's
 * timeout. A caller that aborted meanwhile disposes the handle, which releases the session.
 */
export async function openCloudBrowserSession(
	provider: CloudBrowserProviderId,
	profile: string | undefined,
	opts: OpenCloudSessionOptions = {},
): Promise<CloudBrowserSession> {
	const vendor = PROVIDERS[provider];
	const env = opts.env ?? $env;
	const apiKey = await resolveApiKey(vendor, env, opts);
	if (!apiKey) {
		throw new ToolError(
			`browser.provider is ${JSON.stringify(provider)}, but no ${vendor.label} API key was found: set ${vendor.apiKeyEnv} or store an API key for provider "${provider}".`,
		);
	}
	const created = await vendor.create({
		apiKey,
		baseUrl: (env[vendor.baseUrlEnv]?.trim() || vendor.defaultBaseUrl).replace(/\/+$/, ""),
		profile,
		profiles: opts.profiles ?? fileProfileStore(),
		fetch: opts.fetch ?? fetch,
		env,
	});
	let released: Promise<void> | undefined;
	const session: CloudBrowserSession = {
		provider,
		label: vendor.label,
		id: created.id,
		cdpUrl: created.cdpUrl,
		// The link is the user's handoff; the account key must never ride along in it.
		liveViewUrl: created.liveViewUrl?.replaceAll(apiKey, "[redacted]"),
		release() {
			released ??= (async () => {
				liveSessions.delete(session);
				try {
					await created.release();
				} catch (err) {
					logger.warn(`Failed to release the ${vendor.label} browser session; it bills until its timeout`, {
						session: created.id,
						error: errorMessage(err),
					});
				}
			})();
			return released;
		},
	};
	liveSessions.add(session);
	cancelExitRelease ??= postmortem.register(
		"browser-cloud-sessions",
		async () => {
			await releaseCloudBrowserSessions();
		},
		{ exitOnly: true },
	);
	return session;
}

/** Release every vendor session still open; returns how many there were. Runs at omp exit. */
export async function releaseCloudBrowserSessions(): Promise<number> {
	const open = [...liveSessions];
	await Promise.all(open.map(session => session.release()));
	return open.length;
}
