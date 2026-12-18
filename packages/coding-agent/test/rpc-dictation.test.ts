import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import {
	MAX_DICTATION_AUDIO_CAPTURE_BYTES,
	MAX_DICTATION_AUDIO_CHUNK_BYTES,
	RpcDictationBridge,
	type RpcDictationController,
	type RpcDictationSource,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-dictation";
import type { RpcDictationFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { STTController, type SttCallbacks, type SttState, type SttTarget } from "@oh-my-pi/pi-coding-agent/stt";
import * as asr from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import * as downloader from "@oh-my-pi/pi-coding-agent/stt/downloader";
import { readLines, removeWithRetries } from "@oh-my-pi/pi-utils";

class FakeController implements RpcDictationController {
	state: SttState = "idle";
	callbacks!: SttCallbacks;
	target!: SttTarget;
	pendingStart = false;
	startGate = Promise.withResolvers<void>();
	flushGate: Promise<void> | undefined;
	stopped = false;
	disposed = false;

	async start(target: SttTarget, callbacks: SttCallbacks): Promise<void> {
		this.target = target;
		this.callbacks = callbacks;
		if (this.pendingStart) await this.startGate.promise;
		if (this.stopped || this.disposed) return;
		this.state = "recording";
		callbacks.onStateChange("recording");
	}

	async stop(): Promise<void> {
		this.stopped = true;
		this.startGate.resolve();
		if (this.state !== "recording") return;
		this.state = "transcribing";
		this.callbacks.onStateChange("transcribing");
		await this.flushGate;
		this.state = "idle";
		this.callbacks.onStateChange("idle");
	}

	dispose(): void {
		this.disposed = true;
		this.startGate.resolve();
		this.state = "idle";
	}
}

function harness<C extends RpcDictationController>(
	controller: C,
	session = {} as AgentSession,
	levelsIntervalMs?: number,
) {
	const frames: RpcDictationFrame[] = [];
	const bridge = new RpcDictationBridge(
		session,
		frame => frames.push(frame),
		() => controller,
		levelsIntervalMs,
	);
	return { bridge, frames, controller };
}

/** A bridge over FakeController with its capture factory wired for client-streamed audio. */
function clientHarness(controller = new FakeController()) {
	const frames: RpcDictationFrame[] = [];
	const received: Float32Array[] = [];
	let handle: { stop(): void } | undefined;
	const bridge = new RpcDictationBridge(
		{} as AgentSession,
		frame => frames.push(frame),
		(_session, createCapture) => {
			const originalStart = controller.start.bind(controller);
			controller.start = async (target, callbacks) => {
				handle = await createCapture?.((error, samples) => {
					if (!error) received.push(samples);
				}, new AbortController().signal);
				await originalStart(target, callbacks);
			};
			return controller;
		},
	);
	return { bridge, frames, controller, received, closeCapture: () => handle?.stop() };
}

/** A real `STTController` behind the bridge, with `provider/id` as the dictation model. */
function sttHarness(
	provider: string,
	id: string,
	apiKey: string,
	openMic: (
		onAudio: (error: Error | null, samples: Float32Array) => void,
		signal: AbortSignal,
	) => Promise<{ stop(): void }>,
	settingsOverrides?: Record<string, unknown>,
) {
	const model = getBundledModel(provider, id);
	const settings = Settings.isolated(settingsOverrides);
	settings.setModelRole("dictation", `${provider}/${id}`);
	const registry = {
		getError: () => undefined,
		getAvailable: () => [model],
		getAll: () => [model],
		resolver: vi.fn(() => vi.fn().mockResolvedValue(apiKey)),
	};
	const session = { settings, modelRegistry: registry, sessionId: "session-1" } as unknown as AgentSession;
	const frames: RpcDictationFrame[] = [];
	// A client capture hands the bridge's capture factory to the controller instead of the microphone.
	const bridge = new RpcDictationBridge(
		session,
		frame => frames.push(frame),
		(_current, createCapture) =>
			new STTController(createCapture ?? openMic, {
				settings,
				registry,
				getSessionId: () => session.sessionId,
			}),
	);
	return { bridge, frames, model, registry };
}

const state = (captureId: string, state: "starting" | "recording" | "transcribing") => ({
	type: "dictation_state" as const,
	captureId,
	state,
});
const transcript = (captureId: string, text: string) => ({ type: "dictation_transcript" as const, captureId, text });
const level = (captureId: string, value: number) => ({ type: "dictation_levels" as const, captureId, level: value });
const end = (captureId: string, text: string, error?: string) => ({
	type: "dictation_end" as const,
	captureId,
	text,
	...(error ? { error } : {}),
});
/** Base64 of the little-endian bytes of 16-bit samples, the wire format of dictation_audio. */
function pcmBase64(samples: Int16Array): string {
	return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength).toString("base64");
}

afterEach(() => vi.restoreAllMocks());

describe("RpcDictationBridge", () => {
	test("throttles microphone levels per capture and sends none after recording ends", async () => {
		vi.useFakeTimers();
		try {
			const { bridge, frames, controller } = harness(new FakeController(), undefined, 40);
			const levels = () => frames.filter(frame => frame.type === "dictation_levels");
			await bridge.start("c");
			controller.callbacks.onLevel?.(0.1);
			controller.callbacks.onLevel?.(0.2);
			controller.callbacks.onLevel?.(0.3);
			expect(levels()).toEqual([level("c", 0.1)]);
			vi.advanceTimersByTime(40);
			expect(levels()).toEqual([level("c", 0.1), level("c", 0.3)]);

			// Moving to `transcribing` drops the queued level while the flush is still running, and late levels are ignored.
			controller.callbacks.onLevel?.(0.5);
			const flush = Promise.withResolvers<void>();
			controller.flushGate = flush.promise;
			const stopping = bridge.stop();
			expect(frames.at(-1)).toEqual(state("c", "transcribing"));
			controller.callbacks.onLevel?.(0.9);
			vi.advanceTimersByTime(40);
			expect(frames.at(-1)).toEqual(state("c", "transcribing"));
			flush.resolve();
			await stopping;
			expect(frames.slice(-3)).toEqual([level("c", 0.3), state("c", "transcribing"), end("c", "")]);

			// Each capture has its own throttle: a capture started right after another's send still sends its first level at once.
			const restart = async (captureId: string) => {
				controller.flushGate = undefined;
				controller.stopped = false;
				controller.disposed = false;
				await bridge.start(captureId);
			};
			await restart("d");
			controller.callbacks.onLevel?.(0.4);
			expect(levels().at(-1)).toEqual(level("d", 0.4));
			await bridge.stop();
			await restart("e");
			controller.callbacks.onLevel?.(0.6);
			expect(levels().at(-1)).toEqual(level("e", 0.6));
		} finally {
			vi.useRealTimers();
		}
	});

	test("publishes replacing previews across committed segments and ends only after the flush", async () => {
		const { bridge, frames, controller } = harness(new FakeController());
		const flush = Promise.withResolvers<void>();
		controller.flushGate = flush.promise;
		await bridge.start("c");
		expect(controller.callbacks.manualSubmit).toBe(true);
		controller.target.setVolatileText("first");
		controller.target.setVolatileText("first");
		controller.target.commitVolatileText("first");
		controller.target.setVolatileText(" sec");
		controller.target.setVolatileText(" second");
		const stopping = bridge.stop();
		const duplicateStop = bridge.stop();
		expect(frames.at(-1)).toEqual(state("c", "transcribing"));
		controller.target.commitVolatileText(" second");
		flush.resolve();
		expect(await stopping).toEqual({ text: "first second" });
		expect(await duplicateStop).toEqual({ text: "first second" });
		expect(frames).toEqual([
			state("c", "starting"),
			state("c", "recording"),
			transcript("c", "first"),
			transcript("c", "first sec"),
			transcript("c", "first second"),
			state("c", "transcribing"),
			end("c", "first second"),
		]);
		// Late callbacks after the end are ignored.
		controller.target.commitVolatileText("late");
		controller.callbacks.onStateChange("recording");
		controller.callbacks.onStateChange("idle");
		controller.callbacks.showWarning("late error");
		await Promise.resolve();
		expect(frames.at(-1)).toEqual(end("c", "first second"));
		expect(await bridge.stop()).toEqual({ text: "" });
	});

	test("stop cancels a pending start before recording and releases the microphone slot", async () => {
		const controller = new FakeController();
		controller.pendingStart = true;
		const { bridge, frames } = harness(controller);
		const rejected = bridge.start("cancelled").catch((error: unknown) => error);
		expect(bridge.active).toBe(true);
		await expect(bridge.start("other")).rejects.toThrow("already active");
		expect(await bridge.stop()).toEqual({ text: "" });
		expect(await rejected).toHaveProperty("message", expect.stringContaining("cancelled"));
		expect(controller.disposed).toBe(true);
		expect(bridge.active).toBe(false);
		expect(frames).toEqual([state("cancelled", "starting"), end("cancelled", "")]);
	});

	test("capture failure reports the warning after idle, preserves committed text, and ignores late callbacks", async () => {
		const { bridge, frames, controller } = harness(new FakeController());
		await bridge.start("failure");
		controller.target.commitVolatileText("kept");
		controller.state = "idle";
		controller.callbacks.onStateChange("idle");
		controller.callbacks.showWarning("microphone disconnected");
		await Promise.resolve();
		expect(frames.at(-1)).toEqual(end("failure", "kept", "microphone disconnected"));
		controller.callbacks.onStateChange("idle");
		controller.target.setVolatileText("late");
		await Promise.resolve();
		expect(frames.filter(frame => frame.type === "dictation_end")).toHaveLength(1);
		expect(bridge.active).toBe(false);
	});

	test("rejects malformed or oversized capture IDs without opening a capture", async () => {
		const { bridge, frames } = harness(new FakeController());
		for (const id of ["", "   ", "x".repeat(129), undefined]) {
			await expect(bridge.start(id as string)).rejects.toThrow("captureId");
		}
		expect(frames).toEqual([]);
		expect(bridge.active).toBe(false);
	});

	test("failed start and failed flush surface one terminal error and release the capture", async () => {
		const failingStart = new FakeController();
		vi.spyOn(failingStart, "start").mockRejectedValue(new Error("microphone denied"));
		const first = harness(failingStart);
		await expect(first.bridge.start("start-error")).rejects.toThrow("microphone denied");
		expect(first.frames.at(-1)).toEqual(end("start-error", "", "microphone denied"));
		expect(first.bridge.active).toBe(false);

		const second = harness(new FakeController());
		await second.bridge.start("flush-error");
		second.controller.target.commitVolatileText("saved");
		vi.spyOn(second.controller, "stop").mockRejectedValue(new Error("recognizer failed"));
		await expect(second.bridge.stop()).rejects.toThrow("recognizer failed");
		expect(second.frames.at(-1)).toEqual(end("flush-error", "saved", "recognizer failed"));
		expect(second.bridge.active).toBe(false);
	});

	test("streaming STT combines committed segments with replacing partials and flushes the last segment", async () => {
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue();
		let stream: asr.SttStreamOptions | undefined;
		vi.spyOn(asr.sttClient, "startStream").mockImplementation((_key, options) => {
			stream = options;
			return {
				pushAudio: () => {},
				cancel: () => {},
				stop: async () => {
					stream?.onSegment?.("world", 1);
					return "hello world";
				},
			};
		});
		const micStop = vi.fn();
		const { bridge, frames } = sttHarness("local", "whisper-base", "unused", async () => ({ stop: micStop }));
		await bridge.start("local");
		stream?.onPartial?.("hel");
		stream?.onPartial?.("hello");
		stream?.onSegment?.("hello", 0);
		stream?.onPartial?.("wor");
		expect(await bridge.stop()).toEqual({ text: "hello world" });
		expect(micStop).toHaveBeenCalledTimes(1);
		expect(frames.filter(frame => frame.type === "dictation_transcript")).toEqual(
			["hel", "hello", "hello wor", "hello world"].map(text => transcript("local", text)),
		);
	});

	test("cancels the real STT preflight before it can open the microphone", async () => {
		const preflight = Promise.withResolvers<void>();
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(false);
		vi.spyOn(downloader, "downloadSttModel").mockImplementation((_key, _progress, options) => {
			const pending = Promise.withResolvers<void>();
			options?.signal?.addEventListener("abort", () => pending.reject(new Error("cancelled")), { once: true });
			preflight.resolve();
			return pending.promise;
		});
		const openMic = vi.fn(async () => ({ stop: vi.fn() }));
		const { bridge, frames } = sttHarness("local", "whisper-base", "unused", openMic);
		const rejected = bridge.start("preflight").catch((error: unknown) => error);
		await preflight.promise;
		expect(await bridge.stop()).toEqual({ text: "" });
		expect(await rejected).toHaveProperty("message", expect.stringContaining("cancelled"));
		expect(openMic).not.toHaveBeenCalled();
		expect(frames.at(-1)).toEqual(end("preflight", ""));
	});

	test("stopping while the microphone is still opening ends without a warning and closes a late recorder", async () => {
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue();
		const stream = { pushAudio: vi.fn(), cancel: vi.fn(), stop: vi.fn(async () => "never transcribed") };
		vi.spyOn(asr.sttClient, "startStream").mockReturnValue(stream);
		const opening = Promise.withResolvers<AbortSignal>();
		const late = Promise.withResolvers<{ stop(): void }>();
		const recorder = { stop: vi.fn() };
		const { bridge, frames } = sttHarness("local", "whisper-base", "unused", (_onAudio, signal) => {
			opening.resolve(signal);
			return late.promise;
		});
		const started = bridge.start("pending").catch((error: unknown) => error);
		const signal = await opening.promise;
		const stopped = bridge.stop();
		expect(signal.aborted).toBe(true);
		// The OS answers the open only after the stop.
		late.resolve(recorder);
		expect(await stopped).toEqual({ text: "" });
		expect(await started).toHaveProperty("message", "Dictation start cancelled");
		expect(recorder.stop).toHaveBeenCalledTimes(1);
		expect(stream.cancel).toHaveBeenCalled();
		expect(stream.stop).not.toHaveBeenCalled();
		expect(frames).toEqual([state("pending", "starting"), end("pending", "")]);
	});

	test("uses the configured cloud STT engine and never submits a spoken submit trigger", async () => {
		const result = Promise.withResolvers<transcription.TranscriptionResult>();
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockReturnValue(result.promise);
		const micStop = vi.fn();
		let audio: ((error: Error | null, samples: Float32Array) => void) | undefined;
		const { bridge, frames, model, registry } = sttHarness(
			"openai",
			"whisper-1",
			"cloud-key",
			async callback => {
				audio = callback;
				return { stop: micStop };
			},
			{ "stt.submitTrigger": "say-submit" },
		);
		await bridge.start("cloud");
		audio?.(null, new Float32Array([0.1, -0.1]));
		const stopping = bridge.stop();
		expect(micStop).toHaveBeenCalledTimes(1);
		expect(transcribe).toHaveBeenCalledTimes(1);
		expect(registry.resolver).toHaveBeenCalledWith(model, "session-1");
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		result.resolve({
			text: "please review this submit.",
			usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		});
		expect(await stopping).toEqual({ text: "please review this submit." });
		expect(frames.at(-1)).toEqual(end("cloud", "please review this submit."));
	});

	test("client source streams PCM frames into the controller's capture callback", async () => {
		const { bridge, received } = clientHarness();
		await bridge.start("client-audio", "client");
		const pcm = Int16Array.from([0, 16384, -32768]);
		bridge.audio("client-audio", pcmBase64(pcm));
		expect(received).toHaveLength(1);
		expect(Array.from(received[0] ?? [])).toEqual([0, 0.5, -1]);
	});

	test("audio rejects unknown ids, microphone captures, closed captures, malformed base64, odd byte counts, and unknown sources", async () => {
		const { bridge } = harness(new FakeController());
		expect(() => bridge.audio("missing", "AAAA")).toThrow("No dictation capture missing");
		await bridge.start("mic");
		expect(() => bridge.audio("other", "AAAA")).toThrow("No dictation capture other");
		expect(() => bridge.audio("mic", "AAAA")).toThrow("Dictation capture mic records the host's microphone");
		await bridge.stop();

		const { bridge: clientBridge, received, closeCapture } = clientHarness();
		await clientBridge.start("client", "client");
		expect(() => clientBridge.audio("client", "not base64!")).toThrow("Dictation audio must be base64");
		expect(() => clientBridge.audio("client", "AAAAA")).toThrow("Dictation audio must be base64");
		expect(() => clientBridge.audio("client", "AQID")).toThrow("Dictation audio must be 16-bit PCM");
		clientBridge.audio("client", pcmBase64(Int16Array.from([0, 16384])));
		expect(received).toHaveLength(1);
		closeCapture();
		expect(() => clientBridge.audio("client", "AAAA")).toThrow("Dictation capture client is not recording");

		const badSource: string = "keyboard";
		await expect(bridge.start("bad-source", badSource as RpcDictationSource)).rejects.toThrow(
			"Unknown dictation source: keyboard",
		);
	});

	test("client source transcribes streamed audio through the real STT controller", async () => {
		const result = Promise.withResolvers<transcription.TranscriptionResult>();
		const transcribe = vi.spyOn(transcription, "transcribeAudio").mockReturnValue(result.promise);
		const { bridge, frames } = sttHarness("openai", "whisper-1", "cloud-key", async () => ({ stop: () => {} }));
		await bridge.start("client-real", "client");
		const pcm = Int16Array.from([16384, -32768, 0]);
		bridge.audio("client-real", pcmBase64(pcm));
		const stopping = bridge.stop();
		expect(transcribe).toHaveBeenCalledTimes(1);
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		result.resolve({
			text: "streamed words",
			usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
		});
		expect(await stopping).toEqual({ text: "streamed words" });
		expect(frames.at(-1)).toEqual(end("client-real", "streamed words"));
	});

	test("oversized audio chunk fails and ends the capture before delivery", async () => {
		const { bridge, frames, controller, received } = clientHarness();
		await bridge.start("oversized", "client");
		const message = `Dictation audio chunk exceeds ${MAX_DICTATION_AUDIO_CHUNK_BYTES} bytes`;
		expect(() =>
			bridge.audio("oversized", pcmBase64(new Int16Array(MAX_DICTATION_AUDIO_CHUNK_BYTES / 2 + 1))),
		).toThrow(message);
		expect(received).toHaveLength(0);
		expect(controller.disposed).toBe(true);
		expect(bridge.active).toBe(false);
		expect(frames.at(-1)).toEqual(end("oversized", "", message));
		expect(await bridge.stop()).toEqual({ text: "" });
		expect(() => bridge.audio("oversized", "AAAA")).toThrow("No dictation capture oversized");
	});

	test("audio over the capture budget fails and ends the capture", async () => {
		const { bridge, frames, controller, received } = clientHarness();
		await bridge.start("budget", "client");
		const chunk = pcmBase64(new Int16Array(MAX_DICTATION_AUDIO_CHUNK_BYTES / 2));
		const chunks = MAX_DICTATION_AUDIO_CAPTURE_BYTES / MAX_DICTATION_AUDIO_CHUNK_BYTES;
		for (let i = 0; i < chunks; i++) bridge.audio("budget", chunk);
		expect(received).toHaveLength(chunks);
		const message = `Dictation audio exceeds the ${MAX_DICTATION_AUDIO_CAPTURE_BYTES} byte capture limit`;
		expect(() => bridge.audio("budget", chunk)).toThrow(message);
		expect(received).toHaveLength(chunks);
		expect(controller.disposed).toBe(true);
		expect(bridge.active).toBe(false);
		expect(frames.at(-1)).toEqual(end("budget", "", message));
		expect(await bridge.stop()).toEqual({ text: "" });
	});

	test("local STT stream failure ends the client capture and rejects further audio", async () => {
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue();
		let streamOptions: asr.SttStreamOptions | undefined;
		const pushAudio = vi.fn();
		vi.spyOn(asr.sttClient, "startStream").mockImplementation((_key, options) => {
			streamOptions = options;
			return { pushAudio, cancel: vi.fn(), stop: vi.fn(async () => "never transcribed") };
		});
		const { bridge, frames } = sttHarness("local", "whisper-base", "unused", async () => ({ stop: () => {} }));
		await bridge.start("stream-fail", "client");
		bridge.audio("stream-fail", pcmBase64(Int16Array.from([0, 16384])));
		expect(pushAudio).toHaveBeenCalledTimes(1);
		streamOptions?.onError?.(new Error("speech worker failed"));
		await Promise.resolve();
		expect(bridge.active).toBe(false);
		expect(frames.at(-1)).toEqual(end("stream-fail", "", "speech worker failed"));
		expect(() => bridge.audio("stream-fail", pcmBase64(Int16Array.from([0, 16384])))).toThrow(
			"No dictation capture stream-fail",
		);
		expect(pushAudio).toHaveBeenCalledTimes(1);
		expect(await bridge.stop()).toEqual({ text: "" });
	});
});

type Frame = Record<string, unknown>;
const LIVE_AGENT = path.join(import.meta.dir, "fixtures", "live-rpc-agent.ts");

/** Spawns the live RPC agent fixture; `await using` kills it and removes its directory. */
async function rpcHarness(options: { slow?: boolean; fail?: boolean; failDispose?: boolean; disabled?: boolean } = {}) {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-dictation-"));
	const child = Bun.spawn([process.execPath, LIVE_AGENT], {
		cwd: dir,
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: dir,
			PI_NO_TITLE: "1",
			RPC_SLOW_DICTATION: options.slow ? "1" : "",
			RPC_FAIL_DICTATION: options.fail ? "1" : "",
			RPC_FAIL_DICTATION_DISPOSE: options.failDispose ? "1" : "",
			RPC_DISABLE_DICTATION: options.disabled ? "1" : "",
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stderr = new Response(child.stderr).text();
	const lines = readLines(child.stdout, AbortSignal.timeout(30_000));
	const decoder = new TextDecoder();
	const frames: Frame[] = [];
	const receive = async () => {
		const line = await lines.next();
		if (line.done) throw new Error(await stderr);
		const frame = JSON.parse(decoder.decode(line.value)) as Frame;
		frames.push(frame);
		return frame;
	};
	const until = async (match: (frame: Frame) => boolean) => {
		for (;;) {
			const frame = await receive();
			if (match(frame)) return frame;
		}
	};
	const send = async (frame: object) => {
		child.stdin.write(`${JSON.stringify(frame)}\n`);
		await child.stdin.flush();
	};
	const command = async (id: string, frame: object) => {
		await send({ ...frame, id });
		return await until(reply => reply.type === "response" && reply.id === id);
	};
	/** Sends a prompt and waits for its `prompt_result`. */
	const prompt = async (id: string, message: string) => {
		await send({ id, type: "prompt", message });
		return await until(frame => frame.type === "prompt_result" && frame.id === id);
	};
	const sessionId = async () =>
		((await command(`state-${frames.length}`, { type: "get_state" })).data as Frame).sessionId;
	const ends = (captureId: string) =>
		frames.filter(frame => frame.type === "dictation_end" && frame.captureId === captureId);
	const stoppedState = async () => await Bun.file(path.join(dir, "dictation-stopped.json")).json();
	await until(frame => frame.type === "ready");
	return {
		child,
		dir,
		frames,
		receive,
		until,
		send,
		command,
		prompt,
		sessionId,
		ends,
		stoppedState,
		async [Symbol.asyncDispose]() {
			child.kill();
			await child.exited;
			await stderr;
			await removeWithRetries(dir);
		},
	};
}

const ok = (data?: unknown) => ({ success: true, ...(data === undefined ? {} : { data }) });
const failed = (error?: string) => ({ success: false, ...(error ? { error } : {}) });
const start = (captureId: string) => ({ type: "dictation_start", captureId });
const startClient = (captureId: string) => ({ type: "dictation_start_client", captureId });
const STOP = { type: "dictation_stop" };
const BLOCKED = "Session is changing or shutting down";

describe("dictation over RPC", () => {
	test("disabled native speech input rejects dictation without starting a capture", async () => {
		await using h = await rpcHarness({ disabled: true });
		expect(await h.command("start", start("disabled"))).toMatchObject({ ...failed(), command: "dictation_start" });
		expect(h.frames.some(frame => String(frame.type).startsWith("dictation_"))).toBe(false);
		expect(await h.command("stop", STOP)).toMatchObject(ok({ text: "" }));
	}, 60_000);

	test("wire commands are exclusive with live, previews bypass filters, and EOF closes the microphone", async () => {
		await using h = await rpcHarness();
		expect(await h.command("filter", { type: "set_event_filter", events: [] })).toMatchObject(ok());
		expect(await h.command("live", { type: "live_start" })).toMatchObject(ok());
		expect(await h.command("blocked", start("a"))).toMatchObject(failed());
		expect(await h.command("blocked-client", startClient("b"))).toMatchObject(failed());
		await h.command("live-stop", { type: "live_stop" });
		expect(await h.command("start", start("a"))).toMatchObject(ok());
		expect(await h.command("live-blocked", { type: "live_start" })).toMatchObject(failed());
		expect(await h.command("stop", STOP)).toMatchObject(ok({ text: "hello world" }));
		expect(h.frames.filter(frame => frame.type === "dictation_transcript")).toEqual([
			transcript("a", "hello"),
			transcript("a", "hello world"),
		]);
		expect(h.frames.filter(frame => frame.type === "dictation_levels")).toEqual([level("a", 0.25)]);
		expect(h.ends("a")).toEqual([end("a", "hello world")]);
		await h.command("session-capture", start("session-change"));
		expect(await h.command("new-session", { type: "new_session" })).toMatchObject(ok());
		expect(h.ends("session-change")).toEqual([end("session-change", "hello world")]);
		await h.command("start-again", start("b"));
		await h.child.stdin.end();
		expect(await h.child.exited).toBe(0);
		expect(await h.stoppedState()).toEqual({ state: "recording" });
	}, 60_000);

	test("an extension session change flushes and releases dictation before completing", async () => {
		await using h = await rpcHarness();
		const before = await h.sessionId();
		await h.command("start", start("extension"));
		const result = await h.prompt("change", "/dictation-new-session");
		expect(result).toMatchObject({ status: "completed", agentInvoked: false });
		const endIndex = h.frames.findIndex(frame => frame.type === "dictation_end" && frame.captureId === "extension");
		expect(endIndex).toBeGreaterThanOrEqual(0);
		expect(endIndex).toBeLessThan(h.frames.indexOf(result));
		expect(h.frames[endIndex]).toEqual(end("extension", "hello world"));
		expect(await h.stoppedState()).toEqual({ state: "idle" });
		const after = await h.sessionId();
		expect(typeof after).toBe("string");
		expect(after).not.toBe(before);
	}, 60_000);

	test.each([
		"new_session",
		"switch_session",
		"branch",
		"fork",
		"open_session",
		"extension-new",
		"extension-switch",
		"extension-reload",
	] as const)(
		"%s completes after a dictation flush error",
		async route => {
			await using h = await rpcHarness({ fail: true });
			// Persist a real conversation so switch, branch, fork and reload have a source to reopen.
			expect(await h.prompt("seed", "A conversation to retain")).toMatchObject({ status: "completed" });
			const original = (await h.command("original", { type: "get_state" })).data as Frame;
			const branches = (await h.command("branches", { type: "get_branch_messages" })).data as {
				messages: { entryId: string }[];
			};
			const switching = route === "switch_session" || route === "extension-switch";
			if (switching) {
				expect(await h.command("prepare", { type: "new_session" })).toMatchObject(ok({ cancelled: false }));
			}
			const before = await h.sessionId();
			await fs.rm(path.join(h.dir, "session-switch.json"), { force: true });
			expect(await h.command("start-error", start("failed-flush"))).toMatchObject(ok());

			const extensionMessages = {
				"extension-new": "/dictation-new-session",
				"extension-switch": `/dictation-switch-session ${original.sessionFile}`,
				"extension-reload": "/dictation-reload-session",
			};
			if (route in extensionMessages) {
				const message = extensionMessages[route as keyof typeof extensionMessages];
				expect(await h.prompt("change", message)).toMatchObject({ status: "completed", agentInvoked: false });
			} else {
				const command: Frame = { type: route };
				if (route === "switch_session") command.sessionPath = original.sessionFile;
				if (route === "branch") command.entryId = branches.messages[0]?.entryId;
				if (route === "open_session") {
					command.sessionDir = path.join(h.dir, "other-sessions");
					await fs.mkdir(command.sessionDir as string);
				}
				expect(await h.command("change", command)).toMatchObject(ok({ cancelled: false }));
			}

			const after = await h.sessionId();
			if (route === "extension-reload") {
				expect(after).toBe(before);
				expect(await Bun.file(path.join(h.dir, "session-switch.json")).json()).toEqual({
					reason: "resume",
					sessionId: before,
				});
			} else {
				expect(after).not.toBe(before);
				if (switching) expect(after).toBe(original.sessionId);
			}
			expect(await h.stoppedState()).toEqual({ state: "idle" });
			expect(await h.command("start-after-error", start("next"))).toMatchObject(ok());
			expect(h.ends("failed-flush")).toEqual([end("failed-flush", "hello", "recognizer failed")]);
		},
		60_000,
	);

	test("client source streams PCM through dictation_audio to the capture", async () => {
		await using h = await rpcHarness();
		expect(await h.command("start", startClient("client"))).toMatchObject(ok());
		const audio = async (id: string, data: string) =>
			await h.command(id, { type: "dictation_audio", captureId: "client", data });
		expect(await audio("audio-1", pcmBase64(Int16Array.from([0, 16384])))).toMatchObject(ok());
		expect(await audio("audio-2", pcmBase64(Int16Array.from([-32768])))).toMatchObject(ok());
		expect(await audio("bad-base64", "not base64!")).toMatchObject(failed("Dictation audio must be base64"));
		expect(await audio("bad-pcm", "AQID")).toMatchObject(failed("Dictation audio must be 16-bit PCM"));
		expect(await h.command("stop", STOP)).toMatchObject(ok({ text: "streamed 3" }));
		expect(h.frames.filter(frame => frame.type === "dictation_transcript")).toEqual([
			transcript("client", "streamed 2"),
			transcript("client", "streamed 3"),
		]);
		expect(h.ends("client")).toEqual([end("client", "streamed 3")]);
		expect(await audio("late-audio", "AAAA")).toMatchObject(failed("No dictation capture client"));
	}, 60_000);

	test("explicit dictation stop reports a failed flush while releasing the capture", async () => {
		await using h = await rpcHarness({ fail: true });
		await h.command("start", start("direct"));
		expect(await h.command("stop", STOP)).toMatchObject(failed("recognizer failed"));
		expect(h.ends("direct")).toEqual([end("direct", "hello", "recognizer failed")]);
		expect(await h.stoppedState()).toEqual({ state: "idle" });
		expect(await h.command("restart", start("next"))).toMatchObject(ok());
	}, 60_000);

	test("a failed microphone cleanup still vetoes a session change", async () => {
		await using h = await rpcHarness({ fail: true, failDispose: true });
		const before = await h.sessionId();
		await h.command("start", start("stuck"));
		expect(await h.command("change", { type: "new_session" })).toMatchObject(failed("microphone cleanup failed"));
		expect(await h.sessionId()).toBe(before);
		expect(await h.command("blocked", start("next"))).toMatchObject(failed());
		expect(await h.command("blocked-live", { type: "live_start" })).toMatchObject(failed());
	}, 60_000);

	test("nested extension transitions keep voice starts blocked until the outer change completes", async () => {
		await using h = await rpcHarness();
		await h.send({ id: "change", type: "prompt", message: "/dictation-nested-session" });
		const request = await h.until(frame => frame.type === "extension_ui_request" && frame.method === "confirm");
		expect(await h.command("blocked-dictation", start("blocked"))).toMatchObject(failed(BLOCKED));
		expect(await h.command("blocked-live", { type: "live_start" })).toMatchObject(failed(BLOCKED));
		await h.send({ type: "extension_ui_response", id: request.id, confirmed: true });
		const result = await h.until(frame => frame.type === "prompt_result" && frame.id === "change");
		expect(result).toMatchObject({ status: "completed", agentInvoked: false });
		expect(await h.command("after", start("after"))).toMatchObject(ok());
		await h.command("stop", STOP);
	}, 60_000);

	test("typed client sends commands and dispatches subscribed frames", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-dictation-client-"));
		using client = new RpcClient({
			command: [process.execPath, LIVE_AGENT],
			cwd: dir,
			env: { PI_CODING_AGENT_DIR: dir, PI_NO_TITLE: "1", RPC_SLOW_DICTATION: "" },
		});
		try {
			const frames: RpcDictationFrame[] = [];
			const unsubscribe = client.onDictation(frame => frames.push(frame));
			await client.start();
			await client.dictationStart("client");
			expect(await client.dictationStop()).toEqual({ text: "hello world" });
			expect(frames).toContainEqual(transcript("client", "hello"));
			expect(frames).toContainEqual(level("client", 0.25));
			expect(frames).toContainEqual(end("client", "hello world"));
			unsubscribe();
			const count = frames.length;
			await client.dictationStart("unsubscribed");
			await client.dictationStop();
			expect(frames).toHaveLength(count);
		} finally {
			await client.stop();
			await removeWithRetries(dir);
		}
	}, 60_000);

	test("stop overtakes a pending start and responds only after cancellation", async () => {
		await using h = await rpcHarness({ slow: true });
		await h.send({ id: "start", ...start("slow") });
		await h.until(frame => frame.type === "dictation_state");
		await h.send({ id: "stop", ...STOP });
		const replies = new Map<unknown, Frame>();
		while (replies.size < 2) {
			const frame = await h.receive();
			if (frame.type === "response") replies.set(frame.id, frame);
		}
		expect(replies.get("start")).toMatchObject({ success: false, error: expect.stringContaining("cancelled") });
		expect(replies.get("stop")).toMatchObject(ok({ text: "" }));
		expect(h.ends("slow")).toEqual([end("slow", "")]);
		expect(await h.stoppedState()).toEqual({ state: "idle" });
	}, 60_000);
});
