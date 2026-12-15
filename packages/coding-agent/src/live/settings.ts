/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register, type ScopeLike } from "../config/registry";
import type { HostDeviceChoice } from "./routes";
import { LIVE_VOICE_OPTIONS } from "./voices";

export const cfgLiveVoice = register({
	id: "live.voice",
	type: "string",
	default: "",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Voice",
		description:
			"Voice of realtime voice sessions, by id or name; empty uses the voice selected in your ChatGPT account. A custom live endpoint may take other names (set in config)",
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
			"Base URL of an OpenAI Realtime WebRTC-compatible server (e.g. http://127.0.0.1:8080/v1) used for live voice instead of Codex; empty uses Codex",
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

/** The host devices the live settings name; unset fields are the system defaults. */
export function liveHostDeviceChoice(scope: ScopeLike): HostDeviceChoice {
	const inputDevice = cfgLiveInputDevice.get(scope)?.trim();
	const outputDevice = cfgLiveOutputDevice.get(scope)?.trim();
	return { ...(inputDevice ? { inputDevice } : {}), ...(outputDevice ? { outputDevice } : {}) };
}

/** The voice a live session asks for: an explicit choice, else the `live.voice` setting; unset uses the account's voice. */
export function resolveLiveVoice(scope: ScopeLike, voice?: string): string | undefined {
	return voice?.trim() || cfgLiveVoice.get(scope).trim() || undefined;
}
