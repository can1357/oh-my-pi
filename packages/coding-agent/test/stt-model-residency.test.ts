/**
 * Model residency of the STT worker (`src/stt/asr-worker.ts`): `warm` loads a model only when its files are on
 * disk and never fetches, a model already loaded answers at once, and a model nobody used for the idle window is
 * freed (its native memory released) once another model becomes the one in use. Driven through the worker's real
 * message handler with a fake native engine; no model files are needed.
 */
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import { MemoizedRuntime } from "../src/subprocess/worker-runtime";
import * as workerRuntime from "../src/subprocess/worker-runtime";
import type { SttTransport, SttWorkerInbound, SttWorkerOutbound } from "../src/stt/asr-protocol";
import { startSttWorker } from "../src/stt/asr-worker";
import type { DetectedSpeech, SpeechDetector } from "../src/stt/endpointer";
import * as modelCache from "../src/stt/model-cache";
import * as registry from "../src/stt/models";
import * as runtime from "../src/stt/sherpa-runtime";
import * as device from "../src/tiny/device";

const presentFile = await fs.stat(import.meta.path);

/** An offline recognizer whose construction is counted per model; decoding answers "ok". */
class FakeOfflineRecognizer {
	readonly createStream = () => ({ acceptWaveform() {} });
	readonly decodeAsync = async () => ({ text: "ok" });
}

/** A Silero VAD that never detects speech: the offline models need one, and the tests never decode audio. */
class FakeVad implements SpeechDetector {
	acceptWaveform() {}
	isEmpty() {
		return true;
	}
	isDetected() {
		return false;
	}
	front(): DetectedSpeech {
		return { start: 0, samples: new Float32Array() };
	}
	pop() {}
	flush() {}
}

function harness() {
	const events: SttWorkerOutbound[] = [];
	const listeners = new Set<() => void>();
	let receive!: (message: SttWorkerInbound) => void;
	const transport: SttTransport = {
		send: event => {
			events.push(event);
			for (const listener of listeners) listener();
		},
		onMessage: handler => {
			receive = handler;
			return () => {};
		},
	};
	startSttWorker(transport);
	const send = (message: SttWorkerInbound) => receive(message);
	const waitFor = (type: SttWorkerOutbound["type"], id: string) => {
		const { promise, resolve, reject } = Promise.withResolvers<SttWorkerOutbound>();
		const check = () => {
			const failed = events.find(item => item.type === "error" && item.id === id);
			if (failed && failed.type === "error") {
				listeners.delete(check);
				reject(new Error(failed.error));
				return;
			}
			const event = events.find(item => item.type === type && "id" in item && item.id === id);
			if (event) {
				listeners.delete(check);
				resolve(event);
			}
		};
		listeners.add(check);
		check();
		return promise;
	};
	return {
		events,
		send,
		waitFor,
		warm: async (id: string, modelKey: registry.SttModelKey) => {
			send({ type: "warm", id, modelKey });
			const event = await waitFor("warmed", id);
			return event.type === "warmed" ? event.loaded : false;
		},
		transcribe: async (id: string, modelKey: registry.SttModelKey) => {
			send({ type: "transcribe", id, modelKey, audio: Float32Array.of(1) });
			const event = await waitFor("transcription", id);
			return event.type === "transcription" ? event.text : "";
		},
		unloaded: () =>
			events
				.filter(
					event =>
						event.type === "log" &&
						event.level === "debug" &&
						event.msg === "stt: unused model unloaded" &&
						event.meta?.modelKey !== undefined,
				)
				.map(event => (event as Extract<SttWorkerOutbound, { type: "log" }>).meta!.modelKey),
	};
}

const FLUID = registry.getSttModelSpec("fluid-speech-pro")!;
const GIGAAM = registry.getSttModelSpec("gigaam-multilingual-v2")!;
const WHISPER = registry.getSttModelSpec("whisper-base")!;
const specs = new Map<registry.SttModelKey, registry.SttModel>();
let nextKey = 0;
function keyFor(spec: registry.SttModel): registry.SttModelKey {
	const key = `residency-test-${++nextKey}` as registry.SttModelKey;
	specs.set(key, spec);
	return key;
}

