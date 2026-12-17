import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as natives from "@oh-my-pi/pi-natives";
import { errorMessage, getTinyModelsCacheDir, Serial } from "@oh-my-pi/pi-utils";
import type {
	AutomaticSpeechRecognitionOutput,
	AutomaticSpeechRecognitionPipeline,
	ProgressInfo,
} from "../subprocess/transformers-types";
import {
	errorText,
	loadTransformersRuntime,
	MemoizedRuntime,
	replayCachedReady,
	sendLog,
	sendProgress,
	TRANSFORMERS_VERSION,
	isTransformersRuntimeInstalled,
} from "../subprocess/worker-runtime";
import { resolveTinyModelDevicePreference, type TinyModelDevice, tinyModelDeviceLoadOrder } from "../tiny/device";
import { resolveTinyModelDtypeOverride, type TinyModelDtype } from "../tiny/dtype";
import { runFramedStdioWorker } from "../daemon/modules/speech-frames";
import type { SttTransport, SttWorkerInbound, SttWorkerOutbound } from "./asr-protocol";
import { type EndpointerEvent, StreamEndpointer } from "./endpointer";
import { sttModelWarmFilesPresent } from "./model-cache";
import {
	getSttModelSpec,
	type SherpaSttModelSpec,
	type SttModel,
	type SttModelKey,
	sttModelCacheDir,
	type TransformersSttModelSpec,
} from "./models";
import {
	isSherpaRuntimeInstalled,
	loadSherpaRuntime,
	SHERPA_PACKAGE,
	SHERPA_VERSION,
	type SherpaOfflineRecognizer,
	type SherpaOnlineRecognizer,
	type SherpaOnlineStream,
	type SherpaRuntime,
	type SherpaVadConfig,
} from "./sherpa-runtime";
import { resolveWhisperPrompt, WhisperLanguageDetector, type WhisperLanguageIdModel } from "./whisper-language";

const ASR_TASK = "automatic-speech-recognition";
// Whisper long-form decoding: split into 30s windows with 5s overlap so audio of
// any length transcribes without exceeding the 30s receptive field.
const CHUNK_LENGTH_S = 30;
const STRIDE_LENGTH_S = 5;
// The client always resamples to 16 kHz mono float32 before sending; sherpa-onnx
// is told the true input rate (it resamples internally to its feature config).
const ASR_SAMPLE_RATE = 16_000;
const ONLINE_TERMINAL_PADDING = new Float32Array(ASR_SAMPLE_RATE * 0.6);
// Audio past a model's input limit is cut at the quietest 20 ms frame in the
// last 5 s before the limit, so a window ends between words, not inside one.
const CUT_SEARCH_SAMPLES = ASR_SAMPLE_RATE * 5;
const CUT_FRAME_SAMPLES = ASR_SAMPLE_RATE * 0.02;
// Hub origin for raw sherpa-onnx model files (encoder/decoder/joiner/tokens).
const HF_RESOLVE_BASE = "https://huggingface.co";
// Coalesce download progress so streaming a multi-hundred-MB model file doesn't
// flood the IPC channel with one event per chunk.
const PROGRESS_EMIT_BYTES = 4_000_000;
// Silero VAD (MIT, ~2 MB) splits live audio into utterances for the non-streaming models.
const SILERO_VAD_REPO = "istupakov/silero-vad-onnx";
const SILERO_VAD_FILE = "silero_vad.onnx";
// Speech probability gate, 0.5 s of silence ends an utterance, and utterances
// stay within the ~30 s the transducers and Whisper windows are trained on.
const SILERO_VAD_SETTINGS = {
	threshold: 0.5,
	minSilenceDuration: 0.5,
	minSpeechDuration: 0.25,
	windowSize: 512,
	maxSpeechDuration: 20,
} as const;
const VAD_BUFFER_SECONDS = 60;

const sttModelDevicePreference = resolveTinyModelDevicePreference();
const sttModelDtypeOverride = resolveTinyModelDtypeOverride();

/**
 * Subset of the transformers.js ASR call options we set. The index signature
 * mirrors `GenerationFunctionParameters` so this is assignable to the pipeline's
 * `Partial<AutomaticSpeechRecognitionConfig>` param (not re-exported from the
 * package root, so we model only what we pass).
 */
interface AsrCallOptions {
	chunk_length_s: number;
	stride_length_s: number;
	return_timestamps: boolean;
	task?: string;
	language?: string;
	[key: string]: unknown;
}

/** The Whisper ASR pipeline plus the model it exposes, whose config drives language detection. */
type WhisperPipeline = AutomaticSpeechRecognitionPipeline & { model: WhisperLanguageIdModel };

interface TransformersRuntime {
	env: {
		cacheDir?: string;
		allowLocalModels?: boolean;
		allowRemoteModels?: boolean;
		logLevel?: unknown;
	};
	LogLevel: {
		ERROR: unknown;
	};
	pipeline: (
		task: typeof ASR_TASK,
		model: string,
		options: {
			device: TinyModelDevice;
			dtype: TinyModelDtype;
			local_files_only?: boolean;
			progress_callback?: (info: ProgressInfo) => void;
		},
	) => Promise<WhisperPipeline>;
}

