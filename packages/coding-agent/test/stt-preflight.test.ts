import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgProvidersTinyModelDtype, cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import * as asrClient from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import { resetMissingLocalModelsForTests } from "@oh-my-pi/pi-coding-agent/downloads/missing-model";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";
import { missingSttModel } from "@oh-my-pi/pi-coding-agent/stt/model-files";
import { resolveSttModelSpec } from "@oh-my-pi/pi-coding-agent/stt/models";
import { STTController, type STTControllerDependencies } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { getTinyModelsCacheDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const WHISPER_BASE_REPO = "onnx-community/whisper-base";
const NEMOTRON_REPO = "csukuangfj2/sherpa-onnx-nemotron-speech-streaming-en-0.6b-160ms-int8-2026-04-25";
const ONLINE = "nemotron-streaming-en-0.6b";
const DICTATION_MODELS = (["whisper-base", "whisper-large-v3-turbo", ONLINE] as const).map(id =>
	getBundledModel("local", id),
);
const CLOUD = getBundledModel("openai", "whisper-1");
const registry: STTControllerDependencies["registry"] = {
	getError: () => undefined,
	getAvailable: () => DICTATION_MODELS,
	getAll: () => DICTATION_MODELS,
	resolver: () => () => "test-key",
};

const WHISPER_BASE_FILES = [
	"config.json",
	"generation_config.json",
	"preprocessor_config.json",
	"tokenizer.json",
	"tokenizer_config.json",
	"onnx/encoder_model_quantized.onnx",
	"onnx/decoder_model_merged_quantized.onnx",
];

const touch = (file: string) => Bun.write(file, "{}");

describe("isSttModelCached completeness", () => {
	let state: SettingsTestState | undefined;
	let tmp = "";
	let cacheDir = "";

	beforeEach(async () => {
		state = beginSettingsTest();
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stt-cache-"));
		setAgentDir(tmp);
		cacheDir = getTinyModelsCacheDir();
	});

	afterEach(async () => {
		restoreSettingsTestState(state);
		await removeWithRetries(tmp);
	});

	it.each([
		{
			model: "whisper-base",
			repo: WHISPER_BASE_REPO,
			files: [...WHISPER_BASE_FILES, "../../istupakov/silero-vad-onnx/silero_vad.onnx"],
		},
		{
			model: ONLINE,
			repo: NEMOTRON_REPO,
			files: ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"],
		},
	])("requires complete weights for $model", async ({ model, repo, files }) => {
		const dir = path.join(cacheDir, repo);
		for (const file of files) await touch(path.join(dir, file));
		expect(await downloader.isSttModelCached(model)).toBe(true);
		for (const file of files) {
			const cached = path.join(dir, file);
			await fs.rename(cached, `${cached}.part`);
			expect(await downloader.isSttModelCached(model)).toBe(false);
			await fs.rename(`${cached}.part`, cached);
		}
	});

	// The Node runtime refuses `wasm`, so the worker falls back to the CPU and its precision there too.
	it.each(["cpu", "wasm"])("needs the precision `auto` loads on %s, not any cached one", async device => {
		process.env.PI_TINY_DEVICE = device;
		process.env.PI_TINY_DTYPE = "auto";
		const dir = path.join(cacheDir, WHISPER_BASE_REPO);
		for (const file of [...WHISPER_BASE_FILES, "../../istupakov/silero-vad-onnx/silero_vad.onnx"]) {
			await touch(path.join(dir, file));
		}
		expect(await downloader.isSttModelCached("whisper-base")).toBe(false);
		await touch(path.join(dir, "onnx/encoder_model.onnx"));
		await touch(path.join(dir, "onnx/decoder_model_merged.onnx"));
		expect(await downloader.isSttModelCached("whisper-base")).toBe(true);
	});

	it("follows the precision a model's config names for `auto`", async () => {
		process.env.PI_TINY_DTYPE = "auto";
		const dir = path.join(cacheDir, WHISPER_BASE_REPO);
		for (const file of [...WHISPER_BASE_FILES, "../../istupakov/silero-vad-onnx/silero_vad.onnx"]) {
			await touch(path.join(dir, file));
		}
		const dtype = { encoder_model: "fp16", decoder_model_merged: "q8" };
		await Bun.write(path.join(dir, "config.json"), JSON.stringify({ "transformers.js_config": { dtype } }));
		expect(await downloader.isSttModelCached("whisper-base")).toBe(false);
		await touch(path.join(dir, "onnx/encoder_model_fp16.onnx"));
		expect(await downloader.isSttModelCached("whisper-base")).toBe(true);
	});
});

describe("missingSttModel", () => {
	let state: SettingsTestState | undefined;
	let tmp = "";

	beforeEach(async () => {
		state = beginSettingsTest();
		tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stt-missing-"));
		setAgentDir(tmp);
	});

	afterEach(async () => {
		restoreSettingsTestState(state);
		await removeWithRetries(tmp);
	});

	it("names the voice activity detector when it is the only missing file", async () => {
		const repo = path.join(getTinyModelsCacheDir(), WHISPER_BASE_REPO);
		const spec = resolveSttModelSpec("whisper-base");
		const absent = await missingSttModel(spec, undefined);
		expect(absent.label).toBe(spec.label);
		for (const file of WHISPER_BASE_FILES) await touch(path.join(repo, file));
		expect(await downloader.isSttModelCached("whisper-base")).toBe(false);
		const missing = await missingSttModel(spec, undefined);
		expect(missing.label).toContain("oice activity detector");
		expect(missing.label).not.toContain(spec.label);
		expect(missing.id).not.toBe(absent.id);
		expect(missing.command).toBe("omp setup speech");
	});
});

describe("STTController preflight", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;

	function setup(reg = registry) {
		const stop = vi.fn();
		let onAudio: ((error: Error | null, samples: Float32Array) => void) | undefined;
		const capture = vi.fn(async (callback: NonNullable<typeof onAudio>) => {
			onAudio = callback;
			return { stop };
		});
		controller = new STTController(capture, { settings, registry: reg });
		const editor = {
			insertText: vi.fn(),
			setVolatileText: vi.fn(),
			clearVolatileText: vi.fn(),
			commitVolatileText: vi.fn(),
			getText: vi.fn().mockReturnValue(""),
			setText: vi.fn(),
			submit: vi.fn(),
			deleteBeforeCursor: vi.fn(),
		};
		const notifications = { showWarning: vi.fn(), showStatus: vi.fn(), clearStatus: vi.fn(), onStateChange: vi.fn() };
		const target = controller;
		return {
			target,
			capture,
			stop,
			editor,
			notifications,
			start: () => target.start(editor, notifications),
			toggle: () => target.toggle(editor, notifications),
			audioError: (error: Error) => onAudio?.(error, new Float32Array()),
		};
	}

	function warmup() {
		const called = Promise.withResolvers<void>();
		const ready = Promise.withResolvers<void>();
		const load = vi.spyOn(downloader, "loadSttModel").mockImplementation(() => {
			called.resolve();
			return ready.promise;
		});
		return { called: called.promise, ready: ready.resolve, load };
	}

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		settings.setModelRole("dictation", "local/whisper-base");
		vi.spyOn(asrClient.sttClient, "startStream").mockReturnValue({
			pushAudio: vi.fn(),
			stop: vi.fn().mockResolvedValue(""),
			cancel: vi.fn(),
		});
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		restoreSettingsTestState(state);
		vi.restoreAllMocks();
	});

	it("starts cached offline recording even while its background warmup is unresolved", async () => {
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		const { load } = warmup();
		const { target, toggle, notifications } = setup();
		await toggle();
		expect(target.state).toBe("recording");
		expect(asrClient.sttClient.startStream).toHaveBeenCalledWith("whisper-base", expect.anything());
		expect(load).toHaveBeenCalledTimes(1);
		expect(notifications.showStatus).not.toHaveBeenCalled();
	});

	it.each([
		{ model: ONLINE, dispose: false },
		{ model: ONLINE, dispose: true },
	])("waits before recording $model (disposed=$dispose)", async ({ model, dispose }) => {
		settings.setModelRole("dictation", `local/${model}`);
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		const { called, ready } = warmup();
		const { target, toggle, capture } = setup();
		const toggling = toggle();
		await called;
		expect(target.state).toBe("idle");
		expect(capture).not.toHaveBeenCalled();
		expect(asrClient.sttClient.startStream).not.toHaveBeenCalled();
		if (dispose) target.dispose();
		ready();
		await toggling;
		expect(target.state).toBe(dispose ? "idle" : "recording");
		expect(capture).toHaveBeenCalledTimes(dispose ? 0 : 1);
		if (dispose) expect(asrClient.sttClient.startStream).not.toHaveBeenCalled();
		else expect(asrClient.sttClient.startStream).toHaveBeenCalledWith(model, expect.anything());
	});

	it("cancels a pending load without a warning, then preflights again", async () => {
		settings.setModelRole("dictation", `local/${ONLINE}`);
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		const called = Promise.withResolvers<void>();
		const load = vi.spyOn(downloader, "loadSttModel").mockImplementation((_key, options) => {
			called.resolve();
			const { promise, reject } = Promise.withResolvers<void>();
			options?.signal?.addEventListener("abort", () => reject(new Error("Failed to load speech model")));
			return promise;
		});
		const { target, start, capture, notifications } = setup();
		const starting = start();
		await called.promise;
		await target.stop();
		await starting;
		expect(target.state).toBe("idle");
		expect(capture).not.toHaveBeenCalled();
		expect(asrClient.sttClient.startStream).not.toHaveBeenCalled();
		expect(notifications.showWarning).not.toHaveBeenCalled();
		load.mockResolvedValue();
		await start();
		expect(load).toHaveBeenCalledTimes(2);
		expect(target.state).toBe("recording");
	});

	it("does not record or download when the model is missing, and names the command once", async () => {
		resetMissingLocalModelsForTests();
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(false);
		const download = vi.spyOn(downloader, "downloadSttModel").mockResolvedValue();
		const load = vi.spyOn(downloader, "loadSttModel").mockResolvedValue();
		const { target, toggle, capture, notifications } = setup();
		await toggle();
		await toggle();
		expect(target.state).toBe("idle");
		expect(capture).not.toHaveBeenCalled();
		expect(download).not.toHaveBeenCalled();
		expect(load).not.toHaveBeenCalled();
		const warnings = notifications.showWarning.mock.calls.map(([message]) => String(message));
		expect(warnings).toHaveLength(2);
		expect(warnings.filter(message => message.includes("omp setup speech"))).toHaveLength(1);
	});

	it("re-runs preflight only when the role model changes", async () => {
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		const { load } = warmup();
		const { target, toggle } = setup();
		await toggle();
		expect(target.state).toBe("recording");
		settings.setModelRole("dictation", "local/whisper-large-v3-turbo");
		for (let i = 0; i < 2; i++) {
			await toggle();
			expect(target.state).toBe("idle");
			await toggle();
			expect(target.state).toBe("recording");
		}
		expect(load.mock.calls.map(([model]) => model)).toEqual(["whisper-base", "whisper-large-v3-turbo"]);
		expect(asrClient.sttClient.startStream).toHaveBeenLastCalledWith("whisper-large-v3-turbo", expect.anything());
	});

	describe("after a first dictation with the model on disk", () => {
		let tmp = "";

		beforeEach(async () => {
			resetMissingLocalModelsForTests();
			tmp = await fs.mkdtemp(path.join(os.tmpdir(), "omp-stt-session-"));
			setAgentDir(tmp);
			const cache = getTinyModelsCacheDir();
			for (const file of WHISPER_BASE_FILES) await touch(path.join(cache, WHISPER_BASE_REPO, file));
			await touch(path.join(cache, "istupakov/silero-vad-onnx/silero_vad.onnx"));
			vi.spyOn(downloader, "loadSttModel").mockResolvedValue();
		});

		afterEach(() => removeWithRetries(tmp));

		const losses = [
			{ loss: "the precision setting changes", lose: async () => cfgProvidersTinyModelDtype.set(settings, "fp16") },
			{ loss: "the model cache is cleared", lose: () => removeWithRetries(getTinyModelsCacheDir()) },
		];

		it.each(losses)("records with the configured fallback once $loss", async ({ lose }) => {
			cfgRetryFallbackChains.set(settings, { dictation: [`${CLOUD.provider}/${CLOUD.id}`] });
			const models = [...DICTATION_MODELS, CLOUD];
			const { target, toggle, capture } = setup({ ...registry, getAvailable: () => models, getAll: () => models });
			await toggle();
			await toggle();
			expect(asrClient.sttClient.startStream).toHaveBeenCalledTimes(1);

			await lose();
			await toggle();
			expect(target.state).toBe("recording");
			expect(capture).toHaveBeenCalledTimes(2);
			// The local worker would refuse the model and lose the recording.
			expect(asrClient.sttClient.startStream).toHaveBeenCalledTimes(1);
		});

		it.each(losses)("keeps the microphone closed without a fallback once $loss", async ({ lose }) => {
			const { target, toggle, capture, notifications } = setup();
			await toggle();
			await toggle();

			await lose();
			await toggle();
			expect(target.state).toBe("idle");
			expect(capture).toHaveBeenCalledTimes(1);
			expect(notifications.showWarning).toHaveBeenCalledWith(expect.stringContaining("omp setup speech"));
		});

		it("loads the model again after the worker refused it during a recording", async () => {
			const { target, toggle, notifications } = setup();
			vi.spyOn(asrClient.sttClient, "startStream").mockReturnValueOnce({
				pushAudio: vi.fn(),
				stop: vi.fn().mockRejectedValue(new Error("Fast is not downloaded.")),
				cancel: vi.fn(),
			});
			await toggle();
			await toggle();
			expect(notifications.showWarning).toHaveBeenCalledWith("Fast is not downloaded.");
			await toggle();
			expect(target.state).toBe("recording");
			expect(downloader.loadSttModel).toHaveBeenCalledTimes(2);
		});
	});

	it("falls back to the built-in default when the dictation chain is empty", async () => {
		settings.setModelRole("dictation", "missing/model");
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		warmup();
		const { toggle, notifications } = setup({ ...registry, getAvailable: () => [], getAll: () => [] });
		await toggle();
		expect(asrClient.sttClient.startStream).toHaveBeenCalledWith("fluid-speech-pro", expect.anything());
		expect(notifications.showWarning).toHaveBeenCalledWith(
			"Dictation model missing/model not found; using the built-in local model",
		);
	});

	it("stops recording and surfaces asynchronous microphone failures", async () => {
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		warmup();
		const { target, toggle, audioError, stop, editor, notifications } = setup();
		await toggle();
		audioError(new Error("Microphone permission denied"));
		expect(target.state).toBe("idle");
		expect(stop).toHaveBeenCalledTimes(1);
		expect(editor.clearVolatileText).toHaveBeenCalledTimes(1);
		expect(notifications.showWarning).toHaveBeenCalledWith("Microphone permission denied");
	});
});
