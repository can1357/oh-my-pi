import { type Context, type ImageContent, type MediaContent, type Model, messageMediaBlocks } from "@oh-my-pi/pi-ai";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import { errorMessage } from "@oh-my-pi/pi-utils";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { Shape } from "@oh-my-pi/snapcompact";
import type { Settings } from "../config/settings";
import { isOfficialGeminiModel } from "../utils/gemini-endpoint";
import { inlineMediaEncodedBudgetForModel } from "../utils/video";
import { contextHasProviderFiles, inlineProviderFileBlocks } from "./context-images";
import type { ProviderFileCredentialResolver } from "./provider-file-credential";
import type * as ProviderFileTypes from "./provider-file-types";
import type { ProviderFileCache } from "./provider-file-types";
import { inlineMediaEncodedBytes, isUploadEligibleInlineMedia, type ProviderFileManager } from "./provider-files";
import type * as Broker from "./service";
import type { ImageUrlService, SnapcompactFrameSink } from "./service";
import { cfgImagesUrls, cfgImagesUrlsEnabled, cfgMediaGeminiFilesAutoUpload } from "./settings";

const GEMINI_LARGE_MEDIA_TYPES = new Set<MediaContent["type"]>(["audio", "video_data"]);

function selectGeminiOverflowBlocks(context: Context, model: Model): ReadonlySet<MediaContent> | undefined {
	const inlineBudget = inlineMediaEncodedBudgetForModel(model);
	let totalEncodedBytes = 0;
	const candidates: { block: MediaContent; encodedBytes: number }[] = [];
	for (const block of messageMediaBlocks(context.messages)) {
		if (block.providerFile || block.url) continue;
		if (!isUploadEligibleInlineMedia(block, model)) continue;
		const encodedBytes = inlineMediaEncodedBytes(block);
		totalEncodedBytes += encodedBytes;
		if (GEMINI_LARGE_MEDIA_TYPES.has(block.type)) {
			candidates.push({ block, encodedBytes });
		}
	}
	if (totalEncodedBytes <= inlineBudget || candidates.length === 0) return undefined;
	candidates.sort((a, b) => b.encodedBytes - a.encodedBytes);
	const selected = new Set<MediaContent>();
	let remaining = totalEncodedBytes;
	for (const candidate of candidates) {
		if (remaining <= inlineBudget) break;
		selected.add(candidate.block);
		remaining -= candidate.encodedBytes;
	}
	return selected.size > 0 ? selected : undefined;
}

function contextHasOversizedInlineMedia(context: Context, model: Model): boolean {
	const inlineBudget = inlineMediaEncodedBudgetForModel(model);
	let totalEncodedBytes = 0;
	for (const block of messageMediaBlocks(context.messages)) {
		if (block.url) continue;
		if (block.providerFile && (!block.data || isUnresolvedBlobRef(block.data))) return true;
		if (isUploadEligibleInlineMedia(block, model)) {
			totalEncodedBytes += inlineMediaEncodedBytes(block);
			if (totalEncodedBytes > inlineBudget) return true;
		}
	}
	return false;
}

/**
 * Settings-bound {@link ImageUrlService} holder. Consult {@link current} per
 * request: any `images.urls.*` change stops the old service and builds a new
 * one (or none when disabled). Call {@link dispose} when the session ends.
 */
export class LiveImageUrlService implements SnapcompactFrameSink {
	#settings: Settings;
	#projectDir: () => string;
	#resolveCredential: ProviderFileCredentialResolver;
	#current: ImageUrlService | undefined;
	#geminiLargeMedia: ProviderFileManager | undefined;
	#sharedProviderFileCache: { path: string; cache: ProviderFileCache } | undefined;
	#generation = 0;
	#unwatchImages: () => void;
	#unwatchMediaAutoUpload: () => void;

