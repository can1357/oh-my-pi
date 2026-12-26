import { STREAM_AUTH_ENV, STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import type { AuthStorage } from "../session/auth-storage";
import { ternStencilToken, ternStencilTokenState } from "./tern";

/** Synchronous view of whether a Stencil credential is available without performing I/O. */
export type StencilAuthPeek = { status: "present"; token?: string } | { status: "unknown" } | { status: "missing" };

/**
 * Synchronously inspect whether Stencil auth exists (`STENCIL_API_KEY`, an
 * active `stencil` credential in `authStorage`, or a Tern pane token).
 *
 * Returns `token` when synchronously readable so callers can check per-account
 * Spotlight denials without hitting the network.
 */
export function peekStencilAuth(
	authStorage?: AuthStorage,
	env: Record<string, string | undefined> = process.env,
): StencilAuthPeek {
	const fromEnv = env[STREAM_AUTH_ENV]?.trim();
	if (fromEnv) return { status: "present", token: fromEnv };
	if (authStorage) {
		const source = authStorage.keys.source(STREAM_AUTH_PROVIDER);
		if (source) {
			const cred = authStorage.credentials.get(STREAM_AUTH_PROVIDER);
			const token = cred?.type === "oauth" ? cred.access : cred?.type === "api_key" ? cred.key : undefined;
			return { status: "present", token };
		}
	}
	const tern = ternStencilTokenState(env);
	if (tern.state === "token") return { status: "present", token: tern.token };
	if (tern.state === "unknown") return { status: "unknown" };
	return { status: "missing" };
}

/**
 * Bearer credential presented to Stencil services (`omp stream`, `omp clip`,
 * `omp skill`, Spotlight).
 *
 * `STENCIL_API_KEY` wins outright (debug and CI: `STENCIL_API_KEY=test omp
 * stream …`); otherwise the stencil.so credential stored by `/login` is used,
 * else, in a Tern pane, the account Tern is signed in to ({@link ternStencilToken}).
 * Re-resolved on every call so a refreshed access token is sent after a
 * reconnect. `resolve()` returns null when none exists.
 */
export class StencilCredential {
	/** Borrowed session store (never closed by {@link close}). */
	readonly #borrowed?: AuthStorage;
	/**
	 * The store every call shares when no store was supplied, held while it is still being opened: concurrent first
	 * calls must not each open one, since only the store kept here is released by {@link close}, and any other keeps
	 * its broker stream, and the process, alive until it idles out.
	 */
	#storage?: Promise<AuthStorage>;

	constructor(authStorage?: AuthStorage) {
		this.#borrowed = authStorage;
	}

	/** The borrowed auth store, or `undefined` when {@link resolve} opens the default store. */
	get authStorage(): AuthStorage | undefined {
		return this.#borrowed;
	}

	async resolve(): Promise<string | null> {
		const fromEnv = process.env[STREAM_AUTH_ENV]?.trim();
		if (fromEnv) return fromEnv;
		let storage = this.#borrowed;
		if (!storage) {
			const opening = (this.#storage ??= discoverAuthStorage());
			try {
				storage = await opening;
			} catch (error) {
				// A failed open is not kept: the next call tries again.
				if (this.#storage === opening) this.#storage = undefined;
				throw error;
			}
		}
		const token = (await storage.keys.get(STREAM_AUTH_PROVIDER))?.trim();
		return token || (await ternStencilToken());
	}

	/** Human guidance for a missing credential. */
	static get missingMessage(): string {
		return `a stencil.so account is required: run omp and use /login → Stencil, sign in to Stencil in Tern, or set ${STREAM_AUTH_ENV}`;
	}

	/** Releases an owned auth store, once it has opened if a call is still opening it. */
	close(): void {
		const opening = this.#storage;
		this.#storage = undefined;
		opening?.then(
			storage => storage.close(),
			() => {},
		);
	}
}
