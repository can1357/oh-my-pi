/** JSON GET transport shared by the scholarly index adapters. */
import { scheduler } from "node:timers/promises";
import { extractRetryHint, tryParseJson, USER_AGENT } from "@oh-my-pi/pi-utils";
import { SearchProviderError } from "../../types";
import { readLimitedText } from "../utils";
import type { SourceContext } from "./types";

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 4 * 1024;
const MAX_ERROR_CHARS = 200;
/** A 429 is retried once when the index asks for at most this wait; longer waits fail the index for this call. */
const MAX_RETRY_WAIT_MS = 3_000;
/** Wait before the single 429 retry when the index names no delay. */
const DEFAULT_RETRY_WAIT_MS = 1_000;

/**
 * GET `url` and parse its JSON body.
 *
 * Resolves `undefined` on 404 (an unknown work is an empty answer, not a
 * failure). A 429 is retried once after the index's `Retry-After` when that
 * fits {@link MAX_RETRY_WAIT_MS}; the fan-out deadline bounds the rest.
 *
 * # Errors
 * {@link SearchProviderError} tagged `papers`, naming `label`, for any other
 * non-2xx status or an unparsable body; transport failures and aborts
 * propagate from `fetch`.
 */
export async function getJson<T>(label: string, url: string, context: SourceContext): Promise<T | undefined> {
	const headers = { Accept: "application/json", "User-Agent": userAgent(context.email) };
	for (let attempt = 0; ; attempt++) {
		const response = await context.fetch(url, { headers, signal: context.signal });
		if (response.ok) {
			const data = tryParseJson<T>(await readLimitedText(response, "papers", MAX_RESPONSE_BYTES));
			if (data === undefined || data === null) {
				throw new SearchProviderError("papers", `${label} returned invalid JSON`, 502);
			}
			return data;
		}
		const body = await readLimitedText(response, "papers", MAX_ERROR_BYTES, true);
		if (response.status === 404) return undefined;
		if (response.status === 429 && attempt === 0) {
			const wait = extractRetryHint(response, body) ?? DEFAULT_RETRY_WAIT_MS;
			if (wait <= MAX_RETRY_WAIT_MS) {
				await scheduler.wait(wait, { signal: context.signal });
				continue;
			}
		}
		// JSON error bodies (`{"message": …}`, `{"error": …}`) reduce to their message.
		const error = tryParseJson<{ message?: unknown; error?: unknown }>(body);
		const message = typeof error?.message === "string" ? error.message : error?.error;
		const detail = (typeof message === "string" ? message : body)
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, MAX_ERROR_CHARS);
		throw new SearchProviderError(
			"papers",
			`${label} HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
			response.status,
		);
	}
}

/**
 * `User-Agent` naming omp and, when `papers.email` is set, the contact address
 * Crossref's etiquette asks for (`mailto:` in the agent string).
 */
export function userAgent(email: string | undefined): string {
	return email ? `${USER_AGENT} (mailto:${email})` : USER_AGENT;
}
