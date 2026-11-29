/** Helpers for tests that watch a launch's reservation of its id in the agent registry. */
import { vi } from "bun:test";
import type { AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";

/** `promise`, or a rejection naming `what` when `ms` pass first: a bound on a wait, never a wait of its own. */
export async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	const deadline = Promise.withResolvers<never>();
	const timer = setTimeout(() => deadline.reject(new Error(`${what} did not happen within ${ms} ms.`)), ms);
	try {
		return await Promise.race([promise, deadline.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Resolves once `registry` releases the launch reservation of `id` that `token()` names at the time of the release.
 * Install it before the launch it watches: a release that comes earlier than expected is seen too.
 */
export function whenReleased(registry: AgentRegistryApi, id: string, token: () => string | undefined): Promise<void> {
	const released = Promise.withResolvers<void>();
	const release = registry.releaseLaunch.bind(registry);
	vi.spyOn(registry, "releaseLaunch").mockImplementation((releasedId, releasedToken) => {
		release(releasedId, releasedToken);
		if (releasedId === id && releasedToken === token()) released.resolve();
	});
	return released.promise;
}

/** What the `index`th call a `reserveLaunch` spy recorded returned, when it was a token. */
export function reservedToken(
	reserve: { mock: { results: ReadonlyArray<{ value: unknown }> } },
	index = 0,
): string | undefined {
	const value = reserve.mock.results[index]?.value;
	return typeof value === "string" ? value : undefined;
}
