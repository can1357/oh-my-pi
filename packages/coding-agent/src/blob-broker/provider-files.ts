import {
	sendsAudioInputOnWire,
	sendsImageInputOnWire,
	sendsVideoInputOnWire,
} from "@oh-my-pi/pi-ai/providers/vision-guard";
import { type Context, type MediaContent, type Model, messageMediaBlocks } from "@oh-my-pi/pi-ai/types";
import { isUnresolvedBlobRef } from "@oh-my-pi/pi-ai/utils/blob-ref";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { logger } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { isOfficialGeminiModel } from "../utils/gemini-endpoint";
import { inlineMediaBudgetForModel } from "../utils/video";
import { decorateContextProviderFiles } from "./context-images";
import type { ProviderFileCredentialResolver } from "./provider-file-credential";
import {
	hashProviderFileContent,
	hashProviderFileCredential,
	type ProviderFileCache,
	type ProviderFileCacheEntry,
	type ProviderFileCacheStatus,
	type ProviderFileClient,
	type ProviderFileHandle,
	toProviderFileReference,
} from "./provider-file-types";
import { createAnthropicFileClient } from "./provider-files-anthropic";
import { createGeminiProviderFileClient } from "./provider-files-gemini";
import { createOpenAIFileClient } from "./provider-files-openai";

/** The audio and video of `context` that `model` takes inline, of the blocks `counts` accepts. Images have their own budget. */
function inlineClips(context: Context, model: Model, counts: (block: MediaContent) => boolean): MediaContent[] {
	return Array.from(messageMediaBlocks(context.messages)).filter(
		block => block.type !== "image" && counts(block) && isUploadEligibleInlineMedia(block, model),
	);
}

function inlineChars(clips: readonly MediaContent[]): number {
	return clips.reduce((sum, clip) => sum + clip.data.length, 0);
}

/**
 * True when a provider error is about an uploaded file: gone, expired, not ready, or not this key's. Any other
 * rejection (a bad tool schema) would only repeat after another upload.
 */
export function isProviderFileError(message: string): boolean {
	return (
		/\bfiles\/[\w-]+/i.test(message) ||
		/\bfile\b.{0,120}(?:exist|permission|not found|expired|active|deleted)/is.test(message)
	);
}

/** Largest Gemini audio/video blocks to upload so the remaining inline media fits the model's inline budget. */
export function selectGeminiOverflowBlocks(context: Context, model: Model): ReadonlySet<MediaContent> | undefined {
	const budget = inlineMediaBudgetForModel(model).perClipChars;
	const clips = inlineClips(context, model, block => !block.providerFile);
	const totalChars = inlineChars(clips);
	if (totalChars <= budget) return undefined;
	clips.sort((a, b) => b.data.length - a.data.length);
	const selected = new Set<MediaContent>();
	let remaining = totalChars;
	for (const clip of clips) {
		if (remaining <= budget) break;
		selected.add(clip);
		remaining -= clip.data.length;
	}
	return selected;
}

/**
 * True when an official Gemini request holds uploaded audio or video that cannot go inline instead: its bytes are
 * gone, or all of the audio and video inline would be over the budget. Uploaded images alone never count: they fall back to a URL.
 */
export function uploadedMediaExceedsInline(context: Context, model: Model): boolean {
	if (!isOfficialGeminiModel(model)) return false;
	let uploaded = false;
	for (const block of messageMediaBlocks(context.messages)) {
		if (block.type === "image" || block.url || !block.providerFile) continue;
		if (block.data.length === 0 || isUnresolvedBlobRef(block.data)) return true;
		uploaded = true;
	}
	return (
		uploaded && inlineChars(inlineClips(context, model, () => true)) > inlineMediaBudgetForModel(model).perClipChars
	);
}

/** The abort reason the caller supplied, or an abort-classified error when it gave none. */
function abortError(signal: AbortSignal | undefined, message: string): Error {
	return signal?.reason instanceof Error ? signal.reason : new AIError.AbortError(message);
}