let clock = 0;
let created: string[] = [];
let pipelineCreations = 0;
let disposedPipelines = 0;

beforeEach(() => {
	clock = performance.now();
	created = [];
	pipelineCreations = 0;
	disposedPipelines = 0;
	spyOn(performance, "now").mockImplementation(() => clock);
	spyOn(MemoizedRuntime.prototype, "load").mockImplementation(build => build());
	spyOn(registry, "getSttModelSpec").mockImplementation(requested => specs.get(requested as registry.SttModelKey));
	spyOn(modelCache, "sttModelFilesCached").mockResolvedValue(true);
	spyOn(fs, "mkdir").mockResolvedValue(undefined);
	spyOn(fs, "stat").mockResolvedValue(presentFile);
	spyOn(device, "tinyModelDeviceLoadOrder").mockReturnValue(["cpu"]);
	spyOn(runtime, "isSherpaRuntimeInstalled").mockResolvedValue(true);
	spyOn(workerRuntime, "isTransformersRuntimeInstalled").mockResolvedValue(true);
	spyOn(runtime, "loadSherpaRuntime").mockImplementation(async () => ({
		OnlineRecognizer: class {
			createStream() {
				return { acceptWaveform() {}, inputFinished() {} };
			}
			isReady() {
				return false;
			}
			decode() {}
			getResult() {
				return { text: "" };
			}
			isEndpoint() {
				return false;
			}
			reset() {}
		},
		OfflineRecognizer: {
			createAsync: async () => {
				created.push(currentKey ?? "unknown");
				return new FakeOfflineRecognizer();
			},
		},
		Vad: FakeVad,
	}));
});

let currentKey: string | undefined;
afterEach(() => {
	mock.restore();
});

