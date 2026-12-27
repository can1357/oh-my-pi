/**
 * Scoped media upload and preparation lifecycle for native multimodal judgments.
 *
 * One {@link JudgmentMediaSession} may live for a single {@link NativeJudge.judge} call
 * (shared across question chunks and retries) or for an entire `JudgmentBatch` (shared
 * across every row that references the same oversized file).
 *
 * Upload deduplication is keyed by `(uploadMode, origin, sha256(credential), sha256(content), mimeType)`
 * so rotated credentials never reuse another account's uploaded file URI and raw API keys
 * are never stored in memory keys. Each upload runs under a session-owned controller with
 * per-consumer cancellation tracking and local expiry eviction. Disposal drains all active
 * tasks before deleting every owned remote file.
 */
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import { deleteGeminiFile, isOfficialGeminiFilesBaseUrl, uploadGeminiFile } from "../providers/google-files";
import { hashJudgmentMediaContent, materializeMediaBase64, verifyStableBlob } from "./media";
import type {
	JudgmentMedia,
	JudgmentMediaPlan,
	JudgmentMediaSessionHandle,
	PlannedJudgmentMedia,
	PreparedJudgmentMedia,
	PrepareMediaContext,
} from "./types";

export type { PrepareMediaContext };

const DEFAULT_MAX_CONCURRENT_UPLOADS = 4;
const EXPIRY_SAFETY_MARGIN_MS = 60_000;

export interface JudgmentMediaSessionOptions {
	/** Maximum concurrent out-of-band file uploads within this session; defaults to 4. */
	maxConcurrentUploads?: number;
	uploadTimeoutMs?: number;
	processingTimeoutMs?: number;
	pollIntervalMs?: number;
}

interface OwnedGoogleFile {
	fileName: string;
	baseUrl: string;
	apiKey: string;
	fetch?: FetchImpl;
}

interface UploadedHandle {
	uri: string;
	expiresAt: number;
}

interface SharedUploadEntry {
	promise: Promise<UploadedHandle>;
	controller: AbortController;
	consumers: number;
	settled: boolean;
	resolved?: UploadedHandle;
}