/** Select a provider-native file client for a model and resolved credential. */
export type ProviderFileClientFactory = (model: Model, credential: string) => ProviderFileClient | null;

const DEFAULT_CLIENT_FACTORIES: readonly ProviderFileClientFactory[] = [
	createGeminiProviderFileClient,
	createAnthropicFileClient,
	createOpenAIFileClient,
];

function decodeMedia(block: MediaContent): Uint8Array | undefined {
	if (block.data.length === 0 || isUnresolvedBlobRef(block.data)) return undefined;
	try {
		return Buffer.from(block.data, "base64");
	} catch {
		return undefined;
	}
}

/** True when `block` carries inline bytes eligible for provider-file upload on `model`. */
function isUploadEligibleInlineMedia(block: MediaContent, model: Model): boolean {
	const sendsOnWire =
		block.type === "image"
			? sendsImageInputOnWire(model)
			: block.type === "audio"
				? sendsAudioInputOnWire(model)
				: sendsVideoInputOnWire(model);
	return sendsOnWire && !block.url && block.data.length > 0 && !isUnresolvedBlobRef(block.data);
}

interface BlockFileHash {
	data: string;
	hash: string;
}

/**
 * Decoded-content digest per media block. Converted session history keeps
 * block identity across requests, so each item is decoded and hashed once;
 * the stored `data` guards against in-place block mutation.
 */
const fileHashByBlock = new WeakMap<MediaContent, BlockFileHash>();

/** Content digest of `block`; `bytes` is present only when this call had to decode. */
function blockFileHash(block: MediaContent): { hash: string; bytes?: Uint8Array } | undefined {
	const memo = fileHashByBlock.get(block);
	if (memo?.data === block.data) return { hash: memo.hash };
	const bytes = decodeMedia(block);
	if (!bytes) return undefined;
	const hash = hashProviderFileContent(bytes);
	fileHashByBlock.set(block, { data: block.data, hash });
	return { hash, bytes };
}

/** How long an audio or video upload that failed is not tried again: every request would repeat it otherwise. */
const FAILED_UPLOAD_RETRY_MS = 5 * 60_000;

/** An audio or video upload that failed. */
export interface FailedMediaUpload {
	readonly message: string;
	/** Whether the user was told. */
	reported: boolean;
}

/** A context with provider files attached, and the audio and video whose upload failed. */
export interface DecoratedProviderFiles {
	readonly context: Context;
	readonly failed: ReadonlyMap<MediaContent, FailedMediaUpload>;
}

const NO_FAILED_UPLOADS: ReadonlyMap<MediaContent, FailedMediaUpload> = new Map();

/** A repeat of an upload that failed less than {@link FAILED_UPLOAD_RETRY_MS} ago, refused without a request. */
class RecentUploadFailure extends Error {}

function uploadKey(client: ProviderFileClient, credential: string, contentHash: string): string {
	return JSON.stringify([client.provider, hashProviderFileCredential(credential), contentHash]);
}

/**
 * Account-scoped provider-file orchestration for outbound contexts.
 *
 * Session messages are never mutated: references are attached only to the
 * structural copy handed to a provider request, while inline data remains the
 * required source of truth for later URL and base64 recovery.
 */
