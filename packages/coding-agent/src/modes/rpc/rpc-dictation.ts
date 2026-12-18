import { toError } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../../session/agent-session";
import { STTController, type CaptureFactory, type SttCallbacks, type SttTarget } from "../../stt";
import { RPC_LEVELS_INTERVAL_MS, RpcLevelsThrottle } from "./rpc-levels-throttle";
import type { RpcDictationFrame } from "./rpc-types";

/** The controller surface used by RPC; tests can substitute the microphone boundary. */
export type RpcDictationController = Pick<STTController, "state" | "start" | "stop" | "dispose">;
/** Where a capture's audio comes from: the host's microphone, or PCM a client streams in. */
export type RpcDictationSource = "microphone" | "client";
export type RpcDictationControllerFactory = (
	session: AgentSession,
	createCapture?: CaptureFactory,
) => RpcDictationController;

/** Standard base64, padded or unpadded, with no whitespace or foreign alphabet. */
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2,3})?$/;
/** Decoded bytes accepted in one `dictation_audio` chunk (2 seconds at 16 kHz mono 16-bit PCM). */
export const MAX_DICTATION_AUDIO_CHUNK_BYTES = 64 * 1024;
/** Decoded bytes accepted in one client dictation capture (about 5.5 minutes at 16 kHz mono 16-bit PCM). */
export const MAX_DICTATION_AUDIO_CAPTURE_BYTES = 10 * 1024 * 1024;
/** Longest valid base64 string that can decode to one chunk within the limit. */
const MAX_DICTATION_AUDIO_CHUNK_CHARS = 4 * Math.ceil(MAX_DICTATION_AUDIO_CHUNK_BYTES / 3);

interface Capture {
	id: string;
	source: RpcDictationSource;
	controller: RpcDictationController;
	/** The controller's audio callback while a client capture is open; cleared when it closes. */
	clientAudio?: (error: Error | null, samples: Float32Array) => void;
	/** Decoded bytes accepted for this capture so far. */
	clientBytes: number;
	committed: string;
	volatile: string;
	lastPreview: string;
	/** Throttles this capture's `dictation_levels`, so no level crosses into another capture. */
	levels: RpcLevelsThrottle<number>;
	error?: string;
	stopping: boolean;
	ended: boolean;
	startDone: Promise<void>;
	stopPromise?: Promise<{ text: string }>;
}

/** Owns one draft-only native microphone capture for an RPC session. */
export class RpcDictationBridge {
	readonly #session: AgentSession;
	readonly #output: (frame: RpcDictationFrame) => void;
	readonly #createController: RpcDictationControllerFactory;
	readonly #levelsIntervalMs: number;
	#capture: Capture | undefined;
	#disposed = false;

	constructor(
		session: AgentSession,
		output: (frame: RpcDictationFrame) => void,
		createController: RpcDictationControllerFactory = (current, createCapture) => {
			const dependencies = {
				settings: current.settings,
				registry: current.modelRegistry,
				getSessionId: () => current.sessionId,
				getSessionProvider: () => current.model?.provider,
			};
			// A client capture replaces the microphone boundary; without one the controller opens the native mic.
			return createCapture ? new STTController(createCapture, dependencies) : new STTController(dependencies);
		},
		levelsIntervalMs = RPC_LEVELS_INTERVAL_MS,
	) {
		this.#session = session;
		this.#output = output;
		this.#createController = createController;
		this.#levelsIntervalMs = levelsIntervalMs;
	}

	get active(): boolean {
		return this.#capture !== undefined;
	}

