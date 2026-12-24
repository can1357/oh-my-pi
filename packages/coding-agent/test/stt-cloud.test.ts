import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import type { TranscriptionResult } from "@oh-my-pi/pi-ai/transcription";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import { Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	onMissingLocalModel,
	resetMissingLocalModelsForTests,
} from "@oh-my-pi/pi-coding-agent/downloads/missing-model";
import * as asrClient from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgSttLanguage, cfgSttSubmitTrigger } from "@oh-my-pi/pi-coding-agent/stt/settings";

import { dictationEditor, dictationOptions } from "./helpers/Ucodingagen26";

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function registryFor(...models: Model[]) {
	return {
		getError: () => undefined,
		getAvailable: () => models,
		getAll: () => models,
		resolver: vi.fn(() => vi.fn().mockResolvedValue("cloud-key")),
	};
}

describe("STTController cloud transcription", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;

	const cloud = getBundledModel("openai", "whisper-1");

	function capture(model = cloud, extra: Partial<ConstructorParameters<typeof STTController>[1]> = {}) {
		const registry = registryFor(model);
		const stop = vi.fn();
		let onAudio: ((error: Error | null, samples: Float32Array) => void) | undefined;
		const microphone = vi.fn(async (callback: typeof onAudio) => {
			onAudio = callback;
			return { stop };
		});
		controller = new STTController(microphone, { settings, registry, ...extra });
		return {
			stt: controller,
			registry,
			microphone,
			stop,
			editor: dictationEditor(),
			options: dictationOptions(),
			samples: (data: Float32Array) => onAudio?.(null, data),
		};
	}

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		cfgSttSubmitTrigger.set(settings, "never");
		settings.setModelRole("dictation", "openai/whisper-1");
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		restoreSettingsTestState(state);
	});

	it("offline prevents recording and transcription through a foreign provider", async () => {
		cfgOffline.override(settings, true);
		const transcribe = vi.spyOn(transcription, "transcribeAudio");
		const { stt, microphone, editor, options } = capture(cloud, { getSessionProvider: () => "local" });
		await stt.toggle(editor, options);
		expect(microphone).not.toHaveBeenCalled();
		expect(transcribe).not.toHaveBeenCalled();
		expect(options.showWarning).toHaveBeenCalled();
	});

	it("buffers microphone PCM into a valid mono 16-bit WAV and commits the cloud transcript", async () => {
		cfgSttLanguage.set(settings, "en");
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
			text: "cloud transcript",
			usage: ZERO_USAGE,
		});
		const { stt, registry, stop, editor, options, samples } = capture(cloud, { getSessionId: () => "session-1" });
		await stt.toggle(editor, options);
		samples(new Float32Array([-1, -0.5, 0, 0.5, 1]));
		await stt.toggle(editor, options);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(transcribe).toHaveBeenCalledTimes(1);
		const [calledModel, request, callOptions] = transcribe.mock.calls[0]!;
		expect(calledModel).toBe(cloud);
		expect(request).toMatchObject({
			mimeType: "audio/wav",
			fileName: "dictation.wav",
			responseFormat: "json",
			language: "en",
		});
		expect(registry.resolver).toHaveBeenCalledWith(cloud, "session-1");
		expect(callOptions.signal).toBeInstanceOf(AbortSignal);

		const wav = request.audio;
		if (!(wav instanceof Uint8Array)) throw new Error("expected encoded WAV bytes");
		const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
		expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe("RIFF");
		expect(view.getUint32(4, true)).toBe(wav.byteLength - 8);
		expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe("WAVE");
		expect(new TextDecoder().decode(wav.subarray(12, 16))).toBe("fmt ");
		expect(view.getUint32(16, true)).toBe(16);
		expect(view.getUint16(20, true)).toBe(1);
		expect(view.getUint16(22, true)).toBe(1);
		expect(view.getUint32(24, true)).toBe(16_000);
		expect(view.getUint32(28, true)).toBe(32_000);
		expect(view.getUint16(32, true)).toBe(2);
		expect(view.getUint16(34, true)).toBe(16);
		expect(new TextDecoder().decode(wav.subarray(36, 40))).toBe("data");
		expect(view.getUint32(40, true)).toBe(10);
		expect(Array.from({ length: 5 }, (_, index) => view.getInt16(44 + index * 2, true))).toEqual([
			-32_768, -16_384, 0, 16_383, 32_767,
		]);
		expect(editor.commitVolatileText).toHaveBeenCalledWith("cloud transcript");
		expect(options.onStateChange.mock.calls.map(([next]) => next)).toEqual(["recording", "transcribing", "idle"]);
		// The landed text withdraws any stale status; an empty status drew an empty toast.
		expect(options.clearStatus).toHaveBeenCalledTimes(1);
		expect(options.showStatus).not.toHaveBeenCalledWith("");
	});

	it.each([
		{ manualSubmit: true, submissions: 0, deletions: 0 },
		{ manualSubmit: undefined, submissions: 1, deletions: 1 },
	])(
		"honors the capture submit policy for cloud dictation (manualSubmit=$manualSubmit)",
		async ({ manualSubmit, submissions, deletions }) => {
			cfgSttSubmitTrigger.set(settings, "say-submit");
			vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
				text: "please review this submit.",
				usage: ZERO_USAGE,
			});
			const { stt, editor, options } = capture();
			await stt.start(editor, { ...options, manualSubmit });
			await stt.stop();

			expect(editor.commitVolatileText).toHaveBeenCalledWith("please review this submit.");
			expect(editor.submit).toHaveBeenCalledTimes(submissions);
			expect(editor.deleteBeforeCursor).toHaveBeenCalledTimes(deletions);
			if (deletions) expect(editor.deleteBeforeCursor).toHaveBeenCalledWith(8);
		},
	);

	it("aborts an in-flight cloud request when the controller is disposed", async () => {
		let requestSignal: AbortSignal | undefined;
		const pending = Promise.withResolvers<TranscriptionResult>();
		vi.spyOn(transcription, "transcribeAudio").mockImplementation((_model, _request, options) => {
			requestSignal = options.signal;
			options.signal?.addEventListener(
				"abort",
				() => pending.reject(options.signal?.reason ?? new DOMException("Aborted", "AbortError")),
				{ once: true },
			);
			return pending.promise;
		});
		const { stt, editor, options, samples } = capture(cloud, { getSessionId: () => "session-2" });
		await stt.toggle(editor, options);
		samples(new Float32Array([0.25]));
		const stopping = stt.toggle(editor, options);
		expect(requestSignal?.aborted).toBe(false);
		stt.dispose();
		expect(requestSignal?.aborted).toBe(true);
		await stopping;
	});

	it("keeps the mic off after a hold that begins and ends while the previous clip is transcribing", async () => {
		const transcribed = Promise.withResolvers<TranscriptionResult>();
		vi.spyOn(transcription, "transcribeAudio").mockReturnValue(transcribed.promise);
		const { stt, microphone, editor, options } = capture();
		await stt.start(editor, options);
		const transcribing = stt.stop();
		await stt.start(editor, options);
		transcribed.resolve({ text: "first clip", usage: ZERO_USAGE });
		await transcribing;
		await stt.stop();
		expect(stt.state).toBe("idle");
		expect(microphone).toHaveBeenCalledTimes(1);
		expect(editor.commitVolatileText).toHaveBeenCalledWith("first clip");
	});

	describe("when the local model is not downloaded", () => {
		const local = getBundledModel("local", "whisper-base");

		beforeEach(() => {
			settings.setModelRole("dictation", "local/whisper-base");
			vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(false);
		});

		it("records for the configured cloud fallback", async () => {
			resetMissingLocalModelsForTests();
			const hints: string[] = [];
			const unsubscribe = onMissingLocalModel(message => hints.push(message));
			cfgRetryFallbackChains.override(settings, { dictation: ["openai/whisper-1"] });
			const transcribe = vi
				.spyOn(transcription, "transcribeAudio")
				.mockResolvedValue({ text: "cloud transcript", usage: ZERO_USAGE });
			const { stt, editor, options, samples } = capture(cloud, { registry: registryFor(local, cloud) });
			await stt.toggle(editor, options);
			samples(new Float32Array([0.25]));
			await stt.toggle(editor, options);
			unsubscribe();
			// An RPC client reports a dictation warning as a failed capture, so the hint is a notice.
			expect(options.showWarning).not.toHaveBeenCalled();
			expect(hints).toEqual([expect.stringContaining("omp setup speech")]);
			expect(transcribe.mock.calls.map(([model]) => model)).toEqual([cloud]);
			expect(editor.commitVolatileText).toHaveBeenCalledWith("cloud transcript");
		});

		it("never sends audio to a cloud model the user did not configure", async () => {
			const { stt, microphone, editor, options } = capture(cloud, { registry: registryFor(local, cloud) });
			await stt.toggle(editor, options);
			expect(microphone).not.toHaveBeenCalled();
			expect(options.showWarning).toHaveBeenCalled();
		});
	});

	it("keeps local-inference models on the streaming worker path", async () => {
		const model = getBundledModel("local", "whisper-base");
		settings.setModelRole("dictation", "local/whisper-base");
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(downloader, "loadSttModel").mockResolvedValue(undefined);
		const pushAudio = vi.fn();
		const stop = vi.fn().mockResolvedValue("local transcript");
		const startStream = vi.spyOn(asrClient.sttClient, "startStream").mockReturnValue({
			pushAudio,
			stop,
			cancel: vi.fn(),
		});
		const cloudTranscribe = vi.spyOn(transcription, "transcribeAudio");
		const { stt, editor, options, samples } = capture(model);
		const pcm = new Float32Array([0.1, -0.1]);
		await stt.toggle(editor, options);
		samples(pcm);
		await stt.toggle(editor, options);
		expect(startStream).toHaveBeenCalledWith("whisper-base", expect.anything());
		expect(pushAudio).toHaveBeenCalledWith(pcm);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(cloudTranscribe).not.toHaveBeenCalled();
		expect(editor.commitVolatileText).toHaveBeenCalledWith("local transcript");
	});
});
