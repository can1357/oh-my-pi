import { afterEach, describe, expect, test, vi } from "bun:test";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcDictationBridge, type RpcDictationOutput } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-dictation";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as asr from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";

/** A real `STTController` behind the bridge over a fake registry serving `models`. */
function sttHarness(
	models: Model[],
	dictationRole: string,
	openMic: (
		onAudio: (error: Error | null, samples: Float32Array) => void,
		signal: AbortSignal,
	) => Promise<{ stop(): void }>,
) {
	const settings = Settings.isolated();
	settings.setModelRole("dictation", dictationRole);
	const available = models.filter(model => model !== undefined);
	const registry = {
		getError: () => undefined,
		getAvailable: () => available,
		getAll: () => available,
		getDiscoveryProviderId: () => undefined,
		resolver: vi.fn(() => vi.fn().mockResolvedValue("test-key")),
	};
	const session = { settings, modelRegistry: registry, sessionId: "session-1" } as unknown as AgentSession;
	const controller = new STTController(openMic, { settings, registry, getSessionId: () => session.sessionId });
	const frames: RpcDictationOutput[] = [];
	const bridge = new RpcDictationBridge(
		session,
		frame => frames.push(frame),
		() => controller,
	);
	return { bridge, frames, controller };
}

function spyLocalDeps() {
	vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
	vi.spyOn(downloader, "downloadSttModel").mockResolvedValue();
}

afterEach(() => vi.restoreAllMocks());

describe("rpc dictation advisory warnings", () => {
	test("a configured local model missing from the catalog falls back without failing the capture", async () => {
		spyLocalDeps();
		let stream: asr.SttStreamOptions | undefined;
		vi.spyOn(asr.sttClient, "startStream").mockImplementation((_key, options) => {
			stream = options;
			return {
				pushAudio: () => {},
				cancel: () => {},
				stop: async () => "hello world",
			};
		});
		// `local/not-in-the-catalog` matches nothing; the role default
		// `local/fluid-speech-pro` replaces it (the advisory site).
		const { bridge, frames } = sttHarness(
			[getBundledModel("local", "fluid-speech-pro")],
			"local/not-in-the-catalog",
			async () => ({ stop: vi.fn() }),
		);
		await bridge.start("advisory");
		expect(stream).toBeDefined();
		// The client hears about the replacement while the capture is still open.
		expect(frames).toContainEqual({
			type: "notice",
			level: "warning",
			message: expect.stringContaining("local/not-in-the-catalog"),
			source: "dictation",
		});
		expect(await bridge.stop()).toEqual({ text: "hello world" });
		expect(frames.at(-1)).toEqual({ type: "dictation_end", captureId: "advisory", text: "hello world" });
	});

	test("an accelerated-device fallback resolves the transcript without failing the capture", async () => {
		spyLocalDeps();
		let stream: asr.SttStreamOptions | undefined;
		vi.spyOn(asr.sttClient, "startStream").mockImplementation((_key, options) => {
			stream = options;
			return {
				pushAudio: () => {},
				cancel: () => {},
				stop: async () => "hello world",
			};
		});
		const { bridge, frames } = sttHarness(
			[getBundledModel("local", "fluid-speech-pro")],
			"local/fluid-speech-pro",
			async () => ({ stop: vi.fn() }),
		);
		await bridge.start("device");
		const onDeviceFallback = stream?.onDeviceFallback;
		expect(onDeviceFallback).toBeDefined();
		onDeviceFallback?.({ device: "Metal", fallbackDevice: "CPU", error: "failed to load" });
		expect(frames).toContainEqual({
			type: "notice",
			level: "warning",
			message: expect.stringContaining("Metal"),
			source: "dictation",
		});
		expect(await bridge.stop()).toEqual({ text: "hello world" });
		expect(frames.at(-1)).toEqual({ type: "dictation_end", captureId: "device", text: "hello world" });
	});

	test("control: a failed cloud flush still rejects stop and ends the capture with an error", async () => {
		const model = getBundledModel("openai", "whisper-1");
		vi.spyOn(transcription, "transcribeAudio").mockRejectedValue(new Error("recognizer failed"));
		const { bridge, frames } = sttHarness([model], "openai/whisper-1", async () => ({ stop: vi.fn() }));
		await bridge.start("flush-error");
		await expect(bridge.stop()).rejects.toThrow("recognizer failed");
		expect(frames.at(-1)).toEqual({
			type: "dictation_end",
			captureId: "flush-error",
			text: "",
			error: "recognizer failed",
		});
	});
});