describe("STT worker model residency", () => {
	it("warm loads a model whose files are on disk once; a second warm and a transcribe reuse it", async () => {
		const key = keyFor(FLUID);
		currentKey = key;
		const h = harness();

		expect(await h.warm("w1", key)).toBe(true);
		expect(created).toHaveLength(1);
		expect(await h.warm("w2", key)).toBe(true);
		expect(created).toHaveLength(1);
		expect(await h.transcribe("t1", key)).toBe("ok");
		expect(created).toHaveLength(1);
	}, 30_000);

	it("warm of a model whose files are not all on disk answers loaded=false and fetches or loads nothing", async () => {
		const key = keyFor(FLUID);
		const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be reached"));
		spyOn(modelCache, "sttModelFilesCached").mockResolvedValue(false);
		const h = harness();

		expect(await h.warm("w1", key)).toBe(false);
		expect(created).toHaveLength(0);
		expect(fetchSpy).not.toHaveBeenCalled();
	}, 30_000);

	it("warm of a cached model whose engine runtime is missing answers loaded=false without installing or fetching", async () => {
		const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be reached"));
		spyOn(runtime, "isSherpaRuntimeInstalled").mockResolvedValue(false);
		const sherpaLoad = spyOn(runtime, "loadSherpaRuntime");
		const h = harness();
		expect(await h.warm("w1", keyFor(FLUID))).toBe(false);
		expect(created).toHaveLength(0);
		expect(sherpaLoad).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	}, 30_000);

	it("warm of a Whisper model whose transformers runtime is missing answers loaded=false without installing or fetching", async () => {
		const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be reached"));
		spyOn(workerRuntime, "isTransformersRuntimeInstalled").mockResolvedValue(false);
		const transformersLoad = spyOn(workerRuntime, "loadTransformersRuntime");
		const h = harness();
		expect(await h.warm("ww", keyFor(WHISPER))).toBe(false);
		expect(pipelineCreations).toBe(0);
		expect(transformersLoad).not.toHaveBeenCalled();
		expect(fetchSpy).not.toHaveBeenCalled();
	}, 30_000);

	it("warm of a cached model whose Silero VAD is missing answers loaded=false without fetching the VAD", async () => {
		const key = keyFor(FLUID);
		const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be reached"));
		spyOn(fs, "stat").mockRejectedValueOnce(new Error("ENOENT"));
		const h = harness();

		expect(await h.warm("w1", key)).toBe(false);
		expect(created).toHaveLength(0);
		expect(fetchSpy).not.toHaveBeenCalled();
	}, 30_000);

	it("frees a model unused for the idle window when another model is used, keeping the one used within it", async () => {
		const keyA = keyFor(FLUID);
		const keyB = keyFor(GIGAAM);
		const h = harness();
		currentKey = keyA;
		expect(await h.warm("wa", keyA)).toBe(true);
		expect(created).toEqual([keyA]);

		// 5 minutes later another model is asked for: A was used within the 15 minute window, both stay loaded.
		clock += 5 * 60_000;
		currentKey = keyB;
		expect(await h.warm("wb", keyB)).toBe(true);
		currentKey = keyA;
		expect(await h.transcribe("ta", keyA)).toBe("ok");
		expect(created).toEqual([keyA, keyB]);
		expect(h.unloaded()).not.toContain(keyA);

		// 16 minutes after A was last used, B is asked for again: A is freed, and asking for it reloads it.
		clock += 16 * 60_000;
		currentKey = keyB;
		expect(await h.transcribe("tb", keyB)).toBe("ok");
		expect(created).toEqual([keyA, keyB]);
		await Bun.sleep(0);
		expect(h.unloaded()).toContain(keyA);
		expect(h.unloaded()).not.toContain(keyB);

		currentKey = keyA;
		expect(await h.warm("wa2", keyA)).toBe(true);
		expect(created.filter(key => key === keyA)).toHaveLength(2);
	}, 30_000);

	it("does not free a model that an open live stream holds, and frees it after the stream lets go", async () => {
		const keyA = keyFor(FLUID);
		const keyB = keyFor(GIGAAM);
		const h = harness();
		currentKey = keyA;
		expect(await h.warm("wa", keyA)).toBe(true);
		h.send({ type: "stream_start", id: "live", modelKey: keyA });
		// Let the stream's model load settle on the cached recognizer.
		for (let i = 0; i < 3; i++) await Bun.sleep(0);

		clock += 20 * 60_000;
		currentKey = keyB;
		expect(await h.warm("wb", keyB)).toBe(true);
		expect(h.unloaded()).not.toContain(keyA);

		h.send({ type: "stream_cancel", id: "live" });
		clock += 20 * 60_000;
		expect(await h.warm("wb2", keyB)).toBe(true);
		await Bun.sleep(0);
		expect(h.unloaded()).toContain(keyA);
	}, 30_000);

	it("disposes a Whisper pipeline whose model became unused", async () => {
		const keyW = keyFor(WHISPER);
		const keyB = keyFor(FLUID);
		const pipeline = Object.assign(async () => ({ text: "" }), {
			dispose: async () => {
				disposedPipelines++;
			},
			model: { generation_config: null },
		});
		const transformers = {
			env: {},
			LogLevel: { ERROR: 0 },
			pipeline: async () => {
				pipelineCreations++;
				return pipeline;
			},
		};
		spyOn(workerRuntime, "loadTransformersRuntime").mockResolvedValue(transformers);
		const h = harness();
		expect(await h.warm("ww", keyW)).toBe(true);
		expect(pipelineCreations).toBe(1);

		clock += 20 * 60_000;
		expect(await h.warm("wb", keyB)).toBe(true);
		await Bun.sleep(0);
		expect(disposedPipelines).toBe(1);
		expect(h.unloaded()).toContain(keyW);
	}, 30_000);
});
