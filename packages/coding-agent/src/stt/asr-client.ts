import { untilAborted } from "@oh-my-pi/pi-utils";
import { SPEECH_MODULE_VERSION } from "../daemon/modules/speech-frames";
import { type ModelWorkerMessage, ModelWorkerHost } from "../subprocess/model-worker-host";
import { SMOKE_TEST_TIMEOUT_MS } from "../subprocess/worker-client";
import type { SttProgressEvent, SttWorkerInbound, SttWorkerOutbound } from "./asr-protocol";
import { getSttModelSpec, type SttModelKey } from "./models";

type TranscribeRequest = {
	kind: "transcribe";
	modelKey: SttModelKey;
	resolve: (text: string) => void;
	reject: (error: Error) => void;
};

/** Background load of a model ahead of its first use; quiet: its failure is not a download error and it never holds the process. */
type WarmRequest = {
	kind: "warm";
	modelKey: SttModelKey;
	quiet: true;
	resolve: (loaded: boolean) => void;
	reject: (error: Error) => void;
};

/** How long a warm-up may wait for the worker before it is given up on; a worker that predates `warm` never answers. */
const WARM_TIMEOUT_MS = 120_000;

export interface SttTranscribeOptions {
	language?: string;
	signal?: AbortSignal;
}

export interface SttWarmOptions {
	signal?: AbortSignal;
	/** `stt.keepLoaded` of the session asking: makes the worker persistent (or lease-held) with this client's choice. */
	keepLoaded?: boolean;
}

export interface SttDownloadOptions {
	signal?: AbortSignal;
	onProgress?: (event: SttProgressEvent) => void;
}

export interface SttDownloadResult {
	ok: boolean;
	error?: string;
}

/** Live streaming session handle returned by {@link SttClient.startStream}. */
export interface SttStreamHandle {
	/** Feed 16 kHz mono float samples as the recorder produces them. */
	pushAudio(audio: Float32Array): void;
	/** Flush the trailing segment and resolve with the full joined transcript. */
	stop(): Promise<string>;
	/** Tear the session down without a final flush (resolves `stop()` with ""). */
	cancel(): void;
}

export interface SttStreamOptions {
	language?: string;
	signal?: AbortSignal;
	/** Volatile transcript of the in-progress segment, refreshed as audio arrives. */
	onPartial?: (text: string) => void;
	/** A finalized segment, emitted once when the endpointer commits it. */
	onSegment?: (text: string, index: number) => void;
	/** The accelerated device failed to load the model; the worker runs on `fallbackDevice` instead. */
	onDeviceFallback?: (fallback: SttDeviceFallback) => void;
}

export interface SttDeviceFallback {
	device: string;
	fallbackDevice: string;
	error: string;
}

interface StreamState {
	modelKey: SttModelKey;
	onPartial: ((text: string) => void) | undefined;
	onSegment: ((text: string, index: number) => void) | undefined;
	onDeviceFallback: ((fallback: SttDeviceFallback) => void) | undefined;
	resolve: (text: string) => void;
	reject: (error: Error) => void;
	/** Run `apply` (resolve/reject) once, then unregister the stream. */
	finish: (apply: () => void) => void;
}

/**
 * Hidden subcommand on the main CLI that boots the speech-recognition worker
 * (spawned by the daemon `speech` module). Kept in sync with the dispatch in `cli.ts`.
 */
export const STT_WORKER_ARG = "__omp_worker_stt";

export class SttClient {
	#streams = new Map<string, StreamState>();
	#workerLostListeners = new Set<() => void>();
	#host: ModelWorkerHost<
		SttModelKey,
		SttWorkerInbound,
		SttWorkerOutbound,
		TranscribeRequest | WarmRequest,
		SttProgressEvent
	>;

