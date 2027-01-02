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
import type { LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/live/transport";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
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
	const firstAnswer = Promise.withResolvers<void>();
	const events = new Set<(event: TspEvent) => void>();
	const replies = new Set<(reply: TspReply) => void>();
	const link: RemoteAudioLink = {
		hasFeature: name => features.includes(name),
		audioEndpoints: () => ({ endpoints: [LAPTOP], active: LAPTOP.id }),
		sendJson: (_verb, value) => {
			queries.push(value);
			firstQuery.resolve();
			if (value.q === "live-answer") firstAnswer.resolve();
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
		/** Resolves once a `live-answer` was sent. */
		answering: firstAnswer.promise,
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
			connect: async () => {},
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
	const remoteCalls: { call: string }[] = [];
	const closed: string[] = [];
	const answered: string[] = [];
	const remote: RemoteAudioEndpoints = {
		state: () => ({ endpoints: [LAPTOP], active: LAPTOP.id }),
		offer: async call => {
			remoteCalls.push({ call });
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
	let terminal: Error | undefined;
	const controller = new LiveSessionController({
		session: {
			modelRegistry: { authStorage: { credentials: { hasOAuth: () => true } } },
			model: { provider: "openai-codex" },
			settings: Settings.isolated({}),
			sessionId: "s1",
			messages: history,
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
			sendCustomMessage: async () => {},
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
			},
		},
	});
	return {
		controller,
		entries,
		transports,
		remoteCalls,
		closed,
		answered,
		routes,
		terminal: () => terminal,
		emit: (event: AgentSessionEvent) => emit!(event),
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

	describe("losing the viewer ends the call and never opens the host's microphone", () => {
		/**
		 * A starting call whose viewer has been asked for its offer; the host has microphones.
		 * `whileStarting` runs at the start's first await, before the call picks its route.
		 */
		async function viewerCall(whileStarting?: (link: RemoteAudioLink) => void) {
			const tsp = fakeLink();
			const call = routedCall(HOST, [], new TspRemoteAudio(() => tsp.link));
			const starting = call.controller.start();
			whileStarting?.(tsp.link);
			// A call that took the host's devices never asks the viewer: its start finishes instead.
			await Promise.race([tsp.queried, starting]);
			expect(call.transports.map(({ options }) => options.hostAudio)).toEqual([]);
			const [offer] = tsp.queries;
			if (offer?.q !== "live-offer") throw new Error("no live-offer sent");
			/** Waits out the call's end; every media connection it made must have been the viewer's. */
			const expectNoHostCapture = async (connections: number) => {
				await call.controller.stop();
				expect(call.transports.map(({ options }) => [options.hostAudio, typeof options.sdpOffer])).toEqual(
					Array.from({ length: connections }, () => [undefined, "string"]),
				);
				expect(call.routes.filter(route => route.kind === "host")).toEqual([]);
			};
			return { tsp, call, starting, id: offer.call, expectNoHostCapture };
		}

		test.each([
			["with a reason", "the viewer hosting the call disconnected"],
			["without a reason", undefined],
		])("lost during the call, %s", async (_reported, error) => {
			const { tsp, call, starting, id, expectNoHostCapture } = await viewerCall();
			tsp.reply({ r: "live-offer", call: id, sdp: "offer" });
			await tsp.answering;
			tsp.reply({ r: "live-answer", call: id });
			await starting;
			tsp.event({ ev: "live-ended", call: id, ...(error ? { error } : {}) });

			expect(call.terminal()?.message).toContain(error ?? LAPTOP.label);
			await expectNoHostCapture(1);
		});

		test("lost before the call picks its route", async () => {
			const { tsp, call, starting, id, expectNoHostCapture } = await viewerCall(link => {
				link.audioEndpoints = () => ({ endpoints: [] });
			});
			expect(tsp.queries).toEqual([{ q: "live-offer", call: id, endpoint: LAPTOP.id }]);
			tsp.reply({ r: "live-offer", call: id, error: "no such audio endpoint" });

			await expect(starting).rejects.toThrow("no such audio endpoint");
			expect(call.terminal()?.message).toContain("no such audio endpoint");
			await expectNoHostCapture(0);
		});

		test("lost before its offer", async () => {
			const { tsp, call, starting, id, expectNoHostCapture } = await viewerCall();
			tsp.reply({ r: "live-offer", call: id, error: "the viewer hosting the call disconnected" });

			await expect(starting).rejects.toThrow("disconnected");
			expect(call.terminal()?.message).toContain("disconnected");
			await expectNoHostCapture(0);
		});

		test("lost right after its offer, before the call takes it", async () => {
			const { tsp, call, starting, id, expectNoHostCapture } = await viewerCall();
			// One terminal read can deliver both, with no await continuing in between.
			tsp.reply({ r: "live-offer", call: id, sdp: "offer" });
			tsp.event({ ev: "live-ended", call: id, error: "the viewer hosting the call disconnected" });

			expect(call.terminal()?.message).toContain("disconnected");
			await expect(starting).rejects.toThrow("disconnected");
			await expectNoHostCapture(0);
		});

		test("lost between its offer and the answer", async () => {
			const { tsp, call, starting, id, expectNoHostCapture } = await viewerCall();
			tsp.reply({ r: "live-offer", call: id, sdp: "offer" });
			await tsp.answering;
			tsp.event({ ev: "live-ended", call: id, error: "the viewer hosting the call disconnected" });
			tsp.reply({ r: "live-answer", call: id, error: "no such call" });

			await expect(starting).rejects.toThrow();
			expect(call.terminal()?.message).toContain("disconnected");
			await expectNoHostCapture(1);
		});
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
});
