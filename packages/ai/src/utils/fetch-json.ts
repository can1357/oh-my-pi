import * as AIError from "../error";
import type { FetchImpl } from "../types";

/** Fetches `url` and parses its JSON body; a non-2xx answer throws `ProviderHttpError` carrying status and body text. */
export async function fetchOkJson(
	source: FetchImpl | { fetch: FetchImpl },
	url: string,
	init: RequestInit,
): Promise<unknown> {
	const response = typeof source === "function" ? await source(url, init) : await source.fetch(url, init);
	if (!response.ok) {
		const text = await response.text();
		throw new AIError.ProviderHttpError(`${response.status} ${response.statusText}: ${text}`, response.status);
	}
	return response.json();
}
