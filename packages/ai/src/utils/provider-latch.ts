import type { Api, Model, StreamOptions } from "../types";

/**
 * Report a sticky provider-session serialization change to
 * `options.onProviderLatch`. Call it once, at the moment the latch flips in
 * `providerSessionState`; observer failures are ignored.
 */
export function reportProviderLatch(
	options: Pick<StreamOptions, "onProviderLatch"> | undefined,
	model: Model<Api>,
	name: string,
): void {
	const observer = options?.onProviderLatch;
	if (!observer) return;
	try {
		observer({ provider: model.provider, api: model.api, modelId: model.id, name });
	} catch {
		// Diagnostic only: a failing observer must not change the request.
	}
}
