import { type AuthStorage, type OAuthAccess, withOAuthAccess } from "@oh-my-pi/pi-ai";
import { getProxyForUrl, wrapFetchForProxy } from "@oh-my-pi/pi-ai/utils/proxy";
import { CODEX_BASE_URL, getCodexAccountId, OPENAI_HEADERS } from "@oh-my-pi/pi-catalog/wire/codex";
import { getCodexClientVersion } from "@oh-my-pi/pi-catalog/wire/codex-version";
import { STENCIL_PROVIDER, stencilCloudUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { LiveWebRtcPeer } from "@oh-my-pi/pi-natives";
import { $env, $envExact, CLIENT_IDENTITY, isRecord, logger, toError, USER_AGENT } from "@oh-my-pi/pi-utils";
import { STENCIL_CLIENT_HEADER, STENCIL_SESSION_HEADER } from "@oh-my-pi/pi-wire";
import type { ScopeLike } from "../config/registry";
import { resolveConfigValue } from "../config/resolve-config-value";
import { StencilCredential } from "../stencil/credential";
import { generateCodexAttestation } from "./attestation";
import {
	buildLiveSessionPayload,
	buildLiveSessionUpdate,
	buildSessionClose,
	type LiveClientMessage,
	type LiveInitialItem,
	type LiveServerEvent,
	type LiveUsage,
	parseLiveServerEvent,
} from "./protocol";
import {
	buildStencilSessionStart,
	PublicLiveAdapter,
	parseStencilStartReply,
	STENCIL_LIVE_LABEL,
	STENCIL_TURN_QUIET_MS,
	stencilUpgradeRefusal,
	toPublicLiveMessage,
} from "./public-protocol";
import { cfgLiveApiKey, cfgLiveEndpoint, type LiveProviderChoice } from "./settings";
import { type LiveVoice, matchLiveVoice } from "./voices";

const SIGNALING_URL = `${CODEX_BASE_URL}/codex/realtime/calls?intent=quicksilver&architecture=avas`;
/** The account's live voices, as the Codex voice picker lists them. */
const VOICES_URL = `${CODEX_BASE_URL}/settings/voices?voice_mode=wingman`;
const MAX_ERROR_BODY_LENGTH = 2_048;
const SIDEBAND_CONNECT_ATTEMPTS = 5;
const SIDEBAND_CONNECT_TIMEOUT_MS = 15_000;
const SIDEBAND_USAGE_TIMEOUT_MS = 1_000;
/** Realtime-compatible endpoints may not implement GPT-Live graceful close. */
const SIDEBAND_UNADVERTISED_USAGE_TIMEOUT_MS = 250;
const LIVE_PROVIDER = "openai-codex";
/** Stencil Cloud's live socket: signaling, then the call's events, on one WebSocket. */
const STENCIL_LIVE_PATH = "/v1/live/sessions";
/** Cloud signals OpenAI before it answers `session.start`, so its answer takes longer than a bare socket. */
const STENCIL_START_TIMEOUT_MS = 30_000;
/** Cloud relays OpenAI's `session.closed`: one hop more than Codex's sideband. */
const STENCIL_USAGE_TIMEOUT_MS = 2_000;
/** How Bun's WebSocket reports an upgrade answered with another status. */
export const UPGRADE_STATUS_PATTERN = /Expected 101 status code: (\d{3})/;
const LIVE_ORIGINATOR = "Codex Desktop";
const LIVE_CALL_ID_PATTERN = /^rtc_[\w-]+$/;
/** Proxy scope of a custom live endpoint: `PI_PROXY_LIVE`, else `PI_PROXY`, else the standard variables. */
const LIVE_ENDPOINT_PROXY = "live";
const MAX_ENDPOINT_REDIRECTS = 5;
/** Shape of an environment variable name, e.g. `GEMINI_API_KEY`. */
const ENV_VAR_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
/** Path segments of the Realtime routes themselves, never a call ID. */
const ENDPOINT_ROUTE_SEGMENTS: Record<string, true> = { realtime: true, calls: true };

type Lifecycle = "idle" | "connecting" | "connected" | "closing" | "closed";

/** The service that runs live calls when `live.endpoint` is unset (`live.provider` resolved). */
export type LiveProvider = "codex" | "stencil";

/** The session model provider each live provider bills through, for offline mode. */
const LIVE_MODEL_PROVIDERS: Record<LiveProvider, string> = { codex: LIVE_PROVIDER, stencil: STENCIL_PROVIDER };

/** The live provider of a session model provider (`openai-codex` → Codex, `stencil` → Stencil Cloud). */
export function liveProviderOf(modelProvider: string | undefined): LiveProvider | undefined {
	if (modelProvider === LIVE_MODEL_PROVIDERS.codex) return "codex";
	if (modelProvider === LIVE_MODEL_PROVIDERS.stencil) return "stencil";
	return undefined;
}

/** Whether a ChatGPT login can sign Codex calls. */
export function hasCodexLogin(authStorage: AuthStorage): boolean {
	return authStorage.credentials.hasOAuth(LIVE_PROVIDER);
}

/**
 * The live provider `choice` names: `auto` is Codex with an OpenAI Codex login, else Stencil Cloud with a
 * Stencil credential; with neither it fails, naming both.
 */
export async function resolveLiveProvider(choice: LiveProviderChoice, authStorage: AuthStorage): Promise<LiveProvider> {
	if (choice !== "auto") return choice;
	if (hasCodexLogin(authStorage)) return "codex";
	if (await new StencilCredential(authStorage).resolve()) return "stencil";
	throw new Error(
		`Live voice needs an OpenAI Codex login (/login) or a Stencil account; ${StencilCredential.missingMessage}`,
	);
}

/** `url` with its scheme as a WebSocket's: `ws` for `http`, else `wss`. */
export function webSocketUrl(url: string): URL {
	const socket = new URL(url);
	socket.protocol = socket.protocol === "http:" ? "ws:" : "wss:";
	return socket;
}

/** Stencil Cloud's live socket URL: `/v1/live/sessions` on the Cloud origin, as `ws(s)`. */
export function stencilLiveSessionsUrl(): string {
	return webSocketUrl(stencilCloudUrl(STENCIL_LIVE_PATH)).toString();
}

/**
 * Headers of a call's socket to Stencil Cloud: the Stencil credential and what attributes the call.
 *
 * Fails when no Stencil credential is stored.
 */
export async function stencilSocketHeaders(
	authStorage: AuthStorage,
	sessionId: string,
): Promise<Record<string, string>> {
	const token = await new StencilCredential(authStorage).resolve();
	if (!token) throw new Error(`${STENCIL_LIVE_LABEL}: ${StencilCredential.missingMessage}`);
	return {
		Authorization: `Bearer ${token}`,
		"User-Agent": USER_AGENT,
		[STENCIL_CLIENT_HEADER]: CLIENT_IDENTITY,
		[STENCIL_SESSION_HEADER]: sessionId,
	};
}

/** A custom realtime server that replaces Codex for live calls (the `live.endpoint` setting). */
export interface LiveEndpoint {
	/** Base URL the OpenAI Realtime WebRTC paths hang off, e.g. `http://127.0.0.1:8080/v1`. */
	baseUrl: string;
	/** Resolved bearer key, sent only to this endpoint. */
	apiKey?: string;
}

/**
 * The custom endpoint live calls use, with `live.apiKey` resolved like other configured secrets
 * (literal, environment variable name, or `!command`); `undefined` when `live.endpoint` is empty,
 * so calls go to Codex.
 */
export async function resolveLiveEndpoint(scope: ScopeLike): Promise<LiveEndpoint | undefined> {
	const baseUrl = cfgLiveEndpoint.get(scope)?.trim();
	if (!baseUrl) return undefined;
	const keyConfig = cfgLiveApiKey.get(scope)?.trim();
	if (!keyConfig) return { baseUrl };
	const apiKey = await resolveConfigValue(keyConfig);
	if (!apiKey) throw new Error("live.apiKey resolved to no key: its command failed or printed nothing");
	if (!$envExact(keyConfig) && ENV_VAR_NAME_PATTERN.test(keyConfig)) {
		throw new Error(
			`live.apiKey looks like an environment variable name, but ${keyConfig} is not set. ` +
				"Set that variable, or configure the literal key or a !command that prints it.",
		);
	}
	return { baseUrl, apiKey };
}

/** Where and with which credentials the call's sideband WebSocket connects. */
interface LiveSideband {
	url: string;
	headers: Record<string, string>;
	proxyScope: string;
	/**
	 * Stencil Cloud's `session.start`, sent once the socket opens; the socket connects when Cloud answers
	 * `session.created` with the SDP answer.
	 */
	start?: string;
}

interface LiveSignalingResult {
	answer: string;
	sideband: LiveSideband;
}

class LiveSignalingError extends Error {
	status: number;
	errorMessage: string;

	constructor(status: number, message: string) {
		super(message);
		this.name = "LiveSignalingError";
		this.status = status;
		this.errorMessage = message;
	}
}

/** Callbacks emitted by the live WebRTC transport. */
export interface LiveTransportCallbacks {
	onEvent(event: LiveServerEvent): void;
	/** The native peer's microphone (after processing) and speaker RMS levels in [0, 1]. */
	onLevels(input: number, output: number): void;
}

/** The native peer's devices and microphone processing (all processing on unless turned off). */
export interface LiveHostAudio {
	/** Microphone id from `listAudioDevices().inputs`; unset captures from the system default. */
	inputDeviceId?: string;
	/** Speaker id from `listAudioDevices().outputs`; unset plays through the system default. */
	outputDeviceId?: string;
	echoCancellation?: boolean;
	noiseSuppression?: boolean;
	autoGain?: boolean;
}

/** Configuration required to establish a live call. */
export interface LiveTransportOptions {
	authStorage: AuthStorage;
	/** Custom realtime server; unset runs the call on {@link provider}. */
	endpoint?: LiveEndpoint;
	/**
	 * Service of a call without {@link endpoint}: Codex (the default) on the session's ChatGPT (Codex) login,
	 * or Stencil Cloud on the Stencil credential, billed to the omp pass.
	 */
	provider?: LiveProvider;
	sessionId: string;
	instructions: string;
	/**
	 * Voice id or display name; unset uses the account's selected voice. Codex resolves it against the
	 * account's voice list, failing the connect when it names no voice there; Stencil Cloud and a custom
	 * endpoint get it as is.
	 */
	voice?: string;
	/** Earlier conversation the session starts with. */
	initialItems?: readonly LiveInitialItem[];
	/** Devices and microphone processing of the native peer (no {@link sdpOffer}), which owns the microphone. */
	hostAudio?: LiveHostAudio;
	callbacks: LiveTransportCallbacks;
	signal?: AbortSignal;
	/**
	 * SDP offer from a caller-owned WebRTC peer (one Opus audio track plus an `oai-events`
	 * data channel). When set, no native peer is created: the caller's peer carries the audio,
	 * {@link LiveTransport.sdpAnswer} holds the answer to apply to it, and this transport
	 * keeps only the sideband.
	 */
	sdpOffer?: string;
}

/** A running live call as the session controller drives it, whichever way its audio travels. */
export interface LiveCall {
	/** SDP answer for a caller-owned peer; undefined for a call without one. */
	readonly sdpAnswer: string | undefined;
	/** Voice id the call was opened with; undefined when the account's selected voice is used. */
	readonly voice: string | undefined;
	/** Latest billable duration; `final` once no more can follow. */
	readonly usage: { usage: LiveUsage; final: boolean } | undefined;
	connect(): Promise<void>;
	send(message: LiveClientMessage): Promise<void>;
	setMuted(muted: boolean): Promise<void>;
	/** Ends the call; `graceful` first asks a server that has one for its final usage. */
	close(graceful?: boolean): Promise<void>;
}

/** Extracts the server-assigned `rtc_*` call ID from a signaling Location header. */
export function parseLiveCallId(location: string | null): string | undefined {
	if (!location) return undefined;
	return location
		.split("?", 1)[0]
		?.split("/")
		.find(segment => LIVE_CALL_ID_PATTERN.test(segment));
}

/** Builds the Frameless Bidi sideband WebSocket URL for an accepted Codex call. */
export function buildLiveSidebandUrl(callId: string): string {
	const url = new URL(`https://api.openai.com/v1/live/${encodeURIComponent(callId)}`);
	url.protocol = "wss:";
	return url.toString();
}

/** Appends `path` to the endpoint base's path, keeping its query (`…/v1` → `…/v1/realtime`). */
function liveEndpointUrl(baseUrl: string, path: string): URL {
	const url = new URL(baseUrl);
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path}`;
	return url;
}

/** The custom endpoint's signaling URL: `{base}/realtime/calls`. */
export function liveEndpointCallsUrl(baseUrl: string): string {
	return liveEndpointUrl(baseUrl, "realtime/calls").toString();
}

/** The custom endpoint's sideband URL: `{base as ws(s)}/realtime?call_id=<id>`. */
export function liveEndpointSidebandUrl(baseUrl: string, callId: string): string {
	const url = liveEndpointUrl(baseUrl, "realtime");
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("call_id", callId);
	return url.toString();
}

/**
 * Extracts the call ID a custom endpoint names in its Location header: its `call_id` query parameter
 * when present, else the last path segment (`/v1/realtime/calls/rtc_123` → `rtc_123`). Route segments
 * themselves (`realtime`, `calls`) are never a call ID.
 */
export function parseLiveEndpointCallId(location: string | null): string | undefined {
	if (!location) return undefined;
	let url: URL;
	try {
		url = new URL(location, "http://localhost");
	} catch {
		return undefined;
	}
	const queryId = url.searchParams.get("call_id")?.trim();
	if (queryId) return queryId;
	const segment = url.pathname
		.split("/")
		.filter(part => part.length > 0)
		.at(-1);
	if (!segment || ENDPOINT_ROUTE_SEGMENTS[segment]) return undefined;
	try {
		return decodeURIComponent(segment) || undefined;
	} catch {
		return undefined;
	}
}

/** Headers a custom endpoint receives: its own bearer key, never Codex credentials. */
export function liveEndpointHeaders(endpoint: LiveEndpoint): Record<string, string> {
	return endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {};
}

/** The account's ChatGPT bearer and, when known, its account id. */
function codexAccountHeaders(access: OAuthAccess): Record<string, string> {
	const headers: Record<string, string> = { Authorization: `Bearer ${access.accessToken}` };
	const accountId = access.accountId ?? getCodexAccountId(access.accessToken);
	if (accountId) headers[OPENAI_HEADERS.ACCOUNT_ID] = accountId;
	return headers;
}

function liveSessionHeaders(
	access: OAuthAccess,
	sessionId: string,
	realtimeSessionId: string,
	voiceSessionId: string,
	attestation: string | undefined,
): Record<string, string> {
	const headers: Record<string, string> = {
		...codexAccountHeaders(access),
		"OpenAI-Alpha": "quicksilver=v2",
		"User-Agent": `Codex Desktop/${getCodexClientVersion()}`,
		"x-session-id": realtimeSessionId,
		"voice-session-id": voiceSessionId,
		[OPENAI_HEADERS.ORIGINATOR]: LIVE_ORIGINATOR,
		[OPENAI_HEADERS.VERSION]: getCodexClientVersion(),
		[OPENAI_HEADERS.SESSION_ID]: sessionId,
		[OPENAI_HEADERS.THREAD_ID]: sessionId,
	};
	if (attestation) headers["x-oai-attestation"] = attestation;
	return headers;
}

/** Voices of a `/settings/voices` response, skipping malformed entries. */
function parseLiveVoices(body: unknown): LiveVoice[] {
	const voices: LiveVoice[] = [];
	if (!isRecord(body) || !Array.isArray(body.voices)) return voices;
	for (const entry of body.voices) {
		if (!isRecord(entry) || typeof entry.voice !== "string") continue;
		voices.push({ voice: entry.voice, name: typeof entry.name === "string" ? entry.name : entry.voice });
	}
	return voices;
}

function boundedErrorBody(body: string, statusText: string): string {
	const normalized = body.trim().replaceAll(/\s+/g, " ");
	if (!normalized) return statusText || "empty response body";
	if (normalized.length <= MAX_ERROR_BODY_LENGTH) return normalized;
	return `${normalized.slice(0, MAX_ERROR_BODY_LENGTH)}…`;
}

function abortReason(signal: AbortSignal | undefined): Error {
	if (signal?.reason instanceof Error) return signal.reason;
	return new DOMException("Live connection aborted", "AbortError");
}

/**
 * WebRTC transport for a live session on Codex or a custom endpoint (Frameless Bidi), or on Stencil Cloud
 * (OpenAI's public dialect, adapted), with a native or caller-owned media peer.
 */
export class LiveTransport implements LiveCall {
	readonly #options: LiveTransportOptions;
	/** Prefix of user-facing errors: which server the call talks to. */
	readonly #label: string;
	/** What the label's errors call the control socket. */
	readonly #channel: string;
	/** Stencil Cloud's public-dialect events and messages; unset on Codex and a custom endpoint. */
	readonly #adapter: PublicLiveAdapter | undefined;
	#peer: LiveWebRtcPeer | undefined;
	#sdpAnswer: string | undefined;
	readonly #realtimeSessionId = crypto.randomUUID();
	/** Codex's per-call voice session id, sent on signaling and the sideband. */
	readonly #voiceSessionId = crypto.randomUUID();
	/** Voice id the session was opened with; unset leaves the account's selected voice. */
	#voice: string | undefined;
	#sideband: Bun.WebSocket | undefined;
	#state: Lifecycle = "idle";
	#connectPromise: Promise<void> | undefined;
	#closePromise: Promise<void> | undefined;
	#usage: { usage: LiveUsage; final: boolean } | undefined;
	#finishUsageWait: (() => void) | undefined;
	#sendTail: Promise<void> = Promise.resolve();
	#muted = false;
	#unexpectedFailureReported = false;
	/** Ends the open turns on Stencil Cloud once both transcripts go quiet. */
	#turnQuiet: Timer | undefined;
	readonly #abortListener: () => void;

	constructor(options: LiveTransportOptions) {
		this.#options = options;
		const stencil = !options.endpoint && options.provider === "stencil";
		this.#label = options.endpoint ? "Live endpoint" : stencil ? STENCIL_LIVE_LABEL : "Codex live";
		this.#channel = stencil ? "connection" : "sideband";
		this.#adapter = stencil ? new PublicLiveAdapter() : undefined;
		this.#abortListener = () => {
			this.#finishUsageWait?.();
			void this.close();
		};
		if (!options.signal?.aborted) options.signal?.addEventListener("abort", this.#abortListener, { once: true });
	}

	/** SDP answer for the caller's peer once a {@link LiveTransportOptions.sdpOffer} call has been signaled. */
	get sdpAnswer(): string | undefined {
		return this.#sdpAnswer;
	}

	/** Voice id the call was opened with, once signaled; unset when the account's selected voice is used. */
	get voice(): string | undefined {
		return this.#voice;
	}

	/** Latest provider snapshot; only a valid `session.closed` report confirms a final total. */
	get usage(): { usage: LiveUsage; final: boolean } | undefined {
		return this.#usage;
	}

	/** Establish the media peer, signal the call, and wait for the data channel or sideband. */
	connect(): Promise<void> {
		if (this.#state === "connected") return Promise.resolve();
		if (this.#connectPromise) return this.#connectPromise;
		if (this.#state === "closing" || this.#state === "closed")
			return Promise.reject(new Error("Live transport is closed"));
		if (this.#options.signal?.aborted) return Promise.reject(abortReason(this.#options.signal));
		this.#state = "connecting";
		const operation = this.#connect().catch(async error => {
			await this.close();
			throw error;
		});
		this.#connectPromise = operation;
		return operation;
	}

	async #connect(): Promise<void> {
		let offer = this.#options.sdpOffer;
		let peer: LiveWebRtcPeer | undefined;
		if (offer === undefined) {
			peer = this.#createPeer();
			this.#peer = peer;
			offer = await peer.createOffer();
		}
		if (this.#state !== "connecting") throw abortReason(this.#options.signal);
		// Stencil Cloud's socket signals the call and then carries its events; the others signal over HTTP.
		const signaling = this.#adapter ? undefined : await this.#signal(offer);
		const answer = signaling ? signaling.answer : await this.#startStencil(offer);
		if (peer) {
			await peer.acceptAnswer(answer);
			peer.setMuted(this.#muted);
			await peer.waitForOpen();
		} else {
			this.#sdpAnswer = answer;
		}
		if (this.#state !== "connecting") throw abortReason(this.#options.signal);
		if (!signaling) {
			this.#state = "connected";
			return;
		}
		await this.#connectSideband(signaling.sideband);
		if (this.#state !== "connecting") throw abortReason(this.#options.signal);
		// A custom endpoint got the bare SDP: the session configuration follows on the sideband.
		if (this.#options.endpoint) {
			const update = buildLiveSessionUpdate(this.#options.instructions, {
				voice: this.#voice,
				initialItems: this.#options.initialItems,
			});
			this.#sideband?.send(JSON.stringify(update));
		}
		this.#state = "connected";
	}

	#createPeer(): LiveWebRtcPeer {
		return new LiveWebRtcPeer(
			(error, payload) => {
				if (error) {
					this.#reportFailure(error.message);
				} else {
					this.#handleServerEvent(payload);
				}
			},
			(error, levels) => {
				if (error) {
					this.#reportFailure(error.message);
				} else {
					this.#handleLevels(levels.input, levels.output);
				}
			},
			(error, message) => this.#reportFailure(error?.message ?? message),
			// Diagnostic WAV dumps (decoded + rendered speaker audio, raw + processed microphone) per call.
			{ ...this.#options.hostAudio, audioDumpDir: $env.PI_LIVE_AUDIO_DUMP || undefined },
		);
	}

	async #signal(offer: string): Promise<LiveSignalingResult> {
		const requestedVoice = this.#options.voice?.trim() || undefined;
		if (this.#options.endpoint) {
			this.#voice = requestedVoice;
			return await this.#signalEndpoint(offer, this.#options.endpoint);
		}
		const attestation = generateCodexAttestation();
		return await withOAuthAccess(
			this.#options.authStorage,
			LIVE_PROVIDER,
			async access => {
				// Only a configured voice costs the voice-list round trip, overlapping the attestation.
				if (requestedVoice) this.#voice = matchLiveVoice(requestedVoice, await this.#fetchVoices(access));
				return await this.#signalWithAccess(offer, access, await attestation);
			},
			{
				sessionId: this.#options.sessionId,
				signal: this.#options.signal,
				missingAccessMessage: "No Codex OAuth credential is available for a live call.",
			},
		);
	}

	/**
	 * Opens Stencil Cloud's live socket with `session.start` (the public session config and `offer`) and
	 * returns the SDP answer of Cloud's `session.created`; the socket then carries the call's events.
	 */
	async #startStencil(offer: string): Promise<string> {
		this.#voice = this.#options.voice?.trim() || undefined;
		const headers = await stencilSocketHeaders(this.#options.authStorage, this.#options.sessionId);
		this.#options.signal?.throwIfAborted();
		const start = buildStencilSessionStart(this.#options.instructions, offer, {
			voice: this.#voice,
			initialItems: this.#options.initialItems,
		});
		const answer = await this.#openSideband({
			url: stencilLiveSessionsUrl(),
			headers,
			proxyScope: STENCIL_PROVIDER,
			start: JSON.stringify(start),
		});
		if (answer === undefined) throw new Error(`${this.#label} started a session without an SDP answer`);
		logger.debug("Live signaling succeeded", { server: "stencil" });
		return answer;
	}

	async #fetchVoices(access: OAuthAccess): Promise<LiveVoice[]> {
		const fetchImpl = wrapFetchForProxy(fetch, LIVE_PROVIDER);
		const response = await fetchImpl(VOICES_URL, {
			headers: { ...codexAccountHeaders(access), Accept: "application/json" },
			signal: this.#options.signal,
		});
		const body = await response.text();
		if (!response.ok) {
			const detail = boundedErrorBody(body, response.statusText);
			throw new LiveSignalingError(response.status, `Codex live voice list failed (${response.status}): ${detail}`);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch {
			throw new LiveSignalingError(response.status, "Codex live voice list returned invalid JSON");
		}
		return parseLiveVoices(parsed);
	}

	async #signalWithAccess(
		offer: string,
		access: OAuthAccess,
		attestation: string | undefined,
	): Promise<LiveSignalingResult> {
		const headers = new Headers({
			...liveSessionHeaders(
				access,
				this.#options.sessionId,
				this.#realtimeSessionId,
				this.#voiceSessionId,
				attestation,
			),
			Accept: "*/*",
			"Content-Type": "application/json",
		});
		const fetchImpl = wrapFetchForProxy(fetch, LIVE_PROVIDER);
		this.#options.signal?.throwIfAborted();
		const response = await fetchImpl(SIGNALING_URL, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sdp: offer,
				session: buildLiveSessionPayload(this.#options.instructions, {
					voice: this.#voice,
					initialItems: this.#options.initialItems,
				}),
			}),
			signal: this.#options.signal,
		});
		const responseBody = await response.text();
		if (!response.ok) {
			const detail = boundedErrorBody(responseBody, response.statusText);
			throw new LiveSignalingError(response.status, `Codex live signaling failed (${response.status}): ${detail}`);
		}
		const answer = responseBody;
		if (!answer.trim())
			throw new LiveSignalingError(response.status, "Codex live signaling returned an empty SDP answer");
		const callId = parseLiveCallId(response.headers.get("location"));
		if (!callId) {
			throw new LiveSignalingError(response.status, "Codex live signaling returned no valid call ID");
		}
		logger.debug("Live signaling succeeded", { callId, server: SIGNALING_URL });
		const sideband = {
			url: buildLiveSidebandUrl(callId),
			headers: liveSessionHeaders(
				access,
				this.#options.sessionId,
				this.#realtimeSessionId,
				this.#voiceSessionId,
				attestation,
			),
			proxyScope: LIVE_PROVIDER,
		};
		return { answer, sideband };
	}

	/**
	 * Signals a custom endpoint the OpenAI Realtime WebRTC way: the bare SDP offer, the endpoint's
	 * own key, and only same-origin 307/308 redirects followed, so the key never leaves its origin.
	 */
	async #signalEndpoint(offer: string, endpoint: LiveEndpoint): Promise<LiveSignalingResult> {
		const credentials = liveEndpointHeaders(endpoint);
		let url = new URL(liveEndpointCallsUrl(endpoint.baseUrl));
		const origin = url.origin;
		for (let redirects = 0; ; redirects++) {
			this.#options.signal?.throwIfAborted();
			const response = await fetch(url, {
				method: "POST",
				headers: { ...credentials, "Content-Type": "application/sdp" },
				body: offer,
				redirect: "manual",
				proxy: getProxyForUrl(LIVE_ENDPOINT_PROXY, url),
				signal: this.#options.signal,
			});
			const location = response.headers.get("location");
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel();
				const target = location ? new URL(location, url) : undefined;
				const preservesPost = response.status === 307 || response.status === 308;
				if (!target || !preservesPost || target.origin !== origin || redirects >= MAX_ENDPOINT_REDIRECTS) {
					throw new LiveSignalingError(
						response.status,
						`Live endpoint signaling was redirected (${response.status}) to ${location ?? "nowhere"}; ` +
							"only same-origin 307/308 redirects are followed",
					);
				}
				url = target;
				continue;
			}
			const answer = await response.text();
			if (!response.ok) {
				const detail = boundedErrorBody(answer, response.statusText);
				throw new LiveSignalingError(
					response.status,
					`Live endpoint signaling failed (${response.status}): ${detail}`,
				);
			}
			if (!answer.trim()) {
				throw new LiveSignalingError(response.status, "Live endpoint signaling returned an empty SDP answer");
			}
			const callId = parseLiveEndpointCallId(location);
			if (!callId) {
				throw new LiveSignalingError(response.status, "Live endpoint signaling returned no call ID in Location");
			}
			logger.debug("Live signaling succeeded", { callId, server: url.origin });
			const sideband = {
				url: liveEndpointSidebandUrl(endpoint.baseUrl, callId),
				headers: credentials,
				proxyScope: LIVE_ENDPOINT_PROXY,
			};
			return { answer, sideband };
		}
	}

	async #connectSideband(sideband: LiveSideband): Promise<void> {
		let failure = new Error(`${this.#label} ${this.#channel} connection failed`);
		for (let attempt = 0; attempt < SIDEBAND_CONNECT_ATTEMPTS; attempt++) {
			this.#options.signal?.throwIfAborted();
			try {
				await this.#openSideband(sideband);
				return;
			} catch (cause) {
				failure = toError(cause);
				if (this.#options.signal?.aborted) throw abortReason(this.#options.signal);
				if (attempt + 1 < SIDEBAND_CONNECT_ATTEMPTS) await Bun.sleep(200 * 2 ** attempt);
			}
		}
		throw failure;
	}

	/**
	 * Opens the sideband WebSocket. With a `start` message (Stencil Cloud) it sends that first and connects
	 * once Cloud answers `session.created`, resolving with its SDP answer.
	 */
	async #openSideband(sideband: LiveSideband): Promise<string | undefined> {
		const options = {
			headers: sideband.headers,
			proxy: getProxyForUrl(sideband.proxyScope, new URL(sideband.url)),
		} satisfies Bun.WebSocketOptions;
		const socket: Bun.WebSocket = Reflect.construct(WebSocket, [sideband.url, options]);
		socket.binaryType = "nodebuffer";
		const { promise, resolve, reject } = Promise.withResolvers<string | undefined>();
		const label = `${this.#label} ${this.#channel}`;
		let settled = false;
		let timeout: NodeJS.Timeout | undefined;
		const cleanup = (): void => {
			if (timeout) {
				clearTimeout(timeout);
				timeout = undefined;
			}
			this.#options.signal?.removeEventListener("abort", onAbort);
		};
		const rejectConnect = (error: Error): void => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};
		const onAbort = (): void => {
			socket.close(1000, "aborted");
			rejectConnect(abortReason(this.#options.signal));
		};
		const connected = (answer: string | undefined): void => {
			settled = true;
			cleanup();
			this.#sideband = socket;
			resolve(answer);
		};
		socket.onopen = () => {
			if (settled) {
				socket.close(1000, "stale");
				return;
			}
			if (sideband.start === undefined) {
				connected(undefined);
			} else {
				socket.send(sideband.start);
			}
		};
		socket.onmessage = event => {
			if (typeof event.data !== "string") {
				if (settled) {
					this.#reportFailure(`${label} returned an unexpected binary frame.`);
				} else {
					rejectConnect(new Error(`${label} returned an unexpected binary frame.`));
					socket.close(1003, "binary frame");
				}
				return;
			}
			if (settled) {
				this.#handleSidebandEvent(event.data);
				return;
			}
			// Before `session.created`, only Cloud's answer to `session.start` matters.
			const reply = parseStencilStartReply(event.data);
			if (reply.type === "created") {
				connected(reply.sdp);
			} else if (reply.type === "refused") {
				rejectConnect(new Error(reply.message));
				socket.close(1000, "refused");
			}
		};
		socket.onerror = event => {
			const detail = event instanceof ErrorEvent && event.message ? `: ${event.message}` : "";
			if (!settled) {
				// Bun's WebSocket reports a refused upgrade by its status alone, never Cloud's body.
				const status =
					sideband.start !== undefined && event instanceof ErrorEvent
						? UPGRADE_STATUS_PATTERN.exec(event.message)?.[1]
						: undefined;
				rejectConnect(
					new Error(status ? stencilUpgradeRefusal(Number(status)) : `${label} connection failed${detail}`),
				);
				socket.close(1011, "connection failed");
				return;
			}
			this.#reportFailure(`${label} failed${detail}`);
		};
		socket.onclose = event => {
			if (!settled) {
				const detail = event.reason ? `: ${event.reason}` : "";
				rejectConnect(new Error(`${label} closed before connecting (${event.code})${detail}`));
				return;
			}
			if (this.#sideband !== socket) return;
			this.#sideband = undefined;
			this.#finishUsageWait?.();
			if (this.#state === "connecting" || this.#state === "connected") {
				const detail = event.reason ? `: ${event.reason}` : "";
				this.#reportFailure(`${label} closed (${event.code})${detail}`);
			}
		};
		if (this.#options.signal?.aborted) {
			onAbort();
		} else {
			this.#options.signal?.addEventListener("abort", onAbort, { once: true });
			timeout = setTimeout(
				() => {
					socket.close(1000, "connect timeout");
					rejectConnect(new Error(`${label} connection timed out`));
				},
				sideband.start === undefined ? SIDEBAND_CONNECT_TIMEOUT_MS : STENCIL_START_TIMEOUT_MS,
			);
			timeout.unref?.();
		}
		return await promise;
	}

	#handleSidebandEvent(payload: string): void {
		if (this.#state === "closed") return;
		if (this.#adapter) {
			for (const event of this.#adapter.receive(payload)) {
				if (event.type === "input_transcript.added" || event.type === "output_transcript.added") {
					this.#armTurnQuiet();
				}
				this.#dispatchEvent(event);
			}
			return;
		}
		const event = parseLiveServerEvent(payload);
		if (event) this.#dispatchEvent(event);
	}

	/** (Re)starts the quiet timer that ends the open turns on Stencil Cloud. */
	#armTurnQuiet(): void {
		clearTimeout(this.#turnQuiet);
		this.#turnQuiet = setTimeout(() => {
			this.#turnQuiet = undefined;
			if (this.#state === "closed" || !this.#adapter) return;
			for (const event of this.#adapter.endTurns()) this.#dispatchEvent(event);
		}, STENCIL_TURN_QUIET_MS);
		this.#turnQuiet.unref?.();
	}

	#handleServerEvent(payload: string): void {
		if (this.#state === "closed") return;
		const event = parseLiveServerEvent(payload);
		// Stencil Cloud's socket relays every event: the data channel adds only a final report that beats it.
		if (this.#adapter) {
			if (event?.type === "session.closed") this.#dispatchEvent(event);
			return;
		}
		// Prefer a single source for cumulative updates, but a final snapshot can come from either channel.
		if (
			event &&
			(event.type === "error" || event.type === "session.closed" || this.#sideband?.readyState !== WebSocket.OPEN)
		) {
			this.#dispatchEvent(event);
		}
	}

	#dispatchEvent(event: LiveServerEvent): void {
		if (event.type === "session.usage.updated" || event.type === "session.closed") {
			if (!this.#usage?.final) {
				this.#usage = { usage: event.usage, final: event.type === "session.closed" };
			}
			if (event.type === "session.closed") this.#finishUsageWait?.();
			return;
		}
		if (this.#state === "closing") {
			if (event.type === "error") this.#finishUsageWait?.();
			return;
		}
		try {
			this.#options.callbacks.onEvent(event);
		} catch {}
	}

	#handleLevels(input: number, output: number): void {
		if (this.#state !== "connected") return;
		const clamp = (level: number): number => (Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0);
		try {
			this.#options.callbacks.onLevels(clamp(input), clamp(output));
		} catch {}
	}

	#reportFailure(message: string): void {
		if (this.#state === "closing") {
			this.#finishUsageWait?.();
			return;
		}
		if ((this.#state !== "connecting" && this.#state !== "connected") || this.#unexpectedFailureReported) {
			return;
		}
		this.#unexpectedFailureReported = true;
		try {
			this.#options.callbacks.onEvent({ type: "error", message });
		} catch {}
	}

	/** Serialize one Frameless Bidi control message onto the call's sideband WebSocket. */
	send(message: LiveClientMessage): Promise<void> {
		const operation = this.#sendTail.then(() => {
			if (this.#state !== "connected") throw new Error("Live transport is not connected");
			const sideband = this.#sideband;
			if (!sideband || sideband.readyState !== WebSocket.OPEN) {
				throw new Error(`${this.#label} ${this.#channel} is not connected`);
			}
			// Stencil Cloud's dialect lacks some of omp's messages: those throw, failing the send.
			sideband.send(JSON.stringify(this.#adapter ? toPublicLiveMessage(message) : message));
		});
		this.#sendTail = operation.catch(() => {});
		return operation;
	}

	/** Silence or restore the native peer's microphone (it sends silence frames while muted). */
	async setMuted(muted: boolean): Promise<void> {
		this.#muted = muted;
		if (this.#state === "connected") this.#peer?.setMuted(muted);
	}

	/** Optionally ask the server for final usage before tearing down both connections. */
	close(graceful = false): Promise<void> {
		if (this.#closePromise) return this.#closePromise;
		const shouldRequestFinal = graceful && this.#state === "connected" && !this.#options.signal?.aborted;
		this.#state = "closing";
		this.#closePromise = this.#close(shouldRequestFinal);
		return this.#closePromise;
	}

	async #requestFinalUsage(sideband: Bun.WebSocket): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#finishUsageWait = resolve;
		const timeout = setTimeout(
			resolve,
			this.#options.endpoint && !this.#usage
				? SIDEBAND_UNADVERTISED_USAGE_TIMEOUT_MS
				: this.#adapter
					? STENCIL_USAGE_TIMEOUT_MS
					: SIDEBAND_USAGE_TIMEOUT_MS,
		);
		try {
			// `session.close` is the same in both dialects.
			sideband.send(JSON.stringify(buildSessionClose()));
			await promise;
		} finally {
			clearTimeout(timeout);
			this.#finishUsageWait = undefined;
		}
	}

	async #close(shouldRequestFinal: boolean): Promise<void> {
		const sideband = this.#sideband;
		const peer = this.#peer;
		try {
			if (shouldRequestFinal && !this.#usage?.final && sideband?.readyState === WebSocket.OPEN) {
				await this.#requestFinalUsage(sideband);
			}
		} finally {
			clearTimeout(this.#turnQuiet);
			this.#turnQuiet = undefined;
			this.#options.signal?.removeEventListener("abort", this.#abortListener);
			this.#sideband = undefined;
			this.#peer = undefined;
			this.#state = "closed";
			if (sideband && (sideband.readyState === WebSocket.OPEN || sideband.readyState === WebSocket.CONNECTING)) {
				sideband.close(1000, "done");
			}
			if (peer) {
				try {
					await peer.close();
				} catch {}
				logger.info("Live audio stats", { ...peer.stats() });
			}
		}
	}
}
