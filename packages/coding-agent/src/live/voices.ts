/**
 * Codex live voices, offered as `live.voice` suggestions: the id the session takes, labelled with the
 * name Codex shows. The account's list (`/settings/voices`) is authoritative; see {@link matchLiveVoice}.
 */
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

/** OpenAI's list of the voices its public GPT-Live, which Stencil Cloud runs, takes. */
const PUBLIC_VOICES_URL = "https://developers.openai.com/api/docs/guides/live-conversations#voice-options";

/** One voice of the account's Codex voice list: the session id and the name Codex shows. */
export interface LiveVoice {
	voice: string;
	name: string;
}

/** Whether two voice ids or names are the same, ignoring case and accents. */
function sameVoice(a: string, b: string): boolean {
	return a.localeCompare(b, undefined, { sensitivity: "base" }) === 0;
}

/**
 * The id of `requested` (an id or a display name, compared ignoring case and accents, so `sol` is
 * `glimmer`) among `voices`. Throws naming the available voices when none matches: the server would
 * otherwise accept the call and never open its data channel.
 */
export function matchLiveVoice(requested: string, voices: readonly LiveVoice[]): string {
	const wanted = requested.trim();
	const match =
		voices.find(entry => sameVoice(entry.voice, wanted)) ?? voices.find(entry => sameVoice(entry.name, wanted));
	if (match) return match.voice;
	const available = voices.map(entry =>
		sameVoice(entry.name, entry.voice) ? entry.name : `${entry.name} (${entry.voice})`,
	);
	throw new Error(`Live voice "${wanted}" is not available. Available voices: ${available.join(", ")}.`);
}

/**
 * Throws when `requested` is a Codex voice (an id or name of {@link LIVE_VOICE_OPTIONS}), none of which
 * GPT-Live on Stencil Cloud has: Cloud would only report that the session did not open. Any other name
 * passes, so voices OpenAI adds work without an update.
 */
export function assertStencilVoice(requested: string | undefined): void {
	const wanted = requested?.trim();
	if (
		!wanted ||
		!LIVE_VOICE_OPTIONS.some(({ value, label }) => sameVoice(value, wanted) || sameVoice(label, wanted))
	) {
		return;
	}
	throw new Error(
		`Live voice "${wanted}" is a Codex voice, which Stencil Cloud does not have. Unset live.voice for marin, or set it to a voice listed at ${PUBLIC_VOICES_URL}`,
	);
}
