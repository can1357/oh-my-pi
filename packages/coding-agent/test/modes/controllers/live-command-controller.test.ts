import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { PowerAssertion } from "@oh-my-pi/pi-natives";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionLiveStartOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { LiveSessionController, type LiveSessionControllerOptions } from "@oh-my-pi/pi-coding-agent/live/controller";
import { LIVE_MODEL, type LiveServerEvent } from "@oh-my-pi/pi-coding-agent/live/protocol";
import { cfgLiveModel, cfgLiveProvider } from "@oh-my-pi/pi-coding-agent/live/settings";
import * as liveTransport from "@oh-my-pi/pi-coding-agent/live/transport";
import type { LiveTransportOptions } from "@oh-my-pi/pi-coding-agent/live/transport";
import { LiveCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/live-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { type OverlayHandle, Shell } from "@oh-my-pi/pi-coding-agent/ui/shell/index";
import { type JSXNode, resolveChildren, signal, type UiNode } from "@oh-my-pi/pi-tui";
import { keyEvent } from "../../helpers/input-harness";

/** Fake InteractiveModeContext on a real shell, recording every dialog mounted in the composer's place. */
function createContext(settings: Record<string, unknown> = {}) {
	const shell = new Shell();
	const dialogs: OverlayHandle[] = [];
	const ctx = {
		shell,
		settings: Settings.isolated({ "live.voice": "vale", ...settings }),
		keybindings: { keysFor: vi.fn(() => ["ctrl+l"]) },
		session: {},
		extractAssistantText: vi.fn(() => ""),
		showEditorAreaDialog: (factory: () => JSXNode) => {
			const handle = shell.overlays.show(factory);
			dialogs.push(handle);
			return handle;
		},
		showError: vi.fn(),
		present: vi.fn(),
		presentAssistant: vi.fn(),
	} as unknown as InteractiveModeContext;
	return { ctx, shell, dialogs };
}

interface StubBehavior {
	start?: (options: LiveSessionControllerOptions) => Promise<void>;
	stop?: (options: LiveSessionControllerOptions) => Promise<void>;
	sdpAnswer?: string;
}

/** A controller whose sessions are real `LiveSessionController`s with stubbed start/stop. */
function stubbed(ctx: InteractiveModeContext, behave: (index: number) => StubBehavior = () => ({})) {
	const created: LiveSessionControllerOptions[] = [];
	const controller = new LiveCommandController(ctx, options => {
		const behavior = behave(created.length);
		created.push(options);
		const session = new LiveSessionController(options);
		vi.spyOn(session, "start").mockImplementation(async () => behavior.start?.(options));
		vi.spyOn(session, "stop").mockImplementation(async () => behavior.stop?.(options));
		if (behavior.sdpAnswer) Object.defineProperty(session, "sdpAnswer", { value: behavior.sdpAnswer });
		return session;
	});
	return { controller, created };
}

/** Drains microtasks until `done` holds (bounded), instead of sleeping. */
async function drainUntil(done: () => boolean): Promise<void> {
	for (let i = 0; !done() && i < 20; i++) await Promise.resolve();
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("LiveCommandController", () => {
	it("forwards the selected voice and stops the session from the focused visualizer's live-toggle chord", async () => {
		const { ctx, shell, dialogs } = createContext();
		const stop = vi.fn(async () => {});
		const { controller, created } = stubbed(ctx, () => ({ stop }));
		await controller.handleCommand();
		expect(created[0]?.voice).toBe("vale");
		expect(controller.active).toBe(true);

		// The visualizer takes the composer's place and focus; Ctrl+L must end the call from there.
		const visualizer = dialogs[0]!;
		expect(shell.focused()).toBe(visualizer.node);
		expect(visualizer.node.handlers.onKey?.(keyEvent("ctrl+l"))).toBe(true);
		await drainUntil(() => visualizer.closed);
		expect(stop).toHaveBeenCalled();
		expect(visualizer.closed).toBe(true);
		// `active` clears once #finish's fire-and-forget settling promise does.
		await drainUntil(() => !controller.active);
		expect(controller.active).toBe(false);
	});

	it("moves the call to a picked voice model, keeping a refused pick out of the session's settings", async () => {
		const { ctx, shell, dialogs } = createContext();
		const authStorage = {
			credentials: { hasOAuth: () => true, get: () => undefined },
			keys: { source: () => "login" },
		};
		const showStatus = vi.fn();
		Object.assign(ctx, { session: { modelRegistry: { authStorage } }, showStatus });
		const switchModel = vi.fn(async (_model: string) => {});
		const controller = new LiveCommandController(ctx, options => {
			const session = new LiveSessionController(options);
			vi.spyOn(session, "start").mockImplementation(async () => options.callbacks.onVoiceModel?.(LIVE_MODEL));
			vi.spyOn(session, "stop").mockResolvedValue();
			vi.spyOn(session, "voiceModel", "get").mockReturnValue(LIVE_MODEL);
			vi.spyOn(session, "route", "get").mockReturnValue({ kind: "host" });
			vi.spyOn(session, "switchModel").mockImplementation(switchModel);
			return session;
		});
		await controller.handleCommand();
		const { node } = dialogs[0]!;
		const pick = async (model: string) => {
			expect(node.handlers.onKey?.(keyEvent("m"))).toBe(true);
			expect(shell.focused()?.kind).toBe("picker");
			shell.focused()?.handlers.onActivate?.(model, { type: "activate", key: "", item: model });
		};

		switchModel.mockRejectedValueOnce(new Error("not on this route"));
		await pick("xai/grok-voice-3.0");
		await drainUntil(() => vi.mocked(ctx.showError).mock.calls.length > 0);
		expect(ctx.showError).toHaveBeenCalledWith("not on this route");
		expect(cfgLiveProvider.get(ctx.settings)).toBe("auto");
		expect(controller.active).toBe(true);

		await pick("xai/grok-voice-3.0");
		await drainUntil(() => showStatus.mock.calls.length > 0);
		expect(switchModel).toHaveBeenLastCalledWith("xai/grok-voice-3.0");
		expect([cfgLiveProvider.get(ctx.settings), cfgLiveModel.get(ctx.settings)]).toEqual([
			"stencil",
			"xai/grok-voice-3.0",
		]);
		await controller.stop();
	});

	it("gives an extension session its SDP answer, its events, and one end when `/live` stops it", async () => {
		const { ctx } = createContext();
		let ended = false;
		const { controller, created } = stubbed(ctx, () => ({
			sdpAnswer: "v=0 answer",
			start: async options => {
				options.callbacks.onPhase("listening");
				options.callbacks.onTranscript({ role: "user", turn: 1, text: "list files", final: true });
			},
			// Like the real controller: the terminal callback fires once, however often stop() runs.
			stop: async options => {
				if (ended) return;
				ended = true;
				options.callbacks.onTerminal();
			},
		}));
		const phases: string[] = [];
		const transcripts: string[] = [];
		const ends: (Error | undefined)[] = [];

		const live = await controller.startRemote({
			sdpOffer: "v=0 offer",
			onPhase: phase => {
				phases.push(phase);
				throw new Error("observer bug");
			},
			onTranscript: transcript => transcripts.push(transcript.text),
			onEnd: error => ends.push(error),
		});

		expect(created[0]?.sdpOffer).toBe("v=0 offer");
		expect(live).toMatchObject({ sdpAnswer: "v=0 answer", voice: "vale" });
		expect(phases).toEqual(["listening"]);
		expect(transcripts).toEqual(["list files"]);
		// A throwing observer must not end the call.
		expect(controller.active).toBe(true);
		await expect(controller.startRemote({ sdpOffer: "v=0 again" })).rejects.toThrow("already active");

		await controller.handleCommand();
		await live.stop();
		expect(ends).toEqual([undefined]);
	});

	it("lets exactly one of two starts queued behind a closing session win", async () => {
		const { ctx } = createContext();
		const cleanup = Promise.withResolvers<void>();
		// The first session's teardown stays pending, so later starts wait on its cleanup.
		const { controller, created } = stubbed(ctx, index => ({
			sdpAnswer: `answer ${index}`,
			stop: () => (index === 0 ? cleanup.promise : Promise.resolve()),
		}));

		await controller.startRemote({ sdpOffer: "first" });
		// The call drops on its own: the slot frees at once, its cleanup does not.
		created[0]!.callbacks.onTerminal(new Error("sideband closed"));
		const pending = [controller.startRemote({ sdpOffer: "a" }), controller.startRemote({ sdpOffer: "b" })];
		cleanup.resolve();
		const results = await Promise.allSettled(pending);

		expect(results.map(result => result.status).sort()).toEqual(["fulfilled", "rejected"]);
		expect(results.find(result => result.status === "rejected")).toMatchObject({
			reason: expect.objectContaining({ message: expect.stringContaining("already active") }),
		});
		expect(created).toHaveLength(2);
		expect(controller.active).toBe(true);
	});

	it("settles the finished spoken reply with its complete text", async () => {
		const { ctx } = createContext();
		const view = { message: signal(undefined), transient: signal(false), finalized: signal(false) };
		const present = vi.fn((..._args: Parameters<InteractiveModeContext["presentAssistant"]>) => view);
		Object.assign(ctx, { presentAssistant: present });
		const { controller } = stubbed(ctx, () => ({
			start: async options =>
				options.callbacks.onTranscript({ role: "assistant", turn: 1, text: "Hello there", final: true }),
		}));
		try {
			await controller.handleCommand();
			expect(present).toHaveBeenCalledTimes(1);
			const [message] = present.mock.calls[0]!;
			expect(message?.content).toEqual([{ type: "text", text: "Hello there" }]);
			expect(view.finalized()).toBe(true);
		} finally {
			await controller.stop();
		}
	});

	it("shows the user's finished spoken turn above the reply still streaming to it", async () => {
		const { ctx } = createContext();
		const block = { id: "reply" };
		const view = { block, message: signal(undefined), transient: signal(false), finalized: signal(false) };
		Object.assign(ctx, { presentAssistant: vi.fn(() => view) });
		const present = vi.fn((..._args: Parameters<InteractiveModeContext["present"]>) => block);
		Object.assign(ctx, { present });
		const { controller } = stubbed(ctx, () => ({
			start: async options => {
				options.callbacks.onTranscript({ role: "user", turn: 1, text: "Keep the", final: false });
				options.callbacks.onTranscript({ role: "assistant", turn: 1, text: "Got it,", final: false });
				options.callbacks.onTranscript({ role: "user", turn: 1, text: "Keep the custom kvd", final: true });
			},
		}));
		try {
			await controller.handleCommand();
			// The partial stays in the visualizer; only the final turn becomes a row.
			expect(present).toHaveBeenCalledTimes(1);
			const [factory, options] = present.mock.calls[0]!;
			expect<unknown>(options?.before).toBe(block);
			const [row] = resolveChildren(factory())();
			const body = row?.children().find(child => child.kind === "text");
			expect(body?.props()).toMatchObject({ spans: [{ t: "Keep the custom kvd" }] });
		} finally {
			await controller.stop();
		}
	});

	it("captions only speech still coming in, never a turn already in the conversation", async () => {
		const { ctx, dialogs } = createContext();
		const { controller, created } = stubbed(ctx);
		await controller.handleCommand();
		const say = (turn: number, text: string, final: boolean) =>
			created[0]!.callbacks.onTranscript({ role: "user", turn, text, final });
		const find = (node: UiNode): UiNode | undefined => {
			const props = node.props();
			if ("role" in props && props.role === "omp.app.live.transcript") return node;
			return node.children().map(find).find(Boolean);
		};
		const caption = () => find(dialogs[0]!.node)?.props();
		try {
			say(1, "Keep the", false);
			expect(caption()).toMatchObject({ hidden: false, spans: [{ t: "Keep the" }] });
			say(1, "Keep the custom kvd", true);
			expect(caption()).toMatchObject({ hidden: true });
			say(2, "And run", false);
			expect(caption()).toMatchObject({ hidden: false, spans: [{ t: "And run" }] });
			created[0]!.callbacks.onTranscript(undefined);
			expect(caption()).toMatchObject({ hidden: true });
		} finally {
			await controller.stop();
		}
	});

	it("holds a live.sleepPrevention assertion while the call is connected and releases it on disconnect", async () => {
		const { ctx } = createContext({ "live.sleepPrevention": "display" });
		const release = vi.fn();
		const start = vi.spyOn(PowerAssertion, "start").mockImplementation(() => ({ stop: release }) as never);
		const { controller, created } = stubbed(ctx);

		await controller.handleCommand();
		expect(start).toHaveBeenCalledTimes(1);
		expect(start.mock.calls[0]?.[0]).toMatchObject({ idle: true, display: true, system: false });
		expect(release).not.toHaveBeenCalled();

		created[0]!.callbacks.onTerminal(new Error("sideband closed"));
		expect(release).toHaveBeenCalledTimes(1);
		await controller.stop();
		expect(release).toHaveBeenCalledTimes(1);
	});

	it("takes no sleep hold for a live call by default", async () => {
		const { ctx } = createContext();
		const start = vi.spyOn(PowerAssertion, "start");
		const { controller } = stubbed(ctx);
		await controller.handleCommand();
		await controller.stop();
		expect(start).not.toHaveBeenCalled();
	});

	it("rejects an extension start without an SDP offer before creating a session", async () => {
		const { ctx, dialogs } = createContext();
		const factory = vi.fn((options: LiveSessionControllerOptions) => new LiveSessionController(options));
		const controller = new LiveCommandController(ctx, factory);
		for (const sdpOffer of [undefined, "  "]) {
			await expect(controller.startRemote({ sdpOffer } as unknown as ExtensionLiveStartOptions)).rejects.toThrow(
				"non-empty sdpOffer",
			);
		}
		expect(factory).not.toHaveBeenCalled();
		expect(dialogs).toEqual([]);
		expect(controller.active).toBe(false);
	});

	it("surfaces a session factory failure from `/live` and puts the composer back", async () => {
		const { ctx, shell, dialogs } = createContext();
		const controller = new LiveCommandController(ctx, () => {
			throw new Error("factory broke");
		});
		await expect(controller.handleCommand()).rejects.toThrow("factory broke");
		expect(dialogs.every(dialog => dialog.closed)).toBe(true);
		expect(shell.overlays.open()).toBe(false);
		expect(controller.active).toBe(false);
	});
});

describe("LiveSessionController with a caller-owned peer", () => {
	/** A started session over a stubbed transport; `server` emits server events to it. */
	async function remotePeer(options: { onSend?: (message: object) => void; extractText?: boolean } = {}) {
		let onEvent: ((event: LiveServerEvent) => void) | undefined;
		// bun types a class export's spy implementation as `never`; the controller needs only a
		// constructible stand-in, so a plain function (called with `new`) suffices.
		const transport = vi.spyOn(liveTransport, "LiveTransport") as unknown as {
			mockImplementation(implementation: (options: LiveTransportOptions) => object): void;
		};
		transport.mockImplementation(function (transportOptions: LiveTransportOptions) {
			onEvent = transportOptions.callbacks.onEvent;
			return {
				connect: async () => {},
				setMuted: async () => {},
				send: async (message: object) => options.onSend?.(message),
				close: async () => {},
				sdpAnswer: "v=0 answer",
			};
		});
		let emit: ((event: AgentSessionEvent) => void) | undefined;
		const delegated: string[] = [];
		const phases: string[] = [];
		const session = new LiveSessionController({
			session: {
				modelRegistry: { authStorage: { credentials: { hasOAuth: () => true } } },
				settings: Settings.isolated(),
				sessionId: "s1",
				messages: [],
				sessionManager: { getSessionId: () => "s1", appendCustomEntry: () => "" },
				subscribe: (listener: (event: AgentSessionEvent) => void) => {
					emit = listener;
					return () => {};
				},
				sendCustomMessage: async (message: { content: string }) => {
					delegated.push(message.content);
				},
			} as unknown as LiveSessionControllerOptions["session"],
			extractAssistantText: message =>
				(message.content as { type: string; text?: string }[]).map(block => block.text ?? "").join(""),
			sdpOffer: "v=0 offer",
			callbacks: {
				onPhase: phase => phases.push(phase),
				onLevels: () => {},
				onTranscript: () => {},
				onTerminal: () => {},
			},
		});
		await session.start();
		const delegate = (id: string, text: string) =>
			onEvent!({
				type: "delegation.created",
				item: { type: "delegation", target: "client", id, content: [{ type: "input_text", text }] },
			});
		return { session, phases, delegated, server: (event: LiveServerEvent) => onEvent!(event), delegate, emit: emit! };
	}

	it("mutes by phase only and reports no levels", () => {
		const phases: string[] = [];
		const levels: number[][] = [];
		const session = new LiveSessionController({
			session: {} as unknown as LiveSessionControllerOptions["session"],
			extractAssistantText: () => "",
			sdpOffer: "v=0 offer",
			callbacks: {
				onPhase: phase => phases.push(phase),
				onLevels: (input, output) => levels.push([input, output]),
				onTranscript: () => {},
				onTerminal: () => {},
			},
		});
		session.toggleMute();
		expect(phases.at(-1)).toBe("muted");
		expect(session.muted).toBe(true);
		expect(levels).toEqual([]);
	});

	it("keeps a muted call muted when the server starts the session or delegates work", async () => {
		const { session, phases, delegated, server, delegate } = await remotePeer();
		session.toggleMute();
		server({ type: "session.started", session: { id: "rtc_1" } });
		delegate("d1", "list files");
		expect(delegated).toEqual(["list files"]);
		// A remote peer re-enables its microphone on any phase but `muted`.
		expect(phases.slice(phases.indexOf("muted"))).toEqual(["muted"]);
		session.toggleMute();
		expect(phases.at(-1)).toBe("working");
		await session.stop();
	});

	it("hands the voice the answer when the run pauses on background work", async () => {
		const sent: { delegation_item_id?: string; content?: { text: string }[] }[] = [];
		const sentTwice = Promise.withResolvers<void>();
		const { session, phases, delegate, emit } = await remotePeer({
			onSend: message => {
				sent.push(message);
				if (sent.length === 2) sentTwice.resolve();
			},
		});
		const answer = (text: string) =>
			[{ role: "assistant", content: [{ type: "text", text }] }] as unknown as AgentMessage[];

		delegate("d1", "how is the work going?");
		// The session continuing the model's own work (a retry) is no answer yet.
		emit({ type: "agent_pause", messages: answer("Retrying."), yielded: false, awaiting: false });
		// The model answered; subagents it started keep the run open, so no `agent_end` comes now.
		emit({ type: "agent_pause", messages: answer("Two of five tasks are done."), yielded: true, awaiting: true });
		expect(phases.at(-1)).not.toBe("working");
		// The run's end, much later, must not repeat the answer the voice already has.
		emit({ type: "agent_end", messages: answer("Two of five tasks are done.") });
		delegate("d2", "and now?");
		emit({ type: "agent_pause", messages: answer("All five are done."), yielded: true, awaiting: false });
		await sentTwice.promise;

		expect(sent.map(message => [message.delegation_item_id, message.content?.[0]?.text])).toEqual([
			["d1", expect.stringContaining("Two of five tasks are done.")],
			["d2", expect.stringContaining("All five are done.")],
		]);
		await session.stop();
	});
});
