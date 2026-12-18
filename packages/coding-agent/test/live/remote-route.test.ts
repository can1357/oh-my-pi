import { afterEach, describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import {
	buildSessionClose,
	type LiveClientMessage,
	type LiveServerEvent,
} from "@oh-my-pi/pi-coding-agent/live/protocol";
import {
	type RemoteAudioEndpoints,
	type RemoteAudioHandlers,
	type RemoteAudioLink,
	type RemoteAudioState,
	TspRemoteAudio,
} from "@oh-my-pi/pi-coding-agent/live/remote-audio";
import {
	defaultLiveRoute,
	type HostAudioDevices,
	type LiveRoute,
	liveDevicePickerItems,
	liveRouteChange,
} from "@oh-my-pi/pi-coding-agent/live/routes";
import { liveModelPickerItems } from "@oh-my-pi/pi-coding-agent/live/models";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import * as voiceTransport from "@oh-my-pi/pi-coding-agent/live/voice-transport";
import type { LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/live/transport";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import {
	USER_TURN_HOLD_MS,
	USER_TURN_MAX_HOLD_MS,
	USER_TURN_STALE_MS,
} from "@oh-my-pi/pi-coding-agent/live/user-turn-gate";
import type { TspEvent, TspQuery, TspReply } from "@oh-my-pi/pi-wire";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const MAC_MIC = { id: "mic-1", name: "MacBook Microphone", isDefault: true };
const USB_MIC = { id: "mic-2", name: "USB Microphone", isDefault: false };
const MAC_SPEAKER = { id: "spk-1", name: "MacBook Speakers", isDefault: true };
const HOST: HostAudioDevices = { inputs: [MAC_MIC, USB_MIC], outputs: [MAC_SPEAKER] };
const HEADLESS: HostAudioDevices = { inputs: [], outputs: [] };
const LAPTOP = { id: "viewer-a", label: "can@macbook" };
const DESKTOP = { id: "viewer-b", label: "can@desktop" };

describe("default live route", () => {
	test("the remote viewer whose user typed last hosts the call", () => {
		expect(defaultLiveRoute({ endpoints: [LAPTOP, DESKTOP], active: DESKTOP.id }, HOST, {})).toEqual({
			kind: "remote",
			endpoint: DESKTOP.id,
			label: DESKTOP.label,
		});
	});

	test("without an active remote viewer the host's devices carry it", () => {
		expect(defaultLiveRoute({ endpoints: [LAPTOP] }, HOST, { inputDevice: USB_MIC.id })).toEqual({
			kind: "host",
			inputDevice: USB_MIC.id,
		});
	});

	test("a host without a microphone uses its only remote viewer", () => {
		expect(defaultLiveRoute({ endpoints: [LAPTOP] }, HEADLESS, {})).toEqual({
			kind: "remote",
			endpoint: LAPTOP.id,
			label: LAPTOP.label,
		});
		expect(defaultLiveRoute({ endpoints: [LAPTOP, DESKTOP] }, HEADLESS, {})).toEqual({ kind: "host" });
	});
});

describe("live voice model picker", () => {
	const offered = (route: LiveRoute, accounts: { codex: boolean; stencil: boolean }) =>
		liveModelPickerItems(route, accounts).map(item => [item.id, item.disabled === undefined]);

	test("offers what the accounts and the route allow", () => {
		expect(offered({ kind: "host" }, { codex: true, stencil: true })).toEqual([
			["gpt-live-1.1-codex", true],
			["openai/gpt-live-1.1", true],
			["xai/grok-voice-3.0", true],
		]);
		expect(offered({ kind: "host" }, { codex: false, stencil: false })).toEqual([
			["openai/gpt-live-1.1", false],
			["xai/grok-voice-3.0", false],
		]);
		const onLaptop: LiveRoute = { kind: "remote", endpoint: LAPTOP.id, label: LAPTOP.label };
		expect(offered(onLaptop, { codex: false, stencil: true })).toEqual([
			["openai/gpt-live-1.1", true],
			["xai/grok-voice-3.0", false],
		]);
	});
});

describe("live device picker", () => {
	const remote: RemoteAudioState = { endpoints: [LAPTOP] };

	test("lists the host's devices with the one in use current, then each remote viewer", () => {
		const host = liveDevicePickerItems("input", HOST, remote, { kind: "host" });
		expect(host.items.map(item => item.label)).toEqual([
			"MacBook Microphone",
			"USB Microphone",
			"Remote: can@macbook",
		]);
		expect(host.current).toEqual([`host:${MAC_MIC.id}`]);

		const onRemote = liveDevicePickerItems("output", HOST, remote, {
			kind: "remote",
			endpoint: LAPTOP.id,
			label: LAPTOP.label,
		});
		expect(onRemote.current).toEqual([`remote:${LAPTOP.id}`]);
	});

	test("a remote pick moves both kinds; a host pick keeps the other kind's host setting", () => {
		const choice = { inputDevice: USB_MIC.id, outputDevice: MAC_SPEAKER.id };
		const onHost: LiveRoute = { kind: "host", ...choice };
		expect(liveRouteChange("output", `remote:${LAPTOP.id}`, onHost, remote, HOST, choice)).toEqual({
			route: { kind: "remote", endpoint: LAPTOP.id, label: LAPTOP.label },
		});
		expect(liveRouteChange("input", `host:${MAC_MIC.id}`, onHost, remote, HOST, choice)).toEqual({
			route: { kind: "host", inputDevice: MAC_MIC.id, outputDevice: MAC_SPEAKER.id },
			device: MAC_MIC.id,
		});
	});

	test("picking what is already in effect changes nothing", () => {
		// Unset settings: the system defaults are in effect.
		const onDefaults: LiveRoute = { kind: "host" };
		expect(liveRouteChange("input", `host:${MAC_MIC.id}`, onDefaults, remote, HOST, {})).toBeUndefined();
		expect(liveRouteChange("output", `host:${MAC_SPEAKER.id}`, onDefaults, remote, HOST, {})).toBeUndefined();
		const onUsb: LiveRoute = { kind: "host", inputDevice: USB_MIC.id };
		expect(
			liveRouteChange("input", `host:${USB_MIC.id}`, onUsb, remote, HOST, { inputDevice: USB_MIC.id }),
		).toBeUndefined();
		const onLaptop: LiveRoute = { kind: "remote", endpoint: LAPTOP.id, label: LAPTOP.label };
		expect(liveRouteChange("output", `remote:${LAPTOP.id}`, onLaptop, remote, HOST, {})).toBeUndefined();
		// Back to the host's default microphone from a remote viewer: a reconnect, the setting stays unset.
		expect(liveRouteChange("input", `host:${MAC_MIC.id}`, onLaptop, remote, HOST, {})).toEqual({
			route: { kind: "host" },
		});
	});
});

/** A TSP link whose sent queries the test answers. */
function fakeLink(features = ["live-audio"]) {
	const queries: TspQuery[] = [];
	const firstQuery = Promise.withResolvers<void>();
	const events = new Set<(event: TspEvent) => void>();
	const replies = new Set<(reply: TspReply) => void>();
	const link: RemoteAudioLink = {
		hasFeature: name => features.includes(name),
		audioEndpoints: () => ({ endpoints: [LAPTOP], active: LAPTOP.id }),
		sendJson: (_verb, value) => {
			queries.push(value);
			firstQuery.resolve();
		},
		onEvent: listener => {
			events.add(listener);
			return () => events.delete(listener);
		},
		onReply: listener => {
			replies.add(listener);
			return () => replies.delete(listener);
		},
	};
	return {
		link,
		queries,
		/** Resolves once a query was sent. */
		queried: firstQuery.promise,
		reply: (reply: TspReply) => {
			for (const listener of replies) listener(reply);
		},
		event: (event: TspEvent) => {
			for (const listener of events) listener(event);
		},
	};
}

const quiet: RemoteAudioHandlers = { onLevels: () => {}, onEnded: () => {} };

describe("remote audio over TSP", () => {
	test("each reply settles the query of its own call", async () => {
		const tsp = fakeLink();
		const remote = new TspRemoteAudio(() => tsp.link);
		const first = remote.offer("call-1", LAPTOP.id, quiet);
		const second = remote.offer("call-2", LAPTOP.id, quiet);
		tsp.reply({ r: "live-offer", call: "call-2", sdp: "offer-2" });
		tsp.reply({ r: "live-offer", call: "call-1", sdp: "offer-1" });

		expect(await Promise.all([first, second])).toEqual(["offer-1", "offer-2"]);
		expect(tsp.queries).toEqual([
			{ q: "live-offer", call: "call-1", endpoint: LAPTOP.id },
			{ q: "live-offer", call: "call-2", endpoint: LAPTOP.id },
		]);
	});

	test("a reply's error rejects its query", async () => {
		const tsp = fakeLink();
		const remote = new TspRemoteAudio(() => tsp.link);
		const answering = remote.answer("call-1", "answer");
		tsp.reply({ r: "live-answer", call: "call-1", error: "the viewer left" });

		await expect(answering).rejects.toThrow("the viewer left");
	});

	test("a missing reply is an error once the query times out", async () => {
		vi.useFakeTimers();
		const tsp = fakeLink();
		const remote = new TspRemoteAudio(() => tsp.link, { offer: 1000, other: 500 });
		const muting = remote.mute("call-1", true);
		vi.advanceTimersByTime(500);

		await expect(muting).rejects.toThrow("did not answer live-mute");
	});

	test("an aborted offer rejects at once, and a late offer is closed on the viewer", async () => {
		vi.useFakeTimers();
		const tsp = fakeLink();
		const remote = new TspRemoteAudio(() => tsp.link);
		const abort = new AbortController();
		const offering = remote.offer("call-1", LAPTOP.id, quiet, abort.signal);
		abort.abort();
		await expect(offering).rejects.toThrow();
		tsp.reply({ r: "live-offer", call: "call-1", sdp: "late offer" });

		expect(tsp.queries.at(-1)).toEqual({ q: "live-close", call: "call-1" });
	});

	test("levels and the end reach the call's handlers; no endpoints without the feature", async () => {
		const tsp = fakeLink();
		const remote = new TspRemoteAudio(() => tsp.link);
		const levels: number[][] = [];
		const ended: (string | undefined)[] = [];
		const offering = remote.offer("call-1", LAPTOP.id, {
			onLevels: (input, output) => levels.push([input, output]),
			onEnded: error => ended.push(error),
		});
		tsp.reply({ r: "live-offer", call: "call-1", sdp: "offer" });
		await offering;
		tsp.event({ ev: "live-levels", call: "call-1", input: 0.5, output: 0.25 });
		tsp.event({ ev: "live-levels", call: "other", input: 1, output: 1 });
		tsp.event({ ev: "live-ended", call: "call-1", error: "viewer gone" });

		expect(levels).toEqual([[0.5, 0.25]]);
		expect(ended).toEqual(["viewer gone"]);
		expect(new TspRemoteAudio(() => fakeLink([]).link).state()).toEqual({ endpoints: [] });
	});
});

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-codex-responses",
		provider: "openai-codex",
		model: "gpt-5.5",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/** A call whose transports and remote viewer are fakes; each transport records its options and sends. */
async function startRoutedCall(host: HostAudioDevices, history: AgentMessage[] = []) {
	const call = routedCall(host, history);
	await call.controller.start();
	return call;
}

/** {@link startRoutedCall} before `start`, optionally over another remote audio service. */
function routedCall(host: HostAudioDevices, history: AgentMessage[] = [], remoteAudio?: RemoteAudioEndpoints) {
	const entries: {
		type: string;
		data: {
			event?: string;
			callId?: string;
			estimate?: { usdBudgetEquivalent: number; paidCreditsEquivalent: number };
		};
	}[] = [];
	let nextConnectGate: PromiseWithResolvers<void> | undefined;
	let streaming = false;
	let delegations = 0;
	const transports: {
		options: LiveTransportOptions;
		sent: LiveClientMessage[];
		event(e: LiveServerEvent): void;
		usage?: liveTransport.LiveTransport["usage"];
		/** Resolves at the transport's first send. */
		sending: Promise<void>;
	}[] = [];
	const transportSpy = vi.spyOn(liveTransport, "LiveTransport") as unknown as {
		mockImplementation(implementation: (options: LiveTransportOptions) => object): void;
	};
	transportSpy.mockImplementation(function (options: LiveTransportOptions) {
		const first = Promise.withResolvers<void>();
		const record: (typeof transports)[number] = {
			options,
			sent: [],
			event: options.callbacks.onEvent,
			sending: first.promise,
		};
		transports.push(record);
		return {
			connect: async () => {
				const gate = nextConnectGate;
				nextConnectGate = undefined;
				await gate?.promise;
			},
			setMuted: async () => {},
			send: async (message: LiveClientMessage) => {
				record.sent.push(message);
				first.resolve();
			},
			close: async (graceful: boolean) => {
				if (graceful) record.sent.push(buildSessionClose());
			},
			get usage() {
				return record.usage;
			},
			sdpAnswer: options.sdpOffer === undefined ? undefined : `answer to ${options.sdpOffer}`,
			voice: undefined,
		};
	});
	const remoteCalls: { call: string; handlers: RemoteAudioHandlers }[] = [];
	const closed: string[] = [];
	const answered: string[] = [];
	const remote: RemoteAudioEndpoints = {
		state: () => ({ endpoints: [LAPTOP], active: LAPTOP.id }),
		offer: async (call, _endpoint, handlers) => {
			remoteCalls.push({ call, handlers });
			return `offer from ${call}`;
		},
		answer: async (_call, sdp) => {
			answered.push(sdp);
		},
		mute: async () => {},
		close: async call => {
			closed.push(call);
		},
	};
	let emit: ((event: AgentSessionEvent) => void) | undefined;
	const routes: LiveRoute[] = [];
	const hostRoute = Promise.withResolvers<void>();
	let terminal: Error | undefined;
	const controller = new LiveSessionController({
		session: {
			modelRegistry: { authStorage: { credentials: { hasOAuth: () => true } } },
			model: { provider: "openai-codex" },
			settings: Settings.isolated({}),
			sessionId: "s1",
			messages: history,
			peekPendingInvoker: () => undefined,
			get isStreaming() {
				return streaming;
			},
			sessionManager: {
				appendCustomEntry: (type: string, data: (typeof entries)[number]["data"]) => {
					entries.push({ type, data });
					return "";
				},
			},
			subscribe: (listener: (event: AgentSessionEvent) => void) => {
				emit = listener;
				return () => {};
			},
			sendCustomMessage: async () => {
				delegations += 1;
			},
		} as unknown as LiveSessionControllerOptions["session"],
		extractAssistantText: message => message.content.map(block => (block.type === "text" ? block.text : "")).join(""),
		remoteAudio: remoteAudio ?? remote,
		hostDevices: () => host,
		callbacks: {
			onPhase: () => {},
			onLevels: () => {},
			onTranscript: () => {},
			onTerminal: error => {
				terminal = error;
			},
			onRoute: route => {
				routes.push(route);
				if (route.kind === "host") hostRoute.resolve();
			},
		},
	});
	return {
		controller,
		/** Holds the next transport's `connect()` until the returned gate resolves. */
		deferNextConnect: () => {
			nextConnectGate = Promise.withResolvers<void>();
			return nextConnectGate;
		},
		entries,
		transports,
		remoteCalls,
		closed,
		answered,
		routes,
		/** Resolves once the call runs on the host. */
		onHost: hostRoute.promise,
		terminal: () => terminal,
		emit: (event: AgentSessionEvent) => emit!(event),
		/** Whether the coding agent is mid-run when the next request arrives. */
		setStreaming: (value: boolean) => {
			streaming = value;
		},
		/** How many delegations reached the coding agent. */
		delegations: () => delegations,
	};
}

describe("live media routes", () => {
	test("records one provider usage total for each switched media session", async () => {
		const call = await startRoutedCall(HOST);
		call.transports[0]!.usage = { usage: { seconds: 18 }, final: true };
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		call.transports[1]!.usage = { usage: { seconds: 7 }, final: false };
		await call.controller.stop();
		await call.controller.stop();

		const entries = call.entries.filter(({ type }) => type === "live-call").map(({ data }) => data);
		const callId = entries[0]!.callId;
		expect(callId).toBeTruthy();
		const usage = entries.filter(({ event }) => event === "usage");
		const expected = [
			{ event: "usage", callId, mediaIndex: 1, provider: "codex", usage: { seconds: 18 }, final: true },
			{ event: "usage", callId, mediaIndex: 2, provider: "codex", usage: { seconds: 7 }, final: false },
		];
		expect(usage.map(({ estimate: _estimate, ...record }) => record)).toEqual(expected);
		expect(usage[0]?.estimate?.usdBudgetEquivalent).toBeCloseTo(0.015, 8);
		expect(usage[0]?.estimate?.paidCreditsEquivalent).toBeCloseTo(0.375, 8);
		expect(entries.at(-1)).toMatchObject({ event: "end", callId });
	});

	test("a switch opens a new Codex call seeded with the conversation and retires old requests", async () => {
		const call = await startRoutedCall(HOST, [
			{ role: "user", content: "Fix the login test", attribution: "user", timestamp: 1 },
		]);
		const [first] = call.transports;
		expect(first?.options.sdpOffer).toBe(`offer from ${call.remoteCalls[0]?.call}`);
		expect(call.answered).toEqual([`answer to offer from ${call.remoteCalls[0]?.call}`]);
		first?.event({ type: "turn.done", turn: { role: "assistant", transcript: "Which branch?" } });
		first?.event({ type: "turn.done", turn: { role: "user", transcript: "Main." } });
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});

		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		const second = call.transports[1];
		expect(call.closed).toEqual([call.remoteCalls[0]!.call]);
		expect(second?.options.sdpOffer).toBeUndefined();
		expect(second?.options.initialItems?.map(item => [item.role, item.content[0].text])).toEqual([
			["user", "Fix the login test"],
			["assistant", "Which branch?"],
			["user", "Main."],
		]);
		expect(call.routes.at(-1)).toEqual({ kind: "host", inputDevice: USB_MIC.id });

		// The old call's request is retired: its answer reaches the new call as an update.
		const answer = assistant("Fixed on main.");
		call.emit({ type: "message_start", message: answer });
		call.emit({ type: "message_end", message: answer });
		await second?.sending;
		await call.controller.stop();
		expect(second?.sent.map(message => [message.type, "channel" in message ? message.channel : undefined])).toEqual([
			["session.context.append", "speakable"],
			["session.close", undefined],
		]);
	});

	test("a voice model switch continues the conversation on the model's own service", async () => {
		const call = await startRoutedCall(HOST);
		await call.controller.switchRoute({ kind: "host" });
		call.transports[1]?.event({ type: "turn.done", turn: { role: "user", transcript: "Check the build." } });
		await call.controller.switchModel("openai/gpt-live-1.1");
		expect(call.transports.map(({ options }) => options.provider)).toEqual(["codex", "codex", "stencil"]);
		expect(call.transports[2]?.options.initialItems?.map(item => item.content[0].text)).toEqual(["Check the build."]);
		expect(call.controller.route).toEqual({ kind: "host" });
		await call.controller.stop();
	});

	test("a call on a remote viewer refuses Grok Voice and goes on", async () => {
		const call = await startRoutedCall(HOST);
		await expect(call.controller.switchModel("xai/grok-voice-3.0")).rejects.toThrow("live.model");
		expect(call.controller.voiceModel).toBe("gpt-live-1.1-codex");
		expect(call.transports).toHaveLength(1);
		expect(call.closed).toEqual([]);
		expect(call.terminal()).toBeUndefined();
		await call.controller.stop();
	});

	test("a remote viewer's media ending moves the call to the host", async () => {
		const call = await startRoutedCall(HOST);
		call.remoteCalls[0]?.handlers.onEnded("viewer left");
		await call.onHost;

		expect(call.transports).toHaveLength(2);
		expect(call.transports[1]?.options.sdpOffer).toBeUndefined();
		// The viewer is gone: nothing is closed on it.
		expect(call.closed).toEqual([]);
		expect(call.terminal()).toBeUndefined();
		await call.controller.stop();
	});

	test("stopping while the viewer has not answered its offer ends at once and closes a late offer", async () => {
		const tsp = fakeLink();
		const call = routedCall(HOST, [], new TspRemoteAudio(() => tsp.link));
		const starting = call.controller.start();
		await tsp.queried;
		const [offer] = tsp.queries;
		expect(offer?.q).toBe("live-offer");

		// The offer would wait 15 s for its reply; stop does not.
		await call.controller.stop();
		await expect(starting).rejects.toThrow();
		expect(call.transports).toEqual([]);
		if (offer?.q !== "live-offer") throw new Error("no live-offer sent");
		tsp.reply({ r: "live-offer", call: offer.call, sdp: "late offer" });
		expect(tsp.queries.at(-1)).toEqual({ q: "live-close", call: offer.call });
	});

	test("without a host microphone the call ends with the reason", async () => {
		const call = await startRoutedCall(HEADLESS);
		call.remoteCalls[0]?.handlers.onEnded("viewer left");

		expect(call.terminal()?.message).toBe(
			"The live call's audio on can@macbook ended: viewer left, and this machine has no microphone.",
		);
		await call.controller.stop();
	});
});

