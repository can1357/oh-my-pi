/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register, type ScopeLike } from "../config/registry";
import { LIVE_VOICE_MODELS } from "./models";
import { STENCIL_LIVE_MODEL } from "./public-protocol";
import type { HostDeviceChoice } from "./routes";
import { STENCIL_VOICE_MODEL } from "./voice-protocol";
import { LIVE_VOICE_OPTIONS } from "./voices";

/** Values of `live.provider`: which service runs live calls when `live.endpoint` is unset. */
export const LIVE_PROVIDER_CHOICES = ["auto", "codex", "stencil"] as const;
export type LiveProviderChoice = (typeof LIVE_PROVIDER_CHOICES)[number];

export const cfgLiveProvider = register({
	id: "live.provider",
	type: "enum",
	values: LIVE_PROVIDER_CHOICES,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Provider",
		description: "Service that runs live voice calls; live.endpoint overrides it",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Codex with an OpenAI Codex login, else Stencil Cloud with a Stencil account",
			},
			{ value: "codex", label: "Codex", description: "GPT-Live through your OpenAI Codex (ChatGPT) login" },
			{
				value: "stencil",
				label: "Stencil Cloud",
				description: "GPT-Live through Stencil Cloud, billed to your omp pass",
			},
		],
	},
});

/** Values of `live.model`: the voice model of calls on Stencil Cloud. */
export const LIVE_MODEL_CHOICES = [STENCIL_LIVE_MODEL, STENCIL_VOICE_MODEL] as const;

export const cfgLiveModel = register({
	id: "live.model",
	type: "enum",
	values: LIVE_MODEL_CHOICES,
	default: STENCIL_LIVE_MODEL,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Model",
		description: "Voice model of live calls on Stencil Cloud; Codex and a custom live endpoint use their own",
		options: [
			{
				value: STENCIL_LIVE_MODEL,
				label: LIVE_VOICE_MODELS[STENCIL_LIVE_MODEL].label,
				description: LIVE_VOICE_MODELS[STENCIL_LIVE_MODEL].manner,
			},
			{
				value: STENCIL_VOICE_MODEL,
				label: LIVE_VOICE_MODELS[STENCIL_VOICE_MODEL].label,
				description: "Takes turns; uses this machine's microphone and speaker, never a remote viewer's",
			},
		],
	},
});

export const cfgLiveVoice = register({
	id: "live.voice",
	type: "string",
	default: "",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Voice",
		description:
			"Voice of realtime voice sessions, by id or name; empty uses the voice selected in your ChatGPT account (Stencil Cloud: marin, Grok Voice: eve). Stencil Cloud and a custom live endpoint take other names (set in config); Grok Voice speaks as eve under a name it lacks",
		options: LIVE_VOICE_OPTIONS,
	},
});

export const cfgLiveInputDevice = register({
	id: "live.inputDevice",
	type: "string",
	default: undefined,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Microphone",
		description: "Microphone of live voice sessions on this machine, by device id; empty uses the system default",
		options: "runtime",
	},
});

export const cfgLiveOutputDevice = register({
	id: "live.outputDevice",
	type: "string",
	default: undefined,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Speaker",
		description: "Speaker of live voice sessions on this machine, by device id; empty uses the system default",
		options: "runtime",
	},
});

export const cfgLiveEchoCancellation = register({
	id: "live.echoCancellation",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Echo Cancellation",
		description: "Remove the call's own voice from this machine's microphone, so speakers work without headphones",
	},
});

export const cfgLiveNoiseSuppression = register({
	id: "live.noiseSuppression",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Noise Suppression",
		description: "Suppress steady background noise in this machine's microphone during live calls",
	},
});

export const cfgLiveAutoGain = register({
	id: "live.autoGain",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Auto Gain",
		description: "Level this machine's microphone volume automatically during live calls",
	},
});

