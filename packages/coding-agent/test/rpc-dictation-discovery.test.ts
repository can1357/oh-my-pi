import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcDictationBridge, type RpcDictationOutput } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-dictation";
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
	frames: RpcDictationOutput[];
	releaseDiscovery: () => void;
	discoveryStarted: Promise<void>;
	fetchCalls: () => number;
	isBackgroundRefreshPending: () => boolean;
	[key: string]: unknown;
	[Symbol.asyncDispose](): Promise<void>;
}

/**
 * A real `ModelRegistry` whose `gw` openai-models-list discovery is held on a
 * gate, behind a real `STTController` + `RpcDictationBridge`. Only the
 * hardware/transcription boundaries are spied on.
 */
async function discoveryHarness(
	options: {
		settleFirst?: boolean;
		/** The first pass settles without the gateway model; the held pass is a later one. */
		laterPass?: boolean;
		/** SDK-hosted: the embedder supplied the registry and manages discovery itself, so no background pass ever starts. */
		startRefresh?: boolean;
		dictationRole?: string;
		fallbackChain?: string[];
		offline?: boolean;
		sessionProvider?: string;
		/** A registry without a provider-id lookup, as an embedder's own registry may be. */
		omitDiscoveryProviderId?: boolean;
	} = {},
): Promise<DiscoveryHarness> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-dictation-discovery-"));
	const modelsPath = path.join(dir, "models.json");
	await Bun.write(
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
	const init: Record<string, unknown> = {};
	if (options.fallbackChain) init["retry.fallbackChains"] = { dictation: options.fallbackChain };
	if (options.offline) init["models.offline"] = true;
	const settings = Settings.isolated(init);
	settings.setModelRole("dictation", options.dictationRole ?? "gw/whisper-gw");
	const registry = new ModelRegistry(authStorage, modelsPath, {
		settings,
		cacheDbPath: path.join(dir, "models.db"),
		fetch: fetchImpl,
	});
	if (options.omitDiscoveryProviderId) Object.defineProperty(registry, "getDiscoveryProviderId", { value: undefined });
	if (options.laterPass) {
		// An offline first pass settles without reaching the gateway.
		registry.refreshInBackground("offline");
		await registry.awaitBackgroundRefresh();
	}
	if (options.startRefresh !== false) registry.refreshInBackground("online");
	if (options.startRefresh !== false) await started.promise;
	if (options.settleFirst) {
		gate.resolve();
		await registry.awaitInitialBackgroundRefresh();
	}
	const frames: RpcDictationOutput[] = [];
	const session = { settings, modelRegistry: registry, sessionId: "session-1" } as unknown as AgentSession;
	const controller = new STTController(async () => ({ stop: vi.fn() }), {
		settings,
		registry,
		getSessionId: () => "session-1",
		getSessionProvider: () => options.sessionProvider,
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
		isBackgroundRefreshPending: () => registry.isBackgroundRefreshPending(),
		async [Symbol.asyncDispose]() {
			gate.resolve();
			controller.dispose();
			authStorage.close();
			await fs.rm(dir, { recursive: true, force: true });
		},
	};
}

/** A local stream that answers at once, so a wrong fallback fails an assertion instead of hanging. */
const LOCAL_STREAM: asr.SttStreamHandle = { pushAudio: () => {}, cancel: () => {}, stop: async () => "local" };

/** Boundaries that must stay unused when the gateway model wins. */
function spyLocalFallback() {
	return {
		isCached: vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true),
		download: vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(),
		startStream: vi.spyOn(asr.sttClient, "startStream").mockReturnValue(LOCAL_STREAM),
	};
}

