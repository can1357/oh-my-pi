/** Usage-limit waits that end early when an account becomes usable ahead of time. */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { logger, sleepUntil } from "@oh-my-pi/pi-utils";

/** How often a wait looks for a usable account. Sessions poll out of phase, so they do not all wake at once. */
const LOGIN_POLL_MS = 5_000;

/** The request blocked by a usage limit. */
interface UsageLimitedRequest {
	provider: string;
	modelId: string;
	sessionId: string;
}

/**
 * Waits out a usage limit, or until an account can serve the request early: one
 * signed in after construction, or one whose block was lifted before its
 * deadline, as a saved reset redeemed by another process does. Used by turn
 * retries and auto-compaction, whose waits can last days with
 * `retry.waitForUsageReset`.
 *
 * A known block that merely reaches its deadline does not end the wait: the
 * caller's deadline accounts for it.
 */
export class UsageResetWait {
	readonly #auth: AuthStorage;
	readonly #request: UsageLimitedRequest;
	readonly #knownCredentialIds: ReadonlySet<number>;
	/** Deadline of each account blocked at construction. */
	readonly #blockedUntil: ReadonlyMap<number, number>;

	constructor(auth: AuthStorage, request: UsageLimitedRequest) {
		this.#auth = auth;
		this.#request = request;
		const blocks = this.#credentialBlocks();
		this.#knownCredentialIds = new Set(blocks.map(block => block.credentialId));
		this.#blockedUntil = new Map(
			blocks.flatMap(block =>
				block.blockedUntilMs === undefined ? [] : [[block.credentialId, block.blockedUntilMs]],
			),
		);
	}

	/** Resolves at the wall-clock `deadlineMs` or on an early usable account; rejects when `signal` aborts. */
	async until(deadlineMs: number, signal: AbortSignal): Promise<void> {
		while (true) {
			const pollAtMs = Date.now() + LOGIN_POLL_MS;
			if (pollAtMs >= deadlineMs) return sleepUntil(deadlineMs, signal);
			await sleepUntil(pollAtMs, signal);
			const usable = await this.#hasEarlyUsableAccount();
			signal.throwIfAborted();
			if (usable) return;
		}
	}

	#credentialBlocks() {
		const { provider, sessionId, modelId } = this.#request;
		return this.#auth.limits.credentialBlocks(provider, sessionId, modelId);
	}

	async #hasEarlyUsableAccount(): Promise<boolean> {
		try {
			await this.#auth.credentials.poll();
			return this.#credentialBlocks().some(
				block =>
					block.blockedUntilMs === undefined &&
					(!this.#knownCredentialIds.has(block.credentialId) ||
						(this.#blockedUntil.get(block.credentialId) ?? 0) > Date.now()),
			);
		} catch (error) {
			// The reset deadline still ends the wait.
			logger.debug("Account check during a usage-limit wait failed", { error: String(error) });
			return false;
		}
	}
}
