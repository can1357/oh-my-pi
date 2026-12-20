import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import type { FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { transportFetchWithRefusal } from "@oh-my-pi/pi-ai/utils/transport-fetch";

export interface BedrockCompactionRequest {
	model: Model;
	apiKey: string;
	fetch: FetchImpl;
}

/**
 * Shape a native compaction request for Amazon Bedrock's OpenAI routes
 * (`isBedrockOpenAIUrl`) the way stream dispatch shapes a normal Bedrock turn:
 * transport fetch (proxy, CA, User-Agent, request recording), then the
 * provider's model and request hooks, on a model whose configured headers
 * the caller already resolved (`withResolvedHeaders`). The bundled
 * `bedrock-mantle` provider's hook fills in `{region}` and picks bearer or
 * SigV4 auth; without it compaction targets an unresolved host.
 *
 * The request's admission (`beforeDispatch`, reporting a refusal to
 * `onDispatchRefusal`) goes into that transport, beneath the provider's
 * request signing: it runs at each send once credentials and the signature
 * are ready, with nothing awaited between it and the send, and the returned
 * fetch needs no admission above it. Credential traffic goes out unadmitted.
 *
 * Only Bedrock requests come through here; other providers' compaction
 * requests keep their own transport.
 */
export async function prepareBedrockCompactionRequest(
	model: Model,
	apiKey: string,
	fetch: FetchImpl | undefined,
	signal: AbortSignal | undefined,
	beforeDispatch?: () => void,
	onDispatchRefusal?: (error: unknown) => void,
): Promise<BedrockCompactionRequest> {
	const baseFetch = transportFetchWithRefusal(model, fetch, beforeDispatch, onDispatchRefusal);
	const provider = getProviderDefinition(model.provider);
	const providerModel = provider?.prepareModel?.(model) ?? model;
	const prepared = provider?.prepareRequest?.(providerModel, { apiKey, fetch: baseFetch, signal }) ?? {
		model: providerModel,
		options: { apiKey, fetch: baseFetch },
	};
	return {
		model: { ...prepared.model, headers: { ...prepared.model.headers, ...prepared.options.headers } },
		apiKey: prepared.options.apiKey || apiKey,
		fetch: prepared.options.fetch ?? baseFetch,
	};
}
