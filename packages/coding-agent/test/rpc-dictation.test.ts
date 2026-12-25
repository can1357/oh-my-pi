import { afterEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as transcription from "@oh-my-pi/pi-ai/transcription";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as daemonClient from "@oh-my-pi/pi-coding-agent/daemon/client";
import {
	decodeMessage,
	encodeMessage,
	FrameDecoder,
	SPEECH_MODULE_KIND,
} from "@oh-my-pi/pi-coding-agent/daemon/modules/speech-frames";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { RpcDictationBridge, type RpcDictationController } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-dictation";
import { RpcFrameDecoder, RpcFrameEncoder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import type { RpcDictationFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { STTController, type SttCallbacks, type SttState, type SttTarget } from "@oh-my-pi/pi-coding-agent/stt";
import * as asr from "@oh-my-pi/pi-coding-agent/stt/asr-client";
import type { SttWorkerInbound, SttWorkerOutbound } from "@oh-my-pi/pi-coding-agent/stt/asr-protocol";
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
	const controller = new STTController(openMic, { settings, registry, getSessionId: () => session.sessionId });
	return { ...harness(controller, session), model, registry };
}

/** Puts `receive` in place of the daemon's speech worker; returns the function that sends its replies. */
function fakeSpeechWorker(receive: (message: SttWorkerInbound) => void): (reply: SttWorkerOutbound) => void {
	let deliver!: (data: Uint8Array) => void;
	const decoder = new FrameDecoder();
	const tunnel: DaemonTunnel = {
		unit: {
			id: "speech",
			kind: SPEECH_MODULE_KIND,
			scope: GLOBAL_SCOPE,
			key: "stt",
			label: "stt worker",
			generation: "1",
			state: "running",
			pids: [],
			createdAt: 0,
			startedAt: 0,
			restartCount: 0,
			outputBytes: 0,
			leases: 1,
			policy: { hold: "leases", idleMs: 0, onIdle: "flush-stop", restart: "no", survive: "none" },
			supervised: true,
		},
		send: data => {
			if (typeof data === "string") throw new Error("speech frames are binary");
			decoder.push(data, frame => receive(decodeMessage(frame)));
			return true;
		},
		drained: async () => {},
		start: onData => {
			deliver = onData;
		},
		close: () => {},
		ref: () => {},
		unref: () => {},
	};
	const unused = async (): Promise<never> => {
		throw new Error("unused by the speech fixture");
	};
	const noSubscription = () => () => {};
	const daemon: DaemonClient = {
		welcome: { v: 1, daemon: { pid: process.pid, build: "test", startedAt: 0 }, caps: { [SPEECH_MODULE_KIND]: 1 } },
		request: unused,
		open: async () => ({ unit: tunnel.unit, lease: "speech-lease", created: true }),
		release: async () => {},
		call: unused,
		attach: async () => tunnel,
		onCompletion: noSubscription,
		onNotify: noSubscription,
		onUnit: noSubscription,
		onReconnect: noSubscription,
		close: () => {},
	};
	vi.spyOn(daemonClient, "daemonClient").mockResolvedValue(daemon);
	return reply => deliver(encodeMessage(reply));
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

afterEach(async () => {
	vi.restoreAllMocks();
	// Drops a connection to `fakeSpeechWorker`, also when its test failed.
	await asr.sttClient.terminate();
});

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

	test("streaming STT frames time every word, or none when a segment's times are missing", async () => {
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue();
		let now = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const started = Promise.withResolvers<string>();
		const reply = fakeSpeechWorker(message => {
			if (message.type === "stream_start") started.resolve(message.id);
			if (message.type !== "stream_stop") return;
			// Decoding the rest takes 700 ms in which no audio arrives.
			now += 700;
			const words = [
				{ text: "wide", from: 210 },
				{ text: "world", from: 300 },
			];
			reply({ type: "segment", id: message.id, index: 1, text: "wide  world", words });
			reply({ type: "stream_done", id: message.id, text: "hello wide world" });
		});
		let audio!: (error: Error | null, samples: Float32Array) => void;
		const openMic = async (onAudio: typeof audio) => {
			audio = onAudio;
			return { stop: () => {} };
		};
		const { bridge, frames } = sttHarness("local", "whisper-base", "unused", openMic);
		await bridge.start("timed");
		const id = await started.promise;
		// Three 100 ms chunks: the second is delivered on time, the others 40 and 50 ms late.
		for (const at of [5140, 5200, 5350]) {
			now = at;
			audio(null, new Float32Array(1600));
		}
		reply({ type: "partial", id, text: "hell", words: [{ text: "hell", from: 50 }] });
		reply({ type: "segment", id, index: 0, text: "hello", words: [{ text: "hello", from: 40 }] });
		reply({ type: "partial", id, text: "untimed" });
		reply({ type: "partial", id, text: "wide", words: [{ text: "white", from: 210 }] });
		await bridge.stop();
		expect(frames.filter(frame => frame.type === "dictation_transcript" || frame.type === "dictation_end")).toEqual([
			{ ...transcript("timed", "hell"), words: [{ text: "hell", from: 50 }], elapsed: 350 },
			{ ...transcript("timed", "hello"), words: [{ text: "hello", from: 40 }], elapsed: 350 },
			transcript("timed", "hello untimed"),
			transcript("timed", "hello wide"),
			{
				...transcript("timed", "hello wide world"),
				words: [
					{ text: "hello", from: 40 },
					{ text: "wide", from: 210 },
					{ text: "world", from: 300 },
				],
				elapsed: 1050,
			},
			{
				...end("timed", "hello wide world"),
				words: [
					{ text: "hello", from: 40 },
					{ text: "wide", from: 210 },
					{ text: "world", from: 300 },
				],
				elapsed: 1050,
			},
		]);
		// Absent, not `undefined`: an old client gets the frame it always got.
		expect(Object.keys(frames.find(frame => "text" in frame && frame.text === "hello untimed")!)).toEqual([
			"type",
			"captureId",
			"text",
		]);
	});

	test("publishes corrected word times when a commit keeps the preview's text, but not a newer `elapsed` alone", async () => {
		let now = 1000;
		vi.spyOn(performance, "now").mockImplementation(() => now);
		const { bridge, frames, controller } = harness(new FakeController());
		await bridge.start("c");
		controller.callbacks.onAudio?.(100);
		const preview = [
			{ text: "hello", from: 3740 },
			{ text: "world", from: 4300 },
		];
		const final = [
			{ text: "hello", from: 3000 },
			{ text: "world", from: 3560 },
		];
		controller.target.setVolatileText("hello world", preview);
		now += 50;
		controller.target.setVolatileText("hello world", structuredClone(preview));
		now += 50;
		controller.target.commitVolatileText("hello world", final);
		expect(frames.filter(frame => frame.type === "dictation_transcript")).toEqual([
			{ ...transcript("c", "hello world"), words: preview, elapsed: 100 },
			{ ...transcript("c", "hello world"), words: final, elapsed: 200 },
		]);
		await bridge.stop();
	});

	test("a v1 frame too large with its word times keeps its text and drops them; v2 delivers them", async () => {
		const { bridge, frames, controller } = harness(new FakeController());
		await bridge.start("long");
		controller.callbacks.onAudio?.(100);
		const words = Array.from({ length: 40_000 }, (_, i) => ({ text: "word", from: i * 500 }));
		const text = words.map(word => word.text).join(" ");
		controller.target.commitVolatileText(text, words);
		controller.callbacks.showWarning("microphone disconnected");
		await bridge.stop().catch(() => {});
		const sent = frames.filter(frame => frame.type === "dictation_transcript" || frame.type === "dictation_end");
		expect(sent.map(frame => frame.words?.length)).toEqual([40_000, 40_000]);

		const v1 = new RpcFrameEncoder();
		expect(sent.map(frame => JSON.parse(v1.encode(frame)))).toEqual([
			transcript("long", text),
			end("long", text, "microphone disconnected"),
		]);
		const v2 = new RpcFrameEncoder();
		v2.setProtocolVersion(2);
		const decoder = new RpcFrameDecoder();
		const received = sent.flatMap(frame =>
			v2
				.encode(frame)
				.trimEnd()
				.split("\n")
				.flatMap(line => decoder.push(JSON.parse(line)) ?? []),
		);
		expect(received).toEqual(sent);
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
