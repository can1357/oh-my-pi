import { batch, type JSXNode } from "@oh-my-pi/pi-tui";
import { logger, toError } from "@oh-my-pi/pi-utils";
import { LiveSessionController, type LiveSessionControllerOptions, type LiveTranscript } from "../../live/controller";
import { spokenAssistantMessage } from "../../session/transcript/transcript-render-helpers";
import { vocalizer } from "../../tts/vocalizer";
import type { AssistantView, InteractiveModeContext } from "../types";
import type { OverlayHandle } from "../../ui/shell";
import { createLiveCallModel, type LiveCallModel, LiveVisualizer } from "../../ui/apps/live-visualizer";
import { SpokenTurnBlock } from "../../ui/transcript/messages/frame";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import type { ExtensionLiveSession, ExtensionLiveStartOptions } from "../../extensibility/extensions/types";
import {
	cfgLiveInputDevice,
	cfgLiveModel,
	cfgLiveOutputDevice,
	cfgLiveProvider,
	cfgLiveSleepPrevention,
	liveHostDeviceChoice,
	resolveLiveVoice,
} from "../../live/settings";
import { listHostAudioDevices } from "../../live/devices";
import { LIVE_VOICE_MODELS, liveModelPickerItems, type LiveVoiceModel } from "../../live/models";
import { LIVE_MODEL } from "../../live/protocol";
import { remoteAudioEndpoints, type RemoteAudioState } from "../../live/remote-audio";
import {
	type HostAudioDevices,
	type LiveDeviceKind,
	type LiveRoute,
	liveDevicePickerItems,
	liveRouteChange,
} from "../../live/routes";
import { hasCodexLogin } from "../../live/transport";
import { peekStencilAuth } from "../../stencil/credential";
import { LiveDevicePicker } from "../../ui/apps/live-visualizer/device-picker";
import { LiveModelPicker } from "../../ui/apps/live-visualizer/model-picker";
import type { LiveCallDevices } from "../../ui/apps/live-visualizer";
import { bottomSheetView, firstOfKind } from "./selector-views";
import { type PowerAssertionHandle, startPowerAssertion } from "../../session/power-assertion-backend";

const ANIMATION_INTERVAL_MS = 80;
type LiveSessionFactory = (options: LiveSessionControllerOptions) => LiveSessionController;
/** A started session, or the connect failure `#finish` has already shown and cleaned up. */
type LiveStartOutcome = { session: LiveSessionController } | { error: Error };

/** How the live bar names the microphone and speaker of `route`. */
function routeDevices(route: LiveRoute, host: HostAudioDevices): LiveCallDevices {
	if (route.kind === "remote") return { input: `Remote: ${route.label}`, output: `Remote: ${route.label}` };
	const name = (devices: HostAudioDevices["inputs"], id: string | undefined): string =>
		(devices.find(device => device.id === id) ?? devices.find(device => device.isDefault))?.name ?? "System default";
	return { input: name(host.inputs, route.inputDevice), output: name(host.outputs, route.outputDevice) };
}

/** Runs an extension's live observer; its failures are logged, never turned into a session failure. */
function notifyRemote(callback: () => void): void {
	try {
		callback();
	} catch (cause) {
		logger.warn("Live session observer threw", { error: toError(cause).message });
	}
}

/** Owns the composer-replacing visualizer and realtime session lifecycle for `/live`. */
export class LiveCommandController {
	readonly #ctx: InteractiveModeContext;
	readonly #createSession: LiveSessionFactory | undefined;

	#session: LiveSessionController | undefined;
	#settling: Promise<void> | undefined;
	#visualizer: LiveCallModel | undefined;
	/** The visualizer in the composer's place; closing it brings the composer back. */
	#visualizerHandle: OverlayHandle | undefined;
	#animationInterval: NodeJS.Timeout | undefined;
	#resumeVocalizer: (() => void) | undefined;
	#assistantTranscript: AssistantView | undefined;
	#assistantTranscriptTurn = 0;
	#assistantTranscriptStartedAt = 0;
	/** The user's last spoken turn shown in the transcript. */
	#userTranscriptTurn = 0;
	/** Sleep hold (`live.sleepPrevention`) taken once a call connects and released when it ends. */
	#powerAssertion: PowerAssertionHandle | undefined;

	constructor(ctx: InteractiveModeContext, createSession?: LiveSessionFactory) {
		this.#ctx = ctx;
		this.#createSession = createSession;
	}

	/** Whether a live session is connected, connecting, or closing. */
	get active(): boolean {
		return this.#session !== undefined || this.#settling !== undefined;
	}

