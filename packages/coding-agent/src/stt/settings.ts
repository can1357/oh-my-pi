/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";
import { STT_SUBMIT_TRIGGER_OPTIONS, STT_SUBMIT_TRIGGER_VALUES } from "./submit-trigger";

// Speech-to-text
export const cfgSttEnabled = register({
	id: "stt.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Speech",
		label: "Speech-to-Text",
		description: "Enable speech-to-text input via microphone",
	},
});

/** Dictation source language as an ISO-639-1 code (`de`); empty auto-detects (local Whisper identifies it from the audio). */
export const cfgSttLanguage = register({ id: "stt.language", type: "string", default: "en" });

/**
 * Keep the local dictation model loaded: the daemon's speech worker is not stopped after its idle window, a daemon
 * restart carries it over, and a session that can dictate loads the model when it starts.
 */
export const cfgSttKeepLoaded = register({
	id: "stt.keepLoaded",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Speech",
		label: "Keep Speech Model Loaded",
		description:
			"Keep the local dictation model in memory (about 0.8 GB for GigaAM Multilingual v2), so the first dictation after a pause starts at once instead of reloading it. The speech worker is not stopped when idle, and omp loads the model at startup. Needs Speech-to-Text and a local dictation model that is already downloaded",
	},
});

export const cfgSttSubmitTrigger = register({
	id: "stt.submitTrigger",
	type: "enum",
	values: STT_SUBMIT_TRIGGER_VALUES,
	default: "never",
	ui: {
		tab: "interaction",
		group: "Speech",
		label: "Speech-to-Text Submit Trigger",
		description:
			"Choose when speech dictation automatically submits: Never, Release (2+ words), Release with complete sentence, or When I Say Submit.",
		options: STT_SUBMIT_TRIGGER_OPTIONS,
	},
});
