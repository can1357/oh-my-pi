/**
 * Joins a worker thread to its process's sampling windows (`dev.perfSampling`): on the main
 * thread's `start` it profiles this thread for the window and posts the result back for the main
 * thread to record. The CLI host installs it in every worker thread it dispatches; until a window
 * opens it costs one unref'd channel.
 */
import { PERF_CHANNEL, type PerfChannelMessage } from "./protocol";

const WORKER_SELECTOR_PREFIX = "__omp_worker_";

/** Listen for sampling windows on this worker thread, labelled by its CLI `selector`. */
export function listenForPerfWindows(selector: string): void {
	const thread = selector.startsWith(WORKER_SELECTOR_PREFIX)
		? selector.slice(WORKER_SELECTOR_PREFIX.length)
		: selector;
	const channel = new BroadcastChannel(PERF_CHANNEL);
	channel.unref();
	const windows = new Map<string, AbortController>();
	channel.addEventListener("message", event => {
		const message = event.data as PerfChannelMessage;
		if (message.t === "stop") {
			windows.get(message.id)?.abort();
			return;
		}
		if (message.t !== "start" || windows.has(message.id)) return;
		const controller = new AbortController();
		windows.set(message.id, controller);
		void (async () => {
			try {
				// Lazy: this module is part of the CLI bootstrap graph, the profiler and logger are not.
				const { captureWindow } = await import("./capture");
				const window = await captureWindow(thread, message.ms, controller.signal);
				if (window) channel.postMessage({ t: "window", window } satisfies PerfChannelMessage);
			} finally {
				windows.delete(message.id);
			}
		})();
	});
}
