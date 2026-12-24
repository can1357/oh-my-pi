/**
 * Progress of a fastembed download, which fastembed itself does not report:
 * the bytes on disk in the model's cache directory, partial files included.
 */
import { fastembedDownloadedBytes } from "@oh-my-pi/pi-mnemopi/core/fastembed-model-cache";

/** How often the bytes on disk are read. */
export const DOWNLOAD_POLL_MS = 5_000;

/** Call `onProgress` whenever `model` gained bytes since the last look; returns the stop function. */
export function watchFastembedDownload(model: string, cacheDir: string, onProgress: () => void): () => void {
	let seen = 0;
	const timer = setInterval(async () => {
		const bytes = await fastembedDownloadedBytes(model, cacheDir);
		if (bytes === seen) return;
		seen = bytes;
		onProgress();
	}, DOWNLOAD_POLL_MS);
	return () => clearInterval(timer);
}
