import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getTinyModelsCacheDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { startSttWorker } from "../src/stt/asr-worker";
import type { SttWorkerInbound, SttWorkerOutbound } from "../src/stt/asr-protocol";
import { SILERO_VAD_FILE, SILERO_VAD_REPO, sttModelPresent } from "../src/stt/model-files";
import { resolveSttModelSpec, type SttModelKey } from "../src/stt/models";
import { MemoizedRuntime } from "../src/subprocess/worker-runtime";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const FILES = [
	"config.json",
	"generation_config.json",
	"preprocessor_config.json",
	"tokenizer.json",
	"tokenizer_config.json",
	"onnx/encoder_model_quantized.onnx",
	"onnx/decoder_model_merged_quantized.onnx",
];

let state: SettingsTestState | undefined;
let dir = "";

beforeEach(async () => {
	state = beginSettingsTest();
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stt-download-"));
	setAgentDir(dir);
});

afterEach(async () => {
	vi.restoreAllMocks();
	restoreSettingsTestState(state);
	await removeWithRetries(dir);
});

/** The real worker with a stand-in for transformers.js, which fetches `served()` and loads without the rest. */
function startWorker(served: () => readonly string[]) {
	const pipeline = vi.fn(async (_task: string, repo: string) => {
		for (const file of served()) await Bun.write(path.join(getTinyModelsCacheDir(), repo, file), "{}");
		return { model: {} };
	});
	vi.spyOn(MemoizedRuntime.prototype, "load").mockResolvedValue({ pipeline });
	let receive: (message: SttWorkerInbound) => void = () => {};
	const settled = new Map<string, PromiseWithResolvers<SttWorkerOutbound>>();
	const ready: string[] = [];
	startSttWorker({
		send: message => {
			if (message.type === "progress" && message.event.status === "ready") ready.push(message.id);
			if (message.type === "downloaded" || message.type === "error") settled.get(message.id)?.resolve(message);
		},
		onMessage: handler => {
			receive = handler;
			return () => {};
		},
	});
	const download = (id: string, modelKey: SttModelKey) => {
		const reply = Promise.withResolvers<SttWorkerOutbound>();
		settled.set(id, reply);
		receive({ type: "download", id, modelKey });
		return reply.promise;
	};
	return { download, pipeline, ready };
}

it("fails a speech model download that ends without a file the loader treats as optional", async () => {
	const spec = resolveSttModelSpec("whisper-base");
	const cache = getTinyModelsCacheDir();
	await Bun.write(path.join(cache, SILERO_VAD_REPO, SILERO_VAD_FILE), "x");
	let served = FILES.filter(file => file !== "generation_config.json");
	const worker = startWorker(() => served);
	const { pipeline, ready } = worker;
	const download = (id: string) => worker.download(id, "whisper-base");

	expect(await download("rate-limited")).toMatchObject({ type: "error", error: expect.stringContaining(spec.label) });
	expect(ready).toEqual([]);

	// Asking again in the same worker fetches the file.
	served = FILES;
	expect(await download("again")).toMatchObject({ type: "downloaded" });
	expect(await sttModelPresent(spec, undefined)).toBe(true);

	// A model still in memory does not stand in for a file that has since gone.
	await fs.rm(path.join(cache, spec.repo, "generation_config.json"));
	expect(await download("resident")).toMatchObject({ type: "downloaded" });
	expect(await sttModelPresent(spec, undefined)).toBe(true);
	expect(pipeline).toHaveBeenCalledTimes(3);
});

it("fetches the voice activity detector again for another model once the cache was cleared", async () => {
	const fetched: string[] = [];
	const serve = async (input: string | URL | Request): Promise<Response> => {
		fetched.push(path.basename(input instanceof Request ? input.url : String(input)));
		return new Response("x");
	};
	vi.spyOn(globalThis, "fetch").mockImplementation(Object.assign(serve, { preconnect: () => {} }));
	const { download } = startWorker(() => FILES);
	expect(await download("first", "whisper-base")).toMatchObject({ type: "downloaded" });

	await removeWithRetries(getTinyModelsCacheDir());
	expect(await download("second", "whisper-small")).toMatchObject({ type: "downloaded" });
	expect(await sttModelPresent(resolveSttModelSpec("whisper-small"), undefined)).toBe(true);
	expect(fetched).toEqual([SILERO_VAD_FILE, SILERO_VAD_FILE]);
});
