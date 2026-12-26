/**
 * Fingerprints the serving engine behind an untyped custom provider with GETs
 * only (never inference), using the `detect` rules compiled from
 * `rules/providers/<id>.kdl`.
 */
import {
	concludeEndpointProbe,
	type EndpointObservation,
	type EndpointObservations,
	type EndpointTypeDetection,
	endpointProbePlan,
} from "@oh-my-pi/pi-catalog/compat/endpoint-detection";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { withModelDiscoveryTimeout } from "./model-provider-discovery";

/** Per-GET budget: a reachable engine answers its listing in milliseconds; a slow host stays untyped. */
const ENDPOINT_PROBE_TIMEOUT_MS = 3_000;

/** One GET as an observation; `undefined` on a transport failure or timeout. */
async function observe(
	fetch: FetchImpl,
	url: string,
	headers: Record<string, string>,
): Promise<EndpointObservation | undefined> {
	try {
		return await withModelDiscoveryTimeout(ENDPOINT_PROBE_TIMEOUT_MS, async signal => {
			const response = await fetch(url, { headers, signal });
			const body = await response.text();
			const observed: Record<string, string> = {};
			response.headers.forEach((value, name) => {
				observed[name] = value;
			});
			return { status: response.status, headers: observed, body };
		});
	} catch {
		return undefined;
	}
}

/**
 * Probe the endpoint at `baseUrl` with the provider's own request headers:
 * `{base}/models` first, then, only when that listing is not decisive, every
 * root route a rule reads, concurrently.
 *
 * @returns The detection to cache, or `undefined` when a transport failure
 * left the round inconclusive (retried on a later refresh).
 */
export async function probeEndpointType(
	fetch: FetchImpl,
	baseUrl: string,
	headers: Record<string, string>,
): Promise<EndpointTypeDetection | undefined> {
	const plan = endpointProbePlan(baseUrl);
	if (!plan) return undefined;
	const models = await observe(fetch, plan.models, headers);
	// An unreachable host answers no route either.
	if (!models) return undefined;
	const root: Record<string, EndpointObservation | undefined> = {};
	const observations: EndpointObservations = { models, root };
	const fromListing = concludeEndpointProbe(plan, observations);
	if (fromListing) return fromListing;
	const responses = await Promise.all(plan.root.map(probe => observe(fetch, probe.url, headers)));
	for (let index = 0; index < plan.root.length; index++) root[plan.root[index].path] = responses[index];
	return concludeEndpointProbe(plan, observations);
}