/** A warm model plus the engine that loaded it; cached per tier key. */
type LoadedModel =
	| {
			engine: "transformers";
			pipeline: AutomaticSpeechRecognitionPipeline;
			/** Present for multilingual checkpoints; English-only ones take no language. */
			languageDetector: WhisperLanguageDetector | undefined;
	  }
	| {
			engine: "sherpa";
			mode: "offline";
			recognizer: SherpaOfflineRecognizer;
			/** Longest waveform the graph accepts; longer audio decodes in consecutive windows. */
			maxInputSamples: number | undefined;
	  }
	| { engine: "sherpa"; mode: "online"; recognizer: SherpaOnlineRecognizer };

const models = new Map<SttModelKey, Promise<LoadedModel>>();
/** Model keys whose in-flight `models` entry is a cache-only warm rather than a normal download/load. */
const cacheOnlyLoads = new Set<SttModelKey>();

// ── Model residency ─────────────────────────────────────────────────
//
// `models` keeps every model a client asked for. Nothing else frees one, so a worker whose users moved on to another
// model (a changed `modelRoles.dictation`) would hold both for good, and a kept worker would grow with every model
// the user ever tried. A model is freed once it has gone unused for UNUSED_MODEL_MS, when another model is asked for:
// the user's current model stays, a second one in alternating use (two sessions with different dictation models)
// stays too, so they do not evict each other, and what was abandoned goes.

/**
 * How long a loaded model may go unused before the worker frees it for another one. The daemon stops an idle speech
 * worker after the same window, so a model nobody wanted for this long would not have outlived its worker either.
 */
const UNUSED_MODEL_MS = 15 * 60_000;

/** When a loaded model last served, and how many live sessions and requests use it right now. */
interface ModelUse {
	usedAt: number;
	holds: number;
}

const uses = new Map<SttModelKey, ModelUse>();
/** Retirements in flight: their models already left `models`, but their memory is not released yet. */
const retirements = new Set<Promise<void>>();

/** Mark `modelKey` used and keep it loaded until the matching {@link releaseModel}. */
function holdModel(modelKey: SttModelKey): void {
	const use = uses.get(modelKey) ?? { usedAt: 0, holds: 0 };
	use.holds++;
	use.usedAt = performance.now();
	uses.set(modelKey, use);
}

function releaseModel(modelKey: SttModelKey): void {
	const use = uses.get(modelKey);
	if (!use) return;
	use.holds--;
	use.usedAt = performance.now();
	// A load that failed left nothing loaded to keep a record for.
	if (use.holds === 0 && !models.has(modelKey)) uses.delete(modelKey);
}

/**
 * Free the models other than `current` that nothing holds and nothing has used for {@link UNUSED_MODEL_MS}. Called
 * before `current` is loaded, so a replacement has room before it allocates and a worker whose users moved on ends
 * up holding the model they use.
 */
async function retireUnusedModels(current: SttModelKey, transport: SttTransport): Promise<void> {
	const now = performance.now();
	for (const [modelKey, loaded] of models) {
		if (modelKey === current) continue;
		const use = uses.get(modelKey);
		if (use && (use.holds > 0 || now - use.usedAt < UNUSED_MODEL_MS)) continue;
		models.delete(modelKey);
		uses.delete(modelKey);
		// The release must run after `unloadModel` returned: its frame still references the model. Share the
		// promise so a concurrent request arriving after `models.delete` still waits for the memory to leave.
		const retirement = unloadModel(modelKey, loaded, transport)
			.then(() => releaseNativeMemory(transport))
			.finally(() => {
				retirements.delete(retirement);
			});
		retirements.add(retirement);
	}
	if (retirements.size > 0) await Promise.all(retirements);
}

/** Release what a loaded model holds explicitly; a sherpa recognizer has no such call and goes with its last reference. */
async function unloadModel(
	modelKey: SttModelKey,
	loaded: Promise<LoadedModel>,
	transport: SttTransport,
): Promise<void> {
	try {
		const model = await loaded;
		if (model.engine === "transformers") await model.pipeline.dispose();
		sendLog(transport, "debug", "stt: unused model unloaded", { modelKey });
	} catch (error) {
		sendLog(transport, "warn", "stt: unloading an unused model failed", { modelKey, error: errorMessage(error) });
	}
}

/**
 * Make the native memory of a model nothing references any more leave the process: collect the JS objects that own
 * it, whose finalizers free it, then ask the native idle trimmer to hand the freed pages back to the OS once
 * native work goes quiet.
 */
async function releaseNativeMemory(transport: SttTransport): Promise<void> {
	// A turn first: a reference the finishing request still has on its stack would keep the model through this collection.
	await Bun.sleep(0);
	Bun.gc(true);
	// The native finalizers run on the event loop once the collection returned.
	await Bun.sleep(0);
	try {
		// An addon built before releaseUnusedPages simply leaves the pages with the allocator.
		if (typeof natives.releaseUnusedPages === "function") natives.releaseUnusedPages();
	} catch (error) {
		// A previous-release addon substitutes a throwing missingNativeExport stub; reclamation must not fail the request.
		sendLog(transport, "debug", "stt: native heap trim unavailable", { error: errorMessage(error) });
	}
}

