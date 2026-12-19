/**
 * Child process for the speech worker host liveness test (`stt-worker-host.test.ts`).
 *
 * Spawned by the daemon with `__omp_worker_stt` (via `declareWorkerHostEntry`), it acts as a speech worker that
 * appends received `warm` / `transcribe` frame types to `STT_LIVENESS_MARKER` and never answers them. Run directly
 * against `OMP_DAEMON_DIR`, it starts an unresolved quiet warm (plus a foreground transcribe with `--foreground`)
 * and leaves its event loop to settle.
 */
import * as fs from "node:fs/promises";
import { declareWorkerHostEntry } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { FrameDecoder } from "../../src/daemon/modules/speech-frames";
import { STT_WORKER_ARG, SttClient } from "../../src/stt/asr-client";

if (process.argv.includes(STT_WORKER_ARG)) {
	const marker = process.env.STT_LIVENESS_MARKER;
	const decoder = new FrameDecoder();
	process.stdin.on("data", (chunk: Buffer | string) => {
		const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : new Uint8Array(chunk);
		decoder.push(bytes, frame => {
			if (marker && (frame.header.type === "warm" || frame.header.type === "transcribe")) {
				void fs.appendFile(marker, `${String(frame.header.type)}-received\n`);
			}
		});
	});
	process.stdin.resume();
	await Promise.withResolvers<void>().promise;
} else {
	// Cache the CLI's build stamp before declaring this fixture as the worker host, so the child and its daemon
	// agree on the build instead of asking the daemon to re-exec into this fixture.
	daemonBuildId();
	declareWorkerHostEntry();
	const client = new SttClient();
	void client.warmModel("gigaam-multilingual-v2", { keepLoaded: true }).catch(() => false);
	if (process.argv.includes("--foreground")) {
		void client.transcribe("gigaam-multilingual-v2", Float32Array.of(1)).catch(() => "");
	}
}