export class ProviderFileManager {
	readonly #cache: ProviderFileCache;
	readonly #resolveCredential: ProviderFileCredentialResolver;
	readonly #factories: readonly ProviderFileClientFactory[];
	readonly #uploads = {
		running: new Map<
			string,
			{ promise: Promise<ProviderFileHandle>; waiters: number; controller: AbortController }
		>(),
		/** Audio and video uploads that failed lately, by upload key. */
		failed: new LRUCache<string, FailedMediaUpload>({ max: 256, ttl: FAILED_UPLOAD_RETRY_MS }),
	};

	constructor(
		cache: ProviderFileCache,
		resolveCredential: ProviderFileCredentialResolver,
		factories: readonly ProviderFileClientFactory[] = DEFAULT_CLIENT_FACTORIES,
	) {
		this.#cache = cache;
		this.#resolveCredential = resolveCredential;
		this.#factories = factories;
	}

	async decorateContext(
		context: Context,
		model: Model,
		options?: { onlyBlocks?: ReadonlySet<MediaContent>; signal?: AbortSignal },
	): Promise<DecoratedProviderFiles> {
		const unchanged = { context, failed: NO_FAILED_UPLOADS };
		if (options?.signal?.aborted) throw abortError(options.signal, "Provider file decoration aborted");
		const media = Array.from(messageMediaBlocks(context.messages)).filter(
			block => (!options?.onlyBlocks || options.onlyBlocks.has(block)) && isUploadEligibleInlineMedia(block, model),
		);
		if (media.length === 0) return unchanged;

		let credential: string | undefined;
		try {
			credential = await this.#resolveCredential(model);
		} catch (error) {
			logger.warn("blob-broker: provider-file credential resolution failed; trying next image backend", {
				provider: model.provider,
				error: error instanceof Error ? error.message : String(error),
			});
			return unchanged;
		}
		if (!credential) return unchanged;
		let client: ProviderFileClient | null;
		try {
			client = this.#clientFor(model, credential);
		} catch (error) {
			logger.warn("blob-broker: provider-file client unavailable; trying next image backend", {
				provider: model.provider,
				error: error instanceof Error ? error.message : String(error),
			});
			return unchanged;
		}
		if (!client) return unchanged;
		const clientSupportedTypes = new Set(client.supportedMediaTypes ?? ["image"]);
		const candidates = media.filter(
			block => clientSupportedTypes.has(block.type) && block.providerFile?.provider !== client.provider,
		);
		if (candidates.length === 0) return unchanged;

		const failed = new Map<MediaContent, FailedMediaUpload>();
		const referenceByBlock = new Map<MediaContent, MediaContent["providerFile"]>();
		const groups = new Map<string, { bytes: Uint8Array | undefined; blocks: MediaContent[] }>();
		for (const block of candidates) {
			const digest = blockFileHash(block);
			if (!digest) continue;
			const group = groups.get(digest.hash);
			if (group) {
				group.blocks.push(block);
				group.bytes ??= digest.bytes;
			} else {
				groups.set(digest.hash, { bytes: digest.bytes, blocks: [block] });
			}
		}

		await Promise.all(
			[...groups].map(async ([hash, group]) => {
				try {
					// Decode only when the handle cache misses and an upload is needed.
					const handle = await this.#ensureHandle(
						client,
						credential,
						hash,
						() => (group.bytes ??= Buffer.from(group.blocks[0].data, "base64")),
						group.blocks[0].mimeType,
						options?.signal,
					);
					const reference = toProviderFileReference(handle);
					for (const block of group.blocks) referenceByBlock.set(block, reference);
				} catch (error) {
					if (options?.signal?.aborted) throw error;
					const failure = this.#uploads.failed.get(uploadKey(client, credential, hash));
					if (failure) for (const block of group.blocks) failed.set(block, failure);
					if (error instanceof RecentUploadFailure) return;
					logger.warn("blob-broker: provider-file upload failed; trying next image backend", {
						provider: model.provider,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}),
		);
		if (options?.signal?.aborted) throw abortError(options.signal, "Provider file decoration aborted");
		return {
			context:
				referenceByBlock.size === 0
					? context
					: decorateContextProviderFiles(context, block => referenceByBlock.get(block)),
			failed,
		};
	}
	/** Remove cached handles carried by a provider-rejected request; `deleteFiles` also deletes the files they name. */
	async invalidateContext(context: Context, model: Model, options?: { deleteFiles?: boolean }): Promise<void> {
		const blocks = Array.from(messageMediaBlocks(context.messages)).filter(
			block => block.providerFile !== undefined && block.data.length > 0,
		);
		if (blocks.length === 0) return;
		let credential: string | undefined;
		try {
			credential = await this.#resolveCredential(model);
		} catch {
			return;
		}
		if (!credential) return;
		const client = options?.deleteFiles ? this.#clientFor(model, credential) : null;
		for (const block of blocks) {
			if (!block.providerFile) continue;
			const digest = blockFileHash(block);
			if (!digest) continue;
			const { provider } = block.providerFile;
			const handle = client?.provider === provider ? this.#cache.get(provider, credential, digest.hash) : undefined;
			this.#cache.delete(provider, credential, digest.hash);
			// Not awaited: the file may be gone already, and the retry does not depend on it.
			if (handle) void client?.delete(handle).catch(() => {});
		}
	}

	status(): ProviderFileCacheStatus {
		return this.#cache.status();
	}

	deleteAll(): readonly ProviderFileCacheEntry[] {
		return this.#cache.deleteAll();
	}

	save(): void {
		this.#cache.save();
	}

	#clientFor(model: Model, credential: string): ProviderFileClient | null {
		for (const factory of this.#factories) {
			const client = factory(model, credential);
			if (client) return client;
		}
		return null;
	}

	#ensureHandle(
		client: ProviderFileClient,
		credential: string,
		contentHash: string,
		getBytes: () => Uint8Array,
		mimeType: string,
		signal?: AbortSignal,
	): Promise<ProviderFileHandle> {
		if (signal?.aborted) return Promise.reject(abortError(signal, "Provider file upload aborted"));
		const cached = this.#cache.get(client.provider, credential, contentHash);
		if (cached) return Promise.resolve(cached);
		const key = uploadKey(client, credential, contentHash);
		const failure = this.#uploads.failed.get(key);
		if (failure) return Promise.reject(new RecentUploadFailure(failure.message));
		let entry = this.#uploads.running.get(key);
		if (entry?.controller.signal.aborted) entry = undefined;
		if (!entry) {
			const controller = new AbortController();
			const promise = client
				.upload({ bytes: getBytes(), mimeType, signal: controller.signal })
				.then(handle => {
					if (controller.signal.aborted) {
						// Every waiter gave up while the upload finished: nothing will reference the file.
						void client.delete(handle).catch(error => {
							logger.debug("blob-broker: failed to delete abandoned provider-file upload", {
								provider: client.provider,
								error: error instanceof Error ? error.message : String(error),
							});
						});
					} else {
						this.#cache.set(client.provider, credential, contentHash, handle);
					}
					return handle;
				})
				.catch(error => {
					// An image has other backends and always fits inline, so its next request may try again.
					if (!controller.signal.aborted && !mimeType.startsWith("image/")) {
						const message = error instanceof Error ? error.message : String(error);
						this.#uploads.failed.set(key, { message, reported: false });
					}
					throw error;
				})
				.finally(() => {
					if (this.#uploads.running.get(key) === entry) this.#uploads.running.delete(key);
				});
			entry = { promise, waiters: 0, controller };
			this.#uploads.running.set(key, entry);
		}
		const { promise: waiterPromise, resolve, reject } = Promise.withResolvers<ProviderFileHandle>();
		let settled = false;
		entry.waiters++;
		const onAbort = () => {
			if (settled) return;
			settled = true;
			entry.waiters = Math.max(0, entry.waiters - 1);
			if (entry.waiters === 0) {
				if (this.#uploads.running.get(key) === entry) this.#uploads.running.delete(key);
				entry.controller.abort();
			}
			reject(abortError(signal, "Provider file upload aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		void entry.promise.then(
			handle => {
				signal?.removeEventListener("abort", onAbort);
				if (settled) return;
				settled = true;
				entry.waiters = Math.max(0, entry.waiters - 1);
				resolve(handle);
			},
			error => {
				signal?.removeEventListener("abort", onAbort);
				if (settled) return;
				settled = true;
				entry.waiters = Math.max(0, entry.waiters - 1);
				reject(error);
			},
		);
		return waiterPromise;
	}
}
