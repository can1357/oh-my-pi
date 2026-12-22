import { getProxyForUrl } from "@oh-my-pi/pi-ai/utils/proxy";
import { STENCIL_PROVIDER, stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { LiveSocketAudio } from "@oh-my-pi/pi-natives";
import { logger } from "@oh-my-pi/pi-utils";
import type { LiveClientMessage, LiveServerEvent, LiveUsage } from "./protocol";
import { STENCIL_LIVE_LABEL, stencilUpgradeRefusal } from "./public-protocol";
import {
	type LiveCall,
	type LiveTransportOptions,
	stencilSocketHeaders,
	UPGRADE_STATUS_PATTERN,
	webSocketUrl,
} from "./transport";
import { buildVoiceSession, grokVoice, STENCIL_VOICE_MODEL, VoiceCallAdapter } from "./voice-protocol";

/** Stencil Cloud's voice call socket; the model is its `model` query parameter. */
const STENCIL_VOICE_PATH = "/v1/realtime";
const VOICE_CONNECT_TIMEOUT_MS = 30_000;

/** Options of a voice call: a live call's, on this machine's microphone and speaker only. */
export type VoiceTransportOptions = Omit<LiveTransportOptions, "endpoint" | "provider" | "sdpOffer">;

type Lifecycle = "idle" | "connecting" | "connected" | "closed";

/** Stencil Cloud's voice call URL, as `ws(s)`. */
export function stencilVoiceUrl(): string {
	const url = webSocketUrl(stencilCloudUrl(STENCIL_VOICE_PATH));
	url.searchParams.set("model", STENCIL_VOICE_MODEL);
	return url.toString();
}

/**
 * A live call on Stencil Cloud's `/v1/realtime`: one WebSocket carries the events and the audio, as Opus packets,
 * and {@link LiveSocketAudio} owns the host's microphone and speaker with their echo cancellation.
 */
export class VoiceTransport implements LiveCall {
	readonly #options: VoiceTransportOptions;
	readonly #adapter: VoiceCallAdapter;
	readonly #audio: LiveSocketAudio;
	readonly voice: string;
	/** A voice call has no WebRTC peer to answer. */
	readonly sdpAnswer = undefined;
	#socket: Bun.WebSocket | undefined;
	#state: Lifecycle = "idle";
	#connectPromise: Promise<void> | undefined;
	#closePromise: Promise<void> | undefined;
	#failureReported = false;
	#reportedSeconds = 0;
	/** When the first microphone packet was sent, from which the call is billed, and when it ended. */
	#billedFrom: number | undefined;
	#billedUntil: number | undefined;
	readonly #abortListener = (): void => void this.close();

	constructor(options: VoiceTransportOptions) {
		this.#options = options;
		this.voice = grokVoice(options.voice);
		this.#audio = new LiveSocketAudio(
			(error, packet) => (error ? this.#reportFailure(error.message) : this.#sendAudio(packet)),
			(error, levels) => {
				if (!error && this.#state === "connected") options.callbacks.onLevels(levels.input, levels.output);
			},
			(error, message) => this.#reportFailure(error?.message ?? message),
			(error, muted) => {
				if (error) {
					this.#reportFailure(error.message);
				} else {
					this.#handleHardwareMute(muted);
				}
			},
			options.hostAudio,
		);
		this.#adapter = new VoiceCallAdapter({
			send: event => this.#send(JSON.stringify(event)),
			play: packet => this.#audio.play(packet),
			clear: () => this.#audio.clear(),
			queuedMs: () => this.#audio.queuedMs,
			emit: event => this.#emit(event),
		});
		if (!options.signal?.aborted) options.signal?.addEventListener("abort", this.#abortListener, { once: true });
	}

	/** Billable seconds so far, by the server's count or the clock, whichever is more; final once closed. */
	get usage(): { usage: LiveUsage; final: boolean } | undefined {
		if (this.#billedFrom === undefined) return undefined;
		const elapsed = Math.floor(((this.#billedUntil ?? performance.now()) - this.#billedFrom) / 1_000);
		return { usage: { seconds: Math.max(this.#reportedSeconds, elapsed) }, final: this.#billedUntil !== undefined };
	}

	/** Opens the microphone and speaker, then the call, and configures it. */
	connect(): Promise<void> {
		if (this.#connectPromise) return this.#connectPromise;
		if (this.#state === "closed") return Promise.reject(new Error("Live transport is closed"));
		this.#state = "connecting";
		this.#connectPromise = this.#connect().catch(async cause => {
			await this.close();
			throw cause;
		});
		return this.#connectPromise;
	}

	async #connect(): Promise<void> {
		this.#options.signal?.throwIfAborted();
		const headers = await stencilSocketHeaders(this.#options.authStorage, this.#options.sessionId);
		// The microphone first: its permission prompt may stay open for long, and an open call is held at Cloud.
		await this.#audio.open();
		this.#assertConnecting();
		await this.#openSocket(headers);
		this.#assertConnecting();
		this.#state = "connected";
		logger.debug("Live voice call connected", { model: STENCIL_VOICE_MODEL, voice: this.voice });
	}

	#assertConnecting(): void {
		this.#options.signal?.throwIfAborted();
		if (this.#state !== "connecting") throw new Error("Live transport is closed");
	}

	/** Opens the socket and resolves once the server took the session's settings, the audio formats among them. */
	async #openSocket(headers: Record<string, string>): Promise<void> {
		const url = stencilVoiceUrl();
		const options = { headers, proxy: getProxyForUrl(STENCIL_PROVIDER, new URL(url)) } satisfies Bun.WebSocketOptions;
		const socket: Bun.WebSocket = Reflect.construct(WebSocket, [url, options]);
		this.#socket = socket;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const timeout = setTimeout(
			() => reject(new Error(`${STENCIL_LIVE_LABEL} connection timed out`)),
			VOICE_CONNECT_TIMEOUT_MS,
		);
		socket.onmessage = event => {
			if (typeof event.data !== "string" || this.#state === "closed") return;
			this.#adapter.receive(event.data);
		};
		socket.onerror = event => {
			const message = event instanceof ErrorEvent ? event.message : "";
			// Bun's WebSocket reports a refused upgrade by its status alone, never Cloud's body.
			const status = UPGRADE_STATUS_PATTERN.exec(message)?.[1];
			const failure = status
				? stencilUpgradeRefusal(Number(status))
				: `${STENCIL_LIVE_LABEL} connection failed${message ? `: ${message}` : ""}`;
			reject(new Error(failure));
			if (this.#state === "connected") this.#reportFailure(failure);
		};
		socket.onclose = event => {
			const detail = event.reason ? `: ${event.reason}` : "";
			const failure = this.#adapter.lastError ?? `${STENCIL_LIVE_LABEL} closed (${event.code})${detail}`;
			reject(new Error(failure));
			if (this.#state === "connected") this.#reportFailure(failure);
		};
		this.#onSession = type => {
			if (type === "session.started") {
				const { instructions, initialItems } = this.#options;
				this.#send(JSON.stringify(buildVoiceSession(instructions, { voice: this.voice, initialItems })));
			} else {
				resolve();
			}
		};
		try {
			await promise;
		} finally {
			clearTimeout(timeout);
			this.#onSession = undefined;
		}
	}

	/** Hears the session's start and its accepted settings while the call opens. */
	#onSession: ((type: "session.started" | "session.updated") => void) | undefined;

	#emit(event: LiveServerEvent): void {
		if (event.type === "session.started" || event.type === "session.updated") this.#onSession?.(event.type);
		if (event.type === "session.usage.updated") {
			this.#reportedSeconds = Math.max(this.#reportedSeconds, event.usage.seconds);
			return;
		}
		if (this.#state !== "closed") this.#options.callbacks.onEvent(event);
	}

	#send(event: string): void {
		if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(event);
	}

	#handleHardwareMute(muted: boolean): void {
		if (this.#state !== "connecting" && this.#state !== "connected") return;
		try {
			this.#options.callbacks.onMute?.(muted);
		} catch {}
	}

	#sendAudio(packet: Uint8Array): void {
		if (this.#state !== "connected") return;
		this.#billedFrom ??= performance.now();
		this.#send(JSON.stringify({ type: "input_audio_buffer.append", audio: Buffer.from(packet).toString("base64") }));
	}

	/** Reports the call's first failure while it is up; one while connecting rejects {@link connect} instead. */
	#reportFailure(message: string): void {
		if (this.#state === "connecting") {
			this.#socket?.close(1000, "failed");
			return;
		}
		if (this.#state !== "connected" || this.#failureReported) return;
		this.#failureReported = true;
		this.#options.callbacks.onEvent({ type: "error", message });
	}

	/** Sends one of omp's live messages; one the call has no form for rejects. */
	async send(message: LiveClientMessage): Promise<void> {
		if (this.#state !== "connected") throw new Error("Live transport is not connected");
		this.#adapter.send(message);
	}

	/** Sends silence instead of the microphone while `muted`. */
	async setMuted(muted: boolean): Promise<void> {
		this.#audio.setMuted(muted);
	}

	/** Ends the call and releases the microphone and speaker. */
	close(): Promise<void> {
		this.#closePromise ??= this.#close();
		return this.#closePromise;
	}

	async #close(): Promise<void> {
		this.#state = "closed";
		if (this.#billedFrom !== undefined) this.#billedUntil = performance.now();
		this.#options.signal?.removeEventListener("abort", this.#abortListener);
		this.#adapter.dispose();
		this.#socket?.close(1000, "done");
		await this.#audio.close();
	}
}
