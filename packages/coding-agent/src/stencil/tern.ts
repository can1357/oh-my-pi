/**
 * The Stencil account of the Tern omp runs in. Tern's daemon (`TERN_PANE_SOCKET`) answers the JSON script protocol's
 * `stencil` op with an access token it refreshes itself, so the refresh token never leaves Tern
 * (`crates/tern/src/daemon/server/stencil.rs` in stencil).
 *
 * One token per process and daemon, reused until {@link RECHECK_MS} passed or it has under {@link EXPIRY_MARGIN_S} left;
 * then Tern is asked again. Tern hands out the token it holds while that has 10 minutes left, so asking costs no
 * refresh, and a sign-out or account switch in Tern reaches omp within {@link RECHECK_MS}. A failed ask (Tern refreshing
 * in another window, offline) keeps a token still good; `signed_out` drops it.
 */
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import { resolveTernPane } from "../tools/browser/tern/kind";
import { TernError, TernSocketClient } from "../tools/browser/tern/wire";

/** How long a token (or Tern having none) is taken as it is before Tern is asked again. */
const RECHECK_MS = 60_000;
/** A token with less than this left is replaced; below Tern's own 10-minute margin, so Tern's answer is never one. */
const EXPIRY_MARGIN_S = 5 * 60;
const REQUEST_TIMEOUT_MS = 10_000;

/** What the daemon at `socketPath` last answered, and when to ask it again. */
interface Held {
	socketPath: string;
	token: string | null;
	/** Unix seconds. */
	expires: number;
	/** Epoch milliseconds. */
	askAt: number;
}

let held: Held | undefined;
let asking: Promise<string | null> | undefined;

/**
 * An access token of the Stencil account Tern is signed in to, or null: not in a Tern pane, Tern signed out (or
 * waitlisted), unreachable, or too old to answer.
 */
/**
 * Synchronous view of Tern's cached Stencil auth state for this pane:
 * - `{ state: "token", token }`: Tern holds a live non-expired token.
 * - `{ state: "absent" }`: not in a Tern pane, or Tern answered signed-out / unsupported.
 * - `{ state: "unknown" }`: inside a Tern pane that has not been queried yet.
 */
export function ternStencilTokenState(
	env: Record<string, string | undefined> = process.env,
): { state: "token"; token: string } | { state: "absent" } | { state: "unknown" } {
	const pane = resolveTernPane(env);
	if (!pane) return { state: "absent" };
	const now = Date.now();
	if (held?.socketPath === pane.socketPath && now < held.askAt) {
		if (held.token && held.expires * 1000 > now) return { state: "token", token: held.token };
		if (held.token === null) return { state: "absent" };
	}
	return { state: "unknown" };
}

export async function ternStencilToken(env: Record<string, string | undefined> = process.env): Promise<string | null> {
	const pane = resolveTernPane(env);
	if (!pane) return null;
	const now = Date.now();
	if (held?.socketPath === pane.socketPath && now < held.askAt && (held.token === null || held.expires * 1000 > now)) {
		return held.token;
	}
	asking ??= ask(pane.socketPath).finally(() => {
		asking = undefined;
	});
	return await asking;
}

async function ask(socketPath: string): Promise<string | null> {
	const previous = held?.socketPath === socketPath ? held : undefined;
	const client = new TernSocketClient({ socketPath });
	try {
		await client.connect();
		if (!client.supports("stencil")) {
			held = { socketPath, token: null, expires: 0, askAt: Date.now() + RECHECK_MS };
			return null;
		}
		const { token, expires } = await client.stencilToken({ timeoutMs: REQUEST_TIMEOUT_MS });
		const now = Date.now();
		held = { socketPath, token, expires, askAt: Math.min(now + RECHECK_MS, (expires - EXPIRY_MARGIN_S) * 1000) };
		return token;
	} catch (error) {
		const signedOut = error instanceof TernError && error.kind === "signed_out";
		const now = Date.now();
		const kept = !signedOut && previous?.token && previous.expires * 1000 > now ? previous : undefined;
		held = { socketPath, token: kept?.token ?? null, expires: kept?.expires ?? 0, askAt: now + RECHECK_MS };
		logger.debug("No Stencil token from Tern", { error: errorMessage(error), kept: kept !== undefined });
		return held.token;
	} finally {
		client.close();
	}
}
