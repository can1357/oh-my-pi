/**
 * Transparent provider-file to URL to inline recovery for image requests.
 * Retries are allowed only before the provider emits content, keeping the
 * consumer-facing stream single and ordered.
 */

import type { StreamFn } from "@oh-my-pi/pi-agent-core";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { logger } from "@oh-my-pi/pi-utils";
import { clampProviderContextImageBytes } from "../session/provider-image-budget";
import { clampProviderContextMediaBytes } from "../session/provider-media-budget";
import { contextHasImageUrls, contextHasProviderFiles } from "./context-images";
import type { ImageUrlService } from "./service";

type ImageSource = "provider-file" | "url" | "inline";

function imageSource(context: Context): ImageSource {
	if (contextHasProviderFiles(context)) return "provider-file";
	return contextHasImageUrls(context) ? "url" : "inline";
}

/** The fallback surface the stream wrapper needs; `LiveImageUrlService` adds Gemini large-media invalidation. */
export interface BlobUrlFallbackBroker extends Pick<ImageUrlService, "quarantine"> {
	fallbackContext(context: Context, model: Model, signal?: AbortSignal, errorMessage?: string): Promise<Context>;
}

/**
 * Wrap `base` with provider-file then URL then inline recovery. `resolveBroker`
 * is consulted per request so live settings changes swap the service;
 * `evictionStepPercent` (`images.evictionStep`, read per retry) sizes the
 * byte-budget clamp of a retry, as it does the first request's.
 */
export function wrapStreamFnWithBlobUrlFallback(
	base: StreamFn,
	resolveBroker: () => BlobUrlFallbackBroker | undefined,
	evictionStepPercent?: () => number,
): StreamFn {
	return (model, context, options) => {
		if (!contextHasProviderFiles(context) && !contextHasImageUrls(context)) return base(model, context, options);
		const broker = resolveBroker();
		if (!broker) return base(model, context, options);

		const outer = new AssistantMessageEventStream();
		let sawStart = false;

		const run = async (): Promise<void> => {
			let attemptContext = context;
			let failedSourceAwaitingProof: ImageSource | undefined;
			// Rejected files are uploaded again once; a second rejection is not about the file.
			let uploadedAgain = false;
			for (;;) {
				const source = imageSource(attemptContext);
				const inner = await base(model, attemptContext, options);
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
						!uploadedAgain &&
						event.error.stopReason === "error" &&
						!AIError.isContextOverflow(event.error, model.contextWindow ?? undefined) &&
						!(source === "provider-file" && AIError.retriable(AIError.classifyMessage(event.error)))
					) {
						// Same byte budgets as the first request: a fallback restores inline image, audio, and video bytes.
						const fallback = clampProviderContextImageBytes(
							clampProviderContextMediaBytes(
								await broker.fallbackContext(attemptContext, model, options?.signal, event.error.errorMessage),
								model,
								evictionStepPercent?.(),
							),
							model,
							evictionStepPercent?.(),
						);
						const fallbackSource = imageSource(fallback);
						const newUploads =
							source === "provider-file" && fallbackSource === source && fallback !== attemptContext;
						if (source !== "inline" && (fallbackSource !== source || newUploads)) {
							logger.warn("blob-broker: provider rejected image source; retrying with fallback", {
								provider: model.provider,
								model: model.id,
								source,
								fallback: fallbackSource,
								error: event.error.errorMessage?.slice(0, 200),
							});
							attemptContext = fallback;
							uploadedAgain = newUploads;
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
