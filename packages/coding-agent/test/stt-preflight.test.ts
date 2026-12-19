import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as asrClient from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";
import { sttModelWarmFilesPresent } from "@oh-my-pi/pi-coding-agent/stt/model-cache";
import { getSttModelSpec } from "@oh-my-pi/pi-coding-agent/stt/models";
import { STTController, type STTControllerDependencies } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { getTinyModelsCacheDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const WHISPER_BASE_REPO = "onnx-community/whisper-base";
const NEMOTRON_REPO = "csukuangfj2/sherpa-onnx-nemotron-speech-streaming-en-0.6b-160ms-int8-2026-04-25";
const ONLINE = "nemotron-streaming-en-0.6b";
const DICTATION_MODELS = (["whisper-base", "whisper-large-v3-turbo", ONLINE] as const).map(id =>
	getBundledModel("local", id),
);
const registry: STTControllerDependencies["registry"] = {
	getError: () => undefined,
	getAvailable: () => DICTATION_MODELS,
	getAll: () => DICTATION_MODELS,
	resolver: () => () => "test-key",
};

const touch = (file: string) => Bun.write(file, "x");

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
			files: ["config.json", "onnx/encoder_model.onnx", "onnx/decoder_model_merged.onnx"],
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
			if (file === "config.json") continue;
			const cached = path.join(dir, file);
			await fs.rename(cached, `${cached}.part`);
			expect(await downloader.isSttModelCached(model)).toBe(false);
			await fs.rename(`${cached}.part`, cached);
		}
		await Bun.write(path.join(dir, files[1]!), "");
		expect(await downloader.isSttModelCached(model)).toBe(false);
	});

	it("accepts a complete q8 Whisper cache when another precision has an empty shard", async () => {
		const spec = getSttModelSpec("whisper-base")!;
		const dir = path.join(cacheDir, spec.repo);
		for (const file of [
			"config.json",
			"tokenizer.json",
			"tokenizer_config.json",
			"preprocessor_config.json",
			"onnx/encoder_model.onnx",
			"onnx/decoder_model_merged.onnx",
		]) {
			await touch(path.join(dir, file));
		}
		await Bun.write(path.join(dir, "onnx/encoder_model.onnx"), "");
		await Bun.write(path.join(dir, "onnx/decoder_model_merged.onnx"), "");
		await touch(path.join(dir, "onnx/encoder_model_quantized.onnx"));
		await touch(path.join(dir, "onnx/decoder_model_merged_quantized.onnx"));
		expect(await downloader.isSttModelCached("whisper-base")).toBe(true);
		expect(await sttModelWarmFilesPresent(spec, { dtype: "q8", device: "cpu" })).toBe(true);
	});

	it("requires tokenizer/processor files and the selected dtype shards for Whisper warm-up", async () => {
		const spec = getSttModelSpec("whisper-base")!;
		const dir = path.join(cacheDir, spec.repo);
		for (const file of [
			"config.json",
			"tokenizer.json",
			"tokenizer_config.json",
			"preprocessor_config.json",
			"onnx/encoder_model_quantized.onnx",
			"onnx/decoder_model_merged_quantized.onnx",
		]) {
			await touch(path.join(dir, file));
		}
		expect(await sttModelWarmFilesPresent(spec, { dtype: "q8", device: "cpu" })).toBe(true);

		const encoder = path.join(dir, "onnx/encoder_model_quantized.onnx");
		await fs.rename(encoder, `${encoder}.part`);
		await touch(path.join(dir, "onnx/encoder_model.onnx"));
		expect(await sttModelWarmFilesPresent(spec, { dtype: "q8", device: "cpu" })).toBe(false);
		await fs.rename(`${encoder}.part`, encoder);

		await fs.rename(path.join(dir, "tokenizer.json"), path.join(dir, "tokenizer.json.part"));
		expect(await sttModelWarmFilesPresent(spec, { dtype: "q8", device: "cpu" })).toBe(false);
		await fs.rename(path.join(dir, "tokenizer.json.part"), path.join(dir, "tokenizer.json"));

		await fs.rename(path.join(dir, "preprocessor_config.json"), path.join(dir, "preprocessor_config.json.part"));
		expect(await sttModelWarmFilesPresent(spec, { dtype: "q8", device: "cpu" })).toBe(false);
	});

	it("requires non-empty sherpa files including external data", async () => {
		const spec = getSttModelSpec("fluid-speech-pro")!;
		if (spec.engine !== "sherpa") throw new Error("Expected a sherpa model");
		const dir = path.join(cacheDir, spec.repo);
		const files = [...Object.values(spec.files), ...spec.externalData];
		for (const file of files) await touch(path.join(dir, file));
		expect(await sttModelWarmFilesPresent(spec)).toBe(true);
		expect(await downloader.isSttModelCached(spec.key)).toBe(true);

		await Bun.write(path.join(dir, spec.files.tokens), "");
		expect(await sttModelWarmFilesPresent(spec)).toBe(false);
		expect(await downloader.isSttModelCached(spec.key)).toBe(false);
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
		const download = vi.spyOn(downloader, "downloadSttModel").mockImplementation(() => {
			called.resolve();
			return ready.promise;
		});
		return { called: called.promise, ready: ready.resolve, download };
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
		const { download } = warmup();
		const { target, toggle, notifications } = setup();
		await toggle();
		expect(target.state).toBe("recording");
		expect(asrClient.sttClient.startStream).toHaveBeenCalledWith("whisper-base", expect.anything());
		expect(download).toHaveBeenCalledTimes(1);
		expect(notifications.showStatus).not.toHaveBeenCalled();
	});

	it.each([
		{ model: ONLINE, cached: true, dispose: false },
		{ model: ONLINE, cached: true, dispose: true },
		{ model: "whisper-base", cached: false, dispose: false },
	])("waits before recording $model (cached=$cached, disposed=$dispose)", async ({ model, cached, dispose }) => {
		settings.setModelRole("dictation", `local/${model}`);
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(cached);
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
		const called = Promise.withResolvers<void>();
		const download = vi.spyOn(downloader, "downloadSttModel").mockImplementation((_key, _progress, options) => {
			called.resolve();
			const { promise, reject } = Promise.withResolvers<void>();
			options?.signal?.addEventListener("abort", () => reject(new Error("Failed to download speech model")));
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
		download.mockResolvedValue();
		await start();
		expect(download).toHaveBeenCalledTimes(2);
		expect(target.state).toBe("recording");
	});

	it("re-runs preflight only when the role model changes", async () => {
		const cached = vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		warmup();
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
		expect(cached.mock.calls.map(([model]) => model)).toEqual(["whisper-base", "whisper-large-v3-turbo"]);
		expect(asrClient.sttClient.startStream).toHaveBeenLastCalledWith("whisper-large-v3-turbo", expect.anything());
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
