import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { OPENAI_HEADERS } from "@oh-my-pi/pi-catalog/wire/codex";
import * as natives from "@oh-my-pi/pi-natives";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import { buildLiveSessionUpdate, buildSessionStateUpdate } from "@oh-my-pi/pi-coding-agent/live/protocol";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import {
	buildLiveSidebandUrl,
	type LiveEndpoint,
	LiveTransport,
	type LiveTransportOptions,
	liveEndpointCallsUrl,
	liveEndpointSidebandUrl,
	parseLiveEndpointCallId,
	resolveLiveEndpoint,
} from "@oh-my-pi/pi-coding-agent/live/transport";

/** Headers only Codex calls carry besides {@link OPENAI_HEADERS}; a custom endpoint must never see any. */
const CODEX_ONLY_HEADERS = ["x-oai-attestation", "openai-alpha", "x-session-id", "voice-session-id"];

/** Auth storage that fails the test if a custom-endpoint call asks for a Codex login. */
const noCodexLogin = {
	oauth: {
		access: () => {
			throw new Error("a custom live endpoint must not use Codex OAuth");
		},
	},
} as unknown as AuthStorage;

const callbacks = { onEvent: () => {}, onLevels: () => {} };

/** A local OpenAI Realtime WebRTC-shaped server recording what it receives. */
function realtimeServer(
	onMessage?: (type: string, send: (event: object) => void, close: () => void) => void,
	onUpgrade?: () => void,
) {
	const calls: Request[] = [];
	const offers: string[] = [];
	const upgrades: Request[] = [];
	const message = Promise.withResolvers<string>();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request, srv) {
			const url = new URL(request.url);
			if (request.method === "POST" && url.pathname === "/v1/realtime/calls") {
				calls.push(request);
				offers.push(await request.text());
				return new Response("v=0 answer", { status: 201, headers: { Location: "/v1/realtime/calls/rtc_local" } });
			}
			if (url.pathname === "/v1/realtime") {
				onUpgrade?.();
				if (srv.upgrade(request)) {
					upgrades.push(request);
					return undefined;
				}
			}
			return new Response("not found", { status: 404 });
		},
		websocket: {
			message(socket, data) {
				message.resolve(String(data));
				onMessage?.(
					JSON.parse(String(data)).type,
					event => socket.send(JSON.stringify(event)),
					() => socket.close(),
				);
			},
		},
	});
	return { server, calls, offers, upgrades, firstMessage: message.promise };
}

function endpointTransport(
	endpoint: LiveEndpoint,
	options: Partial<Pick<LiveTransportOptions, "callbacks" | "signal">> = {},
): LiveTransport {
	return new LiveTransport({
		authStorage: noCodexLogin,
		endpoint,
		sessionId: "s1",
		instructions: "Be brief.",
		voice: "marin",
		sdpOffer: "v=0 offer",
		callbacks,
		...options,
	});
}

