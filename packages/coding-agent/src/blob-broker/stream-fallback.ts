/**
 * Transparent provider-file to URL to inline recovery for image requests.
 * Retries are allowed only before the provider emits content, keeping the
 * consumer-facing stream single and ordered.
 */

import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Context, ProviderTools } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { logger } from "@oh-my-pi/pi-utils";
import { clampProviderContextImageBytes } from "../session/provider-image-budget";
import { contextHasImageUrls, contextHasProviderFiles } from "./context-images";
import type { ImageUrlService } from "./service";

type ImageSource = "provider-file" | "url" | "inline";

function imageSource(context: Context): ImageSource {
	if (contextHasProviderFiles(context)) return "provider-file";
	return contextHasImageUrls(context) ? "url" : "inline";
}

/**
 * Wrap `base` with provider-file then URL then inline recovery. `resolveBroker`
 * is consulted per request so live settings changes swap the service.
 */
export function wrapStreamFnWithBlobUrlFallback(
	base: StreamFn,
	resolveBroker: () => ImageUrlService | undefined,
): StreamFn {
	return (model, context, options) => {
		if (!contextHasProviderFiles(context) && !contextHasImageUrls(context)) return base(model, context, options);
		const broker = resolveBroker();
		if (!broker) return base(model, context, options);

		const outer = new AssistantMessageEventStream();
		let sawStart = false;
		// A provider can already be executing a tool before its first content
		// delta. Observe start synchronously, even if base fails before returning.
		let reportedExecution = false;
		const tools = options?.providerTools;
		const providerTools: ProviderTools | undefined = tools && {
			start(call) {
				reportedExecution = true;
				tools.start(call);
			},
			update: (id, partial) => tools.update(id, partial),
			settle: result => tools.settle(result),
		};
		const guardedOptions = providerTools ? { ...options, providerTools } : options;

		const run = async (): Promise<void> => {
			let attemptContext = context;
			let failedSourceAwaitingProof: ImageSource | undefined;
			for (;;) {
				const source = imageSource(attemptContext);
				const inner = await base(model, attemptContext, guardedOptions);
				let sawAttemptContent = false;
				let retry = false;
				let succeeded = false;
				for await (const event of inner) {
					if (event.type === "start") {
						if (!sawStart) {
							sawStart = true;
							outer.push(event);
						}
						continue;
					}
					// A request over the context window fails whatever carries its images, and inline data only
					// makes it larger: that error goes to the caller's overflow recovery as it is.
					if (
						event.type === "error" &&
						!sawAttemptContent &&
						!reportedExecution &&
						event.error.stopReason === "error" &&
						!AIError.isContextOverflow(event.error, model.contextWindow ?? undefined)
					) {
						const fallback = clampProviderContextImageBytes(
							await broker.fallbackContext(attemptContext, model),
							model,
						);
						const fallbackSource = imageSource(fallback);
						if (!reportedExecution && source !== "inline" && fallbackSource !== source) {
							logger.warn("blob-broker: provider rejected image source; retrying with fallback", {
								provider: model.provider,
								model: model.id,
								source,
								fallback: fallbackSource,
								error: event.error.errorMessage?.slice(0, 200),
							});
							attemptContext = fallback;
							failedSourceAwaitingProof = source;
							retry = true;
							break;
						}
					}
					if (event.type === "done") succeeded = true;
					else if (event.type !== "error") sawAttemptContent = true;
					outer.push(event);
				}
				if (retry) continue;
				if (succeeded && failedSourceAwaitingProof === "url") {
					broker.quarantine(model.provider, "request failed with image URLs but succeeded with inline data");
				}
				return;
			}
		};

		void run().catch(error => {
			if (!outer.done) outer.fail(error);
		});
		return outer;
	};
}