	/**
	 * Start live mode, or stop the currently active session. `viewers` are the remote viewers when the user asked:
	 * one that leaves before the call starts must fail it, not hand it to the host's microphone.
	 */
	async handleCommand(viewers: RemoteAudioState = remoteAudioEndpoints.state()): Promise<void> {
		if (this.#session) {
			await this.stop();
			return;
		}
		while (this.#settling) await this.#settling;
		// Another start may have claimed the slot while the previous session finished closing.
		if (this.#session) return;
		// A connect failure was already shown; anything else (factory, mounting) propagates.
		await this.#start(resolveLiveVoice(this.#ctx.settings), undefined, viewers);
	}

	/**
	 * Start a live session whose audio runs on a caller-owned WebRTC peer. The visualizer shows
	 * it as it shows `/live`, and `/live` or the stop key ends it.
	 */
	async startRemote(options: ExtensionLiveStartOptions): Promise<ExtensionLiveSession> {
		// Untyped callers: without an offer the controller would open the host microphone instead.
		if (typeof options.sdpOffer !== "string" || !options.sdpOffer.trim()) {
			throw new Error("startLive requires a non-empty sdpOffer");
		}
		while (this.#settling) await this.#settling;
		const voice = resolveLiveVoice(this.#ctx.settings, options.voice);
		const outcome = await this.#start(voice, options);
		if ("error" in outcome) throw outcome.error;
		const { session } = outcome;
		const stop = async (): Promise<void> => {
			if (this.#session === session) await this.stop();
			else await session.stop();
		};
		const sdpAnswer = session.sdpAnswer;
		if (sdpAnswer === undefined) {
			await stop();
			throw new Error("The live session stopped before its SDP answer was available");
		}
		return { sdpAnswer, voice, stop };
	}

	/** Stop the active live session and restore the editor. */
	async stop(): Promise<void> {
		const session = this.#session;
		if (!session) {
			if (this.#settling) await this.#settling;
			return;
		}
		try {
			await session.stop();
		} catch (cause) {
			this.#finish(session, toError(cause));
		} finally {
			this.#finish(session);
		}
	}

	/** Release UI resources during synchronous InteractiveMode teardown. */
	dispose(): void {
		const session = this.#session;
		if (session) {
			this.#finish(session);
			void session.stop().catch(cause => {
				logger.debug("Live session teardown failed", { error: toError(cause).message });
			});
		} else {
			this.#restoreEditor();
		}
	}

	/**
	 * Starts a session. A connect failure is shown, cleaned up and returned; the slot check and
	 * claim (`#session = session`) run synchronously, so concurrent starts cannot both win.
	 */
	async #start(
		voice: string | undefined,
		remote?: ExtensionLiveStartOptions,
		viewers?: RemoteAudioState,
	): Promise<LiveStartOutcome> {
		if (this.#session) throw new Error("A live session is already active");
		this.#assistantTranscriptTurn = 0;
		this.#assistantTranscriptStartedAt = 0;
		this.#userTranscriptTurn = 0;
		const visualizer = createLiveCallModel();
		this.#mountVisualizer(visualizer);

		const options: LiveSessionControllerOptions = {
			session: this.#ctx.session,
			extractAssistantText: message => this.#ctx.extractAssistantText(message),
			voice,
			instructions: remote?.instructions,
			sdpOffer: remote?.sdpOffer,
			viewers,
			callbacks: {
				onPhase: phase => {
					notifyRemote(() => remote?.onPhase?.(phase));
					if (this.#visualizer !== visualizer) return;
					visualizer.setPhase(phase);
				},
				onLevels: input => {
					if (this.#visualizer !== visualizer) return;
					visualizer.setInputLevel(input);
				},
				onTranscript: transcript => {
					if (transcript) notifyRemote(() => remote?.onTranscript?.(transcript));
					if (this.#visualizer !== visualizer) return;
					if (!transcript) {
						visualizer.clearTranscript();
					} else if (transcript.role === "user") {
						visualizer.setTranscript(transcript.text);
						if (transcript.final) this.#presentUserTranscript(transcript);
					} else {
						this.#presentAssistantTranscript(transcript);
					}
				},
				onTerminal: error => {
					this.#finish(session, error);
					notifyRemote(() => remote?.onEnd?.(error));
				},
				onRoute: route => {
					if (this.#visualizer !== visualizer) return;
					visualizer.setDevices(routeDevices(route, listHostAudioDevices()));
				},
				onVoiceModel: model => {
					if (this.#visualizer !== visualizer) return;
					visualizer.setVoiceModel(LIVE_VOICE_MODELS[model].label);
				},
			},
		};
		let session: LiveSessionController;
		try {
			session = this.#createSession ? this.#createSession(options) : new LiveSessionController(options);
		} catch (cause) {
			// No session to finish: put the editor back before the failure propagates.
			this.#restoreEditor();
			throw cause;
		}
		this.#session = session;

		try {
			await session.start();
		} catch (cause) {
			const error = toError(cause);
			if (this.#session === session) {
				await session.stop();
				this.#finish(session, error);
			}
			return { error };
		}
		// The call may already have ended (e.g. onTerminal during start); only hold for a live one.
		if (this.#session === session) this.#acquirePowerAssertion();
		return { session };
	}

	/**
	 * Shows the user's finished spoken turn as its own row. Its transcription settles after the
	 * reply to it may have started streaming, so it goes above a spoken reply still in flight.
	 */
	#presentUserTranscript(transcript: LiveTranscript): void {
		if (transcript.turn <= this.#userTranscriptTurn) return;
		this.#userTranscriptTurn = transcript.turn;
		const { text } = transcript;
		this.#ctx.present(() => SpokenTurnBlock({ text }), { before: this.#assistantTranscript?.block });
	}

	#presentAssistantTranscript(transcript: LiveTranscript): void {
		if (
			transcript.turn < this.#assistantTranscriptTurn ||
			(transcript.turn === this.#assistantTranscriptTurn && !this.#assistantTranscript)
		) {
			return;
		}
		if (transcript.turn > this.#assistantTranscriptTurn) {
			this.#finalizeAssistantTranscript();
			this.#assistantTranscriptTurn = transcript.turn;
		}

		if (!this.#assistantTranscript) this.#assistantTranscriptStartedAt = Date.now();
		const message = spokenAssistantMessage(transcript.text, this.#assistantTranscriptStartedAt);
		const view = this.#assistantTranscript ?? this.#ctx.presentAssistant(message, { spoken: true });
		this.#assistantTranscript = view;
		batch(() => {
			view.message.set(message);
			view.transient.set(!transcript.final);
		});
		if (transcript.final) {
			view.finalized.set(true);
			this.#assistantTranscript = undefined;
			this.#assistantTranscriptStartedAt = 0;
		}
	}

	#finalizeAssistantTranscript(): void {
		const view = this.#assistantTranscript;
		if (!view) return;
		view.finalized.set(true);
		this.#assistantTranscript = undefined;
		this.#assistantTranscriptStartedAt = 0;
	}

	#mountVisualizer(visualizer: LiveCallModel): void {
		this.#visualizer = visualizer;
		const stopKeys = this.#ctx.keybindings.keysFor("app.live.toggle").map(canonicalKeyId);
		this.#visualizerHandle = this.#ctx.showEditorAreaDialog(() =>
			LiveVisualizer({
				model: visualizer,
				onStop: () => {
					void this.stop().catch(cause => this.#ctx.showError(toError(cause).message));
				},
				onToggleMute: () => this.#session?.toggleMute(),
				onPickDevice: kind => this.#showDevicePicker(kind),
				onPickModel: () => this.#showModelPicker(),
				stopKeys,
			}),
		);
		this.#resumeVocalizer = vocalizer.suspend();
		let frame = 0;
		this.#animationInterval = setInterval(() => {
			if (this.#visualizer !== visualizer) return;
			frame += 1;
			visualizer.setFrame(frame);
		}, ANIMATION_INTERVAL_MS);
	}
	/** The live bar's microphone or speaker picker; a pick moves the call's audio (see `liveRouteChange`). */
	#showDevicePicker(kind: LiveDeviceKind): void {
		const session = this.#session;
		const route = session?.route;
		if (!session || !route) {
			this.#ctx.showStatus("This call's audio runs on the app that started it");
			return;
		}
		const remote = remoteAudioEndpoints.state();
		const { items, current } = liveDevicePickerItems(kind, listHostAudioDevices(), remote, route);
		this.#showPicker("live-device", close =>
			LiveDevicePicker({
				kind,
				items,
				current,
				onPick: id => {
					close();
					this.#pickDevice(session, kind, id);
				},
				onCancel: close,
			}),
		);
	}

	/** The live bar's voice model picker; a pick continues the call on that model. */
	#showModelPicker(): void {
		const session = this.#session;
		const current = session?.voiceModel;
		// No model to pick: the call is not up yet, or its server picks (the panel shows no button then).
		if (!session || !current) return;
		const { route } = session;
		if (!route) {
			this.#ctx.showStatus("This call's audio runs on the app that started it");
			return;
		}
		const { authStorage } = this.#ctx.session.modelRegistry;
		const items = liveModelPickerItems(route, {
			codex: hasCodexLogin(authStorage),
			stencil: peekStencilAuth(authStorage).status !== "missing",
		});
		this.#showPicker("live-model", close =>
			LiveModelPicker({
				items,
				current,
				onPick: model => {
					close();
					void this.#switchModel(session, model);
				},
				onCancel: close,
			}),
		);
	}

	/** Shows a live-bar picker: Tern places its own sheet, the terminal gets a bottom one. */
	#showPicker(key: string, picker: (close: () => void) => JSXNode): void {
		const handle = this.#ctx.shell.overlays.show(
			() => {
				const view = picker(() => handle.close());
				return this.#ctx.shell.native() ? view : bottomSheetView(key, view);
			},
			{ focus: root => firstOfKind(root, "picker") },
		);
	}

	/** Continues the call on `model`; later calls of this omp session start on it, the saved settings staying. */
	async #switchModel(session: LiveSessionController, model: LiveVoiceModel): Promise<void> {
		if (session.voiceModel === model) return;
		try {
			await session.switchModel(model);
		} catch (cause) {
			this.#showRefusal(session, cause);
			return;
		}
		// Ended while it switched.
		if (this.#session !== session) return;
		const { provider, label } = LIVE_VOICE_MODELS[model];
		cfgLiveProvider.override(this.#ctx.settings, provider);
		if (model !== LIVE_MODEL) cfgLiveModel.override(this.#ctx.settings, model);
		this.#ctx.showStatus(`Session-only voice model: ${label}. Set live.provider and live.model to keep it.`);
	}

	/** Shows why `session` refused a switch; a failed reconnect ended the call, whose end showed the error. */
	#showRefusal(session: LiveSessionController, cause: unknown): void {
		if (this.#session === session) this.#ctx.showError(toError(cause).message);
	}

	#pickDevice(session: LiveSessionController, kind: LiveDeviceKind, id: string): void {
		const change = liveRouteChange(
			kind,
			id,
			session.route,
			remoteAudioEndpoints.state(),
			listHostAudioDevices(),
			liveHostDeviceChoice(this.#ctx.settings),
		);
		if (!change) return;
		if (change.device !== undefined) {
			(kind === "input" ? cfgLiveInputDevice : cfgLiveOutputDevice).set(this.#ctx.settings, change.device);
		}
		if (change.route) void session.switchRoute(change.route).catch(cause => this.#showRefusal(session, cause));
	}

	#finish(session: LiveSessionController, error?: Error): void {
		if (this.#session !== session) return;
		this.#session = undefined;
		this.#releasePowerAssertion();
		this.#restoreEditor();
		if (error) {
			// A text request can run beside the call and goes on after it.
			this.#ctx.showError(error.message, { keepTurn: true });
		} else if (session.endedIdleAfterMinutes !== undefined) {
			const minutes = session.endedIdleAfterMinutes;
			this.#ctx.showStatus(
				`Live call ended after ${minutes} ${minutes === 1 ? "minute" : "minutes"} without speech or agent work`,
			);
		}
		const settling = session.stop().catch(cause => {
			logger.debug("Live session cleanup failed", { error: toError(cause).message });
		});
		this.#settling = settling;
		void settling.finally(() => {
			if (this.#settling === settling) this.#settling = undefined;
		});
	}

	#acquirePowerAssertion(): void {
		if (this.#powerAssertion) return;
		const mode = cfgLiveSleepPrevention.get(this.#ctx.settings);
		if (mode === "off") return;
		this.#powerAssertion = startPowerAssertion({
			reason: "omp live call",
			idle: true,
			display: mode === "display",
			system: false,
			user: false,
		});
	}

	#releasePowerAssertion(): void {
		const assertion = this.#powerAssertion;
		this.#powerAssertion = undefined;
		assertion?.stop();
	}

	#restoreEditor(): void {
		this.#finalizeAssistantTranscript();
		if (this.#animationInterval) {
			clearInterval(this.#animationInterval);
			this.#animationInterval = undefined;
		}
		this.#resumeVocalizer?.();
		this.#resumeVocalizer = undefined;
		this.#visualizer = undefined;
		const handle = this.#visualizerHandle;
		this.#visualizerHandle = undefined;
		handle?.close();
	}
}
