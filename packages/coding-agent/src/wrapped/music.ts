import { AudioPlayback } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import { KEYGEN_SONG } from "./music/song";
import { TrackerSynth } from "./music/tracker";

/** Playback control for the Wrapped keygen tune. */
export interface MusicHandle {
	readonly muted: boolean;
	setMuted(muted: boolean): void;
	stop(): void;
}

/** Output sample rate of the keygen tune. */
export const KEYGEN_SAMPLE_RATE = 44_100;

/** Audio kept queued ahead of estimated playback. */
const QUEUE_AHEAD_SECONDS = 1.5;
/** Pump timer period. */
const PUMP_INTERVAL_MS = 40;
/** Most audio rendered by one pump, bounding per-tick CPU. */
const MAX_CHUNK_SECONDS = 0.1;
/** Smallest worthwhile render. */
const MIN_CHUNK_SAMPLES = 512;
const FADE_IN_SECONDS = 0.5;
const FADE_OUT_MS = 150;
const FADE_OUT_STEP_MS = 10;

/** Offline render of the intro plus `loops` loop passes, with loop boundaries. */
export interface KeygenRender {
	samples: Float32Array;
	sampleRate: number;
	/** Sample where the first loop pass starts. */
	loopStart: number;
	/** Sample where loop pass `n` starts is `loopStarts[n]`; the last entry is the end. */
	loopStarts: number[];
}

/** Creates the streaming synth for the keygen tune. */
export function createKeygenSynth(sampleRate: number): TrackerSynth {
	return new TrackerSynth(KEYGEN_SONG, sampleRate);
}

/** Renders the intro and `loops` passes of the loop through the same synth the streamer uses. */
export function renderKeygenLoop(sampleRate: number, loops = 1): KeygenRender {
	const synth = createKeygenSynth(sampleRate);
	const loopStarts: number[] = [];
	for (let n = 0; n <= loops; n++) loopStarts.push(synth.rowStart(synth.introRows + n * synth.loopRows));
	const samples = new Float32Array(loopStarts[loops]);
	synth.render(samples);
	return { samples, sampleRate, loopStart: loopStarts[0], loopStarts };
}

const SILENT_HANDLE: MusicHandle = {
	muted: false,
	setMuted() {},
	stop() {},
};

let loggedFailure = false;

function logFailure(message: string, error: unknown): void {
	if (loggedFailure) return;
	loggedFailure = true;
	logger.warn(message, { error: String(error) });
}

class KeygenStream implements MusicHandle {
	#native: AudioPlayback;
	readonly #synth = createKeygenSynth(KEYGEN_SAMPLE_RATE);
	readonly #buffer = new Float32Array(Math.ceil(MAX_CHUNK_SECONDS * KEYGEN_SAMPLE_RATE));
	readonly #fadeInSamples = Math.round(FADE_IN_SECONDS * KEYGEN_SAMPLE_RATE);
	readonly #pumpTimer: Timer;
	#fadeTimer: Timer | undefined;
	#written = 0;
	#startMs = 0;
	#muted = false;
	#stopped = false;

	constructor(native: AudioPlayback) {
		this.#native = native;
		this.#pump();
		this.#pumpTimer = setInterval(() => this.#pump(), PUMP_INTERVAL_MS);
		this.#pumpTimer.unref();
	}

	get muted(): boolean {
		return this.#muted;
	}

	setMuted(muted: boolean): void {
		if (this.#stopped || this.#muted === muted) return;
		this.#muted = muted;
		this.#setGain(muted ? 0 : 1);
	}

	stop(): void {
		if (this.#stopped) return;
		this.#stopped = true;
		clearInterval(this.#pumpTimer);
		if (this.#muted) {
			this.#halt();
			return;
		}
		const steps = FADE_OUT_MS / FADE_OUT_STEP_MS;
		let step = 0;
		this.#fadeTimer = setInterval(() => {
			step++;
			if (step >= steps) {
				clearInterval(this.#fadeTimer);
				this.#halt();
				return;
			}
			const remaining = 1 - step / steps;
			this.#setGain(remaining * remaining);
		}, FADE_OUT_STEP_MS);
		this.#fadeTimer.unref();
	}

	/** Tops the native queue up to {@link QUEUE_AHEAD_SECONDS} past wall-clock playback. */
	#pump(): void {
		if (this.#stopped) return;
		const now = performance.now();
		if (this.#written === 0) this.#startMs = now;
		let queued = this.#written - ((now - this.#startMs) * KEYGEN_SAMPLE_RATE) / 1000;
		if (queued < 0) {
			// The device ran dry (e.g. a stalled event loop): re-anchor the clock.
			this.#startMs = now - (this.#written * 1000) / KEYGEN_SAMPLE_RATE;
			queued = 0;
		}
		const want = Math.min(this.#buffer.length, Math.floor(QUEUE_AHEAD_SECONDS * KEYGEN_SAMPLE_RATE - queued));
		if (want < MIN_CHUNK_SAMPLES) return;
		const chunk = want === this.#buffer.length ? this.#buffer : this.#buffer.subarray(0, want);
		this.#synth.render(chunk);
		if (this.#written < this.#fadeInSamples) {
			const end = Math.min(want, this.#fadeInSamples - this.#written);
			for (let i = 0; i < end; i++) chunk[i] *= (this.#written + i) / this.#fadeInSamples;
		}
		try {
			this.#native.write(chunk);
		} catch (error) {
			logFailure("Keygen music playback failed", error);
			this.#stopped = true;
			clearInterval(this.#pumpTimer);
			this.#halt();
			return;
		}
		this.#written += want;
	}

	#setGain(gain: number): void {
		try {
			this.#native.setGain(gain);
		} catch (error) {
			logFailure("Keygen music gain change failed", error);
		}
	}

	#halt(): void {
		try {
			this.#native.stop();
		} catch {
			// Best-effort teardown.
		}
	}
}

/** Starts looping the keygen tune; never throws, and returns a no-op handle when audio is unavailable. */
export function playKeygenMusic(): MusicHandle {
	let native: AudioPlayback;
	try {
		native = new AudioPlayback(KEYGEN_SAMPLE_RATE);
	} catch (error) {
		logFailure("Keygen music unavailable: audio output could not open", error);
		return SILENT_HANDLE;
	}
	return new KeygenStream(native);
}
