import type { ApiKeyResolver } from "@oh-my-pi/pi-ai";
import { isTranscriptionApi, transcribeAudio } from "@oh-my-pi/pi-ai/transcription";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";
import { openMicrophone } from "../utils/microphone";
import type { ModelBrowserRegistry } from "../modes/view-model/overlays/model-browser";
import { logger } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { type RoleChainCandidate, resolveConfiguredModelPatterns, resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { type Settings, settings } from "../config/settings";
import { type SttStreamHandle, sttClient } from "./asr-client";
import { claimMissingLocalModel, missingLocalModelMessage, reportMissingLocalModel } from "../downloads/missing-model";
import { isSttModelCached, loadSttModel, missingSttFiles } from "./downloader";
import { resolveSttModelSpec, type SttModelKey } from "./models";
import { evaluateSubmitTrigger } from "./submit-trigger";
import { encodePcm16Wav, floatToPcm16, rmsLevel } from "./wav";

import { cfgSttEnabled, cfgSttLanguage, cfgSttSubmitTrigger } from "./settings";

export type SttState = "idle" | "recording" | "transcribing";

/** How a capture reports progress and state to its host. */
export interface SttCallbacks {
	showWarning(msg: string): void;
	showStatus(msg: string): void;
	/** Withdraw a stale dictation status (e.g. "No speech detected."): this capture's text landed. */
	clearStatus(): void;
	onStateChange(state: SttState): void;
	/** The microphone's loudness (RMS, 0–1) for each captured chunk while recording. */
	onLevel?(level: number): void;
	/** Keep this capture as a draft, without interpreting submit commands. */
	manualSubmit?: boolean;
}

/** The slice of a text input the controller dictates into. */
export interface SttTarget {
	setVolatileText(text: string): void;
	clearVolatileText(): void;
	commitVolatileText(text: string): void;
	submit(): void;
	deleteBeforeCursor(count: number): void;
}

interface CaptureHandle {
	stop(): void;
}

/** Opens the microphone; `signal` aborts a start the OS has not answered yet (an unanswered permission prompt). */
type CaptureFactory = (
	onAudio: (error: Error | null, samples: Float32Array) => void,
	signal: AbortSignal,
) => Promise<CaptureHandle>;

/** Closes a microphone that opened after its start was cancelled; the capture is already torn down. */
function stopLateRecorder(recorder: CaptureHandle): void {
	try {
		recorder.stop();
	} catch (err) {
		logger.debug("stt: late recorder stop failed", { error: err instanceof Error ? err.message : String(err) });
	}
}

interface SttRegistry extends ModelBrowserRegistry {
	resolver(model: Model<Api>, sessionId?: string): ApiKeyResolver;
}

export interface STTControllerDependencies {
	settings: Settings;
	registry: SttRegistry;
	getSessionId?: () => string;
	getSessionProvider?: () => string | undefined;
}

/** `modelRoles.dictation` candidates in order; offline mode keeps only the session provider's models. */
function resolveDictationCandidates(
	settings: Settings,
	registry: ModelBrowserRegistry,
	sessionProvider: string | undefined,
): RoleChainCandidate[] {
	const pool = roleCandidatePool("dictation", settings, registry);
	return resolveRoleChain("dictation", settings, pool).filter(
		candidate => !cfgOffline.get(settings) || candidate.model.provider === sessionProvider,
	);
}

/**
 * Whether dictation can start: `stt.enabled` is on and, in offline mode, a dictation model matches the session
 * provider. Online without a candidate, the built-in local model runs.
 */
export function isDictationAvailable(
	settings: Settings,
	registry: ModelBrowserRegistry,
	sessionProvider: string | undefined,
): boolean {
	if (!cfgSttEnabled.get(settings)) return false;
	return !cfgOffline.get(settings) || resolveDictationCandidates(settings, registry, sessionProvider).length > 0;
}

/** Coordinates native microphone capture with streaming local or buffered cloud transcription. */
export class STTController {
	#state: SttState = "idle";
	#resolvedModelKey: SttModelKey | null = null;
	#toggling = false;
	#stopAfterStart = false;
	/** Cancels the start in flight: its model preflight wait and whatever start step follows it. */
	#startAbort: AbortController | null = null;
	#disposed = false;
	/** The accelerated-device fallback warning is shown once per controller. */
	#deviceFallbackWarned = false;
	readonly #createCapture: CaptureFactory;
	readonly #settings: Settings;
	readonly #registry: SttRegistry | undefined;
	readonly #getSessionId: (() => string) | undefined;
	readonly #getSessionProvider: (() => string | undefined) | undefined;

	// Live streaming capture.
	#stream: SttStreamHandle | null = null;
	#streamRecorder: CaptureHandle | null = null;
	#streamEditor: SttTarget | null = null;
	/** Callbacks of the running capture, from the {@link start} that began it. */
	#streamCallbacks: SttCallbacks | null = null;
	#streamCommitted = false;
	#streamAbort: AbortController | null = null;
	#streamUtterance = "";

	// Buffered cloud capture.
	#cloudModel: Model<Api> | null = null;
	/** Captured cloud-dictation audio, converted to 16-bit PCM on arrival (half the Float32 footprint). */
	#cloudAudio: Int16Array[] = [];

	/** Creates a controller; tests may replace the hardware capture boundary. */
	constructor();
	constructor(createCapture: CaptureFactory);
	constructor(dependencies: STTControllerDependencies);
	constructor(createCapture: CaptureFactory, dependencies: STTControllerDependencies);
	constructor(
		createCaptureOrDependencies?: CaptureFactory | STTControllerDependencies,
		dependencies?: STTControllerDependencies,
	) {
		if (typeof createCaptureOrDependencies === "function") {
			this.#createCapture = createCaptureOrDependencies;
			this.#settings = dependencies?.settings ?? settings;
			this.#registry = dependencies?.registry;
			this.#getSessionId = dependencies?.getSessionId;
			this.#getSessionProvider = dependencies?.getSessionProvider;
		} else {
			this.#createCapture = openMicrophone;
			this.#settings = createCaptureOrDependencies?.settings ?? settings;
			this.#registry = createCaptureOrDependencies?.registry;
			this.#getSessionId = createCaptureOrDependencies?.getSessionId;
			this.#getSessionProvider = createCaptureOrDependencies?.getSessionProvider;
		}
	}

	get state(): SttState {
		return this.#state;
	}

	#setState(state: SttState, options: SttCallbacks): void {
		this.#state = state;
		options.onStateChange(state);
	}

	/** Start dictating into `editor`, reporting to `options` until the capture ends. A no-op while a
	 *  capture is starting, recording, or transcribing. */
	async start(editor: SttTarget, options: SttCallbacks): Promise<void> {
		if (this.#state === "transcribing") options.showStatus("Transcription in progress...");
		if (this.#disposed || this.#toggling || this.#state !== "idle") return;
		await this.#transition(options, () => this.#start(editor, options));
	}

	/** Stop the running capture and transcribe it. A capture still starting is cancelled: a pending
	 *  model preflight stops waiting (the worker keeps loading), otherwise it stops once it is up.
	 *  A no-op unless starting or recording. */
	async stop(): Promise<void> {
		if (this.#toggling) {
			if (this.#state === "idle" || this.#state === "recording") this.#stopAfterStart = true;
			if (this.#state === "idle") this.#startAbort?.abort();
			return;
		}
		const callbacks = this.#streamCallbacks;
		if (this.#state === "recording" && callbacks) await this.#transition(callbacks, () => this.#stop(callbacks));
	}

	/** Stop a capture that is starting or recording; otherwise start one into `editor`. */
	async toggle(editor: SttTarget, options: SttCallbacks): Promise<void> {
		if (this.#state === "recording" || (this.#toggling && this.#state === "idle")) await this.stop();
		else await this.start(editor, options);
	}

	/** Run one start/stop step, then honor a stop requested while it was in flight. */
	async #transition(options: SttCallbacks, step: () => Promise<void>): Promise<void> {
		this.#toggling = true;
		try {
			await step();
			if (this.#stopAfterStart && this.#state === "recording") {
				this.#stopAfterStart = false;
				await this.#stop(options);
			} else if (this.#state !== "recording") {
				this.#stopAfterStart = false;
			}
		} finally {
			this.#toggling = false;
		}
	}

	#resolveCandidates(): RoleChainCandidate[] {
		if (!this.#registry) return [];
		return resolveDictationCandidates(this.#settings, this.#registry, this.#getSessionProvider?.());
	}

	#resolveCandidate(): RoleChainCandidate | undefined {
		return this.#resolveCandidates()[0];
	}

	#resolveModelKey(model = this.#resolveCandidate()?.model): SttModelKey {
		return resolveSttModelSpec(model?.id).key;
	}

	/** Ready `modelKey` for recording: `undefined` when it is not downloaded, `null` when it failed (already reported). */
	async #ensureDeps(
		options: SttCallbacks,
		modelKey: SttModelKey,
		signal: AbortSignal,
	): Promise<SttModelKey | null | undefined> {
		try {
			const spec = resolveSttModelSpec(modelKey);
			// Checked on every start: files can go, and a precision change needs other ones.
			if (!(await isSttModelCached(modelKey))) return undefined;
			// Keyed on the resolved role model rather than a one-shot flag: changing
			// modelRoles.dictation mid-session loads the new model.
			if (this.#resolvedModelKey === modelKey) return modelKey;
			// Native streaming needs a ready recognizer before the microphone opens;
			// otherwise the first words queue behind a cold model load. Buffered
			// models can still warm in the background while recording.
			if (spec.engine === "sherpa" && spec.mode === "online") await loadSttModel(modelKey, { signal });
			else this.#warmModel(modelKey);
			this.#resolvedModelKey = modelKey;
			return modelKey;
		} catch (err) {
			// A cancelled start is not a setup failure; the worker finishes the load for the next start.
			if (signal.aborted) return null;
			const msg = err instanceof Error ? err.message : "Failed to setup STT dependencies";
			options.showWarning(msg);
			logger.error("STT dependency setup failed", { error: msg });
			return null;
		}
	}

	/** Warm the speech model in the worker without blocking recording. The worker
	 *  memoizes the load, so the stream/transcribe path reuses it and the model is
	 *  hot by the time recording stops. On load failure (corrupt cache, OOM,
	 *  runtime install) invalidate the resolved key so the next toggle re-runs
	 *  preflight and retries instead of skipping it forever. */
	#warmModel(modelKey: SttModelKey): void {
		void loadSttModel(modelKey).catch(err => {
			// Guard against a concurrent model switch clobbering a newer resolution.
			if (!this.#disposed && this.#resolvedModelKey === modelKey) this.#resolvedModelKey = null;
			logger.debug("stt: background model warmup failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		});
	}

	async #start(editor: SttTarget, options: SttCallbacks): Promise<void> {
		const abort = new AbortController();
		this.#startAbort = abort;
		try {
			await this.#startWith(editor, options, abort.signal);
		} finally {
			if (this.#startAbort === abort) this.#startAbort = null;
		}
	}

	async #startWith(editor: SttTarget, options: SttCallbacks, signal: AbortSignal): Promise<void> {
		const first = this.#resolveCandidate();
		if (cfgOffline.get(this.#settings) && !first) {
			options.showWarning("No dictation model matches the active session provider in offline mode.");
			return;
		}
		if (first?.replaces) {
			options.showWarning(
				`Dictation model ${first.replaces} not found; using ${first.model.provider}/${first.model.id}`,
			);
		} else if (!first && this.#registry) {
			// Empty chain: nothing replaced the configured selector, so the built-in local model runs.
			const role = this.#settings.getModelRole("dictation")?.trim();
			const qualified = role
				? (resolveConfiguredModelPatterns(role, this.#settings) ?? [role]).find(pattern => pattern.includes("/"))
				: undefined;
			if (qualified) options.showWarning(`Dictation model ${qualified} not found; using the built-in local model`);
		}
		let model = first?.model;
		if (model && isTranscriptionApi(model.api)) {
			await this.#startBuffered(editor, options, model, signal);
			return;
		}
		if (model && model.api !== "local-inference") {
			options.showWarning(`Unsupported speech-to-text API: ${model.api}`);
			return;
		}

		const firstModelKey = this.#resolveModelKey(model);
		let modelKey = await this.#ensureDeps(options, firstModelKey, signal);
		if (modelKey === undefined) return this.#startWithoutModel(editor, options, firstModelKey, signal);
		if (!modelKey || signal.aborted) return;
		model = this.#resolveCandidate()?.model;
		if (cfgOffline.get(this.#settings) && !model) {
			options.showWarning("No dictation model matches the active session provider in offline mode.");
			return;
		}
		if (model && isTranscriptionApi(model.api)) {
			await this.#startBuffered(editor, options, model, signal);
			return;
		}
		if (model && model.api !== "local-inference") {
			options.showWarning(`Unsupported speech-to-text API: ${model.api}`);
			return;
		}
		const startModelKey = this.#resolveModelKey(model);
		if (startModelKey !== modelKey) {
			modelKey = await this.#ensureDeps(options, startModelKey, signal);
			if (modelKey === undefined) return this.#startWithoutModel(editor, options, startModelKey, signal);
			if (!modelKey || signal.aborted) return;
		}
		if (cfgOffline.get(this.#settings) && model?.provider !== this.#getSessionProvider?.()) {
			options.showWarning("Dictation is unavailable: the active session provider changed in offline mode.");
			return;
		}
		await this.#startStreaming(editor, options, modelKey, signal);
	}

	/**
	 * `missingKey` is not downloaded: record with the next candidate that can run, a downloaded local
	 * model or a cloud model the user configured. Audio never goes to an unconfigured cloud default.
	 */
	async #startWithoutModel(
		editor: SttTarget,
		options: SttCallbacks,
		missingKey: SttModelKey,
		signal: AbortSignal,
	): Promise<void> {
		const missing = await missingSttFiles(missingKey);
		for (const { model, explicit } of this.#resolveCandidates()) {
			if (signal.aborted) return;
			if (explicit && isTranscriptionApi(model.api)) {
				// Not `showWarning`: a warning marks the capture as failed for RPC clients.
				reportMissingLocalModel(missing);
				return this.#startBuffered(editor, options, model, signal);
			}
			if (model.api !== "local-inference") continue;
			const modelKey = this.#resolveModelKey(model);
			if (modelKey === missingKey) continue;
			const ready = await this.#ensureDeps(options, modelKey, signal);
			if (ready === undefined) continue;
			if (ready && !signal.aborted) {
				reportMissingLocalModel(missing);
				await this.#startStreaming(editor, options, ready, signal);
			}
			return;
		}
		// The command is named once per process; later attempts only say why nothing is recording.
		options.showWarning(
			claimMissingLocalModel(missing)
				? missingLocalModelMessage(missing)
				: `Dictation is unavailable: ${missing.label} is not downloaded.`,
		);
	}

	async #stop(options: SttCallbacks): Promise<void> {
		if (this.#cloudModel) await this.#stopBuffered(options);
		else await this.#stopStreaming(options);
	}

	// ── Buffered cloud transcription ────────────────────────────────

	async #startBuffered(
		editor: SttTarget,
		options: SttCallbacks,
		model: Model<Api>,
		signal: AbortSignal,
	): Promise<void> {
		this.#streamEditor = editor;
		this.#streamCallbacks = options;
		this.#streamCommitted = false;
		this.#streamUtterance = "";
		this.#streamAbort = new AbortController();
		this.#cloudModel = model;
		this.#cloudAudio = [];

		let recorder: CaptureHandle;
		try {
			recorder = await this.#createCapture((error, samples) => {
				if (this.#disposed || this.#cloudModel !== model || this.#state !== "recording") return;
				if (error) {
					logger.error("Native microphone capture failed", { error: error.message });
					const recorder = this.#streamRecorder;
					this.#streamRecorder = null;
					try {
						recorder?.stop();
					} catch (cause) {
						logger.debug("stt: microphone cleanup failed", {
							error: cause instanceof Error ? cause.message : String(cause),
						});
					}
					this.#streamAbort?.abort(error);
					this.#streamEditor?.clearVolatileText();
					this.#cleanupCloud();
					this.#setState("idle", options);
					options.showWarning(error.message);
					return;
				}
				options.onLevel?.(rmsLevel(samples));
				if (samples.length > 0) this.#cloudAudio.push(floatToPcm16(samples));
			}, signal);
		} catch (err) {
			this.#streamAbort?.abort();
			this.#cleanupCloud();
			// A cancelled start is not a capture failure.
			if (signal.aborted) return;
			const msg = err instanceof Error ? err.message : "Failed to start microphone capture";
			options.showWarning(msg);
			logger.error("STT recording failed to start", { error: msg });
			return;
		}
		if (signal.aborted) {
			this.#streamAbort?.abort();
			this.#cleanupCloud();
			stopLateRecorder(recorder);
			return;
		}
		this.#streamRecorder = recorder;

		this.#setState("recording", options);
		logger.debug("STT buffered recording started", { model: `${model.provider}/${model.id}` });
	}

	async #stopBuffered(options: SttCallbacks): Promise<void> {
		const model = this.#cloudModel;
		const recorder = this.#streamRecorder;
		const abort = this.#streamAbort;
		if (!model || !abort || !this.#registry) {
			this.#cleanupCloud();
			this.#setState("idle", options);
			return;
		}

		this.#setState("transcribing", options);
		try {
			recorder?.stop();
		} catch (err) {
			logger.debug("stt: buffered recorder stop failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		this.#streamRecorder = null;

		const registry = this.#registry;
		await this.#settleTranscript(
			options,
			"cloud",
			() => {
				if (cfgOffline.get(this.#settings) && model.provider !== this.#getSessionProvider?.()) {
					throw new Error("Dictation is unavailable: the active session provider changed in offline mode.");
				}
				const language = cfgSttLanguage.get(this.#settings);
				return transcribeAudio(
					model,
					{
						audio: encodePcm16Wav(this.#cloudAudio),
						mimeType: "audio/wav",
						fileName: "dictation.wav",
						responseFormat: "json",
						...(language && { language }),
					},
					{
						apiKey: registry.resolver(model, this.#getSessionId?.()),
						signal: abort.signal,
					},
				).then(result => result.text);
			},
			() => this.#cleanupCloud(),
		);
	}

	/**
	 * Await the final transcript, warn on failure unless disposed meanwhile, then insert it,
	 * run `cleanup`, and return to idle; a disposed controller only cleans up.
	 */
	async #settleTranscript(
		options: SttCallbacks,
		kind: "cloud" | "live",
		transcribe: () => Promise<string>,
		cleanup: () => void,
	): Promise<void> {
		let failed = false;
		let finalText = "";
		try {
			finalText = (await transcribe()).trim();
		} catch (err) {
			failed = true;
			if (!this.#disposed) {
				const msg = err instanceof Error ? err.message : "Transcription failed";
				options.showWarning(msg);
				logger.error(`STT ${kind} transcription failed`, { error: msg });
			}
		}
		if (this.#disposed) {
			cleanup();
			return;
		}
		this.#finishTranscript(finalText, failed, options);
		cleanup();
		this.#setState("idle", options);
	}

	#cleanupCloud(): void {
		this.#cloudModel = null;
		this.#cloudAudio = [];
		this.#streamRecorder = null;
		this.#streamEditor = null;
		this.#streamCallbacks = null;
		this.#streamCommitted = false;
		this.#streamAbort = null;
		this.#streamUtterance = "";
	}

	// ── Live streaming ──────────────────────────────────────────────

	/** Segment text gets a leading space once a prior segment is committed, so
	 *  phrases join naturally; the first phrase is inserted at the cursor as-is. */
	#prefixed(text: string): string {
		const normalized = text.replace(/\s+/g, " ").trim();
		if (!normalized) return "";
		return this.#streamCommitted ? ` ${normalized}` : normalized;
	}

	async #startStreaming(
		editor: SttTarget,
		options: SttCallbacks,
		modelKey: SttModelKey,
		signal: AbortSignal,
	): Promise<void> {
		const language = cfgSttLanguage.get(this.#settings);
		this.#streamEditor = editor;
		this.#streamCallbacks = options;
		this.#streamCommitted = false;
		this.#streamUtterance = "";
		this.#streamAbort = new AbortController();
		const stream = sttClient.startStream(modelKey, {
			language: language || undefined,
			signal: this.#streamAbort.signal,
			onPartial: text => {
				if (this.#disposed || this.#state !== "recording") return;
				this.#streamEditor?.setVolatileText(this.#prefixed(text));
			},
			onDeviceFallback: ({ device, fallbackDevice, error }) => {
				if (this.#disposed || this.#deviceFallbackWarned) return;
				this.#deviceFallbackWarned = true;
				options.showWarning(
					`Dictation model could not load on ${device} (${error.split("\n")[0]}); running on ${fallbackDevice} instead, which may be slower.`,
				);
			},
			onSegment: text => {
				if (this.#disposed) return;
				const prefixed = this.#prefixed(text);
				if (prefixed) {
					this.#streamEditor?.commitVolatileText(prefixed);
					this.#streamCommitted = true;
					this.#streamUtterance += prefixed;
				} else {
					this.#streamEditor?.clearVolatileText();
				}
			},
		});
		this.#stream = stream;
		let recorder: CaptureHandle;
		try {
			recorder = await this.#createCapture((error, samples) => {
				if (this.#disposed || this.#stream !== stream || this.#state !== "recording") return;
				if (error) {
					logger.error("Native microphone capture failed", { error: error.message });
					const activeRecorder = this.#streamRecorder;
					this.#streamRecorder = null;
					try {
						activeRecorder?.stop();
					} catch (cause) {
						logger.debug("stt: microphone cleanup failed", {
							error: cause instanceof Error ? cause.message : String(cause),
						});
					}
					this.#streamAbort?.abort(error);
					stream.cancel();
					this.#streamEditor?.clearVolatileText();
					this.#cleanupStream();
					this.#setState("idle", options);
					options.showWarning(error.message);
					return;
				}
				options.onLevel?.(rmsLevel(samples));
				stream.pushAudio(samples);
			}, signal);
		} catch (err) {
			stream.cancel();
			this.#cleanupStream();
			// A cancelled start is not a capture failure.
			if (signal.aborted) return;
			const msg = err instanceof Error ? err.message : "Failed to start microphone capture";
			options.showWarning(msg);
			logger.error("STT recording failed to start", { error: msg });
			return;
		}
		if (signal.aborted) {
			stream.cancel();
			this.#cleanupStream();
			stopLateRecorder(recorder);
			return;
		}
		this.#streamRecorder = recorder;
		this.#setState("recording", options);
		logger.debug("STT live recording started", { modelKey });
	}

	async #stopStreaming(options: SttCallbacks): Promise<void> {
		const stream = this.#stream;
		const recorder = this.#streamRecorder;
		if (!stream) {
			this.#setState("idle", options);
			return;
		}
		this.#setState("transcribing", options);
		// Stop the mic first so no further audio is fed, then flush the worker.
		try {
			recorder?.stop();
		} catch (err) {
			logger.debug("stt: streaming recorder stop failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		this.#streamRecorder = null;

		await this.#settleTranscript(
			options,
			"live",
			() =>
				stream.stop().catch(error => {
					// The worker may have refused the model: the next start loads it again.
					this.#resolvedModelKey = null;
					throw error;
				}),
			() => this.#cleanupStream(),
		);
	}

	#cleanupStream(): void {
		this.#stream = null;
		this.#streamRecorder = null;
		this.#streamEditor = null;
		this.#streamCallbacks = null;
		this.#streamCommitted = false;
		this.#streamAbort = null;
		this.#streamUtterance = "";
	}

	#finishTranscript(finalText: string, failed: boolean, options: SttCallbacks): void {
		if (!this.#streamCommitted && finalText) {
			const prefixed = this.#prefixed(finalText);
			this.#streamEditor?.commitVolatileText(prefixed);
			this.#streamCommitted = true;
			this.#streamUtterance = prefixed;
		} else {
			this.#streamEditor?.clearVolatileText();
		}
		if (!failed) {
			if (this.#streamCommitted) options.clearStatus();
			else options.showStatus("No speech detected.");
		}

		if (!options.manualSubmit && this.#streamCommitted && !failed && this.#streamEditor) {
			const trigger = cfgSttSubmitTrigger.get(this.#settings);
			const { submit, trimTrailing } = evaluateSubmitTrigger(this.#streamUtterance, trigger);
			if (trimTrailing > 0) {
				this.#streamEditor.deleteBeforeCursor(trimTrailing);
			}
			if (submit) {
				this.#streamEditor.submit();
			}
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.#startAbort?.abort();
		if (this.#streamAbort) {
			this.#streamAbort.abort();
			this.#streamAbort = null;
		}
		this.#stream?.cancel();
		try {
			this.#streamRecorder?.stop();
		} catch {
			// best effort cleanup
		}
		this.#cleanupStream();
		this.#cloudModel = null;
		this.#cloudAudio = [];
		this.#state = "idle";
		this.#resolvedModelKey = null;
	}
}