/** Load `modelKey` for `use`, keeping it loaded meanwhile; retires the unused others before loading it. */
async function withModel<T>(
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	use: (model: LoadedModel) => Promise<T>,
	options: { cacheOnly?: boolean } = {},
): Promise<T> {
	holdModel(modelKey);
	try {
		await retireUnusedModels(modelKey, transport);
		const model = await loadModel(modelKey, transport, requestId, options);
		return await use(model);
	} finally {
		releaseModel(modelKey);
	}
}

// Serialize all model inference on a single chain: the recognizers are not
// guaranteed reentrant and there is one CPU-bound model per tier. Batch
// transcribes and live-stream segment/partial decodes share this lock.
let modelLock = Promise.resolve();
function runOnModel<T>(work: () => Promise<T>): Promise<T> {
	const run = modelLock.then(work, work);
	modelLock = run.then(
		() => undefined,
		() => undefined,
	);
	return run;
}
const transformersRuntime = new MemoizedRuntime<TransformersRuntime>();
const sherpaRuntime = new MemoizedRuntime<SherpaRuntime>();

function getSttRuntimeDir(): string {
	const key = TRANSFORMERS_VERSION.replace(/[^A-Za-z0-9._-]/g, "_");
	return path.join(path.dirname(getTinyModelsCacheDir()), "stt-runtime", `transformers-${key}`);
}

/** Serializes pipeline loads so a cache-only warm's temporary env flags cannot affect a normal load. */
const pipelineLoads = new Serial();

async function loadPipelineOnDevice(
	transformers: TransformersRuntime,
	spec: TransformersSttModelSpec,
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	device: TinyModelDevice,
	cacheOnly: boolean,
): Promise<WhisperPipeline> {
	return pipelineLoads.run(async () => {
		const env = cacheOnly ? transformers.env : undefined;
		const previousLocal = env?.allowLocalModels;
		const previousRemote = env?.allowRemoteModels;
		if (env) {
			// Transformers.js needs local models enabled to honor local_files_only; disabling remote models keeps
			// even its metadata probes off the network.
			env.allowLocalModels = true;
			env.allowRemoteModels = false;
		}
		try {
			return await transformers.pipeline(ASR_TASK, spec.repo, {
				device,
				dtype: sttModelDtypeOverride ?? spec.dtype,
				local_files_only: cacheOnly,
				...(cacheOnly ? {} : { progress_callback: info => sendProgress(transport, requestId, modelKey, info) }),
			});
		} finally {
			if (env) {
				env.allowLocalModels = previousLocal;
				env.allowRemoteModels = previousRemote;
			}
		}
	});
}

async function loadPipelineWithDeviceFallback(
	transformers: TransformersRuntime,
	spec: TransformersSttModelSpec,
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	cacheOnly: boolean,
): Promise<{ pipeline: WhisperPipeline; device: TinyModelDevice }> {
	const devices = tinyModelDeviceLoadOrder(sttModelDevicePreference);
	if (devices[0] !== sttModelDevicePreference.device) {
		sendLog(transport, "warn", "stt: requested device is unsafe in the worker; using CPU", {
			modelKey,
			repo: spec.repo,
			requestedDevice: sttModelDevicePreference.device,
			device: devices[0],
		});
	}
	for (let i = 0; i < devices.length; i += 1) {
		const device = devices[i]!;
		try {
			return {
				pipeline: await loadPipelineOnDevice(transformers, spec, modelKey, transport, requestId, device, cacheOnly),
				device,
			};
		} catch (error) {
			if (i === devices.length - 1) throw error;
			const fallbackDevice = devices[i + 1]!;
			sendLog(transport, "warn", "stt: accelerated device failed; falling back", {
				modelKey,
				repo: spec.repo,
				device,
				fallbackDevice,
				error: errorMessage(error),
			});
			transport.send({
				type: "device_fallback",
				id: requestId,
				modelKey,
				device,
				fallbackDevice,
				error: errorMessage(error),
			});
		}
	}
	throw new Error("No stt model devices configured");
}

async function loadTransformersModel(
	spec: TransformersSttModelSpec,
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	cacheOnly: boolean,
): Promise<LoadedModel> {
	if (
		cacheOnly &&
		!(await sttModelWarmFilesPresent(spec, {
			dtype: sttModelDtypeOverride,
			device: sttModelDevicePreference.device,
		}))
	) {
		throw new Error(`stt: Whisper model files are not fully cached: ${spec.repo}`);
	}
	const transformers = await loadTransformersRuntime(
		transformersRuntime,
		transport,
		requestId,
		modelKey,
		getSttRuntimeDir,
		{ cacheOnly, device: sttModelDevicePreference.device },
	);
	const startedAt = performance.now();
	const { pipeline, device } = await loadPipelineWithDeviceFallback(
		transformers,
		spec,
		modelKey,
		transport,
		requestId,
		cacheOnly,
	);
	sendLog(transport, "debug", "stt: local model loaded", {
		modelKey,
		repo: spec.repo,
		engine: "transformers",
		device,
		requestedDevice: sttModelDevicePreference.device,
		dtype: sttModelDtypeOverride ?? spec.dtype,
		elapsedMs: Math.round(performance.now() - startedAt),
	});
	const languageDetector = spec.englishOnly ? undefined : new WhisperLanguageDetector(pipeline.model);
	return { engine: "transformers", pipeline, languageDetector };
}

