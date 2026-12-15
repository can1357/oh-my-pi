import { AudioCapture } from "@oh-my-pi/pi-natives";

/** Receives each captured mono chunk, or the capture's failure. */
export type MicrophoneAudio = (error: Error | null, samples: Float32Array) => void;

/**
 * Opens the microphone `deviceId` (a `listAudioDevices()` input id), or the system default, at 16 kHz.
 * The OS can hold the open indefinitely (macOS does behind an unanswered permission prompt); aborting
 * `signal` rejects at once, releases `onAudio`, and closes a microphone the OS opens afterwards.
 */
export async function openMicrophone(
	onAudio: MicrophoneAudio,
	signal: AbortSignal,
	deviceId?: string,
): Promise<AudioCapture> {
	signal.throwIfAborted();
	const opening = AudioCapture.open(16_000, onAudio, deviceId ? { deviceId } : undefined);
	const cancel = () => opening.cancel();
	signal.addEventListener("abort", cancel, { once: true });
	try {
		return await opening.wait();
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}