	/** Resolves only when the capture is recording; stopping a pending start cancels it. */
	async start(id: string, source: RpcDictationSource = "microphone"): Promise<void> {
		if (typeof id !== "string" || id.length > 128 || !id.trim()) {
			throw new Error("captureId must be a non-blank string of at most 128 characters");
		}
		if (source !== "microphone" && source !== "client") {
			throw new Error(`Unknown dictation source: ${String(source)}`);
		}
		if (this.#disposed) throw new Error("Dictation is unavailable");
		if (this.#capture) throw new Error("A dictation capture is already active");
		const { promise: startDone, resolve: resolveStart } = Promise.withResolvers<void>();
		const capture: Capture = {
			id,
			source,
			controller: this.#createController(
				this.#session,
				source === "client"
					? async onAudio => {
							capture.clientAudio = onAudio;
							return {
								stop: () => {
									capture.clientAudio = undefined;
								},
							};
						}
					: undefined,
			),
			clientBytes: 0,
			committed: "",
			volatile: "",
			lastPreview: "",
			levels: new RpcLevelsThrottle(this.#levelsIntervalMs, level =>
				this.#output({ type: "dictation_levels", captureId: id, level }),
			),
			stopping: false,
			ended: false,
			startDone,
		};
		this.#capture = capture;
		const preview = () => {
			if (capture.ended) return;
			const text = capture.committed + capture.volatile;
			if (text === capture.lastPreview) return;
			capture.lastPreview = text;
			this.#output({ type: "dictation_transcript", captureId: id, text });
		};
		const target: SttTarget = {
			setVolatileText: text => {
				if (capture.ended) return;
				capture.volatile = text;
				preview();
			},
			clearVolatileText: () => {
				if (capture.ended) return;
				capture.volatile = "";
				preview();
			},
			commitVolatileText: text => {
				if (capture.ended) return;
				capture.committed += text;
				capture.volatile = "";
				preview();
			},
			submit: () => {
				throw new Error("Dictation cannot submit a prompt");
			},
			deleteBeforeCursor: () => {
				throw new Error("Dictation cannot edit a prompt");
			},
		};
		const callbacks: SttCallbacks = {
			manualSubmit: true,
			showStatus: () => {},
			clearStatus: () => {},
			showWarning: message => {
				if (!capture.ended) capture.error = message;
			},
			onLevel: level => {
				// Levels describe an open microphone, so none are sent outside `recording`.
				if (!capture.ended && capture.controller.state === "recording") capture.levels.queue(level);
			},
			onStateChange: state => {
				if (capture.ended) return;
				// A level still queued when recording ends is dropped, not sent after the new state.
				if (state !== "recording") capture.levels.cancel();
				if (state === "idle") {
					// Capture errors report idle immediately before their warning. Let both
					// callbacks complete before publishing the single terminal frame.
					queueMicrotask(() => {
						if (!capture.stopping && !capture.ended) this.#finish(capture);
					});
				} else {
					this.#output({ type: "dictation_state", captureId: id, state });
				}
			},
		};
		this.#output({ type: "dictation_state", captureId: id, state: "starting" });
		try {
			if (!capture.stopping && !capture.ended) await capture.controller.start(target, callbacks);
			if (capture.stopping || this.#disposed) throw new Error("Dictation start cancelled");
			if (capture.ended || capture.controller.state !== "recording") {
				throw new Error(capture.error || "Failed to start dictation");
			}
		} catch (cause) {
			const error = toError(cause);
			if (!capture.stopping && !capture.ended) {
				capture.error ??= error.message;
				this.#finish(capture);
			}
			throw error;
		} finally {
			resolveStart();
		}
	}

	/**
	 * Feeds base64 16-bit little-endian PCM (16 kHz, mono) from a client capture into the controller.
	 * Success means the chunk was accepted for transcription, not that the engine processed it; oversized
	 * chunks and captures over budget fail and end the capture.
	 */
	audio(id: string, data: string): void {
		const capture = this.#capture;
		if (!capture || capture.id !== id) throw new Error(`No dictation capture ${id}`);
		if (capture.source !== "client") throw new Error(`Dictation capture ${id} records the host's microphone`);
		const onAudio = capture.clientAudio;
		if (!onAudio) throw new Error(`Dictation capture ${id} is not recording`);
		if (typeof data !== "string") throw new Error("Dictation audio must be base64");
		if (data.length > MAX_DICTATION_AUDIO_CHUNK_CHARS) {
			this.#failCapture(capture, `Dictation audio chunk exceeds ${MAX_DICTATION_AUDIO_CHUNK_BYTES} bytes`);
		}
		if (!BASE64_PATTERN.test(data)) throw new Error("Dictation audio must be base64");
		const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
		const decodedBytes = Math.floor((data.length * 3) / 4) - padding;
		if (decodedBytes > MAX_DICTATION_AUDIO_CHUNK_BYTES) {
			this.#failCapture(capture, `Dictation audio chunk exceeds ${MAX_DICTATION_AUDIO_CHUNK_BYTES} bytes`);
		}
		if (decodedBytes % 2 !== 0) throw new Error("Dictation audio must be 16-bit PCM");
		if (capture.clientBytes + decodedBytes > MAX_DICTATION_AUDIO_CAPTURE_BYTES) {
			this.#failCapture(
				capture,
				`Dictation audio exceeds the ${MAX_DICTATION_AUDIO_CAPTURE_BYTES} byte capture limit`,
			);
		}
		const pcm = Buffer.from(data, "base64");
		const samples = new Float32Array(decodedBytes / 2);
		const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
		for (let i = 0; i < samples.length; i++) samples[i] = view.getInt16(i * 2, true) / 32768;
		capture.clientBytes += decodedBytes;
		onAudio(null, samples);
	}

	/** Stops the mic and flushes transcription, or returns empty text with no capture. */
	stop(): Promise<{ text: string }> {
		const capture = this.#capture;
		if (!capture) return Promise.resolve({ text: "" });
		if (capture.stopPromise) return capture.stopPromise;
		capture.stopping = true;
		capture.stopPromise = (async () => {
			try {
				// STTController.stop() cancels a pending preflight but returns before
				// start settles; wait for its transition (including any flush) too.
				await capture.controller.stop();
				await capture.startDone;
				if (!capture.ended && capture.controller.state === "recording") await capture.controller.stop();
			} catch (cause) {
				capture.error ??= cause instanceof Error ? cause.message : String(cause);
			}
			const text = capture.committed + capture.volatile;
			this.#finish(capture);
			if (capture.error) throw new Error(capture.error);
			return { text };
		})();
		return capture.stopPromise;
	}

	/** Cancel pending work and close the microphone immediately when the RPC process is going away. */
	dispose(): void {
		this.#disposed = true;
		const capture = this.#capture;
		if (!capture) return;
		capture.stopping = true;
		this.#finish(capture);
	}

	#failCapture(capture: Capture, message: string): never {
		capture.error = message;
		this.#finish(capture);
		throw new Error(message);
	}

	#finish(capture: Capture): void {
		if (capture.ended) return;
		capture.ended = true;
		capture.levels.cancel();
		capture.controller.dispose();
		if (this.#capture === capture) this.#capture = undefined;
		const frame: RpcDictationFrame = {
			type: "dictation_end",
			captureId: capture.id,
			text: capture.committed + capture.volatile,
			...(capture.error ? { error: capture.error } : {}),
		};
		this.#output(frame);
	}
}