/**
 * Stream a single sherpa-onnx model file from the Hub into the cache, writing to
 * a `.part` sidecar and renaming on completion so an interrupted fetch never
 * reads as cached. Emits coalesced per-file progress for the aggregating client.
 */
async function downloadSherpaFile(
	repo: string,
	revision: string,
	filename: string,
	dest: string,
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
): Promise<void> {
	const url = `${HF_RESOLVE_BASE}/${repo}/resolve/${revision}/${filename}`;
	const response = await fetch(url, { redirect: "follow" });
	if (!response.ok || !response.body) {
		throw new Error(`Failed to download ${filename} (${repo}): HTTP ${response.status}`);
	}
	const total = Number(response.headers.get("content-length") ?? 0);
	transport.send({
		type: "progress",
		id: requestId,
		event: { modelKey, status: "download", name: `${repo}/${filename}`, file: filename },
	});
	const part = `${dest}.part`;
	const handle = await fs.open(part, "w");
	let loaded = 0;
	let lastEmitted = 0;
	const reader = response.body.getReader();
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			await handle.write(value);
			loaded += value.byteLength;
			if (loaded - lastEmitted >= PROGRESS_EMIT_BYTES || (total > 0 && loaded >= total)) {
				lastEmitted = loaded;
				transport.send({
					type: "progress",
					id: requestId,
					event: {
						modelKey,
						status: "progress",
						name: `${repo}/${filename}`,
						file: filename,
						loaded,
						total: total || loaded,
					},
				});
			}
		}
	} finally {
		await handle.close();
	}
	await fs.rename(part, dest);
}

/**
 * Ensure all sherpa-onnx model files for a tier are present in the cache,
 * downloading any that are missing, and return their absolute paths.
 */
async function ensureSherpaModelFiles(
	spec: SherpaSttModelSpec,
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	cacheOnly: boolean,
): Promise<{ encoder: string; decoder: string; joiner: string; tokens: string }> {
	const dir = sttModelCacheDir(spec);
	const revision = spec.revision ?? "main";
	await fs.mkdir(dir, { recursive: true });
	const resolved = {} as { encoder: string; decoder: string; joiner: string; tokens: string };
	for (const role in spec.files) {
		const key = role as keyof typeof spec.files;
		resolved[key] = await ensureHubFile(
			spec.repo,
			revision,
			dir,
			spec.files[key],
			modelKey,
			transport,
			requestId,
			cacheOnly,
		);
	}
	for (const filename of spec.externalData) {
		await ensureHubFile(spec.repo, revision, dir, filename, modelKey, transport, requestId, cacheOnly);
	}
	return resolved;
}

/** Cache path of one Hub file in `dir`, downloading it first when missing or empty; `cacheOnly` refuses instead. */
async function ensureHubFile(
	repo: string,
	revision: string,
	dir: string,
	filename: string,
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	cacheOnly = false,
): Promise<string> {
	const dest = path.join(dir, filename);
	const present = await fs
		.stat(dest)
		.then(stats => stats.size > 0)
		.catch(() => false);
	if (!present) {
		if (cacheOnly) throw new Error(`stt: model file is not cached: ${filename}`);
		await downloadSherpaFile(repo, revision, filename, dest, modelKey, transport, requestId);
	}
	return dest;
}

/**
 * Whether loading `spec` would fetch or install nothing: its engine runtime is installed, all its model files are
 * on disk, and a model that needs one has the Silero VAD that is otherwise fetched with it.
 */
async function modelFilesPresent(spec: SttModel): Promise<boolean> {
	const runtimeInstalled =
		spec.engine === "sherpa"
			? await isSherpaRuntimeInstalled()
			: await isTransformersRuntimeInstalled(getSttRuntimeDir(), sttModelDevicePreference.device);
	if (!runtimeInstalled) return false;
	if (
		!(await sttModelWarmFilesPresent(spec, {
			dtype: sttModelDtypeOverride,
			device: sttModelDevicePreference.device,
		}))
	)
		return false;
	if (!needsEndpointer(spec)) return true;
	const vad = await fs
		.stat(path.join(getTinyModelsCacheDir(), SILERO_VAD_REPO, SILERO_VAD_FILE))
		.catch(() => undefined);
	return vad !== undefined && vad.size > 0;
}

