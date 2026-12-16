import { toError } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../../session/agent-session";
import { STTController, type SttCallbacks, type SttTarget } from "../../stt";
import { RPC_LEVELS_INTERVAL_MS, RpcLevelsThrottle } from "./rpc-levels-throttle";
import type { RpcDictationFrame } from "./rpc-types";

/** The controller surface used by RPC; tests can substitute the microphone boundary. */
export type RpcDictationController = Pick<STTController, "state" | "start" | "stop" | "dispose">;
export type RpcDictationControllerFactory = (session: AgentSession) => RpcDictationController;

interface Capture {
	id: string;
	controller: RpcDictationController;
	committed: string;
	volatile: string;
	lastPreview: string;
	/** Throttles this capture's `dictation_levels`, so no level crosses into another capture. */
	levels: RpcLevelsThrottle<number>;
	error?: string;
	stopping: boolean;
	stopStarted: boolean;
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
		createController: RpcDictationControllerFactory = current =>
			new STTController({
				settings: current.settings,
				registry: current.modelRegistry,
				getSessionId: () => current.sessionId,
				getSessionProvider: () => current.model?.provider,
			}),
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

	/** Resolves only when the microphone is recording; a stop or cancel that arrives first cancels the start. */
	async start(id: string): Promise<void> {
		if (typeof id !== "string" || id.length > 128 || !id.trim()) {
			throw new Error("captureId must be a non-blank string of at most 128 characters");
		}
		if (this.#disposed) throw new Error("Dictation is unavailable");
		if (this.#capture) throw new Error("A dictation capture is already active");
		const { promise: startDone, resolve: resolveStart } = Promise.withResolvers<void>();
		const capture: Capture = {
			id,
			controller: this.#createController(this.#session),
			committed: "",
			volatile: "",
			lastPreview: "",
			levels: new RpcLevelsThrottle(this.#levelsIntervalMs, level =>
				this.#output({ type: "dictation_levels", captureId: id, level }),
			),
			stopping: false,
			stopStarted: false,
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

	/** Stops the mic and flushes transcription, or returns empty text with no capture. */
	stop(): Promise<{ text: string }> {
		const capture = this.#capture;
		if (!capture) return Promise.resolve({ text: "" });
		if (capture.stopPromise) return capture.stopPromise;
		capture.stopping = true;
		capture.stopStarted = true;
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
			try {
				this.#finish(capture);
			} catch (cause) {
				// Cleanup failed: keep the capture reserved and let a later stop retry it.
				capture.stopPromise = undefined;
				throw cause;
			}
			if (capture.error) throw new Error(capture.error);
			return { text };
		})();
		return capture.stopPromise;
	}

	/**
	 * Ends the capture without transcribing it: the microphone closes, the audio and the text so far are dropped,
	 * and the terminal frame is empty. Cancels a pending start, which then fails; with no capture it does nothing.
	 * Once a stop has started, that stop owns the capture: cancel throws instead of discarding its transcript.
	 */
	cancel(): void {
		const capture = this.#capture;
		if (!capture) return;
		if (capture.stopStarted) throw new Error("A dictation stop has already started");
		capture.stopping = true;
		capture.committed = "";
		capture.volatile = "";
		capture.error = undefined;
		this.#finish(capture);
	}

	/** Cancel pending work and close the microphone immediately when the RPC process is going away. */
	dispose(): void {
		this.#disposed = true;
		const capture = this.#capture;
		if (!capture) return;
		capture.stopping = true;
		this.#finish(capture);
	}

	#finish(capture: Capture): void {
		if (capture.ended) return;
		// Dispose before marking the capture ended: a throwing cleanup leaves the slot
		// reserved so a retry cleans up instead of reporting success with no end frame.
		capture.controller.dispose();
		capture.ended = true;
		capture.levels.cancel();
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
