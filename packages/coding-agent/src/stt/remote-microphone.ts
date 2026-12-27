/**
 * Dictation records at the Tern viewer that requested it (`mic-stream` in both TSP `hello`s) and
 * recognizes speech here. Each utterance is one `stream` token: `mic-open`, `mic-audio` packets,
 * then `mic-close`, whose reply follows the last packet.
 */
import { nativeTspConnection } from "@oh-my-pi/pi-tui";
import type { TspAudioEndpoints, TspConnection } from "@oh-my-pi/pi-tui/native/connection";
import { type MicrophoneAudio, openMicrophone } from "../utils/microphone";

const RATE = 16_000;
/** The most PCM one packet may carry: 50 ms of 16-bit samples. */
const MAX_PACKET_BYTES = 1_600;
const FEATURE = "mic-stream";
/** How long the viewer may take to open its microphone, a permission prompt included. */
const OPEN_MS = 20_000;
/** How long the last packets and the `mic-close` reply may take after key-up. */
const DRAIN_MS = 5_000;
/** How long a suspend may wait for the viewer to confirm that it sends no more packets. */
const RELEASE_MS = 1_000;

export interface CaptureHandle {
	/**
	 * Remote capture first delivers all audio preceding the close reply. It rejects when the end of
	 * the recording was lost; what arrived before is still good.
	 */
	stop(): void | Promise<void>;
}

export type CaptureFactory = (onAudio: MicrophoneAudio, signal: AbortSignal) => Promise<CaptureHandle>;
type Link = Pick<
	TspConnection,
	"confirmation" | "hasFeature" | "sendJson" | "onEvent" | "onReply" | "onRelease" | "suspended"
> & {
	audioEndpoints(): TspAudioEndpoints | undefined;
};
const RELEASED = "Dictation stopped because omp released the terminal";
const VIEWER_CHANGED = "The active Tern viewer changed. Try dictating again.";

/** Pin the origin before model preflight. Never retry a failed remote recording in another room. */
export function dictationCapture(current: () => Link | undefined = nativeTspConnection): CaptureFactory {
	const link = current();
	if (!link) return openMicrophone;
	const stillConnecting: CaptureFactory = async (_onAudio, signal) => {
		signal.throwIfAborted();
		throw new Error("Tern was still connecting when dictation started. Try dictating again.");
	};
	if (link.confirmation === "assumed") return stillConnecting;
	// A Tern without the feature neither records nor says who typed: dictate on this machine.
	if (!link.hasFeature(FEATURE)) return openMicrophone;
	const state = link.audioEndpoints();
	// Before the first endpoint report we cannot attribute this gesture, even if a viewer appears during preflight.
	if (!state) return stillConnecting;
	if (!state.remote && !state.active) {
		return (onAudio, signal) => {
			signal.throwIfAborted();
			const latest = link.audioEndpoints();
			if (link !== current() || latest?.active || latest?.remote) {
				return Promise.reject(new Error(VIEWER_CHANGED));
			}
			return openMicrophone(onAudio, signal);
		};
	}
	const endpoint = state.active;
	return (onAudio, signal) => {
		signal.throwIfAborted();
		// The user can move to another device while the model loads.
		if (endpoint && link.audioEndpoints()?.active !== endpoint) return Promise.reject(new Error(VIEWER_CHANGED));
		if (!endpoint || link !== current() || !available(link, endpoint)) {
			return Promise.reject(
				new Error(
					"The active Tern viewer cannot stream its microphone. Check the connection and update Tern on both machines.",
				),
			);
		}
		// The model can finish loading while an external editor has the terminal.
		if (link.suspended) return Promise.reject(new Error(RELEASED));
		return openStream(link, endpoint, onAudio, signal);
	};
}

function available(link: Link, endpoint: string): boolean {
	const state = link.audioEndpoints();
	return (
		link.hasFeature(FEATURE) && state?.active === endpoint && state.endpoints.some(e => e.id === endpoint && e.mic)
	);
}

