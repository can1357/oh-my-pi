/**
 * Prompt-cache keepalive (beta `cache-keepalive-2026-09-03`), as Claude Code 2.1.336 runs it.
 *
 * An agent-loop OAuth request on the 1-hour cache advertises the beta. When its
 * response answers `anthropic-cache-keepalive: active`, the server holds a
 * keepalive record for that request: `POST /v1/messages/cache_touch` with its
 * `request_id` renews the record and the prompt cache behind it. A record not
 * renewed lapses about five minutes after its last renewal, so a sender touches
 * every 30 seconds while its session is active: a request, or activity reported
 * through {@link noteClaudeCacheActivity}, within the last hour. The session's
 * next request replaces the record.
 *
 * Failures back off; a refused touch (400/403) or three failures in a row turn
 * keepalive off ({@link isClaudeCacheKeepaliveAvailable}) for this process or an hour.
 *
 * @example
 * armClaudeCacheKeepalive(sessionId, requestId, signal => client.post("/v1/messages/cache_touch", { request_id: requestId }, { signal }));
 * // …the stream finishes:
 * settleClaudeCacheKeepalive(sessionId, requestId);
 */
import { logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";

/** Response header naming the request's keepalive record live. */
export const CACHE_KEEPALIVE_HEADER = "anthropic-cache-keepalive";
/** Route that renews a keepalive record. */
export const CACHE_TOUCH_PATH = "/v1/messages/cache_touch";

const TOUCH_INTERVAL_MS = 30_000;
const TOUCH_TIMEOUT_MS = 10_000;
/** Activity this recent keeps the touches going. */
const ACTIVITY_WINDOW_MS = 60 * 60_000;
/** A record lapses this long after its last renewal; the last touch must land a timeout earlier. */
const RECORD_LIFETIME_MS = 5 * 60_000;
const NOT_FOUND_LIMIT = 3;
const FAILURE_LIMIT = 3;
const FAILURE_COOLDOWN_MS = 60 * 60_000;

/** Renews one keepalive record; throws the HTTP failure. */
export type CacheTouch = (signal: AbortSignal) => Promise<unknown>;

interface Sender {
	requestId: string;
	touch: CacheTouch;
	timer: NodeJS.Timeout;
	/** The response is still streaming: the record cannot lapse yet. */
	streamOpen: boolean;
	renewedAt: number;
	lastActivityAt: number;
	touching: boolean;
	skipUntil: number;
	notFound: number;
}

const senders = new Map<string, Sender>();
let consecutiveFailures = 0;
let refusedUntil = 0;

/** Whether requests may advertise the keepalive beta (no recent refusal or failure streak). */
export function isClaudeCacheKeepaliveAvailable(): boolean {
	return Date.now() >= refusedUntil;
}

/**
 * When the session's live record for `requestId` lapses unless renewed again: five minutes after its last
 * renewal. Undefined once a later request replaced the record or its touches stopped. The coding agent's cache
 * warmer reads it to hold off its own refreshes and to report the entry warm while touches keep it alive.
 */
export function claudeCacheKeepaliveHeldUntil(sessionId: string, requestId: string): number | undefined {
	const sender = senders.get(sessionId);
	return sender?.requestId === requestId ? sender.renewedAt + RECORD_LIFETIME_MS : undefined;
}

/** Record user or agent activity for a session; touches continue while it is recent. */
export function noteClaudeCacheActivity(sessionId: string): void {
	const sender = senders.get(sessionId);
	if (sender) sender.lastActivityAt = Date.now();
}

/** Start renewing `requestId`'s record for its session, replacing the session's previous record. */
export function armClaudeCacheKeepalive(sessionId: string, requestId: string, touch: CacheTouch): void {
	stopClaudeCacheKeepalive(sessionId);
	const now = Date.now();
	const sender: Sender = {
		requestId,
		touch,
		timer: setInterval(() => void tick(sessionId, sender), TOUCH_INTERVAL_MS),
		streamOpen: true,
		renewedAt: now,
		lastActivityAt: now,
		touching: false,
		skipUntil: 0,
		notFound: 0,
	};
	sender.timer.unref();
	senders.set(sessionId, sender);
	logger.debug("anthropic cache keepalive: armed", { requestId });
}

/** The response for `requestId` finished streaming: its record now lapses unless renewed. */
export function settleClaudeCacheKeepalive(sessionId: string, requestId: string): void {
	const sender = senders.get(sessionId);
	if (sender?.requestId !== requestId) return;
	const now = Date.now();
	sender.streamOpen = false;
	sender.renewedAt = now;
	sender.lastActivityAt = now;
}

/** Stop a session's touches (its record lapses on its own); with `requestId`, only while that record is the session's. */
export function stopClaudeCacheKeepalive(sessionId: string, requestId?: string): void {
	const sender = senders.get(sessionId);
	if (!sender || (requestId !== undefined && sender.requestId !== requestId)) return;
	clearInterval(sender.timer);
	senders.delete(sessionId);
}

/** Test hook: stops every sender and forgets activity and refusals. */
export function resetClaudeCacheKeepaliveForTesting(): void {
	for (const sender of senders.values()) clearInterval(sender.timer);
	senders.clear();
	consecutiveFailures = 0;
	refusedUntil = 0;
}

async function tick(sessionId: string, sender: Sender): Promise<void> {
	const now = Date.now();
	if (senders.get(sessionId) !== sender) return;
	if (now < refusedUntil) return stopClaudeCacheKeepalive(sessionId);
	if (!sender.streamOpen && now - sender.renewedAt >= RECORD_LIFETIME_MS - TOUCH_TIMEOUT_MS) {
		logger.debug("anthropic cache keepalive: record lapsed", { requestId: sender.requestId });
		return stopClaudeCacheKeepalive(sessionId);
	}
	if (sender.touching || now < sender.skipUntil) return;
	if (now - sender.lastActivityAt > ACTIVITY_WINDOW_MS) {
		if (sender.streamOpen) {
			logger.debug("anthropic cache keepalive: unsettled session idle", { requestId: sender.requestId });
			stopClaudeCacheKeepalive(sessionId);
		}
		return;
	}
	sender.touching = true;
	try {
		await sender.touch(AbortSignal.timeout(TOUCH_TIMEOUT_MS));
		sender.renewedAt = Date.now();
		sender.notFound = 0;
		consecutiveFailures = 0;
	} catch (error) {
		onTouchFailure(sessionId, sender, error);
	} finally {
		sender.touching = false;
	}
}

function onTouchFailure(sessionId: string, sender: Sender, error: unknown): void {
	const status = AIError.status(error);
	logger.debug("anthropic cache keepalive: touch failed", {
		requestId: sender.requestId,
		status,
		error: error instanceof Error ? error.message : String(error),
	});
	if (status === 400 || status === 403) {
		// The route refuses this login: stop advertising the beta for this process.
		refusedUntil = Number.POSITIVE_INFINITY;
		stopClaudeCacheKeepalive(sessionId);
		return;
	}
	if (status === 404) {
		// The record may not exist until the response settles.
		if (!sender.streamOpen && ++sender.notFound >= NOT_FOUND_LIMIT) stopClaudeCacheKeepalive(sessionId);
		return;
	}
	sender.skipUntil = Date.now() + TOUCH_INTERVAL_MS * 1.5;
	if (++consecutiveFailures >= FAILURE_LIMIT) {
		refusedUntil = Date.now() + FAILURE_COOLDOWN_MS;
		consecutiveFailures = 0;
		stopClaudeCacheKeepalive(sessionId);
	}
}