// One VAD fetch per process: the model prefetch and a session start may both ask
// for it, and two concurrent downloads would share one `.part` file.
let vadModel: Promise<string> | undefined;
async function ensureVadModel(
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	cacheOnly = false,
): Promise<string> {
	if (cacheOnly) {
		const file = path.join(getTinyModelsCacheDir(), SILERO_VAD_REPO, SILERO_VAD_FILE);
		const stats = await fs.stat(file).catch(() => undefined);
		if (!stats || stats.size <= 0) throw new Error("stt: Silero VAD is not cached");
		return file;
	}
	if (!vadModel) {
		const dir = path.join(getTinyModelsCacheDir(), SILERO_VAD_REPO);
		const pending = fs
			.mkdir(dir, { recursive: true })
			.then(() => ensureHubFile(SILERO_VAD_REPO, "main", dir, SILERO_VAD_FILE, modelKey, transport, requestId));
		pending.catch(() => {
			if (vadModel === pending) vadModel = undefined;
		});
		vadModel = pending;
	}
	return vadModel;
}

function loadSherpa(
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	cacheOnly = false,
): Promise<SherpaRuntime> {
	return sherpaRuntime.load(() =>
		loadSherpaRuntime(
			phase =>
				transport.send({
					type: "progress",
					id: requestId,
					event: { modelKey, status: phase, name: `${SHERPA_PACKAGE}@${SHERPA_VERSION}` },
				}),
			{ cacheOnly },
		),
	);
}

/** Whether a model decodes whole utterances and so needs the VAD endpointer for live sessions. */
function needsEndpointer(spec: SttModel): boolean {
	return !(spec.engine === "sherpa" && spec.mode === "online");
}

/** A Silero-VAD-driven endpointer for one live session (the detector holds per-stream state). */
async function createEndpointer(
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
): Promise<StreamEndpointer> {
	const [runtime, model] = await Promise.all([
		loadSherpa(modelKey, transport, requestId),
		ensureVadModel(modelKey, transport, requestId),
	]);
	const config: SherpaVadConfig = {
		sileroVad: { model, ...SILERO_VAD_SETTINGS },
		sampleRate: ASR_SAMPLE_RATE,
		numThreads: 1,
		provider: "cpu",
		debug: 0,
	};
	return new StreamEndpointer(new runtime.Vad(config, VAD_BUFFER_SECONDS));
}

async function loadSherpaModel(
	spec: SherpaSttModelSpec,
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	cacheOnly: boolean,
): Promise<LoadedModel> {
	const runtime = await loadSherpa(modelKey, transport, requestId, cacheOnly);
	const files = await ensureSherpaModelFiles(spec, modelKey, transport, requestId, cacheOnly);
	const startedAt = performance.now();
	const numThreads = Math.max(1, Math.min(4, os.availableParallelism()));
	const config = {
		modelConfig: {
			transducer: { encoder: files.encoder, decoder: files.decoder, joiner: files.joiner },
			tokens: files.tokens,
			modelType: spec.modelType,
			numThreads,
			provider: "cpu",
			debug: 0,
		},
		decodingMethod: "greedy_search",
	};
	const model: LoadedModel =
		spec.mode === "online"
			? {
					engine: "sherpa",
					mode: "online",
					recognizer: new runtime.OnlineRecognizer({ ...config, enableEndpoint: true }),
				}
			: {
					engine: "sherpa",
					mode: "offline",
					recognizer: await runtime.OfflineRecognizer.createAsync(config),
					maxInputSamples: spec.maxInputSeconds ? spec.maxInputSeconds * ASR_SAMPLE_RATE : undefined,
				};
	sendLog(transport, "debug", "stt: local model loaded", {
		modelKey,
		repo: spec.repo,
		engine: "sherpa",
		provider: "cpu",
		numThreads,
		elapsedMs: Math.round(performance.now() - startedAt),
	});
	return model;
}

async function loadModel(
	modelKey: SttModelKey,
	transport: SttTransport,
	requestId: string,
	options: { cacheOnly?: boolean } = {},
): Promise<LoadedModel> {
	const spec = getSttModelSpec(modelKey);
	if (!spec) throw new Error(`Unknown stt model: ${modelKey}`);
	const cacheOnly = options.cacheOnly === true;
	for (;;) {
		const inFlight = models.get(modelKey);
		if (inFlight) {
			if (!cacheOnly && cacheOnlyLoads.has(modelKey)) {
				try {
					return await inFlight;
				} catch {
					// A cache-only warm failed (e.g. an uncached file): loop so this and any concurrent foreground
					// caller share one normal download/load attempt.
					continue;
				}
			}
			const cached = replayCachedReady(models, modelKey, transport, requestId, ASR_TASK, spec.repo);
			if (cached) return cached;
		}

		const loading = Promise.all([
			spec.engine === "sherpa"
				? loadSherpaModel(spec, modelKey, transport, requestId, cacheOnly)
				: loadTransformersModel(spec, modelKey, transport, requestId, cacheOnly),
			// Prefetch the live-session VAD with the model so the first recording never waits on it.
			needsEndpointer(spec) && ensureVadModel(modelKey, transport, requestId, cacheOnly),
		]);
		if (cacheOnly) cacheOnlyLoads.add(modelKey);
		const loaded = loading.then(
			([model]) => {
				cacheOnlyLoads.delete(modelKey);
				transport.send({
					type: "progress",
					id: requestId,
					event: { modelKey, status: "ready", task: ASR_TASK, model: spec.repo },
				});
				return model;
			},
			error => {
				cacheOnlyLoads.delete(modelKey);
				if (models.get(modelKey) === loaded) models.delete(modelKey);
				throw error;
			},
		);
		models.set(modelKey, loaded);
		return loaded;
	}
}