function expectNoCodexHeaders(request: Request): void {
	for (const name of CODEX_ONLY_HEADERS) expect(request.headers.has(name)).toBe(false);
	for (const key in OPENAI_HEADERS) {
		expect(request.headers.has(OPENAI_HEADERS[key as keyof typeof OPENAI_HEADERS])).toBe(false);
	}
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("live endpoint URLs", () => {
	test("hangs the realtime paths off the base, with or without a trailing slash", () => {
		for (const base of ["http://127.0.0.1:8080/v1", "http://127.0.0.1:8080/v1/"]) {
			expect(liveEndpointCallsUrl(base)).toBe("http://127.0.0.1:8080/v1/realtime/calls");
			expect(liveEndpointSidebandUrl(base, "rtc_1")).toBe("ws://127.0.0.1:8080/v1/realtime?call_id=rtc_1");
		}
	});

	test("maps https to wss and keeps the base's query", () => {
		expect(liveEndpointSidebandUrl("https://voice.example.com", "abc")).toBe(
			"wss://voice.example.com/realtime?call_id=abc",
		);
		expect(liveEndpointCallsUrl("https://voice.example.com/openai?api-version=1")).toBe(
			"https://voice.example.com/openai/realtime/calls?api-version=1",
		);
		expect(liveEndpointSidebandUrl("https://voice.example.com/openai?api-version=1", "a b")).toBe(
			"wss://voice.example.com/openai/realtime?api-version=1&call_id=a+b",
		);
	});

	test("takes the call ID from the Location header's last path segment", () => {
		expect(parseLiveEndpointCallId("/v1/realtime/calls/rtc_abc")).toBe("rtc_abc");
		expect(parseLiveEndpointCallId("http://127.0.0.1:8080/v1/realtime/calls/call-9/?x=1")).toBe("call-9");
		expect(parseLiveEndpointCallId(null)).toBeUndefined();
		expect(parseLiveEndpointCallId("/")).toBeUndefined();
	});

	test("leaves the Codex sideband URL unchanged", () => {
		expect(buildLiveSidebandUrl("rtc_1")).toBe("wss://api.openai.com/v1/live/rtc_1");
	});
});

describe("live endpoint credentials", () => {
	test("resolves live.apiKey like other configured secrets", async () => {
		expect(await resolveLiveEndpoint(Settings.isolated())).toBeUndefined();
		expect(await resolveLiveEndpoint(Settings.isolated({ "live.endpoint": "  " }))).toBeUndefined();
		process.env.OMP_LIVE_ENDPOINT_TEST_KEY = "from-env";
		try {
			const settings = Settings.isolated({
				"live.endpoint": " http://127.0.0.1:8080/v1 ",
				"live.apiKey": "OMP_LIVE_ENDPOINT_TEST_KEY",
			});
			expect(await resolveLiveEndpoint(settings)).toEqual({
				baseUrl: "http://127.0.0.1:8080/v1",
				apiKey: "from-env",
			});
		} finally {
			delete process.env.OMP_LIVE_ENDPOINT_TEST_KEY;
		}
		const literal = Settings.isolated({ "live.endpoint": "http://127.0.0.1:8080/v1", "live.apiKey": "sk-local" });
		expect(await resolveLiveEndpoint(literal)).toEqual({ baseUrl: "http://127.0.0.1:8080/v1", apiKey: "sk-local" });
	});
});

describe("live sideband usage", () => {
	test.each(["final", "timeout", "disconnect", "error", "abort"] as const)(
		"retains the right cumulative snapshot on %s",
		async ending => {
			const seen = Promise.withResolvers<void>();
			const requestedClose = Promise.withResolvers<void>();
			const abort = new AbortController();
			const local = realtimeServer((type, send, close) => {
				if (type === "session.update") {
					send({ type: "session.usage.updated", usage: { seconds: 6, active_seconds: 6 } });
					send({ type: "session.usage.updated", usage: { seconds: 10 } });
					send({ type: "session.started", session: { id: "local" } });
				} else if (type === "session.close") {
					requestedClose.resolve();
					switch (ending) {
						case "final":
							send({ type: "session.closed", usage: { seconds: 12, active_seconds: 9, paused_seconds: 3 } });
							send({ type: "session.usage.updated", usage: { seconds: 14 } });
							break;
						case "disconnect":
							close();
							break;
						case "error":
							send({ type: "error", message: "unsupported command" });
							break;
					}
				}
			});
			const transport = endpointTransport(
				{ baseUrl: `http://127.0.0.1:${local.server.port}/v1/`, apiKey: undefined },
				{
					signal: abort.signal,
					callbacks: {
						...callbacks,
						onEvent: event => {
							if (event.type === "session.started") seen.resolve();
						},
					},
				},
			);
			try {
				await transport.connect();
				await seen.promise;
				expect(transport.usage).toEqual({ usage: { seconds: 10 }, final: false });

				const closing = transport.close(true);
				await requestedClose.promise;
				if (ending === "abort") abort.abort();
				await closing;
				expect(transport.usage).toEqual(
					ending === "final"
						? { usage: { seconds: 12, active_seconds: 9, paused_seconds: 3 }, final: true }
						: { usage: { seconds: 10 }, final: false },
				);
			} finally {
				await transport.close();
				local.server.stop(true);
			}
		},
	);
});

describe("live transport on a custom endpoint", () => {
	test.each(["local-key", undefined])("signals bare SDP and configures the sideband (key=%s)", async apiKey => {
		const local = realtimeServer();
		const transport = endpointTransport({ baseUrl: `http://127.0.0.1:${local.server.port}/v1/`, apiKey });
		try {
			await transport.connect();
			expect(transport.sdpAnswer).toBe("v=0 answer");
			expect(local.offers).toEqual(["v=0 offer"]);
			const [call] = local.calls;
			const [upgrade] = local.upgrades;
			expect(call.headers.get("content-type")).toBe("application/sdp");
			expect(new URL(upgrade.url).searchParams.get("call_id")).toBe("rtc_local");
			for (const request of [call, upgrade]) {
				expect(request.headers.get("authorization")).toBe(apiKey ? `Bearer ${apiKey}` : null);
				expectNoCodexHeaders(request);
			}
			expect(JSON.parse(await local.firstMessage)).toEqual(buildLiveSessionUpdate("Be brief.", { voice: "marin" }));
		} finally {
			await transport.close();
			local.server.stop(true);
		}
	});

	test("refuses a redirect to another origin without sending it the key", async () => {
		const elsewhere = realtimeServer();
		const redirecting = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () =>
				new Response(null, {
					status: 307,
					headers: { Location: `http://127.0.0.1:${elsewhere.server.port}/v1/realtime/calls` },
				}),
		});
		const transport = endpointTransport({ baseUrl: `http://127.0.0.1:${redirecting.port}/v1`, apiKey: "local-key" });
		try {
			await expect(transport.connect()).rejects.toThrow(/redirected \(307\)/);
			expect(elsewhere.calls).toEqual([]);
		} finally {
			await transport.close();
			redirecting.stop(true);
			elsewhere.server.stop(true);
		}
	});

	test("buffers early data-channel events until the sideband connects so listeners can send", async () => {
		let onDataChannelEvent: ((error: Error | null, payload: string) => void) | undefined;
		const peerSpy = vi.spyOn(natives, "LiveWebRtcPeer") as unknown as {
			mockImplementation(implementation: (onEvent: (error: Error | null, payload: string) => void) => object): void;
		};
		peerSpy.mockImplementation(function (onEvent: (error: Error | null, payload: string) => void) {
			onDataChannelEvent = onEvent;
			return {
				createOffer: async () => "v=0 offer",
				acceptAnswer: async () => {},
				waitForOpen: async () => {},
				setMuted: () => {},
				close: async () => {},
				stats: () => ({}),
			};
		});
		const receivedTypes: string[] = [];
		const stateReceived = Promise.withResolvers<void>();
		const local = realtimeServer(
			type => {
				receivedTypes.push(type);
				if (type === "session.state.update") stateReceived.resolve();
			},
			// Simulate oai-events delivering `session.started` while the sideband upgrade is still in flight.
			() => onDataChannelEvent?.(null, JSON.stringify({ type: "session.started", session: { id: "rtc_early" } })),
		);
		let sendError: Error | undefined;
		const transport = new LiveTransport({
			authStorage: noCodexLogin,
			endpoint: { baseUrl: `http://127.0.0.1:${local.server.port}/v1` },
			sessionId: "s1",
			instructions: "Be brief.",
			callbacks: {
				onLevels: () => {},
				onEvent: event => {
					if (event.type === "session.started") {
						void transport.send(buildSessionStateUpdate("agent: idle")).catch(err => {
							sendError = err as Error;
						});
					}
				},
			},
		});
		try {
			await transport.connect();
			await stateReceived.promise;
			expect(sendError).toBeUndefined();
			expect(receivedTypes).toEqual(["session.update", "session.state.update"]);
		} finally {
			await transport.close();
			local.server.stop(true);
		}
	});

	test("delivers control.result and assistant updates queued while LiveSessionController is connecting", async () => {
		let onDataChannelEvent: ((error: Error | null, payload: string) => void) | undefined;
		let emitSessionEvent: ((event: unknown) => void) | undefined;
		const peerSpy = vi.spyOn(natives, "LiveWebRtcPeer") as unknown as {
			mockImplementation(implementation: (onEvent: (error: Error | null, payload: string) => void) => object): void;
		};
		peerSpy.mockImplementation(function (onEvent: (error: Error | null, payload: string) => void) {
			onDataChannelEvent = onEvent;
			return {
				createOffer: async () => "v=0 offer",
				acceptAnswer: async () => {},
				waitForOpen: async () => {},
				setMuted: () => {},
				close: async () => {},
				stats: () => ({}),
			};
		});
		const received: Array<{ type: string; call_id?: string; content?: Array<{ text: string }> }> = [];
		const allReceived = Promise.withResolvers<void>();
		const customServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request, srv) {
				const url = new URL(request.url);
				if (request.method === "POST" && url.pathname === "/v1/realtime/calls") {
					return new Response("v=0 answer", {
						status: 201,
						headers: { Location: "/v1/realtime/calls/rtc_local" },
					});
				}
				if (url.pathname === "/v1/realtime") {
					onDataChannelEvent?.(null, JSON.stringify({ type: "session.started", session: { id: "rtc_early" } }));
					onDataChannelEvent?.(
						null,
						JSON.stringify({ type: "control.requested", call_id: "c_status", action: "status" }),
					);
					emitSessionEvent?.({
						type: "message_end",
						message: {
							role: "assistant",
							content: [{ type: "text", text: "Background check finished." }],
							stopReason: "stop",
							timestamp: 1,
						},
					});
					if (srv.upgrade(request)) return undefined;
				}
				return new Response("not found", { status: 404 });
			},
			websocket: {
				message(_socket, data) {
					const parsed = JSON.parse(String(data)) as {
						type: string;
						call_id?: string;
						content?: Array<{ text: string }>;
					};
					received.push(parsed);
					if (
						received.some(m => m.type === "control.result") &&
						received.some(m => m.type === "session.context.append")
					) {
						allReceived.resolve();
					}
				},
			},
		});
		const ended = Promise.withResolvers<Error | undefined>();
		const controller = new LiveSessionController({
			session: {
				modelRegistry: { authStorage: noCodexLogin },
				model: { provider: "anthropic" },
				settings: Settings.isolated({ "live.endpoint": `http://127.0.0.1:${customServer.port}/v1` }),
				sessionId: "s1",
				messages: [],
				isStreaming: false,
				isRunActive: false,
				peekPendingInvoker: () => undefined,
				sessionManager: { appendCustomEntry: () => "" },
				subscribe: (listener: (event: unknown) => void) => {
					emitSessionEvent = listener;
					return () => {};
				},
				sendCustomMessage: async () => {},
			} as unknown as LiveSessionControllerOptions["session"],
			extractAssistantText: message =>
				message.content
					.filter((part): part is { type: "text"; text: string } => part.type === "text")
					.map(part => part.text)
					.join(""),
			route: { kind: "host" },
			hostDevices: () => ({ inputs: [], outputs: [] }),
			callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: ended.resolve },
		});
		try {
			await controller.start();
			await allReceived.promise;
			// The session config goes first; each queued message follows once.
			expect(received[0]?.type).toBe("session.update");
			expect(
				received
					.slice(1)
					.map(m => m.type)
					.sort(),
			).toEqual(["control.result", "session.context.append", "session.state.update"]);
			expect(received.find(m => m.type === "control.result")?.call_id).toBe("c_status");
			expect(received.find(m => m.type === "session.context.append")?.content?.[0]?.text).toContain(
				"Background check finished.",
			);
			await controller.stop();
			expect(await ended.promise).toBeUndefined();
		} finally {
			await controller.stop();
			customServer.stop(true);
		}
	});
});

