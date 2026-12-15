import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcDictationBridge } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-dictation";
import type { RpcDictationFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import * as asr from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import { STTController } from "@oh-my-pi/pi-coding-agent/stt/stt-controller";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";

const GW_BASE = "http://127.0.0.1:9990/v1";
const GW_MODELS_URL = `${GW_BASE}/models`;
const GW_BODY = {
	data: [
		{
			id: "whisper-gw",
			architecture: {
				modality: "audio->transcription",
				input_modalities: ["audio"],
				output_modalities: ["transcription"],
			},
		},
	],
};

interface DiscoveryHarness {
	bridge: RpcDictationBridge;
	frames: RpcDictationFrame[];
	releaseDiscovery: () => void;
	discoveryStarted: Promise<void>;
	fetchCalls: () => number;
	[key: string]: unknown;
	[Symbol.asyncDispose](): Promise<void>;
}

/**
 * A real `ModelRegistry` whose `gw` openai-models-list discovery is held on a
 * gate, behind a real `STTController` + `RpcDictationBridge`. Only the
 * hardware/transcription boundaries are spied on.
 */
async function discoveryHarness(options: { settleFirst?: boolean } = {}): Promise<DiscoveryHarness> {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-dictation-discovery-"));
	const modelsPath = path.join(dir, "models.json");
	fs.writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				gw: {
					api: "openai-completions",
					auth: "none",
					baseUrl: GW_BASE,
					discovery: { type: "openai-models-list" },
				},
			},
		}),
	);
	const authStorage = await AuthStorage.create(":memory:");
	const gate = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let calls = 0;
	const fetchImpl = async (input: unknown) => {
		if (String(input) === GW_MODELS_URL) {
			calls++;
			started.resolve();
			await gate.promise;
			return Response.json(GW_BODY);
		}
		return new Response("not found", { status: 404 });
	};
	const settings = Settings.isolated();
	settings.setModelRole("dictation", "gw/whisper-gw");
	const registry = new ModelRegistry(authStorage, modelsPath, {
		settings,
		cacheDbPath: path.join(dir, "models.db"),
		fetch: fetchImpl,
	});
	registry.refreshInBackground("online");
	await started.promise;
	if (options.settleFirst) {
		gate.resolve();
		await registry.awaitInitialBackgroundRefresh();
	}
	const frames: RpcDictationFrame[] = [];
	const session = { settings, modelRegistry: registry, sessionId: "session-1" } as unknown as AgentSession;
	const controller = new STTController(async () => ({ stop: vi.fn() }), {
		settings,
		registry,
		getSessionId: () => "session-1",
		getSessionProvider: () => undefined,
	});
	const bridge = new RpcDictationBridge(
		session,
		frame => frames.push(frame),
		() => controller,
	);
	return {
		bridge,
		frames,
		releaseDiscovery: () => gate.resolve(),
		discoveryStarted: started.promise,
		fetchCalls: () => calls,
		async [Symbol.asyncDispose]() {
			gate.resolve();
			controller.dispose();
			authStorage.close();
			fs.rmSync(dir, { recursive: true, force: true });
		},
	};
}

/** Boundaries that must stay unused when the gateway model wins. */
function spyLocalFallback() {
	return {
		isCached: vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true),
		download: vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(),
		startStream: vi.spyOn(asr.sttClient, "startStream"),
	};
}

afterEach(() => vi.restoreAllMocks());

describe("rpc dictation discovery wait", () => {
	test("awaits in-flight discovery for a qualified dictation selector, then transcribes through the gateway model", async () => {
		await using h = await discoveryHarness();
		const { isCached, download, startStream } = spyLocalFallback();
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
			text: "gateway transcript",
			usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		});
		const started = h.bridge.start("gw");
		// The start must still be pending while discovery is held: it waits instead
		// of falling back to the bundled local model.
		await Promise.resolve();
		await Promise.resolve();
		expect(startStream).not.toHaveBeenCalled();
		expect(transcribe).not.toHaveBeenCalled();
		h.releaseDiscovery();
		await started;
		expect(await h.bridge.stop()).toEqual({ text: "gateway transcript" });
		expect(transcribe).toHaveBeenCalledTimes(1);
		const model = transcribe.mock.calls[0]?.[0];
		expect(`${model.provider}/${model.id}`).toBe("gw/whisper-gw");
		expect(startStream).not.toHaveBeenCalled();
		expect(isCached).not.toHaveBeenCalled();
		expect(download).not.toHaveBeenCalled();
		expect(h.frames.at(-1)).toEqual({ type: "dictation_end", captureId: "gw", text: "gateway transcript" });
	});

	test("dictation stop during the discovery wait cancels the pending start promptly without releasing discovery", async () => {
		await using h = await discoveryHarness();
		spyLocalFallback();
		vi.spyOn(transcription, "transcribeAudio");
		const rejected = h.bridge.start("cancelled").catch((error: unknown) => error);
		await Promise.resolve();
		await Promise.resolve();
		// Stop must settle the pending start via the abort signal alone: the
		// discovery gate is never released in this test.
		expect(await h.bridge.stop()).toEqual({ text: "" });
		expect(await rejected).toHaveProperty("message", expect.stringContaining("cancelled"));
		expect(h.frames.at(-1)).toEqual({ type: "dictation_end", captureId: "cancelled", text: "" });
		expect(h.fetchCalls()).toBeGreaterThan(0);
	});

	test("control: a selector settled before the start uses the gateway model without waiting", async () => {
		await using h = await discoveryHarness({ settleFirst: true });
		const { startStream } = spyLocalFallback();
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
			text: "gateway transcript",
			usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		});
		await h.bridge.start("settled");
		expect(await h.bridge.stop()).toEqual({ text: "gateway transcript" });
		const model = transcribe.mock.calls[0]?.[0];
		expect(`${model.provider}/${model.id}`).toBe("gw/whisper-gw");
		expect(startStream).not.toHaveBeenCalled();
		expect(h.frames.at(-1)).toEqual({ type: "dictation_end", captureId: "settled", text: "gateway transcript" });
	});
});
