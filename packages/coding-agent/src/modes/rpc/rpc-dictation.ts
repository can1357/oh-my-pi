import { toError } from "@oh-my-pi/pi-utils";
import type { AgentSession } from "../../session/agent-session";
import { STTController, type SttCallbacks, type SttTarget, type SttWord } from "../../stt";
import { RPC_LEVELS_INTERVAL_MS, RpcLevelsThrottle } from "./rpc-levels-throttle";
import type { RpcDictationFrame, RpcDictationTiming } from "./rpc-types";

/** The controller surface used by RPC; tests can substitute the microphone boundary. */
export type RpcDictationController = Pick<STTController, "state" | "start" | "stop" | "dispose">;
export type RpcDictationControllerFactory = (session: AgentSession) => RpcDictationController;

interface Capture {
	id: string;
	controller: RpcDictationController;
	committed: string;
	volatile: string;
	/** The timed words of `committed` and `volatile`; fewer than their words when some have no time. */
	committedWords: SttWord[];
	volatileWords: readonly SttWord[];
	/** Length of the audio captured so far, in ms. */
	audioMs: number;
	/** Estimated `performance.now()` at the first audio sample; Infinity until audio arrives. */
	audioStart: number;
	lastPreview: string;
	lastPreviewWords: SttWord[] | undefined;
	/** Throttles this capture's `dictation_levels`, so no level crosses into another capture. */
	levels: RpcLevelsThrottle<number>;
	error?: string;
	stopping: boolean;
	ended: boolean;
	startDone: Promise<void>;
	stopPromise?: Promise<{ text: string }>;
}

/** The timed words of `capture`: undefined unless they are exactly the words of `text`. */
function timedWords(capture: Capture, text: string): SttWord[] | undefined {
	if (capture.audioStart === Infinity) return undefined;
	const words = [...capture.committedWords, ...capture.volatileWords];
	if (words.length === 0 || words.map(word => word.text).join(" ") !== text) return undefined;
	return words;
}

/** The timing fields for a frame of `capture` created now with `words`. */
function timing(capture: Capture, words: SttWord[] | undefined): RpcDictationTiming {
	return words ? { words, elapsed: Math.round(performance.now() - capture.audioStart) } : {};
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

	/** Resolves only when the microphone is recording; stopping a pending start cancels it. */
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
			committedWords: [],
			volatileWords: [],
			audioMs: 0,
			audioStart: Infinity,
			lastPreview: "",
			lastPreviewWords: undefined,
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
			const words = timedWords(capture, text);
			// A commit can correct the times of a preview without changing its text.
			if (text === capture.lastPreview && Bun.deepEquals(words, capture.lastPreviewWords)) return;
			capture.lastPreview = text;
			capture.lastPreviewWords = words;
			this.#output({ type: "dictation_transcript", captureId: id, text, ...timing(capture, words) });
		};
		const target: SttTarget = {
			setVolatileText: (text, words = []) => {
				if (capture.ended) return;
				capture.volatile = text;
				capture.volatileWords = words;
				preview();
			},
			clearVolatileText: () => {
				if (capture.ended) return;
				capture.volatile = "";
				capture.volatileWords = [];
				preview();
			},
			commitVolatileText: (text, words = []) => {
				if (capture.ended) return;
				capture.committed += text;
				capture.committedWords.push(...words);
				capture.volatile = "";
				capture.volatileWords = [];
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
			onAudio: ms => {
				capture.audioMs += ms;
				// A chunk arrives some time after its last sample, so the earliest estimate is the closest.
				capture.audioStart = Math.min(capture.audioStart, performance.now() - capture.audioMs);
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

	#finish(capture: Capture): void {
		if (capture.ended) return;
		capture.ended = true;
		capture.levels.cancel();
		capture.controller.dispose();
		if (this.#capture === capture) this.#capture = undefined;
		const text = capture.committed + capture.volatile;
		const frame: RpcDictationFrame = {
			type: "dictation_end",
			captureId: capture.id,
			text,
			...timing(capture, timedWords(capture, text)),
			...(capture.error ? { error: capture.error } : {}),
		};
		this.#output(frame);
	}
}
