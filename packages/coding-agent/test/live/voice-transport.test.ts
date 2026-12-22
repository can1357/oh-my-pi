import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import type { LiveServerEvent } from "@oh-my-pi/pi-coding-agent/live/protocol";
import type { LiveRoute } from "@oh-my-pi/pi-coding-agent/live/routes";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import { VoiceTransport } from "@oh-my-pi/pi-coding-agent/live/voice-transport";
import * as natives from "@oh-my-pi/pi-natives";

const ISOLATED_ENV = ["STENCIL_API_KEY", "STENCIL_CLOUD_URL", "TERN_PANE", "TERN_PANE_SOCKET"];
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
	savedEnv = Object.fromEntries(ISOLATED_ENV.map(name => [name, process.env[name]]));
	for (const name of ISOLATED_ENV) delete process.env[name];
});

afterEach(() => {
	vi.restoreAllMocks();
	for (const name in savedEnv) {
		const value = savedEnv[name];
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

type CloudEvent = Record<string, unknown> & { type: string };

/** The host's microphone and speaker, replaced by a recorder; `speak` sends one microphone packet. */
function stubAudio() {
	const audio = {
		opened: 0,
		closed: 0,
		muted: [] as boolean[],
		played: [] as number[][],
		speak: (_packet: Uint8Array): void => {},
		emitMute: (_muted: boolean): void => {},
	};
	const spy = vi.spyOn(natives, "LiveSocketAudio") as unknown as {
		mockImplementation(
			implementation: (
				onPacket: (error: null, packet: Uint8Array) => void,
				onLevels: unknown,
				onFailure: unknown,
				onMute: (error: null, muted: boolean) => void,
			) => object,
		): void;
	};
	spy.mockImplementation(function (onPacket, _onLevels, _onFailure, onMute) {
		audio.speak = packet => onPacket(null, packet);
		audio.emitMute = muted => onMute(null, muted);
		return {
			open: async () => {
				audio.opened += 1;
			},
			play: (packet: Uint8Array) => void audio.played.push([...packet]),
			clear: () => 0,
			queuedMs: 0,
			setMuted: (muted: boolean) => void audio.muted.push(muted),
			close: async () => {
				audio.closed += 1;
			},
		};
	});
	return audio;
}

/** A local Stencil Cloud `/v1/realtime`: it opens the session, accepts its settings, then hands events to `onEvent`. */
function voiceCloud(onEvent: (event: CloudEvent, socket: Bun.ServerWebSocket<undefined>) => void = () => {}) {
	const upgrades: Request[] = [];
	const received: CloudEvent[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request, srv) {
			if (new URL(request.url).pathname === "/v1/realtime" && srv.upgrade(request)) {
				upgrades.push(request);
				return undefined;
			}
			return new Response("not found", { status: 404 });
		},
		websocket: {
			open(socket) {
				socket.send(JSON.stringify({ type: "session.created", session: { id: "call_1" } }));
			},
			message(socket, data) {
				const event = JSON.parse(String(data)) as CloudEvent;
				received.push(event);
				if (event.type === "session.update") {
					socket.send(JSON.stringify({ type: "session.updated", session: { id: "call_1" } }));
				}
				onEvent(event, socket);
			},
		},
	});
	process.env.STENCIL_CLOUD_URL = `http://127.0.0.1:${server.port}`;
	process.env.STENCIL_API_KEY = "stencil-test-key";
	return { server, upgrades, received };
}

function voiceTransport(onEvent: (event: LiveServerEvent) => void = () => {}): VoiceTransport {
	return new VoiceTransport({
		authStorage: {} as AuthStorage,
		sessionId: "s1",
		instructions: "Be brief.",
		voice: "Orion",
		callbacks: { onEvent, onLevels: () => {} },
	});
}

describe("voice transport on Stencil Cloud", () => {
	test("carries the audio both ways as Opus packets on one configured socket", async () => {
		const audio = stubAudio();
		const heard = Promise.withResolvers<void>();
		const cloud = voiceCloud((event, socket) => {
			if (event.type !== "input_audio_buffer.append") return;
			socket.send(
				JSON.stringify({
					type: "response.output_audio.delta",
					item_id: "a1",
					delta: Buffer.from([9, 8]).toString("base64"),
				}),
			);
			socket.send(JSON.stringify({ type: "response.done", usage: { billable_audio_seconds: 7 } }));
			socket.send(
				JSON.stringify({ type: "conversation.item.input_audio_transcription.completed", transcript: "Hello." }),
			);
		});
		const transport = voiceTransport(event => {
			if (event.type === "turn.done") heard.resolve();
		});
		try {
			await transport.connect();
			const upgrade = cloud.upgrades[0]!;
			expect(new URL(upgrade.url).searchParams.get("model")).toBe("xai/grok-voice-3.0");
			expect(upgrade.headers.get("authorization")).toBe("Bearer stencil-test-key");
			expect(cloud.received[0]).toMatchObject({
				type: "session.update",
				session: { voice: "orion", audio: { input: { format: { type: "audio/opus" } } } },
			});
			expect(transport.usage).toBeUndefined();

			audio.speak(Uint8Array.of(1, 2, 3));
			await heard.promise;
			expect(cloud.received[1]).toEqual({ type: "input_audio_buffer.append", audio: "AQID" });
			expect(audio.played).toEqual([[9, 8]]);
			await transport.setMuted(true);
			expect(audio.muted).toEqual([true]);

			await transport.close();
			expect(transport.usage).toEqual({ usage: { seconds: 7 }, final: true });
			expect(audio.closed).toBe(1);
		} finally {
			await transport.close();
			await cloud.server.stop(true);
		}
	});

	test("a call Cloud ends says why", async () => {
		const audio = stubAudio();
		const failed = Promise.withResolvers<LiveServerEvent>();
		const cloud = voiceCloud((event, socket) => {
			if (event.type !== "input_audio_buffer.append") return;
			socket.send(
				JSON.stringify({ type: "error", error: { code: "plan_limit", message: "The 5h limit is used up." } }),
			);
			socket.close(1008, "plan_limit");
		});
		const transport = voiceTransport(event => {
			if (event.type === "error") failed.resolve(event);
		});
		try {
			await transport.connect();
			audio.speak(Uint8Array.of(1));
			expect(await failed.promise).toEqual({
				type: "error",
				message: "Stencil live (plan_limit): The 5h limit is used up.",
			});
		} finally {
			await transport.close();
			await cloud.server.stop(true);
		}
	});

	test("a refused call rejects with the refusal and releases the microphone", async () => {
		const audio = stubAudio();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("{}", { status: 402 }),
		});
		process.env.STENCIL_CLOUD_URL = `http://127.0.0.1:${server.port}`;
		process.env.STENCIL_API_KEY = "stencil-test-key";
		try {
			await expect(voiceTransport().connect()).rejects.toThrow("live calls need an active omp pass");
			expect(audio.closed).toBe(1);
		} finally {
			await server.stop(true);
		}
	});
});