/** End of the window starting at `from`: the centre of its quietest frame within the cut search range. */
function quietestCut(audio: Float32Array, from: number, limit: number): number {
	let cut = limit;
	let quietest = Infinity;
	for (
		let start = Math.max(from, limit - CUT_SEARCH_SAMPLES);
		start + CUT_FRAME_SAMPLES <= limit;
		start += CUT_FRAME_SAMPLES
	) {
		let energy = 0;
		for (let i = start; i < start + CUT_FRAME_SAMPLES; i++) energy += audio[i]! * audio[i]!;
		// `<=` keeps the latest of equally quiet frames, so windows stay as long as allowed.
		if (energy <= quietest) {
			quietest = energy;
			cut = start + CUT_FRAME_SAMPLES / 2;
		}
	}
	return cut;
}

/** A decoded utterance and the source language it was decoded as (detected when none was configured). */
interface DecodedSegment {
	text: string;
	language: string | undefined;
}

async function decodeSegment(
	model: LoadedModel,
	audio: Float32Array,
	language: string | undefined,
): Promise<DecodedSegment> {
	if (model.engine === "sherpa") {
		if (model.mode === "online") {
			const stream = model.recognizer.createStream();
			stream.acceptWaveform({ samples: audio, sampleRate: ASR_SAMPLE_RATE });
			stream.acceptWaveform({ samples: ONLINE_TERMINAL_PADDING, sampleRate: ASR_SAMPLE_RATE });
			stream.inputFinished();
			while (model.recognizer.isReady(stream)) model.recognizer.decode(stream);
			return { text: model.recognizer.getResult(stream).text.trim(), language };
		}
		// Graphs with an input limit decode longer audio in consecutive windows, cut at pauses, so no tail is dropped.
		const window = model.maxInputSamples ?? audio.length;
		const texts: string[] = [];
		for (let from = 0; from < audio.length;) {
			const to = audio.length - from <= window ? audio.length : quietestCut(audio, from, from + window);
			const stream = model.recognizer.createStream();
			stream.acceptWaveform({ samples: audio.subarray(from, to), sampleRate: ASR_SAMPLE_RATE });
			const text = ((await model.recognizer.decodeAsync(stream)).text ?? "").trim();
			if (text.length > 0) texts.push(text);
			from = to;
		}
		return { text: texts.join(" "), language };
	}
	// English-only Whisper checkpoints reject `language`/`task`; multilingual ones
	// take the configured source language, or detect it within this same decode.
	const prompt = resolveWhisperPrompt(model.languageDetector, language);
	const options: AsrCallOptions = {
		chunk_length_s: CHUNK_LENGTH_S,
		stride_length_s: STRIDE_LENGTH_S,
		return_timestamps: false,
		...prompt?.options,
	};
	const output = (await model.pipeline(audio, options)) as AutomaticSpeechRecognitionOutput;
	return { text: (output.text ?? "").trim(), language: prompt ? prompt.language() : language };
}

async function transcribeAudio(
	transport: SttTransport,
	requestId: string,
	modelKey: SttModelKey,
	audio: Float32Array,
	language: string | undefined,
): Promise<string> {
	return withModel(modelKey, transport, requestId, async model => {
		const { text } = await runOnModel(() => decodeSegment(model, audio, language));
		return text;
	});
}

/** Load `modelKey` when all its files are already on disk, and report whether it is loaded; never fetches anything. */
async function warmModel(
	transport: SttTransport,
	request: Extract<SttWorkerInbound, { type: "warm" }>,
): Promise<boolean> {
	const { modelKey } = request;
	const spec = getSttModelSpec(modelKey);
	if (!spec) throw new Error(`Unknown stt model: ${modelKey}`);
	if (!models.has(modelKey) && !(await modelFilesPresent(spec))) return false;
	try {
		await withModel(modelKey, transport, request.id, async () => {}, { cacheOnly: true });
		return true;
	} catch (error) {
		sendLog(transport, "debug", "stt: warm skipped; model is not fully cached", {
			modelKey,
			error: errorMessage(error),
		});
		return false;
	}
}

async function handleBatchRequest(
	transport: SttTransport,
	request: Extract<SttWorkerInbound, { type: "transcribe" | "download" | "warm" }>,
): Promise<void> {
	try {
		if (request.type === "download") {
			await withModel(request.modelKey, transport, request.id, async () => {});
			transport.send({ type: "downloaded", id: request.id });
			return;
		}
		if (request.type === "warm") {
			transport.send({ type: "warmed", id: request.id, loaded: await warmModel(transport, request) });
			return;
		}
		const text = await transcribeAudio(transport, request.id, request.modelKey, request.audio, request.language);
		transport.send({ type: "transcription", id: request.id, text });
	} catch (error) {
		transport.send({ type: "error", id: request.id, error: errorText(error) });
	}
}

// ── Live streaming sessions ─────────────────────────────────────────