describe("live transport without an endpoint", () => {
	test("still signals Codex with the openai-codex login", async () => {
		const providers: string[] = [];
		const authStorage = {
			oauth: {
				access: async (provider: string) => {
					providers.push(provider);
					return undefined;
				},
			},
		} as unknown as AuthStorage;
		const transport = new LiveTransport({
			authStorage,
			sessionId: "s1",
			instructions: "Be brief.",
			voice: "sol",
			sdpOffer: "v=0 offer",
			callbacks,
		});
		await expect(transport.connect()).rejects.toThrow("No Codex OAuth credential is available for a live call.");
		expect(providers).toEqual(["openai-codex"]);
	});
});

describe("live session offline mode", () => {
	function controllerFor(settings: Settings, modelProvider = "anthropic") {
		const endpoints: unknown[] = [];
		const providers: unknown[] = [];
		const usageEntries: object[] = [];
		// bun's spyOn types a class export's implementation as `never`; a plain constructible function suffices.
		const transportSpy = vi.spyOn(liveTransport, "LiveTransport") as unknown as {
			mockImplementation(implementation: (options: LiveTransportOptions) => object): void;
		};
		transportSpy.mockImplementation(function (options: LiveTransportOptions) {
			endpoints.push(options.endpoint);
			providers.push(options.provider);
			return {
				connect: async () => {},
				setMuted: async () => {},
				send: async () => {},
				close: async () => {},
				usage: { usage: { seconds: 23 }, final: false },
				sdpAnswer: "v=0 answer",
			};
		});
		const session = {
			modelRegistry: { authStorage: noCodexLogin },
			model: { provider: modelProvider },
			settings,
			sessionId: "s1",
			messages: [],
			sessionManager: {
				appendCustomEntry: (_type: string, data: { event?: string }) => {
					if (data.event === "usage") usageEntries.push(data);
					return "";
				},
			},
			subscribe: () => () => {},
			sendCustomMessage: async () => {},
		} as unknown as LiveSessionControllerOptions["session"];
		const controller = new LiveSessionController({
			session,
			extractAssistantText: () => "",
			sdpOffer: "v=0 offer",
			callbacks: { onPhase: () => {}, onLevels: () => {}, onTranscript: () => {}, onTerminal: () => {} },
		});
		return { controller, endpoints, providers, usageEntries };
	}

	test("allows an explicitly configured live endpoint", async () => {
		const settings = Settings.isolated({ "models.offline": true, "live.endpoint": "http://127.0.0.1:8080/v1" });
		const { controller, endpoints, usageEntries } = controllerFor(settings);
		await controller.start();
		expect(endpoints).toEqual([{ baseUrl: "http://127.0.0.1:8080/v1" }]);
		await controller.stop();
		expect(usageEntries).toEqual([
			{
				event: "usage",
				callId: expect.any(String),
				mediaIndex: 1,
				provider: "custom",
				usage: { seconds: 23 },
				final: false,
			},
		]);
	});

	test("still requires the live service's session provider without one", async () => {
		const { controller, endpoints } = controllerFor(Settings.isolated({ "models.offline": true }));
		await expect(controller.start()).rejects.toThrow("requires live.endpoint, or the session provider");
		expect(endpoints).toEqual([]);
	});

	test("runs auto on Stencil Cloud for a stencil session, without probing credentials", async () => {
		const { controller, providers, usageEntries } = controllerFor(
			Settings.isolated({ "models.offline": true }),
			"stencil",
		);
		await controller.start();
		expect(providers).toEqual(["stencil"]);
		await controller.stop();
		expect(usageEntries).toEqual([expect.objectContaining({ provider: "stencil", usage: { seconds: 23 } })]);
	});

	test("refuses a forced provider other than the session's", async () => {
		const { controller, endpoints } = controllerFor(
			Settings.isolated({ "models.offline": true, "live.provider": "codex" }),
			"stencil",
		);
		await expect(controller.start()).rejects.toThrow("stencil for Stencil Cloud");
		expect(endpoints).toEqual([]);
	});
});
