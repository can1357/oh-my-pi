import { resolveCatalogAxis } from "@oh-my-pi/pi-catalog/compat/resolve";
import { LIVE_MODEL } from "./protocol";

/** `live.voice` suggestions: session IDs labelled with the names Codex shows. */
export const LIVE_VOICE_OPTIONS = [
	{ value: "fathom", label: "Arbor" },
	{ value: "vale", label: "Vale" },
	{ value: "juniper", label: "Juniper" },
	{ value: "bubbie", label: "Bubbie" },
	{ value: "breeze", label: "Breeze" },
	{ value: "orbit", label: "Spruce" },
	{ value: "maple", label: "Maple" },
	{ value: "ember", label: "Ember" },
	{ value: "cove", label: "Cove" },
	{ value: "glimmer", label: "Sol" },
	{ value: "aube", label: "Aube" },
	{ value: "rivage", label: "Rivage" },
	{ value: "miko", label: "Miko" },
	{ value: "sonna", label: "Sonna" },
	{ value: "leher", label: "Leher" },
	{ value: "neer", label: "Neer" },
	{ value: "himari", label: "Himari" },
	{ value: "rindo", label: "Rindō" },
	{ value: "hanul", label: "Hanul" },
	{ value: "haetsal", label: "Haetsal" },
	{ value: "viola", label: "Viola" },
	{ value: "rio", label: "Rio" },
	{ value: "tonada", label: "Tonada" },
	{ value: "faro", label: "Faro" },
	{ value: "tinta", label: "Tinta" },
	{ value: "arrullo", label: "Arrullo" },
] as const;

/** One voice of the account's Codex voice list: the session id and the name Codex shows. */
export interface LiveVoice {
	voice: string;
	name: string;
}

/**
 * Prefer the account's IDs and names (so `sol` is `glimmer`) over the built-in realtime IDs.
 * Reject unknown voices before signaling: the server can accept a call but never open its data channel.
 */
export function matchLiveVoice(requested: string, voices: readonly LiveVoice[]): string {
	const wanted = requested.trim();
	const same = (candidate: string) => candidate.localeCompare(wanted, undefined, { sensitivity: "base" }) === 0;
	const match = voices.find(entry => same(entry.voice)) ?? voices.find(entry => same(entry.name));
	if (match) return match.voice;
	if (voices.length === 0) throw new Error("Codex returned no live voices.");
	const fallbackIds = resolveCatalogAxis(
		{ provider: "openai-codex", api: "openai-codex-responses", id: LIVE_MODEL },
		"voiceFallbackIds",
	);
	if (Array.isArray(fallbackIds)) {
		for (const id of fallbackIds) {
			if (typeof id === "string" && same(id)) return id;
		}
	}
	const available = voices.map(entry =>
		entry.name.localeCompare(entry.voice, undefined, { sensitivity: "base" }) === 0
			? entry.name
			: `${entry.name} (${entry.voice})`,
	);
	throw new Error(`Live voice "${wanted}" is not available. Account picker voices: ${available.join(", ")}.`);
}

/**
 * Codex-only picker session ids that Stencil's public GPT-Live API rejects
 * before its data channel opens (#24023). The list lives in the catalog's
 * Stencil provider policy (`providers/stencil.kdl`), like the Codex
 * `voice-fallback-ids`; anything outside it passes through, so documented API
 * voices the catalog does not enumerate (e.g. `vesper`) are not rejected.
 */
const UNSUPPORTED_LIVE_VOICE_AXIS = "unsupportedLiveVoiceIds";

/** Reject voices Stencil's GPT-Live backend is known to refuse, before opening a live session. */
export function validateStencilLiveVoice(requested: string | undefined): string | undefined {
	const voice = requested?.trim();
	if (!voice) return undefined;
	const unsupported = resolveCatalogAxis(
		{ provider: "stencil", api: "stencil-systemone", id: "gpt-live" },
		UNSUPPORTED_LIVE_VOICE_AXIS,
	);
	if (Array.isArray(unsupported)) {
		const rejected = unsupported.find(id => typeof id === "string" && id.toLowerCase() === voice.toLowerCase());
		if (rejected !== undefined) {
			throw new Error(
				`Live voice "${voice}" is a Codex picker id, not a public GPT-Live API voice: the call would open but never carry audio. Use one of the documented API voices (https://developers.openai.com/api/docs/guides/live-conversations#voice-options).`,
			);
		}
	}
	// The API voices are lowercase; a case-insensitive match still signals the documented spelling.
	return voice.toLowerCase();
}