/** Holds a capture on discovery, releases it, and checks it transcribes through the gateway model. */
async function expectGatewayWait(h: DiscoveryHarness, captureId: string) {
	const { isCached, download, startStream } = spyLocalFallback();
	const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const transcribe = vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
		text: "gateway transcript",
		usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
	});
	const started = h.bridge.start(captureId);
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
	expect(h.frames.at(-1)).toEqual({ type: "dictation_end", captureId, text: "gateway transcript" });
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

	test("waits for a gateway selector written with a space before its slash", async () => {
		await using h = await discoveryHarness({ dictationRole: "gw /whisper-gw" });
		await expectGatewayWait(h, "gw");
	});

	test("waits for a gateway miss when the registry has no provider-id lookup", async () => {
		await using h = await discoveryHarness({ omitDiscoveryProviderId: true });
		await expectGatewayWait(h, "gw");
	});

	test("waits for a later discovery pass that adds the configured model", async () => {
		await using h = await discoveryHarness({ laterPass: true });
		const { startStream } = spyLocalFallback();
		startStream.mockReturnValue(LOCAL_STREAM);
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
			text: "gateway transcript",
			usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		});
		const started = h.bridge.start("later");
		await Promise.resolve();
		await Promise.resolve();
		h.releaseDiscovery();
		await started;
		expect(await h.bridge.stop()).toEqual({ text: "gateway transcript" });
		const model = transcribe.mock.calls[0]?.[0];
		expect(`${model?.provider}/${model?.id}`).toBe("gw/whisper-gw");
		expect(startStream).not.toHaveBeenCalled();
		// No fallback advisory: the only frames are the capture's own progress and end.
		expect(JSON.stringify(h.frames)).not.toContain("not found");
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

	test("waits for a gateway reached only through the configured fallback chain when the primary is unqualified", async () => {
		// Nothing resolves before discovery (`nope` primary, `gw/whisper-gw` configured fallback),
		// so the chain is empty and the missed gateway sits in the fallback, not the primary.
		await using h = await discoveryHarness({ dictationRole: "nope", fallbackChain: ["gw/whisper-gw"] });
		const { startStream } = spyLocalFallback();
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
			text: "gateway transcript",
			usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		});
		const started = h.bridge.start("fallback-gw");
		await Promise.resolve();
		await Promise.resolve();
		expect(startStream).not.toHaveBeenCalled();
		expect(transcribe).not.toHaveBeenCalled();
		h.releaseDiscovery();
		await started;
		expect(await h.bridge.stop()).toEqual({ text: "gateway transcript" });
		const model = transcribe.mock.calls[0]?.[0];
		expect(`${model.provider}/${model.id}`).toBe("gw/whisper-gw");
		expect(startStream).not.toHaveBeenCalled();
	});

	test("waits for a gateway fallback behind a skipped local primary", async () => {
		// The resolver tags the resolved local fallback with only the first qualified miss
		// (`local/not-in-the-catalog`); the gateway miss earlier in the fallback chain must
		// still hold the start for discovery instead of dictating on the local model at once.
		await using h = await discoveryHarness({
			dictationRole: "local/not-in-the-catalog",
			fallbackChain: ["gw/whisper-gw", "local/fluid-speech-pro"],
		});
		const { isCached, download, startStream } = spyLocalFallback();
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockResolvedValue({
			text: "gateway transcript",
			usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		});
		const started = h.bridge.start("local-primary-gw-fallback");
		// Discovery is still held, so the start must still be pending instead of having
		// proceeded with the resolved local fallback (which needs no discovery).
		await Promise.resolve();
		await Promise.resolve();
		expect(startStream).not.toHaveBeenCalled();
		expect(transcribe).not.toHaveBeenCalled();
		expect(isCached).not.toHaveBeenCalled();
		expect(download).not.toHaveBeenCalled();
		h.releaseDiscovery();
		await started;
		expect(await h.bridge.stop()).toEqual({ text: "gateway transcript" });
		expect(transcribe).toHaveBeenCalledTimes(1);
		const model = transcribe.mock.calls[0]?.[0];
		expect(`${model.provider}/${model.id}`).toBe("gw/whisper-gw");
		expect(startStream).not.toHaveBeenCalled();
		expect(isCached).not.toHaveBeenCalled();
		expect(download).not.toHaveBeenCalled();
	});

	test("does not wait indefinitely when no background discovery ever starts for a supplied registry", async () => {
		// SDK-hosted: no `refreshInBackground` pass runs, so there is nothing to wait for;
		// the stale qualified selector must fall back at once.
		await using h = await discoveryHarness({ startRefresh: false, dictationRole: "gw/whisper-gw" });
		const { isCached, download, startStream } = spyLocalFallback();
		let stream: asr.SttStreamOptions | undefined;
		startStream.mockImplementation((_key, options) => {
			stream = options;
			return { pushAudio: () => {}, cancel: () => {}, stop: async () => "hello world" };
		});
		expect(h.isBackgroundRefreshPending()).toBe(false);
		await h.bridge.start("sdk-hosted");
		expect(stream).toBeDefined();
		expect(await h.bridge.stop()).toEqual({ text: "hello world" });
		expect(h.frames.at(-1)).toEqual({ type: "dictation_end", captureId: "sdk-hosted", text: "hello world" });
		expect(isCached).toHaveBeenCalled();
		// The resolved local model warms in the background once recording starts.
		expect(download.mock.calls.length).toBeLessThanOrEqual(1);
		expect(h.fetchCalls()).toBe(0);
	});

	test("an offline active-provider refusal is not delayed behind unrelated discovery", async () => {
		// `local/fluid-speech-pro` resolves but the offline filter rejects it for a non-local
		// session provider; discovery cannot make a bundled local model belong to that provider.
		await using h = await discoveryHarness({
			dictationRole: "local/fluid-speech-pro",
			offline: true,
			sessionProvider: "anthropic",
		});
		const { startStream } = spyLocalFallback();
		expect(h.isBackgroundRefreshPending()).toBe(true);
		await expect(h.bridge.start("offline")).rejects.toThrow(
			"No dictation model matches the active session provider in offline mode.",
		);
		expect(startStream).not.toHaveBeenCalled();
		expect(h.frames.at(-1)).toEqual({
			type: "dictation_end",
			captureId: "offline",
			text: "",
			error: "No dictation model matches the active session provider in offline mode.",
		});
	});

	test("an offline refusal is not delayed by a gateway miss the session provider cannot use", async () => {
		// `gw/whisper-gw` is unresolved while `gw` discovery is still held. Offline mode keeps only the
		// session provider's models, so that miss can never win and must not hold the start.
		await using h = await discoveryHarness({
			dictationRole: "gw/whisper-gw",
			offline: true,
			sessionProvider: "anthropic",
		});
		const { startStream } = spyLocalFallback();
		expect(h.isBackgroundRefreshPending()).toBe(true);
		await expect(h.bridge.start("offline-foreign")).rejects.toThrow(
			"No dictation model matches the active session provider in offline mode.",
		);
		expect(startStream).not.toHaveBeenCalled();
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