function sha256Hex(data: string): string {
	return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

type PreparedPayload =
	| { kind: "inline"; data: string }
	| { kind: "uri"; uri: string; uriKind: "https" | "google-files" | "youtube" };

function toPreparedMedia(item: JudgmentMedia, payload: PreparedPayload): PreparedJudgmentMedia {
	const common = {
		mimeType: item.mimeType,
		...payload,
		...(item.filename !== undefined && { filename: item.filename }),
	};
	switch (item.type) {
		case "image":
			return {
				...common,
				type: "image",
				...(item.detail !== undefined && { detail: item.detail }),
				...(item.resolution !== undefined && { resolution: item.resolution }),
			};
		case "audio":
			return { ...common, type: "audio" };
		case "video":
			return {
				...common,
				type: "video",
				...(item.resolution !== undefined && { resolution: item.resolution }),
			};
		case "document":
			return {
				...common,
				type: "document",
				...(item.resolution !== undefined && { resolution: item.resolution }),
				...(item.processing !== undefined && { processing: item.processing }),
			};
	}
}

/**
 * Credential-scoped upload deduplication and cleanup manager for multimodal judgments.
 */
export class JudgmentMediaSession implements JudgmentMediaSessionHandle {
	readonly #maxConcurrentUploads: number;
	readonly #uploadTimeoutMs: number | undefined;
	readonly #processingTimeoutMs: number | undefined;
	readonly #pollIntervalMs: number | undefined;
	readonly #inflight = new Map<string, SharedUploadEntry>();
	readonly #ownedFiles = new Map<string, OwnedGoogleFile>();
	readonly #activeTasks = new Set<Promise<unknown>>();
	readonly #sessionController = new AbortController();
	readonly #waiters: Array<() => void> = [];
	#activeUploads = 0;
	#state: "open" | "closing" | "closed" = "open";
	#disposePromise: Promise<void> | undefined;

	constructor(options: JudgmentMediaSessionOptions = {}) {
		this.#maxConcurrentUploads = Math.max(1, options.maxConcurrentUploads ?? DEFAULT_MAX_CONCURRENT_UPLOADS);
		this.#uploadTimeoutMs = options.uploadTimeoutMs;
		this.#processingTimeoutMs = options.processingTimeoutMs;
		this.#pollIntervalMs = options.pollIntervalMs;
	}

	/** Number of remote files currently owned by this session for cleanup on dispose. */
	get ownedFileCount(): number {
		return this.#ownedFiles.size;
	}

	/** Prepare every planned item into an inline base64 or URI block bound to `context`'s credential. */
	async prepare(plan: JudgmentMediaPlan, context: PrepareMediaContext): Promise<PreparedJudgmentMedia[]> {
		if (plan.items.length === 0) return [];
		if (this.#state !== "open") {
			throw new AIError.AbortError("judgment media session is closed");
		}
		const task = Promise.all(plan.items.map(entry => this.#prepareOne(entry, context)));
		this.#trackTask(task);
		return task;
	}

	#trackTask(promise: Promise<unknown>): void {
		const tracked = promise.then(
			() => {
				this.#activeTasks.delete(tracked);
			},
			() => {
				this.#activeTasks.delete(tracked);
			},
		);
		this.#activeTasks.add(tracked);
	}

	async #prepareOne(entry: PlannedJudgmentMedia, context: PrepareMediaContext): Promise<PreparedJudgmentMedia> {
		if (this.#state !== "open") throw new AIError.AbortError("judgment media session is closed");
		const { item } = entry;
		if (item.uri !== undefined) {
			return toPreparedMedia(item, { kind: "uri", uri: item.uri, uriKind: entry.uriKind ?? "https" });
		}
		const combinedSignal = context.signal
			? AbortSignal.any([context.signal, this.#sessionController.signal])
			: this.#sessionController.signal;

		if (!entry.requiresUpload) {
			const data = await materializeMediaBase64(item, combinedSignal);
			return toPreparedMedia(item, { kind: "inline", data });
		}
		if (context.uploadMode !== "google-files") {
			throw new AIError.ValidationError(
				`Judgment upload mode "${context.uploadMode}" does not support file uploads`,
			);
		}
		if (!isOfficialGeminiFilesBaseUrl(context.baseUrl)) {
			throw new AIError.ValidationError(
				`Gemini Files API upload is restricted to the official Google endpoint (got ${context.baseUrl})`,
			);
		}
		const contentHash = await hashJudgmentMediaContent(item, combinedSignal);
		const credHash = sha256Hex(context.apiKey);
		const origin = context.baseUrl.replace(/\/+$/, "");
		const dedupKey = `google-files\0${origin}\0${credHash}\0${contentHash}\0${item.mimeType}`;

		const handle = await this.#acquireSharedUpload(
			dedupKey,
			credHash,
			origin,
			item,
			entry.decodedBytes ?? 0,
			context,
		);
		return toPreparedMedia(item, { kind: "uri", uri: handle.uri, uriKind: "google-files" });
	}

	async #acquireSharedUpload(
		dedupKey: string,
		credHash: string,
		origin: string,
		item: JudgmentMedia,
		decodedBytes: number,
		context: PrepareMediaContext,
	): Promise<UploadedHandle> {
		if (this.#state !== "open") throw new AIError.AbortError("judgment media session is closed");

		let shared = this.#inflight.get(dedupKey);
		if (shared?.resolved && Date.now() + EXPIRY_SAFETY_MARGIN_MS >= shared.resolved.expiresAt) {
			this.#inflight.delete(dedupKey);
			shared = undefined;
		}
		if (!shared) {
			const controller = new AbortController();
			const onSessionAbort = (): void => {
				controller.abort(this.#sessionController.signal.reason);
			};
			if (this.#sessionController.signal.aborted) onSessionAbort();
			else this.#sessionController.signal.addEventListener("abort", onSessionAbort, { once: true });

			const created: SharedUploadEntry = {
				controller,
				consumers: 0,
				settled: false,
				promise: undefined as unknown as Promise<UploadedHandle>,
			};
			created.promise = this.#uploadGoogleFile(item, decodedBytes, context, credHash, origin, controller.signal)
				.then(
					handle => {
						created.settled = true;
						created.resolved = handle;
						return handle;
					},
					error => {
						created.settled = true;
						if (this.#inflight.get(dedupKey) === created) this.#inflight.delete(dedupKey);
						throw error;
					},
				)
				.finally(() => {
					this.#sessionController.signal.removeEventListener("abort", onSessionAbort);
				});
			this.#trackTask(created.promise);
			this.#inflight.set(dedupKey, created);
			shared = created;
		}

		shared.consumers++;
		const waitSignal = context.signal
			? AbortSignal.any([context.signal, this.#sessionController.signal])
			: this.#sessionController.signal;
		try {
			return await untilAborted(waitSignal, shared.promise);
		} finally {
			shared.consumers = Math.max(0, shared.consumers - 1);
			if (shared.consumers === 0 && !shared.settled) {
				shared.controller.abort(new AIError.AbortError("all upload consumers cancelled"));
			}
		}
	}

	async #acquireSlot(signal: AbortSignal): Promise<void> {
		signal.throwIfAborted();
		if (this.#activeUploads < this.#maxConcurrentUploads) {
			this.#activeUploads++;
			return;
		}
		const gate = Promise.withResolvers<void>();
		const wake = (): void => gate.resolve();
		this.#waiters.push(wake);
		const onAbort = (): void => {
			const idx = this.#waiters.indexOf(wake);
			if (idx >= 0) this.#waiters.splice(idx, 1);
			gate.reject(signal.reason instanceof Error ? signal.reason : new AIError.AbortError("upload aborted"));
		};
		if (signal.aborted) {
			onAbort();
		} else {
			signal.addEventListener("abort", onAbort, { once: true });
		}
		try {
			await gate.promise;
			this.#activeUploads++;
		} finally {
			signal.removeEventListener("abort", onAbort);
		}
	}

	#releaseSlot(): void {
		this.#activeUploads = Math.max(0, this.#activeUploads - 1);
		const next = this.#waiters.shift();
		next?.();
	}

	async #uploadGoogleFile(
		item: JudgmentMedia,
		decodedBytes: number,
		context: PrepareMediaContext,
		credHash: string,
		origin: string,
		signal: AbortSignal,
	): Promise<UploadedHandle> {
		await this.#acquireSlot(signal);
		try {
			if (item.blob !== undefined) await verifyStableBlob(item.blob);
			const body: Uint8Array | Blob = item.blob !== undefined ? item.blob : Buffer.from(item.data ?? "", "base64");
			const byteLength =
				item.blob !== undefined ? item.blob.size : body instanceof Uint8Array ? body.byteLength : decodedBytes;
			const resource = await uploadGeminiFile({
				apiKey: context.apiKey,
				mimeType: item.mimeType,
				body,
				byteLength,
				filename: item.filename,
				baseUrl: context.baseUrl,
				fetch: context.fetch,
				signal,
				uploadTimeoutMs: this.#uploadTimeoutMs,
				processingTimeoutMs: this.#processingTimeoutMs,
				pollIntervalMs: this.#pollIntervalMs,
				waitForActive: true,
				onCreated: fileName => {
					const ownKey = `${origin}\0${credHash}\0${fileName}`;
					this.#ownedFiles.set(ownKey, {
						fileName,
						baseUrl: context.baseUrl,
						apiKey: context.apiKey,
						fetch: context.fetch,
					});
				},
			});
			if (item.blob !== undefined) await verifyStableBlob(item.blob);
			return { uri: resource.uri, expiresAt: resource.expiresAt };
		} finally {
			this.#releaseSlot();
		}
	}

	/**
	 * Transition `open -> closing -> closed`, aborting pending work, awaiting settlement of all
	 * active uploads so late `onCreated` registrations are captured, then deleting every owned file.
	 * Concurrent calls share the same completion promise. Never throws.
	 */
	dispose(): Promise<void> {
		if (this.#disposePromise) return this.#disposePromise;
		this.#state = "closing";
		this.#sessionController.abort(new AIError.AbortError("judgment media session disposed"));
		this.#disposePromise = (async () => {
			while (this.#activeTasks.size > 0) {
				await Promise.allSettled(this.#activeTasks);
			}
			const owned = Array.from(this.#ownedFiles.values());
			this.#ownedFiles.clear();
			this.#inflight.clear();
			if (owned.length > 0) {
				await Promise.allSettled(
					owned.map(async file => {
						try {
							await deleteGeminiFile({
								apiKey: file.apiKey,
								fileName: file.fileName,
								baseUrl: file.baseUrl,
								fetch: file.fetch,
								timeoutMs: 10_000,
							});
						} catch (error) {
							logger.debug("judgment media cleanup failed", {
								fileName: file.fileName,
								error: error instanceof Error ? error.message : String(error),
							});
						}
					}),
				);
			}
			this.#state = "closed";
		})();
		return this.#disposePromise;
	}
}