/** State for one in-flight native-online or endpointer-driven streaming session. */
interface StreamingSession {
	id: string;
	spec: SttModel;
	/** The model's key as the client named it; the session holds the model loaded until it ends. */
	modelKey: SttModelKey;
	held: boolean;
	/** Configured language, or the one detected from the session's first non-empty segment. */
	language: string | undefined;
	model: Promise<LoadedModel>;
	/** VAD endpointer for utterance models; native-online models endpoint themselves. */
	endpointer: Promise<StreamEndpointer> | undefined;
	/** Captured audio not yet consumed by the online stream or the endpointer. */
	audioQueue: Float32Array[];
	onlineStream?: SherpaOnlineStream;
	lastPartial: string;
	/** Finalized segments awaiting decode, in order. */
	segmentQueue: Float32Array[];
	/** Latest in-progress segment audio awaiting a volatile partial decode (coalesced). */
	pendingPartial: Float32Array | null;
	/** Committed segment transcripts, joined for the final result. */
	committed: string[];
	segmentIndex: number;
	pumping: boolean;
	cancelled: boolean;
	ended: boolean;
	/** The endpointer released its trailing utterance after Stop. */
	flushed: boolean;
}

const sessions = new Map<string, StreamingSession>();

/** Forget a finished or cancelled session and let go of its model. */
function endSession(session: StreamingSession): void {
	if (sessions.get(session.id) === session) sessions.delete(session.id);
	if (!session.held) return;
	session.held = false;
	releaseModel(session.modelKey);
}

function startStreamingSession(
	transport: SttTransport,
	request: Extract<SttWorkerInbound, { type: "stream_start" }>,
): void {
	const spec = getSttModelSpec(request.modelKey);
	if (!spec) {
		transport.send({ type: "error", id: request.id, error: `Unknown stt model: ${request.modelKey}` });
		return;
	}
	// Defer loading until the session is registered; filter download callbacks too.
	const sessionTransport: SttTransport = {
		...transport,
		send: message => {
			if (!session.cancelled) transport.send(message);
		},
	};
	holdModel(request.modelKey);
	const model = Promise.resolve().then(async () => {
		await retireUnusedModels(request.modelKey, transport);
		return await loadModel(request.modelKey, sessionTransport, request.id);
	});
	// Windows binds every later `onnxruntime.dll` import to the first one loaded. Whisper's
	// onnxruntime-node binding fails on Sherpa's older copy, while Sherpa runs on Whisper's,
	// so a Whisper session loads its model before the Sherpa VAD.
	const runtimeLoaded = spec.engine === "transformers" ? model : Promise.resolve();
	const session: StreamingSession = {
		id: request.id,
		spec,
		modelKey: request.modelKey,
		held: true,
		language: request.language,
		model,
		endpointer: needsEndpointer(spec)
			? runtimeLoaded.then(() => createEndpointer(request.modelKey, sessionTransport, request.id))
			: undefined,
		audioQueue: [],
		lastPartial: "",
		segmentQueue: [],
		pendingPartial: null,
		committed: [],
		segmentIndex: 0,
		pumping: false,
		cancelled: false,
		ended: false,
		flushed: false,
	};
	sessions.set(request.id, session);
	// Observe load failures even if no audio arrives (or startup is cancelled).
	void pumpSession(session, transport);
}

function ingestStreamEvents(session: StreamingSession, events: EndpointerEvent[]): void {
	for (const event of events) {
		if (event.kind === "segment") session.segmentQueue.push(event.audio);
		else session.pendingPartial = event.audio;
	}
}

function commitOnlineSegment(session: StreamingSession, transport: SttTransport, text: string): void {
	if (text.length > 0) {
		session.committed.push(text);
		transport.send({ type: "segment", id: session.id, index: session.segmentIndex++, text });
	}
	session.lastPartial = "";
}

function decodeOnlineStream(
	session: StreamingSession,
	transport: SttTransport,
	recognizer: SherpaOnlineRecognizer,
	stream: SherpaOnlineStream,
	final: boolean,
): void {
	while (recognizer.isReady(stream)) {
		recognizer.decode(stream);
		const text = recognizer.getResult(stream).text.trim();
		if (!final && text !== session.lastPartial) {
			session.lastPartial = text;
			transport.send({ type: "partial", id: session.id, text });
		}
		if (!final && recognizer.isEndpoint(stream)) {
			commitOnlineSegment(session, transport, text);
			recognizer.reset(stream);
		}
	}
}

async function pumpOnlineSession(
	session: StreamingSession,
	transport: SttTransport,
	recognizer: SherpaOnlineRecognizer,
): Promise<void> {
	await runOnModel(async () => {
		if (session.cancelled) return;
		const stream = (session.onlineStream ??= recognizer.createStream());
		for (const audio of session.audioQueue) {
			stream.acceptWaveform({ samples: audio, sampleRate: ASR_SAMPLE_RATE });
			decodeOnlineStream(session, transport, recognizer, stream, false);
		}
		session.audioQueue.length = 0;
		if (!session.ended) return;
		stream.acceptWaveform({ samples: ONLINE_TERMINAL_PADDING, sampleRate: ASR_SAMPLE_RATE });
		stream.inputFinished();
		decodeOnlineStream(session, transport, recognizer, stream, true);
		commitOnlineSegment(session, transport, recognizer.getResult(stream).text.trim());
		transport.send({ type: "stream_done", id: session.id, text: session.committed.join(" ") });
		endSession(session);
	});
}