	constructor(settings: Settings, projectDir: () => string, resolveCredential: ProviderFileCredentialResolver) {
		this.#settings = settings;
		this.#projectDir = projectDir;
		this.#resolveCredential = resolveCredential;
		this.#current = this.#build();
		this.#unwatchImages = cfgImagesUrls.listen(settings, () => this.#rebuild());
		this.#unwatchMediaAutoUpload = cfgMediaGeminiFilesAutoUpload.listen(settings, () => {
			this.#geminiLargeMedia = undefined;
		});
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

	/** Decorate `context` through the current service; identity when disabled. */
	async decorateContext(context: Context, model: Model, signal?: AbortSignal): Promise<Context> {
		const service = this.#current;
		let decorated = service ? await service.decorateContext(context, model, signal) : context;
		if (isOfficialGeminiModel(model) && cfgMediaGeminiFilesAutoUpload.get(this.#settings)) {
			const overflowBlocks = selectGeminiOverflowBlocks(decorated, model);
			if (overflowBlocks) {
				this.#geminiLargeMedia ??= this.#buildGeminiLargeMedia();
				decorated = await this.#geminiLargeMedia.decorateContext(decorated, model, {
					onlyBlocks: overflowBlocks,
					onlyTypes: ["audio", "video_data"],
					signal,
				});
			}
		}
		return decorated;
	}

	/**
	 * Invalidate cached Gemini large-media handles when a provider rejects a file reference,
	 * delegating URL fallback/inline restoration to the active {@link ImageUrlService} when enabled.
	 */
	async fallbackContext(context: Context, model: Model): Promise<Context> {
		const hasProviderFiles = contextHasProviderFiles(context);
		const oversized = hasProviderFiles && contextHasOversizedInlineMedia(context, model);
		if (oversized) {
			await this.#geminiLargeMedia?.invalidateContext(context, model);
			await this.#current?.invalidateProviderFiles(context, model);
			return context;
		}
		if (this.#current) {
			if (hasProviderFiles) {
				await this.#geminiLargeMedia?.invalidateContext(context, model);
			}
			return await this.#current.fallbackContext(context, model);
		}
		if (!hasProviderFiles) return context;
		await this.#geminiLargeMedia?.invalidateContext(context, model);
		return inlineProviderFileBlocks(context);
	}

	/** Forward URL quarantine hints to the active {@link ImageUrlService}, when enabled. */
	quarantine(provider: string, reason: string): void {
		this.#current?.quarantine(provider, reason);
	}

	/** Stop observing settings and shut down the current service. */
	dispose(): void {
		this.#unwatchImages();
		this.#unwatchMediaAutoUpload();
		this.#current?.stop();
		this.#current = undefined;
		this.#geminiLargeMedia = undefined;
		this.#saveCacheBestEffort();
		this.#sharedProviderFileCache = undefined;
	}

	#saveCacheBestEffort(): void {
		try {
			this.#sharedProviderFileCache?.cache.save();
		} catch (error) {
			logger.warn("blob-broker: failed to persist provider-file cache", { error: errorMessage(error) });
		}
	}

	#providerFileCache(): ProviderFileCache {
		const { ProviderFileCache: CacheCtor }: typeof ProviderFileTypes = require("./provider-file-types");
		const { providerFileCachePath: cachePathFn }: typeof Broker = require("./service");
		const targetPath = cachePathFn(this.#settings, this.#projectDir());
		if (this.#sharedProviderFileCache?.path === targetPath) {
			return this.#sharedProviderFileCache.cache;
		}
		this.#saveCacheBestEffort();
		const cache = new CacheCtor(targetPath);
		this.#sharedProviderFileCache = { path: targetPath, cache };
		return cache;
	}

	#build(): ImageUrlService | undefined {
		if (!cfgImagesUrlsEnabled.get(this.#settings)) return undefined;
		// Backend clients and transports are only needed when image URL publishing is enabled.
		const { createImageUrlServiceFromSettings }: typeof Broker = require("./service");
		const service = createImageUrlServiceFromSettings(this.#settings, this.#projectDir(), this.#resolveCredential, {
			providerFileCache: this.#providerFileCache(),
		});
		service?.prewarm();
		return service;
	}

	#buildGeminiLargeMedia(): ProviderFileManager {
		const { createGeminiLargeMediaManager }: typeof Broker = require("./service");
		return createGeminiLargeMediaManager(this.#settings, this.#projectDir(), this.#resolveCredential, {
			providerFileCache: this.#providerFileCache(),
		});
	}

	#rebuild(): void {
		const previous = this.#current;
		this.#generation++;
		this.#geminiLargeMedia = undefined;
		this.#current = this.#build();
		previous?.stop();
		logger.debug("blob-broker: image URL service rebuilt from settings", { enabled: this.#current !== undefined });
	}
}
