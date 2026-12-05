import { getBundledModels, isGeneratedProvider } from "../models";
import type { Model } from "../types";
import { onCascadeRulesChange } from "./cascade";
import { resolveCatalogPolicy } from "./catalog-policy";
import { classifyModel } from "./taxonomy";

const bundledHosts = new Map<string, string | null>();

/** A provider's bundled ids and the family classes they classify as (`unknown` left out). */
const bundledModelOwnership = new Map<string, { ids: ReadonlySet<string>; classes: ReadonlySet<string> }>();

/** Hostname of the provider's bundled base URL; every provider bundles one origin. */
function bundledHost(provider: string): string | null {
	let host = bundledHosts.get(provider);
	if (host !== undefined) return host;
	host = null;
	if (isGeneratedProvider(provider)) {
		for (const row of getBundledModels(provider)) {
			try {
				host = new URL(row.baseUrl).hostname;
				break;
			} catch {}
		}
	}
	bundledHosts.set(provider, host);
	return host;
}

/**
 * Whether {@link url} is HTTPS to {@link model}'s provider's own endpoint: the
 * host of its bundled base URL or one of its `endpoint-hosts`. A custom model
 * or provider override that keeps a catalog provider id but points `baseUrl`
 * at a gateway, proxy, or local server is not.
 */
export function isCatalogEndpointUrl(model: Model, url: string | undefined): boolean {
	if (!url) return false;
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return false;
	}
	if (parsed.protocol !== "https:") return false;
	if (parsed.hostname === bundledHost(model.provider)) return true;
	// The rule compiler validates `endpoint-hosts` as an array of strings.
	const hosts = resolveCatalogPolicy(model).endpointHosts as readonly string[] | undefined;
	return hosts?.includes(parsed.hostname) === true;
}

const providerEndpointUrls = new Map<string, boolean>();
// Runtime `endpoint-hosts` rules can change the answer.
onCascadeRulesChange(() => providerEndpointUrls.clear());

/** Whether {@link url} is one of {@link provider}'s catalog endpoints. */
export function isProviderCatalogEndpointUrl(provider: string, url: string | undefined): boolean {
	if (!url || !isGeneratedProvider(provider)) return false;
	const key = `${provider}\u0000${url}`;
	let isEndpoint = providerEndpointUrls.get(key);
	if (isEndpoint === undefined) {
		isEndpoint = getBundledModels(provider).some(model => isCatalogEndpointUrl(model, url));
		providerEndpointUrls.set(key, isEndpoint);
	}
	return isEndpoint;
}

/**
 * Whether {@link modelId} is one the provider's bundled catalog lists or in a
 * model family it serves. A redirected built-in discovery result must not turn a
 * proxy's aggregate roster into entries under the wrong provider, nor drop the
 * provider's own models whose ids classify as no family.
 */
export function providerOwnsModelId(provider: string, modelId: string): boolean {
	if (!isGeneratedProvider(provider)) return false;
	let ownership = bundledModelOwnership.get(provider);
	if (!ownership) {
		const models = getBundledModels(provider);
		ownership = {
			ids: new Set(models.map(model => model.id)),
			classes: new Set(models.map(model => model.identity.class).filter(modelClass => modelClass !== "unknown")),
		};
		bundledModelOwnership.set(provider, ownership);
	}
	if (ownership.ids.has(modelId)) return true;
	const modelClass = classifyModel(provider, modelId, { lenient: true }).class;
	return modelClass !== "unknown" && ownership.classes.has(modelClass);
}