/** One pair of subscriptions per utterance, never a process-wide listener or audio buffer. */
function openStream(
	link: Link,
	endpoint: string,
	onAudio: MicrophoneAudio,
	signal: AbortSignal,
): Promise<CaptureHandle> {
	const stream = crypto.randomUUID();
	const opening = Promise.withResolvers<CaptureHandle>();
	const closed = Promise.withResolvers<void>();
	// A caller that only releases the microphone does not wait for the drain.
	closed.promise.catch(() => {});
	let phase: "opening" | "recording" | "closing" | "closed" = "opening";
	let ready = false;
	let timer: NodeJS.Timeout;
	const close = () => link.sendJson("q", { q: "mic-close", stream });
	function finish(error?: Error, cancel = false): void {
		if (phase === "closed") return;
		const previous = phase;
		phase = "closed";
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
		offEvent();
		offReply();
		if (error && previous === "closing") closed.reject(error);
		else closed.resolve();
		offRelease();
		if (error) {
			if (previous === "opening") opening.reject(error);
			else if (previous === "recording") {
				if (ready) onAudio(error, new Float32Array());
				else queueMicrotask(() => onAudio(error, new Float32Array()));
			}
		}
		if (cancel && previous !== "closing") close();
	}
	function abort(): void {
		finish(
			signal.reason instanceof Error ? signal.reason : new DOMException("Dictation cancelled", "AbortError"),
			true,
		);
	}
	function stop(): Promise<void> {
		if (phase === "recording") {
			phase = "closing";
			timer = setTimeout(() => finish(new Error("The Tern viewer did not finish sending the recording")), DRAIN_MS);
			close();
		}
		return closed.promise;
	}

	/** End the recording; resolves once no packet can follow, or the viewer took too long to say so. */
	function release(): Promise<void> {
		const silent = Promise.withResolvers<void>();
		const off = link.onReply(reply => {
			if (reply.r === "mic-close" && reply.stream === stream) silent.resolve();
		});
		const lost = new Error(RELEASED);
		// After key-up the last packets are already on their way: keep them, within the shorter limit.
		// The drain keeps its own deadline, so a late release cannot extend it.
		if (phase === "closing") timer.unref();
		else finish(lost, true);
		const limit = setTimeout(() => {
			finish(lost);
			silent.resolve();
		}, RELEASE_MS);
		// Nothing waits when the connection closes for good: do not hold the process open.
		limit.unref();
		return silent.promise.finally(() => {
			clearTimeout(limit);
			off();
		});
	}

	const offRelease = link.onRelease(release);
	const offReply = link.onReply(reply => {
		if (reply.r === "mic-close" && reply.stream === stream && phase === "closing") finish();
		if (reply.r !== "mic-open" || reply.stream !== stream || phase !== "opening") return;
		if (reply.error) return finish(new Error(reply.error));
		if (reply.rate !== RATE) return finish(new Error("Unexpected remote microphone sample rate"), true);
		clearTimeout(timer);
		signal.removeEventListener("abort", abort);
		phase = "recording";
		opening.resolve({ stop });
		// One stdin read can contain this reply and the first packet. Let the
		// caller attach its recorder before dispatching such a packet.
		queueMicrotask(() => {
			ready = true;
		});
	});
	const offEvent = link.onEvent(event => {
		if (event.ev === "audio-endpoints" || event.ev === "features") {
			// After key-up only the last packets are missing: they still come from a viewer that is no longer active.
			const usable =
				phase === "closing"
					? link.audioEndpoints()?.endpoints.some(e => e.id === endpoint)
					: available(link, endpoint);
			if (!usable) return finish(new Error("The recording viewer is no longer available"), true);
		}
		if (event.ev === "mic-ended" && event.stream === stream) return finish(new Error(event.error));
		if (event.ev !== "mic-audio" || event.stream !== stream || phase === "opening") return;
		const pcm = Buffer.from(event.pcm, "base64");
		if (!pcm.length || pcm.length % 2 !== 0 || pcm.length > MAX_PACKET_BYTES) {
			return finish(new Error("Invalid remote microphone audio"), true);
		}
		const samples = new Float32Array(pcm.length / 2);
		for (let i = 0; i < samples.length; ++i) samples[i] = pcm.readInt16LE(2 * i) / 32768;
		if (ready) onAudio(null, samples);
		else
			queueMicrotask(() => {
				if (phase !== "closed") onAudio(null, samples);
			});
	});
	signal.addEventListener("abort", abort, { once: true });
	timer = setTimeout(() => finish(new Error("The Tern viewer did not answer mic-open"), true), OPEN_MS);
	link.sendJson("q", { q: "mic-open", stream, endpoint, rate: RATE });
	return opening.promise;
}
