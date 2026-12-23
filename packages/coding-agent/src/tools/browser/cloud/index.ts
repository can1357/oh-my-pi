/**
 * Cloud browser vendors as a transport for the browser tool (`browser.provider`). omp creates a session through the
 * vendor's REST API, drives it over CDP like any connected browser, and releases it when the browser handle is
 * disposed (the last tab closed, the session ended) or omp exits: a vendor bills a session until it is released or
 * times out. The browser tool's tab API is unchanged; nothing is routed between vendors.
 */
import { type AuthStorage, resolveApiKeyOnce } from "@oh-my-pi/pi-ai";
import { $env, errorMessage, logger, postmortem } from "@oh-my-pi/pi-utils";
import { throwIfAborted, ToolError } from "../../tool-errors";
import { browserUseProvider } from "./browser-use";
import { browserbaseProvider } from "./browserbase";
import {
	CloudApiError,
	type CloudBrowserProvider,
	type CloudBrowserProviderId,
	type CloudFetch,
	type CloudProfileStore,
	cloudSessionName,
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

/** The vendor account a session is created under: its API key and endpoint. */
export interface CloudCredential {
	provider: CloudBrowserProviderId;
	apiKey: string;
	baseUrl: string;
	/** Names the account without the key: sessions opened under one credential are never handed to another. */
	scope: string;
}

/** A live vendor session behind a browser handle. */
export interface CloudBrowserSession {
	provider: CloudBrowserProviderId;
	label: string;
	/** The vendor's id, which can be enough to drive the browser: for the user's UI only. Text shows `name`. */
	id: string;
	/** Names the session in tool output, errors and logs without giving access to it. */
	name: string;
	cdpUrl: string;
	/**
	 * The vendor's live view of the page `targetId`, where a person can watch and take over. The link grants control
	 * of the session: it is for the user, never for tool output. Undefined when the vendor has none; never throws.
	 */
	liveView(targetId: string | undefined): Promise<string | undefined>;
	/** Ends the session at the vendor. Idempotent; a failure is logged, never thrown, and retried at omp exit. */
	release(): Promise<void>;
}

export interface OpenCloudSessionOptions {
	authStorage?: AuthStorage;
	/** The omp session the browser is for: with several stored keys, it keeps using one of them. */
	sessionId?: string;
	signal?: AbortSignal;
	env?: Record<string, string | undefined>;
	fetch?: CloudFetch;
	profiles?: CloudProfileStore;
	/** The account to use, resolved beforehand; else the stored credential or environment variable. */
	credential?: CloudCredential;
	pollIntervalMs?: number;
}

/** A vendor session omp has to release. */
interface TrackedSession {
	/** The release request in flight, if any. */
	releasing?: Promise<void>;
	/** Idempotent; joins the request in flight. */
	release(): Promise<void>;
}

/** Sessions whose release has not been confirmed. */
const unreleased = new Set<TrackedSession>();
/** Creates still in flight: the vendor may bill a session before omp has its id. */
const pendingCreates = new Set<Promise<void>>();
/** Set when omp's exit begins: a create sent later could outlive the exit's wait and leave a session nobody releases. */
let exiting = false;
let cancelExitRelease: (() => void) | undefined;
/** How long omp's exit waits to release sessions: a create's request timeout (30 s) and a failed setup's own release (10 s),
 * then a release already in flight and exit's own (10 s each), with margin. */
const EXIT_RELEASE_DEADLINE_MS = 65_000;

/**
 * The account `provider` sessions use: a stored credential for the provider id, else its environment variable, and
 * the API base URL. Throws when there is no key.
 */
export async function resolveCloudCredential(
	provider: CloudBrowserProviderId,
	opts: Pick<OpenCloudSessionOptions, "authStorage" | "sessionId" | "signal" | "env"> = {},
): Promise<CloudCredential> {
	const vendor = PROVIDERS[provider];
	const env = opts.env ?? $env;
	const stored = opts.authStorage
		? await resolveApiKeyOnce(opts.authStorage.keys.resolver(vendor.id, { sessionId: opts.sessionId }), opts.signal)
		: undefined;
	const apiKey = stored || env[vendor.apiKeyEnv]?.trim();
	if (!apiKey) {
		throw new ToolError(
			`browser.provider is ${JSON.stringify(provider)}, but no ${vendor.label} API key was found: set ${vendor.apiKeyEnv} or store an API key for provider "${provider}".`,
		);
	}
	const baseUrl = (env[vendor.baseUrlEnv]?.trim() || vendor.defaultBaseUrl).replace(/\/+$/, "");
	const scope = new Bun.CryptoHasher("sha256").update(`${provider}\n${baseUrl}\n${apiKey}`).digest("hex").slice(0, 16);
	return { provider, apiKey, baseUrl, scope };
}

/** Creates a session under a resolved credential; {@link openCloudBrowserSession} on another thread. */
export type CloudSessionOpener = (
	provider: CloudBrowserProviderId,
	profile: string | undefined,
	credential: CloudCredential,
	signal: AbortSignal | undefined,
) => Promise<CloudBrowserSession>;

let remoteOpener: CloudSessionOpener | undefined;

/**
 * Subagent worker threads: create this thread's sessions through `opener`, on the main thread. Only main sees omp's
 * exit through, so only it can keep the sessions still to release.
 */
export function setCloudSessionOpener(opener: CloudSessionOpener): void {
	remoteOpener = opener;
}

/** Keep a session in {@link unreleased} until its release is confirmed; see `CloudSessionRequest.track`. */
function trackSession(label: string, id: string, requestRelease: () => Promise<void>): () => Promise<void> {
	let ended = false;
	const release = (): Promise<void> => {
		if (ended) return Promise.resolve();
		// Concurrent calls share one request; a failed one leaves the session for the next call or omp's exit.
		session.releasing ??= (async () => {
			try {
				await requestRelease();
				ended = true;
			} catch (err) {
				// Already ended at the vendor (its own timeout, a release that landed but timed out here).
				if (err instanceof CloudApiError && (err.status === 404 || err.status === 410)) ended = true;
				else {
					logger.warn(`Failed to release the ${label} browser session; it bills until released or timed out`, {
						session: cloudSessionName(id),
						error: errorMessage(err),
					});
				}
			} finally {
				if (ended) unreleased.delete(session);
				session.releasing = undefined;
			}
		})();
		return session.releasing;
	};
	const session: TrackedSession = { release };
	unreleased.add(session);
	return release;
}

/**
 * Create a session at `provider`, starting from (and saving back to) `profile` when set. Nothing is created once
 * `opts.signal` aborted, but a create already sent is not tied to it: dropping its response would leave a session omp
 * cannot release, billed until the vendor's timeout. A caller that aborted meanwhile disposes the handle, which releases
 * the session. omp's exit waits for creates in flight and releases what they made; an open still preparing its profile
 * then creates none.
 */
export async function openCloudBrowserSession(
	provider: CloudBrowserProviderId,
	profile: string | undefined,
	opts: OpenCloudSessionOptions = {},
): Promise<CloudBrowserSession> {
	const vendor = PROVIDERS[provider];
	const env = opts.env ?? $env;
	const credential = opts.credential ?? (await resolveCloudCredential(provider, { ...opts, env }));
	if (remoteOpener) return await remoteOpener(provider, profile, credential, opts.signal);
	const { apiKey } = credential;
	cancelExitRelease ??= postmortem.register(
		"browser-cloud-sessions",
		async () => {
			exiting = true;
			await releaseCloudBrowserSessions();
		},
		// Past postmortem's 10 s pass: a create may still wait out its 30 s request timeout, then the 10 s releases.
		{ exitOnly: true, deadlineMs: EXIT_RELEASE_DEADLINE_MS, waitMessage: "Releasing cloud browser sessions" },
	);
	const settled = Promise.withResolvers<void>();
	try {
		const created = await vendor.create({
			apiKey,
			baseUrl: credential.baseUrl,
			profile,
			profiles: opts.profiles ?? fileProfileStore(),
			fetch: opts.fetch ?? fetch,
			env,
			pollIntervalMs: opts.pollIntervalMs ?? 1_000,
			signal: opts.signal,
			beginCreate() {
				throwIfAborted(opts.signal);
				if (exiting) throw new ToolError(`omp is exiting; no ${vendor.label} browser session was created`);
				pendingCreates.add(settled.promise);
			},
			track: (id, release) => trackSession(vendor.label, id, release),
		});
		return {
			provider,
			label: vendor.label,
			id: created.id,
			name: cloudSessionName(created.id),
			cdpUrl: created.cdpUrl,
			async liveView(targetId) {
				try {
					// The link is the user's handoff; the account key must never ride along in it.
					return (await created.liveView(targetId))?.replaceAll(apiKey, "[redacted]");
				} catch (err) {
					// The session works without its live view; the user just gets no link.
					logger.debug(`${vendor.label} live view lookup failed`, { error: errorMessage(err) });
					return undefined;
				}
			},
			release: created.release,
		};
	} finally {
		pendingCreates.delete(settled.promise);
		settled.resolve();
	}
}

/**
 * Release every vendor session whose release is unconfirmed, after the creates in flight settle; returns how many
 * there were. Runs at omp exit.
 */
export async function releaseCloudBrowserSessions(): Promise<number> {
	await Promise.allSettled(pendingCreates);
	const open = [...unreleased];
	await Promise.all(
		open.map(async session => {
			// A request sent earlier can still fail, so it does not count as exit's own attempt.
			if (session.releasing) await session.releasing;
			await session.release();
		}),
	);
	return open.length;
}