/**
 * Drain a session's pending work: finalized segments first (committed in order),
 * then a single coalesced partial preview. Re-entrant-safe via `pumping`; new
 * audio that arrives mid-decode is picked up when the current decode resolves.
 */
async function pumpSession(session: StreamingSession, transport: SttTransport): Promise<void> {
	if (session.pumping) return;
	session.pumping = true;
	try {
		const [model, endpointer] = await Promise.all([session.model, session.endpointer]);
		if (model.engine === "sherpa" && model.mode === "online") {
			// Audio or Stop can arrive while awaiting the model lock; drain again
			// until neither queued audio nor an unfinished Stop remains.
			while (!session.cancelled && sessions.get(session.id) === session) {
				await pumpOnlineSession(session, transport, model.recognizer);
				if (session.audioQueue.length === 0 && !session.ended) break;
			}
			return;
		}
		if (!endpointer) throw new Error(`stt: ${session.spec.key} session started without an endpointer`);
		// Segmentation runs here rather than on message arrival: it needs the
		// loaded VAD, and audio that lands mid-decode is picked up on the next pass.
		while (!session.cancelled) {
			if (session.audioQueue.length > 0) {
				for (const audio of session.audioQueue.splice(0)) ingestStreamEvents(session, endpointer.push(audio));
				continue;
			}
			if (session.ended && !session.flushed) {
				session.flushed = true;
				session.pendingPartial = null;
				ingestStreamEvents(session, endpointer.flush());
				continue;
			}
			if (session.segmentQueue.length > 0) {
				const audio = session.segmentQueue.shift()!;
				// A fresh segment supersedes any queued preview for the prior one.
				session.pendingPartial = null;
				const { text, language } = await runOnModel(() => decodeSegment(model, audio, session.language));
				if (session.cancelled) return;
				if (text.length > 0) {
					// Detect once per session: the first utterance with words pins the language
					// (a breath or noise segment transcribes empty and must not decide it).
					session.language = language;
					session.committed.push(text);
					transport.send({ type: "segment", id: session.id, index: session.segmentIndex++, text });
				}
				continue;
			}
			if (session.pendingPartial) {
				const audio = session.pendingPartial;
				session.pendingPartial = null;
				const startedAt = performance.now();
				// Until a segment pins the language, each preview detects it within its own
				// decode (no extra pass); a fragment never pins it.
				const { text } = await runOnModel(() => decodeSegment(model, audio, session.language));
				if (session.cancelled) return;
				endpointer.notePartialDecode(performance.now() - startedAt);
				if (!endpointer.partialsEnabled) session.pendingPartial = null;
				// Skip a now-stale preview if a segment finalized mid-decode.
				if (text.length > 0 && session.segmentQueue.length === 0) {
					transport.send({ type: "partial", id: session.id, text });
				}
				continue;
			}
			break;
		}
		if (session.flushed && !session.cancelled && session.segmentQueue.length === 0 && !session.pendingPartial) {
			transport.send({ type: "stream_done", id: session.id, text: session.committed.join(" ") });
			endSession(session);
		}
	} catch (error) {
		if (!session.cancelled) transport.send({ type: "error", id: session.id, error: errorText(error) });
		endSession(session);
	} finally {
		session.pumping = false;
	}
}

function handleStreamMessage(
	transport: SttTransport,
	message: Extract<SttWorkerInbound, { type: "stream_start" | "stream_audio" | "stream_stop" | "stream_cancel" }>,
): void {
	if (message.type === "stream_start") {
		startStreamingSession(transport, message);
		return;
	}
	const session = sessions.get(message.id);
	if (!session || session.cancelled) return;
	switch (message.type) {
		case "stream_audio":
			if (session.ended) return;
			session.audioQueue.push(message.audio);
			void pumpSession(session, transport);
			return;
		case "stream_stop":
			if (session.ended) return;
			session.ended = true;
			session.pendingPartial = null;
			void pumpSession(session, transport);
			return;
		case "stream_cancel":
			session.cancelled = true;
			session.audioQueue.length = 0;
			session.segmentQueue.length = 0;
			session.pendingPartial = null;
			endSession(session);
			return;
	}
}

export function startSttWorker(transport: SttTransport): void {
	transport.onMessage(message => {
		switch (message.type) {
			case "ping":
				transport.send({ type: "pong", id: message.id });
				return;
			case "transcribe":
			case "download":
			case "warm":
				void handleBatchRequest(transport, message);
				return;
			default:
				handleStreamMessage(transport, message);
				return;
		}
	});
}

/** Process entry of `__omp_worker_stt`: serve the daemon `speech` module over stdio frames. */
export function runSttWorker(): Promise<void> {
	return runFramedStdioWorker<SttWorkerInbound, SttWorkerOutbound>(startSttWorker);
}