describe("context held while the user speaks across a route switch", () => {
	const settle = async () => {
		for (let i = 0; i < 30; i += 1) await Promise.resolve();
	};
	const contexts = (sent: LiveClientMessage[] | undefined) =>
		(sent ?? [])
			.filter(message => message.type !== "session.close")
			.map(message => [
				message.type,
				"delegation_item_id" in message ? message.delegation_item_id : undefined,
				"content" in message ? message.content[0]?.text : undefined,
			]);

	test("a held reply reaches the new call once, as an update without the old request id", async () => {
		const call = await startRoutedCall(HOST);
		vi.useFakeTimers();
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		first?.event({ type: "input_transcript.added", item: { text: "and one more thing" } });
		const progress = { ...assistant("Reading the file."), stopReason: "toolUse" as const };
		call.emit({ type: "message_start", message: progress });
		call.emit({ type: "message_end", message: progress });
		call.emit({ type: "agent_end", messages: [assistant("Fixed on main.")] });

		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		const second = call.transports[1];
		vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
		await settle();
		expect(contexts(first?.sent)).toEqual([]);
		expect(contexts(second?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("a run ending right after the switch began cannot send the old request id", async () => {
		const call = await startRoutedCall(HOST);
		vi.useFakeTimers();
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		first?.event({ type: "input_transcript.added", item: { text: "and one more thing" } });
		const switching = call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		// The run ends after the switch was admitted but before its barrier retired the request.
		call.emit({ type: "agent_end", messages: [assistant("Fixed on main.")] });
		const progress = { ...assistant("Reading the file."), stopReason: "toolUse" as const };
		call.emit({ type: "message_start", message: progress });
		call.emit({ type: "message_end", message: progress });
		await switching;
		vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
		await settle();
		expect(contexts(first?.sent)).toEqual([]);
		expect(contexts(call.transports[1]?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("a request created on the replacement media keeps its commentary and its final", async () => {
		const call = await startRoutedCall(HOST);
		const gate = call.deferNextConnect();
		const switching = call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		await settle();
		const second = call.transports[1];
		expect(second).toBeDefined();
		// The new peer's data channel is up while its sideband still connects.
		second?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d2", content: [{ type: "input_text", text: "Again" }] },
		});
		const progress = { ...assistant("Reading the file."), stopReason: "toolUse" as const };
		call.emit({ type: "message_start", message: progress });
		call.emit({ type: "message_end", message: progress });
		call.emit({ type: "agent_end", messages: [assistant("Fixed on main.")] });
		gate.resolve();
		await switching;
		await settle();
		expect(contexts(second?.sent)).toEqual([
			["delegation.context.append", "d2", "Reading the file."],
			["delegation.context.append", "d2", expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("a candidate held across a switch keeps the newer pending request awaiting its own answer at the run's end", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		call.emit({ type: "message_start", message: assistant("Fixed on main.") });
		call.emit({ type: "message_end", message: assistant("Fixed on main.") });
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		const second = call.transports[1];
		// The agent is still running when the caller asks again on the new media.
		call.setStreaming(true);
		second?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d2", content: [{ type: "input_text", text: "Again" }] },
		});
		call.emit({ type: "agent_end", messages: [assistant("Fixed on main.")] });
		call.emit({ type: "message_start", message: assistant("Second answer.") });
		call.emit({ type: "message_end", message: assistant("Second answer.") });
		await settle();
		expect(contexts(second?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on main.")],
			["delegation.context.append", "d2", expect.stringContaining("Second answer.")],
		]);
		await call.controller.stop();
	});

	test("the same words spoken on the new media after an unfinished turn on the old one are new caller input", async () => {
		const call = await startRoutedCall(HOST);
		vi.useFakeTimers();
		const [first] = call.transports;
		first?.event({ type: "input_transcript.added", item: { text: "Yes" } });
		vi.advanceTimersByTime(USER_TURN_STALE_MS + 1);
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		const second = call.transports[1];
		const delegate = (id: string) =>
			second?.event({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text: "Yes" }] },
			});
		delegate("d1");
		second?.event({ type: "input_transcript.added", item: { text: "Yes" } });
		delegate("d2");
		expect(call.delegations()).toBe(2);
		await call.controller.stop();
	});

	test("the same words spoken on the new media after an unfinished turn on the old one open the gate", async () => {
		const call = await startRoutedCall(HOST);
		vi.useFakeTimers();
		const [first] = call.transports;
		first?.event({ type: "input_transcript.added", item: { text: "Yes" } });
		vi.advanceTimersByTime(USER_TURN_STALE_MS + 1);
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		const second = call.transports[1];
		second?.event({ type: "input_transcript.added", item: { text: "Yes" } });
		call.emit({ type: "message_start", message: assistant("Background news.") });
		call.emit({ type: "message_end", message: assistant("Background news.") });
		vi.advanceTimersByTime(USER_TURN_STALE_MS - 1);
		await settle();
		expect(contexts(second?.sent)).toEqual([]);
		vi.advanceTimersByTime(1);
		await settle();
		expect(contexts(second?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Background news.")],
		]);
		await call.controller.stop();
	});

	test("overlapping switches release held context only after the last one, once the new user turn is over", async () => {
		const call = await startRoutedCall(HOST);
		vi.useFakeTimers();
		const [first] = call.transports;
		first?.event({ type: "input_transcript.added", item: { text: "and one more thing" } });
		call.emit({ type: "message_start", message: assistant("Background news.") });
		call.emit({ type: "message_end", message: assistant("Background news.") });
		const gate1 = call.deferNextConnect();
		const switching1 = call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		await settle();
		const gate2 = call.deferNextConnect();
		const switching2 = call.controller.switchRoute({ kind: "host", inputDevice: MAC_MIC.id });
		// The ordinary user hold runs out while both switches are open.
		vi.advanceTimersByTime(USER_TURN_STALE_MS + 1);
		gate1.resolve();
		await settle();
		const third = call.transports[2];
		expect(third).toBeDefined();
		expect(contexts(call.transports[1]?.sent)).toEqual([]);
		// The caller starts speaking on the final peer before its sideband is up.
		third?.event({ type: "input_transcript.added", item: { text: "actually" } });
		third?.event({ type: "turn.done", turn: { role: "user", transcript: "Actually." } });
		gate2.resolve();
		await switching1;
		await switching2;
		await settle();
		expect(contexts(third?.sent)).toEqual([]);
		vi.advanceTimersByTime(USER_TURN_HOLD_MS - 1);
		await settle();
		expect(contexts(third?.sent)).toEqual([]);
		vi.advanceTimersByTime(1);
		await settle();
		expect(contexts(third?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Background news.")],
		]);
		await call.controller.stop();
	});

	test("a timer firing while the new call connects does not send the old request id either", async () => {
		const call = await startRoutedCall(HOST);
		vi.useFakeTimers();
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		first?.event({ type: "input_transcript.added", item: { text: "and one more thing" } });
		call.emit({ type: "agent_end", messages: [assistant("Fixed on main.")] });
		const switching = call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
		await switching;
		await settle();
		expect(contexts(first?.sent)).toEqual([]);
		expect(contexts(call.transports[1]?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("an answer held across a switch survives a continuation pause and goes out as an update", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		const draft = assistant("Fixed on main.");
		call.emit({ type: "message_start", message: draft });
		call.emit({ type: "message_end", message: draft });
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		call.emit({ type: "agent_pause", yielded: false, awaiting: false, messages: [draft] });
		call.emit({ type: "agent_end", messages: [draft] });
		await settle();
		expect(contexts(call.transports[1]?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("a reply arriving after a switch stays behind the answer held across it", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		const draft = assistant("Fixed on main.");
		call.emit({ type: "message_start", message: draft });
		call.emit({ type: "message_end", message: draft });
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		// A peer's message in the same run is answered after the switch, with nothing pending.
		const peerReply = assistant("Noted, the cache is warm.");
		call.emit({ type: "message_start", message: peerReply });
		call.emit({ type: "message_end", message: peerReply });
		await settle();
		expect(contexts(call.transports[1]?.sent)).toEqual([]);
		call.emit({ type: "agent_end", messages: [draft, peerReply] });
		await settle();
		expect(contexts(call.transports[1]?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on main.")],
			["session.context.append", undefined, expect.stringContaining("Noted, the cache is warm.")],
		]);
		await call.controller.stop();
	});

	test("an answer held across a switch reaches the new call as an update when the run ends", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		const draft = assistant("Fixed on main.");
		call.emit({ type: "message_start", message: draft });
		call.emit({ type: "message_end", message: draft });
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		call.emit({ type: "agent_end", messages: [draft] });
		await settle();
		expect(contexts(first?.sent)).toEqual([]);
		expect(contexts(call.transports[1]?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("an answer held across a switch reaches the new call as an update, and a streaming peer reply behind it keeps its label", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		const draft = assistant("Fixed on main.");
		call.emit({ type: "message_start", message: draft });
		call.emit({ type: "message_end", message: draft });
		call.emit({
			type: "message_end",
			message: {
				role: "custom",
				customType: "irc:incoming",
				content: "ping",
				display: true,
				attribution: "agent",
				details: { from: "peer-b", fromLabel: "Agent B" },
				timestamp: 1,
			},
		} as AgentSessionEvent);
		const reply = assistant("Reply to B.");
		call.emit({ type: "message_start", message: reply });
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		call.emit({ type: "message_end", message: reply });
		call.emit({ type: "agent_end", messages: [draft, reply] });
		await settle();
		// The held answer goes first and carries no label; the reply that streamed across the switch follows it.
		const sent = contexts(call.transports[1]?.sent);
		expect(sent).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on main.")],
			["session.context.append", undefined, expect.stringContaining("after a message from Agent B")],
		]);
		expect(sent[0]?.[2]).not.toContain("after a message from");
		expect(sent[1]?.[2]).toContain("Reply to B.");
		await call.controller.stop();
	});

	test("requests of two media that both close keep their own held answers even when they reuse an id", async () => {
		const call = await startRoutedCall(HOST);
		const gate1 = call.deferNextConnect();
		const switching1 = call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		await settle();
		const gate2 = call.deferNextConnect();
		// Two more switches wait behind the first: everything made on the media in between is doomed.
		const switching2 = call.controller.switchRoute({ kind: "host", inputDevice: MAC_MIC.id });
		const switching3 = call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		const first = call.transports[1];
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		const draft = assistant("Fixed on the first media.");
		call.emit({ type: "message_start", message: draft });
		call.emit({ type: "message_end", message: draft });
		gate1.resolve();
		await settle();
		const second = call.transports[2];
		expect(second).toBeDefined();
		// The second media gets the same id while the agent runs; its busy reply must not replace the held draft.
		call.setStreaming(true);
		second?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		const busy = assistant("Second answer.");
		call.emit({ type: "message_start", message: busy });
		call.emit({ type: "message_end", message: busy });
		gate2.resolve();
		await switching1;
		await switching2;
		await switching3;
		await settle();
		expect(contexts(first?.sent)).toEqual([]);
		expect(contexts(second?.sent)).toEqual([]);
		expect(contexts(call.transports[3]?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on the first media.")],
			["session.context.append", undefined, expect.stringContaining("Second answer.")],
		]);
		await call.controller.stop();
	});

	test("a control result asked on media a queued switch closes does not reach the next call", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		const switching = call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		first?.event({ type: "control.requested", call_id: "c1", control: { action: "status" } });
		await switching;
		await settle();
		const results = call.transports.flatMap(transport => transport.sent).filter(m => m.type === "control.result");
		expect(results).toEqual([]);
		await call.controller.stop();
	});

	test("a repeat arriving on media a queued switch is about to close is not folded and never reaches the next media", async () => {
		const call = await startRoutedCall(HOST);
		const gate1 = call.deferNextConnect();
		const switching1 = call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		await settle();
		const second = call.transports[1];
		const gate2 = call.deferNextConnect();
		const request = { type: "input_text" as const, text: "Main" };
		second?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [request] },
		});
		const switching2 = call.controller.switchRoute({ kind: "host", inputDevice: MAC_MIC.id });
		// The voice of the closing media repeats the request, then the run ends before the connection is up.
		second?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d2", content: [request] },
		});
		call.emit({ type: "agent_end", messages: [assistant("Fixed on main.")] });
		gate1.resolve();
		await settle();
		gate2.resolve();
		await switching1;
		await switching2;
		await settle();
		const third = call.transports[2];
		expect(contexts(second?.sent)).toEqual([]);
		expect(contexts(third?.sent)).toEqual([
			["session.context.append", undefined, expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("a request id the old media used again on the new media is a new request there", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		const second = call.transports[1];
		second?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Again" }] },
		});
		const progress = { ...assistant("Reading the file."), stopReason: "toolUse" as const };
		call.emit({ type: "message_start", message: progress });
		call.emit({ type: "message_end", message: progress });
		call.emit({ type: "agent_end", messages: [assistant("Fixed on main.")] });
		await settle();
		expect(contexts(second?.sent)).toEqual([
			["delegation.context.append", "d1", "Reading the file."],
			["delegation.context.append", "d1", expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});
});

describe("a refused or slow switch leaves held context intact", () => {
	const settle = async () => {
		for (let i = 0; i < 30; i += 1) await Promise.resolve();
	};
	const contexts = (sent: LiveClientMessage[] | undefined) =>
		(sent ?? [])
			.filter(message => message.type !== "session.close")
			.map(message => [
				message.type,
				"delegation_item_id" in message ? message.delegation_item_id : undefined,
				"content" in message ? message.content[0]?.text : undefined,
			]);
	const delegate = (transport: { event(e: LiveServerEvent): void } | undefined) =>
		transport?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});

	test("a refused model switch keeps the streamed answer for its request", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		delegate(first);
		const draft = assistant("Fixed on main.");
		call.emit({ type: "message_start", message: draft });
		call.emit({ type: "message_end", message: draft });
		await expect(call.controller.switchModel("xai/grok-voice-3.0")).rejects.toThrow("live.model");
		call.emit({ type: "agent_end", messages: [draft] });
		await settle();
		expect(call.transports).toHaveLength(1);
		expect(contexts(first?.sent)).toEqual([
			["delegation.context.append", "d1", expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("a refused model switch keeps held progress and the final answer for their request", async () => {
		const call = await startRoutedCall(HOST);
		vi.useFakeTimers();
		const [first] = call.transports;
		delegate(first);
		first?.event({ type: "input_transcript.added", item: { text: "and one more thing" } });
		const progress = { ...assistant("Reading the file."), stopReason: "toolUse" as const };
		call.emit({ type: "message_start", message: progress });
		call.emit({ type: "message_end", message: progress });
		call.emit({ type: "agent_end", messages: [assistant("Fixed on main.")] });
		await expect(call.controller.switchModel("xai/grok-voice-3.0")).rejects.toThrow("live.model");
		vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS);
		await settle();
		expect(contexts(first?.sent)).toEqual([
			["delegation.context.append", "d1", expect.stringContaining("Reading the file.")],
			["delegation.context.append", "d1", expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("a request made while a refused switch waits keeps its id", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		const switching = call.controller.switchModel("xai/grok-voice-3.0");
		const refused = expect(switching).rejects.toThrow("live.model");
		delegate(first);
		const draft = assistant("Fixed on main.");
		call.emit({ type: "message_start", message: draft });
		call.emit({ type: "message_end", message: draft });
		call.emit({ type: "agent_end", messages: [draft] });
		await refused;
		await settle();
		expect(contexts(first?.sent)).toEqual([
			["delegation.context.append", "d1", expect.stringContaining("Fixed on main.")],
		]);
		await call.controller.stop();
	});

	test("an update held through a switch from a voice model is split for the call that receives it", async () => {
		const call = await startRoutedCall(HOST);
		await call.controller.switchRoute({ kind: "host" });
		const grokClosing = Promise.withResolvers<void>();
		const grokSent: LiveClientMessage[] = [];
		vi.spyOn(voiceTransport, "VoiceTransport").mockImplementation(function () {
			return {
				connect: async () => {},
				setMuted: async () => {},
				send: async (message: LiveClientMessage) => void grokSent.push(message),
				close: async () => grokClosing.promise,
				usage: undefined,
				sdpAnswer: undefined,
				voice: "grok",
			};
		} as never);
		await call.controller.switchModel("xai/grok-voice-3.0");
		expect(call.controller.voiceModel).toBe("xai/grok-voice-3.0");

		vi.useFakeTimers();
		const codexBefore = call.transports.length;
		const switching = call.controller.switchModel("openai/gpt-live-1.1");
		await settle();
		// The old call is still closing when the update arrives; the gate holds it for the switch.
		const long = "Büro öffnet früh, Käse ist fertig. ".repeat(40);
		const update = assistant(long);
		call.emit({ type: "message_start", message: update });
		call.emit({ type: "message_end", message: update });
		vi.advanceTimersByTime(USER_TURN_MAX_HOLD_MS + 1);
		await settle();
		grokClosing.resolve();
		await switching;
		await settle();

		const target = call.transports[codexBefore];
		expect(grokSent).toEqual([]);
		const frames = (target?.sent ?? []).filter(message => message.type === "session.context.append");
		expect(frames.length).toBeGreaterThan(1);
		for (const frame of frames) {
			if (!("content" in frame)) throw new Error("not an append");
			expect(new TextEncoder().encode(frame.content[0]!.text).byteLength).toBeLessThanOrEqual(500);
		}
		const text = frames.map(frame => ("content" in frame ? frame.content[0]!.text : "")).join("");
		expect(text.split("Büro öffnet früh, Käse ist fertig.").length - 1).toBe(40);
		await call.controller.stop();
	});
});

describe("an aborted answer is never the held answer", () => {
	test("its partial text does not reach the new call after a switch", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		first?.event({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
		});
		const partial = { ...assistant("Fixed on ma"), stopReason: "aborted" as const };
		call.emit({ type: "message_start", message: partial });
		call.emit({ type: "message_end", message: partial });
		await call.controller.switchRoute({ kind: "host", inputDevice: USB_MIC.id });
		call.emit({ type: "agent_end", messages: [partial] });
		for (let i = 0; i < 30; i += 1) await Promise.resolve();
		const sentText = call.transports.flatMap(transport => transport.sent).filter(m => m.type !== "session.close");
		expect(sentText).toEqual([]);
		await call.controller.stop();
	});
});

describe("a final that completes while a switch is queued", () => {
	const settle = async () => {
		for (let i = 0; i < 30; i += 1) await Promise.resolve();
	};
	const viewer = (id: string): LiveRoute => ({ kind: "remote", endpoint: id, label: id });
	const appends = (transport: { sent: LiveClientMessage[] } | undefined) =>
		(transport?.sent ?? []).filter(message => message.type === "session.context.append").length;

	for (const delayed of ["remote answer", "connect"] as const) {
		/** A host call, then viewer A, viewer B and (optionally) the host again, each held at `delayed` until released. */
		async function run(backToHost: boolean) {
			const answers: PromiseWithResolvers<void>[] = [];
			const remote: RemoteAudioEndpoints = {
				state: () => ({ endpoints: [] }),
				offer: async call => `offer from ${call}`,
				answer: async () => {
					await answers.shift()?.promise;
				},
				mute: async () => {},
				close: async () => {},
			};
			const call = routedCall(HOST, [], remote);
			await call.controller.start();
			vi.useFakeTimers();
			const hold = () => {
				if (delayed === "connect") return call.deferNextConnect();
				const gate = Promise.withResolvers<void>();
				answers.push(gate);
				return gate;
			};
			const gateA = hold();
			const switchA = call.controller.switchRoute(viewer("viewer-a"));
			await settle();
			const onA = call.transports[1];
			onA?.event({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id: "d1", content: [{ type: "input_text", text: "Main" }] },
			});
			const draft = assistant("Fixed on main.");
			call.emit({ type: "message_start", message: draft });
			call.emit({ type: "message_end", message: draft });
			const gateB = hold();
			const switchB = call.controller.switchRoute(viewer("viewer-b"));
			call.emit({ type: "agent_end", messages: [draft] });
			const switchHost = backToHost ? call.controller.switchRoute({ kind: "host" }) : undefined;
			gateA.resolve();
			await settle();
			return { call, onA, gateB, switchA, switchB, switchHost };
		}

		test(`it does not reach a speaking user on the new media (${delayed})`, async () => {
			const { call, gateB, switchA, switchB } = await run(false);
			const onB = call.transports[2];
			onB?.event({ type: "input_transcript.added", item: { text: "and one more thing" } });
			gateB.resolve();
			await Promise.all([switchA, switchB]);
			await settle();
			expect(appends(onB)).toBe(0);
			onB?.event({ type: "turn.done", turn: { role: "user", transcript: "and one more thing" } });
			vi.advanceTimersByTime(USER_TURN_HOLD_MS - 1);
			await settle();
			expect(appends(onB)).toBe(0);
			vi.advanceTimersByTime(2);
			await settle();
			expect(appends(onB)).toBe(1);
			expect([call.transports[0], call.transports[1]].map(appends)).toEqual([0, 0]);
			await call.controller.stop();
		});

		test(`it skips the medium a second queued switch replaces (${delayed})`, async () => {
			const { call, gateB, switchA, switchB, switchHost } = await run(true);
			gateB.resolve();
			await Promise.all([switchA, switchB, switchHost]);
			await settle();
			vi.advanceTimersByTime(USER_TURN_HOLD_MS + 1);
			await settle();
			expect(call.transports.map(appends)).toEqual([0, 0, 0, 1]);
			await call.controller.stop();
		});
	}
});

describe("a refused switch keeps duplicate detection", () => {
	test("an identical repeat after a refused model switch is still folded into the request", async () => {
		const call = await startRoutedCall(HOST);
		const [first] = call.transports;
		const delegation = (id: string) =>
			first?.event({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text: "Main" }] },
			});
		delegation("d1");
		await expect(call.controller.switchModel("xai/grok-voice-3.0")).rejects.toThrow("live.model");
		delegation("d2");
		expect(call.delegations()).toBe(1);
		await call.controller.stop();
	});
});

describe("the note closing a repeated request", () => {
	test("is dropped with its media and never spoken as an update on the next one", async () => {
		const answers: PromiseWithResolvers<void>[] = [];
		const remote: RemoteAudioEndpoints = {
			state: () => ({ endpoints: [] }),
			offer: async call => `offer from ${call}`,
			answer: async () => {
				await answers.shift()?.promise;
			},
			mute: async () => {},
			close: async () => {},
		};
		const call = routedCall(HOST, [], remote);
		await call.controller.start();
		const gate = Promise.withResolvers<void>();
		answers.push(gate);
		const switchA = call.controller.switchRoute({ kind: "remote", endpoint: "viewer-a", label: "viewer-a" });
		for (let i = 0; i < 30; i += 1) await Promise.resolve();
		const onA = call.transports[1];
		const delegation = (id: string) =>
			onA?.event({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text: "Main" }] },
			});
		delegation("d1");
		const draft = assistant("Fixed on main.");
		call.emit({ type: "message_start", message: draft });
		call.emit({ type: "message_end", message: draft });
		call.emit({ type: "agent_end", messages: [draft] });
		const switchHost = call.controller.switchRoute({ kind: "host" });
		delegation("d2");
		expect(call.delegations()).toBe(1);
		gate.resolve();
		await Promise.all([switchA, switchHost]);
		for (let i = 0; i < 30; i += 1) await Promise.resolve();
		const texts = call.transports.flatMap(transport =>
			transport.sent.flatMap(message => ("content" in message ? [message.content[0]?.text ?? ""] : [])),
		);
		expect(texts.some(text => text.includes("Fixed on main."))).toBe(true);
		expect(texts.some(text => text.includes("Nothing new to report"))).toBe(false);
		await call.controller.stop();
	});
});