/** A controller on Stencil Cloud with `live.model` set to Grok Voice. */
function voiceController(route?: LiveRoute, onPhase?: (phase: string) => void) {
	const session = {
		modelRegistry: { authStorage: {} },
		model: { provider: "stencil" },
		settings: Settings.isolated({ "live.provider": "stencil", "live.model": "xai/grok-voice-3.0" }),
		sessionId: "s1",
		messages: [],
		isStreaming: false,
		isRunActive: false,
		sessionManager: { appendCustomEntry: () => "" },
		subscribe: () => () => {},
	} as unknown as LiveSessionControllerOptions["session"];
	return new LiveSessionController({
		session,
		extractAssistantText: () => "",
		route,
		hostDevices: () => ({ inputs: [], outputs: [] }),
		remoteAudio: {
			state: () => ({ endpoints: [{ id: "phone", label: "Phone" }], active: "phone" }),
		} as unknown as LiveSessionControllerOptions["remoteAudio"],
		callbacks: {
			onPhase: phase => onPhase?.(phase),
			onLevels: () => {},
			onTranscript: () => {},
			onTerminal: () => {},
		},
	});
}

describe("live.model on Grok Voice", () => {
	test("runs the call on the host's audio even while a remote viewer is active", async () => {
		const audio = stubAudio();
		const cloud = voiceCloud();
		const controller = voiceController();
		try {
			await controller.start();
			expect(controller.route?.kind).toBe("host");
			expect(audio.opened).toBe(1);
			expect(cloud.upgrades).toHaveLength(1);
			await expect(controller.switchRoute({ kind: "remote", endpoint: "phone", label: "Phone" })).rejects.toThrow(
				"live.model",
			);
			expect(audio.closed).toBe(0);
		} finally {
			await controller.stop();
			await cloud.server.stop(true);
		}
	});

	test("switches to GPT-Live and back, one service holding the microphone at a time", async () => {
		const audio = stubAudio();
		const cloud = voiceCloud();
		const webrtc: { provider?: string; open: boolean }[] = [];
		const spy = vi.spyOn(liveTransport, "LiveTransport") as unknown as {
			mockImplementation(implementation: (options: liveTransport.LiveTransportOptions) => object): void;
		};
		spy.mockImplementation(function (options) {
			const call = { provider: options.provider, open: false };
			webrtc.push(call);
			return {
				connect: async () => {
					expect(audio.closed).toBe(audio.opened);
					call.open = true;
				},
				close: async () => void (call.open = false),
			};
		});
		const controller = voiceController();
		try {
			await controller.start();
			await controller.switchModel("openai/gpt-live-1.1");
			expect(controller.voiceModel).toBe("openai/gpt-live-1.1");
			expect(webrtc).toEqual([{ provider: "stencil", open: true }]);

			await controller.switchModel("xai/grok-voice-3.0");
			expect(webrtc[0]?.open).toBe(false);
			expect(cloud.upgrades).toHaveLength(2);
			expect([audio.opened, audio.closed]).toEqual([2, 1]);
		} finally {
			await controller.stop();
			await cloud.server.stop(true);
		}
	});

	test("refuses a call asked for on a remote viewer", async () => {
		stubAudio();
		const controller = voiceController({ kind: "remote", endpoint: "phone", label: "Phone" });
		await expect(controller.start()).rejects.toThrow("live.model");
	});

	test("a hardware mute gesture updates controller state, phase, and callbacks", async () => {
		const audio = stubAudio();
		const cloud = voiceCloud();
		const phases: string[] = [];
		const controller = voiceController(undefined, phase => phases.push(phase));
		try {
			await controller.start();
			expect(controller.muted).toBe(false);
			audio.emitMute(true);
			expect(controller.muted).toBe(true);
			expect(controller.phase).toBe("muted");
			expect(phases.at(-1)).toBe("muted");
			audio.emitMute(false);
			expect(controller.muted).toBe(false);
			expect(controller.phase).toBe("listening");
			expect(phases.at(-1)).toBe("listening");
		} finally {
			await controller.stop();
			await cloud.server.stop(true);
		}
	});
});
