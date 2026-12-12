import type { Context, ImageContent, MediaContent, Model } from "@oh-my-pi/pi-ai";
import { errorMessage } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { Shape } from "@oh-my-pi/snapcompact";
import type { Settings } from "../config/settings";
import { isOfficialGeminiModel } from "../utils/gemini-endpoint";
import type * as ContextImages from "./context-images";
import type { ProviderFileCredentialResolver } from "./provider-file-credential";
import type * as ProviderFiles from "./provider-files";
import type { FailedMediaUpload, ProviderFileManager } from "./provider-files";
import type * as Broker from "./service";
import type { ImageUrlService, SnapcompactFrameSink } from "./service";
import { cfgImagesUrls, cfgImagesUrlsEnabled, isGeminiFilesUploadEnabled } from "./settings";

/**
 * Settings-bound {@link ImageUrlService} holder. Consult {@link current} per
 * request: any `images.urls.*` change stops the old service and builds a new
 * one (or none when disabled). Call {@link dispose} when the session ends.
 */
export class LiveImageUrlService implements SnapcompactFrameSink {
	#settings: Settings;
	#projectDir: () => string;
	#resolveCredential: ProviderFileCredentialResolver;
	#onUploadFailed: ((message: string) => void) | undefined;
	#current: ImageUrlService | undefined;
	/** One manager for image URLs and audio/video uploads, so both see the same handles and failures. */
	#files: { path: string; manager: ProviderFileManager } | undefined;
	#generation = 0;
	#unwatchImages: () => void;

	/** `onUploadFailed` tells the user about audio or video left out of a request because its upload failed. */
	constructor(
		settings: Settings,
		projectDir: () => string,
		resolveCredential: ProviderFileCredentialResolver,
		onUploadFailed?: (message: string) => void,
	) {
		this.#settings = settings;
		this.#projectDir = projectDir;
		this.#resolveCredential = resolveCredential;
		this.#onUploadFailed = onUploadFailed;
		this.#current = this.#build();
		this.#unwatchImages = cfgImagesUrls.listen(settings, () => this.#rebuild());
	}

	/** Service for the next request; `undefined` when image URLs are disabled. */
	get current(): ImageUrlService | undefined {
		return this.#current;
	}

	/** Bumped on every rebuild: frames minted by a replaced service no longer resolve. */
	get generation(): number {
		return this.#generation;
	}

	/** Lazy snapcompact frames from the current service; `null` (render eagerly) while disabled. */
	async framesFor(text: string, shape: Shape, maxFrames?: number): Promise<ImageContent[] | null> {
		const service = this.#current;
		return service ? service.frameSink.framesFor(text, shape, maxFrames) : null;
	}