function validateLiveEndpoint(raw: unknown): void {
	if (typeof raw !== "string" || !raw.trim()) return;
	let protocol: string;
	try {
		protocol = new URL(raw.trim()).protocol;
	} catch {
		throw new Error(`live.endpoint must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
	if (protocol !== "http:" && protocol !== "https:") {
		throw new Error(`live.endpoint must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
}

export const cfgLiveEndpoint = register({
	id: "live.endpoint",
	type: "string",
	default: undefined,
	validate: validateLiveEndpoint,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Endpoint",
		description:
			"Base URL of an OpenAI Realtime WebRTC-compatible server (e.g. http://127.0.0.1:8080/v1) used for live voice instead of Codex or Stencil Cloud; empty uses live.provider",
	},
});

export const cfgLiveApiKey = register({
	id: "live.apiKey",
	type: "string",
	default: undefined,
	credential: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Endpoint API Key",
		description: "Bearer key sent only to the live endpoint: a literal, an environment variable name, or !command",
	},
});

export const cfgLiveHoldContextWhileUserSpeaks = register({
	id: "live.holdContextWhileUserSpeaks",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Hold Results While Speaking",
		description:
			"Hold delegated results, progress and updates for the live voice while you speak; they follow 700 ms after your turn ends (3 s without new words, 15 s at most), updates also wait for the voice to stop speaking",
	},
});

export const cfgLiveSleepPrevention = register({
	id: "live.sleepPrevention",
	type: "enum",
	values: ["off", "idle", "display"] as const,
	default: "off",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Sleep Prevention",
		description:
			"Keep the machine awake for the whole connected live call, including while listening and between turns; manual locking still works",
		options: [
			{ value: "off", label: "Off", description: "Hold nothing beyond power.sleepPrevention during agent turns" },
			{ value: "idle", label: "Prevent Idle Sleep", description: "Keep the system awake (macOS `caffeinate -i`)" },
			{
				value: "display",
				label: "Prevent Display Sleep",
				description: "Also keep the display from idle-sleeping (macOS `caffeinate -i -d`)",
			},
		],
	},
});

export const cfgLiveIdleStopMinutes = register({
	id: "live.idleStopMinutes",
	type: "number",
	default: 10,
	validate: raw => {
		if (typeof raw === "number" && raw < 0) {
			throw new Error(`Invalid live.idleStopMinutes: expected 0 or more minutes, got ${raw}.`);
		}
	},
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Idle Stop",
		description:
			"End a live call whose audio runs on this machine or a Tern viewer after this many minutes without speech or agent work (a muted call still bills by the minute); 0 keeps calls open until you end them",
		options: [
			{ value: "0", label: "Never" },
			{ value: "2", label: "2 minutes" },
			{ value: "5", label: "5 minutes" },
			{ value: "10", label: "10 minutes" },
			{ value: "15", label: "15 minutes" },
			{ value: "30", label: "30 minutes" },
			{ value: "60", label: "1 hour" },
		],
	},
});

/** The host devices the live settings name; unset fields are the system defaults. */
export function liveHostDeviceChoice(scope: ScopeLike): HostDeviceChoice {
	const inputDevice = cfgLiveInputDevice.get(scope)?.trim();
	const outputDevice = cfgLiveOutputDevice.get(scope)?.trim();
	return { ...(inputDevice ? { inputDevice } : {}), ...(outputDevice ? { outputDevice } : {}) };
}

/** Microphone processing of host-route live calls (`live.echoCancellation`, `live.noiseSuppression`, `live.autoGain`). */
export interface LiveAudioProcessing {
	readonly echoCancellation: boolean;
	readonly noiseSuppression: boolean;
	readonly autoGain: boolean;
}

export function liveAudioProcessing(scope: ScopeLike): LiveAudioProcessing {
	return {
		echoCancellation: cfgLiveEchoCancellation.get(scope),
		noiseSuppression: cfgLiveNoiseSuppression.get(scope),
		autoGain: cfgLiveAutoGain.get(scope),
	};
}

/** The voice a live session asks for: an explicit choice, else the `live.voice` setting; unset uses the account's voice. */
export function resolveLiveVoice(scope: ScopeLike, voice?: string): string | undefined {
	return voice?.trim() || cfgLiveVoice.get(scope).trim() || undefined;
}
