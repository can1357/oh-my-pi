import { STREAM_AUTH_ENV, STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../session/auth-broker-config";
import type { AuthStorage } from "../session/auth-storage";
import { ternStencilToken } from "./tern";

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
	#storage?: AuthStorage;

	async resolve(): Promise<string | null> {
		const fromEnv = process.env[STREAM_AUTH_ENV]?.trim();
		if (fromEnv) return fromEnv;
		this.#storage ??= await discoverAuthStorage();
		const token = (await this.#storage.keys.get(STREAM_AUTH_PROVIDER))?.trim();
		return token || (await ternStencilToken());
	}

	/** Human guidance for a missing credential. */
	static get missingMessage(): string {
		return `a stencil.so account is required: run omp and use /login → Stencil, sign in to Stencil in Tern, or set ${STREAM_AUTH_ENV}`;
	}

	close(): void {
		this.#storage?.close();
		this.#storage = undefined;
	}
}
