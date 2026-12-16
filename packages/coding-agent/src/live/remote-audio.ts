/**
 * Remote live audio: in a Tern pane, a remote viewer can host `/live`'s microphone, speaker and
 * WebRTC peer while omp keeps signaling and the conversation (`live-audio` in both TSP `hello`s).
 * omp asks the viewer for its peer's SDP offer (`live-offer`), signals Codex with it, and hands the
 * answer back (`live-answer`); `live-mute` / `live-close` drive the viewer's peer, which reports
 * levels (`live-levels`) and its end (`live-ended`). Each media connection is an omp-generated
 * `call` token; every reply is matched to its query by verb and `call`.
 */
import { nativeTspConnection } from "@oh-my-pi/pi-tui";
import type { TspAudioEndpoint, TspEvent, TspQuery, TspReply } from "@oh-my-pi/pi-wire";

/** TSP feature both sides list for remote live audio. */
export const LIVE_AUDIO_FEATURE = "live-audio";
/** How long a viewer may take to create its peer and answer `live-offer`. */
export const LIVE_OFFER_TIMEOUT_MS = 15_000;
/** How long the other live-audio queries may stay unanswered. */
export const LIVE_QUERY_TIMEOUT_MS = 5_000;

/** The remote viewers that can host live audio, and the one whose user last typed into the pane. */
export interface RemoteAudioState {
	readonly endpoints: readonly TspAudioEndpoint[];
	readonly active?: string;
}

/** What a remote media connection reports while it runs. */
export interface RemoteAudioHandlers {
	/** The viewer's microphone and speaker RMS levels in [0, 1]. */
	onLevels(input: number, output: number): void;
	/** The viewer's media ended (peer failure, viewer gone, or closed). */
	onEnded(error?: string): void;
}

/** Remote audio endpoints of the pane and the queries that drive one's media. */
export interface RemoteAudioEndpoints {
	/** Current endpoints (reactive); empty outside TSP or when the terminal lacks `live-audio`. */
	state(): RemoteAudioState;
	/**
	 * Bind `call` to `endpoint` and return its peer's SDP offer; `handlers` get the call's events until it
	 * closes. Aborting `signal` rejects at once; an offer that still arrives is closed on the viewer.
	 */
	offer(call: string, endpoint: string, handlers: RemoteAudioHandlers, signal?: AbortSignal): Promise<string>;
	answer(call: string, sdp: string): Promise<void>;
	mute(call: string, muted: boolean): Promise<void>;
	/** Close `call` on its owner; it stops reporting events at once. */
	close(call: string): Promise<void>;
}

/** The TSP connection surface the service uses (a `TspConnection`). */
export interface RemoteAudioLink {
	hasFeature(name: string): boolean;
	audioEndpoints(): RemoteAudioState | undefined;
	sendJson(verb: "q", value: TspQuery): void;
	onEvent(listener: (event: TspEvent) => void): () => void;
	onReply(listener: (reply: TspReply) => void): () => void;
}

type LiveQuery = Extract<TspQuery, { q: "live-offer" | "live-answer" | "live-mute" | "live-close" }>;
type LiveReply = Extract<TspReply, { r: LiveQuery["q"] }>;

interface PendingReply {
	resolve(reply: LiveReply): void;
	reject(error: Error): void;
}

const NO_ENDPOINTS: RemoteAudioState = { endpoints: [] };

/** {@link RemoteAudioEndpoints} over the native host's TSP connection, or a given link (tests). */
export class TspRemoteAudio implements RemoteAudioEndpoints {
	readonly #link: () => RemoteAudioLink | undefined;
	readonly #timeouts: { offer: number; other: number };
	readonly #pending = new Map<string, PendingReply>();
	readonly #calls = new Map<string, RemoteAudioHandlers>();
	#attached: RemoteAudioLink | undefined;
	#detach: (() => void) | undefined;

	/** `link` returns the current connection; the same connection must come back as the same object. */
	constructor(
		link: () => RemoteAudioLink | undefined,
		timeouts = { offer: LIVE_OFFER_TIMEOUT_MS, other: LIVE_QUERY_TIMEOUT_MS },
	) {
		this.#link = link;
		this.#timeouts = timeouts;
	}

	state(): RemoteAudioState {
		const link = this.#link();
		if (!link?.hasFeature(LIVE_AUDIO_FEATURE)) return NO_ENDPOINTS;
		return link.audioEndpoints() ?? NO_ENDPOINTS;
	}