	/** `smoke`: a private unit the daemon stops once {@link terminate} releases it. */
	constructor(options: { smoke?: boolean } = {}) {
		this.#host = new ModelWorkerHost({
			name: "stt",
			smoke: options.smoke,
			onWorkerLost: () => {
				for (const listener of this.#workerLostListeners) listener();
			},
			workerArg: STT_WORKER_ARG,
			modelLabel: modelKey => getSttModelSpec(modelKey)?.label ?? modelKey,
			handleMessage: message => this.#handleMessage(message),
			failRequest: (request, error) => request.reject(error),
			hasStreams: () => this.#streams.size > 0,
			failStreams: error => this.#failStreams(error),
		});
	}

	onProgress(listener: (event: SttProgressEvent) => void): () => void {
		return this.#host.onProgress(listener);
	}

	/**
	 * Observe the daemon connection coming back after a restart, which lost the worker tunnel: the host has dropped
	 * it, so the next request opens a fresh unit. A kept worker is warmed again by the listening session. Returns
	 * the unsubscribe.
	 */
	onWorkerLost(listener: () => void): () => void {
		this.#workerLostListeners.add(listener);
		return () => this.#workerLostListeners.delete(listener);
	}

	/**
	 * Transcribe 16 kHz mono audio on the shared warm worker in the omp daemon.
	 * Rejects with the worker error on failure and with an `AbortError` when the
	 * signal fires (the warm worker keeps the model loaded across calls).
	 */
	async transcribe(modelKey: SttModelKey, audio: Float32Array, options: SttTranscribeOptions = {}): Promise<string> {
		options.signal?.throwIfAborted();
		return this.#host.request<string>(
			options.signal,
			id => ({ type: "transcribe", id, modelKey, audio, language: options.language }),
			(resolve, reject) => ({ kind: "transcribe", modelKey, resolve, reject }),
			(_resolve, reject) => reject(new DOMException("The operation was aborted.", "AbortError")),
		);
	}

	/**
	 * Load `modelKey` into the shared worker ahead of its first use when all its files are already on disk, and
	 * resolve whether it is loaded (false: they are not, nothing was fetched, or the daemon speaks an older speech
	 * protocol). It never downloads, reports no failure as a download error, never keeps the process alive, and
	 * gives up after {@link WARM_TIMEOUT_MS}.
	 */
	async warmModel(modelKey: SttModelKey, options: SttWarmOptions = {}): Promise<boolean> {
		options.signal?.throwIfAborted();
		if (options.keepLoaded !== undefined) this.#host.setKeepLoaded(options.keepLoaded);
		const version = await untilAborted(options.signal, () => this.#host.speechModuleVersion());
		// The signal may abort while the daemon connection/version lookup is pending: never open the worker then.
		options.signal?.throwIfAborted();
		if (version < SPEECH_MODULE_VERSION) return false;
		const limit = AbortSignal.timeout(WARM_TIMEOUT_MS);
		const signal = options.signal;
		return this.#host.request<boolean>(
			signal ? AbortSignal.any([signal, limit]) : limit,
			id => ({ type: "warm", id, modelKey }),
			(resolve, reject) => ({ kind: "warm", modelKey, quiet: true, resolve, reject }),
			(_resolve, reject) => reject(new DOMException("The operation was aborted.", "AbortError")),
		);
	}

	/** Set the session's `stt.keepLoaded` and apply it to the worker this client has open now. */
	syncKeepLoaded(keepLoaded: boolean): void {
		this.#host.setKeepLoaded(keepLoaded);
		this.#host.syncKeepLoaded();
	}

	/**
	 * Open a live streaming session on the warm worker. Audio fed through the
	 * returned handle is segmented by the worker's endpointer: `onSegment` fires
	 * once per committed segment and `onPartial` for the volatile in-progress
	 * preview. `stop()` resolves with the full joined transcript; `cancel()` (or
	 * an aborted signal) tears the session down and resolves `stop()` with "".
	 */
	startStream(modelKey: SttModelKey, options: SttStreamOptions = {}): SttStreamHandle {
		const worker = this.#host.ensureWorker();
		const id = this.#host.nextId();
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		// `stop()` is normally the only awaiter of `promise`, but with model loading
		// now deferred to the stream, a load failure (or early worker error) can
		// reject it before the caller stops — attach a benign handler so that never
		// surfaces as an unhandled rejection. stop()/await still observes the
		// rejection through the original promise.
		void promise.catch(() => {});
		const signal = options.signal;
		let settled = false;
		const onAbort = (): void => handle.cancel();
		const finish = (apply: () => void): void => {
			if (settled) return;
			settled = true;
			this.#streams.delete(id);
			signal?.removeEventListener("abort", onAbort);
			apply();
		};
		this.#streams.set(id, {
			modelKey,
			onPartial: options.onPartial,
			onSegment: options.onSegment,
			onDeviceFallback: options.onDeviceFallback,
			resolve,
			reject,
			finish,
		});
		worker.send({ type: "stream_start", id, modelKey, language: options.language });
		const handle: SttStreamHandle = {
			pushAudio: audio => {
				if (!settled) worker.send({ type: "stream_audio", id, audio });
			},
			stop: () => {
				if (!settled) worker.send({ type: "stream_stop", id });
				return promise;
			},
			cancel: () => {
				if (settled) return;
				worker.send({ type: "stream_cancel", id });
				finish(() => resolve(""));
			},
		};
		if (signal?.aborted) handle.cancel();
		else signal?.addEventListener("abort", onAbort, { once: true });
		return handle;
	}

	downloadModel(modelKey: SttModelKey, options: SttDownloadOptions = {}): Promise<SttDownloadResult> {
		return this.#host.downloadModel(modelKey, options);
	}

	/** Round-trip a `ping` to the worker. */
	ping(timeoutMs: number): Promise<void> {
		return this.#host.ping(timeoutMs);
	}

	terminate(): Promise<void> {
		return this.#host.terminate();
	}

	#handleMessage(message: ModelWorkerMessage<SttWorkerOutbound>): void {
		if (message.type === "device_fallback") {
			const { device, fallbackDevice, error } = message;
			this.#streams.get(message.id)?.onDeviceFallback?.({ device, fallbackDevice, error });
			return;
		}
		if (message.type === "partial" || message.type === "segment" || message.type === "stream_done") {
			const stream = this.#streams.get(message.id);
			if (!stream) return;
			if (message.type === "partial") stream.onPartial?.(message.text);
			else if (message.type === "segment") stream.onSegment?.(message.text, message.index);
			else stream.finish(() => stream.resolve(message.text));
			return;
		}

		const pending = this.#host.pending.get(message.id);
		if (!pending) {
			if (message.type === "error") {
				const stream = this.#streams.get(message.id);
				if (stream) {
					this.#host.emitProgress({ modelKey: stream.modelKey, status: "error" }, message.error);
					stream.finish(() => stream.reject(new Error(message.error)));
				}
			}
			return;
		}
		this.#host.deletePending(message.id);
		if (message.type === "transcription") {
			if (pending.kind === "transcribe") pending.resolve(message.text);
			return;
		}
		if (message.type === "warmed") {
			if (pending.kind === "warm") pending.resolve(message.loaded);
			return;
		}
		// message.type === "error"
		if (pending.kind === "ping" || pending.kind === "warm") {
			pending.reject(new Error(message.error));
			return;
		}
		this.#host.emitProgress({ modelKey: pending.modelKey, status: "error" }, message.error);
		if (pending.kind === "transcribe") pending.reject(new Error(message.error));
		else pending.resolve({ ok: false, error: message.error });
	}

	#failStreams(error: Error): void {
		for (const stream of Array.from(this.#streams.values())) {
			this.#host.emitProgress({ modelKey: stream.modelKey, status: "error" }, error.message);
			stream.finish(() => stream.reject(error));
		}
	}
}

export const sttClient = new SttClient();

export async function shutdownSttClient(): Promise<void> {
	await sttClient.terminate();
}

/** `omp --smoke-test` probe: start the STT worker under the daemon, ping it, and let the daemon stop it. */
export async function smokeTestSttWorker({
	timeoutMs = SMOKE_TEST_TIMEOUT_MS,
}: {
	timeoutMs?: number;
} = {}): Promise<void> {
	const client = new SttClient({ smoke: true });
	try {
		await client.ping(timeoutMs);
	} finally {
		await client.terminate();
	}
}
