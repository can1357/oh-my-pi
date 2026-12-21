/**
 * Additional voices in Codex's RealtimeVoicesList.v3 that the ChatGPT settings picker can omit.
 * Only use these known realtime IDs as fallbacks, not every name suggested by the settings UI.
 */
const ADDITIONAL_CODEX_VOICES = [
	{ value: "bubbie", label: "Bubbie" },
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
	{ value: "tinta", label: "Tinta" },
] as const;

/** `live.voice` suggestions: session IDs labelled with the names Codex shows. */
export const LIVE_VOICE_OPTIONS = [
	{ value: "fathom", label: "Arbor" },
	{ value: "vale", label: "Vale" },
	{ value: "juniper", label: "Juniper" },
	{ value: "breeze", label: "Breeze" },
	{ value: "orbit", label: "Spruce" },
	{ value: "maple", label: "Maple" },
	{ value: "ember", label: "Ember" },
	{ value: "cove", label: "Cove" },
	{ value: "glimmer", label: "Sol" },
	...ADDITIONAL_CODEX_VOICES,
	{ value: "tonada", label: "Tonada" },
	{ value: "faro", label: "Faro" },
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
	const additional = ADDITIONAL_CODEX_VOICES.find(entry => same(entry.value) || same(entry.label));
	if (additional) return additional.value;
	const available = voices.map(entry =>
		entry.name.localeCompare(entry.voice, undefined, { sensitivity: "base" }) === 0
			? entry.name
			: `${entry.name} (${entry.voice})`,
	);
	throw new Error(`Live voice "${wanted}" is not available. Available voices: ${available.join(", ")}.`);
}