	async offer(call: string, endpoint: string, handlers: RemoteAudioHandlers, signal?: AbortSignal): Promise<string> {
		this.#calls.set(call, handlers);
		try {
			// The viewer may have built its peer after all: close it rather than leak it.
			const closeLate = (reply: LiveReply): void => {
				if (reply.r === "live-offer" && reply.sdp) void this.close(call).catch(() => {});
			};
			const reply = await this.#query({ q: "live-offer", call, endpoint }, this.#timeouts.offer, signal, closeLate);
			if (reply.r !== "live-offer" || !reply.sdp) {
				throw new Error(errorOf(reply) ?? "The remote viewer returned no audio offer");
			}
			return reply.sdp;
		} catch (error) {
			this.#calls.delete(call);
			throw error;
		}
	}

	async answer(call: string, sdp: string): Promise<void> {
		this.#check(await this.#query({ q: "live-answer", call, sdp }, this.#timeouts.other));
	}

	async mute(call: string, muted: boolean): Promise<void> {
		this.#check(await this.#query({ q: "live-mute", call, muted }, this.#timeouts.other));
	}

	async close(call: string): Promise<void> {
		this.#calls.delete(call);
		await this.#query({ q: "live-close", call }, this.#timeouts.other);
	}

	#check(reply: LiveReply): void {
		const error = errorOf(reply);
		if (error) throw new Error(error);
	}

	/**
	 * Send `query` and wait for its reply. Aborting `signal` rejects at once; the entry stays until the
	 * reply (handed to `late`) or the timeout, so a late reply is still recognized.
	 */
	#query(
		query: LiveQuery,
		timeoutMs: number,
		signal?: AbortSignal,
		late?: (reply: LiveReply) => void,
	): Promise<LiveReply> {
		if (signal?.aborted) return Promise.reject(abortError(signal));
		const link = this.#link();
		if (!link?.hasFeature(LIVE_AUDIO_FEATURE)) {
			return Promise.reject(new Error("The terminal cannot route live audio"));
		}
		this.#attach(link);
		const key = replyKey(query.q, query.call);
		if (this.#pending.has(key)) return Promise.reject(new Error(`A ${query.q} for this call is already pending`));
		const { promise, resolve, reject } = Promise.withResolvers<LiveReply>();
		const onAbort = (): void => {
			const entry = this.#pending.get(key);
			if (!entry) return;
			// Stop waiting now; a reply that still comes goes to `late`.
			entry.resolve = reply => {
				clearTimeout(timer);
				late?.(reply);
			};
			entry.reject = () => clearTimeout(timer);
			reject(abortError(signal));
		};
		const timer = setTimeout(() => {
			const entry = this.#pending.get(key);
			this.#pending.delete(key);
			entry?.reject(
				new Error(`The remote viewer did not answer ${query.q} within ${Math.round(timeoutMs / 1000)} s`),
			);
		}, timeoutMs);
		signal?.addEventListener("abort", onAbort, { once: true });
		this.#pending.set(key, {
			resolve: reply => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				resolve(reply);
			},
			reject: error => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				reject(error);
			},
		});
		link.sendJson("q", query);
		return promise;
	}

	/** Follow the link the queries go to; a replaced link's pending replies never come. */
	#attach(link: RemoteAudioLink): void {
		if (this.#attached === link) return;
		this.#detach?.();
		const lost = [...this.#pending.values()];
		this.#pending.clear();
		for (const pending of lost) pending.reject(new Error("The terminal connection changed"));
		this.#attached = link;
		const offEvent = link.onEvent(event => this.#handleEvent(event));
		const offReply = link.onReply(reply => this.#handleReply(reply));
		this.#detach = () => {
			offEvent();
			offReply();
		};
	}

	#handleReply(reply: TspReply): void {
		if (!isLiveReply(reply)) return;
		const key = replyKey(reply.r, reply.call);
		const pending = this.#pending.get(key);
		if (!pending) return;
		this.#pending.delete(key);
		pending.resolve(reply);
	}

	#handleEvent(event: TspEvent): void {
		if (event.ev === "live-levels") {
			this.#calls.get(event.call)?.onLevels(event.input, event.output);
		} else if (event.ev === "live-ended") {
			const handlers = this.#calls.get(event.call);
			if (!handlers) return;
			this.#calls.delete(event.call);
			handlers.onEnded(event.error);
		}
	}
}

function abortError(signal: AbortSignal | undefined): Error {
	return signal?.reason instanceof Error ? signal.reason : new DOMException("Live audio query aborted", "AbortError");
}

function replyKey(verb: string, call: string): string {
	return `${verb}\u0000${call}`;
}

function isLiveReply(reply: TspReply): reply is LiveReply {
	return reply.r === "live-offer" || reply.r === "live-answer" || reply.r === "live-mute" || reply.r === "live-close";
}

function errorOf(reply: LiveReply): string | undefined {
	return "error" in reply ? reply.error : undefined;
}

/** The pane's remote audio endpoints over the native host's TSP connection. */
export const remoteAudioEndpoints: RemoteAudioEndpoints = new TspRemoteAudio(nativeTspConnection);