	/** Decorate `context` through the current service; identity when disabled. See the service for `sentFormEpoch`. */
	async decorateContext(
		context: Context,
		model: Model,
		sentFormEpoch?: number,
		onSentFormsMoved?: () => number,
		signal?: AbortSignal,
	): Promise<Context> {
		const service = this.#current;
		const decorated = service
			? await service.decorateContext(context, model, sentFormEpoch, onSentFormsMoved, signal)
			: context;
		if (!isOfficialGeminiModel(model) || !isGeminiFilesUploadEnabled(this.#settings)) return decorated;
		// Provider-file clients load only once Gemini large-media upload is enabled and in use.
		const { selectGeminiOverflowBlocks }: typeof ProviderFiles = require("./provider-files");
		const overflow = selectGeminiOverflowBlocks(decorated, model);
		if (!overflow) return decorated;
		const uploaded = await this.#fileManager().decorateContext(decorated, model, { onlyBlocks: overflow, signal });
		return uploaded.failed.size === 0 ? uploaded.context : this.#omitFailedUploads(uploaded.context, uploaded.failed);
	}

	/**
	 * Replaces audio and video that neither uploaded nor fits inline with a note saying so. The byte clamp would drop
	 * it too, but asks the model to read the file again, which only repeats the failure.
	 */
	#omitFailedUploads(context: Context, failed: ReadonlyMap<MediaContent, FailedMediaUpload>): Context {
		const { mapContextMedia }: typeof ContextImages = require("./context-images");
		return mapContextMedia(context, block => {
			const failure = failed.get(block);
			if (!failure) return block;
			const kind = block.type === "audio" ? "audio" : "video";
			const reason = failure.message.slice(0, 200);
			if (!failure.reported) {
				failure.reported = true;
				this.#onUploadFailed?.(`Left ${kind} out of the request: uploading it to Gemini failed (${reason}).`);
			}
			return {
				type: "text",
				text: `[${kind} omitted: it is too large to send inline and uploading it to Gemini failed (${reason}). Reading it again will not help for a few minutes; read a shorter :start-end clip instead]`,
			};
		});
	}

	/**
	 * Invalidate cached Gemini large-media handles when a provider rejects a file reference,
	 * delegating URL fallback/inline restoration to the active {@link ImageUrlService} when enabled. Audio and video too
	 * large to go inline is uploaded again instead when `errorMessage` is about the file, which may have expired or been
	 * deleted; any other error leaves the context as it is.
	 */
	async fallbackContext(
		context: Context,
		model: Model,
		signal?: AbortSignal,
		errorMessage?: string,
	): Promise<Context> {
		// Only reached after a provider rejected a request; keep these modules off the startup path.
		const { contextHasProviderFiles, inlineProviderFileBlocks }: typeof ContextImages = require("./context-images");
		const service = this.#current;
		if (!contextHasProviderFiles(context)) return service ? await service.fallbackContext(context, model) : context;
		const { isProviderFileError, uploadedMediaExceedsInline }: typeof ProviderFiles = require("./provider-files");
		const oversized = uploadedMediaExceedsInline(context, model);
		if (service && !oversized) {
			// A service with the provider-files backend invalidates the shared manager's handles itself.
			if (!service.usesProviderFiles) await this.#files?.manager.invalidateContext(context, model);
			return await service.fallbackContext(context, model);
		}
		if (oversized && errorMessage !== undefined && !isProviderFileError(errorMessage)) return context;
		await this.#files?.manager.invalidateContext(context, model, { deleteFiles: oversized });
		const inline = inlineProviderFileBlocks(context);
		if (!oversized || inline === context) return inline;
		return await this.decorateContext(inline, model, undefined, undefined, signal);
	}

	/** Forward URL quarantine hints to the active {@link ImageUrlService}, when enabled. */
	quarantine(provider: string, reason: string): void {
		this.#current?.quarantine(provider, reason);
	}

	/** Stop observing settings and shut down the current service. */
	dispose(): void {
		this.#unwatchImages();
		this.#current?.stop();
		this.#current = undefined;
		this.#saveFilesBestEffort();
		this.#files = undefined;
	}

	#saveFilesBestEffort(): void {
		try {
			this.#files?.manager.save();
		} catch (error) {
			logger.warn("blob-broker: failed to persist provider-file cache", { error: errorMessage(error) });
		}
	}

	/** The shared manager, replaced when the settings move its handle cache. */
	#fileManager(): ProviderFileManager {
		const { createProviderFileManager, providerFileCachePath }: typeof Broker = require("./service");
		const path = providerFileCachePath(this.#settings, this.#projectDir());
		if (this.#files?.path !== path) {
			this.#saveFilesBestEffort();
			const manager = createProviderFileManager(this.#settings, this.#projectDir(), this.#resolveCredential);
			this.#files = { path, manager };
		}
		return this.#files.manager;
	}

	#build(): ImageUrlService | undefined {
		if (!cfgImagesUrlsEnabled.get(this.#settings)) return undefined;
		// Backend clients and transports are only needed when image URL publishing is enabled.
		const { createImageUrlServiceFromSettings }: typeof Broker = require("./service");
		const service = createImageUrlServiceFromSettings(
			this.#settings,
			this.#projectDir(),
			this.#resolveCredential,
			() => this.#fileManager(),
		);
		service?.prewarm();
		return service;
	}

	#rebuild(): void {
		const previous = this.#current;
		this.#generation++;
		this.#current = this.#build();
		previous?.stop();
		logger.debug("blob-broker: image URL service rebuilt from settings", { enabled: this.#current !== undefined });
	}
}
