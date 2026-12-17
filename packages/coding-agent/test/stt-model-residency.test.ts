/**
 * Model residency of the STT worker (`src/stt/asr-worker.ts`): `warm` loads a model only when its files are on
 * disk and never fetches, a model already loaded answers at once, and a model nobody used for the idle window is
 * freed (its native memory released) once another model becomes the one in use. Driven through the worker's real
 * message handler with a fake native engine; no model files are needed.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, mock, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as natives from "@oh-my-pi/pi-natives";
import { missingNativeExport, type NativeAddonStatus } from "../../natives/native/loader-state.js";
import { MemoizedRuntime } from "../src/subprocess/worker-runtime";
import * as workerRuntime from "../src/subprocess/worker-runtime";
import type { SttTransport, SttWorkerInbound, SttWorkerOutbound } from "../src/stt/asr-protocol";
import { startSttWorker } from "../src/stt/asr-worker";
import { yieldMacrotask } from "../src/utils/sliced-work";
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
let statSpy: Mock<typeof fs.stat>;

beforeEach(() => {
	clock = performance.now();
	created = [];
	pipelineCreations = 0;
	disposedPipelines = 0;
	spyOn(performance, "now").mockImplementation(() => clock);
	spyOn(MemoizedRuntime.prototype, "load").mockImplementation(build => build());
	spyOn(registry, "getSttModelSpec").mockImplementation(requested => specs.get(requested as registry.SttModelKey));
	spyOn(modelCache, "sttModelWarmFilesPresent").mockResolvedValue(true);
	spyOn(fs, "mkdir").mockResolvedValue(undefined);
	statSpy = spyOn(fs, "stat").mockResolvedValue(presentFile);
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
		spyOn(modelCache, "sttModelWarmFilesPresent").mockResolvedValue(false);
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

	it("warm of a partial sherpa cache skips without fetching when the loader finds a file missing", async () => {
		const key = keyFor(FLUID);
		const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be reached"));
		statSpy.mockImplementation((async (file: string | URL | Buffer) => {
			if (String(file).endsWith("encoder-model.int8.onnx")) {
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			}
			return presentFile;
		}) as unknown as typeof fs.stat);
		const h = harness();

		expect(await h.warm("w1", key)).toBe(false);
		expect(created).toHaveLength(0);
		expect(fetchSpy).not.toHaveBeenCalled();
	}, 30_000);

	it("warm enforces cache-only loading at the transformer loader and restores its env", async () => {
		const key = keyFor(WHISPER);
		const fetchSpy = spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not be reached"));
		const seen: {
			localFilesOnly: boolean | undefined;
			allowLocalModels: boolean | undefined;
			allowRemoteModels: boolean | undefined;
		}[] = [];
		const env: { allowLocalModels?: boolean; allowRemoteModels?: boolean } = {
			allowLocalModels: false,
			allowRemoteModels: true,
		};
		const transformers = {
			env,
			LogLevel: { ERROR: 0 },
			pipeline: async (
				_task: string,
				_repo: string,
				options: { local_files_only?: boolean; progress_callback?: unknown },
			) => {
				seen.push({
					localFilesOnly: options.local_files_only,
					allowLocalModels: env.allowLocalModels,
					allowRemoteModels: env.allowRemoteModels,
				});
				expect(options.progress_callback).toBeUndefined();
				throw new Error("local file missing");
			},
		};
		const transformersLoad = spyOn(workerRuntime, "loadTransformersRuntime").mockResolvedValue(transformers);
		const h = harness();

		expect(await h.warm("ww", key)).toBe(false);
		expect(seen).toEqual([{ localFilesOnly: true, allowLocalModels: true, allowRemoteModels: false }]);
		expect(env).toEqual({ allowLocalModels: false, allowRemoteModels: true });
		expect(transformersLoad).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.anything(),
			key,
			expect.any(Function),
			expect.objectContaining({ cacheOnly: true }),
		);
		expect(fetchSpy).not.toHaveBeenCalled();
	}, 30_000);

	it("retires an expired model before loading its replacement", async () => {
		const keyW = keyFor(WHISPER);
		const keyB = keyFor(WHISPER);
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
				if (pipelineCreations === 1 && disposedPipelines === 0) {
					throw new Error("device memory is still occupied by the expired model");
				}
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
		expect(disposedPipelines).toBe(1);
		expect(pipelineCreations).toBe(2);
		expect(h.unloaded()).toContain(keyW);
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

	it("waits for an in-flight retirement before a concurrent request allocates its replacement", async () => {
		const disposeGate = Promise.withResolvers<void>();
		let disposeStarted = false;
		let disposePending = false;
		const pipeline = Object.assign(async () => ({ text: "" }), {
			dispose: async () => {
				disposeStarted = true;
				disposePending = true;
				await disposeGate.promise;
				disposePending = false;
				disposedPipelines++;
			},
			model: { generation_config: null },
		});
		const transformers = {
			env: {},
			LogLevel: { ERROR: 0 },
			pipeline: async () => {
				if (disposePending) throw new Error("replacement allocated while the expired model was still disposing");
				pipelineCreations++;
				return pipeline;
			},
		};
		spyOn(workerRuntime, "loadTransformersRuntime").mockResolvedValue(transformers);
		const keyW = keyFor(WHISPER);
		const keyB = keyFor(WHISPER);
		const h = harness();
		expect(await h.warm("ww", keyW)).toBe(true);
		expect(pipelineCreations).toBe(1);

		clock += 20 * 60_000;
		const first = h.warm("wb", keyB);
		for (let i = 0; i < 6 && !disposeStarted; i++) await yieldMacrotask();
		expect(disposeStarted).toBe(true);

		// Model A already left `models`; a second request must still wait for its disposal before loading B.
		const second = h.warm("wb2", keyB);
		for (let i = 0; i < 6; i++) await yieldMacrotask();
		expect(pipelineCreations).toBe(1);
		expect(disposedPipelines).toBe(0);

		disposeGate.resolve();
		expect(await first).toBe(true);
		expect(await second).toBe(true);
		expect(disposedPipelines).toBe(1);
		expect(pipelineCreations).toBe(2);
	}, 30_000);

	it("retries a foreground transcribe with a normal load when a concurrent cache-only warm fails", async () => {
		const warmGate = Promise.withResolvers<void>();
		let attempts = 0;
		spyOn(runtime, "loadSherpaRuntime").mockResolvedValue({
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
					attempts++;
					if (attempts === 1) {
						await warmGate.promise;
						throw new Error("local file missing");
					}
					return new FakeOfflineRecognizer();
				},
			},
			Vad: FakeVad,
		});
		const key = keyFor(FLUID);
		const h = harness();
		const warming = h.warm("ww", key);
		for (let i = 0; i < 6 && attempts === 0; i++) await yieldMacrotask();
		expect(attempts).toBe(1);

		// A foreground request shares the in-flight cache-only attempt, then retries normally when it fails.
		const transcribing = h.transcribe("tt", key);
		for (let i = 0; i < 6; i++) await yieldMacrotask();
		expect(attempts).toBe(1);

		warmGate.resolve();
		expect(await warming).toBe(false);
		expect(await transcribing).toBe("ok");
		expect(attempts).toBe(2);

		// Keep the worker's cached model fresh for the following residency cases, as the other loads here do.
		clock += 20 * 60_000;
		expect(await h.warm("ww2", key)).toBe(true);
	}, 30_000);

	it("hands freed model pages to the native idle trimmer once the model is unloaded", async () => {
		const releasePages = spyOn(natives, "releaseUnusedPages").mockImplementation(() => {});
		const keyA = keyFor(FLUID);
		const keyB = keyFor(GIGAAM);
		const h = harness();
		currentKey = keyA;
		expect(await h.warm("wa", keyA)).toBe(true);
		expect(releasePages).not.toHaveBeenCalled();

		clock += 20 * 60_000;
		currentKey = keyB;
		expect(await h.warm("wb", keyB)).toBe(true);
		expect(h.unloaded()).toContain(keyA);
		expect(releasePages).toHaveBeenCalledTimes(1);
	}, 30_000);

	it("still transcribes the replacement when a stale addon's releaseUnusedPages stub throws", async () => {
		const stale: NativeAddonStatus = {
			path: "/w/packages/natives/native/pi_natives.linux-x64.node",
			version: "19.6.0",
			packageVersion: "19.7.0",
			stale: true,
		};
		const stub = missingNativeExport("releaseUnusedPages", stale);
		if (!stub) throw new Error("expected a throwing stub for a stale addon");
		const releasePages = spyOn(natives, "releaseUnusedPages").mockImplementation(stub);
		const keyA = keyFor(FLUID);
		const keyB = keyFor(GIGAAM);
		const h = harness();
		currentKey = keyA;
		expect(await h.warm("wa", keyA)).toBe(true);

		clock += 20 * 60_000;
		currentKey = keyB;
		expect(await h.transcribe("tb", keyB)).toBe("ok");
		expect(h.unloaded()).toContain(keyA);
		expect(releasePages).toHaveBeenCalledTimes(1);
		expect(h.events).toContainEqual(
			expect.objectContaining({
				type: "log",
				level: "debug",
				msg: "stt: native heap trim unavailable",
			}),
		);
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
